import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { nodeErrorCode } from "../../skills/dispatch/scripts/lib/fs-ext.ts";
import { isRecord, parseJson } from "../../skills/dispatch/scripts/lib/json.ts";
import { consumerSearchArgs } from "../../skills/dispatch/scripts/toolkit/domain/fix-review-lite.ts";
import { reviewId } from "../../skills/dispatch/scripts/toolkit/domain/ids.ts";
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
import {
  DELIVER,
  captureIntegrationReview,
  planSource,
  ruleFixesUnaffected,
  setupTestSkill,
  toolkitRepo,
} from "./helpers/toolkit-repo.ts";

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

// SECTION: sync lite review

const SYNC_FILES = {
  "keep.txt": "keep\n",
  "other.txt": "other\n",
  "second.txt": "second\n",
};

const SYNC_SKELETON_TEXT =
  "kind sync; raised <n>; confirmed <n>; unhandled mechanism <raised>/<confirmed>; rejected <id: evidence | none>";

// One integrated increment: the writer changes src/file.ts and the integration holds it.
const integratedRepo = async (files: Record<string, string> = SYNC_FILES) => {
  const r = await toolkitRepo(planSource, files);

  await r.level();

  const made = await r.run(["worktree", "create", "T1"]);

  const writer = path.join(
    r.session,
    narrow(made.value, withFields({ path: text })).path
  );

  fs.mkdirSync(path.join(writer, "src"), { recursive: true });
  fs.writeFileSync(path.join(writer, "src/file.ts"), "delivered\n");

  const landed = await r.run(["worktree", "land", "T1"]);

  assert.equal(landed.exit, 0, JSON.stringify(landed));

  return r;
};

const callerCommit = (r: Repo, files: Record<string, string>) => {
  for (const [name, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(r.root, name)), { recursive: true });
    fs.writeFileSync(path.join(r.root, name), content);
  }

  r.git(["add", "--", ...Object.keys(files)]);
  r.git(["commit", "-q", "-m", "caller change"]);

  return r.git(["rev-parse", "HEAD"]);
};

const deliver = async (r: Repo) => await r.run(DELIVER);

const expectRefusal = (
  result: { exit: number; output: { reason?: string | undefined } },
  reason: string
) => {
  assert.equal(result.exit, 4, JSON.stringify(result));
  assert.equal(result.output.reason, reason, JSON.stringify(result.output));
};

// Commits a change in the integration worktree as a repair; a null content removes the file.
const repair = async (r: Repo, files: Record<string, string | null>) => {
  for (const [name, content] of Object.entries(files)) {
    const file = path.join(r.integration, name);

    if (content === null) {
      fs.rmSync(file);
    } else {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, content);
    }
  }

  const fixed = await r.run(["worktree", "commit", "--reason", "fix"]);

  assert.equal(fixed.exit, 0, JSON.stringify(fixed));

  return r.git(["rev-parse", "HEAD"], r.integration);
};

// A sync that conflicts on src/file.ts and is resolved by hand, then checked.
const resolvedSync = async (r: Repo) => {
  callerCommit(r, { "src/file.ts": "caller\n" });
  expectRefusal(await deliver(r), "sync-conflict");
  fs.writeFileSync(path.join(r.integration, "src/file.ts"), "resolved\n");
  r.git(["add", "--", "src/file.ts"], r.integration);
  expectRefusal(await deliver(r), "checks-required");

  const checkRun = await r.run(["check", "run"]);

  assert.equal(checkRun.exit, 0, JSON.stringify(checkRun));

  return r.git(["rev-parse", "HEAD"], r.integration);
};

// The no-target brief of a session: its result fields, brief text and diff text.
const syncBrief = async (r: Repo) => {
  const result = await r.run(["brief", "fix-review-lite"]);

  assert.equal(result.exit, 0, JSON.stringify(result));
  assert.ok(isRecord(result.value));

  const { briefPath, diffPath } = narrow(
    result.value,
    withFields({ briefPath: text, diffPath: text })
  );

  return {
    value: result.value,
    brief: fs.readFileSync(briefPath, "utf-8"),
    diff: fs.readFileSync(diffPath, "utf-8"),
  };
};

// The labelled sections of a sync diff file, one title per section.
const sectionTitles = (diff: string) =>
  diff.split("\n").filter((line) => line.startsWith("=== "));

// The note skeleton that the delivery refusal names for the merge still owed.
const refusalSkeleton = async (r: Repo) => {
  await r.run(["check", "run"]);
  await ruleFixesUnaffected(r);

  const refusal = await deliver(r);

  expectRefusal(refusal, "sync-review-required");
  assert.ok(isRecord(refusal.value));

  return refusal.value["skeleton"];
};

test("brief fix-review-lite without a target renders the owed sync merge with its parents, merge base, side sections and repair", async () => {
  const r = await integratedRepo();

  try {
    const merge = await resolvedSync(r);

    const [, first = "", second = ""] = r
      .git(["rev-list", "--parents", "-n", "1", merge], r.integration)
      .split(" ");

    const mergeBase = r.git(["merge-base", first, second], r.integration);
    const repaired = await repair(r, { "keep.txt": "repaired\n" });
    const { value, brief, diff } = await syncBrief(r);

    assert.equal(value["merge"], merge);
    assert.equal(value["noteKey"], `sync-review:${merge}:1`);
    assert.deepEqual(value["noteSkeleton"], {
      kind: "note",
      by: "orchestrator",
      key: `sync-review:${merge}:1`,
      data: { text: SYNC_SKELETON_TEXT },
    });

    for (const fact of [merge, first, second, mergeBase, repaired]) {
      assert.ok(brief.includes(fact), fact);
    }

    assert.ok(brief.includes("src/file.ts"));

    // The path has three side sections and the repair one section; the file the repair changes has no side section.
    const titles = sectionTitles(diff);

    assert.equal(titles.length, 4, titles.join("\n"));
    assert.equal(
      titles.filter((line) => line.includes("src/file.ts")).length,
      3
    );
    assert.ok(defined(titles.at(-1)).includes(repaired));
    assert.match(diff, /^\+delivered$/mu);
    assert.match(diff, /^\+caller$/mu);
    assert.match(diff, /^\+resolved$/mu);
    assert.match(diff, /^\+repaired$/mu);

    assert.deepEqual(await refusalSkeleton(r), value["noteSkeleton"]);
  } finally {
    r.cleanup();
  }
});

test("brief fix-review-lite renders repair-only sync debt and keys a repeat after a note and a second repair one above", async () => {
  const r = await integratedRepo();

  try {
    callerCommit(r, { "other.txt": "changed\n" });
    expectRefusal(await deliver(r), "checks-required");

    const merge = r.git(["rev-parse", "HEAD"], r.integration);
    const first = await repair(r, { "keep.txt": "repaired\n" });
    const once = await syncBrief(r);

    assert.equal(once.value["noteKey"], `sync-review:${merge}:1`);
    assert.equal(sectionTitles(once.diff).length, 1);
    assert.ok(once.brief.includes(first));
    assert.deepEqual(await refusalSkeleton(r), once.value["noteSkeleton"]);

    await appendRecords(
      r.session,
      {
        kind: "note",
        by: "orchestrator",
        key: `sync-review:${merge}:1`,
        data: { text: "kind sync; raised 0; confirmed 0; rejected none" },
      },
      r.deps
    );

    const nothing = await r.run(["brief", "fix-review-lite"]);

    expectRefusal(nothing, "nothing-to-review");

    const second = await repair(r, { "second.txt": "repaired too\n" });
    const again = await syncBrief(r);

    assert.equal(again.value["noteKey"], `sync-review:${merge}:2`);
    assert.equal(sectionTitles(again.diff).length, 2);
    assert.ok(again.brief.includes(first) && again.brief.includes(second));
    assert.deepEqual(await refusalSkeleton(r), again.value["noteSkeleton"]);
  } finally {
    r.cleanup();
  }
});

test("brief fix-review-lite renders every repair after an already-held sync whose merge has one parent, with no side sections", async () => {
  const r = await integratedRepo();

  try {
    const moved = callerCommit(r, { "other.txt": "changed\n" });

    r.git(["rebase", moved], r.integration);

    const held = r.git(["rev-parse", "HEAD"], r.integration);

    assert.equal(
      r
        .git(["rev-list", "--parents", "-n", "1", held], r.integration)
        .split(" ").length,
      2,
      "the held merge has one parent"
    );
    expectRefusal(await deliver(r), "checks-required");

    const repaired = await repair(r, { "keep.txt": "repaired\n" });
    const { value, brief, diff } = await syncBrief(r);

    assert.equal(value["merge"], held);
    assert.ok(brief.includes(held) && brief.includes(repaired));
    assert.doesNotMatch(brief, /merge base/iu);
    assert.equal(sectionTitles(diff).length, 1);
    assert.match(diff, /^\+repaired$/mu);
  } finally {
    r.cleanup();
  }
});

test("brief fix-review-lite omits the content of a sensitive path that a repair adds or deletes, a bracket-named one included, and lists it as withheld", async () => {
  const r = await integratedRepo({
    ...SYNC_FILES,
    ".env": "DELETED_SECRET=1\n",
  });

  try {
    callerCommit(r, { "other.txt": "changed\n" });
    expectRefusal(await deliver(r), "checks-required");
    await repair(r, {
      ".env": null,
      "config/token[1].txt": "ADDED_SECRET\n",
      "keep.txt": "repaired\n",
    });

    const { value, brief, diff } = await syncBrief(r);

    assert.match(diff, /^\+repaired$/mu);
    assert.doesNotMatch(diff, /DELETED_SECRET|ADDED_SECRET/u);
    assert.equal(value["withheld"], 2);

    const withheld = defined(brief.split("Withheld paths.")[1]);

    assert.ok(withheld.includes("`.env`"));
    assert.ok(withheld.includes("`config/token[1].txt`"));
  } finally {
    r.cleanup();
  }
});

test("brief fix-review-lite without a target renders a hand-resolved sync review", async () => {
  const r = await integratedRepo();

  try {
    // A hand-resolved sync owes a review until its note lands.
    const merge = await resolvedSync(r);

    const sync = await syncBrief(r);

    assert.equal(sync.value["merge"], merge);
  } finally {
    r.cleanup();
  }
});

// SECTION: code lite review

const CODE_SKELETON_TEXT = SYNC_SKELETON_TEXT.replace("kind sync", "kind code");

const FIXED_FINDING = {
  id: "R1-F001",
  severity: "SHOULD",
  impact: "degrades",
  trigger: "realistic",
  category: "correctness",
  locus: "src/file.ts:L1",
  defect: "The file is wrong",
  proposedFix: "Correct the file",
};

// The integration holds a finished round 1 with one accepted finding.
const reviewedIntegration = async (files?: Record<string, string>) => {
  const r = await integratedRepo(files);

  captureIntegrationReview(r, 1, [FIXED_FINDING]);
  await appendRecords(
    r.session,
    {
      kind: "ruling",
      by: "orchestrator",
      key: "accept-R1-F001",
      data: {
        subject: "review:code-integration:R1-F001",
        ruling: "accepted",
        fix: "proposed",
        rationale: "Correct the file",
      },
    },
    r.deps
  );

  return r;
};

// Commits a fix of round 1 in the integration; a null content removes the file.
const reviewFix = async (r: Repo, files: Record<string, string>) => {
  const from = r.git(["rev-parse", "HEAD"], r.integration);

  for (const [name, content] of Object.entries(files)) {
    const file = path.join(r.integration, name);

    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
  }

  const fixed = await r.run([
    "worktree",
    "commit",
    "--reason",
    "fix",
    "--review-fix-json",
    JSON.stringify({
      review: "code-integration",
      round: 1,
      generation: 1,
      findings: ["R1-F001"],
      from,
    }),
  ]);

  assert.equal(fixed.exit, 0, JSON.stringify(fixed));

  return r.git(["rev-parse", "HEAD"], r.integration);
};

const noteLite = async (r: Repo, key: string) => {
  await appendRecords(
    r.session,
    {
      kind: "note",
      by: "orchestrator",
      key,
      data: { text: "kind code; raised 0; confirmed 0; rejected none" },
    },
    r.deps
  );
};

test("brief fix-review-lite without a target renders owed code debt with only the review-fix commits of the reviewed round, and the integration review ID renders again after a note", async () => {
  const r = await reviewedIntegration();

  try {
    const fixed = await reviewFix(r, { "keep.txt": "fixed\n" });

    // A clean sync and a repair follow the fix; their commits are no review fixes.
    callerCommit(r, { "other.txt": "changed\n" });
    expectRefusal(await deliver(r), "checks-required");

    const merge = r.git(["rev-parse", "HEAD"], r.integration);

    await repair(r, { "second.txt": "repaired\n" });

    // The owed sync review comes first.
    const synced = await syncBrief(r);

    assert.equal(synced.value["merge"], merge);
    await noteLite(r, `sync-review:${merge}:1`);

    const { value, brief, diff } = await syncBrief(r);

    assert.equal(value["review"], "code-integration");
    assert.equal(value["round"], 1);
    assert.equal(value["noteKey"], "fix-review-lite:code-integration:1:1");
    assert.deepEqual(value["noteSkeleton"], {
      kind: "note",
      by: "orchestrator",
      key: "fix-review-lite:code-integration:1:1",
      data: { text: CODE_SKELETON_TEXT },
    });
    assert.ok(brief.includes("R1-F001"));

    const titles = sectionTitles(diff);

    assert.equal(titles.length, 1, titles.join("\n"));
    assert.ok(defined(titles[0]).includes(fixed));
    assert.match(diff, /^\+fixed$/mu);
    assert.doesNotMatch(diff, /^\+(?:changed|repaired|resolved)$/mu);

    await noteLite(r, "fix-review-lite:code-integration:1:1");
    expectRefusal(
      await r.run(["brief", "fix-review-lite"]),
      "nothing-to-review"
    );

    const again = await r.run(["brief", "fix-review-lite", "code-integration"]);

    assert.equal(again.exit, 0, JSON.stringify(again));
    assert.ok(isRecord(again.value));
    assert.equal(
      again.value["noteKey"],
      "fix-review-lite:code-integration:1:2"
    );
  } finally {
    r.cleanup();
  }
});

test("brief fix-review-lite omits the content of a sensitive path that a review fix adds and lists it as withheld", async () => {
  const r = await reviewedIntegration();

  try {
    await reviewFix(r, { ".env": "ADDED_SECRET\n", "keep.txt": "fixed\n" });

    const { value, brief, diff } = await syncBrief(r);

    assert.match(diff, /^\+fixed$/mu);
    assert.doesNotMatch(diff, /ADDED_SECRET/u);
    assert.equal(value["withheld"], 1);
    assert.ok(defined(brief.split("Withheld paths.")[1]).includes("`.env`"));
  } finally {
    r.cleanup();
  }
});

// A repository that reviews with one scripted CLI reviewer, so `review run` finishes a round in one call.
const reviewingRepo = async () => {
  const r = await toolkitRepo(planSource, {
    "edited.txt": "base\n",
    "reviewed.txt": "base\n",
  });

  r.deps.skillRoot = setupTestSkill(r.deps, r.session, "skill", {
    reasoning: { agy: { targets: [{ low: { model: "cli-model" } }] } },
    utility: {
      opencode: {
        model: "fake-utility",
        effort: "medium",
        "context-limit": 150_000,
      },
    },
    phases: { "code-review": { targets: { low: 1 }, rounds: { low: 1 } } },
  });
  r.deps.liveness = { agy: true, opencode: true };
  r.deps.orchestrator = null;
  r.deps.modes = () => ["cli"];
  r.deps.delegate = async () =>
    await Promise.resolve({
      outcome: {
        status: "ok",
        text: JSON.stringify({ status: "CLEAN", findings: [] }),
        sessionId: null,
      },
      invocations: [],
    });

  const review = async (target: string) => {
    const reviewed = await r.run([
      "review",
      "run",
      target,
      "--kind",
      "code",
      "--spec",
      "work.spec.md",
      "--level",
      "low",
    ]);

    assert.equal(reviewed.exit, 0, JSON.stringify(reviewed));
    assert.ok(isRecord(reviewed.value));

    return narrow(reviewed.value, withFields({ review: text })).review;
  };

  const lite = async (target: string) =>
    await r.run(["brief", "fix-review-lite", target]);

  return { r, review, lite };
};

const writeRoot = (r: Repo, files: Record<string, string>) => {
  for (const [name, content] of Object.entries(files)) {
    fs.writeFileSync(path.join(r.root, name), content);
  }
};

test("brief fix-review-lite renders a worktree review as the last done round's snapshot against a fresh snapshot, holding only post-review edits and untracked files and withholding a sensitive one", async () => {
  const { r, review, lite } = await reviewingRepo();

  try {
    writeRoot(r, {
      "edited.txt": "edited before review\n",
      "reviewed.txt": "reviewed dirty content\n",
    });

    const id = await review("worktree");
    const dir = path.join(r.session, ".state/reviews", id);
    const first = path.join(dir, "round-1");

    // A confirmation-only last round reviews no fixes, so the brief still renders round 1.
    fs.cpSync(first, path.join(dir, "round-2"), { recursive: true });
    fs.rmSync(path.join(dir, "round-2/gen-1"), { recursive: true });

    const round = parseJson(
      fs.readFileSync(path.join(first, "round.json"), "utf-8")
    );

    assert.ok(isRecord(round));
    fs.writeFileSync(
      path.join(dir, "round-2/round.json"),
      JSON.stringify({ ...round, round: 2, confirmationOnly: true })
    );

    writeRoot(r, {
      "edited.txt": "edited after review\n",
      "new.txt": "brand new\n",
      ".env": "ADDED_SECRET\n",
    });

    const result = await lite(id);

    assert.equal(result.exit, 0, JSON.stringify(result));
    assert.ok(isRecord(result.value));
    assert.equal(result.value["review"], id);
    assert.equal(result.value["round"], 1);
    assert.equal(result.value["noteKey"], `fix-review-lite:${id}:1:1`);
    assert.equal(result.value["withheld"], 1);

    const { diffPath, briefPath } = narrow(
      result.value,
      withFields({ diffPath: text, briefPath: text })
    );

    const diff = fs.readFileSync(diffPath, "utf-8");

    assert.match(diff, /^\+edited after review$/mu);
    assert.match(diff, /^\+brand new$/mu);
    assert.doesNotMatch(diff, /reviewed dirty content|ADDED_SECRET/u);
    const rendered = fs.readFileSync(briefPath, "utf-8");

    assert.ok(
      rendered.includes("`.env`"),
      "the withheld list names the sensitive path"
    );
    assert.ok(rendered.includes("Reviewed snapshot"));
    assert.ok(
      rendered.includes(
        `Repository root: \`${fs.realpathSync.native(r.root)}\``
      ),
      "a worktree brief keeps the caller root"
    );
  } finally {
    r.cleanup();
  }
});

test("brief fix-review-lite refuses a task, range or revision review as invalid-input, a branch named worktree-foo included", async () => {
  const { r, review, lite } = await reviewingRepo();

  try {
    r.git(["branch", "worktree-foo"]);
    fs.writeFileSync(path.join(r.root, "committed.txt"), "committed\n");
    r.git(["add", "committed.txt"]);
    r.git(["commit", "-q", "-m", "caller change"]);
    writeRoot(r, { "edited.txt": "edited\n" });

    const worktree = await review("worktree");
    const revision = await review("worktree-foo");

    assert.notEqual(revision, worktree);

    // A task and a range review share the shape of a Git target round.
    const copied = [reviewId("code", "T1"), reviewId("code", "a..b", "")];

    for (const id of copied) {
      fs.cpSync(
        path.join(r.session, ".state/reviews", worktree),
        path.join(r.session, ".state/reviews", id),
        { recursive: true }
      );
    }

    for (const id of [revision, ...copied]) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- each refusal reads the one session
      const refused = await lite(id);

      assert.equal(refused.exit, 1, `${id}: ${JSON.stringify(refused)}`);
      assert.equal(refused.output.reason, "invalid-input", id);
    }

    // Positive control: an edit after the review gives the worktree review a diff to render.
    writeRoot(r, { "after-review.txt": "after\n" });

    const rendered = await lite(worktree);

    assert.equal(rendered.exit, 0, JSON.stringify(rendered));
  } finally {
    r.cleanup();
  }
});
