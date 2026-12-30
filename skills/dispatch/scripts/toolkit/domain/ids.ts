// One home for every identifier grammar, so writers, parsers and validators cannot drift apart.

import path from "node:path";

import type { PhaseName } from "../../lib/config-types.ts";
import { sha256 } from "../../lib/hash.ts";
import { ToolError } from "../../lib/tool-error.ts";

const POSITIVE = "[1-9][0-9]*";

// SECTION: document IDs
export const CRITERION_ID_SOURCE = "SC[1-9][0-9]*";

/** The row for the plan commands, which stands beside the plan's own criteria. */
export const CONTRACT_CRITERION = "contract";

export const TASK_ID_SOURCE = "T[1-9][0-9]*";

export const INCREMENT_ID_SOURCE = "I[0-9]{2,}";
export const REQ_ID_SOURCE = "REQ-[1-9][0-9]*";
export const DEC_ID_SOURCE = "DEC-[1-9][0-9]*";
export const DESIGN_DECISION_ID_SOURCE = "AD-[0-9]+";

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

const ISSUE_ID_SOURCE = `V${POSITIVE}`;
const CONCERN_ID_SOURCE = `C${POSITIVE}`;

/** An issue or a concern of a verification cycle, under that cycle. */
export const CYCLE_ENTRY_SOURCE = `${POSITIVE}:(?:${ISSUE_ID_SOURCE}|${CONCERN_ID_SOURCE})`;

const wholeWords = (source: string) => {
  const token = new RegExp(String.raw`(?<![\w-])(?:${source})\b`, "gu");

  return (text: string): readonly string[] => text.match(token) ?? [];
};

export const requirementRefs = wholeWords(REQ_ID_SOURCE);

export const specRefs = wholeWords(`${REQ_ID_SOURCE}|${DEC_ID_SOURCE}`);

export const criterionHeading = (text: string) => {
  const match = /^\[(?<cap1>[^\]]+)\]\s+/u.exec(text);

  return match && isCriterionId(match[1])
    ? { id: match[1], title: text.slice(match[0].length).trim() }
    : null;
};

export const findingId = (round: number, ordinal: number) =>
  `R${round}-F${String(ordinal).padStart(3, "0")}`;

export const findingRound = (id: string) =>
  Number(id.slice(1, id.indexOf("-")));

const DOCUMENT_ID = /\b(?<prefix>AD-|[TI])0*(?<number>\d+)\b/giu;

/** `key` drops the case and zero padding, which never decide identity. */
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

/** `grammar` names the form in refusals. */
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
    throw new ToolError("invalid-input", "Invalid review target");
  }

  return `${kind}-${slug}`;
};

/** The Git series of a worktree review: its rounds count per HEAD, so a commit starts a new series instead of inheriting the cap of an older change. */
export const worktreeSeries = (head: string) => `@${head}`;

/** The kinds that review a document; a plan comes before the design. */
export const ARTIFACT_REVIEW_KINDS = ["plan", "design"] as const;

export type ArtifactReviewKind = (typeof ARTIFACT_REVIEW_KINDS)[number];

export const REVIEW_KINDS = ["code", ...ARTIFACT_REVIEW_KINDS] as const;

export const reviewStageOf = <K extends (typeof REVIEW_KINDS)[number]>(
  kind: K
): `${K} review` => `${kind} review`;

/** The configuration phase that staffs each review. */
export const REVIEW_PHASE = {
  code: "code-review",
  plan: "plan-review",
  design: "plan-review",
} as const satisfies Record<(typeof REVIEW_KINDS)[number], PhaseName>;

export const reviewKindOf = (review: string) =>
  REVIEW_KINDS.find((kind) => review.startsWith(`${kind}-`));

export const isArtifactReviewKind = (
  kind: unknown
): kind is ArtifactReviewKind =>
  ARTIFACT_REVIEW_KINDS.some((known) => known === kind);

export const isArtifactReview = (review: string) =>
  isArtifactReviewKind(reviewKindOf(review));

const PART = "[^:\\s]+";
const GIT_OBJECT_ID = "[a-f0-9]{40}|[a-f0-9]{64}";

export const isGitObjectId = whole(GIT_OBJECT_ID);

/** The review charset excludes path separators, so a parsed review names a directory inside the session reviews. */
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

export const VERIFICATION_SUBJECT = prefixed(
  "verification:",
  "verification:<cycle>:V<n>",
  `(?<cycle>${POSITIVE}):${ISSUE_ID_SOURCE}`
);

export const isIssueId = (value: unknown, cycle: unknown) =>
  typeof value === "string" &&
  VERIFICATION_SUBJECT.parse(VERIFICATION_SUBJECT.prefix + value)?.["cycle"] ===
    String(cycle);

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

export const isConcernId = whole(CONCERN_ID_SOURCE);

export const CONCERN_SUBJECT = prefixed(
  "concern:",
  "concern:<cycle>:C<n>",
  `(?<cycle>${POSITIVE}):(?<id>${CONCERN_ID_SOURCE})`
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
export const rejectionId = (review: string, finding: string) =>
  `rejection:${review}:${finding}`;

/** The review that an escalation ID `<kind>:<review>:<tail>` names. */
export const escalationReview = (id: string) => id.split(":")[1];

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
  `(?<id>${INCREMENT_ID_SOURCE}):(?<phase>${PART}):${POSITIVE}`
);

export const incrementKeyPrefix = (id: string) =>
  `${INCREMENT_KEY.prefix}${id}:`;

/** The key of the note that records a direct commit made after a delivery. */
export const STEERING_KEY = prefixed(
  "steering:",
  "steering:<full commit ID>",
  `(?<commit>${GIT_OBJECT_ID})`
);

export const SYNC_REVIEW_KEY = prefixed(
  "sync-review:",
  "sync-review:<merge>:<n>",
  `(?<merge>${PART}):(?<n>[0-9]+)`
);

export const syncReviewKeyPrefix = (merge: string) =>
  `${SYNC_REVIEW_KEY.prefix}${merge}:`;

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
