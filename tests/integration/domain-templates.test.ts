import assert from "node:assert/strict";
import path from "node:path";
import { test } from "node:test";

import {
  briefBarBullet,
  briefQuality,
} from "../../skills/dispatch/scripts/toolkit/brief-shared.ts";
import { DISPATCH_RULES_ROLES } from "../../skills/dispatch/scripts/toolkit/dispatch-rules.ts";
import { parseDesign } from "../../skills/dispatch/scripts/toolkit/domain/design.ts";
import { parsePlan } from "../../skills/dispatch/scripts/toolkit/domain/plan-parse.ts";
import {
  AGENT_CONSTRAINTS_HEADING,
  CHECKS_HEADING,
  TRACE_FIELDS,
  TRACEABILITY_HEADING,
} from "../../skills/dispatch/scripts/toolkit/domain/plan-schema.ts";
import { selectTaskBrief } from "../../skills/dispatch/scripts/toolkit/domain/plan-views.ts";
import {
  familiesIn,
  qualityCriteria,
} from "../../skills/dispatch/scripts/toolkit/domain/prompt.ts";
import { REQUIRED_RULES_BY_CONSUMER } from "../../skills/dispatch/scripts/toolkit/domain/quality-families.ts";
import type { QualityConsumer } from "../../skills/dispatch/scripts/toolkit/domain/quality-families.ts";
import { parseSpec } from "../../skills/dispatch/scripts/toolkit/domain/spec.ts";
import { reviewPrompt } from "../../skills/dispatch/scripts/toolkit/prompts.ts";
import { isRelativeLinkTarget } from "../../skills/dispatch/scripts/toolkit/template-blocks.ts";
import { renderWalkthrough } from "../../skills/dispatch/scripts/toolkit/walkthrough.ts";
import type { WalkthroughView } from "../../skills/dispatch/scripts/toolkit/walkthrough.ts";
import { defined, narrow } from "../helpers/guards.ts";
import { markdownFiles, readOverlay } from "./scan.ts";

const REFERENCES = "skills/dispatch/references";

const readTemplate = (name: string) =>
  readOverlay(`${REFERENCES}/templates/${name}`);

test("code review prompt renders the bound plan line and fills the walkthrough placeholder", () => {
  for (const planPath of [undefined, "work.plan.md"]) {
    const prompt = reviewPrompt("code", {
      skillRoot: path.resolve("skills/dispatch"),
      spec: { path: "mission.spec.md", hash: `sha256:${"a".repeat(64)}` },
      artifact: "worktree",
      taskSummary: "Fix the retries",
      scope: "Full review",
      round: 1,
      // eslint-disable-next-line typescript/strict-boolean-expressions -- test predicate intentionally checks fixture value truthiness.
      ...(planPath && { planPath }),
    });

    assert.ok(prompt.includes(`- Plan: ${planPath ?? "None"}`));
    assert.doesNotMatch(prompt, /<Walkthrough Path>/u);
  }
});

test("a rendered review prompt lists its per-round sections before the closing Context block", () => {
  const prompt = reviewPrompt("plan", {
    skillRoot: path.resolve("skills/dispatch"),
    spec: { path: "mission.spec.md", hash: `sha256:${"a".repeat(64)}` },
    artifact: "work.plan.md",
    scope: "Re-review round 2",
    round: 2,
    designContext: "\n\n### Approved technical-design context\nBody.\n",
    settled: [
      {
        id: "R1-F001",
        locus: "§ Work",
        defect: "Defect text",
        ruling: "accepted",
        reason: "Fixed",
      },
    ],
    interRound: { diff: "a..b", accepted: [] },
  });

  const headingsAfterTags = [...prompt.matchAll(/^### (?<cap1>.+)$/gmu)]
    .map((match) => defined(match[1]))
    .slice(-4);

  assert.deepEqual(headingsAfterTags, [
    "Approved technical-design context",
    "Settled in earlier rounds",
    "Since the previous round",
    "Context",
  ]);
  assert.match(prompt.trimEnd(), /- Scope: Re-review round 2$/u);
});

const headings = (text: string) =>
  [...text.matchAll(/^##? .+$/gmu)].flatMap((match) =>
    match[0].startsWith("## ") ? [match[0]] : []
  );

const summaryLabels = (text: string) =>
  [
    ...text.matchAll(
      /^- \*\*(?<g1>What|Delivery|Artifacts|Summary|Counts):\*\*/gmu
    ),
  ].map((match) => match[1]);

// Counts and placeholders differ between the skeleton and a render; the label text must not.
const foldLabels = (text: string) =>
  [
    ...new Set(
      [...text.matchAll(/^\s*<summary>(?<label>.+)<\/summary>$/gmu)].map(
        (match) =>
          defined(match.groups?.["label"])
            .replace(/\((?:<n>|\d+)\)$/u, "(<n>)")
            .replace(/^Round (?:<n>|\d+)/u, "Round <n>")
      )
    ),
  ].toSorted();

// NOTE: fences are ````markdown only when the body holds fenced blocks.
const skeletonOf = (template: string) =>
  defined(
    /(?<fence>`{3,})markdown\n(?<body>[\s\S]*?)\k<fence>/u.exec(template)
      ?.groups?.["body"]
  );

test("templates: skeletons parse under layered lint", async (t) => {
  await t.test(
    "design template parses under layered lint and preserves executable fields and exclusions",
    () => {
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
      assert.ok(source.includes("### AD-1 — Concrete decision"));

      // An AD without its trade-offs fold is reported, so the template fold is what keeps the parse clean.
      const unfolded = parseDesign(
        source.replace(
          /<details>\n<summary>Trade-offs[\s\S]*?<\/details>\n/u,
          "- Trade-off: concrete.\n"
        )
      );

      assert.ok(unfolded.ok, JSON.stringify(unfolded));
      assert.deepEqual(
        unfolded.warnings.map(({ code }) => code),
        ["unfolded-section"]
      );
      assert.equal(defined(parsed.design.increments[0]).id, "I01");
      assert.deepEqual(defined(parsed.design.increments[0]).behaviour, [
        "Concrete behavior",
      ]);
      assert.deepEqual(
        Object.keys(defined(parsed.design.increments[0]).contract),
        [
          "Scope",
          "Non-scope",
          "Affected contracts",
          "Validation",
          "Rollback boundary",
          "Parallel with",
          "Conflicts with",
          "Grounding leads",
        ]
      );
      assert.ok(template.includes("### AD-<n> — <title>"));

      // Structural damage to the skeleton blocks; presentation notices alone do not.
      const damaged = parseDesign(
        source.replace("## Final Integration", "## Finale")
      );

      assert.equal(damaged.ok, false);
      assert.ok("defects" in damaged);

      assert.deepEqual(
        damaged.defects.map(({ code, severity }) => [code, severity]),
        [["missing-section", "defect"]]
      );
    }
  );

  await t.test(
    "walkthrough template headings and summary labels match the renderer",
    () => {
      const template = readTemplate("walkthrough.md");

      const skeleton = skeletonOf(template);

      const example: WalkthroughView = {
        title: "Example",
        specPath: "example.spec.md",
        specHash: `sha256:${"a".repeat(64)}`,
        planPath: "example.plan.md",
        planHash: `sha256:${"b".repeat(64)}`,
        risk: "med",
        repositoryRoot: ".",
        verificationContext: {
          seams: [],
          executedChecks: [],
          waivedChecks: [],
          inspectedChecks: [],
          declaredUnrunChecks: [],
        },
        visuals: null,
        delivered: null,
        glance: {
          what: "The example shows the result.",
        },
        focus: { bullets: [] },
        tasks: [
          {
            id: "T1",
            title: "Add a file",
            outcome: "The new file supports the feature.",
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
        openEscalations: [],
        deferredRulings: [],
        deferredEscalations: [],
        userRecords: [],
        reviewRows: [],
        reviewRounds: [],
        reviewFixes: [],
      };

      const rendered = renderWalkthrough(example);

      // Every fold and optional section appears once so the skeleton must match the renderer exactly.
      const full = renderWalkthrough({
        ...example,
        delivered: {
          integrated: 1,
          total: 1,
          source: "task/t1",
          commit: "c".repeat(40),
          noop: false,
          branch: "feature",
          ref: "HEAD",
        },
        visuals: { document: "plan", path: "example.plan.md" },
        changes: [
          ...example.changes,
          { action: "MODIFY", path: "src/other.ts", owners: [] },
        ],
        edits: [
          {
            seq: 2,
            artifact: "example.plan.md",
            class: "tactical",
            rationale: "clarify",
            diffRef: "diffs/1.patch",
            affects: [],
          },
        ],
        reviewRows: [
          {
            review: "code-1",
            id: "R1-F001",
            round: 1,
            severity: "MUST",
            ruling: "accepted",
            rationale: "fixed",
          },
        ],
        reviewRounds: [
          { review: "code-1", round: 1, findings: 1, path: "r1/findings.json" },
        ],
        runtimeProof: {
          outcome: "partial",
          cycle: 1,
          head: "d".repeat(40),
          reason: "exercised",
          report: "verification/report.txt",
          reports: [],
          rechecks: [],
          artifacts: ["verification/shot.png"],
          rows: [
            {
              id: "A1",
              req: "REQ-1",
              claim: "Login works",
              grade: "observed",
              cycle: 1,
              evidence: ["verification/shot.png"],
              source: [],
            },
          ],
          limits: [{ cycle: 1, text: "no browser" }],
          concerns: [
            {
              id: "C1",
              cycle: 1,
              questions: "Is the session kept?",
              evidence: "log",
              alternative: "none",
              disposition: { ruling: "accepted", rationale: "kept" },
            },
          ],
          warnings: [],
          cycles: [],
          laterNoOps: [],
          fixes: [
            {
              commit: "e".repeat(40),
              reason: "retry",
              state: "re-checked",
              cycle: 2,
            },
          ],
        },
        verificationContext: {
          seams: ["tests/a.test.ts"],
          executedChecks: ["npm test"],
          waivedChecks: [],
          inspectedChecks: [],
          declaredUnrunChecks: [],
        },
      });

      assert.deepEqual(headings(skeleton), headings(full));
      assert.deepEqual(
        headings(rendered),
        headings(full).filter((heading) => heading !== "## Visuals")
      );
      assert.deepEqual(summaryLabels(skeleton), summaryLabels(full));
      assert.deepEqual(foldLabels(skeleton), foldLabels(full));
      assert.match(
        rendered,
        /\| \[T1 — Add a file\]\(example\.plan\.md#t1--add-a-file\) \| The new file supports the feature\. \| 1 \|\n\n<details>\n<summary>Changed files \(1\)<\/summary>\n\n- \*\*T1 — Add a file\*\*\n {2}- `src\/new\.ts` · created\n\n<\/details>/u
      );
      assert.match(
        rendered,
        /- \*\*Manual \(1\):\*\*\n {2}- SC1 · User evidence: manual\/proof\.md; quote: approved/u
      );
    }
  );

  await t.test(
    "plan template parses under layered lint and preserves executable contracts",
    () => {
      const template = readTemplate("plan.md");

      // The skeleton shows every subsection and field that the replacements below drop.
      for (const label of [
        AGENT_CONSTRAINTS_HEADING,
        CHECKS_HEADING,
        TRACEABILITY_HEADING,
        ...Object.values(TRACE_FIELDS),
      ]) {
        assert.ok(skeletonOf(template).includes(label), label);
      }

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
        .replace(
          /\n### Technical-Design Traceability\n[\s\S]*?(?=\n\n<\/details>)/u,
          ""
        )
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
        brief.changes.find((change) => change.path === "src/generated.ts")
          ?.inputs,
        ["src/edit.ts"]
      );
    }
  );

  await t.test("templates: spec template skeleton lints cleanly", () => {
    const template = readTemplate("spec.md");

    const source = skeletonOf(template)
      .replace("### REQ-<n> — <title>", "### REQ-1 — Concrete title")
      .replace("### DEC-<n> — <title>", "### DEC-1 — Concrete title");

    const result = parseSpec(source);
    assert.ok(result.ok, JSON.stringify(result));
    assert.deepEqual(result.warnings, []);
  });
});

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

test("templates: dispatch-rules.md and host files hold only paired role blocks and headings", () => {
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
