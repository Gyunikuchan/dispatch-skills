import { defined } from "./defined.ts";
import { isFillerNote } from "./document-lint.ts";
import { TASK_ID_SOURCE } from "./ids.ts";
import {
  cellSpans,
  sectionRanges,
  splitRow,
  structuralLines,
} from "./markdown-structure.ts";
import type { StructuralLine } from "./markdown-structure.ts";
import { CHANGE_NOTE, lint, PLAN_HEADINGS } from "./plan-schema.ts";
import { toPosixPath } from "./relative-path.ts";
import type {
  ChangeAction,
  LintDefect,
  ParsedPlan,
  PlanCriterion,
} from "./types.ts";

// SECTION: Paths

/** Portable workspace-relative POSIX path, or the rejection reason. */
export const normalizePlanPath = (raw: string) => {
  const trimmed = raw.trim();

  const rawPath =
    /^`(?<cap1>[^`]+)`.*$/u.exec(trimmed)?.[1] ?? /^\S+/u.exec(trimmed)?.[0];

  if (rawPath === undefined || rawPath === "") {
    return { path: null, reason: "empty" };
  }

  if (rawPath.includes("\\")) {
    return { path: null, reason: "backslash" };
  }

  // NOTE: drive-qualified (`C:/x`, `C:x`) and home (`~`) forms escape the workspace on resolve.
  if (
    rawPath.startsWith("/") ||
    /^[A-Za-z]:/u.test(rawPath) ||
    rawPath.startsWith("~")
  ) {
    return { path: null, reason: "absolute" };
  }

  const segments = rawPath.replace(/^\.\/+/u, "").split("/");

  if (segments.includes("..")) {
    return { path: null, reason: "parent-segment" };
  }

  const normalized = segments
    .filter((segment) => segment !== "" && segment !== ".")
    .join("/");

  return normalized
    ? { path: normalized, reason: null }
    : { path: null, reason: "empty" };
};

// NOTE: case-insensitive filesystems make case variants one file, so path ownership and overlap checks compare this key.
export const planPathKey = (planPath: string) => planPath.toLowerCase();

const LISTED_PATH = /^(?<cap1>`[^`]+`|[^\s,`]+)\s*,\s*/u;

/** Paths named by a change heading; only [DELETE] may group comma-separated paths, each bare or backticked. */
export const headingPaths = (action: ChangeAction, text: string) => {
  const parts: string[] = [];
  let rest = text.trim();

  // A comma ends a path only directly after it, so a trailing note after the last path may hold commas.
  for (
    let match = LISTED_PATH.exec(rest);
    match;
    match = LISTED_PATH.exec(rest)
  ) {
    parts.push(match[1] ?? "");
    rest = rest.slice(match[0].length);
  }

  parts.push(rest);

  if (parts.length > 1 && action !== "DELETE") {
    return {
      error: `List one path per [${action}] heading; only [DELETE] may group comma-separated paths. Split "${text.trim()}".`,
    };
  }

  return { paths: parts.map((part) => normalizePlanPath(part)) };
};

// SECTION: Plan structure

export const TASK_HEADING = new RegExp(
  String.raw`^###\s+(?<cap1>${TASK_ID_SOURCE})\s+[—–-]\s+(?<cap2>\S.*?)\s*$`,
  "u"
);

export const ACTION_HEADING =
  /^####\s+\[(?<cap1>NEW|MODIFY|DELETE|GENERATED)\]\s+(?<cap2>.+?)\s*$/u;

/** Normalize only task-owned file entries and their detail indentation. */
export const taskStructuralView = (lines: readonly StructuralLine[]) => {
  let task = false;
  let nested = false;

  return lines.map((entry) => {
    let { text } = entry;

    if (/^##\s/u.test(text)) {
      task = false;
      nested = false;
    }

    if (/^###\s/u.test(text)) {
      task = TASK_HEADING.test(text);
      nested = false;
    }

    if (task && /^- ####\s+\[/u.test(text)) {
      text = text.slice(2);
      nested = true;
    } else if (/^####\s/u.test(text)) {
      nested = false;
    } else if (
      nested &&
      (/^ {2}[-*+]\s/u.test(text) || /^ {4,}\S/u.test(text))
    ) {
      text = text.slice(2);
    }

    return { ...entry, text };
  });
};

/** The nonblank lines of the first Task Map section: its header, its delimiter, then its rows. */
export const taskMapEntries = (lines: readonly StructuralLine[]) => {
  const [map] = sectionRanges(lines, PLAN_HEADINGS.taskMap);

  return map
    ? lines.slice(map.start + 1, map.end).filter((entry) => entry.text.trim())
    : [];
};

/** The cells of a Task Map row, or null when the line is not a pipe-delimited row. */
export const splitTaskMapRow = (source: string) => {
  const row = source.trim();

  return row.startsWith("|") && row.endsWith("|") ? splitRow(row) : null;
};

/** A Task Map ID cell as the parser keys it: no code ticks, upper case. */
export const taskIdCell = (cell: string) =>
  cell.replaceAll(/^`|`$/gu, "").trim().toUpperCase();

// SECTION: Plan lint

export const PROSE_PLACEHOLDER = /\b(?:TODO|TBD|implement later|fill in)\b/iu;

/** A summary table that repeats Task Map IDs duplicates the map; the summary should link the map instead. */
export const lintGlanceRestatesTaskMap = (
  lines: readonly StructuralLine[],
  rows: readonly { id: string }[],
  out: LintDefect[]
) => {
  const [range] = sectionRanges(lines, PLAN_HEADINGS.glance);
  const ids = new Set(rows.map((row) => row.id));

  for (const entry of range ? lines.slice(range.start + 1, range.end) : []) {
    const first = entry.fenced
      ? undefined
      : (() => {
          const cell = splitTaskMapRow(entry.text)?.[0];

          return cell === undefined ? undefined : taskIdCell(cell);
        })();

    if (first !== undefined && first !== "" && ids.has(first)) {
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

/** A direct Automated Tests entry: one bullet that holds only an inline-code command. */
export const AUTOMATED_ENTRY = /^-\s+`(?<cap1>[^`]+)`\s*$/u;

/** The Automated Tests entry that names the criterion `Check:` commands as the plan's automated tests. */
export const COVERED_BY_CRITERIA = /^-\s+Covered by criteria\s*$/u;

const checkCommands = (criteria: readonly PlanCriterion[]) =>
  new Set(
    criteria.flatMap((criterion) =>
      criterion.verify.map((item) => item.command)
    )
  );

export const lintAutomatedDuplicates = (
  verification: Pick<
    ParsedPlan["verification"],
    "automated" | "automatedLines"
  >,
  criteria: readonly PlanCriterion[],
  out: LintDefect[]
) => {
  const verifies = checkCommands(criteria);

  for (const [index, command] of verification.automated.entries()) {
    if (verifies.has(command)) {
      out.push(
        lint(
          "automated-test-duplicates-check",
          verification.automatedLines[index] ?? null,
          `Automated test \`${command}\` repeats a criterion Check command; list only extra commands.`
        )
      );
    }
  }
};

/** `- Covered by criteria` stands only on at least one criterion `Check:`. */
export const lintCoveredByCriteria = (
  line: number | null,
  criteria: readonly PlanCriterion[],
  out: LintDefect[]
) => {
  if (line !== null && checkCommands(criteria).size === 0) {
    out.push(
      lint(
        "automated-tests-unavailable",
        line,
        "Covered by criteria names criterion Check commands as the automated tests, but no criterion has a Check."
      )
    );
  }
};

export const lintNotes = (
  lines: readonly StructuralLine[],
  out: LintDefect[]
) => {
  const [range] = sectionRanges(lines, PLAN_HEADINGS.changes);

  if (!range) {
    return;
  }

  let current: string | null = null;

  const notes = taskStructuralView(lines)
    .slice(range.start + 1, range.end)
    .flatMap((entry) => {
      current = ACTION_HEADING.exec(entry.text)?.[1] ?? current;

      const note = CHANGE_NOTE.exec(entry.text)?.[1]?.trim();

      return note !== undefined && note !== ""
        ? [{ note, line: entry.line, action: current }]
        : [];
    });

  for (const [index, { note, line, action }] of notes.entries()) {
    const siblings = notes.filter((_item, other) => other !== index);
    const intrinsic = isFillerNote(note);

    if (
      !intrinsic &&
      !isFillerNote(
        note,
        siblings.map((item) => item.note)
      )
    ) {
      continue;
    }

    // A note shared by separate [DELETE] entries belongs on one grouped heading.
    const grouping =
      action === "DELETE" &&
      !intrinsic &&
      isFillerNote(
        note,
        siblings
          .filter((item) => item.action === "DELETE")
          .map((item) => item.note)
      );

    const reason = intrinsic ? "is filler" : "repeats a sibling note";
    out.push(
      lint(
        "filler-note",
        line,
        `Change note "${note}" ${reason}; say what changes in this file${grouping ? "; group these [DELETE] paths under one heading" : ""}.`
      )
    );
  }
};

// SECTION: Test paths

// Common test-path conventions; a hint only. Declared `Tests:` drive decisions.
const TEST_PATH =
  /(?:^|\/)(?:tests?|__tests__|specs?)\/|[._-](?:test|spec)s?\.[^/]+$|(?:^|\/)test_[^/]+\.[^/]+$/iu;

export const isTestPath = (value: string) => TEST_PATH.test(value);

// Paths under these segments look like support files: the `criterion-check-tests` lint skips them, and the test-cleanup binding in `evidence.ts` keeps them.
export const TEST_SUPPORT_PATH = /(?:^|\/)(?:fixtures|helpers|mocks)\//iu;

/** A test-like support path (fixture, helper, mock), which the `criterion-check-tests` lint exempts. */
export const isTestSupportPath = (value: string) =>
  isTestPath(value) && TEST_SUPPORT_PATH.test(value);

const unquote = (value: string) => value.replaceAll(/^[`'"]+|[`'"]+$/gu, "");

/** Path-like tokens of a Check command; whitespace inside quotes does not split, so a quoted path with a space stays whole. */
export const checkPathTokens = (command: string) =>
  (command.match(/(?:"[^"]*"|'[^']*'|\S)+/gu) ?? []).map((token) => {
    const value = unquote(unquote(token).replace(/^--[^=\s]+=/u, ""));

    return toPosixPath(value).replace(/^\.\//u, "");
  });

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
export const syncTaskMapTitles = (parts: string[]) => {
  const lines = structuralLines(parts.join(""));
  const titles = taskHeadingTitles(lines);
  const fixed: string[] = [];

  for (const entry of taskMapEntries(lines).slice(2)) {
    const cells = splitTaskMapRow(entry.text) ?? [];
    const [rawId = "", current] = cells;
    const id = taskIdCell(rawId);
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

  return fixed;
};

/** Drops each direct Automated Tests entry that a criterion `Check:` repeats; keeps the section when that would empty it. */
export const dropRepeatedAutomated = (parts: string[], plan: ParsedPlan) => {
  const { automated, automatedLines, none } = plan.verification;
  const verifies = checkCommands(plan.criteria);

  const repeated = automated.flatMap((command, index) =>
    verifies.has(command) ? [{ command, line: automatedLines[index] }] : []
  );

  if (repeated.length === automated.length && none === null) {
    return [];
  }

  for (const { line } of repeated) {
    if (line !== undefined) {
      parts[line - 1] = "";
    }
  }

  return repeated.map(
    ({ command }) =>
      `Automated Tests entry \`${command}\` removed; a criterion Check repeats it`
  );
};
