/** A spec that parses clean with `count` REQs; a verifier render scaffolds its assignment from it. */
export const specSource = (count = 1) =>
  [
    "# Spec",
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
    "- None.",
    "## Discussion Record",
    "- None.",
    "",
  ].join("\n");
