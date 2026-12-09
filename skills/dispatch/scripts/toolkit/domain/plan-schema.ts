// What references/templates/plan.md fixes for the plan parser and lint: headings, summary box and code severities.

import { linter, RESOLUTION_HEADING, SPEC_PIN_VALUE } from "./document-lint.ts";
import type { DocumentSchema } from "./document-lint.ts";
import { INCREMENT_ID_SOURCE } from "./ids.ts";

/** The plan's `##` sections in template order; every section is optional to the order lint. */
export const PLAN_HEADINGS = {
  glance: "## At a Glance",
  background: "## Background",
  taskMap: "## Task Map",
  interfaces: "## Key Interfaces & Data",
  changes: "## Proposed Changes",
  decisions: "## Key Decisions & Assumptions",
  outOfScope: "## Out of Scope",
  rollback: "## Rollback & Blast Radius",
  criteria: "## Success Criteria",
  constraints: "## Constraints",
  verification: "## Verification Plan",
  traceability: "## Technical-Design Traceability",
} as const;

export const AUTOMATED_TESTS_HEADING = "### Automated Tests";
export const MANUAL_VERIFICATION_HEADING = "### Manual Verification";

/** A `Changes:` or `Purpose:` note bullet of a change entry. */
export const CHANGE_NOTE = /^[-*+]\s+(?:Changes|Purpose):[ \t]*(?<cap1>.*)$/u;

/** A design increment pin: the second `Parent:` form. */
export const DESIGN_PIN_VALUE = new RegExp(
  `^\`(?<cap1>[^\`\\s]+\\.design\\.md)\` · (?<cap2>${INCREMENT_ID_SOURCE})$`,
  "u"
);

// NOTE: names are stripped because Node 22 (V8 12.4) rejects duplicate named groups, even across alternatives.
const unnamed = (pattern: RegExp) =>
  pattern.source.replaceAll(/\(\?<[A-Za-z]\w*>/gu, "(");

/** Parent forms: a governing spec pinned by checksum or a design increment. */
const PARENT_VALUE = new RegExp(
  `(?:${unnamed(SPEC_PIN_VALUE)})|(?:${unnamed(DESIGN_PIN_VALUE)})`,
  "u"
);

const PLAN_SEVERITIES = {
  "missing-success-criteria": "defect",
  "proposed-changes": "defect",
  "change-heading": "defect",
  "unknown-change-marker": "defect",
  "invalid-change-path": "defect",
  "duplicate-change-path": "defect",
  "verification-plan": "defect",
  "automated-tests": "defect",
  "automated-tests-owner": "defect",
  "automated-command": "defect",
  "success-criteria": "defect",
  "criterion-format": "defect",
  "criterion-id": "defect",
  "criterion-mapping": "defect",
  "criterion-change-path": "defect",
  "criterion-check": "defect",
  "criterion-evidence": "defect",
  "duplicate-id": "defect",
  "task-heading": "defect",
  "task-ownership": "defect",
  "task-criteria": "defect",
  "criterion-task-changes": "defect",
  "task-map": "defect",
  "governing-missing": "defect",
  "design-traceability": "defect",
  "scoped-requirement-missing": "defect",
  "long-paragraph": "warning",
  placeholder: "warning",
  "ambiguous-command": "warning",
  "automated-tests-unavailable": "warning",
  "unsatisfied-requirement": "warning",
  "criterion-red-test-path": "warning",
  overlap: "warning",
  "missing-seams": "warning",
  "red-downgraded": "warning",
  "undeclared-test-path": "warning",
  "missing-summary-box": "warning",
  "summary-label": "warning",
  "filler-note": "warning",
  "section-order": "warning",
  "missing-satisfies": "warning",
  "unknown-requirement": "warning",
  "plan-id-in-test-name": "warning",
  "outside-increment": "warning",
  "task-summary": "warning",
  "task-behaviour": "warning",
  "task-overlap": "warning",
  "automated-test-duplicates-check": "warning",
  "criterion-critical-review": "warning",
  "change-path-excluded": "warning",
  "generated-command": "warning",
  "criterion-red-exception": "warning",
  "criterion-tests-path": "warning",
  "criterion-check-tests": "warning",
  "criterion-red-command": "warning",
  "criterion-review": "warning",
  "missing-section": "warning",
  "missing-prerequisite": "warning",
  cycle: "warning",
  "generated-inputs": "warning",
  "glance-restates-task-map": "warning",
  "diagram-missing-summary": "warning",
} as const;

export const lint = linter(PLAN_SEVERITIES);

export const PLAN_SCHEMA: DocumentSchema = {
  sectionOrder: [...Object.values(PLAN_HEADINGS), RESOLUTION_HEADING],
  lint,
  box: {
    labels: ["Parent", "Decide", "Risk", "Scope"],
    rules: { Parent: PARENT_VALUE },
  },
};
