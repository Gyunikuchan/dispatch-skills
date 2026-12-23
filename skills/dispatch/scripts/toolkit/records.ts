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
import { ARTIFACT_KINDS, isArtifactKind } from "./artifacts.ts";
import type { ArtifactKind } from "./artifacts.ts";
import { CONCERN_ID, GRADES } from "./claim-table.ts";
import {
  isLiteNoteKey,
  unfilledPlaceholder,
} from "./domain/fix-review-lite.ts";
import {
  CEILING_ID,
  ceilingReview,
  CONCERN_SUBJECT,
  COVERAGE_ID,
  DEVIATION_SUBJECT,
  INCREMENT_KEY,
  INSPECTION_SUBJECT,
  isIncrementId,
  isIssueId,
  REPOSITORY_CHANGES_KEY,
  REPOSITORY_RERUN_KEY,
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
import { STEP_BACK_OUTCOMES } from "./domain/types.ts";
import { textValue } from "./narrow.ts";
import { ToolError, clipBytes, SUMMARY_MAX_BYTES } from "./output.ts";

interface Envelope {
  seq: number;
  key: string;
  at: string;
  by: string;
  quote?: string;
}

type InputEnvelope = Omit<Envelope, "seq" | "at" | "key"> & { key?: string };

/** A stored record of kind `K`, or of any kind; its data has the types of the registry rules that the fold ran on it. */
export type LedgerRecord<K extends Kind = Kind> = K extends PhasedKind
  ? {
      [P in PhaseOf<K>]: Envelope & { kind: K; data: StoredPhaseData<K, P> };
    }[PhaseOf<K>]
  : K extends FlatKind
    ? Envelope & { kind: K; data: FieldData<Kinds[K]["fields"]> }
    : never;

/** An append input: a stored record without `seq`, `at` and the fields that the append builds, and with an optional `key`. */
export type RecordInput<K extends Kind = Kind> = K extends PhasedKind
  ? {
      [P in PhaseOf<K>]: InputEnvelope & { kind: K; data: PhaseData<K, P> };
    }[PhaseOf<K>]
  : K extends FlatKind
    ? InputEnvelope & { kind: K; data: FieldData<Kinds[K]["fields"]> }
    : never;

export interface Fold {
  records: LedgerRecord[];
  lastSeq: number;
}

export type Hashes = Partial<Record<ArtifactKind, string | null>>;

// SECTION: Field rules

/** What a field holds, in words an agent can correct a record from, and the parser that proves it. */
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

/** The data that `fields` accept. */
type FieldData<F> = {
  [K in Exclude<keyof F, OptionalKey<F>>]: Parsed<F[K]>;
} & { [K in OptionalKey<F>]?: Parsed<F[K]> };

class InvalidFieldError extends ToolError {
  readonly field: string;
  readonly fault: string;

  constructor(field: string, fault: string) {
    super(1, "invalid-record", `${field} is ${fault}`);
    this.name = "InvalidFieldError";
    this.field = field;
    this.fault = fault;
  }
}

// Naming the expected shape lets the caller correct the record in one turn.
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

/** `fits` judges the parsed list as a whole. */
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

const describe = (fields: Fields) =>
  `an object with ${Object.entries(fields)
    .map(([key, rule]) => (isOptional(rule) ? `${key}?` : key))
    .join(", ")}`;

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
      // Fields before `key` passed or threw already, so every other absent field follows it; one message lets one retry fix them all.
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

const focusEvidence = check(
  "an HTTPS URL or relative file path without whitespace or a root prefix",
  isEvidencePath
);

const focusBullet = nested({ text, evidence: focusEvidence });

const focusBullets = listOf(
  focusBullet,
  "an array of zero to five review focus bullets",
  (items) => items.length <= 5
);

// SECTION: Coverage decisions

/** The only summaries a `coverage:` escalation may carry: `accept: <slot>[, <slot>]*` or `grant: <reason>`. */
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
  }),
  "an array of claim rows"
);

const storedLimits = listOf(
  nested({ cycle: positive, text }),
  "an array of {cycle, text} limits"
);

const storedConcerns = listOf(
  nested({
    id: check(
      "a concern ID C<n>",
      (value): value is string => isString(value) && CONCERN_ID.test(value)
    ),
    cycle: positive,
    questions: text,
    evidence: text,
    alternative: text,
    reported: optional(text),
  }),
  "an array of concerns"
);

/** The stored-only fields of a verification record: the append builds them, input never holds them. */
const VERIFICATION_STORED = {
  rows: optional(storedRows),
  limits: optional(storedLimits),
  specHash: optional(hash),
  gaps: optional(array),
  concerns: optional(storedConcerns),
  retired: optional(array),
};

/** The `open`-empty and `report` rules; stored records keep them in `validateRecord`, appends run them after the outcome check. */
export const assertVerificationClosure = (data: JsonObject) => {
  const { open, outcome, report } = data;

  if (outcome !== "partial" && Array.isArray(open) && open.length > 0) {
    invalid("data.open", "empty for proved or no-op");
  }

  if (outcome !== "no-op" && (typeof report !== "string" || report === "")) {
    invalid("data.report", "required for proved or partial");
  }
};

// The envelope rules prove every field but `data`, which the per-kind rules check next.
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

/** The one classifier of a ruling's `fix` choice; `validateRecord` alone checks its grammar. */
export const isAlternativeFix = (fix: unknown): fix is string =>
  typeof fix === "string" && fix.startsWith("alternative:");

/** What each summary option of a user ceiling resolution decides: a grant adds rounds; close and defer grant none. */
const CEILING_DECISIONS: ReadonlyMap<string, "grant" | "close" | "defer"> =
  new Map([
    ["re-author", "grant"],
    ["upgrade-review", "grant"],
    ["extend", "grant"],
    ["relax-split", "grant"],
    ["close", "close"],
    ["defer", "defer"],
  ]);

/** The decision that the summary of a ceiling resolution opens with, or null when it names no option. */
export const ceilingDecision = (summary: string) =>
  CEILING_DECISIONS.get(/^[^:]+(?=:)/u.exec(summary)?.[0] ?? "") ?? null;

/** The ceiling resolution options of a review; only a plan or design review may close or defer. */
export const ceilingOptions = (review: string) =>
  [...CEILING_DECISIONS].flatMap(([option, decision]) =>
    decision === "grant" || isArtifactReview(review) ? [option] : []
  );

/** Rulings without a reviewed finding: the subject grammar and the one outcome that a ruling of that subject carries. */
const ORCHESTRATOR_RULINGS = [
  { subject: DEVIATION_SUBJECT, outcome: "accepted" },
  { subject: INSPECTION_SUBJECT, outcome: "met" },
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

/** A waiver names exactly one subject: a plan command, or an `inspect` or `review` criterion. The `contract` row and a `check` criterion rest on their commands, so a waiver of either would excuse nothing; the stored-row case stays readable so an older ledger still folds. */
const checkWaiver = (data: JsonObject, stored: boolean) => {
  if (Object.hasOwn(data, "command") === Object.hasOwn(data, "criterion")) {
    invalid(
      "data",
      "exactly one of command (the exact text of a plan command) or criterion (an inspect or review criterion)"
    );
  }

  if (!stored && data["criterion"] === "contract") {
    invalid(
      "data.criterion",
      "an inspect or review criterion; to excuse a failing plan command, name its exact text in data.command"
    );
  }
};

/** A `manual-complete` on `contract` would excuse commands that it names none of, so an append of one is refused. */
const checkManualComplete = (data: JsonObject, stored: boolean) => {
  if (!stored && data["criterion"] === "contract") {
    invalid(
      "data.criterion",
      "a criterion ID; to excuse a failing plan command, record a waiver that names its exact text in data.command"
    );
  }
};

/** A delegated approval is the parent's append of a child plan approval: by orchestrator, with the user's quote, for a plan, and never the opt-in itself. */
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
const checkRuling = (data: JsonObject, stored: boolean) => {
  const subject: unknown = data["subject"];
  const review = REVIEW_SUBJECT.has(subject);
  const acceptedReview = review && data["ruling"] === "accepted";
  const verification = VERIFICATION_SUBJECT.has(subject);

  if (verification && VERIFICATION_SUBJECT.parse(subject) === null) {
    invalid("data.subject", VERIFICATION_SUBJECT.grammar);
  }

  // A stored malformed `review:` subject still folds; only an append refuses it.
  if (review && !stored && REVIEW_SUBJECT.parse(subject) === null) {
    invalid("data.subject", REVIEW_SUBJECT.grammar);
  }

  // A stored `concern:` row with another value folds and keeps its proof-view warning; only an append refuses it.
  if (review || verification || (!stored && CONCERN_SUBJECT.has(subject))) {
    choice(...RULINGS).parse(data["ruling"], "data.ruling");
  }

  if (STEP_BACK_SUBJECT.has(subject)) {
    if (STEP_BACK_SUBJECT.parse(subject) === null) {
      invalid("data.subject", STEP_BACK_SUBJECT.grammar);
    }

    choice(...STEP_BACK_OUTCOMES).parse(data["ruling"], "data.ruling");
  }

  for (const { subject: form, outcome } of ORCHESTRATOR_RULINGS) {
    if (form.has(subject)) {
      if (form.parse(subject) === null) {
        invalid("data.subject", form.grammar);
      }

      choice(outcome).parse(data["ruling"], "data.ruling");
    }
  }

  // The append stamps the tested tree on an inspection; no other ruling holds one.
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

/** The summary grammar of a user ceiling resolution or coverage decision; the user-only gate runs first. */
const checkEscalation = (data: JsonObject) => {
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
    throw new ToolError(1, "missing-key", "record.key is required");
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

/** A lite note that an agent appends must hold no unfilled skeleton field. A tool-minted skip note is exempt: its reason is the user's own text. */
const checkLiteNotePlaceholder = ({ by, key, data }: Authored) => {
  const found =
    by !== "tool" && isLiteNoteKey(key) && typeof data["text"] === "string"
      ? unfilledPlaceholder(data["text"])
      : null;

  if (found !== null) {
    throw new ToolError(
      1,
      "invalid-record",
      `data.text holds the unfilled placeholder ${found}; fill it or put literal text in backticks`
    );
  }
};

// SECTION: Kind registry
// One entry per ledger kind, in `KINDS` order: data fields (or one entry per phase), optional fields, cross-field rules, authorship and key rule. Every list below and the record type derive from it.

const AUTHORS = ["user", "orchestrator", "tool"] as const;

type Author = (typeof AUTHORS)[number];

/** Who appends a phase: `agent` phases are the ones an agent appends with `ledger append`, so the call table lists only them; `tool-only` phases only a toolkit action writes; any other phase is a lifecycle record that toolkit actions maintain. */
type PhaseAuthor = "agent" | "tool-only";

interface DataContract {
  readonly fields: Fields;
  /** Cross-field rules on data that passed its field rules; `stored` marks a row read back from the ledger. */
  readonly check?: (data: JsonObject, stored: boolean) => void;
}

interface PhaseContract extends DataContract {
  readonly author?: PhaseAuthor;
  /** Fields that the append builds; only a stored record may hold them. */
  readonly appended?: Fields;
}

/** How an `integrate` phase bears on the integration tree and the reviewed head; the required fact makes a new phase fail the type check until classed. */
interface IntegratePhase extends PhaseContract {
  /** Whether the phase can change the integration tree. A user decision on a tree lapses after one that does. */
  readonly movesTree: boolean;
  /** The field that holds the commit the phase moved the integration head to. */
  readonly head?: string;
}

/** The envelope that authorship and key rules read; it names no kind, so the registry type does not refer to itself. */
interface Authored {
  by: string;
  key?: string | undefined;
  quote?: string | undefined;
  data: JsonObject;
}

interface Authorship {
  /** `true`: every record needs by user and a nonblank quote; a function names the record that needs it, if any. */
  readonly userOnly?: true | ((record: Authored) => string | undefined);
  readonly authors?: readonly Author[];
  /** Rules that run after the user-only gate, such as the grammar of a user decision. */
  readonly after?: (record: Authored) => void;
  /** `required`: an append carries `key`; a function checks the key of an append. Stored rows skip key rules. */
  readonly key?: "required" | ((record: Authored) => void);
  /** Rules that only an append runs, so a ledger that holds a row from an older toolkit still reads. */
  readonly onAppend?: (record: Authored) => void;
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
    after: ({ data }) => {
      checkEscalation(data);
    },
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
    check: (data, stored) => {
      checkRuling(data, stored);
    },
    key: "required",
  },
  note: {
    fields: { text },
    userOnly: ({ key }) =>
      REPOSITORY_RERUN_KEY.has(key) ? "repository rerun" : undefined,
    after: ({ key }) => {
      for (const grammar of [REPOSITORY_RERUN_KEY, REPOSITORY_CHANGES_KEY]) {
        if (grammar.has(key) && grammar.parse(key) === null) {
          invalid("record.key", grammar.grammar);
        }
      }
    },
    key: "required",
    onAppend: checkLiteNotePlaceholder,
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
        fields: { path: text, branch: text, base: git, dest },
      },
      verification: {
        movesTree: false,

        fields: {
          cycle: positive,
          outcome: optional(choice("proved", "partial", "no-op")),
          head: git,
          reason: text,
          open: array,
          report: optional(focusEvidence),
          reports: optional(
            listOf(focusEvidence, "an array of evidence paths")
          ),
          artifacts: optional(
            listOf(focusEvidence, "an array of evidence paths")
          ),
          dirty: optional(bool),
          target: optional(choice("integration", "other")),
          spec: optional(specPath),
          claims: optional(array),
          corrections: optional(text),
          covers: optional(listOf(git, "an array of full Git object ids")),
        },
        check: checkVerification,
        author: "agent",
        appended: VERIFICATION_STORED,
      },
      "verification-brief": {
        movesTree: false,

        fields: {
          cycle: positive,
          briefs: listOf(text, "an array of brief paths"),
        },
      },
      "verification-recheck": {
        movesTree: false,

        fields: { cycle: positive, head: git, reason: text },
        author: "agent",
      },
      "final-integration": {
        movesTree: false,

        fields: {
          head: git,
          checks: commandList,
          outcome: choice("passed"),
        },
        author: "agent",
      },
      "helper-cleanup": {
        movesTree: true,
        head: "commit",

        fields: { commit: git, reason: text },
        author: "tool-only",
      },
      "test-cleanup": {
        movesTree: true,
        head: "to",

        fields: {
          from: git,
          fromTree: git,
          to: git,
          deleted: seq,
          merged: seq,
          reason: optional(text),
        },
      },
      started: {
        movesTree: true,
        fields: { task: text, candidate: git },
      },
      conflict: {
        movesTree: true,
        fields: { task: text, paths: array },
      },
      done: {
        movesTree: true,
        head: "commit",
        fields: { task: text, commit: git },
      },
      abandoned: {
        movesTree: false,
        fields: { task: text, candidate: git, reason: text },
      },
      fix: {
        movesTree: true,
        head: "commit",

        fields: { commit: git, reason: text, reviewFix: optional(reviewFix) },
      },
      "sync-started": {
        movesTree: true,
        fields: { from: git, to: git, head: git },
      },
      "sync-conflict": {
        movesTree: true,
        fields: { to: git, paths: array },
      },
      synced: {
        movesTree: true,
        head: "merge",

        fields: {
          from: git,
          to: git,
          head: git,
          merge: git,
          resolved: optional(array),
        },
      },
      "deliver-started": {
        movesTree: true,
        fields: { dest, from: git, source: git },
      },
      delivered: {
        movesTree: true,

        fields: { dest, from: git, source: git, noop: optional(bool) },
      },
      withdrawn: {
        movesTree: true,
        fields: { dest, from: git, source: git },
      },
      committed: {
        movesTree: true,

        fields: { commit: git, source: git, differing: optional(array) },
        author: "tool-only",
      },
      closed: {
        movesTree: false,
        fields: { reason: text },
      },
    },
  },
  increment: {
    phases: {
      seeded: { fields: incrementIdentity, author: "tool-only" },
      launched: { fields: incrementIdentity, author: "agent" },
      completed: {
        fields: {
          ...incrementIdentity,
          commit: git,
          walkthrough: repositoryPath,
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
  focus: {
    fields: { bullets: focusBullets, visual: optional(text) },
    authors: ["user", "orchestrator"],
    key: "required",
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

/** The data an append of phase `P` holds. */
type PhaseData<K extends PhasedKind, P extends PhaseOf<K>> = {
  phase: P;
} & (PhaseEntry<K, P> extends { fields: infer F } ? FieldData<F> : never);

/** The data a stored record of phase `P` holds: the input, and the fields that the append built. */
type StoredPhaseData<K extends PhasedKind, P extends PhaseOf<K>> = PhaseData<
  K,
  P
> &
  (PhaseEntry<K, P> extends { appended: infer A } ? FieldData<A> : unknown);

/** Narrows a record to kind `K`. */
export const isKind = <R extends { kind: Kind }, K extends Kind>(
  row: R,
  kind: K
): row is Extract<R, { kind: K }> => row.kind === kind;

/** Narrows a record to kind `K` in one of `phases`; a phase outside the kind's registry entry does not compile. */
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

/** Whether an `integrate` record moved, or may have moved, the integration tree. */
export const movesTree = ({ data }: LedgerRecord<"integrate">) =>
  INTEGRATE_PHASES[data.phase].movesTree;

/** The commit that an `integrate` record moved the integration head to; undefined for a phase that moves none. */
export const recordedHead = ({ data }: LedgerRecord<"integrate">) => {
  const { head } = INTEGRATE_PHASES[data.phase];
  const fields: JsonObject = data;

  return head === undefined ? undefined : fields[head];
};

type RowOf<K extends Kind> = Extract<LedgerRecord, { kind: K }>;

/** The records of kind `K`, oldest first; for a phased kind, only those in `phases` when any is named. */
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

/** The newest record of kind `K` in the fold. */
export const latest = <K extends Kind>(fold: Fold, kind: K) =>
  fold.records.findLast((record) => isKind(record, kind));

/** The bound paths; the registry proves each one a non-blank string. */
export type BoundPaths = Readonly<Partial<Record<ArtifactKind, string>>>;

/** The newest `bind`: its bound paths, and the hash of each file when it was bound. */
export const binding = (fold: Fold) => latest(fold, "bind")?.data;

/** The artifact kinds that the data of a `bind` or an approval names. */
export const artifactKinds = (bound: BoundPaths) =>
  Object.keys(bound).filter(isArtifactKind);

/** The bound paths alone, so a comparison ignores the stored `hashes`. */
export const bindPaths = (bound: BoundPaths): BoundPaths =>
  Object.fromEntries(artifactKinds(bound).map((kind) => [kind, bound[kind]]));

/** The newest escalation record per id, in first-seen id order. */
export const latestEscalations = (records: readonly LedgerRecord[]) => {
  const byId = new Map<string, LedgerRecord<"escalation">>();

  for (const record of records) {
    if (record.kind === "escalation") {
      byId.set(record.data.id, record);
    }
  }

  return byId;
};

/** Escalations whose newest record is `open`. */
export const openEscalations = (fold: Fold) =>
  [...latestEscalations(fold.records).values()].filter(
    (record) => record.data.state === "open"
  );

// SAFETY: `Object.keys` of the registry literal lists exactly its kinds, in declaration order.
// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Object.keys widens literal keys to string.
export const KINDS = Object.keys(LEDGER_KINDS) as readonly Kind[];

const CONTRACTS: Readonly<Record<Kind, FlatContract | PhasedContract>> =
  LEDGER_KINDS;

/** The input fields that a verification append adds to or rewrites on the stored record; dedupe compares the rest. */
export const VERIFICATION_APPENDED: readonly string[] = [
  "outcome",
  "open",
  "reports",
  ...Object.keys(LEDGER_KINDS.integrate.phases.verification.appended),
];

interface FlatRecordSchema {
  kind: Kind;
  phased: false;
  required: readonly string[];
  optional: readonly string[];
  userOnly: boolean;
  keyed: boolean;
}

interface PhaseRecordSchema {
  phase: string;
  required: readonly string[];
  optional: readonly string[];
  author?: PhaseAuthor;
}

interface PhasedRecordSchema {
  kind: Kind;
  phased: true;
  phases: readonly PhaseRecordSchema[];
  userOnly: boolean;
  keyed: boolean;
}

export type RecordSchema = FlatRecordSchema | PhasedRecordSchema;

const splitFields = ({ fields }: DataContract) => {
  const named = (wanted: boolean) =>
    Object.entries(fields)
      .filter(([, rule]) => isOptional(rule) === wanted)
      .map(([key]) => key);

  return { required: named(false), optional: named(true) };
};

/** Returns the data fields, authorship and key rule of every ledger record kind and phase. */
export const recordSchemas = (): readonly RecordSchema[] =>
  KINDS.map((kind): RecordSchema => {
    const contract = CONTRACTS[kind];
    const userOnly = contract.userOnly === true;
    const keyed = contract.key === "required";

    if (contract.phases) {
      return {
        kind,
        phased: true,
        phases: Object.entries(contract.phases).map(([phase, entry]) => ({
          phase,
          ...splitFields(entry),
          ...(entry.author && { author: entry.author }),
        })),
        userOnly,
        keyed,
      };
    }

    return {
      kind,
      phased: false,
      ...splitFields(contract),
      userOnly,
      keyed,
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
      throw new ToolError(1, "invalid-record", head + suffix);
    }

    throw error;
  }

  if (!stored) {
    checkKey(contract, value);
    contract.onAppend?.(value);
  }

  return value;
}

/** A record that carries the user's own words: the test of every user gate. */
export const isQuotedByUser = <Row extends Pick<Authored, "by" | "quote">>(
  row: Row
): row is Row & { quote: string } =>
  row.by === "user" && (row.quote?.trim() ?? "") !== "";

/** The authorship rules of a kind: its allowed authors, the user-only gate, then the rules that follow the gate. */
const authorize = (contract: Authorship, value: Authored) => {
  if (contract.authors) {
    choice(...contract.authors).parse(value.by, "record.by");
  }

  const userOnly =
    contract.userOnly === true ? "record" : contract.userOnly?.(value);

  if (userOnly !== undefined && !isQuotedByUser(value)) {
    throw new ToolError(
      1,
      "user-only",
      `${userOnly} requires by user and non-blank quote`
    );
  }

  contract.after?.(value);
};

/** The key rule of an append; stored rows skip it. */
const checkKey = ({ key }: Authorship, value: Authored) => {
  if (typeof key === "function") {
    key(value);
  } else if (key === "required" && value.key === undefined) {
    throw new ToolError(1, "missing-key", "record.key is required");
  }
};

/** The data contract of a phased record's phase; a stored row adds the fields its append built. */
const phaseData = (
  value: RecordInput,
  { phases }: PhasedContract,
  stored: boolean
): DataContract => {
  const phaseSummary = Object.entries(phases)
    .map(
      ([phase, { fields }]) =>
        `${phase}(${Object.entries(fields)
          .map(([key, rule]) => (isOptional(rule) ? `${key}?` : key))
          .join(",")})`
    )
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
