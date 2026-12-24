import type { JsonObject } from "../lib/json.ts";
import type { AcceptedFix } from "./domain/prompt.ts";
import { line, safeText } from "./domain/sanitize.ts";
import { acceptedFindings, currentSeverity } from "./domain/severity.ts";
import { strings, textValue } from "./narrow.ts";
import { clipBytes } from "./output.ts";
import { isAlternativeFix, rowsOf } from "./records.ts";
import type { Fold } from "./records.ts";

// Each sub-line sits under its finding and clips on its own, so a long finding line never hides it.
const subLine = (text: string, limit: number) =>
  `\n${clipBytes(safeText(text), limit)}`;

const acceptedFix = ({
  finding,
  id,
  ruling,
}: {
  finding: JsonObject;
  id: string;
  ruling: { data: { fix?: unknown } };
}): AcceptedFix => {
  const choice = textValue(ruling.data.fix);

  return {
    id,
    choice,
    ...(isAlternativeFix(choice) &&
      typeof finding["defect"] === "string" && { defect: finding["defect"] }),
    alternates: strings(finding, "alternateFixes"),
  };
};

// Holds a whole finding; 400 bytes cut the defect that a fix reviewer judges against.
const FIX_ENTRY_BYTES = 2048;

const fixRows = ({ choice, defect, alternates }: AcceptedFix) => ({
  choice: subLine(`  - Fix choice: ${line(choice)}`, 400),
  defect:
    defect === undefined ? "" : subLine(`  - Defect: ${line(defect)}`, 1024),
  alternates: alternates
    .map((fix) => subLine(`  - Alternate fix: ${line(fix)}`, 400))
    .join(""),
});

export const acceptedFixes = (
  fold: Fold,
  review: string,
  findings: readonly object[]
) =>
  acceptedFindings(rowsOf(fold, "ruling"), review, findings).map((accepted) => {
    const { finding, id, history, ruling } = accepted;
    const { choice, alternates } = fixRows(acceptedFix(accepted));
    const severity = currentSeverity(finding, history);

    return (
      clipBytes(
        safeText(
          `- ${line(id)} ${line(severity)} ${line(finding["locus"])}: ${line(finding["defect"])}` +
            ` — Proposed fix: ${line(finding["proposedFix"])} — ruling: ${line(ruling.data.rationale)}`
        ),
        FIX_ENTRY_BYTES
      ) +
      alternates +
      choice
    );
  });

const PACKET_LIST = 12;

export const capped = (items: readonly string[]) =>
  items.length > PACKET_LIST
    ? [...items.slice(0, PACKET_LIST), `- +${items.length - PACKET_LIST} more`]
    : items;

/** The prompt lines of the accepted fixes that differ from their proposal; `shown` names the findings whose defect the prompt already prints. */
export const fixLines = (
  fixes: readonly AcceptedFix[],
  shown: ReadonlySet<string>
) =>
  fixes.length === 0
    ? []
    : [
        "Fixes that differ from the proposal, accepted since the previous review:",
        ...capped(
          fixes.map((fix) => {
            const { choice, defect, alternates } = fixRows(fix);

            // A "proposed" choice refers to text that the prompt does not show, so it prints no line. The id, choice and defect fit the clip, so only trailing alternates can be cut.
            return clipBytes(
              safeText(`- ${line(fix.id)}`) +
                (isAlternativeFix(fix.choice) ? choice : "") +
                (shown.has(fix.id) ? "" : defect) +
                alternates,
              FIX_ENTRY_BYTES
            );
          })
        ),
      ];

/** The accepted fixes that differ from their proposal, or whose finding offered another. */
export const differingFixes = (
  fold: Fold,
  review: string,
  findings: readonly object[]
) =>
  acceptedFindings(rowsOf(fold, "ruling"), review, findings)
    .map(acceptedFix)
    .filter(
      ({ choice, alternates }) =>
        isAlternativeFix(choice) || alternates.length > 0
    );
