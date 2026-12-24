import { sortedJson } from "../lib/json.ts";
import type { JsonObject } from "../lib/json.ts";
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
import { STEP_BACK_OUTCOMES, skipsToolEvidence } from "./domain/types.ts";
import { currentTree, isCleanTree } from "./evidence.ts";
import { approvalChain } from "./gates.ts";
import type { GitDeps } from "./git.ts";
import { integrationCheckout } from "./integration-state.ts";
import { currentHashes } from "./ledger.ts";
import { present } from "./narrow.ts";
import { ToolError } from "./output.ts";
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
import { reviewDirectory, savedRound } from "./review-state.ts";
import { prepareVerification } from "./verification-record.ts";
import { addedLateFixWarnings } from "./verification-state.ts";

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

/** The findings that one round stored; undefined when its file is absent, unreadable or malformed. */
const storedFindings = (session: string, review: string, round: number) => {
  const { findings } = savedRound(reviewDirectory(session, review), round);

  return findings.state === "ok" ? findings.value : undefined;
};

const refuseCorrection: (why: string) => never = (why) => {
  throw new ToolError("invalid-record", `severity correction refused: ${why}`);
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

  const {
    review,
    finding: id,
    round,
  } = present(parseReviewSubject(subject), "review subject of a correction");

  const finding = storedFindings(session, review, round)?.findings.find(
    (row) => row.id === id
  );

  if (finding === undefined) {
    refuseCorrection(
      `stored finding ${
        id
      } is absent or unreadable. Use a finding listed in that round's findings.json.`
    );
  }

  const impact = IMPACTS.find((value) => value === finding.impact);
  const trigger = TRIGGERS.find((value) => value === finding.trigger);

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

    if (storedFindings(session, review, round)?.stepBack) {
      missing.add(subject);
    }
  }

  if (missing.size) {
    throw new ToolError(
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
  new ToolError("invalid-record", `inspection ruling refused: ${why}`);

/** Refuses an `inspection:` ruling unless the bound plan reads, parses and holds the criterion as `inspect`; only that class lets the orchestrator complete a criterion. */
const checkInspection = (root: string, fold: Fold, subject: string) => {
  const criterion = INSPECTION_SUBJECT.parse(subject)?.["criterion"] ?? "";
  const read = boundPlan(fold, root);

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
  new ToolError("invalid-record", `waiver refused: ${why}`);

/** Refuses a waiver whose subject the bound plan does not hold: a command must be one the plan lists, and a criterion must be an `inspect` or `review` one. A plan that cannot be read stores the waiver with a warning, because a user decision must not vanish with an unreadable file. */
const checkWaiver = (
  root: string,
  fold: Fold,
  { command, criterion = "" }: RecordInput<"waiver">["data"]
) => {
  const subject =
    command === undefined ? `criterion ${criterion}` : `\`${command}\``;

  const read = boundPlan(fold, root);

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
const deviationWarnings = (root: string, fold: Fold, subject: string) => {
  const req = DEVIATION_SUBJECT.parse(subject)?.["req"] ?? "";
  const spec = binding(fold)?.spec;

  if (spec === undefined) {
    return [`deviation ${req} not verified: no spec is bound`];
  }

  const read = readSpec(root, spec);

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

// SECTION: Tree binding

/** A decision on the integration tree, as the two messages about its binding name it. */
interface TreeDecision {
  refused: string;
  stored: string;
}

/** The tree of the open integration checkout that an append binds to, and whether the checkout holds uncommitted work. */
interface TreeBinding {
  tree: string;
  dirty: boolean;
}

/** A decision takes its tree from the append, never from the input. The tree joins the stored key (`<key>@<tree>`), so the same input dedupes on one tree and re-records on a moved tree. */
const stampTree = <R extends RecordInput>(record: R, tree: string | null) => ({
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
  deps: GitDeps
): Promise<TreeBinding | null> => {
  const cwd = integrationCheckout(session, fold);

  if (cwd === null) {
    return null;
  }

  try {
    const current = await currentTree(deps, session, cwd);

    return { tree: current.headTree, dirty: !isCleanTree(current) };
  } catch {
    return null;
  }
};

/** Binds a decision to the integration tree it judged, or warns when no checkout is readable; uncommitted work refuses, because the tree would not name what was judged. */
export const bindDecision = <R extends RecordInput>(
  record: R,
  { decision, head }: { decision: TreeDecision; head: TreeBinding | null }
) => {
  if (head?.dirty === true) {
    throw new ToolError(
      "integration-dirty",
      `${decision.refused} refused: the integration checkout holds uncommitted work; commit or discard it, then record the decision on the tree that was judged`
    );
  }

  return {
    record: stampTree(record, head?.tree ?? null),
    warnings:
      head === null
        ? [
            `no readable integration checkout; the ${decision.stored} is stored without a tree`,
          ]
        : [],
  };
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

interface PrepareContext {
  session: string;
  root: string;
  fold: Fold;
  key: string;
}

interface AppendRule<K extends Kind> {
  /** The decision on the integration tree that the record holds; the append binds the record to that tree. */
  judges?: (record: RecordInput<K>) => TreeDecision | undefined;
  /** The record in the one form that dedupe compares. */
  normalize?: (record: RecordInput<K>, root: string) => RecordInput<K>;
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
      "invalid-record",
      "approval needs bound artifacts; append a bind record (data: an object with spec, plan?, design?) first. Currently bound artifact kinds: none."
    );
  }

  const hashes = currentHashes(root, bound);
  const artifacts = artifactKinds(bound).toSorted();

  if (
    sortedJson(artifacts) !==
      sortedJson(artifactKinds(approval.data).toSorted()) ||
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
      "invalid-record",
      `data.artifact "${artifact}" is not bound; append a bind record that includes it first. Currently bound artifact kinds: ${kinds.length ? kinds.join(", ") : "none"}.`
    );
  }
};

type AppendRules = { readonly [K in Kind]?: AppendRule<K> };

/** What an append does beyond the registry's field and author rules, per kind; a kind without a rule is stored as validated. */
const APPEND_RULES: AppendRules = {
  bind: {
    normalize: normalizedBind,
    identity: bindPaths,
    prepare: (record, { root }) => {
      for (const kind of artifactKinds(record.data)) {
        const relative = record.data[kind] ?? "";

        if (
          artifactKind(relative) !== kind ||
          repositoryFile(root, relative) === undefined
        ) {
          throw new ToolError("invalid-record", bindPathMessage(kind, root));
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
        warnings: pendingRejectionWarnings(
          context.session,
          context.root,
          context.fold
        ),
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
    prepare: (record, { root, fold }) => ({
      record,
      warnings: checkWaiver(root, fold, record.data),
    }),
  },
  "manual-complete": {
    judges: () => ({ refused: "manual-complete", stored: "manual-complete" }),
  },
  ruling: {
    judges: ({ data }) =>
      INSPECTION_SUBJECT.has(data.subject)
        ? { refused: "inspection ruling", stored: "inspection" }
        : undefined,
    prepare: (record, context) => {
      const { session, root, fold } = context;
      const { subject } = record.data;
      const warnings = concernWarnings(fold, subject);

      if (DEVIATION_SUBJECT.has(subject)) {
        warnings.push(...deviationWarnings(root, fold, subject));
      }

      if (INSPECTION_SUBJECT.has(subject)) {
        checkInspection(root, fold, subject);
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

/** Whether a stored row holds what `input` records, apart from the fields that an append adds. */
export const sameContent = (stored: RecordInput, input: RecordInput) => {
  if (stored.kind !== input.kind) {
    return false;
  }

  const { identity } = appendRule(input.kind);

  const content = ({ by, quote, data }: RecordInput) =>
    sortedJson([by, quote, identity?.(data, input.data) ?? data]);

  return content(stored) === content(input);
};
