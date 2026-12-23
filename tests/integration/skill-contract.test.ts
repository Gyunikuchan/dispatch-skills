import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";

import { LanguageVariant, SyntaxKind } from "typescript/ast";
import { createScanner } from "typescript/ast/scanner";

import { SPECS } from "../../skills/dispatch/scripts/platforms/index.ts";
import {
  BETWEEN_STEPS_MS,
  IDLE_TIMEOUT_MS,
  IN_STEP_MS,
} from "../../skills/dispatch/scripts/platforms/runner.ts";
import {
  ACTION_CONTRACTS,
  SESSION_CONTRACTS,
  renderCallTable,
  stripGeneratedMarkers,
  TOOL_ACTIONS,
} from "../../skills/dispatch/scripts/toolkit/contracts.ts";
import {
  headingSlug,
  helpSection,
} from "../../skills/dispatch/scripts/toolkit/domain/markdown-structure.ts";
import { qualitySections } from "../../skills/dispatch/scripts/toolkit/domain/prompt.ts";
import {
  KINDS,
  recordSchemas,
} from "../../skills/dispatch/scripts/toolkit/records.ts";
import type { RecordSchema } from "../../skills/dispatch/scripts/toolkit/records.ts";
import { RESUME_ROUTES } from "../../skills/dispatch/scripts/toolkit/status.ts";
import { defined } from "../helpers/guards.ts";
import { OVERLAY_ROOT, scanOverlay } from "./scan.ts";
import type { FileTable } from "./scan.ts";

const root = "skills/dispatch/";

/** The ordering of a comparator-less `sort()`: UTF-16 code units of each value's string form. */
const byDefaultOrder = (a: unknown, b: unknown) => {
  const left = String(a);
  const right = String(b);

  if (left === right) {
    return 0;
  }

  return left < right ? -1 : 1;
};

const read = (file: string) =>
  fs.readFileSync(path.join(OVERLAY_ROOT, file), "utf-8");

const refs = [
  "toolkit",
  "spec-stage",
  "review-rules",
  "decision-frame",
  "platforms",
  "worktree-cleanup",
  "diagnostics",
  "glossary",
  "self-build",
  ...["design", "plan", "implement", "review", "verify"].map(
    (v) => `verbs/${v}`
  ),
];

const links = (text: string) =>
  [...text.matchAll(/\[[^\]]+\]\((?<g1>[^)]+)\)/gu)].map((m) => defined(m[1]));

const markdown = (dir: string): string[] =>
  fs
    .readdirSync(path.join(OVERLAY_ROOT, dir), { withFileTypes: true })
    .flatMap((e) =>
      // eslint-disable-next-line eslint/no-nested-ternary -- compact fixture expectation table.
      e.isDirectory()
        ? markdown(`${dir}/${e.name}`)
        : e.name.endsWith(".md")
          ? [`${dir}/${e.name}`]
          : []
    );

const section = (text: string, heading: string) =>
  text.split(`### ${heading}\n`)[1]?.split(/\n#{1,3} /u)[0] ?? "";

const referenceDoc = (name: string) => read(`${root}references/${name}.md`);

const templateDoc = (name: string) => referenceDoc(`templates/${name}`);

const headingBody = (text: string, heading: string) =>
  text.split(`## ${heading}\n`)[1]?.split("\n## ")[0] ?? "";

// A step runs to the next numbered step or the next `##` heading, so a guide's later sections never satisfy a step check.
const guideStep = (guide: string, n: number) =>
  guide.split(new RegExp(`\\n${n}\\. `, "u"))[1]?.split(/\n\d+\. |\n## /u)[0] ??
  "";

/** Whether one line of the text holds every token, so tokens of different rules in one scope cannot satisfy each other. */
const lineWith = (text: string, tokens: string[]) =>
  text
    .split("\n")
    .some((line) => tokens.every((token) => line.includes(token)));

test("markdown links resolve to files and headings and carry no machine-local paths", () => {
  for (const file of [
    "README.md",
    "AGENTS.md",
    ...markdown("skills"),
    ...markdown("docs"),
  ]) {
    const text = read(file);

    if (file.startsWith("skills/")) {
      assert.doesNotMatch(text, /file:\/\/|[A-Z]:\\Users\\/u, file);
    }

    for (const target of links(text)) {
      if (/^(?:[a-z][a-z0-9+.-]*:|<)/iu.test(target)) {
        continue;
      }

      const [local, fragment] = target.split("#");

      const resolved = path.resolve(
        OVERLAY_ROOT,
        path.dirname(file),
        local === undefined || local === "" ? path.basename(file) : local
      );

      const label = `${file} -> ${target}`;
      assert.ok(fs.existsSync(resolved), label);

      if (
        fragment !== undefined &&
        fragment !== null &&
        fragment !== "" &&
        resolved.endsWith(".md")
      ) {
        const headings =
          fs.readFileSync(resolved, "utf-8").match(/^#{1,6}\s+.+$/gmu) ?? [];

        const slugs = headings.map((heading) =>
          headingSlug(heading.replace(/^#{1,6}\s+/u, ""))
        );

        assert.ok(slugs.includes(decodeURIComponent(fragment)), label);
      }
    }
  }
});

test("SKILL.md or a verb guide routes to every reference that host runs read", () => {
  const skill = read(`${root}SKILL.md`);

  const routed = new Set(
    links(skill).map((target) => defined(target.split("#")[0]))
  );

  for (const verb of ["design", "plan", "implement", "review", "verify"]) {
    for (const target of links(read(`${root}references/verbs/${verb}.md`))) {
      routed.add(
        path.posix.join("references/verbs", defined(target.split("#")[0]))
      );
    }
  }

  for (const file of refs.filter(
    (v) => !["glossary", "diagnostics", "self-build"].includes(v)
  )) {
    assert.ok(routed.has(`references/${file}.md`), file);
  }
});

test("toolkit reference documents every tool action, ledger kind and session command", () => {
  const toolkit = read(`${root}references/toolkit.md`);

  const actions =
    toolkit.split("## Tool actions\n")[1]?.split("\n## ")[0] ?? "";

  assert.deepEqual(
    [...actions.matchAll(/^### (?<g1>.+)$/gmu)]
      .map((m) => defined(m[1]))
      .toSorted(),
    [...TOOL_ACTIONS].toSorted((a, b) => a.localeCompare(b))
  );

  // Ledger help retains authored field meanings and authority for every kind.
  const ledger =
    toolkit.split("## Ledger records\n")[1]?.split("\n## ")[0] ?? "";

  assert.deepEqual(
    [...ledger.matchAll(/^### (?<g1>.+)$/gmu)]
      .map((m) => defined(m[1]))
      .toSorted(),
    [...KINDS].toSorted()
  );

  // SAFETY: recordSchemas() builds phased writer/integrate entries with phases and flat entries without; the inferred type widens phased to boolean, so assert the declared union for narrowing.
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- inferred type widens phased to boolean; values match the declared union.
  for (const schema of recordSchemas() as RecordSchema[]) {
    const body = section(ledger, schema.kind);

    const fields = schema.phased
      ? [
          "phase",
          ...schema.phases.flatMap((phase) => [
            phase.phase,
            ...phase.required,
            ...phase.optional,
          ]),
        ]
      : [...schema.required, ...schema.optional];

    for (const field of new Set(fields)) {
      assert.ok(body.includes(field), `${schema.kind} ${field}`);
    }

    if (schema.userOnly) {
      assert.match(body, /user only with a nonblank quote/u);
    }

    if (schema.keyed) {
      // NOTE: parity: each keyed kind's help section states the key requirement.
      assert.match(body, /Requires a key/u, `${schema.kind} requires a key`);
    }

    // Each tool-only phase is marked as such beside its name, and no other phase is.
    const toolOnly = schema.phased
      ? schema.phases.filter(({ author }) => author === "tool-only")
      : [];

    for (const { phase } of toolOnly) {
      assert.match(
        body,
        new RegExp(String.raw`\b${phase}\b[^;]*\btool[ -]only`, "u"),
        `${schema.kind} ${phase} tool-only`
      );
    }

    assert.equal(
      body.match(/\btool[ -]only/gu)?.length ?? 0,
      toolOnly.length,
      `${schema.kind} tool-only markers`
    );
  }

  // The keyed kinds are the kinds whose appends need an explicit key.
  assert.deepEqual(
    (
      /Use stable explicit keys for (?<list>[^;]+); remaining kinds/u.exec(
        ledger
      )?.groups?.["list"] ?? ""
    )
      .split(/, | and /u)
      .toSorted(),
    recordSchemas()
      .filter(({ keyed }) => keyed)
      .map(({ kind }) => kind)
      .toSorted()
  );

  assert.match(section(ledger, "ruling"), /verification:<cycle>:V<n>/u);

  for (const term of ["native-pending", "promptPath", "replyPath", "rerun"]) {
    assert.ok(toolkit.includes(term), term);
  }

  const sessions = toolkit.split("## Session commands\n")[1] ?? "";
  assert.deepEqual(
    [...sessions.matchAll(/^### session (?<g1>.+)$/gmu)]
      .map((m) => defined(m[1]))
      .toSorted(),
    Object.keys(SESSION_CONTRACTS).toSorted()
  );

  for (const term of [
    "ok",
    "summary",
    "path",
    "appliesTo",
    "action:'quota-reprobe'",
    "v:1",
  ]) {
    assert.ok(sessions.includes(term), term);
  }
});

test("alias skills keep their name, stay explicit-invocation only and link into .agents", () => {
  for (const name of [
    "dispatch-plan",
    "dispatch-implement",
    "dispatch-code-review",
    "dispatch-verify",
  ]) {
    const text = read(`skills/${name}/SKILL.md`);
    assert.match(text, new RegExp(`name: ${name}`, "u"));
    assert.match(text, /^disable-model-invocation: true$/mu, name);
    assert.ok(
      fs.existsSync(
        path.join(OVERLAY_ROOT, ".agents/skills", name, "SKILL.md")
      ),
      `${name}: host link`
    );
  }

  // NOTE: keep dispatch model-invocable; Copilot had trouble resolving aliases without it.
  assert.doesNotMatch(read(`${root}SKILL.md`), /disable-model-invocation/u);
});

test("configuration reference names the config keys the loader reads", () => {
  const config = read(`${root}references/readme/configuration.md`);

  for (const term of [
    "nativeSubagentsOnly",
    "OPENCODE_CONFIG_DIR",
    "sandbox:false",
  ]) {
    assert.ok(config.includes(term), term);
  }
});

test("troubleshooting has a row for every doctor reason", () => {
  const troubleshooting = read(`${root}references/readme/troubleshooting.md`);

  for (const reason of [
    "integrity-fault",
    "integrity-drift",
    "ledger-corrupt",
    "config-invalid",
    "probe-failed",
    "fault",
  ]) {
    assert.match(
      troubleshooting,
      new RegExp(`^\\| [^|\\n]*\`${reason}\``, "mu"),
      `troubleshooting row for doctor reason ${reason}`
    );
  }
});

test("merge-back delivery: toolkit worktree deliver names the refusals, records and constants the toolkit emits", () => {
  const toolkit = read(`${root}references/toolkit.md`);
  const deliver = section(toolkit, "worktree deliver");

  for (const term of [
    "invalid-input",
    "checks-required",
    "sync-review-required",
    "sync-conflict",
    "sync-pending",
    "commit-differs",
    "caller-moved",
    "caller-dirty",
    "integration-dirty",
    "staged-changes",
    "delivered-content-changed",
    "commit-failed",
    "recovery-blocked",
    "unsupported-sparse",
    "unsupported-entry",
    "sync-started",
    "synced",
    "withdrawn",
    "resolved",
    "committed",
    "differing",
    "warning",
    "noop",
    "Git 2.38",
    "sync-review:<merge>:<n>",
    "git restore --source",
  ]) {
    assert.ok(deliver.includes(term), term);
  }

  assert.match(toolkit, /sync-started \{from,to,head\}/u);
  assert.match(toolkit, /withdrawn \{dest,from,source\}/u);

  assert.ok(
    section(toolkit, "lint run").includes("outside-increment"),
    "lint run warning"
  );

  assert.match(
    read("docs/decisions/0012-orchestrator-user-deputy.md"),
    /`commit-differs`/u
  );
});

test("merge-back delivery: implement guide names the delivery refusals and routes sync recovery through status", () => {
  const implement = referenceDoc("verbs/implement");

  for (const term of [
    "`sync-conflict`",
    "`sync-review-required`",
    "`recovery-blocked`",
    "`integration-dirty`",
  ]) {
    assert.ok(guideStep(implement, 11).includes(term), term);
  }

  // The deliver contract names the key of the skeleton that `worktree deliver` emits for a sync review; the grammar lives in code.
  assert.ok(
    section(referenceDoc("toolkit"), "worktree deliver").includes(
      "`sync-review:<merge>:<n>`"
    )
  );

  for (const reason of ["sync-conflict", "sync-review-pending"] as const) {
    assert.ok(
      guideStep(implement, 11).includes(`\`${RESUME_ROUTES[reason].action}`),
      reason
    );
  }
});

test("native-slot docs name the cliWave, --native-failed and repository-change tokens the toolkit emits", () => {
  const slots = headingBody(
    read(`${root}references/platforms.md`),
    "Native slots"
  );

  for (const term of ['`cliWave: "pending"`', "--native-failed"]) {
    assert.ok(slots.includes(term), term);
  }

  const coverage = read(`${root}references/review-coverage.md`);

  for (const term of [
    "repositoryChanges",
    "repository-changes:",
    "repository-rerun:",
  ]) {
    assert.ok(coverage.includes(term), term);
  }

  const toolkit = read(`${root}references/toolkit.md`);

  for (const term of [
    "--native-failed",
    "cliWave",
    "repositoryChanges",
    "openRepositoryChanges",
  ]) {
    assert.ok(toolkit.includes(term), term);
  }
});

const seconds = (ms: number) => `${String(ms / 1000)} s`;

test("platforms.md states the runner idle limits and the platforms it never idle-stops", () => {
  const controls = headingBody(
    read(`${root}references/platforms.md`),
    "Shared platform controls"
  );

  // The paragraph that holds the limits also names the platforms the limits skip.
  const idle =
    controls
      .split(/\r?\n\r?\n/u)
      .find((paragraph) => paragraph.includes(seconds(BETWEEN_STEPS_MS))) ?? "";

  for (const term of [
    seconds(BETWEEN_STEPS_MS),
    seconds(IN_STEP_MS),
    seconds(IDLE_TIMEOUT_MS),
    // NOTE: parity: platforms.md names the specs marked `silentUntilExit`.
    "Claude",
    "Antigravity",
  ]) {
    assert.ok(idle.includes(term), term);
  }

  assert.match(idle, /\bClaude and Antigravity\b[^.;]*\bnever\b/u);

  // Each limit pairs with the steps it covers: no other number sits between them.
  for (const [first, second] of [
    [seconds(BETWEEN_STEPS_MS), "between steps"],
    [seconds(IN_STEP_MS), "inside a step"],
    ["other streaming platforms", seconds(IDLE_TIMEOUT_MS)],
  ] as const) {
    assert.match(
      idle,
      new RegExp(String.raw`\b${first}\b[^\d.;]*\b${second}\b`, "u"),
      `${first}: ${second}`
    );
  }

  assert.deepEqual(
    Object.values(SPECS)
      .filter((spec) => spec.silentUntilExit === true)
      .map((spec) => spec.id)
      .toSorted(),
    ["agy", "claude"]
  );
});

test("native slots and test cleanup docs name the prompt path, reason codes and review-fix flag", () => {
  assert.ok(
    headingBody(
      read(`${root}references/platforms.md`),
      "Native slots"
    ).includes("`promptPath`"),
    "promptPath"
  );

  const toolkit = read(`${root}references/toolkit.md`);

  for (const term of ["test-cleanup-recorded", "--review-fix", "reviewFix"]) {
    assert.ok(toolkit.includes(term), term);
  }
});

const qualityAnchors = (text: string) =>
  [
    ...new Set(
      [...text.matchAll(/quality-bar\.md#(?<g1>[a-z]+)/gu)].map((match) =>
        defined(match[1])
      )
    ),
  ].toSorted(byDefaultOrder);

const expectedQuality = (kind: keyof typeof qualitySections) =>
  [...qualitySections[kind]].toSorted(byDefaultOrder);

const authoringSentence = (file: string) => {
  const line =
    referenceDoc(file)
      .split("\n")
      .find((candidate) => candidate.startsWith("Apply the [shared]")) ?? "";

  assert.notEqual(line, "", `${file} has its quality-criteria line`);

  return line.split(" when authoring.")[0] ?? "";
};

test("quality lists: each guide links the qualitySections of its kind", () => {
  assert.deepEqual(
    qualityAnchors(authoringSentence("verbs/plan")),
    expectedQuality("plan")
  );
  assert.deepEqual(
    qualityAnchors(authoringSentence("verbs/design")),
    expectedQuality("design")
  );

  const implement = referenceDoc("verbs/implement");

  assert.deepEqual(
    qualityAnchors(guideStep(implement, 7)),
    expectedQuality("cleanup")
  );
  assert.deepEqual(
    qualityAnchors(guideStep(implement, 8)),
    expectedQuality("code")
  );

  const reviewLine =
    referenceDoc("verbs/review")
      .split("\n")
      .find((line) => line.startsWith("At adjudication apply [shared]")) ?? "";

  const clauses =
    reviewLine
      .split(" and: ")[1]
      ?.split(". Adjudicate")[0]
      ?.split(/; for /u)
      .map((clause) => clause.replace(/^for /u, "")) ?? [];

  assert.equal(clauses.length, 3, "review names plan, design and code clauses");

  for (const [index, kind] of (["plan", "design", "code"] as const).entries()) {
    const clause = clauses[index] ?? "";

    assert.ok(clause.startsWith(kind), `${kind} clause`);
    assert.deepEqual(
      ["shared", ...qualityAnchors(clause)].toSorted(byDefaultOrder),
      expectedQuality(kind),
      `review ${kind}`
    );
  }

  assert.deepEqual(qualityAnchors(referenceDoc("spec-authoring")), [
    "shared",
    "spec",
  ]);
});

test("reviewer-facing templates print no unresolved skills-dir path", () => {
  for (const name of [
    "quality-bar",
    "review-prompt",
    "review-prompt-code",
    "review-prompt-design",
    "review-prompt-plan",
  ]) {
    assert.doesNotMatch(templateDoc(name), /<skills-dir>/u, name);
  }
});

test("guides name toolkit sections through resolving help pointers, never through toolkit anchors", () => {
  const toolkitLines = read(`${root}references/toolkit.md`).split(/\r?\n/u);

  const guides = [
    `${root}SKILL.md`,
    ...markdown(`${root}references`).filter(
      (file) => !file.includes("/readme/")
    ),
  ];

  assert.ok(guides.length > 20, "guides found");

  for (const file of guides) {
    const text = read(file);

    for (const [, heading = ""] of text.matchAll(/`help (?<g1>[^`<]+)`/gu)) {
      assert.ok(
        helpSection(toolkitLines, heading) !== null,
        `${file}: help ${heading}`
      );
    }

    if (file.endsWith("references/toolkit.md")) {
      continue;
    }

    const anchors = links(text).filter((target) =>
      target.includes("toolkit.md#")
    );

    assert.deepEqual(anchors, [], `${file}: toolkit anchor links`);
  }
});

test("plan field notes document each plan lint code", () => {
  const fieldNotes =
    read(`${root}references/templates/plan.md`).split("\n## Field notes")[1] ??
    "";

  assert.notEqual(fieldNotes, "", "plan.md has a Field notes section");

  for (const code of [
    "glance-restates-task-map",
    "section-order",
    "task-behaviour",
    "overlap",
    "duplicate-change-path",
    "task-map-title",
    "criterion-format",
    "criterion-evidence",
    "missing-satisfies",
    "checks-command",
  ]) {
    assert.ok(fieldNotes.includes(`\`${code}\``), code);
  }
});

test("explorer brief marks scope-round rules as a selectable block and keeps its slots in every render", () => {
  const explorer = read(`${root}references/templates/explorer-brief.md`);

  // Text of every marked block of one selector, joined; the rest is what every render keeps.
  const marked = (name: string) =>
    [
      ...explorer.matchAll(
        new RegExp(`<!-- ${name} -->\\r?\\n([\\s\\S]*?)<!-- /${name} -->`, "gu")
      ),
    ]
      .map((match) => match[1])
      .join("\n");

  const kept = (name: string) =>
    explorer.replaceAll(
      new RegExp(`<!-- ${name} -->[\\s\\S]*?<!-- /${name} -->`, "gu"),
      ""
    );

  assert.notEqual(marked("phase: scope"), "", "scope block is marked");

  for (const slot of ["{{dispatchRules}}", "{{budget}}"]) {
    assert.ok(kept("phase: scope").includes(slot), slot);
  }

  assert.ok(explorer.includes("{{quality}}"));

  // The linter's hard limit comes from code, so the template types no figure.
  assert.ok(explorer.includes("{{mapHardLimit}}"));
  assert.doesNotMatch(explorer, /32,768/u);

  // Every map render keeps the lint run.
  assert.ok(
    kept("phase: scope").includes(
      'lint run "{{outputPath}}" --session "{{session}}"'
    )
  );
});

test("routing table is one Tier | Cost | Roles | Work table whose rows map each role to its tier", () => {
  const routing = headingBody(read(`${root}SKILL.md`), "Routing");

  const tableRows = routing
    .split("\n")
    .filter((line) => line.startsWith("|"))
    .map((line) =>
      line
        .split("|")
        .slice(1, -1)
        .map((cell) => cell.trim())
    );

  const [header, separator, ...rows] = tableRows;

  assert.deepEqual(header, ["Tier", "Cost", "Roles", "Work"]);
  assert.ok(
    defined(separator).every((cell) => /^-+$/u.test(cell)),
    "a dashed separator row follows the header"
  );
  assert.deepEqual(
    rows.map((row) => defined(row[0])),
    ["Utility", "Coding", "Reasoning"]
  );

  // The writer is Coding by default and Utility for a task that declares it; the child orchestrator keeps its tier rule in `hostRules`.
  const tiersOf = (role: string) =>
    rows
      .filter((row) => defined(row[2]).toLowerCase().includes(role))
      .map((row) => defined(row[0]));

  for (const [role, tiers] of [
    ["explorer", ["Utility"]],
    ["verifier", ["Utility"]],
    ["utility worker", ["Utility"]],
    ["writer", ["Utility", "Coding"]],
    ["reviewer", ["Reasoning"]],
    ["voice", ["Reasoning"]],
  ] as const) {
    assert.deepEqual(tiersOf(role), tiers, role);
  }
});

test("implement guide bounds active task writers by doctor run writeConcurrency", () => {
  const implement = read(`${root}references/verbs/implement.md`);
  assert.ok(guideStep(implement, 3).includes("`writeConcurrency`"));
  assert.match(
    section(read(`${root}references/toolkit.md`), "doctor run"),
    /writeConcurrency/u
  );
});

test("implement guide lands a dependency-changing task unchecked, reruns setup, then checks before dependents", () => {
  const implement = read(`${root}references/verbs/implement.md`);
  const land = guideStep(implement, 5);

  const order = ["--no-check", "step 3 rerun", "`check run`", "dependent"].map(
    (term) => land.indexOf(term, land.indexOf("dependencies"))
  );

  assert.ok(
    order.every((at) => at >= 0),
    "step 5 names each part of the order"
  );
  assert.deepEqual(
    order,
    order.toSorted((a, b) => a - b)
  );
  const setup = guideStep(implement, 3);

  assert.match(setup, /Rerun the setup command/u);
  assert.match(setup, /landed task changed installed/u);
});

test("implement and verify guides keep the check-run calls and the approval gate", () => {
  const implementGuide = read(`${root}references/verbs/implement.md`);

  for (const [step, term] of [
    [5, "`check run`"],
    [6, "`--no-reuse`"],
    [9, "verification-recheck"],
  ] as const) {
    assert.ok(
      guideStep(implementGuide, step).includes(term),
      `implement step ${String(step)}: ${term}`
    );
  }

  const verifyGuide = read(`${root}references/verbs/verify.md`);

  for (const [step, term] of [
    [2, "status show"],
    [2, "check run"],
    [3, "`no-op`"],
    // The approval step batches the request, records the user's quote through the Decision Frame gate and grades a declined check.
    [4, "NEEDS_APPROVAL"],
    [4, "decision-frame.md#user-gate-boundaries"],
    [4, "approval quote"],
    [5, "verification:<cycle>:V<n>"],
  ] as const) {
    assert.ok(
      guideStep(verifyGuide, step).includes(term),
      `verify step ${String(step)}: ${term}`
    );
  }

  const verifyManual = read(`${root}references/readme/verify.md`);
  assert.match(verifyManual, /verification\/<cycle>\/report\.txt/u);
  assert.ok(!verifyManual.includes("lane-<n>"));
});

test("verify guide states the skip, rejection, approval, re-check and record rules in the guides' size budget", () => {
  const verify = read(`${root}references/verbs/verify.md`);
  const implement = read(`${root}references/verbs/implement.md`);
  const brief = read(`${root}references/templates/verifier-brief.md`);

  // Skip only a change without effect, with the reason in the record and the report.
  assert.match(
    guideStep(verify, 3),
    /neither runtime behaviour nor instructions/u
  );
  assert.match(
    guideStep(verify, 3),
    /no verification in the host rules covers/u
  );
  assert.match(guideStep(verify, 3), /`no-op`[^.;]*reason[^.;]*final report/u);

  // One batch of rejections to the retained lead, one reply, then the user.
  assert.match(guideStep(verify, 5), /all rejections[^.;]*one message/u);
  assert.match(guideStep(verify, 5), /user decides[^\n]*before delivery/u);

  // A re-check continues the retained lead on a newly rendered brief and covers only the touched claims.
  assert.match(
    guideStep(verify, 5),
    /continuing the retained lead[^.;]*newly rendered brief/u
  );
  assert.match(guideStep(verify, 5), /only the claims that the fix touched/u);
  assert.match(guideStep(verify, 5), /fresh lead only when/u);
  assert.ok(guideStep(implement, 9).includes("retained verifier lead"));

  // A writer adds an accepted missing test, committed before the record; a post-review re-check adds none.
  assert.match(
    guideStep(verify, 5),
    /writer adds[^.;]*missing test or static check/u
  );
  assert.match(guideStep(verify, 5), /before the cycle's record/u);
  assert.match(guideStep(verify, 6), /`REQ gaps`/u);

  // The cannot-launch fallback lives in the dispatch rules only.
  assert.doesNotMatch(verify, /launch tool|inline under/u);

  // The user gate for an upheld rejection.
  assert.match(
    referenceDoc("decision-frame"),
    /rejects and the verifier lead upholds/u
  );

  // The budget holds the host verifications rule and the friction slot of the brief.
  assert.ok(
    Buffer.byteLength(verify) + Buffer.byteLength(brief) < 11_612,
    "verify guide and verifier brief template stay under 11,612 bytes"
  );
});

test("verification record guidance names the claims path, record fields, grades and states", () => {
  const verify = read(`${root}references/verbs/verify.md`);

  for (const term of ["`claims`", "`corrections`", "`target`"]) {
    assert.ok(guideStep(verify, 6).includes(term), term);
  }

  assert.ok(verify.includes("`other`"));

  const brief = section(read(`${root}references/toolkit.md`), "brief verifier");

  assert.match(brief, /Credited checks: .*session-relative path/u);
  assert.match(brief, /claims\.json/u);

  for (const file of [
    `${root}references/readme/verify.md`,
    "docs/decisions/0018-verification-stage-order-and-naming.md",
  ]) {
    const text = read(file);

    for (const grade of [
      "observed",
      "tested",
      "inspected",
      "not proved",
      "failed",
    ]) {
      assert.ok(text.includes(`\`${grade}\``), `${file}: ${grade}`);
    }

    for (const state of ["re-checked", "unaffected", "unaddressed"]) {
      assert.ok(text.includes(`\`${state}\``), `${file}: ${state}`);
    }
  }
});

test("late fix guide rules", () => {
  const implement = read(`${root}references/verbs/implement.md`);
  const verify = read(`${root}references/verbs/verify.md`);

  for (const term of ["`late-fix:<commit>`", "`unaffected`"]) {
    assert.ok(
      guideStep(implement, 9).includes(term),
      `implement step 9: ${term}`
    );
  }

  for (const term of ["`artifacts`", "`covers`"]) {
    assert.ok(guideStep(verify, 6).includes(term), `verify step 6: ${term}`);
  }
});

test("re-check, code-review target and child-routing steps name their required fields", () => {
  const implement = read(`${root}references/verbs/implement.md`);
  const verifier = read(`${root}references/templates/verifier-brief.md`);

  const increment = read(
    `${root}references/templates/increment-orchestrator-brief.md`
  );

  // The re-check opens with a `verification-recheck` record that needs no report file.
  assert.ok(
    lineWith(guideStep(implement, 9), [
      "`integrate`",
      "`verification-recheck`",
      "`cycle`",
      "`head`",
      "`reason`",
    ]),
    "step 9 record line"
  );

  // The code review starts on the one target `review run` resolves first.
  assert.match(
    guideStep(implement, 7),
    /`review run integration --kind code --host <platform>`/u
  );

  // Row `source` is an array of citations; a `tested` row also needs written `evidence`.
  assert.match(verifier, /"source":\["<path>:<n>-<m>"\]/u);
  assert.ok(verifier.includes("A{{cycle}}.<k>"));

  // A child requests a user record; it never writes one.
  assert.ok(increment.includes("`manual-complete`"));
  assert.ok(increment.includes("`gate-request`"));
});

test("static-check concerns reach a writer through the verify ruling and the re-check adds no tests or checks", () => {
  const verify = read(`${root}references/verbs/verify.md`);
  const implement = read(`${root}references/verbs/implement.md`);
  const ruleStep = guideStep(verify, 5);

  for (const term of [
    "`alternative`",
    "`dirty: true`",
    "post-review re-check",
  ]) {
    assert.ok(ruleStep.includes(term), `verify step 5: ${term}`);
  }

  assert.ok(guideStep(verify, 6).includes("`covers`"));

  // The re-check adds no tests or checks and reports a test gap as a limit.
  assert.match(guideStep(implement, 9), /\bnever\b[^.;]*\badd tests\b/iu);
  assert.match(guideStep(implement, 9), /\btest gap\b[^.;]*\blimit\b/u);
});

test("late fix toolkit reference", () => {
  const toolkit = read(`${root}references/toolkit.md`);

  const terms = {
    integrate: ["`covers`"],
    ruling: ["`late-fix:<commit>`", "`unaffected`"],
    "status show": [
      "`lateFixes`",
      "`afterProof`",
      "`unaddressed`",
      "`decision`",
      "`verificationWarnings`",
    ],
  } satisfies Record<string, string[]>;

  for (const [heading, expected] of Object.entries(terms)) {
    const text = section(toolkit, heading);

    for (const term of expected) {
      assert.ok(text.includes(term), `### ${heading}: ${term}`);
    }
  }
});

const firstSpan = (text: string) => /`(?<g1>[^`]+)`/u.exec(text)?.[1] ?? "-";

test("call table lists every tool action, record kind and session command with its section argument form", () => {
  const toolkit = stripGeneratedMarkers(
    read(`${root}references/toolkit.md`)
  ).replaceAll("\r\n", "\n");

  const actualCallTable = `### call table\n${section(toolkit, "call table").trimEnd()}\n`;
  assert.equal(
    actualCallTable,
    renderCallTable(),
    "toolkit.md ### call table must match renderCallTable() verbatim"
  );

  const lines = section(toolkit, "call table")
    .split("\n")
    .filter((line) => line.startsWith("| "))
    .slice(2);

  const parsed = lines.map((line) => {
    const [type, heading, ...rest] = line.slice(2, -2).split(" | ");

    return {
      type: defined(type),
      heading: defined(heading),
      form: rest
        .join(" | ")
        .split(String.raw`\|`)
        .join("|"),
    };
  });

  const expected = [
    ...Object.keys(ACTION_CONTRACTS).map((h) => ["action", h]),
    // SAFETY: recordSchemas() builds phased writer/integrate entries with phases and flat entries without; the inferred type widens phased to boolean, so assert the declared union for narrowing.
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- inferred type widens phased to boolean; values match the declared union.
    ...(recordSchemas() as RecordSchema[]).flatMap((schema) =>
      schema.phased
        ? schema.phases
            // NOTE: gate: the call table lists only the phases an agent appends with `ledger append`.
            .filter(({ author }) => author === "agent")
            .map(({ phase }) => ["record", `${schema.kind} (${phase})`])
        : [["record", schema.kind]]
    ),
    ...Object.keys(SESSION_CONTRACTS).map((action) => [
      "session",
      `session ${action}`,
    ]),
  ];

  assert.deepEqual(
    parsed.map((r) => [r.type, r.heading]).toSorted(byDefaultOrder),
    expected.toSorted(byDefaultOrder)
  );

  for (const row of parsed) {
    const targetHeading =
      row.type === "record"
        ? row.heading.replace(/ \([^)]+\)$/u, "")
        : row.heading;

    const body = section(toolkit, targetHeading);
    assert.ok(body.length > 0, `missing toolkit.md section for ${row.heading}`);

    if (row.type === "action") {
      const form = firstSpan(
        body.split("\n").find((line) => line.startsWith("Arguments: ")) ?? ""
      );

      assert.equal(row.form.replaceAll(/^`|`$/gu, ""), form, row.heading);
    } else if (row.type === "session") {
      assert.equal(
        row.form.replaceAll(/^`|`$/gu, ""),
        firstSpan(body),
        row.heading
      );
    }
  }

  for (const [heading, pattern] of [
    ["delegate run", /<question-file\|->.*--text <text>/u],
    ["brief explorer", /<values\.json\|->.*--json <json\|->/u],
    [
      "brief orchestrator",
      /--increment <id> \[--parent-model-effort <text>\]/u,
    ],
    [
      "brief test-cleanup",
      /<values\.json\|->.*--json <json\|->.*--base <ref> --integration-path <path>/u,
    ],
    ["brief verifier", /<values\.json\|->.*--json <json\|->/u],
    ["lint run", /--edit <fields\.json\|->.*--json <json\|->/u],
    [
      "worktree commit",
      /--review-fix <json-file\|->.*--review-fix-json <json\|->.*--test-cleanup <json-file\|->.*--test-cleanup-json <json\|->/u,
    ],
    ["worktree deliver", /--commit <message-file\|->.*--message <text>/u],
    ["ledger append", /<record\.json\|->/u],
  ] as const) {
    assert.match(
      section(toolkit, heading),
      pattern,
      `${heading} documents stdin/inline flags`
    );
  }

  assert.match(section(toolkit, "delegate run"), /stdin \(`-`/u);
});

test("verification guide and manual name the report render call and artifacts", () => {
  const verify = read(`${root}references/verbs/verify.md`);

  assert.ok(guideStep(verify, 6).includes("`report render`"));

  const manual = read(`${root}references/readme/verify.md`);

  for (const term of [
    "`verification-summary.md`",
    "verification/<cycle>/report.txt",
  ]) {
    assert.ok(manual.includes(term), term);
  }
});

test("toolkit and verify manual name the merged proof section and its failed-only Claims fold", () => {
  const toolkit = read(`${root}references/toolkit.md`);
  const manual = read(`${root}references/readme/verify.md`);

  // NOTE: parity: renderWalkthrough titles the merged section with this heading; the old Runtime Proof heading is gone.
  for (const [name, text] of [
    ["toolkit.md", toolkit],
    ["readme/verify.md", manual],
  ] as const) {
    assert.ok(text.includes("## Verification & Runtime Proof"), name);
    assert.ok(!text.includes("`## Runtime Proof`"), name);
  }

  // NOTE: parity: the walkthrough opens Claims only for a failed claim and keeps screenshots in their own fold.
  assert.match(manual, /opens only when a claim `failed`/u);
  assert.ok(manual.includes("Evidence screenshots (N)"));
});

test("review fix procedure names its calls and the fix-review-lite brief keeps its input slots", () => {
  const rules = headingBody(referenceDoc("review-rules"), "Fix");

  for (const call of [
    "`lint run --edit --fix-review-lite`",
    "`brief fix-review-lite --skip --reason <text>`",
    "`review run --note`",
  ]) {
    assert.ok(rules.includes(call), call);
  }

  assert.match(
    referenceDoc("verbs/review"),
    // NOTE: parity: a standalone plan or design review waits for the spec confirmation that a code review does not, and the review verb states it.
    /refuses until the user confirmed the current spec/u
  );

  const brief = templateDoc("fix-review-lite-brief");

  for (const slot of ["{{subject}}", "{{questions}}", "{{inputs}}"]) {
    assert.ok(brief.includes(slot), slot);
  }
});

test("readme flows draw the spec confirm gate", () => {
  for (const file of [
    "README.md",
    `${root}README.md`,
    ...["plan", "design", "implement"].map(
      (flow) => `${root}references/readme/${flow}.md`
    ),
  ]) {
    assert.match(read(file), /Spec\["📄 Spec<br\/>✋ you confirm"\]/u, file);
  }
});

test("production scripts emit no host or OS rule text", () => {
  const scriptsDir = path.join(OVERLAY_ROOT, root, "scripts");

  for (const entry of fs.readdirSync(scriptsDir, { recursive: true })) {
    const file = String(entry);

    if (!file.endsWith(".ts")) {
      continue;
    }

    const content = fs.readFileSync(path.join(scriptsDir, file), "utf-8");

    assert.doesNotMatch(
      content,
      /OutputEncoding|TypeName: self|capability-(?:ready|missing)/u,
      `${file} emits no host or OS rule text`
    );
  }
});

test("verify and toolkit docs name the cycle fields and integrate warnings the toolkit emits", () => {
  const verify = referenceDoc("verbs/verify");
  const implement = referenceDoc("verbs/implement");
  const toolkit = referenceDoc("toolkit");
  const brief = section(toolkit, "brief verifier");
  const integrate = section(toolkit, "integrate");

  for (const term of [
    "`--constraints`",
    "`--cycle`",
    "`--checkout-path`",
    "`--base`",
    "`--spec-path`",
  ]) {
    assert.ok(guideStep(verify, 3).includes(term), term);
  }

  assert.ok(guideStep(implement, 9).includes("`<cycle>`"));
  assert.ok(brief.includes("`cycle`"));
  assert.ok(
    brief.includes("`constraints`") && !brief.includes("`focus` (required)")
  );
  assert.ok(!guideStep(verify, 3).includes("--focus"));

  for (const term of [
    "verification-brief",
    "briefs",
    "is not the next cycle",
    "has no verification record",
  ]) {
    assert.ok(integrate.includes(term), term);
  }
});

test("implement test-cleanup step names the brief, reads skipped before mode, covers both modes and the single commit call that records zero counts", () => {
  const step7 = guideStep(referenceDoc("verbs/implement"), 7);

  assert.notEqual(step7, "", "implement step 7 exists");
  assert.match(step7, /`brief test-cleanup`/u);
  assert.match(step7, /worktree commit/u);
  assert.match(step7, /--test-cleanup-json/u);

  // A skip has no mode, so the guide reads `skipped` first.
  const skipped = step7.indexOf("`skipped`");
  assert.ok(skipped !== -1 && skipped < step7.indexOf("`mode`"));

  assert.match(step7, /`single`/u);
  assert.match(step7, /`lane`[^.]*all returned `lanes` together/u);
});

test("implement test-cleanup step fails a lane only after its worker ended and demands a confirmed stop before a timeout", () => {
  const step7 = guideStep(referenceDoc("verbs/implement"), 7);

  // A worker that ended without a valid report fails its lane at once.
  assert.match(step7, /--lane-failed '<lane-id>@<attempt>=invalid report'/u);
  assert.match(step7, /[=]no reply/u);

  // The timeout reason needs the host's confirmed stop; without one the lane stays open and the user decides.
  assert.match(step7, /[=]timeout'`[^.]*only after the host confirms/u);
  assert.match(step7, /Without confirmation pass nothing[^.]*stays open/u);
  assert.match(step7, /no second writer starts/u);
  assert.match(step7, /user confirms the worker ended[^.]*worktree close/u);
});

test("implement guide lands without checks by default, lands with checks for a dependent task and checks the integrated tree once", () => {
  const implement = referenceDoc("verbs/implement");

  assert.match(
    guideStep(implement, 5),
    /Land with `--no-check`[^.;]*step 6[^.;]*; land with checks[^.;]*depends on the landed/u
  );

  assert.match(
    guideStep(implement, 6),
    /one full `check run`[^.;]*integrated tree/u
  );
  assert.match(
    guideStep(implement, 7),
    /`check run` when[^.;]*moved HEAD[^.;]*credits/u
  );
  assert.match(
    guideStep(implement, 7),
    /both stages in one turn[^\n]*`brief verifier`[^\n]*`review run integration --kind code --host <platform>`/u
  );
});

test("verify guide names phases, never an implement step number", () => {
  assert.doesNotMatch(referenceDoc("verbs/verify"), /implement step \d/u);
});

test("manuals state the pre-delivery late-fix, focus and re-check gates and the rewritten contracts", () => {
  const toolkit = referenceDoc("toolkit");
  const deliver = section(toolkit, "worktree deliver");
  const readmeVerify = read(`${root}references/readme/verify.md`);

  // Delivery reads late fixes and focus before it writes the caller branch.
  assert.match(deliver, /`verification-required`[^.]*late fix/u);
  assert.match(
    deliver,
    /`focus-required`[\s\S]*before the call writes the caller branch/u
  );

  assert.match(readmeVerify, /refuses[^.]*unaddressed late fix/u);

  // Round starts, `before` fallback and phases follow the integrated contracts.
  assert.match(section(toolkit, "review run"), /refuse any lint error/u);
  assert.match(section(toolkit, "edit"), /latest completed round/u);
  assert.match(
    section(toolkit, "integrate"),
    /verification-recheck \{cycle,head,reason\}/u
  );
  assert.match(
    section(toolkit, "integrate"),
    /helper-cleanup \{commit,reason\}/u
  );
  assert.match(section(toolkit, "worktree commit"), /`--helper-cleanup`/u);
  assert.match(
    section(toolkit, "integrate"),
    /`tested` needs a written `evidence`/u
  );
});

test("session init stdout and SKILL.md resume wording name sessionIdSource", () => {
  const init = section(referenceDoc("toolkit"), "session init");

  assert.match(
    init,
    /reused:<boolean>, sessionIdSource, hostRules, instructions, doctor\}/u
  );
  assert.match(init, /`generated`[^.]*warn/u);

  const invocation = headingBody(read(`${root}SKILL.md`), "Invocation");

  assert.match(invocation, /`sessionIdSource`/u);
  assert.ok(invocation.includes("`help session commands`"));
});

/** The backticked spans of the sentence that opens with `Actions: ` in the `## Tool loop` section and ends at the next full stop followed by a space. */
const actionSpans = (skill: string) => {
  const loop = headingBody(skill, "Tool loop");
  const start = loop.indexOf("Actions: ");
  const sentence = loop.slice(start, loop.indexOf(". ", start));

  return [...sentence.matchAll(/`(?<span>[^`]+)`/gu)].map((match) =>
    defined(match.groups?.["span"])
  );
};

test("SKILL.md action list names every contract action and session action", () => {
  const skill = read(`${root}SKILL.md`);

  // `tool a|b` stands for `tool a` and `tool b`.
  const named = actionSpans(skill).flatMap((span) => {
    const space = span.indexOf(" ");

    return span
      .slice(space + 1)
      .split("|")
      .map((verb) => `${span.slice(0, space)} ${verb}`);
  });

  // The sorted lists match exactly: a stale, missing or duplicated entry fails.
  assert.deepEqual(
    named.toSorted(byDefaultOrder),
    [
      ...Object.keys(ACTION_CONTRACTS),
      ...Object.keys(SESSION_CONTRACTS).map((action) => `session ${action}`),
    ].toSorted(byDefaultOrder)
  );
});

test("SKILL.md keeps help on demand and after a refusal", () => {
  const loop = headingBody(read(`${root}SKILL.md`), "Tool loop");

  assert.ok(
    lineWith(loop, ["`help call table`"]),
    "the loop names the call table"
  );
  assert.ok(
    lineWith(loop, ["`help <action|kind>`", "when uncertain"]),
    "help on demand"
  );
  assert.ok(
    // NOTE: gate: SKILL.md must keep help on refusal once the call-table read is gone.
    lineWith(loop, [
      "`help <action|kind>`",
      "after each `ok:false`",
      "`help` field",
    ]),
    "help after a refusal that carries a help field"
  );
});

test("SKILL.md gates grounding by section and platform text by native-pending, and states no routing number", () => {
  const skill = read(`${root}SKILL.md`);

  // NOTE: gate: a run that a covering artifact settles reads no grounding; the sections that a launch needs are linked, never the whole file.
  assert.doesNotMatch(
    skill,
    /grounding\.md[)#](?!launch\)|check-and-recover\))/u
  );
  assert.ok(
    skill.includes("(references/grounding.md#launch)"),
    "launch section"
  );
  assert.ok(
    skill.includes("(references/grounding.md#check-and-recover)"),
    "check-and-recover section"
  );

  // The native-slot pointer and both platform links share the sentence that applies on `native-pending`.
  const sentence = skill
    .split(/(?<=\.)\s/u)
    .find((part) => part.includes("`native-pending`"));

  for (const term of [
    "`help native-slot replies`",
    "(references/platforms.md#native-slots)",
    "(references/platforms.md)",
  ]) {
    assert.equal(sentence?.includes(term), true, term);
  }

  // The routing principle weighs context against a launch's startup, so it holds no file count or size.
  assert.doesNotMatch(skill, /\b\d+\s*(?:files?|KB)\b/iu);
});

test("grounding names a config change as the only doctor trigger and no scope delta", () => {
  const grounding = referenceDoc("grounding");

  assert.match(grounding, /\bdoctor run\b[^.]*\bonly after a config change\b/u);
  assert.doesNotMatch(grounding, /scope delta/iu);
});

test("SKILL.md resume wording keeps the ask-which-first and explicit-selection-wins rules and names hostRules", () => {
  const invocation = headingBody(read(`${root}SKILL.md`), "Invocation");

  // NOTE: gate: SKILL.md keeps the resume rules that every run needs before any session command: ask which of several unselected sessions, and an explicit selection wins.
  assert.match(invocation, /\bseveral\b[^.;]*\bask\b/u);
  assert.match(invocation, /\bexplicit\b[^.;]*\bover\b[^.;]*\bremembered\b/u);
  assert.ok(
    lineWith(invocation, ["`sessionIdSource`", "decides reuse"]),
    "sessionIdSource decides reuse"
  );
  assert.ok(
    lineWith(invocation, ["follow", "`hostRules`"]),
    "follow hostRules"
  );

  const sessions = headingBody(referenceDoc("toolkit"), "Session commands");

  // The moved detail: ambiguous-init candidates, remembered directories and a bound plan.
  assert.match(sessions, /name a directory the list omits/u);
  assert.match(sessions, /bound plan alone cannot identify a session/iu);
});

test("child orchestrator model targeting is stated once per host file", () => {
  const agy = read(`${root}references/hosts/agy.md`);

  assert.match(agy, /map only `Model`/u);

  const children = headingBody(
    read(`${root}references/platforms.md`),
    "Child orchestrators"
  );

  // The host file owns the model rule, and the host brief carries it.
  assert.match(children, /\bhost file\b[^.;]*\bowns\b/u);
  assert.ok(
    children.includes("`<session>/.state/briefs/host.md`"),
    "host brief"
  );
  assert.ok(children.includes("`Model`"), "model-only host");
  assert.match(
    read(`${root}references/readme/concepts.md`),
    /host/u,
    "readme/concepts.md"
  );
});

test("check run documents the reuse evidence files and fields", () => {
  const checkRun = section(referenceDoc("toolkit"), "check run");

  for (const term of [
    "`--no-reuse`",
    "`.state/evidence/`",
    "`evidence/index.json`",
    "`.log`",
  ]) {
    assert.ok(checkRun.includes(term), term);
  }
});

test("implement procedure delivers the verified source before it cleans owned worktrees", () => {
  const step = guideStep(referenceDoc("verbs/implement"), 11);
  const deliver = step.indexOf("worktree deliver");
  const cleanup = step.indexOf("worktree cleanup");

  assert.ok(deliver !== -1 && cleanup > deliver, "deliver precedes cleanup");
});

test("SKILL.md invocation names the session reactivate call and implement recovery names status show --resume", () => {
  const invocation = headingBody(read(`${root}SKILL.md`), "Invocation");

  assert.ok(
    invocation.includes(
      "`session reactivate --session-dir <session> --host <platform>`"
    )
  );
  assert.ok(
    headingBody(
      referenceDoc("verbs/implement"),
      "Interruption recovery"
    ).includes("status show --resume")
  );
});

test("quality bar keeps the no-Git-write rule for writers", () => {
  // One bullet of the shared section names every Git write command it forbids.
  assert.ok(
    lineWith(headingBody(templateDoc("quality-bar"), "shared"), [
      "Run no",
      "Git",
      "add",
      "stash",
      "commit",
      "checkout",
      "reset",
      "restore",
    ])
  );
});

test("lint run and review run name the broken-citation refusal", () => {
  const toolkit = referenceDoc("toolkit");

  assert.ok(section(toolkit, "lint run").includes("`broken-citation`"));
  assert.ok(section(toolkit, "review run").includes("`broken-citation`"));
});

test("the gating calls name their lint refusal and returned warnings, and status names the untouched flag", () => {
  const toolkit = referenceDoc("toolkit");

  for (const heading of ["bind", "brief render", "review run"]) {
    assert.ok(section(toolkit, heading).includes("lint-errors"), heading);
    assert.ok(section(toolkit, heading).includes("lintWarnings"), heading);
  }

  // `worktree create --brief` takes its gates, the refusal included, from `brief render`.
  assert.match(
    section(toolkit, "worktree create"),
    /plan lint[\s\S]*lintWarnings/u
  );
  assert.ok(section(toolkit, "status show").includes("untouched: true"));
});

test("dispatch-rules template keeps the two-writers worktree rule", () => {
  // NOTE: gate: two writers never share a worktree; implement links this section's anchor.
  const rule = headingBody(templateDoc("dispatch-rules"), "Two writers")
    .replaceAll(/<!--[\s\S]*?-->/gu, "")
    .trim();

  assert.match(rule, /\bnever\b[^.:;]*\bworktree\b/u);
  assert.ok(
    referenceDoc("verbs/implement").includes(
      "templates/dispatch-rules.md#two-writers"
    ),
    "implement links the two-writers anchor"
  );
});

test("verifier brief classifies approval-needing proof calls", () => {
  const proof = headingBody(templateDoc("verifier-brief"), "Proof standards");

  for (const term of [
    "persistent or shared state",
    "external messages",
    "paid calls",
    "outside the machine",
    "one batch with `NEEDS_APPROVAL`",
    "declined check is `not proved`",
  ]) {
    assert.ok(proof.includes(term), term);
  }
});

test("verifier brief states the headline principle, the touched-claims limit and the run-once baseline", () => {
  const brief = templateDoc("verifier-brief");

  for (const term of [
    "Give the strongest proofs that the change",
    "re-grade only the rows that",
    "Run the repository's own checks once",
  ]) {
    assert.ok(brief.includes(term), term);
  }
});

test("implement landing step names the land calls and the step reads table names help worktree land", () => {
  const implement = referenceDoc("verbs/implement");
  const step = guideStep(implement, 5);

  assert.match(step, /`worktree land T1,T2`/u);
  assert.match(step, /`--no-check`/u);
  assert.match(step, /`worktree continue`/u);
  assert.match(step, /`check run`/u);
  assert.ok(
    headingBody(implement, "Step reads").includes("`help worktree land`")
  );
});

test("every resume route except the terminal ones has an action, the recovery section and the design route table explain each single-word action and the design reasons are known and listed once", () => {
  const implement = referenceDoc("verbs/implement").replaceAll("\r\n", "\n");
  const recovery = headingBody(implement, "Interruption recovery");
  assert.ok(recovery.length > 0, "implement.md has Interruption recovery");

  // The recovery section is prose: it holds no table of reasons, because `status show --resume` states each route.
  assert.ok(
    !recovery.split("\n").some((line) => line.startsWith("| ")),
    "recovery section holds no table"
  );

  // The design-session routes live in the `status show` table: its prose and When cells explain their single-word actions.
  const statusLines = section(referenceDoc("toolkit"), "status show")
    .replaceAll("\r\n", "\n")
    .split("\n");

  const designRows = statusLines
    .filter((line) => line.startsWith("| `"))
    // The first row is the header.
    .slice(1)
    .map((line) => line.split("|").map((cell) => cell.trim()));

  const prose = [
    ...recovery.split("\n").filter((line) => !line.startsWith("|")),
    ...statusLines.filter((line) => !line.startsWith("|")),
    ...designRows.map((cells) => defined(cells[4])),
  ].join("\n");

  const errors: string[] = [];
  const TERMINAL_ROUTES = new Set(["complete", "design-complete"]);

  for (const [reason, route] of Object.entries(RESUME_ROUTES)) {
    // A terminal route names no next call; every other route names one.
    const hasAction = "action" in route;

    if (hasAction === TERMINAL_ROUTES.has(reason)) {
      errors.push(
        `${reason}: action must be present exactly when not terminal`
      );
    }

    if (!hasAction) {
      continue;
    }

    if (!route.action.trim()) {
      errors.push(`${reason}: empty action`);
    }

    // A single-word action names no tool call, so the default rule alone cannot route it.
    if (!route.action.includes(" ") && !prose.includes(`\`${route.action}\``)) {
      errors.push(`${reason}: single-word action ${route.action} unexplained`);
    }
  }

  const designReasons = designRows.map((cells) =>
    defined(cells[1]).replaceAll("`", "")
  );

  // Each reason that the design resume can return has its row: the review rows name the open review work before approval.
  for (const reason of [
    "spec-confirm-pending",
    "state-unreadable",
    "fix-review-lite-pending",
    "review-required",
    "gate-blocked",
    "target-moved",
    "native-pending",
    "round-pending",
    "findings-pending",
    "design-approval-pending",
    "increment-missing",
    "increment-ready",
    "increment-active",
    "increment-blocked",
    "final-integration-pending",
    "design-complete",
  ]) {
    if (!designReasons.includes(reason)) {
      errors.push(`${reason}: no design route row`);
    }
  }

  for (const reason of designReasons) {
    if (!Object.hasOwn(RESUME_ROUTES, reason)) {
      errors.push(`unknown design route reason: ${reason}`);
    }

    if (designReasons.filter((entry) => entry === reason).length !== 1) {
      errors.push(`${reason}: listed in more than one design route row`);
    }
  }

  // The status `round` paragraph cites this handling as the legacy arguments procedure.
  assert.match(
    recovery,
    /`arguments` \(`arguments-unavailable`\)[^.;]*ask[^.;]*confirm arguments/u
  );

  assert.deepEqual(errors, []);
});

test("toolkit contract: brief explorer documents its outputPath and invalid-input refusal", () => {
  const explorer = section(referenceDoc("toolkit"), "brief explorer");

  assert.ok(explorer.includes("`outputPath`"));
  assert.ok(explorer.includes("`invalid-input`"));
});

test("SKILL.md bootstraps every run with session init", () => {
  assert.ok(read(`${root}SKILL.md`).includes("session init"));
});

test("toolkit session and doctor sections name the fields, files and reasons the code emits", () => {
  const toolkit = referenceDoc("toolkit");
  assert.ok(toolkit.includes("<!-- GENERATED: action:delegate-run -->"));
  const init = section(toolkit, "session init");

  for (const term of [
    "reused:<boolean>, sessionIdSource, hostRules, instructions, doctor}",
    "`<session>/.state/briefs/host.md`",
    "`Session <action> complete; doctor <reason>`",
    '`doctor: {ok:false, reason:"fault", error, level:"medium", coding:{}, utility:{}}`',
  ]) {
    assert.ok(init.includes(term), term);
  }

  assert.match(
    section(toolkit, "session reactivate"),
    /reused:true, hostRules, instructions, doctor\}/u
  );

  const doctor = section(toolkit, "doctor run");

  for (const term of [
    "`ledger`",
    "`codingByLevel`",
    "`reasoning`",
    // NOTE: parity: toolkit/doctor.ts ranks the refusal reasons in this order.
    "`integrity-fault`, `integrity-drift`, `ledger-corrupt` or `fault`, `config-invalid`, then `probe-failed`",
  ]) {
    assert.ok(doctor.includes(term), term);
  }
});

test("platforms and review run docs name the runner constants and tokens the code emits", () => {
  const opencode = headingBody(
    referenceDoc("platforms"),
    "OpenCode private launches"
  );

  for (const term of [
    "`--standalone`",
    "`OPENCODE_CONFIG_CONTENT`",
    "`taskkill`",
  ]) {
    assert.ok(opencode.includes(term), term);
  }
});

test("decision frame keeps the deviation gate term and states the replace-only focus rule under the ruling report", () => {
  const frame = referenceDoc("decision-frame");
  const gates = headingBody(frame, "User Gate Boundaries");

  assert.match(gates, /`deviation:REQ-<n>`/u);
  // `focus` is no gate: a deviation reports it, and `focus` re-records its full set (see `help focus`).
  assert.doesNotMatch(gates, /`focus`/u);
  assert.ok(
    lineWith(section(frame, "Ruling report"), [
      "`focus`",
      "replace-only",
      "`help focus`",
    ]),
    "focus line"
  );
});

test("plan docs name the inspection ruling and the implement guide names the inspection-pending reason", () => {
  assert.ok(templateDoc("plan").includes("`inspection:SC<n>`"));
  assert.ok(
    headingBody(
      referenceDoc("verbs/implement"),
      "Interruption recovery"
    ).includes("`inspection-pending`")
  );
});

test("plan triggers: trigger guidance writes no user stop outside the user-gate classes", () => {
  const name = "plan template";
  const lines = templateDoc("plan").replaceAll("\r\n", "\n").split("\n");
  const start = lines.findIndex((line) => line.startsWith("- Triggers:"));

  assert.notEqual(start, -1, `${name} has trigger guidance`);

  // The guidance line limits user stops to user-gate classes; the indented lines under it are the trigger examples.
  assert.match(
    lines[start] ?? "",
    /user stop only for a \[user-gate class\]\(\.\.\/decision-frame\.md#user-gate-boundaries\)/u,
    name
  );

  const examples: string[] = [];

  for (const line of lines.slice(start + 1)) {
    if (!line.startsWith("  - ")) {
      break;
    }

    examples.push(line);
  }

  assert.ok(examples.length > 0, `${name} has a trigger example`);

  for (const example of examples) {
    assert.doesNotMatch(
      example,
      /\b(?:stop|ask|escalate|pause|wait|user)\b/iu,
      example
    );
  }
});

// SECTION: OS vs harness platform identifier audit

interface ScannedToken {
  kind: SyntaxKind;
  text: string;
  start: number;
}

const REGEX_PREFIXES = new Set([
  "",
  "(",
  "[",
  "{",
  ",",
  ";",
  ":",
  "?",
  "=",
  "!",
  "~",
  "+",
  "-",
  "*",
  "%",
  "&",
  "|",
  "^",
  "&&",
  "||",
  "??",
  "=>",
  "return",
  "throw",
  "case",
  "delete",
  "void",
  "typeof",
  "new",
  "yield",
  "await",
  "else",
  "do",
  "instanceof",
  "in",
  "of",
]);

const OS_SIGNAL_IDENTIFIERS = new Set([
  "OsEnv",
  "OsInput",
  "OsId",
  "currentOs",
  "osFacts",
  "hostOsOf",
  "argvLimit",
  "pathExt",
  "bubblewrap",
]);

const OS_LITERAL_ARGS = new Set([
  '"win32"',
  "'win32'",
  '"darwin"',
  "'darwin'",
  '"linux"',
  "'linux'",
]);

// Fail-closed allowlist of compound harness identifiers across scripts and tests.
const ALLOWED_HARNESS_COMPOUNDS = new Set([
  "_platform",
  "appendixPlatformOf",
  "byPlatform",
  "checkPlatformTable",
  "checkReadPlatform",
  "checkReadPlatformKeys",
  "h4PlatformCache",
  "hostPlatform",
  "isNativeFirstPlatform",
  "isPlatformId",
  "mergePlatforms",
  "modelPlatform",
  "nativeFirstPlatforms",
  "normalizePlatform",
  "PLATFORM_ALIASES",
  "PlatformAliases",
  "PlatformId",
  "platformName",
  "PlatformProbeResult",
  "PlatformRow",
  "platformRows",
  "platforms",
  "PLATFORMS",
  "platformSessionId",
  "PlatformSpec",
  "PlatformUsageContext",
  "platformValues",
  "probePlatform",
  "probePlatforms",
  "SANDBOX_PLATFORMS",
  "SandboxPlatformId",
  "sessionPlatform",
  "SINGLE_PLATFORM_MODEL",
  "TokenPlatformRowValues",
  "tokensByPlatform",
  "unknownPlatform",
]);

const MEMBER_BINDING_PREFIXES = new Set([
  "(",
  ",",
  "{",
  ";",
  "readonly",
  "public",
  "private",
  "protected",
  "...",
]);

const scanTsTokens = (text: string): ScannedToken[] => {
  const scanner = createScanner(true, LanguageVariant.Standard, text);
  const tokens: ScannedToken[] = [];
  const templateBraces: number[] = [];
  let prev = "";

  for (
    let kind = scanner.scan();
    kind !== SyntaxKind.EndOfFile;
    kind = scanner.scan()
  ) {
    if (
      (kind === SyntaxKind.SlashToken ||
        kind === SyntaxKind.SlashEqualsToken) &&
      REGEX_PREFIXES.has(prev)
    ) {
      kind = scanner.reScanSlashToken();
    } else if (kind === SyntaxKind.TemplateHead) {
      templateBraces.push(0);
    } else if (kind === SyntaxKind.OpenBraceToken) {
      if (templateBraces.length > 0) {
        const top = templateBraces.length - 1;
        templateBraces[top] = defined(templateBraces[top]) + 1;
      }
    } else if (
      kind === SyntaxKind.CloseBraceToken &&
      templateBraces.length > 0
    ) {
      const top = templateBraces.length - 1;

      if (templateBraces[top] === 0) {
        kind = scanner.reScanTemplateToken(false);

        if (kind === SyntaxKind.TemplateTail) {
          templateBraces.pop();
        }
      } else {
        templateBraces[top] = defined(templateBraces[top]) - 1;
      }
    }

    const tokenText = scanner.getTokenText();
    tokens.push({ kind, text: tokenText, start: scanner.getTokenStart() });
    prev = tokenText;
  }

  return tokens;
};

const CLOSE_BRACKET = new Map([
  ["(", ")"],
  ["[", "]"],
  ["{", "}"],
]);

const findMatchingClose = (
  tokens: readonly ScannedToken[],
  openIndex: number
) => {
  const open = tokens[openIndex]?.text ?? "";
  const close = CLOSE_BRACKET.get(open) ?? "}";
  let depth = 0;

  for (let i = openIndex; i < tokens.length; i += 1) {
    const text = tokens[i]?.text;

    if (text === open) {
      depth += 1;
    } else if (text === close) {
      depth -= 1;

      if (depth === 0) {
        return i;
      }
    }
  }

  return tokens.length - 1;
};

const sliceToDelimiter = (
  tokens: readonly ScannedToken[],
  start: number,
  stopAtComma: boolean
) => {
  let depth = 0;
  let i = start;

  for (; i < tokens.length; i += 1) {
    const text = tokens[i]?.text;

    if (text === "(" || text === "[" || text === "{") {
      depth += 1;
    } else if (text === ")" || text === "]" || text === "}") {
      if (depth === 0) {
        break;
      }

      depth -= 1;
    } else if (depth === 0 && (text === ";" || (stopAtComma && text === ","))) {
      break;
    }
  }

  return tokens.slice(start, i);
};

const hasOsSignal = (slice: readonly ScannedToken[]): string | null => {
  for (let i = 0; i < slice.length; i += 1) {
    const tok = defined(slice[i]);

    if (tok.kind !== SyntaxKind.Identifier) {
      continue;
    }

    if (OS_SIGNAL_IDENTIFIERS.has(tok.text)) {
      return tok.text;
    }

    const next = slice[i + 1]?.text;
    const next2 = slice[i + 2]?.text ?? "";

    if (tok.text === "NodeJS" && next === "." && next2 === "Platform") {
      return "NodeJS.Platform";
    }

    if (tok.text === "process" && next === "." && next2 === "platform") {
      return "process.platform";
    }

    if (
      tok.text === "process" &&
      next === "," &&
      (next2 === '"platform"' || next2 === "'platform'")
    ) {
      return 'process,"platform"';
    }

    if (tok.text === "env" && next === "(" && OS_LITERAL_ARGS.has(next2)) {
      return `env(${next2})`;
    }
  }

  return null;
};

const inspectBlockReturns = (block: readonly ScannedToken[]): string | null => {
  for (let i = 0; i < block.length; i += 1) {
    const tok = defined(block[i]);

    if (
      tok.kind === SyntaxKind.Identifier &&
      tok.text === "process" &&
      block[i + 1]?.text === "," &&
      (block[i + 2]?.text === '"platform"' ||
        block[i + 2]?.text === "'platform'")
    ) {
      return 'process,"platform"';
    }

    if (tok.text === "return") {
      const signal = hasOsSignal(sliceToDelimiter(block, i + 1, false));

      if (signal !== null) {
        return signal;
      }
    }
  }

  return null;
};

const skipAngleBrackets = (tokens: readonly ScannedToken[], index: number) => {
  if (tokens[index]?.text !== "<") {
    return index;
  }

  let depth = 0;

  for (let i = index; i < tokens.length; i += 1) {
    const text = tokens[i]?.text;

    if (text === "<") {
      depth += 1;
    } else if (text === ">") {
      depth -= 1;

      if (depth === 0) {
        return i + 1;
      }
    }
  }

  return index;
};

// eslint-disable-next-line eslint/complexity -- distinguishes arrow, function expression, and method forms cleanly in one pass.
const inspectFunctionOrArrow = (
  tokens: readonly ScannedToken[],
  start: number
): string | null | undefined => {
  let cursor = start;

  if (tokens[cursor]?.text === "async") {
    cursor += 1;
  }

  if (tokens[cursor]?.text === "function") {
    cursor += 1;

    if (tokens[cursor]?.kind === SyntaxKind.Identifier) {
      cursor += 1;
    }

    cursor = skipAngleBrackets(tokens, cursor);

    if (tokens[cursor]?.text !== "(") {
      return undefined;
    }

    const closeParen = findMatchingClose(tokens, cursor);
    let bodyStart = closeParen + 1;

    if (tokens[bodyStart]?.text === ":") {
      let brace = bodyStart + 1;

      while (brace < tokens.length && tokens[brace]?.text !== "{") {
        brace += 1;
      }

      const retSignal = hasOsSignal(tokens.slice(bodyStart + 1, brace));

      if (retSignal !== null) {
        return retSignal;
      }

      bodyStart = brace;
    }

    if (tokens[bodyStart]?.text === "{") {
      const closeBrace = findMatchingClose(tokens, bodyStart);

      return inspectBlockReturns(tokens.slice(bodyStart + 1, closeBrace));
    }

    return null;
  }

  // Single-parameter arrow without parens: `x => expr`
  if (
    tokens[cursor]?.kind === SyntaxKind.Identifier &&
    tokens[cursor + 1]?.text === "=>"
  ) {
    const bodyStart = cursor + 2;

    if (tokens[bodyStart]?.text === "{") {
      const closeBrace = findMatchingClose(tokens, bodyStart);

      return inspectBlockReturns(tokens.slice(bodyStart + 1, closeBrace));
    }

    return hasOsSignal(sliceToDelimiter(tokens, bodyStart, true));
  }

  cursor = skipAngleBrackets(tokens, cursor);

  if (tokens[cursor]?.text !== "(") {
    return undefined;
  }

  const closeParen = findMatchingClose(tokens, cursor);
  let afterParams = closeParen + 1;
  let retSlice: readonly ScannedToken[] = [];

  if (tokens[afterParams]?.text === ":") {
    let arrowOrBrace = afterParams + 1;
    let depth = 0;

    while (arrowOrBrace < tokens.length) {
      const text = tokens[arrowOrBrace]?.text;

      if (text === "(" || text === "[" || text === "{") {
        depth += 1;
      } else if (text === ")" || text === "]" || text === "}") {
        depth -= 1;
      } else if (depth === 0 && (text === "=>" || text === ";")) {
        break;
      }

      if (
        depth === 1 &&
        text === "{" &&
        tokens[start]?.text !== "async" &&
        tokens[closeParen + 1]?.text === ":"
      ) {
        // Peek past the balanced block to distinguish a method body from an inline object return type.
        const probe = findMatchingClose(tokens, arrowOrBrace) + 1;

        if (tokens[probe]?.text !== "=>") {
          depth = 0;
          break;
        }
      }

      arrowOrBrace += 1;
    }

    retSlice = tokens.slice(afterParams + 1, arrowOrBrace);
    afterParams = arrowOrBrace;
  }

  const opener = tokens[afterParams]?.text;

  if (opener !== "=>" && opener !== "{") {
    return undefined;
  }

  const retSignal = hasOsSignal(retSlice);

  if (retSignal !== null) {
    return retSignal;
  }

  const bodyStart = opener === "=>" ? afterParams + 1 : afterParams;

  if (tokens[bodyStart]?.text === "{") {
    const closeBrace = findMatchingClose(tokens, bodyStart);

    return inspectBlockReturns(tokens.slice(bodyStart + 1, closeBrace));
  }

  return hasOsSignal(sliceToDelimiter(tokens, bodyStart, true));
};

const OPEN_BRACKETS = new Set(["(", "[", "{"]);
const CLOSE_BRACKETS = new Set([")", "]", "}"]);
const TYPE_MEMBER_PREFIXES = new Set(["{", ";", ",", "readonly"]);

const findObjectTypeMemberSlice = (
  typeSlice: readonly ScannedToken[],
  propKey: string
): readonly ScannedToken[] | null => {
  let depth = 0;

  for (let i = 1; i < typeSlice.length - 1; i += 1) {
    const text = typeSlice[i]?.text ?? "";

    if (OPEN_BRACKETS.has(text)) {
      depth += 1;
      continue;
    }

    if (CLOSE_BRACKETS.has(text)) {
      depth -= 1;
      continue;
    }

    if (depth !== 0 || text !== propKey) {
      continue;
    }

    const prev = typeSlice[i - 1]?.text ?? "";
    const next = typeSlice[i + 1]?.text ?? "";

    const isTypedMember =
      next === ":" || (next === "?" && typeSlice[i + 2]?.text === ":");

    if (TYPE_MEMBER_PREFIXES.has(prev) && isTypedMember) {
      const valStart = next === "?" ? i + 3 : i + 2;

      return sliceToDelimiter(typeSlice, valStart, true);
    }
  }

  return null;
};

const findObjectTypePropertySignal = (
  typeSlice: readonly ScannedToken[],
  propPath: readonly string[]
): string | null => {
  let currentSlice = typeSlice;

  for (let step = 0; step < propPath.length; step += 1) {
    const propKey = defined(propPath[step]);
    const valSlice = findObjectTypeMemberSlice(currentSlice, propKey);

    if (valSlice === null) {
      return null;
    }

    if (
      step === propPath.length - 1 ||
      valSlice[0]?.text !== "{" ||
      valSlice.at(-1)?.text !== "}"
    ) {
      return hasOsSignal(valSlice);
    }

    currentSlice = valSlice;
  }

  return null;
};

// eslint-disable-next-line eslint/complexity -- handles type annotations, for-of/for-in iterables, and initializers in one pass.
const inspectDeclaratorTail = (
  tokens: readonly ScannedToken[],
  start: number,
  propPath: readonly string[] | null
): string | null => {
  let cursor = start;

  if (tokens[cursor]?.text === ":") {
    let depth = 0;
    let end = cursor + 1;

    while (end < tokens.length) {
      const text = tokens[end]?.text;

      if (text === "(" || text === "[" || text === "{") {
        depth += 1;
      } else if (text === ")" || text === "]" || text === "}") {
        if (depth === 0) {
          break;
        }

        depth -= 1;
      } else if (
        depth === 0 &&
        (text === "=" ||
          text === ";" ||
          text === "," ||
          text === "of" ||
          text === "in")
      ) {
        break;
      }

      end += 1;
    }

    const typeSlice = tokens.slice(cursor + 1, end);

    const typeSignal =
      propPath !== null &&
      typeSlice[0]?.text === "{" &&
      typeSlice.at(-1)?.text === "}"
        ? findObjectTypePropertySignal(typeSlice, propPath)
        : hasOsSignal(typeSlice);

    if (typeSignal !== null) {
      return typeSignal;
    }

    cursor = end;
  }

  if (tokens[cursor]?.text === "of" || tokens[cursor]?.text === "in") {
    return hasOsSignal(sliceToDelimiter(tokens, cursor + 1, false));
  }

  if (tokens[cursor]?.text !== "=") {
    return null;
  }

  const fnResult = inspectFunctionOrArrow(tokens, cursor + 1);

  if (fnResult !== undefined) {
    return fnResult;
  }

  return hasOsSignal(sliceToDelimiter(tokens, cursor + 1, true));
};

const DESTRUCTURE_PREV_TOKENS = new Set(["{", "[", ",", ":", "..."]);

// eslint-disable-next-line eslint/complexity -- walks outward through nested destructuring brackets to locate the binding tail.
const findEnclosingDestructuringPattern = (
  tokens: readonly ScannedToken[],
  index: number
): { closeIndex: number; propPath: readonly string[] | null } | null => {
  const prev = tokens[index - 1]?.text ?? "";

  if (!DESTRUCTURE_PREV_TOKENS.has(prev)) {
    return null;
  }

  let depth = 0;
  let propPath: string[] | null = null;
  let seenContainer = false;
  let paramCloseIndex: number | null = null;

  for (let i = index - 1; i >= 0; i -= 1) {
    const text = tokens[i]?.text ?? "";

    if (text === ")" || text === "]" || text === "}") {
      depth += 1;
      continue;
    }

    if (text === "(") {
      if (depth === 0) {
        return paramCloseIndex === null
          ? null
          : { closeIndex: paramCloseIndex, propPath };
      }

      depth -= 1;
      continue;
    }

    if (text === "{" || text === "[") {
      if (depth > 0) {
        depth -= 1;
        continue;
      }

      if (!seenContainer) {
        seenContainer = true;

        if (text === "{") {
          const leafKey =
            prev === ":" && tokens[index - 2]?.kind === SyntaxKind.Identifier
              ? tokens[index - 2]?.text
              : tokens[index]?.text;

          if (leafKey !== undefined) {
            propPath = [leafKey];
          }
        }
      } else if (text === "[") {
        propPath = null;
      }

      const beforeOpen = tokens[i - 1]?.text ?? "";

      if (
        beforeOpen === "const" ||
        beforeOpen === "let" ||
        beforeOpen === "var"
      ) {
        return { closeIndex: findMatchingClose(tokens, i), propPath };
      }

      if (beforeOpen === "(" || beforeOpen === ",") {
        const closeIndex = findMatchingClose(tokens, i);
        const afterClose = tokens[closeIndex + 1]?.text;

        if (afterClose === ":" || afterClose === "=" || beforeOpen === "(") {
          return { closeIndex, propPath };
        }

        paramCloseIndex = closeIndex;
      }

      if (beforeOpen === ":" && propPath !== null) {
        const parentKey =
          tokens[i - 2]?.kind === SyntaxKind.Identifier
            ? tokens[i - 2]?.text
            : undefined;

        if (parentKey === undefined) {
          propPath = null;
        } else {
          propPath.unshift(parentKey);
        }
      }

      if (
        beforeOpen === "," ||
        beforeOpen === ":" ||
        beforeOpen === "[" ||
        beforeOpen === "{" ||
        beforeOpen === "..."
      ) {
        continue;
      }

      return null;
    }

    if (
      depth === 0 &&
      (text === ";" ||
        text === "=>" ||
        text === "return" ||
        text === "throw" ||
        text === "const" ||
        text === "let" ||
        text === "var")
    ) {
      return null;
    }
  }

  return null;
};

const inspectValueSlice = (
  tokens: readonly ScannedToken[],
  valueStart: number
): string | null => {
  const slice = sliceToDelimiter(tokens, valueStart, true);
  const fnResult = inspectFunctionOrArrow(slice, 0);

  return fnResult === undefined ? hasOsSignal(slice) : fnResult;
};

// eslint-disable-next-line eslint/complexity -- inspects variable, destructuring, function, parameter, and property binding shapes in one place.
const inspectOsBinding = (
  tokens: readonly ScannedToken[],
  index: number
): string | null => {
  const prev = tokens[index - 1]?.text ?? "";
  const next = tokens[index + 1]?.text ?? "";
  const next2 = tokens[index + 2]?.text ?? "";

  if (prev === "const" || prev === "let" || prev === "var") {
    return inspectDeclaratorTail(tokens, index + 1, null);
  }

  if (prev === "function") {
    const fnStart = skipAngleBrackets(tokens, index + 1);
    const fnResult = inspectFunctionOrArrow(tokens, fnStart);

    return fnResult ?? null;
  }

  if (MEMBER_BINDING_PREFIXES.has(prev)) {
    if (next === ":" || next === "=" || (next === "?" && next2 === ":")) {
      const valueStart = next === "?" ? index + 3 : index + 2;
      const signal = inspectValueSlice(tokens, valueStart);

      if (signal !== null) {
        return signal;
      }
    }

    if (
      (prev === "{" || prev === "," || prev === ";") &&
      (next === "(" || next === "<")
    ) {
      const fnResult = inspectFunctionOrArrow(tokens, index + 1);

      return fnResult ?? null;
    }
  }

  const destructured = findEnclosingDestructuringPattern(tokens, index);

  if (destructured !== null) {
    if (next === "=") {
      const signal = inspectValueSlice(tokens, index + 2);

      if (signal !== null) {
        return signal;
      }
    }

    return inspectDeclaratorTail(
      tokens,
      destructured.closeIndex + 1,
      destructured.propPath
    );
  }

  return null;
};

const osModuleAllowedRanges = (
  file: string,
  tokens: readonly ScannedToken[]
): readonly [number, number][] => {
  if (file !== "skills/dispatch/scripts/lib/platform.ts") {
    return [];
  }

  const ranges: [number, number][] = [];

  for (let i = 0; i < tokens.length; i += 1) {
    const tok = defined(tokens[i]);

    if (
      tok.text === "interface" &&
      tokens[i + 1]?.text === "Orchestrator" &&
      tokens[i + 2]?.text === "{"
    ) {
      ranges.push([i + 2, findMatchingClose(tokens, i + 2)]);
    } else if (
      tok.kind === SyntaxKind.Identifier &&
      tok.text === "orchestratorFor" &&
      tokens[i + 1]?.text === "="
    ) {
      let brace = i + 2;

      while (brace < tokens.length && tokens[brace]?.text !== "{") {
        brace += 1;
      }

      if (tokens[brace]?.text === "{") {
        ranges.push([brace, findMatchingClose(tokens, brace)]);
      }
    }
  }

  return ranges;
};

const lineOf = (text: string, offset: number) =>
  text.slice(0, offset).split("\n").length;

const OS_OWNED_MODULES = new Set([
  "skills/dispatch/scripts/lib/platform.ts",
  "skills/dispatch/scripts/lib/node-fs-ext.ts",
]);

// eslint-disable-next-line eslint/complexity -- three-part OS-vs-harness identifier audit stays cohesive in one pass.
const auditOsHarnessBoundary = (files: FileTable): string[] => {
  const violations: string[] = [];

  for (const { path: file, text } of files) {
    if (!file.endsWith(".ts")) {
      continue;
    }

    const tokens = scanTsTokens(text);

    const allowedBareRanges = OS_OWNED_MODULES.has(file)
      ? osModuleAllowedRanges(file, tokens)
      : [];

    for (let i = 0; i < tokens.length; i += 1) {
      const tok = defined(tokens[i]);

      if (tok.kind !== SyntaxKind.Identifier) {
        continue;
      }

      const prev = tokens[i - 1]?.text ?? "";
      const prev2 = tokens[i - 2]?.text ?? "";

      const isNodeBuiltin =
        prev === "." &&
        ((prev2 === "process" && tok.text === "platform") ||
          (prev2 === "NodeJS" && tok.text === "Platform"));

      if (isNodeBuiltin) {
        continue;
      }

      if (!/platform/iu.test(tok.text)) {
        continue;
      }

      const osSignal = inspectOsBinding(tokens, i);

      if (osSignal !== null) {
        violations.push(
          `${file}:${lineOf(text, tok.start)}: OS-bound platform identifier ${tok.text} (${osSignal})`
        );
      }

      if (tok.text === "platform") {
        if (
          OS_OWNED_MODULES.has(file) &&
          !allowedBareRanges.some(([from, to]) => i >= from && i <= to)
        ) {
          violations.push(
            `${file}:${lineOf(text, tok.start)}: bare platform identifier in OS-owned module`
          );
        }
      } else if (!ALLOWED_HARNESS_COMPOUNDS.has(tok.text)) {
        violations.push(
          `${file}:${lineOf(text, tok.start)}: unlisted compound platform identifier ${tok.text}`
        );
      }
    }
  }

  return violations;
};

test("OS and harness platform identifiers stay disambiguated", () => {
  const tsFiles = ["skills/dispatch/scripts", "scripts", "tests"].flatMap(
    (dir) =>
      scanOverlay(path.join(OVERLAY_ROOT, dir))
        .filter((entry) => entry.path.endsWith(".ts"))
        .map((entry) => ({ path: `${dir}/${entry.path}`, text: entry.text }))
  );

  assert.deepEqual(auditOsHarnessBoundary(tsFiles), []);
});

test("OS-vs-harness identifier audit rejects OS-bound platform bindings, unlisted compounds and OS-module bare platform", () => {
  const osBound = auditOsHarnessBoundary([
    {
      path: "tests/unit/example.test.ts",
      text: [
        "const platform = currentOs();",
        "const f = (platform: OsEnv, ok: OsId) => ok;",
        "interface Bad { platform?: NodeJS.Platform; }",
        "const g = ({ platform = process.platform } = {}) => platform;",
        'const p2 = { platform: env("win32", {}) };',
        'const p3 = Object.getOwnPropertyDescriptor(process, "platform");',
        'const platformDesc = Object.getOwnPropertyDescriptor(process, "platform");',
        'const makePlatform = () => ({ os: "linux", argvLimit: 100, pathExt: [], bubblewrap: false });',
        'const restorePlatform = () => { Object.defineProperty(process, "platform", p3); };',
        "for (const platform of [currentOs()]) { void platform; }",
        "for (const platform in currentOs()) { void platform; }",
        'for (const [id, platform] of [["claude", env("win32")]]) { void id; void platform; }',
        "const { platform } = currentOs();",
        "const { platform }: { platform: OsEnv } = deps;",
        "const { os: platform }: { os: OsEnv } = deps;",
        "const [platform] = [currentOs()];",
        "const h = (id: string, { platform }: { platform: OsEnv }) => [id, platform];",
        "const { os: platform = currentOs() } = deps;",
        "const [platform = currentOs()] = deps;",
        "const f2 = ({ os: platform = currentOs() }) => platform;",
        "const f3 = ([platform = currentOs()] = deps) => platform;",
        "for (const { os: platform = currentOs() } of items) { void platform; }",
        "const { nested: { platform } }: { nested: { platform: OsEnv } } = deps;",
      ].join("\n"),
    },
  ]);

  for (const expected of [
    "OS-bound platform identifier platform (currentOs)",
    "OS-bound platform identifier platform (OsEnv)",
    "OS-bound platform identifier platform (NodeJS.Platform)",
    "OS-bound platform identifier platform (process.platform)",
    'OS-bound platform identifier platform (env("win32"))',
    'OS-bound platform identifier platformDesc (process,"platform")',
    "OS-bound platform identifier makePlatform (argvLimit)",
    'OS-bound platform identifier restorePlatform (process,"platform")',
    ":10: OS-bound platform identifier platform (currentOs)",
    ":11: OS-bound platform identifier platform (currentOs)",
    ':12: OS-bound platform identifier platform (env("win32"))',
    ":13: OS-bound platform identifier platform (currentOs)",
    ":14: OS-bound platform identifier platform (OsEnv)",
    ":15: OS-bound platform identifier platform (OsEnv)",
    ":16: OS-bound platform identifier platform (currentOs)",
    ":17: OS-bound platform identifier platform (OsEnv)",
    ":18: OS-bound platform identifier platform (currentOs)",
    ":19: OS-bound platform identifier platform (currentOs)",
    ":20: OS-bound platform identifier platform (currentOs)",
    ":21: OS-bound platform identifier platform (currentOs)",
    ":22: OS-bound platform identifier platform (currentOs)",
    ":23: OS-bound platform identifier platform (OsEnv)",
  ]) {
    assert.ok(
      osBound.some((v) => v.includes(expected)),
      `missing violation "${expected}" in:\n${osBound.join("\n")}`
    );
  }

  const permitted = auditOsHarnessBoundary([
    {
      path: "skills/dispatch/scripts/platforms/example.ts",
      text: [
        "const env: OsEnv = currentOs();",
        'const os: OsId = "linux";',
        "const hostOs: NodeJS.Platform = process.platform;",
        'const row = { platform: "claude", osEnv: currentOs() };',
        "const { platform } = physical;",
        'const { platform = "claude" } = deps;',
        "const { nested: { platform, osEnv } }: { nested: { platform: PlatformId; osEnv: OsEnv } } = deps;",
        'for (const platform of ["claude", "codex"]) { void platform; }',
        "const keep = ({ platform, osEnv }: { platform: PlatformId; osEnv: OsEnv }) => [platform, osEnv];",
        "export const probePlatforms = () => { const osEnv = currentOs(); return [osEnv]; };",
      ].join("\n"),
    },
    {
      path: "skills/dispatch/scripts/lib/platform.ts",
      text: [
        "export interface Orchestrator { platform: PlatformId; }",
        "export const currentOs = () => process.platform;",
        "export const orchestratorFor = (host: PlatformId) => { return { platform: host }; };",
      ].join("\n"),
    },
  ]);

  assert.deepEqual(permitted, []);

  const part3 = auditOsHarnessBoundary([
    {
      path: "scripts/example.ts",
      text: "const customPlatformHelper = 1;",
    },
    {
      path: "skills/dispatch/scripts/lib/platform.ts",
      text: 'const toOs = (platform: string) => platform === "win32";',
    },
    {
      path: "skills/dispatch/scripts/lib/node-fs-ext.ts",
      text: 'export const renameRetrying = ({ platform = "win32" }) => platform;',
    },
  ]);

  assert.ok(
    part3.some((v) =>
      v.includes("unlisted compound platform identifier customPlatformHelper")
    ),
    part3.join("\n")
  );
  assert.ok(
    part3.some(
      (v) =>
        v.includes("lib/platform.ts") &&
        v.includes("bare platform identifier in OS-owned module")
    ),
    part3.join("\n")
  );
  assert.ok(
    part3.some(
      (v) =>
        v.includes("lib/node-fs-ext.ts") &&
        v.includes("bare platform identifier in OS-owned module")
    ),
    part3.join("\n")
  );
});

test("approval docs state the delegated child approval and key the tuple to plan-review targets", () => {
  const specStage = referenceDoc("spec-stage");
  const frame = referenceDoc("decision-frame");
  const configuration = referenceDoc("readme/configuration");
  const approval = section(referenceDoc("toolkit"), "approval");

  const specApproval = headingBody(specStage, "Approval");

  assert.match(specApproval, /approval\.data\.allIncrements: true/u);
  assert.match(specApproval, /`delegatedFrom`/u);
  assert.match(headingBody(frame, "User Gate Boundaries"), /`delegatedFrom`/u);
  assert.doesNotMatch(specStage, /user-quoted `note`/u);

  for (const [name, text, negation] of [
    ["spec-stage", specApproval, "unless"],
    ["decision-frame", headingBody(frame, "User Gate Boundaries"), "not `0`"],
  ] as const) {
    // The approval tuple is keyed to the level's `plan-review` targets: it applies unless they are `0`.
    assert.ok(lineWith(text, ["`plan-review`", negation, "`0`"]), name);
    assert.doesNotMatch(text, /At medium and above/u, name);
  }

  assert.ok(
    configuration.includes(
      '"phases": { "plan-review": { "targets": { "low": 0 } } }'
    ),
    "configuration states the low-skip migration"
  );

  assert.match(approval, /`delegatedFrom`/u);
  assert.match(approval, /user only with a nonblank quote/u);
  assert.doesNotMatch(approval, /At medium and above/u);
});

test("spec docs state the design-only approval, the level confirmation without plan review and the verify route", () => {
  const specStage = referenceDoc("spec-stage");
  const authoring = referenceDoc("spec-authoring");
  const frame = referenceDoc("decision-frame");

  // Design approval stands alone: increments are seeded from it, never from a plan's tuple.
  assert.ok(
    lineWith(headingBody(specStage, "Approval"), [
      "design-only approval",
      "before any increment session is seeded",
      "never inside a plan's tuple",
    ]),
    "design-only approval line"
  );
  assert.doesNotMatch(specStage, /first plan's tuple/u);

  // With no plan review the report is the only place to override the level.
  assert.ok(
    lineWith(headingBody(specStage, "Run level"), [
      "`plan-review` targets `0`",
      "no approval frame",
      "Decision Frame",
    ]),
    "level confirmation line"
  );

  // The stub heading is gone and nothing links it.
  assert.doesNotMatch(
    specStage,
    /## Resolve and author|\(#resolve-and-author\)/u
  );

  for (const file of markdown("skills")) {
    assert.doesNotMatch(read(file), /spec-stage\.md#resolve-and-author/u, file);
  }

  assert.ok(
    lineWith(authoring, [
      "`review` and `verify`",
      "no critique",
      "no authoring gate",
    ]),
    "verify beside review"
  );
  assert.ok(authoring.includes("](decision-frame.md#spec-confirmation)"));
  assert.ok(frame.includes("\n### Spec confirmation\n"), "link target exists");

  assert.ok(
    lineWith(section(frame, "Other triggers"), [
      "| Verify: `NEEDS_APPROVAL` batch",
      "`NEEDS_APPROVAL`",
      "three fix rounds",
    ]),
    "verify trigger row"
  );
});
