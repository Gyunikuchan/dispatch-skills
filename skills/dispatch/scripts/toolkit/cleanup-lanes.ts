import fs from "node:fs";
import path from "node:path";

import { isNonBlank, isRecord } from "../lib/json.ts";
import { writeAtomic } from "../lib/node-fs-ext.ts";
import { statePath, stateRel } from "../lib/session-paths.ts";
import { readRepositoryFile } from "./contained-path.ts";
import { isGitObjectId } from "./domain/ids.ts";
import { isCleanupOwned } from "./evidence.ts";
import type { CleanupScope } from "./evidence.ts";
import { splitPaths } from "./git.ts";
import type { HandlerContext, NativeFailure } from "./handler.ts";
import { readFailures } from "./input.ts";
import {
  integrationClosedOrDelivered,
  integrationRecord,
  openingRows,
} from "./integration-state.ts";
import { present } from "./narrow.ts";
import { ToolError } from "./output.ts";
import type { Fold } from "./records.ts";

// Pure lane rules for `brief test-cleanup` and `worktree commit`: they plan file-disjoint lanes, keep lane state under `.state/cleanup/`, validate worker reports and fold them into one cleanup object. They run no Git; callers pass Git facts in.

// SECTION: Cleanup-owned paths

/** The dirty paths that no cleanup worker may leave behind, so a commit never stages them. */
export const nonCleanupPaths = (
  dirty: readonly string[],
  scope: CleanupScope
) => dirty.filter((file) => !isCleanupOwned(file, scope));

// SECTION: Lane plan

// A diff above this many changed test lines splits into lanes, so no worker reads more than a lane's share.
const LANE_LINE_THRESHOLD = 800;
const MAX_DIFF_LANES = 5;
const SWEEP = "sweep";

// A relaunch recovers a dropped worker; a second miss repeats the same input, so the lane closes as a concern instead.
const MAX_ATTEMPTS = 2;

type Attempt = {
  /** The session-wide attempt number. */
  n: number;
  /** Session-relative, forward-slash report path. */
  report: string;
  /** ISO time of the launch, which a resume shows so the host can judge the worker handle. */
  launchedAt: string;
} & (
  | { state: "launched" }
  // The counts stay with a settled attempt, so a report that goes missing later cannot reopen a finished lane.
  | { state: "settled"; cleanup: CleanupCounts }
  | { state: "failed"; reason: string }
);

export interface CleanupLane {
  id: string;
  kind: "diff" | "sweep";
  paths: string[];
  attempts: Attempt[];
}

export interface LaneManifest {
  openingSeq: number;
  base: string;
  head: string;
  /** The next attempt number. */
  next: number;
  lanes: CleanupLane[];
}

interface Bin {
  lines: number;
  paths: string[];
}

const byCodeUnit = (a: string, b: string) => Number(a > b) - Number(a < b);

const sum = (values: Iterable<number>) => {
  let total = 0;

  for (const value of values) {
    total += value;
  }

  return total;
};

const COUNT = /^(?:\d+|-)$/u;

/** Changed lines per path from `git diff --numstat --no-renames -z` output; a binary entry counts 1. */
const numstatLines = (numstat: string) => {
  const lines = new Map<string, number>();

  for (const entry of splitPaths(numstat)) {
    const [added = "", deleted = "", ...rest] = entry.split("\t");
    const file = rest.join("\t");

    if (!COUNT.test(added) || !COUNT.test(deleted) || !file) {
      throw new ToolError(2, "fault", "Unreadable numstat entry");
    }

    // A binary entry reports "-" for both counts.
    lines.set(file, added === "-" ? 1 : Number(added) + Number(deleted));
  }

  return lines;
};

/** The diff lanes for the cleanup-owned paths of the integration delta, or null when one worker handles them. Numstat is read only for two or more paths. */
export const planLanes = async (
  testPaths: readonly string[],
  readNumstat: () => Promise<string>
): Promise<CleanupLane[] | null> => {
  if (testPaths.length <= 1) {
    return null;
  }

  const counted = numstatLines(await readNumstat());

  const sized = testPaths.map((file) => ({
    file,
    lines: counted.get(file) ?? 0,
  }));

  const total = sum(sized.map(({ lines }) => lines));

  if (total <= LANE_LINE_THRESHOLD) {
    return null;
  }

  const count = Math.min(
    MAX_DIFF_LANES,
    testPaths.length,
    Math.max(2, Math.ceil(total / LANE_LINE_THRESHOLD))
  );

  const bins = Array.from({ length: count }, (): Bin => ({
    lines: 0,
    paths: [],
  }));

  for (const { file, lines } of sized.toSorted(
    (a, b) => b.lines - a.lines || byCodeUnit(a.file, b.file)
  )) {
    // Fewest lines first, an empty lane before a filled one at equal lines, then the lowest lane, so a zero-line path never leaves a lane empty.
    const [first] = bins.toSorted(
      (a, b) =>
        a.lines - b.lines ||
        Number(a.paths.length > 0) - Number(b.paths.length > 0)
    );

    const bin = present(first, "lane bin");

    bin.lines += lines;
    bin.paths.push(file);
  }

  return bins.map((bin, index) => ({
    id: `L${index + 1}`,
    kind: "diff",
    paths: bin.paths.toSorted(byCodeUnit),
    attempts: [],
  }));
};

// SECTION: Lane state

const cleanupDir = (session: string) => statePath(session, "cleanup");

const manifestFile = (session: string) =>
  statePath(session, "cleanup", "manifest.json");

const attemptReport = (id: string, n: number) =>
  stateRel("cleanup", `${id}-${n}.report.md`);

const isCount = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

const isPathList = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every(isNonBlank);

/** The attempt, or null unless it names its own report path and holds what its state needs. */
const parseAttempt = (value: unknown, id: string): Attempt | null => {
  if (!isRecord(value)) {
    return null;
  }

  const { n, report, state, launchedAt, cleanup, reason } = value;

  if (
    !isCount(n) ||
    report !== attemptReport(id, n) ||
    !isNonBlank(launchedAt)
  ) {
    return null;
  }

  const head = { n, report, launchedAt };

  if (state === "launched") {
    return { ...head, state };
  }

  if (state === "settled") {
    const counts = cleanupObject(cleanup);

    return counts ? { ...head, state, cleanup: counts } : null;
  }

  return state === "failed" && isNonBlank(reason)
    ? { ...head, state, reason }
    : null;
};

/** The lane, or null unless it has the id and kind its position fixes and every attempt parses. */
const parseLane = (value: unknown, id: string, kind: CleanupLane["kind"]) => {
  if (
    !isRecord(value) ||
    value["id"] !== id ||
    value["kind"] !== kind ||
    !isPathList(value["paths"]) ||
    !Array.isArray(value["attempts"])
  ) {
    return null;
  }

  const recorded: unknown[] = value["attempts"];
  const attempts = recorded.map((attempt) => parseAttempt(attempt, id));

  return attempts.every((attempt) => attempt !== null)
    ? ({ id, kind, paths: value["paths"], attempts } satisfies CleanupLane)
    : null;
};

/** The manifest, or null when the file is missing, unreadable or malformed. */
const readManifest = (session: string): LaneManifest | null => {
  let value: unknown;

  try {
    value = JSON.parse(fs.readFileSync(manifestFile(session), "utf-8"));
  } catch {
    return null;
  }

  if (
    !isRecord(value) ||
    !isCount(value["openingSeq"]) ||
    !isGitObjectId(value["base"]) ||
    !isGitObjectId(value["head"]) ||
    !isCount(value["next"]) ||
    !Array.isArray(value["lanes"]) ||
    value["lanes"].length < 3 ||
    value["lanes"].length > MAX_DIFF_LANES + 1
  ) {
    return null;
  }

  const raw: unknown[] = value["lanes"];

  const lanes = raw.map((lane, index) =>
    index === raw.length - 1
      ? parseLane(lane, SWEEP, "sweep")
      : parseLane(lane, `L${index + 1}`, "diff")
  );

  return lanes.every((lane) => lane !== null)
    ? {
        openingSeq: value["openingSeq"],
        base: value["base"],
        head: value["head"],
        next: value["next"],
        lanes,
      }
    : null;
};

export const writeLaneManifest = (session: string, manifest: LaneManifest) => {
  writeAtomic(manifestFile(session), `${JSON.stringify(manifest)}\n`);
};

/** Removes the whole cleanup folder, reports included, so a new plan never meets an old report. */
export const deleteLaneState = (session: string) => {
  fs.rmSync(cleanupDir(session), { recursive: true, force: true });
};

/** Writes the manifest of a fresh plan: the diff lanes, then the sweep lane, with no attempt yet. */
export const openLaneState = (
  session: string,
  binding: Pick<LaneManifest, "openingSeq" | "base" | "head">,
  diffLanes: readonly CleanupLane[]
) => {
  const manifest: LaneManifest = {
    ...binding,
    next: 1,
    lanes: [
      ...diffLanes,
      { id: SWEEP, kind: "sweep", paths: [], attempts: [] },
    ],
  };

  writeLaneManifest(session, manifest);

  return manifest;
};

export type LaneStateRead =
  | { kind: "none" }
  | { kind: "stale" }
  | { kind: "fault" }
  | { kind: "active" | "committed" | "moved"; manifest: LaneManifest };

/**
 * Classifies the lane state against the current opening, base and HEAD; the first match wins:
 * `none` (no folder),
 * `stale` (the caller that plans deletes it: no manifest file, a cleanup record after the opening consumed the readable manifest, meaning its `from` is the manifest head, the opening is closed or delivered, or another opening is current),
 * `fault` (the manifest cannot be read or is bound to another base: it may hide a live worker, so nothing deletes it),
 * `active` (HEAD is the planned head),
 * `committed` (the cleanup commit exists and awaits its record: kept for a commit retry), else `moved` (HEAD left the plan without a cleanup commit).
 * `readHead` runs only when HEAD moved past the manifest head.
 */
export const readLaneState = async (
  session: string,
  fold: Fold,
  head: string,
  readHead: () => Promise<{ parent: string | null; trailer: boolean }>
): Promise<LaneStateRead> => {
  if (!fs.existsSync(cleanupDir(session))) {
    return { kind: "none" };
  }

  const opening = integrationRecord(fold);
  const manifest = readManifest(session);

  if (
    !opening ||
    !fs.existsSync(manifestFile(session)) ||
    integrationClosedOrDelivered(fold) ||
    openingRows(fold, "test-cleanup").some(
      (row) => manifest?.head === row.data.from
    ) ||
    (manifest && manifest.openingSeq !== opening.seq)
  ) {
    return { kind: "stale" };
  }

  if (!manifest || manifest.base !== opening.data.base) {
    return { kind: "fault" };
  }

  if (manifest.head === head) {
    return { kind: "active", manifest };
  }

  const moved = await readHead();

  return {
    kind:
      moved.trailer && moved.parent === manifest.head ? "committed" : "moved",
    manifest,
  };
};

// SECTION: Lane reports

export interface CleanupCounts {
  deleted: number;
  merged: number;
}

/** What a cleanup commit rejects in the single-worker payload. */
export const CLEANUP_OBJECT_HINT =
  'input requires a readable test-cleanup JSON object: {"deleted": <count>, "merged": <count>}';

/** The cleanup object with exactly `deleted` and `merged`; undefined for any other shape. */
export const cleanupObject = (value: unknown): CleanupCounts | undefined => {
  if (
    !isRecord(value) ||
    Object.keys(value).toSorted().join(",") !== "deleted,merged"
  ) {
    return undefined;
  }

  const { deleted, merged } = value;

  return isCount(deleted) && isCount(merged) ? { deleted, merged } : undefined;
};

/** The body of the report's last ```` ```json ```` block, or undefined when none opens or closes or text other than whitespace follows it; fence lines match when trimmed, so padding and CRLF pass. */
const trailingJsonBlock = (text: string) => {
  const lines = text.split(/\r?\n/u);
  const open = lines.findLastIndex((line) => line.trim() === "```json");

  const close = lines.findIndex(
    (line, index) => index > open && line.trim() === "```"
  );

  return open === -1 ||
    close === -1 ||
    lines.slice(close + 1).some((line) => line.trim() !== "")
    ? undefined
    : lines.slice(open + 1, close).join("\n");
};

const invalidInput = (message: string) =>
  new ToolError(1, "invalid-input", message);

type Move = (
  | { state: "settled"; cleanup: CleanupCounts }
  | { state: "failed"; reason: string }
  | { state: "launched" }
) & { diagnostic?: string };

/** What the report of a launched attempt says. A missing report and one that is present but no valid terminal report both leave the attempt open; the second adds a diagnostic. */
const readReport = (session: string, relative: string): Move => {
  const text = readRepositoryFile(session, relative);

  if (text === null) {
    return { state: "launched" };
  }

  const status = text
    .split(/\r?\n/u)
    .find((line) => line.trim() !== "")
    ?.trim();

  if (status === "Status: BLOCKED" || status === "Status: NEEDS_CONTEXT") {
    return { state: "failed", reason: `report ${relative} has ${status}` };
  }

  const diagnostic = (problem: string): Move => ({
    state: "launched",
    diagnostic: `report ${relative} ${problem}`,
  });

  if (status !== "Status: DONE") {
    return diagnostic(
      'lacks a first line "Status: DONE", "Status: BLOCKED" or "Status: NEEDS_CONTEXT"'
    );
  }

  const body = trailingJsonBlock(text);

  if (body === undefined) {
    return diagnostic("has no cleanup JSON block");
  }

  let counts: CleanupCounts | undefined;

  try {
    counts = cleanupObject(JSON.parse(body));
  } catch {
    // A body that fails JSON.parse is the same defect as one that fails the cleanup shape.
  }

  return counts
    ? { state: "settled", cleanup: counts }
    : diagnostic("cleanup JSON is unparsable");
};

interface OpenLane {
  id: string;
  attempt: number;
  /** Absolute path the worker writes its report to. */
  reportPath: string;
  launchedAt: string;
  diagnostic?: string;
}

/** The reason that closed a lane without counts: its last attempt failed and no attempt is left. */
const cappedReason = ({ attempts }: CleanupLane) => {
  const last = attempts.at(-1);

  return last?.state === "failed" && attempts.length >= MAX_ATTEMPTS
    ? last.reason
    : undefined;
};

const finished = (lane: CleanupLane) =>
  lane.attempts.at(-1)?.state === "settled" || cappedReason(lane) !== undefined;

const LANE_KEY = /^(?:L[1-9]\d*|sweep)@[1-9]\d*$/u;

/** The `--lane-failed` reports of a brief call: `attempt` holds `<lane-id>@<attempt>`. */
export const readLaneFailures = (ctx: HandlerContext) => {
  const failures = readFailures(
    ctx,
    "lane-failed",
    "<lane-id>@<attempt>=<reason>",
    LANE_KEY
  );

  if (new Set(failures.map(({ attempt }) => attempt)).size < failures.length) {
    throw new ToolError(
      1,
      "invalid-input",
      "--lane-failed names a lane attempt twice"
    );
  }

  return failures;
};

/**
 * The one rule that moves attempts. A launched attempt settles on a report with first line `Status: DONE` and a readable count block, and fails on `Status: BLOCKED` or `Status: NEEDS_CONTEXT`; any other state of its report keeps it open. Then each `--lane-failed` key closes the open attempt it names, and a key that names none refuses before any change. Age never closes an attempt, because only the host knows that a worker ended.
 * It reads reports and writes nothing: the brief call stores the result, the commit and the resume only use it.
 */
export const readLanes = (
  session: string,
  manifest: LaneManifest,
  failures: readonly NativeFailure[] = []
) => {
  const keys: string[] = [];
  const open: OpenLane[] = [];
  const warnings: string[] = [];

  const lanes = manifest.lanes.map((lane) => ({
    ...lane,
    attempts: lane.attempts.map((attempt): Attempt => {
      if (attempt.state !== "launched") {
        return attempt;
      }

      const { diagnostic, ...move } = readReport(session, attempt.report);

      if (move.state !== "launched") {
        return { ...attempt, ...move };
      }

      const key = `${lane.id}@${attempt.n}`;
      const hit = failures.find(({ attempt: named }) => named === key);

      keys.push(key);

      if (diagnostic !== undefined) {
        warnings.push(`${lane.id}: ${diagnostic}`);
      }

      if (hit) {
        return { ...attempt, state: "failed", reason: hit.reason };
      }

      open.push({
        id: lane.id,
        attempt: attempt.n,
        reportPath: path.resolve(session, attempt.report),
        launchedAt: attempt.launchedAt,
        ...(diagnostic !== undefined && { diagnostic }),
      });

      return attempt;
    }),
  }));

  const unknown = failures.filter(({ attempt }) => !keys.includes(attempt));

  if (unknown.length > 0) {
    throw invalidInput(
      `--lane-failed names no open attempt: ${unknown.map(({ attempt }) => attempt).join(", ")}; open attempts: ${keys.join(", ") || "none"}`
    );
  }

  return {
    manifest: { ...manifest, lanes },
    open,
    warnings: [
      ...warnings,
      ...lanes.flatMap((lane) => {
        const reason = cappedReason(lane);

        return reason === undefined
          ? []
          : [`${lane.id}: capped after ${MAX_ATTEMPTS} attempts: ${reason}`];
      }),
    ],
  };
};

export type LaneLaunch = Pick<CleanupLane, "id" | "kind" | "paths"> & {
  attempt: number;
  reportPath: string;
};

/** The lanes that may start now, recorded as `launched` attempts with fresh report paths; none while any attempt is open. The unfinished diff lanes go first in lane order up to `width`, and the sweep starts alone once every diff lane is finished. */
export const launchWave = (
  session: string,
  manifest: LaneManifest,
  width: number,
  launchedAt: string
) => {
  const unfinished = manifest.lanes.filter((lane) => !finished(lane));
  const diff = unfinished.filter(({ kind }) => kind === "diff");

  const waiting = manifest.lanes.some(
    ({ attempts }) => attempts.at(-1)?.state === "launched"
  );

  const ready = diff.length > 0 ? diff.slice(0, width) : unfinished;
  const wave = waiting ? [] : ready;

  const starting = new Set(wave);
  const launches: LaneLaunch[] = [];
  let { next } = manifest;

  const lanes = manifest.lanes.map((lane) => {
    if (!starting.has(lane)) {
      return lane;
    }

    const attempt = {
      n: next,
      report: attemptReport(lane.id, next),
      launchedAt,
      state: "launched",
    } satisfies Attempt;

    next += 1;
    launches.push({
      id: lane.id,
      kind: lane.kind,
      paths: lane.paths,
      attempt: attempt.n,
      reportPath: path.resolve(session, attempt.report),
    });

    return { ...lane, attempts: [...lane.attempts, attempt] };
  });

  return { manifest: { ...manifest, next, lanes }, lanes: launches };
};

/** The session-relative path of each lane's current report, in lane order. */
export const currentReports = ({ lanes }: LaneManifest) =>
  lanes.map(({ attempts }) => attempts.at(-1)?.report ?? "");

// SECTION: Commit payload

const RERUN = "rerun `brief test-cleanup`";

/** The refusal for a manifest that cannot be read: it may hide a live worker, so only the host can clear it. */
export const unreadableLaneState = (session: string) =>
  new ToolError(
    1,
    "invalid-record",
    `The lane manifest in ${cleanupDir(session)} cannot be read, so a worker of an earlier run may still edit the checkout. Confirm that no earlier worker runs, delete that folder and call \`brief test-cleanup\` again, which plans from the first lane; edits in the checkout stay`
  );

/** The refusal of `--lane-failed` when no lane manifest exists. */
export const noLaneManifest = () =>
  invalidInput(
    "--lane-failed applies to a lane cleanup, and this call has no lane manifest"
  );

/** The one cleanup object a commit records, with the warnings that ride only its result. Outside lane mode the payload is the single object; in lane mode it is the array of every lane's current report path, in any order, from a manifest bound to `from`, folded to summed counts by the report rule of `readLanes`. A capped lane adds no counts. */
export const resolveCleanup = (
  session: string,
  state: LaneStateRead,
  payload: unknown,
  from: string
) => {
  if (state.kind === "none" || state.kind === "stale") {
    const single = cleanupObject(payload);

    if (!single) {
      throw invalidInput(CLEANUP_OBJECT_HINT);
    }

    return { counts: single, warnings: [] };
  }

  if (state.kind === "fault") {
    throw unreadableLaneState(session);
  }

  if (state.manifest.head !== from) {
    throw invalidInput(`The lane state does not match this checkout; ${RERUN}`);
  }

  const { manifest, open, warnings } = readLanes(session, state.manifest);
  const current = currentReports(manifest).toSorted(byCodeUnit);

  if (
    !isPathList(payload) ||
    payload.toSorted(byCodeUnit).join("\n") !== current.join("\n")
  ) {
    throw invalidInput(
      `Lane mode takes the array of every lane's current report path; ${RERUN} and pass its reports`
    );
  }

  const unfinished = manifest.lanes.find((lane) => !finished(lane));

  if (unfinished) {
    const diagnostic = open.find(({ id }) => id === unfinished.id)?.diagnostic;

    throw invalidInput(
      `Lane ${unfinished.id} is unfinished${diagnostic === undefined ? "" : `: ${diagnostic}`}; ${RERUN}`
    );
  }

  const counts = manifest.lanes.flatMap(({ attempts }) =>
    attempts.flatMap((attempt) =>
      attempt.state === "settled" ? [attempt.cleanup] : []
    )
  );

  return {
    counts: {
      deleted: sum(counts.map(({ deleted }) => deleted)),
      merged: sum(counts.map(({ merged }) => merged)),
    },
    warnings,
  };
};
