import { hasText } from "../../lib/json.ts";
import type { InvocationFacts, RunFacts } from "./diagnostics-facts.ts";
import { phaseName, reviewSubjectKey } from "./diagnostics-heuristics.ts";
import type { InvocationRowValues } from "./diagnostics-types.ts";
import { DASH } from "./format.ts";
import { UNAVAILABLE_COUNT, UNAVAILABLE_TEXT } from "./report-values.ts";

export const appendixPlatformOf = (i: InvocationFacts) => {
  if (i.surface === "native") {
    return `${i.platform} (native)`;
  }

  if (hasText(i.mode) && i.mode !== "cli") {
    return `${i.platform} (${i.mode})`;
  }

  return i.platform;
};

const appendixIdentityOf = (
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

const nativeStateOf = (outcome: string) => {
  if (outcome === "ok") {
    return "completed";
  }

  return outcome === "native-pending" ? "pending" : "unavailable";
};

export const appendixOutcomeCellOf = (i: InvocationFacts) => {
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
    ? `native ${i.nativeState ?? nativeStateOf(i.outcome)}`
    : `${i.outcome}${suffix}`;
};

/** The Phase cell of an appendix row: the phase name, its identity and its slot. */
export const appendixPhaseOf = (run: RunFacts, i: InvocationFacts) => {
  const review = reviewSubjectKey(i.phase) !== undefined;

  const ordinal =
    i.attempt !== undefined && i.attempt > 0 ? i.attempt : undefined;

  return (
    phaseName(run, i.phase) +
    appendixIdentityOf(i, review, ordinal) +
    (hasText(i.slot) ? ` · slot ${i.slot}` : "")
  );
};

/** The Model cell of an appendix row; a reported model that differs from the configured one is named. */
export const appendixModelOf = (i: InvocationFacts) => {
  const reported = i.reportedModels ?? [];

  const reportedDiffers =
    reported.length > 0 && !(reported.length === 1 && reported[0] === i.model);

  return reportedDiffers
    ? `${i.model} (reported: ${reported.join(", ")})`
    : i.model;
};

/** One row per invocation of each run, in the order the appendix prints them; the cells come from the same helpers. */
export const invocationRowsOf = (
  runs: readonly RunFacts[]
): InvocationRowValues[] =>
  runs.flatMap((run, index) =>
    run.invocations.map((i, attemptIndex): InvocationRowValues => ({
      run: index + 1,
      id: String(attemptIndex + 1),
      phase: appendixPhaseOf(run, i),
      platform: appendixPlatformOf(i),
      model: appendixModelOf(i),
      effort: hasText(i.effort)
        ? { state: "value", value: i.effort }
        : UNAVAILABLE_TEXT,
      durationMs:
        i.durationMs === undefined
          ? UNAVAILABLE_COUNT
          : { state: "exact", value: i.durationMs },
      outcome: appendixOutcomeCellOf(i),
    }))
  );
