import path from "node:path";

import { isRecord } from "../lib/config.ts";
import type { JsonObject, JsonValue } from "../lib/config.ts";
import { sha256 } from "../lib/integrity.ts";
import { IMPACTS, TRIGGERS } from "./domain/severity.ts";
import { stableValue } from "./domain/stable-value.ts";
import { STEP_BACK_OUTCOMES } from "./domain/types.ts";
import { ToolError, clipBytes } from "./output.ts";

export const KINDS = [
  "bind",
  "approval",
  "level",
  "waiver",
  "manual-complete",
  "escalation",
  "ruling",
  "note",
  "edit",
  "evidence",
  "writer",
  "integrate",
  "increment",
  "focus",
  "confirm",
] as const;

export interface LedgerRecord {
  seq: number;
  key: string;
  at: string;
  kind: string;
  by: string;
  quote?: string;
  batchEndSeq?: number;
  data: JsonObject;
}

export type RecordInput = Omit<LedgerRecord, "seq" | "at" | "key"> & {
  key?: string;
};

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

interface PhaseRules {
  [phase: string]: FieldRules;
}

interface OptionalFields {
  readonly [kind: string]: readonly string[] | undefined;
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

const text = check(
  "a non-blank string",
  (value) => typeof value === "string" && !!value.trim()
);

const hash = check(
  "sha256:<64 lowercase hex>",
  (value) => typeof value === "string" && /^sha256:[a-f0-9]{64}$/u.test(value)
);

const git = check(
  "a full 40- or 64-hex Git object id",
  (value) =>
    typeof value === "string" && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(value)
);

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

const array: Rule = shaped("an array of non-blank strings", (value, field) => {
  if (!Array.isArray(value)) {
    invalid(field, shapeOf(array));
  }

  // SAFETY: the Array.isArray guard above narrows value to an array; unknown[] adds no element claim.
  for (const [index, item] of (value as unknown[]).entries()) {
    text(item, `${field}.${index}`);
  }
});

const reviewFindings: Rule = shaped(
  "a non-empty array of unique finding IDs",
  (value, field) => {
    if (!Array.isArray(value) || value.length === 0) {
      invalid(field, shapeOf(reviewFindings));
    }

    // SAFETY: the Array.isArray guard above narrows value to an array; unknown[] adds no element claim.
    for (const [index, item] of (value as unknown[]).entries()) {
      text(item, `${field}.${index}`);
    }

    if (new Set<unknown>(value).size !== value.length) {
      invalid(field, shapeOf(reviewFindings));
    }
  }
);

const isRepositoryPath = (item: unknown) =>
  typeof item === "string" &&
  !!item.trim() &&
  !/^[a-z]:/iu.test(item) &&
  !/[\\\0]/u.test(item) &&
  !item
    .split("/")
    .some((segment) => !segment || segment === "." || segment === "..") &&
  path.posix.normalize(item) === item;

const repositoryPath = check(
  "a normalized repository-relative path with forward slashes",
  isRepositoryPath
);

const correctionPaths = check(
  "a non-empty array of unique, normalized repository-relative file paths with forward slashes",
  (value) =>
    Array.isArray(value) &&
    value.length > 0 &&
    new Set(value).size === value.length &&
    // SAFETY: the Array.isArray guard in this conjunction narrows value to an array; unknown[] adds no element claim.
    [...(value as unknown[])].every(isRepositoryPath)
);

const incrementId = check(
  "an increment ID I<nn>",
  (value) => typeof value === "string" && /^I\d{2,}$/u.test(value)
);

const treeMap: Rule = shaped(
  "an object mapping criterion IDs to 40- or 64-hex Git object ids",
  (value, field) => {
    if (!isRecord(value)) {
      invalid(field, shapeOf(treeMap));
    }

    for (const [criterion, id] of Object.entries(value)) {
      text(criterion, `${field}.${criterion}`);
      git(id, `${field}.${criterion}`);
    }
  }
);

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

const reviewFix = nested({
  review: text,
  round: positive,
  generation: positive,
  findings: reviewFindings,
  from: git,
});

export const isEvidencePath = (value: unknown): value is string => {
  if (typeof value !== "string" || !value || /\s/u.test(value)) {
    return false;
  }

  if (/^https:\/\//iu.test(value)) {
    try {
      return new URL(value).protocol === "https:";
    } catch {
      return false;
    }
  }

  if (
    /^[a-z][a-z\d+.-]*:/iu.test(value) ||
    /^[\\/]/u.test(value) ||
    value.includes("\\")
  ) {
    return false;
  }

  return value.includes("/") || /\.[^/.]+$/u.test(value);
};

/** A plain repository path: relative, forward slashes, no `..` or empty segment, no scheme or drive. */
const isPlainPath = (file: string) =>
  !/[\\:\0]/u.test(file) &&
  !file.split("/").some((segment) => !segment.trim() || segment === "..");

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

type BasicKind = Exclude<(typeof KINDS)[number], PhasedKind>;

const shapes = {
  bind: { spec: text, plan: text, design: text },
  approval: { spec: hash, plan: hash, design: hash, allIncrements: bool },
  confirm: { spec: hash },
  level: { level: choice("low", "medium", "high", "xhigh", "max") },
  waiver: { criterion: text, reason: text },
  "manual-complete": { criterion: text, evidence: text },
  escalation: { id: text, state: choice("open", "resolved"), summary: text },
  ruling: {
    subject: text,
    ruling: text,
    rationale: text,
    impact: choice(...IMPACTS),
    trigger: choice(...TRIGGERS),
    paths: correctionPaths,
    fix: string,
    tree: text,
  },
  note: { text },
  edit: {
    artifact: choice("spec", "plan", "design"),
    before: hash,
    after: hash,
    class: choice("non-intent", "intent", "dependency", "discard"),
    affects: array,
    rationale: text,
    diffRef: text,
  },
  evidence: {
    criterion: text,
    commandDigest: hash,
    tree: git,
    clean: bool,
    before: git,
    after: git,
    exit: integer,
    path: text,
    artifacts,
  },
  focus: { bullets: focusBullets, visual: text },
} satisfies Record<BasicKind, Record<string, Rule>>;

const isBasicKind = (kind: string): kind is BasicKind =>
  Object.hasOwn(shapes, kind);

const writers: PhaseRules = {
  launched: {
    task: text,
    path: text,
    base: nested({ commit: git, taskSection: hash, seq }),
  },
  finished: { task: text, launch, candidate: git },
  abandoned: { task: text, launch, reason: text },
};

const integrations: PhaseRules = {
  opened: { path: text, branch: text, base: git, dest },
  verification: {
    cycle: positive,
    outcome: choice("proved", "partial", "no-op"),
    head: git,
    reason: text,
    open: array,
    report: focusEvidence,
    artifacts: shaped("an array of evidence paths", (value, field) => {
      if (!Array.isArray(value)) {
        invalid(field, "an array of evidence paths");
      }

      for (const [index, item] of value.entries()) {
        focusEvidence(item, `${field}.${index}`);
      }
    }),
    dirty: bool,
    target: choice("integration", "other"),
    spec: specPath,
    claims: array,
    corrections: text,
    covers: listOf(git, "an array of full Git object ids"),
  },
  "verification-brief": {
    cycle: positive,
    briefs: listOf(text, "an array of brief paths"),
  },
  "verification-recheck": { cycle: positive, head: git, reason: text },
  "helper-cleanup": { commit: git, reason: text },
  "test-cleanup": {
    from: git,
    fromTree: git,
    to: git,
    removed: array,
    deleted: seq,
    merged: seq,
    trees: treeMap,
  },
  started: { task: text, candidate: git },
  conflict: { task: text, paths: array },
  done: { task: text, commit: git },
  abandoned: { task: text, candidate: git, reason: text },
  fix: { commit: git, reason: text, reviewFix },
  "sync-started": { from: git, to: git, head: git },
  "sync-conflict": { to: git, paths: array },
  synced: { from: git, to: git, head: git, merge: git, resolved: array },
  "deliver-started": { dest, from: git, source: git },
  delivered: { dest, from: git, source: git, noop: bool },
  withdrawn: { dest, from: git, source: git },
  committed: { commit: git, source: git, differing: array },
  closed: { reason: text },
};

const incrementIdentity = {
  increment: incrementId,
  sessionDir: repositoryPath,
};

const increments: PhaseRules = {
  seeded: incrementIdentity,
  launched: incrementIdentity,
  completed: { ...incrementIdentity, commit: git, walkthrough: repositoryPath },
  blocked: { ...incrementIdentity, reason: text },
};

const PHASED = {
  writer: writers,
  integrate: integrations,
  increment: increments,
};

type PhasedKind = keyof typeof PHASED;

const isPhasedKind = (kind: string): kind is PhasedKind =>
  Object.hasOwn(PHASED, kind);

// SECTION: Coverage decisions
const COVERAGE_SLOT = String.raw`[A-Za-z0-9_-]+\[\d+\]`;

/** The only summaries a `coverage:` escalation may carry: `accept: <slot>[, <slot>]*` or `grant: <reason>`. */
export const coverageDecision = (
  summary: unknown
): { accept: string[] } | { grant: string } | null => {
  const summaryText = String(summary);

  const accept = new RegExp(
    `^accept: (${COVERAGE_SLOT}(?:, ${COVERAGE_SLOT})*)$`,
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

const FLAT_OPTIONAL: OptionalFields = {
  bind: ["plan", "design"],
  approval: ["plan", "design", "allIncrements"],
  evidence: ["artifacts"],
  focus: ["visual"],
  ruling: ["impact", "trigger", "paths", "fix", "tree"],
};

const PHASE_OPTIONAL: Readonly<
  Record<PhasedKind, Readonly<Record<string, readonly string[]>>>
> = {
  writer: {},
  increment: {},
  integrate: {
    verification: [
      "outcome",
      "report",
      "artifacts",
      "dirty",
      "target",
      "spec",
      "claims",
      "corrections",
      "covers",
    ],
    synced: ["resolved"],
    delivered: ["noop"],
    committed: ["differing"],
    fix: ["reviewFix"],
  },
};

const phaseOptional = (kind: string, phase: unknown): readonly string[] =>
  isPhasedKind(kind) && typeof phase === "string"
    ? (PHASE_OPTIONAL[kind][phase] ?? [])
    : [];

export interface FlatRecordSchema {
  kind: string;
  phased: false;
  required: readonly string[];
  optional: readonly string[];
}

export interface PhaseRecordSchema {
  phase: string;
  required: readonly string[];
  optional: readonly string[];
}

export interface PhasedRecordSchema {
  kind: PhasedKind;
  phased: true;
  phases: readonly PhaseRecordSchema[];
}

export type RecordSchema = FlatRecordSchema | PhasedRecordSchema;

const splitFields = (
  fields: Record<string, Rule>,
  optional: readonly string[]
) => {
  const keys = Object.keys(fields);

  return {
    required: keys.filter((key) => !optional.includes(key)),
    optional: keys.filter((key) => optional.includes(key)),
  };
};

/** Returns required and optional data fields for every ledger record kind and phase. */
export const recordSchemas = (): readonly RecordSchema[] =>
  KINDS.map((kind): RecordSchema => {
    if (isPhasedKind(kind)) {
      return {
        kind,
        phased: true,
        phases: Object.entries(PHASED[kind]).map(([phase, fields]) => ({
          phase,
          ...splitFields(fields, phaseOptional(kind, phase)),
        })),
      };
    }

    return {
      kind,
      phased: false,
      ...splitFields(shapes[kind], FLAT_OPTIONAL[kind] ?? []),
    };
  });

// SECTION: Claim table
// Pure contract of the verification claim table; `ledger.ts` owns the file reads, carry and warnings.
export const GRADES = [
  "observed",
  "tested",
  "inspected",
  "not proved",
  "failed",
] as const;

type Grade = (typeof GRADES)[number];

export interface ClaimRow {
  id: string;
  req: string;
  claim: string;
  grade: Grade;
  cycle: number;
  evidence: string[];
  source: string[];
  action?: string;
  observed?: string;
  reason?: string;
  issue?: string;
  added?: true;
}

export interface LimitEntry {
  cycle: number;
  text: string;
}

/** A verifier concern as a claims file reports it. */
export interface ReportedConcern {
  id: string;
  questions: string;
  evidence: string;
  alternative: string;
}

/** A stored concern; `reported` keeps the ID that the claims file gave when the append renumbered it. */
export interface Concern extends ReportedConcern {
  cycle: number;
  reported?: string;
}

export interface ClaimTable {
  rows: ClaimRow[];
  limits: LimitEntry[];
  concerns: Concern[];
}

export interface ClaimDocument {
  rows: ClaimRow[];
  limits: string[];
  retire: string[];
  concerns: ReportedConcern[];
}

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
      added: bool,
    },
    ["action", "observed", "reason", "issue", "added"]
  ),
  "an array of claim rows"
);

const storedLimits = listOf(
  nested({ cycle: positive, text }),
  "an array of {cycle, text} limits"
);

const CONCERN_ID = /^C[1-9]\d*$/u;
const CONCERN_TEXT_KEYS = ["questions", "evidence", "alternative"] as const;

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
};

// Governing REQ identifiers are whole tokens: `REQ-12` does not cover `REQ-1`, and a lowercase or prefixed form covers nothing.
const REQ_TOKEN = /(?<![A-Za-z0-9_-])REQ-\d+(?![A-Za-z0-9_])/gu;

/** The governing REQ identifiers that no `req` field names, in spec order. */
export const uncoveredReqs = (
  reqIds: readonly string[],
  reqFields: Iterable<string>
) => {
  const covered = new Set(
    [...reqFields].flatMap((field) => field.match(REQ_TOKEN) ?? [])
  );

  return reqIds.filter((id) => !covered.has(id));
};

const ROW_KEYS = [
  "id",
  "req",
  "claim",
  "grade",
  "evidence",
  "source",
  "action",
  "observed",
  "reason",
  "issue",
  "cycle",
];

const ROW_TEXT_KEYS = ["action", "observed", "reason", "issue"] as const;

const CITATION = /^(?<file>.+?)(?::(?<from>[1-9]\d*)(?:-(?<to>[1-9]\d*))?)?$/u;

/** A repository citation: `path`, `path:<n>` or `path:<n>-<m>`; relative, forward slashes, no `..`, no scheme. */
const isCitation = (value: unknown): value is string => {
  const { file, from, to } =
    (typeof value === "string" ? CITATION.exec(value)?.groups : undefined) ??
    {};

  return (
    file !== undefined &&
    isPlainPath(file) &&
    (to === undefined || Number(to) >= Number(from))
  );
};

type Json = JsonValue | undefined;

const isText = (value: Json): value is string =>
  typeof value === "string" && value.trim() !== "";

const isGrade = (value: Json): value is Grade =>
  GRADES.some((grade) => grade === value);

const isTextList = (
  value: Json,
  ok: (item: Json) => item is string
): value is string[] => Array.isArray(value) && value.every(ok);

type Refuse = (field: string, expected: string) => void;

// A list that the row already refused arrives undefined, so its grade checks skip.
type GradeFields = Partial<Record<(typeof ROW_TEXT_KEYS)[number], Json>> & {
  evidence: string[] | undefined;
  source: string[] | undefined;
};

/** Refuses every field that a row of this grade lacks, with what it needs. */
const refuseGradeGaps = (
  grade: Grade,
  { evidence, source, action, observed, reason, issue }: GradeFields,
  cycle: number,
  refuse: Refuse
) => {
  const blank = "a non-blank string";

  const need = (ok: boolean, field: string, expected: string) => {
    if (!ok) {
      refuse(field, `${expected} for grade ${grade}`);
    }
  };

  if (grade === "observed" || grade === "tested") {
    if (grade === "observed") {
      need(isText(action), "action", blank);
      need(isText(observed), "observed", blank);
    }

    // A `tested` row cites the check output it ran; a citation alone proves nothing.
    need(evidence?.length !== 0, "evidence", "at least one entry");
  } else if (grade === "inspected") {
    need(source?.length !== 0, "source", "at least one entry");
  } else if (grade === "not proved") {
    need(isText(reason), "reason", blank);
  } else {
    need(
      typeof issue === "string" &&
        new RegExp(`^${cycle}:V[1-9][0-9]*$`, "u").test(issue),
      "issue",
      `an issue ID ${cycle}:V<n>`
    );
  }
};

type RowCore = Pick<
  ClaimRow,
  "id" | "req" | "claim" | "grade" | "evidence" | "source"
>;

type RowParts = { [Key in keyof RowCore]: RowCore[Key] | undefined };

const isComplete = (parts: RowParts): parts is RowCore =>
  Object.values(parts).every((part) => part !== undefined);

/** The unknown keys and the wrongly typed optional fields of a row. */
const refuseStrayFields = (
  given: JsonObject,
  correction: boolean,
  refuse: Refuse
) => {
  // Only a verifier adds a row beyond the assigned list, so a corrections row never holds `added`.
  const allowed = correction ? ROW_KEYS : [...ROW_KEYS, "added"];

  for (const key of Object.keys(given)) {
    if (!allowed.includes(key)) {
      refuse(key, `no such field; allowed: ${allowed.join(", ")}`);
    }
  }

  for (const key of ROW_TEXT_KEYS) {
    if (given[key] !== undefined && !isText(given[key])) {
      refuse(key, "a non-blank string");
    }
  }

  if (given["added"] !== undefined && typeof given["added"] !== "boolean") {
    refuse("added", "a boolean");
  }
};

/** The lane directory of a claims file, `verification/<cycle>/lane-<n>`; every other path belongs to the single-brief group (empty string). */
const laneGroup = (file: string) =>
  /^(?:.*\/)?verification\/[^/]+\/lane-[^/]+(?=\/)/u.exec(
    file.replaceAll("\\", "/")
  )?.[0] ?? "";

/** One row of a claims or corrections file; each missing or invalid field goes to `gaps` once, and a row with any gap returns undefined. `seen` maps each row id to the file of its latest use; a row id may repeat across the sequential files of one lane group but never within a file or across groups. */
const parseRow = (
  file: string,
  index: number,
  raw: unknown,
  cycle: number,
  seen: Map<string, string>,
  gaps: string[],
  correction: boolean
): ClaimRow | undefined => {
  const given: JsonObject = isRecord(raw) ? raw : {};
  const rawId = given["id"];
  const label = isText(rawId) ? rawId : "(no id)";
  const refused = new Map<string, string>();

  const refuse: Refuse = (field, expected) => {
    if (!refused.has(field)) {
      refused.set(
        field,
        `${file} row ${index} id ${label} field ${field} is invalid; expected ${expected}`
      );
    }
  };

  /** The value when it passes `ok`; else undefined and a gap. */
  const take = <T extends Json>(
    value: Json,
    ok: (item: Json) => item is T,
    field: string,
    expected: string
  ) => {
    const accepted = ok(value);

    if (!accepted) {
      refuse(field, expected);
    }

    return accepted ? value : undefined;
  };

  const id = take(
    rawId,
    (item): item is string => typeof item === "string" && /^\S+$/u.test(item),
    "id",
    "a non-blank string without whitespace"
  );

  const first = id === undefined ? undefined : seen.get(id);

  if (
    first !== undefined &&
    (first === file || laneGroup(first) !== laneGroup(file))
  ) {
    refuse("id", `an id not used by another row; first used in ${first}`);
  } else if (id !== undefined) {
    seen.set(id, file);
  }

  const { evidence = [], source = [] } = given;

  const parts: RowParts = {
    id,
    req: take(given["req"], isText, "req", "a non-blank string"),
    claim: take(given["claim"], isText, "claim", "a non-blank string"),
    grade: take(
      given["grade"],
      (item): item is Grade =>
        isGrade(item) && (!correction || item === "not proved"),
      "grade",
      correction ? "not proved" : `one of ${GRADES.join(", ")}`
    ),
    evidence: take(
      evidence,
      (item): item is string[] => isTextList(item, isEvidencePath),
      "evidence",
      "an array of session file paths or HTTPS links"
    ),
    source: take(
      source,
      (item): item is string[] => isTextList(item, isCitation),
      "source",
      'an array of path, path:<n> or path:<n>-<m> citations, for example ["src/a.ts:12"]'
    ),
  };

  refuseStrayFields(given, correction, refuse);

  if (parts.grade !== undefined) {
    refuseGradeGaps(
      parts.grade,
      { ...given, evidence: parts.evidence, source: parts.source },
      cycle,
      refuse
    );
  }

  gaps.push(...refused.values());

  if (refused.size > 0 || !isComplete(parts)) {
    return undefined;
  }

  const { action, observed, reason, issue } = given;

  return {
    ...parts,
    cycle,
    ...(isText(action) && { action }),
    ...(isText(observed) && { observed }),
    ...(isText(reason) && { reason }),
    ...(isText(issue) && { issue }),
    ...(given["added"] === true && { added: true as const }),
  };
};

/** The concerns of a claims file; every refusal names the concern index and the key. */
const parseConcerns = (
  list: unknown,
  refuse: (problem: string) => never
): ReportedConcern[] => {
  if (!Array.isArray(list)) {
    return refuse("key concerns must be an array of concern objects");
  }

  return list.map((entry: unknown, index) => {
    const label = `concern ${index}`;

    if (!isRecord(entry)) {
      return refuse(`${label} must be an object`);
    }

    for (const key of Object.keys(entry)) {
      if (key !== "id" && !CONCERN_TEXT_KEYS.some((name) => name === key)) {
        refuse(
          `${label} unknown key ${key}; allowed: id, ${CONCERN_TEXT_KEYS.join(", ")}`
        );
      }
    }

    const { id } = entry;

    if (typeof id !== "string" || !CONCERN_ID.test(id)) {
      return refuse(
        `${label} key id must be C<n>, n from 1 without a leading zero`
      );
    }

    const need = (key: (typeof CONCERN_TEXT_KEYS)[number]) => {
      const value = entry[key];

      return isText(value)
        ? value
        : refuse(`${label} key ${key} must be a non-blank string`);
    };

    return {
      id,
      questions: need("questions"),
      evidence: need("evidence"),
      alternative: need("alternative"),
    };
  });
};

/** Reads one claims or corrections file; a file-level refusal names the record field and the file path, and row gaps join `gaps`. */
export const parseClaimDocument = (
  kind: "claims" | "corrections",
  field: string,
  file: string,
  bytes: Uint8Array,
  cycle: number,
  seen: Map<string, string>,
  gaps: string[]
): ClaimDocument => {
  const refuse: (problem: string) => never = (problem) => {
    throw new ToolError(1, "invalid-input", `${field} ${file}: ${problem}`);
  };

  let parsed: unknown;

  try {
    parsed = JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(bytes)
    );
  } catch {
    refuse("is not UTF-8 JSON");
  }

  if (!isRecord(parsed)) {
    refuse("must hold a JSON object at the top level");
  }

  const allowed =
    kind === "claims"
      ? ["rows", "limits", "concerns"]
      : ["rows", "retire", "limits"];

  for (const key of Object.keys(parsed)) {
    if (!allowed.includes(key)) {
      refuse(`unknown key ${key}; allowed: ${allowed.join(", ")}`);
    }
  }

  const { rows = [] } = parsed;

  if (!Array.isArray(rows) || !rows.every((row) => isRecord(row))) {
    refuse("key rows must be an array of objects");
  }

  const textList = (key: "limits" | "retire") => {
    // An explicit null is a wrong value, not an absent key; only absence defaults to [].
    const list = Object.hasOwn(parsed, key) ? parsed[key] : [];

    if (!isTextList(list, isText)) {
      refuse(`key ${key} must be an array of non-blank strings`);
    }

    return list;
  };

  return {
    rows: rows.flatMap(
      (row, index) =>
        parseRow(file, index, row, cycle, seen, gaps, kind === "corrections") ??
        []
    ),
    limits: textList("limits"),
    retire: textList("retire"),
    concerns: parseConcerns(
      Object.hasOwn(parsed, "concerns") ? parsed["concerns"] : [],
      refuse
    ),
  };
};

// SECTION: Assignment file

const textFields =
  <const Key extends string>(keys: readonly Key[]) =>
  (entry: unknown): entry is Record<Key, string> =>
    isRecord(entry) &&
    keys.every((key) => {
      const value = entry[key];

      return typeof value === "string" && value.trim() !== "";
    });

const isClaim = textFields(["id", "req", "claim"]);
const isUncovered = textFields(["req", "reason"]);

/** The first reason an assignment is unusable, else its claims, uncovered entries, claim IDs, the `req` fields of both and the raw `lanes` value. */
export const readAssignment = (bytes: Buffer) => {
  let parsed: unknown;

  try {
    parsed = JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(bytes)
    );
  } catch {
    return { problem: "is not UTF-8 JSON" };
  }

  if (!isRecord(parsed)) {
    return { problem: "top level is not an object" };
  }

  const { claims, uncovered = [], lanes } = parsed;

  if (!Array.isArray(claims) || !claims.every(isClaim)) {
    return {
      problem: "claims is not an array of objects with id, req and claim",
    };
  }

  const ids = new Set<string>();

  for (const { id } of claims) {
    if (/\s/u.test(id)) {
      return { problem: `claim id ${id} holds whitespace` };
    }

    if (ids.has(id)) {
      return { problem: `claim id ${id} is not unique` };
    }

    ids.add(id);
  }

  if (!Array.isArray(uncovered) || !uncovered.every(isUncovered)) {
    return {
      problem: "uncovered is not an array of objects with req and reason",
    };
  }

  return {
    claims,
    uncovered,
    reqs: [...claims, ...uncovered].map(({ req }) => req),
    claimIds: [...ids],
    lanes,
  };
};

/** Stores one reported concern after those stored before it; a repeated cycle and ID takes the next number of the cycle. */
const storeConcern = (
  stored: Concern[],
  reported: ReportedConcern,
  cycle: number,
  warnings: string[]
) => {
  const repeated = stored.some(
    (entry) => entry.cycle === cycle && entry.id === reported.id
  );

  // NOTE: BigInt keeps the next C<n> exact for any accepted digit count.
  let highest = 0n;

  for (const entry of stored) {
    const n = BigInt(entry.id.slice(1));

    if (entry.cycle === cycle && n > highest) {
      highest = n;
    }
  }

  const id = repeated ? `C${highest + 1n}` : reported.id;

  if (repeated) {
    warnings.push(`concern ${cycle}:${reported.id} stored as ${cycle}:${id}`);
  }

  stored.push({
    ...reported,
    id,
    cycle,
    ...(repeated && { reported: reported.id }),
  });
};

/** Merges carried content, then the claims files, then the corrections file (a same-id row replaces). */
export const assembleTable = (
  carried: ClaimTable,
  documents: readonly ClaimDocument[],
  corrections: ClaimDocument | undefined,
  cycle: number
) => {
  const rows = new Map(carried.rows.map((row) => [row.id, row]));
  const carriedRows = new Map(rows);
  const limits = [...carried.limits];
  const concerns = [...carried.concerns];
  const warnings: string[] = [];

  for (const document of [
    ...documents,
    ...(corrections ? [corrections] : []),
  ]) {
    for (const row of document.rows) {
      const prior = carriedRows.get(row.id);

      // NOTE: a reused ID still replaces the carried row; one warning per ID shows that a different claim now holds it.
      if (prior && (prior.req !== row.req || prior.claim !== row.claim)) {
        warnings.push(
          `row ${row.id} replaces a carried row of ${prior.req}: ${prior.claim}`
        );
        carriedRows.delete(row.id);
      }

      const held = rows.get(row.id);

      // NOTE: a lane continuation may re-report a held pass as `tested`; only the stronger grade stands, and every other re-report replaces so a regression stays visible.
      if (
        held?.cycle === cycle &&
        held.grade === "observed" &&
        row.grade === "tested"
      ) {
        warnings.push(
          `row ${row.id} keeps its observed grade over a later tested report`
        );
        continue;
      }

      rows.set(row.id, row);
    }

    for (const reported of document.concerns) {
      storeConcern(concerns, reported, cycle, warnings);
    }

    for (const id of document.retire) {
      if (!rows.delete(id)) {
        warnings.push(`retire id ${id} matches no row`);
      }
    }

    for (const limit of document.limits) {
      if (
        !limits.some((entry) => entry.cycle === cycle && entry.text === limit)
      ) {
        limits.push({ cycle, text: limit });
      }
    }
  }

  return { table: { rows: [...rows.values()], limits, concerns }, warnings };
};

// A stored `tested` row without evidence cannot prove: only an appended row refuses that shape.
const isPassing = (row: ClaimRow) =>
  row.grade === "observed" ||
  (row.grade === "tested" && row.evidence.length > 0);

/** The one total function from open issues, named files and rows to the outcome. */
export const deriveOutcome = (
  open: readonly string[],
  named: boolean,
  rows: readonly ClaimRow[]
) => {
  if (open.length > 0) {
    return "partial";
  }

  if (!named) {
    return "no-op";
  }

  return rows.length > 0 && rows.every(isPassing) ? "proved" : "partial";
};

const storedRow = (item: Json): ClaimRow[] => {
  if (!isRecord(item)) {
    return [];
  }

  const { id, req, claim, grade, cycle, evidence, source } = item;
  const { action, observed, reason, issue, added } = item;

  return isText(id) &&
    isText(req) &&
    isText(claim) &&
    isGrade(grade) &&
    typeof cycle === "number" &&
    isTextList(evidence, isText) &&
    isTextList(source, isText)
    ? [
        {
          id,
          req,
          claim,
          grade,
          cycle,
          evidence,
          source,
          ...(isText(action) && { action }),
          ...(isText(observed) && { observed }),
          ...(isText(reason) && { reason }),
          ...(isText(issue) && { issue }),
          ...(added === true && { added }),
        },
      ]
    : [];
};

const storedLimit = (item: Json): LimitEntry[] =>
  isRecord(item) && typeof item["cycle"] === "number" && isText(item["text"])
    ? [{ cycle: item["cycle"], text: item["text"] }]
    : [];

const storedConcern = (item: Json): Concern[] => {
  if (!isRecord(item)) {
    return [];
  }

  const { id, cycle, questions, evidence, alternative, reported } = item;

  return typeof id === "string" &&
    CONCERN_ID.test(id) &&
    typeof cycle === "number" &&
    isText(questions) &&
    isText(evidence) &&
    isText(alternative)
    ? [
        {
          id,
          cycle,
          questions,
          evidence,
          alternative,
          ...(isText(reported) && { reported }),
        },
      ]
    : [];
};

/** The stored form of a table: plain JSON objects; `concerns` appears only when the table holds one. */
export const tableData = ({
  rows,
  limits,
  concerns,
}: ClaimTable): JsonObject => ({
  rows: rows.map((row) => ({ ...row })),
  limits: limits.map((limit) => ({ ...limit })),
  ...(concerns.length > 0 && {
    concerns: concerns.map((concern) => ({ ...concern })),
  }),
});

/** The rows, limits and concerns that an earlier verification record stored; absent fields read as empty. */
export const storedTable = ({
  rows,
  limits,
  concerns,
}: JsonObject): ClaimTable => ({
  rows: Array.isArray(rows) ? rows.flatMap((row) => storedRow(row)) : [],
  limits: Array.isArray(limits)
    ? limits.flatMap((limit) => storedLimit(limit))
    : [],
  concerns: Array.isArray(concerns)
    ? concerns.flatMap((concern) => storedConcern(concern))
    : [],
});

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
    by: choice("user", "orchestrator", "tool"),
    quote: string,
    key: text,
    data: shaped("an object", () => {
      void 0;
    }),
  };

  if (stored) {
    envelope["seq"] = launch;
    envelope["at"] = text;
    envelope["batchEndSeq"] = launch;
  }

  object(
    input,
    envelope,
    stored ? ["quote", "batchEndSeq"] : ["quote", "key"],
    "record"
  );
};

/** The one classifier of a ruling's `fix` choice; `validateRecord` alone checks its grammar. */
export const isAlternativeFix = (fix: unknown): fix is string =>
  typeof fix === "string" && fix.startsWith("alternative:");

// Summary options of a user ceiling resolution: a grant adds rounds; close and defer grant none.
export const CEILING_GRANTS = ["re-author", "model-effort", "relax-split"];
export const CEILING_CLOSINGS = ["close", "defer"];

/** The ceiling resolution options of a review; only a plan or design review may close or defer. */
export const ceilingOptions = (review: string) =>
  /^(?:plan|design)-/u.test(review)
    ? [...CEILING_GRANTS, ...CEILING_CLOSINGS]
    : CEILING_GRANTS;

// Review rulings that may override `impact` or `trigger`; a duplicate resolves through its primary finding.
const RATED_RULINGS = new Set<unknown>(["accepted", "rejected", "deferred"]);

/** The subject of a ruling on a verification issue: a positive cycle and a positive issue number, no leading zero. */
export const VERIFICATION_SUBJECT =
  /^verification:(?<cycle>[1-9]\d*):V[1-9]\d*$/u;

/** Rulings without a reviewed finding: the subject grammar and the one outcome that a ruling of that subject carries. */
const ORCHESTRATOR_RULINGS = [
  {
    prefix: "deviation:",
    form: /^deviation:REQ-[1-9]\d*$/u,
    grammar: "deviation:REQ-<n>",
    outcome: "accepted",
  },
  {
    prefix: "inspection:",
    form: /^inspection:SC[1-9]\d*$/u,
    grammar: "inspection:SC<n>",
    outcome: "met",
  },
] as const;

export function validateRecord(input: unknown, stored: true): LedgerRecord;
export function validateRecord(
  input: unknown,
  stored?: boolean
): RecordInput | LedgerRecord;
// oxlint-disable-next-line eslint/complexity -- validation branches per record kind, phase table, and stored/unstored side.
export function validateRecord(
  input: unknown,
  stored = false
): RecordInput | LedgerRecord {
  assertEnvelope(input, stored);
  const value = input;

  if (
    stored &&
    value.batchEndSeq !== undefined &&
    value.batchEndSeq < value.seq
  ) {
    invalid("batchEndSeq", "a ledger seq at or after record.seq");
  }

  let fields: Record<string, Rule> | undefined = isBasicKind(value.kind)
    ? shapes[value.kind]
    : undefined;

  let optional = FLAT_OPTIONAL[value.kind] ?? [];

  if (isPhasedKind(value.kind)) {
    const phases: PhaseRules = PHASED[value.kind];
    const phaseList = Object.keys(phases).join(", ");

    const phaseSummary = Object.entries(phases)
      .map(([phase, pf]) => {
        const opt = phaseOptional(value.kind, phase);

        return `${phase}(${Object.keys(pf)
          .map((k) => (opt.includes(k) ? `${k}?` : k))
          .join(",")})`;
      })
      .join(", ");

    const phaseShape = `an object with phase: ${phaseSummary}`;

    if (!isRecord(value.data)) {
      invalid("data", `an object; allowed for ${value.kind}: ${phaseShape}`);
    }

    const phase: unknown = value.data["phase"];

    if (typeof phase !== "string" || !Object.hasOwn(phases, phase)) {
      invalid(
        "data.phase",
        `one of ${phaseList}; allowed for ${value.kind}: ${phaseShape}`
      );
    }

    fields = { phase: choice(...Object.keys(phases)), ...phases[phase] };
    optional = phaseOptional(value.kind, phase);

    // The append builds these fields; only a stored record may hold them.
    if (stored && value.kind === "integrate" && phase === "verification") {
      fields = { ...fields, ...VERIFICATION_STORED };
      optional = [...optional, ...Object.keys(VERIFICATION_STORED)];
    }
  }

  if (!fields) {
    invalid("record.kind", "a supported ledger kind");
  }

  const shape = describe(fields, optional);

  try {
    object(value.data, fields, optional);

    if (
      (value.kind === "bind" || value.kind === "approval") &&
      !Object.hasOwn(value.data, "plan") &&
      !Object.hasOwn(value.data, "design")
    ) {
      invalid("data", "a spec and at least one plan or design");
    }

    if (value.kind === "integrate" && value.data["phase"] === "verification") {
      const { data } = value;
      const open: unknown = data["open"];
      // oxlint-disable-next-line typescript/no-base-to-string -- record data fields are schema-validated scalars; stringification renders their scalar text.
      const issueId = new RegExp(`^${String(data["cycle"])}:V[0-9]+$`, "u");

      if (
        !Array.isArray(open) ||
        open.some(
          (item: unknown) => typeof item !== "string" || !issueId.test(item)
        )
      ) {
        invalid("data.open", "issue IDs for the verification cycle");
      }

      // Appends run these two rules after the derived-outcome check in `ledger.ts`.
      if (stored) {
        assertVerificationClosure(data);
      }
    }

    if (value.kind === "integrate" && value.data["phase"] === "test-cleanup") {
      const removed: unknown = value.data["removed"];
      const trees: unknown = value.data["trees"];

      if (
        !Array.isArray(removed) ||
        !isRecord(trees) ||
        new Set<unknown>(removed).size !== removed.length ||
        Object.keys(trees).length !== removed.length ||
        removed.some(
          (id: unknown) => typeof id !== "string" || !Object.hasOwn(trees, id)
        )
      ) {
        invalid("data.trees", "one entry per removed criterion ID");
      }
    }

    if (value.kind === "ruling") {
      const subject: unknown = value.data["subject"];

      const review =
        typeof subject === "string" && subject.startsWith("review:");

      const acceptedReview = review && value.data["ruling"] === "accepted";

      const verification =
        typeof subject === "string" && subject.startsWith("verification:");

      if (verification && !VERIFICATION_SUBJECT.test(subject)) {
        invalid("data.subject", "verification:<cycle>:V<n>");
      }

      if (review || verification) {
        choice(
          "accepted",
          "rejected",
          "duplicate",
          "deferred"
        )(value.data["ruling"], "data.ruling");
      }

      if (typeof subject === "string" && subject.startsWith("step-back:")) {
        if (!/^step-back:[^:\s]+:[1-9]\d*$/u.test(subject)) {
          invalid("data.subject", "step-back:<review>:<round>");
        }

        choice(...STEP_BACK_OUTCOMES)(value.data["ruling"], "data.ruling");
      }

      for (const { prefix, form, grammar, outcome } of ORCHESTRATOR_RULINGS) {
        if (typeof subject === "string" && subject.startsWith(prefix)) {
          if (!form.test(subject)) {
            invalid("data.subject", grammar);
          }

          choice(outcome)(value.data["ruling"], "data.ruling");
        }
      }

      // The append stamps the tested tree on an inspection; no other ruling holds one.
      if (
        "tree" in value.data &&
        !(typeof subject === "string" && subject.startsWith("inspection:"))
      ) {
        invalid("data.tree", "absent unless an inspection ruling");
      }

      if (
        ("impact" in value.data || "trigger" in value.data) &&
        !(review && RATED_RULINGS.has(value.data["ruling"]))
      ) {
        invalid(
          "impact" in value.data ? "data.impact" : "data.trigger",
          "absent unless an accepted, rejected or deferred ruling names a review finding"
        );
      }

      if ("paths" in value.data && !acceptedReview) {
        invalid(
          "data.paths",
          "absent unless an accepted ruling names a review finding"
        );
      }

      // Stored rows of earlier versions lack `fix`; only append requires it.
      const { fix } = value.data;
      const given = typeof fix === "string" && fix.trim() !== "";
      let refused = given;

      if (acceptedReview) {
        refused = given
          ? !/^(?:proposed$|alternative: \S)/u.test(fix)
          : !stored;
      }

      if (refused) {
        invalid(
          "data.fix",
          "`proposed` or `alternative: <reason>` on an accepted ruling of a review finding; absent or empty on any other ruling"
        );
      }
    }

    if (value.kind === "focus") {
      choice("user", "orchestrator")(value.by, "record.by");
    }

    const level: unknown =
      value.kind === "level" ? value.data["level"] : undefined;

    const userOnly =
      ["approval", "confirm", "waiver", "manual-complete"].includes(
        value.kind
      ) ||
      level === "xhigh" ||
      level === "max";

    if (
      userOnly &&
      (value.by !== "user" ||
        value.quote?.trim() === undefined ||
        value.quote.trim() === "")
    ) {
      throw new ToolError(
        1,
        "user-only",
        "record requires by user and non-blank quote"
      );
    }

    if (
      value.kind === "escalation" &&
      value.data["state"] === "resolved" &&
      typeof value.data["id"] === "string" &&
      value.data["id"].startsWith("ceiling:")
    ) {
      const { id } = value.data;

      if (
        value.by !== "user" ||
        value.quote?.trim() === undefined ||
        value.quote.trim() === ""
      ) {
        throw new ToolError(
          1,
          "user-only",
          "ceiling resolution requires by user and non-blank quote"
        );
      }

      const options = [...CEILING_GRANTS, ...CEILING_CLOSINGS];

      // oxlint-disable-next-line typescript/no-base-to-string -- record data fields are schema-validated scalars; stringification renders their scalar text.
      const summary = String(value.data["summary"]);
      const option = options.find((name) => summary.startsWith(`${name}:`));

      if (option === undefined) {
        invalid(
          "data.summary",
          `one of ${options.map((name) => `${name}:`).join(", ")}`
        );
      }

      const review = id.slice("ceiling:".length, id.lastIndexOf(":"));

      if (!ceilingOptions(review).includes(option)) {
        invalid(
          "data.id",
          "a plan or design review id for a close or defer resolution"
        );
      }
    }

    if (
      value.kind === "escalation" &&
      typeof value.data["id"] === "string" &&
      value.data["id"].startsWith("coverage:")
    ) {
      if (
        value.by !== "user" ||
        value.quote?.trim() === undefined ||
        value.quote.trim() === ""
      ) {
        throw new ToolError(
          1,
          "user-only",
          "coverage decision requires by user and non-blank quote"
        );
      }

      if (!/^coverage:[^:\s]+:[^:\s]+$/u.test(value.data["id"])) {
        invalid("data.id", "coverage:<review>:<key>");
      }

      if (value.data["state"] !== "resolved") {
        invalid("data.state", "resolved");
      }

      if (!coverageDecision(value.data["summary"])) {
        invalid(
          "data.summary",
          "accept: <slot>[, <slot>]* with unique name[index] slots, or grant: <reason>"
        );
      }
    }
  } catch (error) {
    if (
      error instanceof ToolError &&
      error.reason === "invalid-record" &&
      error.message.startsWith("data") &&
      error.message !== `data is invalid; expected ${shape}`
    ) {
      const suffix = `; allowed for ${value.kind}: ${shape}`;
      const maxHead = 1024 - Buffer.byteLength(suffix, "utf-8");
      const head = maxHead > 0 ? clipBytes(error.message, maxHead) : "";
      throw new ToolError(1, "invalid-record", head + suffix);
    }

    throw error;
  }

  if (
    value.kind === "note" &&
    typeof value.key === "string" &&
    value.key.startsWith("repository-rerun:")
  ) {
    if (
      value.by !== "user" ||
      value.quote?.trim() === undefined ||
      value.quote.trim() === ""
    ) {
      throw new ToolError(
        1,
        "user-only",
        "repository rerun requires by user and non-blank quote"
      );
    }

    if (!/^repository-rerun:[^:\s]+:\d+:\d+$/u.test(value.key)) {
      invalid("record.key", "repository-rerun:<review>:<round>:<reportSeq>");
    }
  }

  if (
    value.kind === "note" &&
    typeof value.key === "string" &&
    value.key.startsWith("repository-changes:") &&
    !/^repository-changes:[^:\s]+:\d+:\d+$/u.test(value.key)
  ) {
    invalid("record.key", "repository-changes:<review>:<round>:<reportSeq>");
  }

  // An orchestrator or user append keys its attempt, so a relaunch after `blocked` is a new record, not a dedupe of the earlier launch; the tool-authored `seeded` append stays keyless.
  if (!stored && value.kind === "increment" && value.by !== "tool") {
    if (value.key === undefined) {
      throw new ToolError(1, "missing-key", "record.key is required");
    }

    const { id, phase } =
      /^increment:(?<id>I\d{2,}):(?<phase>seeded|launched|completed|blocked):[1-9]\d*$/u.exec(
        value.key
      )?.groups ?? {};

    // The id and phase must be the record's own, or the key takes another phase's dedupe slot.
    if (
      id === undefined ||
      !isRecord(value.data) ||
      id !== value.data["increment"] ||
      phase !== value.data["phase"]
    ) {
      invalid("record.key", "increment:<id>:<phase>:<attempt from 1>");
    }
  }

  if (
    !stored &&
    [
      "approval",
      "confirm",
      "level",
      "bind",
      "escalation",
      "edit",
      "ruling",
      "note",
      "focus",
    ].includes(value.kind) &&
    value.key === undefined
  ) {
    throw new ToolError(1, "missing-key", "record.key is required");
  }

  return value;
}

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
