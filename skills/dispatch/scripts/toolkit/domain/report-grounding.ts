import { runPrefixOf } from "./agent-names.ts";
import { inline } from "./digest-cells.ts";
import { groundingPhaseOf } from "./retro-notes.ts";
import type { RetroNotes } from "./retro-notes.ts";

/** The grounding notes of the retros, one retro per run. */
export const groundingOf = (retros: readonly (RetroNotes | undefined)[]) =>
  retros.flatMap((retro, index) =>
    (retro?.values ?? []).flatMap((o) => {
      const phase = groundingPhaseOf(o);

      return phase === undefined
        ? []
        : [
            {
              run: index + 1,
              phase,
              evidence: o.evidence,
              assessment: o.impact,
              proposedChange: o.proposedFix,
            },
          ];
    })
  );

export const groundingLines = (
  grounding: ReturnType<typeof groundingOf>,
  runCount: number
) =>
  grounding.flatMap((g) => [
    `- ${runPrefixOf(g.run, runCount)}${inline(g.phase)}: ${inline(g.evidence)}`,
    `  - Assessment: ${inline(g.assessment)}`,
    `  - Proposed: ${inline(g.proposedChange)}`,
  ]);
