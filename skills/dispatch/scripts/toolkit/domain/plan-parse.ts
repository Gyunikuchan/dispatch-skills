import { defined } from "./defined.ts";
import {
  boxValues,
  documentTitle,
  governedText,
  lintDocumentShell,
  parseSummaryBox,
  SPEC_PIN_VALUE,
} from "./document-lint.ts";
import {
  isDetailWrapper,
  sectionRanges,
  structuralLines,
} from "./markdown-structure.ts";
import type { StructuralLine } from "./markdown-structure.ts";
import { parseChanges } from "./plan-changes.ts";
import { parseCriteria } from "./plan-criteria.ts";
import { joinTaskMap, lintTaskSections, lintTasks } from "./plan-graph.ts";
import { PROSE_PLACEHOLDER, lintGlanceRestatesTaskMap } from "./plan-lint.ts";
import {
  AGENT_CONSTRAINTS_HEADING,
  CHECKS_HEADING,
  DESIGN_PIN_VALUE,
  lint,
  PLAN_HEADINGS,
  PLAN_SCHEMA,
  TRACEABILITY_HEADING,
} from "./plan-schema.ts";
import { parseTaskMap } from "./plan-task-map.ts";
import {
  agentSubsections,
  parseSeamDeclarations,
  parseTestPaths,
  parseVerification,
  seamsFromDeclarations,
} from "./plan-verification.ts";
import type { LintDefect, ParsedPlan } from "./types.ts";

// SECTION: Plan parse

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
  const { checks, none, manual } = parseVerification(lines, out);
  const criteria = parseCriteria(lines, out);
  const seamDeclarations = parseSeamDeclarations(lines);
  const seams = seamsFromDeclarations(seamDeclarations);
  const testPaths = parseTestPaths(lines, out);

  const checked = criteria.some(({ evidence }) => evidence === "check");

  if (checked && none !== null) {
    out.push(
      lint(
        "checks-command",
        none.line,
        "- None: cannot stand beside a check criterion; list the commands that prove it."
      )
    );
  }

  if (
    checked &&
    !seams.length &&
    !seamDeclarations.some(({ value }) => /^none$/iu.test(value))
  ) {
    const [range] = [
      ...agentSubsections(lines, CHECKS_HEADING),
      ...sectionRanges(lines, PLAN_HEADINGS.agentDetails),
    ];

    out.push(
      lint(
        "missing-seams",
        range ? (lines[range.start]?.line ?? null) : null,
        "Check criteria have no test seams; declare Seams: <entry points> or Seams: none when inapplicable."
      )
    );
  }

  lintTaskSections(sections, out);
  const overlapWarnings = lintTasks(tasks, changes, criteria, out);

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

  const governed = governedText(source);

  const plan: ParsedPlan = {
    title: documentTitle(source),
    box: boxValues(source),
    glance: parseGlance(lines),
    keyDecisions: bullets(lines, PLAN_HEADINGS.decisions),
    criteria: criteria.map(({ draft, ...criterion }) => criterion),
    tasks: tasks.map(({ draft, ...task }) => task),
    changes,
    verification: { manual },
    checks,
    seams,
    ...(testPaths.length > 0 && { testPaths }),
    warnings: overlapWarnings,
    traceability: keyValues(
      lines,
      agentSubsections(lines, TRACEABILITY_HEADING)
    ),
    governedText: governed,
    sharedContext: sharedPlanContext(governed),
  };

  return { ok: true, plan, warnings };
};

// NOTE: Background, Key Decisions & Assumptions and Out of Scope stay out: they hold rationale for planners, not rules for writers.
const SHARED_CONTEXT_HEADINGS = [
  PLAN_HEADINGS.glance,
  PLAN_HEADINGS.interfaces,
];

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
