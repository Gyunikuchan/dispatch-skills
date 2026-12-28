import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";

import { errorMessage, nodeErrorCode } from "../lib/fs-ext.ts";
import { isRecord } from "../lib/json.ts";
import { writeJsonAtomic } from "../lib/node-fs-ext.ts";
import { readFanoutState } from "./fanout/store.ts";
import { diffPaths, gitRaw, headCommit, splitPaths } from "./git.ts";
import type { GitDeps } from "./git.ts";
import { foldLedger } from "./ledger.ts";
import type { CodeTarget } from "./review-capture.ts";
import { reviewGenerationDirectory } from "./review-state.ts";
import type {
  RepositoryChange,
  RepositoryCheckState,
  RepositoryComparison,
} from "./review-state.ts";
import { sessionScope } from "./session-scope.ts";
import { readStored } from "./stored-file.ts";
import { latestFinishedLaunch } from "./writer-state.ts";

interface CheckoutEntry {
  /** The porcelain v2 status record; empty for a path that only an index flag names. */
  status: string;
  exec: string;
  fingerprint: string;
}

type CheckoutEntryMap = Record<string, CheckoutEntry>;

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

export interface CheckoutCheck {
  deps: GitDeps;
  session: string;
  dir: string;
  dirs: readonly string[];
}

const isCheckoutEntry = (value: unknown): value is CheckoutEntry =>
  isRecord(value) &&
  typeof value["status"] === "string" &&
  typeof value["exec"] === "string" &&
  typeof value["fingerprint"] === "string";

const isCheckoutState = (value: unknown): value is CheckoutState =>
  isRecord(value) &&
  typeof value["cwd"] === "string" &&
  typeof value["head"] === "string" &&
  isRecord(value["entries"]) &&
  Object.values(value["entries"]).every(isCheckoutEntry);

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

// Streams, because a dirty file of any size is hashed.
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
      /* the content hash already settled; a close failure carries no fingerprint */
    }
  }

  return hash.digest("hex");
};

// Git's status record alone misses a second edit of a dirty path and the executable bit of an untracked or index-flagged file.
const fingerprintFor = (
  cwd: string,
  rel: string
): Omit<CheckoutEntry, "status"> => {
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

// Porcelain v2 record type to the index of its path, the last field; `--no-renames` yields no type 2.
const STATUS_PATH_FIELD = new Map([
  ["?", 1],
  ["1", 8],
  ["u", 10],
]);

const parseStatus = (raw: string) => {
  const out = new Map<string, string>();

  for (const entry of raw.split("\0")) {
    const fields = entry.split(" ");
    const pathField = STATUS_PATH_FIELD.get(fields[0] ?? "");

    if (pathField !== undefined) {
      out.set(fields.slice(pathField).join(" "), entry);
    }
  }

  return out;
};

const parseFlagged = (raw: string) =>
  // `git ls-files -v`: a lowercase tag is assume-unchanged, `S` is skip-worktree.
  splitPaths(raw)
    .filter((entry) => /^[a-zS] /u.test(entry))
    .map((entry) => entry.slice(2));

const isGitlinkDirty = ({ status, fingerprint }: CheckoutEntry) => {
  if (fingerprint !== "directory" || !status.startsWith("1 ")) {
    return false;
  }

  // Porcelain v2 marks a submodule `S<c><m><u>`; only `M` (modified) and `U` (untracked) mean a dirty worktree.
  const submodule = status.split(" ")[2] ?? "";

  return submodule.includes("M") || submodule.includes("U");
};

const captureCheckouts = async (
  deps: GitDeps,
  dirs: readonly string[],
  session: string
): Promise<CheckoutBaseline> => {
  const checkouts: CheckoutState[] = [];

  for (const cwd of dirs) {
    if (!fs.existsSync(cwd)) {
      throw new Error(`Absent checkout ${cwd}`);
    }

    // oxlint-disable-next-line eslint/no-await-in-loop -- one Git process at a time.
    const head = await headCommit(deps, cwd);

    // oxlint-disable-next-line eslint/no-await-in-loop -- one Git process at a time.
    const status = await gitRaw(deps, cwd, [
      "status",
      "--porcelain=v2",
      "-z",
      "-uall",
      "--no-renames",
      "--ignore-submodules=none",
    ]);

    // oxlint-disable-next-line eslint/no-await-in-loop -- one Git process at a time.
    const listed = await gitRaw(deps, cwd, ["ls-files", "-v", "-z"]);

    const statusMap = parseStatus(status);
    const flagged = parseFlagged(listed);
    const scope = sessionScope(cwd, session);
    const names = new Set([...statusMap.keys(), ...flagged]);
    // A repository path may be named `__proto__`.
    const entries: CheckoutEntryMap = {};
    Object.setPrototypeOf(entries, null);

    for (const name of [...names].toSorted()) {
      if (scope.inSessions(name)) {
        continue;
      }

      entries[name] = {
        status: statusMap.get(name) ?? "",
        ...fingerprintFor(path.resolve(cwd), name),
      };
    }

    checkouts.push({ cwd: path.resolve(cwd), head, entries });
  }

  return { checkouts };
};

// A repository path may be named `__proto__`, which every plain object inherits.
const entryOf = (entries: CheckoutEntryMap, name: string) =>
  Object.hasOwn(entries, name) ? entries[name] : undefined;

const diffEntries = (baseline: CheckoutEntryMap, current: CheckoutEntryMap) =>
  [...new Set([...Object.keys(baseline), ...Object.keys(current)])].filter(
    (name) =>
      !isDeepStrictEqual(entryOf(baseline, name), entryOf(current, name))
  );

const compareCheckouts = async (
  deps: GitDeps,
  baseline: CheckoutBaseline,
  dirs: readonly string[],
  session: string
): Promise<RepositoryComparison> => {
  const current = await captureCheckouts(deps, dirs, session);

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

    if (prev.head !== next.head) {
      let moved: string[];

      try {
        // oxlint-disable-next-line eslint/no-await-in-loop -- one Git process at a time.
        moved = await diffPaths(deps, key, { from: prev.head, to: next.head });
      } catch {
        return { repositoryCheck: UNAVAILABLE(`Cannot compare ${key}`) };
      }

      const scope = sessionScope(key, session);

      for (const name of moved) {
        if (!scope.inSessions(name)) {
          paths.add(name);
        }
      }
    }

    // A submodule that is dirty in both snapshots has the same record in both, so an edit between them cannot be seen.
    for (const [name, entry] of Object.entries(prev.entries)) {
      const after = entryOf(next.entries, name);

      if (after && isGitlinkDirty(entry) && isGitlinkDirty(after)) {
        return {
          repositoryCheck: UNAVAILABLE(`Dirty submodule re-edited in ${key}`),
        };
      }
    }

    for (const name of diffEntries(prev.entries, next.entries)) {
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

const baselineFileFor = (dir: string, generation: number) =>
  path.join(
    reviewGenerationDirectory(dir, generation),
    "checkout-baseline.json"
  );

// Evidence that cannot be read counts as launched, so a lost baseline is never hidden.
const generationLaunchedNative = (dir: string, generation: number) => {
  const read = readFanoutState(reviewGenerationDirectory(dir, generation));

  return read.state === "ok"
    ? read.value.wave !== undefined || read.value.nativeLaunched === true
    : read.state !== "missing";
};

const taskWorktreeOf = (session: string, task: string) =>
  latestFinishedLaunch(foldLedger(session), task)?.record.data.path;

export const comparedDirs = ({
  session,
  repositoryRoot,
  cwd,
  target,
  requested,
}: {
  session: string;
  repositoryRoot: string;
  cwd: string;
  target: CodeTarget | undefined;
  requested: string;
}) => {
  const recorded =
    target === "task" ? taskWorktreeOf(session, requested) : undefined;

  return [
    ...new Set([
      path.resolve(cwd),
      path.resolve(repositoryRoot),
      ...(recorded === undefined || recorded === ""
        ? []
        : [path.resolve(session, recorded)]),
    ]),
  ];
};

/** A baseline that is lost after a native launch, unreadable or malformed reads as unavailable with its reason, so the round keeps its replies. */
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
  { deps, session, dir, dirs }: CheckoutCheck,
  generation: number
) => {
  const file = baselineFileFor(dir, generation);

  if (fs.existsSync(file)) {
    return;
  }

  fs.mkdirSync(reviewGenerationDirectory(dir, generation), { recursive: true });

  try {
    const baseline = await captureCheckouts(deps, dirs, session);
    writeJsonAtomic(file, baseline);
  } catch (error) {
    writeJsonAtomic(file, UNAVAILABLE(errorMessage(error)));
  }
};

export const compareForRound = async (
  { deps, session, dir, dirs }: CheckoutCheck,
  generation: number
): Promise<RepositoryComparison> => {
  const read = readBaseline(dir, generation);

  if (read.state === "absent") {
    return {};
  }

  if (read.state === "unavailable") {
    return { repositoryCheck: read };
  }

  try {
    return await compareCheckouts(deps, read.baseline, dirs, session);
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
      /* the start still publishes the generation */
    }
  }
};
