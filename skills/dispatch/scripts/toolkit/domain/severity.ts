// The one impact x trigger table that derives finding severity, shared by reply parsing and rulings.

import { isRecord } from "../../lib/config.ts";
import type { Impact, Severity, Trigger } from "./types.ts";

export const IMPACTS = ["critical", "blocks", "degrades", "minor"] as const;
export const TRIGGERS = ["realistic", "contrived"] as const;

const TABLE: Readonly<Record<Impact, Readonly<Record<Trigger, Severity>>>> = {
  critical: { realistic: "MUST", contrived: "MUST" },
  blocks: { realistic: "MUST", contrived: "SHOULD" },
  degrades: { realistic: "SHOULD", contrived: "CONSIDER" },
  minor: { realistic: "CONSIDER", contrived: "CONSIDER" },
};

export const RANK: Readonly<Record<Severity, number>> = {
  MUST: 2,
  SHOULD: 1,
  CONSIDER: 0,
};

export const severityOf = (impact: Impact, trigger: Trigger) =>
  TABLE[impact][trigger];

interface Ruling {
  data: unknown;
}

const isImpact = (value: unknown): value is Impact =>
  IMPACTS.some((impact) => impact === value);

const isTrigger = (value: unknown): value is Trigger =>
  TRIGGERS.some((trigger) => trigger === value);

const overrides = <Value>(
  rulings: readonly Ruling[],
  key: "impact" | "trigger",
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

const DECISIONS = new Set<unknown>(["accepted", "rejected", "deferred"]);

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
    ({ data }) => isRecord(data) && DECISIONS.has(data["ruling"])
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
