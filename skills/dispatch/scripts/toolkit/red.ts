import fs from "node:fs";
import path from "node:path";

import { statePath } from "../lib/session-paths.ts";
import type { ParsedPlan, PlanCriterion } from "./domain/types.ts";
import { readStoredJson } from "./review-state.ts";

/** One writer launch's report file; `brief render` names it and `land` reads it. */
export const writerReportFile = (
  session: string,
  task: string,
  launch: number | undefined
) => statePath(session, "briefs", `${task}-${launch}.report.md`);

/** One writer launch's RED capture directory; the capture script writes `<criterion><RED_EXIT_EXT>` there. */
export const redLogDir = (
  session: string,
  task: string,
  launch: number | undefined
) => statePath(session, "briefs", `${task}-${launch}.red`);

export const RED_EXIT_EXT = ".exit";

/** The task criteria that need an observed RED failure: red evidence, a RED command and no recorded exception. */
export const redCriteria = (plan: ParsedPlan, task: string) => {
  const owned = plan.tasks.find((candidate) => candidate.id === task);

  return plan.criteria.filter(
    (c): c is PlanCriterion & { red: string } =>
      owned?.criteria.includes(c.id) === true &&
      c.evidence === "red" &&
      c.red !== null &&
      c.red !== "" &&
      (c.redException === null || c.redException === "")
  );
};

export const redGaps = (input: {
  plan: ParsedPlan;
  task: string;
  changed: readonly string[];
  report?: string | undefined;
  redExits?: ReadonlyMap<string, number | null>;
}) => {
  const lines = (input.report ?? "").split(/\r?\n/u);
  const start = lines.indexOf("## Observed RED failures");

  const section =
    start === -1
      ? ""
      : (lines
          .slice(start + 1)
          .join("\n")
          .split(/^#{1,2} /mu)[0] ?? "");

  return redCriteria(input.plan, input.task)
    .filter((c) => {
      const status = input.redExits?.get(c.id);

      return !(Number.isInteger(status) && status !== 0);
    })
    .filter(
      (c) =>
        !new RegExp(`(?:^|[^A-Za-z0-9])${c.id}(?:$|[^A-Za-z0-9])`, "u").test(
          section
        ) && !c.tests.some((file) => section.includes(file))
    )
    .map((c) => ({
      criterion: c.id,
      line: c.line,
      testsTouched: c.tests.some((file) => input.changed.includes(file)),
    }));
};

/** Reads one launch's writer report and RED wrapper exits from `.state/briefs`, then returns its RED gaps. */
export const launchRedGaps = (input: {
  session: string;
  plan: ParsedPlan;
  task: string;
  launch: number | undefined;
  changed: readonly string[];
}) => {
  const reportFile = writerReportFile(input.session, input.task, input.launch);
  const logDir = redLogDir(input.session, input.task, input.launch);
  const redExits = new Map<string, number | null>();

  for (const criterion of redCriteria(input.plan, input.task)) {
    let wrapper: { status?: unknown } | null;

    try {
      wrapper = readStoredJson<{ status?: unknown }>(
        path.join(logDir, `${criterion.id}${RED_EXIT_EXT}`)
      );
    } catch (error) {
      // A torn wrapper file counts as no observed failure.
      if (error instanceof SyntaxError) {
        continue;
      }

      throw error;
    }

    if (
      wrapper &&
      (typeof wrapper.status === "number" || wrapper.status === null)
    ) {
      redExits.set(criterion.id, wrapper.status);
    }
  }

  return redGaps({
    plan: input.plan,
    task: input.task,
    changed: input.changed,
    report: fs.existsSync(reportFile)
      ? fs.readFileSync(reportFile, "utf-8")
      : undefined,
    redExits,
  });
};
