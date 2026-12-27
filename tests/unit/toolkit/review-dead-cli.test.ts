import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";

import {
  listDocs,
  readDb,
} from "../../../skills/dispatch/scripts/lib/session-db.ts";
import { canonicalRepositoryRoot } from "../../../skills/dispatch/scripts/lib/session.ts";
import { appendRecords } from "../../../skills/dispatch/scripts/toolkit/ledger-append.ts";
import { coverageBreakerNote } from "../../../skills/dispatch/scripts/toolkit/review-notices.ts";
import {
  defined,
  jsonObject,
  listOf,
  narrow,
  optional,
  readJson,
  text,
  withFields,
} from "../../helpers/guards.ts";
import {
  recordOpened,
  integrationDir,
  recordLanded,
} from "../../helpers/ledger-setup.ts";
import { scriptDelegate } from "../../helpers/reporting-delegate.ts";
import {
  CLEAN,
  CONTEXT_MAP,
  designSource,
  fixture,
  report,
  reviewConfig,
} from "../../helpers/review-fixture.ts";
import type { ReviewFixture } from "../../helpers/review-fixture.ts";
import { callTool, expectCall } from "../../helpers/session-call.ts";
import { roundCheck, roundBudget } from "./helpers/review-rounds.ts";
import { patchManifest } from "./helpers/session.ts";

// SECTION: Dead-CLI breaker

// The quota store checks the manifest's repository root against the canonical root.
const canonicalQuotaRoot = (f: ReviewFixture) => {
  patchManifest(f.session, {
    repositoryRoot: canonicalRepositoryRoot(f.root),
  });
};

const deadClaude = (
  f: ReviewFixture,
  step: () => number,
  providers = ["claude", "agy", "copilot"]
) => {
  canonicalQuotaRoot(f);
  reviewConfig(f, { platforms: providers, plan: { rounds: 6 } });
  scriptDelegate(f, (platform) =>
    platform === "claude" ? "" : report("§ Work", `Defect ${step()}`, "SHOULD")
  );
};

const deadRound = async (f: ReviewFixture, pins?: string) => {
  f.launches.length = 0;

  const { value } = await expectCall(f, 0, [
    "review",
    "run",
    f.plan,
    "--kind",
    "plan",
    "--level",
    "medium",
    "--host",
    "opencode",
    ...(pins === undefined ? [] : ["--pins", pins]),
  ]);

  return {
    providers: f.launches.map((launch) => launch.platform),
    printed: JSON.stringify(value),
    fallbacks: narrow(
      value,
      withFields({
        fallbacks: optional(
          listOf(
            withFields({
              slot: text,
              failed: listOf(withFields({ reason: text })),
            })
          )
        ),
      })
    ).fallbacks,
  };
};

/** How often a message names the recovery from the dead-CLI breaker. */
const recoveries = (message: string) =>
  message.split("session quota-reprobe").length - 1;

// Accepting the round's finding and editing the plan makes the next round a full re-review of every target.
const settleRound = async (f: ReviewFixture, step: number) => {
  await f.add("ruling", {
    subject: `review:plan-work.plan:R${step}-F001`,
    ruling: "accepted",
    fix: "proposed",
    rationale: "Fixed",
  });
  fs.appendFileSync(f.plan, `\n## Fix ${step}\nChanged.\n`);
};

const count = (platforms: readonly string[], platform: string) =>
  platforms.filter((name) => name === platform).length;

// The round-level breaker keeps one verdict row per voice call under each physical slot's key.
const deadCliVerdicts = (f: ReviewFixture) =>
  readDb(f.session, (db) => listDocs(db, "dead_cli", ".state/quota/dead-cli/"))
    .length;

test("dead-CLI breaker routes round 3 to the reserve", async () => {
  const f = await fixture();
  let step = 0;
  deadClaude(f, () => step);

  const claudeLaunches: number[] = [];
  const reserveLaunches: number[] = [];

  for (step = 1; step <= 3; step += 1) {
    const { providers, printed, fallbacks } = await deadRound(f);
    claudeLaunches.push(count(providers, "claude"));
    reserveLaunches.push(count(providers, "copilot"));
    assert.equal(recoveries(printed), step < 3 ? 0 : 1, printed);
    // The routed round launches no claude, so only the fallback shows why the reserve answers.
    const fallback = defined(fallbacks?.[0]);
    assert.equal(fallback.slot, "claude[0]");
    assert.equal(
      fallback.failed.some(({ reason }) => reason === "dead-cli-breaker"),
      step === 3
    );

    if (step < 3) {
      await settleRound(f, step);
    }
  }

  assert.deepEqual(claudeLaunches, [1, 1, 0]);
  assert.deepEqual(reserveLaunches, [1, 1, 1]);
  // Only the two full-cascade rounds write verdicts; the routed round writes none.
  assert.equal(deadCliVerdicts(f), 2);
});

test("a host reserve reports the failed CLI model while it is pending and after it answers", async () => {
  const f = await fixture();
  deadClaude(f, () => 1, ["claude", "agy", "codex"]);

  const call = async () => {
    const { exit, output, value } = await callTool(f, [
      "review",
      "run",
      f.plan,
      "--kind",
      "plan",
      "--level",
      "medium",
      "--host",
      "codex",
    ]);

    return {
      exit,
      output,
      value: narrow(
        value,
        withFields({
          pending: optional(listOf(withFields({ replyPath: text }))),
          fallbacks: listOf(withFields({ slot: text, by: jsonObject })),
        })
      ),
    };
  };

  const taken = [
    { slot: "claude[0]", by: { platform: "codex", model: "fake" } },
  ];

  const reported = ({ value }: Awaited<ReturnType<typeof call>>) =>
    value.fallbacks.map(({ slot, by }) => ({ slot, by }));

  const launched = await call();
  assert.equal(launched.output.reason, "native-pending");
  assert.deepEqual(reported(launched), taken);

  fs.writeFileSync(
    defined(launched.value.pending?.[0]).replyPath,
    report("§ Work", "Reserve defect", "SHOULD")
  );
  const settled = await call();
  assert.equal(settled.exit, 0, JSON.stringify(settled.output));
  assert.deepEqual(reported(settled), taken);
});

test("a tripped slot with no fallback names the recovery, also when every slot fails", async () => {
  for (const othersAnswer of [true, false]) {
    const f = await fixture();
    let step = 0;
    deadClaude(f, () => step, ["claude", "agy"]);

    for (step = 1; step <= 2; step += 1) {
      const { printed } = await deadRound(f);
      assert.equal(recoveries(printed), 0);
      await settleRound(f, step);
    }

    if (!othersAnswer) {
      scriptDelegate(f, () => "");
    }

    const { output, value } = await f.call();

    assert.equal(output.ok, othersAnswer);

    if (!othersAnswer) {
      assert.equal(output.reason, "review-failed");
    }

    const printed = JSON.stringify(value);
    assert.equal(recoveries(printed), 1, printed);
  }
});

test("a native-pending round names the recovery for its tripped slot", async () => {
  const f = await fixture();
  let step = 0;
  deadClaude(f, () => step, ["claude", "agy", "codex"]);

  for (step = 1; step <= 3; step += 1) {
    const call = async () =>
      await callTool(f, [
        "review",
        "run",
        f.plan,
        "--kind",
        "plan",
        "--level",
        "medium",
        "--host",
        "codex",
      ]);

    const launched = await call();
    assert.equal(launched.output.reason, "native-pending");
    assert.equal(recoveries(JSON.stringify(launched.value)), step < 3 ? 0 : 1);

    const { pending, note } = narrow(
      launched.value,
      withFields({
        note: text,
        pending: listOf(withFields({ replyPath: text })),
      })
    );

    assert.equal(recoveries(note), step < 3 ? 0 : 1);

    fs.writeFileSync(
      defined(pending[0]).replyPath,
      report("§ Work", `Reserve defect ${step}`, "SHOULD")
    );

    if (step < 3) {
      const settled = await call();
      assert.equal(settled.exit, 0);
      await settleRound(f, step);
    }
  }
});

test("dead-CLI breaker is bypassed in round 3 by pins naming the target", async () => {
  const f = await fixture();
  let step = 0;
  deadClaude(f, () => step);

  for (step = 1; step <= 2; step += 1) {
    await deadRound(f);
    await settleRound(f, step);
  }

  const pinned = await deadRound(f, "(claude, agy)");
  assert.equal(count(pinned.providers, "claude"), 1);
});

test("dead-CLI breaker holds in a later review", async () => {
  const f = await fixture();
  let step = 0;
  deadClaude(f, () => step);

  for (step = 1; step <= 3; step += 1) {
    await deadRound(f);

    if (step < 3) {
      await settleRound(f, step);
    }
  }

  assert.equal(deadCliVerdicts(f), 2);

  const design = f.artifact(
    "strategy.design.md",
    designSource("A boundary.", "Strategy")
  );

  f.artifact("strategy.design.context.md", CONTEXT_MAP);
  f.launches.length = 0;
  const second = await f.call("design", design);

  assert.equal(second.exit, 0, JSON.stringify(second.output));
  assert.deepEqual(f.launches.map((launch) => launch.platform).toSorted(), [
    "agy",
    "copilot",
  ]);
});

test("a coverage gate past the ceiling names no recovery", () => {
  const closed = { live: [], skipped: ["agy[0]"] };

  assert.equal(recoveries(coverageBreakerNote(closed, false)), 1);
  assert.equal(coverageBreakerNote(closed, true), "");
});

// SECTION: Dead-slot coverage

// A code-integration review of three reviewers with no reserve: the `silent` providers (default `agy`) return no output, so its breaker opens once two rounds failed it.
const deadCoverage = async (
  rounds: number,
  silent = ["agy"],
  providers = ["claude", "agy", "codex"]
) => {
  const f = await fixture();

  reviewConfig(f, { platforms: providers, code: { targets: 3, rounds } });

  fs.mkdirSync(integrationDir(f.session), { recursive: true });

  await recordOpened(f, "a".repeat(40));

  await recordLanded(f, "T1", "b".repeat(40));

  let head = "head-0";

  f.deps.run = (argv) =>
    Promise.resolve({
      exit: 0,
      stdout: (() => {
        if (argv[1] === "rev-parse") {
          return head;
        }

        return argv[1] === "diff" ? "src/a.ts\0" : "";
      })(),
      stderr: "",
    });

  const replies = new Map<string, string>(
    silent.map((provider) => [provider, ""])
  );

  scriptDelegate(f, (platform) => replies.get(platform) ?? CLEAN);

  canonicalQuotaRoot(f);
  const review = "code-integration";
  let round = 0;

  return {
    f,
    replies,
    run: async () => {
      round += 1;
      head = `head-${round}`;
      f.launches.length = 0;
      const result = await f.call("code", "integration", "low");

      return {
        result,
        platforms: f.launches.map((launch) => launch.platform).toSorted(),
      };
    },
    accept: async (id: string) =>
      await f.add("ruling", {
        subject: `review:${review}:${id}`,
        ruling: "accepted",
        fix: "proposed",
        rationale: "Fixed",
      }),
    round: (number: number) =>
      narrow(
        readJson(
          path.join(
            f.session,
            ".state/reviews",
            review,
            `round-${number}`,
            "round.json"
          ),
          jsonObject
        ),
        roundCheck
      ),
  };
};

type DeadCoverage = Awaited<ReturnType<typeof deadCoverage>>;

// Rounds 1 and 2 fail `agy` as the whole-target runs that make it a rerun, and round 2 reports `severity` for the accepted fix; round 3 follows that fix.
const reachDeadContinuation = async (d: DeadCoverage, severity: string) => {
  d.replies.set(
    "claude",
    report("src/a.ts:L3", "Retries never stop", "SHOULD")
  );
  const first = await d.run();

  assert.equal(first.result.exit, 0);
  await d.accept("R1-F001");
  d.replies.set("claude", report("src/a.ts:L9", "Name is vague", severity));

  const second = await d.run();

  assert.equal(second.result.exit, 0, JSON.stringify(second.result.output));
  await d.accept("R2-F001");
  d.replies.delete("claude");
};

const deadSlot = (d: DeadCoverage) =>
  defined(
    d.round(1).roster.find((slot) => slot.platform === "agy"),
    "dead slot"
  ).slot;

test("coverage: a continuation whose only open slot is dead runs the narrowed live target and names the skipped slot", async () => {
  const d = await deadCoverage(6);

  await reachDeadContinuation(d, "CONSIDER");
  const third = await d.run();
  assert.equal(third.result.exit, 0, JSON.stringify(third.result.output));
  assert.deepEqual(third.platforms, ["claude"]);
  assert.match(d.round(3).scope, /^Re-review round 3 \(narrowed\)/u);
  assert.equal(d.round(3).coverage, undefined);
  assert.ok(
    JSON.stringify(third.result.value).includes(
      `${deadSlot(d)} skipped (dead-cli-breaker)`
    ),
    JSON.stringify(third.result.value)
  );

  assert.equal(recoveries(JSON.stringify(third.result.value)), 1);

  // A skipped slot stays open, so the decision that delivery reads is unchanged.
  assert.ok(
    JSON.stringify(third.result.value).includes(
      `coverage majority, open: ${deadSlot(d)}`
    ),
    JSON.stringify(third.result.value)
  );
});

test("coverage: a dead slot first in the previous roster is not the narrowed target", async () => {
  const d = await deadCoverage(6, ["agy"], ["agy", "claude", "codex"]);

  await reachDeadContinuation(d, "CONSIDER");
  assert.equal(
    d.round(2).roster.find((slot) => !slot.reserve)?.platform,
    "agy"
  );
  const third = await d.run();
  assert.equal(third.result.exit, 0, JSON.stringify(third.result.output));
  assert.deepEqual(third.platforms, ["claude"]);
  assert.match(d.round(3).scope, /^Re-review round 3 \(narrowed\)/u);
});

test("coverage: a decisive finding keeps the full roster while the dead slot is skipped from coverage", async () => {
  const d = await deadCoverage(6);

  await reachDeadContinuation(d, "SHOULD");
  const third = await d.run();
  assert.equal(third.result.exit, 0, JSON.stringify(third.result.output));
  assert.deepEqual(third.platforms, ["claude", "codex"]);
  assert.deepEqual(
    d.round(3).roster.map((slot) => slot.platform),
    ["claude", "agy", "codex"]
  );
  assert.match(d.round(3).scope, /^Re-review round 3 \(full\)/u);
  assert.equal(d.round(3).coverage, undefined);
  assert.ok(
    JSON.stringify(third.result.value).includes(
      `${deadSlot(d)} skipped (dead-cli-breaker)`
    ),
    JSON.stringify(third.result.value)
  );
});

test("coverage: past the cap a dead slot admits no free or granted coverage round", async () => {
  const d = await deadCoverage(2);

  const first = await d.run();
  assert.equal(first.result.exit, 0);

  const second = await d.run();
  assert.equal(second.result.exit, 0, JSON.stringify(second.result.output));
  assert.deepEqual(second.platforms, ["agy"]);

  const budget = () => roundBudget(d.f, "code-integration");

  assert.equal(budget().state, "optional");

  await appendRecords(
    d.f.session,
    {
      kind: "escalation",
      by: "user",
      quote: "one more try",
      key: "coverage:code-integration:1",
      data: {
        id: "coverage:code-integration:1",
        state: "resolved",
        summary: "grant: platform restored",
      },
    },
    d.f.deps
  );

  const { state, coverage } = budget();

  assert.equal(state, "optional", "a grant admits no dead slot");
  assert.equal(coverage?.state === "readable" && coverage.use, undefined);
});

test("coverage: when every open slot is dead and the decision is user, past the cap the round asks for the user's accept", async () => {
  // Only claude completes, so two dead slots leave no coverage majority.
  const d = await deadCoverage(2, ["agy", "codex"]);

  const first = await d.run();
  assert.equal(first.result.exit, 0, JSON.stringify(first.result.output));

  const second = await d.run();
  assert.equal(second.result.exit, 0, JSON.stringify(second.result.output));
  assert.deepEqual(second.platforms, ["agy", "codex"]);

  const stopped = await d.run();
  assert.equal(stopped.result.output.reason, "coverage-decision");
  assert.match(stopped.result.output.summary, /accept/u);
  assert.deepEqual(stopped.platforms, []);
  assert.equal(recoveries(stopped.result.output.summary), 1);
  assert.match(stopped.result.output.summary, /a grant runs no round/u);
});
