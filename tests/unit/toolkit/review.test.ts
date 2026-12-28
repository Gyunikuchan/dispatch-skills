import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { mock, test } from "node:test";

import { foldLedger } from "../../../skills/dispatch/scripts/toolkit/ledger.ts";
import { SUMMARY_MAX_BYTES } from "../../../skills/dispatch/scripts/toolkit/output.ts";
import { gitId } from "../../helpers/git-id.ts";
import {
  defined,
  jsonObject,
  listOf,
  narrow,
  numeric,
  optional,
  parseJson,
  readJson,
  text,
  withFields,
} from "../../helpers/guards.ts";
import { pretendOs } from "../../helpers/host-os.ts";
import {
  recordOpened,
  integrationDir,
  recordLanded,
} from "../../helpers/ledger-setup.ts";
import { scriptDelegate } from "../../helpers/reporting-delegate.ts";
import {
  CLEAN,
  fixture,
  planSource,
  report,
  requestIds,
  confirmReply,
  reviewConfig,
} from "../../helpers/review-fixture.ts";
import type { ReviewFixture } from "../../helpers/review-fixture.ts";
import { callTool, expectCall, withHost } from "../../helpers/session-call.ts";
import { pendingRun } from "../../helpers/session-results.ts";
import { answer } from "./helpers/review-model-fixture.ts";
import { rejectionStates, roundBudget } from "./helpers/review-rounds.ts";
import {
  blockedReport,
  PLAN_REVIEW,
  addRecord,
  seedRound,
  seededFinding,
  seedCompletedRound,
  seedGrantedRerun,
  rewriteRound,
  seedAcceptedCeiling,
  worktreeRun,
} from "./helpers/review-seeds.ts";

const failFirstRoundRenames = (dir: string) => {
  const rename = fs.renameSync;

  const attempts = new Map<string, number>();
  const restoreOs = pretendOs("win32");

  const lockedRename = mock.method(
    fs,
    "renameSync",
    (from: fs.PathLike, to: fs.PathLike) => {
      const destination = String(to);

      if (destination.startsWith(dir + path.sep)) {
        const count = (attempts.get(destination) ?? 0) + 1;
        attempts.set(destination, count);

        if (count === 1) {
          throw Object.assign(new Error("Transient rename lock"), {
            code: "EPERM",
          });
        }
      }

      rename(from, to);
    }
  );

  return {
    attempts,
    restore() {
      lockedRename.mock.restore();
      restoreOs();
    },
  };
};

test("review rename retry: round completes and retains the reviewed spec", async () => {
  const f = await fixture();
  const dir = path.join(f.directory, "round-1");
  const findings = path.join(dir, "findings.json");
  const snapshot = path.join(dir, "spec.snapshot.md");
  const locks = failFirstRoundRenames(dir);

  try {
    const spec = fs.readFileSync(f.spec, "utf-8");
    const result = await f.call();
    assert.equal(result.exit, 0, JSON.stringify(result.output));
    assert.equal(
      narrow(f.read(1, "findings.json"), withFields({ round: numeric })).round,
      1
    );
    assert.equal(locks.attempts.get(findings), 2);
    assert.equal(locks.attempts.get(snapshot), 2);
    assert.equal(fs.readFileSync(snapshot, "utf-8"), spec);
  } finally {
    locks.restore();
  }
});

test("blocked reasons: sanitized-empty stays distinct", async () => {
  const f = await fixture();

  scriptDelegate(f, (platform) =>
    platform === "claude" ? blockedReport('<invoke name="alpha">') : report()
  );
  const callResult = await f.call();

  assert.equal(callResult.exit, 0, JSON.stringify(callResult.output));
  await f.add("ruling", {
    subject: "review:plan-work.plan:R1-F001",
    ruling: "accepted",
    fix: "proposed",
    rationale: "Fixed",
  });
  fs.appendFileSync(f.plan, "\n## Fix\nChanged.\n");
  scriptDelegate(f, (platform) =>
    platform === "claude" ? blockedReport('<invoke name="beta">') : CLEAN
  );
  const second = await f.call();
  assert.equal(second.exit, 0, JSON.stringify(second));

  const secondValue = narrow(
    second.value,
    withFields({
      blocked: listOf(withFields({ reason: text })),
      blockers: optional(listOf(jsonObject)),
    })
  );

  assert.equal(
    defined(secondValue.blocked[0]).reason,
    "(reason removed by sanitizer)"
  );
  assert.equal(secondValue.blockers, undefined);
});

test("blocked slots: native pending lists blocked", async () => {
  const f = await fixture();

  reviewConfig(f, {
    platforms: { claude: ["fake"], codex: { native: ["native"] } },
  });
  f.deps.liveness = { claude: true };
  f.caller.host = "codex";
  scriptDelegate(f, () => blockedReport("Cannot read the session artifact"));
  const launched = await f.call();
  assert.equal(launched.exit, 4);
  assert.equal(launched.output.reason, "native-pending");
  assert.doesNotMatch(launched.output.summary, /blocked claude\[0\]/u);

  // The CLI reviewer runs on the next call, so its blocked report appears there.
  const pending = await f.call();
  assert.equal(pending.exit, 4);
  assert.equal(pending.output.reason, "native-pending");

  const pendingValue = narrow(
    pending.value,
    withFields({
      blocked: listOf(jsonObject),
      pending: listOf(withFields({ replyPath: text })),
    })
  );

  assert.deepEqual(pendingValue.blocked, [
    {
      slot: "claude[0]",
      platform: "claude",
      model: "fake",
      reason: "Cannot read the session artifact",
    },
  ]);

  for (const slot of pendingValue.pending) {
    fs.writeFileSync(slot.replyPath, CLEAN);
  }

  const done = await f.call();
  assert.equal(done.exit, 0, JSON.stringify(done));
  assert.deepEqual(
    narrow(done.value, withFields({ blocked: listOf(jsonObject) })).blocked,
    pendingValue.blocked
  );
});

test("blocked slots: many blocked keep notice", async () => {
  const f = await fixture();

  const models = Array.from({ length: 10 }, (_, index) => `m${index}`);
  reviewConfig(f, {
    platforms: { claude: [[...models, "ok"]], agy: ["fake"] },
  });

  let finding = report();

  scriptDelegate(f, (platform, request) => {
    if (platform === "claude" && models.includes(request.model ?? "")) {
      return blockedReport(`${request.model} denied`);
    }

    return platform === "agy" ? finding : CLEAN;
  });

  const callResult2 = await f.call();

  assert.equal(callResult2.exit, 0, JSON.stringify(callResult2.output));
  await f.add("ruling", {
    subject: "review:plan-work.plan:R1-F001",
    ruling: "accepted",
    fix: "proposed",
    rationale: "Fixed",
  });
  fs.appendFileSync(f.plan, "\n## Fix\nChanged.\n");
  finding = CLEAN;
  const second = await f.call();
  assert.equal(second.exit, 0, JSON.stringify(second));

  const secondValue = narrow(
    second.value,
    withFields({
      blocked: listOf(jsonObject),
      blockers: listOf(jsonObject),
    })
  );

  assert.equal(secondValue.blocked.length, 10);
  assert.equal(secondValue.blockers.length, 10);
  assert.match(
    second.output.summary,
    /orchestrator blocker claude\[0\]: m0 denied/u
  );
  assert.match(second.output.summary, /\+\d+ more blocked/u);
  assert.ok(
    Buffer.byteLength(second.output.summary, "utf-8") <= SUMMARY_MAX_BYTES
  );
});

test("blocked slots: repeated becomes blocker and survives interruption", async () => {
  const f = await fixture();

  scriptDelegate(f, (platform) =>
    platform === "claude"
      ? blockedReport("Artifact denied by the guard")
      : report()
  );
  const callResult3 = await f.call();

  assert.equal(callResult3.exit, 0, JSON.stringify(callResult3.output));
  await f.add("ruling", {
    subject: "review:plan-work.plan:R1-F001",
    ruling: "accepted",
    fix: "proposed",
    rationale: "Fixed",
  });
  fs.appendFileSync(f.plan, "\n## Fix\nChanged.\n");
  scriptDelegate(f, (platform) =>
    platform === "claude"
      ? blockedReport("Artifact denied by the guard")
      : CLEAN
  );
  f.deps.hook = (point) => {
    if (point === "review:after-pending") {
      throw new Error("Interrupted");
    }
  };

  const callResult4 = await f.call();

  assert.equal(callResult4.exit, 2);
  delete f.deps.hook;
  const resumed = await f.call();
  assert.equal(resumed.exit, 0, JSON.stringify(resumed));

  const resumedValue = narrow(
    resumed.value,
    withFields({
      blocked: listOf(jsonObject),
      blockers: listOf(jsonObject),
    })
  );

  assert.deepEqual(resumedValue.blocked, [
    {
      slot: "claude[0]",
      platform: "claude",
      model: "fake",
      reason: "Artifact denied by the guard",
    },
  ]);
  assert.deepEqual(resumedValue.blockers, [
    {
      slot: "claude[0]",
      reason: "Artifact denied by the guard",
      rounds: [1, 2],
    },
  ]);
});

test("blocked slots: all blocked names blocker", async () => {
  const f = await fixture();

  scriptDelegate(f, (platform) =>
    platform === "claude"
      ? blockedReport("Artifact denied by the guard")
      : report()
  );
  const callResult5 = await f.call();

  assert.equal(callResult5.exit, 0, JSON.stringify(callResult5.output));
  await f.add("ruling", {
    subject: "review:plan-work.plan:R1-F001",
    ruling: "accepted",
    fix: "proposed",
    rationale: "Fixed",
  });
  fs.appendFileSync(f.plan, "\n## Fix\nChanged.\n");
  scriptDelegate(f, (platform) =>
    platform === "claude"
      ? blockedReport("Artifact denied by the guard")
      : blockedReport("Second blocker")
  );
  const failed = await f.call();
  assert.equal(failed.exit, 2);
  assert.equal(failed.output.reason, "review-failed");
  assert.match(
    failed.output.summary,
    /^orchestrator blocker claude\[0\]: Artifact denied by the guard \(rounds 1-2\)/u
  );
  assert.match(failed.output.summary, /blocked agy\[0\]: Second blocker/u);

  const again = await callTool(
    f,
    withHost(f, [
      "review",
      "run",
      f.plan,
      "--kind",
      "plan",
      "--level",
      "medium",
      "--pins",
      "(claude)",
      "--model",
      "other",
    ])
  );

  assert.equal(again.output.reason, "review-failed", again.output.summary);
  assert.match(
    again.output.summary,
    /Every review slot failed.*; warning: .*--model ignored: the saved round keeps its roster/u
  );
});

test("blocked slots: blocker compares last round", async () => {
  const f = await fixture();

  reviewConfig(f, { plan: { rounds: 3 } });
  scriptDelegate(f, (platform) =>
    platform === "claude" ? blockedReport("First blocker") : CLEAN
  );
  const callResult6 = await f.call();

  assert.equal(callResult6.exit, 0, JSON.stringify(callResult6.output));
  fs.mkdirSync(path.join(f.directory, "round-2"), { recursive: true });
  const metadata = narrow(f.read(1, "round.json"), jsonObject);
  fs.mkdirSync(path.join(f.directory, "round-3"), { recursive: true });
  fs.writeFileSync(
    path.join(f.directory, "round-3/round.json"),
    JSON.stringify({ ...metadata, round: 3 })
  );
  const result = await f.call();
  assert.equal(result.exit, 0, JSON.stringify(result));
  assert.deepEqual(
    narrow(result.value, withFields({ blockers: listOf(jsonObject) })).blockers,
    [{ slot: "claude[0]", reason: "First blocker", rounds: [1, 3] }]
  );
});

test("blocked slots: raw absent from files", async () => {
  const f = await fixture();

  const raw = `Denied because ${"x".repeat(300)} TAILMARKER`;
  scriptDelegate(f, (platform) =>
    platform === "claude" ? blockedReport(raw) : CLEAN
  );
  const result = await f.call();
  assert.equal(result.exit, 0, JSON.stringify(result));

  const slotFile = path.join(f.directory, "round-1/gen-1/slots/claude[0].json");

  const findingsFile = path.join(f.directory, "round-1/findings.json");

  const slotText = fs.readFileSync(slotFile, "utf-8");
  const findingsText = fs.readFileSync(findingsFile, "utf-8");

  assert.ok(
    !slotText.includes("TAILMARKER"),
    "slot keeps only the clipped display reason"
  );
  assert.ok(
    !findingsText.includes("TAILMARKER"),
    "findings keep only the clipped display reason"
  );

  const { blocked } = parseJson(
    slotText,
    withFields({
      blocked: listOf(withFields({ reason: text })),
    })
  );

  assert.equal(
    blocked[0]?.reason,
    `Denied because ${"x".repeat(300)}`.slice(0, 200)
  );
});

test("report failure class names a missing report and keeps refusal wording", async () => {
  const cases = [
    {
      name: "missing",
      text: "Analysis finished; the plan shows no blocking defects.",
      cls: "no-report",
      reason: /^uncovered-scope: /u,
    },
    {
      name: "refusal",
      text: "I can't review this plan.",
      cls: "refusal",
      reason: /^refusal: /u,
    },
    {
      name: "blocked",
      text: blockedReport("Cannot read the plan"),
      cls: "blocked",
      reason: /^blocked: /u,
    },
    {
      name: "empty",
      text: "",
      cls: "empty-output",
      reason: /^empty-output: /u,
    },
  ] as const;

  for (const item of cases) {
    const f = await fixture();

    scriptDelegate(f, (platform) =>
      platform === "claude" ? item.text : CLEAN
    );
    const result = await f.call();
    assert.equal(result.exit, 0, `${item.name}: ${JSON.stringify(result)}`);

    const { failed } = narrow(
      f.read(1, "findings.json"),
      withFields({
        failed: listOf(withFields({ slot: text, cls: text, reason: text })),
      })
    );

    assert.deepEqual(
      failed.map((row) => [row.slot, row.cls]),
      [["claude[0]", item.cls]],
      item.name
    );
    assert.match(defined(failed[0]).reason, item.reason, item.name);
  }
});

test("toolkit code review refuses an empty worktree diff before launching voices", async () => {
  const f = await fixture();

  // The snapshot holds no change against HEAD, so the diff lists no path.
  const outputs = new Map([
    ["rev-parse", gitId("head-id")],
    ["write-tree", gitId("tree-id")],
    ["commit-tree", gitId("snapshot-id")],
  ]);

  f.deps.run = (argv) =>
    Promise.resolve({
      exit: 0,
      stdout: outputs.get(argv[1] ?? "") ?? "",
      stderr: "",
    });

  const recordsBefore = foldLedger(f.session).records.length;
  const result = await f.call("code", "worktree", "low");

  assert.equal(result.exit, 4, JSON.stringify(result.output));
  assert.equal(result.output.reason, "nothing-to-review");
  assert.equal(f.launches.length, 0);
  assert.equal(foldLedger(f.session).records.length, recordsBefore);

  const reviews = path.join(f.session, ".state/reviews");

  const rounds = fs.existsSync(reviews)
    ? fs
        .readdirSync(reviews)
        .flatMap((review) =>
          fs
            .readdirSync(path.join(reviews, review))
            .filter((name) => /^round-\d+$/u.test(name))
        )
    : [];

  assert.deepEqual(rounds, []);
});

// SECTION: Native-first voice beside a CLI voice on a worktree target
const nativeBesideCli = async () => {
  const f = await fixture();

  worktreeRun(f);
  f.caller.host = "claude";
  scriptDelegate(f, (platform) => {
    if (platform !== "agy") {
      throw new Error(`native-first launch must not call ${platform}`);
    }

    return CLEAN;
  });

  const run = async () => await f.call("code", "worktree", "low");

  return { f, run };
};

test("a re-entered round renders the diff packet it saved, not a fresh read", async () => {
  const { f, run } = await nativeBesideCli();

  const git = f.deps.run;
  let patches = 0;

  f.deps.run = async (argv, options) => {
    let stdout: string | undefined;

    if (argv.includes("--name-status")) {
      stdout = "M\0src.ts\0";
    } else if (argv.includes("--numstat")) {
      stdout = "1\t1\tsrc.ts\0";
    } else if (argv.includes("--submodule=short")) {
      patches += 1;
      stdout = `diff --git a/src.ts b/src.ts\n--- a/src.ts\n+++ b/src.ts\n@@ -1 +1 @@\n-old\n+read ${patches}\n`;
    }

    return stdout === undefined
      ? await git(argv, options)
      : { exit: 0, stdout, stderr: "" };
  };

  await run();
  await run();

  assert.match(
    fs.readFileSync(defined(f.launches[0]).request.promptPath, "utf-8"),
    /^\+read 1$/mu
  );
});

test("a native reply that is ready after the cli wave settles and finalizes in the same call", async () => {
  const { run } = await nativeBesideCli();

  const launched = await run();

  assert.equal(launched.output.reason, "native-pending");
  answer(launched);

  const waved = await run();

  assert.equal(waved.exit, 0, JSON.stringify(waved.output));
  assert.match(defined(waved.output.hint), /^Review clean — /u);
});

test("a partial native reply after the cli wave stays pending and unchanged until it is complete", async () => {
  const { run } = await nativeBesideCli();

  const launched = await run();

  const { replyPath } = defined(pendingRun(launched).pending[0]);

  const partial = '{"status":"FIND';

  fs.writeFileSync(replyPath, partial);

  const waved = await run();

  assert.equal(waved.output.reason, "native-pending");
  assert.equal(pendingRun(waved).cliWave, "done");
  assert.equal(fs.readFileSync(replyPath, "utf-8"), partial);
  assert.deepEqual(
    fs
      .readdirSync(path.dirname(replyPath))
      .filter((name) => name.includes(".invalid-")),
    []
  );
  assert.equal(waved.output.hint, undefined);
  answer(waved);

  const done = await run();

  assert.equal(done.exit, 0, JSON.stringify(done.output));
});

test("a worktree target that changes during native finalization returns target-moved", async () => {
  const { f, run } = await nativeBesideCli();

  const launched = await run();

  assert.equal(launched.output.reason, "native-pending");

  const waved = await run();

  assert.equal(waved.output.reason, "native-pending");
  answer(waved);

  const captured = f.deps.run;

  const snapshot = new Map([
    ["write-tree", gitId("moved-tree-id")],
    ["commit-tree", gitId("moved-snapshot-id")],
    ["diff", "src.ts\0other.ts\0"],
  ]);

  let edited = false;

  // A target edit after the pending replies settle gives Git a new snapshot.
  f.deps.hook = (point) => {
    if (point === "review:after-pending") {
      edited = true;
    }
  };

  f.deps.run = (argv, ...rest) => {
    const stdout = edited ? snapshot.get(argv[1] ?? "") : undefined;

    return stdout === undefined
      ? captured(argv, ...rest)
      : Promise.resolve({ exit: 0, stdout, stderr: "" });
  };

  const moved = await run();

  assert.equal(
    moved.output.reason,
    "target-moved",
    JSON.stringify(moved.output)
  );
});

test("a pending MUST rejection keeps its prompt ID across a native retry on a moved worktree target", async () => {
  const f = await fixture();

  reviewConfig(f, {
    platforms: { codex: { native: ["native"] } },
    code: { targets: 1, rounds: 1 },
  });
  f.caller.host = "codex";
  f.deps.liveness = {};

  // Each checkout edit gives Git a new snapshot of the worktree target.
  let snapshot = gitId("snapshot-1");
  f.deps.run = (argv) => {
    const outputs = new Map([
      ["diff", "src.ts\0"],
      ["write-tree", `tree-${snapshot}`],
      ["commit-tree", snapshot],
      ["rev-parse", gitId("head-id")],
    ]);

    return Promise.resolve({
      exit: 0,
      stdout: outputs.get(argv[1] ?? "") ?? "",
      stderr: "",
    });
  };

  const Pending = withFields({
    pending: listOf(withFields({ replyPath: text, promptPath: text })),
  });

  const run = async () => await f.call("code", "worktree", "low");

  const slot = (value: unknown) =>
    defined(narrow(value, Pending).pending[0], "pending");

  const requestIn = (value: unknown) =>
    defined(requestIds(slot(value))[0], "request");

  const agree = (value: unknown, requestId: string) => {
    fs.writeFileSync(slot(value).replyPath, confirmReply([requestId]));
  };

  const first = await run();

  assert.equal(first.output.reason, "native-pending");
  fs.writeFileSync(
    slot(first.value).replyPath,
    report("src.ts:L1", "Writes are unbounded", "MUST")
  );

  const finding = await run();

  assert.equal(finding.exit, 0, JSON.stringify(finding.output));

  const { review } = narrow(finding.value, withFields({ review: text }));
  const directory = path.join(f.session, ".state/reviews", review);

  // The prompt shows the finding ID; the stored request keeps its hash identity.
  const storedRequestId = () => {
    const newest = fs
      .readdirSync(directory)
      .filter((name) => /^round-\d+$/u.test(name))
      .toSorted((a, b) => Number(a.slice(6)) - Number(b.slice(6)))
      .at(-1);

    return defined(
      readJson(
        path.join(directory, defined(newest), "round.json"),
        withFields({ requests: listOf(withFields({ requestId: text })) })
      ).requests[0],
      "stored request"
    ).requestId;
  };

  await f.add("ruling", {
    subject: `review:${review}:R1-F001`,
    ruling: "rejected",
    rationale: "Captured writes have a bound",
  });

  const second = await run();

  assert.equal(second.output.reason, "native-pending");

  const oldId = requestIn(second.value);
  const oldStored = storedRequestId();

  assert.equal(oldId, "R1-F001");
  agree(second.value, oldId);
  snapshot = gitId("snapshot-2");

  const moved = await run();

  assert.equal(moved.output.reason, "native-pending");
  assert.equal(requestIn(moved.value), oldId);
  assert.notEqual(storedRequestId(), oldStored);
  assert.equal(
    fs.existsSync(path.join(directory, "round-2/findings.json")),
    false
  );
  agree(moved.value, oldId);

  const confirmed = await run();

  assert.equal(confirmed.exit, 0, JSON.stringify(confirmed.output));
  assert.deepEqual(rejectionStates(f, review), ["confirmed"]);
  assert.equal(roundBudget(f, review).state, "optional");
});

test("a moved incomplete round at a zero-round level is refused and keeps its saved round, snapshot and pending payload", async () => {
  const f = await fixture();

  await seedAcceptedCeiling(f);
  seedRound(f, 5);

  const snapshotPath = path.join(f.directory, "round-5", "target.snapshot.md");

  const snapshot = fs.existsSync(snapshotPath)
    ? fs.readFileSync(snapshotPath, "utf-8")
    : null;

  const generations = fs
    .readdirSync(path.join(f.directory, "round-5"))
    .filter((name) => name.startsWith("gen-"));

  const pendingPath = path.join(f.directory, "round-5", "pending.json");

  const pendingEscalation = {
    kind: "escalation",
    by: "tool",
    key: "pending-esc",
    data: { id: "pending-esc", state: "open", summary: "pending" },
  };

  await addRecord(f, pendingEscalation);
  fs.writeFileSync(
    pendingPath,
    JSON.stringify({
      findings: [],
      failed: [],
      escalations: [pendingEscalation],
    })
  );
  const pendingBytes = fs.readFileSync(pendingPath, "utf-8");
  fs.appendFileSync(f.plan, "\n## Moved\nChanged.\n");

  const { output } = await expectCall(f, 4, [
    "review",
    "run",
    f.plan,
    "--kind",
    "plan",
    "--level",
    "low",
    "--host",
    "opencode",
  ]);

  assert.equal(output.reason, "level-unapproved");
  assert.ok(
    narrow(f.read(5, "round.json"), withFields({ roster: listOf(jsonObject) }))
      .roster.length > 0
  );
  assert.equal(
    fs.existsSync(snapshotPath) ? fs.readFileSync(snapshotPath, "utf-8") : null,
    snapshot
  );
  assert.deepEqual(
    fs
      .readdirSync(path.join(f.directory, "round-5"))
      .filter((name) => name.startsWith("gen-")),
    generations
  );
  assert.ok(fs.existsSync(pendingPath));
  assert.equal(fs.readFileSync(pendingPath, "utf-8"), pendingBytes);
  assert.ok(
    !foldLedger(f.session).records.some(
      (row) => row.key === "pending-esc:superseded"
    )
  );
});

test("a moved incomplete round with no live reviewer is refused, names the underfill and keeps its pending payload", async () => {
  const f = await fixture();

  const ruling = await f.add("ruling", {
    subject: `review:${PLAN_REVIEW}:R4-F001`,
    ruling: "accepted",
    fix: "proposed",
    rationale: "Fixed",
  });

  seedCompletedRound(
    f,
    4,
    [seededFinding("R4-F001", "MUST")],
    JSON.stringify([["R4-F001", ruling.seq]]),
    ruling.seq
  );
  seedRound(f, 5);
  const pendingPath = path.join(f.directory, "round-5", "pending.json");

  const pendingEscalation = {
    kind: "escalation",
    by: "tool",
    key: "pending-esc",
    data: { id: "pending-esc", state: "open", summary: "pending" },
  };

  await addRecord(f, pendingEscalation);
  fs.writeFileSync(
    pendingPath,
    JSON.stringify({
      findings: [],
      failed: [],
      escalations: [pendingEscalation],
    })
  );
  const pendingBytes = fs.readFileSync(pendingPath, "utf-8");
  fs.appendFileSync(f.plan, "\n## Moved\nChanged.\n");
  f.deps.liveness = {
    claude: false,
    agy: false,
    codex: false,
    copilot: false,
    opencode: false,
  };

  const { output } = await expectCall(f, 4, [
    "review",
    "run",
    f.plan,
    "--kind",
    "plan",
    "--level",
    "medium",
    "--host",
    "opencode",
  ]);

  assert.equal(output.reason, "level-unapproved");
  assert.match(output.summary, /no live or usable reviewer/iu);
  assert.match(output.summary, /underfill 0\/2 targets/u);
  assert.equal(fs.readFileSync(pendingPath, "utf-8"), pendingBytes);
  assert.ok(
    !foldLedger(f.session).records.some(
      (row) => row.key === "pending-esc:superseded"
    )
  );
});

test("a rerun whose prior snapshot is lost still runs and names no changed headings", async () => {
  const f = await fixture();

  await seedGrantedRerun(f);
  fs.rmSync(path.join(f.directory, "round-2", "target.snapshot.md"));
  scriptDelegate(f, () => CLEAN);
  const third = await f.call();
  assert.equal(third.exit, 0, JSON.stringify(third));
  assert.match(
    narrow(f.read(3, "round.json"), withFields({ scope: text })).scope,
    /^Full review — comparison: sha256:[a-f0-9]{64}$/u
  );
});

test("non-code re-review omits the changed segment without changed headings", async () => {
  for (const [name, edit, expected] of [
    [
      "names changed headings",
      true,
      /^Re-review round 2 \((?<g4>full|narrowed)\) — changed: Fix; comparison: sha256:[a-f0-9]{64}\.\.sha256:[a-f0-9]{64}$/u,
    ],
    [
      "reviews an unchanged target whole, with no changed segment",
      false,
      /^Full review — comparison: sha256:[a-f0-9]{64}$/u,
    ],
  ] as const) {
    const f = await fixture();

    seedCompletedRound(f, 1, []);
    scriptDelegate(f, () => CLEAN);

    if (edit) {
      fs.appendFileSync(f.plan, "\n## Fix\nChanged.\n");
    }

    const second = await f.call();
    assert.equal(second.exit, 0, `${name}: ${JSON.stringify(second)}`);

    const { scope } = narrow(
      f.read(2, "round.json"),
      withFields({ scope: text })
    );

    assert.match(scope, expected, name);
  }
});

test("review run under a sandboxed claude host refuses before it saves a round and launches natively once unsandboxed", async () => {
  const f = await fixture();

  f.caller.host = "claude";
  f.deps.env = { ...f.deps.env, SANDBOX_RUNTIME: "seatbelt" };
  const refused = await f.call();
  assert.equal(refused.exit, 4);
  assert.equal(refused.output.reason, "host-sandboxed");
  assert.match(refused.output.summary, /references\/hosts\/claude\.md/u);
  assert.doesNotMatch(refused.output.summary, /sandbox:\s*false/iu);
  assert.equal(fs.existsSync(path.join(f.session, ".state", "reviews")), false);
  assert.equal(f.launches.length, 0);

  const env = { ...f.deps.env };
  delete env["SANDBOX_RUNTIME"];
  delete env["SANDBOX"];
  f.deps.env = env;
  const rerun = await f.call();
  assert.equal(rerun.exit, 4);
  assert.equal(rerun.output.reason, "native-pending");
  assert.equal(fs.existsSync(path.join(f.session, ".state", "reviews")), true);
});

test("a native-only roster under a sandboxed claude host refuses once --native-failed marks its slot failed", async () => {
  const f = await fixture();

  reviewConfig(f, { platforms: ["claude"] });
  f.caller.host = "claude";
  f.deps.env = { ...f.deps.env, SANDBOX_RUNTIME: "seatbelt" };
  const nativeOnly = await f.call();
  assert.equal(nativeOnly.exit, 4);
  assert.equal(nativeOnly.output.reason, "native-pending");
  assert.equal(fs.existsSync(path.join(f.session, ".state", "reviews")), true);

  fs.rmSync(path.join(f.session, ".state", "reviews"), {
    recursive: true,
    force: true,
  });

  const { output } = await expectCall(f, 4, [
    "review",
    "run",
    f.plan,
    "--kind",
    "plan",
    "--level",
    "low",
    "--host",
    "claude",
    "--native-failed",
    "claude[0]=failed",
  ]);

  assert.equal(output.reason, "host-sandboxed");
  assert.equal(fs.existsSync(path.join(f.session, ".state", "reviews")), false);
});

const WRONG_REVIEW_TARGET =
  "implement code review targets integration, not worktree";

const INTEGRATION_BASE = "c".repeat(40);

const INTEGRATION_HEAD = "d".repeat(40);

const openReviewIntegration = async (f: ReviewFixture) => {
  fs.mkdirSync(integrationDir(f.session), { recursive: true });
  await recordOpened(f, INTEGRATION_BASE);
  await recordLanded(f, "T1", INTEGRATION_HEAD);
};

const assertReviewWarning = (
  f: ReviewFixture,
  result: Awaited<ReturnType<ReviewFixture["call"]>>,
  warning: string | undefined,
  name: string
) => {
  assert.equal(result.exit, 0, `${name}: ${JSON.stringify(result)}`);

  const value = narrow(
    result.value,
    withFields({ findingsFile: text, warning: optional(text) })
  );

  assert.ok(
    fs.existsSync(path.join(f.session, value.findingsFile)),
    `${name}: round persisted findings.json`
  );
  assert.equal(value.warning, warning, name);
};

const worktreeWarningCases: {
  name: string;
  integrate: boolean;
  warning?: string;
}[] = [
  {
    name: "worktree after task integration",
    integrate: true,
    warning: WRONG_REVIEW_TARGET,
  },
  { name: "standalone worktree has none", integrate: false },
];

test("review warning on a worktree target names the wrong target only after task integration", async () => {
  for (const item of worktreeWarningCases) {
    const f = await fixture();

    worktreeRun(f);

    if (item.integrate) {
      await openReviewIntegration(f);
    }

    const result = await f.call("code", "worktree", "low");
    assertReviewWarning(f, result, item.warning, item.name);
  }
});

test("review run refuses a citation that breaks after pending.json and keeps the pending round, also on a retry", async () => {
  const f = await fixture();

  fs.mkdirSync(path.join(f.root, "src"), { recursive: true });
  fs.writeFileSync(
    path.join(f.root, "src", "real.ts"),
    "export const x = 1;\n"
  );
  fs.writeFileSync(f.plan, planSource("See `src/real.ts:1`."));
  f.deps.hook = (point) => {
    if (point === "review:after-pending") {
      fs.writeFileSync(f.plan, planSource("See `src/missing.ts:1`."));
    }
  };

  const duringFinalize = await f.call("plan", f.plan);
  assert.equal(duringFinalize.exit, 4);
  assert.equal(duringFinalize.output.reason, "lint-errors");
  assert.match(duringFinalize.output.summary, /broken-citation/u);
  const pendingPath = path.join(f.directory, "round-1", "pending.json");
  assert.equal(fs.existsSync(pendingPath), true);
  assert.equal(
    narrow(f.read(1, "round.json"), withFields({ generation: numeric }))
      .generation,
    1
  );

  delete f.deps.hook;
  const retry = await f.call("plan", f.plan);
  assert.equal(retry.exit, 4);
  assert.equal(retry.output.reason, "lint-errors");
  assert.equal(fs.existsSync(pendingPath), true);
  assert.equal(
    narrow(f.read(1, "round.json"), withFields({ generation: numeric }))
      .generation,
    1
  );
});

test("an open round whose roster names no model list is refused, and nothing launches with a default model", async () => {
  const f = await fixture();

  f.caller.host = "claude";
  const pending = await f.call();
  assert.equal(pending.output.reason, "native-pending");
  rewriteRound(f, 1, (metadata) => {
    metadata["roster"] = [
      { slot: "agy[0]", platform: "agy", model: "m", reserve: false },
    ];
  });

  const result = await f.call();
  assert.equal(result.output.reason, "review-corrupt");
  assert.deepEqual(f.launches, []);
});

test("a native-pending round resumes when a cited file disappears from an unchanged target", async () => {
  const f = await fixture();

  fs.mkdirSync(path.join(f.root, "src"), { recursive: true });
  const realFile = path.join(f.root, "src", "real.ts");
  fs.writeFileSync(realFile, "export const x = 1;\n");
  fs.writeFileSync(f.plan, planSource("See `src/real.ts:1`."));
  f.caller.host = "claude";
  const pending = await f.call("plan", f.plan);
  assert.equal(pending.exit, 4);
  assert.equal(pending.output.reason, "native-pending");

  fs.rmSync(realFile);

  for (const slot of narrow(
    pending.value,
    withFields({ pending: listOf(withFields({ replyPath: text })) })
  ).pending) {
    fs.writeFileSync(slot.replyPath, CLEAN);
  }

  // The CLI wave call settles the ready replies and finalizes without relinting.
  const resumed = await f.call("plan", f.plan);
  assert.equal(resumed.exit, 0, JSON.stringify(resumed.output));
});
