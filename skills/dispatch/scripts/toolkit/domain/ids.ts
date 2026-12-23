// One home for every identifier grammar: plan, design and spec IDs, review finding IDs, and the ledger subject and key prefixes. Each writer, parser and validator reads the grammar here, so they cannot drift apart.

import path from "node:path";

import { sha256 } from "../../lib/hash.ts";
import { ToolError } from "../../lib/tool-error.ts";

// SECTION: document IDs
export const CRITERION_ID_SOURCE = "SC[1-9][0-9]*";
export const TASK_ID_SOURCE = "T[1-9][0-9]*";

/** `incrementId` numbers increments `I01`, `I02`, …, `I100`: at least two digits. */
export const INCREMENT_ID_SOURCE = "I[0-9]{2,}";
export const REQ_ID_SOURCE = "REQ-[1-9][0-9]*";
export const DEC_ID_SOURCE = "DEC-[1-9][0-9]*";

/** A reviewer finding `R<round>-F<nnn>`, as `findingId` writes it. */
export const FINDING_ID_SOURCE = "R[0-9]+-F[0-9]{3,}";

const whole = (source: string) => {
  const form = new RegExp(`^(?:${source})$`, "u");

  return (value: unknown): value is string =>
    typeof value === "string" && form.test(value);
};

/** A roster slot label `<platform>[<n>]`, which names the slot's saved files. */
export const SLOT_LABEL_SOURCE = String.raw`[A-Za-z0-9_-]+\[\d+\]`;

export const isSlotLabel = whole(SLOT_LABEL_SOURCE);

export const isCriterionId = whole(CRITERION_ID_SOURCE);
export const isTaskId = whole(TASK_ID_SOURCE);
export const isIncrementId = whole(INCREMENT_ID_SOURCE);
export const isRequirementId = whole(REQ_ID_SOURCE);

const wholeWords = (source: string) => {
  const token = new RegExp(String.raw`(?<![\w-])(?:${source})\b`, "gu");

  return (text: string): readonly string[] => text.match(token) ?? [];
};

/** The REQ IDs that `text` names as whole words: `XREQ-1`, `PRE-REQ-1`, `REQ-1a` and `req-1` name none. */
export const requirementRefs = wholeWords(REQ_ID_SOURCE);

/** The REQ and DEC IDs that `text` names as whole words. */
export const specRefs = wholeWords(`${REQ_ID_SOURCE}|${DEC_ID_SOURCE}`);

export const criterionHeading = (text: string) => {
  const match = /^\[(?<cap1>[^\]]+)\]\s+/u.exec(text);

  return match && isCriterionId(match[1])
    ? { id: match[1], title: text.slice(match[0].length).trim() }
    : null;
};

export const incrementId = (ordinal: number) =>
  `I${String(ordinal).padStart(2, "0")}`;

export const findingId = (round: number, ordinal: number) =>
  `R${round}-F${String(ordinal).padStart(3, "0")}`;

export const findingRound = (id: string) =>
  Number(id.slice(1, id.indexOf("-")));

const DOCUMENT_ID = /\b(?<prefix>AD-|[TI])0*(?<number>\d+)\b/giu;

/** The plan task, design increment and architecture decision IDs in `text`, in order; `key` drops the case and zero padding, which never decide identity. */
export const documentIds = (text: string) =>
  [...text.matchAll(DOCUMENT_ID)].map((match) => ({
    index: match.index,
    text: match[0].toUpperCase(),
    key: `${match.groups?.["prefix"]?.toUpperCase()}${match.groups?.["number"]}`,
  }));

const INCREMENT_REF = new RegExp(
  String.raw`\b(?<from>${INCREMENT_ID_SOURCE})(?:\s*[–—-]\s*(?<to>${INCREMENT_ID_SOURCE}))?\b`,
  "gu"
);

/** Whether `refs` names `id` as a single increment (`I01`) or inside a range (`I01`–`I04`); backticks are ignored. */
export const namesIncrement = (refs: string, id: string) => {
  const target = Number(id.slice(1));

  for (const { groups } of refs.replaceAll("`", "").matchAll(INCREMENT_REF)) {
    const from = Number(groups?.["from"]?.slice(1));
    const to = Number((groups?.["to"] ?? groups?.["from"])?.slice(1));

    if (from <= target && target <= to) {
      return true;
    }
  }

  return false;
};

// SECTION: ledger subjects and keys

/** A subject or key grammar: `has` classifies a value by its prefix, `parse` reads its named parts or returns null, and `grammar` names the form in refusals. */
const prefixed = (prefix: string, grammar: string, rest: string) => {
  const form = new RegExp(`^${prefix}${rest}$`, "u");

  return {
    prefix,
    grammar,
    has: (value: unknown): value is string =>
      typeof value === "string" && value.startsWith(prefix),
    parse: (value: unknown): Readonly<Record<string, string>> | null => {
      const match = typeof value === "string" ? form.exec(value) : null;

      return match ? { ...match.groups } : null;
    },
  };
};

// SECTION: review IDs
export const INTEGRATION_REVIEW = "code-integration";

/** `<kind>-<slug>`: a code review keeps its target, a plan or design review the artifact basename; a Git series adds a digest. */
export const reviewId = (
  kind: string,
  artifact: string,
  gitSeries?: string
) => {
  let slug = (
    kind === "code" ? artifact : path.basename(artifact, ".md")
  ).replaceAll(/[^A-Za-z0-9_.-]/gu, "-");

  if (gitSeries !== undefined) {
    slug += `-${sha256(artifact + gitSeries)}`;
  }

  if (!slug || slug === "." || slug === "..") {
    throw new ToolError(1, "invalid-input", "Invalid review target");
  }

  return `${kind}-${slug}`;
};

/** The Git series of a worktree review: its rounds count per HEAD, so a commit starts a new series instead of inheriting the cap of an older change. */
export const worktreeSeries = (head: string) => `@${head}`;

export const REVIEW_KINDS = ["code", "plan", "design"] as const;

/** The stage and phase name of a review of `kind` in usage and diagnostics. */
export const reviewStageOf = <K extends (typeof REVIEW_KINDS)[number]>(
  kind: K
): `${K} review` => `${kind} review`;

/** The configuration phase that staffs a review. */
export const reviewPhase = (kind: (typeof REVIEW_KINDS)[number]) =>
  kind === "code" ? "code-review" : "plan-review";

/** The kind a review ID starts with; undefined for any other text. */
export const reviewKindOf = (review: string) =>
  REVIEW_KINDS.find((kind) => review.startsWith(`${kind}-`));

/** A plan or design kind, whose review target is a document artifact. */
export const isArtifactReviewKind = (
  kind: unknown
): kind is "plan" | "design" => kind === "plan" || kind === "design";

export const isArtifactReview = (review: string) =>
  isArtifactReviewKind(reviewKindOf(review));

const POSITIVE = "[1-9][0-9]*";
const PART = "[^:\\s]+";
const GIT_OBJECT_ID = "[a-f0-9]{40}|[a-f0-9]{64}";

export const isGitObjectId = whole(GIT_OBJECT_ID);

/** The subject of a ruling on a review finding. The review charset excludes path separators, so a parsed review names a directory inside the session reviews. */
export const REVIEW_SUBJECT = prefixed(
  "review:",
  "review:<review>:R<n>-F<nnn>",
  `(?<review>[A-Za-z0-9][A-Za-z0-9._-]*):(?<finding>${FINDING_ID_SOURCE})`
);

export const reviewSubject = (review: string, finding: string) =>
  `${REVIEW_SUBJECT.prefix}${review}:${finding}`;

export const reviewSubjectPrefix = (review: string) =>
  `${REVIEW_SUBJECT.prefix}${review}:`;

export const parseReviewSubject = (subject: unknown) => {
  const { review, finding } = REVIEW_SUBJECT.parse(subject) ?? {};

  return review === undefined || finding === undefined
    ? null
    : {
        review,
        finding,
        round: findingRound(finding),
      };
};

export const STEP_BACK_SUBJECT = prefixed(
  "step-back:",
  "step-back:<review>:<round>",
  `(?<review>${PART}):(?<round>${POSITIVE})`
);

export const stepBackSubject = (review: string, round: number | string) =>
  `${STEP_BACK_SUBJECT.prefix}${review}:${round}`;

/** The subject of a ruling on a verification issue: a positive cycle and a positive issue number, no leading zero. */
export const VERIFICATION_SUBJECT = prefixed(
  "verification:",
  "verification:<cycle>:V<n>",
  `(?<cycle>${POSITIVE}):V${POSITIVE}`
);

const ISSUE_ID = new RegExp(`^(?<cycle>${POSITIVE}):V${POSITIVE}$`, "u");

/** Whether `value` is an issue ID `<cycle>:V<n>` of this verification cycle. */
export const isIssueId = (value: unknown, cycle: unknown) =>
  typeof value === "string" &&
  ISSUE_ID.exec(value)?.groups?.["cycle"] === String(cycle);

export const DEVIATION_SUBJECT = prefixed(
  "deviation:",
  "deviation:REQ-<n>",
  `(?<req>${REQ_ID_SOURCE})`
);

export const INSPECTION_SUBJECT = prefixed(
  "inspection:",
  "inspection:SC<n>",
  `(?<criterion>${CRITERION_ID_SOURCE})`
);

export const inspectionSubject = (criterion: string) =>
  `${INSPECTION_SUBJECT.prefix}${criterion}`;

export const CONCERN_SUBJECT = prefixed(
  "concern:",
  "concern:<cycle>:C<n>",
  `(?<cycle>${POSITIVE}):(?<id>C${POSITIVE})`
);

export const concernSubject = (concern: { cycle: number; id: string }) =>
  `${CONCERN_SUBJECT.prefix}${concern.cycle}:${concern.id}`;

export const LATE_FIX_SUBJECT = prefixed(
  "late-fix:",
  "late-fix:<commit>",
  "(?<commit>.*)"
);

export const lateFixSubject = (commit: string) =>
  `${LATE_FIX_SUBJECT.prefix}${commit}`;

export const COVERAGE_ID = prefixed(
  "coverage:",
  "coverage:<review>:<key>",
  `${PART}:${PART}`
);

export const coverageIdPrefix = (review: string) =>
  `${COVERAGE_ID.prefix}${review}:`;

export const CEILING_ID = prefixed(
  "ceiling:",
  "ceiling:<review>:<n>",
  `(?<review>${PART}):(?<ceiling>[0-9]+)`
);

export const ceilingId = (review: string, ceiling: number) =>
  `${CEILING_ID.prefix}${review}:${ceiling}`;

export const ceilingIdPrefix = (review: string) =>
  `${CEILING_ID.prefix}${review}:`;

/** The escalation of a disputed or unanswered MUST rejection. */
export const REJECTION_ID = prefixed(
  "rejection:",
  "rejection:<review>:R<n>-F<nnn>",
  `(?<review>${PART}):(?<finding>${FINDING_ID_SOURCE})`
);

export const rejectionId = (review: string, finding: string) =>
  `${REJECTION_ID.prefix}${review}:${finding}`;

/** The review that an escalation ID `<kind>:<review>:<tail>` names. */
export const escalationReview = (id: string) => id.split(":")[1];

/** The review of a ceiling id: the text between the prefix and the last `:`. */
export const ceilingReview = (id: string) =>
  id.slice(CEILING_ID.prefix.length, id.lastIndexOf(":"));

// A closing or rerun decision names the report it acknowledges: the trailing :<reportSeq> carries the covered report's asOfSeq, so two reports under one reused round number close independently on distinct keys.
const REPOSITORY_NOTE_REST = `(?<review>${PART}):(?<round>[0-9]+):(?<reportSeq>[0-9]+)`;

export const REPOSITORY_RERUN_KEY = prefixed(
  "repository-rerun:",
  "repository-rerun:<review>:<round>:<reportSeq>",
  REPOSITORY_NOTE_REST
);

export const REPOSITORY_CHANGES_KEY = prefixed(
  "repository-changes:",
  "repository-changes:<review>:<round>:<reportSeq>",
  REPOSITORY_NOTE_REST
);

export const parseRepositoryNoteKey = (key: string) => {
  for (const [kind, grammar] of [
    ["changes", REPOSITORY_CHANGES_KEY],
    ["rerun", REPOSITORY_RERUN_KEY],
  ] as const) {
    const { review, round, reportSeq } = grammar.parse(key) ?? {};

    if (review !== undefined) {
      return {
        kind,
        review,
        round: Number(round),
        reportSeq: Number(reportSeq),
      };
    }
  }

  return null;
};

export const INCREMENT_KEY = prefixed(
  "increment:",
  "increment:<id>:<phase>:<attempt from 1>",
  `(?<id>${INCREMENT_ID_SOURCE}):(?<phase>seeded|launched|completed|blocked):${POSITIVE}`
);

export const incrementKeyPrefix = (id: string) =>
  `${INCREMENT_KEY.prefix}${id}:`;

export const SYNC_REVIEW_KEY = prefixed(
  "sync-review:",
  "sync-review:<merge>:<n>",
  `(?<merge>${PART}):(?<n>[0-9]+)`
);

export const syncReviewKeyPrefix = (merge: string) =>
  `${SYNC_REVIEW_KEY.prefix}${merge}:`;

export const CLEANUP_KEY = prefixed(
  "test-cleanup:skip:",
  "test-cleanup:skip:<openingSeq>:<head>",
  `(?<openingSeq>[0-9]+):(?<head>${GIT_OBJECT_ID})`
);

export const cleanupKey = (openingSeq: number, head: string) =>
  `${CLEANUP_KEY.prefix}${openingSeq}:${head}`;

/** A fix-review-lite note key `fix-review-lite:<review>:<round>:<n>`. */
const LITE_NOTE_KEY = prefixed(
  "fix-review-lite:",
  "fix-review-lite:<review>:<round>:<n>",
  `(?<review>${PART}):(?<round>${POSITIVE}):(?<ordinal>${POSITIVE})`
);

export const liteNoteKey = (review: string, round: number, ordinal: number) =>
  `${LITE_NOTE_KEY.prefix}${review}:${round}:${ordinal}`;

export const liteNoteKeyPrefix = (review: string, round?: number) =>
  `${LITE_NOTE_KEY.prefix}${review}:${round === undefined ? "" : `${round}:`}`;

export const parseLiteNoteKey = (key: unknown) => {
  const { review, round, ordinal } = LITE_NOTE_KEY.parse(key) ?? {};

  return review === undefined
    ? null
    : { review, round: Number(round), ordinal: Number(ordinal) };
};
