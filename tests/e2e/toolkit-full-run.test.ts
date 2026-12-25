import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";

import { isRecord } from "../../skills/dispatch/scripts/lib/json.ts";
import type { JsonObject } from "../../skills/dispatch/scripts/lib/json.ts";
import { artifactHash } from "../../skills/dispatch/scripts/toolkit/artifacts.ts";
import { foldLedger } from "../../skills/dispatch/scripts/toolkit/ledger.ts";
import { nodeDeps } from "../../skills/dispatch/scripts/toolkit/node-deps.ts";
import { rowsOf } from "../../skills/dispatch/scripts/toolkit/records.ts";
import { addCriterion, contextMap, FILE_PLAN } from "../helpers/artifacts.ts";
import {
  defined,
  flag,
  listOf,
  narrow,
  optional,
  text,
  readJson,
  withFields,
} from "../helpers/guards.ts";
import { integrationDir, noOpVerification } from "../helpers/ledger-setup.ts";
import { writeStory } from "../helpers/story.ts";
import { fixture, CLEAN } from "./helpers/e2e.ts";
import { processReply } from "./helpers/repo-cli.ts";
import { DELIVER } from "./helpers/toolkit-repo.ts";

const replyGuard = withFields({
  path: optional(text),
  briefPath: optional(text),
  source: optional(text),
  from: optional(text),
  ref: optional(text),
  commit: optional(text),
  committed: optional(flag),
  delivered: optional(
    (value): value is boolean | JsonObject => flag(value) || isRecord(value)
  ),
  skipped: optional(flag),
  findings: optional(listOf(isRecord)),
});

test("one caller commit through public entry preserves standalone review", async () => {
  const f = fixture({ responses: [CLEAN, CLEAN, CLEAN] });

  const plan = addCriterion(
    FILE_PLAN.replaceAll("src/file.ts", "src/a.ts")
      .replace(
        'node -e "process.exit(0)"',
        `node -e "require('assert').match(require('fs').readFileSync('src/a.ts','utf-8'),/value = 2/)"`
      )
      .replace(
        "| T1 | File | Works | none | SC1 |",
        "| T1 | File | Works | none | SC1 |\n| T2 | Review | Source review is recorded | none | SC2 |"
      )
      .replace(
        "## Success Criteria",
        "### T2 — Review\n#### [NEW] docs/review.md\n- Purpose: records the review outcome.\n\n## Success Criteria"
      ),
    {
      id: "SC2",
      title: "Source review is complete",
      evidence: "review",
      reviews: [
        "artifact: docs/review.md; scenario: inspect the delivered behavior; pass: the user records review evidence",
      ],
    }
  );

  fs.writeFileSync(path.join(f.repo, "work.plan.md"), plan);
  fs.writeFileSync(path.join(f.repo, "work.plan.context.md"), contextMap());
  f.git("add", "work.plan.md", "work.plan.context.md");
  f.git("commit", "-qm", "plan");

  const run = async (args: string[], expected = 0) => {
    const pending = f.launch(args);
    const result = await pending.done;

    assert.equal(result.exit, expected, result.stderr + result.stdout);

    const reply = processReply(args, result);

    for (const key of ["v", "run", "reply", "await", "at"]) {
      assert.equal(Object.hasOwn(reply.output, key), false, key);
    }

    return reply;
  };

  const { output: sessionInit } = await run([
    "session",
    "init",
    "--objective",
    "Toolkit delivery",
    "--session-id",
    "toolkit-full-run",
    "--host",
    "claude",
  ]);

  const session = narrow(defined(sessionInit.path), text);

  const tool = async (args: string[]) => {
    const { value } = await run([...args, "--session", session]);

    return narrow(value, replyGuard);
  };

  const append = async (name: string, value: unknown) => {
    const file = path.join(f.dir, `${name}.json`);

    fs.writeFileSync(file, JSON.stringify(value));
    await tool(["ledger", "append", file]);
  };

  const hashOf = (kind: "spec" | "plan", file: string) =>
    artifactHash(kind, fs.readFileSync(path.join(f.repo, file), "utf-8"));

  await append("setup", [
    {
      kind: "bind",
      key: "bind",
      by: "orchestrator",
      data: { spec: "governing.spec.md", plan: "work.plan.md" },
    },
    {
      kind: "level",
      key: "level",
      by: "orchestrator",
      data: { level: "low" },
    },
    {
      kind: "confirm",
      key: "confirm",
      by: "user",
      quote: "confirmed",
      data: { spec: hashOf("spec", "governing.spec.md") },
    },
  ]);

  const review = async (args: string[]) => {
    const result = await tool(["review", "run", ...args, "--host", "codex"]);

    assert.equal(result.skipped, undefined);

    return readJson(narrow(defined(result.path), text), replyGuard);
  };

  const reviewed = await review(["work.plan.md", "--kind", "plan"]);

  assert.equal(reviewed.skipped, undefined);
  assert.deepEqual(reviewed.findings, []);
  assert.equal(f.launches().length, 1, "plan review launches the stub");

  // The base overlay keeps `plan-review` targets at 1 for `low`, so the plan needs its approval.
  await append("approval", {
    kind: "approval",
    key: "approval",
    by: "user",
    quote: "approved",
    data: {
      spec: hashOf("spec", "governing.spec.md"),
      plan: hashOf("plan", "work.plan.md"),
    },
  });

  const writer = await tool(["worktree", "create", "T1"]);
  const brief = await tool(["brief", "render", "T1", "--host", "codex"]);

  assert.ok(
    fs
      .readFileSync(narrow(defined(brief.briefPath), text), "utf-8")
      .includes("src/a.ts")
  );

  fs.writeFileSync(
    path.resolve(session, narrow(defined(writer.path), text), "src/a.ts"),
    "export const value = 2;\n"
  );

  await tool(["worktree", "land", "T1"]);

  const commands = rowsOf(foldLedger(session), "evidence").map(
    (record) => record.data.command
  );

  // The land check step records the plan's two commands, and the review criterion adds none.
  assert.equal(commands.length, 2);
  assert.match(defined(commands[0]), /value = 2/u);
  assert.match(defined(commands[1]), /contract/u);

  const integrationReview = await review(["integration", "--kind", "code"]);

  assert.deepEqual(integrationReview.findings, []);

  const openedRecord = defined(
    rowsOf(foldLedger(session), "integrate", "opened")[0],
    "opened integrate record"
  );

  // Delivery waits for the verification cycle and the manual decision on SC2.
  await append("proof", [
    {
      kind: "integrate",
      by: "orchestrator",
      data: noOpVerification(openedRecord.data.base),
    },
    {
      kind: "manual-complete",
      key: "review-manual",
      by: "user",
      quote: "I reviewed the delivered behavior against the scenario.",
      data: { criterion: "SC2", evidence: "manual/docs-review.md" },
    },
  ]);

  const callerHead = f.git("rev-parse", "HEAD").trim();

  const { output: refused } = await run([...DELIVER, "--session", session], 4);

  assert.equal(refused.reason, "story-required");
  await writeStory({ session, deps: nodeDeps() });

  const delivered = await tool(DELIVER);

  assert.ok(text(delivered.source));
  assert.equal(delivered.committed, true);
  assert.equal(f.git("rev-parse", "HEAD").trim(), delivered.commit);
  assert.equal(f.git("rev-parse", "HEAD^").trim(), callerHead);
  assert.equal(delivered.from, callerHead);
  // The delivered tree is exactly the verified integration tree, and delivery stages nothing.
  assert.equal(
    f.git("rev-parse", "HEAD^{tree}").trim(),
    f.git("-C", integrationDir(session), "rev-parse", "HEAD^{tree}").trim()
  );
  assert.equal(f.git("diff", "--cached", "--name-only").trim(), "");
  assert.equal(
    fs.readFileSync(path.join(f.repo, "src/a.ts"), "utf-8"),
    "export const value = 2;\n"
  );

  const report = await tool(["report", "complete"]);

  const page = fs.readFileSync(
    path.resolve(session, narrow(defined(report.path), text)),
    "utf-8"
  );

  // The page holds the story, the delivered code and the proof of each criterion.
  assert.match(page, /The file now holds the new work/u);
  assert.match(page, /export const value = 2;/u);
  assert.match(page, /<span class="chip t">Tested<\/span>/u);
  assert.match(page, /<span class="chip t">Confirmed by the user<\/span>/u);

  await tool(["worktree", "cleanup"]);

  assert.equal(
    fs.existsSync(path.resolve(session, narrow(defined(writer.path), text))),
    false
  );
  assert.equal(
    fs.readFileSync(path.join(f.repo, "src/a.ts"), "utf-8"),
    "export const value = 2;\n"
  );

  const retried = await tool(DELIVER);

  assert.equal(retried.committed, false);
  assert.equal(retried.commit, delivered.commit);
  assert.equal(retried.source, delivered.source);
  assert.equal(
    f.git("rev-parse", narrow(defined(delivered.ref), text)).trim(),
    delivered.source
  );

  const codeRange = `${delivered.from}..${delivered.ref}`;

  const codeReview = await review([
    codeRange,
    "--kind",
    "code",
    "--spec",
    "governing.spec.md",
  ]);

  assert.deepEqual(codeReview.findings, []);
  assert.equal(f.launches().length, 3);
});
