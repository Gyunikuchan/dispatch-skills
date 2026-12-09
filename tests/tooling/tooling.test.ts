import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import {
  checkGlossaryMeanings,
  checkTerms,
} from "../../scripts/check-terms.ts";
import { toolingRoot } from "../../scripts/cli-args.ts";
import { hashes } from "../../scripts/generate-hashes.ts";
import { validateConfigs } from "../../scripts/validate-configs.ts";
import { defined } from "../helpers/guards.ts";

const tempDir = () => fs.mkdtempSync(path.join(os.tmpdir(), "tooling-"));

const REPO_ROOT = path.resolve(import.meta.dirname, "..", "..");

const writeTerminologyFixture = (
  root: string,
  options: {
    glossary?: string;
    skill?: string;
    readme?: string | null;
    agents?: string | null;
  } = {}
) => {
  const skillDir = path.join(root, "skills/dispatch");
  fs.mkdirSync(path.join(skillDir, "references"), { recursive: true });
  fs.writeFileSync(
    path.join(skillDir, "references/glossary.md"),
    options.glossary ??
      "| Term | Banned synonym |\n|---|---|\n| subagent | sub-agent |\n"
  );
  fs.writeFileSync(
    path.join(skillDir, "SKILL.md"),
    options.skill ?? "Clean prose.\n"
  );

  if (options.readme !== null) {
    fs.writeFileSync(path.join(root, "README.md"), options.readme ?? "");
  }

  if (options.agents !== null) {
    fs.writeFileSync(path.join(root, "AGENTS.md"), options.agents ?? "");
  }
};

// SECTION: Hashes

test("root-aware hash fixture recognizes contract and catches drift", () => {
  const root = tempDir();
  const skill = path.join(root, "skills/dispatch");

  fs.mkdirSync(skill, { recursive: true });
  fs.writeFileSync(path.join(skill, "SKILL.md"), "contract");
  hashes(root);
  assert.deepEqual(hashes(root, true), []);
  fs.writeFileSync(path.join(skill, "SKILL.md"), "changed");
  assert.match(hashes(root, true).join(","), /SKILL\.md/u);
  hashes(root);
  assert.deepEqual(hashes(root, true), []);
  assert.deepEqual(
    Object.keys(
      // eslint-disable-next-line typescript/no-unsafe-argument -- fixture/mock boundary: values are validated by helpers before use.
      JSON.parse(
        fs.readFileSync(path.join(skill, "skill-hashes.json"), "utf-8")
      )
    ),
    ["SKILL.md"]
  );
});

test("a corrupt package.json fails hash generation instead of dropping the version", () => {
  const root = tempDir();
  const skill = path.join(root, "skills/dispatch");

  fs.mkdirSync(skill, { recursive: true });
  fs.writeFileSync(path.join(skill, "SKILL.md"), "contract");
  fs.writeFileSync(path.join(root, "package.json"), "{");
  assert.throws(() => hashes(root), SyntaxError);
  assert.equal(fs.existsSync(path.join(skill, "skill-hashes.json")), false);
});

// SECTION: Root resolution

test("toolingRoot defaults and requires a directory value", () => {
  assert.equal(toolingRoot([]), ".");
  assert.equal(toolingRoot(["--check"]), ".");
  assert.equal(toolingRoot(["--check", "--root", "."]), ".");

  for (const args of [
    ["--root"],
    ["--root", "--check"],
    ["--check", "--root"],
  ]) {
    assert.throws(
      () => toolingRoot(args),
      /--root requires a directory value/u
    );
  }
});

// SECTION: Terminology

test("root-aware terminology fixture reports actionable paths while skipping code and glossary", () => {
  const root = tempDir();
  writeTerminologyFixture(root, {
    skill: "Use a sub-agent.\n`sub-agent`\n```\nsub-agent\n```\n",
  });
  const errors = checkTerms(root);
  assert.equal(errors.length, 1);
  assert.match(defined(errors[0]), /SKILL\.md:1.*subagent/u);
});

test("checkTerms scans dispatch README, readme docs, root README.md, and AGENTS.md while skipping .agents, docs/decisions, and glossary", () => {
  const root = tempDir();
  writeTerminologyFixture(root, {
    glossary:
      "| Term | Banned synonym |\n|---|---|\n| subagent | sub-agent |\n| orchestrator | master agent |\n",
    readme: "Keep a master agent here.\n",
    agents: "Use sub-agent notes.\n",
  });
  const skillDir = path.join(root, "skills/dispatch");
  fs.mkdirSync(path.join(skillDir, "references/readme"), { recursive: true });
  fs.writeFileSync(
    path.join(skillDir, "README.md"),
    "Avoid sub-agent wording.\n"
  );
  fs.writeFileSync(
    path.join(skillDir, "references/readme/guide.md"),
    "Avoid master agent wording.\n"
  );

  // Ignored trees must never trigger errors.
  fs.mkdirSync(path.join(root, ".agents/skills/demo"), { recursive: true });
  fs.writeFileSync(
    path.join(root, ".agents/skills/demo/SKILL.md"),
    "Legacy sub-agent and provider wording.\n"
  );
  fs.mkdirSync(path.join(root, "docs/decisions"), { recursive: true });
  fs.writeFileSync(
    path.join(root, "docs/decisions/0001-archival.md"),
    "Archival provider and delegate wording.\n"
  );

  const reported = checkTerms(root)
    .map((error) => {
      const match = /^(?<file>.+?):(?<line>\d+): /u.exec(error);

      return `${path
        .relative(root, defined(match?.groups?.["file"]))
        .replaceAll("\\", "/")}:${defined(match?.groups?.["line"])}`;
    })
    .toSorted();

  assert.deepEqual(reported, [
    "AGENTS.md:1",
    "README.md:1",
    "skills/dispatch/README.md:1",
    "skills/dispatch/references/readme/guide.md:1",
  ]);
});

test("checkTerms fails closed when root README.md or AGENTS.md is absent or unreadable and passes on empty root files", () => {
  const emptyRoot = tempDir();
  writeTerminologyFixture(emptyRoot, { readme: "", agents: "" });
  assert.deepEqual(checkTerms(emptyRoot), []);

  const missingReadme = tempDir();
  writeTerminologyFixture(missingReadme, { readme: null, agents: "" });
  assert.match(checkTerms(missingReadme).join("\n"), /README\.md/u);

  const missingAgents = tempDir();
  writeTerminologyFixture(missingAgents, { readme: "", agents: null });
  assert.match(checkTerms(missingAgents).join("\n"), /AGENTS\.md/u);

  const unreadableReadme = tempDir();
  writeTerminologyFixture(unreadableReadme, { readme: null, agents: "" });
  fs.mkdirSync(path.join(unreadableReadme, "README.md"));
  assert.match(checkTerms(unreadableReadme).join("\n"), /README\.md/u);

  const unreadableAgents = tempDir();
  writeTerminologyFixture(unreadableAgents, { readme: "", agents: null });
  fs.mkdirSync(path.join(unreadableAgents, "AGENTS.md"));
  assert.match(checkTerms(unreadableAgents).join("\n"), /AGENTS\.md/u);
});

test("checkTerms strips single-line and multi-line HTML comments, inline code spans, and nested 4-backtick fences", () => {
  const root = tempDir();
  writeTerminologyFixture(root, {
    skill: [
      "Arguments: <!-- GENERATED: action:delegate-run -->`delegate run --host`<!-- END GENERATED: action:delegate-run -->.",
      "<!--",
      "provider",
      "```",
      "delegate",
      "-->",
      "Inline `provider` and ``provider-specific`` and `<!-- delegate -->` stay ignored.",
      "````markdown",
      "```json",
      '{"provider": true}',
      "```",
      "Still inside outer 4-backtick block: provider and delegate.",
      "````",
      "Line 14 flags provider.",
    ].join("\n"),
  });

  const errors = checkTerms(root);
  assert.equal(errors.length, 1);
  assert.match(defined(errors[0]), /SKILL\.md:14.*provider/u);
});

test("checkTerms Layer 2 rejects unallowlisted provider and delegate word families including hyphenated compounds", () => {
  const root = tempDir();

  const badLines = [
    "Multiple providers.",
    "Two delegates.",
    "Work delegated.",
    "Host delegating.",
    "One delegation.",
    "Two delegations.",
    "Keep provider-specific config.",
    "Avoid provider-launched processes.",
    "Track per-provider quotas.",
    "Do not delegate to helpers.",
  ];

  writeTerminologyFixture(root, {
    skill: badLines.join("\n"),
  });

  const errors = checkTerms(root);
  assert.equal(errors.length, badLines.length);

  for (const [index] of badLines.entries()) {
    assert.match(
      defined(errors[index]),
      new RegExp(`SKILL\\.md:${index + 1}:`, "u")
    );
  }
});

test("checkTerms allowlists platform-delegate, delegate run, and upstream model-provider forms across Layer 1 and Layer 2", () => {
  const root = tempDir();
  writeTerminologyFixture(root, {
    glossary: [
      "| Term | Banned synonym |",
      "|---|---|",
      "| dispatch | delegate reading |",
      "| dispatch | delegate work |",
      "| dispatch | delegated default |",
      "| platform delegate | CLI delegate |",
      "| model provider | harness provider |",
    ].join("\n"),
    skill: [
      "Use a platform-delegate here.",
      "Multiple platform delegates respond.",
      "A platform delegate reading the brief edits nothing.",
      "Each platform delegate works headless.",
      "Invoke delegate run for ad-hoc prompts.",
      "Specify a model-provider route.",
      "OpenCode supports model providers.",
      "Multi-provider and multi-providers setups resolve model ids.",
      "Look up provider/model pricing and handle provider.rate-limit events.",
    ].join("\n"),
  });

  assert.deepEqual(checkTerms(root), []);
});

test("checkGlossaryMeanings validates live glossary Meaning cells and canonical Banned synonym completeness", () => {
  assert.deepEqual(checkGlossaryMeanings(REPO_ROOT), []);

  const badRoot = tempDir();
  writeTerminologyFixture(badRoot, {
    glossary: [
      "| Term | Meaning | Banned synonym |",
      "|---|---|---|",
      "| platform | Uses a provider-specific CLI. | provider CLI |",
    ].join("\n"),
  });
  const badErrors = checkGlossaryMeanings(badRoot);
  assert.equal(badErrors.length, 1);
  assert.match(defined(badErrors[0]), /glossary\.md:3.*provider/u);

  const noMeaningRoot = tempDir();
  writeTerminologyFixture(noMeaningRoot, {
    glossary:
      "| Term | Banned synonym |\n|---|---|\n| subagent | sub-agent |\n",
  });
  assert.match(checkGlossaryMeanings(noMeaningRoot).join("\n"), /Meaning/u);

  const blankMeaningRoot = tempDir();
  writeTerminologyFixture(blankMeaningRoot, {
    glossary: [
      "| Term | Meaning | Banned synonym |",
      "|---|---|---|",
      "| platform |   | provider CLI |",
    ].join("\n"),
  });
  const blankErrors = checkGlossaryMeanings(blankMeaningRoot);
  assert.equal(blankErrors.length, 1);
  assert.match(defined(blankErrors[0]), /glossary\.md:\d+: empty Meaning/u);

  const glossarySource = fs.readFileSync(
    path.join(REPO_ROOT, "skills/dispatch/references/glossary.md"),
    "utf-8"
  );

  const rows = new Map<string, string>();

  for (const line of glossarySource.split(/\r?\n/u)) {
    if (!line.startsWith("|")) {
      continue;
    }

    const cells = line
      .replaceAll(/^\||\|$/gu, "")
      .split("|")
      .map((cell) => cell.trim());

    const term = cells[0] ?? "";

    if (term !== "" && term !== "Term" && !/^:?-+:?$/u.test(term)) {
      rows.set(term, cells[2] ?? "");
    }
  }

  for (const canonical of [
    "dispatch",
    "subagent",
    "platform delegate",
    "voice",
    "platform",
    "model provider",
  ]) {
    const bannedCell = rows.get(canonical);
    assert.ok(
      bannedCell !== undefined && bannedCell.length > 0,
      `glossary.md must define non-empty Banned synonym for ${canonical}`
    );
  }
});

test("package.json exposes check:terms and invokes it in scripts.test", () => {
  // eslint-disable-next-line typescript/no-unsafe-assignment -- test fixture: reading manifest JSON.
  const pkg: { scripts?: Record<string, string> } = JSON.parse(
    fs.readFileSync(path.join(REPO_ROOT, "package.json"), "utf-8")
  );

  assert.equal(pkg.scripts?.["check:terms"], "node scripts/check-terms.ts");
  assert.match(pkg.scripts?.["test"] ?? "", /\bnpm run check:terms\b/u);
});

// SECTION: Config validation

test("root-aware strict config fixture validates sample without reading ignored local config", () => {
  const root = tempDir();
  const skill = path.join(root, "skills/dispatch");

  fs.mkdirSync(skill, { recursive: true });
  fs.writeFileSync(
    path.join(skill, "config.sample.jsonc"),
    '{"reasoning":{"codex":{"targets":[{"low":{"model":"test"}}]}}}'
  );
  fs.writeFileSync(path.join(skill, "config.local.jsonc"), "invalid");
  assert.deepEqual(validateConfigs(root), []);
  fs.writeFileSync(path.join(skill, "config.sample.jsonc"), '{"unknown":true}');
  assert.match(
    validateConfigs(root).join(","),
    /config.sample.jsonc.*Unrecognized/u
  );
});
