import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { LanguageVariant, SyntaxKind } from "typescript/unstable/ast";
import { createScanner } from "typescript/unstable/ast/scanner";

import { maintain, renderContractRegions } from "../../scripts/maintain.ts";
import { TOOL_ACTIONS } from "../../skills/dispatch/scripts/toolkit/cli.ts";
import {
  ACTION_CONTRACTS,
  SESSION_CONTRACTS,
  renderCallTable,
  stripGeneratedMarkers,
} from "../../skills/dispatch/scripts/toolkit/contracts.ts";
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

const guideStep = (guide: string, n: number) =>
  guide.split(new RegExp(`\\n${n}\\. `, "u"))[1]?.split(/\n\d+\. /u)[0] ?? "";

test("maintain detects contract block drift without writing", () => {
  const source = path.join(OVERLAY_ROOT, root);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "maintain-"));

  try {
    fs.cpSync(path.join(source, "references"), path.join(dir, "references"), {
      recursive: true,
    });
    fs.copyFileSync(path.join(source, "SKILL.md"), path.join(dir, "SKILL.md"));
    const toolkitFile = path.join(dir, "references/toolkit.md");

    const original = fs
      .readFileSync(toolkitFile, "utf-8")
      .replaceAll(/\r?\n/gu, "\r\n");

    const current = original.replace(
      "<!-- GENERATED: action:delegate-run -->`delegate run",
      "<!-- GENERATED: action:delegate-run -->`stale run"
    );

    const skillFile = path.join(dir, "SKILL.md");
    const skill = fs.readFileSync(skillFile, "utf-8");

    fs.writeFileSync(toolkitFile, current);
    fs.utimesSync(toolkitFile, new Date(0), new Date(0));
    const driftedMtime = fs.statSync(toolkitFile).mtimeMs;
    assert.deepEqual(maintain(dir, true), [
      "references/toolkit.md: ### delegate run: generated content differs",
    ]);
    assert.equal(fs.statSync(toolkitFile).mtimeMs, driftedMtime);
    assert.equal(fs.readFileSync(toolkitFile, "utf-8"), current);

    const brokenSkill = `${skill}\n[Missing](references/absent.md)\n`;
    fs.writeFileSync(skillFile, brokenSkill);

    for (const check of [true, false]) {
      const errors = maintain(dir, check);
      assert.ok(
        errors.includes("SKILL.md: undeclared link references/absent.md")
      );
      assert.ok(
        errors.includes("SKILL.md: missing link file references/absent.md")
      );
      assert.equal(fs.readFileSync(skillFile, "utf-8"), brokenSkill);
      assert.equal(fs.readFileSync(toolkitFile, "utf-8"), current);
    }

    fs.writeFileSync(skillFile, skill);
    assert.deepEqual(maintain(dir, false), []);
    assert.equal(fs.readFileSync(toolkitFile, "utf-8"), original);
    const past = new Date(0);
    fs.utimesSync(toolkitFile, past, past);
    const mtime = fs.statSync(toolkitFile).mtimeMs;
    assert.deepEqual(maintain(dir, false), []);
    assert.deepEqual(maintain(dir, true), []);
    assert.equal(fs.statSync(toolkitFile).mtimeMs, mtime);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("contract regeneration preserves surrounding prose and fails closed on misplaced or invalid delimiters", () => {
  const original = read(`${root}references/toolkit.md`).replaceAll(
    "\r\n",
    "\n"
  );

  assert.equal(
    stripGeneratedMarkers(
      "A\r\n\r\n<!-- GENERATED: call-table -->\r\n\r\n" +
        "before<!-- END GENERATED: call-table -->after\n<!-- authored -->\n<!-- GENERATED:keep -->"
    ),
    "A\r\n\r\n\r\nbeforeafter\n<!-- authored -->\n<!-- GENERATED:keep -->"
  );
  const opening = "<!-- GENERATED: action:delegate-run -->";
  const closing = "<!-- END GENERATED: action:delegate-run -->";

  const customized = original.replace(
    `${closing}. Use UTF-8`,
    `${closing} and keep this authored note. Use UTF-8`
  );

  const stale = customized
    .replace(`${opening}\`delegate run`, `${opening}\`old run`)
    .replace(
      "| Type | Heading | Arguments |",
      "| Type | Obsolete | Arguments |"
    );

  assert.deepEqual(renderContractRegions(stale), {
    text: customized,
    errors: [],
    drift: [
      "references/toolkit.md: ### call table: generated content differs",
      "references/toolkit.md: ### delegate run: generated content differs",
    ],
  });

  for (const [broken, error] of [
    [original.replace(opening, ""), /missing opening marker/u],
    [original.replace(closing, ""), /opening marker before closing marker/u],
    [original.replace(opening, opening + opening), /duplicate opening marker/u],
    [original.replace(closing, closing + closing), /unmatched closing marker/u],
    [
      `${original}\n<!-- GENERATED: extra -->\n<!-- END GENERATED: extra -->\n`,
      /unknown generated marker/u,
    ],
    [
      original.replace(`Arguments: ${opening}`, `${opening}Arguments: `),
      /wrong boundary/u,
    ],
    [
      original.replace(
        "<!-- GENERATED: session:init -->\n",
        "<!-- GENERATED: session:init -->"
      ),
      /wrong boundary/u,
    ],
  ] as const) {
    const result = renderContractRegions(broken);
    assert.equal(result.text, broken);
    assert.match(result.errors.join("\n"), error);
  }
});

// NOTE: archival ADRs 0001–0022 stay untouched per Spec REQ-7 / Non-goals; keep README.md, skills/**, and docs/decisions/0023+ link-checked.
const ARCHIVAL_ADR = /^docs\/decisions\/00(?:0\d|1\d|2[0-2])-/u;

test("markdown links resolve to files and headings and carry no machine-local paths", () => {
  for (const file of [
    "README.md",
    "AGENTS.md",
    ...markdown("skills"),
    ...markdown("docs").filter((doc) => !ARCHIVAL_ADR.test(doc)),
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
          heading
            .replace(/^#{1,6}\s+/u, "")
            .toLowerCase()
            .replaceAll(/[^\p{L}\p{N}\s_-]/gu, "")
            .replaceAll(/\s/gu, "-")
        );

        assert.ok(slugs.includes(decodeURIComponent(fragment)), label);
      }
    }
  }
});

test("SKILL.md or a verb guide routes to every reference", () => {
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
    (v) => v !== "glossary" && v !== "diagnostics"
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
  const quoted = new Set(["approval", "confirm", "waiver", "manual-complete"]);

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

    if (quoted.has(schema.kind)) {
      assert.match(body, /user only with a nonblank quote/u);
    }
  }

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
    "dispatch-deliver.lock",
    "10,000 ms",
    "Git 2.38",
    "sync-review:<merge>:<n>",
    "delivered-source",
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
  const procedure = implement.split("## Interruption recovery")[0] ?? "";

  for (const term of [
    "`sync-conflict`",
    "`sync-review-required`",
    "`recovery-blocked`",
    "`integration-dirty`",
  ]) {
    assert.ok(procedure.includes(term), term);
  }

  // The deliver contract's refusal skeleton is the text `worktree deliver` emits for a sync review.
  assert.match(
    section(referenceDoc("toolkit"), "worktree deliver"),
    /raised <n>; confirmed <n>; rejected/u
  );

  for (const reason of ["sync-conflict", "sync-review-pending"] as const) {
    assert.ok(
      guideStep(implement, 11).includes(`\`${RESUME_ROUTES[reason].action}`),
      reason
    );
  }
});

test("native-slot docs name the cliWave, --native-failed and repository-change tokens the toolkit emits", () => {
  const platforms = read(`${root}references/platforms.md`);

  for (const term of ['`cliWave: "pending"`', "--native-failed"]) {
    assert.ok(platforms.includes(term), term);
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
    "checkout-report.json",
  ]) {
    assert.ok(toolkit.includes(term), term);
  }
});

test("native slots and test cleanup docs name the prompt path, reason codes and review-fix flag", () => {
  assert.ok(
    read(`${root}references/platforms.md`).includes("`promptPath`"),
    "promptPath"
  );

  const toolkit = read(`${root}references/toolkit.md`);

  for (const term of [
    "test-cleanup-evidence-required",
    "test-cleanup-paths-unchanged",
    "test-cleanup-recorded",
    "test-cleanup-removed",
    "--review-fix",
    "reviewFix",
  ]) {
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
    qualityAnchors(
      implement.split("\n7. Apply [shared]")[1]?.split("\n8. Review")[0] ?? ""
    ),
    expectedQuality("cleanup")
  );
  assert.deepEqual(
    qualityAnchors(
      implement.split("\n8. Review")[1]?.split("\n9. When")[0] ?? ""
    ),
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

test("plan field notes document each plan lint code", () => {
  const fieldNotes = read(`${root}references/templates/plan-field-notes.md`);

  for (const code of [
    "glance-restates-task-map",
    "section-order",
    "task-behaviour",
    "plan-id-in-test-name",
    "criterion-red-test-path",
    "criterion-tests-path",
    "undeclared-test-path",
    "criterion-red-command",
    "red-downgraded",
    "overlap",
    "duplicate-change-path",
    "criterion-task-changes",
    "criterion-check-tests",
    "diagram-missing-summary",
  ]) {
    assert.ok(fieldNotes.includes(code), code);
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

  for (const slot of ["{{dispatchRules}}", "{{splitAt}}"]) {
    assert.ok(kept("phase: scope").includes(slot), slot);
  }

  assert.ok(explorer.includes("{{quality}}"));

  // Every map render keeps the lead's lint run.
  assert.ok(
    kept("phase: scope").includes(
      "lint run {{outputPath}} --session {{session}}"
    )
  );
});

const listOverlayFiles = (dir: string): string[] => {
  const full = path.join(OVERLAY_ROOT, dir);

  if (!fs.existsSync(full)) {
    return [];
  }

  return fs.readdirSync(full, { withFileTypes: true }).flatMap((entry) => {
    const rel = path.join(dir, entry.name);

    if (entry.isDirectory()) {
      if (
        entry.name === "node_modules" ||
        entry.name === ".git" ||
        entry.name === ".scratch"
      ) {
        return [];
      }

      return listOverlayFiles(rel);
    }

    return [rel];
  });
};

test("role table names the capability tier of each role", () => {
  const skill = read(`${root}SKILL.md`);

  const roleRows = skill
    .split("\n")
    .filter((line) => line.startsWith("| "))
    .map((line) =>
      line
        .split("|")
        .map((cell) => cell.trim())
        .filter(Boolean)
    );

  const roleRow = (prefix: string) =>
    roleRows.find(([cell]) => defined(cell).startsWith(prefix));

  for (const [role, tier] of [
    ["Child orchestrator", "Inherited"],
    ["Explorer", "Utility"],
    ["Utility worker", "Utility"],
    ["Writer", "Coding"],
    ["Reviewer / voice", "Reasoning"],
  ] as const) {
    const row = roleRow(role);
    assert.ok(row, `missing role row: ${role}`);
    assert.equal(row[1], tier, `${role} tier`);
  }
});

test("implement guide bounds active task writers by doctor run writeConcurrency", () => {
  const implement = read(`${root}references/verbs/implement.md`);
  assert.ok(implement.includes("`writeConcurrency`"));
  assert.match(
    section(read(`${root}references/toolkit.md`), "doctor run"),
    /writeConcurrency/u
  );
});

test("implement and verify guides keep the check-run calls and the approval gate", () => {
  const implementGuide = read(`${root}references/verbs/implement.md`);

  for (const term of [
    "check run --task",
    "check run --affected",
    "verification-recheck",
  ]) {
    assert.ok(implementGuide.includes(term), term);
  }

  const verifyGuide = read(`${root}references/verbs/verify.md`);

  for (const term of [
    "status show",
    "check run",
    "NEEDS_APPROVAL",
    "approval quote",
    "declined check",
    "not proved",
    "verification:<cycle>:V<n>",
    "testEdits",
  ]) {
    assert.ok(verifyGuide.includes(term), term);
  }

  const verifyManual = read(`${root}references/readme/verify.md`);
  assert.match(verifyManual, /verification\/<cycle>\/report\.txt/u);
  assert.match(verifyManual, /verification\/<cycle>\/lane-<n>\/report\.txt/u);
  assert.doesNotMatch(verifyManual, /verification\/report\.txt/u);
});

test("verification record guidance names the claims path, record fields, grades and states", () => {
  const verify = read(`${root}references/verbs/verify.md`);

  const step = (n: number) =>
    verify.split(new RegExp(`\\n${n}\\. `, "u"))[1]?.split(/\n\d\. /u)[0] ?? "";

  assert.match(step(5), /<session>\/verification\/<n>\/claims\.json/u);

  for (const term of ["`claims`", "`corrections`", "`target`", "`other`"]) {
    assert.ok(step(6).includes(term), term);
  }

  const brief = section(read(`${root}references/toolkit.md`), "brief verifier");

  assert.match(brief, /session-relative `\.state\/evidence`/u);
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
  const verify = read(`${root}references/verbs/verify.md`);
  const verifier = read(`${root}references/templates/verifier-brief.md`);

  const increment = read(
    `${root}references/templates/increment-orchestrator-brief.md`
  );

  // The re-check opens with a `verification-recheck` record that needs no report file.
  assert.match(
    guideStep(implement, 9),
    /`integrate` `verification-recheck`[^.]*`cycle`[^.]*`head`[^.]*`reason`/u
  );

  // The code review starts on the one target `review run` resolves first.
  assert.match(
    guideStep(implement, 7),
    /`review run integration --kind code`/u
  );

  // One claims file per verification record keeps a continuation's rows out of the first record.
  assert.ok(guideStep(verify, 5).includes("`A<cycle>.<k>`"));

  // Row `source` is an array of citations; a `tested` row also needs written `evidence`.
  assert.match(verifier, /"source":\["<path>:<n>-<m>"\]/u);
  assert.ok(verifier.includes("A{{cycle}}.<k>"));
  assert.ok(verifier.includes("`added`"));

  // A child requests a user record; it never writes one.
  assert.ok(increment.includes("`manual-complete`"));
  assert.ok(increment.includes("`gate-request`"));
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

test("verify guide names the assignment file, row IDs, concern keys and warnings the toolkit emits", () => {
  const verify = read(`${root}references/verbs/verify.md`);

  const step = (n: number) =>
    verify.split(new RegExp(`\\n${n}\\. `, "u"))[1]?.split(/\n\d\. /u)[0] ?? "";

  const step3 = step(3);
  assert.match(step3, /<session>\/verification\/<n>\/assignment\.json/u);

  for (const term of [
    "`id`, `req`, `claim`",
    "`uncovered`",
    "`reason`",
    "`assignmentPath`",
    "`A<cycle>.<k>`",
    "`specPath`",
    "assignment REQ coverage not checked",
  ]) {
    assert.ok(step3.includes(term), `step 3: ${term}`);
  }

  const step5 = step(5);

  for (const term of ["`concerns: <n>`", "`added: true`"]) {
    assert.ok(step5.includes(term), `step 5: ${term}`);
  }

  const step6 = step(6);

  for (const term of [
    "`spec`",
    "`concern:<cycle>:C<n>`",
    "`ruling:concern:<cycle>:C<n>`",
  ]) {
    assert.ok(step6.includes(term), `step 6: ${term}`);
  }

  // The integrate record contract assembles the gap rows and warns with their IDs.
  const integrate = section(read(`${root}references/toolkit.md`), "integrate");
  assert.ok(
    integrate.includes(
      // NOTE: parity: the integrate section documents the warning text toolkit/ledger.ts emits for assembled gap rows.
      "`assembled not proved rows <ids>; stored in the record`"
    )
  );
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
            .map(({ phase }) => `${schema.kind} (${phase})`)
            // NOTE: gate: the call table lists only the phases an agent appends with `ledger append`.
            .filter((heading) =>
              [
                "integrate (verification)",
                "integrate (verification-recheck)",
                "increment (launched)",
                "increment (completed)",
                "increment (blocked)",
              ].includes(heading)
            )
            .map((heading) => ["record", heading])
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
    ["brief explorer", /<values\.json\|->.*--json <json>/u],
    ["brief orchestrator", /--increment <id> --parent-model-effort <text>/u],
    [
      "brief test-cleanup",
      /<values\.json\|->.*--json <json>.*--base <ref> --integration-path <path>/u,
    ],
    ["brief verifier", /<values\.json\|->.*--json <json>/u],
    ["lint run", /--edit <fields\.json\|->.*--json <json>/u],
    [
      "worktree commit",
      /--review-fix <json-file\|->.*--review-fix-json <json>.*--test-cleanup <json-file\|->.*--test-cleanup-json <json>/u,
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

test("toolkit review run documents the stored packet field", () => {
  assert.ok(referenceDoc("toolkit").includes("`packet`"));
});

test("verifier lanes guide names the verdict tokens", () => {
  const lanes = read(`${root}references/verifier-lanes.md`);

  for (const phrase of [/`unknown`/u, /`not proved`/u, /`NEEDS_APPROVAL`/u]) {
    assert.match(lanes, phrase);
  }
});

test("retired tier config keys are absent from active skill docs, production scripts and config.sample.jsonc", () => {
  // NOTE: the retired keys were replaced by utility, coding and reasoning; a leftover mention would point users at config keys the loader rejects.
  const retiredKeys = [
    "utility-subagents",
    "write-subagents",
    "read-delegates",
    "explore-subagents",
  ] as const;

  const skipped = new Set(
    ["skills/dispatch/config.local.jsonc", "skills/dispatch/config.jsonc"].map(
      (p) => path.normalize(p)
    )
  );

  const filesToCheck = [...listOverlayFiles("skills/dispatch"), "README.md"];
  const violations: string[] = [];

  for (const rel of filesToCheck) {
    if (skipped.has(path.normalize(rel))) {
      continue;
    }

    const full = path.join(OVERLAY_ROOT, rel);

    try {
      const content = fs.readFileSync(full, "utf-8");

      for (const key of retiredKeys) {
        if (content.includes(key)) {
          violations.push(
            `${path.normalize(rel).replaceAll("\\", "/")}: ${key}`
          );
        }
      }
    } catch {
      // Unreadable entries cannot name a retired key.
    }
  }

  assert.deepEqual(
    violations,
    [],
    `files unexpectedly referencing retired config keys: ${violations.join(", ")}`
  );
});

test("shipped SKILL.md and reference markdown name no retired verify spellings", () => {
  // NOTE: the retired spellings name an action and fields the toolkit no longer accepts; a leftover would route an agent to a refused call.
  const files: string[] = [
    path.join(OVERLAY_ROOT, "skills", "dispatch", "SKILL.md"),
  ];

  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);

      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.name.endsWith(".md")) {
        files.push(full);
      }
    }
  };

  walk(path.join(OVERLAY_ROOT, "skills", "dispatch", "references"));
  const retired = /\bverify run\b|\bVerify:|Evidence:\s*verify\b/u;
  const hits: string[] = [];

  for (const file of files) {
    const content = fs.readFileSync(file, "utf-8");

    if (retired.test(content)) {
      hits.push(path.relative(OVERLAY_ROOT, file).replaceAll("\\", "/"));
    }
  }

  assert.deepEqual(
    hits,
    [],
    `retired verify spellings in shipped markdown: ${hits.join(", ")}`
  );
});

test("verification guide and manual name the report render call and artifacts", () => {
  const verify = read(`${root}references/verbs/verify.md`);

  assert.ok(guideStep(verify, 6).includes("`report render`"));

  const manual = read(`${root}references/readme/verify.md`);

  for (const term of ["`verification-summary.md`", "`report.txt`"]) {
    assert.ok(manual.includes(term), term);
  }
});

test("verifier report paths never name report.md", () => {
  const stale = /(?:verification|lane-<n>|lane-\d+)\/report\.md|`report\.md`/u;

  const offenders = markdown(`${root}references`).filter((file) =>
    stale.test(read(file))
  );

  assert.deepEqual(offenders, []);
});

test("review fix procedure names its calls and the fix-review-lite brief keeps its input slots", () => {
  const rules = referenceDoc("review-rules");

  for (const call of [
    "`lint run --edit --fix-review-lite`",
    "`review run --note`",
  ]) {
    assert.ok(rules.includes(call), call);
  }

  const brief = templateDoc("fix-review-lite-brief");

  for (const slot of [
    "{{questions}}",
    "{{diffPath}}",
    "{{artifact}}",
    "{{spec}}",
    "{{citations}}",
    "{{unresolved}}",
  ]) {
    assert.ok(brief.includes(slot), slot);
  }
});

test("readme flows draw the spec confirm gate", () => {
  for (const flow of ["plan", "design", "implement"]) {
    const text = read(`${root}references/readme/${flow}.md`);
    assert.match(text, /SpecGate\{"Confirm spec before/u, flow);
  }
});

test("production scripts name subagentModels only inside normalizeNative", () => {
  const scriptsDir = path.join(OVERLAY_ROOT, root, "scripts");

  const tsFiles = fs
    .readdirSync(scriptsDir, { recursive: true })
    .map((entry) => String(entry).replaceAll("\\", "/"))
    .filter((file) => file.endsWith(".ts") && !file.endsWith(".test.ts"));

  for (const file of tsFiles) {
    const content = fs.readFileSync(path.join(scriptsDir, file), "utf-8");

    if (file === "toolkit/fanout/state.ts") {
      const stripped = content.replace(
        /(?:function normalizeNative\b|const normalizeNative\s*=)[\s\S]*?\n\};?/u,
        ""
      );

      assert.doesNotMatch(
        stripped,
        /subagentModels/u,
        "fanout/state.ts names subagentModels only inside normalizeNative"
      );
      assert.match(
        content,
        /(?:function normalizeNative\b|const normalizeNative\s*=)[\s\S]*?subagentModels/u,
        "fanout/state.ts keeps subagentModels in normalizeNative"
      );
    } else {
      assert.doesNotMatch(
        content,
        /subagentModels/u,
        `${file} omits subagentModels`
      );
    }
  }
});

test("production scripts name the legacy subagentModels key only inside normalizeNative", () => {
  const scriptsDir = path.join(OVERLAY_ROOT, root, "scripts");

  const tsFiles = fs
    .readdirSync(scriptsDir, { recursive: true })
    .map((entry) => String(entry).replaceAll("\\", "/"))
    .filter((file) => file.endsWith(".ts") && !file.endsWith(".test.ts"));

  for (const file of tsFiles) {
    const content = fs.readFileSync(path.join(scriptsDir, file), "utf-8");

    if (file === "toolkit/fanout/state.ts") {
      const stripped = content.replace(
        /(?:function normalizeNative\b|const normalizeNative\s*=)[\s\S]*?\n\};?/u,
        ""
      );

      assert.doesNotMatch(
        stripped,
        /subagentModels/u,
        "fanout/state.ts names subagentModels only inside normalizeNative"
      );
      assert.match(
        content,
        /(?:function normalizeNative\b|const normalizeNative\s*=)[\s\S]*?subagentModels/u,
        "fanout/state.ts keeps subagentModels in normalizeNative"
      );
    } else {
      assert.doesNotMatch(
        content,
        /subagentModels/u,
        `${file} omits subagentModels`
      );
    }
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

  for (const term of ["`cycle`", "`checkoutPath`"]) {
    assert.ok(guideStep(verify, 3).includes(term), term);
  }

  assert.ok(guideStep(implement, 9).includes("`<cycle>`"));
  assert.ok(brief.includes("`cycle`"));

  for (const term of [
    "verification-brief",
    "briefs",
    "no verifier launched",
    "start not recorded",
    "is not the next cycle",
    "has no verification record",
  ]) {
    assert.ok(integrate.includes(term), term);
  }
});

test("implement test-cleanup step names the brief, its skipped result and the single commit call that records zero counts", () => {
  const step7 = guideStep(referenceDoc("verbs/implement"), 7);

  assert.notEqual(step7, "", "implement step 7 exists");
  assert.match(step7, /`brief test-cleanup`/u);
  assert.match(step7, /skipped: true/u);
  assert.match(step7, /worktree commit/u);
  assert.match(step7, /--test-cleanup-json/u);

  // The retired zero-count ledger call and its `{head,report}` checkpoint stay gone.
  assert.doesNotMatch(step7, /--cleanup zero/u);
  assert.doesNotMatch(step7, /\{head,report\}/u);
});

test("implement test-cleanup step routes helper removals by what the removal edits", () => {
  const step7 = guideStep(referenceDoc("verbs/implement"), 7);

  // Whole-file test deletions checkpoint outside the late-fix window.
  assert.match(
    step7,
    /whole test files?[^.]*`worktree commit --helper-cleanup`/u
  );

  // Any other helper removal is a fix commit that a late-fix rule addresses.
  assert.match(step7, /plain `worktree commit`[^.]*`covers`/u);
  assert.match(step7, /`late-fix:<commit>` `unaffected`/u);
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

  for (const [file, text] of [
    ["toolkit.md", toolkit],
    ["readme/verify.md", readmeVerify],
  ] as const) {
    assert.doesNotMatch(text, /No gate reads `covers`/u, file);
    assert.doesNotMatch(
      text,
      /`late-fix:<commit>`[^\n]*no gate reads it/u,
      file
    );
    assert.doesNotMatch(text, /changes no route/u, file);
    assert.doesNotMatch(
      text,
      /Delivery is not refused for an unaddressed fix/u,
      file
    );
  }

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

test("no reference, manual or ADR keeps the retired re-check, shared report or evidence wording", () => {
  const files = [
    ...markdown("skills"),
    "docs/decisions/0018-verification-stage-order-and-naming.md",
    "docs/decisions/0024-software-factory-contracts.md",
  ];

  for (const file of files) {
    const text = read(file);

    assert.doesNotMatch(text, /<cycle>:V0|<h>:V0|:V0 record/u, file);
    assert.doesNotMatch(text, /verification\/report\.txt/u, file);
  }
});

test("session init stdout and SKILL.md resume wording name sessionIdSource", () => {
  const init = section(referenceDoc("toolkit"), "session init");

  assert.match(
    init,
    /reused:<boolean>, sessionIdSource, hostRules, instructions, doctor\}/u
  );
  assert.match(init, /`generated`[^.]*warn/u);

  const skill = read(`${root}SKILL.md`);

  assert.match(skill, /sessionIdSource/u);
});

/** The backticked spans of the sentence that opens with `lead:` and ends at the next full stop followed by a space. */
const indexSpans = (skill: string, lead: string) => {
  const start = skill.indexOf(`${lead}: `);
  const sentence = skill.slice(start, skill.indexOf(". ", start));

  return [...sentence.matchAll(/`(?<span>[^`]+)`/gu)].map((match) =>
    defined(match.groups?.["span"])
  );
};

test("SKILL.md action index names every contract action and session action", () => {
  const skill = read(`${root}SKILL.md`);

  // `tool a|b` stands for `tool a` and `tool b`.
  const named = indexSpans(skill, "Actions").flatMap((span) => {
    const space = span.indexOf(" ");

    return span
      .slice(space + 1)
      .split("|")
      .map((verb) => `${span.slice(0, space)} ${verb}`);
  });

  assert.deepEqual(
    named.toSorted(byDefaultOrder),
    [
      ...Object.keys(ACTION_CONTRACTS),
      ...Object.keys(SESSION_CONTRACTS).map((action) => `session ${action}`),
    ].toSorted(byDefaultOrder)
  );
});

test("SKILL.md action index names every non-phased record kind and each agent-appended phase", () => {
  const skill = read(`${root}SKILL.md`);

  const expected = renderCallTable()
    .split("\n")
    .flatMap((line) => {
      const cell = /^\| record \| (?<name>[^|]+?) \|/u.exec(line)?.groups?.[
        "name"
      ];

      return cell === undefined ? [] : cell.replace(")", "").split(" (");
    });

  assert.ok(expected.includes("verification-recheck"));
  assert.deepEqual(
    [...new Set(indexSpans(skill, "Records"))].toSorted(byDefaultOrder),
    [...new Set(expected)].toSorted(byDefaultOrder)
  );
  assert.ok(!skill.includes("`writer`"), "tool-only writer phases stay out");
});

test("SKILL.md action index keeps help on demand and after a refusal and never requires the call table", () => {
  const skill = read(`${root}SKILL.md`);

  assert.match(skill, /`help <action\|kind>`[^.]*uncertain/u);
  // NOTE: gate: SKILL.md must keep help on refusal once the call-table read is gone.
  assert.match(skill, /after each `ok:false` result with a `help` field/u);
  assert.match(skill, /`help call table` lists all/u);
  assert.doesNotMatch(skill, /help call table` once per run/u);
});

test("SKILL.md resume wording keeps the ask-which-first and explicit-selection-wins rules and names hostRules", () => {
  const skill = read(`${root}SKILL.md`);

  assert.match(
    skill,
    // NOTE: gate: SKILL.md keeps the resume rules that every run needs before any session command.
    /several retained sessions without selecting one, ask which first/u
  );
  assert.match(
    skill,
    // NOTE: gate: SKILL.md keeps the resume rules that every run needs before any session command.
    /an explicit selection wins over a remembered directory/u
  );
  assert.match(skill, /`sessionIdSource` decides reuse/u);
  assert.match(skill, /follow its `hostRules`/u);
  assert.doesNotMatch(skill, /read the host brief/u);

  const sessions = headingBody(referenceDoc("toolkit"), "Session commands");

  // The moved detail: ambiguous-init candidates, remembered directories and a bound plan.
  assert.match(sessions, /name a directory the list omits/u);
  assert.match(sessions, /bound plan alone cannot identify a session/iu);
});

test("child orchestrator model targeting is stated once per host file", () => {
  const agy = read(`${root}references/hosts/agy.md`);

  assert.match(agy, /map only `Model`/u);
  assert.doesNotMatch(agy, /at its effort/u);

  for (const [file, pattern] of [
    ["platforms.md", /host file/u],
    ["readme/concepts.md", /host/u],
  ] as const) {
    const text = read(`${root}references/${file}`);

    assert.doesNotMatch(text, /inherits? the parent's model and effort/u, file);
    assert.match(text, pattern, file);
  }

  assert.doesNotMatch(
    read(`${root}references/glossary.md`),
    /inheriting its model and effort/u
  );
});

test("check run documents the reuse evidence files and fields", () => {
  const checkRun = section(referenceDoc("toolkit"), "check run");

  for (const term of [
    "`--reuse`",
    "`commands[]` in `.state/evidence/<hex>.json`",
    ".state/evidence/commands/index/<cacheHex>.json",
    ".state/evidence/commands/<execId>.json",
    "`createdAt`, `command`, `tree`",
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
  const skill = read(`${root}SKILL.md`);
  const invocation = skill.split("## Invocation\n")[1]?.split("\n## ")[0] ?? "";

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
  assert.ok(templateDoc("quality-bar").includes("Run no Git write commands"));
});

test("lint run and review run name the broken-citation refusal", () => {
  const toolkit = referenceDoc("toolkit");

  assert.ok(section(toolkit, "lint run").includes("`broken-citation`"));
  assert.ok(section(toolkit, "review run").includes("`broken-citation`"));
});

test("dispatch-rules template keeps the two-writers worktree rule", () => {
  assert.ok(
    headingBody(templateDoc("dispatch-rules"), "Two writers").includes(
      // NOTE: gate: two writers never share a worktree; implement links this section's anchor.
      "Two writers never share a worktree"
    )
  );
});

test("retired native-launch delegation artifacts and wording stay absent across owned docs and code", () => {
  for (const retired of [
    "skills/dispatch/references/templates/delegation.md",
    "skills/dispatch/scripts/toolkit/delegation.ts",
  ]) {
    assert.equal(
      fs.existsSync(path.join(OVERLAY_ROOT, retired)),
      false,
      `retired path ${retired} must not exist`
    );
  }

  assert.ok(
    templateDoc("review-prompt").startsWith("# Review prompt (shared frame)")
  );
  const planTemplate = templateDoc("plan");
  assert.ok(planTemplate.includes("Reviewers read the plan file"));
  assert.doesNotMatch(planTemplate, /External delegates/u);

  const cleanPaths = [
    `${root}SKILL.md`,
    `${root}references/toolkit.md`,
    `${root}references/platforms.md`,
    `${root}references/grounding.md`,
    `${root}references/verbs/implement.md`,
    `${root}references/readme/concepts.md`,
    ...markdown(`${root}references/templates`),
    ".agents/skills/optimise-tests/SKILL.md",
    `${root}scripts/toolkit/dispatch-rules.ts`,
    `${root}scripts/toolkit/brief.ts`,
    `${root}scripts/dispatch.ts`,
    "tests/unit/toolkit/helpers/session.ts",
    "tests/unit/toolkit/dispatch-rules.test.ts",
    "tests/integration/path-bytes.test.ts",
    "tests/integration/domain-templates.test.ts",
  ];

  for (const relPath of cleanPaths) {
    assert.doesNotMatch(
      read(relPath),
      /delegation/iu,
      `${relPath} must not contain delegation`
    );
  }
});

test("verifier brief classifies approval-needing proof calls", () => {
  const proof = headingBody(templateDoc("verifier-brief"), "Proof standards");

  for (const term of [
    "persistent or shared state",
    "external messages",
    "paid calls",
    "non-local actions",
  ]) {
    assert.ok(proof.includes(term), term);
  }
});

test("implement landing step names the land calls and the step reads table names help worktree land", () => {
  const implement = referenceDoc("verbs/implement");
  const step = guideStep(implement, 5);

  assert.match(step, /`worktree land T1,T2`/u);
  assert.match(step, /`--no-check`/u);
  assert.match(step, /`worktree continue`/u);
  assert.match(step, /`check run --task <task>`/u);
  assert.ok(
    headingBody(implement, "Step reads").includes("`help worktree land`")
  );
});

test("every resume route except the terminal ones has an action, the recovery section and the design route table explain each single-word action and their reasons are known and listed once", () => {
  const implement = referenceDoc("verbs/implement").replaceAll("\r\n", "\n");
  const recovery = headingBody(implement, "Interruption recovery");
  assert.ok(recovery.length > 0, "implement.md has Interruption recovery");

  const rows = recovery
    .split("\n")
    .filter(
      (line) => line.startsWith("| ") && !/^\|(?:\s*:?-+:?\s*\|)+$/u.test(line)
    )
    .slice(1)
    .map((line) =>
      [...defined(line.split("|")[1]).matchAll(/`(?<reason>[^`]+)`/gu)].map(
        (match) => defined(match.groups?.["reason"])
      )
    );

  assert.ok(rows.length > 0, "recovery table has data rows");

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

  const listed = rows.flat();

  const designReasons = designRows.map((cells) =>
    defined(cells[1]).replaceAll("`", "")
  );

  for (const reason of designReasons) {
    if (!Object.hasOwn(RESUME_ROUTES, reason)) {
      errors.push(`unknown design route reason: ${reason}`);
    }

    if (designReasons.filter((entry) => entry === reason).length !== 1) {
      errors.push(`${reason}: listed in more than one design route row`);
    }
  }

  for (const reason of new Set(listed)) {
    if (!Object.hasOwn(RESUME_ROUTES, reason)) {
      errors.push(`unknown recovery-table reason: ${reason}`);
    }

    if (listed.filter((entry) => entry === reason).length !== 1) {
      errors.push(`${reason}: listed in more than one recovery row`);
    }
  }

  // The status `round` paragraph cites this row as the legacy arguments procedure.
  assert.ok(listed.includes("arguments-unavailable"));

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
  const platforms = referenceDoc("platforms");

  for (const term of [
    "60 s",
    "180 s",
    "120 s",
    "`--standalone`",
    "`OPENCODE_CONFIG_CONTENT`",
    "`taskkill`",
  ]) {
    assert.ok(platforms.includes(term), term);
  }

  assert.doesNotMatch(
    platforms,
    /\bproviders?\b|\bCLI delegates?\b/iu,
    "platforms.md keeps platform/platform delegate wording without harness provider or CLI delegate prose"
  );

  assert.ok(
    section(referenceDoc("toolkit"), "review run").includes(
      "`requests.length > 0`"
    )
  );
});

test("decision frame keeps the deviation and replace-only gate terms", () => {
  const gates =
    referenceDoc("decision-frame")
      .split("## User Gate Boundaries\n")[1]
      ?.split("\n## ")[0] ?? "";

  assert.match(gates, /`deviation:REQ-<n>`/u);
  assert.match(gates, /replace-only/u);
});

test("plan docs name the inspection ruling and the implement guide names the inspection-pending reason", () => {
  assert.ok(templateDoc("plan").includes("`inspection:SC<n>`"));
  assert.ok(referenceDoc("verbs/implement").includes("`inspection-pending`"));
});

test("plan triggers: trigger guidance writes no user stop outside the user-gate classes", () => {
  for (const [name, doc] of [
    ["plan template", templateDoc("plan")],
    ["plan field notes", templateDoc("plan-field-notes")],
  ] as const) {
    const lines = doc.replaceAll("\r\n", "\n").split("\n");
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

const RETIRED_OS_IDENTIFIERS = new Set([
  "PlatformEnv",
  "PlatformInput",
  "platformFacts",
  "currentPlatform",
  "osPlatformOf",
  "osPlatform",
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
  "isPlatformKey",
  "measuredPlatforms",
  "mergePlatforms",
  "modelPlatform",
  "nativeFirstPlatforms",
  "normalizePlatform",
  "PLATFORM_ALIASES",
  "PlatformAliases",
  "PlatformId",
  "PlatformKey",
  "platformName",
  "PlatformProbeResult",
  "PlatformRow",
  "platformRows",
  "platforms",
  "PLATFORMS",
  "platformSessionId",
  "PlatformSpec",
  "PlatformUsageContext",
  "probePlatform",
  "probePlatforms",
  "SANDBOX_PLATFORMS",
  "SINGLE_PLATFORM_MODEL",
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

      if (RETIRED_OS_IDENTIFIERS.has(tok.text)) {
        violations.push(
          `${file}:${lineOf(text, tok.start)}: retired OS identifier ${tok.text}`
        );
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

test("OS and harness platform identifiers stay disambiguated and retired providers paths stay absent", () => {
  const tsFiles = ["skills/dispatch/scripts", "scripts", "tests"].flatMap(
    (dir) =>
      scanOverlay(path.join(OVERLAY_ROOT, dir))
        .filter((entry) => entry.path.endsWith(".ts"))
        .map((entry) => ({ path: `${dir}/${entry.path}`, text: entry.text }))
  );

  assert.deepEqual(auditOsHarnessBoundary(tsFiles), []);

  for (const retiredPath of [
    "skills/dispatch/scripts/providers",
    "tests/unit/providers",
    "skills/dispatch/references/providers.md",
  ]) {
    assert.equal(
      fs.existsSync(path.join(OVERLAY_ROOT, retiredPath)),
      false,
      `retired path stays absent: ${retiredPath}`
    );
  }
});

test("OS-vs-harness identifier audit rejects retired OS names, OS-bound platform bindings, unlisted compounds and OS-module bare platform", () => {
  const retired = auditOsHarnessBoundary([
    {
      path: "skills/dispatch/scripts/lib/example.ts",
      text: [
        "// Historical note mentioning PlatformEnv and currentPlatform is ignored.",
        'const doc = "PlatformInput platformFacts osPlatformOf osPlatform";',
        "const env: PlatformEnv = currentPlatform();",
      ].join("\n"),
    },
  ]);

  assert.equal(retired.length, 2, retired.join("\n"));
  assert.ok(
    retired.some((v) => v.includes("retired OS identifier PlatformEnv"))
  );
  assert.ok(
    retired.some((v) => v.includes("retired OS identifier currentPlatform"))
  );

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
        "export interface Orchestrator { platform: PlatformKey; }",
        "export const currentOs = () => process.platform;",
        "export const orchestratorFor = (host: PlatformKey) => { return { platform: host }; };",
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
