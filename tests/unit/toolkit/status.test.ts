import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";

import { incrementDesignSource } from "../../../scripts/fixtures/brief-golden-inputs.ts";
import type { IncrementRow } from "../../../scripts/fixtures/brief-golden-inputs.ts";
import {
  writeDb,
  writeManifestBody,
} from "../../../skills/dispatch/scripts/lib/session-db.ts";
import { readManifest } from "../../../skills/dispatch/scripts/lib/session.ts";
import { artifactHash } from "../../../skills/dispatch/scripts/toolkit/artifacts.ts";
import { main } from "../../../skills/dispatch/scripts/toolkit/cli.ts";
import {
  incompatibleIncrements,
  parseDesign,
} from "../../../skills/dispatch/scripts/toolkit/domain/design.ts";
import {
  generatedPaths,
  owedSyncReview,
} from "../../../skills/dispatch/scripts/toolkit/integration-state.ts";
import {
  appendRecords,
  currentHashes,
  foldLedger,
} from "../../../skills/dispatch/scripts/toolkit/ledger.ts";
import { textValue } from "../../../skills/dispatch/scripts/toolkit/narrow.ts";
import { SUMMARY_MAX_BYTES } from "../../../skills/dispatch/scripts/toolkit/output.ts";
import {
  checks as planChecks,
  loadPlan,
} from "../../../skills/dispatch/scripts/toolkit/plan-view.ts";
import { latest } from "../../../skills/dispatch/scripts/toolkit/records.ts";
import { completionNote } from "../../../skills/dispatch/scripts/toolkit/report.ts";
import {
  defined,
  dictionaryOf,
  flag,
  jsonObject,
  listOf,
  narrow,
  nullable,
  numeric,
  optional,
  parseJson,
  readJson,
  text,
  withFields,
} from "../../helpers/guards.ts";
import type { JsonObject } from "../../helpers/guards.ts";
import { fakeGit } from "./helpers/fake-git.ts";
import {
  confirmRejection,
  escalateRejection,
  REJECTED_FINDING,
  REJECTED_REVIEW,
  rejectMust,
} from "./helpers/rejection.ts";
import {
  leaseNames,
  patchManifest,
  sessionFixture,
  skipLowApproval,
  writePhasesConfig,
} from "./helpers/session.ts";

test("status report exposes bindings approval gate open escalations without a lease", async () => {
  const f = sessionFixture({ memory: true });

  try {
    f.artifact("mission.spec.md", "mission");
    const plan = f.artifact("work.plan.md", "plan");

    const append = async (
      kind: string,
      key: string,
      data: unknown,
      by = "orchestrator"
    ) =>
      await appendRecords(
        f.session,
        { kind, key, data, by, ...(by === "user" && { quote: "approved" }) },
        f.deps
      );

    await append("bind", "bind", {
      spec: "mission.spec.md",
      plan: "work.plan.md",
    });
    const hashes = currentHashes(f.root, latest(foldLedger(f.session), "bind"));
    await append("confirm", "confirm", { spec: hashes.spec }, "user");
    await append("approval", "approval", hashes, "user");
    await append("level", "level", { level: "high" });
    await append("escalation", "open-a", {
      id: "a",
      state: "open",
      summary: "first",
    });
    await append("escalation", "close-a", {
      id: "a",
      state: "resolved",
      summary: "done",
    });
    await append("escalation", "open-b", {
      id: "b",
      state: "open",
      summary: "pending",
    });

    const run = async () => {
      f.lines.length = 0;
      assert.equal(
        await main(["status", "show", "--session", f.session], f.deps),
        0
      );

      return readJson(
        defined(f.output().path),
        withFields({
          level: optional(text),
          bound: optional(jsonObject),
          current: optional(jsonObject),
          approved: optional(jsonObject),
          gate: optional(jsonObject),
          escalations: optional(listOf(jsonObject)),
          recordCount: optional(numeric),
        })
      );
    };

    const report = await run();
    assert.equal(report.level, "high");
    // The stored bind holds hashes, yet `bound` lists the paths only.
    assert.deepEqual(latest(foldLedger(f.session), "bind")?.data.hashes, {
      spec: hashes.spec,
      plan: hashes.plan,
    });
    assert.deepEqual(report.bound, {
      spec: "mission.spec.md",
      plan: "work.plan.md",
    });
    assert.deepEqual(report.current, hashes);
    assert.deepEqual(report.approved, hashes);
    assert.deepEqual(report.gate, { allowed: true });
    assert.deepEqual(report.escalations, [
      { id: "b", state: "open", summary: "pending" },
    ]);
    assert.equal(report.recordCount, 7);
    fs.writeFileSync(plan, "changed");
    const changed = await run();
    assert.deepEqual(changed.gate, {
      allowed: false,
      reason: "unrecorded-change",
      artifact: "plan",
    });
    assert.equal(changed.recordCount, 7);
    assert.deepEqual(leaseNames(f.session), []);
  } finally {
    f.cleanup();
  }
});

const PLAN = [
  "# Work",
  "## Task Map",
  "| ID | Title | Outcome | Prerequisites | Criteria |",
  "| --- | --- | --- | --- | --- |",
  "| T1 | File | Works | none | SC1, SC2 |",
  "## Proposed Changes",
  "### T1 \u2014 File",
  "#### [NEW] src/file.ts",
  "- Purpose: behavior.",
  "## Success Criteria",
  "",
  "- [SC1] Works (REQ-1 · check)",
  "- [SC2] Also works (REQ-1 · check)",
  "",
  "## Agent Details",
  "",
  "<details>",
  "<summary>Worker constraints, automated tests & design traceability</summary>",
  "",
  "### Checks & Seams",
  "- `node check`",
  "- `node check2`",
  "- `node contract`",
  "",
  "</details>",
  "",
].join("\n");

test("status retains missing automated criteria for manual completions and waivers", async () => {
  const f = sessionFixture({ memory: true });

  try {
    f.artifact("mission.spec.md", "mission");
    f.artifact("work.plan.md", PLAN);
    await appendRecords(
      f.session,
      {
        kind: "bind",
        key: "bind",
        by: "tool",
        data: { spec: "mission.spec.md", plan: "work.plan.md" },
      },
      f.deps
    );
    const cwd = path.join(f.session, ".state/worktrees/integration");
    fs.mkdirSync(cwd, { recursive: true });

    const head = "a".repeat(40);
    const tree = "b".repeat(40);

    f.deps.run = fakeGit({
      session: f.session,
      head,
      tree,
      testedTree: tree,
      changes: [],
      calls: [],
    });
    await appendRecords(
      f.session,
      {
        kind: "integrate",
        key: "opened",
        by: "tool",
        data: {
          phase: "opened",
          path: ".state/worktrees/integration",
          branch: "integration",
          base: head,
          dest: { path: f.root, branch: "main" },
        },
      },
      f.deps
    );
    await appendRecords(
      f.session,
      {
        kind: "manual-complete",
        key: "manual-complete",
        by: "user",
        quote: "accepted",
        data: { criterion: "SC1", evidence: "reviewed" },
      },
      f.deps
    );

    const states = async () => {
      f.lines.length = 0;
      await main(["status", "show", "--session", f.session], f.deps);

      const value = readJson(
        defined(f.output().path),
        withFields({
          criteria: listOf(text),
          criterionStatuses: listOf(
            withFields({
              criterion: text,
              state: text,
              commands: optional(listOf(text)),
            })
          ),
        })
      );

      return {
        criteria: value.criteria,
        rows: Object.fromEntries(
          value.criterionStatuses.map((row) => [row.criterion, row])
        ),
      };
    };

    const waive = async (command: string) =>
      await appendRecords(
        f.session,
        {
          kind: "waiver",
          key: `waiver:${command}`,
          by: "user",
          quote: "accepted",
          data: { command, reason: "accepted risk" },
        },
        f.deps
      );

    const before = await states();

    // A manual completion stands in for a check criterion whose commands lack a pass; the other rows name the missing commands.
    assert.deepEqual(before.criteria, ["SC1", "SC2", "contract"]);
    assert.equal(defined(before.rows["SC1"]).state, "manual");
    assert.equal(defined(before.rows["SC2"]).state, "missing");
    assert.deepEqual(defined(before.rows["SC2"]).commands, [
      "node check",
      "node check2",
      "node contract",
    ]);

    await waive("node check");
    await waive("node check2");

    const partial = await states();

    assert.equal(defined(partial.rows["SC2"]).state, "missing");
    assert.deepEqual(defined(partial.rows["SC2"]).commands, ["node contract"]);
    assert.equal(defined(partial.rows["contract"]).state, "missing");

    await waive("node contract");

    const all = await states();

    // Every command waived: a row reads waived, ahead of the manual completion, and still counts as lacking a pass.
    assert.deepEqual(
      ["SC1", "SC2", "contract"].map((id) => defined(all.rows[id]).state),
      ["waived", "waived", "waived"]
    );
    assert.deepEqual(all.criteria, ["SC1", "SC2", "contract"]);
  } finally {
    f.cleanup();
  }
});

test("status opens every criterion only when the Git tree reads fail, and surfaces a later invariant error", async (t) => {
  const f = sessionFixture({ memory: true });

  t.after(f.cleanup);
  f.artifact("mission.spec.md", "mission");
  f.artifact("work.plan.md", PLAN);
  await appendRecords(
    f.session,
    {
      kind: "bind",
      key: "bind",
      by: "tool",
      data: { spec: "mission.spec.md", plan: "work.plan.md" },
    },
    f.deps
  );
  fs.mkdirSync(path.join(f.session, ".state/worktrees/integration"), {
    recursive: true,
  });

  const head = "a".repeat(40);
  const { findLast } = Array.prototype;
  let treeRead: "fail" | "pass" = "fail";

  t.after(() => {
    // oxlint-disable-next-line no-extend-native -- restores the original if the injected fault never fired
    Array.prototype.findLast = findLast;
  });

  f.deps.run = fakeGit({
    session: f.session,
    head,
    tree: "b".repeat(40),
    testedTree: "b".repeat(40),
    changes: [],
    calls: [],
    onCall: (call) => {
      if (!call.argv.includes("write-tree")) {
        return;
      }

      if (treeRead === "fail") {
        throw new Error("git write-tree failed");
      }

      // The first fold scan after the tree reads stands in for a broken criterion invariant.
      // oxlint-disable-next-line no-extend-native -- one-shot fault injection, restored before it throws
      Array.prototype.findLast = () => {
        // oxlint-disable-next-line no-extend-native -- restores the original before the injected throw
        Array.prototype.findLast = findLast;
        throw new Error("criterion invariant broke");
      };
    },
  });
  await appendRecords(
    f.session,
    {
      kind: "integrate",
      key: "opened",
      by: "tool",
      data: {
        phase: "opened",
        path: ".state/worktrees/integration",
        branch: "integration",
        base: head,
        dest: { path: f.root, branch: "main" },
      },
    },
    f.deps
  );

  await main(["status", "show", "--session", f.session], f.deps);

  const fallback = readJson(
    defined(f.output().path),
    withFields({
      criteria: listOf(text),
      criterionStatuses: listOf(jsonObject),
    })
  );

  assert.deepEqual(
    fallback.criteria,
    planChecks(loadPlan(foldLedger(f.session), readManifest(f.session))).map(
      (check) => check.criterion
    )
  );
  assert.deepEqual(fallback.criterionStatuses, []);

  f.lines.length = 0;
  treeRead = "pass";

  assert.equal(
    await main(["status", "show", "--session", f.session], f.deps),
    2
  );
  assert.equal(f.output().reason, "fault");
  assert.match(f.output().summary, /criterion invariant broke/u);
});

test("status retains recovery status with broken and missing plan", async () => {
  const f = sessionFixture({ memory: true });

  try {
    f.artifact("mission.spec.md", "mission");
    const plan = f.artifact("work.plan.md", PLAN);
    await appendRecords(
      f.session,
      {
        kind: "bind",
        key: "bind",
        by: "tool",
        data: { spec: "mission.spec.md", plan: "work.plan.md" },
      },
      f.deps
    );
    await appendRecords(
      f.session,
      {
        kind: "level",
        key: "level",
        by: "orchestrator",
        data: { level: "low" },
      },
      f.deps
    );
    const cwd = path.join(f.session, ".state/worktrees/integration");
    fs.mkdirSync(cwd, { recursive: true });

    const head = "a".repeat(40);
    const tree = "b".repeat(40);

    f.deps.run = fakeGit({
      session: f.session,
      head,
      tree,
      testedTree: tree,
      changes: [],
      calls: [],
    });
    await appendRecords(
      f.session,
      {
        kind: "integrate",
        key: "opened",
        by: "tool",
        data: {
          phase: "opened",
          path: ".state/worktrees/integration",
          branch: "integration",
          base: head,
          dest: { path: f.root, branch: "main" },
        },
      },
      f.deps
    );
    await appendRecords(
      f.session,
      {
        kind: "writer",
        key: "writer",
        by: "tool",
        data: {
          phase: "launched",
          task: "T1",
          path: ".state/worktrees/T1-1",
          base: {
            commit: head,
            seq: 1,
            taskSection: `sha256:${"a".repeat(64)}`,
          },
        },
      },
      f.deps
    );
    await appendRecords(
      f.session,
      {
        kind: "escalation",
        key: "blocked",
        by: "orchestrator",
        data: { id: "E1", state: "open", summary: "Recovery needed" },
      },
      f.deps
    );
    await main(["status", "show", "--session", f.session], f.deps);

    // eslint-disable-next-line typescript/no-unsafe-assignment -- test binds the untyped JSON/fixture surface for assertions; narrowing would not change assertions
    const before = JSON.parse(
      fs.readFileSync(defined(f.output().path), "utf-8")
    );

    // Check broken plan behavior
    f.lines.length = 0;
    fs.writeFileSync(plan, "# Broken plan\n");
    assert.equal(
      await main(["status", "show", "--session", f.session], f.deps),
      0
    );

    // eslint-disable-next-line typescript/no-unsafe-assignment -- test binds the untyped JSON/fixture surface for assertions; narrowing would not change assertions
    const broken = JSON.parse(
      fs.readFileSync(defined(f.output().path), "utf-8")
    );

    for (const field of ["level", "bound", "escalations", "recordCount"]) {
      // eslint-disable-next-line typescript/no-unsafe-member-access -- test reads the untyped JSON/fixture surface under assertion; narrowing would not change assertions
      assert.deepEqual(broken[field], before[field], field);
    }

    // eslint-disable-next-line typescript/no-unsafe-member-access -- test reads the untyped JSON/fixture surface under assertion; narrowing would not change assertions
    assert.equal(broken.writers.state, "unavailable");
    // eslint-disable-next-line typescript/no-unsafe-member-access -- test reads the untyped JSON/fixture surface under assertion; narrowing would not change assertions
    assert.equal(broken.criteria.state, "unavailable");
    // eslint-disable-next-line typescript/no-unsafe-member-access -- test reads the untyped JSON/fixture surface under assertion; narrowing would not change assertions
    assert.ok(broken.writers.reason.length > 0);
    assert.match(
      // eslint-disable-next-line typescript/no-unsafe-argument, typescript/no-unsafe-member-access -- test forwards the untyped fixture value under assertion; narrowing would not change assertions; test reads the untyped JSON/fixture surface under assertion; narrowing would not change assertions
      broken.criteria.reason,
      /defect|missing|required|task|section/iu
    );

    // Check missing plan behavior
    f.lines.length = 0;
    fs.rmSync(plan);
    assert.equal(
      await main(["status", "show", "--session", f.session], f.deps),
      0
    );

    // eslint-disable-next-line typescript/no-unsafe-assignment -- test binds the untyped JSON/fixture surface for assertions; narrowing would not change assertions
    const missing = JSON.parse(
      fs.readFileSync(defined(f.output().path), "utf-8")
    );

    for (const field of ["level", "bound", "escalations", "recordCount"]) {
      // eslint-disable-next-line typescript/no-unsafe-member-access -- test reads the untyped JSON/fixture surface under assertion; narrowing would not change assertions
      assert.deepEqual(missing[field], before[field], field);
    }

    // eslint-disable-next-line typescript/no-unsafe-member-access -- test reads the untyped JSON/fixture surface under assertion; narrowing would not change assertions
    assert.equal(missing.writers.state, "unavailable");
    // eslint-disable-next-line typescript/no-unsafe-member-access -- test reads the untyped JSON/fixture surface under assertion; narrowing would not change assertions
    assert.equal(missing.criteria.state, "unavailable");
    // eslint-disable-next-line typescript/no-unsafe-member-access -- test reads the untyped JSON/fixture surface under assertion; narrowing would not change assertions
    assert.ok(missing.writers.reason.length > 0);
    // eslint-disable-next-line typescript/no-unsafe-member-access -- test reads the untyped JSON/fixture surface under assertion; narrowing would not change assertions
    assert.equal(missing.current.plan, null);
    // eslint-disable-next-line typescript/no-unsafe-argument, typescript/no-unsafe-member-access -- test forwards the untyped fixture value under assertion; narrowing would not change assertions; test reads the untyped JSON/fixture surface under assertion; narrowing would not change assertions
    assert.match(missing.criteria.reason, /unreadable/u);
  } finally {
    f.cleanup();
  }
});

test("landed delivery sets the status source: a written delivery has none until its commit is recorded", async () => {
  const f = sessionFixture({ memory: true });

  try {
    f.artifact("mission.spec.md", "mission");
    f.artifact("work.plan.md", PLAN);
    await appendRecords(
      f.session,
      {
        kind: "bind",
        by: "tool",
        key: "bind",
        data: { spec: "mission.spec.md", plan: "work.plan.md" },
      },
      f.deps
    );

    const source = "a".repeat(40);
    const dest = { path: f.root, branch: "main" };
    const relative = ".state/worktrees/integration";

    fs.mkdirSync(path.join(f.session, relative), { recursive: true });

    const state = {
      session: f.session,
      head: source,
      tree: "b".repeat(40),
      testedTree: "b".repeat(40),
      changes: [],
      calls: [],
    };

    f.deps.run = fakeGit(state);
    await appendRecords(
      f.session,
      {
        kind: "integrate",
        by: "tool",
        data: {
          phase: "opened",
          path: relative,
          branch: "integration",
          base: "f".repeat(40),
          dest,
        },
      },
      f.deps
    );
    await appendRecords(
      f.session,
      {
        kind: "integrate",
        by: "tool",
        data: {
          phase: "delivered",
          dest,
          from: "f".repeat(40),
          source,
        },
      },
      f.deps
    );

    const show = async () => {
      f.lines.length = 0;
      assert.equal(
        await main(["status", "show", "--session", f.session], f.deps),
        0
      );

      return readJson(
        defined(f.output().path),
        withFields({
          integration: withFields({
            undelivered: flag,
            source: nullable(text),
          }),
        })
      ).integration;
    };

    const written = await show();

    assert.equal(written.undelivered, true);
    assert.equal(written.source, null);

    await appendRecords(
      f.session,
      {
        kind: "integrate",
        by: "tool",
        data: { phase: "committed", commit: "c".repeat(40), source },
      },
      f.deps
    );

    const landed = await show();

    assert.equal(landed.source, source);
    assert.equal(landed.undelivered, false);
  } finally {
    f.cleanup();
  }
});

const write = (file: string, value: unknown) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value));
};

test("status budget and coverage admission reflect rulings and open slots", async () => {
  // status budget reflects rulings after completion
  {
    const f = sessionFixture({ memory: true });

    try {
      const review = "plan-work.plan";
      const directory = path.join(f.session, ".state/reviews", review);

      for (const round of [1, 2]) {
        fs.mkdirSync(path.join(directory, `round-${round}`), {
          recursive: true,
        });
        fs.writeFileSync(
          path.join(directory, `round-${round}`, "round.json"),
          JSON.stringify({
            round,
            generation: 1,
            mode: "full",
            cap: 2,
            roster: [],
            startSeq: 0,
            rulingSnapshot: "[]",
          })
        );
        fs.writeFileSync(
          path.join(directory, `round-${round}`, "findings.json"),
          JSON.stringify({
            review,
            round,
            cap: 2,
            findings:
              round === 2
                ? [{ id: "R2-F001", severity: "MUST", sources: [] }]
                : [],
          })
        );
      }

      const budget = async () => {
        f.lines.length = 0;
        assert.equal(
          await main(["status", "show", "--session", f.session], f.deps),
          0
        );

        return readJson(
          defined(f.output().path),
          withFields({ reviews: dictionaryOf(jsonObject) })
        ).reviews[review];
      };

      assert.deepEqual(await budget(), {
        cap: 2,
        ceiling: 4,
        nextRound: 3,
        asOfSeq: 0,
        state: "requires-continuation",
      });
      await appendRecords(
        f.session,
        {
          kind: "ruling",
          by: "orchestrator",
          key: "ruling-accepted",
          data: {
            subject: `review:${review}:R2-F001`,
            ruling: "accepted",
            fix: "proposed",
            rationale: "Fixed",
          },
        },
        f.deps
      );
      assert.deepEqual(await budget(), {
        cap: 2,
        ceiling: 4,
        nextRound: 3,
        asOfSeq: 1,
        state: "allowed",
      });
    } finally {
      f.cleanup();
    }
  }

  // status reports coverage admission for open and unreadable slots
  {
    const f = sessionFixture({ memory: true });

    try {
      const review = "code-integration";

      const directory = path.join(
        f.session,
        ".state/reviews",
        review,
        "round-1"
      );

      const roster = ["codex[0]", "opencode[1]"].map((slot, index) => ({
        slot,
        platform: "codex",
        index,
        reserve: false,
      }));

      write(path.join(directory, "round.json"), {
        round: 1,
        generation: 1,
        cap: 1,
        mode: "full",
        scope: "Full review",
        startSeq: 0,
        rulingSnapshot: "[]",
        spec: { path: "/spec.md", hash: `sha256:${"a".repeat(64)}` },
        target: { base: "b", head: "h" },
        roster,
      });
      write(path.join(directory, "gen-1/slots/opencode[1].json"), {
        slot: "opencode[1]",
        state: "done",
        text: "report",
      });
      write(path.join(directory, "gen-1/slots/codex[0].json"), {
        slot: "codex[0]",
        state: "failed",
        cls: "timeout",
        reason: "slow",
      });
      write(path.join(directory, "findings.json"), {
        review,
        round: 1,
        cap: 1,
        findings: [],
      });

      const budget = async () => {
        f.lines.length = 0;
        assert.equal(
          await main(["status", "show", "--session", f.session], f.deps),
          0
        );

        return readJson(
          defined(f.output().path),
          withFields({ reviews: dictionaryOf(jsonObject) })
        ).reviews[review];
      };

      // An entry-less failure cannot be ordered, so coverage is unreadable but status still answers.
      assert.deepEqual(await budget(), {
        cap: 1,
        ceiling: 3,
        nextRound: 2,
        asOfSeq: 0,
        state: "requires-continuation",
        coverage: { state: "unreadable" },
      });
      write(path.join(directory, "gen-1/attempts.json"), [
        { slot: "codex[0]", seq: 0, wholeTarget: true, outcome: "timeout" },
      ]);
      assert.deepEqual(await budget(), {
        cap: 1,
        ceiling: 3,
        nextRound: 2,
        asOfSeq: 0,
        state: "allowed",
        coverage: {
          state: "readable",
          open: ["codex[0]"],
          decision: "rerun",
          use: "free",
        },
      });
    } finally {
      f.cleanup();
    }
  }
});

test("statusReport reflects latest strict criterion evidence across pass-fail-pass", async () => {
  const f = sessionFixture({ memory: true });

  try {
    f.artifact("mission.spec.md", "mission");
    f.artifact("work.plan.md", PLAN);
    await appendRecords(
      f.session,
      {
        kind: "bind",
        key: "bind",
        by: "tool",
        data: { spec: "mission.spec.md", plan: "work.plan.md" },
      },
      f.deps
    );
    const cwd = path.join(f.session, ".state/worktrees/integration");
    fs.mkdirSync(cwd, { recursive: true });

    const head = "a".repeat(40);
    const tree = "b".repeat(40);

    f.deps.run = fakeGit({
      session: f.session,
      head,
      tree,
      testedTree: tree,
      changes: [],
      calls: [],
    });
    await appendRecords(
      f.session,
      {
        kind: "integrate",
        key: "opened",
        by: "tool",
        data: {
          phase: "opened",
          path: ".state/worktrees/integration",
          branch: "integration",
          base: head,
          dest: { path: f.root, branch: "main" },
        },
      },
      f.deps
    );

    const { checks } = loadPlan(foldLedger(f.session), readManifest(f.session));

    // One run: every plan command records a result; `exit` is the result of the first.
    const appendEv = async (seqTag: string, exit: number) => {
      for (const [index, command] of checks.entries()) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- sequential ledger appends keep one order
        await appendRecords(
          f.session,
          {
            kind: "evidence",
            key: `${seqTag}-${index}`,
            by: "tool",
            data: {
              command,
              tree,
              clean: true,
              before: tree,
              after: tree,
              exit: index === 0 ? exit : 0,
              path: `.state/evidence/${seqTag}-${index}.json`,
            },
          },
          f.deps
        );
      }
    };

    const readStatus = async () => {
      f.lines.length = 0;
      assert.equal(
        await main(["status", "show", "--session", f.session], f.deps),
        0
      );

      const report = readJson(
        defined(f.output().path),
        withFields({
          criteria: listOf(text),
          criterionStatuses: listOf(
            withFields({ criterion: text, state: text })
          ),
        })
      );

      return {
        state: report.criterionStatuses.find((row) => row.criterion === "SC1")
          ?.state,
        needsCheck: report.criteria.includes("SC1"),
      };
    };

    await appendEv("pass-1", 0);
    assert.deepEqual(await readStatus(), {
      state: "verified",
      needsCheck: false,
    });
    await appendEv("fail-1", 1);
    assert.deepEqual(await readStatus(), {
      state: "missing",
      needsCheck: true,
    });
    await appendEv("pass-2", 0);
    assert.deepEqual(await readStatus(), {
      state: "verified",
      needsCheck: false,
    });
  } finally {
    f.cleanup();
  }
});

// The design branch adds the caught error as evidence; review-round states carry none.
const unreadableView = (value: unknown) => {
  assert.ok(jsonObject(value));

  const { evidence: _evidence, ...rest } = value;

  return rest;
};

test("compact status reports plan-pending before binding, including an empty ledger, and keeps corrupt ledgers unreadable", async () => {
  const f = sessionFixture({ memory: true });

  try {
    assert.equal(
      await main(
        ["status", "show", "--resume", "--session", f.session],
        f.deps
      ),
      0
    );
    assert.deepEqual(
      JSON.parse(fs.readFileSync(defined(f.output().path), "utf-8")),
      {
        next: "continue",
        reason: "plan-pending",
        action: "plan",
      }
    );
    f.lines.length = 0;
    await appendRecords(
      f.session,
      {
        kind: "note",
        key: "retained",
        by: "tool",
        data: { text: "Session retained" },
      },
      f.deps
    );
    assert.equal(
      await main(
        ["status", "show", "--resume", "--session", f.session],
        f.deps
      ),
      0
    );

    assert.deepEqual(
      JSON.parse(fs.readFileSync(defined(f.output().path), "utf-8")),
      {
        next: "continue",
        reason: "plan-pending",
        action: "plan",
      }
    );

    f.lines.length = 0;
    f.artifact("mission.spec.md", "mission");
    f.artifact("work.design.md", "design");
    await appendRecords(
      f.session,
      {
        kind: "bind",
        key: "bind-spec-design",
        by: "tool",
        data: { spec: "mission.spec.md", design: "work.design.md" },
      },
      f.deps
    );
    assert.equal(
      await main(
        ["status", "show", "--resume", "--session", f.session],
        f.deps
      ),
      0
    );

    const defective: unknown = JSON.parse(
      fs.readFileSync(defined(f.output().path), "utf-8")
    );

    assert.ok(jsonObject(defective));
    assert.match(
      textValue(defective["evidence"]),
      /missing-section: Design requires ## At a Glance\./u
    );
    assert.deepEqual(unreadableView(defective), {
      next: "inspect",
      reason: "state-unreadable",
      action: "status show",
      increments: [],
    });

    f.lines.length = 0;
    writeDb(f.session, (tx) => {
      tx.prepare(
        "INSERT INTO ledger(seq, kind, key, by, at, record) VALUES (99, 'note', 'bad', 'tool', 'x', 'not json')"
      ).run();
    });
    assert.equal(
      await main(
        ["status", "show", "--resume", "--session", f.session],
        f.deps
      ),
      0
    );

    const { evidence, ...unreadable } = narrow(
      JSON.parse(fs.readFileSync(defined(f.output().path), "utf-8")),
      withFields({ evidence: text })
    );

    // The cause that follows the sequence is the JSON parser's own text.
    assert.match(evidence, /^invalid record at seq 99: ./u);
    assert.deepEqual(unreadable, {
      next: "inspect",
      reason: "state-unreadable",
      action: "status show",
    });
  } finally {
    f.cleanup();
  }
});

test("cleanup checkpoints require a clean descendant of the integration base and intact proof", async () => {
  const f = sessionFixture({ memory: true });

  try {
    // The skip checkpoint reads the bound plan's declared tests.
    f.artifact("mission.spec.md", "mission");
    f.artifact("work.plan.md", PLAN);
    await appendRecords(
      f.session,
      {
        kind: "bind",
        key: "bind",
        by: "tool",
        data: { spec: "mission.spec.md", plan: "work.plan.md" },
      },
      f.deps
    );

    const relative = ".state/worktrees/integration";
    fs.mkdirSync(path.join(f.session, relative), { recursive: true });

    const base = "a".repeat(40);
    const first = "b".repeat(40);
    const second = "c".repeat(40);
    const tree = "d".repeat(40);

    const dest = { path: f.root, branch: "main" };

    const opening = await appendRecords(
      f.session,
      {
        kind: "integrate",
        key: "opened",
        by: "tool",
        data: {
          phase: "opened",
          path: relative,
          branch: "integration",
          base,
          dest,
        },
      },
      f.deps
    );

    let head = first;
    let dirty = false;
    let diverged = false;

    // eslint-disable-next-line typescript/promise-function-async -- mock returns a Promise; async would require a no-op await
    f.deps.run = ([, ...args]) => {
      let stdout = "";
      let exit = 0;

      if (args[0] === "rev-parse") {
        stdout = args[1] === "HEAD" ? head : tree;
      } else if (args[0] === "diff") {
        const renamed = args.includes("--no-renames")
          ? "src/former.ts\0docs/renamed.md\0"
          : "docs/renamed.md\0";

        stdout = args.filter((arg) => arg === base).length > 1 ? "" : renamed;
      } else if (args[0] === "merge-base") {
        exit = diverged ? 1 : 0;
      } else if (args[0] === "status") {
        stdout = dirty ? "?? dirty.md\n" : "";
      } else {
        assert.fail(JSON.stringify(args));
      }

      return Promise.resolve({ exit, stdout, stderr: "" });
    };

    const status = async () => {
      f.lines.length = 0;
      assert.equal(
        await main(
          ["status", "show", "--resume", "--session", f.session],
          f.deps
        ),
        0
      );

      return readJson(
        defined(f.output().path),
        withFields({ cleanup: optional(text) })
      ).cleanup;
    };

    const checkpoint = async (mode: string, value: JsonObject, exit = 0) => {
      f.lines.length = 0;
      assert.equal(
        await main(
          ["ledger", "append", "-", "--cleanup", mode, "--session", f.session],
          {
            ...f.deps,
            readStdin: () => JSON.stringify(value),
          }
        ),
        exit
      );
    };

    assert.equal(await status(), "unbound");
    await checkpoint("skip", { head: first });
    const skip = defined(latest(foldLedger(f.session), "note"));
    assert.equal(skip.key, `test-cleanup:skip:${opening.seq}:${first}`);
    assert.deepEqual(parseJson(narrow(skip.data.text, text), jsonObject), {
      openingSeq: opening.seq,
      head: first,
      tree,
      paths: ["docs/renamed.md", "src/former.ts"],
    });
    assert.equal(await status(), "checkpoint");

    head = second;
    assert.equal(await status(), "checkpoint");
    await checkpoint("skip", { head: first }, 4);
    dirty = true;
    assert.equal(await status(), "unbound");
    await checkpoint("skip", { head: second }, 4);
    dirty = false;
    diverged = true;
    assert.equal(await status(), "unbound");
    diverged = false;

    await checkpoint("skip", { head: second });
    assert.equal(
      defined(latest(foldLedger(f.session), "note")).key,
      `test-cleanup:skip:${opening.seq}:${second}`
    );
    await appendRecords(
      f.session,
      {
        kind: "integrate",
        by: "tool",
        data: {
          phase: "test-cleanup",
          from: head,
          fromTree: tree,
          to: head,
          deleted: 0,
          merged: 0,
        },
      },
      f.deps
    );
    assert.equal(await status(), "checkpoint");
    dirty = true;
    assert.equal(await status(), "unbound");
    dirty = false;
    head = base;
    await checkpoint("skip", { head: base });
    assert.deepEqual(
      parseJson(
        narrow(defined(latest(foldLedger(f.session), "note")).data.text, text),
        withFields({ paths: listOf(text) })
      ).paths,
      []
    );
    assert.equal(await status(), "checkpoint");
  } finally {
    f.cleanup();
  }
});

test("compact status points to the active round as history grows and rejects unreadable pointers", async (t) => {
  const f = sessionFixture();
  skipLowApproval(f);

  try {
    f.deps.skillRoot = path.join(f.root, "isolated-skill");

    const base = "a".repeat(40);
    const head = "b".repeat(40);

    const specPath = f.artifact("mission.spec.md", "# Mission");
    f.artifact("work.plan.md", PLAN);

    const append = async (
      kind: string,
      key: string,
      data: JsonObject,
      by = "tool"
    ) =>
      await appendRecords(
        f.session,
        { kind, key, by, data, ...(by === "user" && { quote: "confirmed" }) },
        f.deps
      );

    await append("bind", "bind", {
      spec: "mission.spec.md",
      plan: "work.plan.md",
    });
    const hashes = currentHashes(f.root, latest(foldLedger(f.session), "bind"));
    await append("level", "level", { level: "low" });
    await append("confirm", "confirm", { spec: hashes.spec }, "user");
    const relative = ".state/worktrees/integration";
    fs.mkdirSync(path.join(f.session, relative), { recursive: true });
    await append("integrate", "opened", {
      phase: "opened",
      path: relative,
      branch: "integration",
      base,
      dest: { path: f.root, branch: "main" },
    });
    await append("integrate", "done", {
      phase: "done",
      task: "T1",
      commit: head,
    });
    // eslint-disable-next-line typescript/promise-function-async -- mock returns a Promise; async would require a no-op await
    f.deps.run = ([, ...args]) => {
      let stdout: string;

      if (args[0] === "diff" && args[1] === "--name-only") {
        stdout = "src/file.ts\0";
      } else if (args[0] === "rev-parse") {
        stdout = head;
      } else {
        stdout = "";
      }

      return Promise.resolve({
        exit: 0,
        stdout,
        stderr: "",
      });
    };

    const series = ".state/reviews/code-integration";

    // oxlint-disable-next-line eslint/no-shadow -- local fixture binding intentionally mirrors shared name
    const write = (relative: string, value: unknown) => {
      const file = path.join(f.session, relative);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, JSON.stringify(value));

      return file;
    };

    const status = async (compact: boolean) => {
      f.lines.length = 0;
      assert.equal(
        await main(
          [
            "status",
            "show",
            ...(compact ? ["--resume"] : []),
            "--session",
            f.session,
          ],
          f.deps
        ),
        0
      );
      const bytes = fs.readFileSync(defined(f.output().path));

      return {
        bytes: bytes.length,
        // eslint-disable-next-line typescript/no-unsafe-assignment -- test binds the untyped JSON/fixture surface for assertions; narrowing would not change assertions
        value: JSON.parse(bytes.toString("utf-8")),
      };
    };

    const slot = "codex[0]";

    let prefix = "";
    let roundFile = "";

    const metadata = {
      round: 0,
      generation: 1,
      cap: 40,
      level: "low",
      pins: null,
      startSeq: 0,
      rulingSnapshot: "[]",
      mode: "full",
      scope: "Full review",
      spec: { path: fs.realpathSync.native(specPath), hash: hashes.spec },
      artifacts: hashes,
      target: { base, head },
      roster: [
        { slot, platform: "codex", index: 0, native: true, reserve: false },
        {
          slot: "agy[0]",
          platform: "agy",
          index: 0,
          native: false,
          reserve: false,
        },
        {
          slot: "claude[0]",
          platform: "claude",
          index: 0,
          native: true,
          reserve: true,
        },
      ],
    };

    const sizes: { rounds: number; compact: number; detailed: number }[] = [];

    for (let number = 1; number <= 20; number += 1) {
      if (number > 1) {
        write(`${prefix}/findings.json`, {
          review: "code-integration",
          round: number - 1,
          findings: [],
          failed: [],
        });
      }

      prefix = `${series}/round-${number}`;
      roundFile = `${prefix}/round.json`;
      write(roundFile, { ...metadata, round: number });
      write(`${prefix}/gen-1/checkout-report.json`, {
        asOfSeq: 5,
        repositoryChanges: [
          { cwd: f.root, paths: ["a-path-changed-during-review.md"] },
        ],
      });

      if (![1, 5, 20].includes(number)) {
        continue;
      }

      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
      const compact = await status(true);
      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
      const details = await status(false);

      assert.deepEqual(compact.value, {
        next: "review",
        reason: "round-pending",
        action: "review run",
        round: roundFile,
        cleanup: "unbound",
      });
      assert.ok(compact.bytes <= 2048);
      sizes.push({
        rounds: number,
        compact: compact.bytes,
        detailed: details.bytes,
      });
    }

    assert.ok(
      defined(sizes[2]).compact < defined(sizes[2]).detailed,
      JSON.stringify(sizes)
    );

    const prefixBytes = sizes
      .map(
        ({ rounds, compact, detailed }) => `${rounds}: ${compact}/${detailed}`
      )
      .join(", ");

    assert.ok(
      defined(sizes[0]).detailed < defined(sizes[2]).detailed,
      prefixBytes
    );
    t.diagnostic(
      `Round count and compact/detailed UTF-8 bytes — ${prefixBytes}`
    );

    const nativePath = `${prefix}/gen-1/slots/${slot}.json`;

    const reply = path.join(
      f.session,
      prefix,
      "gen-1/replies",
      `${slot}.abcdef.md`
    );

    fs.mkdirSync(path.dirname(reply), { recursive: true });

    const pending = {
      slot,
      state: "native",
      platform: "codex",
      attempt: `${slot}#abcdef`,
      replyPath: reply,
    };

    write(nativePath, pending);
    const statusResult = await status(true);

    assert.deepEqual(statusResult.value, {
      next: "inspect",
      reason: "native-pending",
      action: "review run",
      round: roundFile,
      evidence: nativePath,
      cleanup: "unbound",
    });

    const unreadable = {
      next: "inspect",
      reason: "state-unreadable",
      action: "status show",
      cleanup: "unbound",
    };

    write(nativePath, {
      ...pending,
      platform: "agy",
      attempt: "agy[0]#abcdef",
    });
    const statusResult2 = await status(true);

    assert.deepEqual(unreadableView(statusResult2.value), unreadable);

    const reserve = {
      ...pending,
      platform: "claude",
      attempt: "claude[0]#abcdef",
    };

    write(nativePath, reserve);
    const statusResult3 = await status(true);

    assert.deepEqual(unreadableView(statusResult3.value), unreadable);
    write(`${prefix}/gen-1/fanout.json`, { reserveUsedBy: slot });
    const statusResult4 = await status(true);

    // eslint-disable-next-line typescript/no-unsafe-member-access -- test reads the untyped JSON/fixture surface under assertion; narrowing would not change assertions
    assert.equal(statusResult4.value.reason, "native-pending");
    write(nativePath, {
      ...pending,
      replyPath: path.join(f.root, "outside.md"),
    });
    const statusResult5 = await status(true);

    assert.deepEqual(unreadableView(statusResult5.value), unreadable);
    fs.unlinkSync(path.join(f.session, nativePath));
    const slotsDir = path.dirname(path.join(f.session, nativePath));
    fs.rmdirSync(slotsDir);
    const externalSlots = path.join(f.root, "external-slots");
    fs.mkdirSync(externalSlots);
    fs.symlinkSync(externalSlots, slotsDir, "junction");
    fs.rmdirSync(externalSlots);
    const statusResult6 = await status(true);

    assert.deepEqual(unreadableView(statusResult6.value), unreadable);
    fs.unlinkSync(slotsDir);
    const olderFindings = `${series}/round-19/findings.json`;
    write(olderFindings, {
      review: "code-integration",
      round: 19,
      failed: [],
      findings: [{ id: "R19-F001", severity: "SHOULD" }],
    });
    const statusResult7 = await status(true);

    assert.deepEqual(statusResult7.value, {
      next: "adjudicate",
      reason: "findings-pending",
      action: "adjudicate",
      evidence: olderFindings,
      cleanup: "unbound",
    });
    write(olderFindings, {
      review: "code-integration",
      round: 19,
      failed: [],
      findings: [],
    });

    write(roundFile, { ...metadata, round: 20, level: "xhigh" });
    const statusResult8 = await status(true);

    assert.deepEqual(statusResult8.value, {
      next: "inspect",
      reason: "gate-blocked",
      action: "status show",
      evidence: "level",
      cleanup: "unbound",
    });
    write(roundFile, { ...metadata, round: 20 });

    const findingsFile = `${prefix}/findings.json`;
    write(findingsFile, {
      review: "code-integration",
      round: 20,
      failed: ["agy[0]"],
      findings: [],
    });
    write(nativePath, {
      slot,
      state: "done",
      text: '{"status":"CLEAN","findings":[]}',
    });
    write(`${prefix}/gen-1/slots/agy[0].json`, {
      slot: "agy[0]",
      state: "failed",
      cls: "timeout",
      reason: "slow",
    });
    write(`${prefix}/gen-1/attempts.json`, [
      { slot: "agy[0]", seq: 5, wholeTarget: true, outcome: "timeout" },
    ]);
    const statusResult9 = await status(true);

    assert.deepEqual(statusResult9.value, {
      next: "review",
      reason: "review-required",
      action: "review run",
      round: roundFile,
      cleanup: "unbound",
    });
    fs.unlinkSync(path.join(f.session, findingsFile));

    write(roundFile, { ...metadata, round: 20, pins: undefined });
    const statusResult10 = await status(true);

    assert.deepEqual(statusResult10.value, {
      next: "inspect",
      reason: "arguments-unavailable",
      action: "arguments",
      round: roundFile,
      cleanup: "unbound",
    });
    write(roundFile, { ...metadata, round: 20, pins: ["codex"] });
    const statusResult11 = await status(true);

    assert.deepEqual(unreadableView(statusResult11.value), unreadable);
    fs.writeFileSync(path.join(f.session, roundFile), "{invalid");
    const statusResult12 = await status(true);

    assert.deepEqual(unreadableView(statusResult12.value), unreadable);
    fs.rmSync(path.join(f.session, prefix), { recursive: true });
    const outside = path.join(f.root, "outside-round");
    fs.mkdirSync(outside);
    fs.writeFileSync(
      path.join(outside, "round.json"),
      JSON.stringify({ ...metadata, round: 20 })
    );
    fs.symlinkSync(outside, path.join(f.session, prefix), "junction");
    const statusResult13 = await status(true);

    assert.deepEqual(unreadableView(statusResult13.value), unreadable);
  } finally {
    f.cleanup();
  }
});

const resumeCompact = async (f: ReturnType<typeof sessionFixture>) => {
  f.lines.length = 0;
  assert.equal(
    await main(["status", "show", "--resume", "--session", f.session], f.deps),
    0
  );

  return readJson(defined(f.output().path), jsonObject);
};

const setupLowOpened = async (f: ReturnType<typeof sessionFixture>) => {
  f.artifact("mission.spec.md", "mission");
  const planFile = f.artifact("work.plan.md", PLAN);
  await appendRecords(
    f.session,
    {
      kind: "bind",
      key: "bind",
      by: "tool",
      data: { spec: "mission.spec.md", plan: "work.plan.md" },
    },
    f.deps
  );
  const hashes = currentHashes(f.root, latest(foldLedger(f.session), "bind"));
  await appendRecords(
    f.session,
    {
      kind: "level",
      key: "level",
      by: "orchestrator",
      data: { level: "low" },
    },
    f.deps
  );
  await appendRecords(
    f.session,
    {
      kind: "confirm",
      key: "confirm",
      by: "user",
      quote: "confirmed",
      data: { spec: hashes.spec },
    },
    f.deps
  );
  const integrationDir = path.join(f.session, ".state/worktrees/integration");
  fs.mkdirSync(integrationDir, { recursive: true });
  const head = "a".repeat(40);
  const tree = "b".repeat(40);
  f.deps.run = fakeGit({
    session: f.session,
    head,
    tree,
    testedTree: tree,
    changes: [],
    calls: [],
  });
  await appendRecords(
    f.session,
    {
      kind: "integrate",
      key: "opened",
      by: "tool",
      data: {
        phase: "opened",
        path: ".state/worktrees/integration",
        branch: "integration",
        base: head,
        dest: { path: f.root, branch: "main" },
      },
    },
    f.deps
  );

  return { planFile, integrationDir };
};

const pathVariant = (
  f: ReturnType<typeof sessionFixture>,
  tag: string,
  kind: "absolute" | "traversing" | "symlink"
) => {
  if (kind === "absolute") {
    return path.join(f.root, `outside-${tag}`);
  }

  if (kind === "traversing") {
    return `../../outside-${tag}`;
  }

  const symlinkTarget = path.join(f.root, `symlink-target-${tag}`);
  fs.mkdirSync(symlinkTarget, { recursive: true });
  const symlinkRel = `.state/worktrees/link-${tag}`;
  const symlinkFull = path.join(f.session, symlinkRel);
  fs.mkdirSync(path.dirname(symlinkFull), { recursive: true });
  fs.symlinkSync(symlinkTarget, symlinkFull, "junction");

  return symlinkRel;
};

const checkTerminalResumeState = async (
  terminal:
    | "deliver-started"
    | "written"
    | "noop"
    | "committed"
    | "completed"
    | "closed"
    | "delivered-then-closed"
    | "closed-then-delivered"
    | "sync-clean"
    | "sync-conflict"
    | "sync-unmerged"
) => {
  const f = sessionFixture({ memory: true });

  try {
    f.artifact("mission.spec.md", "mission");
    f.artifact("work.plan.md", PLAN);
    await appendRecords(
      f.session,
      {
        kind: "bind",
        key: "bind",
        by: "tool",
        data: { spec: "mission.spec.md", plan: "work.plan.md" },
      },
      f.deps
    );

    const hashes = currentHashes(f.root, latest(foldLedger(f.session), "bind"));

    await appendRecords(
      f.session,
      {
        kind: "confirm",
        key: "confirm",
        by: "user",
        quote: "confirmed",
        data: { spec: hashes.spec },
      },
      f.deps
    );
    await appendRecords(
      f.session,
      {
        kind: "approval",
        key: "approval",
        by: "user",
        quote: "approved",
        data: hashes,
      },
      f.deps
    );

    const base = "a".repeat(40);
    const source = "b".repeat(40);
    const commitHash = "c".repeat(40);
    const dest = { path: f.root, branch: "main" };

    const integrationDir = path.join(f.session, ".state/worktrees/integration");

    fs.mkdirSync(integrationDir, { recursive: true });
    const gitCalls: string[][] = [];

    // eslint-disable-next-line typescript/promise-function-async -- mock returns a Promise; async would require a no-op await
    f.deps.run = (argv) => {
      gitCalls.push(argv);

      return Promise.resolve({
        exit: 0,
        stdout: `${source}\n`,
        stderr: "",
      });
    };

    await appendRecords(
      f.session,
      {
        kind: "integrate",
        key: "opened",
        by: "tool",
        data: {
          phase: "opened",
          path: ".state/worktrees/integration",
          branch: "integration",
          base,
          dest,
        },
      },
      f.deps
    );

    const unmergedQuery = [
      "git",
      "diff",
      "--name-only",
      "--diff-filter=U",
      "--no-renames",
      "-z",
      "--",
    ];

    let expectedCalls: string[][] = [];

    if (terminal.startsWith("sync-")) {
      await appendRecords(
        f.session,
        {
          kind: "integrate",
          key: "sync-started",
          by: "tool",
          data: {
            phase: "sync-started",
            from: base,
            to: commitHash,
            head: source,
          },
        },
        f.deps
      );

      if (terminal === "sync-conflict") {
        await appendRecords(
          f.session,
          {
            kind: "integrate",
            key: "sync-conflict",
            by: "tool",
            data: { phase: "sync-conflict", to: commitHash, paths: ["a.txt"] },
          },
          f.deps
        );
      } else {
        const unmerged = terminal === "sync-unmerged" ? "a.txt\n" : "";

        // eslint-disable-next-line typescript/promise-function-async -- mock returns a Promise; async would require a no-op await
        f.deps.run = (argv) => {
          gitCalls.push(argv);

          return Promise.resolve({ exit: 0, stdout: unmerged, stderr: "" });
        };

        expectedCalls = [unmergedQuery];
      }

      assert.deepEqual(
        await resumeCompact(f),
        terminal === "sync-clean"
          ? {
              next: "continue",
              reason: "delivery-pending",
              action: "worktree deliver",
              cleanup: "unbound",
            }
          : {
              next: "inspect",
              reason: "sync-conflict",
              action: "worktree deliver",
              cleanup: "unbound",
            }
      );
    } else if (terminal === "deliver-started") {
      await appendRecords(
        f.session,
        {
          kind: "integrate",
          key: "deliver-started",
          by: "tool",
          data: {
            phase: "deliver-started",
            dest,
            from: base,
            source,
          },
        },
        f.deps
      );
      assert.deepEqual(await resumeCompact(f), {
        next: "continue",
        reason: "delivery-pending",
        action: "worktree deliver",
        cleanup: "unbound",
      });
    } else if (terminal === "written") {
      for (const phase of ["deliver-started", "delivered"]) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- records append in order.
        await appendRecords(
          f.session,
          {
            kind: "integrate",
            key: phase,
            by: "tool",
            data: { phase, dest, from: base, source },
          },
          f.deps
        );
      }

      assert.deepEqual(await resumeCompact(f), {
        next: "continue",
        reason: "delivery-pending",
        action: "worktree deliver",
        cleanup: "unbound",
      });
    } else if (terminal === "noop") {
      await appendRecords(
        f.session,
        {
          kind: "integrate",
          key: "delivered",
          by: "tool",
          data: {
            phase: "delivered",
            dest,
            from: source,
            source,
            noop: true,
          },
        },
        f.deps
      );
      assert.deepEqual(await resumeCompact(f), {
        next: "continue",
        reason: "delivered",
        action: "report complete",
        cleanup: "unbound",
      });

      fs.rmSync(integrationDir, { recursive: true, force: true });
      f.lines.length = 0;
      assert.equal(
        await main(["status", "show", "--session", f.session], f.deps),
        0
      );

      const detailed = readJson(
        defined(f.output().path),
        withFields({ integration: withFields({ state: text }) })
      );

      assert.equal(detailed.integration.state, "missing");
      assert.deepEqual(await resumeCompact(f), {
        next: "continue",
        reason: "delivered",
        action: "report complete",
        cleanup: "unbound",
      });
    } else if (terminal === "committed") {
      await appendRecords(
        f.session,
        {
          kind: "integrate",
          key: "delivered",
          by: "tool",
          data: { phase: "delivered", dest, from: base, source },
        },
        f.deps
      );
      await appendRecords(
        f.session,
        {
          kind: "integrate",
          key: "committed",
          by: "tool",
          data: { phase: "committed", commit: commitHash, source },
        },
        f.deps
      );
      assert.deepEqual(await resumeCompact(f), {
        next: "continue",
        reason: "delivered",
        action: "report complete",
        cleanup: "unbound",
      });
    } else if (terminal === "completed") {
      await appendRecords(
        f.session,
        {
          kind: "integrate",
          key: "delivered",
          by: "tool",
          data: {
            phase: "delivered",
            dest,
            from: source,
            source,
            noop: true,
          },
        },
        f.deps
      );

      const appendCompletionNote = async () => {
        await appendRecords(
          f.session,
          completionNote(foldLedger(f.session)),
          f.deps
        );
      };

      const delivered = {
        next: "continue",
        reason: "delivered",
        action: "report complete",
        cleanup: "unbound",
      };

      assert.deepEqual(await resumeCompact(f), delivered);
      await appendCompletionNote();

      const complete = {
        next: "done",
        reason: "complete",
        cleanup: "unbound",
      };

      assert.deepEqual(await resumeCompact(f), complete);

      await appendRecords(
        f.session,
        {
          kind: "level",
          key: "level:late",
          by: "orchestrator",
          data: { level: "low" },
        },
        f.deps
      );
      assert.deepEqual(await resumeCompact(f), delivered);
      await appendCompletionNote();
      assert.deepEqual(await resumeCompact(f), complete);
    } else {
      // A delivery recorded before or after the close never reopens the session.
      const delivery = async (round: number) => {
        await appendRecords(
          f.session,
          {
            kind: "integrate",
            key: `delivered-${round}`,
            by: "tool",
            data: { phase: "delivered", dest, from: base, source },
          },
          f.deps
        );
        await appendRecords(
          f.session,
          {
            kind: "integrate",
            key: `committed-${round}`,
            by: "tool",
            data: { phase: "committed", commit: commitHash, source },
          },
          f.deps
        );
      };

      if (terminal === "delivered-then-closed") {
        await delivery(1);
      }

      await appendRecords(
        f.session,
        {
          kind: "integrate",
          key: "closed",
          by: "tool",
          data: { phase: "closed", reason: "Session complete" },
        },
        f.deps
      );

      if (terminal === "closed-then-delivered") {
        await delivery(1);
        await delivery(2);
      }

      assert.deepEqual(await resumeCompact(f), {
        next: "inspect",
        reason: "closed",
        action: "worktree cleanup",
        cleanup: "unbound",
      });
    }

    assert.deepEqual(gitCalls, expectedCalls);
  } finally {
    f.cleanup();
  }
};

test("compact status distinguishes pre-integration approval, baseline, and landed delivery states", async () => {
  // Pre-integration: approval-pending then baseline-pending
  {
    const f = sessionFixture({ memory: true });

    try {
      f.artifact("mission.spec.md", "mission");
      f.artifact("work.plan.md", PLAN);
      await appendRecords(
        f.session,
        {
          kind: "bind",
          key: "bind",
          by: "tool",
          data: { spec: "mission.spec.md", plan: "work.plan.md" },
        },
        f.deps
      );
      await appendRecords(
        f.session,
        {
          kind: "level",
          key: "level",
          by: "orchestrator",
          data: { level: "medium" },
        },
        f.deps
      );

      assert.deepEqual(await resumeCompact(f), {
        next: "inspect",
        reason: "approval-pending",
        action: "approval",
      });

      const hashes = currentHashes(
        f.root,
        latest(foldLedger(f.session), "bind")
      );

      await appendRecords(
        f.session,
        {
          kind: "confirm",
          key: "confirm",
          by: "user",
          quote: "confirmed",
          data: { spec: hashes.spec },
        },
        f.deps
      );
      assert.deepEqual(await resumeCompact(f), {
        next: "inspect",
        reason: "approval-pending",
        action: "approval",
      });

      await appendRecords(
        f.session,
        {
          kind: "approval",
          key: "approval",
          by: "user",
          quote: "approved",
          data: hashes,
        },
        f.deps
      );
      assert.deepEqual(await resumeCompact(f), {
        next: "continue",
        reason: "baseline-pending",
        action: "check run",
      });
    } finally {
      f.cleanup();
    }
  }

  // Terminal integration states run sequentially because memoryFs hooks global fs.
  await checkTerminalResumeState("deliver-started");
  await checkTerminalResumeState("written");
  await checkTerminalResumeState("noop");
  await checkTerminalResumeState("committed");
  await checkTerminalResumeState("completed");
  await checkTerminalResumeState("closed");
  await checkTerminalResumeState("delivered-then-closed");
  await checkTerminalResumeState("closed-then-delivered");
  await checkTerminalResumeState("sync-clean");
  await checkTerminalResumeState("sync-conflict");
  await checkTerminalResumeState("sync-unmerged");
});

test("compact status rejects missing integration worktree and missing or unparsable bound plan after opening at low level", async () => {
  {
    const f = sessionFixture({ memory: true });

    try {
      const { planFile } = await setupLowOpened(f);
      fs.writeFileSync(planFile, "# Broken plan\n");
      assert.deepEqual(await resumeCompact(f), {
        next: "inspect",
        reason: "state-unreadable",
        action: "status show",
        cleanup: "unbound",
      });
      fs.rmSync(planFile);
      assert.deepEqual(await resumeCompact(f), {
        next: "inspect",
        reason: "state-unreadable",
        action: "status show",
        cleanup: "unbound",
      });
    } finally {
      f.cleanup();
    }
  }

  {
    const f = sessionFixture({ memory: true });

    try {
      const { integrationDir } = await setupLowOpened(f);
      fs.rmSync(integrationDir, { recursive: true, force: true });
      assert.deepEqual(await resumeCompact(f), {
        next: "inspect",
        reason: "state-unreadable",
        action: "status show",
        cleanup: "unbound",
      });
    } finally {
      f.cleanup();
    }
  }
});

interface VerificationInput {
  cycle: number;
  outcome: string;
  open?: string[];
  report?: string;
  claims?: boolean;
  target?: "other";
}

/** Resumes a session whose checks pass and whose ledger holds the given verification records. */
const resumeWithVerification = async (
  records: VerificationInput[],
  rulings: { subject: string; ruling: string }[] = [],
  codeReview?: { level: string; targets: Record<string, number> },
  verifierOut = false
) => {
  const f = sessionFixture({ memory: true });

  try {
    if (codeReview !== undefined) {
      writePhasesConfig(f, {
        "code-review": {
          targets: codeReview.targets,
          rounds: { low: 1, medium: 1 },
        },
      });
      await appendRecords(
        f.session,
        {
          kind: "level",
          key: "level",
          by: "orchestrator",
          data: { level: codeReview.level },
        },
        f.deps
      );
    }

    const planWithReview = [
      "# Work",
      "## Task Map",
      "| ID | Title | Outcome | Prerequisites | Criteria |",
      "| --- | --- | --- | --- | --- |",
      "| T1 | File | Works | none | SC1, SC2 |",
      "## Proposed Changes",
      "### T1 \u2014 File",
      "#### [NEW] src/file.ts",
      "- Purpose: behavior.",
      "## Success Criteria",
      "",
      "- [SC1] Automated check (REQ-1 · check)",
      "- [SC2] Review only criterion (REQ-1 · review)",
      "  - Review: check design intent",
      "",
      "## Agent Details",
      "",
      "<details>",
      "<summary>Worker constraints, automated tests & design traceability</summary>",
      "",
      "### Checks & Seams",
      "- `node check`",
      "- `node contract`",
      "",
      "</details>",
      "",
    ].join("\n");

    f.artifact("mission.spec.md", "mission");
    f.artifact("work.plan.md", planWithReview);
    await appendRecords(
      f.session,
      {
        kind: "bind",
        key: "bind",
        by: "tool",
        data: { spec: "mission.spec.md", plan: "work.plan.md" },
      },
      f.deps
    );
    const hashes = currentHashes(f.root, latest(foldLedger(f.session), "bind"));
    await appendRecords(
      f.session,
      {
        kind: "confirm",
        key: "confirm",
        by: "user",
        quote: "confirmed",
        data: { spec: hashes.spec },
      },
      f.deps
    );
    await appendRecords(
      f.session,
      {
        kind: "approval",
        key: "approval",
        by: "user",
        quote: "approved",
        data: hashes,
      },
      f.deps
    );

    const base = "a".repeat(40);
    const head = "b".repeat(40);
    const tree = "c".repeat(40);
    const integrationDir = path.join(f.session, ".state/worktrees/integration");
    fs.mkdirSync(integrationDir, { recursive: true });

    // eslint-disable-next-line typescript/promise-function-async -- mock returns a Promise; async would require a no-op await
    f.deps.run = ([, ...args]) => {
      let stdout = "";

      if (args[0] === "rev-parse") {
        stdout = args[1] === "HEAD" ? `${head}\n` : `${tree}\n`;
      } else if (args[0] === "write-tree") {
        stdout = `${tree}\n`;
      } else if (args[0] === "diff") {
        stdout = "";
      } else if (args[0] === "merge-base") {
        return Promise.resolve({ exit: 0, stdout: "", stderr: "" });
      } else if (args[0] === "--no-optional-locks") {
        stdout = "";
      }

      return Promise.resolve({ exit: 0, stdout, stderr: "" });
    };

    await appendRecords(
      f.session,
      {
        kind: "integrate",
        key: "opened",
        by: "tool",
        data: {
          phase: "opened",
          path: ".state/worktrees/integration",
          branch: "integration",
          base,
          dest: { path: f.root, branch: "main" },
        },
      },
      f.deps
    );
    await appendRecords(
      f.session,
      {
        kind: "writer",
        key: "launched",
        by: "tool",
        data: {
          phase: "launched",
          task: "T1",
          path: ".state/worktrees/T1-1",
          base: {
            commit: base,
            seq: 1,
            taskSection: `sha256:${"a".repeat(64)}`,
          },
        },
      },
      f.deps
    );
    await appendRecords(
      f.session,
      {
        kind: "writer",
        key: "finished",
        by: "tool",
        data: { phase: "finished", task: "T1", launch: 1, candidate: head },
      },
      f.deps
    );
    await appendRecords(
      f.session,
      {
        kind: "integrate",
        key: "done",
        by: "tool",
        data: { phase: "done", task: "T1", commit: head },
      },
      f.deps
    );

    const { checks: commands } = loadPlan(
      foldLedger(f.session),
      readManifest(f.session)
    );

    for (const [index, command] of commands.entries()) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential ledger appends maintain distinct seq order
      await appendRecords(
        f.session,
        {
          kind: "evidence",
          key: `ev-${index}`,
          by: "tool",
          data: {
            command,
            tree,
            clean: true,
            before: tree,
            after: tree,
            exit: 0,
            path: `.state/evidence/${index}.json`,
          },
        },
        f.deps
      );
    }

    fs.mkdirSync(path.join(f.session, "verification"), { recursive: true });
    fs.writeFileSync(path.join(f.session, "verification/report.txt"), "# R\n");

    for (const [index, { claims, open, ...rest }] of records.entries()) {
      const file = `verification/claims-${index}.json`;

      fs.writeFileSync(
        path.join(f.session, file),
        JSON.stringify({
          rows: [
            {
              id: "C1",
              req: "REQ-1",
              claim: "it works",
              grade: "observed",
              action: "ran it",
              observed: "it worked",
              evidence: ["verification/report.txt"],
            },
          ],
        })
      );
      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential ledger appends maintain distinct seq order
      await appendRecords(
        f.session,
        {
          kind: "integrate",
          key: `verification-${index}`,
          by: "orchestrator",
          data: {
            phase: "verification",
            head,
            reason: "verified",
            open: open ?? [],
            ...(claims === true && {
              report: "verification/report.txt",
              claims: [file],
            }),
            ...rest,
          },
        },
        f.deps
      );
    }

    if (verifierOut) {
      await appendRecords(
        f.session,
        {
          kind: "integrate",
          key: "brief",
          by: "tool",
          data: {
            phase: "verification-brief",
            cycle: 1,
            briefs: [".state/briefs/verifier.md"],
          },
        },
        f.deps
      );
    }

    for (const { subject, ruling } of rulings) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential ledger appends maintain distinct seq order
      await appendRecords(
        f.session,
        {
          kind: "ruling",
          key: `ruling:${subject}`,
          by: "orchestrator",
          data: { subject, ruling, rationale: "checked against the evidence" },
        },
        f.deps
      );
    }

    await main(
      ["ledger", "append", "-", "--cleanup", "skip", "--session", f.session],
      { ...f.deps, readStdin: () => JSON.stringify({ head }) }
    );

    f.lines.length = 0;
    assert.equal(
      await main(
        ["status", "show", "--resume", "--session", f.session],
        f.deps
      ),
      0
    );

    const output: unknown = JSON.parse(
      fs.readFileSync(defined(f.output().path), "utf-8")
    );

    return output;
  } finally {
    f.cleanup();
  }
};

const REVIEW_PENDING = {
  next: "review",
  reason: "review-pending",
  action: "review run",
  cleanup: "checkpoint",
};

test("resume filters review-class criteria so automated verification reaches review-pending", async () => {
  assert.deepEqual(
    await resumeWithVerification([{ cycle: 1, outcome: "no-op" }]),
    REVIEW_PENDING
  );
});

// With no round owed, the route moves past review-pending to the next open gate: the review-class criterion still needs the user's manual-complete.
test("resume treats code review as satisfied at a level whose code-review config is zero, and owes it elsewhere", async () => {
  const proved: VerificationInput[] = [
    { cycle: 1, outcome: "proved", claims: true },
  ];

  for (const [codeReview, reason] of [
    [{ level: "low", targets: { low: 0 } }, "manual-complete-pending"],
    [{ level: "medium", targets: { low: 0 } }, "review-pending"],
    [{ level: "low", targets: { low: 1 } }, "review-pending"],
  ] as const) {
    assert.equal(
      narrow(
        // oxlint-disable-next-line eslint/no-await-in-loop -- one session per config
        await resumeWithVerification(proved, [], {
          level: codeReview.level,
          targets: codeReview.targets,
        }),
        withFields({ reason: text })
      ).reason,
      reason,
      JSON.stringify(codeReview)
    );
  }
});

const verificationGateCases: {
  name: string;
  records: VerificationInput[];
  rulings?: { subject: string; ruling: string }[];
  codeReview?: { level: string; targets: Record<string, number> };
  verifierOut?: boolean;
  reason: string;
}[] = [
  {
    name: "no record and no verifier brief is verification pending",
    records: [],
    reason: "verification-pending",
  },
  {
    name: "a verifier that is out lets the review start",
    records: [],
    verifierOut: true,
    reason: "review-pending",
  },
  {
    name: "a verifier brief after open items lets the review start",
    records: [
      {
        cycle: 1,
        outcome: "partial",
        open: ["1:V1"],
        report: "verification/report.txt",
      },
    ],
    verifierOut: true,
    reason: "review-pending",
  },
  {
    name: "a level with no code round asks for the proof of the verifier that is out",
    records: [],
    codeReview: { level: "low", targets: { low: 0 } },
    verifierOut: true,
    reason: "verification-pending",
  },
  {
    name: "other-target records alone are no integration proof",
    records: [{ cycle: 1, outcome: "no-op", target: "other" }],
    reason: "verification-pending",
  },
  {
    name: "other-target record with open items leaves integration proof",
    records: [
      { cycle: 1, outcome: "proved", claims: true },
      {
        cycle: 2,
        outcome: "partial",
        open: ["2:V1"],
        report: "verification/report.txt",
        target: "other",
      },
    ],
    reason: "review-pending",
  },
  {
    name: "no-op record after open items leaves verification pending",
    records: [
      {
        cycle: 1,
        outcome: "partial",
        open: ["1:V1"],
        report: "verification/report.txt",
      },
      { cycle: 2, outcome: "no-op" },
    ],
    reason: "verification-pending",
  },
  {
    name: "no-op record after integration proof leaves proof in place",
    records: [
      { cycle: 1, outcome: "proved", claims: true },
      { cycle: 2, outcome: "no-op" },
    ],
    reason: "review-pending",
  },
  {
    name: "accepted concern ruling after integration proof leaves proof in place",
    records: [{ cycle: 1, outcome: "proved", claims: true }],
    rulings: [{ subject: "concern:1:C1", ruling: "accepted" }],
    reason: "review-pending",
  },
];

for (const item of verificationGateCases) {
  test(`resume verification gate: ${item.name}`, async () => {
    const next = await resumeWithVerification(
      item.records,
      item.rulings,
      item.codeReview,
      item.verifierOut
    );

    assert.equal(
      narrow(next, withFields({ reason: text })).reason,
      item.reason
    );
  });
}

const checkEscapingWriterPath = async (
  kind: "absolute" | "traversing" | "symlink"
) => {
  const f = sessionFixture({ memory: kind !== "symlink" });

  try {
    const stored = pathVariant(f, `writer-${kind}`, kind);

    f.artifact("mission.spec.md", "mission");
    f.artifact("work.plan.md", PLAN);
    await appendRecords(
      f.session,
      {
        kind: "bind",
        key: "bind",
        by: "tool",
        data: { spec: "mission.spec.md", plan: "work.plan.md" },
      },
      f.deps
    );

    const hashes = currentHashes(f.root, latest(foldLedger(f.session), "bind"));

    await appendRecords(
      f.session,
      {
        kind: "confirm",
        key: "confirm",
        by: "user",
        quote: "confirmed",
        data: { spec: hashes.spec },
      },
      f.deps
    );
    await appendRecords(
      f.session,
      {
        kind: "approval",
        key: "approval",
        by: "user",
        quote: "approved",
        data: hashes,
      },
      f.deps
    );

    const base = "a".repeat(40);
    const tree = "b".repeat(40);

    const integrationDir = path.join(f.session, ".state/worktrees/integration");

    fs.mkdirSync(integrationDir, { recursive: true });

    await appendRecords(
      f.session,
      {
        kind: "integrate",
        key: "opened",
        by: "tool",
        data: {
          phase: "opened",
          path: ".state/worktrees/integration",
          branch: "integration",
          base,
          dest: { path: f.root, branch: "main" },
        },
      },
      f.deps
    );

    const realSession = fs.realpathSync(f.session);
    const cwds: string[] = [];

    // eslint-disable-next-line typescript/promise-function-async -- mock returns a Promise; async would require a no-op await
    f.deps.run = ([, ...args], options) => {
      cwds.push(options.cwd);

      if (args[0] === "rev-parse" && args[1] === "HEAD") {
        return Promise.resolve({
          exit: 0,
          stdout: `${base}\n`,
          stderr: "",
        });
      }

      if (args[0] === "rev-parse" || args[0] === "write-tree") {
        return Promise.resolve({
          exit: 0,
          stdout: `${tree}\n`,
          stderr: "",
        });
      }

      return Promise.resolve({ exit: 0, stdout: "", stderr: "" });
    };

    await appendRecords(
      f.session,
      {
        kind: "writer",
        key: `launched-${kind}`,
        by: "tool",
        data: {
          phase: "launched",
          task: "T1",
          path: stored,
          base: {
            commit: base,
            seq: 1,
            taskSection: `sha256:${"a".repeat(64)}`,
          },
        },
      },
      f.deps
    );

    f.lines.length = 0;
    assert.equal(
      await main(
        ["status", "show", "--resume", "--session", f.session],
        f.deps
      ),
      0
    );
    assert.deepEqual(
      JSON.parse(fs.readFileSync(defined(f.output().path), "utf-8")),
      {
        next: "inspect",
        reason: "state-unreadable",
        action: "status show",
        cleanup: "unbound",
      }
    );

    f.lines.length = 0;
    assert.equal(
      await main(["status", "show", "--session", f.session], f.deps),
      0
    );

    const detailed = readJson(
      defined(f.output().path),
      withFields({
        writers: withFields({ state: text, reason: text }),
        integration: withFields({ state: text }),
        criteria: listOf(text),
      })
    );

    assert.equal(detailed.writers.state, "unavailable");
    assert.ok(
      detailed.writers.reason.includes(stored),
      detailed.writers.reason
    );
    assert.equal(detailed.integration.state, "present");

    for (const cwd of cwds) {
      const rel = path.relative(realSession, fs.realpathSync(cwd));
      assert.ok(
        rel !== ".." &&
          !rel.startsWith(`..${path.sep}`) &&
          !path.isAbsolute(rel),
        `Git ran outside session: ${cwd}`
      );
    }
  } finally {
    f.cleanup();
  }
};

const checkEscapingIntegrationPath = async (
  kind: "absolute" | "traversing" | "symlink"
) => {
  const f = sessionFixture({ memory: kind !== "symlink" });

  try {
    const stored = pathVariant(f, `int-${kind}`, kind);

    f.artifact("mission.spec.md", "mission");
    f.artifact("work.plan.md", PLAN);
    await appendRecords(
      f.session,
      {
        kind: "bind",
        key: "bind",
        by: "tool",
        data: { spec: "mission.spec.md", plan: "work.plan.md" },
      },
      f.deps
    );

    const hashes = currentHashes(f.root, latest(foldLedger(f.session), "bind"));

    await appendRecords(
      f.session,
      {
        kind: "confirm",
        key: "confirm",
        by: "user",
        quote: "confirmed",
        data: { spec: hashes.spec },
      },
      f.deps
    );
    await appendRecords(
      f.session,
      {
        kind: "approval",
        key: "approval",
        by: "user",
        quote: "approved",
        data: hashes,
      },
      f.deps
    );

    const base = "a".repeat(40);
    const cwds: string[] = [];

    // eslint-disable-next-line typescript/promise-function-async -- mock returns a Promise; async would require a no-op await
    f.deps.run = (_argv, options) => {
      cwds.push(options.cwd);

      return Promise.resolve({ exit: 0, stdout: `${base}\n`, stderr: "" });
    };

    await appendRecords(
      f.session,
      {
        kind: "integrate",
        key: "opened",
        by: "tool",
        data: {
          phase: "opened",
          path: stored,
          branch: "integration",
          base,
          dest: { path: f.root, branch: "main" },
        },
      },
      f.deps
    );

    f.lines.length = 0;
    assert.equal(
      await main(
        ["status", "show", "--resume", "--session", f.session],
        f.deps
      ),
      0
    );
    assert.deepEqual(
      JSON.parse(fs.readFileSync(defined(f.output().path), "utf-8")),
      {
        next: "inspect",
        reason: "state-unreadable",
        action: "status show",
        cleanup: "unbound",
      }
    );

    f.lines.length = 0;
    assert.equal(
      await main(["status", "show", "--session", f.session], f.deps),
      0
    );

    const detailed = readJson(
      defined(f.output().path),
      withFields({
        writers: listOf(withFields({ task: text, state: text })),
        integration: withFields({ state: text, reason: text }),
        criteria: withFields({ state: text, reason: text }),
      })
    );

    assert.equal(detailed.integration.state, "unavailable");
    assert.ok(
      detailed.integration.reason.includes(stored),
      detailed.integration.reason
    );
    assert.equal(detailed.criteria.state, "unavailable");
    assert.ok(
      detailed.criteria.reason.includes(stored),
      detailed.criteria.reason
    );
    assert.equal(detailed.writers[0]?.state, "unlaunched");
    assert.deepEqual(cwds, []);
  } finally {
    f.cleanup();
  }
};

test("status refuses escaping writer and integration paths before running Git and marks affected sections unavailable", async () => {
  await checkEscapingWriterPath("absolute");
  await checkEscapingWriterPath("traversing");
  await checkEscapingWriterPath("symlink");
  await checkEscapingIntegrationPath("absolute");
  await checkEscapingIntegrationPath("traversing");
  await checkEscapingIntegrationPath("symlink");
});

test("compact status with diagnostics resumeRef keeps result within 2048 B and stdout summary JSON within the summary cap", async () => {
  const f = sessionFixture({ memory: true });
  skipLowApproval(f);

  try {
    const skill = path.join(f.root, "skill");
    fs.mkdirSync(skill, { recursive: true });
    fs.writeFileSync(
      path.join(skill, "config.jsonc"),
      JSON.stringify({ diagnostics: true })
    );
    f.deps.skillRoot = skill;

    const base = "a".repeat(40);
    const head = "b".repeat(40);
    const specPath = f.artifact("mission.spec.md", "# Mission");
    f.artifact("work.plan.md", PLAN);
    await appendRecords(
      f.session,
      {
        kind: "bind",
        key: "bind",
        by: "tool",
        data: { spec: "mission.spec.md", plan: "work.plan.md" },
      },
      f.deps
    );

    const hashes = currentHashes(f.root, latest(foldLedger(f.session), "bind"));

    await appendRecords(
      f.session,
      {
        kind: "level",
        key: "level",
        by: "orchestrator",
        data: { level: "low" },
      },
      f.deps
    );
    await appendRecords(
      f.session,
      {
        kind: "confirm",
        key: "confirm",
        by: "user",
        quote: "confirmed",
        data: { spec: hashes.spec },
      },
      f.deps
    );
    fs.mkdirSync(path.join(f.session, ".state/worktrees/integration"), {
      recursive: true,
    });
    await appendRecords(
      f.session,
      {
        kind: "integrate",
        key: "opened",
        by: "tool",
        data: {
          phase: "opened",
          path: ".state/worktrees/integration",
          branch: "integration",
          base,
          dest: { path: f.root, branch: "main" },
        },
      },
      f.deps
    );
    await appendRecords(
      f.session,
      {
        kind: "integrate",
        key: "done",
        by: "tool",
        data: {
          phase: "done",
          task: "T1",
          commit: head,
        },
      },
      f.deps
    );

    // eslint-disable-next-line typescript/promise-function-async -- mock returns a Promise; async would require a no-op await
    f.deps.run = ([, ...args]) =>
      Promise.resolve({
        exit: 0,
        stdout:
          args[0] === "diff" && args[1] === "--name-only"
            ? "src/file.ts\0"
            : head,
        stderr: "",
      });

    for (let number = 1; number <= 19; number += 1) {
      const priorDir = path.join(
        f.session,
        ".state/reviews/code-integration",
        `round-${number}`
      );

      fs.mkdirSync(priorDir, { recursive: true });
      write(path.join(priorDir, "round.json"), {
        round: number,
        generation: 1,
        cap: 40,
        level: "low",
        pins: null,
        startSeq: 0,
        rulingSnapshot: "[]",
        mode: "full",
        scope: "Full review",
        spec: { path: fs.realpathSync.native(specPath), hash: hashes.spec },
        artifacts: hashes,
        target: { base, head },
        roster: [
          {
            slot: "opencode[0]",
            platform: "opencode",
            index: 0,
            native: true,
            reserve: false,
          },
        ],
      });
      write(path.join(priorDir, "findings.json"), {
        review: "code-integration",
        round: number,
        findings: [],
        failed: [],
      });
    }

    const roundDir = ".state/reviews/code-integration/round-20";
    const slot = "opencode[0]";
    const slotPath = `${roundDir}/gen-1/slots/${slot}.json`;

    const replyPath = path.join(
      f.session,
      roundDir,
      "gen-1/replies",
      `${slot}.abcdef.md`
    );

    fs.mkdirSync(path.dirname(replyPath), { recursive: true });
    fs.writeFileSync(replyPath, "reply");
    write(path.join(f.session, `${roundDir}/round.json`), {
      round: 20,
      generation: 1,
      cap: 40,
      level: "low",
      pins: null,
      startSeq: 0,
      rulingSnapshot: "[]",
      mode: "full",
      scope: "Full review",
      spec: { path: fs.realpathSync.native(specPath), hash: hashes.spec },
      artifacts: hashes,
      target: { base, head },
      roster: [
        { slot, platform: "opencode", index: 0, native: true, reserve: false },
      ],
    });
    write(path.join(f.session, slotPath), {
      slot,
      state: "native",
      platform: "opencode",
      attempt: `${slot}#abcdef`,
      replyPath,
    });

    f.lines.length = 0;
    assert.equal(
      await main(
        ["status", "show", "--resume", "--session", f.session],
        f.deps
      ),
      0
    );

    const out = f.output();
    const resultBytes = fs.readFileSync(defined(out.path));
    assert.ok(resultBytes.length <= 2048, `result bytes ${resultBytes.length}`);
    assert.ok(
      Buffer.byteLength(out.summary, "utf-8") <= SUMMARY_MAX_BYTES,
      `summary bytes ${Buffer.byteLength(out.summary, "utf-8")}`
    );

    const parsedSummary = parseJson(
      out.summary,
      withFields({
        next: text,
        reason: text,
        action: text,
        round: text,
        evidence: text,
        cleanup: text,
        resumeRef: text,
      })
    );

    assert.equal(parsedSummary.next, "inspect");
    assert.equal(parsedSummary.reason, "native-pending");
    assert.equal(parsedSummary.action, "review run");
    assert.deepEqual(JSON.parse(resultBytes.toString("utf-8")), parsedSummary);
  } finally {
    f.cleanup();
  }
});

test("compact status reports gate-blocked in open integration before review round 1 when the gate fails", async () => {
  const f = sessionFixture({ memory: true });

  try {
    const { planFile } = await setupLowOpened(f);
    await appendRecords(
      f.session,
      {
        kind: "level",
        key: "level-medium",
        by: "orchestrator",
        data: { level: "medium" },
      },
      f.deps
    );
    const hashes = currentHashes(f.root, latest(foldLedger(f.session), "bind"));
    await appendRecords(
      f.session,
      {
        kind: "approval",
        key: "approval",
        by: "user",
        quote: "approved",
        data: hashes,
      },
      f.deps
    );

    // Unrecorded parsable plan drift blocks the gate before taskPhaseReason runs.
    fs.writeFileSync(planFile, `${PLAN}\n<!-- unrecorded edit -->\n`);
    assert.deepEqual(await resumeCompact(f), {
      next: "inspect",
      reason: "gate-blocked",
      action: "status show",
      evidence: "approval",
      cleanup: "unbound",
    });
  } finally {
    f.cleanup();
  }
});

test("compact status reports state-unreadable when a saved review round has a missing or unparsable bound plan", async () => {
  const f = sessionFixture({ memory: true });
  skipLowApproval(f);

  try {
    // An isolated skill root keeps a maintainer's local diagnostics config from adding `resumeRef`.
    f.deps.skillRoot = path.join(f.root, "isolated-skill");
    const { planFile } = await setupLowOpened(f);
    const head = "a".repeat(40);
    // eslint-disable-next-line typescript/promise-function-async -- mock returns a Promise; async would require a no-op await
    f.deps.run = ([, ...args]) => {
      let stdout = `${head}\n`;

      if (args[0] === "--no-optional-locks") {
        stdout = "";
      } else if (args[0] === "diff" && args[1] === "--name-only") {
        stdout = "src/file.ts\0";
      }

      return Promise.resolve({ exit: 0, stdout, stderr: "" });
    };

    const hashes = currentHashes(f.root, latest(foldLedger(f.session), "bind"));
    await appendRecords(
      f.session,
      {
        kind: "integrate",
        key: "done",
        by: "tool",
        data: { phase: "done", task: "T1", commit: head },
      },
      f.deps
    );

    const roundDir = path.join(
      f.session,
      ".state/reviews/code-integration/round-1"
    );

    fs.mkdirSync(roundDir, { recursive: true });
    write(path.join(roundDir, "round.json"), {
      round: 1,
      generation: 1,
      cap: 3,
      level: "low",
      pins: null,
      startSeq: 0,
      rulingSnapshot: "[]",
      mode: "full",
      scope: "Full review",
      spec: {
        path: fs.realpathSync.native(path.join(f.root, "mission.spec.md")),
        hash: hashes.spec,
      },
      artifacts: hashes,
      target: { base: head, head },
      roster: [
        {
          slot: "opencode[0]",
          platform: "opencode",
          index: 0,
          native: true,
          reserve: false,
        },
      ],
    });
    write(path.join(roundDir, "findings.json"), {
      review: "code-integration",
      round: 1,
      findings: [],
      failed: [],
    });

    assert.deepEqual(await resumeCompact(f), {
      next: "review",
      reason: "review-required",
      action: "review run",
      round: ".state/reviews/code-integration/round-1/round.json",
      cleanup: "unbound",
    });

    // Unparsable bound plan returns state-unreadable even when a review round exists.
    fs.writeFileSync(planFile, "# Broken\n");
    assert.deepEqual(await resumeCompact(f), {
      next: "inspect",
      reason: "state-unreadable",
      action: "status show",
      cleanup: "unbound",
    });

    // Missing bound plan also returns state-unreadable.
    fs.unlinkSync(planFile);
    assert.deepEqual(await resumeCompact(f), {
      next: "inspect",
      reason: "state-unreadable",
      action: "status show",
      cleanup: "unbound",
    });
  } finally {
    f.cleanup();
  }
});

// SECTION: late fixes
const LATE_HEAD = "a".repeat(40);
const LATE_FIX = "1".repeat(40);
const LATE_DECISION = "re-check or record late-fix:<commit> unaffected";

const LATE_SPEC = "docs/verified.spec.md";

const lateSpecSource = [
  "# Spec",
  "",
  "> **Status:** draft",
  "",
  "## At a Glance",
  "- What: it works.",
  "## Intent & Problem",
  "- Users need it.",
  "## Background",
  "- Notes.",
  "## Requirements",
  ...[1, 2, 3].flatMap((id) => [
    `### REQ-${id} — Title ${id}`,
    "- Acceptance: it works.",
  ]),
  "## Non-goals",
  "- None.",
  "## Open Questions",
  "- None.",
  "## Decisions",
  "### DEC-1 — Choice",
  "- Choice: yes.",
  "## Constraints",
  "",
  "<details>",
  "<summary>Spec constraints</summary>",
  "",
  "- None.",
  "",
  "</details>",
  "",
  "## Discussion Record",
  "- None.",
  "",
].join("\n");

type LateStep =
  | { fix: string }
  | { brief: number }
  | { verify: number; data?: JsonObject; document?: JsonObject }
  | { ruling: string; value: string };

/** Runs the steps on an opened session and returns the compact view before and after them with the detailed view. */
const lateFixStatus = async (steps: LateStep[]) => {
  const f = sessionFixture({ memory: true });

  try {
    await setupLowOpened(f);
    fs.mkdirSync(path.join(f.root, "docs"), { recursive: true });
    fs.writeFileSync(path.join(f.root, LATE_SPEC), lateSpecSource);
    fs.mkdirSync(path.join(f.session, "verification"), { recursive: true });
    fs.writeFileSync(path.join(f.session, "verification/report.txt"), "# R\n");
    const baseline = await resumeCompact(f);

    for (const [index, step] of steps.entries()) {
      let kind = "integrate";
      let data: JsonObject;
      let key = `step-${index}`;

      if ("fix" in step) {
        data = { phase: "fix", commit: step.fix, reason: "repair" };
      } else if ("brief" in step) {
        data = {
          phase: "verification-brief",
          cycle: step.brief,
          briefs: [`.state/briefs/verifier-${index}.md`],
        };
      } else if ("ruling" in step) {
        kind = "ruling";
        key = `ruling:${step.ruling}:${step.value}`;
        data = {
          subject: step.ruling,
          ruling: step.value,
          rationale: "checked against the evidence",
        };
      } else {
        const file = `verification/claims-${index}.json`;

        fs.writeFileSync(
          path.join(f.session, file),
          JSON.stringify({
            rows: [
              {
                id: `C${step.verify}`,
                req: "REQ-1",
                claim: "it works",
                grade: "observed",
                action: "ran it",
                observed: "it worked",
                evidence: ["verification/report.txt"],
              },
            ],
            ...step.document,
          })
        );
        // The append derives the outcome: the spec has REQ gaps, so it is not `proved`.
        data = {
          phase: "verification",
          cycle: step.verify,
          head: LATE_HEAD,
          reason: "verified",
          open: [],
          report: "verification/report.txt",
          claims: [file],
          ...step.data,
        };
      }

      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential ledger appends maintain distinct seq order
      await appendRecords(
        f.session,
        { kind, key, by: "orchestrator", data },
        f.deps
      );
    }

    const compact = await resumeCompact(f);

    f.lines.length = 0;
    assert.equal(
      await main(["status", "show", "--session", f.session], f.deps),
      0
    );

    const detailed = readJson(
      defined(f.output().path),
      withFields({
        lateFixes: optional(jsonObject),
        verificationWarnings: optional(jsonObject),
      })
    );

    return { baseline, compact, detailed };
  } finally {
    f.cleanup();
  }
};

const lateFixCases: {
  name: string;
  steps: LateStep[];
  afterProof: number | null;
  unaddressed: number;
  state: string;
}[] = [
  {
    name: "a fix after current proof is unaddressed",
    steps: [{ verify: 1 }, { fix: LATE_FIX }],
    afterProof: 1,
    unaddressed: 1,
    state: "unaddressed",
  },
  {
    name: "an unaffected ruling settles it but the fix stays after proof",
    steps: [
      { verify: 1 },
      { fix: LATE_FIX },
      { ruling: `late-fix:${LATE_FIX}`, value: "unaffected" },
    ],
    afterProof: 1,
    unaddressed: 0,
    state: "unaffected",
  },
  {
    name: "a later proof record that does not list the fix leaves it unaddressed",
    steps: [
      { verify: 1 },
      { fix: LATE_FIX },
      { verify: 2, data: { head: LATE_FIX } },
    ],
    afterProof: 0,
    unaddressed: 1,
    state: "unaddressed",
  },
  {
    name: "a later proof record that lists the fix re-checks it",
    steps: [
      { verify: 1 },
      { fix: LATE_FIX },
      { verify: 2, data: { head: LATE_FIX, covers: [LATE_FIX] } },
    ],
    afterProof: 0,
    unaddressed: 0,
    state: "re-checked",
  },
  {
    name: "a ruling after a later proof record settles the fix",
    steps: [
      { verify: 1 },
      { fix: LATE_FIX },
      { verify: 2, data: { head: LATE_FIX } },
      { ruling: `late-fix:${LATE_FIX}`, value: "unaffected" },
    ],
    afterProof: 0,
    unaddressed: 0,
    state: "unaffected",
  },
  {
    name: "a fix recorded before a proof that did not test it counts after that proof",
    steps: [{ fix: LATE_FIX }, { verify: 1 }],
    afterProof: 1,
    unaddressed: 1,
    state: "unaddressed",
  },
  {
    name: "a later record with an open issue leaves no current proof",
    steps: [
      { verify: 1 },
      { fix: LATE_FIX },
      { verify: 2, data: { outcome: "partial", open: ["2:V1"] } },
    ],
    afterProof: null,
    unaddressed: 1,
    state: "unaddressed",
  },
];

for (const item of lateFixCases) {
  test(`status show late fix counts: ${item.name}`, async () => {
    const { baseline, compact, detailed } = await lateFixStatus(item.steps);

    const counts = {
      afterProof: item.afterProof,
      unaddressed: item.unaddressed,
      ...(item.unaddressed > 0 && { decision: LATE_DECISION }),
    };

    assert.deepEqual(detailed.lateFixes, {
      ...counts,
      fixes: [{ commit: LATE_FIX, state: item.state }],
    });
    // The counts add to the compact view and change no route.
    assert.deepEqual(compact, { ...baseline, lateFixes: counts });
  });
}

test("status show late fix counts are absent from the compact view without a late fix", async () => {
  const { baseline, compact, detailed } = await lateFixStatus([{ verify: 1 }]);

  assert.deepEqual(compact, baseline);
  assert.deepEqual(detailed.lateFixes, {
    afterProof: 0,
    unaddressed: 0,
    fixes: [],
  });
});

test("status show late fix warnings join proof warnings per target kind", async () => {
  const document = {
    concerns: [
      {
        id: "C1",
        questions: "claim cannot fail",
        evidence: "check passes",
        alternative: "grade the exit code",
      },
      {
        id: "C1",
        questions: "second claim cannot fail",
        evidence: "check passes",
        alternative: "grade the exit code",
      },
    ],
  };

  const unknown = "9".repeat(40);

  const steps: LateStep[] = [
    { verify: 1, data: { spec: LATE_SPEC }, document },
    { fix: LATE_FIX },
    { verify: 2, data: { spec: LATE_SPEC, covers: [unknown] } },
    { verify: 3, data: { target: "other", covers: [LATE_FIX] } },
  ];

  const first = await lateFixStatus(steps);

  assert.deepEqual(first.detailed.verificationWarnings, {
    integration: [
      "REQ-2 has no row (gap)",
      "REQ-3 has no row (gap)",
      "concern 1:C2 reported as C1",
      `covers ${unknown} in cycle 2 matches no late fix`,
    ],
    other: [
      "no spec named; REQ gaps not computed",
      "covers in cycle 3 re-checks nothing (record of another tree)",
    ],
  });

  // A later record of the kind without `covers` leaves no such warning.
  const later = await lateFixStatus([
    ...steps,
    { verify: 4, data: { target: "other" } },
  ]);

  assert.deepEqual(later.detailed.verificationWarnings?.["other"], [
    "no spec named; REQ gaps not computed",
  ]);
});

test("status show late fix warnings name a ruling subject that matches no late fix before any verification record", async () => {
  const { detailed, compact, baseline } = await lateFixStatus([
    { ruling: `late-fix:${LATE_FIX}`, value: "unaffected" },
  ]);

  assert.deepEqual(detailed.verificationWarnings, {
    integration: [`late-fix subject late-fix:${LATE_FIX} matches no late fix`],
    other: [],
  });
  assert.deepEqual(compact, baseline);

  const none = await lateFixStatus([]);

  assert.deepEqual(none.detailed.verificationWarnings, {
    integration: [],
    other: [],
  });
  assert.deepEqual(none.detailed.lateFixes, {
    afterProof: null,
    unaddressed: 0,
    fixes: [],
  });
});

test("status show cycle metrics: a pending brief cycle warns after a proved cycle and as the only cycle", async () => {
  const warning = "brief cycle 2 has no verification record";

  const after = await lateFixStatus([
    { brief: 1 },
    { verify: 1 },
    { brief: 2 },
  ]);

  assert.deepEqual(after.detailed.verificationWarnings, {
    integration: ["no spec named; REQ gaps not computed", warning],
    other: [],
  });

  const only = await lateFixStatus([{ brief: 2 }]);

  assert.deepEqual(only.detailed.verificationWarnings, {
    integration: [warning],
    other: [],
  });
});

test("status show cycle metrics: a brief after a partial proof adds no warning", async () => {
  const { detailed } = await lateFixStatus([
    { verify: 1 },
    { verify: 2, data: { outcome: "partial", open: ["2:V1"] } },
    { brief: 2 },
  ]);

  assert.deepEqual(detailed.verificationWarnings, {
    integration: ["no spec named; REQ gaps not computed"],
    other: [],
  });
});

// SECTION: resume after a caller sync

const SYNC = {
  base: "a".repeat(40),
  reviewed: "b".repeat(40),
  caller: "c".repeat(40),
  merge: "e".repeat(40),
  repair: "9".repeat(40),
  loose: "8".repeat(40),
  laterCaller: "7".repeat(40),
  laterMerge: "6".repeat(40),
};

const GENERATED_PLAN = PLAN.replace(
  "- Purpose: behavior.",
  [
    "- Purpose: behavior.",
    "#### [GENERATED] src/gen.txt",
    "- Command: `node gen`",
    "- Inputs: src/file.ts",
  ].join("\n")
);

// A distinct 40-hex tree for each commit unless a test sets one.
const defaultTree = (commit: string) => commit.split("").toReversed().join("");

interface GitScript {
  head: string;
  commitTrees: Record<string, string>;
  chain: string[][];
  /** Changed paths per commit for `git diff-tree`; a commit without an entry changed `src/file.ts`. */
  changed?: Record<string, string[]>;
  /** The `git ls-tree` bytes of `<tree>:<path>`; an unset path lists identically in every tree. */
  listings?: Record<string, string>;
}

const out = (stdout = "") => ({ exit: 0, stdout, stderr: "" });

// Scripts only the Git reads that resume makes of an integration after a sync.
const syncGit = (script: GitScript) => {
  const treeOf = (name: string) => {
    const commit = name === "HEAD" ? script.head : name;

    return script.commitTrees[commit] ?? defaultTree(commit);
  };

  // oxlint-disable-next-line eslint/require-await -- GitDeps requires a Promise return from synchronous logic
  return async (argv: string[]) => {
    const [, command, ...args] = argv;

    if (command === "rev-parse" && args.length === 1 && args[0] === "HEAD") {
      return out(`${script.head}\n`);
    }

    if (command === "rev-parse") {
      return out(
        args.map((arg) => `${treeOf(arg.replace("^{tree}", ""))}\n`).join("")
      );
    }

    if (command === "write-tree") {
      return out(`${treeOf(script.head)}\n`);
    }

    if (command === "diff" && args.includes("--name-only")) {
      return out("src/file.ts\0");
    }

    if (command === "ls-tree") {
      const file = args[4] ?? "";

      return out(
        script.listings?.[`${args[2]}:${file}`] ??
          `100644 blob ${"1".repeat(40)}\t${file}\0`
      );
    }

    if (command === "rev-list") {
      const parents = args.includes("--parents");

      return out(
        `${script.chain
          .map((row) => (parents ? row.join(" ") : row[0]))
          .join("\n")}\n`
      );
    }

    if (command === "diff-tree") {
      const commit = args.at(-1) ?? "";

      return out(
        (script.changed?.[commit] ?? ["src/file.ts"])
          .map((file) => `${file}\0`)
          .join("")
      );
    }

    return out();
  };
};

const syncFixture = async (plan = PLAN) => {
  const f = sessionFixture({ memory: true });
  skipLowApproval(f);

  const script: GitScript = {
    head: SYNC.reviewed,
    commitTrees: {},
    chain: [],
  };

  f.deps.run = syncGit(script);

  const specPath = f.artifact("mission.spec.md", "mission");
  f.artifact("work.plan.md", plan);

  const append = async (
    kind: string,
    key: string,
    data: JsonObject,
    by = "tool"
  ) =>
    await appendRecords(
      f.session,
      { kind, key, by, data, ...(by === "user" && { quote: "confirmed" }) },
      f.deps
    );

  await append("bind", "bind", {
    spec: "mission.spec.md",
    plan: "work.plan.md",
  });

  const hashes = currentHashes(f.root, latest(foldLedger(f.session), "bind"));

  await append("level", "level", { level: "low" });
  await append("confirm", "confirm", { spec: hashes.spec }, "user");
  fs.mkdirSync(path.join(f.session, ".state/worktrees/integration"), {
    recursive: true,
  });
  await append("integrate", "opened", {
    phase: "opened",
    path: ".state/worktrees/integration",
    branch: "integration",
    base: SYNC.base,
    dest: { path: f.root, branch: "main" },
  });
  await append("writer", "launched", {
    phase: "launched",
    task: "T1",
    path: ".state/worktrees/T1-1",
    base: {
      commit: SYNC.base,
      seq: 1,
      taskSection: `sha256:${"a".repeat(64)}`,
    },
  });
  await append("writer", "finished", {
    phase: "finished",
    task: "T1",
    launch: 1,
    candidate: SYNC.reviewed,
  });
  await append("integrate", "done", {
    phase: "done",
    task: "T1",
    commit: SYNC.reviewed,
  });

  const series = ".state/reviews/code-integration";

  const put = (relative: string, value: unknown) => {
    const file = path.join(f.session, relative);

    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(value));

    return file;
  };

  const metadata = {
    round: 1,
    generation: 1,
    cap: 3,
    level: "low",
    pins: null,
    startSeq: 0,
    rulingSnapshot: "[]",
    mode: "full",
    scope: "Full review",
    spec: { path: fs.realpathSync.native(specPath), hash: hashes.spec },
    artifacts: hashes,
    target: { base: SYNC.base, head: SYNC.reviewed },
    roster: [
      {
        slot: "codex[0]",
        platform: "codex",
        index: 0,
        native: true,
        reserve: false,
      },
    ],
  };

  const slot = "codex[0]";
  const round = `${series}/round-1`;

  // A completed round with the given findings, reviewed at the head before any sync.
  const completeRound = (findings: JsonObject[] = []) => {
    put(`${round}/round.json`, {
      ...metadata,
      startSeq: foldLedger(f.session).lastSeq,
      rulingSnapshot: "[]",
    });
    put(`${round}/findings.json`, {
      review: "code-integration",
      round: 1,
      failed: [],
      findings,
    });
    put(`${round}/gen-1/slots/${slot}.json`, {
      slot,
      state: "done",
      text: '{"status":"CLEAN","findings":[]}',
    });
  };

  // A round at the current head: clean, or with its only slot failed and no findings file.
  const laterRound = (n: number, failed = false) => {
    const dir = `${series}/round-${n}`;

    put(`${dir}/round.json`, {
      ...metadata,
      round: n,
      startSeq: foldLedger(f.session).lastSeq,
      rulingSnapshot: "[]",
      target: { base: SYNC.base, head: script.head },
    });

    if (failed) {
      put(`${dir}/gen-1/slots/${slot}.json`, {
        slot,
        state: "failed",
        cls: "timeout",
        reason: "slow",
      });
      put(`${dir}/gen-1/attempts.json`, [
        { slot, seq: 2, wholeTarget: true, outcome: "timeout" },
      ]);

      return;
    }

    put(`${dir}/findings.json`, {
      review: "code-integration",
      round: n,
      failed: [],
      findings: [],
    });
    put(`${dir}/gen-1/slots/${slot}.json`, {
      slot,
      state: "done",
      text: '{"status":"CLEAN","findings":[]}',
    });
  };

  // A round with a native slot that waits for its reply.
  const incompleteRound = () => {
    put(`${round}/round.json`, metadata);
    put(`${round}/gen-1/checkout-report.json`, {
      asOfSeq: 5,
      repositoryChanges: [],
    });

    const reply = path.join(
      f.session,
      round,
      "gen-1/replies",
      `${slot}.abcdef.md`
    );

    fs.mkdirSync(path.dirname(reply), { recursive: true });
    put(`${round}/gen-1/slots/${slot}.json`, {
      slot,
      state: "native",
      platform: "codex",
      attempt: `${slot}#abcdef`,
      replyPath: reply,
    });
  };

  let counter = 0;

  const unique = (name: string) => `${name}-${(counter += 1)}`;

  const sync = async (
    to: string,
    merge: string,
    resolved?: string[],
    tree?: string
  ) => {
    const from = script.head;

    await append("integrate", unique("synced"), {
      phase: "synced",
      from: SYNC.base,
      to,
      head: from,
      merge,
      ...(resolved && { resolved }),
    });
    script.chain.push([merge, from, to]);
    script.head = merge;

    if (tree !== undefined) {
      script.commitTrees[to] = tree;
      script.commitTrees[merge] = tree;
    }
  };

  const repairs: string[] = [];

  // With `reviewFix` the repair also records the round-1 review finding it fixes.
  const repair = async (commit: string, reviewFix = false) => {
    repairs.push(commit);
    await append("integrate", unique("fix"), {
      phase: "fix",
      commit,
      reason: "repair the merge",
      ...(reviewFix && {
        reviewFix: {
          review: "code-integration",
          round: 1,
          generation: 1,
          findings: ["R1-F001"],
          from: script.head,
        },
      }),
    });
    script.chain.push([commit, script.head]);
    script.head = commit;
  };

  // Current check evidence for the head tree.
  const evidence = async () => {
    const tree = script.commitTrees[script.head] ?? defaultTree(script.head);

    const { checks } = loadPlan(foldLedger(f.session), readManifest(f.session));

    for (const [index, command] of checks.entries()) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential ledger appends maintain distinct seq order
      await append("evidence", unique(`ev-${index}`), {
        command,
        tree,
        clean: true,
        before: tree,
        after: tree,
        exit: 0,
        path: `.state/evidence/${index}.json`,
      });
    }
  };

  let cycle = 0;

  // A proof of the head; with `partial` it leaves one open issue.
  const verification = async (partial = false) => {
    cycle += 1;

    const open = partial ? [`${cycle}:V1`] : [];
    const claims = `verification/claims-${cycle}.json`;

    put("verification/report.txt", "# Report");
    put(claims, {
      rows: [
        {
          id: "C1",
          req: "REQ-1",
          claim: "it works",
          grade: "observed",
          action: "ran it",
          observed: "it worked",
          evidence: ["verification/report.txt"],
        },
      ],
    });
    await append(
      "integrate",
      unique("verification"),
      {
        phase: "verification",
        cycle,
        outcome: partial ? "partial" : "proved",
        head: script.head,
        reason: "verified",
        open,
        report: "verification/report.txt",
        claims: [claims],
      },
      "orchestrator"
    );
  };

  // Opens a re-check of the current head, which the next verification closes.
  const recheck = async () => {
    await append(
      "integrate",
      unique("recheck"),
      {
        phase: "verification-recheck",
        cycle: cycle + 1,
        head: script.head,
        reason: "re-check after the repair",
      },
      "orchestrator"
    );
  };

  // A sync note that names the merge and every repair recorded so far.
  const note = async (merge: string) => {
    await append(
      "note",
      `sync-review:${merge}:1`,
      { text: `kind sync; commits=${[merge, ...repairs].join(",")}` },
      "orchestrator"
    );
  };

  const ruling = async (id: string, kind = "accepted") => {
    await append(
      "ruling",
      unique("ruling"),
      {
        subject: `review:code-integration:${id}`,
        ruling: kind,
        fix: "proposed",
        rationale: "Judged against the spec",
      },
      "orchestrator"
    );
  };

  const resume = async () => {
    const view = await resumeCompact(f);

    return { reason: view["reason"], action: view["action"] };
  };

  return {
    f,
    script,
    append,
    completeRound,
    laterRound,
    incompleteRound,
    sync,
    repair,
    evidence,
    verification,
    recheck,
    note,
    ruling,
    resume,
    fold: () => foldLedger(f.session),
  };
};

const SHOULD_FINDING = {
  id: "R1-F001",
  severity: "SHOULD",
  locus: "src/file.ts:L1",
  defect: "The source is incorrect",
  proposedFix: "Correct the source",
};

test("resume after a clean sync with a completed review asks for checks, then delivery", async () => {
  const s = await syncFixture();

  try {
    s.completeRound();
    await s.verification();
    await s.sync(SYNC.caller, SYNC.merge);

    assert.deepEqual(await s.resume(), {
      reason: "checks-pending",
      action: "check run",
    });

    await s.evidence();

    assert.deepEqual(await s.resume(), {
      reason: "delivery-pending",
      action: "worktree deliver",
    });
  } finally {
    s.f.cleanup();
  }
});

test("resume after a sync with a repair commit asks for the review note first, then the open verification, then delivery", async () => {
  const s = await syncFixture();

  try {
    s.completeRound();
    await s.sync(SYNC.caller, SYNC.merge);
    await s.repair(SYNC.repair);
    await s.evidence();
    await s.verification(true);

    assert.deepEqual(await s.resume(), {
      reason: "sync-review-pending",
      action: "brief fix-review-lite",
    });
    assert.ok(
      fs.statSync(defined(s.f.output().path)).size <= 2048,
      "the --resume result fits 2,048 B"
    );

    await s.note(SYNC.merge);

    assert.deepEqual(await s.resume(), {
      reason: "review-settled",
      action: "re-check",
    });

    await s.verification();

    assert.deepEqual(await s.resume(), {
      reason: "delivery-pending",
      action: "worktree deliver",
    });
  } finally {
    s.f.cleanup();
  }
});

const SETTLED_DELIVERY = {
  reason: "delivery-pending",
  action: "worktree deliver",
};

test("resume routes fix-review-lite-pending once the predicate passes with a review fix no round reviews, and its note restores delivery", async () => {
  const s = await syncFixture();

  try {
    s.completeRound([SHOULD_FINDING]);
    await s.ruling("R1-F001");
    await s.repair(SYNC.repair, true);
    await s.evidence();
    await s.verification();

    assert.deepEqual(await s.resume(), {
      reason: "fix-review-lite-pending",
      action: "brief fix-review-lite",
    });
    assert.ok(
      fs.statSync(defined(s.f.output().path)).size <= 2048,
      "the --resume result fits 2,048 B"
    );

    await s.append(
      "note",
      "fix-review-lite:code-integration:1:1",
      { text: `kind code; commits=${SYNC.repair}` },
      "orchestrator"
    );

    assert.deepEqual(await s.resume(), SETTLED_DELIVERY);
  } finally {
    s.f.cleanup();
  }
});

test("resume of a landed delivery routes an unreviewed review fix to fix-review-lite-pending before delivered, and complete stays terminal", async () => {
  const s = await syncFixture();

  try {
    s.completeRound([SHOULD_FINDING]);
    await s.ruling("R1-F001");
    await s.repair(SYNC.repair, true);
    await s.append("integrate", "delivered", {
      phase: "delivered",
      dest: { path: s.f.root, branch: "main" },
      from: SYNC.repair,
      source: SYNC.repair,
      noop: true,
    });

    assert.deepEqual(await s.resume(), {
      reason: "fix-review-lite-pending",
      action: "brief fix-review-lite",
    });

    await s.append(
      "note",
      "fix-review-lite:code-integration:1:1",
      { text: `kind code; commits=${SYNC.repair}` },
      "orchestrator"
    );

    assert.deepEqual(await s.resume(), {
      reason: "delivered",
      action: "report complete",
    });

    const { key, data } = completionNote(s.fold());

    await s.append("note", key, data, "orchestrator");

    assert.deepEqual(await s.resume(), {
      reason: "complete",
      action: undefined,
    });
  } finally {
    s.f.cleanup();
  }
});

test("resume with an unreviewed review fix keeps the predicate's route while a gate blocks", async () => {
  const s = await syncFixture();

  try {
    s.completeRound([SHOULD_FINDING]);
    await s.ruling("R1-F001");
    await s.repair(SYNC.repair, true);

    // The proof is absent, so the predicate blocks and its route wins over the lite review.
    assert.deepEqual(await s.resume(), {
      reason: "checks-pending",
      action: "check run",
    });
  } finally {
    s.f.cleanup();
  }
});

test("resume with a settled review and no sync returns delivery-pending only once checks and proof hold", async () => {
  const s = await syncFixture();

  try {
    s.completeRound();

    assert.deepEqual(await s.resume(), {
      reason: "checks-pending",
      action: "check run",
    });

    await s.verification();
    assert.deepEqual(await s.resume(), {
      reason: "checks-pending",
      action: "check run",
    });

    await s.evidence();
    assert.deepEqual(await s.resume(), SETTLED_DELIVERY);
  } finally {
    s.f.cleanup();
  }
});

test("resume with a settled review and proof but no focus record returns focus-required", async () => {
  const s = await syncFixture(
    PLAN.replace("# Work", "# Work\n\n> **Risk:** high \u2014 gates\n")
  );

  try {
    s.completeRound();
    await s.verification();
    await s.evidence();

    assert.deepEqual(await s.resume(), {
      reason: "focus-required",
      action: "ledger append",
    });

    await s.append(
      "focus",
      "focus-1",
      {
        bullets: [1, 2, 3].map((n) => ({
          text: `Review point ${n}`,
          evidence: "src/file.ts",
        })),
      },
      "orchestrator"
    );
    assert.deepEqual(await s.resume(), SETTLED_DELIVERY);
  } finally {
    s.f.cleanup();
  }
});

test("resume routes an open verification-recheck to verification-pending until a proof at the expected head closes it", async () => {
  for (const synced of [false, true]) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- each case owns its fixture and cleanup
    const s = await syncFixture();

    try {
      s.completeRound();
      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential ledger appends keep the order under test
      await s.verification();

      if (synced) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- sequential ledger appends keep the order under test
        await s.sync(SYNC.caller, SYNC.merge);
      }

      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential ledger appends keep the order under test
      await s.evidence();
      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential ledger appends keep the order under test
      await s.recheck();

      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential ledger appends keep the order under test
      assert.deepEqual(await s.resume(), {
        reason: "verification-pending",
        action: "brief verifier",
      });

      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential ledger appends keep the order under test
      await s.verification();

      if (synced) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- sequential ledger appends keep the order under test
        await s.note(SYNC.merge);
      }

      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential ledger appends keep the order under test
      assert.deepEqual(await s.resume(), SETTLED_DELIVERY);
    } finally {
      s.f.cleanup();
    }
  }
});

test("resume names each unaddressed late fix that changes a required path and returns delivery-pending once a ruling addresses it", async () => {
  const s = await syncFixture();

  try {
    s.completeRound();
    await s.verification();
    await s.sync(SYNC.caller, SYNC.merge);
    await s.repair(SYNC.repair);
    await s.evidence();
    await s.note(SYNC.merge);

    const view = await resumeCompact(s.f);

    assert.deepEqual(
      {
        reason: view["reason"],
        action: view["action"],
        evidence: view["evidence"],
      },
      { reason: "review-settled", action: "re-check", evidence: SYNC.repair }
    );

    await s.append(
      "ruling",
      "late-fix-ruling",
      {
        subject: `late-fix:${SYNC.repair}`,
        ruling: "unaffected",
        rationale: "The repair touches no proven behaviour",
      },
      "orchestrator"
    );

    assert.deepEqual(await s.resume(), SETTLED_DELIVERY);
  } finally {
    s.f.cleanup();
  }
});

test("resume counts a late fix that changes only an undeclared doc as a required re-check", async () => {
  const s = await syncFixture();

  try {
    s.completeRound();
    await s.verification();
    await s.sync(SYNC.caller, SYNC.merge);
    s.script.changed = { [SYNC.repair]: ["docs/stray.md"] };
    await s.repair(SYNC.repair);
    await s.evidence();
    await s.note(SYNC.merge);

    const view = await resumeCompact(s.f);

    assert.deepEqual(
      { reason: view["reason"], evidence: view["evidence"] },
      { reason: "review-settled", evidence: SYNC.repair }
    );
  } finally {
    s.f.cleanup();
  }
});

test("resume after a sync that leaves the base tree unchanged settles a ruled finding without a new capture", async () => {
  const s = await syncFixture();

  try {
    s.completeRound([SHOULD_FINDING]);
    await s.ruling("R1-F001");
    await s.verification();
    await s.sync(SYNC.caller, SYNC.merge, undefined, "d".repeat(40));
    await s.evidence();

    assert.deepEqual(await s.resume(), {
      reason: "delivery-pending",
      action: "worktree deliver",
    });
  } finally {
    s.f.cleanup();
  }
});

test("resume after a sync keeps an unruled finding pending and sends an uncovered commit back to review", async () => {
  const pending = await syncFixture();

  try {
    pending.completeRound([SHOULD_FINDING]);
    await pending.sync(SYNC.caller, SYNC.merge);

    assert.deepEqual(await pending.resume(), {
      reason: "findings-pending",
      action: "adjudicate",
    });
  } finally {
    pending.f.cleanup();
  }

  const loose = await syncFixture();

  try {
    loose.completeRound();
    await loose.verification();
    await loose.sync(SYNC.caller, SYNC.merge);
    // A commit that no record covers.
    loose.script.chain.push([SYNC.loose, SYNC.merge]);
    loose.script.head = SYNC.loose;

    assert.deepEqual(await loose.resume(), {
      reason: "target-moved",
      action: "review run",
    });
  } finally {
    loose.f.cleanup();
  }
});

test("resume after a sync reports target-moved, not native-pending, for an incomplete round", async () => {
  const s = await syncFixture();

  try {
    s.incompleteRound();

    const waiting = await s.resume();

    assert.equal(waiting.reason, "native-pending");

    await s.sync(SYNC.caller, SYNC.merge);

    assert.deepEqual(await s.resume(), {
      reason: "target-moved",
      action: "review run",
    });
  } finally {
    s.f.cleanup();
  }
});

test("resume after a sync owes a review note for a hand-resolved path, keeps it across a later clean sync and clears it with the note", async () => {
  const s = await syncFixture();

  try {
    s.completeRound();
    await s.verification();
    await s.sync(SYNC.caller, SYNC.merge, ["src/file.ts"]);
    await s.sync(SYNC.laterCaller, SYNC.laterMerge);
    await s.evidence();

    assert.deepEqual(await s.resume(), {
      reason: "sync-review-pending",
      action: "brief fix-review-lite",
    });
    assert.equal(owedSyncReview(s.fold(), new Set(), 0)?.merge, SYNC.merge);

    // A note for another merge leaves the oldest one owed.
    await s.note(SYNC.laterMerge);
    assert.equal(owedSyncReview(s.fold(), new Set(), 0)?.merge, SYNC.merge);

    await s.note(SYNC.merge);

    assert.deepEqual(await s.resume(), {
      reason: "delivery-pending",
      action: "worktree deliver",
    });
  } finally {
    s.f.cleanup();
  }
});

test("resume after a sync owes no review note for a path that the plan marks GENERATED, and owes it for every resolved path without a plan", async () => {
  const s = await syncFixture(GENERATED_PLAN);

  try {
    s.completeRound();
    await s.verification();
    await s.sync(SYNC.caller, SYNC.merge, ["src/gen.txt"]);
    await s.evidence();

    assert.deepEqual(await s.resume(), {
      reason: "delivery-pending",
      action: "worktree deliver",
    });

    const plan = loadPlan(foldLedger(s.f.session), readManifest(s.f.session));

    assert.equal(owedSyncReview(s.fold(), generatedPaths(plan), 0), undefined);
    // Without a bound plan, every resolved path owes the note.
    assert.deepEqual(owedSyncReview(s.fold(), generatedPaths(undefined), 0), {
      merge: SYNC.merge,
      paths: ["src/gen.txt"],
      repairs: [],
    });
  } finally {
    s.f.cleanup();
  }
});

test("resume after a sync with no saved round and missing evidence asks for checks", async () => {
  const s = await syncFixture();

  try {
    await s.sync(SYNC.caller, SYNC.merge);

    assert.deepEqual(await s.resume(), {
      reason: "checks-pending",
      action: "check run",
    });
  } finally {
    s.f.cleanup();
  }
});

test("resume keeps checks-pending while one command's pass stays on the tree before a later commit", async () => {
  const s = await syncFixture();

  try {
    await s.evidence();
    await s.repair(SYNC.repair);

    const tree = defaultTree(SYNC.repair);

    const { checks } = loadPlan(
      foldLedger(s.f.session),
      readManifest(s.f.session)
    );

    const [first, ...rest] = checks;

    assert.ok(rest.length > 0, "the fixture plan lists several commands");

    const passOnHead = async (command: string, index: number) => {
      await s.append("evidence", `ev-head-${index}`, {
        command,
        tree,
        clean: true,
        before: tree,
        after: tree,
        exit: 0,
        path: `.state/evidence/head-${index}.json`,
      });
    };

    await passOnHead(defined(first), 0);

    assert.deepEqual(await s.resume(), {
      reason: "checks-pending",
      action: "check run",
    });

    for (const [index, command] of rest.entries()) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential ledger appends keep one order
      await passOnHead(command, index + 1);
    }

    assert.deepEqual(await s.resume(), {
      reason: "cleanup-pending",
      action: "test-cleanup",
    });
  } finally {
    s.f.cleanup();
  }
});

test("resume points a finished review back to the verifier that left no record", async () => {
  const s = await syncFixture();

  try {
    s.completeRound();
    await s.evidence();
    await s.append("integrate", "brief", {
      phase: "verification-brief",
      cycle: 1,
      briefs: [".state/briefs/verifier.md"],
    });

    assert.deepEqual(await s.resume(), {
      reason: "verification-pending",
      action: "brief verifier",
    });
  } finally {
    s.f.cleanup();
  }
});

const SOURCE_FIX_ONE = "133e1c4a".padEnd(40, "0");
const SOURCE_FIX_TWO = "fa702b16".padEnd(40, "0");

test("resume returns delivery-pending after recorded fix commits and all-failed rounds that follow the last completed review", async () => {
  const s = await syncFixture();

  try {
    s.completeRound();
    await s.repair(SOURCE_FIX_ONE);
    s.laterRound(2);
    await s.verification();
    await s.repair(SOURCE_FIX_TWO);
    await s.append(
      "ruling",
      "late-fix-ruling",
      {
        subject: `late-fix:${SOURCE_FIX_TWO}`,
        ruling: "unaffected",
        rationale: "The repair touches no proven behaviour",
      },
      "orchestrator"
    );
    s.laterRound(3, true);
    s.laterRound(4, true);
    // The user accepted the reduced coverage of the failed rounds.
    await s.append(
      "escalation",
      "coverage-accept",
      {
        id: `coverage:code-integration:${s.fold().lastSeq}`,
        state: "resolved",
        summary: "accept: codex[0]",
      },
      "user"
    );
    await s.evidence();

    assert.deepEqual(await s.resume(), SETTLED_DELIVERY);
  } finally {
    s.f.cleanup();
  }
});

test("resume returns delivery-blocked with the gate when the review budget needs a user decision", async () => {
  const s = await syncFixture();

  try {
    // Three completed rounds reach the cap; an unrecorded commit then needs a round that the budget does not allow.
    s.completeRound();
    s.laterRound(2);
    s.laterRound(3);
    await s.verification();
    s.script.chain.push([SYNC.loose, SYNC.reviewed]);
    s.script.head = SYNC.loose;

    const view = await resumeCompact(s.f);

    assert.deepEqual(
      { reason: view["reason"], action: view["action"] },
      { reason: "delivery-blocked", action: "status show" }
    );
    assert.match(textValue(view["evidence"]), /^review-required: .*8{40}/u);
  } finally {
    s.f.cleanup();
  }
});

test("resume names the open-escalation gate when a ceiling escalation blocks review routing", async () => {
  const s = await syncFixture();

  try {
    s.completeRound();
    await s.append(
      "escalation",
      "ceiling:code-integration:5:open",
      {
        id: "ceiling:code-integration:5",
        state: "open",
        summary: "the round ceiling is reached",
      },
      "tool"
    );

    const view = await resumeCompact(s.f);

    assert.deepEqual(
      { reason: view["reason"], evidence: view["evidence"] },
      { reason: "gate-blocked", evidence: "escalation-open" }
    );
  } finally {
    s.f.cleanup();
  }
});

test("status show lists pending MUST rejections and stays silent once they are confirmed", async () => {
  const f = sessionFixture({ memory: true });

  try {
    f.artifact("s.spec.md", "Spec");
    f.artifact("p.plan.md", "A");
    await appendRecords(
      f.session,
      {
        kind: "bind",
        by: "orchestrator",
        key: "bind",
        data: { spec: "s.spec.md", plan: "p.plan.md" },
      },
      f.deps
    );

    const warnings = async () => {
      f.lines.length = 0;
      assert.equal(
        await main(["status", "show", "--session", f.session], f.deps),
        0
      );

      return readJson(
        defined(f.output().path),
        withFields({ rejectionWarnings: optional(listOf(text)) })
      ).rejectionWarnings;
    };

    assert.equal(await warnings(), undefined);
    await rejectMust(f);
    assert.deepEqual(await warnings(), [
      `pending MUST rejection ${REJECTED_REVIEW}/${REJECTED_FINDING}: confirm through a confirmation-only round before delivery`,
    ]);

    await escalateRejection(f);
    assert.deepEqual(await warnings(), [
      `escalated MUST rejection ${REJECTED_REVIEW}/${REJECTED_FINDING}: record the user's decision on the open escalation, then confirm through a confirmation-only round before delivery`,
    ]);

    fs.rmSync(path.join(f.session, ".state", "reviews"), { recursive: true });
    await rejectMust(f);
    confirmRejection(f);
    assert.equal(await warnings(), undefined);
  } finally {
    f.cleanup();
  }
});

const INSPECT_PLAN = PLAN.replace(
  "- [SC1] Works (REQ-1 · check)",
  [
    "- [SC1] Works (REQ-1 · inspect)",
    "  - Review: artifact: src/file.ts; scenario: read the source; pass: it matches the outcome",
  ].join("\n")
);

const INSPECTION = {
  subject: "inspection:SC1",
  ruling: "met",
  rationale: "read src/file.ts against the scenario",
};

// The merged tree lists the inspected file with another blob than the ruled tree does.
const MERGED_FILE_CHANGED = {
  [`${defaultTree(SYNC.merge)}:src/file.ts`]: `100644 blob ${"2".repeat(40)}\tsrc/file.ts\0`,
};

test("status show lists an inspect criterion as pending until a ruling inspects it", async () => {
  const s = await syncFixture(INSPECT_PLAN);

  try {
    const pending = async () => {
      s.f.lines.length = 0;
      assert.equal(
        await main(["status", "show", "--session", s.f.session], s.f.deps),
        0
      );

      return readJson(
        defined(s.f.output().path),
        withFields({
          criteria: listOf(text),
          criterionStatuses: listOf(
            withFields({ criterion: text, state: text })
          ),
        })
      );
    };

    const before = await pending();

    assert.deepEqual(before.criteria, ["SC1", "SC2", "contract"]);

    await s.append("ruling", "inspection-1", INSPECTION, "orchestrator");

    const after = await pending();

    assert.deepEqual(after.criteria, ["SC2", "contract"]);
    assert.equal(
      after.criterionStatuses.find((row) => row.criterion === "SC1")?.state,
      "inspected"
    );
  } finally {
    s.f.cleanup();
  }
});

test("resume asks for the inspection ruling only after checks, cleanup, verification and review settle", async () => {
  const s = await syncFixture(INSPECT_PLAN);

  try {
    assert.deepEqual(await s.resume(), {
      reason: "checks-pending",
      action: "check run",
    });

    await s.evidence();
    assert.deepEqual(await s.resume(), {
      reason: "cleanup-pending",
      action: "test-cleanup",
    });

    s.completeRound();
    await s.verification();

    const view = await resumeCompact(s.f);

    assert.deepEqual(
      {
        reason: view["reason"],
        action: view["action"],
        evidence: view["evidence"],
      },
      {
        reason: "inspection-pending",
        action: "ledger append",
        evidence: "inspection:SC1",
      }
    );

    await s.append("ruling", "inspection-1", INSPECTION, "orchestrator");
    assert.deepEqual(await s.resume(), SETTLED_DELIVERY);
  } finally {
    s.f.cleanup();
  }
});

test("resume after a sync reads a stale inspection as pending and clears it on re-inspection", async () => {
  const s = await syncFixture(INSPECT_PLAN);

  try {
    s.completeRound();
    await s.verification();
    await s.append("ruling", "inspection-1", INSPECTION, "orchestrator");
    await s.sync(SYNC.caller, SYNC.merge);
    s.script.listings = MERGED_FILE_CHANGED;

    assert.deepEqual(await s.resume(), {
      reason: "checks-pending",
      action: "check run",
    });

    await s.evidence();

    const stale = await resumeCompact(s.f);

    assert.deepEqual(
      { reason: stale["reason"], evidence: stale["evidence"] },
      { reason: "inspection-pending", evidence: "inspection:SC1" }
    );

    await s.append("ruling", "inspection-2", INSPECTION, "orchestrator");

    assert.deepEqual(await s.resume(), {
      reason: "delivery-pending",
      action: "worktree deliver",
    });
  } finally {
    s.f.cleanup();
  }
});

// The inspected file after a clean sync: byte-identical, or listed with another blob.
const afterCleanSync = async (changed: boolean) => {
  const s = await syncFixture(INSPECT_PLAN);

  s.completeRound();
  await s.verification();
  await s.append("ruling", "inspection-1", INSPECTION, "orchestrator");
  await s.sync(SYNC.caller, SYNC.merge);
  s.script.listings = changed ? MERGED_FILE_CHANGED : {};
  await s.evidence();

  return s;
};

test("resume after a clean sync keeps an inspection whose path is unchanged and asks again when it changed", async () => {
  const kept = await afterCleanSync(false);

  try {
    assert.deepEqual(await kept.resume(), {
      reason: "delivery-pending",
      action: "worktree deliver",
    });
  } finally {
    kept.f.cleanup();
  }

  const changed = await afterCleanSync(true);

  try {
    const view = await resumeCompact(changed.f);

    assert.deepEqual(
      { reason: view["reason"], evidence: view["evidence"] },
      { reason: "inspection-pending", evidence: "inspection:SC1" }
    );
  } finally {
    changed.f.cleanup();
  }
});

test("status show lists a preserved inspection as inspected and a changed one as pending", async () => {
  for (const [changed, state, criteria] of [
    [false, "inspected", []],
    [true, "missing", ["SC1"]],
  ] as const) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- each case owns its session.
    const s = await afterCleanSync(changed);

    try {
      assert.equal(
        // oxlint-disable-next-line eslint/no-await-in-loop -- each case owns its session.
        await main(["status", "show", "--session", s.f.session], s.f.deps),
        0
      );

      const shown = readJson(
        defined(s.f.output().path),
        withFields({
          criteria: listOf(text),
          criterionStatuses: listOf(
            withFields({ criterion: text, state: text })
          ),
        })
      );

      assert.deepEqual(shown.criteria, criteria);
      assert.equal(
        shown.criterionStatuses.find((row) => row.criterion === "SC1")?.state,
        state
      );
    } finally {
      s.f.cleanup();
    }
  }
});

const reviewFields = (id: string, title: string) =>
  [
    `- [${id}] ${title} (REQ-1 · review)`,
    "  - Review: artifact: src/file.ts; scenario: read the source; pass: it matches the outcome",
  ].join("\n");

// SC1 is a review criterion.
const REVIEW_PLAN = PLAN.replace(
  "- [SC1] Works (REQ-1 · check)",
  reviewFields("SC1", "Works")
);

// SC1 is an inspect criterion and SC2 a review criterion.
const INSPECT_REVIEW_PLAN = INSPECT_PLAN.replace(
  "- [SC2] Also works (REQ-1 · check)",
  reviewFields("SC2", "Also works")
);

const MANUAL_COMPLETE = {
  criterion: "SC1",
  evidence: "read src/file.ts against the scenario",
};

test("resume asks for the user's manual-complete of a review criterion after checks, verification and review settle, and delivers once it exists", async () => {
  const s = await syncFixture(REVIEW_PLAN);

  try {
    assert.deepEqual(await s.resume(), {
      reason: "checks-pending",
      action: "check run",
    });

    await s.evidence();

    // Before any review round, the missing review row is no automated check.
    const early = await s.resume();

    assert.notEqual(early.reason, "checks-pending");
    s.completeRound();
    await s.verification();

    const view = await resumeCompact(s.f);

    assert.deepEqual(
      {
        next: view["next"],
        reason: view["reason"],
        action: view["action"],
        evidence: view["evidence"],
      },
      {
        next: "inspect",
        reason: "manual-complete-pending",
        action: "user manual-complete",
        evidence: "SC1",
      }
    );
    assert.doesNotMatch(JSON.stringify(view), /check run/u);

    await s.append("manual-complete", "manual-1", MANUAL_COMPLETE, "user");
    assert.deepEqual(await s.resume(), SETTLED_DELIVERY);
  } finally {
    s.f.cleanup();
  }
});

test("resume asks for the manual-complete again once a sync moves the tree it judged", async () => {
  const s = await syncFixture(REVIEW_PLAN);

  try {
    s.completeRound();
    await s.verification();
    await s.evidence();
    await s.append("manual-complete", "manual-1", MANUAL_COMPLETE, "user");
    assert.deepEqual(await s.resume(), SETTLED_DELIVERY);

    await s.sync(SYNC.caller, SYNC.merge);
    await s.evidence();

    assert.deepEqual(await s.resume(), {
      reason: "manual-complete-pending",
      action: "user manual-complete",
    });

    await s.append("manual-complete", "manual-2", MANUAL_COMPLETE, "user");
    assert.deepEqual(await s.resume(), SETTLED_DELIVERY);
  } finally {
    s.f.cleanup();
  }
});

test("the manual-complete route waits behind the sync review, verification and lite-review gates", async () => {
  const s = await syncFixture(REVIEW_PLAN);

  try {
    s.completeRound();
    await s.sync(SYNC.caller, SYNC.merge);
    await s.repair(SYNC.repair);
    await s.evidence();
    await s.verification(true);

    assert.deepEqual(await s.resume(), {
      reason: "sync-review-pending",
      action: "brief fix-review-lite",
    });

    await s.note(SYNC.merge);

    assert.deepEqual(await s.resume(), {
      reason: "review-settled",
      action: "re-check",
    });

    await s.verification();

    assert.deepEqual(await s.resume(), {
      reason: "manual-complete-pending",
      action: "user manual-complete",
    });
  } finally {
    s.f.cleanup();
  }

  const lite = await syncFixture(REVIEW_PLAN);

  try {
    lite.completeRound([SHOULD_FINDING]);
    await lite.ruling("R1-F001");
    await lite.repair(SYNC.repair, true);
    await lite.evidence();
    await lite.verification();

    assert.deepEqual(await lite.resume(), {
      reason: "fix-review-lite-pending",
      action: "brief fix-review-lite",
    });

    await lite.append(
      "note",
      "fix-review-lite:code-integration:1:1",
      { text: `kind code; commits=${SYNC.repair}` },
      "orchestrator"
    );

    assert.deepEqual(await lite.resume(), {
      reason: "manual-complete-pending",
      action: "user manual-complete",
    });
  } finally {
    lite.f.cleanup();
  }
});

test("with inspect and review criteria both missing resume asks for the ruling, then the manual-complete, then delivers", async () => {
  const s = await syncFixture(INSPECT_REVIEW_PLAN);

  try {
    await s.evidence();
    s.completeRound();
    await s.verification();

    const first = await resumeCompact(s.f);

    assert.deepEqual(
      { reason: first["reason"], evidence: first["evidence"] },
      { reason: "inspection-pending", evidence: "inspection:SC1" }
    );

    await s.append("ruling", "inspection-1", INSPECTION, "orchestrator");

    const second = await resumeCompact(s.f);

    assert.deepEqual(
      { reason: second["reason"], evidence: second["evidence"] },
      { reason: "manual-complete-pending", evidence: "SC2" }
    );

    await s.append(
      "manual-complete",
      "manual-1",
      { ...MANUAL_COMPLETE, criterion: "SC2" },
      "user"
    );
    assert.deepEqual(await s.resume(), SETTLED_DELIVERY);
  } finally {
    s.f.cleanup();
  }
});

// SECTION: design-session resume

const designSource = (
  rows: readonly IncrementRow[],
  strategy = "REQ-1 strategy"
) => incrementDesignSource(rows).replace("REQ-1 strategy", strategy);

const parsedDesign = (rows: readonly IncrementRow[]) => {
  const parsed = parseDesign(designSource(rows));
  assert.equal(parsed.ok, true, "the design fixture lints clean");

  return defined(parsed.ok ? parsed.design : null);
};

test("increments are compatible only when each side admits the other and neither lists a conflict", () => {
  const design = parsedDesign([
    ["I01", "none", "I02, I03, I04", "none"],
    ["I02", "none", "I01, I03", "I04"],
    ["I03", "none", "I01, I02, I04", "none"],
    ["I04", "none", "I01, I03", "I02"],
    ["I05", "none", "none", "none"],
  ]);

  const incompatible = incompatibleIncrements;
  const all = ["I01", "I02", "I03", "I04", "I05"];

  assert.deepEqual(incompatible(design, "I01", all), ["I05"]);
  assert.deepEqual(incompatible(design, "I02", all), ["I04", "I05"]);
  assert.deepEqual(incompatible(design, "I03", all), ["I05"]);
  assert.deepEqual(incompatible(design, "I04", all), ["I02", "I05"]);
  // An increment that admits none excludes every other, from either side.
  assert.deepEqual(incompatible(design, "I05", all), [
    "I01",
    "I02",
    "I03",
    "I04",
  ]);
  assert.deepEqual(incompatible(design, "I05", ["I03"]), ["I03"]);
  assert.deepEqual(incompatible(design, "I03", ["I05"]), ["I05"]);

  const everyone = parsedDesign([
    ["I01", "none", "all", "none"],
    ["I02", "none", "all", "none"],
  ]);

  assert.deepEqual(incompatible(everyone, "I01", ["I02"]), []);
});

const omitField = (source: string, id: string, field: string) =>
  source.replace(
    new RegExp(`(### ${id} [\\s\\S]*?)- ${field}: .*\\n`, "u"),
    "$1"
  );

test("an omitted Parallel with admits no increment, an omitted Conflicts with reads as none, and an unknown increment admits none", () => {
  const source = designSource([
    ["I01", "none", "I03", "none"],
    ["I02", "none", "none", "none"],
    ["I03", "none", "I01", "none"],
  ]);

  const parsed = parseDesign(
    omitField(
      omitField(source, "I02", "Parallel with"),
      "I03",
      "Conflicts with"
    )
  );

  assert.ok(parsed.ok, JSON.stringify(parsed));
  const { design } = parsed;
  const incompatible = incompatibleIncrements;

  assert.deepEqual(incompatible(design, "I02", ["I01"]), ["I01"]);
  assert.deepEqual(incompatible(design, "I01", ["I02", "I03"]), ["I02"]);
  assert.deepEqual(incompatible(design, "I03", ["I01"]), []);
  assert.deepEqual(incompatible(design, "I09", ["I01"]), ["I01"]);
});

const COMMIT = "c".repeat(40);

const incrementDir = (id: string) =>
  `.scratch/dispatch-skills/20261023T0000Z-${id.toLowerCase()}`;

interface DesignOptions {
  confirm?: boolean;
  approve?: boolean;
}

const DESIGN_HEAD = "d".repeat(40);

const designFixture = async (
  rows: readonly IncrementRow[],
  { confirm = true, approve = true }: DesignOptions = {}
) => {
  const f = sessionFixture({ memory: true });
  // An isolated skill root keeps a maintainer's local diagnostics config from changing the completion reply.
  f.deps.skillRoot = path.join(f.root, "isolated-skill");
  f.artifact("mission.spec.md", "mission");
  f.artifact("work.design.md", designSource(rows));

  const append = async (record: {
    kind: string;
    key?: string;
    by: string;
    quote?: string;
    data: JsonObject;
  }) => await appendRecords(f.session, record, f.deps);

  await append({
    kind: "bind",
    key: "bind",
    by: "tool",
    data: { spec: "mission.spec.md", design: "work.design.md" },
  });
  await append({
    kind: "level",
    key: "level",
    by: "orchestrator",
    data: { level: "medium" },
  });

  const hashes = () =>
    currentHashes(f.root, latest(foldLedger(f.session), "bind"));

  const user = async (kind: "confirm" | "approval") => {
    const current = hashes();
    await append({
      kind,
      key: `${kind}:${foldLedger(f.session).lastSeq}`,
      by: "user",
      quote: kind,
      data:
        kind === "confirm"
          ? { spec: current.spec }
          : { spec: current.spec, design: current.design },
    });
  };

  if (confirm) {
    await user("confirm");
  }

  if (approve) {
    await user("approval");
  }

  const mark = async (
    id: string,
    phase: "seeded" | "launched" | "completed" | "blocked",
    { dir = true }: { dir?: boolean } = {}
  ) => {
    if (dir) {
      fs.mkdirSync(path.join(f.root, incrementDir(id)), { recursive: true });
    }

    await append({
      kind: "increment",
      key: `increment:${id}:${phase}:1`,
      by: phase === "seeded" ? "tool" : "orchestrator",
      data: {
        phase,
        increment: id,
        sessionDir: incrementDir(id),
        ...(phase === "completed" && {
          commit: COMMIT,
          walkthrough: `docs/${id.toLowerCase()}.walkthrough.md`,
        }),
        ...(phase === "blocked" && { reason: "needs a user decision" }),
      },
    });
  };

  // The repository HEAD that completion compares with the `final-integration` record.
  const atHead = (head: string, exit = 0) => {
    // eslint-disable-next-line typescript/promise-function-async -- mock returns a Promise; async would require a no-op await
    f.deps.run = () =>
      Promise.resolve({
        exit,
        stdout: exit === 0 ? `${head}\n` : "",
        stderr: exit === 0 ? "" : "fatal: not a git repository",
      });
  };

  const integrate = async (head: string) => {
    await append({
      kind: "integrate",
      key: `final-integration:${head}`,
      by: "orchestrator",
      data: {
        phase: "final-integration",
        head,
        checks: ["npm test"],
        outcome: "passed",
      },
    });
  };

  atHead(DESIGN_HEAD);

  return { f, append, hashes, user, mark, atHead, integrate };
};

type DesignFixture = Awaited<ReturnType<typeof designFixture>>;

const designResume = async ({ f }: DesignFixture) => await resumeCompact(f);

const SEED = (id: string) =>
  `session seed-increment --design-session <session> --increment ${id} --host <platform> --brief`;

const seedEntry = (id: string, state = "ready") => ({
  id,
  state,
  action: SEED(id),
});

const waitEntry = (id: string, blockedBy: string[], state = "ready") => ({
  id,
  state,
  action: "wait",
  blockedBy,
});

const READY = {
  next: "continue",
  reason: "increment-ready",
  action: "session seed-increment",
};

type Mark = readonly [
  id: string,
  phase: "seeded" | "launched" | "completed" | "blocked",
  dir?: boolean,
];

interface Scenario {
  name: string;
  rows: readonly IncrementRow[];
  marks?: readonly Mark[];
  expected: JsonObject;
}

const SCENARIOS: readonly Scenario[] = [
  {
    name: "all-admitting fields admit every ready increment and a dependent waits",
    rows: [
      ["I01", "none", "all", "none"],
      ["I02", "none", "all", "none"],
      ["I03", "I01", "all", "none"],
    ],
    expected: { ...READY, increments: [seedEntry("I01"), seedEntry("I02")] },
  },
  {
    name: "a listed conflict makes the named increment wait",
    rows: [
      ["I01", "none", "all", "none"],
      ["I02", "none", "I01", "I03"],
      ["I03", "none", "I01", "I02"],
    ],
    expected: {
      ...READY,
      increments: [
        seedEntry("I01"),
        seedEntry("I02"),
        waitEntry("I03", ["I02"]),
      ],
    },
  },
  {
    name: "several listed conflicts make each named increment wait",
    rows: [
      ["I01", "none", "all", "none"],
      ["I02", "none", "I01, I05", "I03, I04"],
      ["I03", "none", "I01, I04, I05", "I02"],
      ["I04", "none", "I01, I03, I05", "I02"],
      ["I05", "none", "all", "none"],
    ],
    expected: {
      ...READY,
      increments: [
        seedEntry("I01"),
        seedEntry("I02"),
        waitEntry("I03", ["I02"]),
        waitEntry("I04", ["I02"]),
        seedEntry("I05"),
      ],
    },
  },
  {
    name: "an unrelated increment is admitted beside a conflicting pair",
    rows: [
      ["I01", "none", "I03", "I02"],
      ["I02", "none", "I03", "I01"],
      ["I03", "none", "all", "none"],
    ],
    expected: {
      ...READY,
      increments: [
        seedEntry("I01"),
        waitEntry("I02", ["I01"]),
        seedEntry("I03"),
      ],
    },
  },
  {
    name: "a Parallel with that omits a ready increment makes it wait",
    rows: [
      ["I01", "none", "I02", "none"],
      ["I02", "none", "I01, I03", "none"],
      ["I03", "none", "I02", "none"],
    ],
    expected: {
      ...READY,
      increments: [
        seedEntry("I01"),
        seedEntry("I02"),
        waitEntry("I03", ["I01"]),
      ],
    },
  },
  {
    name: "a blocked increment never suppresses a ready one",
    rows: [
      ["I01", "none", "all", "none"],
      ["I02", "none", "all", "none"],
    ],
    marks: [["I01", "blocked"]],
    expected: {
      ...READY,
      increments: [
        {
          id: "I01",
          state: "blocked",
          action: "increment",
          reason: "needs a user decision",
        },
        seedEntry("I02"),
      ],
    },
  },
  {
    name: "an active increment and a compatible ready one are listed together",
    rows: [
      ["I01", "none", "all", "none"],
      ["I02", "none", "all", "none"],
    ],
    marks: [["I01", "launched"]],
    expected: {
      ...READY,
      increments: [
        { id: "I01", state: "launched", action: "increment" },
        seedEntry("I02"),
      ],
    },
  },
  {
    name: "a ready increment in conflict with the active one leaves the design active",
    rows: [
      ["I01", "none", "I03", "I02"],
      ["I02", "none", "I03", "I01"],
      ["I03", "I01", "all", "none"],
    ],
    marks: [["I01", "launched"]],
    expected: {
      next: "inspect",
      reason: "increment-active",
      action: "increment",
      increments: [
        { id: "I01", state: "launched", action: "increment" },
        waitEntry("I02", ["I01"]),
      ],
    },
  },
  {
    name: "a seeded increment routes to its orchestrator brief beside a launched one",
    rows: [
      ["I01", "none", "none", "I02"],
      ["I02", "none", "none", "I01"],
    ],
    marks: [
      ["I01", "seeded"],
      ["I02", "launched"],
    ],
    expected: {
      next: "inspect",
      reason: "increment-active",
      action: "session seed-increment",
      increments: [
        {
          id: "I01",
          state: "seeded",
          action: SEED("I01"),
        },
        { id: "I02", state: "launched", action: "increment" },
      ],
    },
  },
  {
    name: "two missing increments that exclude each other admit the first",
    rows: [
      ["I01", "none", "none", "I02"],
      ["I02", "none", "none", "I01"],
    ],
    marks: [
      ["I01", "seeded", false],
      ["I02", "seeded", false],
    ],
    expected: {
      next: "continue",
      reason: "increment-missing",
      action: "session seed-increment",
      increments: [
        seedEntry("I01", "missing"),
        waitEntry("I02", ["I01"], "missing"),
      ],
    },
  },
  {
    name: "a seeded increment outranks a ready one",
    rows: [
      ["I01", "none", "all", "none"],
      ["I02", "none", "all", "none"],
    ],
    marks: [["I01", "seeded"]],
    expected: {
      next: "inspect",
      reason: "increment-active",
      action: "session seed-increment",
      increments: [
        {
          id: "I01",
          state: "seeded",
          action: SEED("I01"),
        },
        seedEntry("I02"),
      ],
    },
  },
  {
    name: "a parent takeover of a blocked increment keeps an incompatible one waiting",
    rows: [
      ["I01", "none", "none", "I02"],
      ["I02", "none", "none", "I01"],
    ],
    marks: [
      ["I01", "blocked"],
      ["I01", "launched"],
    ],
    expected: {
      next: "inspect",
      reason: "increment-active",
      action: "increment",
      increments: [
        { id: "I01", state: "launched", action: "increment" },
        waitEntry("I02", ["I01"]),
      ],
    },
  },
  {
    name: "a completed takeover releases the incompatible increment",
    rows: [
      ["I01", "none", "none", "I02"],
      ["I02", "none", "none", "I01"],
    ],
    marks: [
      ["I01", "blocked"],
      ["I01", "launched"],
      ["I01", "completed"],
    ],
    expected: { ...READY, increments: [seedEntry("I02")] },
  },
  {
    name: "a blocked increment alone needs a user decision",
    rows: [
      ["I01", "none", "all", "none"],
      ["I02", "I01", "all", "none"],
    ],
    marks: [["I01", "blocked"]],
    expected: {
      next: "inspect",
      reason: "increment-blocked",
      action: "increment",
      increments: [
        {
          id: "I01",
          state: "blocked",
          action: "increment",
          reason: "needs a user decision",
        },
      ],
    },
  },
  {
    name: "a completed prerequisite readies its dependent",
    rows: [
      ["I01", "none", "all", "none"],
      ["I02", "I01", "all", "none"],
    ],
    marks: [["I01", "completed"]],
    expected: { ...READY, increments: [seedEntry("I02")] },
  },
  {
    name: "a design with every increment completed is complete",
    rows: [
      ["I01", "none", "all", "none"],
      ["I02", "I01", "all", "none"],
    ],
    marks: [
      ["I01", "completed"],
      ["I02", "completed"],
    ],
    expected: {
      next: "continue",
      reason: "final-integration-pending",
      action: "ledger append",
      increments: [],
    },
  },
];

for (const scenario of SCENARIOS) {
  test(`a design session resumes with its own action: ${scenario.name}`, async () => {
    const d = await designFixture(scenario.rows);

    try {
      for (const [id, phase, dir] of scenario.marks ?? []) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- marks append to one ledger in order
        await d.mark(id, phase, { dir: dir ?? true });
      }

      assert.deepEqual(await designResume(d), scenario.expected);
    } finally {
      d.f.cleanup();
    }
  });
}

for (const [host, suffix] of [
  ["codex", " --parent-model-effort <text>"],
  ["claude", ""],
] as const) {
  test(`a design session on ${host} lists the seed action ${suffix === "" ? "without" : "with"} the effort flag`, async () => {
    const d = await designFixture([["I01", "none", "all", "none"]]);

    try {
      patchManifest(d.f.session, { host });

      assert.deepEqual(await designResume(d), {
        ...READY,
        increments: [
          { id: "I01", state: "ready", action: `${SEED("I01")}${suffix}` },
        ],
      });
    } finally {
      d.f.cleanup();
    }
  });
}

const completedDesign = async () => {
  const d = await designFixture([["I01", "none", "all", "none"]]);
  await d.mark("I01", "completed");

  return d;
};

test("a completed design is complete once a final-integration record names the current HEAD", async () => {
  const d = await completedDesign();

  try {
    await d.integrate(DESIGN_HEAD);

    assert.deepEqual(await designResume(d), {
      next: "done",
      reason: "design-complete",
      increments: [],
    });
  } finally {
    d.f.cleanup();
  }
});

test("a final-integration record at an older HEAD leaves the completed design pending", async () => {
  const d = await completedDesign();

  try {
    await d.integrate("e".repeat(40));

    assert.deepEqual(await designResume(d), {
      next: "continue",
      reason: "final-integration-pending",
      action: "ledger append",
      increments: [],
    });

    await d.integrate(DESIGN_HEAD);
    d.atHead("f".repeat(40));

    assert.deepEqual(await designResume(d), {
      next: "continue",
      reason: "final-integration-pending",
      action: "ledger append",
      increments: [],
    });
  } finally {
    d.f.cleanup();
  }
});

test("an unreadable HEAD makes a completed design state-unreadable with the Git fault as evidence", async () => {
  const d = await completedDesign();

  try {
    d.atHead(DESIGN_HEAD, 128);
    const reply = await designResume(d);

    assert.equal(reply["next"], "inspect");
    assert.equal(reply["reason"], "state-unreadable");
    const { evidence } = reply;
    assert.ok(typeof evidence === "string");
    assert.match(evidence, /not a git repository/u);
  } finally {
    d.f.cleanup();
  }
});

test("design completion names diagnostics render only with diagnostics on", async () => {
  const d = await completedDesign();

  try {
    await d.integrate(DESIGN_HEAD);

    assert.equal(
      Object.hasOwn(await designResume(d), "action"),
      false,
      "diagnostics off names no action"
    );

    const skill = path.join(d.f.root, "diagnostics-skill");
    fs.mkdirSync(skill, { recursive: true });
    fs.writeFileSync(
      path.join(skill, "config.jsonc"),
      JSON.stringify({ diagnostics: true })
    );
    d.f.deps.skillRoot = skill;

    assert.deepEqual(await designResume(d), {
      next: "done",
      reason: "design-complete",
      action: "diagnostics render",
      increments: [],
    });
  } finally {
    d.f.cleanup();
  }
});

const gate = (reason: string, action: string) => ({
  next: "inspect",
  reason,
  action,
  increments: [],
});

test("a design session resumes through its gates before any increment", async () => {
  const rows: readonly IncrementRow[] = [["I01", "none", "all", "none"]];

  const unconfirmed = await designFixture(rows, {
    confirm: false,
    approve: false,
  });

  try {
    assert.deepEqual(
      await designResume(unconfirmed),
      gate("spec-confirm-pending", "confirm")
    );
  } finally {
    unconfirmed.f.cleanup();
  }

  const unapproved = await designFixture(rows, { approve: false });

  try {
    assert.deepEqual(
      await designResume(unapproved),
      gate("design-approval-pending", "approval")
    );
  } finally {
    unapproved.f.cleanup();
  }

  const revised = await designFixture(rows);

  try {
    const before = revised.hashes().design;
    const source = designSource(rows, "REQ-1 revised strategy");
    revised.f.artifact("work.design.md", source);
    await revised.append({
      kind: "edit",
      key: "design-revision",
      by: "orchestrator",
      data: {
        artifact: "design",
        before,
        after: artifactHash("design", source),
        class: "non-intent",
        affects: [],
        rationale: "Clarify strategy",
        diffRef: "design diff",
      },
    });

    // A recorded non-intent edit keeps the approval current.
    assert.deepEqual(await designResume(revised), {
      ...READY,
      increments: [seedEntry("I01")],
    });
  } finally {
    revised.f.cleanup();
  }

  const intent = await designFixture(rows);

  try {
    const before = intent.hashes().spec;
    intent.f.artifact("mission.spec.md", "mission changed");
    await intent.append({
      kind: "edit",
      key: "spec-revision",
      by: "orchestrator",
      data: {
        artifact: "spec",
        before,
        after: artifactHash("spec", "mission changed"),
        class: "intent",
        affects: [],
        rationale: "New requirement",
        diffRef: "spec diff",
      },
    });

    // An intent spec edit withdraws the confirmation first and the approval after a new confirmation.
    assert.deepEqual(
      await designResume(intent),
      gate("spec-confirm-pending", "confirm")
    );
    await intent.user("confirm");
    assert.deepEqual(
      await designResume(intent),
      gate("design-approval-pending", "approval")
    );
    await intent.user("approval");
    assert.deepEqual(await designResume(intent), {
      ...READY,
      increments: [seedEntry("I01")],
    });
  } finally {
    intent.f.cleanup();
  }
});

test("a design session at medium skips approval only for a zero plan-review targets entry at medium", async () => {
  const rows: readonly IncrementRow[] = [["I01", "none", "all", "none"]];

  for (const [targets, approval] of [
    [{ medium: 0 }, false],
    [{ low: 0 }, true],
    [{ medium: 1 }, true],
  ] as const) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- one fixture per config
    const d = await designFixture(rows, { approve: false });

    try {
      writePhasesConfig(d.f, {
        "plan-review": { targets, rounds: { medium: 1 } },
      });

      // oxlint-disable-next-line eslint/no-await-in-loop -- one fixture per config
      const resumed = await designResume(d);

      if (approval) {
        assert.deepEqual(
          resumed,
          gate("design-approval-pending", "approval"),
          JSON.stringify(targets)
        );
      } else {
        assert.deepEqual(
          resumed,
          { ...READY, increments: [seedEntry("I01")] },
          JSON.stringify(targets)
        );
      }
    } finally {
      d.f.cleanup();
    }
  }
});

// SECTION: design review resume

const DESIGN_ROWS: readonly IncrementRow[] = [["I01", "none", "all", "none"]];
const DESIGN_REVIEW = "design-work.design";
const REVIEW_ROOT = `.state/reviews/${DESIGN_REVIEW}`;
const OLD_TARGET = "sha256:old";

const REVIEW_STEPS = {
  "state-unreadable": ["inspect", "status show"],
  "gate-blocked": ["inspect", "status show"],
  "target-moved": ["review", "review run"],
  "native-pending": ["inspect", "review run"],
  "round-pending": ["review", "review run"],
  "findings-pending": ["adjudicate", "adjudicate"],
  "review-required": ["review", "review run"],
  "design-approval-pending": ["inspect", "approval"],
} as const;

const reviewStep = (
  reason: keyof typeof REVIEW_STEPS,
  fields: JsonObject = {}
) => {
  const [next, action] = REVIEW_STEPS[reason];

  return { next, reason, action, increments: [], ...fields };
};

const mustFinding = (fields: JsonObject = {}) => ({
  id: "R1-F001",
  severity: "MUST",
  category: "correctness",
  locus: "§ Work",
  defect: "Defect",
  proposedFix: "Fix",
  sources: ["claude[0]"],
  scope: "in",
  ...fields,
});

interface RoundSeed {
  review: string;
  artifact: string;
  target: string | null | undefined;
  specHash?: string | null | undefined;
  findings?: JsonObject[] | undefined;
  /** Drops the spec entry that every applicable round records. */
  noSpec?: boolean | undefined;
}

/** Saves round `number` of `review`; `findings` marks it finished. */
const seedRound = (
  f: ReturnType<typeof sessionFixture>,
  number: number,
  { review, artifact, target, specHash, findings, noSpec }: RoundSeed
) => {
  const dir = path.join(
    f.session,
    ".state",
    "reviews",
    review,
    `round-${number}`
  );

  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, "round.json"),
    JSON.stringify({
      round: number,
      generation: 1,
      mode: "full",
      cap: 3,
      startSeq: 0,
      rulingSnapshot: "[]",
      target,
      roster: [
        {
          slot: "claude[0]",
          platform: "claude",
          index: 0,
          native: true,
          reserve: false,
        },
      ],
      ...(noSpec !== true && {
        spec: {
          path: fs.realpathSync.native(path.join(f.root, "mission.spec.md")),
          hash: specHash,
        },
      }),
      artifactPath: fs.realpathSync.native(path.join(f.root, artifact)),
    })
  );

  if (findings !== undefined) {
    fs.writeFileSync(
      path.join(dir, "findings.json"),
      JSON.stringify({ review, round: number, findings, failed: [] })
    );
  }

  return dir;
};

/** Saves round `number` of the design review; `findings` marks it finished. */
const seedDesignRound = (
  d: DesignFixture,
  number: number,
  {
    target = d.hashes().design,
    findings,
    noSpec,
  }: {
    target?: string | null | undefined;
    findings?: JsonObject[];
    noSpec?: boolean;
  } = {}
) =>
  seedRound(d.f, number, {
    review: DESIGN_REVIEW,
    artifact: "work.design.md",
    target,
    specHash: d.hashes().spec,
    findings,
    noSpec,
  });

const ruleFinding = async (
  d: DesignFixture,
  ruling: "accepted" | "rejected"
) => {
  await d.append({
    kind: "ruling",
    key: `ruling:${ruling}`,
    by: "orchestrator",
    data: {
      subject: `review:${DESIGN_REVIEW}:R1-F001`,
      ruling,
      rationale: "Reason",
      ...(ruling === "accepted" && { fix: "proposed" }),
    },
  });
};

const openEscalation = async (d: DesignFixture, id: string) => {
  await d.append({
    kind: "escalation",
    key: `escalation:${id}`,
    by: "tool",
    data: { id, state: "open", summary: "Needs the user" },
  });
};

const rejectMustFinding = async (d: DesignFixture) => {
  seedDesignRound(d, 1, { findings: [mustFinding()] });
  await ruleFinding(d, "rejected");
};

const ROUND_FILE = `${REVIEW_ROOT}/round-1/round.json`;

/** Opens the native slot of a saved round, so the round awaits its reply. */
const openNativeSlot = (dir: string) => {
  const slot = path.join(dir, "gen-1", "slots", "claude[0].json");
  const reply = path.join(dir, "gen-1", "replies", "claude[0].abcdef.md");

  fs.mkdirSync(path.dirname(slot), { recursive: true });
  fs.mkdirSync(path.dirname(reply), { recursive: true });
  fs.writeFileSync(
    slot,
    JSON.stringify({
      slot: "claude[0]",
      state: "native",
      platform: "claude",
      attempt: "claude[0]#abcdef",
      replyPath: reply,
    })
  );
};

const DESIGN_REVIEW_CASES: readonly {
  name: string;
  seed: (d: DesignFixture) => Promise<void> | void;
  expected: JsonObject;
}[] = [
  {
    name: "a rejection state that cannot be read, beside an earlier round, is state-unreadable",
    seed: async (d) => {
      seedDesignRound(d, 1, {
        findings: [{ id: "R1-F001", severity: "MUST" }],
      });
      seedDesignRound(d, 2, { findings: [] });
      await ruleFinding(d, "rejected");
    },
    expected: reviewStep("state-unreadable", {
      evidence: `Cannot establish rejection confirmation for ${DESIGN_REVIEW}/round-1`,
    }),
  },
  {
    name: "an escalated rejection is a blocked gate",
    seed: async (d) => {
      await rejectMustFinding(d);
      await openEscalation(d, `rejection:${DESIGN_REVIEW}:R1-F001`);
    },
    expected: reviewStep("gate-blocked", { evidence: "escalated-rejection" }),
  },
  {
    name: "an open ceiling escalation is a blocked gate",
    seed: async (d) => {
      seedDesignRound(d, 1, { findings: [] });
      await openEscalation(d, `ceiling:${DESIGN_REVIEW}:5`);
    },
    expected: reviewStep("gate-blocked", { evidence: "escalation-open" }),
  },
  {
    name: "an unfinished round of an older design is target-moved",
    seed: (d) => {
      seedDesignRound(d, 1, { target: OLD_TARGET });
    },
    expected: reviewStep("target-moved", { round: ROUND_FILE }),
  },
  {
    name: "an unfinished round with an open native slot is native-pending",
    seed: (d) => {
      openNativeSlot(seedDesignRound(d, 1));
    },
    expected: reviewStep("native-pending", {
      round: ROUND_FILE,
      evidence: `${REVIEW_ROOT}/round-1/gen-1/slots/claude[0].json`,
    }),
  },
  {
    name: "an unfinished round without a native slot is round-pending",
    seed: (d) => {
      seedDesignRound(d, 1);
    },
    expected: reviewStep("round-pending", { round: ROUND_FILE }),
  },
  {
    name: "an unruled finding of an earlier round is findings-pending",
    seed: (d) => {
      seedDesignRound(d, 1, { findings: [mustFinding()] });
      seedDesignRound(d, 2, { findings: [] });
    },
    expected: reviewStep("findings-pending", {
      evidence: `${REVIEW_ROOT}/round-1/findings.json`,
    }),
  },
  {
    name: "an accepted SHOULD finding of the unmoved round is findings-pending once its fix review is noted",
    seed: async (d) => {
      seedDesignRound(d, 1, {
        findings: [mustFinding({ severity: "SHOULD" })],
      });
      await ruleFinding(d, "accepted");
      await noteLite(d.f, DESIGN_REVIEW, "work.design.md");
    },
    expected: reviewStep("findings-pending", {
      evidence: `${REVIEW_ROOT}/round-1/findings.json`,
    }),
  },
  {
    name: "a rejected MUST that awaits confirmation is review-required",
    seed: rejectMustFinding,
    expected: reviewStep("review-required"),
  },
  {
    name: "a settled round of an older design with no recorded edit is target-moved",
    seed: (d) => {
      seedDesignRound(d, 1, { target: OLD_TARGET, findings: [] });
    },
    expected: reviewStep("target-moved", { round: ROUND_FILE }),
  },
  {
    name: "a round without a spec path is skipped, so design-approval-pending stays",
    seed: (d) => {
      seedDesignRound(d, 1, { findings: [], noSpec: true });
    },
    expected: reviewStep("design-approval-pending"),
  },
  {
    name: "a settled round at the current design keeps design-approval-pending",
    seed: async (d) => {
      seedDesignRound(d, 1, {
        findings: [mustFinding({ severity: "SHOULD" })],
      });
      await ruleFinding(d, "rejected");
    },
    expected: reviewStep("design-approval-pending"),
  },
  {
    name: "a recorded non-intent edit after a settled round keeps design-approval-pending",
    seed: async (d) => {
      seedDesignRound(d, 1, { findings: [] });

      const before = d.hashes().design;
      const source = designSource(DESIGN_ROWS, "REQ-1 revised strategy");

      d.f.artifact("work.design.md", source);
      await d.append({
        kind: "edit",
        key: "design-revision",
        by: "orchestrator",
        data: {
          artifact: "design",
          before,
          after: artifactHash("design", source),
          class: "non-intent",
          affects: [],
          rationale: "Clarify strategy",
          diffRef: "design diff",
        },
      });
    },
    expected: reviewStep("design-approval-pending"),
  },
];

for (const { name, seed, expected } of DESIGN_REVIEW_CASES) {
  test(`an unapproved design resumes at its open review step: ${name}`, async () => {
    const d = await designFixture(DESIGN_ROWS, { approve: false });

    try {
      await seed(d);
      assert.deepEqual(await designResume(d), expected);
    } finally {
      d.f.cleanup();
    }
  });
}

test("a malformed design review round is state-unreadable with its file as evidence", async () => {
  const d = await designFixture(DESIGN_ROWS, { approve: false });

  try {
    const dir = seedDesignRound(d, 1);

    fs.writeFileSync(path.join(dir, "round.json"), "{");

    const view = await designResume(d);

    assert.equal(view["reason"], "state-unreadable");
    assert.match(textValue(view["evidence"]), /Malformed review JSON/u);
  } finally {
    d.f.cleanup();
  }
});

test("an approved design ignores an open review round of an older design", async () => {
  const d = await designFixture(DESIGN_ROWS);

  try {
    seedDesignRound(d, 1, { target: OLD_TARGET });

    assert.deepEqual(await designResume(d), {
      ...READY,
      increments: [seedEntry("I01")],
    });
  } finally {
    d.f.cleanup();
  }
});

test("an increment session bound to a design without a plan still routes to plan-pending", async () => {
  const d = await designFixture([["I01", "none", "all", "none"]]);

  try {
    const manifest = { ...readManifest(d.f.session), increment: "I01" };

    writeDb(d.f.session, (tx) => {
      writeManifestBody(tx, manifest);
    });

    assert.deepEqual(await designResume(d), {
      next: "continue",
      reason: "plan-pending",
      action: "plan",
    });
  } finally {
    d.f.cleanup();
  }
});

test("a legacy Priority graph header resumes as state-unreadable with the graph-header defect as evidence", async () => {
  const d = await designFixture([["I01", "none", "all", "none"]]);

  try {
    const legacy = designSource([["I01", "none", "all", "none"]])
      .replace("| ID | Summary |", "| ID | Priority | Summary |")
      .replace("| --- | --- |", "| --- | --- | --- |")
      .replace("| I01 | Step I01 |", "| I01 | 1 | Step I01 |");

    d.f.artifact("work.design.md", legacy);

    const view = await designResume(d);

    assert.equal(view["reason"], "state-unreadable");
    assert.equal(view["action"], "status show");
    assert.match(
      textValue(view["evidence"]),
      /graph-header: .*Priority column/u
    );
  } finally {
    d.f.cleanup();
  }
});

// SECTION: fix-review-lite routing

const LITE_ROUTE = {
  next: "continue",
  reason: "fix-review-lite-pending",
  action: "brief fix-review-lite",
};

/** A completed review round of `artifact` that holds one finding, and a ruling that accepts it. */
const seedLiteRound = async (
  f: ReturnType<typeof sessionFixture>,
  review: string,
  artifact: string,
  { accepted = true, spec = true, severity = "SHOULD" } = {}
) => {
  const dir = path.join(f.session, ".state", "reviews", review, "round-1");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, "round.json"),
    JSON.stringify({
      round: 1,
      generation: 1,
      mode: "full",
      cap: 1,
      roster: [],
      artifactPath: fs.realpathSync.native(path.join(f.root, artifact)),
      ...(spec && {
        spec: {
          path: fs.realpathSync.native(path.join(f.root, "mission.spec.md")),
          hash: artifactHash("spec", "mission"),
        },
      }),
    })
  );
  fs.writeFileSync(
    path.join(dir, "findings.json"),
    JSON.stringify({
      findings: [
        {
          id: "R1-F001",
          severity,
          locus: "§ Work",
          defect: "Defect",
          proposedFix: "Fix",
        },
      ],
    })
  );

  if (accepted) {
    await appendRecords(
      f.session,
      {
        kind: "ruling",
        key: "ruling:R1-F001",
        by: "orchestrator",
        data: {
          subject: `review:${review}:R1-F001`,
          ruling: "accepted",
          fix: "proposed",
          rationale: "Fix it",
        },
      },
      f.deps
    );
  }
};

/** A reviewed lite note that names the current governed hash of `artifact`, so it clears the owed round. */
const noteLite = async (
  f: ReturnType<typeof sessionFixture>,
  review: string,
  artifact: string
) => {
  const kind = review.startsWith("design-") ? "design" : "plan";

  const hash = artifactHash(
    kind,
    fs.readFileSync(path.join(f.root, artifact), "utf-8")
  );

  await appendRecords(
    f.session,
    {
      kind: "note",
      key: `fix-review-lite:${review}:1:1`,
      by: "orchestrator",
      data: {
        text: `mode=reviewed; hash=${hash}; kind ${kind}; raised 1; confirmed 1; unhandled mechanism 0/0; rejected none`,
      },
    },
    f.deps
  );
};

const bindPlan = async (f: ReturnType<typeof sessionFixture>) => {
  f.artifact("mission.spec.md", "mission");
  f.artifact("work.plan.md", PLAN);
  await appendRecords(
    f.session,
    {
      kind: "bind",
      key: "bind",
      by: "tool",
      data: { spec: "mission.spec.md", plan: "work.plan.md" },
    },
    f.deps
  );
};

test("an owed plan round routes fix-review-lite-pending ahead of approval and baseline, and its note restores them", async () => {
  const f = sessionFixture({ memory: true });

  try {
    await bindPlan(f);
    await seedLiteRound(f, "plan-work.plan", "work.plan.md");

    const owed = {
      ...LITE_ROUTE,
      owedLite: { review: "plan-work.plan", round: 1 },
    };

    assert.deepEqual(await resumeCompact(f), owed);

    const hashes = currentHashes(f.root, latest(foldLedger(f.session), "bind"));

    for (const [kind, data] of [
      ["confirm", { spec: hashes.spec }],
      ["approval", hashes],
    ] as const) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- records append to one ledger in order
      await appendRecords(
        f.session,
        { kind, key: kind, by: "user", quote: kind, data },
        f.deps
      );
    }

    // An approved plan with an owed round still routes to the check, ahead of the baseline.
    assert.deepEqual(await resumeCompact(f), owed);

    await noteLite(f, "plan-work.plan", "work.plan.md");
    assert.deepEqual(await resumeCompact(f), {
      next: "continue",
      reason: "baseline-pending",
      action: "check run",
    });
  } finally {
    f.cleanup();
  }
});

test("a plan round the brief cannot render routes approval-pending and the status warnings name it", async () => {
  const f = sessionFixture({ memory: true });

  try {
    await bindPlan(f);
    await seedLiteRound(f, "plan-work.plan", "work.plan.md", { spec: false });

    assert.deepEqual(await resumeCompact(f), {
      next: "inspect",
      reason: "approval-pending",
      action: "approval",
    });

    f.lines.length = 0;
    assert.equal(
      await main(["status", "show", "--session", f.session], f.deps),
      0
    );

    const report = readJson(
      defined(f.output().path),
      withFields({ owedLite: optional(jsonObject), warnings: listOf(text) })
    );

    assert.equal(report.owedLite, undefined);
    assert.equal(report.warnings.length, 1);
    assert.match(
      defined(report.warnings[0]),
      /round 1 of plan-work\.plan.*Round records no spec path and hash/u
    );
  } finally {
    f.cleanup();
  }
});

// SECTION: plan review resume

const PLAN_REVIEW = "plan-work.plan";
const PLAN_ROUND_FILE = `.state/reviews/${PLAN_REVIEW}/round-1/round.json`;

const seedPlanRound = (
  f: ReturnType<typeof sessionFixture>,
  number: number,
  {
    target = artifactHash("plan", PLAN),
    findings,
  }: { target?: string; findings?: JsonObject[] } = {}
) =>
  seedRound(f, number, {
    review: PLAN_REVIEW,
    artifact: "work.plan.md",
    target,
    specHash: artifactHash("spec", "mission"),
    findings,
  });

const PLAN_REVIEW_CASES: readonly {
  name: string;
  seed: (f: ReturnType<typeof sessionFixture>) => Promise<void> | void;
  expected: JsonObject;
}[] = [
  {
    name: "no round keeps approval-pending",
    seed: () => {},
    expected: {
      next: "inspect",
      reason: "approval-pending",
      action: "approval",
    },
  },
  {
    name: "an unfinished round is round-pending",
    seed: (f) => {
      seedPlanRound(f, 1);
    },
    expected: {
      next: "review",
      reason: "round-pending",
      action: "review run",
      round: PLAN_ROUND_FILE,
    },
  },
  {
    name: "an unfinished round with an open native slot is native-pending",
    seed: (f) => {
      openNativeSlot(seedPlanRound(f, 1));
    },
    expected: {
      next: "inspect",
      reason: "native-pending",
      action: "review run",
      round: PLAN_ROUND_FILE,
      evidence: `.state/reviews/${PLAN_REVIEW}/round-1/gen-1/slots/claude[0].json`,
    },
  },
  {
    name: "an unruled finding of an earlier round is findings-pending",
    seed: (f) => {
      seedPlanRound(f, 1, { findings: [mustFinding()] });
      seedPlanRound(f, 2, { findings: [] });
    },
    expected: {
      next: "adjudicate",
      reason: "findings-pending",
      action: "adjudicate",
      evidence: `.state/reviews/${PLAN_REVIEW}/round-1/findings.json`,
    },
  },
  {
    name: "an unfinished round of an older plan is target-moved",
    seed: (f) => {
      seedPlanRound(f, 1, { target: OLD_TARGET });
    },
    expected: {
      next: "review",
      reason: "target-moved",
      action: "review run",
      round: PLAN_ROUND_FILE,
    },
  },
  {
    name: "a rejected MUST that awaits confirmation is review-required",
    seed: async (f) => {
      seedPlanRound(f, 1, { findings: [mustFinding()] });
      await appendRecords(
        f.session,
        {
          kind: "ruling",
          key: "ruling:rejected",
          by: "orchestrator",
          data: {
            subject: `review:${PLAN_REVIEW}:R1-F001`,
            ruling: "rejected",
            rationale: "Reason",
          },
        },
        f.deps
      );
    },
    expected: {
      next: "review",
      reason: "review-required",
      action: "review run",
    },
  },
  {
    name: "a finished review keeps approval-pending",
    seed: (f) => {
      seedPlanRound(f, 1, { findings: [] });
    },
    expected: {
      next: "inspect",
      reason: "approval-pending",
      action: "approval",
    },
  },
  {
    name: "a round without a spec path is skipped, so approval-pending stays",
    seed: (f) => {
      seedRound(f, 1, {
        review: PLAN_REVIEW,
        artifact: "work.plan.md",
        target: artifactHash("plan", PLAN),
        findings: [],
        noSpec: true,
      });
    },
    expected: {
      next: "inspect",
      reason: "approval-pending",
      action: "approval",
    },
  },
];

for (const { name, seed, expected } of PLAN_REVIEW_CASES) {
  test(`an unapproved plan resumes at its open review step: ${name}`, async () => {
    const f = sessionFixture({ memory: true });

    try {
      await bindPlan(f);
      await seed(f);
      assert.deepEqual(await resumeCompact(f), expected);
    } finally {
      f.cleanup();
    }
  });
}

test("status show reports the owed lite round", async () => {
  const f = sessionFixture({ memory: true });

  try {
    await bindPlan(f);
    await seedLiteRound(f, "plan-work.plan", "work.plan.md");

    const run = async () => {
      f.lines.length = 0;
      assert.equal(
        await main(["status", "show", "--session", f.session], f.deps),
        0
      );

      return readJson(
        defined(f.output().path),
        withFields({
          owedLite: optional(jsonObject),
          warnings: optional(listOf(text)),
        })
      );
    };

    const report = await run();
    assert.deepEqual(report.owedLite, {
      kind: "plan",
      review: "plan-work.plan",
      round: 1,
    });
    assert.equal(report.warnings, undefined);

    await noteLite(f, "plan-work.plan", "work.plan.md");

    const noted = await run();
    assert.equal(noted.owedLite, undefined);
  } finally {
    f.cleanup();
  }
});

test("status show warns spec-status-pending only while the confirmed spec lacks its stamped quote", async () => {
  const f = sessionFixture({ memory: true });

  try {
    const quote = "I confirm the spec";
    const draft = "# Spec\n\n> **Status:** draft\n\n## Requirements\n";
    const file = f.artifact("work.spec.md", draft);
    f.artifact("work.plan.md", PLAN);

    await appendRecords(
      f.session,
      {
        kind: "bind",
        key: "bind",
        by: "tool",
        data: { spec: "work.spec.md", plan: "work.plan.md" },
      },
      f.deps
    );

    const warnings = async () => {
      f.lines.length = 0;
      assert.equal(
        await main(["status", "show", "--session", f.session], f.deps),
        0
      );

      return readJson(
        defined(f.output().path),
        withFields({ warnings: optional(listOf(text)) })
      ).warnings;
    };

    // No confirm record: nothing to reconcile.
    assert.equal(await warnings(), undefined);

    await appendRecords(
      f.session,
      {
        kind: "confirm",
        key: "confirm",
        by: "user",
        quote,
        data: { spec: artifactHash("spec", draft) },
      },
      f.deps
    );

    assert.deepEqual(await warnings(), [
      `spec-status-pending: work.spec.md Status line lacks the confirmed quote; rerun lint run work.spec.md --confirm "${quote}"`,
    ]);

    fs.writeFileSync(
      file,
      draft.replace("draft", `approved by user — "${quote}" (2026-12-15)`)
    );
    assert.equal(await warnings(), undefined);

    // A spec with no Status line lacks the quote too, and its hash equals the confirmed one (the Status line is outside the hash).
    fs.writeFileSync(file, draft.replace("> **Status:** draft\n", ""));
    assert.deepEqual(await warnings(), [
      `spec-status-pending: work.spec.md Status line lacks the confirmed quote; rerun lint run work.spec.md --confirm "${quote}"`,
    ]);

    // A spec edited past the confirmed hash is the approval chain's concern, not a lost stamp.
    fs.writeFileSync(file, `${draft}- More.\n`);
    assert.equal(await warnings(), undefined);
  } finally {
    f.cleanup();
  }
});

test("an owed design round routes after spec confirmation and ahead of design approval", async () => {
  const rows: readonly IncrementRow[] = [["I01", "none", "all", "none"]];

  const owed = {
    ...LITE_ROUTE,
    owedLite: { review: "design-work.design", round: 1 },
  };

  const unconfirmed = await designFixture(rows, {
    confirm: false,
    approve: false,
  });

  try {
    await seedLiteRound(unconfirmed.f, "design-work.design", "work.design.md");
    assert.deepEqual(
      await designResume(unconfirmed),
      gate("spec-confirm-pending", "confirm")
    );
  } finally {
    unconfirmed.f.cleanup();
  }

  const unapproved = await designFixture(rows, { approve: false });

  try {
    await seedLiteRound(unapproved.f, "design-work.design", "work.design.md");
    assert.deepEqual(await designResume(unapproved), owed);
    await noteLite(unapproved.f, "design-work.design", "work.design.md");
    assert.deepEqual(
      await designResume(unapproved),
      gate("design-approval-pending", "approval")
    );
  } finally {
    unapproved.f.cleanup();
  }

  const approved = await designFixture(rows);

  try {
    await seedLiteRound(approved.f, "design-work.design", "work.design.md");
    assert.deepEqual(await designResume(approved), owed);
  } finally {
    approved.f.cleanup();
  }
});

const REVIEW_ROUTE = {
  next: "review",
  reason: "review-required",
  action: "review run",
};

test("an accepted MUST plan batch that round 2 re-reviews routes review-required ahead of approval and reports no owed lite round", async () => {
  const f = sessionFixture({ memory: true });

  try {
    await bindPlan(f);
    await seedLiteRound(f, "plan-work.plan", "work.plan.md", {
      severity: "MUST",
    });
    assert.deepEqual(await resumeCompact(f), REVIEW_ROUTE);

    // The round never owed a lite review, so the status report names none.
    f.lines.length = 0;
    assert.equal(
      await main(["status", "show", "--session", f.session], f.deps),
      0
    );
    assert.equal(
      readJson(
        defined(f.output().path),
        withFields({ owedLite: optional(jsonObject) })
      ).owedLite,
      undefined
    );
  } finally {
    f.cleanup();
  }
});

test("an accepted MUST design batch routes review-required after the spec and design gates that hold it", async () => {
  const rows: readonly IncrementRow[] = [["I01", "none", "all", "none"]];
  const must = { severity: "MUST" } as const;

  const unconfirmed = await designFixture(rows, {
    confirm: false,
    approve: false,
  });

  try {
    await seedLiteRound(
      unconfirmed.f,
      "design-work.design",
      "work.design.md",
      must
    );
    assert.deepEqual(
      await designResume(unconfirmed),
      gate("spec-confirm-pending", "confirm")
    );
  } finally {
    unconfirmed.f.cleanup();
  }

  const unreadable = await designFixture(rows);

  try {
    unreadable.f.artifact(
      "work.design.md",
      designSource(rows)
        .replace("| ID | Summary |", "| ID | Priority | Summary |")
        .replace("| --- | --- |", "| --- | --- | --- |")
        .replace("| I01 | Step I01 |", "| I01 | 1 | Step I01 |")
    );
    await seedLiteRound(
      unreadable.f,
      "design-work.design",
      "work.design.md",
      must
    );
    const view = await designResume(unreadable);

    assert.equal(view["reason"], "state-unreadable");
  } finally {
    unreadable.f.cleanup();
  }

  const unapproved = await designFixture(rows, { approve: false });

  try {
    await seedLiteRound(
      unapproved.f,
      "design-work.design",
      "work.design.md",
      must
    );
    assert.deepEqual(await designResume(unapproved), REVIEW_ROUTE);
  } finally {
    unapproved.f.cleanup();
  }

  const approved = await designFixture(rows);

  try {
    await seedLiteRound(
      approved.f,
      "design-work.design",
      "work.design.md",
      must
    );
    assert.deepEqual(await designResume(approved), REVIEW_ROUTE);
  } finally {
    approved.f.cleanup();
  }
});

// SECTION: Open repository changes over seeded checkout reports
const OpenChangeCheck = withFields({
  review: text,
  round: numeric,
  reportSeq: numeric,
  rerunPending: optional(flag),
  repositoryChanges: optional(
    listOf(withFields({ cwd: text, paths: listOf(text) }))
  ),
  repositoryCheck: optional(withFields({ state: text })),
});

const putJson = (file: string, value: JsonObject) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value));
};

// The sorted changed paths across one open entry's repository changes.
const changedPaths = (entry: {
  repositoryChanges?: { paths: string[] }[] | undefined;
}) =>
  (entry.repositoryChanges ?? [])
    .flatMap((change) => change.paths)
    .toSorted((left, right) => left.localeCompare(right));

const reportSession = async () => {
  const f = sessionFixture({ memory: true });

  const level = async () =>
    await appendRecords(
      f.session,
      {
        kind: "level",
        by: "orchestrator",
        key: `level:${foldLedger(f.session).lastSeq}`,
        data: { level: "low" },
      },
      f.deps
    );

  // Identity 0 is the fallback for a report without asOfSeq, so seeded
  // reports start past it.
  await level();
  await level();

  const roundDir = (review: string, round = 1) =>
    path.join(f.session, ".state/reviews", review, `round-${round}`);

  const report = (
    review: string,
    file: string,
    asOfSeq: number,
    paths: string[]
  ) => {
    putJson(path.join(roundDir(review), file), {
      repositoryChanges: [{ cwd: "c", paths }],
      asOfSeq,
    });
  };

  const note = async (key: string, user = false) =>
    await appendRecords(
      f.session,
      {
        kind: "note",
        by: user ? "user" : "orchestrator",
        key,
        data: { text: key },
        ...(user && { quote: "Rerun after inspection" }),
      },
      f.deps
    );

  const open = async () => {
    f.lines.length = 0;
    assert.equal(
      await main(["status", "show", "--session", f.session], f.deps),
      0
    );

    return (
      readJson(
        defined(f.output().path),
        withFields({ openRepositoryChanges: optional(listOf(OpenChangeCheck)) })
      ).openRepositoryChanges ?? []
    );
  };

  const seq = () => foldLedger(f.session).lastSeq;

  return {
    f,
    level,
    roundDir,
    put: putJson,
    report,
    note,
    open,
    paths: changedPaths,
    seq,
  };
};

test("checkout reports gate sequences on content and order generations numerically", async () => {
  const s = await reportSession();

  try {
    const review = "demo-review";

    s.report(review, "gen-1/checkout-report.json", 1, ["old-path"]);
    s.report(review, "gen-2/checkout-report.json", 2, ["mid-path"]);
    await s.note(`repository-changes:${review}:1:1`);
    await s.note(`repository-changes:${review}:1:2`);
    assert.deepEqual(
      await s.open(),
      [],
      "the acknowledged report stays closed"
    );

    // A clean later generation must not inflate the sequence past the note.
    s.put(path.join(s.roundDir(review), "gen-10/checkout-report.json"), {
      asOfSeq: 999,
    });
    assert.deepEqual(
      await s.open(),
      [],
      "a clean generation keeps the report closed"
    );

    // A newer content report under a reused number reopens; attempts merge.
    s.report(review, "gen-10/checkout-report-2.json", 1000, ["new-path"]);
    s.report(review, "gen-10/checkout-report-10.json", 1001, ["late-path"]);

    const open = await s.open();

    assert.equal(open.length, 1, JSON.stringify(open));
    assert.deepEqual(s.paths(defined(open[0])), ["late-path", "new-path"]);
    assert.equal(defined(open[0]).reportSeq, 1001);
  } finally {
    s.f.cleanup();
  }
});

test("open repository changes list reviews by code unit and rounds by number", async () => {
  const s = await reportSession();

  try {
    for (const [review, round] of [
      ["plan-a_b", 1],
      ["plan-a-b", 10],
      ["plan-a-b", 2],
      ["plan-Work", 1],
    ] as const) {
      s.put(
        path.join(s.roundDir(review, round), "gen-1/checkout-report.json"),
        {
          repositoryChanges: [{ cwd: "c", paths: ["p"] }],
          asOfSeq: 1,
        }
      );
    }

    const open = await s.open();

    assert.deepEqual(
      open.map(({ review, round }) => [review, round]),
      [
        ["plan-Work", 1],
        ["plan-a-b", 2],
        ["plan-a-b", 10],
        ["plan-a_b", 1],
      ]
    );
  } finally {
    s.f.cleanup();
  }
});

test("two separately closed reports in one reused round stay closed", async () => {
  const s = await reportSession();

  try {
    const review = "demo-report-close2";
    const seqA = s.seq();

    s.report(review, "gen-1/checkout-report.json", seqA, ["a-path"]);

    let open = await s.open();

    assert.equal(open.length, 1, JSON.stringify(open));
    assert.equal(defined(open[0]).reportSeq, seqA);
    await s.note(`repository-changes:${review}:1:${seqA}`);
    assert.deepEqual(await s.open(), [], "the first per-report close holds");

    const seqB = s.seq();

    s.report(review, "gen-2/checkout-report.json", seqB, ["b-path"]);
    open = await s.open();
    assert.equal(open.length, 1, JSON.stringify(open));
    assert.deepEqual(s.paths(defined(open[0])), ["b-path"]);
    await s.note(`repository-changes:${review}:1:${seqB}`);
    assert.deepEqual(
      await s.open(),
      [],
      "the second per-report close holds while the first stays closed"
    );
  } finally {
    s.f.cleanup();
  }
});

test("later changed paths merge with the finalized findings report", async () => {
  const s = await reportSession();

  try {
    const review = "demo-merge-paths";
    const seqA = s.seq();

    s.report(review, "gen-1/checkout-report.json", seqA, ["a-path"]);
    s.put(path.join(s.roundDir(review), "findings.json"), {
      review,
      round: 1,
      cap: 1,
      level: "low",
      findings: [],
      clusters: [],
      failed: [],
      repositoryChanges: [{ cwd: "c", paths: ["b-path"] }],
      asOfSeq: seqA + 1,
    });

    const open = await s.open();

    assert.equal(open.length, 1, JSON.stringify(open));
    assert.deepEqual(s.paths(defined(open[0])), ["a-path", "b-path"]);
  } finally {
    s.f.cleanup();
  }
});

// A finalized clean round-1 findings report as of asOfSeq.
const findingsOf = (review: string, asOfSeq: number) => ({
  review,
  round: 1,
  cap: 1,
  level: "low",
  findings: [],
  clusters: [],
  failed: [],
  asOfSeq,
});

test("later unavailable checks merge with earlier changed paths", async () => {
  const s = await reportSession();

  try {
    const entry = async (review: string) => {
      const rows = await s.open();

      return defined(
        rows.find((row) => row.review === review),
        `open ${review}`
      );
    };

    // A finalized unavailable check keeps the earlier attempt paths.
    const first = "demo-merge-check";
    const seqA = s.seq();

    s.report(first, "gen-1/checkout-report.json", seqA, ["a-path"]);
    s.put(path.join(s.roundDir(first), "findings.json"), {
      ...findingsOf(first, seqA + 1),
      repositoryCheck: { state: "unavailable", reason: "compare failed" },
    });

    const firstOpen = await entry(first);

    assert.deepEqual(s.paths(firstOpen), ["a-path"]);
    assert.equal(firstOpen.repositoryCheck?.state, "unavailable");

    // An earlier unavailable attempt survives a later finalized path report.
    const second = "demo-merge-check2";
    const seqC = s.seq();

    s.put(path.join(s.roundDir(second), "gen-1/checkout-report.json"), {
      repositoryCheck: { state: "unavailable", reason: "capture failed" },
      asOfSeq: seqC,
    });
    s.put(path.join(s.roundDir(second), "findings.json"), {
      ...findingsOf(second, seqC + 1),
      repositoryChanges: [{ cwd: "c", paths: ["b-path"] }],
    });

    const secondOpen = await entry(second);

    assert.deepEqual(s.paths(secondOpen), ["b-path"]);
    assert.equal(secondOpen.repositoryCheck?.state, "unavailable");
  } finally {
    s.f.cleanup();
  }
});

test("two failed generations with different paths both stay open", async () => {
  const s = await reportSession();

  try {
    const review = "demo-merge-gens";
    const seq = s.seq();

    s.report(review, "gen-1/checkout-report.json", seq, ["a-path"]);
    s.report(review, "gen-2/checkout-report.json", seq + 1, ["b-path"]);

    const open = await s.open();

    assert.equal(open.length, 1, JSON.stringify(open));
    assert.deepEqual(s.paths(defined(open[0])), ["a-path", "b-path"]);
  } finally {
    s.f.cleanup();
  }
});

// Two reports in round 1, then a finalized round 2 in `mode`.
const siblings = async (
  review: string,
  rerunFor: "A" | "B",
  mode: "full" | "rereview"
) => {
  const s = await reportSession();
  const roster = [{ slot: "claude[0]", provider: "claude", index: 0 }];

  s.put(path.join(s.roundDir(review), "round.json"), {
    round: 1,
    cap: 1,
    startSeq: s.seq(),
    generation: 1,
    roster,
    mode: "full",
    scope: "Full review",
  });

  const seqA = s.seq();

  s.report(review, "gen-1/checkout-report.json", seqA, ["a-path"]);
  await s.level();

  const seqB = s.seq();

  s.report(review, "gen-2/checkout-report.json", seqB, ["b-path"]);
  assert.ok(seqB > seqA, "the two reports carry distinct identities");
  await s.note(
    `repository-rerun:${review}:1:${rerunFor === "A" ? seqA : seqB}`,
    true
  );
  s.put(path.join(s.roundDir(review, 2), "round.json"), {
    round: 2,
    cap: 1,
    startSeq: s.seq(),
    generation: 1,
    roster,
    mode,
  });
  s.put(path.join(s.roundDir(review, 2), "findings.json"), {
    review,
    round: 2,
    findings: [],
    clusters: [],
    failed: [],
  });

  const roundOne = async () => {
    const rows = await s.open();

    return rows.filter((entry) => entry.review === review && entry.round === 1);
  };

  return { s, seqA, seqB, roundOne };
};

test("sibling reports stay open with correct rerun bindings", async () => {
  // A rerun for the earlier report, then round 2 as a re-review.
  {
    const review = "demo-sibling-close";

    const { s, seqA, seqB, roundOne } = await siblings(review, "A", "rereview");

    try {
      await s.note(`repository-changes:${review}:1:${seqB}`);

      const [open] = await roundOne();

      assert.equal(defined(open).reportSeq, seqA, "binds the remaining report");
      assert.equal(
        defined(open).rerunPending,
        undefined,
        "a finalized round 2 leaves no rerun binding"
      );
      await s.note(`repository-changes:${review}:1:${seqA}`);
      assert.deepEqual(
        await roundOne(),
        [],
        "a changes note closes the remaining report"
      );
    } finally {
      s.f.cleanup();
    }
  }

  // A rerun for the later report finalizes round 2 at whole-target scope.
  {
    const review = "demo-sibling-final-window";

    const { s, seqA, roundOne } = await siblings(review, "B", "full");

    try {
      const [open] = await roundOne();

      assert.equal(defined(open).reportSeq, seqA, "binds the earlier report");
      assert.equal(
        defined(open).rerunPending,
        undefined,
        "the remaining sibling carries no rerun binding"
      );

      // A rerun decision recorded after round 2 finalized cannot execute.
      await s.note(`repository-rerun:${review}:1:${seqA}`, true);

      const [late] = await roundOne();

      assert.equal(
        defined(late).rerunPending,
        undefined,
        "a late rerun note offers only the changes-note close"
      );
      await s.note(`repository-changes:${review}:1:${seqA}`);
      assert.deepEqual(
        await roundOne(),
        [],
        "a changes note closes the remaining report"
      );
    } finally {
      s.f.cleanup();
    }
  }
});
