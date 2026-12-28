import type { RunFacts } from "./diagnostics-facts.ts";
import { formatDuration } from "./format.ts";
import { plural } from "./sanitize.ts";

export const verificationOf = (runs: readonly RunFacts[]) => {
  const parts = runs.flatMap((run) => run.verification ?? []);

  const total = (pick: (part: (typeof parts)[number]) => number) =>
    parts.reduce((n, part) => n + pick(part), 0);

  return parts.length === 0
    ? { state: "unavailable" as const }
    : {
        state: "value" as const,
        cycles: total((part) => part.cycles),
        durationMs: total((part) => part.durationMs),
        verifiers: total((part) => part.verifiers),
        /** Cycles whose start no record marks. */
        untimed: total((part) => part.untimed ?? 0),
      };
};

export const verificationLines = (
  verification: ReturnType<typeof verificationOf>
) => {
  if (verification.state === "unavailable") {
    return [];
  }

  const { cycles, durationMs, verifiers, untimed } = verification;

  return [
    `${plural(cycles, "cycle")}, ${formatDuration(durationMs)}, ${plural(verifiers, "report")} returned${untimed ? ` (${untimed} without a recorded start)` : ""}.`,
  ];
};
