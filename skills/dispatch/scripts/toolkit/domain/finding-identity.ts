// Defect identity: how two reports of one defect are recognised and merged, within a round and across rounds.

import { toPosixPath } from "../../lib/fs-ext.ts";
import { documentIds, findingId } from "./ids.ts";
import { isOmittedRating } from "./severity.ts";
import type { DraftFinding, Finding, FindingOrigin } from "./types.ts";

// SECTION: Locus

export const UNRESOLVED_LOCUS = "unresolved-locus: ";

export const isUnresolvedLocus = (locus: string) =>
  locus.startsWith(UNRESOLVED_LOCUS);

export const stripUnresolved = (locus: string) =>
  isUnresolvedLocus(locus) ? locus.slice(UNRESOLVED_LOCUS.length) : locus;

export const parseCodeLocus = (locus: string) => {
  const { file, line } =
    /^(?<file>.+):L(?<line>\d+)$/u.exec(locus.trim())?.groups ?? {};

  return file === undefined || isUnresolvedLocus(locus)
    ? null
    : { file, line: Number(line) };
};

// SECTION: Merge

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
export const mergeOrigin = (
  a: FindingOrigin | undefined,
  b: FindingOrigin | undefined
) => (originRank(b) > originRank(a) ? b : a);

export const ADJACENT_PREFIX = "adjacent:";

export const addAlternateFixes = (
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
export const tagOf = (
  finding: Pick<DraftFinding, "originalTag" | "sourceTag" | "category">
) =>
  finding.originalTag ??
  finding.sourceTag?.replace(ADJACENT_PREFIX, "") ??
  finding.category;

export const addAlternateTags = (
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

/** Recurrence: location + category with loose text similarity; a category merged into either side's `alternateTags` also matches. */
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

const originOf = (round: number, candidate: FindingOrigin | undefined) => {
  if (round === 1) {
    return "original";
  }

  if (candidate === "original" || candidate === "fix-induced") {
    return candidate;
  }

  return "unknown";
};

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

    const origin: FindingOrigin = originOf(round, draft.origin);

    const first = out.find(
      (prior) =>
        prior.dupOf === undefined && matchCrossReviewer(identityKey(prior), key)
    );

    if (first) {
      first.sources = [...new Set([...first.sources, ...draft.sources])];
      first.origin = mergeOrigin(first.origin, origin) ?? "unknown";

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

/** The primaries of collected findings; one is omitted only when every report of its group is, so a kept duplicate keeps its primary. */
export const splitOmitted = (collected: readonly Finding[]) => {
  const kept = new Set(
    collected.flatMap((f) =>
      isOmittedRating(f.impact, f.trigger, f.category) ? [] : [f.dupOf ?? f.id]
    )
  );

  const primaries = collected.filter((f) => f.dupOf === undefined);

  return {
    findings: primaries.filter(({ id }) => kept.has(id)),
    omitted: primaries.filter(({ id }) => !kept.has(id)),
  };
};
