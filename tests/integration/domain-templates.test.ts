import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { measureBrief } from "../../scripts/brief-size.ts";
import { parseDesign } from "../../skills/dispatch/scripts/toolkit/domain/design.ts";
import {
  parsePlan,
  selectTaskBrief,
} from "../../skills/dispatch/scripts/toolkit/domain/plan.ts";
import {
  qualityBar,
  qualityCriteria,
} from "../../skills/dispatch/scripts/toolkit/domain/prompt.ts";
import { REVIEW_TAGS_BY_KIND } from "../../skills/dispatch/scripts/toolkit/domain/report.ts";
import { parseSpec } from "../../skills/dispatch/scripts/toolkit/domain/spec.ts";
import { reviewPrompt } from "../../skills/dispatch/scripts/toolkit/prompts.ts";
import { renderWalkthrough } from "../../skills/dispatch/scripts/toolkit/walkthrough.ts";
import { defined } from "../helpers/guards.ts";

const root = new URL(
  "../../skills/dispatch/references/templates/",
  import.meta.url
);

const KEPT = [
  "review-prompt.md",
  "review-prompt-code.md",
  "review-prompt-design.md",
  "review-prompt-plan.md",
  "plan.md",
  "design.md",
  "walkthrough.md",
  "spec.md",
  "writer-brief.md",
  "quality-bar.md",
  "review-severity.md",
  "context-map.md",
  "explorer-brief.md",
  "delegation.md",
  "fix-review-lite-brief.md",
  "increment-orchestrator-brief.md",
  "test-cleanup-brief.md",
  "verifier-brief.md",
  "plan-field-notes.md",
];

test("code review evidence is actionable with and without a bound plan", () => {
  for (const planPath of [undefined, "work.plan.md"]) {
    const prompt = reviewPrompt("code", {
      skillRoot: path.resolve("skills/dispatch"),
      spec: { path: "mission.spec.md", hash: `sha256:${"a".repeat(64)}` },
      artifact: "worktree",
      scope: "Full review",
      turnTarget: 10,
      round: 1,
      // eslint-disable-next-line typescript/strict-boolean-expressions -- test predicate intentionally checks fixture value truthiness.
      ...(planPath && { planPath }),
    });

    assert.ok(prompt.includes(`- Plan: ${planPath ?? "None"}`));
    assert.doesNotMatch(prompt, /absent or unfilled table|<Walkthrough Path>/u);
    // NOTE: rendered prompt text; the reviewer must see that evidence is the diff and tests, not a verification claim.
    assert.ok(prompt.includes("Walkthrough owns delivered behavior"));
    assert.match(prompt, /selected diff and tests/u);
    assert.match(
      prompt,
      // NOTE: rendered prompt text; the review prompt template states that the prompt does not prove commands ran.
      /does not establish that verification commands ran or final gates passed/u
    );
  }
});

test("review-prompt.md frame orders static slots before per-round slots", () => {
  const frame = defined(
    /````markdown\n(?<body>[\s\S]*?)\n````/u.exec(
      readFileSync(new URL("review-prompt.md", root), "utf-8")
    )?.groups?.["body"]
  );

  const at = (marker: string) => {
    const index = frame.indexOf(marker);
    assert.notEqual(index, -1, marker);

    return index;
  };

  const staticOrder = [
    "<<slot:opener>>",
    "### Review against",
    "### Inspection",
    "<<slot:inspection>>",
    "<<slot:quality>>",
    "### Tags",
    "### Budget",
    "### Severity",
    "### Reply",
    "<<slot:closing>>",
  ].map(at);

  const volatileOrder = [
    "<<slot:rereview>>",
    "<<slot:preregister>>",
    "### Context",
    "<Review Scope>",
  ].map(at);

  assert.deepEqual(
    [...staticOrder, ...volatileOrder],
    [...staticOrder, ...volatileOrder].toSorted((a, b) => a - b)
  );
  assert.ok(
    frame.endsWith("- Advisory Tool Turn Target: <Tool Turn Budget>"),
    "Context is the last frame section"
  );
});

test("fix-review-lite-brief.md puts the objective bars, reading bound, reply and evidence above the per-round inputs", () => {
  const brief = readFileSync(
    new URL("fix-review-lite-brief.md", root),
    "utf-8"
  );

  const order = [
    "## Objective",
    "{{fixBar}}\n{{mechanismBar}}",
    "## Reading bound",
    "## Reply",
    "## Evidence",
    "{{evidence}}",
    "## Accepted findings",
    "## Inputs",
    "{{withheld}}",
  ].map((marker) => brief.indexOf(marker));

  assert.ok(!order.includes(-1), String(order));
  assert.deepEqual(
    order,
    order.toSorted((a, b) => a - b)
  );
});

const headings = (text: string) =>
  [...text.matchAll(/^##? .+$/gmu)].flatMap((match) =>
    match[0].startsWith("## ") ? [match[0]] : []
  );

const boxLabels = (text: string) =>
  [...text.matchAll(/^> \*\*(?<g1>[^:]+):\*\*/gmu)].map((match) => match[1]);

const summaryLabels = (text: string) =>
  [...text.matchAll(/^- \*\*(?<g1>What|Artifacts|Summary|Counts):\*\*/gmu)].map(
    (match) => match[1]
  );

// NOTE: fences are ````markdown only when the body holds fenced blocks.
const skeletonOf = (template: string) =>
  defined(
    /(?<fence>`{3,})markdown\n(?<body>[\s\S]*?)\k<fence>/u.exec(template)
      ?.groups?.["body"]
  );

test("readable artifact templates: human layout sections, callouts, details and diagrams", async (t) => {
  for (const name of ["spec.md", "design.md", "plan.md", "walkthrough.md"]) {
    const template = readFileSync(new URL(name, root), "utf-8");

    const skeleton = skeletonOf(template);

    assert.equal(/^## .+$/mu.exec(skeleton)?.[0], "## At a Glance", name);

    if (name !== "walkthrough.md") {
      for (const type of ["NOTE", "IMPORTANT"]) {
        assert.ok(template.includes(`[!${type}]`), `${name}: ${type}`);
      }
    }

    if (name !== "spec.md") {
      assert.match(skeleton, /<details>\n/u, name);
      assert.match(skeleton, /\n\n<\/details>/u, name);
    }

    if (name === "design.md") {
      assert.doesNotMatch(skeleton, /<summary>[^<]*<\/summary>/u, name);

      const increment = defined(
        defined(skeleton.split("### I01\n")[1]).split(
          "\n## Final Integration"
        )[0]
      );

      assert.match(
        increment,
        /- <Observable behaviour this increment implements and how it works\.>\n\n<details>/u
      );
      assert.doesNotMatch(increment, /<summary>/u);
    }

    if (name === "walkthrough.md") {
      assert.match(skeleton, /<summary>Audit records<\/summary>/u, name);
    }

    if (name === "plan.md") {
      const task = defined(
        defined(skeleton.split("### T<n> — <Task title>")[1]).split(
          "\n## Success Criteria"
        )[0]
      );

      assert.match(
        task,
        /- <Observable behaviour this task implements and how it works\.>[\s\S]*?<details>/u
      );
      assert.doesNotMatch(task, /<summary>/u);

      const criteria = defined(
        defined(skeleton.split("## Success Criteria\n")[1]).split(
          "\n## Verification Plan"
        )[0]
      );

      assert.match(
        criteria,
        /- \[SC1\] <checkable outcome>\n {2}<details>\n\n {2}- Satisfies:/u
      );
      assert.doesNotMatch(criteria, /<summary>/u);
    }

    if (name === "plan.md" || name === "design.md") {
      assert.match(skeleton, /```mermaid\n/u, name);
      assert.match(skeleton, /Text summary: .+/u, name);
    }
  }

  await t.test(
    "design template parses under layered lint and preserves executable fields and exclusions",
    () => {
      const template = readFileSync(
        new URL("design.md", root),
        "utf-8"
      ).replaceAll("\r\n", "\n");

      assert.equal((template.match(/^> \*\*.*$/gmu) ?? []).length, 4);
      assert.equal((template.match(/^>$/gmu) ?? []).length, 3);

      const order = [
        "## At a Glance",
        "## Execution Status",
        "## Approach",
        "## Alternatives & Decisions",
        "## Risks, Security & Operations",
        "## Architecture & Boundaries",
        "## Increment Dependency Graph",
        "## Increment Details",
        "## Final Integration",
        "## Review Findings & Resolutions",
      ];

      for (let i = 1; i < order.length; i += 1) {
        assert.ok(
          template.indexOf(defined(order[i])) >
            template.indexOf(defined(order[i - 1])),
          order[i]
        );
      }

      let source = skeletonOf(template);

      source = source
        .replace(
          "<`<spec path>` · sha256:<hex>>",
          `\`governing.spec.md\` · sha256:${"a".repeat(64)}`
        )
        .replace("<low|med|high>", "low")
        .replace("<count>", "1")
        .replace(/\| I02 .*\n/u, "")
        .replace(/Next Action: .*\n/u, "Next Action: complete\n");
      source = source
        .replace("REQ-<n>", "REQ-1")
        .split("\n")
        .map((line) =>
          /^<\/?(?:details|summary)>/u.test(line)
            ? line
            : line.replaceAll(/<[^>]+>/gu, "Concrete behavior")
        )
        .join("\n");
      const parsed = parseDesign(source);
      assert.ok(parsed.ok, JSON.stringify(parsed));
      assert.deepEqual(
        parsed.warnings.filter(({ code }) =>
          ["missing-section", "section-order", "long-paragraph"].includes(code)
        ),
        []
      );
      assert.equal(defined(parsed.design.increments[0]).id, "I01");
      assert.deepEqual(
        parsed.warnings.filter(({ code }) => code === "increment-behaviour"),
        []
      );
      assert.deepEqual(defined(parsed.design.increments[0]).behaviour, [
        "Concrete behavior",
      ]);
      assert.equal(
        defined(parsed.design.details["I01"])["Outcome"],
        "Concrete behavior"
      );
      assert.ok(!parsed.design.governedText.includes("## Execution Status"));
      assert.ok(
        !parsed.design.governedText.includes("## Review Findings & Resolutions")
      );
    }
  );

  await t.test("walkthrough template uses the reviewer-first layout", () => {
    const template = readFileSync(
      new URL("walkthrough.md", root),
      "utf-8"
    ).replaceAll("\r\n", "\n");

    assert.equal((template.match(/^> \*\*.*$/gmu) ?? []).length, 0);
    assert.equal((template.match(/^>$/gmu) ?? []).length, 0);
    assert.match(template, /^- \*\*Artifacts:\*\*/mu);
    assert.match(template, /^- \*\*Counts:\*\*/mu);

    const skeleton = skeletonOf(template);

    assert.ok(
      skeleton.includes(
        "### T<n> — <task title>\n\n- <Task Map outcome> ([plan task](<relative href>#<task heading slug>))\n\n<details>"
      )
    );
    assert.match(
      skeleton,
      /- `<relative-path>` · <created \| modified \| deleted>/u
    );
    assert.doesNotMatch(skeleton, /#### \[|Changes:/u);
    assert.match(skeleton, /<summary>Audit records<\/summary>/u);
    assert.match(skeleton, /\|\s*SC\s*\|\s*Evidence\s*\|/u);

    const labels = [
      // eslint-disable-next-line eslint/prefer-named-capture-group -- positional groups are used by the assertion below.
      ...skeleton.matchAll(/^- \*\*(What|Artifacts|Summary|Counts):\*\*/gmu),
    ].map((match) => match[1]);

    assert.deepEqual(labels, ["What", "Artifacts", "Summary", "Counts"]);
    assert.match(
      skeleton,
      /<details>\n<summary>Detailed counts<\/summary>\n\n- \*\*Counts:\*\*/u
    );
    assert.deepEqual(headings(skeleton), [
      "## At a Glance",
      "## Visuals",
      "## Review Focus",
      "## Behaviour Changes",
      "## Verification",
      "## Runtime Proof",
      "## Deviations & Follow-ups",
      "## Review Findings & Resolutions",
      "## Appendix",
    ]);
    assert.deepEqual(boxLabels(template), []);
    assert.match(template, /\[review rules\]\(\.\.\/review-rules.md\)/u);

    const proofSkeleton = skeleton.slice(
      skeleton.indexOf("## Runtime Proof"),
      skeleton.indexOf("## Deviations & Follow-ups")
    );

    for (const part of [
      /^- \*\*Outcome:\*\* <outcome> \(cycle <n>\)$/mu,
      /^- \*\*Spec:\*\*/mu,
      /^- \*\*Report:\*\* \[/mu,
      /^- \*\*Cycles:\*\*\n {2}- cycle <n>: <span> · verifiers returned <v> · briefs rendered <b>$/mu,
      /^- \*\*Grades:\*\* <grade> <n> · <grade> <n>$/mu,
      /^<details>\n<summary>Claims \(<n>\)<\/summary>\n\n\| ID \| REQ \| Claim \| Grade \| Detail \| Cycle \| Evidence \| Source \|$/mu,
      /^- \*\*Limits:\*\*$/mu,
      /^- \*\*Concerns:\*\*$/mu,
      /^- \*\*Warnings:\*\*$/mu,
      /^- \*\*Later no-op records:\*\*$/mu,
      /^- Fix `<commit>`: <reason> — re-checked in cycle <n>$/mu,
      /^- Fix `<commit>`: <reason> — unaffected: <rationale>$/mu,
      /^- Fix `<commit>`: <reason> — unaddressed$/mu,
      /<details>\n<summary>Artifacts \(<n>\)<\/summary>/u,
    ]) {
      assert.match(proofSkeleton, part);
    }

    assert.match(template, /verification-summary\.md/u);

    const toolkit = readFileSync(
      new URL("../toolkit.md", root),
      "utf-8"
    ).replaceAll("\r\n", "\n");

    const renderSection = toolkit.slice(
      toolkit.indexOf("### report render"),
      toolkit.indexOf("### report complete")
    );

    assert.match(renderSection, /verification-summary\.md/u);

    const rendered = renderWalkthrough({
      title: "Example",
      specPath: "example.spec.md",
      specHash: `sha256:${"a".repeat(64)}`,
      planPath: "example.plan.md",
      planHash: `sha256:${"b".repeat(64)}`,
      risk: "med",
      delivered: null,
      glance: {
        what: "The example shows the result.",
        how: "The report reads the bound plan.",
        visuals: "",
      },
      focus: { bullets: [] },
      tasks: [
        {
          id: "T1",
          title: "Add a file",
          outcome: "The new file supports the feature.",
          behaviour: ["The report describes the feature."],
        },
      ],
      statuses: [
        {
          criterion: "SC1",
          state: "manual",
          seq: 1,
          quote: "approved",
          evidence: "manual/proof.md",
        },
      ],
      changes: [
        {
          action: "NEW",
          path: "src/new.ts",
          owners: [{ id: "T1", title: "Add a file" }],
        },
      ],
      edits: [],
      unplannedPaths: [],
      openEscalations: [],
      deferredRulings: [],
      deferredEscalations: [],
      userRecords: [],
      reviewRows: [],
      reviewRounds: [],
      reviewFixes: [],
    });

    assert.deepEqual(headings(skeleton), headings(rendered));
    assert.deepEqual(summaryLabels(skeleton), summaryLabels(rendered));
    assert.match(
      rendered,
      /### T1 — Add a file\n\n- The new file supports the feature\. \(\[plan task\]\(example\.plan\.md#t1--add-a-file\)\)\n\n<details>\n\n- `src\/new\.ts` · created\n\n<\/details>/u
    );
    assert.match(
      rendered,
      /### Manual\n\n- SC1 · User evidence: manual\/proof\.md; quote: approved/u
    );
    assert.doesNotMatch(rendered, /#### \[|Changes:/u);
  });

  await t.test(
    "plan template parses under layered lint and preserves executable contracts",
    () => {
      const template = readFileSync(new URL("plan.md", root), "utf-8");

      const order = [
        "## At a Glance",
        "## Background",
        "## Key Interfaces & Data",
        "## Key Decisions & Context",
        "## Constraints",
        "## Open Questions & Assumptions",
        "## Out of Scope",
        "## Task Map",
        "## Technical-Design Traceability",
        "## Proposed Changes",
        "## Success Criteria",
        "## Verification Plan",
        "## Rollback & Blast Radius",
        "## Review Findings & Resolutions",
      ];

      for (let i = 1; i < order.length; i += 1) {
        assert.ok(
          template.indexOf(defined(order[i])) >
            template.indexOf(defined(order[i - 1]))
        );
      }

      assert.equal((template.match(/^> \*\*.*$/gmu) ?? []).length, 4);
      assert.equal((template.match(/^>$/gmu) ?? []).length, 3);
      assert.match(
        template,
        /- #### \[MODIFY\].*\n {2}- Changes:.*\n {2}- Invariants:/u
      );

      for (const label of [
        "Pre-existing:",
        "RED exception:",
        "Enforcement infeasibility:",
        "Integration:",
        "Overlap:",
        "Seams:",
      ]) {
        assert.ok(template.includes(label));
      }

      let source = skeletonOf(template);

      source = source.replace(
        /## Success Criteria[\s\S]*?(?=## Verification Plan)/u,
        "## Success Criteria\n- [SC1] Output stays usable\n  - Satisfies: REQ-1\n  - Changes: src/new.ts, src/edit.ts, src/delete.ts, src/generated.ts\n  - Check: `npm test`\n  - Evidence: check\n\n"
      );
      source = source.replace(
        /## Verification Plan[\s\S]*?(?=## Review Findings)/u,
        "## Verification Plan\n### Automated Tests\n- `npm run lint`\n\n"
      );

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
        "<Plain-language outcome>": "Keep output usable.",
        "<Observable behaviour this task implements and how it works.>":
          "Keep output usable.",
        "<optional task-specific constraints, including why each non-obvious prerequisite is needed>":
          "Keep API.",
        "SC<n>[, SC<n>...]": "SC1",
        "<file-specific exception>": "keep deprecated flag",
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

      assert.deepEqual(
        result.warnings.filter(({ code }) =>
          ["missing-section", "section-order", "long-paragraph"].includes(code)
        ),
        []
      );

      const brief = selectTaskBrief(result.plan, "T1");

      if (brief === null) {
        throw new Error("missing T1 brief");
      }

      assert.equal(brief.task.summary, "Keep output usable.");
      assert.deepEqual(
        result.warnings.filter(({ code }) => code === "task-behaviour"),
        []
      );
      assert.deepEqual(brief.task.behaviour, ["Keep output usable."]);
      assert.deepEqual(brief.task.constraints, ["Keep API."]);
      assert.match(
        defined(brief.changes[1]).note,
        /Invariants:.*exception: keep deprecated flag/u
      );
      assert.deepEqual(brief.task.generated, [
        { path: "src/generated.ts", inputs: ["src/edit.ts"] },
      ]);
    }
  );

  await t.test("templates: spec template skeleton lints cleanly", () => {
    const template = readFileSync(new URL("spec.md", root), "utf-8").replaceAll(
      "\r\n",
      "\n"
    );

    const source = skeletonOf(template)
      .replace("### REQ-<n> — <title>", "### REQ-1 — Concrete title")
      .replace("### DEC-<n> — <title>", "### DEC-1 — Concrete title");

    const result = parseSpec(source);
    assert.ok(result.ok, JSON.stringify(result));
    assert.deepEqual(
      result.warnings.filter(({ code }) =>
        ["missing-section", "section-order", "long-paragraph"].includes(code)
      ),
      []
    );
  });
});

test("decision-frame keeps four-part structure and collapses spec-approval metadata", () => {
  const frame = readFileSync(
    new URL("../decision-frame.md", root),
    "utf-8"
  ).replaceAll("\r\n", "\n");

  // eslint-disable-next-line eslint/prefer-named-capture-group -- positional groups are used by the assertion below.
  const parts = [...frame.matchAll(/^\d\. \*\*([^*]+):\*\*/gmu)].map(
    (match) => match[1]
  );

  assert.deepEqual(parts, [
    "Conflict or blocker",
    "Verified facts",
    "Recommendation",
    "Consequences",
  ]);

  const approval = defined(
    defined(frame.split("### Spec approval\n")[1]).split("\n### ")[0]
  );

  const [visible, metadata] = (approval.split("```markdown\n")[1] ?? "").split(
    "<details>\n<summary>Metadata</summary>\n\n"
  );

  // eslint-disable-next-line typescript/strict-boolean-expressions -- test predicate intentionally checks fixture value truthiness.
  assert.ok(metadata, "spec approval collapses path and SHA-256 in Metadata");

  for (const label of [
    "Stated intent",
    "Assumed intent",
    "Core REQs",
    "Settled DECs",
    "Unresolved material questions",
    "Recommendation",
    "Consequences",
  ]) {
    assert.ok(defined(visible).includes(`${label}:`), `${label} is visible`);
  }

  assert.match(defined(visible), /^- Recommendation: <`plan` or `design`,/mu);
  assert.doesNotMatch(defined(visible), /Canonical path|SHA-256/u);
  assert.match(metadata, /^Canonical path: .+\nSHA-256: .+\n\n<\/details>/u);
});

test("templates: every kept template exists and none are extra", () => {
  const files = readdirSync(root, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) =>
      path
        .relative(fileURLToPath(root), path.join(entry.parentPath, entry.name))
        .replaceAll(path.sep, "/")
    );

  assert.deepEqual(files.toSorted(), [...KEPT].toSorted());
});

// Explorer selectors: `kind: map|research` and `phase: scope` blocks, each marker on its own line.
const EXPLORER_MARKER =
  /^\s*<!--\s*\/?(?:kind:\s*(?:map|research)|phase:\s*scope)\s*-->\s*$/u;

// Delegation role blocks: `role: a, b` opens and `/role: a, b` closes, each marker on its own line.
const ROLE_MARKER = /^<!-- \/?role: [a-z, -]+ -->$/u;

test("templates: no kept template contains <!--, rebuttal, or consensus", () => {
  for (const name of KEPT) {
    let text = readFileSync(new URL(name, root), "utf-8");

    if (name === "quality-bar.md") {
      const stripped = text
        .split("\n")
        .filter((line) => !/^\s*<!--\s*for:\s*[^>]+?-->\s*$/u.test(line))
        .join("\n");

      assert.ok(
        !stripped.includes("<!--"),
        `${name} contains non-audience <!--`
      );

      for (const line of text
        .split("\n")
        // eslint-disable-next-line eslint/no-shadow -- fixture-local name intentionally mirrors the outer contract.
        .filter((line) => line.includes("<!--"))) {
        assert.match(
          line,
          // eslint-disable-next-line eslint/prefer-named-capture-group -- positional groups are used by the assertion below.
          /^\s*<!--\s*for:\s*(code|plan|design|writer|cleanup|verifier|explorer|all|author)(,\s*(code|plan|design|writer|cleanup|verifier|explorer|all|author))*\s*-->\s*$/u,
          `${name}: invalid audience tag ${line.trim()}`
        );
      }

      text = stripped;
    }

    if (name === "explorer-brief.md") {
      const stripped = text
        .split("\n")
        .filter((line) => !EXPLORER_MARKER.test(line))
        .join("\n");

      assert.ok(
        !stripped.includes("<!--"),
        `${name} contains non-selector <!--`
      );

      for (const line of text
        .split("\n")
        // eslint-disable-next-line eslint/no-shadow -- fixture-local name intentionally mirrors the outer contract.
        .filter((line) => line.includes("<!--"))) {
        assert.match(
          line,
          EXPLORER_MARKER,
          `${name}: invalid selector marker ${line.trim()}`
        );
      }

      text = stripped;
    }

    if (name === "delegation.md") {
      text = text
        .split("\n")
        .filter((line) => !ROLE_MARKER.test(line))
        .join("\n");
    }

    for (const token of [/<!--/u, /rebuttal/iu, /consensus/iu]) {
      assert.ok(!token.test(text), `${name} contains ${String(token)}`);
    }
  }
});

const DELEGATION_ROLES = new Set([
  "host",
  "child-orchestrator",
  "writer",
  "explorer",
]);

/** Problems in one file's role blocks: unpaired or nested markers, unknown roles, and text outside a block. */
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
      if (!roles.split(", ").every((role) => DELEGATION_ROLES.has(role))) {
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

test("templates: delegation.md and host files hold only paired role blocks and headings", () => {
  const hosts = new URL("../hosts/", root);

  const files = [
    new URL("delegation.md", root),
    ...readdirSync(hosts)
      .filter((file) => file.endsWith(".md"))
      .map((file) => new URL(file, hosts)),
  ];

  for (const file of files) {
    assert.deepEqual(
      roleBlockProblems(readFileSync(file, "utf-8")),
      [],
      file.pathname
    );
  }

  assert.deepEqual(roleBlockProblems("text\n"), [
    "line 1: text outside a role block",
  ]);
  assert.deepEqual(
    roleBlockProblems("<!-- role: host -->\nx\n<!-- /role: writer -->\n"),
    ['line 3: close "writer" does not repeat open "host"']
  );
});

test("templates: delegation.md keeps the sections other files link to", () => {
  const text = readFileSync(new URL("delegation.md", root), "utf-8");

  assert.deepEqual(
    [...text.matchAll(/^## (?<title>.+)$/gmu)].map(
      (match) => match.groups?.["title"]
    ),
    [
      "Launch",
      "Await and continue",
      "Replies and fallback",
      "Lead explorers",
      "Two writers",
      "Write boundaries",
    ]
  );
});

test("templates: plan.md owns task metadata in its map and keeps generated inputs under task details", () => {
  const plan = readFileSync(new URL("plan.md", root), "utf-8");

  // NOTE: these skeleton rows are parsed by plan lint; they are structure, not prose.
  for (const line of [
    "| ID | Title | Outcome | Prerequisites | Criteria |",
    "| T<n> | <Task title> | <Plain-language outcome> | none | SC<n>[, SC<n>...] |",
    "### T<n> — <Task title>",
    "- Constraints: <optional task-specific constraints, including why each non-obvious prerequisite is needed>",
    "- Inputs: <relative-path>[, <relative-path>...]",
    "  - Integration: <why this criterion spans tasks>",
  ]) {
    assert.ok(plan.includes(line), line);
  }

  assert.doesNotMatch(plan, /- Prerequisites:|^- Criteria:/mu);
  assert.ok(!plan.includes("<Component Name>"));
});

const sorted = (tags: readonly string[]) => [...tags].toSorted();

// eslint-disable-next-line eslint/complexity -- scenario matrix test keeps all cases in one place.
test("review prompts offer shared family tags each defined by a quality-bar bullet", async (t) => {
  await Promise.resolve();

  const families = [
    "intent",
    "spec",
    "correctness",
    "reliability",
    "security",
    "performance",
    "compatibility",
    "maintainability",
    "architecture",
    "decomposition",
    "operability",
    "testing",
    "usability",
    "standards",
    "adjacent",
  ] as const;

  const expectedByKind: Record<"code" | "plan" | "design", readonly string[]> =
    {
      code: families.filter(
        (family) => family !== "architecture" && family !== "decomposition"
      ),
      plan: families,
      design: families,
    };

  for (const kind of ["code", "plan", "design"] as const) {
    assert.deepEqual(
      sorted([...REVIEW_TAGS_BY_KIND[kind]]),
      sorted(expectedByKind[kind]),
      `${kind} validator vocabulary`
    );
  }

  const quality = readFileSync(new URL("quality-bar.md", root), "utf-8");
  const specStage = readFileSync(new URL("../spec-stage.md", root), "utf-8");

  const section = (name: string) =>
    defined(defined(quality.split(`## ${name}\n`)[1]).split(/^## /mu)[0]);

  // NOTE: each named criterion is one review axis; losing a term silently drops that axis from every prompt.
  for (const rule of [
    "WCAG accessibility",
    "POLA",
    "state non-goals",
    "system-wide invariants",
    // NOTE: the shared quality bar owns the STRIDE category list; the pin keeps the list in the bar.
    "spoofing, tampering, repudiation, information disclosure, denial of service, and elevation of privilege",
    "Map trust boundaries and least privilege",
    "missing indexes",
    "closed handles and resource closure",
    "breaking changes",
    "Hyrum's law",
    "semver",
    "expand/contract migrations",
    "rollback",
    "version skew with graceful degradation",
    "affected callers",
    "persisted schemas and serialized formats",
    "portability across OS, shell, path, and encoding",
    "deployment and runtime operation",
    "observability through logs, metrics, and traces",
    "actionable diagnostics",
    "configuration, and a kill switch",
  ]) {
    assert.ok(section("shared").includes(rule), rule);
  }

  assert.ok(section("code").includes("- **spec**"));

  for (const rule of [
    "- Artifact layout:",
    "At a Glance",
    "[!NOTE]",
    "[!IMPORTANT]",
  ]) {
    assert.ok(section("spec").includes(rule), rule);
  }

  const explorer = readFileSync(new URL("explorer-brief.md", root), "utf-8");

  for (const rule of [
    "Surprises",
    "Not covered",
    "## Questions",
    "## Coverage checklist",
    "## Map, budget and output",
  ]) {
    assert.ok(explorer.includes(rule), rule);
  }

  // Evidence rule: one shared home, reached by every consumer, embedded in each rendered brief.
  const evidenceRule = quality
    .split("\n")
    .filter((line) => line.startsWith("- Evidence:"));

  assert.equal(evidenceRule.length, 1);

  for (const term of [
    "sample inspected against the population",
    "uncertainty",
    "search method's exclusions",
    "direct evidence the host supports",
    "mark it unverified",
  ]) {
    assert.ok(defined(evidenceRule[0]).includes(term), term);
  }

  for (const consumer of ["code", "plan", "design", "writer"] as const) {
    assert.ok(
      qualityCriteria(quality, consumer, 0, specStage).includes(
        defined(evidenceRule[0])
      ),
      consumer
    );
  }

  assert.ok(explorer.includes("{{quality}}"));
  assert.doesNotMatch(explorer, /\]\(/u);

  const planGuidance = readFileSync(
    new URL("plan-field-notes.md", root),
    "utf-8"
  );

  assert.ok(
    readFileSync(new URL("plan.md", root), "utf-8").includes(
      "plan-field-notes.md"
    )
  );

  for (const text of [defined(evidenceRule[0]), section("plan")]) {
    assert.doesNotMatch(
      text,
      /\.codegraph|node_modules|\.gitignore|package\.json|\bnpm\b|\bjest\b|\bpytest\b/u
    );
  }

  // NOTE: plan-field-notes.md and the review frame text reach reviewers through the golden prompt fixtures; the link above guards the home.
  assert.notEqual(planGuidance, "");
  const frame = readFileSync(new URL("review-prompt.md", root), "utf-8");

  const revision = defined(
    readFileSync(new URL("../spec-stage.md", root), "utf-8").split(
      "## Revision protocol"
    )[1]
  );

  assert.ok(revision.includes("(toolkit.md#edit)"));
  assert.ok(revision.includes("(toolkit.md#note)"));

  const codePrompt = readFileSync(
    new URL("review-prompt-code.md", root),
    "utf-8"
  ).replaceAll(/\s+/gu, " ");

  // NOTE: code-prompt rule sentences reach reviewers through tests/fixtures/brief-golden/review-code.md.
  assert.notEqual(codePrompt, "");

  const explorerInputs = new Map(
    Object.entries({
      objective: "Map a shared interface change.",
      questions: "- Which callers and tests cover the interface?",
      limit: "150,000 tokens",
      splitAt: "112,500 tokens",
      delegation: "Delegation section for the explorer role.",
      replyLimit: "8,192",
      outputPath: ".scratch/session/work.spec.context.md",
      cliPath: "skills/dispatch/scripts/toolkit/cli.ts",
      session: ".scratch/session",
      mapBudget: "16,384",
      contextMapTemplate: readFileSync(
        new URL("context-map.md", root),
        "utf-8"
      ),
      quality: qualityCriteria(quality, "explorer", 0, specStage),
    })
  );

  const renderedExplorer = explorer.replaceAll(
    // eslint-disable-next-line eslint/prefer-named-capture-group -- positional groups are used by the assertion below.
    /\{\{(\w+)\}\}/gu,
    (_, name: string) => {
      const input = explorerInputs.get(name);
      assert.ok(input !== undefined, name);

      return input;
    }
  );

  assert.ok(renderedExplorer.includes(defined(evidenceRule[0])));
  assert.ok(
    renderedExplorer.includes(
      readFileSync(new URL("context-map.md", root), "utf-8")
    )
  );
  assert.doesNotMatch(renderedExplorer, /\{\{\w+\}\}/u);
  assert.doesNotMatch(renderedExplorer, /\]\(/u);
  t.diagnostic(
    `rendered explorer brief (fixed objective/questions/outputPath/cliPath/session/mapBudget/contextMapTemplate/quality): ${measureBrief(renderedExplorer).totalBytes} UTF-8 bytes; advisory only`
  );

  for (const name of ["quality-bar.md", "explorer-brief.md"]) {
    t.diagnostic(
      `${name}: ${Buffer.byteLength(readFileSync(new URL(name, root), "utf-8"), "utf-8")} UTF-8 bytes`
    );
  }

  t.diagnostic(
    `writer template + quality: ${Buffer.byteLength(readFileSync(new URL("writer-brief.md", root), "utf-8"), "utf-8") + Buffer.byteLength(qualityCriteria(quality, "writer", 0, specStage), "utf-8")} UTF-8 bytes; baseline 9097, soft target <9000`
  );

  for (const [kind, baseline] of [
    ["code", 15_627],
    ["plan", 19_533],
    ["design", 15_297],
  ] as const) {
    t.diagnostic(
      `${kind} golden: ${Buffer.byteLength(readFileSync(new URL(`../fixtures/brief-golden/review-${kind}.md`, import.meta.url), "utf-8"), "utf-8")} UTF-8 bytes; baseline ${baseline}`
    );
  }

  for (const kind of ["code", "plan", "design"] as const) {
    const offered = [...REVIEW_TAGS_BY_KIND[kind]];
    assert.deepEqual(
      sorted(offered),
      sorted(expectedByKind[kind]),
      `${kind} prompt families`
    );
    const selectedQuality = qualityBar(quality, kind, 0, specStage);

    const renderedFamilies = [
      // eslint-disable-next-line eslint/prefer-named-capture-group -- positional groups are used by the assertion below.
      ...selectedQuality.matchAll(/^- \*\*([^*]+)\*\* —/gmu),
    ].map((match) => defined(match[1]));

    assert.deepEqual(
      sorted([...renderedFamilies, "standards", "adjacent"]),
      sorted(offered),
      `${kind}: rendered families match REVIEW_TAGS_BY_KIND`
    );

    for (const family of offered.filter(
      (tag) => tag !== "standards" && tag !== "adjacent"
    )) {
      assert.equal(
        selectedQuality
          .split("\n")
          .filter((line) => line.startsWith(`- **${family}** —`)).length,
        1,
        `${kind}: ${family} quality bullet exactly once`
      );
    }
  }

  // Plan review decomposition checks
  const planPrompt = readFileSync(
    new URL("review-prompt-plan.md", root),
    "utf-8"
  );

  assert.match(quality, /^- \*\*decomposition\*\* — /mu);
  assert.notEqual(planPrompt, "");

  // Searched equivalents and reuse checks
  const planTemplate = readFileSync(
    new URL("plan.md", root),
    "utf-8"
  ).replaceAll("\r\n", "\n");

  assert.match(
    planTemplate,
    /- #### \[NEW\] .*\n {2}- Purpose: .*\n {2}- Reuse: <existing equivalents searched and why not reused, or none found>\n/u
  );
  const reuseRule = /^- Reuse:.*$/mu.exec(planTemplate)?.[0];
  // eslint-disable-next-line typescript/strict-boolean-expressions -- test predicate intentionally checks fixture value truthiness.
  assert.ok(reuseRule);
  assert.match(reuseRule, /\bnone found\b/u);
  assert.match(
    reuseRule,
    /\[quality bar's shared reuse criterion\]\(quality-bar\.md#shared\)/u
  );

  // Structural coupling/cohesion replaces textbook smells
  const codeMaintainability = qualityBar(quality, "code", 0, specStage)
    .split("\n")
    .find((line) => line.startsWith("- **maintainability** —"));

  // eslint-disable-next-line typescript/strict-boolean-expressions -- test predicate intentionally checks fixture value truthiness.
  assert.ok(codeMaintainability);

  // NOTE: structural coupling rules replaced the textbook smell list; losing one reopens that gap.
  for (const term of [
    "shotgun surgery",
    "divergent change",
    "leaky abstractions",
    "CQS",
    "removes concrete concepts, files, or code paths",
    "never `blocks` or `critical` alone",
  ]) {
    assert.ok(codeMaintainability.includes(term), `missing ${term}`);
  }

  // NOTE: structural coupling rules replaced textbook smell names; the names stay retired.
  for (const smell of [
    "Duplicated Code",
    "Feature Envy",
    "Data Clumps",
    "Primitive Obsession",
    "Repeated Switches",
    "Message Chains",
    "Middle Man",
    "Speculative Generality",
    "Refused Bequest",
    "Mysterious Name",
  ]) {
    assert.ok(!codeMaintainability.includes(smell), `stale ${smell}`);
  }

  assert.ok(!codeMaintainability.includes("Smells (judgement calls"));

  // Unrequested consumer-boundary behaviour as intent
  const against = readFileSync(new URL("review-prompt-code.md", root), "utf-8")
    .split(/^## against$/mu)[1]
    ?.split(/^## /mu)[0]
    ?.replaceAll(/\s+/gu, " ");

  // NOTE: the unrequested-behaviour intent rule reaches reviewers through tests/fixtures/brief-golden/review-code.md.
  assert.ok(against !== undefined && against !== null && against !== "");

  // Single-sourced judging rules
  assert.deepEqual(
    // eslint-disable-next-line eslint/prefer-named-capture-group -- positional groups are used by the assertion below.
    [...quality.matchAll(/^## (.+)$/gmu)].map((match) => match[1]),
    ["shared", "spec", "code", "testing", "plan", "design"]
  );

  // NOTE: adjacent-finding guidance has one home in the frame; the quality bar holds no copy that could drift.
  assert.equal(
    frame.split("existing-code defects encountered in the selected target")
      .length - 1,
    1
  );
  assert.doesNotMatch(
    quality,
    /Adjacent findings|nearest plan|nearest design/u
  );

  assert.doesNotMatch(quality, /^- Standards:/mu);

  const frameTags = defined(
    defined(frame.split("### Tags\n")[1]).split("\n### ")[0]
  )
    .trim()
    .split("\n");

  assert.equal(frameTags.length, 1, "frame Tags section is one line");
  assert.doesNotMatch(defined(frameTags[0]), /^- `/mu);

  for (const kind of ["code", "plan", "design"]) {
    const prompt = readFileSync(
      new URL(`review-prompt-${kind}.md`, root),
      "utf-8"
    );

    assert.doesNotMatch(prompt, /^## quality$/mu);
    assert.doesNotMatch(prompt, /^## tags$/mu);
  }

  // NOTE: each of these rules has one home in quality-bar.md; a second copy would let the two drift.
  for (const rule of [
    // NOTE: each rule has one home in quality-bar.md; a second copy would drift.
    "Trace the ask to applicable REQs and DECs",
    // NOTE: each rule has one home in quality-bar.md; a second copy would drift.
    "search the repository by name and behaviour for an existing equivalent",
    // NOTE: each rule has one home in quality-bar.md; a second copy would drift.
    "A task that consumes another's output without a prerequisite",
    "Weigh alternatives and trade-offs",
  ]) {
    assert.equal(quality.split(rule).length, 2, rule);
  }
});

test("templates: test cleanup brief keeps the placeholders the orchestrator fills and the report block", () => {
  const brief = readFileSync(new URL("test-cleanup-brief.md", root), "utf-8");
  assert.deepEqual([...new Set(brief.match(/\{\{\w+\}\}/gu))].toSorted(), [
    "{{base}}",
    "{{integrationPath}}",
    "{{planPath}}",
    "{{quality}}",
  ]);
  assert.ok(brief.includes("git diff <base>..HEAD"));
  assert.ok(brief.includes('{"removed": ["SC1"], "deleted": 0, "merged": 0}'));
  assert.ok(brief.includes("{{quality}}"));
  assert.doesNotMatch(brief, /\]\(/u);

  // eslint-disable-next-line eslint/prefer-named-capture-group -- positional groups are used by the assertion below.
  const rendered = brief.replaceAll(/\{\{(\w+)\}\}/gu, (_, name: string) => {
    const slots = new Map(
      Object.entries({
        base: "abc1234",
        integrationPath: ".scratch/worktrees/integration",
        planPath: "work.plan.md",
        quality: qualityCriteria(
          readFileSync(new URL("quality-bar.md", root), "utf-8"),
          "cleanup",
          0,
          readFileSync(new URL("../spec-stage.md", root), "utf-8")
        ),
      })
    );

    const slot = slots.get(name);
    assert.ok(slot !== undefined, name);

    return slot;
  });

  assert.ok(rendered.includes("Run no Git write commands"));
  assert.doesNotMatch(rendered, /\{\{\w+\}\}/u);
  assert.doesNotMatch(rendered, /\]\(/u);
});

// NOTE: each lean simplicity rule has one shared home in quality-bar.md; a duplicate in a consumer would drift.
const LEAN_ANCHORS = [
  // NOTE: each lean simplicity rule has one home in quality-bar.md.
  "Delete › reuse › stdlib or platform › installed dependency › new",
  // NOTE: each lean simplicity rule has one home in quality-bar.md.
  "never add a dependency for a few lines",
  "Split by responsibility, never by length",
  // NOTE: each lean simplicity rule has one home in quality-bar.md.
  "A fix or remedy is the smallest change that removes the defect",
  // NOTE: each lean simplicity rule has one home in quality-bar.md.
  "prefer deletion; add no layer, config or dependency the defect does not need",
  "Simplicity floor: simplification never removes",
  "trust-boundary validation",
  "data-loss guards",
  "security or accessibility controls",
  "requested behaviour",
  // NOTE: each lean simplicity rule has one home in quality-bar.md.
  "moved or merged code keeps its error handling and validation",
  "Judge scale against the expected load",
  "name the assumed load",
];

const count = (text: string, needle: string) => text.split(needle).length - 1;

test("lean simplicity rules have one shared home reached by every quality consumer", () => {
  const quality = readFileSync(new URL("quality-bar.md", root), "utf-8");
  const leanStage = readFileSync(new URL("../spec-stage.md", root), "utf-8");

  for (const anchor of LEAN_ANCHORS) {
    assert.equal(count(quality, anchor), 1, `quality-bar: ${anchor}`);

    for (const consumer of ["code", "plan", "design", "writer"] as const) {
      assert.equal(
        count(qualityCriteria(quality, consumer, 0, leanStage), anchor),
        1,
        `${consumer}: ${anchor}`
      );
    }
  }
});

test("review prompt scope strings calibrate CLEAN, replace textbook smells, and keep golden bytes within pinned budgets", () => {
  const quality = readFileSync(new URL("quality-bar.md", root), "utf-8");
  const stage = readFileSync(new URL("../spec-stage.md", root), "utf-8");
  // NOTE: code baseline (16_587) reflects net-new naming/comments, safe-DRY, and test-design rules in quality-bar.md after lossless shared/testing compression, plus the Fix bar and New-mechanism bar lines (+341 B; 16_246 -> 16_587).
  // NOTE: The new-requirement reshape clause and the gate 3 Oracle points raise the code golden 16_448 -> 16_879 B (+431 B), so the code baseline rises 16_587 -> 16_880 (strict `<`, measured + 1).
  const baselines = { code: 16_880, plan: 19_533, design: 15_297 } as const;
  const bytesByKind = { code: 0, plan: 0, design: 0 };

  for (const kind of ["code", "plan", "design"] as const) {
    const golden = readFileSync(
      new URL(`../fixtures/brief-golden/review-${kind}.md`, import.meta.url),
      "utf-8"
    );

    const bytes = Buffer.byteLength(golden, "utf-8");
    bytesByKind[kind] = bytes;
    assert.ok(
      bytes < baselines[kind],
      `${kind} golden ${bytes} B not below pre-change baseline ${baselines[kind]} B`
    );
  }

  // NOTE: The plan reduction margin fell 2500 -> 2276 B because the quality-bar `Pins:` bullet adds 267 B to the plan prompt, then 2276 -> 1935 B because the Fix bar and New-mechanism bar lines add 341 B (golden plan 17_597 B), then 1935 -> 1507 B because the reshape clause and the gate 3 Oracle points add 431 B (golden plan 17_595 -> 18_026 B).
  assert.ok(
    bytesByKind.plan <= baselines.plan - 1507,
    `plan golden ${bytesByKind.plan} B not reduced by 1507 B from ${baselines.plan} B`
  );
  // NOTE: The design margin falls 2500 -> 2445 B because the reshape clause adds 346 B to the design prompt (golden design 12_506 -> 12_852 B; the design prompt has no Oracle line).
  assert.ok(
    bytesByKind.design <= baselines.design - 2445,
    `design golden ${bytesByKind.design} B not reduced by 2445 B from ${baselines.design} B`
  );

  const compiled = (["code", "plan", "design"] as const)
    .map((kind) => qualityBar(quality, kind, 0, stage))
    .join("\n");

  const goldens = (["code", "plan", "design"] as const)
    .map((kind) =>
      readFileSync(
        new URL(`../fixtures/brief-golden/review-${kind}.md`, import.meta.url),
        "utf-8"
      )
    )
    .join("\n");

  const hay = `${compiled}\n${goldens}`;

  for (const term of [
    "shotgun surgery",
    "divergent change",
    "leaky abstractions",
    "CQS",
    "removes concrete concepts, files, or code paths",
    "never `blocks` or `critical` alone",
  ]) {
    assert.ok(hay.includes(term), `missing coupling rule: ${term}`);
  }

  for (const smell of [
    "Duplicated Code",
    "Feature Envy",
    "Data Clumps",
    "Primitive Obsession",
    "Repeated Switches",
    "Message Chains",
    "Middle Man",
    "Speculative Generality",
    "Refused Bequest",
    "Mysterious Name",
  ]) {
    assert.ok(!hay.includes(smell), `stale textbook smell: ${smell}`);
  }

  assert.ok(!hay.includes("Smells (judgement calls"), "stale smell prefix");

  for (const tool of ["vitest", "playwright", "pnpm"]) {
    assert.ok(
      !quality.toLowerCase().includes(tool),
      `quality-bar stays stack-neutral without ${tool}`
    );
  }

  for (const term of [
    "IEEE 29148",
    "DRY",
    "YAGNI",
    "KISS",
    "Rule of three",
    "Chesterton's fence",
    "CQS",
    "STRIDE",
    "OWASP/CWE",
    "TOCTOU",
    "idempotency",
    "fail-closed",
    "Big-O",
    "N+1",
    "backpressure",
    "Hyrum's law",
    "semver",
    "expand/contract",
    "WCAG",
    "POLA",
    "FIRST",
    "INVEST",
  ]) {
    assert.ok(hay.includes(term), `missing dense term: ${term}`);
  }

  // The split security bullet keeps STRIDE for plan and design and sends OWASP/CWE to every kind.
  for (const kind of ["code", "plan", "design"] as const) {
    const golden = readFileSync(
      new URL(`../fixtures/brief-golden/review-${kind}.md`, import.meta.url),
      "utf-8"
    );

    assert.ok(golden.includes("OWASP/CWE"), `${kind}: OWASP/CWE`);
    assert.equal(golden.includes("STRIDE"), kind !== "code", `${kind}: STRIDE`);
  }

  // NOTE: the orchestrator copies these scope strings into review prompts, so their fill-in format is a contract.
  const codeDoc = readFileSync(new URL("review-prompt-code.md", root), "utf-8");
  assert.ok(
    codeDoc.includes(
      // NOTE: the review prompt header line is the format the toolkit fills; template and builder must agree.
      "Full review — changed paths: <changed paths>; comparison: <base>..<head>"
    ),
    "code Round 1 scope"
  );
  assert.ok(
    codeDoc.includes(
      // NOTE: the review prompt header line is the format the toolkit fills; template and builder must agree.
      "Re-review round <n> (full|narrowed) — changed paths: <changed paths>; comparison: <prev>..<curr>"
    ),
    "code narrowed scope"
  );
  assert.ok(
    codeDoc.includes(
      // NOTE: the review prompt header line is the format the toolkit fills; template and builder must agree.
      "Re-review round <n> (coverage) — changed paths: <changed paths>; comparison: <base>..<head>"
    ),
    "code coverage scope"
  );

  for (const name of [
    "review-prompt-plan.md",
    "review-prompt-design.md",
  ] as const) {
    const doc = readFileSync(new URL(name, root), "utf-8");
    assert.ok(doc.includes("Full review"), `${name} Round 1 scope`);
    assert.ok(
      doc.includes(
        "Full review — changed: <changed sections>; comparison: <sha256>"
      ),
      `${name} rerun scope with changed sections`
    );
    assert.ok(
      doc.includes("Full review — comparison: <sha256>"),
      `${name} rerun scope without changed sections`
    );
    assert.ok(
      doc.includes(
        // NOTE: the review prompt header line is the format the toolkit fills; template and builder must agree.
        "Re-review round <n> (full|narrowed) — changed: <changed sections>; comparison: <prev>..<curr>"
      ),
      `${name} narrowed scope`
    );
    assert.ok(!doc.includes("(coverage)"), `${name} omits coverage`);
    assert.ok(!doc.includes("(delta)"), `${name} omits delta`);
    assert.ok(!doc.includes("(full artifact)"), `${name} omits full artifact`);
  }

  const frame = readFileSync(new URL("review-prompt.md", root), "utf-8");
  assert.equal(
    frame.split("expected high-signal").length - 1,
    1,
    "frame CLEAN calibration once"
  );

  for (const kind of ["code", "plan", "design"] as const) {
    const doc = readFileSync(
      new URL(`review-prompt-${kind}.md`, root),
      "utf-8"
    );

    assert.doesNotMatch(
      doc,
      /expected high-signal/u,
      `${kind} does not repeat CLEAN calibration`
    );
  }
});

test("deliberate shortcuts flow from writer report to walkthrough focus and review rulings", () => {
  const refs = new URL("../../skills/dispatch/references/", import.meta.url);
  const read = (name: string) => readFileSync(new URL(name, refs), "utf-8");
  const writer = read("templates/writer-brief.md");

  for (const anchor of [
    "Shortcut: <what>; limit: <limit>; upgrade when: <trigger>",
    "simplicity floor",
  ]) {
    assert.ok(writer.includes(anchor), anchor);
  }

  assert.ok(read("verbs/implement.md").includes("Shortcut"));
  assert.ok(read("review-rules.md").includes("writer-reported shortcut"));
});

const bullets = (section: string) =>
  section
    .split("\n")
    .filter((line) => line.startsWith("- "))
    .map((line) => line.slice(2));

test("context-map Coverage keys match the checklist", () => {
  const contextMap = readFileSync(new URL("context-map.md", root), "utf-8");
  const explorer = readFileSync(new URL("explorer-brief.md", root), "utf-8");

  const coverage = defined(
    defined(contextMap.split("\n## Coverage\n")[1]).split(/^## /mu)[0]
  );

  // Each Coverage bullet is `key: form` or `key | key | ...: (same form)`.
  const keys = bullets(coverage).flatMap((line) =>
    defined(line.split(": ")[0])
      .split(" | ")
      .map((key) => key.trim())
  );

  const checklist = bullets(
    defined(
      defined(explorer.split("## Coverage checklist\n")[1]).split(/^## /mu)[0]
    )
  );

  assert.equal(keys.length, checklist.length);
  assert.equal(new Set(keys).size, keys.length);

  // One key per checklist item, in checklist order; the key's stem names its item.
  const stems = [
    "entry",
    "validation",
    "callers",
    "helper",
    "saved",
    "tests",
    "docs",
    "config",
    "generated",
    "string",
    "platform",
  ];

  assert.equal(stems.length, checklist.length);

  for (const [index, key] of keys.entries()) {
    const stem = defined(stems[index]);
    assert.ok(key.startsWith(stem), `${key} starts with ${stem}`);
    assert.ok(
      defined(checklist[index]).includes(stem),
      `${key} names checklist item ${index + 1}`
    );
  }
});
