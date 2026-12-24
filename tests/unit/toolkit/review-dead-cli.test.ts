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
import { foldLedger } from "../../../skills/dispatch/scripts/toolkit/ledger.ts";
import { admission } from "../../../skills/dispatch/scripts/toolkit/review-admission.ts";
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
import { recordOpened, integrationDir } from "../../helpers/ledger-setup.ts";
import {
  CLEAN,
  CONTEXT_MAP,
  designSource,
  fixture,
  report,
} from "../../helpers/review-fixture.ts";
import { callTool, expectCall } from "../../helpers/session-call.ts";
import { roundCheck, script, roomy } from "./helpers/review-rounds.ts";
import type { RoundFixture } from "./helpers/review-rounds.ts";
import { patchManifest } from "./helpers/session.ts";

// SECTION: Dead-CLI breaker

// The quota store checks the manifest's repository root against the canonical root.
const canonicalQuotaRoot = (f: RoundFixture) => {
  patchManifest(f.session, {
    repositoryRoot: canonicalRepositoryRoot(f.root),
  });
};

// claude returns no output on every alias; every other provider reports one defect per step.
const deadClaude = (
  f: RoundFixture,
  step: () => number,
  providers = ["claude", "agy", "copilot"]
) => {
  canonicalQuotaRoot(f);
  roomy(f, providers);
  script(f, (platform) =>
    platform === "claude" ? "" : report("§ Work", `Defect ${step()}`, "SHOULD")
  );
};

// One review round: run it and report which providers launched and the summary.
const deadRound = async (f: RoundFixture, pins?: string) => {
  f.launches.length = 0;

  const { output } = await expectCall(f, 0, [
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
    summary: output.summary,
  };
};

// Accepting the round's finding and editing the plan makes the next round a full re-review of every target.
const settleRound = async (f: RoundFixture, step: number) => {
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
const deadCliVerdicts = (f: RoundFixture) =>
  readDb(f.session, (db) => listDocs(db, "dead_cli", ".state/quota/dead-cli/"))
    .length;

test("dead-CLI breaker routes round 3 to the reserve", async () => {
  const f = await fixture();
  let step = 0;
  deadClaude(f, () => step);

  try {
    const claudeLaunches: number[] = [];
    const reserveLaunches: number[] = [];

    for (step = 1; step <= 3; step += 1) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
      const { providers, summary } = await deadRound(f);
      claudeLaunches.push(count(providers, "claude"));
      reserveLaunches.push(count(providers, "copilot"));
      // The routed round launches no claude, so only the summary shows why the reserve answers.
      assert.match(
        summary,
        step < 3
          ? /; fallback claude\[0\]: \S+ took over from \S+ \(/u
          : /; fallback claude\[0\]: \S+ took over from \S+ \(dead-cli-breaker\)/u
      );

      if (step < 3) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
        await settleRound(f, step);
      }
    }

    assert.deepEqual(claudeLaunches, [1, 1, 0]);
    assert.deepEqual(reserveLaunches, [1, 1, 1]);
    // Only the two full-cascade rounds write verdicts; the routed round writes none.
    assert.equal(deadCliVerdicts(f), 2);
  } finally {
    f.cleanup();
  }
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

  const note = /; fallback claude\[0\]: fake took over from fake \(/u;

  const taken = [
    { slot: "claude[0]", by: { platform: "codex", model: "fake" } },
  ];

  const reported = ({ value }: Awaited<ReturnType<typeof call>>) =>
    value.fallbacks.map(({ slot, by }) => ({ slot, by }));

  try {
    const launched = await call();
    assert.equal(launched.output.reason, "native-pending");
    assert.match(launched.output.summary, note);
    assert.deepEqual(reported(launched), taken);

    fs.writeFileSync(
      defined(launched.value.pending?.[0]).replyPath,
      report("§ Work", "Reserve defect", "SHOULD")
    );
    const settled = await call();
    assert.equal(settled.exit, 0, JSON.stringify(settled.output));
    assert.match(settled.output.summary, note);
    assert.deepEqual(reported(settled), taken);
  } finally {
    f.cleanup();
  }
});

test("dead-CLI breaker is bypassed in round 3 by pins naming the target", async () => {
  const f = await fixture();
  let step = 0;
  deadClaude(f, () => step);

  try {
    for (step = 1; step <= 2; step += 1) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
      await deadRound(f);
      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
      await settleRound(f, step);
    }

    const pinned = await deadRound(f, "(claude, agy)");
    assert.equal(count(pinned.providers, "claude"), 1);
  } finally {
    f.cleanup();
  }
});

test("dead-CLI breaker holds in a later review", async () => {
  const f = await fixture();
  let step = 0;
  deadClaude(f, () => step);

  try {
    for (step = 1; step <= 3; step += 1) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
      await deadRound(f);

      if (step < 3) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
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
  } finally {
    f.cleanup();
  }
});

// SECTION: Dead-slot coverage

// A code-integration review of three reviewers with no reserve: the `silent` providers (default `agy`) return no output, so its breaker opens once two rounds failed it.
const deadCoverage = async (
  rounds: number,
  silent = ["agy"],
  providers = ["claude", "agy", "codex"]
) => {
  const f = await fixture();

  fs.writeFileSync(
    path.join(f.deps.skillRoot, "config.jsonc"),
    JSON.stringify({
      reasoning: Object.fromEntries(
        providers.map((provider) => [
          provider,
          { targets: [{ low: { model: "fake" } }] },
        ])
      ),
      phases: {
        "plan-review": {
          targets: { low: 0, medium: 2 },
          rounds: { low: 0, medium: 6 },
        },
        "code-review": { targets: { low: 3 }, rounds: { low: rounds } },
      },
    })
  );

  fs.mkdirSync(integrationDir(f.session), { recursive: true });

  await recordOpened(f, "a".repeat(40));

  await appendRecords(
    f.session,
    {
      kind: "integrate",
      by: "tool",
      key: "integrate:done:T1",
      data: { phase: "done", task: "T1", commit: "b".repeat(40) },
    },
    f.deps
  );

  let head = "head-0";

  // eslint-disable-next-line typescript/promise-function-async -- mock returns a Promise; async would require a no-op await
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

  script(f, (platform) => replies.get(platform) ?? CLEAN);

  canonicalQuotaRoot(f);
  const review = "code-integration";
  let round = 0;

  return {
    f,
    replies,
    // One review round on a new head; reports which providers launched.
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

  try {
    await reachDeadContinuation(d, "CONSIDER");
    const third = await d.run();
    assert.equal(third.result.exit, 0, JSON.stringify(third.result.output));
    assert.deepEqual(third.platforms, ["claude"]);
    assert.match(d.round(3).scope, /^Re-review round 3 \(narrowed\)/u);
    assert.equal(d.round(3).coverage, undefined);
    assert.ok(
      third.result.output.summary.includes(
        `${deadSlot(d)} skipped (dead-cli-breaker)`
      ),
      third.result.output.summary
    );

    // A skipped slot stays open, so the decision that delivery reads is unchanged.
    assert.ok(
      third.result.output.summary.includes(
        `coverage majority, open: ${deadSlot(d)}`
      ),
      third.result.output.summary
    );
  } finally {
    d.f.cleanup();
  }
});

test("coverage: a dead slot first in the previous roster is not the narrowed target", async () => {
  const d = await deadCoverage(6, ["agy"], ["agy", "claude", "codex"]);

  try {
    await reachDeadContinuation(d, "CONSIDER");
    assert.equal(
      d.round(2).roster.find((slot) => !slot.reserve)?.platform,
      "agy"
    );
    const third = await d.run();
    assert.equal(third.result.exit, 0, JSON.stringify(third.result.output));
    assert.deepEqual(third.platforms, ["claude"]);
    assert.match(d.round(3).scope, /^Re-review round 3 \(narrowed\)/u);
  } finally {
    d.f.cleanup();
  }
});

test("coverage: a decisive finding keeps the full roster while the dead slot is skipped from coverage", async () => {
  const d = await deadCoverage(6);

  try {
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
      third.result.output.summary.includes(
        `${deadSlot(d)} skipped (dead-cli-breaker)`
      ),
      third.result.output.summary
    );
  } finally {
    d.f.cleanup();
  }
});

test("coverage: past the cap a dead slot admits no free or granted coverage round", async () => {
  const d = await deadCoverage(2);

  try {
    const first = await d.run();
    assert.equal(first.result.exit, 0);

    const second = await d.run();
    assert.equal(second.result.exit, 0, JSON.stringify(second.result.output));
    assert.deepEqual(second.platforms, ["agy"]);

    const budget = () =>
      admission(d.f.session, foldLedger(d.f.session), "code-integration")
        .budget;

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
  } finally {
    d.f.cleanup();
  }
});

test("coverage: when every open slot is dead and the decision is user, past the cap the round asks for the user's accept", async () => {
  // Only claude completes, so two dead slots leave no coverage majority.
  const d = await deadCoverage(2, ["agy", "codex"]);

  try {
    const first = await d.run();
    assert.equal(first.result.exit, 0, JSON.stringify(first.result.output));

    const second = await d.run();
    assert.equal(second.result.exit, 0, JSON.stringify(second.result.output));
    assert.deepEqual(second.platforms, ["agy", "codex"]);

    const stopped = await d.run();
    assert.equal(stopped.result.output.reason, "coverage-decision");
    assert.match(stopped.result.output.summary, /accept/u);
    assert.deepEqual(stopped.platforms, []);
  } finally {
    d.f.cleanup();
  }
});
