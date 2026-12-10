import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { nodeErrorCode } from "../../skills/dispatch/scripts/lib/fs-ext.ts";
import { parseJson } from "../../skills/dispatch/scripts/lib/json.ts";
import { consumerSearchArgs } from "../../skills/dispatch/scripts/toolkit/domain/fix-review-lite.ts";
import {
  appendRecords,
  currentHashes,
  foldLedger,
} from "../../skills/dispatch/scripts/toolkit/ledger.ts";
import { latest } from "../../skills/dispatch/scripts/toolkit/records.ts";
import {
  defined,
  flag,
  narrow,
  numeric,
  text,
  withFields,
} from "../helpers/guards.ts";
import { setupTestSkill, toolkitRepo } from "./helpers/toolkit-repo.ts";

type Repo = Awaited<ReturnType<typeof toolkitRepo>>;

type Second = Awaited<ReturnType<Repo["second"]>>;

const REPORT = JSON.stringify({
  status: "FINDINGS",
  findings: [
    {
      impact: "degrades",
      trigger: "realistic",
      tag: "reliability",
      locus: "§ Work",
      defect: "Writes overlap",
      proposedFix: "Serialize writes",
    },
  ],
});

// Names a naive pathspec or grep would mishandle: a leading dash, a glob class, and a bare paren.
const LISTED = ["-x", "foo(", "a.b[1].txt"];

// The hit file names from `git grep -n` output, one per matching line.
const hitFiles = (stdout: string) =>
  new Set(
    stdout
      .split("\n")
      .filter(Boolean)
      .map((line) => line.slice(0, line.indexOf(":")))
  );

// A repository whose second session briefs the plan; the test writes its files before reviewAndAccept.
const startRepo = async () => {
  const f = await toolkitRepo();

  f.deps.skillRoot = setupTestSkill(f.deps, f.session, "skill", {
    reasoning: {
      claude: { targets: [{ low: { model: "fake" } }] },
      agy: { targets: [{ low: { model: "fake" } }] },
    },
    utility: {
      opencode: {
        model: "fake-utility",
        effort: "medium",
        "context-limit": 150_000,
      },
    },
    phases: {
      "plan-review": {
        targets: { low: 0, medium: 2 },
        rounds: { low: 0, medium: 2 },
      },
    },
  });
  f.deps.liveness = {
    claude: true,
    agy: true,
    codex: true,
    copilot: true,
    opencode: true,
  };
  f.deps.orchestrator = null;
  f.deps.modes = () => ["cli"];
  f.deps.delegate = async () =>
    await Promise.resolve({
      outcome: { status: "ok", text: REPORT, sessionId: null },
      invocations: [],
    });
  // The second session lives under the sessions root, which the brief excludes from search.
  const g: Second = await f.second("20261023T0001Z-brief");

  return { f, g };
};

// Reviews the plan from the second session and accepts its only finding; the caller then appends the fix.
const reviewAndAccept = async (f: Repo, g: Second) => {
  const reviewed = await g.run([
    "review",
    "run",
    "work.plan.md",
    "--kind",
    "plan",
    "--level",
    "medium",
  ]);

  assert.equal(reviewed.exit, 0, JSON.stringify(reviewed.output));

  await appendRecords(
    g.session,
    {
      kind: "ruling",
      by: "orchestrator",
      key: "accept-R1-F001",
      data: {
        subject: "review:plan-work.plan:R1-F001",
        ruling: "accepted",
        fix: "proposed",
        rationale: "Serialize writes",
      },
    },
    f.deps
  );
};

test("brief fix-review-lite on a real repository lists, diffs and searches literal names", async () => {
  const { f, g } = await startRepo();

  try {
    fs.writeFileSync(path.join(f.root, "-x"), "untracked\n");
    fs.writeFileSync(path.join(f.root, "foo("), "untracked\n");
    fs.writeFileSync(path.join(f.root, "a.b[1].txt"), "tracked\n");
    f.git(["add", "--", ":(literal)a.b[1].txt"]);
    f.git(["commit", "-m", "tracked names"]);
    fs.writeFileSync(
      path.join(f.root, "src/consumer.ts"),
      "export const names = ['-x', 'a.b[1].txt', 'foo('];\n"
    );
    fs.writeFileSync(
      path.join(f.root, "src/secrets.ts"),
      "export const secret = '-x';\n"
    );
    fs.writeFileSync(path.join(f.root, ".env"), "TOKEN=-x\n");
    // A sensitive listed path with a space: excluded from search as a glob, and withheld as unsafe.
    fs.mkdirSync(path.join(f.root, "ops"), { recursive: true });
    fs.writeFileSync(path.join(f.root, "ops/my secrets.env"), "TOKEN=-x\n");
    fs.appendFileSync(path.join(f.root, ".gitignore"), "skipped.txt\n");
    fs.writeFileSync(path.join(f.root, "skipped.txt"), "-x\n");
    fs.writeFileSync(path.join(g.session, "notes.md"), "-x\n");
    // A listed name the brief cannot render: withheld, and excluded from search.
    fs.mkdirSync(path.join(f.root, "{{x}}"), { recursive: true });
    fs.writeFileSync(path.join(f.root, "{{x}}/a.md"), "marker -x\n");

    await reviewAndAccept(f, g);
    // Citations cover a listed untracked name, a listed tracked name with a glob class, an ignored file and an unrenderable name.
    fs.appendFileSync(
      path.join(f.root, "work.plan.md"),
      "\n## Fix\nSee `-x:1`, `foo(:1`, `a.b[1].txt:1`, `skipped.txt:1`, `missing.ts:1` and `{{x}}/a.md:1`.\n"
    );

    const brief = await g.run(["brief", "fix-review-lite", "work.plan.md"]);

    assert.equal(brief.exit, 0, JSON.stringify(brief.output));

    const briefVal = narrow(
      brief.value,
      withFields({
        briefPath: text,
        diffPath: text,
        citations: numeric,
        unresolved: numeric,
        withheld: numeric,
      })
    );

    const briefText = fs.readFileSync(briefVal.briefPath, "utf-8");

    // The brief's own listing keeps every listed name and withholds the ignored file.
    assert.equal(briefVal.citations, LISTED.length);

    for (const name of LISTED) {
      assert.ok(briefText.includes(`\`${name}:1\``), name);
    }

    assert.ok(briefText.includes("`skipped.txt`: not listed"));
    assert.ok(briefText.includes("`missing.ts`: no match"));
    assert.equal(briefVal.unresolved, 1);
    // Sensitive paths are search excludes; only the ignored file, the unsafe sensitive path and the unrenderable name are withheld.
    assert.equal(briefVal.withheld, 3);
    assert.match(
      brief.output.summary,
      /3 citations, 1 unresolved, 3 withheld/u
    );

    // The diff is the real git diff of the round input against the governed plan.
    const diff = fs.readFileSync(briefVal.diffPath, "utf-8");

    assert.match(diff, /^\+See `-x:1`, `foo\(:1`, `a\.b\[1\]\.txt:1`/mu);

    // Excludes come from the rendered command, so the check covers what the explorer runs.
    const excludes = [
      ...briefText.matchAll(
        /":\(exclude,(?:literal|glob)\)(?<excluded>[^"]+)"/gu
      ),
    ]
      .map((match) => defined(match.groups?.["excluded"]))
      .toSorted();

    assert.deepEqual(excludes, [
      ".env",
      ".scratch/dispatch-skills",
      "??x??/a.md",
      "ops/my?secrets.env",
      "src/secrets.ts",
    ]);

    const search = (name: string) =>
      spawnSync("git", consumerSearchArgs(excludes, name), {
        cwd: f.root,
        encoding: "utf-8",
        windowsHide: true,
      });

    const dash = search("-x");

    assert.equal(dash.status, 0, dash.stderr);

    const dashHits = hitFiles(dash.stdout);

    assert.ok(dashHits.has("src/consumer.ts"));

    for (const hit of [
      ".env",
      "ops/my secrets.env",
      "src/secrets.ts",
      "skipped.txt",
      "{{x}}/a.md",
    ]) {
      assert.ok(!dashHits.has(hit), hit);
    }

    assert.ok(
      ![...dashHits].some((hit) => hit.startsWith(".scratch/")),
      "sessions root excluded"
    );

    const bracket = search("a.b[1].txt");

    assert.equal(bracket.status, 0, bracket.stderr);
    assert.ok(hitFiles(bracket.stdout).has("src/consumer.ts"));

    const paren = search("foo(");

    assert.equal(paren.status, 0, paren.stderr);
    assert.ok(hitFiles(paren.stdout).has("src/consumer.ts"));
  } finally {
    f.cleanup();
  }
});

test("brief fix-review-lite scans per render: a new untracked or staged sensitive file is withheld on the next render and not after deletion", async () => {
  const { f, g } = await startRepo();

  try {
    await reviewAndAccept(f, g);

    const render = async (edit: string) => {
      fs.appendFileSync(path.join(f.root, "work.plan.md"), edit);

      const brief = await g.run(["brief", "fix-review-lite", "work.plan.md"]);

      assert.equal(brief.exit, 0, JSON.stringify(brief.output));

      return fs.readFileSync(
        narrow(brief.value, withFields({ briefPath: text })).briefPath,
        "utf-8"
      );
    };

    const first = await render("\n## Fix\nSee `src/consumer.ts:1`.\n");

    assert.ok(!first.includes("`.env`: sensitive"));
    assert.ok(!first.includes(":(exclude,literal).env"));

    fs.writeFileSync(path.join(f.root, ".env"), "TOKEN=1\n");
    fs.writeFileSync(path.join(f.root, "api-token.txt"), "TOKEN=1\n");
    f.git(["add", "--", "api-token.txt"]);

    const second = await render("\nAlso `.env:1` and `api-token.txt:1`.\n");

    for (const name of [".env", "api-token.txt"]) {
      assert.ok(second.includes(`\`${name}\`: sensitive`), name);
      assert.ok(second.includes(`":(exclude,literal)${name}"`), name);
    }

    fs.rmSync(path.join(f.root, ".env"));
    f.git(["rm", "-f", "--", "api-token.txt"]);

    const third = await render("\nStill `.env:1` and `api-token.txt:1`.\n");

    assert.ok(!third.includes(": sensitive"));
    assert.ok(!third.includes(":(exclude,literal).env"));
    assert.ok(!third.includes(":(exclude,literal)api-token.txt"));
  } finally {
    f.cleanup();
  }
});

test("brief fix-review-lite withholds a symlink that resolves outside the repository", async (t) => {
  const outside = fs.mkdtempSync(
    path.join(os.tmpdir(), "fix-review-lite-outside-")
  );

  const { f, g } = await startRepo();

  try {
    const target = path.join(outside, "secret.ts");

    fs.writeFileSync(target, "export const x = 1;\n");

    try {
      fs.symlinkSync(target, path.join(f.root, "linked.ts"), "file");
    } catch (error) {
      if (["EPERM", "EACCES"].includes(nodeErrorCode(error) ?? "")) {
        t.skip("symlink creation needs a privilege this host lacks");

        return;
      }

      throw error;
    }

    await reviewAndAccept(f, g);
    fs.appendFileSync(
      path.join(f.root, "work.plan.md"),
      "\n## Fix\nSee `linked.ts:1`.\n"
    );

    const brief = await g.run(["brief", "fix-review-lite", "work.plan.md"]);

    assert.equal(brief.exit, 0, JSON.stringify(brief.output));

    const briefText = fs.readFileSync(
      narrow(brief.value, withFields({ briefPath: text })).briefPath,
      "utf-8"
    );

    assert.ok(briefText.includes("`linked.ts`: outside repository"));
    assert.ok(!briefText.includes("`linked.ts:1`"));
  } finally {
    f.cleanup();
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

// SECTION: bookkeeping flags
const planFile = (f: Repo) => path.join(f.root, "work.plan.md");

// Edits the plan and writes the edit fields from the bound hash.
const fixPlan = (f: Repo, g: Second) => {
  const before = currentHashes(
    f.root,
    latest(foldLedger(g.session), "bind")
  ).plan;

  fs.writeFileSync(
    planFile(f),
    fs
      .readFileSync(planFile(f), "utf-8")
      .replace("implements behavior.", "implements behavior 1.")
  );

  const fields = path.join(f.root, "edit-fields.json");

  fs.writeFileSync(
    fields,
    JSON.stringify({
      class: "non-intent",
      affects: ["T1"],
      rationale: "Serialize writes",
      diffRef: "d1",
      before,
    })
  );

  return fields;
};

const briefFiles = (g: Second) => {
  const directory = path.join(g.session, ".state", "briefs");

  return fs.existsSync(directory) ? fs.readdirSync(directory) : [];
};

test("lint run --fix-review-lite from a repository subdirectory renders the canonical artifact brief", async () => {
  const { f, g } = await startRepo();

  try {
    await reviewAndAccept(f, g);

    const fields = fixPlan(f, g);
    const subdirectory = path.join(f.root, "src");

    // A relative target resolves against the process directory, so the real CLI runs from a subdirectory.
    const run = spawnSync(
      process.execPath,
      [
        path.resolve("skills/dispatch/scripts/dispatch.ts"),
        "lint",
        "run",
        path.relative(subdirectory, planFile(f)),
        "--edit",
        fields,
        "--fix-review-lite",
        "--session",
        g.session,
      ],
      { cwd: subdirectory, encoding: "utf-8", windowsHide: true }
    );

    const envelope = narrow(
      parseJson(defined(run.stdout, "stdout")),
      withFields({ ok: flag, summary: text })
    );

    assert.equal(run.status, 0, run.stdout);
    assert.equal(envelope.ok, true);
    assert.doesNotMatch(envelope.summary, /nothing-to-review/u);
    assert.ok(briefFiles(g).some((name) => name.startsWith("fix-review-lite")));
  } finally {
    f.cleanup();
  }
});
