import { defined } from "./defined.ts";
import {
  boxValues,
  documentTitle,
  governedText,
  lintDocumentShell,
  parseSummaryBox,
  RESOLUTION_HEADING,
  SPEC_PIN_VALUE,
} from "./document-lint.ts";
import {
  criterionHeading,
  CRITERION_ID_SOURCE,
  FINDING_ID_SOURCE,
  isCriterionId,
  isRequirementId,
  isTaskId,
  TASK_ID_SOURCE,
} from "./ids.ts";
import {
  isDetailOpen,
  isDetailWrapper,
  sectionRanges,
  structuralLines,
  subsectionRanges,
} from "./markdown-structure.ts";
import type { StructuralLine } from "./markdown-structure.ts";
import type { AuthoredTaskRow, Criterion, DraftTask } from "./plan-draft.ts";
import { joinTaskMap, lintTaskSections, lintTasks } from "./plan-graph.ts";
import {
  ACTION_HEADING,
  AUTOMATED_ENTRY,
  COVERED_BY_CRITERIA,
  TASK_HEADING,
  PROSE_PLACEHOLDER,
  checkPathTokens,
  headingPaths,
  isTestPath,
  isTestSupportPath,
  lintAutomatedDuplicates,
  lintCoveredByCriteria,
  lintGlanceRestatesTaskMap,
  normalizePlanPath,
  planPathKey,
  splitTaskMapRow,
  taskIdCell,
  taskMapEntries,
  taskStructuralView,
} from "./plan-lint.ts";
import {
  AGENT_CONSTRAINTS_HEADING,
  AUTOMATED_TESTS_HEADING,
  CHANGE_NOTE,
  DESIGN_PIN_VALUE,
  lint,
  MANUAL_VERIFICATION_HEADING,
  PLAN_HEADINGS,
  PLAN_SCHEMA,
  TRACEABILITY_HEADING,
} from "./plan-schema.ts";
import { skipsToolEvidence } from "./types.ts";
import type {
  ChangeAction,
  EvidenceClass,
  LintDefect,
  ParsedPlan,
  PlanChange,
} from "./types.ts";

const CHANGE_ACTIONS: readonly ChangeAction[] = [
  "NEW",
  "MODIFY",
  "DELETE",
  "GENERATED",
];

// SECTION: Plan parse

const TASK_FIELD =
  /^[-*+]\s+(?<cap1>Outcome|Prerequisites|Criteria):\s*(?<cap2>.*?)\s*$/iu;

const CONSTRAINT_FIELD = /^[-*+]\s+Constraints:\s*(?<cap1>.*?)\s*$/iu;
const OVERLAP_FIELD = /^[-*+]\s+Overlap:\s*(?<cap1>.*?)\s*$/iu;
const MARKER_HEADING = /^####\s+\[(?<cap1>[A-Z][A-Z-]*)\]\s+\S/u;
const EXCLUDED_CHANGE_PATH = /^(?:\.git|\.scratch)(?:\/|$)/u;

const EVIDENCE: readonly EvidenceClass[] = ["check", "review", "inspect"];

const CRITERION_FIELDS = [
  "Satisfies",
  "Changes",
  "Tests",
  "Check",
  "Evidence",
  "Parallel",
  "Review",
  "Enforcement infeasibility",
  "Integration",
];

const CRITERION_FIELD_NAME =
  /^ {2,}[-*+] (?<cap1>[A-Za-z][A-Za-z -]*):(?:\s|$)/u;

/** Matches any plan-defined ID as a whole token, case-insensitively; null when the plan defines none. */
const planIdPattern = (ids: readonly string[]) => {
  if (!ids.length) {
    return null;
  }

  const escaped = ids.map((id) =>
    id.replaceAll(/[.*+?^${}()|[\]\\]/gu, String.raw`\$&`)
  );

  return new RegExp(
    `(?<![A-Za-z0-9-])(?:${escaped.join("|")})(?![A-Za-z0-9])`,
    "iu"
  );
};

const FINDING_ID = new RegExp(String.raw`\b${FINDING_ID_SOURCE}\b`, "giu");
const CRITICAL = /\b(?:correctness|safety|recovery|durability|protocol)\b/iu;

type PlanResult =
  | { ok: true; plan: ParsedPlan; warnings: LintDefect[] }
  | { ok: false; defects: LintDefect[]; warnings: LintDefect[] };

/** Parses and lints a plan; any defect-severity diagnostic fails the parse. */
export const parsePlan = (source: string): PlanResult => {
  const lines = structuralLines(source);
  const out: LintDefect[] = [];
  const { changes, tasks: sections } = parseChanges(lines, out);
  const taskRows = parseTaskMap(lines, out);
  const tasks = joinTaskMap(sections, taskRows, out);
  const { covered, ...verification } = parseVerification(lines, out);
  const criteria = parseCriteria(lines, changes, out);
  const seamDeclarations = parseSeamDeclarations(lines);
  const seams = seamsFromDeclarations(seamDeclarations);

  if (
    criteria.some((criterion) => criterion.verify.length) &&
    !seams.length &&
    !seamDeclarations.some(({ value }) => /^none$/iu.test(value))
  ) {
    const [range] = [
      ...agentSubsections(lines, AUTOMATED_TESTS_HEADING),
      ...sectionRanges(lines, PLAN_HEADINGS.agentDetails),
    ];

    out.push(
      lint(
        "missing-seams",
        range ? (lines[range.start]?.line ?? null) : null,
        "Automated criteria have no test seams; declare Seams: <entry points> or Seams: none when inapplicable."
      )
    );
  }

  const planIds = collectPlanIds(lines, criteria);
  lintPlanIdNames(criteria, changes, planIds, out);
  lintTaskSections(sections, out);
  const overlapWarnings = lintTasks(tasks, changes, criteria, out);
  lintAutomatedDuplicates(verification, criteria, out);
  lintCoveredByCriteria(covered, criteria, out);

  if (!sectionRanges(lines, PLAN_HEADINGS.glance).length) {
    out.push(
      lint("missing-section", null, "Plan has no ## At a Glance section.")
    );
  }

  lintGlanceRestatesTaskMap(lines, taskRows, out);

  for (const entry of lines) {
    if (PROSE_PLACEHOLDER.test(entry.text.replaceAll(/`[^`]*`/gu, ""))) {
      out.push(
        lint("placeholder", entry.line, "Plan contains a prose placeholder.")
      );
    }
  }

  const { defects, warnings } = lintDocumentShell(
    source,
    lines,
    PLAN_SCHEMA,
    out
  );

  if (defects.length) {
    return { ok: false, defects, warnings };
  }

  const plan: ParsedPlan = {
    title: documentTitle(source),
    box: boxValues(source),
    glance: parseGlance(lines),
    keyDecisions: bullets(lines, PLAN_HEADINGS.decisions),
    criteria: criteria.map(
      ({
        id,
        title,
        line,
        satisfies,
        changes: paths,
        tests,
        verify,
        evidence,
        parallel,
        review,
        reviews,
        enforcementInfeasibility,
      }) => ({
        id,
        title,
        line,
        satisfies,
        changes: paths,
        tests,
        verify,
        evidence,
        ...(parallel !== undefined && { parallel }),
        review,
        reviews,
        enforcementInfeasibility,
      })
    ),
    tasks: tasks.map(
      ({
        id,
        title,
        summary,
        behaviour,
        constraints,
        line,
        prerequisites,
        criteria: ids,
        paths,
        generated,
        overlaps,
      }) => ({
        id,
        title,
        summary,
        behaviour,
        constraints,
        line,
        prerequisites,
        criteria: ids,
        paths,
        generated,
        overlaps,
      })
    ),
    changes,
    verification,
    seams,
    warnings: overlapWarnings,
    traceability: keyValues(
      lines,
      agentSubsections(lines, TRACEABILITY_HEADING)
    ),
    governedText: governedText(source),
    planIds,
    sharedContext: "",
  };

  return {
    ok: true,
    plan: { ...plan, sharedContext: sharedPlanContext(plan.governedText) },
    warnings,
  };
};

// NOTE: Background, Key Decisions & Assumptions and Out of Scope stay out: they hold rationale for planners, not rules for writers.
const SHARED_CONTEXT_HEADINGS = [
  PLAN_HEADINGS.glance,
  PLAN_HEADINGS.interfaces,
];

const agentSubsections = (lines: readonly StructuralLine[], heading: string) =>
  subsectionRanges(lines, PLAN_HEADINGS.agentDetails, heading);

/** Authored lines without `<details>` wrapper lines and without repeated blank lines outside fences, so a folded body costs a brief no wrapper bytes. */
const unfoldedLines = (entries: readonly StructuralLine[]) => {
  const kept: string[] = [];
  let blank = true;

  for (const entry of entries) {
    if (isDetailWrapper(entry.text)) {
      continue;
    }

    const empty = !entry.fenced && entry.original.trim() === "";

    if (!empty || !blank) {
      kept.push(entry.original);
    }

    blank = empty;
  }

  return kept.join("\n").trimEnd();
};

/** Shared writer context: the sections that bind every task plus `### Constraints` of `## Agent Details`, as authored without fold wrappers. */
const sharedPlanContext = (text: string) => {
  const lines = structuralLines(text);

  const constraints = agentSubsections(lines, AGENT_CONSTRAINTS_HEADING)
    .slice(0, 1)
    .filter(({ start, end }) =>
      lines
        .slice(start + 1, end)
        .some(
          (entry) => entry.text.trim() !== "" && !isDetailWrapper(entry.text)
        )
    );

  return [
    ...SHARED_CONTEXT_HEADINGS.flatMap((heading) =>
      sectionRanges(lines, heading).slice(0, 1)
    ),
    ...constraints,
  ]
    .toSorted((left, right) => left.start - right.start)
    .map(({ start, end }) => unfoldedLines(lines.slice(start, end)))
    .join("\n\n");
};

const bullets = (lines: readonly StructuralLine[], heading: string) => {
  const [range] = sectionRanges(lines, heading);

  if (!range) {
    return [];
  }

  return lines.slice(range.start + 1, range.end).flatMap(({ text }) => {
    const match = /^[-*+]\s+(?<cap1>.+)$/u.exec(text);

    return match?.[1] === undefined ? [] : [match[1].trim()];
  });
};

export const parseGlance = (lines: readonly StructuralLine[]) => {
  const [range] = sectionRanges(lines, PLAN_HEADINGS.glance);

  if (!range) {
    return null;
  }

  const entries = lines.slice(range.start + 1, range.end);
  const values = { what: "", how: "" };
  let active: keyof typeof values | null = null;
  let lastSummaryIndex = -1;
  let visualStart: number | null = null;

  for (let index = 0; index < entries.length; index += 1) {
    const entry = defined(entries[index]);

    if (entry.fenced) {
      if (lastSummaryIndex !== -1 && visualStart === null) {
        visualStart = index;
      }

      active = null;
      continue;
    }

    const bullet =
      /^[-*+]\s+\*\*(?<cap1>What|How it works):\*\*\s*(?<cap2>.*)$/iu.exec(
        entry.text
      );

    if (bullet) {
      active = bullet[1]?.toLowerCase() === "what" ? "what" : "how";
      values[active] = bullet[2]?.trim() ?? "";
      lastSummaryIndex = index;
      continue;
    }

    if (active && /^ {2,}\S/u.test(entry.text)) {
      values[active] += `${values[active] ? "\n" : ""}${entry.text.trim()}`;
      lastSummaryIndex = index;
      continue;
    }

    if (entry.text.trim()) {
      active = null;

      if (lastSummaryIndex !== -1 && visualStart === null) {
        visualStart = index;
      }
    }
  }

  const visuals =
    visualStart === null
      ? ""
      : entries
          .slice(visualStart)
          .map(({ original }) => original)
          .join("\n")
          .replaceAll(/^(?:\r?\n)+|(?:\r?\n)+$/gu, "");

  return { ...values, visuals };
};

const keyValues = (
  lines: readonly StructuralLine[],
  [range]: readonly { start: number; end: number }[]
) => {
  if (!range) {
    return null;
  }

  const values: Record<string, string> = {};

  for (const { text } of lines.slice(range.start + 1, range.end)) {
    const match = /^[-*+]\s+(?<cap1>[^:]+):\s*(?<cap2>.*)$/u.exec(text);

    if (match?.[1] !== undefined) {
      values[match[1].trim()] = (match[2] ?? "").trim();
    }
  }

  return values;
};

export const parentPin = (source: string) => {
  const value = parseSummaryBox(source)
    ?.entries.find((entry) => entry.label === "Parent")
    ?.value.trim();

  if (value === undefined || value === "") {
    return null;
  }

  const spec = SPEC_PIN_VALUE.exec(value);

  if (spec) {
    return {
      kind: "spec",
      path: defined(spec[1]),
      hash: `sha256:${defined(spec[2])}`,
    };
  }

  const design = DESIGN_PIN_VALUE.exec(value);

  return design
    ? {
        kind: "design",
        path: defined(design[1]),
        increment: defined(design[2]),
      }
    : null;
};

// SECTION: Proposed changes and authored tasks

const lintNonActionEntry = (
  entry: StructuralLine,
  current: DraftTask | null,
  inHeader: boolean,
  beforeDetails: boolean,
  out: LintDefect[]
) => {
  if (/^\s*[-*+]\s+####\s+\[/u.test(entry.text)) {
    out.push(
      lint(
        "change-heading",
        entry.line,
        'Nested file entries require "- #### [ACTION] path" at task level.'
      )
    );
  }

  const marker = MARKER_HEADING.exec(entry.text)?.[1];

  if (marker !== undefined) {
    out.push(
      lint(
        "unknown-change-marker",
        entry.line,
        `Unknown change marker [${marker}]; use [NEW], [MODIFY], [DELETE], or [GENERATED].`
      )
    );
  }

  if (inHeader && current !== null) {
    readTaskHeader(current, entry, out, beforeDetails);
  }
};

const resolvedPaths = (
  entries: readonly ReturnType<typeof normalizePlanPath>[],
  current: DraftTask | null,
  malformed: boolean,
  seen: Map<DraftTask | null, Map<string, string>>,
  entry: StructuralLine,
  out: LintDefect[]
) => {
  const paths: string[] = [];

  for (const normalized of entries) {
    if (normalized.path === null) {
      out.push(
        lint(
          "invalid-change-path",
          entry.line,
          `Invalid change path: ${normalized.reason ?? "empty"}.`
        )
      );
      continue;
    }

    // NOTE: case-insensitive filesystems make case variants one file, so they count as duplicate ownership.
    const folded = planPathKey(normalized.path);
    const owned = seen.get(current) ?? new Map<string, string>();

    seen.set(current, owned);

    const prior = owned.get(folded);

    if (prior !== undefined) {
      out.push(
        lint(
          "duplicate-change-path",
          entry.line,
          prior === normalized.path
            ? `Change path "${normalized.path}" appears more than once.`
            : `Change path "${normalized.path}" aliases "${prior}" on case-insensitive filesystems.`
        )
      );
    }

    owned.set(folded, normalized.path);

    if (EXCLUDED_CHANGE_PATH.test(normalized.path)) {
      out.push(excluded(entry.line, normalized.path));
    }

    if (current === null && !malformed) {
      out.push(
        lint(
          "task-ownership",
          entry.line,
          `Change "${normalized.path}" has no owning task; group every change under "### T<n> — <outcome title>" (reauthor component-form plans).`
        )
      );
    }

    paths.push(normalized.path);
  }

  return paths;
};

const bulletOf = (block: readonly string[], name: string) =>
  block.find((text) => /^[-*+]\s+(?<cap1>\w+):/u.exec(text)?.[1] === name);

const changeBlock = (body: readonly StructuralLine[], offset: number) => {
  const block: string[] = [];

  for (const next of body.slice(offset + 1)) {
    if (/^#{2,4}\s+/u.test(next.text)) {
      break;
    }

    if (!isDetailWrapper(next.text)) {
      block.push(next.text);
    }
  }

  return block;
};

const changeCommand = (action: ChangeAction, block: readonly string[]) => {
  if (action !== "GENERATED") {
    return null;
  }

  return (
    /^[-*+]\s+Command:\s*`(?<cap1>[^`]+)`\s*$/u
      .exec(bulletOf(block, "Command") ?? "")?.[1]
      ?.trim() ?? null
  );
};

const recordChange = (
  current: DraftTask | null,
  action: ChangeAction,
  paths: readonly string[],
  command: string | null,
  block: readonly string[],
  entry: StructuralLine,
  out: LintDefect[],
  changes: PlanChange[]
) => {
  // Only [DELETE] lists several paths, so GENERATED inputs stay single-path.
  if (current !== null) {
    current.paths = [...current.paths, ...paths];

    if (action === "GENERATED") {
      current.generated = [
        ...current.generated,
        ...paths.map((path) => ({
          path,
          inputs: generatedInputs(bulletOf(block, "Inputs"), entry.line, out),
        })),
      ];
    }
  }

  const note = changeNote(block);

  for (const path of paths) {
    changes.push({ action, path, note, command, line: entry.line });
  }
};

const taskFromHeading = (
  entry: StructuralLine,
  out: LintDefect[]
): DraftTask | null => {
  const heading = TASK_HEADING.exec(entry.text);

  if (
    heading?.[1] === undefined ||
    heading[1] === "" ||
    heading?.[2] === undefined ||
    heading[2] === ""
  ) {
    out.push(
      lint(
        "task-heading",
        entry.line,
        'Task heading must be "### T<n> — <outcome title>".'
      )
    );

    return null;
  }

  return {
    id: heading[1],
    title: heading[2],
    summary: "",
    behaviour: [],
    constraints: [],
    line: entry.line,
    prerequisites: [],
    criteria: [],
    paths: [],
    generated: [],
    overlaps: [],
    prerequisitesLine: null,
    criteriaLine: null,
    summaryLine: entry.line,
    overlapLines: [],
  };
};

const needsActionHeading = (
  changes: readonly PlanChange[],
  out: readonly LintDefect[]
) =>
  !changes.length &&
  !out.some(
    (item) =>
      item.code === "invalid-change-path" ||
      item.code === "unknown-change-marker" ||
      item.code === "change-heading"
  );

const parseChanges = (lines: readonly StructuralLine[], out: LintDefect[]) => {
  const ranges = sectionRanges(lines, PLAN_HEADINGS.changes);
  const [range] = ranges;

  if (ranges.length !== 1 || !range) {
    out.push(
      lint(
        "proposed-changes",
        null,
        "Expected exactly one ## Proposed Changes section."
      )
    );

    return { changes: [], tasks: [] };
  }

  const changes: PlanChange[] = [];
  const tasks: DraftTask[] = [];
  // Same-owner repeats are malformed; lintOverlaps classifies cross-task repeats once the task graph is known.
  const seen = new Map<DraftTask | null, Map<string, string>>();
  const body = taskStructuralView(lines).slice(range.start + 1, range.end);
  // `task` is null before the first H3 or under a malformed one; `inHeader` spans a task H3 up to its first H4.
  let task: DraftTask | null = null;
  let malformed = false;
  let inHeader = false;
  let beforeDetails = true;
  const folded = new Set<DraftTask>();

  for (const [offset, entry] of body.entries()) {
    if (task && isDetailOpen(entry.text)) {
      folded.add(task);
      beforeDetails = false;
    }

    if (isDetailWrapper(entry.text)) {
      continue;
    }

    if (/^###\s/u.test(entry.text)) {
      inHeader = true;
      beforeDetails = true;

      const nextTask = taskFromHeading(entry, out);

      if (nextTask === null) {
        task = null;
        malformed = true;

        continue;
      }

      malformed = false;
      task = nextTask;
      tasks.push(task);

      continue;
    }

    const current = task;
    const match = ACTION_HEADING.exec(entry.text);

    if (!match) {
      lintNonActionEntry(entry, current, inHeader, beforeDetails, out);

      continue;
    }

    inHeader = false;

    const action = defined(
      CHANGE_ACTIONS.find((candidate) => candidate === match[1])
    );

    const listed = headingPaths(action, match[2] ?? "");

    if ("error" in listed) {
      out.push(lint("change-heading", entry.line, listed.error));

      continue;
    }

    const paths = resolvedPaths(
      listed.paths,
      current,
      malformed,
      seen,
      entry,
      out
    );

    if (!paths.length) {
      continue;
    }

    const block = changeBlock(body, offset);
    const command = changeCommand(action, block);

    if (action === "GENERATED" && (command === null || command === "")) {
      out.push(
        lint(
          "generated-command",
          entry.line,
          'A [GENERATED] path requires a "- Command: `<generator>`" bullet.'
        )
      );
    }

    recordChange(current, action, paths, command, block, entry, out, changes);
  }

  for (const unfolded of tasks.filter((item) => !folded.has(item))) {
    out.push(
      lint(
        "unfolded-section",
        unfolded.line,
        `Task ${unfolded.id} omits its <details> Worker spec & file changes fold.`
      )
    );
  }

  if (needsActionHeading(changes, out)) {
    out.push(
      lint(
        "change-heading",
        lines[range.start]?.line ?? null,
        "Proposed Changes requires an H4 action heading."
      )
    );
  }

  return { changes, tasks };
};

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

const parseTaskMap = (lines: readonly StructuralLine[], out: LintDefect[]) => {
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

    if (!title) {
      failRow(
        entry.line,
        `Task ${id || "(blank)"} requires a nonempty Title cell.`
      );
    }

    if (!outcome) {
      failRow(
        entry.line,
        `Task ${id || "(blank)"} requires a nonempty Outcome cell.`
      );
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

const readOverlap = (
  task: DraftTask,
  entry: StructuralLine,
  out: LintDefect[]
) => {
  const overlap = OVERLAP_FIELD.exec(entry.text);

  if (!overlap) {
    return false;
  }

  const parts = /^(?<cap1>.+?)\s+[—–-]\s+(?<cap2>\S.*)$/u.exec(
    overlap[1] ?? ""
  );

  const normalized =
    parts?.[1] === undefined ? null : normalizePlanPath(parts[1]);

  if (
    parts?.[2] === undefined ||
    parts[2] === "" ||
    normalized === null ||
    normalized.path === null ||
    normalized.path === ""
  ) {
    out.push(
      lint(
        "task-overlap",
        entry.line,
        `Task ${task.id} Overlap requires "- Overlap: <path> — <reason>".`
      )
    );

    return true;
  }

  task.overlaps = [
    ...task.overlaps,
    { path: normalized.path, reason: parts[2].trim() },
  ];
  task.overlapLines.push(entry.line);

  return true;
};

const readConstraint = (
  task: DraftTask,
  entry: StructuralLine,
  out: LintDefect[]
) => {
  const constraint = CONSTRAINT_FIELD.exec(entry.text);

  if (!constraint) {
    return false;
  }

  const value = constraint[1]?.trim() ?? "";

  if (value) {
    task.constraints.push(value);
  } else {
    out.push(
      lint(
        "task-map",
        entry.line,
        `Task ${task.id} Constraints must contain a task-specific instruction.`
      )
    );
  }

  return true;
};

/** Task headers accept owned constraint/overlap fields folded or not; visible behaviour, tables and summaries stay before `<details>`, and Task Map fields stay outside the header. */
const readTaskHeader = (
  task: DraftTask,
  entry: StructuralLine,
  out: LintDefect[],
  beforeDetails: boolean
) => {
  if (entry.fenced || isDetailWrapper(entry.text)) {
    return;
  }

  if (readOverlap(task, entry, out) || readConstraint(task, entry, out)) {
    return;
  }

  if (!beforeDetails) {
    return;
  }

  const field = TASK_FIELD.exec(entry.text);

  if (field?.[1] !== undefined) {
    out.push(
      lint(
        "task-map",
        entry.line,
        `Task ${task.id} ${field[1]} belongs in Task Map; remove this task-section field.`
      )
    );

    return;
  }

  const behaviour = /^[-*+]\s+(?<cap1>.+?)\s*$/u.exec(entry.text);

  if (behaviour?.[1] !== undefined) {
    task.behaviour.push(behaviour[1].trim());

    return;
  }

  const trimmed = entry.text.trim();

  if (trimmed.startsWith("|") || /^Text summary:\s*\S/iu.test(trimmed)) {
    return;
  }

  if (trimmed) {
    out.push(
      lint(
        "task-map",
        entry.line,
        `Task ${task.id} outcome belongs in Task Map; keep task-specific detail under Constraints or Overlap.`
      )
    );
  }
};

const generatedInputs = (
  raw: string | undefined,
  line: number,
  out: LintDefect[]
) => {
  const value = raw?.replace(/^[-*+]\s+Inputs:\s*/u, "").trim();

  if (value === undefined || value === "") {
    out.push(
      lint(
        "generated-inputs",
        line,
        'A [GENERATED] path requires a "- Inputs: <path>[, <path>...]" bullet.'
      )
    );

    return [];
  }

  return value.split(",").flatMap((item) => {
    const normalized = normalizePlanPath(item.replaceAll("`", ""));

    if (normalized.path !== null && normalized.path !== "") {
      return [normalized.path];
    }

    out.push(
      lint(
        "generated-inputs",
        line,
        `Invalid generated input "${item.trim()}": ${normalized.reason ?? "empty"}.`
      )
    );

    return [];
  });
};

/** Keep primary change detail and explicitly labelled file invariants in the owned brief. */
const changeNote = (block: readonly string[]) => {
  const labelled = block.findIndex((text) => CHANGE_NOTE.test(text));

  const continuations = (index: number) => {
    const result: string[] = [];

    for (const text of block.slice(index + 1)) {
      if (/^[-*+]\s/u.test(text) || /^\S/u.test(text)) {
        break;
      }

      if (text.trim()) {
        result.push(text);
      }
    }

    return result;
  };

  const detail =
    labelled === -1
      ? ""
      : (CHANGE_NOTE.exec(block[labelled] ?? "")?.[1] ?? "")
          .trim()
          .replace(/;$/u, "");

  const fallback = block.find(
    (text) => /^[-*+]\s+\S/u.test(text) && !/^[-*+]\s+\w+:/u.test(text)
  );

  const primary =
    labelled === -1
      ? (fallback ?? "")
          .replace(/^[-*+]\s+/u, "")
          .trim()
          .replace(/;$/u, "")
      : [detail, ...continuations(labelled)].filter(Boolean).join("\n");

  const invariants = block.flatMap((text, index) =>
    /^[-*+]\s+Invariants:/u.test(text)
      ? [text.replace(/^[-*+]\s+/u, ""), ...continuations(index)]
      : []
  );

  return [primary, ...invariants].filter(Boolean).join("\n");
};

const excluded = (line: number, value: string) =>
  lint(
    "change-path-excluded",
    line,
    `Change path "${value}" is under .git/ or .scratch/; implementation never writes there.`
  );

// SECTION: Verification and criteria

/** The `- None: <reason>` entry and the `- Covered by criteria` line of an Automated Tests section; the marker names the criterion `Check:` commands as the automated tests, and `parsePlan` warns when no criterion has one. */
const automatedMarkers = (section: readonly StructuralLine[]) => {
  const noneEntry = section.find(({ text }) =>
    /^-\s+None:\s*\S.*$/u.test(text)
  );

  return {
    noneEntry,
    none: noneEntry
      ? noneEntry.text.replace(/^-\s+None:\s*/u, "").trim()
      : null,
    covered:
      section.find(({ text }) => COVERED_BY_CRITERIA.test(text))?.line ?? null,
  };
};

const SEAMS_FIELD = /^[-*+]\s+Seams:\s*(?<cap1>.*?)\s*$/iu;

/** Visible `- <step>` bullets of `### Manual Verification` inside an optional `## Verification Plan`; a `<details>` wrapper ends them. */
const manualSteps = (lines: readonly StructuralLine[], out: LintDefect[]) => {
  const ranges = sectionRanges(lines, PLAN_HEADINGS.verification);

  if (ranges.length > 1) {
    out.push(
      lint(
        "verification-plan",
        null,
        "Expected at most one ## Verification Plan section."
      )
    );
  }

  const [range] = ranges;

  const start = range
    ? lines.findIndex(
        (entry, index) =>
          index > range.start &&
          index < range.end &&
          entry.text.trimEnd() === MANUAL_VERIFICATION_HEADING
      )
    : -1;

  const steps: string[] = [];

  if (range === undefined || start === -1) {
    return steps;
  }

  for (const { text } of lines.slice(start + 1, range.end)) {
    if (/^#{2,3}\s+/u.test(text) || isDetailWrapper(text)) {
      break;
    }

    const step = /^[-*+]\s+(?<cap1>.+)$/u.exec(text)?.[1]?.trim();

    if (step !== undefined) {
      steps.push(step);
    }
  }

  return steps;
};

const parseVerification = (
  lines: readonly StructuralLine[],
  out: LintDefect[]
) => {
  const empty = {
    automated: [],
    automatedLines: [],
    none: null,
    manual: manualSteps(lines, out),
    covered: null,
  };

  const agent = sectionRanges(lines, PLAN_HEADINGS.agentDetails);
  const [range] = agent;

  if (agent.length !== 1 || !range) {
    out.push(
      lint(
        "verification-plan",
        null,
        "Expected exactly one ## Agent Details section."
      )
    );

    return empty;
  }

  if (
    !lines
      .slice(range.start + 1, range.end)
      .some((entry) => isDetailOpen(entry.text))
  ) {
    out.push(
      lint(
        "unfolded-section",
        lines[range.start]?.line ?? null,
        "## Agent Details omits its <details> fold."
      )
    );
  }

  const headings = lines.flatMap((entry, index) =>
    entry.text.trimEnd() === AUTOMATED_TESTS_HEADING ? [index] : []
  );

  const owned = agentSubsections(lines, AUTOMATED_TESTS_HEADING);

  if (owned.length !== 1) {
    out.push(
      lint(
        "automated-tests",
        null,
        "Expected exactly one ### Automated Tests & Seams under Agent Details."
      )
    );
  }

  if (headings.some((index) => !owned.some(({ start }) => start === index))) {
    out.push(
      lint(
        "automated-tests-owner",
        null,
        "Automated Tests & Seams must belong to Agent Details."
      )
    );
  }

  const [subsection] = owned;

  if (owned.length !== 1 || subsection === undefined) {
    return empty;
  }

  return { ...empty, ...parseAutomated(lines, subsection, out) };
};

/** The commands, `- None:` entry and `- Covered by criteria` marker of one `### Automated Tests & Seams` subsection. */
const parseAutomated = (
  lines: readonly StructuralLine[],
  subsection: { start: number; end: number },
  out: LintDefect[]
) => {
  const section = lines.slice(subsection.start + 1, subsection.end);
  const automated: string[] = [];
  const automatedLines: number[] = [];

  for (const entry of section) {
    const direct = AUTOMATED_ENTRY.exec(entry.text)?.[1];

    if (direct !== undefined) {
      automated.push(direct.trim());
      automatedLines.push(entry.line);
    }

    if (
      /^-\s+.*`[^`]+`.*`[^`]+`/u.test(entry.text) &&
      !SEAMS_FIELD.test(entry.text)
    ) {
      out.push(
        lint(
          "ambiguous-command",
          entry.line,
          "Automated-test bullet contains multiple inline-code spans."
        )
      );
    }
  }

  const { noneEntry, none, covered } = automatedMarkers(section);

  if (noneEntry) {
    out.push(
      lint(
        "automated-tests-unavailable",
        noneEntry.line,
        "Automated tests are explicitly unavailable."
      )
    );
  }

  // Fenced commands are not parsed into `automated`, so they cannot satisfy the section.
  if (!automated.length && !noneEntry && covered === null) {
    out.push(
      lint(
        "automated-command",
        lines[subsection.start]?.line ?? null,
        "Automated Tests & Seams requires a command, - Covered by criteria, or - None: <reason>."
      )
    );
  }

  return { automated, automatedLines, none, covered };
};

/** Reads the visible criteria, their fold entries and the field lines beneath each; `current` takes the fields that follow. */
const readCriteria = (
  section: readonly StructuralLine[],
  changes: readonly PlanChange[],
  out: LintDefect[]
) => {
  const approved = new Set(changes.map((change) => change.path));
  const ids = new Set<string>();
  const started: Criterion[] = [];
  const byId = new Map<string, Criterion>();
  const folded = new Set<string>();
  const hasFold = section.some((entry) => isDetailOpen(entry.text));
  let current: Criterion | null = null;
  let inFold = false;

  for (const entry of section) {
    if (isDetailOpen(entry.text)) {
      inFold = true;
      current = null;
      continue;
    }

    if (isDetailWrapper(entry.text)) {
      if (entry.text.trim() === "</details>") {
        inFold = false;
        current = null;
      }

      continue;
    }

    if (entry.text.trim().startsWith("|")) {
      out.push(
        lint(
          "criterion-format",
          entry.line,
          "Success Criteria requires detailed [SC#] entries."
        )
      );
      continue;
    }

    const item = /^(?:[-*+]|\d+[.)])\s+(?<cap1>.+)$/u.exec(entry.text)?.[1];

    if (item === undefined) {
      if (current) {
        readMapping(current, entry, approved, out);
      }

      continue;
    }

    // Without a fold, a bare `- [SC#]` is a field entry: only fields lack outcome text.
    if (inFold || (!hasFold && BARE_ENTRY.test(item))) {
      current = foldEntry(item, entry.line, byId, folded, out);
      continue;
    }

    current = startCriterion(item, entry.line, ids, out);
    started.push(current);

    if (current.valid && !byId.has(current.id)) {
      byId.set(current.id, current);
    }
  }

  return { started, ids, folded, hasFold };
};

const FOLD_ENTRY = /^\[(?<id>[^\]]+)\](?:\s.*)?$/u;
const BARE_ENTRY = /^\[[^\]]+\]\s*$/u;

const parseCriteria = (
  lines: readonly StructuralLine[],
  changes: readonly PlanChange[],
  out: LintDefect[]
) => {
  const ranges = sectionRanges(lines, PLAN_HEADINGS.criteria);

  if (!ranges.length) {
    out.push(
      lint(
        "missing-success-criteria",
        null,
        "Plan has no Success Criteria section."
      )
    );

    return [];
  }

  const [range] = ranges;

  if (ranges.length > 1 || !range) {
    out.push(
      lint(
        "success-criteria",
        null,
        "Expected at most one Success Criteria section."
      )
    );

    return [];
  }

  const { started, ids, folded, hasFold } = readCriteria(
    lines.slice(range.start + 1, range.end),
    changes,
    out
  );

  if (started.length && !hasFold) {
    out.push(
      lint(
        "unfolded-section",
        lines[range.start]?.line ?? null,
        "Success Criteria omits its <details> Verification fields fold."
      )
    );
  }

  const criteria: Criterion[] = [];
  const paired = hasFold || folded.size > 0;

  for (const criterion of started) {
    if (paired && criterion.valid && !folded.has(criterion.id)) {
      out.push(
        lint(
          "criterion-format",
          criterion.line,
          `Criterion ${criterion.id} has no entry in the Verification fields.`
        )
      );
    }

    finishCriterion(criterion, out);

    if (criterion.valid) {
      criteria.push(criterion);
    }
  }

  if (!ids.size) {
    out.push(
      lint(
        "success-criteria",
        lines[range.start]?.line ?? null,
        "Success Criteria requires at least one detailed [SC#] entry."
      )
    );
  }

  return criteria;
};

/** Pairs a fold `- [SC<n>]` entry with its visible criterion by ID; null when the entry cannot take fields. */
const foldEntry = (
  item: string,
  line: number,
  visible: ReadonlyMap<string, Criterion>,
  folded: Set<string>,
  out: LintDefect[]
) => {
  const id = FOLD_ENTRY.exec(item)?.groups?.["id"];

  if (id === undefined || !isCriterionId(id)) {
    out.push(
      lint(
        "criterion-id",
        line,
        "Verification fields entry requires a stable [SC#] identifier."
      )
    );

    return null;
  }

  if (folded.has(id)) {
    out.push(
      lint("duplicate-id", line, `Verification fields repeat criterion ${id}.`)
    );

    return null;
  }

  folded.add(id);
  const criterion = visible.get(id);

  if (!criterion) {
    out.push(
      lint(
        "criterion-format",
        line,
        `Verification fields name ${id}, which has no visible outcome line.`
      )
    );
  }

  return criterion ?? null;
};

const startCriterion = (
  text: string,
  line: number,
  ids: Set<string>,
  out: LintDefect[]
) => {
  const id = criterionHeading(text);

  const base: Criterion = {
    id: "",
    title: text,
    line,
    satisfies: [],
    changes: [],
    tests: [],
    verify: [],
    evidence: null,
    review: null,
    reviews: [],
    enforcementInfeasibility: null,
    verifyLines: [],
    testsLine: null,
    integration: null,
    mapped: false,
    evidenceRaw: null,
    evidenceLine: line,
    parallelLine: line,
    reviewLine: line,
    critical: CRITICAL.test(text),
    valid: false,
  };

  if (!id) {
    out.push(
      lint(
        "criterion-id",
        line,
        "Success criterion requires a stable [SC#] identifier."
      )
    );

    return base;
  }

  if (ids.has(id.id)) {
    out.push(lint("duplicate-id", line, `Duplicate criterion ${id.id}.`));
  }

  ids.add(id.id);

  return { ...base, id: id.id, title: id.title, valid: true };
};

const readSatisfies = (
  current: Criterion,
  raw: string | undefined,
  entry: StructuralLine,
  out: LintDefect[]
) => {
  if (raw === undefined) {
    return;
  }

  const ids = raw.split(",").map((value) => value.trim());

  if (ids.some((id) => !isRequirementId(id))) {
    if (
      !out.some(
        (defect) =>
          defect.code === "missing-satisfies" &&
          defect.line !== null &&
          defect.line >= current.line
      )
    ) {
      out.push(
        lint(
          "missing-satisfies",
          entry.line,
          "Satisfies requires comma-separated REQ-<n> IDs."
        )
      );
    }

    return;
  }

  current.satisfies = ids;
};

const readChangesMapping = (
  current: Criterion,
  raw: string | undefined,
  approved: ReadonlySet<string>,
  entry: StructuralLine,
  out: LintDefect[]
) => {
  if (raw === undefined || raw === "") {
    return;
  }

  current.mapped = true;
  const paths: string[] = [...current.changes];

  for (const value of raw.split(",")) {
    const normalized = normalizePlanPath(value);

    if (
      normalized.path !== null &&
      normalized.path !== "" &&
      EXCLUDED_CHANGE_PATH.test(normalized.path)
    ) {
      out.push(excluded(entry.line, normalized.path));
    } else if (
      normalized.path === null ||
      normalized.path === "" ||
      !approved.has(normalized.path)
    ) {
      out.push(
        lint(
          "criterion-change-path",
          entry.line,
          `Criterion references unknown change path "${value.trim()}".`
        )
      );
    }

    if (normalized.path !== null && normalized.path !== "") {
      paths.push(normalized.path);
    }
  }

  current.changes = paths;
};

const readTestsMapping = (
  current: Criterion,
  raw: string | undefined,
  entry: StructuralLine,
  out: LintDefect[]
) => {
  if (raw === undefined) {
    return;
  }

  current.testsLine ??= entry.line;
  const paths: string[] = [...current.tests];

  for (const value of raw.split(",")) {
    const normalized = normalizePlanPath(value);

    if (normalized.path !== null && normalized.path !== "") {
      paths.push(normalized.path);
    } else {
      out.push(
        lint(
          "criterion-tests-path",
          entry.line,
          `Tests requires comma-separated relative test paths; "${value.trim()}" is ${normalized.reason}.`
        )
      );
    }
  }

  current.tests = [...new Set(paths)];
};

const readCheckMapping = (
  current: Criterion,
  raw: string | undefined,
  entry: StructuralLine,
  out: LintDefect[]
) => {
  if (raw === undefined) {
    return;
  }

  current.mapped = true;
  const command = /^`(?<cap1>[^`]+)`\s*$/u.exec(raw);

  if (command?.[1] !== undefined && command[1] !== "") {
    current.verify = [...current.verify, { command: command[1].trim() }];
    current.verifyLines = [...current.verifyLines, entry.line];
  } else {
    out.push(
      lint(
        "criterion-check",
        entry.line,
        "Check requires exactly one inline-code command."
      )
    );
  }
};

const readMapping = (
  current: Criterion,
  entry: StructuralLine,
  approved: ReadonlySet<string>,
  out: LintDefect[]
) => {
  const field = (name: string) =>
    new RegExp(`^ {2,}[-*+] ${name}:\\s*(.*)$`, "iu")
      .exec(entry.text)?.[1]
      ?.trim();

  readSatisfies(current, field("Satisfies"), entry, out);
  readChangesMapping(current, field("Changes"), approved, entry, out);
  readTestsMapping(current, field("Tests"), entry, out);
  readCheckMapping(current, field("Check"), entry, out);

  const unknown = CRITERION_FIELD_NAME.exec(entry.text)?.[1];

  if (
    unknown !== undefined &&
    !CRITERION_FIELDS.some(
      (name) => name.toLowerCase() === unknown.toLowerCase()
    )
  ) {
    out.push(
      lint(
        "criterion-format",
        entry.line,
        `Unknown criterion field "${unknown}"; accepted fields are ${CRITERION_FIELDS.join(", ")}.`
      )
    );
  }

  const evidence = /^ {2,}[-*+] Evidence:\s*(?<cap1>\S+)\s*$/u.exec(
    entry.text
  )?.[1];

  if (evidence !== undefined) {
    if (current.evidenceRaw !== null) {
      out.push(
        lint(
          "criterion-evidence",
          entry.line,
          "Criterion requires exactly one Evidence mapping."
        )
      );
    }

    current.evidenceRaw = evidence.toLowerCase();
    current.evidenceLine = entry.line;
    current.evidence =
      EVIDENCE.find((item) => item === current.evidenceRaw) ?? null;
  }

  const parallel = field("Parallel");

  if (parallel !== undefined) {
    if (!/^(?<cap1>yes|no)$/iu.test(parallel)) {
      out.push(
        lint("criterion-format", entry.line, "Parallel must be yes or no.")
      );
    }

    current.parallel = /^yes$/iu.test(parallel);
    current.parallelLine = entry.line;
  }

  const review = field("Review");

  if (review !== undefined) {
    current.review = review;
    current.reviews.push(review);
    current.reviewLine = entry.line;
  }

  const integration = field("Integration");

  if (integration !== undefined) {
    current.integration = integration;
  }

  const enforcement = field("Enforcement infeasibility");

  if (enforcement !== undefined && enforcement.trim()) {
    current.enforcementInfeasibility = enforcement.trim();
  }
};

/** Criterion IDs plus finding IDs recorded under Review Findings, which governedText strips. */
const collectPlanIds = (
  lines: readonly StructuralLine[],
  criteria: readonly Criterion[]
) => {
  const ids = new Set(criteria.map((criterion) => criterion.id));

  for (const range of sectionRanges(lines, RESOLUTION_HEADING)) {
    for (const { text } of lines.slice(range.start + 1, range.end)) {
      for (const id of text.match(FINDING_ID) ?? []) {
        ids.add(id.toUpperCase());
      }
    }
  }

  return [...ids].toSorted();
};

/** Tests outlive plans, so Check commands and test file names must not carry plan-scoped IDs. */
const lintPlanIdNames = (
  criteria: readonly Criterion[],
  changes: readonly PlanChange[],
  ids: readonly string[],
  out: LintDefect[]
) => {
  const pattern = planIdPattern(ids);

  if (!pattern) {
    return;
  }

  const check = (where: string, value: string, line: number) => {
    const id = pattern.exec(value)?.[0];

    if (id !== undefined) {
      out.push(
        lint(
          "plan-id-in-test-name",
          line,
          `${where} names plan ID ${id.toUpperCase()}; name the behavior instead.`
        )
      );
    }
  };

  for (const criterion of criteria) {
    for (const [index, item] of criterion.verify.entries()) {
      check(
        `Criterion ${criterion.id} Check`,
        item.command,
        criterion.verifyLines[index] ?? criterion.line
      );
    }
  }

  const declared = new Set(criteria.flatMap((criterion) => criterion.tests));

  for (const change of changes) {
    if (declared.has(change.path)) {
      check(
        `Test path ${change.path}`,
        change.path.slice(change.path.lastIndexOf("/") + 1),
        change.line
      );
    }
  }
};

/** `- Seams: <entry>[, <entry>...]` bullets of `### Automated Tests & Seams` under `## Agent Details`. */
const parseSeamDeclarations = (lines: readonly StructuralLine[]) => {
  const [range] = agentSubsections(lines, AUTOMATED_TESTS_HEADING);

  return range
    ? lines.slice(range.start + 1, range.end).flatMap(({ text }) => {
        const value = SEAMS_FIELD.exec(text)?.[1];

        return value === undefined ? [] : [{ value }];
      })
    : [];
};

const seamsFromDeclarations = (declarations: readonly { value: string }[]) => {
  const seams: string[] = [];

  for (const { value } of declarations) {
    if (/^none$/iu.test(value)) {
      continue;
    }

    // A comma inside a code span belongs to its entry.
    for (const item of value.match(/(?:`[^`]*`|[^,])+/gu) ?? []) {
      const seam = item.replaceAll("`", "").trim();

      if (seam) {
        seams.push(seam);
      }
    }
  }

  return seams;
};

const checkCoverageDefects = (
  current: Criterion,
  name: string,
  out: LintDefect[]
) => {
  // Only test-like Check paths count: an aggregate Check such as `npm test` names no file and stays exempt.
  const runnable = current.tests.filter((item) => !isTestSupportPath(item));
  const named = current.verify.flatMap((item) => checkPathTokens(item.command));

  const covers = (token: string) =>
    runnable.some(
      (item) =>
        item === token ||
        item.startsWith(token.endsWith("/") ? token : `${token}/`)
    );

  if (runnable.length && named.some(isTestPath) && !named.some(covers)) {
    out.push(
      lint(
        "criterion-check-tests",
        current.verifyLines[0] ?? current.line,
        `Criterion ${name} Check names none of its Tests paths: ${runnable.join(", ")}.`
      )
    );
  }
};

const reviewEvidenceDefects = (current: Criterion, out: LintDefect[]) => {
  if (!skipsToolEvidence(current.evidence)) {
    return;
  }

  if (current.review === null) {
    out.push(
      lint(
        "criterion-review",
        current.line,
        "Review evidence requires Review: <artifact>; scenario: <scenario>; pass: <observable condition>."
      )
    );

    return;
  }

  // Each label needs a non-empty value up to the next `;`.
  if (!/(?:artifact|file|path)\s*:\s*[^;\s]/iu.test(current.review)) {
    out.push(
      lint(
        "criterion-review",
        current.reviewLine,
        "Review must name the artifact with artifact:, file:, or path:."
      )
    );
  }

  if (!/scenario\s*:\s*[^;\s]/iu.test(current.review)) {
    out.push(
      lint(
        "criterion-review",
        current.reviewLine,
        "Review must name a bounded scenario with scenario:."
      )
    );
  }

  if (!/(?:pass|observable)\s*:\s*[^;\s]/iu.test(current.review)) {
    out.push(
      lint(
        "criterion-review",
        current.reviewLine,
        "Review must name the observable pass condition with pass: or observable:."
      )
    );
  }

  if (
    current.evidence === "review" &&
    current.critical &&
    current.enforcementInfeasibility === null
  ) {
    out.push(
      lint(
        "criterion-critical-review",
        current.line,
        "Critical correctness, safety, recovery, durability, or protocol review evidence requires Enforcement infeasibility: <reason>."
      )
    );
  }
};

const parallelDefects = (current: Criterion, out: LintDefect[]) => {
  if (
    current.parallel === true &&
    (skipsToolEvidence(current.evidence) || !current.verify.length)
  ) {
    out.push(
      lint(
        "criterion-format",
        current.parallelLine,
        "Parallel: yes needs a Check: command and cannot apply to Evidence: review or inspect."
      )
    );
  }
};

const finishCriterion = (current: Criterion, out: LintDefect[]) => {
  if (
    !current.satisfies?.length &&
    !out.some(
      (defect) =>
        defect.code === "missing-satisfies" &&
        defect.line !== null &&
        defect.line >= current.line
    )
  ) {
    out.push(
      lint(
        "missing-satisfies",
        current.line,
        "Criterion requires Satisfies: REQ-<n>."
      )
    );
  }

  const name = current.id || "without an ID";

  if (!current.mapped) {
    out.push(
      lint(
        "criterion-mapping",
        current.line,
        "Criterion requires Changes or Check mapping."
      )
    );
  }

  if (current.evidenceRaw === null) {
    out.push(
      lint(
        "criterion-evidence",
        current.line,
        `Criterion ${name} requires exactly one Evidence mapping: ${EVIDENCE.join(", ")}.`
      )
    );
  } else if (!current.evidence) {
    out.push(
      lint(
        "criterion-evidence",
        current.evidenceLine,
        `Unknown Evidence class "${current.evidenceRaw}"; accepted classes are ${EVIDENCE.join(", ")}.`
      )
    );
  }

  const changes = new Set(current.changes);

  for (const path of current.tests.filter((item) => !changes.has(item))) {
    out.push(
      lint(
        "criterion-tests-path",
        current.testsLine ?? current.line,
        `Criterion ${name} Tests path ${path} is not in its Changes.`
      )
    );
  }

  checkCoverageDefects(current, name, out);

  parallelDefects(current, out);
  reviewEvidenceDefects(current, out);
};
