import { REVIEW_KEY } from "./diagnostic-events.ts";
import type { RunFacts } from "./diagnostics-facts.ts";
import { DASH } from "./format.ts";

export const reviewSubjectKey = (key: string | undefined) =>
  key !== undefined && REVIEW_KEY.test(key) ? key : undefined;

/** The name of a phase; a review reads as its kind, numbered from the second review of that kind in the run, so no review key prints. */
export const phaseName = (run: RunFacts, key: string | undefined) => {
  const name = run.phases.find((p) => p.key === key)?.name;

  if (reviewSubjectKey(key) === undefined) {
    return name ?? DASH;
  }

  if (name === undefined) {
    return "review";
  }

  const ordinal =
    run.phases
      .filter((p) => p.name === name && reviewSubjectKey(p.key) !== undefined)
      .findIndex((p) => p.key === key) + 1;

  return ordinal > 1 ? `${name} ${ordinal}` : name;
};
