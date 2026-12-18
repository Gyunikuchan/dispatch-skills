import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { SESSION_DB } from "../../../skills/dispatch/scripts/lib/session-db.ts";
import { initSession } from "../../../skills/dispatch/scripts/lib/session.ts";
import { artifactHash } from "../../../skills/dispatch/scripts/toolkit/artifacts.ts";
import { main } from "../../../skills/dispatch/scripts/toolkit/cli.ts";
import { loadRejections } from "../../../skills/dispatch/scripts/toolkit/confirmations.ts";
import {
  appendRecords,
  currentHashes,
  foldLedger,
  gate,
} from "../../../skills/dispatch/scripts/toolkit/ledger.ts";
import { lintArtifact } from "../../../skills/dispatch/scripts/toolkit/lint.ts";
import { latest } from "../../../skills/dispatch/scripts/toolkit/records.ts";
import type { RejectionRequest } from "../../../skills/dispatch/scripts/toolkit/review-state.ts";
import { seedIncrement } from "../../../skills/dispatch/scripts/toolkit/session-commands.ts";
import { defined, narrow, refusal } from "../../helpers/guards.ts";
import type { JsonObject } from "../../helpers/guards.ts";
import { designSource } from "../../helpers/review-fixture.ts";
import {
  confirmRejection,
  corruptRejectionRound,
  escalateRejection,
  REJECTED_FINDING,
  REJECTED_REVIEW,
  rejectMust,
} from "./helpers/rejection.ts";
import { sessionFixture } from "./helpers/session.ts";

test("design-stage bindings retain revisions and block plan-dependent effects until a complete rebind", async () => {
  const f = sessionFixture({ memory: true });

  try {
    const skill = path.join(f.root, "skill");
    fs.mkdirSync(skill);
    fs.writeFileSync(
      path.join(skill, "config.jsonc"),
      JSON.stringify({
        diagnostics: false,
        reasoning: { codex: { targets: [{ low: { model: "fake" } }] } },
        phases: {
          "plan-review": { targets: { low: 0 }, rounds: { low: 1 } },
          "code-review": { targets: { low: 1 }, rounds: { low: 1 } },
        },
      })
    );
    f.deps.skillRoot = skill;
    f.deps.configRoot = skill;

    let effects = 0;
    let key = 0;

    f.deps.run = async () => {
      await Promise.resolve();
      effects += 1;

      throw new Error("Design-only work must not run Git");
    };

    f.deps.delegate = async () => {
      await Promise.resolve();
      effects += 1;

      throw new Error("No delegate without a usable review target");
    };

    const add = async (
      kind: string,
      data: JsonObject,
      extra: JsonObject = {}
    ) =>
      await appendRecords(
        f.session,
        {
          kind,
          data,
          by: "orchestrator",
          key: `design-${(key += 1) - 1}`,
          ...extra,
        },
        f.deps
      );

    f.artifact("mission.spec.md", "# Mission\n");
    const design = f.artifact("strategy.design.md", "# Strategy\n");
    await add("bind", {
      spec: "mission.spec.md",
      design: "strategy.design.md",
    });
    await add("level", { level: "low" });

    const hashes = () =>
      currentHashes(f.root, latest(foldLedger(f.session), "bind"));

    await add(
      "confirm",
      { spec: hashes().spec },
      { by: "user", quote: "Approved the mission" }
    );
    const before = hashes().design;
    fs.appendFileSync(
      design,
      "\n## Approach\nPreserve independent increments.\n"
    );

    const edit = {
      kind: "edit",
      key: "design-revision",
      by: "orchestrator",
      data: {
        artifact: "design",
        before,
        after: hashes().design,
        class: "non-intent",
        affects: [],
        rationale: "Clarify strategy",
        diffRef: "design diff",
      },
    };

    const saved = await appendRecords(f.session, edit, f.deps);
    assert.deepEqual(await appendRecords(f.session, edit, f.deps), {
      ...saved,
      deduped: true,
    });
    assert.equal(hashes().plan, undefined);
    await assert.rejects(
      add("bind", { spec: "mission.spec.md", design: "missing.design.md" }),
      {
        reason: "invalid-record",
      }
    );

    const call = async (args: string[]) => {
      f.lines.length = 0;

      const hostSensitive =
        (args[0] === "doctor" && args[1] === "run") ||
        (args[0] === "review" && args[1] === "run") ||
        (args[0] === "delegate" && args[1] === "run") ||
        (args[0] === "brief" &&
          (args[1] === "render" ||
            args[1] === "explorer" ||
            args[1] === "test-cleanup"));

      const withHost =
        hostSensitive && !args.includes("--host")
          ? [...args, "--host", "codex"]
          : args;

      const exit = await main([...withHost, "--session", f.session], f.deps);

      return { exit, output: f.output() };
    };

    for (const args of [
      ["worktree", "create", "T1"],
      ["brief", "render", "T1"],
      ["worktree", "land", "T1"],
      ["worktree", "commit", "--reason", "repair"],
      ["check", "run"],
      ["report", "render"],
      ["review", "run", "integration", "--kind", "code", "--level", "low"],
    ]) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
      const result = await call(args);
      assert.equal(result.exit, 4, args.join(" "));
      assert.equal(result.output.reason, "lint-errors", args.join(" "));
    }

    const callResult = await call([
      "worktree",
      "deliver",
      "--message",
      "land the plan",
    ]);

    assert.equal(callResult.output.reason, "no-integration");
    const callResult2 = await call(["status", "show"]);

    assert.equal(callResult2.exit, 0);
    const git = "a".repeat(40);
    await add("integrate", {
      phase: "opened",
      path: ".state/worktrees/integration",
      branch: "dispatch/test/integration",
      base: git,
      dest: { branch: "main", path: f.root },
    });
    await add("integrate", { phase: "done", task: "T1", commit: git });
    await add("bind", {
      spec: "mission.spec.md",
      design: "strategy.design.md",
    });

    for (const args of [
      ["worktree", "commit", "--reason", "repair"],
      ["review", "run", "integration", "--kind", "code", "--level", "low"],
    ]) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
      const result = await call(args);
      assert.equal(result.output.reason, "lint-errors");
    }

    assert.equal(effects, 0);
    f.artifact("work.plan.md", "# Work\n");
    await add("bind", {
      spec: "mission.spec.md",
      plan: "work.plan.md",
      design: "strategy.design.md",
    });
    await add("approval", hashes(), {
      by: "user",
      quote: "Approve the complete tuple",
    });
    assert.equal(
      gate(foldLedger(f.session), hashes(), undefined, "medium").allowed,
      true
    );
    assert.equal(
      foldLedger(f.session).records.filter((row) => row.key === edit.key)
        .length,
      1
    );
  } finally {
    f.cleanup();
  }
});

test("approval survives formatting-only artifact rewrites and refuses meaning changes", async () => {
  const f = sessionFixture({ memory: true });

  try {
    const names = {
      spec: "s.spec.md",
      plan: "p.plan.md",
      design: "d.design.md",
    } as const;

    const kinds = ["spec", "plan", "design"] as const;

    const plain = {
      spec: [
        "# Formatter Spec",
        "",
        "> **Status:** draft",
        "",
        "## Intent & Problem",
        "",
        "Keep _approved_ artifacts stable while **formatters** run.",
        "",
        "## Requirements",
        "",
        "### REQ-1 — Stable hash",
        "",
        "- Acceptance: formatting-only rewrites keep the gate allowed.",
        "",
      ].join("\n"),
      plan: [
        "# Formatter Plan",
        "",
        "## Task Map",
        "",
        "| ID | Title |",
        "| --- | --- |",
        "| T1 | Canonical form |",
        "",
        "## Tasks",
        "",
        "### T1 — Canonical form",
        "",
        "Run the checks before handoff.",
        "",
        "```text",
        "node --version",
        "```",
        "",
      ].join("\n"),
      design: [
        "# Formatter Design",
        "",
        "## Approach",
        "",
        "Hash canonical Markdown with one shared form.",
        "",
        "---",
        "",
        "## Architecture & Boundaries",
        "",
        "- lib owns the canonical form.",
        "",
      ].join("\n"),
    };

    const formatted = {
      spec: [
        "# Formatter Spec",
        "",
        "> **Status:** draft",
        "",
        "",
        "## Intent & Problem ##",
        "",
        "Keep *approved* artifacts stable while **formatters** run.  ",
        "",
        "",
        "## Requirements",
        "",
        "### REQ-1 — Stable hash",
        "",
        "- Acceptance: formatting-only rewrites keep the gate allowed.",
        "",
      ].join("\n"),
      plan: [
        "# Formatter Plan",
        "",
        "## Task Map",
        "",
        "|ID|Title|",
        "|---|---|",
        "|T1|Canonical form|",
        "",
        "## Tasks",
        "",
        "### T1 — Canonical form",
        "",
        "Run the checks before handoff.",
        "",
        "~~~~text",
        "node --version",
        "~~~~",
        "",
      ].join("\n"),
      design: [
        "# Formatter Design",
        "",
        "## Approach",
        "",
        "Hash canonical Markdown with one shared form.",
        "",
        "***",
        "",
        "## Architecture & Boundaries",
        "",
        "- lib owns the canonical form.",
        "",
      ].join("\n"),
    };

    const wordChanges = {
      spec: ["formatters", "editors"],
      plan: ["before handoff", "after handoff"],
      design: ["lib owns", "tool owns"],
    } as const;

    const verdict = () => {
      const fold = foldLedger(f.session);

      return gate(fold, currentHashes(f.root, latest(fold, "bind")), undefined);
    };

    for (const kind of kinds) {
      f.artifact(names[kind], plain[kind]);
    }

    const appendRecordResult = await appendRecords(
      f.session,
      { kind: "bind", key: "bind", by: "orchestrator", data: names },
      f.deps
    );

    assert.equal(appendRecordResult.seq > 0, true);

    const approved = currentHashes(
      f.root,
      latest(foldLedger(f.session), "bind")
    );

    await appendRecords(
      f.session,
      {
        kind: "confirm",
        key: "confirm",
        by: "user",
        quote: "yes",
        data: { spec: approved.spec },
      },
      f.deps
    );
    await appendRecords(
      f.session,
      {
        kind: "approval",
        key: "approval",
        by: "user",
        quote: "yes",
        data: approved,
      },
      f.deps
    );
    assert.deepEqual(verdict(), { allowed: true });

    for (const kind of kinds) {
      f.artifact(names[kind], formatted[kind]);
    }

    assert.deepEqual(
      currentHashes(f.root, latest(foldLedger(f.session), "bind")),
      approved
    );
    assert.deepEqual(verdict(), { allowed: true });

    for (const kind of kinds) {
      const [from, to] = wordChanges[kind];
      f.artifact(names[kind], formatted[kind].replace(from, to));
      // A spec change fails the confirm check before approval, which reports no artifact.
      assert.deepEqual(
        verdict(),
        kind === "spec"
          ? { allowed: false, reason: "missing-confirmation" }
          : { allowed: false, reason: "unrecorded-change", artifact: kind }
      );
      f.artifact(names[kind], formatted[kind]);
      assert.deepEqual(verdict(), { allowed: true });
    }
  } finally {
    f.cleanup();
  }
});

const boundPlan = async () => {
  const f = sessionFixture({ memory: true });
  let n = 0;

  const add = async (kind: string, data: JsonObject, extra: JsonObject = {}) =>
    await appendRecords(
      f.session,
      {
        kind,
        data,
        by: "orchestrator",
        key: `approval-chain-${(n += 1) - 1}`,
        ...extra,
      },
      f.deps
    );

  const hashes = () =>
    currentHashes(f.root, latest(foldLedger(f.session), "bind"));

  const edit = async (
    before: string,
    after: string,
    editClass = "non-intent"
  ) =>
    await add("edit", {
      artifact: "plan",
      before,
      after,
      class: editClass,
      affects: [],
      rationale: "Record the plan edit",
      diffRef: "test diff",
    });

  const approve = async (data: JsonObject) =>
    await add("approval", data, {
      by: "user",
      quote: "I approve the plan I reviewed",
    });

  f.artifact("s.spec.md", "Spec");
  f.artifact("p.plan.md", "A");
  await add("bind", { spec: "s.spec.md", plan: "p.plan.md" });
  await add(
    "confirm",
    { spec: hashes().spec },
    { by: "user", quote: "I confirm the spec" }
  );

  return { f, hashes, edit, approve };
};

const assertStale = async (
  append: () => Promise<{ seq: number }>,
  current: ReturnType<typeof currentHashes>
) => {
  await assert.rejects(append(), (error: unknown) => {
    const failure = narrow(error, refusal);
    assert.equal(failure.reason, "approval-stale");

    for (const [artifact, hash] of Object.entries(current)) {
      assert.ok(
        failure.message?.includes(`current: ${artifact} ${hash}`) === true,
        failure.message
      );
    }

    return true;
  });
};

const scenario = async (
  exercise: (context: Awaited<ReturnType<typeof boundPlan>>) => Promise<void>
) => {
  const context = await boundPlan();

  try {
    await exercise(context);
  } finally {
    context.f.cleanup();
  }
};

test("approval accepts a recorded non-intent chain and stale approvals list current hashes", async () => {
  await scenario(async ({ f, hashes, edit, approve }) => {
    const approved = hashes();
    f.artifact("p.plan.md", "B");
    const afterEdit = hashes();
    await edit(defined(approved.plan), defined(afterEdit.plan));
    await approve(approved);
    assert.deepEqual(gate(foldLedger(f.session), hashes(), undefined), {
      allowed: true,
    });

    f.artifact("p.plan.md", "D");
    const afterPostApprovalEdit = hashes();
    await edit(defined(afterEdit.plan), defined(afterPostApprovalEdit.plan));
    assert.deepEqual(gate(foldLedger(f.session), hashes(), undefined), {
      allowed: true,
    });
    f.artifact("p.plan.md", "unrecorded");
    assert.deepEqual(gate(foldLedger(f.session), hashes(), undefined), {
      allowed: false,
      reason: "unrecorded-change",
      artifact: "plan",
    });
  });

  await scenario(async ({ f, hashes, edit, approve }) => {
    const approved = hashes();
    f.artifact("p.plan.md", "B");
    const changed = hashes();
    await edit(defined(approved.plan), defined(changed.plan), "intent");
    f.artifact("p.plan.md", "A");
    const reverted = hashes();
    await edit(defined(changed.plan), defined(reverted.plan));
    await approve(approved);
    assert.deepEqual(gate(foldLedger(f.session), hashes(), undefined), {
      allowed: true,
    });
  });

  await scenario(async ({ f, hashes, edit, approve }) => {
    const originallySeen = hashes();
    f.artifact("p.plan.md", "B");
    const recorded = hashes();
    await edit(defined(originallySeen.plan), defined(recorded.plan));
    f.artifact("p.plan.md", "C");
    const current = hashes();
    await approve(current);
    assert.deepEqual(gate(foldLedger(f.session), hashes(), undefined), {
      allowed: true,
    });
  });

  await scenario(async ({ f, hashes, edit, approve }) => {
    const approvedA = hashes();
    f.artifact("p.plan.md", "C");
    const hashC = defined(hashes().plan);
    f.artifact("p.plan.md", "A");
    const hashA = defined(hashes().plan);
    await edit(hashC, hashA);
    f.artifact("p.plan.md", "B");
    const hashB = defined(hashes().plan);
    await edit(hashA, hashB);
    f.artifact("p.plan.md", "C");
    const current = hashes();
    await edit(hashB, defined(current.plan));
    await approve(approvedA);
    assert.deepEqual(gate(foldLedger(f.session), hashes(), undefined), {
      allowed: true,
    });
  });

  await scenario(async ({ f, hashes, edit, approve }) => {
    const approved = hashes();
    f.artifact("p.plan.md", "B");
    const current = hashes();
    await edit(defined(approved.plan), defined(current.plan), "intent");
    await assertStale(async () => await approve(approved), hashes());
  });

  await scenario(async ({ f, hashes, edit, approve }) => {
    const approved = hashes();
    f.artifact("p.plan.md", "B");
    const hashB = defined(hashes().plan);
    await edit(defined(approved.plan), hashB);
    f.artifact("p.plan.md", "unrelated");
    const unrelated = defined(hashes().plan);
    f.artifact("p.plan.md", "C");
    const current = hashes();
    await edit(unrelated, defined(current.plan));
    await assertStale(async () => await approve(approved), current);
  });
});

test("integrate verification records validate outcomes and cycle identity", async () => {
  const f = sessionFixture({ memory: true });

  try {
    let n = 0;

    const add = async (kind: string, data: JsonObject) =>
      await appendRecords(
        f.session,
        { kind, data, by: "orchestrator", key: `verification-${(n += 1) - 1}` },
        f.deps
      );

    fs.mkdirSync(path.join(f.session, "verification/1"), {
      recursive: true,
    });
    fs.writeFileSync(
      path.join(f.session, "verification/1/report.txt"),
      "# Report\n"
    );
    fs.writeFileSync(
      path.join(f.session, "verification/1/claims.json"),
      JSON.stringify({
        rows: [
          {
            id: "C1",
            req: "REQ-1",
            claim: "flow works",
            grade: "observed",
            action: "ran the flow",
            observed: "it worked",
            evidence: ["verification/1/report.txt"],
          },
        ],
      })
    );

    const valid = {
      phase: "verification",
      cycle: 1,
      outcome: "proved",
      head: "a".repeat(40),
      reason: "exercised",
      open: [],
      report: "verification/1/report.txt",
      claims: ["verification/1/claims.json"],
    };

    await add("integrate", valid);

    for (const change of [
      { outcome: "bad" },
      { head: "bad" },
      { open: undefined },
      { report: "/absolute" },
      { open: ["1:V1"] },
      { report: undefined },
      { open: ["bad"] },
      { cycle: undefined },
    ]) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
      await assert.rejects(add("integrate", { ...valid, ...change }), {
        reason: "invalid-record",
      });
    }

    await assert.rejects(
      add("integrate", { ...valid, outcome: "no-op", open: ["1:V1"] }),
      {
        reason: "invalid-record",
      }
    );
    await assert.rejects(
      add("integrate", { ...valid, outcome: "partial", report: undefined }),
      {
        reason: "invalid-record",
      }
    );

    for (const cycle of [1, 2]) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
      await add("ruling", {
        subject: `verification:${cycle}:V1`,
        ruling: "accepted",
        rationale: "valid",
      });
    }

    await assert.rejects(
      add("ruling", {
        subject: "verification:1:V1",
        ruling: "unknown",
        rationale: "invalid",
      }),
      {
        reason: "invalid-record",
      }
    );

    // The subject needs a positive cycle and a positive issue number without a leading zero.
    for (const subject of [
      "verification:1:V0",
      "verification:0:V1",
      "verification:01:V1",
      "verification:1:V01",
      "verification:1:V1:extra",
      "verification:1",
      "verification:x:V1",
    ]) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
      await assert.rejects(
        add("ruling", { subject, ruling: "accepted", rationale: "valid" }),
        { reason: "invalid-record", message: /data\.subject/u },
        subject
      );
    }
  } finally {
    f.cleanup();
  }
});

test("approval append warns about a pending MUST rejection and stays silent once it is confirmed", async () => {
  // a pending MUST rejection warns and the approval still appends
  await scenario(async ({ f, hashes, approve }) => {
    await rejectMust(f);
    const approved = await approve(hashes());
    assert.deepEqual(approved.warnings, [
      `pending MUST rejection ${REJECTED_REVIEW}/${REJECTED_FINDING}: confirm through a confirmation-only round before delivery`,
    ]);
    assert.equal(latest(foldLedger(f.session), "approval")?.seq, approved.seq);
  });

  // an escalated rejection still blocks delivery, so it warns with its state
  await scenario(async ({ f, hashes, approve }) => {
    await rejectMust(f);
    await escalateRejection(f);
    const approved = await approve(hashes());
    assert.deepEqual(approved.warnings, [
      `escalated MUST rejection ${REJECTED_REVIEW}/${REJECTED_FINDING}: record the user's decision on the open escalation, then confirm through a confirmation-only round before delivery`,
    ]);
  });

  // a confirmed rejection raises no warning
  await scenario(async ({ f, hashes, approve }) => {
    await rejectMust(f);
    confirmRejection(f);
    const approved = await approve(hashes());
    assert.equal(approved.warnings, undefined);
  });

  // no rejection raises no warning
  await scenario(async ({ hashes, approve }) => {
    const approved = await approve(hashes());
    assert.equal(approved.warnings, undefined);
  });

  // an unreadable rejection state warns with its reason and the approval still appends
  await scenario(async ({ f, hashes, approve }) => {
    await rejectMust(f);
    corruptRejectionRound(f);
    const approved = await approve(hashes());
    assert.equal(approved.warnings?.length, 1);
    assert.match(
      approved.warnings?.[0] ?? "",
      new RegExp(`^rejection state unreadable: .*${REJECTED_REVIEW}`, "u")
    );
    assert.equal(latest(foldLedger(f.session), "approval")?.seq, approved.seq);
  });
});

test("a design-only approval binds spec and design, takes allIncrements either way and still refuses a different key set", async () => {
  const f = sessionFixture({ memory: true });

  try {
    let n = 0;

    const add = async (
      kind: string,
      data: JsonObject,
      extra: JsonObject = {}
    ) =>
      await appendRecords(
        f.session,
        { kind, data, by: "orchestrator", key: `k${(n += 1) - 1}`, ...extra },
        f.deps
      );

    const user = { by: "user", quote: "Approve the design" };
    f.artifact("mission.spec.md", "# Mission\n");
    f.artifact("strategy.design.md", "# Strategy\n");
    await add("bind", {
      spec: "mission.spec.md",
      design: "strategy.design.md",
    });

    const hashes = () =>
      currentHashes(f.root, latest(foldLedger(f.session), "bind"));

    const { spec } = hashes();
    await add("confirm", { spec: defined(spec) }, user);

    assert.equal(
      gate(foldLedger(f.session), hashes(), undefined, "medium").reason,
      "missing-approval"
    );

    for (const data of [
      { allIncrements: true },
      { spec: defined(spec) },
      { spec: defined(spec), allIncrements: true },
    ]) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
      await assert.rejects(add("approval", data, user), {
        reason: "invalid-record",
      });
    }

    for (const allIncrements of [true, false]) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
      const stored = await add(
        "approval",
        { ...hashes(), allIncrements },
        user
      );

      assert.equal(stored.deduped, false);
      assert.equal(
        gate(foldLedger(f.session), hashes(), undefined, "medium").allowed,
        true
      );
    }

    const approved = latest(foldLedger(f.session), "approval");
    assert.equal(approved?.data["allIncrements"], false);

    await assert.rejects(
      add("approval", { ...hashes(), plan: defined(spec) }, user),
      { reason: "approval-stale" }
    );
    await assert.rejects(
      add(
        "approval",
        { spec: defined(spec), design: `sha256:${"0".repeat(64)}` },
        user
      ),
      { reason: "approval-stale" }
    );
  } finally {
    f.cleanup();
  }
});

// SECTION: Delegated child plan approval

test("a delegated approval refuses every record that is not the orchestrator carrying the user's quote and a plan", async () => {
  await scenario(async ({ f, hashes }) => {
    const from = ".scratch/dispatch-skills/20261208T1000Z-design";
    const quote = "I approve every increment";

    const append = async (
      data: JsonObject,
      author: { by: string; quote?: string }
    ) =>
      await appendRecords(
        f.session,
        { kind: "approval", key: "delegated", data, ...author },
        f.deps
      );

    const orchestrator = { by: "orchestrator", quote };
    const { spec, plan } = hashes();
    const delegated = { spec, plan, delegatedFrom: from };

    const refusals: readonly (readonly [
      label: string,
      data: JsonObject,
      author: { by: string; quote?: string },
    ])[] = [
      ["by tool", delegated, { by: "tool", quote }],
      ["by user", delegated, { by: "user", quote }],
      ["blank quote", delegated, { by: "orchestrator", quote: "  " }],
      ["no quote", delegated, { by: "orchestrator" }],
      ["allIncrements", { ...delegated, allIncrements: true }, orchestrator],
      [
        "design only",
        { spec, design: plan, delegatedFrom: from },
        orchestrator,
      ],
      [
        "absolute path",
        { ...delegated, delegatedFrom: path.resolve(f.root, "design") },
        orchestrator,
      ],
      [
        "parent path",
        { ...delegated, delegatedFrom: "../design" },
        orchestrator,
      ],
    ];

    for (const [label, data, author] of refusals) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- each refusal is observed on its own
      await assert.rejects(
        append(data, author),
        { reason: "invalid-record" },
        label
      );
    }

    // Without `delegatedFrom` only the user may approve.
    for (const author of [{ by: "tool", quote }, orchestrator]) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- each refusal is observed on its own
      await assert.rejects(append({ spec, plan }, author), {
        reason: "user-only",
      });
    }
  });
});

const DELEGATION_SPEC =
  "# Mission\n\n> **Status:** draft\n\n## Intent & Problem\nKeep captured work recoverable.\n## Requirements\n### REQ-1 — Works\n- Acceptance: captured work is recoverable.\n";

const DELEGATION_QUOTE = "Approve the design and every increment";
const DELEGATION_REVIEW = "plan-work.plan";
const DELEGATION_FINDING = "R1-F001";

const delegatedPlan = (design: string) =>
  [
    "# Work increment plan",
    "",
    "> **Parent:** `work.design.md` · I01",
    "> **Decide:** none",
    "> **Risk:** low — isolated",
    "> **Scope:** src/work.ts",
    "",
    "## At a Glance",
    "- Keeps captured work recoverable.",
    "",
    "## Task Map",
    "| ID | Title | Outcome | Prerequisites | Criteria |",
    "| --- | --- | --- | --- | --- |",
    "| T1 | Work | Captured work is recoverable. | none | SC1 |",
    "",
    "## Proposed Changes",
    "### T1 — Work",
    "- Captured work stays recoverable after a crash.",
    "",
    "<details>",
    "<summary>Worker spec & file changes</summary>",
    "",
    "#### [NEW] src/work.ts",
    "- Purpose: keeps captured work recoverable.",
    "",
    "</details>",
    "",
    "## Success Criteria",
    "",
    "- [SC1] Work is recoverable",
    "",
    "<details>",
    "<summary>Verification fields (1)</summary>",
    "",
    "- [SC1]",
    "  - Satisfies: REQ-1",
    "  - Changes: src/work.ts",
    "  - Check: `node --test tests/work.test.ts`",
    "  - Evidence: check",
    "",
    "</details>",
    "",
    "## Agent Details",
    "",
    "<details>",
    "<summary>Worker constraints, automated tests & design traceability</summary>",
    "",
    "### Automated Tests & Seams",
    "- Seams: none",
    "- `npm run lint`",
    "",
    "### Technical-Design Traceability",
    `- Approved revision: \`${artifactHash("design", design)}\``,
    "- Increment ID and inherited contract: I01 — keeps work recoverable; reverting restores the commit.",
    "- Prerequisite evidence: none",
    "- Acceptance mapping: src/work.ts → SC1",
    "",
    "</details>",
    "",
  ].join("\n");

interface DelegationOptions {
  /** The parent's design approval carries `allIncrements: true`. */
  allIncrements?: boolean;
}

/** A real repository holding a user-approved design session and the child session that `seedIncrement` creates for `I01`, with a lint-clean plan bound in the child. */
const delegation = async ({ allIncrements = true }: DelegationOptions = {}) => {
  const f = sessionFixture();

  const root = fs.realpathSync.native(
    fs.mkdtempSync(path.join(os.tmpdir(), "delegated-"))
  );

  const design = designSource();
  fs.mkdirSync(path.join(root, ".git"));
  fs.writeFileSync(path.join(root, "mission.spec.md"), DELEGATION_SPEC);
  fs.writeFileSync(path.join(root, "work.design.md"), design);
  fs.writeFileSync(path.join(root, "work.plan.md"), delegatedPlan(design));

  const now = new Date("2026-12-08T10:00:00.000Z");

  // The unit session database lives in memory, so each session also gets the placeholder file that a real one leaves on disk.
  const open = (id: string) => {
    const dir = initSession({
      repositoryRoot: root,
      sessionId: id,
      sessionTitle: id,
      now,
    }).path;

    fs.writeFileSync(path.join(dir, SESSION_DB), "");

    return dir;
  };

  const parent = open("design-1");

  const append = async (
    session: string,
    record: {
      kind: string;
      key: string;
      by: string;
      quote?: string;
      data: JsonObject;
    }
  ) => await appendRecords(session, record, f.deps);

  const hashesOf = (session: string) =>
    currentHashes(root, latest(foldLedger(session), "bind"));

  await append(parent, {
    kind: "bind",
    key: "bind",
    by: "tool",
    data: { spec: "mission.spec.md", design: "work.design.md" },
  });
  await append(parent, {
    kind: "level",
    key: "level",
    by: "orchestrator",
    data: { level: "medium" },
  });
  await append(parent, {
    kind: "confirm",
    key: "confirm",
    by: "user",
    quote: "confirmed",
    data: { spec: defined(hashesOf(parent).spec) },
  });
  await append(parent, {
    kind: "approval",
    key: "approval",
    by: "user",
    quote: DELEGATION_QUOTE,
    data: {
      spec: defined(hashesOf(parent).spec),
      design: defined(hashesOf(parent).design),
      allIncrements,
    },
  });

  const seeded = await seedIncrement({
    repositoryRoot: root,
    designSession: parent,
    increment: "I01",
    host: "claude",
    now,
    deps: f.deps,
    phases: {},
  });

  const child = seeded.path;

  fs.writeFileSync(path.join(child, SESSION_DB), "");

  await append(child, {
    kind: "bind",
    key: "bind-plan",
    by: "tool",
    data: {
      spec: "mission.spec.md",
      design: "work.design.md",
      plan: "work.plan.md",
    },
  });

  const relative = (session: string) =>
    path.relative(root, session).split(path.sep).join("/");

  const delegate = async (from = relative(parent), quote = DELEGATION_QUOTE) =>
    await append(child, {
      kind: "approval",
      key: "delegated",
      by: "orchestrator",
      quote,
      data: { ...hashesOf(child), delegatedFrom: from },
    });

  const reviewDirectory = path.join(
    child,
    ".state",
    "reviews",
    DELEGATION_REVIEW
  );

  const roster = [
    {
      slot: "claude[0]",
      platform: "claude",
      index: 0,
      reserve: false,
      native: false,
    },
  ];

  const responder = {
    slot: "claude[0]",
    platform: "claude",
    model: null,
    native: false,
  };

  const metadata = (round: number) => ({
    round,
    generation: 1,
    cap: 1,
    startSeq: foldLedger(child).lastSeq,
    target: defined(hashesOf(child).plan),
    spec: {
      path: path.join(root, "mission.spec.md"),
      hash: defined(hashesOf(child).spec),
    },
    artifactPath: path.join(root, "work.plan.md"),
    roster,
  });

  const rationale = "The plan bounds the writes";

  /** Saves a finished round of the plan review: a confirmation-only round when `request` is set, otherwise one holding `findings`. */
  const writeRound = (
    round: number,
    findings: readonly JsonObject[],
    request?: RejectionRequest
  ) => {
    const dir = path.join(reviewDirectory, `round-${round}`);
    fs.mkdirSync(path.join(dir, "gen-1", "slots"), { recursive: true });
    fs.writeFileSync(
      path.join(dir, "round.json"),
      JSON.stringify({
        ...metadata(round),
        ...(request && { confirmationOnly: true, requests: [request] }),
      })
    );
    fs.writeFileSync(
      path.join(dir, "findings.json"),
      JSON.stringify({
        review: DELEGATION_REVIEW,
        round,
        findings,
        failed: [],
        ...(request && {
          confirmations: [
            {
              ...request,
              sourceSlot: "claude[0]",
              decision: "agree",
              replyRationale: rationale,
              responder,
            },
          ],
        }),
      })
    );
    fs.writeFileSync(
      path.join(dir, "gen-1", "slots", "claude[0].json"),
      JSON.stringify({
        slot: "claude[0]",
        state: "done",
        responder,
        ...(request && {
          text: JSON.stringify({
            status: "CLEAN",
            findings: [],
            confirmations: [
              { requestId: request.requestId, decision: "agree", rationale },
            ],
          }),
        }),
      })
    );
  };

  /** Saves a finished plan review round with one finding of `severity`. */
  const review = (severity: string) => {
    writeRound(1, [
      {
        id: DELEGATION_FINDING,
        severity,
        category: "correctness",
        locus: "§ Work",
        defect: "Unbounded writes",
        proposedFix: "Bound writes",
        sources: ["claude[0]"],
        scope: "in",
      },
    ]);
  };

  const rule = async (ruling: string) =>
    await append(child, {
      kind: "ruling",
      key: `ruling-${ruling}`,
      by: "orchestrator",
      data: {
        subject: `review:${DELEGATION_REVIEW}:${DELEGATION_FINDING}`,
        ruling,
        rationale: "Writes have a bound",
      },
    });

  /** Saves the confirmation-only round in which the source slot agrees with the rejection. */
  const confirm = () => {
    const { request } = defined(
      loadRejections(child, foldLedger(child), [DELEGATION_REVIEW])[0]
    );

    writeRound(2, [], request);
  };

  const edit = (file: string, change: (text: string) => string) => {
    const target = path.join(root, file);
    const before = fs.readFileSync(target, "utf-8");
    fs.writeFileSync(target, change(before));

    return () => {
      fs.writeFileSync(target, before);
    };
  };

  return {
    f,
    root,
    parent,
    child,
    open,
    append,
    relative,
    delegate,
    review,
    rule,
    confirm,
    edit,
    hashes: () => hashesOf(child),
    cleanup: () => {
      f.cleanup();
      fs.rmSync(root, { recursive: true, force: true });
    },
  };
};

const refused = (message: RegExp) => ({
  reason: "invalid-record",
  message,
});

test("a delegated approval is stored only after every DEC-4 check holds", async () => {
  const d = await delegation();

  try {
    await assert.rejects(
      d.delegate(".scratch/dispatch-skills/missing"),
      refused(/holds no session database/u)
    );

    const stranger = d.open("design-2");
    await assert.rejects(
      d.delegate(d.relative(stranger)),
      refused(/never seeded this session/u)
    );
    await assert.rejects(
      d.delegate(undefined, `${DELEGATION_QUOTE}!`),
      refused(/no current user design approval/u)
    );

    const restoreDesign = d.edit(
      "work.design.md",
      (text) => `${text}\nEdit.\n`
    );

    await assert.rejects(
      d.delegate(),
      refused(/no current user design approval/u)
    );

    restoreDesign();

    const planFile = path.join(d.root, "work.plan.md");

    // The plan keeps its warning to the end: a warning alone does not refuse, one error does.
    d.edit("work.plan.md", (text) =>
      text.replace("- Captured work stays recoverable after a crash.\n", "")
    );
    const warned = lintArtifact(planFile, { repositoryRoot: d.root });

    assert.deepEqual(warned.errors, []);
    assert.notEqual(warned.warnings.length, 0);

    const restoreError = d.edit("work.plan.md", (text) =>
      text.replace("- Prerequisite evidence: none\n", "")
    );

    assert.notEqual(
      lintArtifact(planFile, { repositoryRoot: d.root }).errors.length,
      0
    );
    await assert.rejects(d.delegate(), refused(/lints with \d+ errors/u));

    restoreError();

    await d.append(d.child, {
      kind: "escalation",
      key: "stuck-open",
      by: "orchestrator",
      data: { id: "stuck", state: "open", summary: "Needs a decision" },
    });
    await assert.rejects(d.delegate(), refused(/open escalation stuck/u));
    await d.append(d.child, {
      kind: "escalation",
      key: "stuck-resolved",
      by: "orchestrator",
      data: { id: "stuck", state: "resolved", summary: "Decided" },
    });

    await assert.rejects(
      d.delegate(),
      refused(/no finished plan review round covers the bound plan/u)
    );

    d.review("MUST");
    await assert.rejects(
      d.delegate(),
      refused(/MUST finding R1-F001 of plan review round 1 is not settled/u)
    );

    await d.rule("rejected");
    await assert.rejects(d.delegate(), refused(/R1-F001.*not settled/u));

    d.confirm();

    const before = foldLedger(d.child).records.length;
    const stored = await d.delegate();

    assert.equal(stored.deduped, false);
    assert.equal(foldLedger(d.child).records.length, before + 1);

    const approval = defined(latest(foldLedger(d.child), "approval"));
    assert.equal(approval.by, "orchestrator");
    assert.equal(approval.quote, DELEGATION_QUOTE);
    assert.equal(approval.data["delegatedFrom"], d.relative(d.parent));
    assert.equal(
      gate(foldLedger(d.child), d.hashes(), undefined, "medium").allowed,
      true
    );
  } finally {
    d.cleanup();
  }
});

test("a delegated approval accepts a plan review without a MUST finding", async () => {
  const d = await delegation();

  try {
    d.review("SHOULD");

    // A plan that changed after its review, with no recorded edit, is not covered.
    const restorePlan = d.edit("work.plan.md", (text) =>
      text.replace("after a crash", "after a restart")
    );

    await assert.rejects(
      d.delegate(),
      refused(/no finished plan review round covers the bound plan/u)
    );

    restorePlan();

    const stored = await d.delegate();

    assert.equal(stored.deduped, false);
    assert.equal(
      gate(foldLedger(d.child), d.hashes(), undefined, "medium").allowed,
      true
    );
  } finally {
    d.cleanup();
  }
});

test("a delegated approval needs the user's allIncrements design approval", async () => {
  const d = await delegation({ allIncrements: false });

  try {
    d.review("SHOULD");

    await assert.rejects(
      d.delegate(),
      refused(/no current user design approval with allIncrements/u)
    );
  } finally {
    d.cleanup();
  }
});
