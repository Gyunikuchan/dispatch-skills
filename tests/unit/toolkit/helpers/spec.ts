import { incrementDesignSource } from "../../../../scripts/fixtures/brief-golden-inputs.ts";

/** A spec that parses clean with `count` REQs; a verifier render scaffolds its assignment from it. */
export const specSource = (count = 1) =>
  [
    "# Spec",
    "",
    "> **Status:** draft",
    "",
    "## At a Glance",
    "- What: it works.",
    "## Intent & Problem",
    "- Users need it.",
    "## Background",
    "- Notes.",
    "## Requirements",
    ...Array.from({ length: count }, (_unused, index) => [
      `### REQ-${index + 1} — Title ${index + 1}`,
      "- Acceptance: it works.",
    ]).flat(),
    "## Non-goals",
    "- None.",
    "## Open Questions",
    "- None.",
    "## Decisions",
    "### DEC-1 — Choice",
    "- Choice: yes.",
    "## Constraints",
    "",
    "<details>",
    "<summary>Spec constraints</summary>",
    "",
    "- None.",
    "",
    "</details>",
    "",
    "## Discussion Record",
    "- None.",
    "",
  ].join("\n");

/** A plan that lints clean against `specSource()`; `tail` appends sections after Agent Details. */
export const planSource = (tail = "") =>
  [
    "# Plan",
    "",
    `> **Parent:** \`mission.spec.md\` · sha256:${"a".repeat(64)}`,
    "> **Decide:** none",
    "> **Risk:** low — fixture",
    "> **Scope:** tests",
    "",
    "## At a Glance",
    "- What: it works.",
    "## Task Map",
    "| ID | Title | Outcome | Prerequisites | Criteria |",
    "| --- | --- | --- | --- | --- |",
    "| T1 | Work | Works | none | SC1 |",
    "## Proposed Changes",
    "### T1 — Work",
    "- The work works.",
    "<details>",
    "<summary>Worker spec & file changes</summary>",
    "",
    "#### [NEW] src/work.ts",
    "- Purpose: implements the work.",
    "</details>",
    "## Success Criteria",
    "",
    "- [SC1] Work works (REQ-1 · check)",
    "",
    "## Agent Details",
    "<details>",
    "<summary>Worker constraints, automated tests & design traceability</summary>",
    "",
    "### Checks & Seams",
    "- `node check`",
    "- Seams: none",
    "",
    "</details>",
    "",
    tail,
  ].join("\n");

/** A design that lints clean against `specSource()`; `tail` appends sections. */
export const designSource = (tail = "") =>
  `${incrementDesignSource([["I01", "none", "none", "none"]]).replace("REQ-1 strategy", "- REQ-1 → I01")}${tail}`;

/** `planSource` with two presentation warnings and no defect. */
export const warnedPlanSource = () =>
  planSource()
    .replace("## At a Glance\n- What: it works.\n", "")
    .replace("- Seams: none\n", "");
