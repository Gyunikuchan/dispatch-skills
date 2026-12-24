import { hasBehaviour, isFillerNote } from "./document-lint.ts";
import type { LintDefect } from "./document-lint.ts";
import { CODE_SPAN } from "./markdown-structure.ts";
import { planPathKey } from "./plan-paths.ts";
import { lint, PROSE_PLACEHOLDER } from "./plan-schema.ts";
import type { AuthoredTaskRow } from "./plan-task-map.ts";
import { prerequisiteGraph } from "./prerequisite-graph.ts";
import type {
  PlanChange,
  PlanCriterion,
  PlanTask,
  TaskSection,
} from "./types.ts";

/** The tasks in Task Map order: each row completes the section that carries its ID. */
export const joinTaskMap = (
  sections: readonly TaskSection[],
  rows: readonly AuthoredTaskRow[],
  out: LintDefect[]
) => {
  const tasks: PlanTask[] = [];

  for (const { id, title, line, source, ...row } of rows) {
    const matches = sections.filter((section) => section.id === id);
    const [section] = matches;

    for (const match of matches) {
      if (match.title !== title) {
        out.push(
          lint(
            "task-map-title",
            line,
            `Task Map title for ${id} differs from its Proposed Changes heading "${match.title}"; lint run --fix syncs it.`
          )
        );
      }
    }

    if (section) {
      tasks.push({
        ...section,
        summary: row.outcome,
        prerequisites: row.prerequisites,
        criteria: row.criteria,
        row: { line, source },
      });
    } else {
      out.push(
        lint(
          "task-map",
          line,
          `Task Map row ${id} has no matching Proposed Changes task.`
        )
      );
    }
  }

  for (const { id, line } of sections) {
    if (!rows.some((row) => row.id === id)) {
      out.push(lint("task-map", line, `Task ${id} has no Task Map row.`));
    }
  }

  return tasks;
};

export const lintTaskSections = (
  sections: readonly TaskSection[],
  out: LintDefect[]
) => {
  const seen = new Set<string>();

  for (const task of sections) {
    if (seen.has(task.id)) {
      out.push(lint("duplicate-id", task.line, `Duplicate task ${task.id}.`));
    } else {
      seen.add(task.id);
    }

    if (!task.paths.length) {
      out.push(
        lint(
          "task-ownership",
          task.line,
          `Task ${task.id} owns no file change.`
        )
      );
    }
  }
};

export const lintTasks = (
  tasks: readonly PlanTask[],
  changes: readonly PlanChange[],
  criteria: readonly PlanCriterion[],
  out: LintDefect[]
) => {
  const byId = new Map(tasks.map((task) => [task.id, task]));

  for (const task of tasks) {
    const prose = task.summary.replaceAll(CODE_SPAN, "");

    if (
      !prose.trim() ||
      PROSE_PLACEHOLDER.test(prose) ||
      isFillerNote(task.summary)
    ) {
      out.push(
        lint(
          "task-summary",
          task.row.line,
          `Task ${task.id} requires a meaningful plain-language Outcome in its Task Map row.`
        )
      );
    }

    if (!hasBehaviour(task.behaviour)) {
      out.push(
        lint(
          "task-behaviour",
          task.line,
          `Task ${task.id} requires a behavioural bullet before its details.`
        )
      );
    }

    for (const id of task.prerequisites) {
      if (id === task.id || !byId.has(id)) {
        out.push(
          lint(
            "missing-prerequisite",
            task.row.line,
            `Task ${task.id} lists ${id === task.id ? "itself" : `unknown task ${id}`} in its Task Map Prerequisites cell.`
          )
        );
      }
    }
  }

  const { ancestors, cycles } = prerequisiteGraph(
    new Map(
      [...byId].map(([id, task]) => [
        id,
        task.prerequisites.filter((prerequisite) => prerequisite !== id),
      ])
    )
  );

  for (const id of cycles) {
    out.push(
      lint(
        "cycle",
        byId.get(id)?.line ?? null,
        `Task ${id} is part of a prerequisite cycle in the Task Map.`
      )
    );
  }

  lintTaskCriteria(tasks, criteria, out);
  lintGeneratedInputs(byId, changes, ancestors, out);

  lintOverlaps(tasks, ancestors, out);
};

const lintGeneratedInputs = (
  byId: ReadonlyMap<string, PlanTask>,
  changes: readonly PlanChange[],
  ancestors: ReadonlyMap<string, ReadonlySet<string>>,
  out: LintDefect[]
) => {
  for (const { path, inputs, task } of changes) {
    for (const input of inputs) {
      // An input no task writes is a pre-existing file; a self-written input needs no ordering.
      const writers = changes.filter(
        (change) => planPathKey(change.path) === planPathKey(input)
      );

      const [producer] = writers;
      const line = byId.get(task)?.line ?? null;

      if (writers.some(({ action }) => action === "DELETE")) {
        out.push(
          lint(
            "generated-inputs",
            line,
            `Task ${task} generates ${path} from ${input}, which the plan deletes.`
          )
        );
      } else if (
        producer &&
        producer.task !== task &&
        ancestors.get(task)?.has(producer.task) !== true
      ) {
        out.push(
          lint(
            "generated-inputs",
            line,
            `Task ${task} generates ${path} from ${input}, produced by ${producer.task}; add ${producer.task} to its Task Map Prerequisites cell as a direct or transitive prerequisite.`
          )
        );
      }
    }
  }
};

/** Write paths shared by tasks with no transitive Task Map prerequisite path warn unless either task justifies them with Overlap:. */
const lintUnjustifiedOverlaps = (
  tasks: readonly PlanTask[],
  owned: readonly ReadonlyMap<string, string>[],
  out: LintDefect[]
) => {
  for (const [index, task] of tasks.entries()) {
    for (const { path, line } of task.overlaps) {
      if (owned[index]?.has(planPathKey(path)) !== true) {
        out.push(
          lint(
            "task-overlap",
            line,
            `Task ${task.id} justifies an overlap on "${path}", which it does not write.`
          )
        );
      }
    }
  }
};

const lintSharedPaths = (
  tasks: readonly PlanTask[],
  ancestors: ReadonlyMap<string, ReadonlySet<string>>,
  owned: readonly ReadonlyMap<string, string>[],
  justified: readonly ReadonlySet<string>[],
  out: LintDefect[]
) => {
  for (const [i, first] of tasks.entries()) {
    for (const [j, second] of tasks.entries()) {
      if (
        j <= i ||
        ancestors.get(first.id)?.has(second.id) === true ||
        ancestors.get(second.id)?.has(first.id) === true
      ) {
        continue;
      }

      for (const [folded, path] of owned[i] ?? []) {
        const other = owned[j]?.get(folded);

        if (
          other === undefined ||
          justified[i]?.has(folded) === true ||
          justified[j]?.has(folded) === true
        ) {
          continue;
        }

        const alias = other === path ? "" : ` (as "${other}" in ${second.id})`;

        out.push(
          lint(
            "overlap",
            second.line,
            `Tasks ${first.id} and ${second.id} both write "${path}"${alias} with no prerequisite path between them; add an entry to Task Map Prerequisites, merge the tasks, or add "- Overlap: ${path} — <reason>".`
          )
        );
      }
    }
  }
};

const lintOverlaps = (
  tasks: readonly PlanTask[],
  ancestors: ReadonlyMap<string, ReadonlySet<string>>,
  out: LintDefect[]
) => {
  const owned = tasks.map(
    (task) =>
      new Map(task.paths.map((path) => [planPathKey(path), path] as const))
  );

  const justified = tasks.map(
    (task) => new Set(task.overlaps.map(({ path }) => planPathKey(path)))
  );

  lintUnjustifiedOverlaps(tasks, owned, out);

  lintSharedPaths(tasks, ancestors, owned, justified, out);
};

const lintTaskCriteria = (
  tasks: readonly PlanTask[],
  criteria: readonly PlanCriterion[],
  out: LintDefect[]
) => {
  const known = new Map(criteria.map((criterion) => [criterion.id, criterion]));
  const owner = new Map<string, string>();

  for (const task of tasks) {
    const { line } = task.row;

    if (!task.criteria.length) {
      out.push(
        lint(
          "task-criteria",
          line,
          `Task ${task.id} requires one or more acceptance criteria in its Task Map Criteria cell.`
        )
      );
    }

    for (const id of task.criteria) {
      const criterion = known.get(id);

      if (!criterion) {
        out.push(
          lint(
            "task-criteria",
            line,
            `Task ${task.id} names unknown criterion ${id}.`
          )
        );
        continue;
      }

      const prior = owner.get(id);

      if (prior !== undefined) {
        out.push(
          lint(
            "task-criteria",
            line,
            `Criterion ${id} is mapped to both ${prior} and ${task.id}; use - Integration: <reason> for a cross-task criterion.`
          )
        );
        continue;
      }

      owner.set(id, task.id);

      if (criterion.integration !== null) {
        out.push(
          lint(
            "task-criteria",
            criterion.line,
            `Criterion ${id} is mapped to ${task.id} and marked Integration; choose one.`
          )
        );
      }
    }
  }

  if (!tasks.length) {
    return;
  }

  for (const criterion of criteria) {
    if (owner.has(criterion.id)) {
      continue;
    }

    if (criterion.integration === null) {
      out.push(
        lint(
          "task-criteria",
          criterion.line,
          `Criterion ${criterion.id} maps to no Task Map row; add it to a task's Criteria cell or provide Integration: <reason>.`
        )
      );
    } else if (!criterion.integration.trim()) {
      out.push(
        lint(
          "task-criteria",
          criterion.line,
          `Integration criterion ${criterion.id} requires a reason.`
        )
      );
    }
  }
};
