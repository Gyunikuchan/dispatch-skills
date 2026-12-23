// Derived views of a parsed plan for its consumers: a task writer slice and task Markdown.
import { PLAN_HEADINGS } from "./plan-schema.ts";
import type { ParsedPlan } from "./types.ts";

/** The focused selection a task writer receives; the full plan stays read-only context. */
export const selectTaskBrief = (plan: ParsedPlan, id: string) => {
  const task = plan.tasks.find((item) => item.id === id);

  return task
    ? {
        task,
        changes: plan.changes.filter((change) => change.task === id),
        criteria: plan.criteria.filter((criterion) =>
          task.criteria.includes(criterion.id)
        ),
      }
    : null;
};

type SelectedTaskBrief = NonNullable<ReturnType<typeof selectTaskBrief>>;

/** Shared context plus the authored Task Map header and the rows of task `id`, its direct prerequisites and its direct dependents, in authored order. */
export const writerPlanContext = (plan: ParsedPlan, id: string) => {
  const own = plan.tasks.find((task) => task.id === id);

  const near = plan.tasks.filter(
    (task) =>
      task === own ||
      own?.prerequisites.includes(task.id) === true ||
      task.prerequisites.includes(id)
  );

  const table = [plan.taskMapHead, ...near.map(({ row }) => row.source)];

  return [plan.sharedContext, [PLAN_HEADINGS.taskMap, "", ...table].join("\n")]
    .filter(Boolean)
    .join("\n\n");
};

/** The task section and its criteria, as authored: each criterion line followed by its indented fields. */
export const taskParts = ({ task, criteria }: SelectedTaskBrief) => ({
  section: task.source,
  criteria: criteria.map(({ source }) => source).join("\n"),
});

export const taskMarkdown = (brief: SelectedTaskBrief) => {
  const { section, criteria } = taskParts(brief);

  return [section, criteria].filter(Boolean).join("\n\n");
};
