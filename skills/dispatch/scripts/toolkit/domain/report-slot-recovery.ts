import type { RunFacts } from "./diagnostics-facts.ts";
import { countText } from "./digest-cells.ts";
import { countCell } from "./report-values.ts";

/** The selections of the explicit review recoveries, with the logical slots of each linked review call. */
export const slotRecoveryOf = (runs: readonly RunFacts[]) => {
  const executions = runs.flatMap((run) => run.recoveryExecutions ?? []);

  return runs
    .flatMap((run) => run.recoverySelections ?? [])
    .toSorted(
      (a, b) =>
        a.round - b.round ||
        a.generation - b.generation ||
        a.ref.localeCompare(b.ref)
    )
    .map(({ ref, round, generation }) => ({
      ref,
      round,
      generation,
      executions: executions.flatMap((execution) =>
        execution.ref === ref
          ? [
              {
                reused: countCell(execution.reused),
                launched: countCell(execution.launched),
                unresolved: countCell(execution.unresolved),
              },
            ]
          : []
      ),
    }));
};

export const slotRecoveryLines = (
  selections: ReturnType<typeof slotRecoveryOf>
) =>
  selections.map(
    ({ round, generation, executions }) =>
      `- Explicit review recovery, code integration R${round} g${generation}: ${executions.map((e) => `reused ${countText(e.reused)}, launched ${countText(e.launched)}, unresolved ${countText(e.unresolved)}`).join("; ") || "execution not measured"}`
  );
