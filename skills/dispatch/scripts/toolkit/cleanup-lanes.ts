import fs from "node:fs";
import path from "node:path";

import { isNonBlank, isRecord } from "../lib/json.ts";
import { writeAtomic } from "../lib/node-fs-ext.ts";
import { statePath, stateRel } from "../lib/session-paths.ts";
import { readRepositoryFile } from "./contained-path.ts";
import { isGitObjectId } from "./domain/ids.ts";
import { isTestPath } from "./domain/plan-lint.ts";
import type { PlanCriterion } from "./domain/types.ts";
import { matchesDeclared } from "./evidence.ts";
import { splitPaths } from "./git.ts";
import {
  integrationClosedOrDelivered,
  integrationRecord,
} from "./integration-state.ts";
import { present } from "./narrow.ts";
import { ToolError } from "./output.ts";
import { isPhase } from "./records.ts";
import type { Fold } from "./records.ts";

// Pure lane rules for `brief test-cleanup` and `worktree commit`: they plan file-disjoint lanes, keep lane state under `.state/cleanup/`, validate worker reports and fold them into one cleanup object. They run no Git; callers pass Git facts in.

// SECTION: Cleanup-owned paths

/** The paths a cleanup worker may edit: test-like paths and every declared `Tests:` path, the rule that `--helper-cleanup` also applies. */
export const isCleanupOwned = (
  file: string,
  criteria: readonly Pick<PlanCriterion, "tests">[]
) =>
  isTestPath(file) ||
  matchesDeclared(
    file,
    criteria.flatMap((criterion) => criterion.tests)
  );

/** The dirty paths that no cleanup worker may leave behind, so a commit never stages them. */
export const nonCleanupPaths = (
  dirty: readonly string[],
  criteria: readonly Pick<PlanCriterion, "tests">[]
) => dirty.filter((file) => !isCleanupOwned(file, criteria));

// SECTION: Lane plan

// A diff above this many changed test lines splits into lanes, so no worker reads more than a lane's share.
const LANE_LINE_THRESHOLD = 800;
const MAX_DIFF_LANES = 5;
const SWEEP = "sweep";

// A relaunch recovers a dropped worker; a second miss repeats the same input, so the lane closes as a concern instead.
const MAX_ATTEMPTS = 2;

interface Attempt {
  /** The session-wide attempt number. */
  n: number;
  /** Session-relative, forward-slash report path. */
  report: string;
}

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

/** The lane, or null unless it has the id and kind its position fixes and every attempt names its own report path. */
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

  const attempts: Attempt[] = [];

  const recorded: unknown[] = value["attempts"];

  for (const attempt of recorded) {
    if (
      !isRecord(attempt) ||
      !isCount(attempt["n"]) ||
      attempt["report"] !== attemptReport(id, attempt["n"])
    ) {
      return null;
    }

    attempts.push({ n: attempt["n"], report: attempt["report"] });
  }

  return { id, kind, paths: value["paths"], attempts } satisfies CleanupLane;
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

const writeManifest = (session: string, manifest: LaneManifest) => {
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

  writeManifest(session, manifest);

  return manifest;
};

export type LaneStateRead =
  | { kind: "none" }
  | { kind: "stale" }
  | { kind: "fault" }
  | { kind: "active" | "committed"; manifest: LaneManifest };

/**
 * Classifies the lane state against the current opening, base and HEAD; the first match wins:
 * `none` (no folder), `stale` (deleted here: a cleanup record after the opening consumed the manifest, meaning its `from` is the manifest head or no manifest exists, the opening is closed or delivered, or another opening is current),
 * `committed` (the cleanup commit exists and awaits its record: kept for a commit retry), `fault` (unreadable, malformed or bound elsewhere), `active`.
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
    integrationClosedOrDelivered(fold) ||
    fold.records.some(
      (row) =>
        row.seq > opening.seq &&
        isPhase(row, "integrate", "test-cleanup") &&
        (!manifest || row.data["from"] === manifest.head)
    ) ||
    (manifest && manifest.openingSeq !== opening.seq)
  ) {
    deleteLaneState(session);

    return { kind: "stale" };
  }

  if (!manifest || manifest.base !== opening.data["base"]) {
    return { kind: "fault" };
  }

  if (manifest.head === head) {
    return { kind: "active", manifest };
  }

  const moved = await readHead();

  return moved.trailer && moved.parent === manifest.head
    ? { kind: "committed", manifest }
    : { kind: "fault" };
};

// SECTION: Lane reports

export interface CleanupCounts {
  removed: string[];
  deleted: number;
  merged: number;
}

/** What a cleanup commit rejects in the single-worker payload. */
export const CLEANUP_OBJECT_HINT =
  'input requires a readable test-cleanup JSON object: {"removed": ["SC<n>"], "deleted": <count>, "merged": <count>}';

/** The cleanup object with exactly `removed`, `deleted` and `merged`, its `removed` sorted; undefined for any other shape. */
export const cleanupObject = (value: unknown): CleanupCounts | undefined => {
  if (
    !isRecord(value) ||
    Object.keys(value).toSorted().join(",") !== "deleted,merged,removed"
  ) {
    return undefined;
  }

  const { removed, deleted, merged } = value;

  return Array.isArray(removed) &&
    removed.every(isNonBlank) &&
    new Set(removed).size === removed.length &&
    isCount(deleted) &&
    isCount(merged)
    ? { removed: removed.toSorted(), deleted, merged }
    : undefined;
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

/** The counts of a valid report, or why the report leaves its lane unfinished. */
const readReport = (
  session: string,
  relative: string,
  planIds: readonly string[]
):
  | { cleanup: CleanupCounts; problem: null }
  | { cleanup: null; problem: string } => {
  const text = readRepositoryFile(session, relative);

  if (text === null) {
    return { cleanup: null, problem: `report ${relative} is unreadable` };
  }

  if (
    text
      .split(/\r?\n/u)
      .find((line) => line.trim() !== "")
      ?.trim() !== "Status: DONE"
  ) {
    return {
      cleanup: null,
      problem: `report ${relative} lacks the first line "Status: DONE"`,
    };
  }

  const body = trailingJsonBlock(text);

  if (body === undefined) {
    return {
      cleanup: null,
      problem: `report ${relative} has no cleanup JSON block`,
    };
  }

  let counts: CleanupCounts | undefined;

  try {
    counts = cleanupObject(JSON.parse(body));
  } catch {
    // A body that fails JSON.parse is the same defect as one that fails the cleanup shape.
  }

  if (!counts) {
    return {
      cleanup: null,
      problem: `report ${relative} cleanup JSON is unparsable`,
    };
  }

  const unknown = counts.removed.find((id) => !planIds.includes(id));

  return unknown === undefined
    ? { cleanup: counts, problem: null }
    : {
        cleanup: null,
        problem: `report ${relative} removes unknown criterion ${unknown}`,
      };
};

interface LaneProgress {
  lane: CleanupLane;
  report: string | null;
  cleanup: CleanupCounts | null;
  problem: string | null;
  /** The lane used its attempts without a valid report; it counts as finished and yields no counts. */
  capped: boolean;
  finished: boolean;
}

/** Each lane's current report: a lane finishes on a valid current report, and the sweep only when it also postdates every diff-lane attempt. A lane whose latest attempt is its second and has no valid report is capped and finished too. */
const laneProgress = (
  session: string,
  manifest: LaneManifest,
  planIds: readonly string[]
): LaneProgress[] => {
  const lastDiffAttempt = Math.max(
    0,
    ...manifest.lanes
      .filter((lane) => lane.kind === "diff")
      .map((lane) => lane.attempts.at(-1)?.n ?? 0)
  );

  return manifest.lanes.map((lane) => {
    const attempt = lane.attempts.at(-1);

    if (!attempt) {
      return {
        lane,
        report: null,
        cleanup: null,
        problem: null,
        capped: false,
        finished: false,
      };
    }

    const read = readReport(session, attempt.report, planIds);

    const capped =
      read.cleanup === null && lane.attempts.length >= MAX_ATTEMPTS;

    return {
      lane,
      report: attempt.report,
      ...read,
      capped,
      finished:
        capped ||
        (read.cleanup !== null &&
          (lane.kind === "diff" || attempt.n > lastDiffAttempt)),
    };
  });
};

/** One warning per lane whose current report is invalid; a capped lane's warning says so. */
const laneWarnings = (progress: readonly LaneProgress[]) =>
  progress.flatMap(({ lane, problem, capped }) =>
    problem === null
      ? []
      : [
          capped
            ? `${lane.id}: capped after ${MAX_ATTEMPTS} attempts: ${problem}`
            : `${lane.id}: ${problem}`,
        ]
  );

export interface LaneLaunch {
  id: string;
  kind: CleanupLane["kind"];
  paths: string[];
  attempt: number;
  /** Absolute path the worker writes its report to. */
  reportPath: string;
}

/** The next unfinished lane in lane order, recorded as a new attempt with a fresh report path; null with every current report path once all lanes finished. A capped lane counts as finished. Each invalid current report adds one warning. */
export const launchNextLane = (
  session: string,
  manifest: LaneManifest,
  planIds: readonly string[]
) => {
  const progress = laneProgress(session, manifest, planIds);

  const warnings = laneWarnings(progress);

  const pending = progress.find(({ finished }) => !finished);

  if (!pending) {
    return {
      lane: null,
      reports: progress.map(({ report }) => present(report, "lane report")),
      warnings,
    };
  }

  const { lane } = pending;

  const attempt = {
    n: manifest.next,
    report: attemptReport(lane.id, manifest.next),
  };

  writeManifest(session, {
    ...manifest,
    next: attempt.n + 1,
    lanes: manifest.lanes.map((entry) =>
      entry === lane
        ? { ...lane, attempts: [...lane.attempts, attempt] }
        : entry
    ),
  });

  return {
    lane: {
      id: lane.id,
      kind: lane.kind,
      paths: lane.paths,
      attempt: attempt.n,
      reportPath: path.resolve(session, attempt.report),
    } satisfies LaneLaunch,
    reports: [],
    warnings,
  };
};

// SECTION: Commit payload

const invalidInput = (message: string) =>
  new ToolError(1, "invalid-input", message);

const RERUN = "rerun `brief test-cleanup`";

/** The one cleanup object a commit records, with the warnings that ride only its result. Outside lane mode the payload is the single object; in lane mode it is the array of every lane's current report path, in any order, from a manifest bound to `from`, folded to summed counts and the sweep's `removed`. A capped diff lane adds no counts; a capped sweep takes the union of the finished diff lanes' `removed`. */
export const resolveCleanup = (
  session: string,
  state: LaneStateRead,
  payload: unknown,
  from: string,
  planIds: readonly string[]
) => {
  if (state.kind === "none" || state.kind === "stale") {
    const single = cleanupObject(payload);

    if (!single) {
      throw invalidInput(CLEANUP_OBJECT_HINT);
    }

    return { counts: single, warnings: [] };
  }

  if (state.kind === "fault" || state.manifest.head !== from) {
    throw invalidInput(`The lane state does not match this checkout; ${RERUN}`);
  }

  const progress = laneProgress(session, state.manifest, planIds);

  const current = progress
    .map(({ report }) => report ?? "")
    .toSorted(byCodeUnit);

  if (
    !isPathList(payload) ||
    payload.toSorted(byCodeUnit).join("\n") !== current.join("\n")
  ) {
    throw invalidInput(
      `Lane mode takes the array of every lane's current report path; ${RERUN} and pass its reports`
    );
  }

  const unfinished = progress.find(({ finished }) => !finished);

  if (unfinished) {
    throw invalidInput(
      `Lane ${unfinished.lane.id} is unfinished${unfinished.problem === null ? "" : `: ${unfinished.problem}`}; ${RERUN}`
    );
  }

  const sweep = present(progress.at(-1), "sweep progress").cleanup;

  const removed = sweep
    ? sweep.removed
    : [
        ...new Set(progress.flatMap(({ cleanup }) => cleanup?.removed ?? [])),
      ].toSorted();

  return {
    counts: {
      removed,
      deleted: sum(progress.map(({ cleanup }) => cleanup?.deleted ?? 0)),
      merged: sum(progress.map(({ cleanup }) => cleanup?.merged ?? 0)),
    },
    warnings: laneWarnings(progress),
  };
};
