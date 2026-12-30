import assert from "node:assert/strict";
import path from "node:path";
import { test } from "node:test";

import {
  briefBarBullet,
  briefQuality,
} from "../../skills/dispatch/scripts/toolkit/brief-shared.ts";
import { DISPATCH_RULES_ROLES } from "../../skills/dispatch/scripts/toolkit/dispatch-rules.ts";
import { parseContextMap } from "../../skills/dispatch/scripts/toolkit/domain/context.ts";
import { parseDesign } from "../../skills/dispatch/scripts/toolkit/domain/design.ts";
import { parsePlan } from "../../skills/dispatch/scripts/toolkit/domain/plan-parse.ts";
import {
  AGENT_CONSTRAINTS_HEADING,
  CHECKS_HEADING,
  PLAN_HEADINGS,
  TRACE_FIELDS,
  TRACEABILITY_HEADING,
} from "../../skills/dispatch/scripts/toolkit/domain/plan-schema.ts";
import { selectTaskBrief } from "../../skills/dispatch/scripts/toolkit/domain/plan-views.ts";
import {
  familiesIn,
  qualityCriteria,
} from "../../skills/dispatch/scripts/toolkit/domain/quality-bar.ts";
import { REQUIRED_RULES_BY_CONSUMER } from "../../skills/dispatch/scripts/toolkit/domain/quality-families.ts";
import type { QualityConsumer } from "../../skills/dispatch/scripts/toolkit/domain/quality-families.ts";
import {
  parseSpec,
  SPEC_HEADINGS,
} from "../../skills/dispatch/scripts/toolkit/domain/spec.ts";
import { checkStory } from "../../skills/dispatch/scripts/toolkit/domain/story.ts";
import { CONTRACT_FIELDS } from "../../skills/dispatch/scripts/toolkit/domain/types.ts";
import { isRelativeLinkTarget } from "../../skills/dispatch/scripts/toolkit/template-blocks.ts";
import { defined, narrow } from "../helpers/guards.ts";
import { markdownFiles, readOverlay } from "./scan.ts";

const REFERENCES = "skills/dispatch/references";

const readTemplate = (name: string) =>
  readOverlay(`${REFERENCES}/templates/${name}`);

// NOTE: fences are ````markdown only when the body holds fenced blocks.
const skeletonOf = (template: string) =>
  defined(
    /(?<fence>`{3,})markdown\n(?<body>[\s\S]*?)\k<fence>/u.exec(template)
      ?.groups?.["body"]
  );

const field = (name: string) => `- ${name}:`;

test("each template holds every heading and field that the code reads by name", () => {
  for (const [name, starts] of [
    [
      "plan.md",
      [
        ...Object.values(PLAN_HEADINGS),
        AGENT_CONSTRAINTS_HEADING,
        CHECKS_HEADING,
        TRACEABILITY_HEADING,
        ...Object.values(TRACE_FIELDS).map(field),
      ],
    ],
    ["spec.md", Object.values(SPEC_HEADINGS)],
    ["design.md", CONTRACT_FIELDS.map(field)],
  ] as const) {
    const lines = skeletonOf(readTemplate(name)).split("\n");

    assert.deepEqual(
      starts.filter(
        (start) =>
          !lines.some((line) =>
            start.startsWith("#") ? line === start : line.startsWith(start)
          )
      ),
      [],
      name
    );
  }

  assert.deepEqual(
    parseContextMap(readTemplate("context-map.md"), () => null)
      .sections.filter(({ present }) => !present)
      .map(({ section }) => section),
    []
  );
});

test("the design template parses without a defect or warning", () => {
  const template = readTemplate("design.md");

  let source = skeletonOf(template);

  source = source
    .replace(
      "<`<spec path>` · sha256:<hex>>",
      `\`governing.spec.md\` · sha256:${"a".repeat(64)}`
    )
    .replace("<low|med|high>", "low")
    .replace("<count>", "1");
  source = source
    .replace("### AD-<n> — <title>", "### AD-1 — Concrete decision")
    .replace("REQ-<n>", "REQ-1")
    .split("\n")
    .map((line) => {
      if (/^<\/?(?:details|summary)>/u.test(line)) {
        return line;
      }

      // NOTE: relation fields take `none` and boundary fields a backticked contract, which keeps the skeleton clear of `missing-boundary-tokens`.
      const field =
        /^- (?<cap1>Parallel with|Conflicts with|Rollback boundary|Affected contracts):/u.exec(
          line
        )?.[1];

      if (field === "Parallel with" || field === "Conflicts with") {
        return `- ${field}: none`;
      }

      return line.replaceAll(
        /<[^>]+>/gu,
        field === undefined ? "Concrete behavior" : "`Concrete behavior`"
      );
    })
    .join("\n");
  const parsed = parseDesign(source);
  assert.ok(parsed.ok, JSON.stringify(parsed));
  assert.deepEqual(parsed.warnings, []);
});

test("the story example of the walkthrough template passes the story check", () => {
  const example = /```json\n(?<body>[\s\S]*?)```/u.exec(
    readTemplate("walkthrough.md")
  )?.groups?.["body"];

  const checked = checkStory(defined(example), {
    files: null,
    claims: [],
    criteria: [],
    ids: [],
    followUps: 0,
    testFiles: [],
    followUpTests: [],
  });

  assert.ok("story" in checked, JSON.stringify(checked));
});

test("the plan template parses without a warning and each field reaches the parsed plan", () => {
  const template = readTemplate("plan.md");

  // The criterion fields stand in the field notes, outside the skeleton's plain line.
  for (const label of [
    "Review:",
    "Enforcement infeasibility:",
    "Integration:",
  ]) {
    assert.ok(template.includes(label), label);
  }

  let source = skeletonOf(template);

  // NOTE: a spec-pinned plan holds no design traceability; the command line replaces the `None:` option.
  source = source
    .replace(/\n### Design Traceability\n[\s\S]*?(?=\n\n<\/details>)/u, "")
    .replace("\n- None: <reason>", "")
    .replace("<one executable command>", "npm run lint")
    .replace(
      "<checkable outcome> (REQ-<n>[, REQ-<n>...] · <check|inspect|review>)",
      "Output stays usable (REQ-1 · check)"
    )
    .replace("<directory or file>[, <directory or file>...]", "qa/")
    .replace("<test entry point>[, <test entry point>...]", "none")
    .replace("<shared limit every task must preserve>", "Keep API.");

  const replacements = {
    "<Goal Description>": "Check output",
    "<problem and outcome>": "Keep output usable",
    "<`<design path>` · I<nn> | `<spec path>` · sha256:<hex>>": `\`governing.spec.md\` · sha256:${"a".repeat(64)}`,
    "<reader decision, or none>": "none",
    "<low|med|high>": "low",
    "<reason>": "isolated change",
    "<paths or components>": "src",
    "T<n>": "T1",
    "<Task title>": "Keep output usable",
    "<One-line deliverable>": "Keep output usable.",
    "<How behaviour changes and works for this task; not the Task Map outcome restated.>":
      "Keep output usable.",
    "<optional task-specific constraints, including why each non-obvious prerequisite is needed>":
      "Keep API.",
    "SC<n>[, SC<n>...]": "SC1",
    "<non-obvious pre/post-condition or exception; omit for routine edits>":
      "keep deprecated flag",
    "<optional: utility for a well-specified, self-contained task, else coding>":
      "utility",
    "<generator command>": "npm run generate",
    "<path> — <why this unordered task also writes the path>":
      "src/edit.ts — shares the edit with an unordered task",
  };

  for (const [key, value] of Object.entries(replacements)) {
    source = source.replaceAll(key, value);
  }

  const paths = [
    "src/new.ts",
    "src/edit.ts",
    "src/delete.ts",
    "src/generated.ts",
  ];

  for (const file of paths) {
    source = source.replace("<relative-path>", file);
  }

  source = source.replace(
    "<relative-path>[, <relative-path>...]",
    "src/edit.ts"
  );
  const result = parsePlan(source);

  if (!("plan" in result) || result.plan === undefined) {
    throw new Error(JSON.stringify(result));
  }

  assert.deepEqual(result.warnings, []);

  const brief = selectTaskBrief(result.plan, "T1");

  if (brief === null) {
    throw new Error("missing T1 brief");
  }

  assert.equal(brief.task.summary, "Keep output usable.");
  assert.deepEqual(brief.task.behaviour, ["Keep output usable."]);
  assert.deepEqual(brief.task.constraints, ["Keep API."]);
  assert.deepEqual(result.plan.checks, ["npm run lint"]);
  assert.deepEqual(result.plan.testPaths, ["qa"]);
  assert.deepEqual(
    result.plan.criteria.map(({ id, evidence, satisfies }) => [
      id,
      evidence,
      satisfies,
    ]),
    [["SC1", "check", ["REQ-1"]]]
  );
  assert.match(
    defined(brief.changes[1]).note,
    /Invariants:.*keep deprecated flag/u
  );
  assert.equal(brief.task.tier, "utility");
  assert.deepEqual(
    brief.changes.find((change) => change.path === "src/generated.ts")?.inputs,
    ["src/edit.ts"]
  );
});

test("the spec template parses without a defect or warning", () => {
  const template = readTemplate("spec.md");

  const source = skeletonOf(template)
    .replace("### REQ-<n> — <title>", "### REQ-1 — Concrete title")
    .replace("### DEC-<n> — <title>", "### DEC-1 — Concrete title");

  const result = parseSpec(source);
  assert.ok(result.ok, JSON.stringify(result));
  assert.deepEqual(result.warnings, []);
});

const roleBlockProblems = (text: string) => {
  const problems: string[] = [];
  let open: string | null = null;

  for (const [index, line] of text.split("\n").entries()) {
    const marker = /^<!-- (?<close>\/)?role: (?<roles>[a-z, -]+) -->$/u.exec(
      line
    )?.groups;

    const roles = marker?.["roles"];
    const where = `line ${String(index + 1)}`;

    if (roles !== undefined) {
      if (
        !roles
          .split(", ")
          .every((role) => DISPATCH_RULES_ROLES.some((known) => known === role))
      ) {
        problems.push(`${where}: unknown role in "${roles}"`);
      }

      if (marker?.["close"] === undefined) {
        if (open !== null) {
          problems.push(`${where}: nested block`);
        }

        open = roles;
      } else {
        if (open !== roles) {
          problems.push(
            `${where}: close "${roles}" does not repeat open "${String(open)}"`
          );
        }

        open = null;
      }
    } else if (open === null && line.trim() !== "" && !/^#{1,2} /u.test(line)) {
      problems.push(`${where}: text outside a role block`);
    }
  }

  if (open !== null) {
    problems.push(`unclosed block "${open}"`);
  }

  return problems;
};

test("dispatch-rules.md and host files hold only paired role blocks and headings", () => {
  for (const file of [
    `${REFERENCES}/templates/dispatch-rules.md`,
    ...markdownFiles(`${REFERENCES}/hosts`),
  ]) {
    assert.deepEqual(roleBlockProblems(readOverlay(file)), [], file);
  }

  assert.deepEqual(roleBlockProblems("text\n"), [
    "line 1: text outside a role block",
  ]);

  // A host file that adds no rule keeps its title only.
  assert.deepEqual(roleBlockProblems("# Codex\n"), []);
  assert.deepEqual(
    roleBlockProblems("<!-- role: host -->\nx\n<!-- /role: explorer -->\n"),
    ['line 3: close "explorer" does not repeat open "host"']
  );
  assert.deepEqual(
    roleBlockProblems("<!-- role: writer -->\n<!-- /role: writer -->\n"),
    ['line 1: unknown role in "writer"', 'line 2: unknown role in "writer"']
  );
});

test("each consumer's quality slice holds exactly its required families", () => {
  const quality = readTemplate("quality-bar.md");
  const specStage = readOverlay(`${REFERENCES}/spec-stage.md`);

  for (const [name, families] of Object.entries(REQUIRED_RULES_BY_CONSUMER)) {
    const consumer = narrow(
      name,
      (value): value is QualityConsumer => typeof value === "string"
    );

    assert.deepEqual(
      familiesIn(qualityCriteria(quality, consumer, 0, specStage)).toSorted(),
      [...families].toSorted(),
      consumer
    );
  }
});

test("no shipped text that fills a brief slot holds a relative link", () => {
  const skillRoot = path.resolve("skills/dispatch");

  const consumers = Object.keys(REQUIRED_RULES_BY_CONSUMER).map((name) =>
    narrow(name, (value): value is QualityConsumer => typeof value === "string")
  );

  const filled = [
    ...consumers.map((name) => [name, briefQuality(skillRoot, name)] as const),
    ...["fix-bar", "proportionality", "evidence", "plan", "design"].map(
      (name) => [name, briefBarBullet(skillRoot, name)] as const
    ),
    ...["context-map.md", "review-severity.md"].map(
      (name) => [name, readTemplate(name)] as const
    ),
  ];

  for (const [name, text] of filled) {
    const relative = [
      ...text.matchAll(/\[[^\]]+\]\((?<target>[^)]+)\)/gu),
    ].filter((link) => isRelativeLinkTarget(defined(link.groups?.["target"])));

    assert.deepEqual(
      relative.map(([link]) => link),
      [],
      name
    );
  }
});

test("no rendered brief keeps a template marker, an open slot, a relative link or an unresolved skill path", () => {
  // The goldens hold the fullest render of every brief and review prompt.
  const goldens = markdownFiles("tests/fixtures/brief-golden");

  assert.ok(goldens.length > 0, "goldens found");

  for (const file of goldens) {
    assert.doesNotMatch(
      readOverlay(file),
      /<!--|\{\{\w+\}\}|<<slot:|\]\((?!<|https?:)|<skills-dir>/u,
      file
    );
  }
});
