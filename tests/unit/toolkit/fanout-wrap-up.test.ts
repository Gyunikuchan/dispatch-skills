import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";

import { quotaStore } from "../../../skills/dispatch/scripts/lib/quota-store.ts";
import { readManifest } from "../../../skills/dispatch/scripts/lib/session.ts";
import type {
  DelegateRequest,
  RunOutcome,
} from "../../../skills/dispatch/scripts/platforms/types.ts";
import { wrapUpsOf } from "../../../skills/dispatch/scripts/toolkit/fanout/store.ts";
import { sessionFixture } from "../../helpers/session-world.ts";
import { fanOutcomes, reviewLaunch } from "./helpers/session.ts";
import type { FixtureFanOut } from "./helpers/session.ts";

const UNCAPPED = {
  floorMs: 100,
  peerGraceFactor: 1.5,
  peerGraceMinMs: 20,
};

const POLICY = { ...UNCAPPED, softCapMs: 1000 };

const slot = (
  platform: string,
  model: string | string[] = "good",
  reserve = false,
  native = false
) => ({
  slot: `${platform}[0]`,
  platform,
  index: 0,
  model,
  reserve,
  native,
});

const OK: RunOutcome = { status: "ok", text: "answer", sessionId: null };

const failure = (cls: "timeout" | "empty-output"): RunOutcome => ({
  status: "fail",
  cls,
  detail: cls,
});

const reported = ({ attempt }: { attempt: string }) => ({
  nativeFailures: [{ attempt, reason: "no handle", reasonHash: "h" }],
});

const settle = async () => {
  // oxlint-disable-next-line promise/avoid-new -- yields one macrotask so every pending launch and settlement runs.
  await new Promise((resolve) => {
    setImmediate(resolve);
  });
};

interface Call {
  platform: string;
  model: string | null;
  soft: DelegateRequest["softWrapUp"];
  arms: (number | null)[];
  finish: (outcome: RunOutcome) => Promise<void>;
}

/** A fan-out whose delegate stays pending until the test finishes each launch, under a clock the test sets. */
const harness = () => {
  const f = sessionFixture({ memory: true });
  const clock = { now: 0 };
  const calls: Call[] = [];
  f.deps.clock = () => clock.now;

  // eslint-disable-next-line typescript/promise-function-async -- the fake resolves only when the test says so
  f.deps.delegate = (platform, request) => {
    const arms: (number | null)[] = [];

    const unsubscribe = request.softWrapUp?.subscribe((at) => {
      arms.push(at);
    });

    // oxlint-disable-next-line promise/avoid-new -- externally resolved launch
    return new Promise((resolve) => {
      calls.push({
        platform,
        model: request.model,
        soft: request.softWrapUp,
        arms,
        finish: async (outcome) => {
          unsubscribe?.();
          resolve({ outcome, invocations: [] });
          await settle();
        },
      });
    });
  };

  const dir = path.join(f.session, "round");

  const input = (
    slots: FixtureFanOut["slots"],
    extra: Partial<FixtureFanOut> = {}
  ): FixtureFanOut => ({
    dir,
    slots,
    prompt: "question",
    validate: (text) => ({ ok: true, text }),
    sessionRoot: f.session,
    review: reviewLaunch(f, { wrapUp: POLICY }),
    ...extra,
  });

  const call = (platform: string, model = "good") => {
    const found = calls.find(
      (item) => item.platform === platform && item.model === model
    );

    assert.ok(found, `no launch of ${platform}:${model}`);

    return found;
  };

  const store = () =>
    quotaStore(f.session, readManifest(f.session).repositoryRoot);

  return { f, clock, calls, call, dir, input, store };
};

test("a CLI voice is armed at its soft cap until the share settles, then at the later of floor and grace", async () => {
  const h = harness();

  try {
    const run = fanOutcomes(
      h.input([slot("claude"), slot("agy"), slot("copilot"), slot("codex")]),
      h.f
    );

    await settle();
    h.clock.now = 50;
    await h.call("claude").finish(OK);
    assert.equal(h.call("codex").arms.at(-1), 1000);

    h.clock.now = 55;
    await h.call("agy").finish(OK);
    h.clock.now = 60;
    await h.call("copilot").finish(OK);
    // Peer durations 50, 55 and 60: 60 + 1.5 * 55.
    assert.equal(h.call("codex").arms.at(-1), 142.5);

    h.clock.now = 143;
    h.call("codex").soft?.onOutcome({ state: "triggered" });
    await h.call("codex").finish(OK);
    await run;

    assert.deepEqual(wrapUpsOf(h.dir), {
      "codex[0]": [{ state: "triggered", trigger: "peers", elapsedMs: 143 }],
    });
  } finally {
    h.f.cleanup();
  }
});

test("a native voice counts toward the settled share once its reply on disk is valid", async () => {
  const h = harness();

  try {
    const looks: (() => void)[] = [];
    let stopped = false;

    h.f.deps.every = (run) => {
      looks.push(run);

      return () => {
        stopped = true;
      };
    };

    const input = h.input(
      [
        slot("claude", "good", false, true),
        slot("agy"),
        slot("codex"),
        slot("copilot"),
      ],
      {
        validate: (text) => ({
          ok: text === "answer",
          cls: "refusal",
          reason: "partial",
        }),
      }
    );

    h.f.deps.orchestrator = { platform: "claude" };
    const [native] = await fanOutcomes(input, h.f);
    assert.ok(native?.state === "native");
    fs.writeFileSync(native.replyPath, "answ");

    const run = fanOutcomes(input, h.f);
    await settle();
    h.clock.now = 10;
    await h.call("agy").finish(OK);
    h.clock.now = 20;
    await h.call("codex").finish(OK);
    // 2 of 4 settled: the partial reply counts as running.
    assert.equal(h.call("copilot").arms.at(-1), 1000);

    h.clock.now = 30;
    fs.writeFileSync(native.replyPath, "answer");
    assert.equal(looks.length, 1);
    looks[0]?.();
    // 3 of 4: the grace 1.5 * 15 from 30 ends before the floor.
    assert.equal(h.call("copilot").arms.at(-1), 100);

    await h.call("copilot").finish(OK);
    await run;
    assert.equal(stopped, true);
  } finally {
    h.f.cleanup();
  }
});

test("a failed native voice that a later call relaunches on another host counts as running", async () => {
  const h = harness();

  try {
    h.f.deps.orchestrator = { platform: "codex" };

    const input = h.input([
      slot("codex", "native", false, true),
      { ...slot("codex"), slot: "codex[1]", index: 1 },
      slot("agy"),
      slot("copilot"),
    ]);

    const [nativeOnly, nativeFirst] = await fanOutcomes(input, h.f);
    assert.ok(nativeOnly?.state === "native");
    assert.ok(nativeFirst?.state === "native");

    const second = fanOutcomes({ ...input, ...reported(nativeOnly) }, h.f);
    await settle();
    await h.call("agy").finish(OK);
    await h.call("copilot").finish(OK);
    const [failed] = await second;
    assert.equal(failed?.state, "failed");

    h.f.deps.orchestrator = { platform: "opencode" };
    const third = fanOutcomes({ ...input, ...reported(nativeFirst) }, h.f);
    await settle();
    // 2 of 4 settled, so only the soft cap stops the fallback.
    assert.equal(h.call("codex").arms.at(-1), 1000);
    await h.call("codex").finish(OK);
    const [relaunched] = await third;
    assert.equal(relaunched?.state, "native");
  } finally {
    h.f.cleanup();
  }
});

test("the share arms every straggler once, from the moment it was reached", async () => {
  const h = harness();
  const models = ["m0", "m1", "m2", "m3", "m4", "m5", "m6", "m7"];

  try {
    const run = fanOutcomes(
      h.input(
        models.map((model, index) => ({
          ...slot("codex", model),
          slot: `codex[${index}]`,
          index,
        })),
        {
          review: reviewLaunch(h.f, { wrapUp: UNCAPPED }),
        }
      ),
      h.f
    );

    await settle();

    for (const [index, model] of models.slice(0, 6).entries()) {
      assert.equal(h.call("codex", "m7").arms.at(-1), null, `${index} settled`);
      h.clock.now = 200 + index;
      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential fixture steps
      await h.call("codex", model).finish(OK);
    }

    // The sixth settlement at 205, plus 1.5 * the median duration 202.5.
    assert.equal(h.call("codex", "m6").arms.at(-1), 508.75);
    assert.equal(h.call("codex", "m7").arms.at(-1), 508.75);
    h.clock.now = 400;
    await h.call("codex", "m6").finish(OK);
    assert.equal(h.call("codex", "m7").arms.at(-1), 508.75);
    await h.call("codex", "m7").finish(OK);
    await run;
  } finally {
    h.f.cleanup();
  }
});

test("a round of three or fewer voices, or one whose peers all failed, arms only a configured cap", async () => {
  for (const [slots, finished, policy] of [
    [[slot("codex")], [], POLICY],
    [[slot("agy"), slot("codex")], [OK], UNCAPPED],
    [[slot("claude"), slot("agy"), slot("codex")], [OK, OK], UNCAPPED],
    [
      [slot("claude"), slot("agy"), slot("copilot"), slot("codex")],
      [failure("timeout"), failure("timeout"), failure("timeout")],
      UNCAPPED,
    ],
  ] as const) {
    const h = harness();

    try {
      const run = fanOutcomes(
        h.input(slots, { review: reviewLaunch(h.f, { wrapUp: policy }) }),
        h.f
      );

      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential fixture steps
      await settle();

      for (const [index, outcome] of finished.entries()) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- sequential fixture steps
        await h.call(slots[index]?.platform ?? "").finish(outcome);
      }

      assert.equal(
        h.call("codex").arms.at(-1),
        "softCapMs" in policy ? policy.softCapMs : null
      );
      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential fixture steps
      await h.call("codex").finish(OK);
      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential fixture steps
      await run;
    } finally {
      h.f.cleanup();
    }
  }
});

test("each cascade attempt starts its own clock and records its own skip or trigger", async () => {
  const h = harness();

  try {
    const run = fanOutcomes(h.input([slot("agy", ["a", "b"])]), h.f);
    await settle();
    h.clock.now = 30;
    h.call("agy", "a").soft?.onOutcome({
      state: "skipped",
      reason: "session-not-nameable",
    });
    h.clock.now = 200;
    await h.call("agy", "a").finish(failure("timeout"));
    assert.equal(h.call("agy", "b").arms.at(-1), 1200);
    h.clock.now = 1200;
    h.call("agy", "b").soft?.onOutcome({ state: "triggered" });
    await h.call("agy", "b").finish(OK);
    await run;

    assert.deepEqual(wrapUpsOf(h.dir), {
      "agy[0]": [
        {
          state: "skipped",
          reason: "session-not-nameable",
          trigger: "soft-cap",
          elapsedMs: 30,
        },
        { state: "triggered", trigger: "soft-cap", elapsedMs: 1000 },
      ],
    });
  } finally {
    h.f.cleanup();
  }
});

test("a launched reserve joins from its own start, and a peer duration runs from its slot's first launch", async () => {
  const h = harness();

  try {
    const run = fanOutcomes(
      h.input([
        slot("agy", ["a", "b"]),
        slot("claude"),
        slot("codex"),
        slot("opencode"),
        slot("copilot", "good", true),
      ]),
      h.f
    );

    await settle();
    h.clock.now = 40;
    await h.call("agy", "a").finish(failure("timeout"));
    h.clock.now = 70;
    await h.call("opencode").finish(OK);
    h.clock.now = 80;
    await h.call("agy", "b").finish(OK);
    h.clock.now = 90;
    await h.call("claude").finish(failure("timeout"));
    // The reserve took claude's slot at 90.
    assert.equal(h.call("copilot").arms.at(-1), 1090);
    h.clock.now = 100;
    await h.call("codex").finish(OK);
    // Durations 70, 80 (agy, both attempts) and 100: 100 + 1.5 * 80.
    assert.equal(h.call("copilot").arms.at(-1), 220);
    await h.call("copilot").finish(OK);
    await run;
  } finally {
    h.f.cleanup();
  }
});

test("without a policy no launch carries a wrap-up signal", async () => {
  const h = harness();

  try {
    const run = fanOutcomes(
      h.input([slot("codex")], { review: reviewLaunch(h.f) }),
      h.f
    );

    await settle();
    assert.equal(h.call("codex").soft, undefined);
    await h.call("codex").finish(OK);
    await run;
  } finally {
    h.f.cleanup();
  }
});

test("an attempt that fails after its early wrap-up is not counted by the round breaker", async () => {
  for (const early of [true, false]) {
    const h = harness();

    try {
      const run = fanOutcomes(h.input([slot("codex")]), h.f);

      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential fixture steps
      await settle();

      if (early) {
        h.call("codex").soft?.onOutcome({ state: "triggered" });
      }

      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential fixture steps
      await h.call("codex").finish(failure("timeout"));
      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential fixture steps
      await run;

      assert.equal(
        h.store().deadClis({ platform: "codex", slot: "codex[0]" }).length,
        early ? 0 : 1
      );
    } finally {
      h.f.cleanup();
    }
  }
});

test("a native slot's CLI fallback that fails after its early wrap-up is not counted by the attempt breaker", async () => {
  for (const early of [true, false]) {
    const h = harness();

    try {
      h.f.deps.orchestrator = { platform: "codex" };
      const input = h.input([slot("codex")]);

      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential fixture steps
      const [pending] = await fanOutcomes(input, h.f);
      assert.ok(pending?.state === "native");
      assert.ok(fs.existsSync(pending.promptPath));

      h.f.deps.orchestrator = { platform: "opencode" };

      const run = fanOutcomes({ ...input, ...reported(pending) }, h.f);

      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential fixture steps
      await settle();

      if (early) {
        h.call("codex").soft?.onOutcome({ state: "triggered" });
      }

      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential fixture steps
      await h.call("codex").finish(failure("empty-output"));
      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential fixture steps
      await run;

      assert.equal(
        h.store().emptyOutputs({ platform: "codex", model: "good" }).length,
        early ? 0 : 1
      );
    } finally {
      h.f.cleanup();
    }
  }
});
