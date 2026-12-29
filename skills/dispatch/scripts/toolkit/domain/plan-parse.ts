import {
  labelledValues,
  lintDocumentShell,
  parentPin,
  parseRisk,
} from "./document-lint.ts";
import type { LintDefect } from "./document-lint.ts";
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

export const parsePlan = (source: string): PlanResult => {
  const lines = structuralLines(source);
  const out: LintDefect[] = [];
  const { sections, changes } = parseChanges(lines, out);
  const taskMap = parseTaskMap(lines, out);
  const tasks = joinTaskMap(sections, taskMap.rows, out);

  const { noneLine, seamsStated, ...verified } = parseVerification(lines, out);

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

  if (checked && !seamsStated) {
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

  if (sectionsNamed(lines, PLAN_HEADINGS.glance).length === 0) {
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
  const scenarios = runtimeScenarios(lines);

  const plan: ParsedPlan = {
    title: header.title,
    parent: parentPin(header),
    risk: parseRisk(header),
    criteria,
    tasks,
    changes,
    ...verified,
    traceability: trace
      ? labelledValues(trace.body, Object.values(TRACE_FIELDS))
      : null,
    sharedContext: sharedPlanContext(lines),
    taskMapHead: taskMap.head,
    ...(scenarios !== undefined && { scenarios }),
  };

  return { ok: true, plan, warnings };
};

// NOTE: Background, Key Decisions & Assumptions and Out of Scope stay out: they hold rationale for planners, not rules for writers.
const SHARED_CONTEXT_HEADINGS = [
  PLAN_HEADINGS.glance,
  PLAN_HEADINGS.interfaces,
];

/** Fold wrappers and repeated blank lines would only cost a brief bytes. */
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

const runtimeScenarios = (lines: readonly StructuralLine[]) => {
  const body = sectionsNamed(lines, PLAN_HEADINGS.scenarios)[0]?.body ?? [];

  const visible = body.some((entry) => {
    const shown = entry.fenced ? entry.original : entry.prose;

    return shown.trim() !== "" && !isDetailWrapper(shown);
  });

  return visible ? unfoldedLines(body) : undefined;
};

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
