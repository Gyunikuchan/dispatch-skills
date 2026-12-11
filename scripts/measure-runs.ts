// Matched measurement: reads finished session folders and host transcripts, then writes a per-pair comparison.
// Reads only; the sole writes are comparison.json and comparison.md in --out.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

import {
  nodeErrorCode,
  stripBom,
  within,
} from "../skills/dispatch/scripts/lib/fs-ext.ts";
import { isRecord } from "../skills/dispatch/scripts/lib/json.ts";
import { isPlatformId } from "../skills/dispatch/scripts/lib/platform-registry.ts";
import { orchestratorFor } from "../skills/dispatch/scripts/lib/platform.ts";
import {
  formatCost,
  resolvePricing,
} from "../skills/dispatch/scripts/lib/pricing.ts";
import type {
  CostReason,
  Pricer,
} from "../skills/dispatch/scripts/lib/pricing.ts";
import {
  statePath,
  stateRel,
} from "../skills/dispatch/scripts/lib/session-paths.ts";
import {
  readManifest,
  validSessionId,
} from "../skills/dispatch/scripts/lib/session.ts";
import { ToolError } from "../skills/dispatch/scripts/lib/tool-error.ts";
import { USAGE_ADAPTERS } from "../skills/dispatch/scripts/lib/usage/adapters.ts";
import { nodeHostUsageFs } from "../skills/dispatch/scripts/lib/usage/index.ts";
import type { HostUsageFacts } from "../skills/dispatch/scripts/lib/usage/rows.ts";
import {
  CAPTURE_FAILURE_SUFFIX,
  diagnosticSubject,
} from "../skills/dispatch/scripts/toolkit/diagnostics-capture.ts";
import {
  isCaptureShape,
  sessionFacts,
} from "../skills/dispatch/scripts/toolkit/diagnostics.ts";
import { sanitizeFacts } from "../skills/dispatch/scripts/toolkit/domain/diagnostics-gates.ts";
import {
  billedTokens,
  costCoverage,
  efficiencyOf,
} from "../skills/dispatch/scripts/toolkit/domain/diagnostics-model.ts";
import {
  formatDuration,
  reviewKey,
} from "../skills/dispatch/scripts/toolkit/domain/diagnostics-types.ts";
import {
  isCriterionId,
  isGitObjectId,
} from "../skills/dispatch/scripts/toolkit/domain/ids.ts";
import { CRITERION_STATES } from "../skills/dispatch/scripts/toolkit/evidence.ts";
import type { CliDeps } from "../skills/dispatch/scripts/toolkit/handler.ts";
import { foldLedger } from "../skills/dispatch/scripts/toolkit/ledger.ts";
import { resultFilePattern } from "../skills/dispatch/scripts/toolkit/output.ts";
import {
  reviewDirectory,
  reviewRoot,
  reviewRoundEntries,
} from "../skills/dispatch/scripts/toolkit/review-state.ts";

// SECTION: Types
export interface PairSide {
  label: string;
  session: string;
  host: string;
  nativeId?: string;
  reportComplete?: string;
}

export interface Pair {
  name: string;
  sides: PairSide[];
}

export interface PairsFile {
  pricing?: string;
  pairs: Pair[];
  confounds: string[];
}

export interface MeasureOptions {
  baseDir: string;
  home: string;
  env: NodeJS.ProcessEnv;
  pricing: { path: string; text: string };
}

export type PathForm = "canonical" | "as-given";

export interface DenialCounts {
  config: number;
  hook: number;
  other: number;
}

export type Denials =
  | (DenialCounts & { inWindow: DenialCounts })
  | { unavailable: string };

export interface PerRound {
  review: string;
  round: number;
  calls?: number;
  hostTokens?: number;
  hostTurns?: number;
}

type CostCoverage = ReturnType<typeof costCoverage>;

type VerificationState = (typeof CRITERION_STATES)[number];

type Verification = Record<VerificationState, number> & {
  criteria: { id: string; state: VerificationState }[];
};

type Efficiency = Omit<ReturnType<typeof efficiencyOf>, "responses"> & {
  verification: Verification | null;
};

export interface WallClock {
  startMs: number | null;
  endMs: number | null;
  elapsedMs: number | null;
  // True when trailing activity may follow the end; the elapsed time is then a minimum.
  lowerBound: boolean;
  limits: string[];
}

export interface SideResult {
  label: string;
  session: string;
  host: string;
  nativeId: string;
  window: { startMs: number; endMs: number; pathForm: PathForm };
  wallClock: WallClock;
  toolCall: { ms: number | null; untimed: number };
  rounds: { total: number; byReview: Record<string, number> };
  perRound: PerRound[];
  hostTokens?: number;
  denials: Denials;
  cost: {
    low: number;
    high: number;
    priced: boolean;
    reasons: string[];
    partial: boolean;
    pricedUnits: number;
    unpricedUnits: number;
    coverage: CostCoverage["coverage"];
    rateBasis: CostCoverage["rateBasis"];
  };
  unavailable: string[];
  efficiency: Efficiency;
}

/** A side left out of its pair because its session folder is refused as legacy. */
export interface SkippedSide {
  pair: string;
  side: string;
  reason: string;
}

export interface Comparison {
  pricing: { path: string; asOf: string };
  generatedAt: string;
  pairs: {
    name: string;
    sides: SideResult[];
    comparisonLimits: string[];
  }[];
  skipped: SkippedSide[];
  confounds: string[];
}

const DEFAULT_PRICING = "skills/dispatch/references/pricing.json";
const OUTCOME = "measured";
const USAGE = "Usage: node scripts/measure-runs.ts <pairs.json> --out <dir>\n";

const isStringValue = (value: unknown): value is string =>
  typeof value === "string";

const isMissing = (error: unknown) =>
  ["ENOENT", "ENOTDIR"].includes(nodeErrorCode(error) ?? "");

const readErrorReason = (error: unknown) =>
  `read-error:${nodeErrorCode(error) ?? "EUNKNOWN"}`;

const roundKey = (review: string, round: number) => `${review}\u0000${round}`;

// NOTE: these prefixes are the contract between measureSide and the markdown flags; renderComparison matches on them.
const CALLS_PARTIAL = "perRound calls partial:";
const HOST_TOKENS_PARTIAL = "hostTokens partial:";

// SECTION: Input

const sideOf = (value: unknown, where: string) => {
  if (!isRecord(value)) {
    throw new Error(`${where} must be an object`);
  }

  const { label, session, host, nativeId, reportComplete } = value;

  if (
    !isStringValue(label) ||
    !isStringValue(session) ||
    !isStringValue(host)
  ) {
    throw new Error(`${where} needs label, session and host strings`);
  }

  // oxlint-disable-next-line eslint/no-empty-function -- probe call; the empty callback is never invoked for known hosts.
  if (orchestratorFor(host, () => {}) === null) {
    throw new Error(`${where} host is not a known host: ${host}`);
  }

  if (nativeId !== undefined && !isStringValue(nativeId)) {
    throw new Error(`${where} nativeId must be a string`);
  }

  return {
    label,
    session,
    host,
    ...(isStringValue(nativeId) && { nativeId }),
    ...(isStringValue(reportComplete) && { reportComplete }),
  };
};

const pairOf = (value: unknown, where: string) => {
  if (!isRecord(value)) {
    throw new Error(`${where} must be an object`);
  }

  const name: unknown = value["name"];
  const sides: unknown = value["sides"];

  if (!isStringValue(name) || !name || !Array.isArray(sides) || !sides.length) {
    throw new Error(`${where} needs a name and a non-empty sides array`);
  }

  return {
    name,
    sides: sides.map((side: unknown, index: number) =>
      sideOf(side, `${where} sides[${index}]`)
    ),
  };
};

/** Validates pairs.json; a relative `session` resolves later against the pairs.json folder. */
export const parsePairs = (input: unknown) => {
  if (!isRecord(input)) {
    throw new Error("pairs file must be an object");
  }

  const list: unknown = input["pairs"];

  if (!Array.isArray(list) || !list.length) {
    throw new Error('pairs file needs a non-empty "pairs" array');
  }

  const pricing: unknown = input["pricing"];
  const confounds: unknown = input["confounds"] ?? [];

  if (pricing !== undefined && !isStringValue(pricing)) {
    throw new Error("pricing must be a path string");
  }

  if (
    !Array.isArray(confounds) ||
    !confounds.every((line) => isStringValue(line))
  ) {
    throw new Error("confounds must be an array of strings");
  }

  return {
    ...(isStringValue(pricing) && { pricing }),
    pairs: list.map((pair: unknown, index: number) =>
      pairOf(pair, `pairs[${index}]`)
    ),
    confounds,
  };
};

// SECTION: Session facts

const RESULTS_PREFIX = `${stateRel("results")}/`;
const REPORT_RESULT = resultFilePattern("report", "complete");
const CLEANUP_RESULT = resultFilePattern("worktree", "cleanup");

const MAX_REPORT_BYTES = 1024 * 1024;

const readReportResult = (session: string, relative: string) => {
  const results = fs.realpathSync.native(statePath(session, "results"));

  const file = fs.realpathSync.native(path.join(session, relative));

  if (
    results === session ||
    !within(session, results) ||
    !within(results, file) ||
    !fs.statSync(file).isFile()
  ) {
    return null;
  }

  const fd = fs.openSync(file, "r");
  let result: unknown;

  try {
    const stat = fs.fstatSync(fd);

    if (!stat.isFile() || stat.size > MAX_REPORT_BYTES) {
      return null;
    }

    const data = Buffer.allocUnsafe(stat.size + 1);
    let read = 0;

    while (read < data.length) {
      const bytes = fs.readSync(fd, data, read, data.length - read, null);

      if (bytes === 0) {
        break;
      }

      read += bytes;
    }

    if (read !== stat.size) {
      return null;
    }

    result = JSON.parse(stripBom(data.toString("utf-8", 0, read)));
  } finally {
    fs.closeSync(fd);
  }

  return isRecord(result) ? result : null;
};

const tallyVerification = (
  // oxlint-disable-next-line anti-slop/no-unsafe-dictionary-type -- report JSON boundary; narrowing a parsed report object.
  result: Record<string, unknown>
) => {
  const { delivered, statuses } = result;

  if (
    !isRecord(delivered) ||
    !isGitObjectId(delivered["source"]) ||
    !Array.isArray(statuses)
  ) {
    return null;
  }

  const verification: Verification = {
    verified: 0,
    inspected: 0,
    manual: 0,
    waived: 0,
    missing: 0,
    criteria: [],
  };

  const seen = new Set<string>();

  for (const status of statuses) {
    if (!isRecord(status) || !isStringValue(status["criterion"])) {
      return null;
    }

    const id = status["criterion"];

    const state = CRITERION_STATES.find(
      (candidate) => candidate === status["state"]
    );

    if (
      state === undefined ||
      id === "" ||
      seen.has(id) ||
      (id !== "contract" && !isCriterionId(id))
    ) {
      return null;
    }

    seen.add(id);

    if (id === "contract") {
      continue;
    }

    verification[state] += 1;
    verification.criteria.push({ id, state });
  }

  verification.criteria.sort((a, b) => a.id.localeCompare(b.id));

  return verification;
};

const verificationOf = (session: string, relative: string | undefined) => {
  if (
    relative === undefined ||
    relative === "" ||
    !relative.startsWith(RESULTS_PREFIX) ||
    !REPORT_RESULT.test(relative.slice(RESULTS_PREFIX.length)) ||
    relative.includes("\n") ||
    relative.includes("\r")
  ) {
    return null;
  }

  try {
    const result = readReportResult(session, relative);

    if (result === null) {
      return null;
    }

    return tallyVerification(result);
  } catch {
    return null;
  }
};

const folderOf = (given: string, where: string) => {
  try {
    const folder = fs.realpathSync.native(given);

    if (fs.statSync(folder).isDirectory()) {
      return folder;
    }
  } catch (error) {
    if (!isMissing(error)) {
      throw new Error(
        `${where}: ${error instanceof Error ? error.message : String(error)}`,
        { cause: error }
      );
    }
  }

  throw new Error(`${where}: session folder missing: ${given}`);
};

const LEGACY_SESSION = "legacy-session";

const isLegacyRefusal = (error: unknown): error is ToolError =>
  error instanceof ToolError && error.reason === LEGACY_SESSION;

// NOTE: a legacy folder reaches the side loop unwrapped, because the loop skips that side and still aborts on every other refusal.
const manifestOf = (folder: string, where: string) => {
  try {
    return readManifest(folder);
  } catch (error) {
    if (isLegacyRefusal(error)) {
      throw error;
    }

    throw new Error(
      `${where}: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error }
    );
  }
};

const foldOf = (folder: string, unavailable: string[]) => {
  try {
    return foldLedger(folder);
  } catch (error) {
    unavailable.push(
      `ledger: ${error instanceof Error ? error.message : String(error)}`
    );

    return { records: [], lastSeq: 0 };
  }
};

const listDir = (dir: string) => {
  try {
    return fs.readdirSync(dir);
  } catch (error) {
    if (isMissing(error)) {
      return [];
    }

    throw error;
  }
};

const statOrNull = (file: string) => {
  try {
    return fs.statSync(file);
  } catch (error) {
    if (isMissing(error)) {
      return null;
    }

    throw error;
  }
};

// SECTION: Wall clock

const isFiniteNumber = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value);

const captureEndOf = (start: unknown, end: unknown) => {
  if (isFiniteNumber(end)) {
    return end;
  }

  return end === undefined && isFiniteNumber(start) ? start : undefined;
};

interface CaptureScan {
  times: {
    startMs: number;
    endMs: number;
    opened: boolean;
    cleanup: boolean;
  }[];
  files: number;
  malformed: number;
  opened: number;
  failures: number;
  untimed: number;
}

/** Reads each capture for its end (its start while opened), cleanup phase and timing; counts what carries no usable time. `untimed` also counts malformed captures and storage-failure markers, whose durations are unknown. */
const scanCaptures = (folder: string) => {
  const scan: CaptureScan = {
    times: [],
    files: 0,
    malformed: 0,
    opened: 0,
    failures: 0,
    untimed: 0,
  };

  const directory = statePath(folder, "diagnostics");
  let names: string[];

  try {
    names = listDir(directory).filter((name) => name.endsWith(".json"));
  } catch {
    scan.malformed += 1;

    return scan;
  }

  for (const name of names) {
    if (name.endsWith(`.json${CAPTURE_FAILURE_SUFFIX}`)) {
      scan.failures += 1;
      scan.untimed += 1;
      continue;
    }

    scan.files += 1;
    let raw: unknown;

    try {
      raw = JSON.parse(
        stripBom(fs.readFileSync(path.join(directory, name), "utf-8"))
      );
    } catch {
      scan.malformed += 1;
      scan.untimed += 1;
      continue;
    }

    if (!isCaptureShape(raw)) {
      scan.malformed += 1;
      scan.untimed += 1;
      continue;
    }

    const { capture } = raw;
    const start = isRecord(capture) ? capture["start"] : undefined;
    const end = isRecord(capture) ? capture["end"] : undefined;

    const phases: unknown[] = raw.phases;

    // An opened capture has no end yet; its start is the latest time it proves.
    const endMs = captureEndOf(start, end);

    if (endMs === undefined) {
      scan.malformed += 1;
      scan.untimed += 1;
      continue;
    }

    const opened = !isFiniteNumber(end);

    scan.times.push({
      startMs: isFiniteNumber(start) ? start : endMs,
      endMs,
      opened,
      // NOTE: an opened capture persists `phases: []` until finish, so only a completed capture can prove cleanup.
      cleanup:
        !opened &&
        phases.some(
          (phase) => isRecord(phase) && phase["key"] === "worktree-cleanup"
        ),
    });

    if (opened) {
      scan.opened += 1;
    }

    if (
      opened ||
      phases.some(
        (phase) =>
          isRecord(phase) &&
          !(isFiniteNumber(phase["wallMs"]) && phase["wallMs"] >= 0)
      )
    ) {
      scan.untimed += 1;
    }
  }

  return scan;
};

interface ResultScan {
  entries: number;
  skipped: number;
  unusable: number;
  outside: boolean;
  // Modification time of the latest successful report-complete result.
  successMs: number | null;
  cleanupMs: number[];
  failedReportMs: number[];
}

/** Scans only report-complete and worktree-cleanup results; entries are read through lstat and never followed out of `.state/results/`. */
const scanResults = (session: string) => {
  const scan: ResultScan = {
    entries: 0,
    skipped: 0,
    unusable: 0,
    outside: false,
    successMs: null,
    cleanupMs: [],
    failedReportMs: [],
  };

  const directory = statePath(session, "results");
  let results: string;
  let names: string[];

  try {
    results = fs.realpathSync.native(directory);
    names = listDir(results);
  } catch (error) {
    if (!isMissing(error)) {
      scan.skipped += 1;
    }

    return scan;
  }

  if (results === session || !within(session, results)) {
    scan.outside = true;

    return scan;
  }

  for (const name of names) {
    const cleanup = CLEANUP_RESULT.test(name);

    if (!cleanup && !REPORT_RESULT.test(name)) {
      continue;
    }

    const file = path.join(results, name);
    let modifiedMs: number;

    try {
      const stat = fs.lstatSync(file);

      if (!stat.isFile() || !within(results, fs.realpathSync.native(file))) {
        scan.skipped += 1;
        continue;
      }

      modifiedMs = stat.mtimeMs;
    } catch {
      scan.skipped += 1;
      continue;
    }

    scan.entries += 1;

    if (cleanup) {
      scan.cleanupMs.push(modifiedMs);
      continue;
    }

    let report: ReturnType<typeof readReportResult> = null;

    try {
      report = readReportResult(session, `${RESULTS_PREFIX}${name}`);
    } catch {
      report = null;
    }

    if (report === null) {
      scan.unusable += 1;
    } else if (Object.hasOwn(report, "reason")) {
      scan.failedReportMs.push(modifiedMs);
    } else {
      scan.successMs = Math.max(scan.successMs ?? modifiedMs, modifiedMs);
    }
  }

  return scan;
};

interface EndEvidence {
  latest: number | null;
  unparsable: number;
  excludedRecords: number;
  excludedCaptures: number;
  excludedOpened: number;
}

/** Latest timestamp across ledger records, captures and terminal results; after a successful report only cleanup work counts. */
const endEvidenceOf = (
  fold: ReturnType<typeof foldLedger>,
  captures: CaptureScan,
  results: ResultScan
) => {
  const boundary = results.successMs;
  const ends: number[] = [];

  const evidence: EndEvidence = {
    latest: null,
    unparsable: 0,
    excludedRecords: 0,
    excludedCaptures: 0,
    excludedOpened: 0,
  };

  for (const record of fold.records) {
    const at = Date.parse(record.at);

    if (Number.isNaN(at)) {
      evidence.unparsable += 1;
    } else if (boundary !== null && at > boundary) {
      evidence.excludedRecords += 1;
    } else {
      ends.push(at);
    }
  }

  // NOTE: later inspection calls persist captures and ledger reads, so they must not stretch a finished run.
  for (const capture of captures.times) {
    if (boundary !== null && !capture.cleanup && capture.startMs > boundary) {
      // An opened capture has no action key until finish, so it may be trailing cleanup and is counted apart.
      evidence[capture.opened ? "excludedOpened" : "excludedCaptures"] += 1;
    } else {
      ends.push(capture.endMs);
    }
  }

  ends.push(
    ...results.cleanupMs,
    ...(boundary === null ? results.failedReportMs : [boundary])
  );

  evidence.latest = ends.length ? Math.max(...ends) : null;

  return evidence;
};

const counted = (count: number, text: string) =>
  count > 0 ? [`${text}: ${count}`] : [];

/** Whole-run span from session creation to the latest timestamped ledger, capture or terminal-result activity, plus the limits that qualify it. */
const wallClockOf = (
  createdAt: string,
  fold: ReturnType<typeof foldLedger>,
  captures: CaptureScan,
  results: ResultScan
): WallClock => {
  const parsedStart = Date.parse(createdAt);
  const startMs = Number.isNaN(parsedStart) ? null : parsedStart;
  const evidence = endEvidenceOf(fold, captures, results);
  const { latest } = evidence;
  const predates = latest !== null && startMs !== null && latest < startMs;
  const endMs = predates ? null : latest;

  const missing = [
    ...(fold.records.length === 0 ? ["ledger"] : []),
    ...(captures.files === 0 ? ["diagnostics captures"] : []),
    ...(results.entries === 0 ? ["terminal results"] : []),
  ];

  const limits = [
    "activity before session creation is unobserved",
    "activity after the latest evidence is unobserved",
    "result-file times are file modification times",
    ...(results.successMs === null
      ? [
          "no successful report complete: later inspection calls may extend the end",
        ]
      : []),
    ...(evidence.excludedRecords + evidence.excludedCaptures > 0
      ? [
          `excluded after the terminal boundary: ledger records ${evidence.excludedRecords}, captures ${evidence.excludedCaptures}`,
        ]
      : []),
    ...(evidence.excludedOpened > 0
      ? [
          `opened captures after the terminal boundary: ${evidence.excludedOpened}, may be trailing cleanup`,
        ]
      : []),
    ...(startMs === null ? ["createdAt is invalid"] : []),
    ...(latest === null ? ["no usable end evidence"] : []),
    ...(predates
      ? ["latest end evidence predates session creation (clock order)"]
      : []),
    ...(missing.length
      ? [`evidence source missing: ${missing.join(", ")}`]
      : []),
    ...counted(evidence.unparsable, "unparsable ledger timestamps"),
    ...counted(captures.malformed, "malformed or unreadable captures"),
    ...counted(captures.opened, "opened captures without an end"),
    ...counted(captures.failures, "capture storage-failure markers"),
    ...counted(
      results.skipped,
      "skipped non-regular or escaping result entries"
    ),
    ...(results.outside ? ["results folder outside the session"] : []),
    ...counted(results.unusable, "unusable report-complete results"),
  ];

  return {
    startMs,
    endMs,
    elapsedMs: startMs === null || endMs === null ? null : endMs - startMs,
    lowerBound: evidence.excludedOpened > 0,
    limits,
  };
};

const hasCalls = (run: { roundWorkload?: { calls?: unknown }[] }) =>
  (run.roundWorkload ?? []).some((row) => row.calls !== undefined);

/** Round folders `<session>/.state/reviews/<review>/round-<n>`, keyed as sessionFacts keys them; the number comes from the folder name because round.json may be unreadable. */
const roundFolders = (session: string, unavailable: string[]) => {
  const root = reviewRoot(session);

  try {
    return listDir(root)
      .filter(
        (review) => statOrNull(path.join(root, review))?.isDirectory() === true
      )
      .flatMap((review) => {
        const directory = reviewDirectory(session, review);
        const key = reviewKey(diagnosticSubject(directory));

        return reviewRoundEntries(listDir(directory))
          .filter(
            ({ name }) =>
              statOrNull(path.join(directory, name))?.isDirectory() === true
          )
          .map(({ number }) => ({ review: key, round: number }));
      });
  } catch (error) {
    unavailable.push(`rounds: ${readErrorReason(error)}`);

    return [];
  }
};

// SECTION: Host usage

const hostEnvOf = (options: MeasureOptions, host: string, hostId: string) => {
  const env: NodeJS.ProcessEnv = {
    ...options.env,
    HOME: options.home,
    USERPROFILE: options.home,
  };

  for (const name of isPlatformId(host)
    ? USAGE_ADAPTERS[host].sessionEnv
    : []) {
    env[name] = hostId;
  }

  return env;
};

const hostTokensOf = (host: HostUsageFacts) =>
  host.rows
    .filter((row) => row.role === "host")
    .reduce(
      (total, row) => total + billedTokens(row, row.reasoningInOutput),
      0
    );

// SECTION: Denials

const zeroCounts = () => ({ config: 0, hook: 0, other: 0 });

/** Same location rule as the Claude usage reader: the newest `<projects>/<dir>/<id>.jsonl`. */
const claudeTranscript = (
  hostId: string,
  env: NodeJS.ProcessEnv,
  home: string
) => {
  const root = path.join(
    USAGE_ADAPTERS.claude.storeRoot(home, (name) => env[name]),
    "projects"
  );

  const candidates = listDir(root).flatMap((dir) => {
    const file = path.join(root, dir, `${hostId}.jsonl`);
    const stat = statOrNull(file);

    return stat?.isFile() === true ? [{ file, mtimeMs: stat.mtimeMs }] : [];
  });

  return candidates.toSorted((a, b) => b.mtimeMs - a.mtimeMs)[0]?.file ?? null;
};

const subagentTranscripts = (dir: string) =>
  listDir(dir)
    .filter((name) => name.endsWith(".jsonl"))
    .map((name) => path.join(dir, name))
    .filter((file) => statOrNull(file)?.isFile() === true);

const parseLine = (line: string) => {
  if (!line.trim()) {
    return null;
  }

  try {
    const value: unknown = JSON.parse(line);

    return isRecord(value) ? value : null;
  } catch {
    return null;
  }
};

/** Counts lines with a `toolDenialKind` field in the host transcript and its subagent transcripts. */
const denialsOf = (
  host: string,
  hostId: string,
  context: { env: NodeJS.ProcessEnv; home: string },
  window: { startMs: number; endMs: number }
) => {
  if (host !== "claude") {
    return { unavailable: "no denial marker" };
  }

  if (validSessionId(hostId) === null) {
    return { unavailable: "invalid host id" };
  }

  try {
    const transcript = claudeTranscript(hostId, context.env, context.home);

    if (transcript === null) {
      return { unavailable: "host transcript missing" };
    }

    const headline = zeroCounts();
    const inWindow = zeroCounts();

    for (const file of [
      transcript,
      ...subagentTranscripts(
        path.join(path.dirname(transcript), hostId, "subagents")
      ),
    ]) {
      for (const line of fs.readFileSync(file, "utf-8").split("\n")) {
        const entry = parseLine(line);

        if (entry === null || !Object.hasOwn(entry, "toolDenialKind")) {
          continue;
        }

        const permission = entry["permissionDecision"];
        const source = isRecord(permission) ? permission["source"] : undefined;

        const bucket =
          source === "config" || source === "hook" ? source : "other";

        headline[bucket] += 1;

        const at = isStringValue(entry["timestamp"])
          ? Date.parse(entry["timestamp"])
          : Number.NaN;

        if (at >= window.startMs && at <= window.endMs) {
          inWindow[bucket] += 1;
        }
      }
    }

    return { ...headline, inWindow };
  } catch (error) {
    return { unavailable: readErrorReason(error) };
  }
};

// SECTION: Measurement

// NOTE: sessionFacts reads only orchestrator, env, clock and hostUsageFs here; any other runtime use fails loudly.
const unused = (): never => {
  throw new Error("measure-runs has no CLI runtime");
};

const UNUSED_CLI_DEPS = {
  delegate: unused,
  modes: unused,
  liveness: {},
  run: unused,
  stdout: unused,
  sleep: unused,
  isAlive: unused,
  pid: 0,
  host: "",
  skillRoot: "",
} satisfies Partial<CliDeps>;

const loadPricer = (pricing: { path: string; text: string }) => {
  let table: unknown;

  try {
    table = JSON.parse(stripBom(pricing.text));
  } catch {
    throw new Error(`pricing file is not valid JSON: ${pricing.path}`);
  }

  // NOTE: no config override: every run is priced with the same table, so per-controller overrides stay out of the comparison.
  const pricer = resolvePricing(table, undefined);

  if (!pricer) {
    throw new Error(`pricing file has an unsupported table: ${pricing.path}`);
  }

  return pricer;
};

const measureSide = (
  pair: string,
  side: PairSide,
  options: MeasureOptions,
  pricer: Pricer
) => {
  const where = `pair "${pair}" side "${side.label}"`;
  const given = path.resolve(options.baseDir, side.session);
  const folder = folderOf(given, where);
  const manifest = manifestOf(folder, where);
  const nativeId = side.nativeId ?? manifest.sessionId;
  const startMs = Date.parse(manifest.createdAt);
  const captures = scanCaptures(folder);

  const ends = captures.times.flatMap(({ opened, endMs: end }) =>
    opened ? [] : [end]
  );

  const endMs = ends.length ? Math.max(...ends) : startMs;
  const unavailable: string[] = [];
  const fold = foldOf(folder, unavailable);
  const env = hostEnvOf(options, side.host, nativeId);

  const deps: CliDeps = {
    ...UNUSED_CLI_DEPS,
    orchestrator: orchestratorFor(side.host, (name) => options.env[name]),
    env,
    clock: () => endMs,
    hostUsageFs: nodeHostUsageFs,
  };

  const measure = (session: string) =>
    sessionFacts(session, fold, OUTCOME, { manifest, deps, envOnly: true });

  let run = measure(folder);
  let pathForm: PathForm = "canonical";
  let measured = folder;

  const resolveRun = () => {
    // NOTE: round subjects hash the session string, so captures recorded from another path form need the path as given.
    if (
      given !== folder &&
      (run.roundWorkload ?? []).length > 0 &&
      !hasCalls(run)
    ) {
      const asGiven = measure(given);

      if (hasCalls(asGiven)) {
        run = asGiven;
        pathForm = "as-given";
        measured = given;
      }
    }
  };

  resolveRun();

  const host = run.hostUsages?.[0];

  if (host === undefined) {
    throw new Error(`${where}: host usage was not measured`);
  }

  const hostReason = host.unavailable;
  const hostTokens = hostReason === undefined ? hostTokensOf(host) : undefined;

  if (hostReason !== undefined) {
    unavailable.push(`hostTokens: ${hostReason}`);
  }

  const denials = denialsOf(
    side.host,
    nativeId,
    { env, home: options.home },
    { startMs, endMs }
  );

  if ("unavailable" in denials) {
    unavailable.push(`denials: ${denials.unavailable}`);
  }

  const facts = sanitizeFacts(run);

  const wallClock = wallClockOf(
    manifest.createdAt,
    fold,
    captures,
    scanResults(folder)
  );

  const timedPhases = facts.phases.flatMap((phase) =>
    phase.wallMs === undefined ? [] : [phase.wallMs]
  );

  const { total, priced, unpriced, coverage, rateBasis } = costCoverage(
    [facts],
    pricer
  );

  // Host-role notes only: a subagent note marks cost partial but leaves the host-token cell unflagged.
  const hostRoleNotes = Object.keys(host.notes?.host ?? {}).toSorted();

  if (hostRoleNotes.length) {
    unavailable.push(`${HOST_TOKENS_PARTIAL} ${hostRoleNotes.join(", ")}`);
  }

  if (!total.priced) {
    unavailable.push("cost: no priced unit");
  }

  const done = new Set(
    run.reviews.map((review) => roundKey(review.phase ?? "", review.round))
  );

  // Rounds without a readable result stay out of the totals and are named once: unfinished or corrupt-findings rows first,
  // then round folders whose round.json never reached roundWorkload.
  const named = new Set<string>();

  const excluded = (review: string, round: number) => {
    const key = roundKey(review, round);

    if (done.has(key) || named.has(key)) {
      return;
    }

    named.add(key);
    unavailable.push(
      `rounds: ${review} ${round} excluded: no readable round result`
    );
  };

  const collectExclusions = () => {
    for (const row of run.roundWorkload ?? []) {
      excluded(row.review, row.round);
    }

    for (const roundFolder of roundFolders(measured, unavailable)) {
      excluded(roundFolder.review, roundFolder.round);
    }
  };

  collectExclusions();

  const partialCaptures = run.collection?.partial ?? 0;

  if (partialCaptures > 0) {
    unavailable.push(
      `${CALLS_PARTIAL} captures partial (${partialCaptures})`,
      `${HOST_TOKENS_PARTIAL} captures partial (${partialCaptures})`
    );
  }

  const rows = (run.roundWorkload ?? [])
    .filter((row) => done.has(roundKey(row.review, row.round)))
    .toSorted((a, b) => a.review.localeCompare(b.review) || a.round - b.round);

  const perRound: PerRound[] = [];

  const collectPerRound = () => {
    for (const row of rows) {
      perRound.push({
        review: row.review,
        round: row.round,
        ...(row.calls !== undefined && { calls: row.calls.total }),
        ...(row.hostTokens !== undefined && { hostTokens: row.hostTokens }),
        ...(row.hostTurns !== undefined && { hostTurns: row.hostTurns }),
      });

      if (row.calls === undefined) {
        unavailable.push(
          `perRound: ${row.review} ${row.round} calls: no round starts`
        );
      }

      if (row.hostTurns === undefined) {
        const reason = hostRoleNotes.length
          ? `partial: ${hostRoleNotes.join(", ")}`
          : (hostReason ?? "no turn data");

        unavailable.push(
          `perRound: ${row.review} ${row.round} hostTurns: ${
            row.calls === undefined ? "no round starts" : reason
          }`
        );
      }

      if (row.hostTokens === undefined) {
        unavailable.push(
          `perRound: ${row.review} ${row.round} hostTokens: ${row.calls === undefined ? "no round starts" : (hostReason ?? "no usage records")}`
        );
      }
    }
  };

  collectPerRound();

  const byReview: Record<string, number> = {};

  for (const row of rows) {
    byReview[row.review] = (byReview[row.review] ?? 0) + 1;
  }

  const { responses: _responses, ...efficiency } = efficiencyOf(
    [facts],
    pricer
  );

  const verification = verificationOf(folder, side.reportComplete);

  const timing = new Map(
    efficiency.criticalPath.map((span) => [
      roundKey(span.review, span.round),
      span,
    ])
  );

  const criticalPath = perRound.map(
    ({ review, round }) =>
      timing.get(roundKey(review, round)) ?? {
        review,
        round,
        elapsedMs: null,
        finishingSlot: null,
      }
  );

  const output: SideResult = {
    label: side.label,
    session: measured,
    host: side.host,
    nativeId,
    window: { startMs, endMs, pathForm },
    wallClock,
    toolCall: {
      ms: timedPhases.length ? timedPhases.reduce((a, b) => a + b, 0) : null,
      untimed: captures.untimed,
    },
    rounds: { total: rows.length, byReview },
    perRound,
    denials,
    cost: {
      low: total.low,
      high: total.high,
      priced: total.priced,
      reasons: coverage.reasons,
      partial: coverage.partial,
      pricedUnits: priced,
      unpricedUnits: unpriced,
      coverage,
      rateBasis,
    },
    unavailable,
    efficiency: { ...efficiency, criticalPath, verification },
  };

  if (hostTokens !== undefined) {
    output.hostTokens = hostTokens;
  }

  return output;
};

// The default `sort` order (by string form), spelled out: the workload signature only needs a stable order.
const byStringForm = (a: number | null, b: number | null) => {
  const left = String(a);
  const right = String(b);

  if (left < right) {
    return -1;
  }

  return left > right ? 1 : 0;
};

const matchLabel = (observed: unknown, matchedObserved: unknown) => {
  if (matchedObserved === null) {
    return "none";
  }

  if (matchedObserved === observed) {
    return "all observed";
  }

  return "some observed";
};

const pairedComparisonLimits = (sides: readonly SideResult[]) => {
  if (sides.length < 2) {
    return [];
  }

  const costs = sides.map((side) => side.cost);

  const differs = (value: (cost: SideResult["cost"]) => unknown) =>
    new Set(costs.map((cost) => JSON.stringify(value(cost)))).size > 1;

  const limits: string[] = [];

  if (differs((cost) => cost.rateBasis.periods)) {
    limits.push("effective tariff periods differ");
  }

  if (differs((cost) => [cost.rateBasis.origins, cost.rateBasis.matches])) {
    limits.push("rate origins or matches differ");
  }

  if (
    differs((cost) => [
      cost.coverage.partial,
      cost.coverage.reasons,
      Object.entries(cost.coverage.sources)
        .filter(([, count]) => count > 0)
        .map(([source]) => source),
    ])
  ) {
    limits.push("usage coverage differs");
  }

  if (costs.some((cost) => !cost.priced)) {
    limits.push("priced subtotal unavailable");
  }

  const evidence = sides.map((side) => side.efficiency);

  const responseScope = evidence.map(({ responseEvents }) =>
    responseEvents.byStageRole
      .map(({ stage, role, basis, observed, matchedObserved, coverage }) =>
        JSON.stringify([
          stage,
          role,
          basis,
          coverage,
          matchLabel(observed, matchedObserved),
        ])
      )
      .toSorted()
  );

  if (new Set(responseScope.map((scope) => JSON.stringify(scope))).size > 1) {
    limits.push("response event basis or coverage differs");
  }

  if (
    evidence.some(
      ({ uncachedInputPerResponse }) => uncachedInputPerResponse === null
    )
  ) {
    limits.push("matched response ratio unavailable");
  }

  if (
    evidence.some(({ criticalPath }) =>
      criticalPath.some((span) => span.elapsedMs === null)
    )
  ) {
    limits.push("CLI attempt span unavailable");
  }

  if (
    evidence.some(
      ({ reviewOutcomes }) =>
        reviewOutcomes === null || reviewOutcomes.recurring === null
    )
  ) {
    limits.push("review outcome evidence unavailable");
  }

  const workloads = sides.map((side) =>
    JSON.stringify({
      rounds: Object.values(side.rounds.byReview).toSorted((a, b) => a - b),
      calls: side.perRound
        .map((row) => row.calls ?? null)
        .toSorted(byStringForm),
      review: side.efficiency.reviewOutcomes,
    })
  );

  if (new Set(workloads).size > 1) {
    limits.push("review workload or outcomes differ");
  }

  if (
    sides.some(
      (side) =>
        flagged(side, CALLS_PARTIAL) ||
        side.perRound.some((row) => row.calls === undefined)
    )
  ) {
    limits.push("review workload evidence unavailable");
  }

  const verified = evidence.flatMap(({ verification }) =>
    verification ? [verification.criteria] : []
  );

  if (verified.length !== evidence.length) {
    limits.push("verification evidence unavailable");
  }

  if (
    new Set(
      verified.map((criteria) => JSON.stringify(criteria.map(({ id }) => id)))
    ).size > 1
  ) {
    limits.push("verification criteria differ");
  } else if (
    new Set(verified.map((criteria) => JSON.stringify(criteria))).size > 1
  ) {
    limits.push("verification states differ");
  }

  return limits;
};

/** Measures every side of every pair; a legacy-session side is skipped into `skipped`, and any other invalid folder or manifest throws naming the side. */
export const measureRuns = (input: PairsFile, options: MeasureOptions) => {
  const pricer = loadPricer(options.pricing);
  const skipped: SkippedSide[] = [];

  const pairs = input.pairs.map((pair) => {
    const sides: SideResult[] = [];

    for (const side of pair.sides) {
      try {
        sides.push(measureSide(pair.name, side, options, pricer));
      } catch (error) {
        if (!isLegacyRefusal(error)) {
          throw error;
        }

        skipped.push({
          pair: pair.name,
          side: side.label,
          reason: error.reason,
        });
      }
    }

    return {
      name: pair.name,
      sides,
      comparisonLimits: pairedComparisonLimits(sides),
    };
  });

  return {
    pricing: { path: options.pricing.path, asOf: pricer.meta.asOf },
    generatedAt: new Date().toISOString(),
    pairs,
    skipped,
    confounds: input.confounds,
  };
};

// SECTION: Rendering

const withPartial = (text: string, partial: boolean) =>
  partial ? `${text} (partial)` : text;

const flagged = (side: SideResult, prefix: string) =>
  side.unavailable.some((entry) => entry.startsWith(prefix));

const sumOf = (values: (number | undefined)[]) =>
  values.length === 0 || values.some((value) => value === undefined)
    ? "—"
    : String(values.reduce<number>((total, value) => total + (value ?? 0), 0));

const denialText = (side: SideResult) => {
  const { denials } = side;

  return "unavailable" in denials
    ? `— (${denials.unavailable})`
    : `${denials.config} / ${denials.hook} / ${denials.other}`;
};

const costText = (side: SideResult) => {
  const text = formatCost({
    low: side.cost.low,
    high: side.cost.high,
    priced: side.cost.priced,
    reasons: new Set<CostReason>(),
  });

  return side.cost.partial && side.cost.priced ? `${text} (partial)` : text;
};

const labels = (values: readonly (string | null)[], fallback: string) =>
  values.map((value) => value ?? fallback).join(", ") || "—";

const rateBasisText = ({ cost: { rateBasis } }: SideResult) => {
  const origins = Object.entries(rateBasis.originCounts)
    .filter(([, count]) => count)
    .map(([origin, count]) => `${count} ${origin}`)
    .join(", ");

  const matches = Object.entries(rateBasis.matchCounts)
    .filter(([, count]) => count)
    .map(([match, count]) => `${count} ${match}`)
    .join(", ");

  return `UTC day ${labels(rateBasis.effectiveDays, "base-rate fallback")} · effective period ${labels(rateBasis.periods, "base rate")} · ${origins || "origin unavailable"} · ${matches || "match unavailable"}`;
};

/** Markdown view of the comparison: one metric table per pair, per-round rows, then confounds and pricing. */
export const renderComparison = (comparison: Comparison) => {
  const lines = [
    "# Matched measurement comparison",
    "",
    `Generated ${comparison.generatedAt}. Results are advisory; no value gates delivery.`,
    "",
  ];

  const skippedPairs = new Set(comparison.skipped.map(({ pair }) => pair));

  // A pair that lost a side to a skip and has fewer than two left has nothing to compare; the skipped section lists it.
  const compared = (pair: Comparison["pairs"][number]) =>
    pair.sides.length >= 2 || !skippedPairs.has(pair.name);

  for (const pair of comparison.pairs.filter(compared)) {
    const { sides } = pair;

    const metric = (label: string, cell: (side: SideResult) => string) =>
      `| ${label} | ${sides.map(cell).join(" | ")} |`;

    lines.push(
      `## ${pair.name}`,
      "",
      `| Metric | ${sides.map((side) => side.label).join(" | ")} |`,
      `| --- | ${sides.map(() => "---:").join(" | ")} |`,
      metric("Whole-run wall clock (includes user wait)", (side) => {
        const { elapsedMs, lowerBound } = side.wallClock;

        if (elapsedMs === null) {
          return "unavailable";
        }

        return lowerBound
          ? `${formatDuration(elapsedMs)} (lower bound)`
          : formatDuration(elapsedMs);
      }),
      metric("Summed tool-call duration", (side) =>
        side.toolCall.ms === null
          ? "unavailable"
          : withPartial(
              formatDuration(side.toolCall.ms),
              side.toolCall.untimed > 0
            )
      ),
      metric("Rounds", (side) => String(side.rounds.total)),
      metric("Calls in rounds", (side) =>
        withPartial(
          sumOf(side.perRound.map((row) => row.calls)),
          flagged(side, CALLS_PARTIAL)
        )
      ),
      metric("Host tokens in rounds", (side) =>
        withPartial(
          sumOf(side.perRound.map((row) => row.hostTokens)),
          flagged(side, HOST_TOKENS_PARTIAL)
        )
      ),
      metric("Denials (config / hook / other)", denialText),
      metric("Cost (USD)", costText)
    );

    if (sides.length >= 2 && !pair.comparisonLimits.length) {
      lines.push(metric("Comparable priced subtotal (USD)", costText));
    }

    lines.push(
      metric("Cost coverage", ({ cost }) =>
        [
          cost.partial ? "partial" : "complete for observed scope",
          `${cost.pricedUnits} priced, ${cost.unpricedUnits} unpriced`,
          ...cost.coverage.reasons,
        ].join(" · ")
      ),
      metric(
        "Delegate usage source",
        ({ cost }) =>
          Object.entries(cost.coverage.sources)
            .filter(([, count]) => count)
            .map(([source, count]) => `${count} ${source}`)
            .join(", ") || "no recorded launches"
      ),
      metric("Rate basis", rateBasisText),
      metric(
        "Response events",
        ({ efficiency: { responseEvents } }) =>
          `${responseEvents.observed ?? "unavailable"} observed · ${responseEvents.coverage} · ${responseEvents.matchedObserved ?? "unavailable"} matched`
      ),
      metric("Uncached input / matched response", ({ efficiency }) =>
        efficiency.uncachedInputPerResponse === null
          ? "unavailable"
          : `${efficiency.uncachedInputPerResponse.toFixed(2)} · ${efficiency.matchedUncachedInput} input / ${efficiency.responseEvents.matchedObserved} events`
      ),
      metric(
        "Recovery (extra CLI / superseded CLI / writer relaunches)",
        ({ efficiency: { recovery } }) =>
          `${recovery.extraLaunches ?? "—"} / ${recovery.reworkLaunches ?? "—"} / ${recovery.writerRelaunches ?? "—"} · ${recovery.coverage}`
      ),
      metric(
        "Retry and rework costs by cause",
        ({ efficiency: { recovery } }) =>
          Object.entries(recovery.byCause)
            .map(
              ([cause, { count, cost }]) =>
                `${cause} ${count} (${cost ? withPartial(formatCost({ ...cost, priced: true, reasons: new Set() }), cost.partial) : "unavailable"})`
            )
            .join(" · ") || "—"
      ),
      metric(
        "Review finding occurrences",
        ({ efficiency: { reviewOutcomes } }) =>
          reviewOutcomes
            ? `${reviewOutcomes.accepted} accepted · ${reviewOutcomes.rejected} rejected · ${reviewOutcomes.recurring ?? "unavailable"} recurring`
            : "unavailable"
      ),
      metric("Verification", ({ efficiency: { verification } }) =>
        verification
          ? [
              ...CRITERION_STATES.map(
                (state) => `${verification[state]} ${state}`
              ),
              ...verification.criteria.map(({ id, state }) => `${id} ${state}`),
            ].join(" · ")
          : "unavailable"
      )
    );

    if (pair.comparisonLimits.length) {
      lines.push("", `Comparison limits — ${pair.comparisonLimits.join(", ")}`);
    }

    for (const side of sides) {
      lines.push(
        "",
        `Wall clock limits — ${side.label}:`,
        ...side.wallClock.limits.map((limit) => `- ${limit}`)
      );
    }

    lines.push(
      "",
      "### Per-round",
      "",
      "| Side | Review | Round | Calls | Host tokens | Host turns |",
      "| --- | --- | ---: | ---: | ---: | ---: |"
    );

    pushPerRound(lines, sides);

    lines.push(
      "",
      "### Response evidence by stage and role",
      "",
      "| Side | Stage | Role | Event basis | Observed | Coverage | Matched events | Matched input | Input / matched response |",
      "| --- | --- | --- | --- | ---: | --- | ---: | ---: | ---: |"
    );

    pushResponseEvidence(lines, sides);

    lines.push(
      "",
      "### Review CLI attempt spans",
      "",
      "Spans cover current-generation CLI launches, including retry gaps. Native completion timing is unavailable.",
      "",
      "| Side | Review | Round | CLI span | Finishing logical slot |",
      "| --- | --- | ---: | ---: | --- |"
    );

    pushAttemptSpans(lines, sides);

    const gaps = sides.flatMap((side) =>
      side.unavailable.map((entry) => `- ${side.label}: ${entry}`)
    );

    if (gaps.length) {
      lines.push("", "Unavailable:", ...gaps);
    }

    lines.push("");
  }

  if (comparison.skipped.length) {
    lines.push(
      "## Skipped sides",
      "",
      "A skipped side is not measured, so it adds no comparison limit and no subtotal.",
      "",
      ...comparison.skipped.map(
        ({ pair, side, reason }) => `- ${pair} / ${side}: ${reason}`
      ),
      ...comparison.pairs
        .filter((pair) => !compared(pair))
        .map(
          ({ name, sides }) =>
            `- ${name}: not compared, ${sides.length} measured side(s)`
        ),
      ""
    );
  }

  lines.push(
    "## Confounds",
    "",
    ...comparison.confounds.map((line) => `- ${line}`),
    "",
    `Pricing: \`${comparison.pricing.path}\` as of ${comparison.pricing.asOf}; one table reprices every run.`,
    ""
  );

  return lines.join("\n");
};

const pushPerRound = (lines: string[], sides: SideResult[]) => {
  for (const side of sides) {
    for (const row of side.perRound) {
      lines.push(
        `| ${side.label} | ${row.review} | ${row.round} | ${row.calls ?? "—"} | ${row.hostTokens ?? "—"} | ${row.hostTurns ?? "unavailable"} |`
      );
    }
  }
};

const pushResponseEvidence = (lines: string[], sides: SideResult[]) => {
  for (const side of sides) {
    for (const row of side.efficiency.responseEvents.byStageRole) {
      lines.push(
        `| ${side.label} | ${row.stage} | ${row.role} | ${row.basis} | ${row.observed ?? "—"} | ${row.coverage} | ${row.matchedObserved ?? "—"} | ${row.matchedUncachedInput ?? "—"} | ${row.uncachedInputPerResponse?.toFixed(2) ?? "—"} |`
      );
    }
  }
};

const pushAttemptSpans = (lines: string[], sides: SideResult[]) => {
  for (const side of sides) {
    for (const span of side.efficiency.criticalPath) {
      lines.push(
        `| ${side.label} | ${span.review} | ${span.round} | ${formatDuration(span.elapsedMs ?? undefined)} | ${span.finishingSlot ?? "—"} |`
      );
    }
  }
};

// SECTION: Output guard

/** Realpath of the nearest existing ancestor, with the folders that do not exist yet re-attached. */
const canonicalPath = (target: string) => {
  const missing: string[] = [];
  let existing = target;

  while (!fs.existsSync(existing) && path.dirname(existing) !== existing) {
    missing.unshift(path.basename(existing));
    existing = path.dirname(existing);
  }

  return path.join(fs.realpathSync.native(existing), ...missing);
};

/** Refuses an --out folder inside, or equal to, a measured session folder or a host store; runs before any write. */
const assertOutside = (
  dir: string,
  comparison: Comparison,
  home: string,
  env: NodeJS.ProcessEnv
) => {
  const target = canonicalPath(dir);

  const guarded = [
    ...comparison.pairs.flatMap((pair) =>
      pair.sides.map((side) => ({
        kind: "measured session folder",
        root: side.session,
      }))
    ),
    ...Object.values(USAGE_ADAPTERS).map((adapter) => ({
      kind: "host store",
      root: adapter.storeRoot(home, (name) => env[name]),
    })),
  ];

  for (const { kind, root } of guarded) {
    if (within(canonicalPath(root), target)) {
      throw new Error(`--out must not be inside or equal a ${kind}: ${root}`);
    }
  }
};

/** Refuses an --out whose comparison files are symbolic links, so no write can follow a link outside --out. */
const assertNoLinkedOutputs = (dir: string) => {
  for (const name of ["comparison.json", "comparison.md"]) {
    const file = path.join(dir, name);
    let stat: fs.Stats;

    try {
      stat = fs.lstatSync(file);
    } catch (error) {
      if (isMissing(error)) {
        continue;
      }

      throw error;
    }

    if (stat.isSymbolicLink()) {
      throw new Error(
        `--out file is a symbolic link, refusing to overwrite: ${file}`
      );
    }
  }
};

// SECTION: CLI

export interface RunIo {
  cwd: string;
  home: string;
  env: NodeJS.ProcessEnv;
  stdout: (text: string) => void;
  stderr: (text: string) => void;
}

const readFile = (file: string, label: string) => {
  try {
    return fs.readFileSync(file, "utf-8");
  } catch {
    throw new Error(`${label} unreadable: ${file}`);
  }
};

/** Runs the maintainer command; returns the process exit code. */
export const runMeasureRuns = (argv: readonly string[], io: RunIo) => {
  try {
    const { values, positionals } = parseArgs({
      args: [...argv],
      allowPositionals: true,
      options: { out: { type: "string" } },
    });

    const { out } = values;
    const [pairsArg] = positionals;

    if (
      positionals.length !== 1 ||
      out === undefined ||
      out === "" ||
      pairsArg === undefined
    ) {
      io.stderr(USAGE);

      return 1;
    }

    const pairsFile = path.resolve(io.cwd, pairsArg);
    let input: unknown;

    try {
      input = JSON.parse(stripBom(readFile(pairsFile, "pairs file")));
    } catch (error) {
      if (error instanceof SyntaxError) {
        // oxlint-disable-next-line unicorn/prefer-type-error -- contract is Error (instanceof Error); TypeError would break callers.
        throw new Error(`pairs file is not valid JSON: ${pairsFile}`, {
          cause: error,
        });
      }

      throw error;
    }

    const pairs = parsePairs(input);
    const pricingPath = pairs.pricing ?? DEFAULT_PRICING;

    const pricingText = readFile(
      path.resolve(io.cwd, pricingPath),
      "pricing file"
    );

    const comparison = measureRuns(pairs, {
      baseDir: path.dirname(pairsFile),
      home: io.home,
      env: io.env,
      pricing: { path: pricingPath, text: pricingText },
    });

    const dir = path.resolve(io.cwd, out);
    assertOutside(dir, comparison, io.home, io.env);
    assertNoLinkedOutputs(dir);
    fs.mkdirSync(dir, { recursive: true });

    const jsonFile = path.join(dir, "comparison.json");
    const markdownFile = path.join(dir, "comparison.md");

    fs.writeFileSync(jsonFile, `${JSON.stringify(comparison, null, 2)}\n`);
    fs.writeFileSync(markdownFile, renderComparison(comparison));
    io.stdout(`${jsonFile}\n${markdownFile}\n`);

    return 0;
  } catch (error) {
    io.stderr(
      `measure-runs: ${error instanceof Error ? error.message : String(error)}\n`
    );

    return 1;
  }
};

if (
  process.argv[1] !== undefined &&
  pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url
) {
  process.exitCode = runMeasureRuns(process.argv.slice(2), {
    cwd: process.cwd(),
    home: os.homedir(),
    env: process.env,
    stdout: (text) => {
      process.stdout.write(text);
    },
    stderr: (text) => {
      process.stderr.write(text);
    },
  });
}
