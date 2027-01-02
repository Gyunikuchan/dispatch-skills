import { duplicateOriginal } from "./severity.ts";

export interface Settled {
  id: string;
  locus: string;
  defect: string;
  ruling: string;
  reason: string;
  severity?: string;
  /** `<impact>/<trigger> (<severity>)`, set only when a ruling changed the reviewer's rating. */
  rating?: string;
  rejectionConfirmed?: boolean;
}

// A user-resolved escalation: reviewers treat it as closed and it carries no locus or ruling.
export interface UserDecision {
  id: string;
  summary: string;
  quote: string;
}

export type SettledEntry = Settled | UserDecision;

const isDecision = (entry: SettledEntry): entry is UserDecision =>
  "quote" in entry;

const ratingTag = (rating?: string) =>
  rating === undefined ? "" : ` [rating: ${rating}]`;

const clip = (value: string, limit: number) =>
  value.length > limit ? `${value.slice(0, limit - 1)}…` : value;

const head = (value: string) => value.split(/\r\n|\n|\r/u)[0] ?? "";

const ROW_CLIP = 120;

export const showsDefectWhole = (entry: Settled) =>
  entry.severity === "MUST" ||
  (head(entry.defect) === entry.defect && entry.defect.length <= ROW_CLIP);

export const settledSection = (
  settled: readonly SettledEntry[],
  acceptedNew?: ReadonlySet<string>
) => {
  const visible = settled.filter(
    (entry) =>
      isDecision(entry) ||
      entry.severity !== "MUST" ||
      entry.rejectionConfirmed === true ||
      (entry.rejectionConfirmed === undefined && entry.ruling !== "rejected")
  );

  if (!visible.length) {
    return "";
  }

  // Each row prints what a reviewer needs to contest its ruling, so of the duplicates only a MUST shows its defect.
  const row = (entry: SettledEntry) => {
    if (isDecision(entry)) {
      return `- ${entry.id} — user decision: ${clip(head(entry.summary), ROW_CLIP)} — quote: "${clip(head(entry.quote), ROW_CLIP)}"`;
    }

    if (entry.ruling === "accepted") {
      const defect = showsDefectWhole(entry)
        ? entry.defect
        : clip(head(entry.defect), ROW_CLIP);

      const newMark = acceptedNew?.has(entry.id) === true ? " (new)" : "";
      const reasonLine = clip(head(entry.reason), ROW_CLIP);
      const reason = reasonLine ? `: ${reasonLine}` : "";

      return `- ${entry.id} ${entry.locus}: ${defect} — accepted${newMark}${reason}${ratingTag(entry.rating)}`;
    }

    if (entry.ruling === "duplicate") {
      const reason = entry.reason || "no reason recorded";
      const target = duplicateOriginal(reason, entry.id);

      const subject =
        entry.severity === "MUST"
          ? `${entry.locus}: ${entry.defect}`
          : entry.locus;

      return target === undefined
        ? `- ${entry.id} ${subject} — duplicate: ${clip(reason, ROW_CLIP)}`
        : `- ${entry.id} ${subject} — duplicate of ${target}`;
    }

    return `- ${entry.id} ${entry.locus}: ${entry.defect} — ${entry.ruling}: ${entry.reason || "no reason recorded"}${ratingTag(entry.rating)}`;
  };

  return `\n\n### Settled in earlier rounds\n${visible.map(row).join("\n")}\n`;
};

export interface AcceptedFix {
  id: string;
  choice: string;
  /** The defect that an alternative choice answers; a proposed fix needs none. */
  defect?: string;
  alternates: readonly string[];
}

export interface InterRound {
  diff?: string;
  accepted: readonly { id: string; locus: string }[];
  /** The check of the citations that the governed-text diff adds, as prompt lines. */
  citations?: readonly string[];
  /** The accepted fixes that differ from their proposal. */
  fixes?: readonly AcceptedFix[];
}
