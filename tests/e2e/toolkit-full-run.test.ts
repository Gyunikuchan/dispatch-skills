import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";

import { isRecord, parseJson } from "../../skills/dispatch/scripts/lib/json.ts";
import type { JsonObject } from "../../skills/dispatch/scripts/lib/json.ts";
import { artifactHash } from "../../skills/dispatch/scripts/toolkit/artifacts.ts";
import { foldLedger } from "../../skills/dispatch/scripts/toolkit/ledger.ts";
import { SUMMARY_MAX_BYTES } from "../../skills/dispatch/scripts/toolkit/output.ts";
import {
  defined,
  flag,
  listOf,
  narrow,
  nullable,
  optional,
  text,
  withFields,
} from "../helpers/guards.ts";
import { fixture, CLEAN } from "./helpers/e2e.ts";
import {
  DELIVER,
  addCriterion,
  contextMapSource,
  planSource,
} from "./helpers/toolkit-repo.ts";

// The fields this run reads from toolkit result files.
const replyGuard = withFields({
  path: optional(text),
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

const outputGuard = withFields({
  summary: text,
  path: optional(nullable(text)),
  reason: optional(text),
});

const readReply = (file: string) =>
  narrow(parseJson(fs.readFileSync(file, "utf-8")), replyGuard);

test("one caller commit through public entry preserves standalone review", async () => {
  const f = fixture({ responses: [CLEAN, CLEAN, CLEAN] });

  try {
    const plan = addCriterion(
      planSource
        .replaceAll("src/file.ts", "src/a.ts")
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
        fields: [
          "Changes: docs/review.md",
          "Evidence: review",
          "Review: artifact: docs/review.md; scenario: inspect the delivered behavior; pass: the user records review evidence",
        ],
      }
    );

    fs.writeFileSync(path.join(f.repo, "work.plan.md"), plan);
    fs.writeFileSync(
      path.join(f.repo, "work.plan.context.md"),
      contextMapSource
    );
    f.git("add", "work.plan.md", "work.plan.context.md");
    f.git("commit", "-qm", "plan");

    const run = async (args: string[], expected = 0) => {
      const pending = f.launch(args);
      const result = await pending.done;

      assert.equal(result.exit, expected, result.stderr + result.stdout);

      const lines = result.stdout.trim().split(/\r?\n/u);

      assert.equal(lines.length, 1);

      const output = narrow(parseJson(defined(lines[0])), outputGuard);

      assert.ok(
        Buffer.byteLength(output.summary, "utf-8") <= SUMMARY_MAX_BYTES
      );

      for (const key of ["v", "run", "reply", "await", "at"]) {
        assert.equal(Object.hasOwn(output, key), false, key);
      }

      return output;
    };

    const sessionInit = await run([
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
      const output = await run([...args, "--session", session]);

      return readReply(narrow(defined(output.path), text));
    };

    const bindFile = path.join(f.dir, "bind.json");

    fs.writeFileSync(
      bindFile,
      JSON.stringify({
        kind: "bind",
        key: "bind",
        by: "orchestrator",
        data: { spec: "governing.spec.md", plan: "work.plan.md" },
      })
    );

    await tool(["ledger", "append", bindFile]);

    const levelFile = path.join(f.dir, "level.json");

    fs.writeFileSync(
      levelFile,
      JSON.stringify({
        kind: "level",
        key: "level",
        by: "orchestrator",
        data: { level: "low" },
      })
    );

    await tool(["ledger", "append", levelFile]);

    const confirmFile = path.join(f.dir, "confirm.json");

    fs.writeFileSync(
      confirmFile,
      JSON.stringify({
        kind: "confirm",
        key: "confirm",
        by: "user",
        quote: "confirmed",
        data: {
          spec: artifactHash(
            "spec",
            fs.readFileSync(path.join(f.repo, "governing.spec.md"), "utf-8")
          ),
        },
      })
    );

    await tool(["ledger", "append", confirmFile]);
    await tool(["lint", "run", "work.plan.md"]);

    const review = async (args: string[]) => {
      const result = await tool(["review", "run", ...args, "--host", "codex"]);

      assert.equal(result.skipped, undefined);

      return readReply(narrow(defined(result.path), text));
    };

    const reviewed = await review(["work.plan.md", "--kind", "plan"]);

    assert.equal(reviewed.skipped, undefined);
    assert.deepEqual(reviewed.findings, []);
    assert.equal(f.launches().length, 1, "plan review launches the stub");

    // The base overlay keeps `plan-review` targets at 1 for `low`, so the plan needs its approval.
    const approvalFile = path.join(f.dir, "approval.json");

    fs.writeFileSync(
      approvalFile,
      JSON.stringify({
        kind: "approval",
        key: "approval",
        by: "user",
        quote: "approved",
        data: {
          spec: artifactHash(
            "spec",
            fs.readFileSync(path.join(f.repo, "governing.spec.md"), "utf-8")
          ),
          plan: artifactHash(
            "plan",
            fs.readFileSync(path.join(f.repo, "work.plan.md"), "utf-8")
          ),
        },
      })
    );

    await tool(["ledger", "append", approvalFile]);

    const writer = await tool(["worktree", "create", "T1"]);
    const brief = await tool(["brief", "render", "T1", "--host", "codex"]);

    assert.ok(
      fs
        .readFileSync(narrow(defined(brief.path), text), "utf-8")
        .includes("src/a.ts")
    );

    fs.writeFileSync(
      path.resolve(session, narrow(defined(writer.path), text), "src/a.ts"),
      "export const value = 2;\n"
    );

    await tool(["worktree", "land", "T1"]);

    const beforeReviewVerify = foldLedger(session).records.length;
    const evidenceDir = path.join(session, ".state", "evidence");
    const evidenceBefore = fs.readdirSync(evidenceDir);

    const reviewRefusal = await run(
      ["check", "run", "--criteria", "SC2", "--session", session],
      1
    );

    assert.equal(reviewRefusal.reason, "invalid-input");
    assert.match(reviewRefusal.summary, /review/iu);
    assert.equal(foldLedger(session).records.length, beforeReviewVerify);
    assert.deepEqual(fs.readdirSync(evidenceDir), evidenceBefore);

    await tool(["check", "run"]);

    const toolEvidence = foldLedger(session).records.filter(
      (record) => record.kind === "evidence"
    );

    assert.deepEqual(
      toolEvidence.map((record) =>
        narrow(defined(record.data["criterion"]), text)
      ),
      // The land check step records SC1 first; the plan-wide run records SC1 and the contract.
      ["SC1", "SC1", "contract"]
    );

    const integrationReview = await review(["integration", "--kind", "code"]);

    assert.deepEqual(integrationReview.findings, []);

    const proofFile = path.join(f.dir, "proof.json");

    const openedRecord = defined(
      foldLedger(session).records.find((r) => r.data.phase === "opened"),
      "opened integrate record"
    );

    fs.writeFileSync(
      proofFile,
      JSON.stringify({
        kind: "integrate",
        by: "orchestrator",
        data: {
          phase: "verification",
          cycle: 1,
          outcome: "no-op",
          head: defined(openedRecord.data["base"], "opened base"),
          reason: "fixture",
          open: [],
        },
      })
    );

    await tool(["ledger", "append", proofFile]);

    // Delivery waits for the manual decision on SC2, so the decision precedes it.
    const incomplete = await run(
      ["report", "complete", "--session", session],
      4
    );

    assert.equal(incomplete.reason, "criteria-unmet");

    const manualFile = path.join(f.dir, "review-manual.json");

    fs.writeFileSync(
      manualFile,
      JSON.stringify({
        kind: "manual-complete",
        key: "review-manual",
        by: "user",
        quote: "I reviewed the delivered behavior against the scenario.",
        data: { criterion: "SC2", evidence: "manual/docs-review.md" },
      })
    );

    await tool(["ledger", "append", manualFile]);

    const callerHead = f.git("rev-parse", "HEAD").trim();
    const delivered = await tool(DELIVER);

    assert.ok(text(delivered.source));
    assert.equal(delivered.committed, true);
    assert.equal(f.git("rev-parse", "HEAD").trim(), delivered.commit);
    assert.equal(f.git("rev-parse", "HEAD^").trim(), callerHead);
    assert.equal(delivered.from, callerHead);
    // The delivered tree is exactly the verified integration tree, and delivery stages nothing.
    assert.equal(
      f.git("rev-parse", "HEAD^{tree}").trim(),
      f
        .git(
          "-C",
          path.join(session, ".state/worktrees/integration"),
          "rev-parse",
          "HEAD^{tree}"
        )
        .trim()
    );
    assert.equal(f.git("diff", "--cached", "--name-only").trim(), "");
    assert.equal(
      fs.readFileSync(path.join(f.repo, "src/a.ts"), "utf-8"),
      "export const value = 2;\n"
    );

    const report = await tool(["report", "complete"]);

    const walkthrough = fs.readFileSync(
      path.resolve(session, narrow(defined(report.path), text)),
      "utf-8"
    );

    assert.match(walkthrough, /Verified[\s\S]*SC1/u);
    assert.match(walkthrough, /Manual[\s\S]*SC2/u);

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
  } finally {
    f.cleanup();
  }
});
