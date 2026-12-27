import { hasText } from "../../lib/json.ts";
import type { InvocationFacts, RunFacts } from "./diagnostics-facts.ts";
import type { InvocationRowValues } from "./diagnostics-types.ts";
import { DASH } from "./format.ts";
import { launchTotalsOf } from "./launch-facts.ts";
import { phaseName, reviewSubjectKey } from "./phase-names.ts";
import { countCell, textOf } from "./report-values.ts";

const platformOf = (i: InvocationFacts) => {
  if (i.surface === "native") {
    return `${i.platform} (native)`;
  }

  if (hasText(i.mode) && i.mode !== "cli") {
    return `${i.platform} (${i.mode})`;
  }

  return i.platform;
};

const identityOf = (
  i: InvocationFacts,
  review: boolean,
  ordinal: number | undefined
) => {
  if (hasText(i.subject)) {
    return review
      ? ` · launch ${i.subject}/${ordinal ?? DASH}`
      : ` · subject ${i.subject} · launch ${ordinal ?? DASH}`;
  }

  return ordinal === undefined ? "" : ` · launch ${ordinal}`;
};

const outcomeCellOf = (i: InvocationFacts) => {
  const suffix = [
    i.nudge === true ? " · nudge" : "",
    i.wrapUp === true ? " · wrapUp" : "",
    hasText(i.validationOutcome) ? ` · validation ${i.validationOutcome}` : "",
    hasText(i.routingOutcome) ? ` · routing ${i.routingOutcome}` : "",
    i.slotState === undefined ? "" : ` · slot ${i.slotState}`,
    i.outcome !== "ok" && (i.lifecycleSteps?.length ?? 0) > 0
      ? ` · lifecycle ${(i.lifecycleSteps ?? []).map((s) => `${s.step} ${s.outcome} ${s.elapsedMs}/${s.budgetMs} ms`).join(", ")}`
      : "",
    i.launched ? "" : " (not launched)",
  ].join("");

  return i.surface === "native"
    ? `native ${i.nativeState ?? "unavailable"}`
    : `${i.outcome}${suffix}`;
};

const phaseOf = (run: RunFacts, i: InvocationFacts) => {
  const review = reviewSubjectKey(i.phase) !== undefined;

  const ordinal =
    i.attempt !== undefined && i.attempt > 0 ? i.attempt : undefined;

  return (
    phaseName(run, i.phase) +
    identityOf(i, review, ordinal) +
    (hasText(i.slot) ? ` · slot ${i.slot}` : "")
  );
};

const modelOf = (i: InvocationFacts) => {
  const reported = i.reportedModels ?? [];

  const reportedDiffers =
    reported.length > 0 && !(reported.length === 1 && reported[0] === i.model);

  return reportedDiffers
    ? `${i.model} (reported: ${reported.join(", ")})`
    : i.model;
};

/** The attempt id of an invocation: its ordinal in the appendix, which prints every row of the run in order. */
export const attemptIdOf = (run: RunFacts, i: InvocationFacts) =>
  String(run.invocations.indexOf(i) + 1);

export const invocationRowsOf = (runs: readonly RunFacts[]) =>
  runs.flatMap((run, index) =>
    run.invocations.map((invocation) => {
      const usage = launchTotalsOf(invocation);

      return {
        invocation,
        value: {
          run: index + 1,
          id: attemptIdOf(run, invocation),
          phase: phaseOf(run, invocation),
          platform: platformOf(invocation),
          model: modelOf(invocation),
          effort: textOf(invocation.effort ?? undefined),
          durationMs: countCell(invocation.durationMs),
          outcome: outcomeCellOf(invocation),
          configuredEffort: textOf(invocation.configuredEffort),
          input: countCell(usage?.input),
          cacheRead: countCell(usage?.cacheRead),
          cacheWrite: countCell(usage?.cacheWrite),
          output: countCell(usage?.output),
          reasoning: countCell(usage?.reasoning),
          total: countCell(usage?.all),
        } satisfies InvocationRowValues,
      };
    })
  );
