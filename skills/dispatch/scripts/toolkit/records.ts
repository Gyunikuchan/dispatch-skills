import path from "node:path";

import { sha256 } from "../lib/hash.ts";
import {
  isCount,
  isNonBlank,
  isPositiveInteger,
  isRecord,
  sortedJson,
} from "../lib/json.ts";
import type { JsonObject } from "../lib/json.ts";
import { isUserLevel, LEVELS } from "../lib/level.ts";
import { ToolError } from "../lib/tool-error.ts";
import { ARTIFACT_KINDS, isArtifactKind } from "./artifacts.ts";
import type { ArtifactKind } from "./artifacts.ts";
import type { Concern, LimitEntry } from "./claim-table.ts";
import {
  isLiteNoteKey,
  unfilledPlaceholder,
} from "./domain/fix-review-lite.ts";
import {
  CEILING_ID,
  CONTRACT_CRITERION,
  ceilingReview,
  CONCERN_SUBJECT,
  isConcernId,
  COVERAGE_ID,
  DEVIATION_SUBJECT,
  INCREMENT_KEY,
  INSPECTION_SUBJECT,
  isIncrementId,
  isIssueId,
  LATE_FIX_SUBJECT,
  REPOSITORY_CHANGES_KEY,
  REPOSITORY_RERUN_KEY,
  STEERING_KEY,
  REVIEW_SUBJECT,
  STEP_BACK_SUBJECT,
  SLOT_LABEL_SOURCE,
  VERIFICATION_SUBJECT,
  isArtifactReview,
  isGitObjectId,
} from "./domain/ids.ts";
import {
  isEvidencePath,
  isPlainPath,
  safeRelativePath,
} from "./domain/relative-path.ts";
import {
  IMPACTS,
  RATED_RULINGS,
  RULINGS,
  TRIGGERS,
} from "./domain/severity.ts";
import { BLOCKS, GRADES, STEP_BACK_OUTCOMES } from "./domain/types.ts";
import type { ClaimRow } from "./domain/types.ts";
import { textValue } from "./narrow.ts";
import { clipBytes, SUMMARY_MAX_BYTES } from "./output.ts";

interface Envelope {
  seq: number;
  key: string;
  at: string;
  by: string;
  quote?: string;
}

type InputEnvelope = Omit<Envelope, "seq" | "at" | "key"> & { key?: string };

export type LedgerRecord<K extends Kind = Kind> = K extends PhasedKind
  ? {
      [P in PhaseOf<K>]: Envelope & { kind: K; data: StoredPhaseData<K, P> };
    }[PhaseOf<K>]
  : K extends FlatKind
    ? Envelope & { kind: K; data: FieldData<Kinds[K]["fields"]> }
    : never;

export type RecordInput<K extends Kind = Kind> = K extends PhasedKind
  ? {
      [P in PhaseOf<K>]: InputEnvelope & { kind: K; data: PhaseData<K, P> };
    }[PhaseOf<K>]
  : K extends FlatKind
    ? InputEnvelope & { kind: K; data: FieldData<Kinds[K]["fields"]> }
    : never;

export interface Fold {
  /** The live rows, which every gate and view reads. */
  records: LedgerRecord[];
  /** The rows of dropped follow-ups and cancelled moves; a hand-built fold may omit them. */
  dropped?: LedgerRecord[];
  /** Counts the dropped rows too. */
  lastSeq: number;
}

export type Hashes = Partial<Record<ArtifactKind, string | null>>;

// SECTION: Field rules

interface Rule<T> {
  readonly shape: string;
  readonly parse: (value: unknown, field: string) => T;
}

interface OptionalRule<T> extends Rule<T> {
  readonly optional: true;
}

type Fields = Readonly<Record<string, Rule<unknown>>>;

type Parsed<R> = R extends Rule<infer T> ? T : never;

type OptionalKey<F> = {
  [K in keyof F]: F[K] extends OptionalRule<unknown> ? K : never;
}[keyof F];

type FieldData<F> = {
  [K in Exclude<keyof F, OptionalKey<F>>]: Parsed<F[K]>;
} & { [K in OptionalKey<F>]?: Parsed<F[K]> };

class InvalidFieldError extends ToolError {
  readonly field: string;
  readonly fault: string;

  constructor(field: string, fault: string) {
    super("invalid-record", `${field} is ${fault}`);
    this.name = "InvalidFieldError";
    this.field = field;
    this.fault = fault;
  }
}

const expectedShape = (shape: string) => `invalid; expected ${shape}`;

function invalid(field: string, shape: string): never {
  throw new InvalidFieldError(field, expectedShape(shape));
}

const check = <T>(
  shape: string,
  ok: (value: unknown) => value is T
): Rule<T> => ({
  shape,
  parse: (value, field) => (ok(value) ? value : invalid(field, shape)),
});

const optional = <T>(rule: Rule<T>): OptionalRule<T> => ({
  ...rule,
  optional: true,
});

const isOptional = (rule: Rule<unknown>) => "optional" in rule;

const isString = (value: unknown): value is string => typeof value === "string";

const isInteger = (value: unknown): value is number =>
  Number.isSafeInteger(value);

const text = check("a non-blank string", isNonBlank);

const hash = check(
  "sha256:<64 lowercase hex>",
  (value): value is string =>
    isString(value) && /^sha256:[a-f0-9]{64}$/u.test(value)
);

const git = check("a full 40- or 64-hex Git object id", isGitObjectId);
const integer = check("an integer", isInteger);
const bool = check("a boolean", (value) => typeof value === "boolean");
const string = check("a string", isString);

const seq = check("a non-negative integer", isCount);

const launch = check("a positive ledger seq", isPositiveInteger);
const positive = check("a positive integer", isPositiveInteger);

const choice = <const V extends string>(...values: readonly V[]): Rule<V> =>
  check(`one of ${values.join(", ")}`, (value): value is V =>
    values.some((allowed) => allowed === value)
  );

const listOf = <T>(
  item: Rule<T>,
  shape: string,
  fits: (items: readonly T[]) => boolean = () => true
): Rule<T[]> => ({
  shape,
  parse: (value, field) => {
    if (!Array.isArray(value)) {
      invalid(field, shape);
    }

    const entries: readonly unknown[] = value;

    const items = entries.map((entry, index) =>
      item.parse(entry, `${field}.${index}`)
    );

    return fits(items) ? items : invalid(field, shape);
  },
});

const commits = listOf(git, "an array of full Git object ids");

const array = listOf(text, "an array of non-blank strings");

const reviewFindings = listOf(
  text,
  "a non-empty array of unique finding IDs",
  (items) => items.length > 0 && new Set(items).size === items.length
);

const commandList = listOf(
  text,
  "a non-empty array of non-blank command strings",
  (items) => items.length > 0
);

const isRepositoryPath = (item: unknown): item is string =>
  isNonBlank(item) &&
  safeRelativePath(item) &&
  !item
    .split("/")
    .some((segment) => !segment || segment === "." || segment === "..") &&
  path.posix.normalize(item) === item;

const repositoryPath = check(
  "a normalized repository-relative path with forward slashes",
  isRepositoryPath
);

const incrementId = check("an increment ID I<nn>", isIncrementId);

const fieldNames = (fields: Fields, separator: string) =>
  Object.entries(fields)
    .map(([key, rule]) => (isOptional(rule) ? `${key}?` : key))
    .join(separator);

const describe = (fields: Fields) =>
  `an object with ${fieldNames(fields, ", ")}`;

const assertFields: <F extends Fields>(
  value: unknown,
  fields: F,
  prefix: string
) => asserts value is FieldData<F> = (value, fields, prefix) => {
  if (!isRecord(value)) {
    invalid(prefix, describe(fields));
  }

  for (const key of Object.keys(value)) {
    if (!Object.hasOwn(fields, key)) {
      invalid(
        `${prefix}.${key}`,
        `no such field; allowed: ${Object.keys(fields).join(", ")}`
      );
    }
  }

  for (const [key, rule] of Object.entries(fields)) {
    if (Object.hasOwn(value, key)) {
      rule.parse(value[key], `${prefix}.${key}`);
    } else if (!isOptional(rule)) {
      // One message names every absent field, so one retry fixes them all.
      const others = Object.entries(fields)
        .filter(
          ([name, other]) =>
            name !== key && !Object.hasOwn(value, name) && !isOptional(other)
        )
        .map(([name, other]) => `${prefix}.${name} (${other.shape})`);

      invalid(
        `${prefix}.${key}`,
        `required ${rule.shape}${others.length > 0 ? `; also missing: ${others.join(", ")}` : ""}`
      );
    }
  }
};

const nested = <F extends Fields>(fields: F): Rule<FieldData<F>> => ({
  shape: describe(fields),
  parse: (value, field) => {
    assertFields(value, fields, field);

    return value;
  },
});

const dest = nested({ branch: text, path: text });
const artifacts = nested({ spec: hash, plan: hash, design: optional(hash) });

const bindHashes = nested({
  spec: optional(hash),
  plan: optional(hash),
  design: optional(hash),
});

const reviewFix = nested({
  review: text,
  round: positive,
  generation: positive,
  findings: reviewFindings,
  from: git,
});

export type ReviewFix = Parsed<typeof reviewFix>;

export const validateReviewFix = (input: unknown) =>
  reviewFix.parse(input, "reviewFix");

// The caller of `lint run --edit` authors these; the append derives the artifact and the hashes, except a first `before`.
const authoredEdit = {
  class: choice("non-intent", "intent", "dependency", "discard"),
  affects: array,
  rationale: text,
  diffRef: text,
};

const editInput = { ...authoredEdit, before: optional(hash) };

export type EditInput = FieldData<typeof editInput>;

export const EDIT_INPUT_FIELDS = Object.keys(editInput);

export const validateEditInput = (input: unknown) =>
  nested(editInput).parse(input, "data");

const specPath = check(
  "a repository-relative path with forward slashes, no `..` segment and no scheme",
  (value): value is string => isString(value) && isPlainPath(value)
);

const evidencePath = check(
  "an HTTPS URL or relative file path without whitespace or a root prefix",
  isEvidencePath
);

const evidencePaths = listOf(evidencePath, "an array of evidence paths");

export const coverageDecision = (
  summary: unknown
): { accept: string[] } | { grant: string } | null => {
  const summaryText = String(summary);

  const accept = new RegExp(
    `^accept: (${SLOT_LABEL_SOURCE}(?:, ${SLOT_LABEL_SOURCE})*)$`,
    "u"
  )
    .exec(summaryText)?.[1]
    ?.split(", ");

  if (accept) {
    return new Set(accept).size === accept.length ? { accept } : null;
  }

  return /^grant: \S/u.test(summaryText)
    ? { grant: summaryText.slice(7) }
    : null;
};

// SECTION: Verification stored fields

/** Names every field of `T`, because a stored field without a rule makes the ledger unreadable. */
type StoredShape<T> = Record<keyof T, Rule<unknown>>;

// Stored rows validate by shape only: a carried `failed` row keeps the issue ID of its own earlier cycle.
const storedRows = listOf(
  nested({
    id: text,
    req: text,
    claim: text,
    grade: choice(...GRADES),
    cycle: positive,
    evidence: array,
    source: array,
    action: optional(text),
    observed: optional(text),
    reason: optional(text),
    issue: optional(text),
    block: optional(choice(...BLOCKS)),
    captions: optional(
      check(
        "an object of non-blank captions",
        (value): value is Record<string, string> =>
          isRecord(value) && Object.values(value).every(isNonBlank)
      )
    ),
  } satisfies StoredShape<ClaimRow>),
  "an array of claim rows"
);

const storedLimits = listOf(
  nested({ cycle: positive, text } satisfies StoredShape<LimitEntry>),
  "an array of {cycle, text} limits"
);

const storedConcerns = listOf(
  nested({
    id: check("a concern ID C<n>", isConcernId),
    cycle: positive,
    questions: text,
    evidence: text,
    alternative: text,
    reported: optional(text),
  } satisfies StoredShape<Concern>),
  "an array of concerns"
);

export const VERIFICATION_STORED = {
  rows: optional(storedRows),
  limits: optional(storedLimits),
  specHash: optional(hash),
  gaps: optional(array),
  concerns: optional(storedConcerns),
  retired: optional(array),
};

export const assertVerificationClosure = (data: JsonObject) => {
  const { open, outcome, report } = data;

  if (outcome !== "partial" && Array.isArray(open) && open.length > 0) {
    invalid("data.open", "empty for proved or no-op");
  }

  if (outcome !== "no-op" && (typeof report !== "string" || report === "")) {
    invalid("data.report", "required for proved or partial");
  }
};

const assertEnvelope: (
  input: unknown,
  stored: boolean
) => asserts input is LedgerRecord = (input, stored) => {
  const position = {
    seq: launch,
    at: text,
  };

  const envelope = {
    kind: choice(...KINDS),
    by: choice(...AUTHORS),
    quote: optional(string),
    key: stored ? text : optional(text),
    data: { shape: "an object", parse: (value) => value },
    ...(stored && position),
  } satisfies Fields;

  assertFields(input, envelope, "record");
};

export const isAlternativeFix = (fix: unknown): fix is string =>
  typeof fix === "string" && fix.startsWith("alternative:");

const CEILING_DECISIONS: ReadonlyMap<string, "grant" | "close" | "defer"> =
  new Map([
    ["re-author", "grant"],
    ["upgrade-review", "grant"],
    ["extend", "grant"],
    ["relax-split", "grant"],
    ["close", "close"],
    ["defer", "defer"],
  ]);

export const ceilingDecision = (summary: string) =>
  CEILING_DECISIONS.get(/^[^:]+(?=:)/u.exec(summary)?.[0] ?? "") ?? null;

export const ceilingOptions = (review: string) =>
  [...CEILING_DECISIONS].flatMap(([option, decision]) =>
    decision === "grant" || isArtifactReview(review) ? [option] : []
  );

/** The subject families whose outcomes are closed. */
const RULING_FAMILIES = [
  { subject: VERIFICATION_SUBJECT, outcomes: RULINGS },
  { subject: REVIEW_SUBJECT, outcomes: RULINGS },
  // The append warns about a malformed concern subject instead of refusing it.
  { subject: CONCERN_SUBJECT, outcomes: RULINGS, storesMalformed: true },
  { subject: STEP_BACK_SUBJECT, outcomes: STEP_BACK_OUTCOMES },
  { subject: DEVIATION_SUBJECT, outcomes: ["accepted"] },
  { subject: INSPECTION_SUBJECT, outcomes: ["met"] },
  { subject: LATE_FIX_SUBJECT, outcomes: ["unaffected"] },
] as const;

// SECTION: Cross-field rules

const requirePlanOrDesign = (data: JsonObject) => {
  if (!Object.hasOwn(data, "plan") && !Object.hasOwn(data, "design")) {
    invalid("data", "a spec and at least one plan or design");
  }
};

/** Bind hashes record the files at the first bind, so only the append builds them. */
const checkBind = (data: JsonObject, stored: boolean) => {
  requirePlanOrDesign(data);

  if (!stored && Object.hasOwn(data, "hashes")) {
    throw new InvalidFieldError(
      "data.hashes",
      "stored-only; the append records it"
    );
  }
};

/** The `contract` row and a `check` criterion rest on their commands, so a waiver of either would excuse nothing. */
const checkWaiver = (data: JsonObject) => {
  if (Object.hasOwn(data, "command") === Object.hasOwn(data, "criterion")) {
    invalid(
      "data",
      "exactly one of command (the exact text of a plan command) or criterion (an inspect or review criterion)"
    );
  }

  if (data["criterion"] === CONTRACT_CRITERION) {
    invalid(
      "data.criterion",
      "an inspect or review criterion; to excuse a failing plan command, name its exact text in data.command"
    );
  }
};

/** A `manual-complete` on `contract` would excuse commands that it names none of, so the ledger refuses one. */
const checkManualComplete = (data: JsonObject) => {
  if (data["criterion"] === CONTRACT_CRITERION) {
    invalid(
      "data.criterion",
      "a criterion ID; to excuse a failing plan command, record a waiver that names its exact text in data.command"
    );
  }
};

/** The parent appends a child plan approval with the user's quote, and never the opt-in itself. */
const checkDelegatedAuthor = ({ by, quote, data }: Authored) => {
  if (data["delegatedFrom"] === undefined) {
    return;
  }

  if (by !== "orchestrator") {
    invalid("record.by", "orchestrator beside data.delegatedFrom");
  }

  if ((quote?.trim() ?? "") === "") {
    invalid(
      "record.quote",
      "the user's non-blank quote beside data.delegatedFrom"
    );
  }

  if (!Object.hasOwn(data, "plan")) {
    invalid("data.plan", "a plan hash beside data.delegatedFrom");
  }

  if (Object.hasOwn(data, "allIncrements")) {
    invalid("data.allIncrements", "absent beside data.delegatedFrom");
  }
};

const checkVerification = (data: JsonObject, stored: boolean) => {
  const open: unknown = data["open"];

  if (
    !Array.isArray(open) ||
    open.some((item: unknown) => !isIssueId(item, data["cycle"]))
  ) {
    invalid("data.open", "issue IDs for the verification cycle");
  }

  // Appends run these two rules after the derived-outcome check in `verification-record.ts`.
  if (stored) {
    assertVerificationClosure(data);
  }
};

// oxlint-disable-next-line eslint/complexity -- one branch per ruling subject family and rating field.
const checkRuling = (data: JsonObject) => {
  const subject: unknown = data["subject"];
  const review = REVIEW_SUBJECT.has(subject);
  const acceptedReview = review && data["ruling"] === "accepted";

  const family = RULING_FAMILIES.find((row) => row.subject.has(subject));

  if (family) {
    if (
      !("storesMalformed" in family) &&
      family.subject.parse(subject) === null
    ) {
      invalid("data.subject", family.subject.grammar);
    }

    choice(...family.outcomes).parse(data["ruling"], "data.ruling");
  }

  if ("tree" in data && !INSPECTION_SUBJECT.has(subject)) {
    invalid("data.tree", "absent unless an inspection ruling");
  }

  if (
    ("impact" in data || "trigger" in data) &&
    !(review && RATED_RULINGS.some((ruling) => ruling === data["ruling"]))
  ) {
    invalid(
      "impact" in data ? "data.impact" : "data.trigger",
      "absent unless an accepted, rejected or deferred ruling names a review finding"
    );
  }

  const { fix } = data;
  const given = isNonBlank(fix);

  if (
    acceptedReview
      ? !given || !/^(?:proposed$|alternative: \S)/u.test(fix)
      : given
  ) {
    invalid(
      "data.fix",
      "`proposed` or `alternative: <reason>` on an accepted ruling of a review finding; absent or empty on any other ruling"
    );
  }
};

const checkEscalation = ({ data }: Authored) => {
  const { id } = data;

  if (data["state"] === "resolved" && CEILING_ID.has(id)) {
    const decision = ceilingDecision(textValue(data["summary"]));

    if (decision === null) {
      invalid(
        "data.summary",
        `one of ${[...CEILING_DECISIONS.keys()].map((name) => `${name}:`).join(", ")}`
      );
    }

    if (decision !== "grant" && !isArtifactReview(ceilingReview(id))) {
      invalid(
        "data.id",
        "a plan or design review id for a close or defer resolution"
      );
    }
  }

  if (COVERAGE_ID.has(id)) {
    if (COVERAGE_ID.parse(id) === null) {
      invalid("data.id", COVERAGE_ID.grammar);
    }

    if (data["state"] !== "resolved") {
      invalid("data.state", "resolved");
    }

    if (!coverageDecision(data["summary"])) {
      invalid(
        "data.summary",
        "accept: <slot>[, <slot>]* with unique name[index] slots, or grant: <reason>"
      );
    }
  }
};

// An orchestrator or user append keys its attempt, so a relaunch after `blocked` is a new record, not a dedupe of the earlier launch; the tool-authored `seeded` append stays keyless.
const checkIncrementKey = ({ by, key, data }: Authored) => {
  if (by === "tool") {
    return;
  }

  if (key === undefined) {
    throw new ToolError("missing-key", "record.key is required");
  }

  const { id, phase } = INCREMENT_KEY.parse(key) ?? {};

  // The id and phase must be the record's own, or the key takes another phase's dedupe slot.
  if (
    id === undefined ||
    !isRecord(data) ||
    id !== data["increment"] ||
    phase !== data["phase"]
  ) {
    invalid("record.key", INCREMENT_KEY.grammar);
  }
};

/** A tool-minted skip note is exempt: its reason is the user's own text. */
const checkLiteNotePlaceholder = ({ by, key, data }: Authored) => {
  const found =
    by !== "tool" && isLiteNoteKey(key) && typeof data["text"] === "string"
      ? unfilledPlaceholder(data["text"])
      : null;

  if (found !== null) {
    throw new ToolError(
      "invalid-record",
      `data.text holds the unfilled placeholder ${found}; fill it or put literal text in backticks`
    );
  }
};

// SECTION: Kind registry

const AUTHORS = ["user", "orchestrator", "tool"] as const;

interface DataContract {
  readonly fields: Fields;
  /** Cross-field rules on data that passed its field rules; `stored` marks a row read back from the ledger. */
  readonly check?: (data: JsonObject, stored: boolean) => void;
}

interface PhaseContract extends DataContract {
  /** An agent appends this phase with `ledger append`; toolkit actions write every other one. */
  readonly author?: "agent";
  readonly appended?: Fields;
}

/** The required facts make a new phase fail the type check until classed. */
interface IntegratePhase extends PhaseContract {
  /** A user decision on a tree lapses after a phase that moves it. */
  readonly movesTree: boolean;
  /** The phase can follow a landed delivery and leave the integration as it landed. */
  readonly followsLanding: boolean;
  /** The field that holds the commit the phase moved the integration head to. */
  readonly head?: string;
}

/** Names no kind, so the registry type does not refer to itself. */
interface Authored {
  by: string;
  key?: string | undefined;
  quote?: string | undefined;
  data: JsonObject;
}

interface Authorship {
  /** `true`: every record needs by user and a nonblank quote; a function names the record that needs it, if any. */
  readonly userOnly?: true | ((record: Authored) => string | undefined);
  /** Rules that run after the user-only gate, such as the grammar of a user decision. */
  readonly after?: (record: Authored) => void;
  /** `required`: an append carries `key`; a function checks the key of an append. Stored rows skip key rules. */
  readonly key?: "required" | ((record: Authored) => void);
}

interface FlatContract extends DataContract, Authorship {
  readonly phases?: undefined;
}

interface PhasedContract extends Authorship {
  readonly phases: Readonly<Record<string, PhaseContract>>;
}

interface IntegrateContract extends PhasedContract {
  readonly phases: Readonly<Record<string, IntegratePhase>>;
}

// SECTION: Follow-up moves

const reopenedFields = {
  from: git,
  to: git,
  head: git,
  merge: git,
  included: listOf(
    nested({ commit: git, reason: text }),
    "an array of objects with commit, reason"
  ),
  reviewFrom: optional(git),
};

const droppedFields = { reason: text, head: git, ref: text };

const squashedFields = {
  commit: git,
  replaced: commits,
  ref: text,
};

const endedBy = <const P extends string, F extends Fields>(
  phase: P,
  fields: F
) => ({ phase, end: nested({ phase: choice(phase), ...fields }) });

const MOVES = {
  reopen: endedBy("reopened", reopenedFields),
  drop: endedBy("dropped", droppedFields),
  squash: endedBy("squashed", squashedFields),
};

type MoveAction = keyof typeof MOVES;

type MovePair = {
  [A in MoveAction]: { action: A; end: Parsed<(typeof MOVES)[A]["end"]> };
}[MoveAction];

const moveAction = check(
  `one of ${Object.keys(MOVES).join(", ")}`,
  (value): value is MoveAction => isString(value) && Object.hasOwn(MOVES, value)
);

const endPhases = Object.values(MOVES).map(({ phase }) => phase);

const moveEnd = check(
  `the complete data of a ${endPhases.slice(0, -1).join(", ")} or ${endPhases.at(-1)} row`,
  (value): value is object => isRecord(value)
);

const checkMovePair: (data: JsonObject) => asserts data is MovePair = ({
  action,
  end,
}) => {
  const { phase, end: rule } = MOVES[moveAction.parse(action, "data.action")];

  if (!isRecord(end) || end["phase"] !== phase) {
    invalid("data.end", moveEnd.shape);
  }

  rule.parse(end, "data.end");
};

const incrementIdentity = {
  increment: incrementId,
  sessionDir: repositoryPath,
};

const LEDGER_KINDS = {
  bind: {
    fields: {
      spec: text,
      plan: optional(text),
      design: optional(text),
      hashes: optional(bindHashes),
    },
    check: checkBind,
    key: "required",
  },
  approval: {
    fields: {
      spec: hash,
      plan: optional(hash),
      design: optional(hash),
      allIncrements: optional(bool),
      delegatedFrom: optional(repositoryPath),
    },
    check: requirePlanOrDesign,
    userOnly: ({ data }) =>
      data["delegatedFrom"] === undefined ? "record" : undefined,
    after: checkDelegatedAuthor,
    key: "required",
  },
  level: {
    fields: { level: choice(...LEVELS) },
    userOnly: ({ data }) => (isUserLevel(data["level"]) ? "record" : undefined),
    key: "required",
  },
  waiver: {
    fields: {
      command: optional(text),
      criterion: optional(text),
      reason: text,
    },
    check: checkWaiver,
    userOnly: true,
  },
  "manual-complete": {
    fields: { criterion: text, evidence: text, tree: optional(text) },
    check: checkManualComplete,
    userOnly: true,
  },
  escalation: {
    fields: {
      id: text,
      state: choice("open", "resolved"),
      summary: text,
    },
    userOnly: ({ data }) => {
      if (data["state"] === "resolved" && CEILING_ID.has(data["id"])) {
        return "ceiling resolution";
      }

      return COVERAGE_ID.has(data["id"]) ? "coverage decision" : undefined;
    },
    after: checkEscalation,
    key: "required",
  },
  ruling: {
    fields: {
      subject: text,
      ruling: text,
      rationale: text,
      impact: optional(choice(...IMPACTS)),
      trigger: optional(choice(...TRIGGERS)),
      fix: optional(string),
      tree: optional(text),
    },
    check: checkRuling,
    key: "required",
  },
  note: {
    fields: { text },
    userOnly: ({ key }) =>
      REPOSITORY_RERUN_KEY.has(key) ? "repository rerun" : undefined,
    after: (record) => {
      const { key } = record;

      checkLiteNotePlaceholder(record);

      // A malformed steering key would leave its commit out without a sign.
      for (const grammar of [
        REPOSITORY_RERUN_KEY,
        REPOSITORY_CHANGES_KEY,
        STEERING_KEY,
      ]) {
        if (grammar.has(key) && grammar.parse(key) === null) {
          invalid("record.key", grammar.grammar);
        }
      }
    },
    key: "required",
  },
  edit: {
    fields: {
      artifact: choice(...ARTIFACT_KINDS),
      before: hash,
      after: hash,
      ...authoredEdit,
    },
    key: "required",
  },
  evidence: {
    fields: {
      command: text,
      tree: git,
      clean: bool,
      before: git,
      after: git,
      exit: integer,
      path: text,
      logSha256: optional(hash),
      artifacts: optional(artifacts),
    },
  },
  writer: {
    phases: {
      launched: {
        fields: {
          task: text,
          path: text,
          base: nested({ commit: git, taskSection: hash, seq }),
          tier: optional(choice("utility", "coding")),
        },
      },
      finished: { fields: { task: text, launch, candidate: git } },
      abandoned: { fields: { task: text, launch, reason: text } },
    },
  },
  integrate: {
    phases: {
      opened: {
        movesTree: false,
        followsLanding: false,
        fields: { path: text, branch: text, base: git, dest },
      },
      verification: {
        movesTree: false,
        followsLanding: false,
        fields: {
          cycle: positive,
          outcome: optional(choice("proved", "partial", "no-op")),
          head: git,
          reason: text,
          open: array,
          report: optional(evidencePath),
          reports: optional(evidencePaths),
          artifacts: optional(evidencePaths),
          dirty: optional(bool),
          target: optional(choice("integration", "other")),
          spec: optional(specPath),
          claims: optional(array),
          corrections: optional(text),
          covers: optional(commits),
        },
        check: checkVerification,
        author: "agent",
        appended: VERIFICATION_STORED,
      },
      "verification-brief": {
        movesTree: false,
        followsLanding: false,
        fields: {
          cycle: positive,
          briefs: listOf(text, "an array of brief paths"),
        },
      },
      "verification-recheck": {
        movesTree: false,
        followsLanding: false,
        fields: { cycle: positive, head: git, reason: text },
        author: "agent",
      },
      "final-integration": {
        movesTree: false,
        followsLanding: false,
        fields: {
          head: git,
          checks: commandList,
          outcome: choice("passed"),
        },
        author: "agent",
      },
      started: {
        movesTree: true,
        followsLanding: false,
        fields: { task: text, candidate: git },
      },
      conflict: {
        movesTree: true,
        followsLanding: false,
        fields: { task: text, paths: array },
      },
      done: {
        movesTree: true,
        followsLanding: false,
        head: "commit",
        fields: { task: text, commit: git },
      },
      abandoned: {
        movesTree: false,
        followsLanding: false,
        fields: { task: text, candidate: git, reason: text },
      },
      fix: {
        movesTree: true,
        followsLanding: false,
        head: "commit",
        fields: { commit: git, reason: text, reviewFix: optional(reviewFix) },
      },
      "sync-started": {
        movesTree: true,
        followsLanding: false,
        fields: { from: git, to: git, head: git },
      },
      "sync-conflict": {
        movesTree: true,
        followsLanding: false,
        fields: { to: git, paths: array },
      },
      synced: {
        movesTree: true,
        followsLanding: false,
        head: "merge",
        fields: {
          from: git,
          to: git,
          head: git,
          merge: git,
          resolved: optional(array),
          own: optional(commits),
        },
      },
      "deliver-started": {
        movesTree: true,
        followsLanding: false,
        fields: { dest, from: git, source: git },
      },
      delivered: {
        movesTree: true,
        followsLanding: false,
        fields: { dest, from: git, source: git, noop: optional(bool) },
      },
      withdrawn: {
        movesTree: true,
        followsLanding: false,
        fields: { dest, from: git, source: git },
      },
      "commit-differs": {
        movesTree: false,
        followsLanding: false,
        fields: { commits },
      },
      committed: {
        movesTree: true,
        followsLanding: true,
        fields: { commit: git, source: git, differing: optional(array) },
      },
      reopened: {
        movesTree: true,
        followsLanding: false,
        head: "merge",
        fields: reopenedFields,
      },
      dropped: {
        movesTree: false,
        followsLanding: false,
        fields: droppedFields,
      },
      squashed: {
        movesTree: false,
        followsLanding: true,
        fields: squashedFields,
      },
      "move-started": {
        movesTree: false,
        followsLanding: true,
        fields: { action: moveAction, from: git, to: git, end: moveEnd },
        check: checkMovePair,
      },
      "move-cancelled": {
        movesTree: false,
        followsLanding: false,
        fields: { action: moveAction },
      },
      closed: {
        movesTree: false,
        followsLanding: true,
        fields: { reason: text },
      },
    },
  },
  increment: {
    phases: {
      seeded: { fields: incrementIdentity },
      launched: { fields: incrementIdentity, author: "agent" },
      completed: {
        fields: {
          ...incrementIdentity,
          commit: git,
          plan: repositoryPath,
        },
        author: "agent",
      },
      blocked: {
        fields: { ...incrementIdentity, reason: text },
        author: "agent",
      },
    },
    key: checkIncrementKey,
  },
  confirm: { fields: { spec: hash }, userOnly: true, key: "required" },
} satisfies Record<
  string,
  FlatContract | PhasedContract | IntegrateContract
> & {
  integrate: IntegrateContract;
};

type Kinds = typeof LEDGER_KINDS;

export type Kind = keyof Kinds;

type PhasedKind = {
  [K in Kind]: Kinds[K] extends PhasedContract ? K : never;
}[Kind];

type FlatKind = Exclude<Kind, PhasedKind>;

export type PhaseOf<K extends PhasedKind> = keyof Kinds[K]["phases"] & string;

type PhaseEntry<
  K extends PhasedKind,
  P extends PhaseOf<K>,
> = Kinds[K]["phases"][P];

type PhaseData<K extends PhasedKind, P extends PhaseOf<K>> = {
  phase: P;
} & (PhaseEntry<K, P> extends { fields: infer F } ? FieldData<F> : never) &
  (PhaseEntry<K, P> extends {
    check: (data: JsonObject) => asserts data is infer C extends JsonObject;
  }
    ? C
    : unknown);

type StoredPhaseData<K extends PhasedKind, P extends PhaseOf<K>> = PhaseData<
  K,
  P
> &
  (PhaseEntry<K, P> extends { appended: infer A } ? FieldData<A> : unknown);

export const isKind = <R extends { kind: Kind }, K extends Kind>(
  row: R,
  kind: K
): row is Extract<R, { kind: K }> => row.kind === kind;

export const isPhase = <
  R extends { kind: Kind; data: JsonObject },
  K extends PhasedKind,
  P extends PhaseOf<K>,
>(
  row: R,
  kind: K,
  ...phases: readonly P[]
): row is Extract<R, { kind: K; data: { phase: P } }> =>
  row.kind === kind && phases.some((phase) => phase === row.data["phase"]);

const INTEGRATE_PHASES: Readonly<Record<PhaseOf<"integrate">, IntegratePhase>> =
  LEDGER_KINDS.integrate.phases;

export const movesTree = ({ data }: LedgerRecord<"integrate">) =>
  INTEGRATE_PHASES[data.phase].movesTree;

export const followsLanding = ({ data }: LedgerRecord<"integrate">) =>
  INTEGRATE_PHASES[data.phase].followsLanding;

export const recordedHead = ({ data }: LedgerRecord<"integrate">) => {
  const { head } = INTEGRATE_PHASES[data.phase];
  const fields: JsonObject = data;

  return head === undefined ? undefined : fields[head];
};

type RowOf<K extends Kind> = Extract<LedgerRecord, { kind: K }>;

export function rowsOf<K extends PhasedKind, P extends PhaseOf<K>>(
  fold: Pick<Fold, "records">,
  kind: K,
  ...phases: readonly [P, ...P[]]
): Extract<LedgerRecord, { kind: K; data: { phase: P } }>[];
export function rowsOf<K extends Kind>(
  fold: Pick<Fold, "records">,
  kind: K
): RowOf<K>[];
export function rowsOf(
  { records }: Pick<Fold, "records">,
  kind: Kind,
  ...phases: readonly string[]
): LedgerRecord[] {
  return records.filter(
    ({ kind: found, data }) =>
      found === kind &&
      (phases.length === 0 || ("phase" in data && phases.includes(data.phase)))
  );
}

export const allRows = ({ records, dropped = [] }: Fold) =>
  [...records, ...dropped].toSorted((a, b) => a.seq - b.seq);

export const latest = <K extends Kind>(fold: Fold, kind: K) =>
  fold.records.findLast((record) => isKind(record, kind));

export type BoundPaths = Readonly<Partial<Record<ArtifactKind, string>>>;

export const binding = (fold: Fold) => latest(fold, "bind")?.data;

export const artifactKinds = (bound: BoundPaths) =>
  Object.keys(bound).filter(isArtifactKind);

/** A comparison ignores the stored `hashes`. */
export const bindPaths = (bound: BoundPaths): BoundPaths =>
  Object.fromEntries(artifactKinds(bound).map((kind) => [kind, bound[kind]]));

export const latestEscalations = (records: readonly LedgerRecord[]) => {
  const byId = new Map<string, LedgerRecord<"escalation">>();

  for (const record of records) {
    if (record.kind === "escalation") {
      byId.set(record.data.id, record);
    }
  }

  return byId;
};

export const openEscalations = (fold: Fold) =>
  [...latestEscalations(fold.records).values()].filter(
    (record) => record.data.state === "open"
  );

// SAFETY: `Object.keys` of the registry literal lists exactly its kinds, in declaration order.
// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Object.keys widens literal keys to string.
export const KINDS = Object.keys(LEDGER_KINDS) as readonly Kind[];

export const CONTRACTS: Readonly<Record<Kind, FlatContract | PhasedContract>> =
  LEDGER_KINDS;

/** `<kind>:<phase>` of a record whose phase toolkit actions write, else undefined. */
export const toolWrittenPhase = ({ kind, data }: LedgerRecord) => {
  const { phases } = CONTRACTS[kind];

  return phases && "phase" in data && phases[data.phase]?.author !== "agent"
    ? `${kind}:${data.phase}`
    : undefined;
};

interface FlatRecordSchema {
  kind: Kind;
  phased: false;
  required: readonly string[];
  optional: readonly string[];
}

interface PhaseRecordSchema {
  phase: string;
  required: readonly string[];
  optional: readonly string[];
  author?: "agent";
}

interface PhasedRecordSchema {
  kind: Kind;
  phased: true;
  phases: readonly PhaseRecordSchema[];
}

export type RecordSchema = FlatRecordSchema | PhasedRecordSchema;

const splitFields = ({ fields }: DataContract) => {
  const named = (wanted: boolean) =>
    Object.entries(fields)
      .filter(([, rule]) => isOptional(rule) === wanted)
      .map(([key]) => key);

  return { required: named(false), optional: named(true) };
};

export const recordSchemas = (): readonly RecordSchema[] =>
  KINDS.map((kind): RecordSchema => {
    const contract = CONTRACTS[kind];

    if (contract.phases) {
      return {
        kind,
        phased: true,
        phases: Object.entries(contract.phases).map(([phase, entry]) => ({
          phase,
          ...splitFields(entry),
          ...(entry.author && { author: entry.author }),
        })),
      };
    }

    return {
      kind,
      phased: false,
      ...splitFields(contract),
    };
  });

export function validateRecord(input: unknown, stored: true): LedgerRecord;
export function validateRecord(
  input: unknown,
  stored?: boolean
): RecordInput | LedgerRecord;
export function validateRecord(
  input: unknown,
  stored = false
): RecordInput | LedgerRecord {
  assertEnvelope(input, stored);
  const value = input;

  const contract = CONTRACTS[value.kind];
  const data = contract.phases ? phaseData(value, contract, stored) : contract;
  const shape = describe(data.fields);

  try {
    assertFields(value.data, data.fields, "data");
    data.check?.(value.data, stored);
    authorize(contract, value);
  } catch (error) {
    if (
      error instanceof InvalidFieldError &&
      error.field.startsWith("data") &&
      error.fault !== expectedShape(shape)
    ) {
      const suffix = `; allowed for ${value.kind}: ${shape}`;
      const maxHead = SUMMARY_MAX_BYTES - Buffer.byteLength(suffix, "utf-8");
      const head = maxHead > 0 ? clipBytes(error.message, maxHead) : "";
      throw new ToolError("invalid-record", head + suffix);
    }

    throw error;
  }

  if (!stored) {
    checkKey(contract, value);
  }

  return value;
}

/** The test of every user gate. */
export const isQuotedByUser = <Row extends Pick<Authored, "by" | "quote">>(
  row: Row
): row is Row & { quote: string } =>
  row.by === "user" && (row.quote?.trim() ?? "") !== "";

const authorize = (contract: Authorship, value: Authored) => {
  const userOnly =
    contract.userOnly === true ? "record" : contract.userOnly?.(value);

  if (userOnly !== undefined && !isQuotedByUser(value)) {
    throw new ToolError(
      "user-only",
      `${userOnly} requires by user and non-blank quote`
    );
  }

  contract.after?.(value);
};

const checkKey = ({ key }: Authorship, value: Authored) => {
  if (typeof key === "function") {
    key(value);
  } else if (key === "required" && value.key === undefined) {
    throw new ToolError("missing-key", "record.key is required");
  }
};

const phaseData = (
  value: RecordInput,
  { phases }: PhasedContract,
  stored: boolean
): DataContract => {
  const phaseSummary = Object.entries(phases)
    .map(([phase, { fields }]) => `${phase}(${fieldNames(fields, ",")})`)
    .join(", ");

  const phaseShape = `an object with phase: ${phaseSummary}`;

  if (!isRecord(value.data)) {
    invalid("data", `an object; allowed for ${value.kind}: ${phaseShape}`);
  }

  const { phase }: JsonObject = value.data;

  const entry =
    typeof phase === "string" && Object.hasOwn(phases, phase)
      ? phases[phase]
      : undefined;

  if (!entry) {
    invalid(
      "data.phase",
      `one of the phases listed; allowed for ${value.kind}: ${phaseShape}`
    );
  }

  const { fields, check: rule, appended = {} } = entry;

  return {
    fields: {
      phase: choice(...Object.keys(phases)),
      ...fields,
      ...(stored && appended),
    },
    ...(rule && { check: rule }),
  };
};

export const defaultKey = (record: RecordInput): string =>
  `sha256:${sha256(sortedJson({ kind: record.kind, data: record.data }))}`;
