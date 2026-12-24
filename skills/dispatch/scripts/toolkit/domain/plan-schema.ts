// What references/templates/plan.md fixes for the plan parser and lint: headings, summary box and code severities.

import {
  DESIGN_PIN_VALUE,
  linter,
  PLACEHOLDER_WORDS,
  RESOLUTION_HEADING,
  SPEC_PIN_VALUE,
} from "./document-lint.ts";
import type { DocumentSchema } from "./document-lint.ts";
import { GLANCE_HEADING } from "./glance.ts";
import { TASK_ID_SOURCE } from "./ids.ts";
import type { SkippableText } from "./types.ts";

/** The plan's `##` sections in template order; every section is optional to the order lint. */
export const PLAN_HEADINGS = {
  glance: GLANCE_HEADING,
  background: "## Background",
  taskMap: "## Task Map",
  interfaces: "## Key Interfaces & Data",
  changes: "## Proposed Changes",
  decisions: "## Key Decisions & Assumptions",
  outOfScope: "## Out of Scope",
  rollback: "## Rollback & Blast Radius",
  criteria: "## Success Criteria",
  verification: "## Verification Plan",
  agentDetails: "## Agent Details",
} as const;

export const PLAN_SKIPPABLE: SkippableText = {
  sections: [PLAN_HEADINGS.glance, PLAN_HEADINGS.background],
};

/** The `###` subsections of `## Agent Details`. */
export const AGENT_CONSTRAINTS_HEADING = "### Constraints";
export const CHECKS_HEADING = "### Checks & Seams";
export const TRACEABILITY_HEADING = "### Technical-Design Traceability";

/** The entries that `### Technical-Design Traceability` requires. */
export const TRACE_FIELDS = {
  revision: "Approved revision",
  inherited: "Increment ID and inherited contract",
  prerequisites: "Prerequisite evidence",
  acceptance: "Acceptance mapping",
} as const;

export const TASK_HEADING = new RegExp(
  String.raw`^###\s+(?<cap1>${TASK_ID_SOURCE})\s+[—–-]\s+(?<cap2>\S.*?)\s*$`,
  "u"
);

export const PROSE_PLACEHOLDER = new RegExp(
  String.raw`\b(?:${PLACEHOLDER_WORDS})\b`,
  "iu"
);

// NOTE: names are stripped because Node 22 (V8 12.4) rejects duplicate named groups, even across alternatives.
const unnamed = (pattern: RegExp) =>
  pattern.source.replaceAll(/\(\?<[A-Za-z]\w*>/gu, "(");

/** Parent forms: a governing spec pinned by checksum or a design increment. */
const PARENT_VALUE = new RegExp(
  `(?:${unnamed(SPEC_PIN_VALUE)})|(?:${unnamed(DESIGN_PIN_VALUE)})`,
  "u"
);

export const PLAN_SEVERITIES = {
  "missing-success-criteria": "defect",
  "proposed-changes": "defect",
  "change-heading": "defect",
  "unknown-change-marker": "defect",
  "invalid-change-path": "defect",
  "duplicate-change-path": "defect",
  "agent-details": "defect",
  "checks-section": "defect",
  "checks-owner": "defect",
  "checks-command": "defect",
  "success-criteria": "defect",
  "criterion-format": "defect",
  "criterion-id": "defect",
  "criterion-evidence": "defect",
  "duplicate-id": "defect",
  "task-heading": "defect",
  "task-ownership": "defect",
  "task-criteria": "defect",
  "task-map": "defect",
  "task-tier": "defect",
  "governing-missing": "defect",
  "design-traceability": "defect",
  "scoped-requirement-missing": "defect",
  "unsatisfied-requirement": "defect",
  "unknown-requirement": "defect",
  placeholder: "warning",
  "task-map-title": "warning",
  overlap: "warning",
  "missing-seams": "warning",
  "missing-summary-box": "warning",
  "summary-label": "warning",
  "section-order": "warning",
  "missing-satisfies": "warning",
  "outside-increment": "warning",
  "task-summary": "warning",
  "task-behaviour": "warning",
  "task-overlap": "warning",
  "criterion-critical-review": "warning",
  "change-path-excluded": "warning",
  "generated-command": "warning",
  "criterion-review": "warning",
  "missing-section": "warning",
  "unfolded-section": "warning",
  "missing-prerequisite": "warning",
  cycle: "warning",
  "generated-inputs": "warning",
  "glance-restates-task-map": "warning",
} as const;

export const lint = linter(PLAN_SEVERITIES);

/** The same faults where only one side names the governing file: a `Parent:` pin without a bind, or a bound design that the plan does not pin. */
export const advisoryLint = linter({
  "governing-missing": "warning",
  "design-traceability": "warning",
} as const);

export const PLAN_SCHEMA: DocumentSchema = {
  sectionOrder: [...Object.values(PLAN_HEADINGS), RESOLUTION_HEADING],
  lint,
  box: {
    labels: ["Parent", "Decide", "Risk", "Scope"],
    rules: { Parent: PARENT_VALUE },
  },
};
