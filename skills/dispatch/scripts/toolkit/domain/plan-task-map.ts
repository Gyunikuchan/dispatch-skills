import { defined } from "./defined.ts";
import {
  CRITERION_ID_SOURCE,
  isCriterionId,
  isTaskId,
  TASK_ID_SOURCE,
} from "./ids.ts";
import { sectionRanges } from "./markdown-structure.ts";
import type { StructuralLine } from "./markdown-structure.ts";
import type { AuthoredTaskRow } from "./plan-draft.ts";
import { splitTaskMapRow, taskIdCell, taskMapEntries } from "./plan-lint.ts";
import { lint, PLAN_HEADINGS } from "./plan-schema.ts";
import type { LintDefect } from "./types.ts";

type FailRow = (line: number | null, detail: string) => void;

const taskMapHeaderOk = (
  entries: readonly StructuralLine[],
  expected: readonly string[],
  failRow: FailRow
) => {
  const header = splitTaskMapRow(defined(entries[0]).text);

  if (
    !header ||
    header.length !== expected.length ||
    header.some((value, index) => value !== expected[index])
  ) {
    failRow(
      defined(entries[0]).line,
      "Task Map columns must be ID, Title, Outcome, Prerequisites, Criteria in that order."
    );

    return false;
  }

  const divider = splitTaskMapRow(defined(entries[1]).text);

  if (
    !divider ||
    divider.length !== expected.length ||
    divider.some((value) => !/^:?-{3,}:?$/u.test(value))
  ) {
    failRow(
      defined(entries[1]).line,
      "Task Map requires a Markdown delimiter row with five cells."
    );

    return false;
  }

  return true;
};

const taskMapList = (
  value: string,
  label: "Prerequisites" | "Criteria",
  noneAllowed: boolean,
  id: string,
  line: number,
  failRow: FailRow
) => {
  const text = value.trim();

  if (!text) {
    failRow(
      line,
      `Task ${id || "(blank)"} requires an explicit ${label} cell; use none only for an empty Prerequisites list.`
    );

    return [];
  }

  if (/^none$/iu.test(text)) {
    if (!noneAllowed) {
      failRow(
        line,
        `Task ${id || "(blank)"} Criteria cell must name at least one criterion.`
      );
    }

    return [];
  }

  const values = text
    .split(",")
    .map((item) => item.trim().replaceAll(/^`|`$/gu, "").toUpperCase());

  if (values.some((item) => !item)) {
    failRow(
      line,
      `Task ${id || "(blank)"} ${label} must be a comma-separated list of IDs.`
    );
  }

  const [isId, kind] =
    label === "Prerequisites"
      ? [isTaskId, `task IDs ${TASK_ID_SOURCE}`]
      : [isCriterionId, `criterion IDs ${CRITERION_ID_SOURCE}`];

  if (values.some((item) => !isId(item))) {
    failRow(line, `Task ${id || "(blank)"} ${label} must contain ${kind}.`);
  }

  return [...new Set(values.filter((item) => isId(item)))];
};

export const parseTaskMap = (
  lines: readonly StructuralLine[],
  out: LintDefect[]
) => {
  const ranges = sectionRanges(lines, PLAN_HEADINGS.taskMap);

  if (ranges.length !== 1 || !ranges[0]) {
    out.push(
      lint(
        "task-map",
        ranges[0] ? (lines[ranges[0].start]?.line ?? null) : null,
        "Expected exactly one ## Task Map section with the authored task table."
      )
    );

    return [];
  }

  const [range] = ranges;
  const entries = taskMapEntries(lines);

  const failRow: FailRow = (line, detail): void => {
    out.push(lint("task-map", line, detail));
  };

  if (entries.length < 2) {
    failRow(
      lines[range.start]?.line ?? null,
      "Task Map requires one header, one delimiter, and at least one task row."
    );

    return [];
  }

  const expected = ["ID", "Title", "Outcome", "Prerequisites", "Criteria"];

  if (!taskMapHeaderOk(entries, expected, failRow)) {
    return [];
  }

  if (entries.length === 2) {
    failRow(
      defined(entries[1]).line,
      "Task Map requires at least one task row."
    );

    return [];
  }

  const rows: AuthoredTaskRow[] = [];
  const seen = new Set<string>();

  for (const entry of entries.slice(2)) {
    const cells = splitTaskMapRow(entry.text);

    if (!cells || cells.length !== expected.length) {
      failRow(
        entry.line,
        String.raw`Task Map rows require exactly five cells; escape literal pipes as \|, including inside inline code.`
      );
      continue;
    }

    const id = taskIdCell(defined(cells[0]));
    const title = defined(cells[1]).trim();
    const outcome = defined(cells[2]).trim();

    if (!isTaskId(id)) {
      failRow(entry.line, `Task Map ID must use ${TASK_ID_SOURCE}.`);
    }

    for (const [name, cell] of [
      ["Title", title],
      ["Outcome", outcome],
    ] as const) {
      if (!cell) {
        failRow(
          entry.line,
          `Task ${id || "(blank)"} requires a nonempty ${name} cell.`
        );
      }
    }

    if (seen.has(id)) {
      out.push(
        lint(
          "duplicate-id",
          entry.line,
          `Task Map contains duplicate task ${id}.`
        )
      );
    }

    seen.add(id);

    rows.push({
      id,
      title,
      outcome,
      prerequisites: taskMapList(
        defined(cells[3]),
        "Prerequisites",
        true,
        id,
        entry.line,
        failRow
      ),
      criteria: taskMapList(
        defined(cells[4]),
        "Criteria",
        false,
        id,
        entry.line,
        failRow
      ),
      line: entry.line,
    });
  }

  return rows;
};
