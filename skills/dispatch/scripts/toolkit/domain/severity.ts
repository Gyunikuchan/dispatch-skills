// The one impact x trigger table that derives finding severity, shared by reply parsing and rulings.

import { isRecord } from "../../lib/json.ts";
import type { JsonObject } from "../../lib/json.ts";
import { reviewSubject, reviewSubjectPrefix } from "./ids.ts";
import type { Impact, Severity, Trigger } from "./types.ts";

export const IMPACTS = ["critical", "blocks", "degrades", "minor"] as const;
export const TRIGGERS = ["realistic", "contrived"] as const;

const TABLE: Readonly<Record<Impact, Readonly<Record<Trigger, Severity>>>> = {
  critical: { realistic: "MUST", contrived: "MUST" },
  blocks: { realistic: "MUST", contrived: "SHOULD" },
  degrades: { realistic: "SHOULD", contrived: "CONSIDER" },
  minor: { realistic: "CONSIDER", contrived: "CONSIDER" },
};

/** Highest first. */
export const SEVERITIES = [
  "MUST",
  "SHOULD",
  "CONSIDER",
] as const satisfies readonly Severity[];

export type SeverityCounts = Record<(typeof SEVERITIES)[number], number>;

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

// Rulings that may override `impact` or `trigger`; a duplicate resolves through its primary finding.
export const RATED_RULINGS: readonly FindingRuling[] = [
  "accepted",
  "rejected",
  "deferred",
];

/** The rating dimensions a ruling may override, each folded on its own. */
const RATING_DIMENSIONS = ["impact", "trigger"] as const;

/** A ruling that settles a fix or a rejection. */
export const isDecisiveRuling = (data: unknown) =>
  isRecord(data) &&
  (data["ruling"] === "accepted" || data["ruling"] === "rejected");

/** A ruling matters to a round only when it settles a fix or a rejection, or corrects a rating; a deferral or duplicate leaves every reply valid. */
export const shapesRound = ({ data }: Ruling) =>
  isDecisiveRuling(data) ||
  (isRecord(data) &&
    RATING_DIMENSIONS.some((key) => typeof data[key] === "string"));

export const severityOf = (impact: Impact, trigger: Trigger) =>
  TABLE[impact][trigger];

// Categories whose findings stay kept at any rating: a convention or simplicity defect needs no reachable trigger.
const KEPT_CATEGORIES = new Set(["standards", "maintainability"]);

/** True for a contrived `degrades` or `minor` finding outside the kept categories: the rubric tells reviewers to omit it. */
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

/** The ruling in force on a finding at ledger seq `throughSeq`. */
export const latestRuling = <Row extends LedgerRow>(
  rows: readonly Row[],
  review: string,
  id: string,
  throughSeq = Infinity
) => findingRulings(rows, review, id).findLast((row) => row.seq <= throughSeq);

/** The findings whose latest ruling accepts them, with that ruling and its history; `since` keeps only rulings recorded after that ledger seq. */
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

/** Folds each dimension independently in ledger order: a ruling's valid value replaces only its own dimension. */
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
  if (
    isRecord(decision) &&
    (decision["ruling"] === "rejected" || decision["ruling"] === "deferred")
  ) {
    return RANK[corrected] > RANK[finding.severity]
      ? corrected
      : finding.severity;
  }

  return corrected;
};

/** The rating that delivery and review admission gate on: the higher of the stored and corrected severity, so a lowered rating never skips the re-review of a fix. */
export const gatingSeverity = (
  finding: { severity: Severity; impact?: unknown; trigger?: unknown },
  rulings: readonly Ruling[]
) => {
  const corrected = effectiveSeverity(finding, rulings);

  return RANK[corrected] > RANK[finding.severity]
    ? corrected
    : finding.severity;
};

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

/** The rating the rulings changed, with its severity; undefined when none differs from the finding's own. */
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

/** The severity of a stored finding after its rulings; a stored severity outside the vocabulary stays as stored, and an absent one reads `unknown`. */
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
