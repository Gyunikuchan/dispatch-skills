import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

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
import { OVERLAY_ROOT } from "./scan.ts";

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
  "providers",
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

test("markdown links resolve to files and headings and carry no machine-local paths", () => {
  for (const file of [
    "README.md",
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
  const providers = read(`${root}references/providers.md`);

  for (const term of ['`cliWave: "pending"`', "--native-failed"]) {
    assert.ok(providers.includes(term), term);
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
    read(`${root}references/providers.md`).includes("`promptPath`"),
    "promptPath"
  );

  const toolkit = read(`${root}references/toolkit.md`);

  for (const term of [
    "test-cleanup-evidence-required",
    "test-cleanup-paths-unchanged",
    "test-cleanup-recorded",
    "test-cleanup-empty",
    "test-cleanup-removed",
    "--review-fix",
    "reviewFix",
  ]) {
    assert.ok(toolkit.includes(term), term);
  }
});

test("root skill tier table names each tier's config entry", () => {
  const skill = read(`${root}SKILL.md`);

  const routing = skill.split("## Routing\n")[1]?.split("\n## ")[0] ?? "";
  const tierTable = routing.split(/\n\| Role \|/u)[0] ?? routing;

  const rows = tierTable
    .split("\n")
    // NOTE: oxfmt pads the delimiter row (`| --- |`), so exclude it structurally.
    .filter(
      (line) =>
        line.startsWith("| ") &&
        !line.startsWith("| Tier") &&
        !/^\|(?:\s*:?-+:?\s*\|)+$/u.test(line)
    )
    .map((line) =>
      line
        .split("|")
        .map((cell) => cell.trim())
        .filter(Boolean)
    );

  for (const [tier, configCell] of [
    ["Utility", "[utility](references/toolkit.md#doctor-run)"],
    ["Coding", "`coding`"],
    ["Reasoning", "`reasoning`"],
  ] as const) {
    const row = rows.find(([cell]) => defined(cell) === tier);
    assert.ok(row, `${tier} row exists`);
    assert.equal(row[1], configCell, `${tier} config cell`);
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

  for (const slot of ["{{delegation}}", "{{splitAt}}"]) {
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

  for (const term of ["check run --task", "check run --affected", "V0"]) {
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
    "test edits permitted",
    "no test edits",
  ]) {
    assert.ok(verifyGuide.includes(term), term);
  }

  const verifyManual = read(`${root}references/readme/verify.md`);
  assert.match(verifyManual, /verification\/report\.txt/u);
  assert.match(verifyManual, /verification\/<cycle>\/lane-<n>\/report\.txt/u);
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

  assert.match(brief, /<session>\/\.state\/evidence/u);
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

  // The re-check opening record is refused without `report`.
  assert.ok(guideStep(implement, 9).includes('`open: ["<cycle>:V0"]`'));

  // The code review starts on the one target `review run` resolves first.
  assert.match(
    guideStep(implement, 7),
    /`review run integration --kind code`/u
  );

  // One claims file per verification record keeps a continuation's rows out of the first record.
  assert.ok(guideStep(verify, 5).includes("`A<cycle>.<k>`"));

  // A `tested` row takes `evidence` or `source`; `source` is an array of citations.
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
        ? schema.phases.map((phase) => [
            "record",
            `${schema.kind} (${phase.phase})`,
          ])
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
    ["brief orchestrator", /<values\.json\|->.*--json <json>/u],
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

test("implement test-cleanup step names the brief, its skipped result and the cleanup ledger call", () => {
  const step7 = guideStep(referenceDoc("verbs/implement"), 7);

  assert.notEqual(step7, "", "implement step 7 exists");
  assert.match(step7, /`brief test-cleanup`/u);
  assert.match(step7, /skipped: true/u);
  assert.match(step7, /ledger append - --cleanup zero/u);
  assert.match(step7, /worktree commit/u);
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

test("delegation template keeps the two-writers worktree rule", () => {
  assert.ok(
    headingBody(templateDoc("delegation"), "Two writers").includes(
      // NOTE: gate: two writers never share a worktree; implement links this section's anchor.
      "Two writers never share a worktree"
    )
  );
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

  assert.match(step, /`worktree continue`/u);
  assert.match(step, /`check run --task <task>`/u);
  assert.ok(
    headingBody(implement, "Step reads").includes("`help worktree land`")
  );
});

test("every resume route has an action, the recovery section explains each single-word action and its exception rows name known reasons once", () => {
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

  const prose = recovery
    .split("\n")
    .filter((line) => !line.startsWith("|"))
    .join("\n");

  const errors: string[] = [];

  for (const [reason, route] of Object.entries(RESUME_ROUTES)) {
    if (!route.action.trim()) {
      errors.push(`${reason}: empty action`);
    }

    // A single-word action names no tool call, so the default rule alone cannot route it.
    if (!route.action.includes(" ") && !prose.includes(`\`${route.action}\``)) {
      errors.push(`${reason}: single-word action ${route.action} unexplained`);
    }
  }

  const listed = rows.flat();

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
    "reused:<boolean>, instructions, doctor}",
    "`<session>/.state/briefs/host.md`",
    "`Session <action> complete; doctor <reason>`",
    '`doctor: {ok:false, reason:"fault", error, level:"medium", coding:{}, utility:{}}`',
  ]) {
    assert.ok(init.includes(term), term);
  }

  assert.match(
    section(toolkit, "session reactivate"),
    /reused:true, instructions, doctor\}/u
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

test("providers and review run docs name the runner constants and tokens the code emits", () => {
  const providers = referenceDoc("providers");

  for (const term of [
    "60 s",
    "180 s",
    "120 s",
    "`--standalone`",
    "`OPENCODE_CONFIG_CONTENT`",
    "`taskkill`",
  ]) {
    assert.ok(providers.includes(term), term);
  }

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
