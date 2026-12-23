import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";

import { parseJson } from "../../skills/dispatch/scripts/lib/json.ts";
import type { JsonValue } from "../../skills/dispatch/scripts/lib/json.ts";
import { appendRecords } from "../../skills/dispatch/scripts/toolkit/ledger-append.ts";
import {
  defined,
  listOf,
  narrow,
  nullable,
  numeric,
  optional,
  text,
  withFields,
} from "../helpers/guards.ts";
import type { Check } from "../helpers/guards.ts";
import { copySkill } from "../helpers/skill-copy.ts";
import { CLEAN } from "./helpers/e2e.ts";
import { toolkitRepo as createToolkitRepo } from "./helpers/toolkit-repo.ts";

const RoundFileGuard = withFields({
  target: withFields({ base: text, head: text }),
  generation: optional(numeric),
  pins: optional(nullable(text)),
  level: optional(text),
});

const CreatedGuard = withFields({ path: text });

const PendingSlotDetailGuard = withFields({
  slot: text,
  replyPath: text,
  attempt: optional(text),
});

const PendingRunGuard = withFields({
  cliWave: optional(text),
  pending: listOf(PendingSlotDetailGuard),
});

const createdPath = (result: { value: JsonValue }) =>
  narrow(result.value, CreatedGuard).path;

const pendingRun = (result: { value: JsonValue }) =>
  narrow(result.value, PendingRunGuard);

const readJson = <T>(filePath: string, guard: Check<T>) => {
  const parsed = parseJson(fs.readFileSync(filePath, "utf-8"));

  return narrow(parsed, guard);
};

const toolkitRepo = async (...args: Parameters<typeof createToolkitRepo>) => {
  const fixture = await createToolkitRepo(...args);

  const { deps } = fixture;

  // Mock review platforms expose one CLI mode when the test marks them live.
  deps.liveness = {};

  deps.modes = (platform) => (deps.liveness[platform] === true ? ["cli"] : []);

  return fixture;
};

// A native-first voice beside one CLI voice: the CLI answers CLEAN and each native reply is written by the test.
const nativeBesideCli = async () => {
  const f = await toolkitRepo();

  f.deps.skillRoot = copySkill(path.join(f.session, "mixed-skill"), {
    reasoning: {
      claude: { targets: [{ low: { model: "native-model" } }] },
      agy: { targets: [{ low: { model: "cli-model" } }] },
    },
    phases: { "code-review": { targets: { low: 2 }, rounds: { low: 1 } } },
  });
  f.deps.orchestrator = { platform: "claude" };
  f.deps.liveness = { claude: true, agy: true };
  f.deps.delegate = async () => {
    await Promise.resolve();

    return {
      outcome: {
        status: "ok",
        text: JSON.stringify(CLEAN),
        sessionId: null,
      },
      invocations: [],
    };
  };

  fs.writeFileSync(path.join(f.root, "src/file.ts"), "mixed change\n");

  const gitCalls: string[][] = [];

  const countingRun: typeof f.deps.run = async (command, options) => {
    gitCalls.push(command);

    return await f.deps.run(command, options);
  };

  // Each review snapshot commits one tree, so its count equals the captures of the call.
  const run = async () => {
    gitCalls.length = 0;

    const result = await f.run(
      [
        "review",
        "run",
        "worktree",
        "--kind",
        "code",
        "--spec",
        "work.spec.md",
        "--level",
        "low",
      ],
      undefined,
      true,
      countingRun
    );

    return {
      ...result,
      captures: gitCalls.filter((command) => command.includes("commit-tree"))
        .length,
    };
  };

  return { f, run };
};

test("a call whose fan-out did no work reuses its capture and a call after fan-out work captures fresh", async () => {
  const { f, run } = await nativeBesideCli();

  try {
    // Launch, then CLI wave: each does fan-out work, so capture before, after and none at finalization.
    const launched = await run();
    assert.equal(launched.output.reason, "native-pending");
    assert.equal(launched.captures, 2);

    const waved = await run();
    assert.equal(waved.output.reason, "native-pending");
    assert.equal(waved.captures, 2);

    // Replay with no reply: nothing launches, runs or settles, so one capture serves both comparisons.
    const replayed = await run();
    assert.equal(replayed.output.reason, "native-pending");
    assert.equal(replayed.captures, 1);

    // Consuming a reply is fan-out work: before, after and finalization captures.
    for (const slot of pendingRun(replayed).pending) {
      fs.writeFileSync(slot.replyPath, JSON.stringify(CLEAN));
    }

    const done = await run();
    assert.equal(done.exit, 0, JSON.stringify(done.output));
    assert.equal(done.captures, 3);
  } finally {
    f.cleanup();
  }
});

// T1 is integrated and its integration review stops at the native reply, with the CLI voice already answered.
const stoppedIntegrationReview = async () => {
  const f = await toolkitRepo();

  try {
    f.deps.skillRoot = copySkill(path.join(f.session, "recovery-skill"), {
      reasoning: {
        claude: { targets: [{ low: { model: "native-model" } }] },
        agy: { targets: [{ low: { model: "cli-model" } }] },
      },
      phases: {
        "code-review": {
          targets: { low: 2 },
          rounds: { low: 2 },
        },
      },
    });
    f.deps.orchestrator = { platform: "claude" };
    f.deps.liveness = { claude: true, agy: true };

    let cliCalls = 0;

    f.deps.delegate = async (platform) => {
      await Promise.resolve();
      assert.equal(platform, "agy");
      cliCalls += 1;

      return {
        outcome: {
          status: "ok",
          text: JSON.stringify(CLEAN),
          sessionId: null,
        },
        invocations: [],
      };
    };

    await f.level("low");
    await f.approve();

    const made = await f.run(["worktree", "create", "T1"]);

    assert.equal(made.exit, 0, JSON.stringify(made.output));

    fs.writeFileSync(
      path.resolve(f.session, createdPath(made), "src/file.ts"),
      "first\n"
    );

    const landed = await f.run(["worktree", "land", "T1"]);

    assert.equal(landed.exit, 0, JSON.stringify(landed.output));

    const head = () => f.git(["rev-parse", "HEAD"], f.integration);

    const checkpoint = async () => {
      const receipt = await f.run([
        "worktree",
        "commit",
        "--reason",
        "no test cleanup needed",
        "--test-cleanup-json",
        JSON.stringify({ deleted: 0, merged: 0 }),
      ]);

      assert.equal(receipt.exit, 0, JSON.stringify(receipt.output));
    };

    const resume = async () => {
      const status = await f.run(["status", "show", "--resume"]);

      assert.equal(status.exit, 0, JSON.stringify(status.output));

      return narrow(
        status.value,
        withFields({
          next: text,
          reason: text,
          action: text,
          cleanup: text,
          round: optional(text),
          evidence: optional(text),
        })
      );
    };

    const args = [
      "review",
      "run",
      "integration",
      "--kind",
      "code",
      "--level",
      "low",
      "--pins",
      "(claude,agy)",
    ];

    const run = async () => await f.run(args);

    await checkpoint();

    const launched = await run();

    assert.equal(
      launched.output.reason,
      "native-pending",
      JSON.stringify(launched.output)
    );

    const stopped = await run();

    assert.equal(
      stopped.output.reason,
      "native-pending",
      JSON.stringify(stopped.output)
    );
    assert.equal(pendingRun(stopped).cliWave, "done");
    assert.equal(cliCalls, 1);

    return { f, head, resume, run, stopped, cliCalls: () => cliCalls };
  } catch (error) {
    f.cleanup();

    throw error;
  }
};

test("implementation review recovery reuses saved work", async () => {
  const recovered = await stoppedIntegrationReview();

  const { f, head, resume, run, stopped, cliCalls } = recovered;

  try {
    const view = await resume();

    assert.equal(view.next, "inspect");
    assert.equal(view.reason, "native-pending");
    assert.equal(view.action, "review run");
    assert.equal(view.cleanup, "checkpoint");

    const roundFile = defined(view.round, "view.round");

    const before = readJson(path.join(f.session, roundFile), RoundFileGuard);

    assert.equal(before.pins, "(claude,agy)");
    assert.equal(before.level, "low");

    const slot = readJson(
      path.join(f.session, defined(view.evidence, "view.evidence")),
      withFields({ attempt: text, replyPath: text })
    );

    assert.equal(
      slot.attempt,
      defined(
        defined(pendingRun(stopped).pending[0], "pending").attempt,
        "attempt"
      )
    );
    assert.equal(
      slot.replyPath,
      defined(
        defined(pendingRun(stopped).pending[0], "pending").replyPath,
        "reply"
      )
    );

    const compatible = await run();

    assert.equal(compatible.output.reason, "native-pending");
    assert.equal(
      defined(
        defined(pendingRun(compatible).pending[0], "pending").attempt,
        "attempt"
      ),
      slot.attempt
    );
    assert.equal(cliCalls(), 1);
    fs.writeFileSync(path.join(f.integration, "src/file.ts"), "repaired\n");

    const repaired = await f.run([
      "worktree",
      "commit",
      "--reason",
      "record repair",
    ]);

    assert.equal(repaired.exit, 0);

    const moved = await resume();

    assert.deepEqual(moved, {
      next: "review",
      reason: "target-moved",
      action: "review run",
      round: view.round,
      cleanup: "checkpoint",
    });

    const recaptured = await run();

    assert.equal(
      recaptured.output.reason,
      "native-pending",
      JSON.stringify(recaptured.output)
    );

    const after = readJson(path.join(f.session, roundFile), RoundFileGuard);

    assert.equal(
      after.generation,
      defined(before.generation, "before.generation") + 1
    );
    assert.equal(after.target.head, head());
    assert.notEqual(
      defined(
        defined(pendingRun(recaptured).pending[0], "pending").attempt,
        "attempt"
      ),
      slot.attempt
    );
    assert.equal(cliCalls(), 1);

    const wave = await run();

    assert.equal(wave.output.reason, "native-pending");
    assert.equal(pendingRun(wave).cliWave, "done");
    fs.writeFileSync(
      defined(
        defined(pendingRun(wave).pending[0], "pending").replyPath,
        "reply"
      ),
      JSON.stringify(CLEAN)
    );

    const complete = await run();

    assert.equal(complete.exit, 0, JSON.stringify(complete.output));
    assert.equal(cliCalls(), 2);
    assert.deepEqual(await resume(), {
      next: "continue",
      reason: "checks-pending",
      action: "check run",
      cleanup: "checkpoint",
    });
    const stray = "f".repeat(40);

    await appendRecords(
      f.session,
      {
        kind: "integrate",
        by: "tool",
        data: {
          phase: "test-cleanup",
          from: stray,
          fromTree: stray,
          to: stray,
          deleted: 0,
          merged: 0,
        },
      },
      f.deps
    );

    await appendRecords(
      f.session,
      {
        kind: "note",
        key: "test-cleanup:skip",
        by: "orchestrator",
        data: { text: "Legacy skip receipt" },
      },
      f.deps
    );
    assert.deepEqual(await resume(), {
      next: "continue",
      reason: "checks-pending",
      action: "check run",
      cleanup: "unbound",
    });
  } finally {
    f.cleanup();
  }
});
