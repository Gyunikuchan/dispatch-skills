// Derived views of a parsed plan for its consumers: task rows, a task writer slice and task Markdown.
import {
  isDetailWrapper,
  sectionRanges,
  structuralLines,
} from "./markdown-structure.ts";
import type { StructuralLine } from "./markdown-structure.ts";
import {
  planPathKey,
  splitTaskMapRow,
  taskIdCell,
  taskMapEntries,
} from "./plan-lint.ts";
import { PLAN_HEADINGS } from "./plan-schema.ts";
import type { ParsedPlan, PlanChange, PlanTask } from "./types.ts";

/** One row per task in Task Map order; Overlap names each written path that other tasks also write. */
export const taskMapRows = (plan: Pick<ParsedPlan, "tasks">) =>
  plan.tasks.map((task) => ({
    id: task.id,
    outcome: task.summary ? `${task.title} — ${task.summary}` : task.title,
    prerequisites: task.prerequisites,
    criteria: task.criteria,
    paths: task.paths,
    overlap: task.paths.flatMap((path) => {
      const tasks = plan.tasks
        .filter(
          (other) =>
            other !== task &&
            other.paths.some(
              (owned) => planPathKey(owned) === planPathKey(path)
            )
        )
        .map((other) => other.id);

      return tasks.length ? [{ path, tasks }] : [];
    }),
  }));

/** One human line per task in plan order: `T2 — title (after T1)` or `(start)`. */
export const taskExecutionSummary = (tasks: readonly PlanTask[]) =>
  tasks.map(
    (task) =>
      `${task.id} — ${task.title} (${task.prerequisites.length ? `after ${task.prerequisites.join(", ")}` : "start"})`
  );

const graphTask = (item: PlanTask) => ({ ...item, constraints: [] });

/** The focused selection a task writer receives; the full plan stays read-only context. */
export const selectTaskBrief = (plan: ParsedPlan, id: string) => {
  const task = plan.tasks.find((item) => item.id === id);

  if (!task) {
    return null;
  }

  // An overlapped path has one change entry per owning task; prefer the entry under this task's own heading.
  const next = Math.min(
    ...plan.tasks.map((item) => item.line).filter((line) => line > task.line)
  );

  const inTask = (change: PlanChange) =>
    change.line > task.line && change.line < next;

  return {
    task,
    changes: plan.changes.filter(
      (change) =>
        task.paths.includes(change.path) &&
        (inTask(change) ||
          !plan.changes.some(
            (other) => other.path === change.path && inTask(other)
          ))
    ),
    criteria: plan.criteria.filter((criterion) =>
      task.criteria.includes(criterion.id)
    ),
    prerequisites: plan.tasks
      .filter((item) => task.prerequisites.includes(item.id))
      .map(graphTask),
    dependents: plan.tasks
      .filter((item) => item.prerequisites.includes(task.id))
      .map(graphTask),
    summary: taskExecutionSummary(plan.tasks),
  };
};

/** Shared context plus the authored Task Map header and the rows of task `id`, its direct prerequisites and its direct dependents, in authored order. */
export const writerPlanContext = (plan: ParsedPlan, id: string) => {
  const near = new Set([
    id,
    ...(plan.tasks.find((task) => task.id === id)?.prerequisites ?? []),
    ...plan.tasks
      .filter((task) => task.prerequisites.includes(id))
      .map((task) => task.id),
  ]);

  // A parsed plan has exactly one Task Map; `parseTaskMap` refuses any other count.
  const entries = taskMapEntries(structuralLines(plan.governedText));

  const rows = entries.slice(2).filter((entry) => {
    const cell = splitTaskMapRow(entry.text)?.[0] ?? "";

    return near.has(taskIdCell(cell));
  });

  const table = [...entries.slice(0, 2), ...rows].map(
    (entry) => entry.original
  );

  return [plan.sharedContext, [PLAN_HEADINGS.taskMap, "", ...table].join("\n")]
    .filter(Boolean)
    .join("\n\n");
};

type SelectedTaskBrief = NonNullable<ReturnType<typeof selectTaskBrief>>;

/** Lines after `index` while they are blank or indented: the verification fields of a criterion line or fold entry. */
const fieldsAfter = (
  structural: readonly StructuralLine[],
  lines: readonly string[],
  index: number
) => {
  const fields: string[] = [];

  for (let next = index + 1; next < structural.length; next += 1) {
    const { text, fenced } = structural[next] ?? { text: "", fenced: false };

    if (text.trim() && !/^ {2,}/u.test(text)) {
      break;
    }

    if (fenced || (text.trim() && !isDetailWrapper(text))) {
      fields.push(lines[next] ?? "");
    }
  }

  return fields;
};

/** The task section and its criteria, as authored: each visible outcome line followed by the fields of its `Verification fields` fold entry (or the fields beneath it), without fold wrapper lines. */
export const taskParts = (source: string, selected: SelectedTaskBrief) => {
  const lines = source.split(/\r?\n/u);
  const structural = structuralLines(source);

  const taskEnd = structural.findIndex(
    (entry, i) => i >= selected.task.line && /^#{2,3} /u.test(entry.text)
  );

  const section = lines
    .slice(selected.task.line - 1, taskEnd === -1 ? undefined : taskEnd)
    .join("\n")
    .trim();

  const [range] = sectionRanges(structural, PLAN_HEADINGS.criteria);

  const criteria = selected.criteria
    .map((criterion) => {
      const header = new RegExp(
        String.raw`^[-*+]\s+\[${criterion.id}\](?:\s|$)`,
        "u"
      );

      const entries = range
        ? structural
            .slice(range.start, range.end)
            .flatMap((entry, offset) =>
              range.start + offset + 1 !== criterion.line &&
              header.test(entry.text)
                ? [range.start + offset]
                : []
            )
        : [];

      return [
        lines[criterion.line - 1] ?? "",
        ...[criterion.line - 1, ...entries].flatMap((i) =>
          fieldsAfter(structural, lines, i)
        ),
      ].join("\n");
    })
    .join("\n\n");

  return { section, criteria };
};

export const taskMarkdown = (source: string, brief: SelectedTaskBrief) => {
  const { section, criteria } = taskParts(source, brief);

  return [section, criteria].filter(Boolean).join("\n\n");
};
