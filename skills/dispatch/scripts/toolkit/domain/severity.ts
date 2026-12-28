// The one impact x trigger table that derives finding severity, shared by reply parsing and rulings.

import { isRecord } from "../../lib/json.ts";
import type { JsonObject } from "../../lib/json.ts";
import {
  FINDING_ID_SOURCE,
  reviewSubject,
  reviewSubjectPrefix,
} from "./ids.ts";
import type { ReviewTag } from "./quality-families.ts";

export const IMPACTS = ["critical", "blocks", "degrades", "minor"] as const;
export const TRIGGERS = ["realistic", "contrived"] as const;

/** Highest first. */
export const SEVERITIES = ["MUST", "SHOULD", "CONSIDER"] as const;

export type Impact = (typeof IMPACTS)[number];

export type Trigger = (typeof TRIGGERS)[number];

export type Severity = (typeof SEVERITIES)[number];

const TABLE: Readonly<Record<Impact, Readonly<Record<Trigger, Severity>>>> = {
  critical: { realistic: "MUST", contrived: "MUST" },
  blocks: { realistic: "MUST", contrived: "SHOULD" },
  degrades: { realistic: "SHOULD", contrived: "CONSIDER" },
  minor: { realistic: "CONSIDER", contrived: "CONSIDER" },
};

export type SeverityCounts = Record<Severity, number>;

export const noSeverities = (): SeverityCounts => ({
  MUST: 0,
  SHOULD: 0,
  CONSIDER: 0,
});

export const RANK: Readonly<Record<Severity, number>> = {
  MUST: 2,
  SHOULD: 1,
  CONSIDER: 0,
};

export const isSeverity = (value: unknown): value is Severity =>
  SEVERITIES.some((severity) => severity === value);

/** The rulings on a review finding or a verification issue. */
export const RULINGS = [
  "accepted",
  "rejected",
  "duplicate",
  "deferred",
] as const;

export type FindingRuling = (typeof RULINGS)[number];

export const isRuling = (value: unknown): value is FindingRuling =>
  RULINGS.some((ruling) => ruling === value);

/** The states of a finding in a round count; `open` has no ruling. */
export const RULING_STATES = [...RULINGS, "open"] as const;

export type RulingState = (typeof RULING_STATES)[number];

export const byRulingState = <V>(
  valueOf: (state: RulingState) => V
): Record<RulingState, V> => ({
  accepted: valueOf("accepted"),
  rejected: valueOf("rejected"),
  duplicate: valueOf("duplicate"),
  deferred: valueOf("deferred"),
  open: valueOf("open"),
});

export const DECISIVE_RULINGS = ["accepted", "rejected"] as const;

export type DecisiveRuling = (typeof DECISIVE_RULINGS)[number];

export const isDecisiveRuling = (value: unknown): value is DecisiveRuling =>
  DECISIVE_RULINGS.some((ruling) => ruling === value);

const DUPLICATE_OF = new RegExp(
  String.raw`duplicate\s+of\s+(?<original>${FINDING_ID_SOURCE})`,
  "iu"
);

const CITED_FINDING = new RegExp(String.raw`\b${FINDING_ID_SOURCE}\b`, "gu");

/** The finding that a `duplicate` rationale repeats: the one it labels "duplicate of", else the first other finding it cites. */
export const duplicateOriginal = (rationale: string, id: string) =>
  [
    DUPLICATE_OF.exec(rationale)?.groups?.["original"],
    ...(rationale.match(CITED_FINDING) ?? []),
  ].find((cited) => cited !== undefined && cited !== id);

// Rulings that may override `impact` or `trigger`; a duplicate resolves through its primary finding.
export const RATED_RULINGS: readonly FindingRuling[] = [
  "accepted",
  "rejected",
  "deferred",
];

const RATING_DIMENSIONS = ["impact", "trigger"] as const;

/** A ruling matters to a round only when it settles a fix or a rejection, or corrects a rating; a deferral or duplicate leaves every reply valid. */
export const shapesRound = ({ data }: Ruling) =>
  isRecord(data) &&
  (isDecisiveRuling(data["ruling"]) ||
    RATING_DIMENSIONS.some((key) => typeof data[key] === "string"));

export const severityOf = (impact: Impact, trigger: Trigger) =>
  TABLE[impact][trigger];

// Categories whose findings stay kept at any rating: a convention or simplicity defect needs no reachable trigger.
const KEPT_CATEGORIES: ReadonlySet<string> = new Set<ReviewTag>([
  "standards",
  "maintainability",
]);

/** The rubric tells reviewers to omit these findings. */
export const isOmittedRating = (
  impact: Impact | undefined,
  trigger: Trigger | undefined,
  category: string
) =>
  trigger === "contrived" &&
  (impact === "degrades" || impact === "minor") &&
  !KEPT_CATEGORIES.has(category);

interface Ruling {
  data: unknown;
}

interface LedgerRow {
  kind: string;
  seq: number;
  data: Readonly<JsonObject>;
}

export const reviewRulings = <Row extends LedgerRow>(
  rows: readonly Row[],
  review: string
) => {
  const prefix = reviewSubjectPrefix(review);

  return rows.filter((row) => {
    const { subject } = row.data;

    return (
      row.kind === "ruling" &&
      typeof subject === "string" &&
      subject.startsWith(prefix)
    );
  });
};

export const findingRulings = <Row extends LedgerRow>(
  rows: readonly Row[],
  review: string,
  id: string
) => {
  const subject = reviewSubject(review, id);

  return rows.filter(
    (row) => row.kind === "ruling" && row.data["subject"] === subject
  );
};

/** The rounds that hold findings without a ruling, with the IDs of those findings. */
export const unruledFindings = <
  Round extends { findings: { findings: readonly { id: string }[] } },
>(
  rounds: readonly Round[],
  rulings: readonly LedgerRow[],
  review: string
) =>
  rounds.flatMap((round) => {
    const ids = round.findings.findings.flatMap(({ id }) =>
      findingRulings(rulings, review, id).length ? [] : [id]
    );

    return ids.length ? [{ round, ids }] : [];
  });

export const latestRuling = <Row extends LedgerRow>(
  rows: readonly Row[],
  review: string,
  id: string,
  throughSeq = Infinity
) => findingRulings(rows, review, id).findLast((row) => row.seq <= throughSeq);

export const acceptedFindings = <Row extends LedgerRow, Finding extends object>(
  rulings: readonly Row[],
  review: string,
  findings: readonly Finding[],
  since = -Infinity
) =>
  findings.flatMap((finding) => {
    if (!isRecord(finding) || typeof finding["id"] !== "string") {
      return [];
    }

    const { id } = finding;
    const history = findingRulings(rulings, review, id);
    const ruling = history.at(-1);

    return ruling?.data["ruling"] === "accepted" && ruling.seq > since
      ? [{ finding, id, history, ruling }]
      : [];
  });

const isImpact = (value: unknown): value is Impact =>
  IMPACTS.some((impact) => impact === value);

const isTrigger = (value: unknown): value is Trigger =>
  TRIGGERS.some((trigger) => trigger === value);

const overrides = <Value>(
  rulings: readonly Ruling[],
  key: (typeof RATING_DIMENSIONS)[number],
  isValue: (value: unknown) => value is Value
) =>
  rulings.flatMap(({ data }) => {
    const value = isRecord(data) ? data[key] : undefined;

    return isValue(value) ? [value] : [];
  });

const ratingFrom = (
  finding: { impact?: unknown; trigger?: unknown },
  rulings: readonly Ruling[]
) => {
  const impacts = overrides(rulings, "impact", isImpact);
  const triggers = overrides(rulings, "trigger", isTrigger);

  return {
    impact:
      impacts.at(-1) ?? (isImpact(finding.impact) ? finding.impact : undefined),
    trigger:
      triggers.at(-1) ??
      (isTrigger(finding.trigger) ? finding.trigger : undefined),
    overridden: impacts.length + triggers.length > 0,
  };
};

const higherSeverity = (a: Severity, b: Severity) =>
  RANK[a] > RANK[b] ? a : b;

/** `rulings` holds the finding's rulings in ledger order; a later ruling without values leaves a correction in force. */
export const effectiveSeverity = (
  finding: { severity: Severity; impact?: unknown; trigger?: unknown },
  rulings: readonly Ruling[]
) => {
  const { impact, trigger, overridden } = ratingFrom(finding, rulings);

  if (!overridden || impact === undefined || trigger === undefined) {
    return finding.severity;
  }

  const corrected = severityOf(impact, trigger);

  const decision = rulings.findLast(
    ({ data }) =>
      isRecord(data) &&
      RATED_RULINGS.some((ruling) => ruling === data["ruling"])
  )?.data;

  // NOTE: an unfixed disposition keeps the higher rating so a correction cannot avoid MUST rejection confirmation or delivery gates in either direction.
  return isRecord(decision) && decision["ruling"] !== "accepted"
    ? higherSeverity(corrected, finding.severity)
    : corrected;
};

/** The rating that delivery and review admission gate on: the higher of the stored and corrected severity, so a lowered rating never skips the re-review of a fix. */
export const gatingSeverity = (
  finding: { severity: Severity; impact?: unknown; trigger?: unknown },
  rulings: readonly Ruling[]
) => higherSeverity(effectiveSeverity(finding, rulings), finding.severity);

/** Whether a rejection closes the finding; only one that the review confirmed closes a MUST. */
export const rejectionSettles = (
  finding: {
    id: string;
    severity: Severity;
    impact?: unknown;
    trigger?: unknown;
  },
  rulings: readonly Ruling[],
  confirmed: ReadonlySet<string>
) =>
  effectiveSeverity(finding, rulings) !== "MUST" || confirmed.has(finding.id);

export const currentRating = (
  finding: { impact?: unknown; trigger?: unknown },
  rulings: readonly Ruling[]
) => {
  const { impact, trigger } = ratingFrom(finding, rulings);

  return {
    ...(impact !== undefined && { impact }),
    ...(trigger !== undefined && { trigger }),
  };
};

export const refutedRating = (
  finding: { impact?: unknown; trigger?: unknown },
  rulings: readonly Ruling[]
) => {
  const { impact, trigger } = currentRating(finding, rulings);

  return impact !== undefined &&
    trigger !== undefined &&
    (impact !== finding.impact || trigger !== finding.trigger)
    ? { impact, trigger, severity: severityOf(impact, trigger) }
    : undefined;
};

export const currentSeverity = (
  finding: { severity?: unknown; impact?: unknown; trigger?: unknown },
  rulings: readonly Ruling[]
): string => {
  const stored =
    typeof finding.severity === "string" ? finding.severity : "unknown";

  return isSeverity(stored)
    ? effectiveSeverity({ ...finding, severity: stored }, rulings)
    : stored;
};
