import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { lintContextMap } from "../../skills/dispatch/scripts/toolkit/domain/context.ts";
import { parseDesign } from "../../skills/dispatch/scripts/toolkit/domain/design.ts";
import { parsePlan } from "../../skills/dispatch/scripts/toolkit/domain/plan-parse.ts";
import { selectTaskBrief } from "../../skills/dispatch/scripts/toolkit/domain/plan-views.ts";
import {
  familiesIn,
  qualityBar,
  qualityCriteria,
  REQUIRED_RULES_BY_CONSUMER,
} from "../../skills/dispatch/scripts/toolkit/domain/prompt.ts";
import { REVIEW_TAGS_BY_KIND } from "../../skills/dispatch/scripts/toolkit/domain/report.ts";
import { parseSpec } from "../../skills/dispatch/scripts/toolkit/domain/spec.ts";
import { reviewPrompt } from "../../skills/dispatch/scripts/toolkit/prompts.ts";
import { renderTemplate } from "../../skills/dispatch/scripts/toolkit/template-blocks.ts";
import { renderWalkthrough } from "../../skills/dispatch/scripts/toolkit/walkthrough.ts";
import type { WalkthroughView } from "../../skills/dispatch/scripts/toolkit/walkthrough.ts";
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
  "dispatch-rules.md",
  "fix-review-lite-brief.md",
  "increment-orchestrator-brief.md",
  "test-cleanup-brief.md",
  "verifier-brief.md",
];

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

  // NOTE: anchor: assembleTemplate fills these slot markers; static slots precede per-round slots for cache reuse.
  const staticOrder = [
    "<<slot:opener>>",
    "<<slot:readonly>>",
    "<<slot:inspection>>",
    "<<slot:quality>>",
    "<<slot:closing>>",
  ].map(at);

  const volatileOrder = [
    "<<slot:rereview>>",
    "<Review Scope>",
    "<Diff Packet>",
  ].map(at);

  assert.deepEqual(
    [...staticOrder, ...volatileOrder],
    [...staticOrder, ...volatileOrder].toSorted((a, b) => a - b)
  );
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

test("each review prompt names the blocked reply once", () => {
  for (const kind of ["code", "plan", "design"] as const) {
    for (const native of [false, true]) {
      const prompt = reviewPrompt(kind, {
        skillRoot: path.resolve("skills/dispatch"),
        spec: { path: "mission.spec.md", hash: `sha256:${"a".repeat(64)}` },
        artifact: "work.md",
        taskSummary: "Fix the retries",
        scope: "Full review",
        round: 1,
        native,
      });

      assert.equal(prompt.split('"status":"BLOCKED"').length, 2, kind);
    }
  }
});

test("fix-review-lite-brief.md puts the bar placeholders above the per-round placeholders", () => {
  const brief = readFileSync(
    new URL("fix-review-lite-brief.md", root),
    "utf-8"
  );

  // NOTE: anchor: fix-review-lite.ts fills these placeholders; static bars precede per-round inputs for cache reuse.
  const order = [
    "{{fixBar}}\n{{proportionality}}{{altitude}}\n{{grounding}}",
    "{{evidence}}",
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
      const template = readFileSync(
        new URL("design.md", root),
        "utf-8"
      ).replaceAll("\r\n", "\n");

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
      assert.ok(!template.includes("Execution Status"));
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
      const template = readFileSync(
        new URL("walkthrough.md", root),
        "utf-8"
      ).replaceAll("\r\n", "\n");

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
        visuals: "",
        delivered: null,
        glance: {
          what: "The example shows the result.",
          visuals: "",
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
        unplannedPaths: [],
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
        glance: { what: "The example shows the result.", visuals: "yes" },
        unplannedPaths: ["src/other.ts"],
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
      const template = readFileSync(new URL("plan.md", root), "utf-8");

      // NOTE: parity: plan-changes.ts, plan-criteria.ts, plan-verification.ts and plan-graph.ts parse these task, criterion and verification field labels.
      for (const label of [
        "Enforcement infeasibility:",
        "Integration:",
        "Overlap:",
        "Seams:",
        "### Constraints",
        "### Checks & Seams",
        "Test paths:",
        "### Technical-Design Traceability",
      ]) {
        assert.ok(template.includes(label));
      }

      let source = skeletonOf(template);

      // NOTE: a spec-pinned plan holds no design traceability, and a check criterion holds no review or integration field; the command line replaces the `None:` option.
      source = source
        .replaceAll(
          /\n {2}- (?:Review|Enforcement infeasibility|Integration):.*/gu,
          ""
        )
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
      assert.deepEqual(
        result.warnings.filter(({ code }) => code === "task-behaviour"),
        []
      );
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
    const template = readFileSync(new URL("spec.md", root), "utf-8").replaceAll(
      "\r\n",
      "\n"
    );

    const source = skeletonOf(template)
      .replace("### REQ-<n> — <title>", "### REQ-1 — Concrete title")
      .replace("### DEC-<n> — <title>", "### DEC-1 — Concrete title");

    const result = parseSpec(source);
    assert.ok(result.ok, JSON.stringify(result));
    assert.deepEqual(result.warnings, []);
  });
});

test("decision-frame collapses spec-confirmation metadata below the visible confirmation labels", () => {
  const frame = readFileSync(
    new URL("../decision-frame.md", root),
    "utf-8"
  ).replaceAll("\r\n", "\n");

  const confirmation = defined(
    defined(frame.split("### Spec confirmation\n")[1]).split("\n### ")[0]
  );

  const [visible, metadata] = (
    confirmation.split("```markdown\n")[1] ?? ""
  ).split("<details>\n<summary>Metadata</summary>\n\n");

  assert.ok(
    // eslint-disable-next-line typescript/strict-boolean-expressions -- test predicate intentionally checks fixture value truthiness.
    metadata,
    "spec confirmation collapses path and SHA-256 in Metadata"
  );
  assert.match(defined(visible), /^Confirm the spec\?$/mu);

  // NOTE: gate: the spec confirmation frame shows the user these labels before the confirmation quote.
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

  assert.doesNotMatch(defined(visible), /Canonical path|SHA-256/u);

  // NOTE: gate: an `implement` run can skip plan approval, so the spec confirmation keeps the delivery commit.
  assert.match(
    defined(visible),
    /^- Delivery: one local commit \(one per increment for a design\) on <branch>, never pushed$/mu
  );

  // NOTE: gate: the shared line rules decide when a frame shows `Delivery`; a design always does, because its approval leads to increment commits.
  const rules = defined(
    defined(frame.split("## Templates by trigger\n")[1]).split("\n### ")[0]
  );

  assert.match(rules, /`Delivery`[^.]*a design always shows it/u);
  assert.match(rules, /only when the run's verb is `implement`/u);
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

// Quality-bar anchors: `<!-- slot:<name> -->` text `<!-- /slot:<name> -->`, read by name and never rendered.
const SLOT_MARKER = /<!-- \/?slot:[a-z-]+ -->/gu;

// Explorer selectors: `kind: map|research` and `phase: scope` pick the render kind, `nesting` and `solo` pick the nesting rules; each marker may sit inside a line.
const EXPLORER_MARKER =
  /<!--\s*\/?(?:kind:\s*(?:map|research)|phase:\s*scope|nesting|solo)\s*-->/gu;

// Verifier selectors: `revision` and `no-revision` pick the revision clause, `scope` keeps or drops the scope clause, `credited` and `no-credited` pick the credit paragraph, `carried`, `retired`, `recheckTests` and `recheckLimit` keep or drop the continuation paragraphs, `constraints` and `contextLimit` keep or drop one clause, `dispatch-rules` keeps or drops the shell rules; each marker may sit inside a line.
const VERIFIER_MARKER =
  /<!--\s*\/?(?:revision|no-revision|scope|credited|no-credited|carried|retired|recheckTests|recheckLimit|constraints|contextLimit|dispatch-rules)\s*-->/gu;

// Dispatch-rules role blocks: `role: a, b` opens and `/role: a, b` closes, each marker on its own line.
const ROLE_MARKER = /^<!-- \/?role: [a-z, -]+ -->$/u;

// Test-cleanup mode blocks: `mode: single|diff|sweep|lane` opens and `/mode: ...` closes, each marker on its own line.
const CLEANUP_MARKER = /^<!-- \/?mode: (?:single|diff|sweep|lane) -->$/u;

test("templates: the verifier brief states its principles first, offers verify types as examples and gives its verifiers the limits", () => {
  const text = readFileSync(new URL("verifier-brief.md", root), "utf-8");

  // NOTE: gate: the principles come before any verify type, so a type never reads as a step.
  const principle = text.indexOf("## Principles");

  const types = text.indexOf("## Verify types");

  assert.ok(principle !== -1 && principle < types, "principles precede types");
  assert.match(text, /Verify types are examples of proof/u);

  // Each credit branch names its check source, so a credited check is never rerun and an uncredited tree gets one baseline.
  const credited = defined(
    /<!--\s*credited\s*-->(?<body>.*?)<!--\s*\/credited\s*-->/su.exec(text)
      ?.groups?.["body"]
  );

  const none = defined(
    /<!--\s*no-credited\s*-->(?<body>.*?)<!--\s*\/no-credited\s*-->/su.exec(
      text
    )?.groups?.["body"]
  );

  assert.match(credited, /rerun none/u);
  assert.match(none, /Run the repository's own checks once[^.]*baseline row/u);

  // The lead gives verifiers a concurrency limit and a write scope.
  assert.match(text, /at most \{\{concurrency\}\} at once/u);
  assert.match(text, /You write only under `\{\{evidenceDir\}\}`/u);

  // The lead names what could break before probing, the type list is open, a baseline is credited, and a rejection batch is answered once.
  assert.match(text, /Name for each claim what could break/u);
  assert.match(text, /rules may add types/u);
  // Host verifications are found by meaning, with no required heading.
  assert.match(text, /under any heading or none/u);
  assert.match(text, /no host verification asks for/u);
  // A trial agent once reported a broken writer instruction as a failed verification.
  assert.match(text, /plan the work is no verification/u);
  // A fresh lead may continue the rows of a lost lead of the same cycle.
  assert.match(text, /lost lead of this cycle/u);
  assert.match(text, /withdraw each, or uphold/u);
  assert.match(text, /uphold it with evidence/u);
  assert.match(text, /Run no Git write commands/u);

  // The proportionality, concern, instruction-trial, re-check and parallel-launch rules.
  assert.match(text, /Give the strongest proofs that the change/u);
  assert.match(text, /Run level: `\{\{level\}\}`/u);
  assert.match(text, /scaled to the run level/u);
  assert.match(text, /proof gap that credited checks cannot prove/u);
  assert.match(text, /finish on credited `tested` or `inspected` rows/u);

  assert.match(text, /no speculative bulk fuzzing/u);
  assert.match(text, /unless a governing REQ demands it/u);

  assert.match(text, /concern only for a reachable defect/u);
  assert.match(text, /no hypothetical future schemas/u);

  assert.match(text, /real entry point with its real tools/u);
  assert.match(text, /tool-gated step is a limit/u);

  assert.match(text, /Grade a narrow fix[^.]*without re-probing/u);

  assert.match(text, /Launch parallel `utility` `verifier` subagents/u);
  assert.match(
    text,
    /<!-- contextLimit --> \(staying under \{\{contextLimit\}\} read\)<!-- \/contextLimit -->/u
  );

  assert.match(
    text,
    /<!-- constraints -->Constraints: \{\{constraints\}\}\. <!-- \/constraints -->/u
  );
  assert.doesNotMatch(text, /testEdits|assignment file|\blane brief\b/u);
});

test("templates: kept templates hold only audience, selector, role and maintainer comment markers", () => {
  for (const name of KEPT) {
    let text = readFileSync(new URL(name, root), "utf-8");

    if (name === "quality-bar.md") {
      // Each anchor name appears once as an open marker and once as its close marker.
      const names = (close: string) =>
        [...text.matchAll(new RegExp(`<!-- ${close}slot:([a-z-]+) -->`, "gu"))]
          .map((match) => defined(match[1]))
          .toSorted();

      assert.deepEqual(names(""), names("/"));
      assert.equal(new Set(names("")).size, names("").length);

      // The one maintainer note sits before the first section and never reaches the generated copy.
      const unslotted = text
        .replaceAll(SLOT_MARKER, "")
        .replace(/^<!-- Maintainers: [^>]+ -->\n/mu, "");

      const stripped = unslotted
        .split("\n")
        .filter((line) => !/^\s*<!--\s*for:\s*[^>]+?-->\s*$/u.test(line))
        .join("\n");

      assert.ok(
        !stripped.includes("<!--"),
        `${name} contains non-audience <!--`
      );

      for (const line of unslotted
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
      text = text.replaceAll(EXPLORER_MARKER, "");
    }

    if (name === "verifier-brief.md") {
      text = text.replaceAll(VERIFIER_MARKER, "");
    }

    if (name === "dispatch-rules.md") {
      text = text
        .split("\n")
        .filter((line) => !ROLE_MARKER.test(line))
        .join("\n");
    }

    if (name === "test-cleanup-brief.md") {
      text = text
        .split("\n")
        .filter((line) => !CLEANUP_MARKER.test(line))
        .join("\n");
    }

    assert.ok(!text.includes("<!--"), `${name} contains <!--`);
  }
});

const DISPATCH_RULES_ROLES = new Set([
  "host",
  "child-orchestrator",
  "writer",
  "explorer",
  "verifier-lead",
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
      if (!roles.split(", ").every((role) => DISPATCH_RULES_ROLES.has(role))) {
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
  const hosts = new URL("../hosts/", root);

  const files = [
    new URL("dispatch-rules.md", root),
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

  // A host file that adds no rule keeps its title only.
  assert.deepEqual(roleBlockProblems("# Codex\n"), []);
  assert.deepEqual(
    roleBlockProblems("<!-- role: host -->\nx\n<!-- /role: writer -->\n"),
    ['line 3: close "writer" does not repeat open "host"']
  );
});

test("templates: dispatch-rules.md keeps the sections other files link to", () => {
  const text = readFileSync(new URL("dispatch-rules.md", root), "utf-8");

  const titles = new Set(
    [...text.matchAll(/^## (?<title>.+)$/gmu)].map(
      (match) => match.groups?.["title"]
    )
  );

  // NOTE: parity: one block states the self-contained brief rule for all four launching roles.
  assert.equal(text.match(/self-contained brief/gu)?.length, 1);

  // NOTE: anchor: other references link to these sections as dispatch-rules.md#<slug>.
  for (const title of [
    "Launch",
    "Await and continue",
    "Two writers",
    "Write boundaries",
  ]) {
    assert.ok(titles.has(title), title);
  }
});

test("templates: plan.md owns task metadata in its map and keeps generated inputs under task details", () => {
  const plan = readFileSync(new URL("plan.md", root), "utf-8");

  // NOTE: parity: plan-task-map.ts, plan-changes.ts, plan-criteria.ts and plan-graph.ts parse these skeleton rows and field labels.
  for (const line of [
    "| ID | Title | Outcome | Prerequisites | Criteria |",
    "| T<n> | <Task title> | <One-line deliverable> | none | SC<n>[, SC<n>...] |",
    "### T<n> — <Task title>",
    "- Constraints: <optional task-specific constraints, including why each non-obvious prerequisite is needed>",
    "- Inputs: <relative-path>[, <relative-path>...]",
    "  - Integration: <why this criterion spans tasks>",
  ]) {
    assert.ok(plan.includes(line), line);
  }
});

const sorted = (tags: readonly string[]) => [...tags].toSorted();

// eslint-disable-next-line eslint/complexity -- scenario matrix test keeps all cases in one place.
test("review prompts offer shared family tags each defined by a quality-bar bullet", () => {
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
  const explorer = readFileSync(new URL("explorer-brief.md", root), "utf-8");

  // NOTE: anchor: the explorer brief fills the quality criteria through this placeholder; the rendered brief carries no links.
  assert.ok(explorer.includes("{{quality}}"));
  assert.doesNotMatch(explorer, /\]\(/u);

  const explorerInputs = new Map(
    Object.entries({
      objective: "Map a shared interface change.",
      questions: "- Which callers and tests cover the interface?",
      budget: "150 KB of file and command output",
      dispatchRules: "Dispatch-rules section for the explorer role.",
      friction: "",
      replyLimit: "8,192",
      outputPath: ".scratch/session/work.spec.context.md",
      cliPath: "skills/dispatch/scripts/dispatch.ts",
      session: ".scratch/session",
      mapBudget: "16,384",
      mapHardLimit: "32,768",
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

  assert.doesNotMatch(renderedExplorer, /\{\{\w+\}\}/u);
  assert.doesNotMatch(renderedExplorer, /\]\(/u);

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

  assert.deepEqual(
    // eslint-disable-next-line eslint/prefer-named-capture-group -- positional groups are used by the assertion below.
    [...quality.matchAll(/^## (.+)$/gmu)].map((match) => match[1]),
    ["shared", "spec", "code", "testing", "plan", "design"]
  );

  for (const consumer of [
    "code",
    "writer",
    "plan",
    "design",
    "cleanup",
    "verifier",
    "explorer",
  ] as const) {
    assert.deepEqual(
      familiesIn(qualityCriteria(quality, consumer, 0, specStage)).toSorted(),
      [...REQUIRED_RULES_BY_CONSUMER[consumer]].toSorted(),
      `${consumer}: rendered quality bar holds exactly its required families`
    );
  }

  const frame = readFileSync(new URL("review-prompt.md", root), "utf-8");

  const frameTags = defined(
    defined(frame.split("### Tags\n")[1]).split("\n### ")[0]
  )
    .trim()
    .split("\n");

  assert.equal(frameTags.length, 1, "frame Tags section is one line");
  assert.doesNotMatch(defined(frameTags[0]), /^- `/mu);
});

test("templates: writer brief declares exactly the placeholders the toolkit fills", () => {
  const brief = readFileSync(new URL("writer-brief.md", root), "utf-8");
  assert.deepEqual([...new Set(brief.match(/\{\{\w+\}\}/gu))].toSorted(), [
    "{{contracts}}",
    "{{criteria}}",
    "{{design}}",
    "{{excerpts}}",
    "{{friction}}",
    "{{planHash}}",
    "{{planPath}}",
    "{{quality}}",
    "{{reportPath}}",
    "{{scratchDir}}",
    "{{section}}",
    "{{shared}}",
    "{{specHash}}",
    "{{specPath}}",
    "{{specScope}}",
    "{{task}}",
    "{{worktree}}",
  ]);
});

test("templates: test cleanup brief keeps the placeholders the orchestrator fills and the report block", () => {
  const brief = readFileSync(new URL("test-cleanup-brief.md", root), "utf-8");
  assert.deepEqual([...new Set(brief.match(/\{\{\w+\}\}/gu))].toSorted(), [
    "{{base}}",
    "{{integrationPath}}",
    "{{lanePaths}}",
    "{{laneReports}}",
    "{{planPath}}",
    "{{quality}}",
    "{{reportPath}}",
    "{{scratchDir}}",
  ]);
  // NOTE: parity: integrate.ts parses this JSON object from the cleanup reply.
  assert.ok(brief.includes('{"deleted": 0, "merged": 0}'));
  assert.doesNotMatch(brief, /\]\(/u);

  const slots = {
    base: "abc1234",
    integrationPath: ".scratch/worktrees/integration",
    planPath: "work.plan.md",
    scratchDir: "/session/.state/scratch",
    quality: qualityCriteria(
      readFileSync(new URL("quality-bar.md", root), "utf-8"),
      "cleanup",
      0,
      readFileSync(new URL("../spec-stage.md", root), "utf-8")
    ),
    lanePaths: "`tests/a.test.ts`",
    reportPath: "/session/.state/cleanup/L1-1.report.md",
    laneReports: "`/session/.state/cleanup/L2-2.report.md`",
  };

  // Each mode keeps its own marked blocks and drops the others, exactly as `brief test-cleanup` selects them: the mode-only slots show which blocks stayed.
  for (const mode of ["single", "diff", "sweep"] as const) {
    const rendered = renderTemplate("test-cleanup", brief, {
      blocks: [
        [String.raw`mode:\s*single`, mode === "single"],
        [String.raw`mode:\s*diff`, mode === "diff"],
        [String.raw`mode:\s*sweep`, mode === "sweep"],
        [String.raw`mode:\s*lane`, mode !== "single"],
      ],
      slots,
    });

    assert.doesNotMatch(rendered, /<!--|\{\{\w+\}\}|\]\(/u, mode);
    assert.equal(rendered.includes(slots.lanePaths), mode === "diff", mode);
    assert.equal(rendered.includes(slots.laneReports), mode === "sweep", mode);
    assert.equal(rendered.includes(slots.reportPath), mode !== "single", mode);
    assert.ok(rendered.includes('{"deleted": 0, "merged": 0}'));

    // A lane worker writes its whole report to the file and replies with its status: one reply rule, and the failed-attempt rule beside it.
    assert.equal(
      rendered.match(/reply with only/gu)?.length ?? 0,
      mode === "single" ? 0 : 1,
      mode
    );
    assert.equal(
      rendered.includes("fails this attempt"),
      mode !== "single",
      mode
    );
  }
});

test("increment, test-cleanup, verifier and fix-review-lite briefs render inserted text that quotes a slot name", () => {
  for (const name of [
    "increment-orchestrator-brief.md",
    "test-cleanup-brief.md",
    "verifier-brief.md",
    "fix-review-lite-brief.md",
  ]) {
    const brief = readFileSync(new URL(name, root), "utf-8");

    const slots = Object.fromEntries(
      [...brief.matchAll(/\{\{(?<cap1>\w+)\}\}/gu)].map(([, slot]) => [
        defined(slot),
        "quoted {{slot}} name",
      ])
    );

    const rendered = renderTemplate(name, brief, { slots });
    assert.ok(rendered.includes("quoted {{slot}} name"), name);
    assert.throws(
      () => renderTemplate(name, brief, { slots: {} }),
      /Unknown .* brief slot/u,
      name
    );
  }
});

test("review prompt docs state the scope strings the toolkit fills", () => {
  const codeDoc = readFileSync(new URL("review-prompt-code.md", root), "utf-8");

  for (const scope of [
    // NOTE: parity: review-round.ts fills this scope header.
    "Full review — changed paths: <changed paths>; comparison: <base>..<head>",
    // NOTE: parity: review-round.ts fills this scope header.
    "Re-review round <n> (full|narrowed) — changed paths: <changed paths>; comparison: <prev>..<curr>",
    // NOTE: parity: review-round.ts fills this scope header.
    "Re-review round <n> (coverage) — changed paths: <changed paths>; comparison: <base>..<head>",
  ]) {
    assert.ok(codeDoc.includes(scope), scope);
  }

  for (const name of [
    "review-prompt-plan.md",
    "review-prompt-design.md",
  ] as const) {
    const doc = readFileSync(new URL(name, root), "utf-8");

    for (const scope of [
      // NOTE: parity: review-round.ts fills this scope header.
      "Full review — changed: <changed sections>; comparison: <sha256>",
      // NOTE: parity: review-round.ts fills this scope header.
      "Full review — comparison: <sha256>",
      // NOTE: parity: review-round.ts fills this scope header.
      "Re-review round <n> (full|narrowed) — changed: <changed sections>; comparison: <prev>..<curr>",
    ]) {
      assert.ok(doc.includes(scope), `${name}: ${scope}`);
    }
  }
});

const refCodes = (token: string) =>
  lintContextMap(
    `# Context map: t\n\n> **Commit:** abcdef0\n\n## Not covered\n\n- ${token}\n`,
    { readRepoFile: () => null, pathStatus: new Map() }
  )
    .defects.map((defect) => defect.code)
    .filter((code) => code.startsWith("context-ref"));

test("context map field notes predict which backticked tokens the parser reads as paths", () => {
  const contextMap = readFileSync(new URL("context-map.md", root), "utf-8");
  const notes = defined(contextMap.split("### Field notes")[1]);

  for (const section of ["Invariants", "Surprises", "Not covered"]) {
    assert.ok(notes.includes(`\`${section}\``), section);
  }

  assert.deepEqual(refCodes("`Parser.parse` is dynamic"), [
    "context-ref-missing",
  ]);
  assert.deepEqual(refCodes("Parser.parse is dynamic"), []);
});

test("explorer brief names each high-miss coverage surface and the context map keeps no fixed Coverage keys", () => {
  const contextMap = readFileSync(new URL("context-map.md", root), "utf-8");
  const explorer = readFileSync(new URL("explorer-brief.md", root), "utf-8");

  const coverage = defined(
    defined(explorer.split("\n## Coverage\n")[1]).split(/^## /mu)[0]
  );

  const surfaces = [
    /entry points/u,
    /validation gates/u,
    /callers of each symbol to change/u,
    // NOTE: anchor: the surface that asks for test callers; the plan guide links it.
    /tests and fixtures that call each changed shared helper or symbol/u,
    /saved states/u,
    /tests and generators/u,
    /string-keyed sites/u,
    /platform branches/u,
  ];

  for (const surface of surfaces) {
    assert.match(coverage, surface);
  }

  const mapCoverage = defined(
    defined(contextMap.split("\n## Coverage\n")[1]).split(/^## /mu)[0]
  );

  assert.match(mapCoverage, /<surface/u);
  assert.doesNotMatch(mapCoverage, /entry-points|helper-callers/u);

  const planGuide = readFileSync(new URL("../verbs/plan.md", root), "utf-8");

  assert.match(
    planGuide,
    // NOTE: anchor: the plan guide sentence that makes each task own the test callers of a changed signature.
    /test and fixture files that call each changed signature into the owning task/u
  );
});
