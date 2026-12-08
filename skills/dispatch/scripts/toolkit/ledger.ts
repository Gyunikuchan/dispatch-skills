import fs from "node:fs";
import path from "node:path";

import { isRecord } from "../lib/config.ts";
import { nodeErrorCode } from "../lib/fs-ext.ts";
import { readManifest } from "../lib/session.ts";
import {
  artifactHash,
  artifactKind,
  readArtifact,
  readSpec,
  repositoryFile,
} from "./artifacts.ts";
import type { ArtifactKind } from "./artifacts.ts";
import { pendingRejectionWarnings, reviewId } from "./confirmations.ts";
import { safeRelativePath } from "./domain/context.ts";
import { parsePlan } from "./domain/plan.ts";
import { currentRating, IMPACTS, TRIGGERS } from "./domain/severity.ts";
import { stableValue } from "./domain/stable-value.ts";
import { git, gitOk, gitPaths, headTree } from "./git.ts";
import type { GitDeps } from "./git.ts";
import { integrationRecord, lateFixes } from "./integration-state.ts";
import { lintArtifact, repositoryReader, resolveIncrement } from "./lint.ts";
import { withLock } from "./lock.ts";
import type { LockDeps } from "./lock.ts";
import { present, strings, textValue } from "./narrow.ts";
import { ToolError } from "./output.ts";
import {
  assembleTable,
  assertVerificationClosure,
  defaultKey,
  deriveOutcome,
  KINDS,
  parseClaimDocument,
  readAssignment,
  storedTable,
  tableData,
  uncoveredReqs,
  validateRecord,
} from "./records.ts";
import type {
  ClaimDocument,
  ClaimRow,
  ClaimTable,
  LedgerRecord,
  RecordInput,
} from "./records.ts";
import {
  readStoredJson,
  reviewDirectory,
  reviewFindingsFile,
  reviewRoot,
  reviewRoundDirectory,
  reviewRoundEntries,
  reviewRoundFile,
} from "./review-state.ts";
import { parseLanes } from "./verifier-lanes.ts";
import type { Lane } from "./verifier-lanes.ts";

export interface Fold {
  records: LedgerRecord[];
  lastSeq: number;
  torn: Buffer | null;
}

export type Hashes = Partial<Record<ArtifactKind, string | null>>;

const isArtifactKind = (value: string): value is ArtifactKind =>
  value === "spec" || value === "plan" || value === "design";

const ledgerPath = (session: string) => path.join(session, "ledger.jsonl");

// SECTION: repository report note keys
// A closing or rerun decision names the report it acknowledges: the trailing
// :<reportSeq> carries the covered report's asOfSeq, so two reports
// under one reused round number close independently on distinct keys.
export const parseRepositoryNoteKey = (key: string) => {
  const [, kind, review, round, reportSeq] =
    /^repository-(?<cap1>changes|rerun):(?<cap2>[^:\s]+):(?<cap3>\d+):(?<cap4>\d+)$/u.exec(
      key
    ) ?? [];

  return (kind === "changes" || kind === "rerun") &&
    review !== undefined &&
    review !== ""
    ? { kind, review, round: Number(round), reportSeq: Number(reportSeq) }
    : null;
};

export const foldLedger = (session: string) => {
  let bytes: Buffer;

  try {
    bytes = fs.readFileSync(ledgerPath(session));
  } catch (error) {
    if (nodeErrorCode(error) === "ENOENT") {
      return { records: [], lastSeq: 0, torn: null };
    }

    throw error;
  }

  const records: LedgerRecord[] = [];
  let lastSeq = 0;
  let offset = 0;
  let line = 0;
  let torn: Buffer | null = null;
  let batch: LedgerRecord[] = [];
  let batchStart = -1;
  let batchEndSeq = 0;

  while (offset < bytes.length) {
    line += 1;
    const end = bytes.indexOf(10, offset);

    if (end === -1) {
      torn = bytes.subarray(batchStart >= 0 ? batchStart : offset);
      break;
    }

    let parsed: unknown;

    try {
      parsed = JSON.parse(bytes.subarray(offset, end).toString("utf-8"));
    } catch {
      if (end === bytes.length - 1) {
        torn = bytes.subarray(batchStart >= 0 ? batchStart : offset);
        break;
      }

      throw new ToolError(2, "ledger-corrupt", `invalid JSON at line ${line}`);
    }

    try {
      const record = validateRecord(parsed, true);
      const pendingSeq = batch.at(-1)?.seq ?? lastSeq;

      if (record.seq <= pendingSeq) {
        throw new Error("seq");
      }

      if (record.batchEndSeq === undefined) {
        if (batch.length) {
          throw new Error("batch");
        }

        records.push(record);
        lastSeq = record.seq;
      } else {
        if (!batch.length) {
          batchStart = offset;
          ({ batchEndSeq } = record);
        } else if (record.batchEndSeq !== batchEndSeq) {
          throw new Error("batch");
        }

        batch.push(record);

        if (record.seq === batchEndSeq) {
          for (const row of batch) {
            const clean = { ...row };
            delete clean.batchEndSeq;
            records.push(clean);
          }

          lastSeq = record.seq;
          batch = [];
          batchStart = -1;
          batchEndSeq = 0;
        }
      }
    } catch {
      throw new ToolError(
        2,
        "ledger-corrupt",
        `invalid record at line ${line}`
      );
    }

    offset = end + 1;
  }

  if (batch.length) {
    torn = bytes.subarray(batchStart);
  }

  return { records, lastSeq, torn };
};

export const latest = (fold: Fold, kind: string) =>
  fold.records.findLast((record) => record.kind === kind);

export const currentSnapshot = (root: string, bind: unknown) => {
  const hashes: Hashes = {};
  const bytes: Hashes = {};
  const data = isRecord(bind) && "data" in bind ? bind["data"] : bind;

  for (const [kind, file] of Object.entries(isRecord(data) ? data : {})) {
    if (kind !== "spec" && kind !== "plan" && kind !== "design") {
      continue;
    }

    const source = typeof file === "string" ? readArtifact(root, file) : null;
    bytes[kind] = source;
    hashes[kind] = source === null ? null : artifactHash(kind, source);
  }

  return { bytes, hashes };
};

export const currentHashes = (root: string, bind: unknown) =>
  currentSnapshot(root, bind).hashes;

const isVerification = (record: RecordInput | LedgerRecord) =>
  record.kind === "integrate" && record.data["phase"] === "verification";

// Dedupe compares input fields only: the append adds these fields to a stored verification record, sets `outcome` when the input omits it (an explicit input `outcome` is still compared) and stores `open` without the issues of rows outside the verified REQ scope; only an explicit-key retry whose scoped `open` differs dedupes instead of refusing, because default keys hash the input `open`.
const APPENDED = new Set([
  "outcome",
  "open",
  "rows",
  "limits",
  "specHash",
  "gaps",
  "concerns",
]);

const content = (record: RecordInput | LedgerRecord, keep?: unknown) =>
  stableValue({
    kind: record.kind,
    by: record.by,
    ...(record.quote !== undefined && { quote: record.quote }),
    data: isVerification(record)
      ? Object.fromEntries(
          Object.entries(record.data).filter(
            ([key]) =>
              !APPENDED.has(key) || (key === "outcome" && keep !== undefined)
          )
        )
      : record.data,
  });

type ApprovalChainResult =
  | { allowed: true }
  | { allowed: false; reason: "unrecorded-change" | "intent-change" };

/** Follows recorded non-intent edits from one hash to the hash they end at. */
const walkEdits = (start: string, rows: readonly LedgerRecord[]) => {
  let hash = start;

  for (const edit of rows) {
    if (edit.data["before"] !== hash) {
      return { allowed: false as const, reason: "unrecorded-change" as const };
    }

    if (edit.data["class"] !== "non-intent") {
      return { allowed: false as const, reason: "intent-change" as const };
    }

    hash = textValue(edit.data["after"]);
  }

  return { allowed: true as const, hash };
};

const approvalChain = (
  fold: Fold,
  artifact: string,
  approved: string,
  current: string | null | undefined,
  approvalSeq?: number
): ApprovalChainResult => {
  const edits = fold.records.filter(
    (row) => row.kind === "edit" && row.data["artifact"] === artifact
  );

  const before =
    approvalSeq === undefined
      ? edits
      : edits.filter((row) => row.seq < approvalSeq);

  const baselines = [approved];

  // Earlier edit history is unrelated when a later recorded edit starts from the approved hash.
  const chainStart = before.findLastIndex(
    (edit) => edit.data["before"] === approved
  );

  if (chainStart !== -1) {
    const chain = walkEdits(approved, before.slice(chainStart));

    if (chain.allowed && chain.hash !== approved) {
      baselines.push(chain.hash);
    }
  }

  if (approvalSeq === undefined) {
    return current !== null &&
      current !== undefined &&
      baselines.includes(current)
      ? { allowed: true }
      : { allowed: false, reason: "unrecorded-change" };
  }

  const after = edits.filter((row) => row.seq > approvalSeq);
  let baselineOneFailure: ApprovalChainResult | undefined;

  for (const baseline of baselines) {
    const chain = walkEdits(baseline, after);

    if (!chain.allowed) {
      baselineOneFailure ??= chain;
      continue;
    }

    if (chain.hash === current) {
      return { allowed: true };
    }

    baselineOneFailure ??= { allowed: false, reason: "unrecorded-change" };
  }

  return baselineOneFailure ?? { allowed: false, reason: "unrecorded-change" };
};

// The subject grammar excludes path separators, and the resolved file must stay inside the reviews directory.
const CORRECTED_SUBJECT =
  /^review:(?<cap1>[A-Za-z0-9][A-Za-z0-9._-]*):(?<cap2>R(?<cap3>\d+)-(?:F|RED)\d+)$/u;

const refuseCorrection = (why: string): never => {
  throw new ToolError(
    1,
    "invalid-record",
    `severity correction refused: ${why}`
  );
};

/** Refuses a severity correction the stored finding or earlier rulings cannot support; fails closed when the finding is unreadable. */
// oxlint-disable-next-line eslint/complexity -- correction validation branches per record shape, path containment, and impact transition.
const checkCorrection = (session: string, fold: Fold, data: unknown) => {
  if (!isRecord(data) || data["impact"] === undefined) {
    return;
  }

  const { subject, rationale } = data;

  const [, review, id, round] =
    typeof subject === "string" ? (CORRECTED_SUBJECT.exec(subject) ?? []) : [];

  if (
    review === undefined ||
    review === "" ||
    id === undefined ||
    id === "" ||
    round === undefined ||
    round === "" ||
    review.includes("..")
  ) {
    refuseCorrection(
      "data.subject must be review:<review>:<finding> with a finding ID such as R1-F001"
    );

    return;
  }

  const reviews = path.resolve(reviewRoot(session));

  const file = path.resolve(
    reviewFindingsFile(
      reviewRoundDirectory(reviewDirectory(session, review), round)
    )
  );

  if (path.relative(reviews, file).startsWith("..")) {
    refuseCorrection("data.subject resolves outside the session reviews");
  }

  let finding: unknown;

  try {
    const stored: unknown = JSON.parse(fs.readFileSync(file, "utf-8"));

    const rows: unknown[] =
      isRecord(stored) && Array.isArray(stored["findings"])
        ? stored["findings"]
        : [];

    finding = rows.find((row) => isRecord(row) && row["id"] === id);
  } catch {
    void 0;
    /* Absent and unreadable findings refuse alike. */
  }

  if (!isRecord(finding)) {
    refuseCorrection(
      `stored finding ${
        id
      } is absent or unreadable. Use a finding listed in that round's findings.json.`
    );

    return;
  }

  const impact = IMPACTS.find((value) => value === finding["impact"]);
  const trigger = TRIGGERS.find((value) => value === finding["trigger"]);

  if (!impact || !trigger) {
    refuseCorrection(
      `finding ${id} has no stored impact and trigger to correct`
    );

    return;
  }

  const current = currentRating(
    { impact, trigger },
    fold.records.filter(
      (row) => row.kind === "ruling" && row.data["subject"] === subject
    )
  );

  const currentSummary = `; current: impact=${current.impact}, trigger=${current.trigger}`;

  if (current.impact === "critical" && data["impact"] !== "critical") {
    refuseCorrection(
      `a critical impact cannot be lowered by correction; rule the finding rejected, which needs reviewer confirmation${
        currentSummary
      }`
    );
  }

  const changed = (["impact", "trigger"] as const).filter(
    (dimension) => current[dimension] !== data[dimension]
  );

  if (!changed.length) {
    refuseCorrection(`the corrected rating is unchanged${currentSummary}`);
  }

  const unnamed = changed.filter(
    (dimension) =>
      typeof rationale !== "string" ||
      !new RegExp(String.raw`\b` + dimension + String.raw`\b`, "iu").test(
        rationale
      )
  );

  if (unnamed.length) {
    refuseCorrection(
      `data.rationale must name each changed dimension; missing: ${unnamed.join(
        ", "
      )}${currentSummary}`
    );
  }
};

// SECTION: step-back outcome

const ACCEPTED_FINDING =
  /^review:(?<cap1>[A-Za-z0-9][A-Za-z0-9._-]*):R(?<cap2>\d+)-/u;

/** Refuses a batch whose accepted rulings sit in a round marked `stepBack` while neither batch nor ledger holds its outcome; an absent or unreadable findings file imposes nothing. */
const checkStepBack = (
  session: string,
  fold: Fold,
  added: readonly LedgerRecord[]
) => {
  const missing = new Set<string>();

  for (const row of added) {
    const [, review, round] =
      row.kind === "ruling" && row.data["ruling"] === "accepted"
        ? (ACCEPTED_FINDING.exec(textValue(row.data["subject"])) ?? [])
        : [];

    if (review === undefined || round === undefined) {
      continue;
    }

    const subject = `step-back:${review}:${round}`;

    if (
      fold.records.some(
        (other) => other.kind === "ruling" && other.data["subject"] === subject
      )
    ) {
      continue;
    }

    try {
      const saved: unknown = JSON.parse(
        fs.readFileSync(
          reviewFindingsFile(
            reviewRoundDirectory(reviewDirectory(session, review), round)
          ),
          "utf-8"
        )
      );

      if (isRecord(saved) && isRecord(saved["stepBack"])) {
        missing.add(subject);
      }
    } catch {
      void 0;
      /* Absent and unreadable findings impose no requirement. */
    }
  }

  if (missing.size) {
    throw new ToolError(
      1,
      "invalid-record",
      `step-back outcome missing: add a ruling with subject ${[...missing].join(", ")} (data.ruling: patch, rewrite, re-author or user; data.rationale: one line) to this batch or the ledger before accepted rulings of that round`
    );
  }
};

type PreparedRecord =
  | { record: RecordInput; key: string; warnings: string[] }
  | { seq: number; deduped: true };

// SECTION: Verification claim table
const HTTPS_LINK = /^https:\/\//iu;

const refuseRecord = (message: string): never => {
  throw new ToolError(1, "invalid-record", message);
};

/** The real path of a session-contained regular file, or undefined for a missing, escaping or unreadable path. */
export const sessionRegularFile = (session: string, relative: string) => {
  let regular: string | undefined;

  try {
    const file = containedSessionPath(session, relative);

    if (fs.statSync(file).isFile()) {
      regular = file;
    }
  } catch {
    /* A missing, escaping or unreadable path leaves `regular` unset. */
  }

  return regular;
};

/** The assignment file read once: its parse problem, or its claims, uncovered entries, REQs, claim IDs and raw `lanes` value. */
export const loadAssignment = (file: string) => {
  let bytes: Buffer;

  try {
    bytes = fs.readFileSync(file);
  } catch {
    return { problem: "cannot be read" };
  }

  return readAssignment(bytes);
};

/** The real path of a session-contained regular file; the refusal names the field and the path. */
const sessionFile = (session: string, field: string, relative: string) =>
  sessionRegularFile(session, relative) ??
  refuseRecord(
    `${field} must name an existing file in the session: ${relative}`
  );

interface VerifiedScope {
  /** The REQs of the verified increment; absent when every spec REQ is in scope. */
  reqs?: readonly string[];
  warning?: string;
}

/** The rows that derive the outcome and the REQ gaps. */
interface ScopedRows {
  rows: readonly ClaimRow[];
  reqs: VerifiedScope["reqs"];
}

/** The REQs that a verification record covers: an increment session's REQs from its bound design, or `{}` for every spec REQ. A `warning` marks the fallback to every spec REQ. */
export const verifiedReqScope = (
  session: string,
  fold: Fold
): VerifiedScope => {
  const { increment, repositoryRoot } = readManifest(session);

  if (increment === undefined) {
    return {};
  }

  const unapplied = `increment ${increment} REQ scope not applied: `;
  const designPath = latest(fold, "bind")?.data["design"];

  if (typeof designPath !== "string" || designPath === "") {
    return { warning: `${unapplied}the session binds no design` };
  }

  const text = repositoryReader(repositoryRoot)(designPath);

  if (text === null) {
    return {
      warning: `${unapplied}bound design ${designPath} is missing or unreadable`,
    };
  }

  const resolved = resolveIncrement(text, increment);

  if ("problem" in resolved) {
    return { warning: `${unapplied}${designPath} ${resolved.problem}` };
  }

  return resolved.reqs.length > 0
    ? { reqs: resolved.reqs }
    : {
        warning: `${unapplied}${designPath} has no REQ in its Approach or Scope line`,
      };
};

/** A row grades the scope unless it cites REQs and none lies in it. */
const gradesScope = (reqs: VerifiedScope["reqs"], { req }: ClaimRow) =>
  reqs === undefined ||
  uncoveredReqs(reqs, [req]).length < reqs.length ||
  !/REQ-\d+/u.test(req);

/** The open issues that stay in scope: an issue leaves only when rows name it and every one of them lies outside the scope. */
const openInScope = (
  open: readonly string[],
  rows: readonly ClaimRow[],
  reqs: VerifiedScope["reqs"]
) =>
  open.filter((issue) => {
    const naming = rows.filter((row) => row.issue === issue);

    return naming.length === 0 || naming.some((row) => gradesScope(reqs, row));
  });

/** The stored spec identity: `specHash` when the spec reads, `gaps` when it lists REQs and the record is not no-op; gaps count only in-scope REQs and rows. */
const specIdentity = (
  session: string,
  spec: string,
  computeGaps: boolean,
  scoped: ScopedRows,
  warnings: string[]
) => {
  const read = readSpec(readManifest(session).repositoryRoot, spec);

  if (read === null) {
    warnings.push(`spec ${spec} cannot be read; REQ gaps not computed`);

    return {};
  }

  if (read.reqIds === undefined) {
    warnings.push(
      `spec ${spec} has no readable REQ list; REQ gaps not computed`
    );

    return { specHash: read.hash };
  }

  if (!computeGaps) {
    return { specHash: read.hash };
  }

  const { reqs } = scoped;

  const gaps = uncoveredReqs(
    reqs === undefined
      ? read.reqIds
      : read.reqIds.filter((id) => reqs.includes(id)),
    scoped.rows.map(({ req }) => req)
  );

  if (gaps.length > 0) {
    warnings.push(`REQ gaps: ${gaps.join(", ")}`);
  }

  return { specHash: read.hash, gaps };
};

export const CONCERN_SUBJECT = /^concern:(?<cycle>[1-9]\d*):(?<id>C[1-9]\d*)$/u;

export const CONCERN_RULINGS = new Set([
  "accepted",
  "rejected",
  "duplicate",
  "deferred",
]);

/** Warnings for a `concern:` ruling: no gate reads it, so the append only reports a dangling subject or an unknown value. */
const concernRulingWarnings = (fold: Fold, data: RecordInput["data"]) => {
  const { subject, ruling } = data;

  if (typeof subject !== "string" || !subject.startsWith("concern:")) {
    return [];
  }

  const { cycle, id } = CONCERN_SUBJECT.exec(subject)?.groups ?? {};
  const warnings: string[] = [];

  if (
    !fold.records.some(
      (row) =>
        isVerification(row) &&
        storedTable(row.data).concerns.some(
          (concern) => concern.cycle === Number(cycle) && concern.id === id
        )
    )
  ) {
    warnings.push(`concern subject ${subject} matches no stored concern`);
  }

  if (typeof ruling === "string" && !CONCERN_RULINGS.has(ruling)) {
    warnings.push(
      `concern ruling ${ruling} is not accepted, rejected, duplicate or deferred`
    );
  }

  return warnings;
};

const inspectionRefusal = (why: string) =>
  new ToolError(1, "invalid-record", `inspection ruling refused: ${why}`);

/** Refuses an `inspection:` ruling unless the bound plan reads, parses and holds the criterion as `inspect`; only that class lets the orchestrator complete a criterion. */
const checkInspection = (session: string, fold: Fold, subject: string) => {
  const criterion = subject.slice("inspection:".length);
  const planPath: unknown = latest(fold, "bind")?.data["plan"];

  if (typeof planPath !== "string") {
    throw inspectionRefusal(
      "no plan is bound; append a bind record that includes the plan first"
    );
  }

  const source = readArtifact(readManifest(session).repositoryRoot, planPath);

  if (source === null) {
    throw inspectionRefusal(`bound plan ${planPath} cannot be read`);
  }

  const parsed = parsePlan(source);

  if (!parsed.ok) {
    throw inspectionRefusal(`bound plan ${planPath} does not parse`);
  }

  const held = parsed.plan.criteria.find(({ id }) => id === criterion);

  if (held === undefined) {
    throw inspectionRefusal(`bound plan has no criterion ${criterion}`);
  }

  if (held.evidence !== "inspect") {
    throw inspectionRefusal(
      `${criterion} is Evidence: ${held.evidence ?? "unknown"}, not inspect`
    );
  }
};

/** Warnings for a `deviation:` ruling: it appends either way, but a REQ that the bound spec cannot confirm is never left silent. */
const deviationWarnings = (session: string, fold: Fold, subject: string) => {
  const req = subject.slice("deviation:".length);
  const spec: unknown = latest(fold, "bind")?.data["spec"];

  if (typeof spec !== "string") {
    return [`deviation ${req} not verified: no spec is bound`];
  }

  const read = readSpec(readManifest(session).repositoryRoot, spec);

  if (read === null) {
    return [`spec ${spec} cannot be read; deviation ${req} not verified`];
  }

  if (read.reqIds === undefined) {
    return [
      `spec ${spec} has no readable REQ list; deviation ${req} not verified`,
    ];
  }

  return read.reqIds.includes(req)
    ? []
    : [`deviation ${req} is absent from spec ${spec}`];
};

/** The stored data and warnings of a non-verification record. */
const prepareFlat = (
  session: string,
  fold: Fold,
  { kind, data }: RecordInput
) => {
  if (kind !== "ruling") {
    return { data, warnings: [] };
  }

  const subject = textValue(data["subject"]);
  const warnings = concernRulingWarnings(fold, data);

  if (subject.startsWith("deviation:")) {
    warnings.push(...deviationWarnings(session, fold, subject));
  }

  if (!subject.startsWith("inspection:")) {
    return { data, warnings };
  }

  checkInspection(session, fold, subject);

  if (!("tree" in data)) {
    warnings.push(
      "no readable integration checkout; the inspection is stored without a tree"
    );
  }

  return { data, warnings };
};

/** An inspection ruling takes its tree from the append, never from the input. The tree joins the stored key (`<key>@<tree>`), so the same input dedupes on one tree and re-records on a moved tree. */
const stampInspection = (
  record: RecordInput,
  tree: string | null
): RecordInput => ({
  ...record,
  ...(tree !== null &&
    record.key !== undefined && { key: `${record.key}@${tree}` }),
  data: {
    ...Object.fromEntries(
      Object.entries(record.data).filter(([key]) => key !== "tree")
    ),
    ...(tree !== null && { tree }),
  },
});

/** The head tree of the open integration checkout, which `check run` also binds evidence to; null when no checkout is readable. */
const integrationHeadTree = async (
  session: string,
  fold: Fold,
  { run }: Partial<GitDeps>
) => {
  const opened = integrationRecord(fold);

  // NOTE: a caller without Git deps (some unit callers) binds no tree.
  if (!opened || run === undefined) {
    return null;
  }

  let cwd: string;

  try {
    cwd = containedSessionPath(session, textValue(opened.data["path"]));
  } catch {
    // A removed or escaping checkout binds no tree.
    return null;
  }

  try {
    return await headTree({ run }, cwd);
  } catch {
    // A checkout that Git cannot read binds no tree.
    return null;
  }
};

const isInspectionRuling = (item: unknown) =>
  isRecord(item) &&
  item["kind"] === "ruling" &&
  isRecord(item["data"]) &&
  typeof item["data"]["subject"] === "string" &&
  item["data"]["subject"].startsWith("inspection:");

/** Late-fix warnings that the record with this seq adds: those of the fold that the fold without it lacks. */
const addedLateFixWarnings = (after: Fold, seq: number) => {
  const warningsOf = (fold: Fold) => {
    const { integration, other } = lateFixes(fold).warnings;

    return [...integration, ...other];
  };

  const known = new Set(
    warningsOf({
      ...after,
      records: after.records.filter((row) => row.seq !== seq),
    })
  );

  return warningsOf(after).filter((warning) => !known.has(warning));
};

// HTTPS links pass unchanged; nothing is fetched.
const checkReference = (session: string, field: string, relative: string) => {
  if (!HTTPS_LINK.test(relative)) {
    sessionFile(session, field, relative);
  }
};

const claimDocument = (
  kind: "claims" | "corrections",
  field: string,
  relative: string,
  file: string,
  cycle: number,
  seen: Map<string, string>,
  gaps: string[]
) => {
  let bytes: Buffer;

  try {
    bytes = fs.readFileSync(file);
  } catch {
    throw new ToolError(
      1,
      "invalid-input",
      `${field} ${relative}: cannot be read`
    );
  }

  return parseClaimDocument(kind, field, relative, bytes, cycle, seen, gaps);
};

/** Existence of the named paths, then the parsed claims and corrections files. */
const readVerificationFiles = (
  session: string,
  data: RecordInput["data"],
  cycle: number
) => {
  const { report, corrections } = data;

  if (typeof report === "string") {
    checkReference(session, "data.report", report);
  }

  for (const [index, artifact] of strings(data, "artifacts").entries()) {
    checkReference(session, `data.artifacts.${index}`, artifact);
  }

  const claimPaths = strings(data, "claims");

  const claimFiles = claimPaths.map((relative, index) =>
    sessionFile(session, `data.claims.${index}`, relative)
  );

  const correctionsFile =
    typeof corrections === "string"
      ? sessionFile(session, "data.corrections", corrections)
      : undefined;

  const seen = new Map<string, string>();
  const gaps: string[] = [];

  const documents: ClaimDocument[] = claimPaths.map((relative, index) =>
    claimDocument(
      "claims",
      `data.claims.${index}`,
      relative,
      present(claimFiles[index], "a claims file"),
      cycle,
      seen,
      gaps
    )
  );

  const correctionsDocument =
    typeof corrections === "string" && correctionsFile !== undefined
      ? claimDocument(
          "corrections",
          "data.corrections",
          corrections,
          correctionsFile,
          cycle,
          new Map<string, string>(),
          gaps
        )
      : undefined;

  if (gaps.length > 0) {
    refuseRecord(gaps.join("; "));
  }

  return { documents, correctionsDocument };
};

// SECTION: Owed not proved rows

/** The assigned claims of launched lanes that returned no claims file, with the lane number of each. */
const silentLaneClaims = (
  session: string,
  cycleRel: string,
  lanes: readonly Lane[],
  claimPaths: readonly string[]
) => {
  const silent = new Map<string, number>();

  // One lane is the single-brief case: its claims file sits in the cycle directory.
  if (lanes.length < 2) {
    return silent;
  }

  for (const [index, lane] of lanes.entries()) {
    const laneRel = `${cycleRel}/lane-${index + 1}`;

    const returned = claimPaths.some((claim) =>
      claim.replaceAll("\\", "/").startsWith(`${laneRel}/`)
    );

    // `brief verifier` creates the lane directory, so an absent one marks a lane that never launched.
    if (!returned && fs.existsSync(path.join(session, laneRel))) {
      for (const id of lane.claims) {
        silent.set(id, index + 1);
      }
    }
  }

  return silent;
};

const notProved = (
  cycle: number,
  [id, req, claim, reason]: readonly [string, string, string, string]
): ClaimRow => ({
  id,
  req,
  claim,
  grade: "not proved",
  reason,
  cycle,
  evidence: [],
  source: [],
});

/** The `not proved` rows that the cycle assignment owes the table: each assigned claim and each uncovered REQ that no row grades. */
const owedRows = (
  session: string,
  cycle: number,
  claimPaths: readonly string[],
  table: ClaimTable,
  retired: readonly string[],
  warnings: string[]
) => {
  const cycleRel = `verification/${cycle}`;
  const file = sessionRegularFile(session, `${cycleRel}/assignment.json`);

  // An absent assignment owes nothing: it is optional input of `brief verifier`.
  if (file === undefined) {
    return [];
  }

  const assignment = loadAssignment(file);

  if (assignment.claims === undefined) {
    warnings.push(
      `${cycleRel}/assignment.json cannot be parsed: ${assignment.problem}; owed not proved rows not assembled`
    );

    return [];
  }

  const silent = silentLaneClaims(
    session,
    cycleRel,
    parseLanes(assignment.lanes).lanes ?? [],
    claimPaths
  );

  // NOTE: a silent lane demotes a carried row of an earlier cycle; only a row of this cycle grades its claim.
  const graded = (id: string) =>
    table.rows.some(
      (row) => row.id === id && (row.cycle === cycle || !silent.has(id))
    );

  const rows = assignment.claims
    .filter(({ id }) => !graded(id))
    .map(({ id, req, claim }) =>
      notProved(cycle, [
        id,
        req,
        claim,
        silent.has(id)
          ? `lane ${silent.get(id)} returned no claims file`
          : "no claims or corrections row grades this assigned claim",
      ])
    );

  const covering = [...table.rows, ...rows].map(({ req }) => req);
  // NOTE: BigInt keeps the next A<n> exact for any accepted digit count.
  let next = 1n;

  // A retired ID stays used: a new row under it would be retired again.
  for (const id of [
    ...[...table.rows, ...assignment.claims].map((row) => row.id),
    ...retired,
  ]) {
    const used = /^A(?<n>\d+)$/u.exec(id)?.groups?.["n"];

    if (used !== undefined && BigInt(used) >= next) {
      next = BigInt(used) + 1n;
    }
  }

  for (const { req, reason } of assignment.uncovered) {
    if (uncoveredReqs([req], covering).length > 0) {
      rows.push(
        notProved(cycle, [`A${next}`, req, `${req} is not proved`, reason])
      );
      covering.push(req);
      next += 1n;
    }
  }

  return rows;
};

/** The fields the append adds: the table when the record stores one, and the spec identity. */
const appendedFields = (
  session: string,
  data: RecordInput["data"],
  derived: string,
  named: boolean,
  table: ClaimTable,
  scoped: ScopedRows,
  warnings: string[]
) => {
  const stores =
    derived !== "no-op" &&
    (named ||
      table.rows.length > 0 ||
      table.limits.length > 0 ||
      table.concerns.length > 0);

  const { spec } = data;

  return {
    ...(stores && tableData(table)),
    ...(typeof spec === "string" &&
      specIdentity(session, spec, derived !== "no-op", scoped, warnings)),
  };
};

/** The latest earlier verification record of the same target and spec that is not no-op; an integration record also lies after the opening, like the current-proof predicate reads it. */
export const verificationCarrySource = (
  fold: Fold,
  { target, spec }: { target?: unknown; spec?: unknown }
) => {
  const other = target === "other";
  const openingSeq = integrationRecord(fold)?.seq ?? 0;

  return fold.records.findLast(
    (row) =>
      isVerification(row) &&
      (row.data["target"] === "other") === other &&
      (other || row.seq > openingSeq) &&
      row.data["spec"] === spec &&
      row.data["outcome"] !== "no-op"
  );
};

// The append order is the contract: paths, files and rows, carry and merge, evidence, derived outcome, the open and report rules, then the spec.
const prepareVerification = (
  session: string,
  fold: Fold,
  record: RecordInput
) => {
  const { data } = record;
  const cycle = Number(data["cycle"]);

  const { documents, correctionsDocument } = readVerificationFiles(
    session,
    data,
    cycle
  );

  const named = documents.length > 0 || correctionsDocument !== undefined;
  const open = strings(data, "open");

  if (data["outcome"] === "no-op" && named) {
    refuseRecord("no-op names no claims file and holds no rows");
  }

  // SECTION: carry and merge
  const carries = named || open.length > 0;

  const scope = carries ? verifiedReqScope(session, fold) : {};

  const source = carries
    ? verificationCarrySource(fold, {
        target: data["target"],
        spec: data["spec"],
      })
    : undefined;

  const carried = source
    ? storedTable(source.data)
    : { rows: [], limits: [], concerns: [] };

  let assembled = assembleTable(carried, documents, correctionsDocument, cycle);

  // Only a named file makes the record a verification, so only then does the assignment owe rows.
  const owed = named
    ? owedRows(
        session,
        cycle,
        strings(data, "claims"),
        assembled.table,
        [...documents, correctionsDocument].flatMap(
          (document) => document?.retire ?? []
        ),
        assembled.warnings
      ).filter((row) => gradesScope(scope.reqs, row))
    : [];

  // The owed rows join before the corrections file, so its rows and `retire` win.
  if (owed.length > 0) {
    assembled = assembleTable(
      carried,
      [...documents, { rows: owed, limits: [], retire: [], concerns: [] }],
      correctionsDocument,
      cycle
    );
  }

  const { table, warnings } = assembled;
  const stored = owed.filter((row) => table.rows.includes(row));

  if (stored.length > 0) {
    warnings.push(
      `assembled not proved rows ${stored.map(({ id }) => id).join(", ")}; stored in the record`
    );
  }

  for (const row of table.rows) {
    for (const [index, evidence] of row.evidence.entries()) {
      checkReference(
        session,
        `row ${row.id} field evidence.${index}`,
        evidence
      );
    }
  }

  // SECTION: derived outcome
  // Rows outside the verified scope stay stored and visible; only the in-scope rows and issues derive the outcome.
  const scoped = {
    rows: table.rows.filter((row) => gradesScope(scope.reqs, row)),
    reqs: scope.reqs,
  };

  const scopedOpen = openInScope(open, table.rows, scope.reqs);
  const dropped = open.filter((issue) => !scopedOpen.includes(issue));

  if (scope.warning !== undefined) {
    warnings.push(scope.warning);
  }

  if (dropped.length > 0) {
    warnings.push(
      `open issues ${dropped.join(", ")} name only rows outside the verified REQ scope; left out of data.open`
    );
  }

  const derived = deriveOutcome(scopedOpen, named, scoped.rows);

  if (data["outcome"] !== undefined && data["outcome"] !== derived) {
    refuseRecord(
      `data.outcome is invalid; expected "${derived}" (derived from the open issues and the claim grades)`
    );
  }

  assertVerificationClosure({ ...data, open: scopedOpen, outcome: derived });

  if (derived !== "no-op" && !table.rows.some((row) => row.cycle === cycle)) {
    warnings.push(`cycle ${cycle} holds no claim row of its own`);
  }

  return {
    data: {
      ...data,
      ...(dropped.length > 0 && { open: scopedOpen }),
      outcome: derived,
      ...appendedFields(session, data, derived, named, table, scoped, warnings),
    },
    warnings,
  };
};

// oxlint-disable-next-line eslint/complexity -- preparation branches per dedup hit, record kind, and artifact binding.
const prepareRecord = (
  session: string,
  fold: Fold,
  input: unknown,
  inspectionTree: string | null = null
): PreparedRecord => {
  // SAFETY: stored defaults to false so assertEnvelope rejects stored-only fields; the assertion only names the unstored input side of the validated union.
  const validated = validateRecord(input) as RecordInput;

  const record = isInspectionRuling(validated)
    ? stampInspection(validated, inspectionTree)
    : validated;

  const key = record.key ?? defaultKey(record);
  const existing = fold.records.find((row) => row.key === key);

  if (existing) {
    const keep = record.data["outcome"];

    if (content(existing, keep) !== content(record, keep)) {
      throw new ToolError(
        2,
        "key-conflict",
        `key ${key} has different content`
      );
    }

    return { seq: existing.seq, deduped: true };
  }

  const prepared = isVerification(record)
    ? prepareVerification(session, fold, record)
    : prepareFlat(session, fold, record);

  if (record.kind === "ruling") {
    checkCorrection(session, fold, record.data);
  }

  // A verification record or a late-fix ruling can move the window, so it reports the entries that the move leaves unmatched.
  const seq = fold.lastSeq + 1;

  const lateFixWarnings =
    isVerification(record) ||
    (record.kind === "ruling" &&
      textValue(record.data["subject"]).startsWith("late-fix:"))
      ? addedLateFixWarnings(
          {
            ...fold,
            records: [
              ...fold.records,
              { ...record, data: prepared.data, key, seq, at: "" },
            ],
          },
          seq
        )
      : [];

  const root = readManifest(session).repositoryRoot;
  const bind = latest(fold, "bind");

  if (record.kind === "bind") {
    for (const [kind, file] of Object.entries(record.data)) {
      const relative = textValue(file);

      if (artifactKind(relative) !== kind) {
        throw new ToolError(
          1,
          "invalid-record",
          `data.${kind} must name a .${kind}.md file`
        );
      }

      if (
        path.isAbsolute(relative) ||
        path.win32.isAbsolute(relative) ||
        relative.split(/[\\/]/u).includes("..") ||
        repositoryFile(root, relative) === undefined
      ) {
        throw new ToolError(
          1,
          "invalid-record",
          `data.${kind} must name a contained existing file`
        );
      }
    }
  }

  if (record.kind === "approval") {
    if (!bind) {
      throw new ToolError(
        1,
        "invalid-record",
        "approval needs bound artifacts; append a bind record (data: an object with spec, plan?, design?) first. Currently bound artifact kinds: none."
      );
    }

    const hashes = currentHashes(root, bind);
    const artifacts = Object.keys(bind.data).toSorted();

    // `allIncrements` is a flag of the approval, never an artifact hash.
    const approvedArtifacts = Object.keys(record.data)
      .filter((field) => field !== "allIncrements")
      .toSorted();

    if (
      stableValue(artifacts) !== stableValue(approvedArtifacts) ||
      artifacts.some(
        (artifact) =>
          !approvalChain(
            fold,
            artifact,
            textValue(record.data[artifact]),
            isArtifactKind(artifact) ? hashes[artifact] : undefined
          ).allowed
      )
    ) {
      const current = Object.entries(hashes)
        .map(([artifact, hash]) => `current: ${artifact} ${hash ?? "null"}`)
        .join("; ");

      throw new ToolError(
        1,
        "approval-stale",
        `approval hashes differ from current bound artifacts${
          current ? `; ${current}` : ""
        }`
      );
    }
  }

  if (
    record.kind === "edit" &&
    !Object.hasOwn(bind?.data ?? {}, textValue(record.data["artifact"]))
  ) {
    const boundKinds = Object.keys(bind?.data ?? {}).toSorted();
    const boundSummary = boundKinds.length ? boundKinds.join(", ") : "none";
    throw new ToolError(
      1,
      "invalid-record",
      // oxlint-disable-next-line typescript/restrict-template-expressions, typescript/no-base-to-string -- artifact is a validated record string field; interpolation renders its scalar text.
      `data.artifact "${record.data["artifact"]}" is not bound; append a bind record that includes it first. Currently bound artifact kinds: ${boundSummary}.`
    );
  }

  // Warns only: delivery and report completion keep refusing a pending rejection.
  const approvalWarnings =
    record.kind === "approval" ? pendingRejectionWarnings(session, fold) : [];

  return {
    record: { ...record, data: prepared.data },
    key,
    warnings: [...prepared.warnings, ...lateFixWarnings, ...approvalWarnings],
  };
};

// Reopen by path so a truncation made through a different descriptor is durable; directory sync is best effort.
const syncPath = (file: string, directory = false) => {
  let handle: number;

  try {
    handle = fs.openSync(file, directory ? "r" : "r+");
  } catch {
    if (directory) {
      return;
    }

    handle = fs.openSync(file, "a");
  }

  try {
    fs.fsyncSync(handle);
  } finally {
    fs.closeSync(handle);
  }
};

const recoverTorn = (session: string, fold: Fold) => {
  if (!fold.torn) {
    return;
  }

  const file = ledgerPath(session);
  let n = 1;

  while (fs.existsSync(path.join(session, `ledger.torn-${n}.jsonl`))) {
    n += 1;
  }

  fs.writeFileSync(path.join(session, `ledger.torn-${n}.jsonl`), fold.torn, {
    flag: "wx",
  });
  fs.truncateSync(file, fs.statSync(file).size - fold.torn.length);
  syncPath(file);

  if (process.platform !== "win32") {
    syncPath(session, true);
  }

  fold.torn = null;
};

const stampRecord = (
  record: RecordInput,
  key: string,
  seq: number,
  at: string
): LedgerRecord => ({ ...record, key, seq, at });

// A multi-record batch carries its last seq, so a reader tells a complete batch from a torn one.
const withBatchEnd = (records: readonly LedgerRecord[]) => {
  const batchEndSeq = present(records.at(-1), "a record to write").seq;

  return records.length > 1
    ? records.map((record) => ({ ...record, batchEndSeq }))
    : records;
};

/** Validates and stamps one batch with consecutive seqs from `firstSeq`; it reads no manifest and takes no lock, so it runs before a session exists. */
export const stampRecords = (
  inputs: readonly RecordInput[],
  firstSeq: number,
  at: string
) =>
  withBatchEnd(
    inputs.map((input, index) => {
      // SAFETY: stored defaults to false, so validateRecord returns the unstored input shape.
      const record = validateRecord(input) as RecordInput;

      return stampRecord(
        record,
        record.key ?? defaultKey(record),
        firstSeq + index,
        at
      );
    })
  );

interface AppendRecordsOptions {
  onCommit?: (fold: Fold) => void;
  writeBatch?: (
    handle: number,
    buffer: Buffer,
    offset: number,
    length: number
  ) => number;
}

// Body first without the final newline keeps an un-fsynced batch hidden from unlocked readers; the marker records its extent.
const writeRecords = (
  session: string,
  fold: Fold,
  toWrite: readonly LedgerRecord[],
  options?: AppendRecordsOptions
) => {
  const file = ledgerPath(session);
  recoverTorn(session, fold);
  const baseSize = fs.existsSync(file) ? fs.statSync(file).size : 0;

  const fullBuf = Buffer.from(
    withBatchEnd(toWrite)
      .map((record) => `${JSON.stringify(record)}\n`)
      .join(""),
    "utf-8"
  );

  const bodyBuf = fullBuf.subarray(0, -1);
  const finalNewline = fullBuf.subarray(-1);
  let handle: number | undefined;

  try {
    handle = fs.openSync(file, "a");
    let written = 0;

    while (written < bodyBuf.length) {
      const n = (options?.writeBatch ?? fs.writeSync)(
        handle,
        bodyBuf,
        written,
        bodyBuf.length - written
      );

      if (n <= 0) {
        throw new Error("short write");
      }

      written += n;
    }

    fs.fsyncSync(handle);

    if (fs.writeSync(handle, finalNewline, 0, 1) !== 1) {
      throw new Error("short write");
    }

    fs.fsyncSync(handle);
  } catch (error) {
    if (handle !== undefined) {
      try {
        fs.closeSync(handle);
      } catch {
        void 0;
        /* Preserve the write failure. */
      }

      handle = undefined;
    }

    try {
      fs.truncateSync(file, baseSize);
      syncPath(file);

      if (process.platform !== "win32") {
        syncPath(session, true);
      }
    } catch {
      void 0;
      /* Preserve the write failure; truncation is attempted by path first. */
    }

    throw error;
  } finally {
    if (handle !== undefined) {
      fs.closeSync(handle);
    }
  }
};

export interface LedgerTransaction {
  fold: Fold;
  append: (input: unknown) => Promise<{ seq: number; deduped: boolean }>;
}

export const appendRecord = async (
  session: string,
  input: unknown,
  deps: LockDeps & Partial<GitDeps>,
  options?: AppendRecordsOptions
) => {
  if (Array.isArray(input)) {
    throw new ToolError(1, "invalid-record", "record must be a JSON object");
  }

  const { seq, deduped, warnings } = await appendRecords(
    session,
    input,
    deps,
    options
  );

  return { seq, deduped, ...(warnings && { warnings }) };
};

interface AppendOutcome {
  seq: number;
  deduped: boolean;
  warnings?: string[];
}

type AppendResult =
  | (AppendOutcome & { count?: undefined; results?: undefined })
  | (AppendOutcome & {
      count: number;
      results: { seq: number; deduped: boolean }[];
    });

export const appendRecords = async (
  session: string,
  input: unknown,
  deps: LockDeps & Partial<GitDeps>,
  options?: AppendRecordsOptions
): Promise<AppendResult> =>
  await withLedger(session, "ledger append", deps, async ({ fold }) => {
    const items = Array.isArray(input) ? input : [input];

    if (Array.isArray(input) && items.length === 0) {
      throw new ToolError(
        1,
        "invalid-record",
        "record batch must be a non-empty array"
      );
    }

    // One read serves the batch: an inspection binds the tree that evidence binds to at this append.
    const inspectionTree = items.some((item) => isInspectionRuling(item))
      ? await integrationHeadTree(session, fold, deps)
      : null;

    const working: Fold = {
      records: [...fold.records],
      lastSeq: fold.lastSeq,
      torn: fold.torn,
    };

    const results: { seq: number; deduped: boolean }[] = [];
    const toWrite: LedgerRecord[] = [];
    const warnings: string[] = [];

    for (const item of items) {
      const prepared = prepareRecord(session, working, item, inspectionTree);

      if (
        !("deduped" in prepared) &&
        prepared.record.kind === "note" &&
        CLEANUP_KEY.test(prepared.key)
      ) {
        throw new ToolError(
          1,
          "invalid-input",
          "Use ledger append - --cleanup for a bound cleanup checkpoint"
        );
      }

      if ("deduped" in prepared) {
        results.push({ seq: prepared.seq, deduped: true });
        continue;
      }

      const stored = stampRecord(
        prepared.record,
        prepared.key,
        working.lastSeq + 1,
        new Date(deps.clock()).toISOString()
      );

      working.records.push(stored);
      working.lastSeq = stored.seq;
      toWrite.push(stored);
      results.push({ seq: stored.seq, deduped: false });
      warnings.push(...prepared.warnings);
    }

    checkStepBack(session, working, toWrite);

    if (toWrite.length) {
      writeRecords(session, fold, toWrite, options);
    }

    fold.records = working.records;
    fold.lastSeq = working.lastSeq;
    options?.onCommit?.(fold);
    const lastResult = present(results.at(-1), "an append result");

    // Warnings appear only when a record raised one, so other results keep their shape.
    const warned = warnings.length > 0 ? { warnings } : {};

    return Array.isArray(input)
      ? {
          seq: lastResult.seq,
          deduped: results.every((row) => row.deduped),
          count: items.length,
          results,
          ...warned,
        }
      : { seq: lastResult.seq, deduped: lastResult.deduped, ...warned };
  });

export const withPostFold = async <T extends object>(
  session: string,
  tool: string,
  deps: LockDeps,
  fn: (tx: LedgerTransaction) => Promise<T>
) =>
  await withLedger(session, tool, deps, async (tx) => ({
    ...(await fn(tx)),
    postFold: tx.fold,
  }));

export const withLedger = async <T>(
  session: string,
  tool: string,
  deps: LockDeps,
  fn: (tx: LedgerTransaction) => Promise<T>
) =>
  await withLock(session, tool, deps, async (broken) => {
    const fold = foldLedger(session);

    // oxlint-disable-next-line eslint/require-await -- LedgerTransaction.append requires a promise return; the write path is synchronous.
    const append = async (input: unknown) => {
      const prepared = prepareRecord(session, fold, input);

      if ("deduped" in prepared) {
        return { seq: prepared.seq, deduped: true };
      }

      const file = ledgerPath(session);
      recoverTorn(session, fold);
      const handle = fs.openSync(file, "a");

      try {
        const seq = fold.lastSeq + 1;

        const stored = stampRecord(
          prepared.record,
          prepared.key,
          seq,
          new Date(deps.clock()).toISOString()
        );

        fs.writeSync(handle, `${JSON.stringify(stored)}\n`);
        fs.fsyncSync(handle);
        fold.records.push(stored);
        fold.lastSeq = seq;

        return { seq, deduped: false };
      } finally {
        fs.closeSync(handle);
      }
    };

    if (broken) {
      await append({
        kind: "note",
        key: `stale-lock:${broken.host}:${broken.pid}:${broken.at}`,
        by: "tool",
        data: {
          text: `Broke stale lock from pid ${broken.pid} on ${broken.host}`,
        },
      });
    }

    return await fn({ fold, append });
  });

const CLEANUP_KEY =
  /^test-cleanup:skip:(?<cap1>\d+):(?<cap2>[a-f0-9]{40}|[a-f0-9]{64})$/u;

export const gitObjectId = <T>(value: T): value is T & string =>
  typeof value === "string" && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(value);

export const containedSessionPath = (session: string, relative: string) => {
  if (
    !safeRelativePath(relative) ||
    relative !== path.posix.normalize(relative)
  ) {
    throw new Error("Invalid session-relative path");
  }

  const file = fs.realpathSync(path.resolve(session, relative));
  const rest = path.relative(fs.realpathSync(session), file);

  if (
    !rest ||
    rest === ".." ||
    rest.startsWith(`..${path.sep}`) ||
    path.isAbsolute(rest)
  ) {
    throw new Error("Path escapes session");
  }

  return file;
};

const cleanupPaths = async (
  deps: GitDeps,
  cwd: string,
  base: string,
  head: string
) => {
  if (base === head) {
    return [];
  }

  const diff = await gitPaths(deps, cwd, [
    "diff",
    "--name-only",
    "--no-renames",
    "-z",
    base,
    head,
    "--",
  ]);

  return diff.toSorted();
};

/** The open integration's recorded base, absolute checkout, HEAD and the paths changed since that base: the set a `skip` checkpoint proves. */
export const integrationDelta = async (
  session: string,
  fold: Fold,
  deps: GitDeps
) => {
  const opened = integrationRecord(fold);
  const base: unknown = opened?.data["base"];
  let cwd: string | undefined;

  try {
    cwd =
      opened && containedSessionPath(session, textValue(opened.data["path"]));
  } catch {
    // A recorded checkout that no longer resolves leaves no integration to classify.
  }

  if (!gitObjectId(base) || cwd === undefined) {
    throw new ToolError(4, "nothing-to-review", "No open integration checkout");
  }

  const head = await gitOk(deps, cwd, ["rev-parse", "HEAD"]);

  return { base, cwd, head, paths: await cleanupPaths(deps, cwd, base, head) };
};

const cleanCheckout = async (deps: GitDeps, cwd: string) =>
  !(await gitOk(deps, cwd, [
    "--no-optional-locks",
    "status",
    "--porcelain",
    "--untracked-files=all",
  ]));

export const appendCleanupCheckpoint = async (
  session: string,
  mode: unknown,
  value: unknown,
  deps: GitDeps & LockDeps
) => {
  const input = isRecord(value) ? value : null;

  if (
    mode !== "skip" ||
    !input ||
    Object.keys(input).join(",") !== "head" ||
    !gitObjectId(input["head"])
  ) {
    throw new ToolError(
      1,
      "invalid-input",
      "Cleanup requires --cleanup skip with {head}; `brief test-cleanup` appends the skip on a doc-only diff, and `worktree commit --test-cleanup-json` records zero counts"
    );
  }

  return await withLedger(
    session,
    "ledger append",
    deps,
    async ({ fold, append }) => {
      const opened = integrationRecord(fold);

      if (
        !opened ||
        !gitObjectId(opened.data["base"]) ||
        fold.records.some(
          (row) =>
            row.seq > opened.seq &&
            row.kind === "integrate" &&
            (row.data["phase"] === "closed" ||
              row.data["phase"] === "delivered")
        )
      ) {
        throw new ToolError(
          4,
          "nothing-to-review",
          "No open integration checkout"
        );
      }

      const cwd = containedSessionPath(session, textValue(opened.data["path"]));
      const head = await gitOk(deps, cwd, ["rev-parse", "HEAD"]);

      if (head !== input["head"]) {
        throw new ToolError(
          4,
          "target-moved",
          "Cleanup requires the current clean integration HEAD"
        );
      }

      const tree = await gitOk(deps, cwd, ["rev-parse", `${head}^{tree}`]);

      if (!gitObjectId(tree)) {
        throw new ToolError(
          2,
          "fault",
          "Cannot establish the integration tree"
        );
      }

      const paths = await cleanupPaths(
        deps,
        cwd,
        textValue(opened.data["base"]),
        head
      );

      if (
        head !== (await gitOk(deps, cwd, ["rev-parse", "HEAD"])) ||
        !(await cleanCheckout(deps, cwd))
      ) {
        throw new ToolError(
          4,
          "target-moved",
          "Cleanup requires the current clean integration HEAD"
        );
      }

      const result = await append({
        kind: "note",
        by: "tool",
        key: `test-cleanup:skip:${opened.seq}:${head}`,
        data: {
          text: JSON.stringify({
            openingSeq: opened.seq,
            head,
            tree,
            paths,
          }),
        },
      });

      const warnings = result.deduped
        ? []
        : addedLateFixWarnings(fold, result.seq);

      return {
        result: { ...result, ...(warnings.length > 0 && { warnings }) },
        fold,
      };
    }
  );
};

// oxlint-disable-next-line eslint/complexity -- checkpoint probe branches per integration record, note kind, and ancestry exit.
export const hasCleanupCheckpoint = async (
  session: string,
  fold: Fold,
  deps: GitDeps,
  cwd: string,
  head: string
) => {
  const opened = integrationRecord(fold);

  if (!opened) {
    return false;
  }

  try {
    const row = fold.records.findLast(
      (candidate) =>
        candidate.seq > opened.seq &&
        candidate.by === "tool" &&
        ((candidate.kind === "integrate" &&
          candidate.data["phase"] === "test-cleanup") ||
          (candidate.kind === "note" &&
            CLEANUP_KEY.exec(candidate.key)?.[1] === String(opened.seq)))
    );

    if (!row) {
      return false;
    }

    const checkpoint: unknown =
      row.kind === "note" ? CLEANUP_KEY.exec(row.key)?.[2] : row.data["to"];

    if (
      !gitObjectId(checkpoint) ||
      !gitObjectId(head) ||
      !(await cleanCheckout(deps, cwd))
    ) {
      return false;
    }

    const ancestry = await git(deps, cwd, [
      "merge-base",
      "--is-ancestor",
      checkpoint,
      head,
    ]);

    if (ancestry.exit !== 0) {
      return false;
    }

    if (row.kind !== "note") {
      return true;
    }

    const proof: unknown = JSON.parse(textValue(row.data["text"]));

    if (
      !isRecord(proof) ||
      proof["openingSeq"] !== opened.seq ||
      proof["head"] !== checkpoint ||
      !gitObjectId(proof["tree"]) ||
      proof["tree"] !==
        (await gitOk(deps, cwd, ["rev-parse", `${checkpoint}^{tree}`]))
    ) {
      return false;
    }

    const base: unknown = opened.data["base"];

    return (
      gitObjectId(base) &&
      Array.isArray(proof["paths"]) &&
      JSON.stringify(proof["paths"]) ===
        JSON.stringify(await cleanupPaths(deps, cwd, base, checkpoint))
    );
  } catch {
    return false;
  }
};

/** The artifact hash that the latest completed round of a review snapshotted as its target; a round is complete once its `findings.json` exists. */
const reviewedTarget = (session: string, review: string) => {
  const directory = reviewDirectory(session, review);
  let names: string[] = [];

  try {
    names = fs.readdirSync(directory);
  } catch {
    void 0;
    /* A review that never ran has no directory and no round. */
  }

  for (const { name, number } of reviewRoundEntries(names).toReversed()) {
    const round = reviewRoundDirectory(directory, number);

    try {
      if (fs.existsSync(reviewFindingsFile(round))) {
        const stored = readStoredJson<{ target?: unknown }>(
          reviewRoundFile(round)
        );

        if (typeof stored?.target === "string") {
          return { target: stored.target, round: `${review}/${name}` };
        }
      }
    } catch {
      void 0;
      /* An unreadable round snapshots nothing; the next older round decides. */
    }
  }

  // oxlint-disable-next-line unicorn/no-useless-undefined -- explicit undefined keeps consistent-return satisfied across the early-exit and valued branches.
  return undefined;
};

export const appendLintEdit = async (
  session: string,
  artifactPath: string,
  fields: {
    class: string;
    affects: string[];
    rationale: string;
    diffRef: string;
    before?: string;
  },
  deps: LockDeps
) =>
  // oxlint-disable-next-line eslint/complexity -- lint-run branches per artifact errors, binding match, and prior record.
  await withLedger(session, "lint run", deps, async (tx) => {
    const { repositoryRoot } = readManifest(session);
    const bind = latest(tx.fold, "bind");

    const value = lintArtifact(artifactPath, {
      repositoryRoot,
      fold: tx.fold,
      ...(bind && { bind }),
    });

    if (value.errors.length) {
      return { value };
    }

    const { kind: artifact, hash: after } = value;

    if (!artifact || artifact === "context") {
      throw new ToolError(
        1,
        "invalid-input",
        "--edit cannot record a context map"
      );
    }

    const binding: unknown = latest(tx.fold, "bind")?.data[artifact];

    if (
      binding === undefined ||
      binding === null ||
      binding === false ||
      binding === "" ||
      binding === 0
    ) {
      throw new ToolError(
        1,
        "invalid-record",
        `Artifact kind is not bound: ${artifact}`
      );
    }

    const bound = textValue(binding);
    const boundPath = path.resolve(repositoryRoot, bound);
    let isBoundPath = false;

    try {
      isBoundPath =
        path.relative(
          fs.realpathSync(boundPath),
          fs.realpathSync(artifactPath)
        ) === "";
    } catch {
      void 0;
      /* A missing or unreadable path cannot match the binding. */
    }

    if (!isBoundPath) {
      throw new ToolError(
        1,
        "invalid-record",
        `Linted path must match the bound ${artifact} path: ${bound}`
      );
    }

    let matchingBinding = false;
    let editCount = 0;
    let previous: LedgerRecord | undefined;

    for (const row of tx.fold.records) {
      if (row.kind === "bind") {
        // Compare stored paths because an earlier target may have moved or been removed.
        const boundAtEdit: unknown = row.data[artifact];
        matchingBinding =
          Boolean(boundAtEdit) &&
          path.relative(
            boundPath,
            path.resolve(repositoryRoot, textValue(boundAtEdit))
          ) === "";
      } else if (row.kind === "edit" && row.data["artifact"] === artifact) {
        editCount += 1;

        if (matchingBinding) {
          previous = row;
        }
      }
    }

    const { before: explicitBefore, ...details } = fields;

    if (previous) {
      const earlierBefore = textValue(previous.data["before"]);

      const candidate = {
        artifact,
        before: explicitBefore ?? earlierBefore,
        after,
        ...details,
      };

      if (stableValue(previous.data) === stableValue(candidate)) {
        return {
          value,
          edit: {
            seq: previous.seq,
            deduped: true,
            before: earlierBefore,
            after,
          },
        };
      }
    }

    // The latest-sequenced of the previous edit, an approval and a confirmation starts the next edit.
    const headRow = tx.fold.records.findLast(
      (row) =>
        row === previous ||
        ((row.kind === "approval" || row.kind === "confirm") &&
          typeof row.data[artifact] === "string")
    );

    const head =
      headRow === undefined
        ? undefined
        : textValue(headRow.data[headRow === previous ? "after" : artifact]);

    if (
      explicitBefore !== undefined &&
      head !== undefined &&
      explicitBefore !== head
    ) {
      throw new ToolError(
        1,
        "invalid-input",
        `before ${explicitBefore} differs from the ${artifact} chain head ${head}; omit before to derive it`
      );
    }

    // Without a chain head, the first edit starts from what the latest completed review round saw.
    const review = reviewId(artifact, boundPath);

    const snapshot =
      head === undefined ? reviewedTarget(session, review) : undefined;

    if (
      explicitBefore !== undefined &&
      snapshot !== undefined &&
      explicitBefore !== snapshot.target
    ) {
      throw new ToolError(
        1,
        "invalid-input",
        `before ${explicitBefore} differs from the reviewed target ${snapshot.target} of ${snapshot.round}; omit before to derive it`
      );
    }

    const before = head ?? snapshot?.target ?? explicitBefore;

    if (before === undefined) {
      throw new ToolError(
        1,
        "invalid-input",
        `--edit requires before for the first ${
          artifact
        } edit at the bound path: no completed review round exists for ${review}; pass the value.hash of the last lint run before the edit`
      );
    }

    if (before === after) {
      throw new ToolError(
        1,
        "no-change",
        `Lint hash equals before for ${artifact}`
      );
    }

    const appended = await tx.append({
      kind: "edit",
      by: "orchestrator",
      key: `lint-edit:${artifact}:${editCount + 1}`,
      data: { artifact, before, after, ...details },
    });

    return { value, edit: { ...appended, before, after } };
  });

export const queryLedger = (
  fold: Fold,
  filter: { kind?: unknown; key?: unknown; since?: unknown } = {}
) => {
  if (
    filter.kind !== undefined &&
    !KINDS.some((kind) => kind === filter.kind)
  ) {
    throw new ToolError(
      1,
      "invalid-input",
      `filter.kind must be one of: ${KINDS.join(", ")}.`
    );
  }

  let since = 0;

  if (filter.since !== undefined) {
    if (typeof filter.since !== "string" && typeof filter.since !== "number") {
      throw new ToolError(
        1,
        "invalid-input",
        "filter.since must be a nonnegative safe integer."
      );
    }

    since = Number(filter.since);

    if (
      String(filter.since).trim() === "" ||
      !Number.isSafeInteger(since) ||
      since < 0
    ) {
      throw new ToolError(
        1,
        "invalid-input",
        "filter.since must be a nonnegative safe integer."
      );
    }
  }

  return fold.records.filter(
    (row) =>
      (filter.kind === undefined || row.kind === filter.kind) &&
      (filter.key === undefined || row.key === filter.key) &&
      row.seq > since
  );
};

type GateResult =
  | { allowed: true; reason?: never; artifact?: never }
  | { allowed: false; reason: string; artifact?: string };

export const levelGate = (fold: Fold, level?: string): GateResult => {
  const selected = latest(fold, "level");
  const saved = selected?.data["level"];
  const resolvedLevel = level ?? (typeof saved === "string" ? saved : "medium");

  if (
    (resolvedLevel === "xhigh" || resolvedLevel === "max") &&
    (selected?.by !== "user" || selected.data["level"] !== resolvedLevel)
  ) {
    return { allowed: false, reason: "level-unapproved" };
  }

  return { allowed: true };
};

// SECTION: intent confirmation
// Fail closed: a missing spec hash or confirm record cannot match, so the spec is never implicitly confirmed.
export const confirmGate = (
  fold: Fold,
  specHash: string | null | undefined
): GateResult => {
  const confirmed: unknown = latest(fold, "confirm")?.data["spec"];

  if (
    typeof specHash !== "string" ||
    typeof confirmed !== "string" ||
    !approvalChain(fold, "spec", confirmed, specHash).allowed
  ) {
    return { allowed: false, reason: "missing-confirmation" };
  }

  return { allowed: true };
};

export const gate = (
  fold: Fold,
  current: Hashes,
  level?: string
): GateResult => {
  const decision = levelGate(fold, level);

  if (!decision.allowed) {
    return decision;
  }

  const confirmation = confirmGate(fold, current.spec);

  if (!confirmation.allowed) {
    return confirmation;
  }

  const saved = latest(fold, "level")?.data["level"];
  const resolvedLevel = level ?? (typeof saved === "string" ? saved : "medium");

  if (resolvedLevel === "low") {
    return { allowed: true };
  }

  const approval = latest(fold, "approval");
  const bind = latest(fold, "bind");
  const artifacts = Object.keys(bind?.data ?? current);

  if (
    !approval ||
    artifacts.some((kind) => !Object.hasOwn(approval.data, kind))
  ) {
    return { allowed: false, reason: "missing-approval" };
  }

  for (const artifact of artifacts) {
    const chain = approvalChain(
      fold,
      artifact,
      textValue(approval.data[artifact]),
      isArtifactKind(artifact) ? current[artifact] : undefined,
      approval.seq
    );

    if (!chain.allowed) {
      return { ...chain, artifact };
    }
  }

  return { allowed: true };
};

/** True when the latest approval that holds a design carries both spec and design hashes that reach the current ones through recorded non-intent edits only. */
export const designApprovalCurrent = (
  fold: Fold,
  specHash: string | null | undefined,
  designHash: string | null | undefined
) => {
  const approval = fold.records.findLast(
    (row) => row.kind === "approval" && Object.hasOwn(row.data, "design")
  );

  const holds = (artifact: string, current: string | null | undefined) =>
    approval !== undefined &&
    approvalChain(
      fold,
      artifact,
      textValue(approval.data[artifact]),
      current,
      approval.seq
    ).allowed;

  return holds("spec", specHash) && holds("design", designHash);
};
