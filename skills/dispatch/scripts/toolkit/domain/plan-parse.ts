import {
  labelledValues,
  lintDocumentShell,
  parentPin,
  parseRisk,
} from "./document-lint.ts";
import type { LintDefect } from "./document-lint.ts";
import { parseGlance } from "./glance.ts";
import {
  CODE_SPAN,
  isDetailWrapper,
  sectionsNamed,
  structuralLines,
} from "./markdown-structure.ts";
import type { StructuralLine } from "./markdown-structure.ts";
import { parseChanges } from "./plan-changes.ts";
import { parseCriteria } from "./plan-criteria.ts";
import { joinTaskMap, lintTaskSections, lintTasks } from "./plan-graph.ts";
import {
  AGENT_CONSTRAINTS_HEADING,
  CHECKS_HEADING,
  lint,
  PLAN_HEADINGS,
  PLAN_SCHEMA,
  PROSE_PLACEHOLDER,
  TRACE_FIELDS,
  TRACEABILITY_HEADING,
} from "./plan-schema.ts";
import { lintGlanceRestatesTaskMap, parseTaskMap } from "./plan-task-map.ts";
import { agentSubsections, parseVerification } from "./plan-verification.ts";
import type { ParsedPlan } from "./types.ts";

type PlanResult =
  | { ok: true; plan: ParsedPlan; warnings: LintDefect[] }
  | { ok: false; defects: LintDefect[]; warnings: LintDefect[] };

/** Parses and lints a plan; any defect-severity diagnostic fails the parse. */
export const parsePlan = (source: string): PlanResult => {
  const lines = structuralLines(source);
  const out: LintDefect[] = [];
  const { sections, changes } = parseChanges(lines, out);
  const taskMap = parseTaskMap(lines, out);
  const tasks = joinTaskMap(sections, taskMap.rows, out);
  const { checks, noneLine, seams, testPaths } = parseVerification(lines, out);
  const criteria = parseCriteria(lines, out);
  const checked = criteria.some(({ evidence }) => evidence === "check");

  if (checked && noneLine !== null) {
    out.push(
      lint(
        "checks-command",
        noneLine,
        "- None: cannot stand beside a check criterion; list the commands that prove it."
      )
    );
  }

  if (checked && seams?.length === 0) {
    const [section] = [
      ...agentSubsections(lines, CHECKS_HEADING),
      ...sectionsNamed(lines, PLAN_HEADINGS.agentDetails),
    ];

    out.push(
      lint(
        "missing-seams",
        section?.heading.line ?? null,
        "Check criteria have no test seams; declare Seams: <entry points> or Seams: none when inapplicable."
      )
    );
  }

  lintTaskSections(sections, out);
  lintTasks(tasks, changes, criteria, out);

  const glance = parseGlance(lines);

  if (glance === null) {
    out.push(
      lint("missing-section", null, "Plan has no ## At a Glance section.")
    );
  }

  lintGlanceRestatesTaskMap(lines, taskMap.rows, out);

  for (const entry of lines) {
    if (PROSE_PLACEHOLDER.test(entry.text.replaceAll(CODE_SPAN, ""))) {
      out.push(
        lint("placeholder", entry.line, "Plan contains a prose placeholder.")
      );
    }
  }

  const { header, defects, warnings } = lintDocumentShell(
    lines,
    PLAN_SCHEMA,
    out
  );

  if (defects.length) {
    return { ok: false, defects, warnings };
  }

  const [trace] = agentSubsections(lines, TRACEABILITY_HEADING);

  const plan: ParsedPlan = {
    title: header.title,
    parent: parentPin(header),
    risk: parseRisk(header),
    glance,
    criteria,
    tasks,
    changes,
    checks,
    seams: seams ?? [],
    ...(testPaths.length > 0 && { testPaths }),
    traceability: trace
      ? labelledValues(trace.body, Object.values(TRACE_FIELDS))
      : null,
    sharedContext: sharedPlanContext(lines),
    taskMapHead: taskMap.head,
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
const sharedPlanContext = (lines: readonly StructuralLine[]) => {
  const constraints = agentSubsections(lines, AGENT_CONSTRAINTS_HEADING)
    .slice(0, 1)
    .filter(({ body }) =>
      body.some(
        (entry) => entry.text.trim() !== "" && !isDetailWrapper(entry.text)
      )
    );

  return [
    ...SHARED_CONTEXT_HEADINGS.flatMap((heading) =>
      sectionsNamed(lines, heading).slice(0, 1)
    ),
    ...constraints,
  ]
    .toSorted((left, right) => left.heading.line - right.heading.line)
    .map(({ heading, body }) => unfoldedLines([heading, ...body]))
    .join("\n\n");
};
