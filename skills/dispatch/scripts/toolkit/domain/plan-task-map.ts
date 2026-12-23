import { defined } from "./defined.ts";
import type { LintDefect } from "./document-lint.ts";
import {
  CRITERION_ID_SOURCE,
  isCriterionId,
  isTaskId,
  TASK_ID_SOURCE,
} from "./ids.ts";
import {
  cellSpans,
  sectionRanges,
  splitRow,
  structuralLines,
} from "./markdown-structure.ts";
import type { StructuralLine } from "./markdown-structure.ts";
import { lint, PLAN_HEADINGS, TASK_HEADING } from "./plan-schema.ts";

const COLUMNS = ["ID", "Title", "Outcome", "Prerequisites", "Criteria"];

export interface AuthoredTaskRow {
  id: string;
  title: string;
  outcome: string;
  prerequisites: string[];
  criteria: string[];
  line: number;
  source: string;
}

/** The nonblank lines of the first Task Map section: its header, its delimiter, then its rows. */
const taskMapEntries = (lines: readonly StructuralLine[]) => {
  const [map] = sectionRanges(lines, PLAN_HEADINGS.taskMap);

  return map
    ? lines.slice(map.start + 1, map.end).filter((entry) => entry.text.trim())
    : [];
};

/** The cells of a Task Map row, or null when the line is not a pipe-delimited row. */
const rowCells = (source: string) => {
  const row = source.trim();

  return row.startsWith("|") && row.endsWith("|") ? splitRow(row) : null;
};

/** A Task Map ID cell as the parser keys it: no code ticks, upper case. */
const idCell = (cell: string) =>
  cell.replaceAll(/^`|`$/gu, "").trim().toUpperCase();

type FailRow = (line: number | null, detail: string) => void;

const taskMapHeaderOk = (
  entries: readonly StructuralLine[],
  failRow: FailRow
) => {
  const header = rowCells(defined(entries[0]).text);

  if (
    !header ||
    header.length !== COLUMNS.length ||
    header.some((value, index) => value !== COLUMNS[index])
  ) {
    failRow(
      defined(entries[0]).line,
      `Task Map columns must be ${COLUMNS.join(", ")} in that order.`
    );

    return false;
  }

  const divider = rowCells(defined(entries[1]).text);

  if (
    !divider ||
    divider.length !== COLUMNS.length ||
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

  const values = text.split(",").map((item) => idCell(item.trim()));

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

/** The authored header and delimiter rows, and each task row; `rows` is empty when the table is unusable. */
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

    return { head: "", rows: [] };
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

    return { head: "", rows: [] };
  }

  if (!taskMapHeaderOk(entries, failRow)) {
    return { head: "", rows: [] };
  }

  if (entries.length === 2) {
    failRow(
      defined(entries[1]).line,
      "Task Map requires at least one task row."
    );

    return { head: "", rows: [] };
  }

  const rows: AuthoredTaskRow[] = [];
  const seen = new Set<string>();

  for (const entry of entries.slice(2)) {
    const cells = rowCells(entry.text);

    if (!cells || cells.length !== COLUMNS.length) {
      failRow(
        entry.line,
        String.raw`Task Map rows require exactly five cells; escape literal pipes as \|, including inside inline code.`
      );
      continue;
    }

    const id = idCell(defined(cells[0]));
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
      source: entry.original,
    });
  }

  return {
    head: entries
      .slice(0, 2)
      .map(({ original }) => original)
      .join("\n"),
    rows,
  };
};

/** A summary table that repeats Task Map IDs duplicates the map; the summary should link the map instead. */
export const lintGlanceRestatesTaskMap = (
  lines: readonly StructuralLine[],
  rows: readonly { id: string }[],
  out: LintDefect[]
) => {
  const [range] = sectionRanges(lines, PLAN_HEADINGS.glance);
  const ids = new Set(rows.map((row) => row.id));

  for (const entry of range ? lines.slice(range.start + 1, range.end) : []) {
    const first = idCell(rowCells(entry.text)?.[0] ?? "");

    if (first !== "" && ids.has(first)) {
      out.push(
        lint(
          "glance-restates-task-map",
          entry.line,
          `## At a Glance table row ${first} restates a Task Map row; link ## Task Map instead of repeating it.`
        )
      );
    }
  }
};

// SECTION: Plan fixes

const taskHeadingTitles = (lines: readonly StructuralLine[]) => {
  const [changes] = sectionRanges(lines, PLAN_HEADINGS.changes);
  const titles = new Map<string, string>();

  for (const entry of lines.slice(changes?.start ?? 0, changes?.end ?? 0)) {
    const match = TASK_HEADING.exec(entry.text);

    if (match?.[1] !== undefined && match[2] !== undefined) {
      titles.set(match[1], match[2]);
    }
  }

  return titles;
};

/** Replaces the Task Map title of each row with its `### T<n> — <title>` heading's title; other cells keep their bytes. */
export const syncTaskMapTitles = (source: string) => {
  const parts = source.split("\n");
  const lines = structuralLines(source);
  const titles = taskHeadingTitles(lines);
  const fixed: string[] = [];

  for (const entry of taskMapEntries(lines).slice(2)) {
    const cells = rowCells(entry.text) ?? [];
    const [rawId = "", current] = cells;
    const id = idCell(rawId);
    const heading = titles.get(id);
    const [, span] = cellSpans(entry.original);

    // NOTE: a row whose raw line differs from its structural text (inline comment) stays untouched; the parse refusal then names it.
    if (
      heading === undefined ||
      span === undefined ||
      current === heading ||
      entry.original !== entry.text
    ) {
      continue;
    }

    const original = defined(parts[entry.line - 1]);
    const [from, to] = span;
    const title = heading.replaceAll("|", "\\|");
    parts[entry.line - 1] =
      `${original.slice(0, from)} ${title} ${original.slice(to)}`;
    fixed.push(`Task Map ${id} title "${current}" -> "${heading}"`);
  }

  return { source: parts.join("\n"), fixed };
};
