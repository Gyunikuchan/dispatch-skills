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

const scanned = ["SKILL.md", ...refs.map((v) => `references/${v}.md`)];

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

const backgroundStart = (command: string) =>
  `Always start \`${command}\` as a background command`;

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

test("decision records resolve local links and headings", () => {
  for (const file of markdown("docs/decisions")) {
    for (const target of links(read(file))) {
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

// eslint-disable-next-line eslint/complexity -- scenario matrix test keeps all cases in one place.
test("skill contract keeps router entries and resolving reference links", () => {
  const skill = read(`${root}SKILL.md`);
  assert.ok(links(skill).includes("references/spec-stage.md"));
  const readPhase = skill.indexOf("Read the requested verb's guide");
  assert.ok(readPhase !== -1 && readPhase < skill.indexOf("## Tool loop"));

  for (const retiredGuide of [
    // oxlint-disable-next-line eslint/no-inline-comments -- the stale-reference check reads its marker from the token line
    "references/verbs/ask.md", // retired verb
  ]) {
    assert.ok(!fs.existsSync(path.join(OVERLAY_ROOT, root, retiredGuide)));
  }

  assert.ok(links(skill).includes("references/verbs/review.md"));

  // SKILL.md or a verb guide that it links routes to every reference; the guides own verb-only references.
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

  for (const file of [`${root}SKILL.md`, ...markdown(`${root}references`)]) {
    for (const target of links(read(file))) {
      const local = defined(target.split("#")[0]);

      if (!local || /^(?<g1>https?:|mailto:|<)/u.test(local)) {
        continue;
      }

      assert.ok(
        fs.existsSync(path.resolve(OVERLAY_ROOT, path.dirname(file), local)),
        `${file} -> ${target}`
      );
    }
  }

  // Tool actions syntax documentation
  const toolkit = read(`${root}references/toolkit.md`);

  const actions =
    toolkit.split("## Tool actions\n")[1]?.split("\n## ")[0] ?? "";

  assert.deepEqual(
    [...actions.matchAll(/^### (?<g1>.+)$/gmu)]
      .map((m) => defined(m[1]))
      .toSorted(),
    [...TOOL_ACTIONS].toSorted((a, b) => a.localeCompare(b))
  );

  for (const action of TOOL_ACTIONS) {
    for (const label of ["Arguments:", "Result path:", "Refusals:"]) {
      assert.ok(section(actions, action).includes(label), `${action} ${label}`);
    }
  }

  assert.ok(
    toolkit.indexOf("## Session commands") > toolkit.indexOf("## Tool actions")
  );

  for (const file of scanned) {
    const text = read(root + file);

    const matches = TOOL_ACTIONS.filter((action) =>
      text
        .split(/\r?\n/u)
        .some(
          (line) =>
            new RegExp(
              String.raw`\b` +
                action.replaceAll(/[.*+?^${}()|[\]\\]/gu, String.raw`\$&`) +
                String.raw`\b`,
              "u"
            ).test(line) && /--session\b/u.test(line)
        )
    );

    if (file !== "references/toolkit.md") {
      // eslint-disable-next-line typescript/restrict-template-expressions -- fixture value is a validated string at runtime.
      assert.ok(matches.length <= 1, `${file} ${matches}`);
    }

    if (file === "SKILL.md") {
      assert.deepEqual(matches, []);
      assert.ok(text.includes("<tool> <action>"));
    }
  }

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

    if (schema.kind === "ruling") {
      assert.ok(
        body.includes("optional `impact`, `trigger`, `paths` and `fix`")
      );
    }

    for (const field of new Set(fields)) {
      assert.ok(body.includes(field), `${schema.kind} ${field}`);
    }

    assert.match(body, /data/iu);
    assert.match(body, /Allowed by: user/u);

    if (quoted.has(schema.kind)) {
      assert.match(body, /user only with a nonblank quote/u);
    } else {
      assert.match(body, /orchestrator/u);

      if (schema.kind !== "focus") {
        assert.match(body, /tool/u);
      }
    }
  }

  assert.match(section(ledger, "ruling"), /verification:<cycle>:V<n>/u);
  assert.match(section(ledger, "writer"), /commit, taskSection, seq/u);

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

const referenceDoc = (name: string) => read(`${root}references/${name}.md`);

test("phase prose places each workflow rule in its canonical home", () => {
  assert.ok(
    headingBody(referenceDoc("spec-stage"), "Revision protocol") !== ""
  );
  assert.ok(referenceDoc("review-rules").includes("review:<review>:<finding>"));
  assert.match(referenceDoc("review-rules"), /ruling/u);

  for (const term of ["doctor run", "native-pending"]) {
    assert.ok(referenceDoc("providers").includes(term), term);
  }

  // Authoring carry-over and review round roster rules
  const plan = referenceDoc("verbs/plan");
  const design = referenceDoc("verbs/design");
  const rules = referenceDoc("review-rules");
  assert.ok(plan.includes("`Seams:`"));
  assert.ok(plan.includes("`Rollback & Blast Radius`"));
  assert.ok(plan.includes("`Invariants:`"));
  assert.ok(design.includes("`Architecture & Boundaries`"));
  assert.ok(design.includes("`Affected contracts`"));
  assert.ok(links(rules).includes("toolkit.md#review-run"));

  // Review continuation and ceiling rules: one canonical home
  for (const name of ["decision-frame", "toolkit"]) {
    assert.doesNotMatch(
      referenceDoc(name),
      /round-1 cap plus 2|each grant 2 rounds/u,
      name
    );
    assert.ok(
      links(referenceDoc(name)).includes(
        "review-rules.md#review-provenance-and-applicability"
      ),
      name
    );
  }

  const implementText = referenceDoc("verbs/implement");

  // Scope round single canonical home
  const canonical = referenceDoc("grounding");
  assert.match(canonical, /^## Scope round$/mu);

  for (const [file, link] of [
    ["spec-stage.md", "grounding.md#scope-round"],
    ["verbs/plan.md", "../grounding.md#scope-round"],
    ["verbs/design.md", "../grounding.md#scope-round"],
    ["verbs/implement.md", "../grounding.md#scope-round"],
  ] as const) {
    const text = read(`${root}references/${file}`);
    assert.ok(links(text).includes(link), file);
    assert.doesNotMatch(
      text,
      /(?:After `confirm`|after confirming the spec)[^\n]*scope round|scope round[^\n]*after `confirm`/iu,
      file
    );
  }

  assert.ok(
    links(implementText).includes(
      "../spec-stage.md#readers-and-document-layers"
    )
  );

  // Severity rubric reference and no table restatement
  assert.ok(links(rules).includes("templates/review-severity.md"));
  assert.doesNotMatch(
    rules,
    /^\s*\|.*\b(?<g1>critical|blocks|degrades|minor)\b.*\b(?<g2>MUST|SHOULD|CONSIDER)\b/imu
  );
});

const stageParts = () => {
  const stage = read(`${root}references/spec-authoring.md`);

  return {
    refine:
      stage
        // NOTE: the numbered step label is the anchor the authoring sequence order check splits on.
        .split("2. **Critique and refine.**")[1]
        ?.split("\n3. **Author.**")[0] ?? "",
    author:
      stage.split("3. **Author.**")[1]?.split("\n4. **Confirm.**")[0] ?? "",
    confirm: stage.split("4. **Confirm.**")[1]?.split("\n\n## ")[0] ?? "",
  };
};

test("spec authoring runs ground, critique, author and confirm in order and links its homes", () => {
  const stage = read(`${root}references/spec-authoring.md`);
  const groundStep = stage.indexOf("1. **Ground.**");
  // NOTE: the numbered step label is the anchor the authoring sequence order check splits on.
  const refineStep = stage.indexOf("2. **Critique and refine.**");
  const authorStep = stage.indexOf("3. **Author.**");
  const confirmStep = stage.indexOf("4. **Confirm.**");
  const { refine, author, confirm } = stageParts();

  assert.ok(
    groundStep !== -1 &&
      refineStep > groundStep &&
      authorStep > refineStep &&
      confirmStep > authorStep,
    "ground, critique, author and confirm in order"
  );
  assert.ok(links(refine).includes("templates/quality-bar.md#shared"));
  assert.ok(links(confirm).includes("spec-stage.md#revision-protocol"));

  const lint = author.indexOf("Lint");
  const check = author.search(/self-check/iu);
  const relint = author.search(/lint (?:again|passes again)/iu);
  assert.ok(
    lint !== -1 && check > lint && relint > check,
    "self-check after lint, re-lint after it"
  );

  const template = read(`${root}references/templates/spec.md`);
  assert.match(template, /<option: trade-off, limitation, risk>/u);
  assert.doesNotMatch(template, /<option and trade-off>/u);
});

test("aliases preserve entry mappings", () => {
  const mapping = {
    "dispatch-plan": "plan",
    "dispatch-implement": "implement",
    "dispatch-code-review": "review --kind code",
    "dispatch-verify": "verify",
  };

  for (const [name, verb] of Object.entries(mapping)) {
    const text = read(`skills/${name}/SKILL.md`);
    assert.ok(text.includes(`\`${verb}\``), name);
    assert.ok(
      text.includes(`Missing dependency: dispatch is required by ${name}`)
    );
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

  const review = read("skills/dispatch-code-review/SKILL.md");
  assert.ok(review.includes("--spec"));

  for (const file of [`${root}SKILL.md`, ...markdown(`${root}references`)]) {
    assert.doesNotMatch(
      read(file),
      /\b(?:dispatch-plan|dispatch-implement|dispatch-code-review|dispatch-verify)\b/u,
      file
    );
  }
});

test("human manuals retain portable links and current operational guidance", () => {
  for (const file of markdown("skills")) {
    const text = read(file);
    assert.doesNotMatch(text, /file:\/\/|[A-Z]:\\Users\\/u, file);

    for (const target of links(text)) {
      const local = defined(target.split("#")[0]);

      if (!local || /^(?<g1>https?:|mailto:|<)/u.test(local)) {
        continue;
      }

      assert.ok(
        fs.existsSync(path.resolve(OVERLAY_ROOT, path.dirname(file), local)),
        `${file} -> ${target}`
      );
    }
  }

  const config = read(`${root}references/readme/configuration.md`);

  for (const term of [
    "nativeSubagentsOnly",
    "`coding`",
    "OPENCODE_CONFIG_DIR",
    "sandbox:false",
  ]) {
    assert.ok(config.includes(term), term);
  }

  read("README.md");
  read(`${root}references/readme/concepts.md`);
});

test("human docs present the base layer, delegate run and one-call session setup", () => {
  const humanDocs = ["README.md", ...markdown("skills"), ...markdown("docs")];

  for (const retiredGuide of [
    // oxlint-disable-next-line eslint/no-inline-comments -- the stale-reference check reads its marker from the token line
    "references/readme/ask.md", // retired verb
  ]) {
    const retired = path.join(OVERLAY_ROOT, root, retiredGuide);
    assert.ok(!fs.existsSync(retired), retiredGuide);

    for (const file of humanDocs) {
      for (const target of links(read(file))) {
        const local = defined(target.split("#")[0]);
        assert.notEqual(
          path.resolve(OVERLAY_ROOT, path.dirname(file), local),
          retired,
          `${file} -> ${target}`
        );
      }
    }
  }

  const config = read(`${root}references/readme/configuration.md`);
  const troubleshooting = read(`${root}references/readme/troubleshooting.md`);

  for (const [name, text] of [
    ["README.md", read("README.md")],
    ["skill README", read(`${root}README.md`)],
  ] as const) {
    assert.match(text, /^\/dispatch: /mu, `${name}: bare base-layer example`);
    assert.match(text, /base layer/iu, `${name}: base layer`);
    assert.match(
      text,
      /`delegate run --pins "\((?:claude|agy|copilot|opencode|codex)\)" --model [^`\s]+ --effort (?:low|medium|high|xhigh|max)`/u,
      `${name}: delegate run with one pinned provider, model and effort`
    );
    assert.match(
      text,
      /`session init`[^\n]*`doctor`/u,
      `${name}: one-call setup`
    );
    assert.match(text, /`doctor\.ok: false`/u, `${name}: doctor recovery`);

    for (const tier of ["utility", "coding", "reasoning"]) {
      assert.ok(text.includes(`\`${tier}\``), `${name}: ${tier}`);
    }

    // oxlint-disable-next-line eslint/no-inline-comments -- the stale-reference check reads its marker from the token line
    assert.doesNotMatch(text, /default verb|\[ask\||`ask` \(default\)/u); // retired verb
  }

  const concepts = read(`${root}references/readme/concepts.md`);
  assert.match(concepts, /base layer/iu);
  assert.ok(concepts.includes("`utility`"));
  assert.ok(concepts.includes("`coding`"));
  assert.ok(concepts.includes("`reasoning`"));

  assert.match(config, /\| `reasoning` \| `delegate run` and reviews \|/u);
  assert.match(config, /`session init`[^\n]*`doctor`/u);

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

  const glossary = read(`${root}references/glossary.md`);
  assert.match(glossary, /^\| delegate \|[^\n]*`delegate run`/mu);
  assert.match(glossary, /^\| base layer \|/mu);
  assert.match(glossary, /^\| utility tier \|[^\n]*\| lowest subagent \|$/mu);
  assert.match(glossary, /^\| coding tier \|[^\n]*\| write subagent \|$/mu);
  assert.match(glossary, /^\| reasoning tier \|[^\n]*\| read delegate \|$/mu);
  assert.match(glossary, /^\| utility worker \|/mu);
  assert.doesNotMatch(glossary, /^\| (?:utility|write) subagent \|/mu);

  const sample = read(`${root}config.sample.jsonc`);
  assert.match(sample, /Utility tier/u);
  assert.match(sample, /Coding tier/u);
  assert.match(sample, /Reasoning tier/u);
});

// NOTE: delivery lost its record-only and two-phase forms; a leftover name would document a mode or refusal the toolkit no longer emits.
const REMOVED_DELIVERY_TERMS = [
  "recordOnly",
  "not-delivered",
  "head-not-descendant",
  "delivered-uncommitted",
  "second phase",
  "mode (uncommitted)",
  "mode:'uncommitted'",
] as const;

test("merge-back delivery: toolkit contract states one action, its refusals, records and recovery", () => {
  const toolkit = read(`${root}references/toolkit.md`);
  const deliver = section(toolkit, "worktree deliver");
  assert.ok(
    toolkit.includes(
      // NOTE: the call-table synopsis and the action section state the commit-form flags in two escapings that must stay equal.
      "`worktree deliver --session <session> (--commit <message-file\\|-> \\| --message <text>)`"
    ),
    "call table"
  );
  assert.ok(
    deliver.includes(
      // NOTE: the call-table synopsis and the action section state the commit-form flags in two escapings that must stay equal.
      "`worktree deliver --session <session> (--commit <message-file|-> | --message <text>)`"
    ),
    "deliver arguments"
  );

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

  for (const term of REMOVED_DELIVERY_TERMS) {
    assert.ok(!deliver.includes(term), `removed: ${term}`);
    assert.ok(!toolkit.includes(term), `removed from toolkit: ${term}`);
  }

  assert.doesNotMatch(deliver, /record-only|Delivery fields `mode`/iu);
  assert.match(toolkit, /sync-started \{from,to,head\}/u);
  assert.match(toolkit, /withdrawn \{dest,from,source\}/u);
  assert.doesNotMatch(
    toolkit,
    /Delivery records require this shape; missing mode/u
  );

  assert.ok(
    section(toolkit, "lint run").includes("outside-increment"),
    "lint run warning"
  );

  const approval =
    read(`${root}references/spec-stage.md`)
      .split("## Approval\n")[1]
      ?.split(/\n## /u)[0] ?? "";

  assert.ok(approval !== "", "spec-stage.md has the approval section");

  const frame = section(
    read(`${root}references/decision-frame.md`),
    "Plan or design approval"
  );

  assert.ok(
    links(frame).some((link) => link.includes("spec-stage.md#approval")),
    "opt-in link"
  );

  for (const name of [
    "verbs/implement",
    "worktree-cleanup",
    "readme/implement",
  ]) {
    assert.ok(
      links(read(`${root}references/${name}.md`)).some((link) =>
        link.endsWith("toolkit.md#worktree-deliver")
      ),
      name
    );
  }

  const concepts = read(`${root}references/readme/concepts.md`);
  assert.match(concepts, /delivered-source/u);
  assert.match(concepts, /git restore --source/u);
});

test("merge-back delivery: implement guide and toolkit name the delivery refusals, sync review and recovery routes", () => {
  const implement = referenceDoc("verbs/implement");
  const procedure = implement.split("## Interruption recovery")[0] ?? "";
  const recovery = implement.split("## Interruption recovery")[1] ?? "";

  for (const term of [
    "`worktree deliver --commit",
    "`sync-conflict`",
    "`sync-review-required`",
    "`recovery-blocked`",
    "`integration-dirty`",
    "`brief explorer`",
  ]) {
    assert.ok(procedure.includes(term), term);
  }

  // The deliver contract and its refusal skeleton own the sync gates, lite review inputs and note shape.
  const deliver = section(referenceDoc("toolkit"), "worktree deliver");

  for (const term of [
    "`sync-review:<merge>:<n>`",
    "`brief explorer`",
    "merge base",
    "both side diffs",
    "sync repair",
    "refusal `skeleton`",
  ]) {
    assert.ok(deliver.includes(term), `worktree deliver: ${term}`);
  }

  assert.match(deliver, /raised <n>; confirmed <n>; rejected/u);

  // Sync recovery reasons run their status action at step 11 under the default rule.

  for (const reason of ["sync-conflict", "sync-review-pending"] as const) {
    assert.doesNotMatch(recovery, new RegExp(`\\| \`${reason}\``, "u"), reason);
    assert.ok(
      guideStep(implement, 11).includes(`\`${RESUME_ROUTES[reason].action}`),
      reason
    );
  }

  for (const stale of [
    "unstaged caller changes",
    "no caller commit",
    "uncommitted delivery",
  ]) {
    assert.ok(!implement.includes(stale), `removed: ${stale}`);
  }
});

test("merge-back delivery: design guide and increment brief make no delivery call and keep removed delivery wording out", () => {
  const design = referenceDoc("verbs/design");
  const brief = templateDoc("increment-orchestrator-brief");

  assert.ok(
    !links(design).some((link) => link.includes("worktree-deliver")),
    "design makes no delivery call"
  );

  for (const stale of [
    "ask the user to commit",
    "record-only",
    "uncommitted delivery",
    "proposed commit-message",
  ]) {
    assert.ok(!design.includes(stale), `design removed: ${stale}`);
    assert.ok(!brief.includes(stale), `brief removed: ${stale}`);
  }
});

test("merge-back delivery: review rules, cleanup reference and product documents state one local commit per session", () => {
  assert.doesNotMatch(
    referenceDoc("worktree-cleanup"),
    /caller never receives/u
  );

  const rootReadme = read("README.md");
  const skillReadme = read(`${root}README.md`);
  const implementPage = referenceDoc("readme/implement");
  const concepts = referenceDoc("readme/concepts");
  const troubleshooting = referenceDoc("readme/troubleshooting");

  for (const [name, text] of [
    ["README.md", rootReadme],
    ["skill README", skillReadme],
    ["implement page", implementPage],
    ["concepts page", concepts],
  ] as const) {
    assert.match(text, /one local commit/u, `${name}: landed commit`);
    assert.doesNotMatch(
      text,
      /unstaged changes|unstaged delivery|no commit or staging|stage and commit yourself/iu,
      `${name}: no uncommitted delivery`
    );
  }

  for (const [name, text] of [
    ["README.md", rootReadme],
    ["skill README", skillReadme],
  ] as const) {
    assert.match(text, /Git 2\.38/u, `${name}: minimum Git`);
  }

  assert.match(implementPage, /git revert/u);
  assert.match(implementPage, /git reset/u);
  assert.match(troubleshooting, /integration worktree/u);
  assert.match(troubleshooting, /reruns? delivery/u);
  assert.doesNotMatch(
    troubleshooting,
    /conflicts with newer changes in your checkout/u
  );
});

test("merge-back delivery: changelog and decision records state the delivery, its reasons and its lock", () => {
  // NOTE: the note moves into the released section at each release, so search the whole changelog.
  const changelog = read("CHANGELOG.md");

  assert.match(changelog, /\*\*Breaking:\*\*[^\n]*`worktree deliver`/u);

  const records = Object.fromEntries(
    [
      "0008-task-based-plans-and-bounded-parallel-writers",
      "0012-orchestrator-user-deputy",
      "0013-toolkit-and-ledger",
      "0015-native-subagent-routing",
      "0018-verification-stage-order-and-naming",
    ].map((name) => [name.slice(0, 4), read(`docs/decisions/${name}.md`)])
  );

  const adr13 = records["0013"] ?? "";
  assert.match(adr13, /### Worktrees, TDD, and merge-back delivery/u);
  assert.ok(!adr13.includes("Two-phase"), "0013: two-phase removed");
  assert.ok(!adr13.includes("record-only"), "0013: record-only removed");
  assert.match(adr13, /dispatch-deliver\.lock/u);
  assert.match(adr13, /only lock held across steps/u);
  assert.match(adr13, /worktree deliver --commit/u);

  // The reasons: merge on integration (DEC-1), lite review (DEC-3), one delivery form (DEC-4).
  assert.match(adr13, /unchecked content/u);
  assert.match(adr13, /lite review/u);
  assert.match(adr13, /one delivery form/u);

  const adr12 = records["0012"] ?? "";
  assert.match(adr12, /`commit-differs`/u);
  assert.doesNotMatch(adr12, /post-commit difference from a hook warns/u);
  assert.doesNotMatch(adr12, /never commits the caller branch/u);
  assert.match(adr12, /increment session lands/u);

  assert.match(records["0015"] ?? "", /increment session lands/u);
  assert.doesNotMatch(records["0015"] ?? "", /caller commits\./u);

  const adr18 = records["0018"] ?? "";
  assert.ok(
    !adr18.includes("delivery is not refused for any of them"),
    "0018: earlier sentence removed"
  );
  assert.match(
    adr18,
    /late-fix states are labels[^\n]*do not refuse delivery/u
  );
  assert.match(adr18, /`verification-required`/u);
  assert.match(adr18, /after a caller sync/u);
  assert.match(adr18, /lite review/u);

  assert.doesNotMatch(
    Object.values(records).join("\n"),
    /unstaged|record-only|never commits|uncommitted delivery/iu
  );
});

test("grounding contracts carry conventions host tools and follow-up guidance", () => {
  const grounding = read(`${root}references/grounding.md`);
  const explorer = read(`${root}references/templates/explorer-brief.md`);
  const contextMap = read(`${root}references/templates/context-map.md`);
  const providers = read(`${root}references/providers.md`);
  const reviewPrompt = read(`${root}references/templates/review-prompt.md`);
  const writerBrief = read(`${root}references/templates/writer-brief.md`);

  assert.match(grounding, /landscape/iu);
  assert.match(grounding, /load-bearing/iu);
  assert.match(grounding, /live explorer/iu);
  assert.match(grounding, /each design increment plan/iu);
  assert.match(grounding, /cited range/iu);
  assert.ok(grounding.includes("providers.md#native-slots"));
  assert.ok(grounding.includes("## Scope round"));
  assert.ok(grounding.includes("../SKILL.md#routing"));
  assert.ok(
    read(`${root}references/verbs/plan.md`).includes(
      "../grounding.md#scope-round"
    )
  );
  assert.ok(
    read(`${root}references/verbs/design.md`).includes(
      "../grounding.md#scope-round"
    )
  );
  assert.doesNotMatch(explorer, /<slug>\./u);

  for (const [name, text] of [
    ["grounding.md", grounding],
    ["explorer-brief.md", explorer],
  ] as const) {
    assert.ok(
      !text.includes("<slug>.context.md"),
      `${name} uses an unphased map path`
    );
  }

  assert.ok(explorer.includes("## Host rules and tools"));
  assert.ok(explorer.includes("{{quality}}"));
  assert.doesNotMatch(explorer, /native slots|host rule discovery/u);
  assert.doesNotMatch(explorer, /\]\(/u);
  assert.match(explorer, /Conventions/u);
  assert.match(explorer, /parallel:/u);
  assert.match(explorer, /Surprises/u);
  assert.ok(contextMap.includes("## Conventions"));
  assert.ok(contextMap.includes("parallel:"));

  assert.match(providers, /own cache or index/iu);
  assert.match(providers, /create or update only/iu);
  assert.match(reviewPrompt, /own cache or index/iu);
  assert.doesNotMatch(reviewPrompt, /A native reviewer/u);
  assert.match(writerBrief, /own cache or index/iu);
  const skill = read(`${root}SKILL.md`);
  assert.ok(skill.includes("references/providers.md#native-slots"));
  assert.doesNotMatch(skill, /write its output to .replyPath/u);
});

test("root skill routes work and guards orchestrator context", () => {
  const skill = read(`${root}SKILL.md`);

  const block = (heading: string) =>
    skill.split(`## ${heading}\n`)[1]?.split("\n## ")[0] ?? "";

  const routing = block("Routing");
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

  const tierRow = (name: string) =>
    rows.find(([cell]) => defined(cell) === name);

  assert.equal(rows.length, 3, "three capability tiers");

  for (const [tier, configCell, examples] of [
    [
      "Utility",
      "[utility](references/toolkit.md#doctor-run)",
      [
        "grounding",
        "triage",
        "verification",
        "test cleanup",
        "mechanical edits",
      ],
    ],
    [
      "Coding",
      "`coding`",
      ["plan tasks", "substantive code or prose edits", "non-mechanical fixes"],
    ],
    [
      "Reasoning",
      "`reasoning`",
      ["independent reviews", "`review run`", "`delegate run`"],
    ],
  ] as const) {
    const row = tierRow(tier);
    assert.ok(row, `${tier} row exists`);
    assert.equal(row[1], configCell, `${tier} config cell`);

    for (const example of examples) {
      assert.ok(defined(row[3]).includes(example), `${tier}: ${example}`);
    }
  }

  for (const owned of [
    "`# Dispatch` duties",
    "spec and plan authoring",
    "submitted-change inspection",
    "remaining small integration fixes",
    "standalone review fixes",
  ]) {
    assert.ok(routing.includes(owned), owned);
  }

  assert.ok(!routing.includes("retro"));
  assert.ok(links(routing).includes("references/toolkit.md#doctor-run"));
  assert.doesNotMatch(skill, /^## Context guard$/mu);
  assert.ok(!routing.includes("500 lines"));

  assert.ok(
    skill.indexOf("## Launch and continue") <
      skill.indexOf("## Invariants and recovery")
  );
  assert.doesNotMatch(
    skill,
    /`(?:Task|Agent|spawn_agent|runSubagent)`/u,
    "no host-specific subagent tool"
  );
});

test("references keep branch detail and use the utility entry", () => {
  const skill = read(`${root}SKILL.md`);

  for (const heading of ["## Routing", "## Launch and continue"]) {
    assert.match(skill, new RegExp(`^${heading}$`, "mu"), heading);
  }

  const grounding = referenceDoc("grounding");
  assert.doesNotMatch(grounding, /^## Follow-up explorers$/mu);
  assert.ok(links(grounding).includes("../SKILL.md#routing"));
  assert.match(grounding, /`utility`/u);

  for (const file of ["grounding", "spec-stage"]) {
    assert.doesNotMatch(referenceDoc(file), /follow-up explorers/iu, file);
  }

  const providers = referenceDoc("providers");
  assert.doesNotMatch(providers, /^## Subagent context$/mu);
  assert.ok(
    links(providers).includes("templates/delegation.md#await-and-continue")
  );

  const step6 =
    referenceDoc("verbs/implement")
      .split("7. Apply [shared]")[1]
      ?.split("8. Review")[0] ?? "";

  assert.doesNotMatch(step6, /--level low/u);
  assert.ok(links(step6).includes("../../SKILL.md#routing"));
  assert.ok(
    links(referenceDoc("verbs/implement")).includes(
      "../templates/test-cleanup-brief.md"
    )
  );
});

test("native voice launch order failure reports and change rules are documented", () => {
  const providers = read(`${root}references/providers.md`);

  for (const term of ['`cliWave: "pending"`', "30-minute", "--native-failed"]) {
    assert.ok(providers.includes(term), term);
  }

  const coverage = read(`${root}references/review-coverage.md`);

  for (const term of [
    "repositoryChanges",
    "unproven",
    "repository-changes:",
    "repository-rerun:",
    "Decision Frame",
  ]) {
    assert.ok(coverage.includes(term), term);
  }

  const rules = read(`${root}references/review-rules.md`);
  assert.ok(
    links(rules).includes(
      "review-coverage.md#repository-changes-from-native-voices"
    )
  );
  assert.doesNotMatch(
    rules,
    /repository-changes:|repository-rerun:|keeps the legacy round-level meaning/u
  );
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

  const nativeSlotReplies =
    toolkit.split("## Native-slot replies")[1]?.split("\n## ")[0] ?? "";

  assert.ok(links(nativeSlotReplies).includes("providers.md#native-slots"));
  const reviewRun = section(toolkit, "review run");
  const delegateRun = section(toolkit, "delegate run");

  const nativeSlots =
    providers.split("## Native slots")[1]?.split("\n## ")[0] ?? "";

  // NOTE: the orchestrator launches every native slot and retains its handle before the backgrounded rerun; a rerun started earlier waits on replies that no launched slot can write.
  for (const [name, text] of [
    ["toolkit review run", reviewRun],
    ["toolkit delegate run", delegateRun],
    ["providers native slots", nativeSlots],
  ] as const) {
    assert.ok(
      text.toLowerCase().includes("cliwave"),
      `${name}: mentions cliWave`
    );
    const sentences = text.split(/(?<=[.!?])\s+/u);

    const pendings = sentences.filter((sentence) => {
      const lower = sentence.toLowerCase();

      return (
        lower.includes("rerun") &&
        (lower.includes("pending") ||
          lower.includes("cliwave") ||
          lower.includes("backgrounded rerun") ||
          lower.includes("cli wave"))
      );
    });

    assert.ok(pendings.length > 0, `${name}: pending rerun instruction`);

    for (const pending of pendings) {
      const lower = pending.toLowerCase();
      assert.ok(
        lower.includes("launch") && lower.includes("rerun"),
        `${name}: pending sentence names launch and rerun`
      );
      const rerunAtOnce = lower.search(/rerun at once/u);
      const rerunIdx = rerunAtOnce >= 0 ? rerunAtOnce : lower.indexOf("rerun");
      const launchEvery = lower.search(/launch every native slot/u);
      assert.ok(
        launchEvery >= 0 && launchEvery < rerunIdx,
        `${name}: native-slot launch precedes pending rerun`
      );
      assert.ok(
        lower.search(/retain/u) >= 0 && lower.search(/retain/u) < rerunIdx,
        `${name}: handle retained before pending rerun`
      );
      assert.ok(
        lower.search(/handle/u) >= 0 && lower.search(/handle/u) < rerunIdx,
        `${name}: handle retained before pending rerun`
      );
      assert.match(
        pending,
        /every native slot/iu,
        `${name}: every native slot launches`
      );

      for (const match of pending.matchAll(/rerun at once/giu)) {
        const before = pending.slice(0, match.index ?? 0).toLowerCase();
        assert.ok(
          before.includes("launch every native slot"),
          `${name}: rerun at once follows native-slot launch`
        );
      }
    }
  }

  assert.match(nativeSlots, /complete reply/u);

  // NOTE: each long-running command states its background start once; a second statement lets two wait procedures drift apart.
  for (const [command, text] of [
    ["review run", reviewRun],
    ["delegate run", delegateRun],
    ["check run", section(toolkit, "check run")],
  ] as const) {
    assert.equal(
      text.split(backgroundStart(command)).length - 1,
      1,
      `${command}: background start stated once`
    );
  }

  assert.match(reviewRun, /before the backgrounded rerun/iu);
});

test("native slots launch by prompt path", () => {
  const providers = read(`${root}references/providers.md`);
  const openCode = providers.indexOf("## OpenCode private launches");

  for (const heading of ["Native slots", "Shared provider controls", "Quota"]) {
    const position = providers.indexOf(`## ${heading}`);
    assert.ok(
      position !== -1 && openCode !== -1 && position < openCode,
      heading
    );
  }

  const toolkit = read(`${root}references/toolkit.md`);
  assert.doesNotMatch(
    toolkit,
    /#### (?:Test cleanup|Cap-ending SHOULD corrections)|\]\(#test-cleanup\)/u
  );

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

  const grounding = read(`${root}references/grounding.md`);

  assert.ok(grounding.includes("self-ground"));

  assert.ok(providers.includes("`promptPath`"));

  for (const file of ["SKILL.md", "references/toolkit.md"]) {
    assert.doesNotMatch(
      read(root + file),
      /read (?:each|the result's native slots and each) `?promptPath/iu
    );
  }
});

test("orchestrator reads quality bar sections by stage", () => {
  const skill = read(`${root}SKILL.md`);
  assert.ok(
    !links(skill).some((link) => link.endsWith("quality-bar.md")),
    "SKILL.md does not link to the whole quality bar"
  );
  const plan = read(`${root}references/verbs/plan.md`);
  assert.ok(links(plan).includes("../grounding.md#design-increments"));
  assert.doesNotMatch(plan, /quality-bar\.md#code/u);
  const review = read(`${root}references/verbs/review.md`);

  for (const anchor of ["spec", "plan", "design"]) {
    assert.ok(links(review).includes(`../templates/quality-bar.md#${anchor}`));
  }

  const implementLinks = links(read(`${root}references/verbs/implement.md`));

  for (const anchor of [
    "rulings-and-fix-scope",
    "review-provenance-and-applicability",
  ]) {
    assert.ok(implementLinks.includes(`../review-rules.md#${anchor}`));
  }

  for (const guide of ["../spec-stage.md", "plan.md", "design.md"]) {
    assert.ok(implementLinks.includes(guide), guide);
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

test("failed plan slot rule has one home", () => {
  const coverage = read(`${root}references/review-coverage.md`);
  assert.ok(
    links(section(coverage, "Failed-slot coverage")).includes(
      "decision-frame.md"
    )
  );
  const rules = read(`${root}references/review-rules.md`);
  assert.ok(links(rules).includes("review-coverage.md#failed-slot-coverage"));
  assert.doesNotMatch(
    rules,
    // NOTE: the failed-slot rule has one home in review-coverage.md; review-rules.md must not restate it.
    /failed plan or design slot at the cap gets no extra round/u
  );
  const implement = read(`${root}references/verbs/implement.md`);

  const step = (n: number) =>
    implement.split("\n").find((line) => line.startsWith(`${n}. `)) ?? "";

  assert.ok(
    links(step(1)).includes("../review-coverage.md#failed-slot-coverage")
  );
  assert.doesNotMatch(implement, /extra round|reduced coverage goes/u);
  const toolkit = read(`${root}references/toolkit.md`);
  assert.ok(
    section(toolkit, "worktree create").includes("prerequisite-pending")
  );
});

test("reference duplicates keep one home and link to it", () => {
  // Spec authoring sequence lives in spec-authoring.md; spec-stage.md keeps its anchor and links.
  const stage = referenceDoc("spec-stage");
  assert.ok(
    links(stage).some(
      (link) =>
        link === "spec-authoring.md" || link.startsWith("spec-authoring.md#")
    )
  );
  assert.ok(stage.includes("## Resolve and author"));
  assert.doesNotMatch(stage, /1\. \*\*Ground\.\*\*/u);
  const authoring = read(`${root}references/spec-authoring.md`);
  assert.match(authoring, /1\. \*\*Ground\.\*\*/u);
  // NOTE: the numbered step label is the anchor the authoring sequence order check splits on.
  assert.match(authoring, /2\. \*\*Critique and refine\.\*\*/u);
  assert.match(authoring, /3\. \*\*Author\.\*\*/u);
  assert.match(authoring, /4\. \*\*Confirm\.\*\*/u);
  assert.ok(links(authoring).includes("spec-stage.md#revision-protocol"));
  // Lint-code field notes live in plan-field-notes.md; plan.md links them.
  const planTemplate = read(`${root}references/templates/plan.md`);
  assert.ok(links(planTemplate).includes("plan-field-notes.md"));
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

  assert.doesNotMatch(
    planTemplate.split("## Field notes")[1] ?? "",
    /glance-restates-task-map/u
  );
  // The map budget is rendered from DEFAULT_MAP_BUDGET; no reference hardcodes it.
  assert.doesNotMatch(referenceDoc("templates/context-map"), /16,384|32,768/u);
  assert.doesNotMatch(referenceDoc("grounding"), /16,384/u);
  assert.ok(
    links(referenceDoc("grounding")).includes(
      "templates/explorer-brief.md#map-budget-and-output"
    )
  );
  // The native reply channel is generated; providers.md links it.
  assert.ok(
    links(referenceDoc("providers")).some((link) =>
      link.includes("scripts/toolkit/fanout.ts")
    )
  );
  // The utility entry resolves through SKILL routing.
  assert.ok(links(referenceDoc("grounding")).includes("../SKILL.md#routing"));
  // The repository-change closing rule lives in review-coverage.md; toolkit links it.
  assert.ok(
    links(referenceDoc("toolkit")).includes(
      "review-coverage.md#failed-slot-coverage"
    )
  );
  assert.ok(
    links(referenceDoc("toolkit")).includes(
      "review-coverage.md#repository-changes-from-native-voices"
    )
  );
  assert.doesNotMatch(
    referenceDoc("toolkit"),
    /keeps the legacy round-level meaning/u
  );
  // Implement step 6 launches through the brief test-cleanup action.
  const implement = referenceDoc("verbs/implement");
  assert.match(implement, /brief test-cleanup/u);
  assert.ok(
    links(implement).some((link) =>
      link.includes("toolkit.md#brief-test-cleanup")
    )
  );
  // The SKILL write boundary links the quality bar.
  assert.ok(
    links(read(`${root}SKILL.md`)).includes(
      "references/templates/quality-bar.md#shared"
    )
  );
});

test("scope-round carry-forward and settled-decision deduplication contracts hold across grounding quality bar and review prompt", () => {
  const grounding = read(`${root}references/grounding.md`);
  const explorer = read(`${root}references/templates/explorer-brief.md`);

  for (const [name, text] of [["explorer-brief.md", explorer]] as const) {
    assert.ok(text.includes("realpath"), `${name}: symlinked path resolution`);
    assert.ok(text.includes("(uncommitted)"), `${name}: uncommitted marker`);
    assert.ok(text.includes("git ls-tree"), `${name}: tracked path check`);
    assert.ok(
      text.includes("git diff --name-only"),
      `${name}: unchanged path check`
    );
    assert.match(text, /Commit: <sha>/u, `${name}: capture commit`);
  }

  // The carry-forward conditions live in the explorer brief; grounding links them.
  assert.ok(
    links(grounding).includes(
      "templates/explorer-brief.md#map-budget-and-output"
    )
  );
  // NOTE: the carry-forward check relies on the recorded commit and path checks, so `git status` appears only as a prohibition and the explorer brief never asks for it.
  assert.equal(
    grounding.split("git status").length - 1,
    1,
    "git status appears only as a prohibition"
  );
  assert.match(grounding, /not run a `git status`/u);
  assert.equal(
    explorer.split("git status").length - 1,
    0,
    "explorer brief asks for no git status check"
  );

  // Settled decisions, non-goals and earlier rulings are closed without new unweighed evidence.
  const quality = read(`${root}references/templates/quality-bar.md`);
  const prompt = read(`${root}references/templates/review-prompt.md`);

  for (const [name, text] of [
    ["quality-bar.md", quality],
    ["review-prompt.md", prompt],
  ] as const) {
    assert.match(
      text,
      /accepted or rejected rulings/iu,
      `${name}: settled rulings`
    );
  }

  assert.ok(links(quality).includes("review-prompt.md#prompt-template"));
  assert.ok(links(quality).includes("review-prompt.md#re-review-template"));
});

test("explorer brief marks scope-round rules as a selectable block and keeps the nesting rules in every render", () => {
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

  const scope = marked("phase: scope");

  assert.ok(scope.includes("For a scope round"));
  assert.ok(!kept("phase: scope").includes("For a scope round"));

  // Every render keeps the split threshold and the delegation slot, which owns the nesting rule.
  for (const rule of ["{{delegation}}", "{{splitAt}}"]) {
    assert.ok(kept("phase: scope").includes(rule), rule);
  }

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

test("grounding guidance defines two explorer kinds and limit-based conditions", () => {
  const grounding = read(`${root}references/grounding.md`);

  for (const signal of [
    "Not covered",
    "Surprises",
    "(text-only)",
    "unresolved-dispatch",
    "map size warning",
  ]) {
    assert.ok(grounding.includes(signal), signal);
  }

  // Two explorer kinds: map and research
  assert.match(grounding, /two explorer kinds/iu);
  assert.match(grounding, /map explorer/iu);
  assert.match(grounding, /research explorer/iu);
  // Limit-based continue-or-launch-fresh condition
  assert.match(grounding, /exceeded the limit|passes the limit/iu);

  // NOTE: grounding keeps two explorer kinds, map and research; a gap or scout kind or a per-round cap would bring back roles the orchestrator no longer routes.
  const checkFiles = [
    ...listOverlayFiles("skills/dispatch"),
    ...listOverlayFiles("docs"),
    ...listOverlayFiles("tests"),
  ];

  const violations: string[] = [];

  for (const file of checkFiles) {
    if (file.replaceAll("\\", "/").endsWith("skill-contract.test.ts")) {
      continue;
    }

    const content = fs.readFileSync(path.join(OVERLAY_ROOT, file), "utf-8");

    if (
      /\bgap explorer\b/iu.test(content) ||
      /\bscout explorer\b/iu.test(content) ||
      /\bone slot is a scout\b/iu.test(content) ||
      /\bat most three in one round\b/iu.test(content)
    ) {
      violations.push(file.replaceAll("\\", "/"));
    }
  }

  assert.deepEqual(
    violations,
    [],
    `files referencing gap/scout explorer or 3-per-round cap: ${violations.join(", ")}`
  );
});

test("subagent role table, shared rules and delegation contract", () => {
  const skill = read(`${root}SKILL.md`);
  const delegation = read(`${root}references/templates/delegation.md`);

  for (const col of ["Role", "Tier", "Launched by"]) {
    assert.match(
      skill,
      new RegExp(`\\| ${col} \\|`, "iu"),
      `missing column: ${col}`
    );
  }

  // NOTE: launch permissions and write boundaries live in delegation.md, so the role table keeps no such columns.
  for (const moved of ["May launch", "Write boundary"]) {
    assert.doesNotMatch(skill, new RegExp(`\\| ${moved} \\|`, "iu"), moved);
  }

  assert.doesNotMatch(skill, /May be continued/iu);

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

  for (const [role, tier, boundary] of [
    // NOTE: pins the exact write-boundary phrase of each role in delegation.md.
    ["Child orchestrator", "Inherited", "writes increment session files only"],
    ["Explorer", "Utility", "writes its assigned map only"],
    ["Utility worker", "Utility", "writes assigned paths only"],
    ["Writer", "Coding", "writes assigned task paths"],
    ["Reviewer / voice", "Reasoning", "writes `replyPath` only"],
  ] as const) {
    const row = roleRow(role);
    assert.ok(row, `missing role row: ${role}`);
    assert.equal(row[1], tier, `${role} tier`);
    assert.ok(
      delegation.includes(boundary),
      `delegation.md write boundary includes ${boundary}`
    );
  }

  assert.match(skill, /Explorer[^\n]*map[^\n]*research/iu);
  assert.match(delegation, /exact.*launchAs/iu);
  assert.doesNotMatch(skill, /when no `?utility`? entry resolves/iu);
});

test("implement guide bounds active task writers by doctor run writeConcurrency", () => {
  const implement = read(`${root}references/verbs/implement.md`);
  assert.ok(implement.includes("`writeConcurrency`"));
  assert.doesNotMatch(implement, /Honor configured native capacity\./u);
  assert.match(
    section(read(`${root}references/toolkit.md`), "doctor run"),
    /writeConcurrency/u
  );
});

test("implement runs verification before test cleanup and verify states the approval loop and proof guidance", () => {
  const implementGuide = read(`${root}references/verbs/implement.md`);
  assert.ok(
    implementGuide.indexOf("verification stage") <
      implementGuide.indexOf("Apply [shared]")
  );
  assert.ok(!implementGuide.includes("verification step"));
  assert.ok(
    !implementGuide.includes(
      "full contract and remaining criterion verification"
    )
  );

  for (const term of ["check run --task", "check run --affected", "V0"]) {
    assert.ok(implementGuide.includes(term), term);
  }

  assert.ok(links(implementGuide).includes("verify.md"));
  const verifyGuide = read(`${root}references/verbs/verify.md`);

  for (const step of ["1. ", "2. ", "3. ", "4. ", "5. ", "6. "]) {
    assert.ok(
      verifyGuide.includes(`\n${step}`),
      `missing numbered step ${step}`
    );
  }

  for (const term of [
    "status show",
    "check run",
    "checks passed",
    "NEEDS_APPROVAL",
    "approval quote",
    "declined check",
    "not proved",
    "verification:<cycle>:V<n>",
    "On resume rule",
    "report-only",
    "dirty: true",
    "no delivery step",
    "test edits permitted",
    "no test edits",
  ]) {
    assert.ok(verifyGuide.includes(term), term);
  }

  const skill = read(`${root}SKILL.md`);
  assert.match(skill, /\bverification\b/u);
  const toolkit = read(`${root}references/toolkit.md`);
  assert.match(section(toolkit, "brief verifier"), /checks passed/u);
  const verifyManual = read(`${root}references/readme/verify.md`);
  assert.match(verifyManual, /verification\/report\.txt/u);
  assert.match(verifyManual, /verification\/<cycle>\/lane-<n>\/report\.txt/u);
});

test("verification record guidance names claims, corrections, target, the derived outcome and the grades", () => {
  const verify = read(`${root}references/verbs/verify.md`);

  const step = (n: number) =>
    verify.split(new RegExp(`\\n${n}\\. `, "u"))[1]?.split(/\n\d\. /u)[0] ?? "";

  assert.match(step(5), /<session>\/verification\/<n>\/claims\.json/u);

  for (const term of ["`claims`", "`corrections`", "`target`", "`other`"]) {
    assert.ok(step(6).includes(term), term);
  }

  assert.ok(links(step(6)).includes("../toolkit.md#integrate"));

  assert.doesNotMatch(step(6), /`partial` with any `open`; else `no-op`/u);

  assert.doesNotMatch(verify, /even when the verifier chose it/u);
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

    assert.match(text, /claims file/u, file);

    for (const state of ["re-checked", "unaffected", "unaddressed"]) {
      assert.ok(text.includes(`\`${state}\``), `${file}: ${state}`);
    }
  }

  const template = read(`${root}references/templates/verifier-brief.md`);
  assert.match(template, /fail-at-base comparison/u);
});

const guideStep = (guide: string, n: number) =>
  guide.split(new RegExp(`\\n${n}\\. `, "u"))[1]?.split(/\n\d+\. /u)[0] ?? "";

test("late fix guide rules", () => {
  const implement = read(`${root}references/verbs/implement.md`);
  const verify = read(`${root}references/verbs/verify.md`);

  for (const term of ["`late-fix:<commit>`", "`unaffected`"]) {
    assert.ok(
      guideStep(implement, 9).includes(term),
      `implement step 9: ${term}`
    );
  }

  for (const term of ["implement step 6", "no delivery step"]) {
    assert.ok(guideStep(verify, 5).includes(term), `verify step 5: ${term}`);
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

test("verify guide sets the assignment file, row ID lifecycle, gap closure, claims recovery, warnings and concern rulings by step", () => {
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
    "next `A<n>`",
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
    "REQ gaps",
    "`concern:<cycle>:C<n>`",
    "`ruling:concern:<cycle>:C<n>`",
    "accepted, rejected, duplicate or deferred",
  ]) {
    assert.ok(step6.includes(term), `step 6: ${term}`);
  }

  // The integrate record contract assembles the gap rows and warns with their IDs.
  const integrate = section(read(`${root}references/toolkit.md`), "integrate");
  assert.ok(
    integrate.includes(
      // NOTE: the integrate section documents the exact warning text the action emits.
      "`assembled not proved rows <ids>; stored in the record`"
    )
  );
  assert.doesNotMatch(step6, /append adds a `not proved` row/u);

  const implement = read(`${root}references/verbs/implement.md`);
  const step9 = implement.split(/\n9\. /u)[1]?.split(/\n10\. /u)[0] ?? "";
  assert.ok(step9.includes("`spec`"));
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

  // Documented envelope hint, stdin (-), inline flags and 4,096-byte inline guidance; the PowerShell stdin rule lives in hosts/windows.md.
  assert.match(toolkit, /\bhint\b[^\n]*ok:\s*true|ok:\s*true[^\n]*\bhint\b/iu);
  assert.doesNotMatch(toolkit, /\$OutputEncoding|Windows PowerShell/u);
  assert.match(toolkit, /4,096/u);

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

test("SKILL.md read rule loads the call table once and fetches help on demand or refusal", () => {
  const skill = read(`${root}SKILL.md`);
  assert.ok(skill.includes("help call table"));
  assert.ok(skill.includes("`help` field"));
  assert.ok(
    !skill.includes("before the first use in a run of each tool action")
  );
  assert.ok(!skill.includes("For each call read its action section"));
  assert.ok(
    !skill.includes(
      "for ledger calls also read the matching record-kind section"
    )
  );
});

const shippedTexts = (directory: string): string[] =>
  fs.readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const file = path.join(directory, entry.name);

    return entry.isDirectory()
      ? shippedTexts(file)
      : [fs.readFileSync(file, "utf-8")];
  });

const occurrences = (texts: readonly string[], needle: string) =>
  texts.reduce((total, text) => total + (text.split(needle).length - 1), 0);

test("fix bar: review rules link the quality bar, and each fix-bar line and criterion phrase occurs once in it", () => {
  // NOTE: the fix bar and its criterion phrases live once in the quality bar; a second shipped copy lets the rule fork between the host and the delegate prompt.
  const rules = read(`${root}references/review-rules.md`);
  // NOTE: heading split key for review-rules.md; the heading text is the section anchor, not a pinned rule.
  const scope = rules.split("## Rulings and fix scope")[1] ?? "";

  const step = scope.split("\n").find((line) => line.startsWith("2. "));

  assert.ok(step !== undefined, "step 2 exists");
  assert.ok(links(step).includes("templates/quality-bar.md#shared"));
  assert.match(step, /`fix: proposed`/u);
  assert.match(step, /`fix: alternative: <reason>`/u);
  assert.match(step, /steps 4–6/u);
  assert.doesNotMatch(rules, /leave the fix shape to the fixer/u);

  const bar = read(`${root}references/templates/quality-bar.md`);
  const shipped = shippedTexts("skills");

  for (const prefix of ["- Fix bar:", "- New-mechanism bar:"]) {
    const line = defined(
      bar.split("\n").find((text) => text.startsWith(prefix))
    );

    assert.equal(occurrences(shipped, line), 1, `${prefix} line occurs once`);
  }

  for (const phrase of [
    "removes the cause for every failing state",
    "smallest change that does so",
    "right document layer",
    // NOTE: each fix-bar phrase occurs once across shipped docs so the bar keeps one home.
    "each consumer of the touched text or code",
  ]) {
    assert.equal(occurrences(shipped, phrase), 1, `"${phrase}" occurs once`);
  }
});

test("toolkit review run names the Round-2+ packet and the stored packet field", () => {
  const toolkit = referenceDoc("toolkit");

  assert.ok(toolkit.includes("Round-2+"));
  assert.ok(toolkit.includes("`packet`"));
});

test("review rules state the step-back procedure once and the other references link to it", () => {
  // NOTE: each step-back trigger is stated once; a second copy lets references disagree on when a review must stop patching and rewrite.
  const rules = read(`${root}references/review-rules.md`);
  // NOTE: heading split key for review-rules.md; the heading text is the section anchor, not a pinned rule.
  const scope = rules.split("## Rulings and fix scope")[1] ?? "";
  const heading = "### Step-back procedure";
  const home = "review-rules.md#step-back-procedure";

  assert.equal(rules.split(heading).length, 2, "one procedure section");

  const stepBackText =
    (scope.split(heading)[1] ?? "").split(/\n#{2,3} /u)[0] ?? "";

  const everyReference = refs
    .map((ref) => read(`${root}references/${ref}.md`))
    .join("\n");

  for (const statement of [
    /one fact stated in several places/gu,
    /added a mechanism the artifact never grounded/gu,
    /requirement that the fixes cannot satisfy/gu,
    /wrong document layer/gu,
    // NOTE: each step-back trigger appears once across the references.
    /derived from its governing requirements and the accepted defects/gu,
    /final round with no accepted MUST/gu,
  ]) {
    assert.equal(
      [...everyReference.matchAll(statement)].length,
      1,
      `${statement.source} stated once across the references`
    );
    assert.match(stepBackText, new RegExp(statement.source, "u"));
  }

  for (const outcome of ["patch", "rewrite", "re-author", "user"]) {
    assert.ok(stepBackText.includes(`\`${outcome}\``), outcome);
  }

  const lines = scope.split("\n");
  const stepSeven = lines.find((line) => line.startsWith("7. ")) ?? "";

  assert.ok(links(stepSeven).includes("#step-back-procedure"), stepSeven);
  assert.doesNotMatch(stepSeven, /Rewrite each hot unit whole/u);

  const recurring =
    lines.find((line) => line.startsWith("Adjacent work")) ?? "";

  assert.ok(links(recurring).includes("#step-back-procedure"), recurring);

  assert.ok(
    links(read(`${root}references/verbs/plan.md`)).includes(`../${home}`)
  );

  const escalation =
    read(`${root}references/decision-frame.md`).split(
      "### Review escalation"
    )[1] ?? "";

  assert.match(escalation, /step-back/u);
  assert.ok(links(escalation).includes(home));
});

const referenceFile = (file: string) => read(`${root}references/${file}`);

test("merged rules keep one home", () => {
  // NOTE: each repeat once restated its home's rule; the home keeps it and the old file must not regrow it, or two copies drift. Needles are short fragments so rewording the home does not trip the check.
  const homes: [string, string, string, string][] = [
    [
      "review-rules.md",
      "plan and design only",
      "decision-frame.md",
      "only for plan and design reviews",
    ],
    [
      "decision-frame.md",
      "Obtain a user quote for any actual waiver",
      "decision-frame.md",
      "selection of xhigh/max",
    ],
    [
      "verbs/implement.md",
      "Waivers and manual-completion records must quote",
      "decision-frame.md",
      "selection of xhigh/max",
    ],
    [
      "verbs/verify.md",
      "commit fixes and verifier-added tests",
      "verbs/implement.md",
      "Commit verifier-added tests and fixes",
    ],
    [
      "verbs/verify.md",
      "A post-review re-check adds no tests",
      "verbs/implement.md",
      "Never re-check between rounds",
    ],
    [
      "worktree-cleanup.md",
      "Report every retained owned path",
      "worktree-cleanup.md",
      "Resolve owned retained paths",
    ],
    [
      "verbs/review.md",
      "worktree captures tracked and untracked",
      "toolkit.md",
      "Worktree captures HEAD",
    ],
    [
      "verbs/review.md",
      "Verify claims against intent and current source",
      "review-rules.md",
      "Verify every claim against current source",
    ],
    [
      "verbs/review.md",
      "Preserve prior findings, rulings",
      "review-rules.md",
      "Retain reviewed revision, scope",
    ],
    [
      "verbs/plan.md",
      "Settle the approval tuple",
      "decision-frame.md",
      "one approval tuple of spec hash",
    ],
    [
      "grounding.md",
      "resolve any symlinked cited path",
      "templates/explorer-brief.md",
      "symlinked path with `realpath`",
    ],
  ];

  for (const [oldFile, repeat, homeFile, home] of homes) {
    assert.ok(
      !referenceFile(oldFile).includes(repeat),
      `${oldFile} repeats: ${repeat}`
    );
    assert.ok(
      referenceFile(homeFile).includes(home),
      `${homeFile} lacks: ${home}`
    );
  }
});

test("flow defect repairs state and verifier disposable and refused-write rules", () => {
  const brief = read(`${root}references/templates/verifier-brief.md`);
  // NOTE: a refused report or claims write is a host limit, not a user decision, so the verifier returns the text inline and no ruling is requested.
  assert.match(brief, /disposable repositories/u);
  // NOTE: a refused write is a host limit, so the brief and the verify guide both state that no ruling is needed.
  assert.match(brief, /A refused write needs no user ruling/u);
  const verify = read(`${root}references/verbs/verify.md`);
  // NOTE: a refused write is a host limit, so the brief and the verify guide both state that no ruling is needed.
  assert.match(verify, /a refused write needs no user ruling/u);
});

test("verifier lanes guide and role table", () => {
  const verify = read(`${root}references/verbs/verify.md`);
  assert.ok(links(verify).includes("../verifier-lanes.md"));

  const lanes = read(`${root}references/verifier-lanes.md`);

  for (const phrase of [
    /one wave/u,
    /lowest-numbered/u,
    /`unknown`/u,
    /`not proved`/u,
    /`NEEDS_APPROVAL`/u,
    /lane directory/u,
    /orientation cost/u,
    /carried row/u,
  ]) {
    assert.match(lanes, phrase);
  }

  assert.ok(
    links(
      section(read(`${root}references/toolkit.md`), "brief verifier")
    ).includes("verifier-lanes.md")
  );

  const row = read(`${root}references/templates/delegation.md`)
    .split("\n")
    .find((line) => line.startsWith("- Utility worker"));

  assert.match(row ?? "", /launches nothing/u);
});

test("design increments route isolated sessions", () => {
  const design = read(`${root}references/verbs/design.md`);

  for (const term of [
    "session init",
    "increment ID",
    "dependency order",
    "landed",
    "Reconcile",
  ]) {
    assert.ok(design.includes(term), term);
  }
});

test("child launch inherits through the host brief and runs on every host without a handshake", () => {
  const providers = read(`${root}references/providers.md`);
  const design = read(`${root}references/verbs/design.md`);
  assert.match(
    read(`${root}references/hosts/claude.md`),
    /definition with `model: inherit`/u
  );
  assert.doesNotMatch(providers, /model: inherit/u);
  assert.match(providers, /host brief/u);
  assert.ok(links(providers).includes("toolkit.md#brief-orchestrator"));
  assert.ok(links(design).includes("../toolkit.md#brief-orchestrator"));
  assert.match(design, /`blocked`/u);
  assert.doesNotMatch(providers, /hand-fill/iu);
  assert.doesNotMatch(design, /hand-fill/iu);
});

test("agent prose outside host files has no mode-based access rule or child handshake", () => {
  const files = [
    `${root}SKILL.md`,
    ...markdown(`${root}references`).filter(
      (file) => !/\/(?:readme|hosts)\//u.test(file)
    ),
  ];

  for (const file of files) {
    assert.doesNotMatch(
      read(file),
      /capability-(?:ready|missing)|write-capable|read-only agent|agent type that can write|read-commands|handshake|CLI delegates stay read-only|Session `instructions` \|/iu,
      file
    );
  }

  assert.doesNotMatch(
    read(`${root}references/glossary.md`),
    /^\| (?:delegate|explorer) \|[^|\n]*read-only/imu
  );
});

test("design parent settles the approval tuple, opt-in and deviations", () => {
  const design = read(`${root}references/verbs/design.md`);

  for (const term of ["approval tuple", "opt-in", "deviation"]) {
    assert.ok(design.includes(term), term);
  }
});

test("writer review fix handoff preserves the integration boundary", () => {
  const guide = read(`${root}references/verbs/implement.md`);
  const fixes = read(`${root}references/review-fixes.md`);
  const skill = read(`${root}SKILL.md`);
  assert.ok(links(guide).includes("../review-fixes.md"));

  assert.doesNotMatch(fixes, /`?fix`? field/iu);
  assert.ok(links(fixes).includes("templates/quality-bar.md#shared"));

  const routing = defined(
    defined(skill.split("## Routing\n")[1]).split("\n## ")[0]
  );

  assert.match(
    routing,
    /remaining small integration fixes, standalone review fixes/iu
  );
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

const briefPart = (text: string, heading: string) =>
  text.split(`\n## ${heading}\n`)[1]?.split(/\n## /u)[0] ?? "";

test("verifier brief and verify prose cover screenshots, per-target claim IDs and the standalone summary", () => {
  const brief = read(`${root}references/templates/verifier-brief.md`);

  assert.doesNotMatch(briefPart(brief, "Proof standards"), /screenshot/u);

  const verify = read(`${root}references/verbs/verify.md`);

  const step = (n: number) =>
    verify.split(new RegExp(`\n${n}\\. `, "u"))[1]?.split(/\n\d\. /u)[0] ?? "";

  assert.doesNotMatch(
    step(3),
    /latest integration-target verification record/u
  );
  assert.ok(step(6).includes("`report render`"));
  assert.doesNotMatch(step(6), /\[[^\]]*report render[^\]]*\]\(/u);

  const manual = read(`${root}references/readme/verify.md`);

  for (const term of [
    "Grades:",
    "embedded screenshots",
    "`verification-summary.md`",
    "`report.txt`",
  ]) {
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

test("verifier brief states the ten proof standards and baseline rule with no URL", () => {
  const brief = read(`${root}references/templates/verifier-brief.md`);
  assert.doesNotMatch(brief, /https?:\/\//u);

  const standards = headingBody(brief, "Proof standards")
    .split("\n")
    .filter((line) => line.startsWith("- "));

  assert.equal(standards.length, 10);
  assert.match(brief, /checks passed/u);
  assert.match(brief, /baseline row/iu);
});

test("each preserved rule has one canonical home; review fix procedure and lightweight fix review keep one home", () => {
  const ref = (file: string) => read(`${root}references/${file}`);
  const skill = read(`${root}SKILL.md`);

  // Map correction: canonical home in grounding.md#check-and-recover; SKILL.md#routing owns the offload threshold and orchestrator-kept small map corrections.
  const grounding = ref("grounding.md");
  assert.match(
    grounding,
    /assigns a utility worker[^\n]*\[routing\]\(\.\.\/SKILL\.md#routing\) offload threshold/iu
  );
  assert.match(skill, /small map corrections/iu);
  assert.doesNotMatch(skill, /\|[^|\n]*,\s*map correction,\s*/iu);

  // Explorer write scope: canonical home in grounding.md#publish; other sites drop "read-only" on explorers.
  assert.doesNotMatch(ref("glossary.md"), /^\| explorer \|[^|\n]*read-only/imu);
  assert.doesNotMatch(skill, /Explorer[^\n]*\(read-only\)/iu);

  // Retained explorer follow-up: canonical home in SKILL.md#routing; grounding.md links it.
  assert.ok(links(grounding).includes("../SKILL.md#routing"));
  assert.doesNotMatch(
    grounding,
    // NOTE: the explorer follow-up rule has one home in SKILL.md#routing; grounding.md links it and must not restate it.
    /Ask a retained explorer a follow-up anytime, outside the limit/iu
  );

  // Cap, continuation, confirmation-only: saved round-1 cap in review-rules.md; coverage and toolkit link it.
  const rules = ref("review-rules.md");
  assert.match(rules, /saved round-1 cap/u);
  assert.doesNotMatch(rules, /configured cap/u);
  assert.ok(
    links(ref("review-coverage.md")).includes(
      "review-rules.md#review-provenance-and-applicability"
    )
  );
  assert.doesNotMatch(
    ref("review-coverage.md"),
    /when no accepted MUST or pending MUST rejection admits a round/u
  );
  const toolkit = ref("toolkit.md");
  assert.ok(
    links(toolkit).includes(
      "review-rules.md#review-provenance-and-applicability"
    )
  );
  // The confirmation-only predicate terms live in review run; review rules link them.
  assert.ok(section(toolkit, "review run").includes("`cap1`"));
  assert.doesNotMatch(rules, /below `cap1`/u);
  assert.doesNotMatch(
    toolkit,
    /report qualifying corrections as verified but not re-reviewed/u
  );

  // MUST-rejection delivery gate: canonical home in review-rules.md#rulings-and-fix-scope; toolkit and implement link it.
  assert.ok(links(toolkit).includes("review-rules.md#rulings-and-fix-scope"));
  assert.doesNotMatch(
    toolkit,
    /The same closure query gates report completion/u
  );
  const implement = ref("verbs/implement.md");
  assert.ok(
    links(implement).includes("../review-rules.md#rulings-and-fix-scope")
  );
  assert.doesNotMatch(
    implement,
    /pending or escalated confirmations block delivery and report completion/u
  );

  // Fix-interaction self-check and moved review-fix procedure.
  const reviewFixes = ref("review-fixes.md");
  const review = ref("verbs/review.md");
  assert.ok(
    links(reviewFixes).includes("review-rules.md#rulings-and-fix-scope")
  );
  assert.ok(links(reviewFixes).includes("templates/quality-bar.md#shared"));
  assert.ok(links(implement).includes("../review-fixes.md"));
  assert.doesNotMatch(implement, /worktree commit --review-fix/u);

  const fixRules = defined(rules.split("The orchestrator runs steps 1–3")[1]);

  const once = (needle: string) => {
    assert.equal(fixRules.split(needle).length - 1, 1, needle);
  };

  for (let n = 1; n <= 8; n += 1) {
    assert.match(fixRules, new RegExp(`^${n}${String.raw`\. `}`, "mu"));
  }

  for (const text of [
    "mode `inline`",
    "advisory",
    "`lint run --edit --fix-review-lite`",
    "`review run --note`",
  ]) {
    once(text);
  }

  // NOTE: the fix-review-lite task text lives in its template; each input slot and rule appears once there so a duplicate cannot hand the reviewer two values.
  const fixReviewLiteBrief = ref("templates/fix-review-lite-brief.md");

  for (const text of [
    "Relative paths resolve",
    "{{questions}}",
    "{{diffPath}}",
    "{{artifact}}",
    "{{spec}}",
    "{{citations}}",
    "{{unresolved}}",
    "Report only false citations",
  ]) {
    assert.equal(fixReviewLiteBrief.split(text).length - 1, 1, text);
  }

  // REQ-4 bounds reads to the diff, artifact, spec and consumer searches; codegraph returns source outside that bound.
  assert.doesNotMatch(fixReviewLiteBrief, /codegraph explore/u);
  assert.match(
    ref("toolkit.md"),
    /\| action \| brief fix-review-lite \| `brief fix-review-lite [^\n]*--host <platform>`/u
  );
  // Churn controls act before the next round: the fix-review-lite objective and the plan quality bar each carry one.
  assert.equal(
    fixReviewLiteBrief.split("deletes or narrows").length - 1,
    1,
    "consumer search sentence appears once"
  );

  const [planBar = ""] = defined(
    read(`${root}references/templates/quality-bar.md`).split("\n## plan\n")[1]
  ).split("\n## design\n");

  assert.equal(planBar.split("- Pins:").length, 2, "one Pins bullet in plan");
  assert.doesNotMatch(
    read(`${root}references/templates/plan.md`),
    /Own each golden or generated output/u
  );
  assert.match(reviewFixes, /self-check for code fixes/u);
  assert.match(review, /fix procedure/u);

  // Cleanup order: canonical home in worktree-cleanup.md; implement links it.
  assert.ok(links(implement).includes("../worktree-cleanup.md"));

  // Discard-work gate: canonical home in decision-frame.md#user-gate-boundaries; toolkit links it.
  assert.ok(links(toolkit).includes("decision-frame.md#user-gate-boundaries"));
  assert.doesNotMatch(
    toolkit,
    /Obtain user authority before discarded accepted work|obtain user authority when discarding work|authorize discarded work/u
  );

  // Standalone review adds no gate: canonical home in verbs/review.md; SKILL.md and spec-stage link it.
  assert.ok(links(skill).includes("references/verbs/review.md"));
  assert.doesNotMatch(skill, /Standalone review adds no approval gate/u);
  assert.ok(links(ref("spec-stage.md")).includes("verbs/review.md"));
  assert.doesNotMatch(
    ref("spec-stage.md"),
    /Standalone review settlement does not add an approval gate/u
  );

  // Read the whole spec: canonical home in spec-stage.md#readers-and-document-layers; verb guides link it.
  for (const verb of ["plan", "design", "review", "implement"]) {
    const text = ref(`verbs/${verb}.md`);
    assert.ok(
      links(text).includes("../spec-stage.md#readers-and-document-layers"),
      verb
    );
    assert.doesNotMatch(text, /read the whole|whole read/iu, verb);
  }

  // Never poll: canonical home in templates/delegation.md#await-and-continue; toolkit links it.
  assert.ok(
    links(toolkit).includes("templates/delegation.md#await-and-continue")
  );
  assert.doesNotMatch(
    toolkit,
    /never poll, sleep-loop, or reread output while it runs/u
  );

  // Native-slot procedure: canonical home in providers.md#native-slots; toolkit links it.
  assert.ok(links(toolkit).includes("providers.md#native-slots"));

  const nativeReplies =
    toolkit.split("## Native-slot replies")[1]?.split("\n## ")[0] ?? "";

  assert.doesNotMatch(
    nativeReplies,
    /Stop a timed-out handle before reporting it/u
  );

  // Writer plan read, affected checks and reply schema: canonical home in writer-brief.md.
  const planTemplate = ref("templates/plan.md");
  assert.doesNotMatch(
    planTemplate,
    /from its start through `## Task Map`, then only its own task/u
  );
  assert.doesNotMatch(
    planTemplate,
    /full checks of modified logical test files or known impacted consumers before aggregate/u
  );
  assert.ok(links(implement).includes("../templates/writer-brief.md"));
  assert.doesNotMatch(
    implement,
    /Their reply gives status, `reportPath`, a one-line summary and `concerns: <n>`/u
  );

  // Three fix rounds: canonical home in verbs/verify.md; implement links it.
  assert.ok(links(implement).includes("verify.md"));
  assert.doesNotMatch(implement, /count three fix rounds per issue/u);

  // Settled-section regeneration: canonical home in review-rules.md; templates/plan and templates/design link it.
  assert.ok(links(planTemplate).includes("../review-rules.md"));
  assert.doesNotMatch(
    planTemplate,
    /renders current findings and round links from the ledger after each review round and ruling/u
  );
  const designTemplate = ref("templates/design.md");
  assert.ok(links(designTemplate).includes("../review-rules.md"));
  assert.doesNotMatch(
    designTemplate,
    /regenerates the findings section from the ledger after each review round and ruling/u
  );

  // Diagnostics explorer use: readme/concepts.md states the host may use a research explorer for retro log investigation.
  const concepts = ref("readme/concepts.md");
  assert.match(concepts, /research explorer/iu);
  assert.doesNotMatch(concepts, /launches no subagent for it/u);

  // No Git writes: providers.md links quality-bar.md#shared.
  assert.ok(
    links(ref("providers.md")).includes("templates/quality-bar.md#shared")
  );
  assert.doesNotMatch(
    ref("providers.md"),
    /task writers edit only assigned paths and run no Git write commands/u
  );
});

test("implement links check run and toolkit records the evidence tree for tests removed in cleanup", () => {
  const implement = read(`${root}references/verbs/implement.md`);
  assert.ok(links(implement).includes("../toolkit.md#check-run"));
  assert.match(
    read(`${root}references/toolkit.md`),
    /verified at <tree>; tests removed in cleanup/u
  );
});

test("readmes state the spec confirm gate at every level", () => {
  const files = [
    "README.md",
    `${root}README.md`,
    `${root}references/readme/concepts.md`,
    `${root}references/readme/plan.md`,
    `${root}references/readme/design.md`,
    `${root}references/readme/implement.md`,
  ];

  for (const file of files) {
    const text = read(file);
    assert.doesNotMatch(text, /Approve spec at medium\+/iu, file);
    assert.doesNotMatch(
      text,
      /at (?:level )?`?medium`? and above[^.\n]*(?:approve|confirm) the spec/iu,
      file
    );
    assert.doesNotMatch(
      text,
      /at `?low`?[^.\n]*(?:shows you the spec|links the spec|shows the spec) at (?:the end|handoff)/iu,
      file
    );
  }

  for (const flow of ["plan", "design", "implement"]) {
    const text = read(`${root}references/readme/${flow}.md`);
    assert.match(text, /SpecGate\{"Confirm spec before/u, flow);
  }
});

test("only a subagent assigned a map may lint it", () => {
  const toolkit = read(`${root}references/toolkit.md`);
  const callTable = section(toolkit, "call table");
  assert.match(callTable, /assigned a map/u);

  const utilityRow =
    read(`${root}references/templates/delegation.md`)
      .split("\n")
      .find((line) => line.startsWith("- Utility worker")) ?? "";

  assert.ok(utilityRow.includes("`lint run`"));

  const concepts = read(`${root}references/readme/concepts.md`);
  assert.match(concepts, /assigned map/u);
});

test("skill prose and scripts stay host-neutral without subagentModels", () => {
  const skill = read(`${root}SKILL.md`);
  const providers = read(`${root}references/providers.md`);
  const toolkit = read(`${root}references/toolkit.md`);

  for (const [name, text] of [
    ["SKILL.md", skill],
    ["providers.md", providers],
    ["toolkit.md", toolkit],
  ] as const) {
    assert.doesNotMatch(
      text,
      /subagentModels/u,
      `${name} omits subagentModels`
    );
  }

  const launchSection =
    skill.split("## Launch and continue\n")[1]?.split("\n## ")[0] ?? "";

  assert.ok(launchSection.length > 0, "SKILL.md has Launch and continue");
  assert.doesNotMatch(
    launchSection,
    // eslint-disable-next-line eslint/prefer-named-capture-group -- positional groups are used by the assertion below.
    /\b(opencode|agy|claude|codex|copilot)\b/iu,
    "SKILL.md launch rule names no platform"
  );

  assert.doesNotMatch(
    providers,
    /host-sandboxed|dangerouslyDisableSandbox|excludedCommands/u,
    "providers.md omits host-sandboxed recovery"
  );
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

test("host files own host and OS rules, link only existing files and keep scripts free of them", () => {
  const hostFile = (name: string) => `${root}references/hosts/${name}.md`;

  for (const name of [
    "claude",
    "agy",
    "copilot",
    "opencode",
    "codex",
    "windows",
  ]) {
    const file = hostFile(name);
    assert.ok(fs.existsSync(path.join(OVERLAY_ROOT, file)), `${file} exists`);

    for (const link of links(read(file))) {
      if (/^[a-z][a-z0-9+.-]*:|^#/u.test(link)) {
        continue;
      }

      assert.ok(
        fs.existsSync(
          path.join(
            OVERLAY_ROOT,
            path.dirname(file),
            link.split("#")[0] ?? link
          )
        ),
        `${file} links ${link}`
      );
    }
  }

  const agy = read(hostFile("agy"));
  assert.match(agy, /TypeName: self/u);
  assert.match(agy, /closest/u);
  assert.doesNotMatch(
    agy,
    /flash_lite|`inherit`/u,
    "agy.md keeps no model list"
  );

  assert.match(
    read(hostFile("opencode")),
    /model: "<provider\/model>#<effort>"/u
  );
  assert.match(
    read(hostFile("claude")),
    /dangerouslyDisableSandbox[\s\S]*excludedCommands/u
  );
  assert.match(
    read(hostFile("windows")),
    /\$OutputEncoding = \[Text\.Encoding\]::UTF8/u
  );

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

test("cycle value guide and toolkit reference", () => {
  const verify = referenceFile("verbs/verify.md");
  const step3 = verify.split("3. **Choose cycle")[1]?.split("\n4. ")[0] ?? "";
  const implement = referenceFile("verbs/implement.md");
  const step9 = implement.split("\n9. ")[1]?.split("\n10. ")[0] ?? "";
  const toolkit = referenceFile("toolkit.md");
  const brief = section(toolkit, "brief verifier");
  const integrate = section(toolkit, "integrate");

  assert.match(step3, /with `cycle`, `checkoutPath`/u);
  assert.doesNotMatch(step3, /Start `focus` with `Cycle <n>`/u);
  assert.ok(step9.includes("`<cycle>`"));

  for (const term of ["`cycle`", "a wrong `cycle`", "malformed"]) {
    assert.ok(brief.includes(term), term);
  }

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

test("checks passed condition has one home in brief verifier", () => {
  const toolkit = section(referenceFile("toolkit.md"), "brief verifier");
  const verify = referenceFile("verbs/verify.md");
  const implement = referenceFile("verbs/implement.md");
  // NOTE: the condition's formula lives only in brief verifier; a guide that restates it drifts when the formula changes.
  assert.match(toolkit, /executed \+ reused > 0/u);

  for (const guide of [verify, implement]) {
    assert.ok(links(guide).includes("../toolkit.md#brief-verifier"));
    assert.doesNotMatch(
      guide,
      /executed > 0|no bound integration is targeted|zero.command runs|zero commands ran|executed-command condition/u
    );
  }
});

test("implement step 7 and 8 synchronize stale-test cleanup and shared testing bar", () => {
  const implement = read(`${root}references/verbs/implement.md`);

  const step7 =
    implement.split("7. Apply [shared]")[1]?.split("8. Review")[0] ?? "";

  const step8 = implement.split("8. Review")[1]?.split("9. When")[0] ?? "";
  assert.ok(
    step7.length > 0 && step8.length > 0,
    "implement steps 7 and 8 exist"
  );

  // The cleanup trigger moved into `brief test-cleanup`: it classifies the integration diff and records the doc-only skip itself, so the step names the result field and no longer spells the rule.
  assert.match(step7, /`brief test-cleanup`/u);
  assert.match(step7, /skipped: true/u);
  assert.doesNotMatch(step7, /values file/u);
  assert.doesNotMatch(step7, /git diff --name-only/u);
  // NOTE: absence check; `brief test-cleanup` appends the skip checkpoint itself, so step 7 must not name the call (toolkit.md documents it).
  assert.doesNotMatch(step7, /ledger append - --cleanup skip/u);
  assert.match(step7, /ledger append - --cleanup zero/u);

  // Pre-review handling of cleanup-flagged concerns (test-only helpers and uncovered/Check-pinned tier downgrades).
  assert.match(step7, /test-only/iu);
  assert.match(step7, /downgrade/iu);
  assert.match(step7, /worktree commit/u);

  // Code review enforces the identical testing bar and rejects restoration of bar-compliant pruning/downgrades.
  assert.match(step8, /identical|same/iu);
  assert.match(step8, /over-tiered|stale/iu);
  assert.match(step8, /downgrade/iu);
  assert.match(step8, /restor/iu);
});

// SECTION: One home per orchestrator rule

const templateDoc = (name: string) => referenceDoc(`templates/${name}`);

const guideLine = (text: string, lead: string) => {
  const line = text.split("\n").find((candidate) => candidate.includes(lead));
  assert.notEqual(line, undefined, `line containing ${lead}`);

  return line ?? "";
};

const headingBody = (text: string, heading: string) =>
  text.split(`## ${heading}\n`)[1]?.split("\n## ")[0] ?? "";

test("one home: --reuse precondition lives in check run", () => {
  // NOTE: the reuse precondition and its refusal terms live only in check run; a guide that restates them drifts from what the action verifies, and reuse across gitignored or external state would pass unproved.
  for (const guide of ["verbs/implement", "verbs/verify"]) {
    const text = referenceDoc(guide);

    assert.doesNotMatch(text, /gitignored files and external state/u, guide);
    assert.doesNotMatch(text, /commands\[\]/u, guide);
    assert.doesNotMatch(text, /--fresh/u, guide);
    assert.match(
      text,
      /`--reuse`[^\n]*\[precondition\]\(\.\.\/toolkit\.md#check-run\)/u,
      guide
    );
  }

  const checkRun = section(referenceDoc("toolkit"), "check run");

  for (const term of [
    "`--reuse`",
    // NOTE: check run owns the --reuse refusal terms; a restatement elsewhere would drift.
    "gitignored files and external state (services, DBs, env, clock)",
    "each reused command's source execution",
    "`commands[]` in `.state/evidence/<hex>.json`",
    ".state/evidence/commands/index/<cacheHex>.json",
    ".state/evidence/commands/<execId>.json",
    "`createdAt`, `command`, `tree`",
    // NOTE: check run owns the --reuse refusal terms; a restatement elsewhere would drift.
    "even when no criterion evidence record was written yet",
    // NOTE: check run owns the --reuse refusal terms; a restatement elsewhere would drift.
    "cannot be established for every selected command's source execution",
  ]) {
    assert.ok(checkRun.includes(term), term);
  }

  assert.equal(
    checkRun.match(/bypasses within-run per-command deduplication/gu)?.length,
    1,
    "the --fresh bypass has one statement"
  );
});

test("one home: implement order lives in the implement procedure", () => {
  const skill = read(`${root}SKILL.md`);

  // The verb guides own their branches; SKILL.md keeps no per-verb bullet.
  assert.doesNotMatch(
    skill,
    /^- `(?:review|design|plan|verify|implement)`(?: or `[a-z]+`)?:/mu
  );
  assert.ok(!links(skill).includes("references/verbs/implement.md#procedure"));
  assert.ok(
    !links(skill).includes(
      "references/review-rules.md#review-provenance-and-applicability"
    )
  );

  const procedure =
    referenceDoc("verbs/implement").split("## Interruption recovery")[0] ?? "";

  const order = [
    "[Land](../toolkit.md#worktree-land)",
    "Run [verification stage](verify.md)",
    "Run the test cleanup",
    "8. Review code",
    "9. When all review rounds settle",
    "11. Deliver the exact verified source",
    "Complete the [report](../toolkit.md#report-complete) after delivery",
    "clean owned worktrees under [worktree cleanup]",
  ].map((term) => procedure.indexOf(term));

  assert.ok(
    order.every((index) => index >= 0),
    String(order)
  );
  assert.deepEqual(
    order,
    order.toSorted((a, b) => a - b)
  );
});

test("one home: session entry lives in SKILL.md for every verb", () => {
  const skill = read(`${root}SKILL.md`);
  const invocation = skill.split("## Invocation\n")[1]?.split("\n## ")[0] ?? "";

  assert.ok(
    invocation.includes(
      "`session reactivate --session-dir <session> --host <platform>`"
    )
  );
  assert.ok(links(invocation).includes("references/toolkit.md#status-show"));

  const implement = referenceDoc("verbs/implement");
  assert.doesNotMatch(implement, /^## Session entry$/mu);
  assert.ok(
    !links(skill).includes("references/verbs/implement.md#session-entry")
  );
  assert.ok(
    headingBody(implement, "Interruption recovery").includes(
      "status show --resume"
    )
  );
});

test("one home: spec stage owns the design and plan artifact lifecycle", () => {
  const stage = referenceDoc("spec-stage");
  const lifecycle = headingBody(stage, "Artifact lifecycle");
  assert.ok(lifecycle !== "", "spec-stage.md has the artifact lifecycle");
  assert.ok(
    stage.indexOf("## Run level") < stage.indexOf("## Artifact lifecycle")
  );

  for (const target of [
    "toolkit.md#lint-run",
    "toolkit.md#bind",
    "#run-level",
    "review-rules.md",
    "verbs/review.md",
    "#revision-protocol",
    "toolkit.md#edit",
    "decision-frame.md",
  ]) {
    assert.ok(links(lifecycle).includes(target), target);
  }

  for (const verb of ["design", "plan"]) {
    const guide = referenceDoc(`verbs/${verb}`);
    const body = guide.split("\n## ")[0] ?? "";
    assert.ok(
      links(body).includes("../spec-stage.md#artifact-lifecycle"),
      `${verb} links the lifecycle`
    );

    for (const moved of [
      "../toolkit.md#lint-run",
      "../toolkit.md#bind",
      "../spec-stage.md#revision-protocol",
      "../toolkit.md#edit",
    ]) {
      assert.ok(!links(body).includes(moved), `${verb}: ${moved}`);
    }
  }
});

test("one home: native writer write boundary lives in the delegation template and quality bar", () => {
  const skill = read(`${root}SKILL.md`);

  assert.doesNotMatch(skill, /Native writers edit only assigned paths/u);
  assert.ok(
    links(skill).includes("references/templates/quality-bar.md#shared")
  );
  assert.match(
    templateDoc("delegation"),
    /Writer \(Coding[^\n]*writes assigned task paths/u
  );
  assert.ok(templateDoc("quality-bar").includes("Run no Git write commands"));
});

test("one home: broken-citation fail-closed lives in lint run and review run", () => {
  for (const guide of ["verbs/plan", "verbs/design"]) {
    const text = referenceDoc(guide);

    assert.doesNotMatch(text, /broken-citation/u, guide);
    assert.ok(
      links(text).includes("../spec-stage.md#artifact-lifecycle"),
      guide
    );
  }

  const lifecycle = headingBody(
    referenceDoc("spec-stage"),
    "Artifact lifecycle"
  );

  assert.doesNotMatch(lifecycle, /broken-citation/u);
  assert.ok(links(lifecycle).includes("toolkit.md#lint-run"));
  assert.ok(links(lifecycle).includes("verbs/review.md"));

  assert.ok(
    links(referenceDoc("verbs/review")).includes("../toolkit.md#review-run")
  );

  const toolkit = referenceDoc("toolkit");

  assert.ok(section(toolkit, "lint run").includes("`broken-citation`"));
  assert.ok(section(toolkit, "review run").includes("`broken-citation`"));
});

test("one home: context-map sourcing lives in grounding check and recover", () => {
  const plan = referenceDoc("verbs/plan");
  const design = referenceDoc("verbs/design");

  for (const [name, text] of [
    ["plan", plan],
    ["design", design],
  ] as const) {
    assert.doesNotMatch(
      text,
      /spec-phase map|scope delta|current phase map|current design-phase map/u,
      name
    );
    assert.ok(links(text).includes("../grounding.md#check-and-recover"), name);
  }

  const recover = headingBody(referenceDoc("grounding"), "Check and recover");

  for (const term of [
    "spec-phase map",
    "scope delta",
    "current phase map",
    "either is absent",
  ]) {
    assert.ok(recover.includes(term), term);
  }
});

test("one home: two writers never share a worktree lives in the delegation template", () => {
  const implement = referenceDoc("verbs/implement");

  assert.doesNotMatch(implement, /do not run two writers/u);
  assert.doesNotMatch(implement, /not a second writer/u);
  assert.ok(
    links(implement).includes("../templates/delegation.md#two-writers")
  );

  // NOTE: implement links to the write-isolation rule in the delegation template; the sentence must stay there.
  assert.ok(
    headingBody(templateDoc("delegation"), "Two writers").includes(
      // NOTE: the one-home pin: the sentence must stay in the delegation template, which implement links.
      "Two writers never share a worktree"
    )
  );
});

test("one home: test cleanup runs only its edited test files in the cleanup brief", () => {
  const implement = referenceDoc("verbs/implement");

  assert.doesNotMatch(implement, /runs only its edited test files/u);
  assert.ok(links(implement).includes("../templates/test-cleanup-brief.md"));
  assert.match(templateDoc("test-cleanup-brief"), /edited test files/u);
});

test("one home: verify reads the spec stage by section and the scope line has its own heading", () => {
  const verify = referenceDoc("verbs/verify");
  const stage = referenceDoc("spec-stage");
  const verifyLinks = links(verify);

  assert.ok(!verifyLinks.includes("../spec-stage.md"), "no whole-file read");

  for (const anchor of [
    "readers-and-document-layers",
    "scope",
    "resolve-and-author",
  ]) {
    assert.ok(verifyLinks.includes(`../spec-stage.md#${anchor}`), anchor);
  }

  assert.ok(stage.indexOf("## Scope") < stage.indexOf("## Resolve and author"));

  const scopeLinks = links(headingBody(stage, "Scope"));
  assert.ok(scopeLinks.includes("templates/spec.md"));
  assert.ok(scopeLinks.includes("review-rules.md#intent-and-findings"));
});

test("one home: verifier approval classification lives in the verifier brief", () => {
  const verify = referenceDoc("verbs/verify");

  assert.doesNotMatch(verify, /Read-only calls|Persistent or shared state/u);
  assert.ok(
    links(verify).includes("../templates/verifier-brief.md#proof-standards")
  );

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

test("one home: landing a finished task is one call in the implement procedure", () => {
  const implement = referenceDoc("verbs/implement");
  const procedure = implement.split("## Interruption recovery")[0] ?? "";
  const step = guideLine(procedure, "5. Inspect the actual delta");

  assert.ok(links(step).includes("../toolkit.md#worktree-land"));
  assert.match(step, /`worktree continue`/u);
  assert.match(step, /`check run --task <task>`/u);

  assert.match(
    guideLine(headingBody(implement, "Step reads"), "| Land tasks"),
    /\| `help worktree land` \|/u
  );
});

test("one home: plan and design fix batches name the two combined forms in the edit-first order", () => {
  const rules = referenceDoc("review-rules");

  const item =
    rules.split(/^8\. /mu)[1]?.split("\n\nFor code and integration fixes")[0] ??
    "";

  assert.ok(item.length > 0, "item 8 exists");
  assert.doesNotMatch(item, /brief fix-review-lite/u);
  assert.doesNotMatch(item, /--host/u);

  const order = [
    "`lint run --edit --fix-review-lite`",
    "launch it on its",
    "`review run --note`",
    "`ledger append`",
  ].map((term) => item.indexOf(term));

  assert.ok(
    order.every((index) => index >= 0),
    String(order)
  );
  assert.deepEqual(
    order,
    order.toSorted((a, b) => a - b)
  );
});

test("every resume route has an action, the recovery section explains each single-word action, its exception rows name known reasons once, and no outside-review remains", () => {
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

  assert.ok(
    prose.includes("at its procedure step"),
    "default rule for reasons without a row"
  );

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

  for (const file of listOverlayFiles("skills/dispatch")) {
    if (read(file).includes("outside-review")) {
      errors.push(`outside-review remains in ${file.replaceAll("\\", "/")}`);
    }
  }

  assert.deepEqual(errors, []);
});

test("toolkit contract: brief explorer documents its outputPath and invalid-input refusal, and review prose links its canonical owners", () => {
  const toolkit = read(`${root}references/toolkit.md`);
  const explorer = section(toolkit, "brief explorer");

  assert.ok(explorer.includes("`outputPath`"));
  assert.ok(explorer.includes("`invalid-input`"));

  const reviewRun = section(toolkit, "review run");

  for (const target of [
    "review-coverage.md#failed-slot-coverage",
    "review-rules.md#review-provenance-and-applicability",
    "review-rules.md#rulings-and-fix-scope",
    "decision-frame.md#review-escalation",
  ]) {
    assert.ok(links(reviewRun).includes(target), `review run links ${target}`);
  }

  const ledger =
    toolkit.split("## Ledger records\n")[1]?.split("\n## ")[0] ?? "";

  for (const target of [
    "review-rules.md#step-back-procedure",
    "review-coverage.md#failed-slot-coverage",
    "decision-frame.md#review-escalation",
  ]) {
    assert.ok(links(ledger).includes(target), `ledger links ${target}`);
  }

  assert.doesNotMatch(
    reviewRun,
    /An open rejection escalation blocks launches while/u
  );
});

test("base orchestrator layer bootstraps once, separates the tiers and scopes base writes", () => {
  const skill = read(`${root}SKILL.md`);

  const block = (heading: string) =>
    skill.split(`## ${heading}\n`)[1]?.split("\n## ")[0] ?? "";

  const base = block("Base orchestrator layer");
  assert.ok(base !== "", "SKILL.md has the base orchestrator layer");
  assert.ok(
    skill.indexOf("## Invocation") <
      skill.indexOf("## Base orchestrator layer") &&
      skill.indexOf("## Base orchestrator layer") <
        skill.indexOf("## Tool loop"),
    "the base layer precedes the verb branches"
  );

  // Invocation: no default verb; verb guides load only for a named verb.
  assert.ok(links(skill).includes("references/verbs/design.md"));

  for (const retired of [
    // oxlint-disable-next-line eslint/no-inline-comments -- the stale-reference check reads its marker from the token line
    /default `ask`|verbs\/ask\.md|`ask run`/u, // retired verb
  ]) {
    assert.doesNotMatch(skill, retired);
  }

  // NOTE: the session bootstrap, doctor hand-off and blocker rule each appear once so a second copy cannot drift from the first.
  for (const phrase of [
    // NOTE: the session bootstrap sentence appears once so a second copy cannot drift.
    "Start every run with one `node <skills-dir>/dispatch/scripts/dispatch.ts session init",
    "from its `doctor`",
    "On `doctor.ok: false` outside self-build or recovery",
    "re-assess it after grounding",
  ]) {
    assert.equal(skill.split(phrase).length - 1, 1, phrase);
  }

  assert.doesNotMatch(
    skill,
    // eslint-disable-next-line eslint/prefer-named-capture-group -- alternation only.
    /\b(?:claude|agy|copilot|opencode|codex)\b|`brief fix-review-lite`|verified host/iu,
    "SKILL.md names no host, host branch or per-action --host list"
  );

  // NOTE: each offload-guard principle lives once in Routing and each launch/continuation principle once in delegation.md, so edits cannot leave two diverging copies.
  const routing = block("Routing");
  const launch = read(`${root}references/templates/delegation.md`);
  const launchPointer = block("Launch and continue");

  assert.match(launchPointer, /host brief/u);
  assert.ok(launchPointer.length < 300, "Launch and continue stays a pointer");

  for (const [text, phrase] of [
    [routing, "known mechanical edit"],
    [routing, "Delegate reading on uncertainty"],
    [routing, "launched in one turn"],
    [routing, "distilled, cited reply"],
    [routing, "5 files or 20 KB"],
    [routing, "(estimate, not a measured check)"],
    [
      routing,
      // NOTE: single-home pin for the serial-dependence and shared-state guard.
      "never parallelize related failures, unknown root causes or shared mutable state",
    ],
    [routing, "brief split rule"],
    [
      routing,
      // NOTE: single-home pin for orchestrator-owned work staying on the orchestrator at any size.
      "Orchestrator-owned work stays with the orchestrator at any size",
    ],
    [routing, "orchestrator reads what it rules on"],
    [routing, "brief explorer"],
    [routing, "8,192 UTF-8 bytes"],
    [routing, "rewriting no map"],
    // NOTE: single-home pins for the no-launch-tool fallback and replies as claims.
    [launch, "do the work yourself and say so in your reply"],
    [launch, "verify load-bearing claims at source"],
    [launch, "Request fresh context without parent history"],
    [launch, "owned paths named"],
    [launch, "never repeat workspace rule files"],
    [launch, "return early or ask"],
    // NOTE: single-home pin for the universal follow-up continuation rule.
    [launch, "Continue any retained agent with a concise targeted reaction"],
    // NOTE: single-home pin for the never-overwrite continuation invariant.
    [launch, "never overwrite an existing `replyPath`, `reportPath` or map"],
    [launch, "or for a new review round"],
    // NOTE: each launch rule appears once in delegation.md.
    [launch, "on `delegate run` and `review run` (every round)"],
  ] as const) {
    assert.ok(text.includes(phrase), phrase);

    if (text === launch) {
      assert.ok(!skill.includes(phrase), `${phrase} stays out of SKILL.md`);
    } else {
      assert.equal(skill.split(phrase).length - 1, 1, `${phrase} stated once`);
    }
  }
});

test("launch rules have a single home in delegation.md", () => {
  const home = `${root}references/templates/delegation.md`;
  const delegation = read(home);

  // Platform-parameter mappings in host files are different sentences, so they are no copies.
  const rules = [
    // NOTE: pins the sentence that delegation.md owns, so a second copy fails.
    "launch every native subagent, explorer, utility worker, writer and voice exactly as the result's `launchAs` line states: try configured models in order, never substitute or inherit otherwise",
    "Give each subagent a self-contained brief",
    // NOTE: pins the sentence that delegation.md owns, so a second copy fails.
    "Await completion notices; never poll status, reread outputs or sleep-loop while work runs.",
    // NOTE: pins the sentence that delegation.md owns, so a second copy fails.
    "Continue any retained agent with a concise targeted reaction",
    // NOTE: pins the sentence that delegation.md owns, so a second copy fails.
    "Treat replies as claims and verify load-bearing claims at source.",
    // NOTE: pins the sentence that delegation.md owns, so a second copy fails.
    "When you have no tool to launch a subagent, do the work yourself and say so in your reply.",
    "a nested explorer launches nothing",
    "Two writers never share a worktree.",
    // NOTE: pins the sentence that delegation.md owns, so a second copy fails.
    "A utility worker under a writer is not a second writer.",
    // NOTE: pins the sentence that delegation.md owns, so a second copy fails.
    "If the host cannot apply the launch, report a blocker with retained evidence",
  ];

  for (const rule of rules) {
    assert.ok(delegation.includes(rule), `delegation.md holds: ${rule}`);
  }

  const elsewhere = listOverlayFiles("skills/dispatch").flatMap((file) => {
    const normalized = file.replaceAll("\\", "/");

    return normalized !== home &&
      !normalized.startsWith(`${root}references/readme/`) &&
      /\.(?:md|ts)$/u.test(normalized)
      ? [normalized]
      : [];
  });

  assert.ok(elsewhere.length > 20, "the scan covers the skill sources");

  const copies = elsewhere.flatMap((file) => {
    const text = read(file);

    return rules.flatMap((rule) =>
      text.includes(rule) ? [`${file}: ${rule}`] : []
    );
  });

  assert.deepEqual(copies, [], "no launch rule has a second copy");

  assert.doesNotMatch(
    read(`${root}references/templates/explorer-brief.md`),
    /launch tool|tool to launch/iu,
    "explorer-brief.md holds no launch-tool sentence"
  );
});

test("references take launches from the session doctor and host rules from host files", () => {
  const grounding = referenceDoc("grounding");
  assert.match(grounding, /session doctor's `utility` entry/u);

  for (const retired of [
    // oxlint-disable-next-line eslint/no-inline-comments -- the stale-reference check reads its marker from the token line
    /ground before `ask`|doctor run --session/u, // retired verb
  ]) {
    assert.doesNotMatch(grounding, retired);
  }

  const providers = referenceDoc("providers");

  const child =
    providers.split("## Child orchestrators\n")[1]?.split("\n## ")[0] ?? "";

  assert.doesNotMatch(child, /session `instructions`|verified host/u);

  const stage = referenceDoc("spec-stage");

  for (const retired of [
    // oxlint-disable-next-line eslint/no-inline-comments -- the stale-reference check reads its marker from the token line
    /Ask needs no spec/u, // retired verb
  ]) {
    assert.doesNotMatch(stage, retired);
  }

  const design = referenceDoc("verbs/design");
  assert.doesNotMatch(design, /verified host|Unverified hosts/u);

  const toolkit = referenceDoc("toolkit");
  assert.ok(toolkit.includes("<!-- GENERATED: action:delegate-run -->"));
  const init = section(toolkit, "session init");

  for (const term of [
    "reused:<boolean>, instructions, doctor}",
    "`<session>/.state/briefs/host.md`",
    "naming only that file",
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
    // NOTE: doctor run documents its refusal reasons in rank order.
    "`integrity-fault`, `integrity-drift`, `ledger-corrupt` or `fault`, `config-invalid`, then `probe-failed`",
  ]) {
    assert.ok(doctor.includes(term), term);
  }

  // NOTE: `probe-failed` ranks last so a probe failure never hides an integrity, ledger or config fault.
  assert.match(doctor, /only when no higher-ranked reason applies/u);
  // NOTE: session commands own `instructions`, so the doctor run contract names no such field.
  assert.doesNotMatch(doctor, /`instructions`/u);
});

// SECTION: Slimmed references keep every obligation

test("slimmed references keep obligations and their moved formulas live in review run", () => {
  // NOTE: provider lifecycle numbers, the runner ADR and the review-run formulas each have one home; a silent edit would desync the runner or reopen a duplicate copy.
  const frame = referenceDoc("decision-frame");
  const triggers = section(frame, "Other triggers");
  // NOTE: header regex of the decision-frame trigger table; the test asserts the table keeps its columns.
  assert.match(triggers, /^\| Trigger \| Present \| Recommend and rule \|$/mu);

  for (const trigger of [
    "Intent finding",
    // NOTE: trigger label cell of the decision-frame trigger table; the test asserts each trigger row exists.
    "Writer scope request",
    "Red baseline",
    "Failed task",
    "Optional findings",
    "Concerns",
  ]) {
    assert.ok(
      triggers.split("\n").some((row) => row.startsWith(`| ${trigger} |`)),
      trigger
    );
    assert.doesNotMatch(frame, new RegExp(`^### ${trigger}$`, "mu"), trigger);
  }

  assert.ok(links(triggers).includes("review-rules.md#intent-and-findings"));
  assert.ok(links(triggers).includes("toolkit.md#manual-complete"));
  assert.match(triggers, /not a pass or a criterion waiver/u);
  assert.match(triggers, /user selection authorizes adjacent work/iu);

  const escalation = section(frame, "Review escalation");
  assert.ok(links(escalation).includes("toolkit.md#escalation"));
  assert.doesNotMatch(frame, /key: "ceiling:<review>:<ceiling>:resolved"/u);
  assert.ok(
    links(escalation).includes(
      "review-rules.md#review-provenance-and-applicability"
    )
  );

  const providers = referenceDoc("providers");

  for (const term of [
    "60 s",
    "180 s",
    "120 s",
    // NOTE: providers.md owns this stall and recovery rule; the pin keeps the sentence in place (presence check, not a count).
    "Claude and Antigravity are never idle-stopped",
    // NOTE: providers.md owns this stall and recovery rule; the pin keeps the sentence in place (presence check, not a count).
    "resumes an unfinished CLI slot in its saved session",
    "Claude Code CLI 2.1.323",
    "GitHub Copilot CLI 1.0.106",
    "`--standalone`",
    "upgrade to a supported v2 binary",
    "`OPENCODE_CONFIG_CONTENT` is refused",
    "never edits global OpenCode settings",
    "`taskkill`",
    "lifecycle failure",
    // NOTE: providers.md owns this stall and recovery rule; the pin keeps the sentence in place (presence check, not a count).
    "retain the worktree and inspect the reported blocker before cleanup",
    "[partial cleanup recovery](worktree-cleanup.md)",
    "do not kill shared or unrelated services",
  ]) {
    assert.ok(providers.includes(term), term);
  }

  assert.doesNotMatch(providers, /deadline − 5 min|up to three times/u);

  const adr = "docs/decisions/0021-provider-runner-lifecycle.md";
  assert.ok(fs.existsSync(path.join(OVERLAY_ROOT, adr)), adr);

  const runner = fs.existsSync(path.join(OVERLAY_ROOT, adr)) ? read(adr) : "";
  assert.match(runner, /deadline − 5 min/u);
  assert.ok(
    links(runner).includes("../../skills/dispatch/references/providers.md")
  );

  assert.match(
    read("docs/decisions/0014-ground-first-intent-and-evidence-based-level.md"),
    /nest when the expected reading exceeds 75% of the platform token limit/u
  );

  const rules = referenceDoc("review-rules");
  const reviewRun = section(referenceDoc("toolkit"), "review run");
  assert.ok(links(rules).includes("toolkit.md#review-run"));
  assert.doesNotMatch(
    rules,
    /same\(prevRound, captured\)|\+ 2 \+ 2|first non-reserve slot/u
  );

  for (const term of [
    "`same(prevRound, captured)`",
    "`requests.length > 0`",
    // NOTE: review run owns the slot-cap formula and fallback slot; other references link to it.
    "the round-1 cap + 2 + 2 per user-resolved grant",
    // NOTE: review run owns the slot-cap formula and fallback slot; other references link to it.
    "the first non-reserve slot of the previous round's saved roster",
  ]) {
    assert.ok(reviewRun.includes(term), term);
  }
});

test("deputy role: SKILL.md owns the decision classes and the frame keeps gates, deviation rule, ruling report and edit summary", () => {
  const skill = read(`${root}SKILL.md`);
  const frame = referenceDoc("decision-frame");

  const gates =
    frame.split("## User Gate Boundaries\n")[1]?.split("\n## ")[0] ?? "";

  const role = skill.split("# Dispatch\n")[1]?.split("\n## ")[0] ?? "";

  assert.doesNotMatch(skill, /Never invent decisions/u);
  assert.notEqual(role, "", "role passage exists");

  for (const decision of [
    "repairs",
    "review rulings",
    "non-intent plan/design edits",
    "scope additions inside approved REQs",
    "plan triggers",
    "REQ deviations",
  ]) {
    assert.ok(role.includes(decision), decision);
  }

  assert.ok(
    links(role).includes("references/decision-frame.md#user-gate-boundaries")
  );
  assert.ok(links(role).includes("references/spec-stage.md#approval"));
  assert.match(role, /Decision Frame/u);
  assert.match(role, /next user update/u);

  // The classes live in SKILL.md only; the frame links back.
  assert.doesNotMatch(frame, /Technical repairs, review adjudication/u);
  assert.ok(links(gates).includes("../SKILL.md#dispatch"));

  assert.match(gates, /`deviation:REQ-<n>`/u);
  assert.match(gates, /smallest measured fix/u);
  assert.match(gates, /replace-only/u);
  assert.match(gates, /`inspect`/u);
  assert.match(gates, /summariz\w+ the edit[^\n]*resulting hash/u);

  const report = section(frame, "Ruling report");
  assert.match(report, /```markdown/u);
  assert.match(report, /Verified facts/u);

  const trouble = read(`${root}references/readme/troubleshooting.md`);
  assert.match(trouble, /auto-mode classifier[^|\n]*`ledger append`/u);
  assert.match(trouble, /exact record or hash/u);
});

test("evidence classes: the plan template and field notes route check, inspect and review, and the delivery docs name the inspection ruling", () => {
  const plan = templateDoc("plan");
  const notes = templateDoc("plan-field-notes");

  assert.match(plan, /Evidence: <red\|check\|inspect\|review>/u);
  assert.match(plan, /Review is required for inspect and review/u);

  const choice = guideLine(plan, "- Evidence class:");

  for (const term of [
    "`check`",
    "`inspect`",
    "`review`",
    "`inspection:SC<n>`",
  ]) {
    assert.ok(choice.includes(term), `plan evidence class: ${term}`);
  }

  assert.match(choice, /manual-complete/u);
  assert.match(
    guideLine(notes, "- Inspect and review:"),
    /`inspect`[^\n]*`review`/u
  );
  assert.match(
    guideLine(notes, "a review-only criterion still completes"),
    /`inspection:SC<n>`/u
  );

  for (const [doc, text] of [
    ["walkthrough template", templateDoc("walkthrough")],
    ["increment brief", templateDoc("increment-orchestrator-brief")],
    ["implement guide", referenceDoc("verbs/implement")],
  ] as const) {
    assert.match(text, /inspection ruling|Inspected|`inspection:SC<n>`/u, doc);
  }

  const implement = referenceDoc("verbs/implement").replaceAll("\r\n", "\n");

  assert.match(
    guideLine(implement, "| `inspection-pending` |"),
    /`ledger append`[^|]*stale/u
  );
});

test("plan triggers: cost, size and scope triggers name an orchestrator ruling with a report and write no user stop", () => {
  for (const [name, doc] of [
    ["plan template", templateDoc("plan")],
    ["plan field notes", templateDoc("plan-field-notes")],
  ] as const) {
    const lines = doc.replaceAll("\r\n", "\n").split("\n");
    const start = lines.findIndex((line) => line.startsWith("- Triggers:"));

    assert.notEqual(start, -1, `${name} has trigger guidance`);

    // The guidance line limits user stops to user-gate classes; the indented lines under it are the trigger examples.
    const guidance = lines[start] ?? "";

    assert.match(guidance, /orchestrator ruling/u, name);
    assert.match(
      guidance,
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
      assert.match(example, /orchestrator rules[^\n]*reports/u, example);
      assert.doesNotMatch(
        example,
        /\b(?:stop|ask|escalate|pause|wait|user)\b/iu,
        example
      );
    }
  }
});
