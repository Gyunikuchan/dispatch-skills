import fs from "node:fs";
import path from "node:path";

import { nodeErrorCode } from "../lib/fs-ext.ts";
import { isRecord } from "../lib/json.ts";
import { DEFAULT_LEVEL, isUserLevel } from "../lib/level.ts";
import { readManifest } from "../lib/session.ts";
import {
  artifactHash,
  artifactKind,
  isArtifactKind,
  readSpec,
} from "./artifacts.ts";
import { pendingRejectionWarnings } from "./confirmations.ts";
import { readRepositoryFile, repositoryFile } from "./contained-path.ts";
import {
  CLEANUP_KEY,
  CONCERN_SUBJECT,
  DEVIATION_SUBJECT,
  INSPECTION_SUBJECT,
  LATE_FIX_SUBJECT,
  parseReviewSubject,
  stepBackSubject,
} from "./domain/ids.ts";
import { safeRelativePath } from "./domain/relative-path.ts";
import { currentRating, IMPACTS, TRIGGERS } from "./domain/severity.ts";
import { stableValue } from "./domain/stable-value.ts";
import { STEP_BACK_OUTCOMES } from "./domain/types.ts";
import { headTree } from "./git.ts";
import type { GitDeps } from "./git.ts";
import { integrationCheckout, lateFixes } from "./integration-state.ts";
import { withLock } from "./lock.ts";
import type { LockDeps } from "./lock.ts";
import { present, textValue } from "./narrow.ts";
import { ToolError } from "./output.ts";
import { boundPlan } from "./plan-view.ts";
import { concernRulingWarnings, storedConcernSubjects } from "./proof-view.ts";
import {
  defaultKey,
  isKind,
  isPhase,
  KINDS,
  latest,
  validateRecord,
  VERIFICATION_APPENDED,
} from "./records.ts";
import type { Fold, Hashes, LedgerRecord, RecordInput } from "./records.ts";
import {
  readStored,
  reviewDirectory,
  reviewFindingsFile,
  reviewRoundDirectory,
} from "./review-state.ts";
import { prepareVerification } from "./verification-record.ts";

export const ledgerPath = (session: string) =>
  path.join(session, "ledger.jsonl");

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

export const currentSnapshot = (root: string, bind: unknown) => {
  const hashes: Hashes = {};
  const bytes: Hashes = {};
  const data = isRecord(bind) && "data" in bind ? bind["data"] : bind;

  for (const [kind, file] of Object.entries(isRecord(data) ? data : {})) {
    if (!isArtifactKind(kind)) {
      continue;
    }

    const source =
      typeof file === "string" ? readRepositoryFile(root, file) : null;

    bytes[kind] = source;
    hashes[kind] = source === null ? null : artifactHash(kind, source);
  }

  return { bytes, hashes };
};

export const currentHashes = (root: string, bind: unknown) =>
  currentSnapshot(root, bind).hashes;

// Dedupe compares input fields only: the append adds the stored-only fields to a verification record, sets `outcome` when the input omits it (an explicit input `outcome` is still compared) and stores `open` without the issues of rows outside the verified REQ scope; only an explicit-key retry whose scoped `open` differs dedupes instead of refusing, because default keys hash the input `open`.
const APPENDED = new Set(VERIFICATION_APPENDED);

const content = (record: RecordInput | LedgerRecord, keep?: unknown) =>
  stableValue({
    kind: record.kind,
    by: record.by,
    ...(record.quote !== undefined && { quote: record.quote }),
    data: isPhase(record, "integrate", "verification")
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

/** A stored review file's parsed value; undefined when it is absent, unreadable or malformed. */
const storedValue = (file: string): unknown => {
  const read = readStored(file);

  return read.state === "ok" ? read.value : undefined;
};

const refuseCorrection = (why: string): never => {
  throw new ToolError(
    1,
    "invalid-record",
    `severity correction refused: ${why}`
  );
};

/** Refuses a severity correction the stored finding or earlier rulings cannot support; fails closed when the finding is unreadable. */
// oxlint-disable-next-line eslint/complexity -- correction validation branches per record shape, stored finding, and impact transition.
const checkCorrection = (session: string, fold: Fold, data: unknown) => {
  if (
    !isRecord(data) ||
    (data["impact"] === undefined && data["trigger"] === undefined)
  ) {
    return;
  }

  const { subject } = data;
  const parsed = parseReviewSubject(subject);

  // The review charset has no separator or leading dot, so the file stays inside the session reviews; `..` is refused by name.
  if (parsed === null || parsed.review.includes("..")) {
    refuseCorrection(
      "data.subject must be review:<review>:<finding> with a finding ID such as R1-F001"
    );

    return;
  }

  const { review, finding: id, round } = parsed;

  const file = reviewFindingsFile(
    reviewRoundDirectory(reviewDirectory(session, review), round)
  );

  // Absent and unreadable findings refuse alike.
  const stored = storedValue(file);

  const finding: unknown = (
    isRecord(stored) && Array.isArray(stored["findings"])
      ? stored["findings"]
      : []
  ).find((row: unknown) => isRecord(row) && row["id"] === id);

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

  if (
    (data["impact"] ?? current.impact) === current.impact &&
    (data["trigger"] ?? current.trigger) === current.trigger
  ) {
    refuseCorrection(`the corrected rating is unchanged${currentSummary}`);
  }
};

// SECTION: step-back outcome

/** Refuses a batch whose accepted rulings sit in a round marked `stepBack` while neither batch nor ledger holds its outcome; an absent or unreadable findings file imposes nothing. */
const checkStepBack = (
  session: string,
  fold: Fold,
  added: readonly LedgerRecord[]
) => {
  const missing = new Set<string>();

  for (const row of added) {
    const parsed =
      row.kind === "ruling" && row.data["ruling"] === "accepted"
        ? parseReviewSubject(row.data["subject"])
        : null;

    if (parsed === null) {
      continue;
    }

    const { review, round } = parsed;
    const subject = stepBackSubject(review, round);

    if (
      fold.records.some(
        (other) => other.kind === "ruling" && other.data["subject"] === subject
      )
    ) {
      continue;
    }

    // Absent and unreadable findings impose no requirement.
    const saved = storedValue(
      reviewFindingsFile(
        reviewRoundDirectory(reviewDirectory(session, review), round)
      )
    );

    if (isRecord(saved) && isRecord(saved["stepBack"])) {
      missing.add(subject);
    }
  }

  if (missing.size) {
    throw new ToolError(
      1,
      "invalid-record",
      `step-back outcome missing: add a ruling with subject ${[...missing].join(", ")} (data.ruling: ${STEP_BACK_OUTCOMES.slice(0, -1).join(", ")} or ${STEP_BACK_OUTCOMES.at(-1)}; data.rationale: one line) to this batch or the ledger before accepted rulings of that round`
    );
  }
};

type PreparedRecord =
  | { record: RecordInput; key: string; warnings: string[] }
  | { seq: number; deduped: true };

/** Warnings for a `concern:` ruling: no gate reads it, so the append only reports a dangling subject or an unknown value. */
const concernWarnings = (fold: Fold, data: RecordInput["data"]) => {
  const { subject, ruling } = data;

  if (!CONCERN_SUBJECT.has(subject)) {
    return [];
  }

  const { unmatched, invalid } = concernRulingWarnings(
    storedConcernSubjects(fold),
    subject,
    ruling,
    false
  );

  return [unmatched, invalid].filter((warning) => warning !== null);
};

const inspectionRefusal = (why: string) =>
  new ToolError(1, "invalid-record", `inspection ruling refused: ${why}`);

/** Refuses an `inspection:` ruling unless the bound plan reads, parses and holds the criterion as `inspect`; only that class lets the orchestrator complete a criterion. */
const checkInspection = (session: string, fold: Fold, subject: string) => {
  const criterion = INSPECTION_SUBJECT.parse(subject)?.["criterion"] ?? "";
  const read = boundPlan(fold, readManifest(session).repositoryRoot);

  if (read.state === "unbound") {
    throw inspectionRefusal(
      "no plan is bound; append a bind record that includes the plan first"
    );
  }

  if (read.state === "unreadable") {
    throw inspectionRefusal(`bound plan ${read.path} cannot be read`);
  }

  if (read.state === "defects") {
    throw inspectionRefusal(`bound plan ${read.path} does not parse`);
  }

  const held = read.plan.criteria.find(({ id }) => id === criterion);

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
  const req = DEVIATION_SUBJECT.parse(subject)?.["req"] ?? "";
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
  const warnings = concernWarnings(fold, data);

  if (DEVIATION_SUBJECT.has(subject)) {
    warnings.push(...deviationWarnings(session, fold, subject));
  }

  if (!INSPECTION_SUBJECT.has(subject)) {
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
  record: RecordInput<"ruling">,
  tree: string | null
): RecordInput<"ruling"> => ({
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
  // NOTE: a caller without Git deps (some unit callers) binds no tree.
  if (run === undefined) {
    return null;
  }

  // A missing, removed or escaping checkout binds no tree.
  const cwd = integrationCheckout(session, fold);

  if (cwd === null) {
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
  INSPECTION_SUBJECT.has(item["data"]["subject"]);

const warningsOf = (fold: Fold) => {
  const { integration, other } = lateFixes(fold).warnings;

  return [...integration, ...other];
};

/** Late-fix warnings that the record with this seq adds: those of the fold that the fold without it lacks. */
export const addedLateFixWarnings = (after: Fold, seq: number) => {
  const known = new Set(
    warningsOf({
      ...after,
      records: after.records.filter((row) => row.seq !== seq),
    })
  );

  return warningsOf(after).filter((warning) => !known.has(warning));
};

// oxlint-disable-next-line eslint/complexity -- preparation branches per dedup hit, record kind, and artifact binding.
const prepareRecord = (
  session: string,
  fold: Fold,
  input: unknown,
  inspectionTree: string | null = null
): PreparedRecord => {
  // `stored` defaults to false, so the envelope refuses the stored-only `seq`, `at` and `batchEndSeq`.
  const validated = validateRecord(input);

  const record =
    isKind(validated, "ruling") &&
    INSPECTION_SUBJECT.has(validated.data["subject"])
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

  const prepared = isPhase(record, "integrate", "verification")
    ? prepareVerification(session, fold, record)
    : prepareFlat(session, fold, record);

  if (record.kind === "ruling") {
    checkCorrection(session, fold, record.data);
  }

  // SAFETY: the prepared data derives from `record.data`, so it keeps the record's kind and phase.
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- spreading a union record with new data loses the kind-to-phase pairing.
  const preparedRecord = { ...record, data: prepared.data } as RecordInput;

  // A verification record or a late-fix ruling can move the window, so it reports the entries that the move leaves unmatched.
  const seq = fold.lastSeq + 1;

  const lateFixWarnings =
    isPhase(record, "integrate", "verification") ||
    (record.kind === "ruling" && LATE_FIX_SUBJECT.has(record.data["subject"]))
      ? addedLateFixWarnings(
          {
            ...fold,
            records: [...fold.records, { ...preparedRecord, key, seq, at: "" }],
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
        !safeRelativePath(relative) ||
        relative.split("/").includes("..") ||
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
    record: preparedRecord,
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
      // `stored` defaults to false, so the envelope refuses the `seq`, `at` and `batchEndSeq` this stamp sets.
      const record = validateRecord(input);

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

/** The one write path: validates, dedupes and stamps `items` against the fold, refuses missing step-back rulings, writes the batch, then extends the fold. `external` refuses a hand-written cleanup checkpoint key. */
const commitBatch = async (
  session: string,
  fold: Fold,
  items: readonly unknown[],
  deps: LockDeps & Partial<GitDeps>,
  options: AppendRecordsOptions & { external?: boolean } = {}
) => {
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

    if ("deduped" in prepared) {
      results.push({ seq: prepared.seq, deduped: true });
      continue;
    }

    if (
      options.external === true &&
      prepared.record.kind === "note" &&
      CLEANUP_KEY.parse(prepared.key) !== null
    ) {
      throw new ToolError(
        1,
        "invalid-input",
        "Use ledger append - --cleanup for a bound cleanup checkpoint"
      );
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

  fold.records.push(...toWrite);
  fold.lastSeq = working.lastSeq;
  options.onCommit?.(fold);

  return { results, warnings };
};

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

    const { results, warnings } = await commitBatch(
      session,
      fold,
      items,
      deps,
      {
        ...options,
        external: true,
      }
    );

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
  deps: LockDeps & Partial<GitDeps>,
  fn: (tx: LedgerTransaction) => Promise<T>
) =>
  await withLedger(session, tool, deps, async (tx) => ({
    ...(await fn(tx)),
    postFold: tx.fold,
  }));

export const withLedger = async <T>(
  session: string,
  tool: string,
  deps: LockDeps & Partial<GitDeps>,
  fn: (tx: LedgerTransaction) => Promise<T>
) =>
  await withLock(session, tool, deps, async (broken) => {
    const fold = foldLedger(session);

    const append = async (input: unknown) => {
      const { results } = await commitBatch(session, fold, [input], deps);

      return present(results[0], "an append result");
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

/** The run level: the call's explicit value, else the latest `level` record, else the default. Each caller refuses an unknown value in its own terms. */
export const selectedLevel = (fold: Fold, explicit?: unknown): unknown =>
  explicit ?? latest(fold, "level")?.data["level"] ?? DEFAULT_LEVEL;

export const levelGate = (fold: Fold, level?: string): GateResult => {
  const selected = latest(fold, "level");
  const resolvedLevel = selectedLevel(fold, level);

  if (
    isUserLevel(resolvedLevel) &&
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

  if (selectedLevel(fold, level) === "low") {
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
