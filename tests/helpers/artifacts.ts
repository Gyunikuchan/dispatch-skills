// The text of each artifact format (spec, plan, design, context map): a format change lands here, and a test adds only the lines that it reads.
import assert from "node:assert/strict";

import { incrementDesignSource } from "../../scripts/fixtures/brief-golden-inputs.ts";
import { artifactHash } from "../../skills/dispatch/scripts/toolkit/artifacts.ts";

// SECTION: Spec

/** The smallest spec that `parseSpec` accepts: one REQ titled `title`. */
export const minimalSpec = (title = "Works") =>
  [
    "# Spec",
    "",
    "> **Status:** draft",
    "",
    "## Requirements",
    `### REQ-1 — ${title}`,
    "- Acceptance: works",
    "",
  ].join("\n");

/** A spec that parses clean with `count` REQs; a verifier render scaffolds its assignment from it. */
export const cleanSpec = (count = 1) =>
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

// SECTION: Plan sections, as the lines that a plan joins

/** One plan criterion line, `- [<id>] <title> (<satisfies> · <evidence>)`, with the `Review:` lines that an `inspect` or `review` criterion takes. */
export interface PlanCriterion {
  id: string;
  title: string;
  evidence: "check" | "inspect" | "review";
  /** The requirement IDs of the line; `REQ-1` when absent. */
  satisfies?: string;
  reviews?: readonly string[];
}

export interface PlanTask {
  id: string;
  title: string;
  /** `Works` when absent. */
  outcome?: string;
  /** `none` when absent. */
  prerequisites?: string;
  /** The SC IDs that the task owns. */
  criteria: readonly string[];
  /** Each file entry as `[ACTION] path`. */
  files: readonly string[];
}

interface PlanHeader {
  parent?: string;
  risk?: string;
  scope?: string;
}

export const planHeader = ({
  parent = `\`mission.spec.md\` · sha256:${"a".repeat(64)}`,
  risk = "low — fixture",
  scope = "tests",
}: PlanHeader = {}) => [
  `> **Parent:** ${parent}`,
  "> **Decide:** none",
  `> **Risk:** ${risk}`,
  `> **Scope:** ${scope}`,
  "",
];

export const taskMap = (tasks: readonly Omit<PlanTask, "files">[]) => [
  "## Task Map",
  "| ID | Title | Outcome | Prerequisites | Criteria |",
  "| --- | --- | --- | --- | --- |",
  ...tasks.map(
    ({ id, title, outcome = "Works", prerequisites = "none", criteria }) =>
      `| ${id} | ${title} | ${outcome} | ${prerequisites} | ${criteria.join(", ")} |`
  ),
  "",
];

/** The file entries of one task, each `[ACTION] path`. */
export const fileEntries = (
  files: readonly string[],
  purpose = "implements behavior."
) => files.flatMap((file) => [`#### ${file}`, `- Purpose: ${purpose}`]);

const criterionLines = ({
  id,
  title,
  evidence,
  satisfies = "REQ-1",
  reviews = [],
}: PlanCriterion) => [
  `- [${id}] ${title} (${satisfies} · ${evidence})`,
  ...reviews.map((review) => `  - Review: ${review}`),
];

export const successCriteria = (criteria: readonly PlanCriterion[]) => [
  "## Success Criteria",
  "",
  ...criteria.flatMap(criterionLines),
  "",
];

/** Agent Details with one check per command of `checks`; `sections` are the lines after them. */
export const agentDetails = (
  checks: readonly string[],
  sections: readonly string[] = []
) => [
  "## Agent Details",
  "",
  "<details>",
  "<summary>Worker constraints, automated tests & design traceability</summary>",
  "",
  "### Checks & Seams",
  ...(checks.length === 0
    ? ["- None: manual review only."]
    : checks.map((command) => `- \`${command}\``)),
  "",
  ...sections,
  "</details>",
  "",
];

/** The Agent Details lines that trace SC1 and its `file` to `increment` of the approved `design` text. */
export const traceability = (
  increment: string,
  design: string,
  file = "src/file.ts"
) => [
  "### Technical-Design Traceability",
  `- Approved revision: \`${artifactHash("design", design)}\``,
  `- Increment ID and inherited contract: ${increment} — fails closed; reverting restores the landed commit.`,
  "- Prerequisite evidence: none",
  `- Acceptance mapping: ${file} → SC1`,
  "",
];

// SECTION: Whole plans

const CHECKS = [
  'node -e "process.exit(0)"',
  "node -e \"process.stdout.write('contract')\"",
];

interface PlanParts {
  /** Two commands that pass when absent. */
  checks?: readonly string[];
  /** One `check` criterion per ID that a task owns when absent. */
  criteria?: readonly PlanCriterion[];
}

/** The smallest plan that `parsePlan` accepts for `tasks`. */
export const planOf = (
  tasks: readonly PlanTask[],
  {
    checks = CHECKS,
    criteria = tasks.flatMap(({ title, criteria: ids }) =>
      ids.map((id): PlanCriterion => ({
        id,
        title: `${title} works`,
        evidence: "check",
      }))
    ),
  }: PlanParts = {}
) =>
  [
    "# Work",
    "",
    ...taskMap(tasks),
    "## Proposed Changes",
    ...tasks.flatMap(({ id, title, files }) => [
      `### ${id} — ${title}`,
      ...fileEntries(files),
      "",
    ]),
    ...successCriteria(criteria),
    ...agentDetails(checks),
  ].join("\n");

/** The plan of one task that modifies `src/file.ts`. */
export const FILE_PLAN = planOf([
  {
    id: "T1",
    title: "File",
    criteria: ["SC1"],
    files: ["[MODIFY] src/file.ts"],
  },
]);

/** Puts a header under the title of a plan that has none. */
export const withHeader = (plan: string, header: PlanHeader) =>
  plan.replace("\n\n", () => `\n\n${planHeader(header).concat("").join("\n")}`);

const AFTER_CRITERIA = "\n\n## Agent Details";

/** Appends `criterion` after the last criterion of a plan whose criteria end at `## Agent Details`. */
export const addCriterion = (plan: string, criterion: PlanCriterion) => {
  assert.ok(plan.includes(AFTER_CRITERIA), "plan has no Agent Details anchor");

  return plan.replace(
    AFTER_CRITERIA,
    () => `\n${criterionLines(criterion).join("\n")}${AFTER_CRITERIA}`
  );
};

/** Replaces the criteria of a plan whose `## Success Criteria` section ends at `## Agent Details` with `criteria`. */
export const withCriteria = (
  plan: string,
  criteria: readonly PlanCriterion[]
) => {
  const section = /## Success Criteria\n[\s\S]*?(?=## Agent Details)/u;
  assert.ok(section.test(plan), "plan has no Success Criteria section");

  return plan.replace(section, () =>
    successCriteria(criteria).concat("").join("\n")
  );
};

/** A plan that lints clean against `cleanSpec()`; `tail` appends sections after Agent Details. */
export const cleanPlan = (tail = "") =>
  [
    "# Plan",
    "",
    ...planHeader(),
    "## At a Glance",
    "- What: it works.",
    ...taskMap([{ id: "T1", title: "Work", criteria: ["SC1"] }]),
    "## Proposed Changes",
    "### T1 — Work",
    "- The work works.",
    "<details>",
    "<summary>Worker spec & file changes</summary>",
    "",
    ...fileEntries(["[NEW] src/work.ts"], "implements the work."),
    "</details>",
    ...successCriteria([{ id: "SC1", title: "Work works", evidence: "check" }]),
    ...agentDetails(["node check"], ["- Seams: none", ""]),
    tail,
  ].join("\n");

/** `cleanPlan` with two presentation warnings and no defect. */
export const warnedPlan = () =>
  cleanPlan()
    .replace("## At a Glance\n- What: it works.\n", "")
    .replace("- Seams: none\n", "");

// SECTION: Design and context map

/** A design that lints clean against `cleanSpec()`; `tail` appends sections. */
export const cleanDesign = (tail = "") =>
  `${incrementDesignSource([["I01", "none", "none", "none"]]).replace("REQ-1 strategy", "- REQ-1 → I01")}${tail}`;

/** The context map that plan and design lint require beside the artifact. Its Coverage stays empty, so plan lint adds no coverage warnings. */
export const contextMap = (...entries: string[]) =>
  [
    "# Context map: work",
    "",
    "> **Commit:** 0000000",
    ">",
    "> **Tool:** text",
    "",
    "## Map",
    ...entries,
    "",
    "## Coverage",
    "",
  ].join("\n");
