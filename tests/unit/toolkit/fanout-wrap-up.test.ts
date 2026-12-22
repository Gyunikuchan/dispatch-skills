import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";

import {
  readDeadCliBreaker,
  readEmptyOutputBreaker,
} from "../../../skills/dispatch/scripts/lib/quota-store.ts";
import { readManifest } from "../../../skills/dispatch/scripts/lib/session.ts";
import type {
  DelegateRequest,
  RunOutcome,
} from "../../../skills/dispatch/scripts/platforms/types.ts";
import { H } from "../../../skills/dispatch/scripts/policy/quota.ts";
import { fanOut } from "../../../skills/dispatch/scripts/toolkit/fanout.ts";
import { wrapUpsOf } from "../../../skills/dispatch/scripts/toolkit/fanout/state.ts";
import type { FanOutInput } from "../../../skills/dispatch/scripts/toolkit/fanout/state.ts";
import { sessionFixture } from "./helpers/session.ts";

const POLICY = {
  floorMs: 100,
  softCapMs: 1000,
  peerGraceFactor: 1.5,
  peerGraceMinMs: 20,
};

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
    slots: FanOutInput["slots"],
    extra: Partial<FanOutInput> = {}
  ): FanOutInput => ({
    dir,
    slots,
    prompt: "question",
    validate: (text) => ({ ok: true, text }),
    sessionRoot: f.session,
    quota: {
      schemaVersion: 1,
      policyVersion: 1,
      decidedAt: 0,
      decisions: [],
    },
    wrapUp: POLICY,
    ...extra,
  });

  const call = (platform: string, model = "good") => {
    const found = calls.find(
      (item) => item.platform === platform && item.model === model
    );

    assert.ok(found, `no launch of ${platform}:${model}`);

    return found;
  };

  const store = () => ({
    sessionDir: f.session,
    repositoryRoot: readManifest(f.session).repositoryRoot,
    bucketWidth: H,
  });

  return { f, clock, calls, call, dir, input, store };
};

test("a CLI voice is armed at its soft cap until every peer settles, then at the later of floor and grace", async () => {
  const h = harness();

  try {
    const run = fanOut(
      h.input([slot("claude"), slot("agy"), slot("codex")]),
      h.f.deps
    );

    await settle();
    h.clock.now = 50;
    await h.call("claude").finish(OK);
    assert.equal(h.call("codex").arms.at(-1), 1000);

    h.clock.now = 60;
    await h.call("agy").finish(OK);
    // Peer durations 50 and 60: 60 + 1.5 * 55.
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

test("a native voice is no peer: the CLI voices of a mixed wave time each other", async () => {
  const h = harness();

  try {
    const input = h.input([
      slot("claude", "good", false, true),
      slot("agy"),
      slot("codex"),
    ]);

    h.f.deps.orchestrator = { platform: "claude", model: null };
    await fanOut(input, h.f.deps);
    const run = fanOut(input, h.f.deps);
    await settle();
    h.clock.now = 10;
    await h.call("agy").finish(OK);
    // The floor outlasts the grace of 10 + 20.
    assert.equal(h.call("codex").arms.at(-1), 100);
    await h.call("codex").finish(OK);
    await run;
  } finally {
    h.f.cleanup();
  }
});

test("a single CLI voice and a voice whose peers all failed keep the soft cap", async () => {
  for (const slots of [[slot("codex")], [slot("agy"), slot("codex")]]) {
    const h = harness();

    try {
      const run = fanOut(h.input(slots), h.f.deps);
      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential fixture steps
      await settle();

      if (slots.length > 1) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- sequential fixture steps
        await h.call("agy").finish(failure("timeout"));
      }

      assert.equal(h.call("codex").arms.at(-1), 1000);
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
    const run = fanOut(h.input([slot("agy", ["a", "b"])]), h.f.deps);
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
    const run = fanOut(
      h.input([
        slot("agy", ["a", "b"]),
        slot("claude"),
        slot("codex"),
        slot("copilot", "good", true),
      ]),
      h.f.deps
    );

    await settle();
    h.clock.now = 40;
    await h.call("agy", "a").finish(failure("timeout"));
    h.clock.now = 80;
    await h.call("agy", "b").finish(OK);
    h.clock.now = 90;
    await h.call("claude").finish(failure("timeout"));
    // The reserve took claude's slot at 90.
    assert.equal(h.call("copilot").arms.at(-1), 1090);
    h.clock.now = 100;
    await h.call("codex").finish(OK);
    // Durations 80 (agy, both attempts) and 100: 100 + 1.5 * 90.
    assert.equal(h.call("copilot").arms.at(-1), 235);
    await h.call("copilot").finish(OK);
    await run;
  } finally {
    h.f.cleanup();
  }
});

test("without a policy no launch carries a wrap-up signal", async () => {
  const h = harness();

  try {
    const { wrapUp: _, ...input } = h.input([slot("codex")]);
    const run = fanOut(input, h.f.deps);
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
      const run = fanOut(
        h.input([slot("codex")], { round: { review: "code", round: 1 } }),
        h.f.deps
      );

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
        readDeadCliBreaker(h.store(), {
          platform: "codex",
          slot: "codex[0]",
        }).records.length,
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
      const input = h.input([slot("codex")], {
        nativeFirstPlatforms: ["codex"],
      });

      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential fixture steps
      const [pending] = await fanOut(input, h.f.deps);
      assert.ok(pending?.state === "native");
      assert.ok(fs.existsSync(pending.promptPath));

      const run = fanOut(
        {
          ...input,
          nativeFailures: [
            { attempt: pending.attempt, reason: "no handle", reasonHash: "h" },
          ],
        },
        h.f.deps
      );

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
        readEmptyOutputBreaker(h.store(), {
          platform: "codex",
          model: "good",
        }).records.length,
        early ? 0 : 1
      );
    } finally {
      h.f.cleanup();
    }
  }
});
