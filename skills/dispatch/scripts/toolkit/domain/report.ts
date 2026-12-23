// The single delegate-report parse path for every source (spec §6.5 step 5).
// Parse failures are named so the wave can fall back; findings dedup with `dupOf`.

import type { JsonObject, JsonValue } from "../../lib/json.ts";
import { isNonBlank, isRecord } from "../../lib/json.ts";
import { documentIds, findingId } from "./ids.ts";
import { REQUIRED_RULES_BY_CONSUMER } from "./prompt.ts";
import { toPosixPath } from "./relative-path.ts";
import { sanitizeText } from "./sanitize.ts";
import { IMPACTS, TRIGGERS, severityOf } from "./severity.ts";
import type {
  DraftFinding,
  Finding,
  FindingOrigin,
  ReviewKind,
} from "./types.ts";

// SECTION: Kind contracts

const SECTION_LOCUS = /^§\s+\S.*$/u;

const CODE_LOCUS =
  /^(?!\/)(?![A-Za-z]:)(?!.*(?:^|\/)\.\.(?:\/|$))[^:\\\r\n]+:L[1-9]\d*$/u;

/** The two review tags that no quality-bar family carries. */
export const TAGS_WITHOUT_FAMILY = ["standards", "adjacent"] as const;

const reviewTags = (kind: ReviewKind): ReadonlySet<string> =>
  new Set([...REQUIRED_RULES_BY_CONSUMER[kind], ...TAGS_WITHOUT_FAMILY]);

export const REVIEW_TAGS_BY_KIND: Readonly<
  Record<ReviewKind, ReadonlySet<string>>
> = {
  code: reviewTags("code"),
  plan: reviewTags("plan"),
  design: reviewTags("design"),
};

const LOCUS: Readonly<Record<ReviewKind, RegExp>> = {
  code: CODE_LOCUS,
  plan: SECTION_LOCUS,
  design: SECTION_LOCUS,
};

const FINDING_FIELDS = [
  "defect",
  "impact",
  "locus",
  "proposedFix",
  "tag",
  "trigger",
];

const OPTIONAL_FIELDS = new Set(["origin"]);

const ORIGINS: readonly FindingOrigin[] = [
  "original",
  "fix-induced",
  "unknown",
];

export const isFindingOrigin = (value: unknown): value is FindingOrigin =>
  ORIGINS.some((origin) => origin === value);

const CONFIRMATION_DECISIONS = ["agree", "disagree"] as const;

export type ConfirmationDecision = (typeof CONFIRMATION_DECISIONS)[number];

const isConfirmationDecision = (
  value: JsonValue | undefined
): value is ConfirmationDecision =>
  CONFIRMATION_DECISIONS.some((decision) => decision === value);

const originRank = (origin: FindingOrigin | undefined) => {
  if (origin === "fix-induced") {
    return 2;
  }

  if (origin === "original") {
    return 1;
  }

  return 0;
};

/** `fix-induced` wins and a known value replaces `unknown`. */
const mergeOrigin = (
  a: FindingOrigin | undefined,
  b: FindingOrigin | undefined
) => (originRank(b) > originRank(a) ? b : a);

const ADJACENT_PREFIX = "adjacent:";

/** `adjacent:<family>` keeps the family as category and moves the adjacency into scope; a bare `adjacent` keeps both. */
const classifyTag = (kind: ReviewKind, tag: string) => {
  const family = tag.startsWith(ADJACENT_PREFIX)
    ? tag.slice(ADJACENT_PREFIX.length)
    : undefined;

  const name = family ?? tag;

  if (
    !REVIEW_TAGS_BY_KIND[kind].has(name) ||
    (family !== undefined && name === "adjacent")
  ) {
    return { known: false, category: "uncategorized", scope: "in" } as const;
  }

  return {
    known: true,
    // `spec` shares the intent gate.
    category: name === "spec" ? "intent" : name,
    scope: family !== undefined || tag === "adjacent" ? "adjacent" : "in",
  } as const;
};

const originOf = (round: number, candidate: FindingOrigin | undefined) => {
  if (round === 1) {
    return "original";
  }

  if (candidate === "original" || candidate === "fix-induced") {
    return candidate;
  }

  return "unknown";
};

const REFUSAL =
  /\b(?:I(?:'m| am) (?:unable|not able) to (?:help|assist|comply|review)|I (?:can(?:no|')t|won't|will not) (?:help|assist|comply|do that|review)|I must decline|against my (?:guidelines|policies))\b/iu;

/** Rewrites only the line prefix; ranges and columns keep their extent and fail the locus check. */
const normalizeLocus = (kind: ReviewKind, locus: string) => {
  const trimmed = locus.trim();

  if (kind === "code") {
    return trimmed
      .replace(/^(?<cap1>[^:#]+)#L(?<cap2>[1-9]\d*)$/u, "$1:L$2")
      .replace(/^(?<cap1>[^:#]+):(?<cap2>[1-9]\d*)$/u, "$1:L$2");
  }

  return trimmed.replace(/^§(?=\S)/u, "§ ");
};

const UNRESOLVED_LOCUS = "unresolved-locus: ";
const UNRESOLVED_LOCUS_BYTES = 120;

export const isUnresolvedLocus = (locus: string) =>
  locus.startsWith(UNRESOLVED_LOCUS);

/** The locus text the reviewer reported, without the mark of an unresolved one. */
export const stripUnresolved = (locus: string) =>
  isUnresolvedLocus(locus) ? locus.slice(UNRESOLVED_LOCUS.length) : locus;

/** The file and line of a code locus `<file>:L<n>`; null for a section locus or an unresolved one. */
export const parseCodeLocus = (locus: string) => {
  const { file, line } =
    /^(?<file>.+):L(?<line>\d+)$/u.exec(locus.trim())?.groups ?? {};

  return file === undefined || isUnresolvedLocus(locus)
    ? null
    : { file, line: Number(line) };
};

/** Its 120-byte bound keeps the marked text visible inside a 200-byte summary item. */
const unresolvedLocus = (reported: unknown) => {
  const text =
    (typeof reported === "string" && sanitizeText(reported)) || "(none)";

  if (Buffer.byteLength(text, "utf-8") <= UNRESOLVED_LOCUS_BYTES) {
    return `${UNRESOLVED_LOCUS}${text}`;
  }

  // NOTE: a byte cut can end inside a character, which decodes to one trailing U+FFFD.
  return `${UNRESOLVED_LOCUS}${Buffer.from(text, "utf-8")
    .subarray(0, UNRESOLVED_LOCUS_BYTES - 3)
    .toString("utf-8")
    .replace(/\uFFFD$/u, "")}…`;
};

// SECTION: JSON extraction

const parses = (text: string) => {
  try {
    JSON.parse(text);

    return true;
  } catch {
    return false;
  }
};

const MAX_CANDIDATES = 1024;
const FENCE = "```";

/** Index just past the last character before i that is not whitespace. */
const endOfPrior = (text: string, i: number) => {
  let index = i;

  while (index > 0 && /\s/u.test(text.charAt(index - 1))) {
    index -= 1;
  }

  return index;
};

/** A line-start or json-tagged opener; a raw newline cannot occur in a JSON string, so embedded fences never qualify. */
const fencedBody = (text: string) => {
  const close = text.length - FENCE.length;

  for (
    let open = text.lastIndexOf(FENCE, close - 1);
    open >= 0;
    open = open === 0 ? -1 : text.lastIndexOf(FENCE, open - 1)
  ) {
    const body = text.slice(open + FENCE.length, close);
    let lineStart = open;

    while (
      lineStart > 0 &&
      (text[lineStart - 1] === " " || text[lineStart - 1] === "\t")
    ) {
      lineStart -= 1;
    }

    const tagged = /^json[ \t]*\r?\n/iu.test(body);

    if (tagged || lineStart === 0 || text[lineStart - 1] === "\n") {
      return (tagged ? body.slice(4) : body).trim();
    }
  }

  return null;
};

/** A prior line that opens an object key, is a bare key with a JSON value, is a value and comma, or is only container punctuation means this object is nested in a cut-off report. */
const continuesContainer = (text: string, lineStart: number) => {
  const end = endOfPrior(text, lineStart);
  const line = text.slice(text.lastIndexOf("\n", end - 1) + 1, end).trim();

  if (parses(line)) {
    return false;
  }

  if (line.endsWith(",") && parses(line.slice(0, -1))) {
    return true;
  }

  return (
    /^[{[,][{[,\s]*"[^"]*"\s*:/u.test(line) ||
    /^"[^"]*"\s*:\s*(?:$|[{["]|(?:-?\d[\d.eE+-]*|true|false|null)\s*,?$)/u.test(
      line
    ) ||
    /^(?:[{[]|[}\]]\s*,)$/u.test(line)
  );
};

/**
 * The report must end the reply: the whole text, a closing fenced block, or a line-start object running to the end.
 * Position decides, not content, so quoted examples and earlier JSON never compete; anything else fails closed.
 */
const extractJsonText = (raw: string) => {
  const text = raw.trim();

  if (parses(text)) {
    return text;
  }

  if (text.endsWith(FENCE)) {
    return fencedBody(text) ?? text;
  }

  if (!text.endsWith("}")) {
    return text;
  }

  let tried = 0;

  for (
    let brace = text.lastIndexOf("{");
    brace >= 0 && tried < MAX_CANDIDATES;
    brace = brace === 0 ? -1 : text.lastIndexOf("{", brace - 1)
  ) {
    let lineStart = brace;

    while (
      lineStart > 0 &&
      (text[lineStart - 1] === " " || text[lineStart - 1] === "\t")
    ) {
      lineStart -= 1;
    }

    if (lineStart > 0 && text[lineStart - 1] !== "\n") {
      continue;
    }

    if (continuesContainer(text, lineStart)) {
      continue;
    }

    tried += 1;
    const candidate = text.slice(brace);

    if (parses(candidate)) {
      return candidate;
    }
  }

  return text;
};

// SECTION: Parse

type ReportFailureKind =
  | "empty-output"
  | "refusal"
  | "blocked"
  | "uncovered-scope";

interface ReportFailure {
  kind: ReportFailureKind;
  detail: string;
}

type ReportResult =
  | {
      ok: true;
      status: "CLEAN" | "FINDINGS";
      findings: DraftFinding[];
      /** Drafts merged into `findings` as verbatim repeats; absent when none. */
      repeats?: DraftFinding[];
      confirmations?: Confirmation[];
      warnings?: string[];
    }
  | { ok: false; failure: ReportFailure };

interface Confirmation {
  requestId: string;
  decision: ConfirmationDecision;
  rationale: string;
}

/** A stored request and the finding-ID alias reviewers see in the prompt and reply with. */
export interface ExpectedRequest {
  requestId: string;
  alias: string;
}

/**
 * Reviewers see and reply with the finding ID: the stored hash is a 64-hex string they mistype.
 * Two requests for one finding (different ruling seqs) cannot share it, so each takes `<finding>@<rulingSeq>`.
 */
export const requestAliases = (
  requests: readonly {
    requestId: string;
    finding: string;
    rulingSeq: number;
  }[]
): ExpectedRequest[] =>
  requests.map(({ requestId, finding, rulingSeq }) => ({
    requestId,
    alias: requests.some(
      (other) => other.finding === finding && other.requestId !== requestId
    )
      ? `${finding}@${rulingSeq}`
      : finding,
  }));

/** The confirmation requests that one reviewer slot answers. */
export const slotRequests = <
  Request extends { sourceSlots: readonly string[] },
>(
  requests: readonly Request[] | undefined,
  slot: string
) => (requests ?? []).filter((request) => request.sourceSlots.includes(slot));

interface ReportInput {
  kind: ReviewKind;
  source: string;
  text: string;
  expectedRequests?: readonly ExpectedRequest[];
}

const fail = (kind: ReportFailureKind, detail: string): ReportResult => ({
  ok: false,
  failure: { kind, detail },
});

const parseJson = (
  text: string
): { ok: true; value: unknown } | { ok: false } => {
  try {
    // SAFETY: JSON.parse returns any; narrowing to unknown forces downstream validation via isRecord.
    return { ok: true, value: JSON.parse(extractJsonText(text)) as unknown };
  } catch {
    return { ok: false };
  }
};

type ParseResult<T> = { ok: true; value: T } | { ok: false; detail: string };

const CONFIRMATION_FAILURE =
  "confirmation needs a unique requestId, explicit decision and rationale";

const KEY_CLIP = 80;

const aliasList = (requests: readonly ExpectedRequest[]) =>
  requests.map(({ alias }) => alias).join(", ");

// NOTE: reply keys are delegate text, so the retry detail clips and sanitises the unmatched ones.
const assignedFailure = (
  expected: readonly ExpectedRequest[],
  unmatched: readonly string[],
  missing: readonly ExpectedRequest[]
): ParseResult<never> => ({
  ok: false,
  detail: [
    "each assigned confirmation request requires exactly one explicit reply",
    `expected IDs: ${aliasList(expected)}`,
    ...(unmatched.length
      ? [
          `unmatched IDs: ${unmatched
            .map((key) => JSON.stringify(sanitizeText(key).slice(0, KEY_CLIP)))
            .join(", ")}`,
        ]
      : []),
    ...(missing.length ? [`missing IDs: ${aliasList(missing)}`] : []),
  ].join("; "),
});

const parseConfirmationItem = (item: JsonValue): ParseResult<Confirmation> => {
  if (
    item === null ||
    typeof item !== "object" ||
    Array.isArray(item) ||
    Object.keys(item).toSorted().join("\0") !== "decision\0rationale\0requestId"
  ) {
    return {
      ok: false,
      detail:
        "confirmation fields must be exactly requestId, decision, rationale",
    };
  }

  const { requestId, decision, rationale } = item;

  if (
    !isNonBlank(requestId) ||
    !isConfirmationDecision(decision) ||
    !isNonBlank(rationale)
  ) {
    return { ok: false, detail: CONFIRMATION_FAILURE };
  }

  const safe = sanitizeText(rationale);

  return safe
    ? { ok: true, value: { requestId, decision, rationale: safe } }
    : { ok: false, detail: CONFIRMATION_FAILURE };
};

/** A reply key is the finding-ID alias or the stored hash; the result carries the stored hash. */
const parseConfirmations = (
  raw: JsonValue | undefined,
  expected: readonly ExpectedRequest[] | undefined
): ParseResult<Confirmation[]> => {
  if (raw === undefined) {
    if (expected !== undefined && expected.length !== 0) {
      return assignedFailure(expected, [], expected);
    }

    return { ok: true, value: [] };
  }

  if (!Array.isArray(raw)) {
    return { ok: false, detail: "confirmations must be an array" };
  }

  const confirmations: Confirmation[] = [];
  const unmatched: string[] = [];

  for (const item of raw) {
    const parsed = parseConfirmationItem(item);

    if (!parsed.ok) {
      return parsed;
    }

    const { requestId: key } = parsed.value;

    const match = expected?.find(
      (request) => request.alias === key || request.requestId === key
    );

    if (expected !== undefined && match === undefined) {
      unmatched.push(key);
      continue;
    }

    const requestId = match?.requestId ?? key;

    if (confirmations.some((reply) => reply.requestId === requestId)) {
      return { ok: false, detail: CONFIRMATION_FAILURE };
    }

    confirmations.push({ ...parsed.value, requestId });
  }

  const missing = (expected ?? []).filter(
    (request) =>
      !confirmations.some((reply) => reply.requestId === request.requestId)
  );

  if (expected !== undefined && (unmatched.length || missing.length)) {
    return assignedFailure(expected, unmatched, missing);
  }

  return { ok: true, value: confirmations };
};

/** Keys outside the finding fields; `severity` is retired and fails the reply instead of folding. */
const unknownKeys = (item: JsonObject) =>
  Object.keys(item).filter(
    (field) =>
      !FINDING_FIELDS.includes(field) &&
      !OPTIONAL_FIELDS.has(field) &&
      field !== "severity"
  );

const findingFieldsFailure = (item: JsonObject, index: number) => {
  const missing = FINDING_FIELDS.filter((field) => !Object.hasOwn(item, field));
  const retired = Object.hasOwn(item, "severity");

  if (!missing.length && !retired) {
    return null;
  }

  return `finding ${index} fields must be exactly: impact, trigger, locus, tag, defect, proposedFix, plus optional origin${missing.length ? `; missing: ${missing.join(", ")}` : ""}${retired ? "; unsupported: severity" : ""}`;
};

const sanitizedTexts = (
  defect: JsonValue | undefined,
  proposedFix: JsonValue | undefined
): ParseResult<{ defect: string; proposedFix: string }> => {
  if (!isNonBlank(defect) || !isNonBlank(proposedFix)) {
    return {
      ok: false,
      detail: "needs a defect and a proposedFix",
    };
  }

  const safeDefect = sanitizeText(defect);
  const safeFix = sanitizeText(proposedFix);

  if (!safeDefect || !safeFix) {
    return {
      ok: false,
      detail: "needs a defect and a proposedFix after sanitization",
    };
  }

  return {
    ok: true,
    value: { defect: safeDefect, proposedFix: safeFix },
  };
};

interface ParsedFinding {
  draft: DraftFinding;
  dedupKey: string;
  folded: number;
}

const parseFinding = (
  item: JsonValue | undefined,
  index: number,
  kind: ReviewKind,
  source: string,
  pattern: RegExp
): ParseResult<ParsedFinding> => {
  if (!isRecord(item)) {
    return {
      ok: false,
      detail: `finding ${index} must be a JSON object`,
    };
  }

  const fieldsFailure = findingFieldsFailure(item, index);

  if (fieldsFailure !== null) {
    return { ok: false, detail: fieldsFailure };
  }

  const impact = IMPACTS.find((candidate) => candidate === item["impact"]);

  if (impact === undefined) {
    return {
      ok: false,
      detail: `finding ${index} impact must be one of ${IMPACTS.join(", ")}`,
    };
  }

  const trigger = TRIGGERS.find((candidate) => candidate === item["trigger"]);

  if (trigger === undefined) {
    return {
      ok: false,
      detail: `finding ${index} trigger must be one of ${TRIGGERS.join(", ")}`,
    };
  }

  const { locus, tag, defect, proposedFix } = item;

  // NOTE: key names are delegate text, so only the values' text joins `defect` and the keys are counted.
  const extras = unknownKeys(item);

  const extraTexts = extras
    .map((key) => item[key])
    .filter((value): value is string => isNonBlank(value));

  if (!isNonBlank(tag)) {
    return { ok: false, detail: `finding ${index} needs a nonempty tag` };
  }

  const normalizedTag = tag.trim();
  const { known, category, scope } = classifyTag(kind, normalizedTag);

  const texts = sanitizedTexts(
    isNonBlank(defect) ? [defect, ...extraTexts].join("\n") : defect,
    proposedFix
  );

  if (!texts.ok) {
    return { ok: false, detail: `finding ${index} ${texts.detail}` };
  }

  const { defect: safeDefect, proposedFix: safeFix } = texts.value;

  const normalizedLocus = isNonBlank(locus) ? normalizeLocus(kind, locus) : "";
  const resolved = pattern.test(normalizedLocus);

  // Markup-inert by construction; the raw spelling stays only in the platform log.
  const originalTag = known
    ? undefined
    : normalizedTag.replaceAll(/[^A-Za-z0-9_.-]/gu, "_").slice(0, 80);

  const origin = isFindingOrigin(item["origin"]) ? item["origin"] : undefined;

  const draft: DraftFinding = {
    impact,
    trigger,
    severity: severityOf(impact, trigger),
    category,
    locus: resolved ? normalizedLocus : unresolvedLocus(locus),
    defect: safeDefect,
    proposedFix: safeFix,
    sources: [source],
    scope,
    ...(!(originalTag === undefined) && { originalTag }),
    ...(known && normalizedTag !== category && { sourceTag: normalizedTag }),
    ...(origin !== undefined && { origin }),
  };

  // Raw tag and unresolved locus, not their lossy sanitized forms, so distinct values never collide.
  const dedupKey = JSON.stringify([
    draft.severity,
    resolved ? normalizedLocus : locus,
    draft.category,
    draft.scope,
    draft.defect,
    known ? null : normalizedTag,
  ]);

  return { ok: true, value: { draft, dedupKey, folded: extras.length } };
};

/** Adds each fix that differs from the survivor's fix, in source order and without repeats; the field stays absent when none. */
const addAlternateFixes = (
  survivor: Pick<Finding, "proposedFix" | "alternateFixes">,
  fixes: readonly string[]
) => {
  const alternates = new Set([
    ...(survivor.alternateFixes ?? []),
    ...fixes.filter((fix) => fix !== survivor.proposedFix),
  ]);

  if (alternates.size > 0) {
    survivor.alternateFixes = [...alternates];
  }
};

/** The reviewer's own tag: `originalTag` for an unknown tag, else the known family before `spec` folds into `intent`; the `adjacent:` prefix belongs to scope, not to the tag. */
const tagOf = (
  finding: Pick<DraftFinding, "originalTag" | "sourceTag" | "category">
) =>
  finding.originalTag ??
  finding.sourceTag?.replace(ADJACENT_PREFIX, "") ??
  finding.category;

/** Adds each tag that differs from the survivor's own tag, in source order and without repeats; the field stays absent when none. */
const addAlternateTags = (
  survivor: Pick<
    DraftFinding,
    "originalTag" | "sourceTag" | "category" | "alternateTags"
  >,
  tags: readonly string[]
) => {
  const own = tagOf(survivor);

  const alternates = new Set([
    ...(survivor.alternateTags ?? []),
    ...tags.filter((tag) => tag !== own),
  ]);

  if (alternates.size > 0) {
    survivor.alternateTags = [...alternates];
  }
};

const blockedDetail = (value: JsonObject) => {
  if (value["status"] !== "BLOCKED") {
    return null;
  }

  const { reason } = value;

  return isNonBlank(reason) ? reason.trim() : null;
};

const reportFieldsFailure = (value: JsonObject) => {
  const fields = Object.keys(value).toSorted().join("\0");

  return fields !== "findings\0status" &&
    fields !== "confirmations\0findings\0status"
    ? "report fields must be status, findings and optional confirmations"
    : null;
};

const isReportStatus = (
  value: JsonValue | undefined
): value is "CLEAN" | "FINDINGS" => value === "CLEAN" || value === "FINDINGS";

const statusAndItems = (value: JsonObject) => {
  const { status } = value;
  const items = value["findings"];

  if (!isReportStatus(status) || !Array.isArray(items)) {
    return null;
  }

  return { status, items };
};

const consistencyFailure = (
  status: "CLEAN" | "FINDINGS",
  findings: readonly unknown[]
) => {
  if (status === "CLEAN" && findings.length > 0) {
    return "CLEAN requires an empty findings array";
  }

  if (status === "FINDINGS" && findings.length === 0) {
    return "FINDINGS requires at least one finding";
  }

  return null;
};

/**
 * Parses one delegate report. Failures: empty output; refusal; blocked (a `BLOCKED` report with a reason);
 * uncovered scope (no structured `{status, findings}` review of the requested scope). A nonempty
 * tag outside the shared vocabulary is recovered, not a failure: the finding becomes `uncategorized` with a
 * sanitized `originalTag`. A locus outside the kind's grammar is also recovered: the finding keeps it marked with `UNRESOLVED_LOCUS`. A finding key outside the finding fields is recovered too: its string values join `defect`, the key drops, and the result warns with the count; the retired `severity` field or a missing field fails.
 */
export const parseReport = (input: ReportInput): ReportResult => {
  const { kind, source } = input;
  const text = input.text.trim();

  if (!text) {
    return fail("empty-output", "the delegate returned no text");
  }

  const parsed = parseJson(text);

  if (!parsed.ok) {
    return REFUSAL.test(text)
      ? fail("refusal", sanitizeText(text).slice(0, 200))
      : fail("uncovered-scope", "no JSON report object found");
  }

  const { value } = parsed;

  if (!isRecord(value)) {
    return fail("uncovered-scope", "report must be a JSON object");
  }

  // A capability blocker is a report, not a malformed review: keep the reviewer's own reason.
  const blocked = blockedDetail(value);

  if (blocked !== null) {
    return fail("blocked", blocked);
  }

  const fieldsFailure = reportFieldsFailure(value);

  if (fieldsFailure !== null) {
    return fail("uncovered-scope", fieldsFailure);
  }

  const parsedConfirmations = parseConfirmations(
    Object.hasOwn(value, "confirmations") ? value["confirmations"] : undefined,
    input.expectedRequests
  );

  if (!parsedConfirmations.ok) {
    return fail("uncovered-scope", parsedConfirmations.detail);
  }

  const confirmations = parsedConfirmations.value;

  const shape = statusAndItems(value);

  if (shape === null) {
    return fail(
      "uncovered-scope",
      "report must carry status CLEAN|FINDINGS and a findings array"
    );
  }

  const { status, items } = shape;
  const findings: DraftFinding[] = [];
  const repeats: DraftFinding[] = [];
  const seen = new Map<string, DraftFinding>();
  const pattern = LOCUS[kind];
  let folded = 0;

  for (const [index, item] of items.entries()) {
    const parsedFinding = parseFinding(item, index, kind, source, pattern);

    if (!parsedFinding.ok) {
      return fail("uncovered-scope", parsedFinding.detail);
    }

    const { draft, dedupKey } = parsedFinding.value;
    folded += parsedFinding.value.folded;
    const kept = seen.get(dedupKey);

    if (kept) {
      const merged = mergeOrigin(kept.origin, draft.origin);

      if (merged) {
        kept.origin = merged;
      }

      addAlternateFixes(kept, [draft.proposedFix]);
      addAlternateTags(kept, [tagOf(draft)]);
      repeats.push(draft);

      continue;
    }

    seen.set(dedupKey, draft);
    findings.push(draft);
  }

  const inconsistent = consistencyFailure(status, findings);

  if (inconsistent !== null) {
    return fail("uncovered-scope", inconsistent);
  }

  return {
    ok: true,
    status,
    findings,
    ...(repeats.length > 0 && { repeats }),
    ...(Object.hasOwn(value, "confirmations") && { confirmations }),
    ...(folded > 0 && {
      warnings: [
        `${folded} unknown finding key${folded === 1 ? "" : "s"} dropped; any string value joined its finding's defect`,
      ],
    }),
  };
};

// SECTION: Matching

const MATCH_LINE_WINDOW = 5;
const MERGE_LINE_WINDOW = 15;
const MATCH_JACCARD = 0.3;

// NOTE: reviewers split one defect across neighbouring tags; every other category, `intent` and `uncategorized` included, is its own group.
const CATEGORY_GROUPS: readonly (readonly string[])[] = [
  ["correctness", "reliability", "compatibility"],
  ["maintainability", "standards", "operability"],
  ["architecture", "decomposition"],
];

const STOPWORDS: ReadonlySet<string> = new Set([
  "the",
  "and",
  "for",
  "are",
  "but",
  "not",
  "you",
  "all",
  "any",
  "can",
  "has",
  "had",
  "its",
  "was",
  "were",
  "will",
  "with",
  "this",
  "that",
  "from",
  "into",
  "when",
  "then",
  "than",
  "them",
  "they",
  "which",
  "while",
  "where",
  "there",
  "their",
  "these",
  "those",
  "should",
  "would",
  "could",
  "must",
  "does",
  "did",
  "have",
  "been",
  "being",
  "also",
  "only",
  "each",
  "other",
  "such",
  "what",
  "who",
  "how",
  "why",
  "our",
  "out",
  "use",
  "uses",
  "used",
]);

const tokens = (text: string) =>
  new Set(
    text
      .toLowerCase()
      .split(/[^a-z0-9]+/u)
      .filter((token) => token.length >= 3 && !STOPWORDS.has(token))
  );

/** Token Jaccard; two empty sets score 0 so location and category alone never match. */
const similarity = (a: string, b: string) => {
  const left = tokens(a);
  const right = tokens(b);

  if (!left.size || !right.size) {
    return 0;
  }

  let shared = 0;

  for (const token of left) {
    if (right.has(token)) {
      shared += 1;
    }
  }

  return shared / (left.size + right.size - shared);
};

interface MatchKey {
  locus: string;
  category: string;
  text: string;
  alternateTags?: readonly string[] | undefined;
}

/** Defect identity for merges and recurrence; proposed fixes never decide it. */
export const identityKey = (
  finding: Pick<Finding, "locus" | "category" | "defect" | "alternateTags">
) => ({
  locus: finding.locus,
  category: finding.category,
  text: finding.defect,
  alternateTags: finding.alternateTags,
});

/** A section locus names its plan task, design increment or AD by ID; the title and separator never decide identity. */
const sectionKey = (locus: string) => {
  const heading = locus.trim().replace(/^§\s+(?:Task\s+)?/iu, "");
  const [first] = documentIds(heading);

  return first?.index === 0 ? first.key : locus.trim().toLowerCase();
};

/** Code loci: same path within ±`window` lines; section loci: same heading; unresolved loci: never. */
const sameLocation = (a: string, b: string, window: number) => {
  if (isUnresolvedLocus(a) || isUnresolvedLocus(b)) {
    return false;
  }

  const left = parseCodeLocus(a);
  const right = parseCodeLocus(b);

  if (left && right) {
    return (
      toPosixPath(left.file) === toPosixPath(right.file) &&
      Math.abs(left.line - right.line) <= window
    );
  }

  if (left || right) {
    return false;
  }

  return sectionKey(a) === sectionKey(b);
};

/** Recurrence: location + category with loose text similarity (spec §7.5); a category merged into either side's `alternateTags` also matches. */
export const matchFinding = (a: MatchKey, b: MatchKey) =>
  (a.category === b.category ||
    a.alternateTags?.includes(b.category) === true ||
    b.alternateTags?.includes(a.category) === true) &&
  sameLocation(a.locus, b.locus, MATCH_LINE_WINDOW) &&
  similarity(a.text, b.text) >= MATCH_JACCARD;

/** Within one round: neighbouring categories of one group, a wider line window, the same text bar. */
const matchCrossReviewer = (a: MatchKey, b: MatchKey) =>
  (a.category === b.category ||
    CATEGORY_GROUPS.some(
      (group) => group.includes(a.category) && group.includes(b.category)
    )) &&
  sameLocation(a.locus, b.locus, MERGE_LINE_WINDOW) &&
  similarity(a.text, b.text) >= MATCH_JACCARD;

// SECTION: Collect and dedup

/**
 * Assigns round ids in report order and dedups across sources: a duplicate keeps its own id with `dupOf`
 * naming the first, and the first cites every source, alternate fix and alternate tag that reported it.
 */
export const collectFindings = (
  round: number,
  drafts: readonly DraftFinding[]
) => {
  const out: Finding[] = [];

  for (const [index, draft] of drafts.entries()) {
    const id = findingId(round, index + 1);
    const key = identityKey(draft);

    // Round 1 has no earlier fix; later rounds keep a reviewer's known value and mark every other reply `unknown`.
    const origin: FindingOrigin = originOf(round, draft.origin);

    const first = out.find(
      (prior) =>
        prior.dupOf === undefined && matchCrossReviewer(identityKey(prior), key)
    );

    if (first) {
      first.sources = [...new Set([...first.sources, ...draft.sources])];
      first.origin = mergeOrigin(first.origin, origin) ?? "unknown";

      // An in-scope report anywhere keeps the finding in scope.
      if (draft.scope === "in") {
        first.scope = "in";
      }

      addAlternateFixes(first, [
        draft.proposedFix,
        ...(draft.alternateFixes ?? []),
      ]);
      addAlternateTags(first, [tagOf(draft), ...(draft.alternateTags ?? [])]);
      out.push({ ...draft, id, origin, dupOf: first.id });
    } else {
      out.push({ ...draft, id, origin });
    }
  }

  return out;
};
