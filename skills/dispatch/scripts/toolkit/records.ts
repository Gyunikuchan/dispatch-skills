import path from "node:path";

import { sha256 } from "../lib/hash.ts";
import { isNonBlank, isRecord } from "../lib/json.ts";
import type { JsonObject } from "../lib/json.ts";
import { isUserLevel, LEVELS } from "../lib/level.ts";
import { ARTIFACT_KINDS } from "./artifacts.ts";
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
import { stableValue } from "./domain/stable-value.ts";
import { STEP_BACK_OUTCOMES } from "./domain/types.ts";
import { ToolError, clipBytes, SUMMARY_MAX_BYTES } from "./output.ts";

interface Envelope {
  seq: number;
  key: string;
  at: string;
  by: string;
  quote?: string;
}

type DataOf<K extends Kind> = K extends PhasedKind
  ? JsonObject & { phase: PhaseOf<K> }
  : JsonObject;

/** A stored record of kind `K`, or of any kind; a phased kind's `data.phase` is one of its registry phases. */
export type LedgerRecord<K extends Kind = Kind> = K extends Kind
  ? Envelope & { kind: K; data: DataOf<K> }
  : never;

/** An append input: a stored record without `seq` and `at`, and with an optional `key`. */
export type RecordInput<K extends Kind = Kind> = K extends Kind
  ? Omit<LedgerRecord<K>, "seq" | "at" | "key"> & { key?: string }
  : never;

export interface Fold {
  records: LedgerRecord[];
  lastSeq: number;
}

export type Hashes = Partial<Record<ArtifactKind, string | null>>;

export interface ReviewFix {
  review: string;
  round: number;
  generation: number;
  findings: string[];
  from: string;
}

type Rule = (value: unknown, field: string) => void;

interface FieldRules {
  [field: string]: Rule;
}

// Naming the expected shape lets the caller correct the record in one turn.
function invalid(field: string, expected: string): never {
  throw new ToolError(
    1,
    "invalid-record",
    `${field} is invalid; expected ${expected}`
  );
}

const SHAPES = new WeakMap<Rule, string>();

const shaped = (shape: string, rule: Rule): Rule => {
  SHAPES.set(rule, shape);

  return rule;
};

const shapeOf = (rule: Rule) => SHAPES.get(rule) ?? "a valid value";

const check = (shape: string, ok: (value: unknown) => boolean): Rule =>
  shaped(shape, (value, field) => {
    if (!ok(value)) {
      invalid(field, shape);
    }
  });

const text = check("a non-blank string", (value) => isNonBlank(value));

const hash = check(
  "sha256:<64 lowercase hex>",
  (value) => typeof value === "string" && /^sha256:[a-f0-9]{64}$/u.test(value)
);

const git = check("a full 40- or 64-hex Git object id", isGitObjectId);

const integer = check("an integer", (value) => Number.isSafeInteger(value));
const bool = check("a boolean", (value) => typeof value === "boolean");
const string = check("a string", (value) => typeof value === "string");

const seq = check(
  "a non-negative integer",
  (value) =>
    typeof value === "number" && Number.isSafeInteger(value) && value >= 0
);

const isPositiveInteger = (value: unknown) =>
  typeof value === "number" && Number.isSafeInteger(value) && value > 0;

const launch = check("a positive ledger seq", isPositiveInteger);
const positive = check("a positive integer", isPositiveInteger);

const choice = (...values: string[]): Rule =>
  check(
    `one of ${values.join(", ")}`,
    (value) => typeof value === "string" && values.includes(value)
  );

const listOf = (item: Rule, shape: string): Rule =>
  shaped(shape, (value, field) => {
    if (!Array.isArray(value)) {
      invalid(field, shape);
    }

    // SAFETY: the Array.isArray guard above narrows value to an array; unknown[] adds no element claim.
    for (const [index, entry] of (value as unknown[]).entries()) {
      item(entry, `${field}.${index}`);
    }
  });

const array = listOf(text, "an array of non-blank strings");

const FINDING_LIST = "a non-empty array of unique finding IDs";
const findingList = listOf(text, FINDING_LIST);

const reviewFindings: Rule = shaped(FINDING_LIST, (value, field) => {
  findingList(value, field);

  if (
    !Array.isArray(value) ||
    value.length === 0 ||
    new Set<unknown>(value).size !== value.length
  ) {
    invalid(field, FINDING_LIST);
  }
});

const COMMAND_LIST = "a non-empty array of non-blank command strings";

const commandList: Rule = shaped(COMMAND_LIST, (value, field) => {
  listOf(text, COMMAND_LIST)(value, field);

  if (Array.isArray(value) && value.length === 0) {
    invalid(field, COMMAND_LIST);
  }
});

const isRepositoryPath = (item: unknown) =>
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

const describe = (
  fields: Record<string, Rule>,
  optional: readonly string[] = []
) =>
  `an object with ${Object.keys(fields)
    .map((key) => (optional.includes(key) ? `${key}?` : key))
    .join(", ")}`;

const object = (
  value: unknown,
  fields: Record<string, Rule>,
  optional: readonly string[] = [],
  prefix = "data"
) => {
  if (!isRecord(value)) {
    invalid(prefix, describe(fields, optional));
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
      rule(value[key], `${prefix}.${key}`);
    } else if (!optional.includes(key)) {
      // Fields before `key` passed or threw already, so every other absent field follows it; one message lets one retry fix them all.
      const others = Object.entries(fields)
        .filter(
          ([name]) =>
            name !== key &&
            !Object.hasOwn(value, name) &&
            !optional.includes(name)
        )
        .map(([name, other]) => `${prefix}.${name} (${shapeOf(other)})`);

      invalid(
        `${prefix}.${key}`,
        `required ${shapeOf(rule)}${others.length > 0 ? `; also missing: ${others.join(", ")}` : ""}`
      );
    }
  }
};

const nested = (
  fields: Record<string, Rule>,
  optional: readonly string[] = []
): Rule =>
  shaped(describe(fields, optional), (value, field) => {
    object(value, fields, optional, field);
  });

const dest = nested({ branch: text, path: text });
const artifacts = nested({ spec: hash, plan: hash, design: hash }, ["design"]);

const bindHashes = nested({ spec: hash, plan: hash, design: hash }, [
  "spec",
  "plan",
  "design",
]);

const reviewFix = nested({
  review: text,
  round: positive,
  generation: positive,
  findings: reviewFindings,
  from: git,
});

const specPath = check(
  "a repository-relative path with forward slashes, no `..` segment and no scheme",
  (value) => typeof value === "string" && isPlainPath(value)
);

const focusEvidence = check(
  "an HTTPS URL or relative file path without whitespace or a root prefix",
  isEvidencePath
);

const focusBullet = nested({ text, evidence: focusEvidence });

const focusBullets: Rule = shaped(
  "an array of zero to five review focus bullets",
  (value, field) => {
    if (!Array.isArray(value) || value.length > 5) {
      invalid(field, shapeOf(focusBullets));
    }

    // SAFETY: the Array.isArray guard above narrows value to an array; unknown[] adds no element claim.
    for (const [index, bullet] of (value as unknown[]).entries()) {
      focusBullet(bullet, `${field}.${index}`);
    }
  }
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
  nested(
    {
      id: text,
      req: text,
      claim: text,
      grade: choice(...GRADES),
      cycle: positive,
      evidence: array,
      source: array,
      action: text,
      observed: text,
      reason: text,
      issue: text,
    },
    ["action", "observed", "reason", "issue"]
  ),
  "an array of claim rows"
);

const storedLimits = listOf(
  nested({ cycle: positive, text }),
  "an array of {cycle, text} limits"
);

const storedConcerns = listOf(
  nested(
    {
      id: check(
        "a concern ID C<n>",
        (value) => typeof value === "string" && CONCERN_ID.test(value)
      ),
      cycle: positive,
      questions: text,
      evidence: text,
      alternative: text,
      reported: text,
    },
    ["reported"]
  ),
  "an array of concerns"
);

/** The stored-only fields of a verification record: the append builds them, input never holds them. */
const VERIFICATION_STORED = {
  rows: storedRows,
  limits: storedLimits,
  specHash: hash,
  gaps: array,
  concerns: storedConcerns,
  retired: array,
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
  const envelope: FieldRules = {
    kind: choice(...KINDS),
    by: choice(...AUTHORS),
    quote: string,
    key: text,
    data: shaped("an object", () => {
      void 0;
    }),
  };

  if (stored) {
    envelope["seq"] = launch;
    envelope["at"] = text;
  }

  object(input, envelope, stored ? ["quote"] : ["quote", "key"], "record");
};

/** The one classifier of a ruling's `fix` choice; `validateRecord` alone checks its grammar. */
export const isAlternativeFix = (fix: unknown): fix is string =>
  typeof fix === "string" && fix.startsWith("alternative:");

// Summary options of a user ceiling resolution: a grant adds rounds; close and defer grant none.
export const CEILING_GRANTS = [
  "re-author",
  "upgrade-review",
  "extend",
  "relax-split",
];

const CEILING_CLOSINGS = ["close", "defer"];

/** The ceiling resolution options of a review; only a plan or design review may close or defer. */
export const ceilingOptions = (review: string) =>
  isArtifactReview(review)
    ? [...CEILING_GRANTS, ...CEILING_CLOSINGS]
    : CEILING_GRANTS;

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
    throw new ToolError(
      1,
      "invalid-record",
      "data.hashes is stored-only; the append records it"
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

  // Appends run these two rules after the derived-outcome check in `ledger.ts`.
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
    choice(...RULINGS)(data["ruling"], "data.ruling");
  }

  if (STEP_BACK_SUBJECT.has(subject)) {
    if (STEP_BACK_SUBJECT.parse(subject) === null) {
      invalid("data.subject", STEP_BACK_SUBJECT.grammar);
    }

    choice(...STEP_BACK_OUTCOMES)(data["ruling"], "data.ruling");
  }

  for (const { subject: form, outcome } of ORCHESTRATOR_RULINGS) {
    if (form.has(subject)) {
      if (form.parse(subject) === null) {
        invalid("data.subject", form.grammar);
      }

      choice(outcome)(data["ruling"], "data.ruling");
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
    const options = [...CEILING_GRANTS, ...CEILING_CLOSINGS];

    // oxlint-disable-next-line typescript/no-base-to-string -- record data fields are schema-validated scalars; stringification renders their scalar text.
    const summary = String(data["summary"]);
    const option = options.find((name) => summary.startsWith(`${name}:`));

    if (option === undefined) {
      invalid(
        "data.summary",
        `one of ${options.map((name) => `${name}:`).join(", ")}`
      );
    }

    if (!ceilingOptions(ceilingReview(id)).includes(option)) {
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
  readonly fields: Readonly<Record<string, Rule>>;
  readonly optional?: readonly string[];
  /** Fields that an older toolkit stored: a stored row drops them before validation, so the ledger still folds; an append naming one refuses as an unknown field. */
  readonly retired?: readonly string[];
  /** Cross-field rules on data that passed its field rules; `stored` marks a row read back from the ledger. */
  readonly check?: (data: JsonObject, stored: boolean) => void;
}

interface PhaseContract extends DataContract {
  readonly author?: PhaseAuthor;
  /** Fields that the append builds; only a stored record may hold them. */
  readonly appended?: Readonly<Record<string, Rule>>;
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

const incrementIdentity = {
  increment: incrementId,
  sessionDir: repositoryPath,
};

const LEDGER_KINDS = {
  bind: {
    fields: { spec: text, plan: text, design: text, hashes: bindHashes },
    optional: ["plan", "design", "hashes"],
    check: checkBind,
    key: "required",
  },
  approval: {
    fields: {
      spec: hash,
      plan: hash,
      design: hash,
      allIncrements: bool,
      delegatedFrom: repositoryPath,
    },
    optional: ["plan", "design", "allIncrements", "delegatedFrom"],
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
    fields: { command: text, criterion: text, reason: text },
    optional: ["command", "criterion"],
    check: checkWaiver,
    userOnly: true,
  },
  "manual-complete": {
    fields: { criterion: text, evidence: text, tree: text },
    optional: ["tree"],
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
      impact: choice(...IMPACTS),
      trigger: choice(...TRIGGERS),
      fix: string,
      tree: text,
    },
    optional: ["impact", "trigger", "fix", "tree"],
    retired: ["paths"],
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
      class: choice("non-intent", "intent", "dependency", "discard"),
      affects: array,
      rationale: text,
      diffRef: text,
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
      artifacts,
    },
    optional: ["artifacts"],
  },
  writer: {
    phases: {
      launched: {
        fields: {
          task: text,
          path: text,
          base: nested({ commit: git, taskSection: hash, seq }),
          tier: choice("utility", "coding"),
        },
        optional: ["tier"],
      },
      finished: { fields: { task: text, launch, candidate: git } },
      abandoned: { fields: { task: text, launch, reason: text } },
    },
  },
  integrate: {
    phases: {
      opened: { fields: { path: text, branch: text, base: git, dest } },
      verification: {
        fields: {
          cycle: positive,
          outcome: choice("proved", "partial", "no-op"),
          head: git,
          reason: text,
          open: array,
          report: focusEvidence,
          reports: listOf(focusEvidence, "an array of evidence paths"),
          artifacts: listOf(focusEvidence, "an array of evidence paths"),
          dirty: bool,
          target: choice("integration", "other"),
          spec: specPath,
          claims: array,
          corrections: text,
          covers: listOf(git, "an array of full Git object ids"),
        },
        optional: [
          "outcome",
          "report",
          "reports",
          "artifacts",
          "dirty",
          "target",
          "spec",
          "claims",
          "corrections",
          "covers",
        ],
        check: checkVerification,
        author: "agent",
        appended: VERIFICATION_STORED,
      },
      "verification-brief": {
        fields: {
          cycle: positive,
          briefs: listOf(text, "an array of brief paths"),
        },
      },
      "verification-recheck": {
        fields: { cycle: positive, head: git, reason: text },
        author: "agent",
      },
      "final-integration": {
        fields: {
          head: git,
          checks: commandList,
          outcome: choice("passed"),
        },
        author: "agent",
      },
      "helper-cleanup": {
        fields: { commit: git, reason: text },
        author: "tool-only",
      },
      "test-cleanup": {
        fields: {
          from: git,
          fromTree: git,
          to: git,
          deleted: seq,
          merged: seq,
          reason: text,
        },
        optional: ["reason"],
      },
      started: { fields: { task: text, candidate: git } },
      conflict: { fields: { task: text, paths: array } },
      done: { fields: { task: text, commit: git } },
      abandoned: { fields: { task: text, candidate: git, reason: text } },
      fix: {
        fields: { commit: git, reason: text, reviewFix },
        optional: ["reviewFix"],
      },
      "sync-started": { fields: { from: git, to: git, head: git } },
      "sync-conflict": { fields: { to: git, paths: array } },
      synced: {
        fields: { from: git, to: git, head: git, merge: git, resolved: array },
        optional: ["resolved"],
      },
      "deliver-started": { fields: { dest, from: git, source: git } },
      delivered: {
        fields: { dest, from: git, source: git, noop: bool },
        optional: ["noop"],
      },
      withdrawn: { fields: { dest, from: git, source: git } },
      committed: {
        fields: { commit: git, source: git, differing: array },
        optional: ["differing"],
        author: "tool-only",
      },
      closed: { fields: { reason: text } },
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
    fields: { bullets: focusBullets, visual: text },
    optional: ["visual"],
    authors: ["user", "orchestrator"],
    key: "required",
  },
  confirm: { fields: { spec: hash }, userOnly: true, key: "required" },
} satisfies Record<string, FlatContract | PhasedContract>;

type Kinds = typeof LEDGER_KINDS;

export type Kind = keyof Kinds;

type PhasedKind = {
  [K in Kind]: Kinds[K] extends PhasedContract ? K : never;
}[Kind];

export type PhaseOf<K extends PhasedKind> = keyof Kinds[K]["phases"] & string;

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
): row is Extract<R, { kind: K }> & { data: { phase: P } } =>
  row.kind === kind && phases.some((phase) => phase === row.data["phase"]);

/** Whether an `integrate` phase can change the integration tree. A user decision on a tree lapses after one that does; every phase needs an entry, so a new phase fails the type check until classed. */
const TREE_MOVING_PHASE: Readonly<Record<PhaseOf<"integrate">, boolean>> = {
  opened: false,
  verification: false,
  "verification-brief": false,
  "verification-recheck": false,
  "final-integration": false,
  abandoned: false,
  closed: false,
  started: true,
  conflict: true,
  done: true,
  fix: true,
  "test-cleanup": true,
  "helper-cleanup": true,
  synced: true,
  "sync-started": true,
  "sync-conflict": true,
  committed: true,
  "deliver-started": true,
  delivered: true,
  withdrawn: true,
};

/** Whether `phase` moves the integration tree; a phase outside the table (a newer toolkit's) counts as moving, so no decision outlives a step that the toolkit cannot classify. */
export const movesTree = (phase: unknown) =>
  !Object.entries(TREE_MOVING_PHASE).some(
    ([name, moves]) => !moves && name === phase
  );

/** The newest record of kind `K` in the fold. */
export const latest = <K extends Kind>(fold: Fold, kind: K) =>
  fold.records.findLast((record) => isKind(record, kind));

/** The newest escalation record per id, in first-seen id order. */
export const latestEscalations = (records: readonly LedgerRecord[]) => {
  const byId = new Map<string, LedgerRecord>();

  for (const record of records) {
    if (record.kind === "escalation") {
      // oxlint-disable-next-line typescript/no-base-to-string -- record data fields are schema-validated scalars; stringification renders their scalar text.
      byId.set(String(record.data["id"]), record);
    }
  }

  return byId;
};

/** Escalations whose newest record is `open`. */
export const openEscalations = (fold: Fold) =>
  [...latestEscalations(fold.records).values()].filter(
    (record) => record.data["state"] === "open"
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

const splitFields = ({ fields, optional = [] }: DataContract) => {
  const keys = Object.keys(fields);

  return {
    required: keys.filter((key) => !optional.includes(key)),
    optional: keys.filter((key) => optional.includes(key)),
  };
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
  const { fields } = data;
  const optional = data.optional ?? [];
  const shape = describe(fields, optional);
  const record = stored ? withoutRetired(value, data.retired) : value;

  try {
    object(record.data, fields, optional);
    data.check?.(record.data, stored);
    authorize(contract, record);
  } catch (error) {
    if (
      error instanceof ToolError &&
      error.reason === "invalid-record" &&
      error.message.startsWith("data") &&
      error.message !== `data is invalid; expected ${shape}`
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

  return record;
}

const withoutRetired = <T extends { data: unknown }>(
  value: T,
  retired: readonly string[] = []
): T => {
  const { data } = value;

  return isRecord(data) && retired.some((key) => Object.hasOwn(data, key))
    ? {
        ...value,
        data: Object.fromEntries(
          Object.entries(data).filter(([key]) => !retired.includes(key))
        ),
      }
    : value;
};

/** The authorship rules of a kind: its allowed authors, the user-only gate, then the rules that follow the gate. */
const authorize = (contract: Authorship, value: Authored) => {
  if (contract.authors) {
    choice(...contract.authors)(value.by, "record.by");
  }

  const userOnly =
    contract.userOnly === true ? "record" : contract.userOnly?.(value);

  if (
    userOnly !== undefined &&
    (value.by !== "user" || (value.quote?.trim() ?? "") === "")
  ) {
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
    .map(([phase, entry]) => {
      const opt = entry.optional ?? [];

      return `${phase}(${Object.keys(entry.fields)
        .map((k) => (opt.includes(k) ? `${k}?` : k))
        .join(",")})`;
    })
    .join(", ");

  const phaseShape = `an object with phase: ${phaseSummary}`;

  if (!isRecord(value.data)) {
    invalid("data", `an object; allowed for ${value.kind}: ${phaseShape}`);
  }

  const phase: unknown = value.data.phase;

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

  const { fields, optional = [], check: rule, appended = {} } = entry;
  const built = stored ? appended : {};

  return {
    fields: { phase: choice(...Object.keys(phases)), ...fields, ...built },
    optional: [...optional, ...Object.keys(built)],
    ...(rule && { check: rule }),
  };
};

const assertReviewFix: (input: unknown) => asserts input is ReviewFix = (
  input
) => {
  reviewFix(input, "reviewFix");
};

export const validateReviewFix = (input: unknown): ReviewFix => {
  assertReviewFix(input);

  return input;
};

export const defaultKey = (record: RecordInput): string =>
  `sha256:${sha256(stableValue({ kind: record.kind, data: record.data }))}`;
