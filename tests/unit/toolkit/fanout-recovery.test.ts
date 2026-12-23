import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";

import type { RosterSlot } from "../../../skills/dispatch/scripts/policy/roster.ts";
import {
  readFanoutState,
  savedOutcome,
} from "../../../skills/dispatch/scripts/toolkit/fanout/store.ts";
import type { SlotOutcome } from "../../../skills/dispatch/scripts/toolkit/fanout/store.ts";
import { sessionFixture } from "../../helpers/session-world.ts";
import { fanOutcomes, reviewLaunch } from "./helpers/session.ts";
import type { FixtureFanOut } from "./helpers/session.ts";

type Mode = "native-first" | "native-only" | "cli";

const HOST = "claude";
const REFUSED = "no verdict";
const MAX_CALLS = 12;

const slot = (platform: string, mode: Mode, reserve = false): RosterSlot => ({
  slot: `${platform}[0]`,
  platform,
  index: 0,
  model: "good",
  native: mode === "native-only",
  reserve,
});

/** `native` and `cli` name the platforms whose voice of that kind answers; every other voice fails. */
interface Scenario {
  name: string;
  slots: RosterSlot[];
  native: readonly string[];
  cli: readonly string[];
}

const scenarios: Scenario[] = [
  {
    name: "a CLI reserve answers for a native-first slot whose own CLI also fails",
    slots: [
      slot("claude", "native-first"),
      slot("codex", "cli"),
      slot("agy", "cli", true),
    ],
    native: [],
    cli: ["codex", "agy"],
  },
  {
    name: "every voice of a native-first slot fails",
    slots: [
      slot("claude", "native-first"),
      slot("codex", "cli"),
      slot("agy", "cli", true),
    ],
    native: [],
    cli: ["codex"],
  },
  {
    name: "a host reserve answers for a failed CLI slot",
    slots: [slot("codex", "cli"), slot("claude", "native-only", true)],
    native: ["claude"],
    cli: [],
  },
  {
    name: "two failed CLI slots share one reserve",
    slots: [
      slot("codex", "cli"),
      slot("copilot", "cli"),
      slot("agy", "cli", true),
    ],
    native: [],
    cli: ["agy"],
  },
];

/** Leaves out the failure reason: a crash after the reserve is spent keeps the slot's own reason in place of the reserve's. */
const summaryOf = (outcomes: readonly SlotOutcome[]) =>
  outcomes.map((outcome) => ({
    slot: outcome.slot,
    state: outcome.state,
    ...(outcome.state === "done" && { by: outcome.responder }),
  }));

/** Runs one scenario as a host does; the process dies in front of durable write number `crashAt`, and the host then calls again. */
const run = async (
  t: TestContext,
  { slots, native, cli }: Scenario,
  crashAt = Infinity
) => {
  const f = sessionFixture({ memory: true });
  const dir = path.join(f.session, "recovery");
  const crashStates = new Set<string>();
  const launches: string[] = [];
  let writes = 0;
  let dead = false;

  const step = <Args extends unknown[]>(write: (...args: Args) => void) =>
    function durable(...args: Args) {
      writes += 1;
      dead ||= writes === crashAt;

      if (dead) {
        throw new Error("process ended");
      }

      write(...args);
    };

  const mocks = [
    t.mock.method(fs, "renameSync", step(fs.renameSync)),
    t.mock.method(fs, "copyFileSync", step(fs.copyFileSync)),
  ];

  const noteCrashState = () => {
    const state = readFanoutState(dir);

    if (state.state === "ok") {
      const { wave, reserve } = state.value;

      crashStates.add(`wave ${wave ?? "unsaved"}`);
      crashStates.add(`reserve ${reserve?.state ?? "free"}`);
    }

    for (const { slot: name } of slots.filter((entry) => !entry.reserve)) {
      const saved = savedOutcome(dir, name);

      crashStates.add(
        saved?.state === "native" && saved.failure
          ? "slot ended"
          : `slot ${saved?.state ?? "unsaved"}`
      );
    }
  };

  f.deps.orchestrator = { platform: HOST };
  f.deps.delegate = async (platform) => {
    await Promise.resolve();

    if (dead) {
      throw new Error("process ended");
    }

    launches.push(platform);

    return {
      outcome: cli.includes(platform)
        ? { status: "ok", text: `${platform} cli answer`, sessionId: null }
        : { status: "fail", cls: "auth", detail: `${platform} has no login` },
      invocations: [],
    };
  };

  const input: FixtureFanOut = {
    dir,
    slots,
    prompt: "question",
    validate: (text) =>
      text === REFUSED
        ? { ok: false, cls: "no-report", reason: "no report found" }
        : { ok: true, text },
    review: reviewLaunch(f),
  };

  try {
    fs.mkdirSync(dir, { recursive: true });

    for (let call = 0; call < MAX_CALLS; call += 1) {
      let outcomes: SlotOutcome[] = [];

      try {
        // oxlint-disable-next-line eslint/no-await-in-loop -- each call continues from the files of the one before
        outcomes = await fanOutcomes(input, f);
      } catch (error) {
        if (!dead) {
          throw error;
        }
      }

      if (dead) {
        dead = false;
        noteCrashState();
        continue;
      }

      const open = outcomes.filter((outcome) => outcome.state === "native");

      if (!open.length) {
        return { outcomes: summaryOf(outcomes), launches, writes, crashStates };
      }

      for (const { platform, replyPath } of open) {
        fs.writeFileSync(
          replyPath,
          native.includes(platform) ? `${platform} native answer` : REFUSED
        );
      }
    }

    throw new Error(`No final result after ${MAX_CALLS} calls`);
  } finally {
    for (const mock of mocks) {
      mock.mock.restore();
    }

    f.cleanup();
  }
};

test("a crash in front of any durable write ends in the result of an uninterrupted run", async (t) => {
  const crashStates = new Set<string>();

  for (const scenario of scenarios) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- one run owns the mocked file system at a time
    const whole = await run(t, scenario);

    for (let crashAt = 1; crashAt <= whole.writes; crashAt += 1) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- one run owns the mocked file system at a time
      const resumed = await run(t, scenario, crashAt);

      assert.deepEqual(
        resumed.outcomes,
        whole.outcomes,
        `${scenario.name}: write ${crashAt} of ${whole.writes}`
      );

      for (const platform of new Set(resumed.launches)) {
        const count = (all: readonly string[]) =>
          all.filter((entry) => entry === platform).length;

        assert.ok(
          count(resumed.launches) <= count(whole.launches) + 1,
          `${scenario.name}: write ${crashAt} launches ${platform} again only for the lost result`
        );
      }

      for (const state of resumed.crashStates) {
        crashStates.add(state);
      }
    }
  }

  assert.deepEqual([...crashStates].toSorted(), [
    "reserve claimed",
    "reserve consumed",
    "reserve free",
    "slot done",
    "slot ended",
    "slot failed",
    "slot native",
    "slot unsaved",
    "wave done",
    "wave pending",
    "wave unsaved",
  ]);
});
