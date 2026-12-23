import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { errorMessage, nodeErrorCode, strictlyWithin } from "../lib/fs-ext.ts";
import { isRecord } from "../lib/json.ts";
import { writeJsonAtomic } from "../lib/node-fs-ext.ts";
import { toPosixPath } from "./domain/relative-path.ts";
import { readFanoutState } from "./fanout/store.ts";
import { git, splitPaths } from "./git.ts";
import type { GitDeps } from "./git.ts";
import { foldLedger } from "./ledger.ts";
import type { CodeTarget } from "./review-capture.ts";
import {
  canonical,
  readStored,
  reviewGenerationDirectory,
} from "./review-state.ts";
import type {
  RepositoryChange,
  RepositoryCheckState,
  RepositoryComparison,
} from "./review-state.ts";
import { launches } from "./writers.ts";

type CheckoutEntryMap = Record<string, string>;

interface CheckoutState {
  cwd: string;
  head: string;
  entries: CheckoutEntryMap;
}

interface CheckoutBaseline {
  checkouts: CheckoutState[];
}

/** `absent` means that no native voice ran, so the round has nothing to compare. */
type BaselineRead =
  | { state: "ok"; baseline: CheckoutBaseline }
  | RepositoryCheckState
  | { state: "absent" };

interface Fingerprint {
  exec: string;
  fingerprint: string;
}

interface StoredEntry {
  raw: string;
  fingerprint: string;
}

interface ComparedDirs {
  dirs: string[];
  absentWorktree: boolean;
}

const isCheckoutState = (value: unknown): value is CheckoutState =>
  isRecord(value) &&
  typeof value["cwd"] === "string" &&
  typeof value["head"] === "string" &&
  isRecord(value["entries"]) &&
  Object.values(value["entries"]).every((entry) => typeof entry === "string");

const isCheckState = (value: unknown): value is RepositoryCheckState =>
  isRecord(value) &&
  value["state"] === "unavailable" &&
  typeof value["reason"] === "string";

const isCheckoutBaseline = (value: unknown): value is CheckoutBaseline =>
  isRecord(value) &&
  Array.isArray(value["checkouts"]) &&
  value["checkouts"].every(isCheckoutState);

const UNAVAILABLE = (reason: string): RepositoryCheckState => ({
  state: "unavailable",
  reason,
});

// Fingerprints stream file contents in bounded chunks: the plan requires an
// uncapped content hash, but the read itself stays proportional to the chunk,
// not the file. Error mapping is unchanged (ENOENT becomes deleted, any other
// error throws).
const hashFileContents = (full: string) => {
  const hash = crypto.createHash("sha256");
  const fd = fs.openSync(full, "r");

  try {
    const chunk = Buffer.alloc(64 * 1024);

    for (;;) {
      const read = fs.readSync(fd, chunk, 0, chunk.length, null);

      if (read <= 0) {
        break;
      }

      hash.update(chunk.subarray(0, read));
    }
  } finally {
    try {
      fs.closeSync(fd);
    } catch {
      void 0;
      /* the content hash already settled; a close failure carries no fingerprint */
    }
  }

  return hash.digest("hex");
};

// One entry per path keeps the raw porcelain record (modes, index hash, XY state),
// the lstat executable bit (covers untracked and index-flagged files) and a content
// fingerprint (covers a second edit of a dirty path). No size cap applies.
const fingerprintFor = (cwd: string, rel: string): Fingerprint => {
  const full = path.join(cwd, ...rel.split("/"));
  let stat: fs.Stats;

  try {
    stat = fs.lstatSync(full);
  } catch (error) {
    if (nodeErrorCode(error) === "ENOENT") {
      return { exec: "missing", fingerprint: "deleted" };
    }

    throw error;
  }

  if (stat.isSymbolicLink()) {
    try {
      const target = fs.readlinkSync(full);

      return { exec: "link", fingerprint: `symlink:${target}` };
    } catch (error) {
      if (nodeErrorCode(error) === "ENOENT") {
        return { exec: "link", fingerprint: "deleted" };
      }

      throw error;
    }
  }

  if (stat.isDirectory()) {
    return { exec: "dir", fingerprint: "directory" };
  }

  // oxlint-disable-next-line no-bitwise -- POSIX mode exec-bit mask.
  const exec = (stat.mode & 0o111) === 0 ? "-" : "x";

  if (!stat.isFile()) {
    return { exec, fingerprint: "unsupported" };
  }

  let fingerprint: string;

  try {
    fingerprint = hashFileContents(full);
  } catch (error) {
    if (nodeErrorCode(error) === "ENOENT") {
      fingerprint = "deleted";
    } else {
      throw error;
    }
  }

  return { exec, fingerprint };
};

// The prefix covers the whole session root, so a sibling session's files never
// count as repository changes.
const sessionPrefix = (cwd: string, sessionRoot: string) => {
  // NOTE: a symlinked checkout or session root would otherwise yield a "../" relation and exclude nothing.
  const from = canonical(cwd);
  const to = canonical(sessionRoot);

  if (!strictlyWithin(from, to)) {
    // oxlint-disable-next-line unicorn/no-useless-undefined -- explicit undefined keeps consistent-return satisfied across the outside-session and prefix branches.
    return undefined;
  }

  return toPosixPath(path.relative(from, to));
};

const excludedBySession = (relPath: string, prefix: string | undefined) => {
  if (prefix === undefined || prefix === "") {
    return false;
  }

  return relPath === prefix || relPath.startsWith(`${prefix}/`);
};

const parseStatus = (raw: string) => {
  const out = new Map<string, string>();

  for (const entry of raw.split("\0")) {
    if (!entry) {
      continue;
    }

    if (entry.startsWith("? ")) {
      out.set(entry.slice(2), entry);
      continue;
    }

    if (entry.startsWith("! ")) {
      continue;
    }

    if (entry.startsWith("1 ")) {
      const parts = entry.split(" ");

      // 1 <XY> <subm> <mH> <mI> <mW> <hH> <hI> <path>
      if (parts.length >= 9) {
        out.set(parts.slice(8).join(" "), entry);
      }

      continue;
    }

    if (entry.startsWith("2 ")) {
      const parts = entry.split(" ");

      if (parts.length >= 10) {
        out.set(parts.slice(9).join(" "), entry);
      }

      continue;
    }

    if (entry.startsWith("u ")) {
      const parts = entry.split(" ");

      if (parts.length >= 11) {
        out.set(parts.slice(10).join(" "), entry);
      }

      continue;
    }
  }

  return out;
};

const parseFlagged = (raw: string) => {
  const out = new Set<string>();

  for (const entry of raw.split("\0")) {
    if (!entry) {
      continue;
    }

    const [tag] = entry;

    if (tag === undefined || entry[1] !== " ") {
      continue;
    }

    if (tag === tag.toLowerCase() || tag === "S" || tag === "s") {
      out.add(entry.slice(2));
    }
  }

  return out;
};

const isGitlinkDirty = (statusRaw: string, fingerprint: string) => {
  if (fingerprint !== "directory") {
    return false;
  }

  if (!statusRaw.startsWith("1 ")) {
    return false;
  }

  const parts = statusRaw.split(" ");
  // Empirical porcelain v2 shape: clean has no entry; dirty worktree shows
  // subm S.M. (modified), S..U (untracked) or SCM. (commit plus dirty).
  // S prefix alone marks a gitlink; S... (staged, clean worktree) and
  // SC.. (commit changed, clean worktree) are not dirty worktree state.
  const subm = parts[2] ?? "";

  return subm.includes("M") || subm.includes("U");
};

const captureCheckouts = async (
  deps: GitDeps,
  dirs: readonly string[],
  sessionDir: string
): Promise<CheckoutBaseline> => {
  const checkouts: CheckoutState[] = [];

  for (const cwd of dirs) {
    if (!fs.existsSync(cwd)) {
      throw new Error(`Absent checkout ${cwd}`);
    }

    // oxlint-disable-next-line eslint/no-await-in-loop -- iterations share mutable orchestration state and control flow; sequential execution is by design.
    const headResult = await git(deps, cwd, [
      "rev-parse",
      "--verify",
      "--end-of-options",
      "HEAD^{commit}",
    ]);

    if (headResult.exit) {
      throw new Error(`Cannot resolve HEAD in ${cwd}`);
    }

    const head = headResult.stdout.trim();

    // oxlint-disable-next-line eslint/no-await-in-loop -- iterations share mutable orchestration state and control flow; sequential execution is by design.
    const statusResult = await git(deps, cwd, [
      "--no-optional-locks",
      "status",
      "--porcelain=v2",
      "-z",
      "-uall",
      "--no-renames",
      "--ignore-submodules=none",
    ]);

    if (statusResult.exit) {
      throw new Error(`Cannot capture status in ${cwd}`);
    }

    // oxlint-disable-next-line eslint/no-await-in-loop -- iterations share mutable orchestration state and control flow; sequential execution is by design.
    const flaggedResult = await git(deps, cwd, ["ls-files", "-v", "-z"]);

    if (flaggedResult.exit) {
      throw new Error(`Cannot list index flags in ${cwd}`);
    }

    const statusMap = parseStatus(statusResult.stdout);
    const flagged = parseFlagged(flaggedResult.stdout);
    const prefix = sessionPrefix(cwd, path.dirname(path.resolve(sessionDir)));
    const names = new Set([...statusMap.keys(), ...flagged]);
    // A null-prototype map: a repository-root path named __proto__ must create
    // an entry instead of invoking Object.prototype's setter.
    const entries: CheckoutEntryMap = {};
    Object.setPrototypeOf(entries, null);

    for (const name of [...names].toSorted()) {
      if (excludedBySession(name, prefix)) {
        continue;
      }

      const statusRaw = statusMap.get(name) ?? "";
      const { exec, fingerprint } = fingerprintFor(path.resolve(cwd), name);
      entries[name] = `${statusRaw} ${exec} ${fingerprint}`;
    }

    checkouts.push({ cwd: path.resolve(cwd), head, entries });
  }

  return { checkouts };
};

const diffEntries = (
  baseline: CheckoutEntryMap,
  current: CheckoutEntryMap,
  prefix: string | undefined
) => {
  const changed: string[] = [];

  for (const name of new Set([
    ...Object.keys(baseline),
    ...Object.keys(current),
  ])) {
    // Own-property reads: a "__proto__" entry must compare its stored value,
    // never Object.prototype on a side that lacks the path.
    const left = Object.hasOwn(baseline, name) ? baseline[name] : undefined;
    const right = Object.hasOwn(current, name) ? current[name] : undefined;

    if (left !== right && !excludedBySession(name, prefix)) {
      changed.push(name);
    }
  }

  return changed.toSorted();
};

// Stored entries keep trailing ` <exec> <fingerprint>` tokens without spaces, so the
// raw porcelain record is everything before those two tokens.
const splitStored = (stored: string | undefined): StoredEntry => {
  if (stored === undefined) {
    return { raw: "", fingerprint: "" };
  }

  const last = stored.lastIndexOf(" ");
  const fingerprint = last === -1 ? "" : stored.slice(last + 1);
  const rest = last === -1 ? "" : stored.slice(0, last);
  const second = rest.lastIndexOf(" ");
  const raw = second === -1 ? "" : rest.slice(0, second);

  return { raw, fingerprint };
};

const compareCheckouts = async (
  deps: GitDeps,
  baseline: CheckoutBaseline,
  dirs: readonly string[],
  sessionDir: string
): Promise<RepositoryComparison> => {
  const current = await captureCheckouts(deps, dirs, sessionDir);

  const byCwd = new Map(
    baseline.checkouts.map((checkout) => [path.resolve(checkout.cwd), checkout])
  );

  const repositoryChanges: RepositoryChange[] = [];

  for (const next of current.checkouts) {
    const key = path.resolve(next.cwd);
    const prev = byCwd.get(key);

    if (!prev) {
      continue;
    }

    const paths = new Set<string>();
    const prefix = sessionPrefix(key, path.dirname(path.resolve(sessionDir)));

    // A moved HEAD that leaves the target unchanged still lists its diff, so both
    // sides of a committed rename appear in the report.
    if (prev.head !== next.head) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- iterations share mutable orchestration state and control flow; sequential execution is by design.
      const diff = await git(deps, key, [
        "diff",
        "--name-only",
        "--no-renames",
        "-z",
        prev.head,
        next.head,
        "--",
      ]);

      if (diff.exit) {
        return { repositoryCheck: UNAVAILABLE(`Cannot compare ${key}`) };
      }

      for (const name of splitPaths(diff.stdout)) {
        if (!excludedBySession(name, prefix)) {
          paths.add(name);
        }
      }
    }

    // A dirty gitlink in both snapshots keeps the same porcelain record and
    // directory fingerprint, so diffEntries omits it. Check every entry present
    // in both snapshots for dirty worktree in both, including ignore=dirty
    // (captured with --ignore-submodules=none), and report unavailable.
    for (const name of Object.keys(prev.entries)) {
      // Own-property gate: "__proto__" is an inherited member of every plain
      // parsed object, so `in` alone would compare a missing path against
      // Object.prototype instead of skipping it.
      if (!Object.hasOwn(next.entries, name)) {
        continue;
      }

      const prevParts = splitStored(prev.entries[name]);
      const nextParts = splitStored(next.entries[name]);

      if (
        isGitlinkDirty(prevParts.raw, prevParts.fingerprint) &&
        isGitlinkDirty(nextParts.raw, nextParts.fingerprint)
      ) {
        return {
          repositoryCheck: UNAVAILABLE(`Dirty submodule re-edited in ${key}`),
        };
      }
    }

    for (const name of diffEntries(prev.entries, next.entries, prefix)) {
      paths.add(name);
    }

    const sorted = [...paths].toSorted();

    if (sorted.length) {
      repositoryChanges.push({ cwd: key, paths: sorted });
    }
  }

  if (!repositoryChanges.length) {
    return {};
  }

  repositoryChanges.sort((left, right) => {
    if (left.cwd < right.cwd) {
      return -1;
    }

    return left.cwd > right.cwd ? 1 : 0;
  });

  return { repositoryChanges };
};

// Compared directories are the round cwd, the repository root and, for a task
// review, the launch worktree path resolved against the session, without duplicates.
const comparedDirs = (
  session: string,
  repositoryRoot: string,
  cwd: string,
  taskWorktree?: string
) => {
  const dirs = [path.resolve(cwd), path.resolve(repositoryRoot)];

  if (taskWorktree !== undefined && taskWorktree !== "") {
    dirs.push(path.resolve(session, taskWorktree));
  }

  return [...new Set(dirs)];
};

const baselineFileFor = (dir: string, generation: number) =>
  path.join(
    reviewGenerationDirectory(dir, generation),
    "checkout-baseline.json"
  );

// Durable per-generation evidence that a native voice launched, covering
// every native descriptor (native-first, native-only, reserve substitutes).
// fanout.json carries it; it never affects routing.
const generationLaunchedNative = (dir: string, generation: number) => {
  let read: ReturnType<typeof readFanoutState>;

  try {
    read = readFanoutState(reviewGenerationDirectory(dir, generation));
  } catch {
    return true;
  }

  // Unreadable evidence counts as launched.
  return (
    read.state === "unreadable" ||
    (read.state === "ok" &&
      (read.value.wave !== undefined || read.value.nativeLaunched === true))
  );
};

const taskWorktreeOf = (session: string, task: string) => {
  const launch = launches(foldLedger(session), task).findLast(
    (entry) => "finished" in entry
  );

  return launch?.record.data.path;
};

export const comparedDirsFor = (
  session: string,
  repositoryRoot: string,
  cwd: string,
  target: CodeTarget | undefined,
  requested: string
): ComparedDirs => {
  const worktree =
    target === "task" ? taskWorktreeOf(session, requested) : undefined;

  const dirs = comparedDirs(session, repositoryRoot, cwd, worktree);

  const absentWorktree =
    worktree !== undefined &&
    worktree !== "" &&
    !fs.existsSync(path.resolve(session, worktree));

  return { dirs, absentWorktree };
};

/**
 * The generation's checkout baseline. A baseline lost after a native launch, and one that is unreadable or malformed, reads as unavailable with its reason, so the round keeps its replies.
 */
const readBaseline = (dir: string, generation: number): BaselineRead => {
  const read = readStored(baselineFileFor(dir, generation));

  if (read.state === "missing") {
    return generationLaunchedNative(dir, generation)
      ? UNAVAILABLE("checkout baseline missing after native launch")
      : { state: "absent" };
  }

  if (read.state !== "ok") {
    return UNAVAILABLE(
      `checkout baseline ${read.state}: ${errorMessage(read.error)}`
    );
  }

  const { value } = read;

  if (isCheckoutBaseline(value)) {
    return { state: "ok", baseline: value };
  }

  return isCheckState(value)
    ? value
    : UNAVAILABLE("checkout baseline malformed: expected a checkouts array");
};

export const writeBaselineIfMissing = async (
  dir: string,
  generation: number,
  dirs: readonly string[],
  sessionDir: string,
  deps: GitDeps
) => {
  const file = baselineFileFor(dir, generation);

  if (fs.existsSync(file)) {
    return;
  }

  fs.mkdirSync(reviewGenerationDirectory(dir, generation), { recursive: true });

  try {
    const baseline = await captureCheckouts(deps, dirs, sessionDir);
    writeJsonAtomic(file, baseline);
  } catch (error) {
    writeJsonAtomic(file, UNAVAILABLE(errorMessage(error)));
  }
};

export const compareForRound = async (
  dir: string,
  generation: number,
  dirs: readonly string[],
  sessionDir: string,
  absentWorktree: boolean,
  deps: GitDeps
): Promise<RepositoryComparison> => {
  const read = readBaseline(dir, generation);

  if (read.state === "absent") {
    return {};
  }

  if (read.state === "unavailable") {
    return { repositoryCheck: read };
  }

  if (absentWorktree) {
    return { repositoryCheck: UNAVAILABLE("Absent task worktree") };
  }

  try {
    return await compareCheckouts(deps, read.baseline, dirs, sessionDir);
  } catch (error) {
    return { repositoryCheck: UNAVAILABLE(errorMessage(error)) };
  }
};

/** Copies the baseline to the next generation before that generation is published, so a crash cannot lose a change made before the target moved. */
export const carryCheckoutBaseline = (
  dir: string,
  previousGeneration: number
) => {
  const next = baselineFileFor(dir, previousGeneration + 1);

  if (readStored(next).state === "ok") {
    return;
  }

  const previous = readBaseline(dir, previousGeneration);

  if (previous.state === "absent") {
    return;
  }

  const carry = (content: CheckoutBaseline | RepositoryCheckState) => {
    fs.mkdirSync(path.dirname(next), { recursive: true });
    writeJsonAtomic(next, content);
  };

  try {
    carry(previous.state === "ok" ? previous.baseline : previous);
  } catch (error) {
    // Without a marker the new generation would capture a fresh baseline and lose the earlier change.
    try {
      carry(UNAVAILABLE(`baseline carry-over failed: ${errorMessage(error)}`));
    } catch {
      void 0;
      /* the start still publishes the generation */
    }
  }
};
