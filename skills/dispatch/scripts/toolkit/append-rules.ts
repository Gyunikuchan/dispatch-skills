import { isRecord } from "../lib/json.ts";
import type { JsonObject } from "../lib/json.ts";
import { readManifest } from "../lib/session.ts";
import { artifactKind, readSpec } from "./artifacts.ts";
import type { ArtifactKind } from "./artifacts.ts";
import { normalizeBindPath } from "./bind-path.ts";
import { pendingRejectionWarnings } from "./confirmations.ts";
import { repositoryFile } from "./contained-path.ts";
import { checkDelegatedApproval } from "./delegated-approval.ts";
import {
  CONCERN_SUBJECT,
  DEVIATION_SUBJECT,
  INSPECTION_SUBJECT,
  LATE_FIX_SUBJECT,
  parseReviewSubject,
  stepBackSubject,
} from "./domain/ids.ts";
import { currentRating, IMPACTS, TRIGGERS } from "./domain/severity.ts";
import { stableValue } from "./domain/stable-value.ts";
import { STEP_BACK_OUTCOMES, skipsToolEvidence } from "./domain/types.ts";
import { approvalChain } from "./gates.ts";
import { treeOf, testedTree } from "./git.ts";
import type { GitDeps } from "./git.ts";
import { integrationCheckout, lateFixes } from "./integration-state.ts";
import { currentHashes } from "./ledger.ts";
import { ToolError, refuse } from "./output.ts";
import { boundPlan } from "./plan-view.ts";
import { danglingConcernWarning, storedConcernSubjects } from "./proof-view.ts";
import {
  artifactKinds,
  binding,
  bindPaths,
  isPhase,
  rowsOf,
  VERIFICATION_APPENDED,
} from "./records.ts";
import type {
  BoundPaths,
  Fold,
  Hashes,
  Kind,
  LedgerRecord,
  RecordInput,
} from "./records.ts";
import {
  readStored,
  reviewDirectory,
  reviewFindingsFile,
  reviewRoundDirectory,
} from "./review-state.ts";
import { prepareVerification } from "./verification-record.ts";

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
export const checkStepBack = (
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
  const spec = binding(fold)?.spec;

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
export const integrationHeadTree = async (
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
    const tree = await treeOf({ run }, cwd);

    return {
      tree,
      dirty: (await testedTree({ run }, session, cwd)) !== tree,
    };
  } catch {
    // A checkout that Git cannot read binds no tree.
    return null;
  }
};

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

// SECTION: Rule per kind

interface NormalizeContext {
  root: string;
  /** The integration tree that a `judgesTree` record binds; null when no checkout is readable. */
  tree: TreeBinding | null;
}

interface PrepareContext {
  session: string;
  root: string;
  fold: Fold;
  key: string;
}

interface AppendRule<K extends Kind> {
  /** Whether the record is a decision on the integration tree, which the append binds to it. */
  judgesTree?: (record: RecordInput<K>) => boolean;
  /** The record in the one form that dedupe compares. */
  normalize?: (
    record: RecordInput<K>,
    context: NormalizeContext
  ) => RecordInput<K>;
  /** The data that a retry must repeat: `data` without the fields that `prepare` adds; `input` is the data of the incoming record. */
  identity?: (
    data: RecordInput<K>["data"],
    input: RecordInput<K>["data"]
  ) => JsonObject;
  /** Refuses a new record that the session does not support, or returns what the ledger stores. */
  prepare?: (
    record: RecordInput<K>,
    context: PrepareContext
  ) => { record: RecordInput<K>; warnings: string[] };
}

const isInspection = ({ data }: RecordInput<"ruling">) =>
  INSPECTION_SUBJECT.has(data.subject);

/** Binds a decision to the integration tree it judged; uncommitted work refuses, because the tree would not name what was judged. */
const judgedOnTree = <R extends RecordInput<"ruling" | "manual-complete">>(
  record: R,
  decision: string,
  { tree }: NormalizeContext
) => {
  if (tree?.dirty === true) {
    refuse(
      "integration-dirty",
      `${decision} refused: the integration checkout holds uncommitted work; commit or discard it, then record the decision on the tree that was judged`
    );
  }

  return stampTree(record, tree?.tree ?? null);
};

/** Warnings of a record that can move the verification window: the late-fix entries that the move leaves unmatched. */
const windowWarnings = (record: RecordInput, { fold, key }: PrepareContext) => {
  const seq = fold.lastSeq + 1;

  return addedLateFixWarnings(
    { ...fold, records: [...fold.records, { ...record, key, seq, at: "" }] },
    seq
  );
};

// The append adds these fields to a verification record, sets `outcome` when the input omits it and stores `open` without the issues of rows outside the verified REQ scope. Only an explicit-key retry whose scoped `open` differs dedupes instead of refusing, because default keys hash the input `open`.
const APPENDED = new Set(VERIFICATION_APPENDED);

const checkApproval = (
  approval: RecordInput<"approval">,
  { session, root, fold }: PrepareContext
) => {
  const bound = binding(fold);

  if (!bound) {
    throw new ToolError(
      1,
      "invalid-record",
      "approval needs bound artifacts; append a bind record (data: an object with spec, plan?, design?) first. Currently bound artifact kinds: none."
    );
  }

  const hashes = currentHashes(root, bound);
  const artifacts = artifactKinds(bound).toSorted();

  if (
    stableValue(artifacts) !==
      stableValue(artifactKinds(approval.data).toSorted()) ||
    artifacts.some(
      (artifact) =>
        !approvalChain(
          fold,
          artifact,
          approval.data[artifact] ?? "",
          hashes[artifact]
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

  checkDelegatedApproval(session, root, fold, bound, approval, hashes);
};

const checkEditedArtifact = (artifact: ArtifactKind, fold: Fold) => {
  const bound: BoundPaths = binding(fold) ?? {};

  if (bound[artifact] === undefined) {
    const kinds = artifactKinds(bound).toSorted();

    throw new ToolError(
      1,
      "invalid-record",
      `data.artifact "${artifact}" is not bound; append a bind record that includes it first. Currently bound artifact kinds: ${kinds.length ? kinds.join(", ") : "none"}.`
    );
  }
};

type AppendRules = { readonly [K in Kind]?: AppendRule<K> };

/** What an append does beyond the registry's field and author rules, per kind; a kind without a rule is stored as validated. */
const APPEND_RULES: AppendRules = {
  bind: {
    normalize: (record, { root }) => normalizedBind(record, root),
    identity: bindPaths,
    prepare: (record, { root }) => {
      for (const kind of artifactKinds(record.data)) {
        const relative = record.data[kind] ?? "";

        if (
          artifactKind(relative) !== kind ||
          repositoryFile(root, relative) === undefined
        ) {
          throw new ToolError(1, "invalid-record", bindPathMessage(kind, root));
        }
      }

      return {
        record: withBindHashes(record, currentHashes(root, record.data)),
        warnings: [],
      };
    },
  },
  approval: {
    prepare: (record, context) => {
      checkApproval(record, context);

      // Warns only: delivery and report completion keep refusing a pending rejection.
      return {
        record,
        warnings: pendingRejectionWarnings(context.session, context.fold),
      };
    },
  },
  edit: {
    prepare: (record, { fold }) => {
      checkEditedArtifact(record.data.artifact, fold);

      return { record, warnings: [] };
    },
  },
  waiver: {
    prepare: (record, { session, fold }) => ({
      record,
      warnings: checkWaiver(session, fold, record.data),
    }),
  },
  "manual-complete": {
    judgesTree: () => true,
    normalize: (record, context) =>
      judgedOnTree(record, "manual-complete", context),
    prepare: (record) => ({
      record,
      warnings: "tree" in record.data ? [] : [NO_CHECKOUT_WARNING(record.kind)],
    }),
  },
  ruling: {
    judgesTree: isInspection,
    normalize: (record, context) =>
      isInspection(record)
        ? judgedOnTree(record, "inspection ruling", context)
        : record,
    prepare: (record, context) => {
      const { session, fold } = context;
      const { subject } = record.data;
      const warnings = concernWarnings(fold, subject);

      if (DEVIATION_SUBJECT.has(subject)) {
        warnings.push(...deviationWarnings(session, fold, subject));
      }

      if (isInspection(record)) {
        checkInspection(session, fold, subject);

        if (!("tree" in record.data)) {
          warnings.push(NO_CHECKOUT_WARNING("inspection"));
        }
      }

      checkCorrection(session, fold, record.data);

      if (LATE_FIX_SUBJECT.has(subject)) {
        warnings.push(...windowWarnings(record, context));
      }

      return { record, warnings };
    },
  },
  integrate: {
    identity: (data, input) =>
      data.phase === "verification"
        ? Object.fromEntries(
            Object.entries(data).filter(
              ([field]) =>
                !APPENDED.has(field) ||
                (field === "outcome" && "outcome" in input)
            )
          )
        : data,
    prepare: (record, context) => {
      if (!isPhase(record, "integrate", "verification")) {
        return { record, warnings: [] };
      }

      const { data, warnings } = prepareVerification(
        context.session,
        context.fold,
        record
      );

      const prepared = { ...record, data };

      return {
        record: prepared,
        warnings: [...warnings, ...windowWarnings(prepared, context)],
      };
    },
  },
};

export const appendRule = <K extends Kind>(kind: K): AppendRule<K> =>
  APPEND_RULES[kind] ?? {};
