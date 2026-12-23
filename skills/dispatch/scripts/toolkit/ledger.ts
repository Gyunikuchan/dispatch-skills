import fs from "node:fs";
import path from "node:path";

import { errorMessage } from "../lib/fs-ext.ts";
import { isRecord, parseJson } from "../lib/json.ts";
import type { JsonObject } from "../lib/json.ts";
import { DEFAULT_LEVEL, isLevel, isUserLevel } from "../lib/level.ts";
import type { Level } from "../lib/level.ts";
import {
  insertLedgerRows,
  ledgerRecords,
  readDb,
  SESSION_DB,
  writeDb,
} from "../lib/session-db.ts";
import { readManifest } from "../lib/session.ts";
import { codeReviewRequired, planApprovalRequired } from "../policy/roster.ts";
import type { PhasePolicy } from "../policy/roster.ts";
import {
  artifactHash,
  artifactKind,
  isArtifactKind,
  readSpec,
} from "./artifacts.ts";
import type { ArtifactKind } from "./artifacts.ts";
import { normalizeBindPath } from "./bind-path.ts";
import { loadRejections, pendingRejectionWarnings } from "./confirmations.ts";
import { readRepositoryFile, repositoryFile } from "./contained-path.ts";
import {
  isExternalSkippedNote,
  isLiteNoteKey,
} from "./domain/fix-review-lite.ts";
import {
  CLEANUP_KEY,
  CONCERN_SUBJECT,
  DEVIATION_SUBJECT,
  INSPECTION_SUBJECT,
  LATE_FIX_SUBJECT,
  parseReviewSubject,
  reviewId,
  stepBackSubject,
} from "./domain/ids.ts";
import {
  currentRating,
  effectiveSeverity,
  findingRulings,
  gatingSeverity,
  IMPACTS,
  TRIGGERS,
} from "./domain/severity.ts";
import { stableValue } from "./domain/stable-value.ts";
import { STEP_BACK_OUTCOMES, skipsToolEvidence } from "./domain/types.ts";
import { currentTree, isCleanTree } from "./evidence.ts";
import type { GitDeps } from "./git.ts";
import { integrationCheckout } from "./integration-state.ts";
import { lintArtifact } from "./lint.ts";
import { LOCK_WAIT_MS, withLease } from "./lock.ts";
import type { LockDeps } from "./lock.ts";
import { present, textValue } from "./narrow.ts";
import { ToolError, refuse } from "./output.ts";
import { boundPlan } from "./plan-view.ts";
import { danglingConcernWarning, storedConcernSubjects } from "./proof-view.ts";
import {
  defaultKey,
  isKind,
  isPhase,
  KINDS,
  latest,
  openEscalations,
  rowsOf,
  validateRecord,
  VERIFICATION_APPENDED,
} from "./records.ts";
import type { Fold, Hashes, LedgerRecord, RecordInput } from "./records.ts";
import {
  finishedPlanRound,
  readStored,
  reviewDirectory,
  reviewFindingsFile,
  reviewRoundDirectory,
} from "./review-state.ts";
import { prepareVerification } from "./verification-record.ts";
import { lateFixes } from "./verification-state.ts";

export const foldLedger = (session: string): Fold => {
  const records: LedgerRecord[] = [];

  for (const { seq, record } of readDb(session, ledgerRecords)) {
    let kind = "";

    try {
      const parsed = parseJson(record);

      // The kind shows even when validation refuses the rest of the record.
      if (isRecord(parsed) && typeof parsed["kind"] === "string") {
        kind = `, kind ${parsed["kind"]}`;
      }

      const stored = validateRecord(parsed, true);

      if (stored.seq !== seq) {
        throw new Error(`seq is ${stored.seq}, not the row number`);
      }

      records.push(stored);
    } catch (error) {
      throw new ToolError(
        2,
        "ledger-corrupt",
        `invalid record at seq ${seq}${kind}: ${errorMessage(error)}`
      );
    }
  }

  return { records, lastSeq: records.at(-1)?.seq ?? 0 };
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

/** The artifact-path entries of bind data; `hashes` is stored metadata, not a bound path. */
export const bindPaths = (data: JsonObject): JsonObject =>
  Object.fromEntries(
    Object.entries(data).filter(([kind]) => isArtifactKind(kind))
  );

/** The bind with the canonical hash of each bound file at bind time, so the first edit derives `before` from them; an unreadable file gets none, so every kind is optional. */
export const withBindHashes = <T extends { data: JsonObject }>(
  record: T,
  hashes: Hashes
): T => ({
  ...record,
  data: {
    ...record.data,
    hashes: Object.fromEntries(
      Object.entries(hashes).filter(
        ([kind, hash]) =>
          typeof hash === "string" && Object.hasOwn(record.data, kind)
      )
    ),
  },
});

// Dedupe compares input fields only: the append adds the stored-only fields to a verification record, sets `outcome` when the input omits it (an explicit input `outcome` is still compared) and stores `open` without the issues of rows outside the verified REQ scope; only an explicit-key retry whose scoped `open` differs dedupes instead of refusing, because default keys hash the input `open`.
const APPENDED = new Set(VERIFICATION_APPENDED);

const content = (record: RecordInput | LedgerRecord, keep?: unknown) => {
  // A stored bind adds `hashes`, so a retry compares the bound paths.
  const data = record.kind === "bind" ? bindPaths(record.data) : record.data;

  return stableValue({
    kind: record.kind,
    by: record.by,
    ...(record.quote !== undefined && { quote: record.quote }),
    data: isPhase(record, "integrate", "verification")
      ? Object.fromEntries(
          Object.entries(data).filter(
            ([key]) =>
              !APPENDED.has(key) || (key === "outcome" && keep !== undefined)
          )
        )
      : data,
  });
};

type ApprovalChainResult =
  | { allowed: true }
  | { allowed: false; reason: "unrecorded-change" | "intent-change" };

/** Follows recorded non-intent edits from one hash to the hash they end at. */
const walkEdits = (start: string, rows: readonly LedgerRecord<"edit">[]) => {
  let hash = start;

  for (const edit of rows) {
    if (edit.data.before !== hash) {
      return { allowed: false as const, reason: "unrecorded-change" as const };
    }

    if (edit.data.class !== "non-intent") {
      return { allowed: false as const, reason: "intent-change" as const };
    }

    hash = edit.data.after;
  }

  return { allowed: true as const, hash };
};

export const approvalChain = (
  fold: Fold,
  artifact: string,
  approved: string,
  current: string | null | undefined,
  approvalSeq?: number
): ApprovalChainResult => {
  const edits = rowsOf(fold, "edit").filter(
    (row) => row.data.artifact === artifact
  );

  const before =
    approvalSeq === undefined
      ? edits
      : edits.filter((row) => row.seq < approvalSeq);

  const baselines = [approved];

  // Earlier edit history is unrelated when a later recorded edit starts from the approved hash.
  const chainStart = before.findLastIndex(
    (edit) => edit.data.before === approved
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

const refuseCorrection: (why: string) => never = (why) => {
  throw new ToolError(
    1,
    "invalid-record",
    `severity correction refused: ${why}`
  );
};

/** Refuses a severity correction the stored finding or earlier rulings cannot support; fails closed when the finding is unreadable. */
// oxlint-disable-next-line eslint/complexity -- correction validation branches per record shape, stored finding, and impact transition.
const checkCorrection = (
  session: string,
  fold: Fold,
  data: RecordInput<"ruling">["data"]
) => {
  if (data.impact === undefined && data.trigger === undefined) {
    return;
  }

  const { subject } = data;
  const parsed = parseReviewSubject(subject);

  // The review charset has no separator or leading dot, so the file stays inside the session reviews; `..` is refused by name.
  if (parsed === null || parsed.review.includes("..")) {
    refuseCorrection(
      "data.subject must be review:<review>:R<n>-F<nnn>, with no `..` in the review name"
    );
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
  }

  const impact = IMPACTS.find((value) => value === finding["impact"]);
  const trigger = TRIGGERS.find((value) => value === finding["trigger"]);

  if (!impact || !trigger) {
    refuseCorrection(
      `finding ${id} has no stored impact and trigger to correct`
    );
  }

  const current = currentRating(
    { impact, trigger },
    rowsOf(fold, "ruling").filter((row) => row.data.subject === subject)
  );

  const currentSummary = `; current: impact=${current.impact}, trigger=${current.trigger}`;

  if (
    (data.impact ?? current.impact) === current.impact &&
    (data.trigger ?? current.trigger) === current.trigger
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
      row.kind === "ruling" && row.data.ruling === "accepted"
        ? parseReviewSubject(row.data.subject)
        : null;

    if (parsed === null) {
      continue;
    }

    const { review, round } = parsed;
    const subject = stepBackSubject(review, round);

    if (
      rowsOf(fold, "ruling").some((other) => other.data.subject === subject)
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

/** Warnings for a `concern:` ruling: no gate reads it, so the append only reports a dangling subject; the contract already refused an unknown value. */
const concernWarnings = (fold: Fold, subject: string) =>
  CONCERN_SUBJECT.has(subject)
    ? danglingConcernWarning(storedConcernSubjects(fold), subject)
    : [];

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

const waiverRefusal = (why: string) =>
  new ToolError(1, "invalid-record", `waiver refused: ${why}`);

/** Refuses a waiver whose subject the bound plan does not hold: a command must be one the plan lists, and a criterion must be an `inspect` or `review` one. A plan that cannot be read stores the waiver with a warning, because a user decision must not vanish with an unreadable file. */
const checkWaiver = (
  session: string,
  fold: Fold,
  { command, criterion = "" }: RecordInput<"waiver">["data"]
) => {
  const subject =
    command === undefined ? `criterion ${criterion}` : `\`${command}\``;

  const read = boundPlan(fold, readManifest(session).repositoryRoot);

  if (read.state !== "ok") {
    return [
      `waiver of ${subject} not verified: the bound plan is ${read.state}`,
    ];
  }

  if (command !== undefined) {
    if (!read.plan.checks.includes(command)) {
      throw waiverRefusal(
        `the bound plan lists no command \`${command}\`; name one exactly as the plan writes it`
      );
    }

    return [];
  }

  const held = read.plan.criteria.find(({ id }) => id === criterion);

  if (held === undefined) {
    throw waiverRefusal(`the bound plan has no criterion ${criterion}`);
  }

  if (!skipsToolEvidence(held.evidence)) {
    throw waiverRefusal(
      `${criterion} rests on plan commands; name the failing command in data.command`
    );
  }

  return [];
};

/** Warnings for a `deviation:` ruling: it appends either way, but a REQ that the bound spec cannot confirm is never left silent. */
const deviationWarnings = (session: string, fold: Fold, subject: string) => {
  const req = DEVIATION_SUBJECT.parse(subject)?.["req"] ?? "";
  const spec = latest(fold, "bind")?.data.spec;

  if (spec === undefined) {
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

const NO_CHECKOUT_WARNING = (what: string) =>
  `no readable integration checkout; the ${what} is stored without a tree`;

/** The stored data and warnings of a non-verification record. */
const prepareFlat = (
  session: string,
  fold: Fold,
  { kind, data }: RecordInput
) => {
  if (kind === "manual-complete") {
    return {
      data,
      warnings: "tree" in data ? [] : [NO_CHECKOUT_WARNING(kind)],
    };
  }

  if (kind === "waiver") {
    return { data, warnings: checkWaiver(session, fold, data) };
  }

  if (kind !== "ruling") {
    return { data, warnings: [] };
  }

  const { subject } = data;
  const warnings = concernWarnings(fold, subject);

  if (DEVIATION_SUBJECT.has(subject)) {
    warnings.push(...deviationWarnings(session, fold, subject));
  }

  if (!INSPECTION_SUBJECT.has(subject)) {
    return { data, warnings };
  }

  checkInspection(session, fold, subject);

  if (!("tree" in data)) {
    warnings.push(NO_CHECKOUT_WARNING("inspection"));
  }

  return { data, warnings };
};

/** The tree of the open integration checkout that an append binds to, and whether the checkout holds uncommitted work. */
interface TreeBinding {
  tree: string;
  dirty: boolean;
}

/** An inspection ruling or a `manual-complete` takes its tree from the append, never from the input. The tree joins the stored key (`<key>@<tree>`), so the same input dedupes on one tree and re-records on a moved tree. */
const stampTree = <R extends RecordInput<"ruling" | "manual-complete">>(
  record: R,
  tree: string | null
) => ({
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
): Promise<TreeBinding | null> => {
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
    const current = await currentTree({ run }, session, cwd);

    return { tree: current.headTree, dirty: !isCleanTree(current) };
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

const isManualComplete = (item: unknown) =>
  isRecord(item) && item["kind"] === "manual-complete";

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

const bindPathMessage = (kind: string, root: string) =>
  `data.${kind} must name an existing .${kind}.md file inside the repository (repository-relative or absolute path under ${root})`;

/** The bind record with each path in its canonical repository-relative form; a path that cannot name a repository file refuses. */
const normalizedBind = (
  record: RecordInput<"bind">,
  root: string
): RecordInput<"bind"> => {
  const normalize = (kind: ArtifactKind, file: string) => {
    const normalized = normalizeBindPath(file, root, process.platform);

    if ("reason" in normalized) {
      throw new ToolError(
        1,
        "invalid-record",
        `${bindPathMessage(kind, root)}: ${normalized.reason}`
      );
    }

    return normalized.path;
  };

  const { spec, plan, design } = record.data;

  return {
    ...record,
    data: {
      ...record.data,
      spec: normalize("spec", spec),
      ...(plan !== undefined && { plan: normalize("plan", plan) }),
      ...(design !== undefined && { design: normalize("design", design) }),
    },
  };
};

// SECTION: Delegated approval

const delegationRefusal = (why: string) =>
  new ToolError(1, "invalid-record", `delegated approval refused: ${why}`);

/** The canonical real directory of the session at a repository-relative path; undefined without a session database file inside the repository. The native form fixes the letter case that Windows leaves free, so two paths to one directory compare equal. */
const sessionAt = (root: string, relative: string) => {
  const file = repositoryFile(root, `${relative}/${SESSION_DB}`);

  return file === undefined
    ? undefined
    : fs.realpathSync.native(path.dirname(file));
};

/** Why no settled plan review covers the plan, or undefined when one does: the last finished round that reaches the plan hash through recorded non-intent edits leaves no MUST finding open, and only a rejection that the review confirmed settles a MUST. */
const planReviewGap = (
  session: string,
  fold: Fold,
  plan: string,
  planHash: string | null | undefined
) => {
  const round = finishedPlanRound(
    session,
    plan,
    (reviewed) => approvalChain(fold, "plan", reviewed, planHash).allowed
  );

  if (round === undefined) {
    return "no finished plan review round covers the bound plan";
  }

  const review = reviewId("plan", plan);

  const confirmed = new Set(
    loadRejections(session, fold, [review])
      .filter(({ state }) => state === "confirmed")
      .map(({ request }) => request.finding)
  );

  const rulings = rowsOf(fold, "ruling");

  const open = round.findings.find((finding) => {
    const history = findingRulings(rulings, review, finding.id);
    const ruling = history.at(-1);

    return (
      gatingSeverity(finding, history) === "MUST" &&
      !(
        ruling?.data.ruling === "rejected" &&
        ruling.data.rationale.trim() !== "" &&
        (effectiveSeverity(finding, history) !== "MUST" ||
          confirmed.has(finding.id))
      )
    );
  });

  return open === undefined
    ? undefined
    : `MUST finding ${open.id} of plan review round ${round.number} is not settled`;
};

/** Judges only an approval with `delegatedFrom`: refuses a delegated child plan approval unless the seeding design session holds the user's `allIncrements` approval with the same quote, the bound plan lints without errors, no escalation is open and a settled plan review covers the plan. */
const checkDelegatedApproval = (
  session: string,
  root: string,
  fold: Fold,
  bind: LedgerRecord<"bind">,
  approval: RecordInput<"approval">,
  hashes: Hashes
) => {
  const { delegatedFrom: from } = approval.data;

  if (from === undefined) {
    return;
  }

  const parentSession = sessionAt(root, from);

  if (parentSession === undefined) {
    throw delegationRefusal(
      `${from} holds no session database inside the repository`
    );
  }

  const parent = foldLedger(parentSession);
  const child = fs.realpathSync.native(session);

  if (
    !rowsOf(parent, "increment", "seeded").some(
      (row) => sessionAt(root, row.data.sessionDir) === child
    )
  ) {
    throw delegationRefusal(`${from} never seeded this session`);
  }

  const design = latestDesignApproval(parent);

  if (
    design?.by !== "user" ||
    design.data.allIncrements !== true ||
    design.quote !== approval.quote ||
    !designApprovalCurrent(parent, hashes.spec, hashes.design, undefined)
  ) {
    throw delegationRefusal(
      `${from} holds no current user design approval with allIncrements and this quote`
    );
  }

  const plan = repositoryFile(root, present(bind.data.plan, "the bound plan"));

  if (plan === undefined) {
    throw delegationRefusal("the bound plan is not a repository file");
  }

  const lint = lintArtifact(plan, { repositoryRoot: root, fold, bind });

  if (lint.errors.length > 0) {
    throw delegationRefusal(
      `the bound plan lints with ${lint.errors.length} errors; it needs none`
    );
  }

  const open = openEscalations(fold);

  if (open.length > 0) {
    throw delegationRefusal(
      `open escalation ${open.map((row) => row.data.id).join(", ")}`
    );
  }

  const gap = planReviewGap(session, fold, plan, hashes.plan);

  if (gap !== undefined) {
    throw delegationRefusal(gap);
  }
};

// oxlint-disable-next-line eslint/complexity -- preparation branches per dedup hit, record kind, and artifact binding.
const prepareRecord = (
  session: string,
  fold: Fold,
  input: unknown,
  binding: TreeBinding | null = null,
  checkBind?: BindCheck
): PreparedRecord => {
  // `stored` defaults to false, so the envelope refuses the stored-only `seq` and `at`.
  const checked = validateRecord(input);
  const root = readManifest(session).repositoryRoot;

  // Normalizing before dedup makes the absolute and relative forms of one file one record.
  const validated =
    checked.kind === "bind" ? normalizedBind(checked, root) : checked;

  const manual = isKind(validated, "manual-complete");

  const judged =
    manual ||
    (isKind(validated, "ruling") &&
      INSPECTION_SUBJECT.has(validated.data.subject));

  if (judged && binding?.dirty === true) {
    refuse(
      "integration-dirty",
      `${manual ? "manual-complete" : "inspection ruling"} refused: the integration checkout holds uncommitted work; commit or discard it, then record the decision on the tree that was judged`
    );
  }

  const record = judged
    ? stampTree(validated, binding?.tree ?? null)
    : validated;

  const key = record.key ?? defaultKey(record);
  const existing = fold.records.find((row) => row.key === key);

  if (existing) {
    const keep = isPhase(record, "integrate", "verification")
      ? record.data.outcome
      : undefined;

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
    (record.kind === "ruling" && LATE_FIX_SUBJECT.has(record.data.subject))
      ? addedLateFixWarnings(
          {
            ...fold,
            records: [...fold.records, { ...preparedRecord, key, seq, at: "" }],
          },
          seq
        )
      : [];

  const bind = latest(fold, "bind");
  const bound = bindPaths(bind?.data ?? {});

  if (record.kind === "bind") {
    for (const [kind, file] of Object.entries(record.data)) {
      const relative = textValue(file);

      if (
        artifactKind(relative) !== kind ||
        repositoryFile(root, relative) === undefined
      ) {
        throw new ToolError(1, "invalid-record", bindPathMessage(kind, root));
      }
    }

    checkBind?.(record);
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
    const artifacts = Object.keys(bound).toSorted();

    const approved: JsonObject = record.data;

    // `allIncrements` and `delegatedFrom` are fields of the approval, never artifact hashes.
    const approvedArtifacts = Object.keys(approved)
      .filter((field) => field !== "allIncrements" && field !== "delegatedFrom")
      .toSorted();

    if (
      stableValue(artifacts) !== stableValue(approvedArtifacts) ||
      artifacts.some(
        (artifact) =>
          !approvalChain(
            fold,
            artifact,
            textValue(approved[artifact]),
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

    checkDelegatedApproval(session, root, fold, bind, record, hashes);
  }

  if (record.kind === "edit" && !Object.hasOwn(bound, record.data.artifact)) {
    const boundKinds = Object.keys(bound).toSorted();
    const boundSummary = boundKinds.length ? boundKinds.join(", ") : "none";
    throw new ToolError(
      1,
      "invalid-record",
      `data.artifact "${record.data.artifact}" is not bound; append a bind record that includes it first. Currently bound artifact kinds: ${boundSummary}.`
    );
  }

  // Warns only: delivery and report completion keep refusing a pending rejection.
  const approvalWarnings =
    record.kind === "approval" ? pendingRejectionWarnings(session, fold) : [];

  return {
    record:
      record.kind === "bind"
        ? withBindHashes(preparedRecord, currentHashes(root, record.data))
        : preparedRecord,
    key,
    warnings: [...prepared.warnings, ...lateFixWarnings, ...approvalWarnings],
  };
};

// The `JsonObject` view lets the stamped record go into a ledger row.
const stampRecord = (
  record: RecordInput,
  key: string,
  seq: number,
  at: string
): LedgerRecord & JsonObject => ({ ...record, key, seq, at });

/** Validates and stamps one batch with consecutive seqs from `firstSeq`; it reads no manifest and takes no lease, so it runs before a session exists. */
export const stampRecords = (
  inputs: readonly RecordInput[],
  firstSeq: number,
  at: string
) =>
  inputs.map((input, index) => {
    // `stored` defaults to false, so the envelope refuses the `seq` and `at` this stamp sets.
    const record = validateRecord(input);

    return stampRecord(
      record,
      record.key ?? defaultKey(record),
      firstSeq + index,
      at
    );
  });

type BindCheck = (bind: Extract<RecordInput, { kind: "bind" }>) => void;

interface AppendRecordsOptions {
  onCommit?: (fold: Fold) => void;
  /** Judges each new bind before the batch commits; a throw writes nothing. */
  checkBind?: BindCheck;
}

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

/** The one write path: validates, dedupes and stamps `items` against the fold, refuses missing step-back rulings, commits the batch in one transaction, then extends the fold. `external` refuses a hand-written cleanup checkpoint key, a hand-written skipped lite note and a lite note by tool. */
const commitBatch = async (
  session: string,
  fold: Fold,
  items: readonly unknown[],
  deps: LockDeps & Partial<GitDeps>,
  options: AppendRecordsOptions & { external?: boolean } = {}
) => {
  // One read serves the batch: an inspection or a user decision binds the tree that evidence binds to at this append.
  const binding = items.some(
    (item) => isManualComplete(item) || isInspectionRuling(item)
  )
    ? await integrationHeadTree(session, fold, deps)
    : null;

  const working: Fold = {
    records: [...fold.records],
    lastSeq: fold.lastSeq,
  };

  const results: { seq: number; deduped: boolean }[] = [];
  const toWrite: (LedgerRecord & JsonObject)[] = [];
  const warnings: string[] = [];

  for (const item of items) {
    const prepared = prepareRecord(
      session,
      working,
      item,
      binding,
      options.checkBind
    );

    if ("deduped" in prepared) {
      results.push({ seq: prepared.seq, deduped: true });
      continue;
    }

    if (options.external === true && prepared.record.kind === "note") {
      if (CLEANUP_KEY.parse(prepared.key) !== null) {
        throw new ToolError(
          1,
          "invalid-input",
          "Use ledger append - --cleanup for a bound cleanup checkpoint"
        );
      }

      if (isExternalSkippedNote(prepared.key, prepared.record.data.text)) {
        throw new ToolError(
          1,
          "invalid-input",
          "Only brief fix-review-lite --skip records a skipped lite note"
        );
      }

      if (prepared.record.by === "tool" && isLiteNoteKey(prepared.key)) {
        throw new ToolError(
          1,
          "invalid-input",
          "A lite note is by orchestrator; only the toolkit records one by tool"
        );
      }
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
    writeDb(session, (tx) => {
      insertLedgerRows(tx, toWrite);
    });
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
  await withLedger(session, deps, async ({ fold }) => {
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
  deps: LockDeps & Partial<GitDeps>,
  fn: (tx: LedgerTransaction) => Promise<T>
) =>
  await withLedger(session, deps, async (tx) => ({
    ...(await fn(tx)),
    postFold: tx.fold,
  }));

export const withLedger = async <T>(
  session: string,
  deps: LockDeps & Partial<GitDeps>,
  fn: (tx: LedgerTransaction) => Promise<T>
) =>
  await withLease(session, "session", deps, LOCK_WAIT_MS, async (broken) => {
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
    const text =
      typeof filter.since === "string" || typeof filter.since === "number"
        ? String(filter.since).trim()
        : "";

    since = Number(text);

    if (text === "" || !Number.isSafeInteger(since) || since < 0) {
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

/** The run level that the ledger holds: the latest `level` record, else the default. */
export const recordedLevel = (fold: Fold): Level =>
  latest(fold, "level")?.data.level ?? DEFAULT_LEVEL;

/** The run level: the call's explicit value, else the recorded level; undefined for an explicit value that names no level, which each caller refuses in its own terms. */
export const selectedLevel = (
  fold: Fold,
  explicit?: unknown
): Level | undefined => {
  const level = explicit ?? recordedLevel(fold);

  return isLevel(level) ? level : undefined;
};

export const levelGate = (fold: Fold, level?: string): GateResult => {
  const selected = latest(fold, "level");
  const resolvedLevel = selectedLevel(fold, level);

  if (
    isUserLevel(resolvedLevel) &&
    (selected?.by !== "user" || selected.data.level !== resolvedLevel)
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
  const confirmed = latest(fold, "confirm")?.data.spec;

  if (
    typeof specHash !== "string" ||
    confirmed === undefined ||
    !approvalChain(fold, "spec", confirmed, specHash).allowed
  ) {
    return { allowed: false, reason: "missing-confirmation" };
  }

  return { allowed: true };
};

/** True when the selected level's `plan-review` targets entry is `0`; an unknown level never skips approval. */
export const planApprovalSkipped = (
  fold: Fold,
  policy: PhasePolicy | undefined,
  level?: string
) => {
  const selected = selectedLevel(fold, level);

  return selected !== undefined && !planApprovalRequired(policy, selected);
};

/** False only when the selected level's `code-review` rounds or targets entry is `0`, the levels where `review run` staffs no round. */
export const codeReviewOwed = (fold: Fold, policy: PhasePolicy | undefined) =>
  codeReviewRequired(policy, recordedLevel(fold));

export const gate = (
  fold: Fold,
  current: Hashes,
  policy: PhasePolicy | undefined,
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

  if (planApprovalSkipped(fold, policy, level)) {
    return { allowed: true };
  }

  const approval = latest(fold, "approval");
  const bind = latest(fold, "bind");
  const artifacts = Object.keys(bind ? bindPaths(bind.data) : current);

  if (
    !approval ||
    artifacts.some((kind) => !Object.hasOwn(approval.data, kind))
  ) {
    return { allowed: false, reason: "missing-approval" };
  }

  const approved: JsonObject = approval.data;

  for (const artifact of artifacts) {
    const chain = approvalChain(
      fold,
      artifact,
      textValue(approved[artifact]),
      isArtifactKind(artifact) ? current[artifact] : undefined,
      approval.seq
    );

    if (!chain.allowed) {
      return { ...chain, artifact };
    }
  }

  return { allowed: true };
};

/** The latest approval that holds a design. */
export const latestDesignApproval = (fold: Fold) =>
  rowsOf(fold, "approval").findLast((row) => Object.hasOwn(row.data, "design"));

/** True when the selected level needs no approval, or the latest approval that holds a design carries both spec and design hashes that reach the current ones through recorded non-intent edits only. */
export const designApprovalCurrent = (
  fold: Fold,
  specHash: string | null | undefined,
  designHash: string | null | undefined,
  policy: PhasePolicy | undefined,
  level?: string
) => {
  if (planApprovalSkipped(fold, policy, level)) {
    return true;
  }

  const approval = latestDesignApproval(fold);

  const holds = (
    artifact: "spec" | "design",
    current: string | null | undefined
  ) => {
    const approved = approval?.data[artifact];

    return (
      approved !== undefined &&
      approvalChain(fold, artifact, approved, current, approval?.seq).allowed
    );
  };

  return holds("spec", specHash) && holds("design", designHash);
};
