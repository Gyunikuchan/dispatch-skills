import assert from "node:assert/strict";
import { test } from "node:test";

import { nodeClock } from "../../../skills/dispatch/scripts/platforms/node-process.ts";
import {
  readNativeOpencodeConfig,
  STANDALONE_UPGRADE,
} from "../../../skills/dispatch/scripts/platforms/opencode-runtime.ts";
import { opencode } from "../../../skills/dispatch/scripts/platforms/opencode.ts";
import type {
  LifecycleStep,
  ProcessResult,
} from "../../../skills/dispatch/scripts/platforms/types.ts";
import { defined } from "../../helpers/guards.ts";
import { ok, req } from "./helpers/runner-harness.ts";

const deferred = <T>() => {
  let resolve!: (value: T) => void;

  // oxlint-disable-next-line promise/avoid-new, promise/param-names -- the test settles the promise from outside
  const promise = new Promise<T>((settle) => {
    resolve = settle;
  });

  return { promise, resolve };
};

/** The mocked timers hold `setImmediate` too, so only microtasks run. */
const flush = async () => {
  for (let turn = 0; turn < 12; turn += 1) {
    await Promise.resolve();
  }
};

const sources = (over: Partial<ProcessResult> = {}) =>
  ok({ stdout: "[]", ...over });

/** One OpenCode process that exits when the test calls `exit`; `clock` runs on the mocked timers. */
const world = (
  os: string,
  over: {
    pid?: number;
    /** The process ends when its tree is killed. */
    dies?: boolean;
    killerHangs?: boolean;
    settleGroup?: () => Promise<boolean>;
  } = {}
) => {
  const child = deferred<ProcessResult>();
  const launches: (readonly string[])[] = [];
  const kills: string[] = [];
  const logPaths: (string | undefined)[] = [];
  let cap: (() => void) | undefined;
  const killerReleases: true[] = [];

  const kill = (how: string) => {
    kills.push(how);

    if (over.dies === true) {
      child.resolve(sources({ exit: 2, stderrTail: "terminated" }));
    }
  };

  return {
    launches,
    kills,
    logPaths,
    killerReleases,
    exit: child.resolve,
    cap: () => {
      cap?.();
    },
    ports: {
      os,
      env: {},
      clock: nodeClock,
      process: {
        start: (
          { argv }: { argv: readonly string[] },
          io: { logPath?: string; onCap?: () => void }
        ) => {
          logPaths.push(io.logPath);

          if (argv[0] === "taskkill") {
            kill("taskkill");

            return {
              pid: 2,
              done:
                over.killerHangs === true
                  ? deferred<ProcessResult>().promise
                  : Promise.resolve(ok()),
              release: () => {
                killerReleases.push(true);
              },
            };
          }

          launches.push(argv);
          cap = io.onCap;

          return {
            pid: over.pid ?? 50,
            done: child.promise,
            release: () => {},
          };
        },
        signal: (pid: number, signal: string) => {
          kill(`${pid}:${signal}`);
        },
        settleGroup:
          over.settleGroup ?? (async () => await Promise.resolve(true)),
      },
    },
  };
};

const exits: readonly [string, Partial<ProcessResult>, string][] = [
  [
    "an unsupported flag",
    {
      exit: 2,
      stderrTail:
        "Unrecognized flag: --standalone in command opencode debug config",
    },
    STANDALONE_UPGRADE,
  ],
  [
    "a denied permission",
    { exit: 2, stderrTail: "permission denied" },
    "native introspection failed",
  ],
  [
    "output that is not JSON",
    { stdout: "credential-must-not-leak" },
    "native introspection returned invalid JSON",
  ],
  [
    "an answer above the cap",
    { truncated: true },
    "native introspection failed",
  ],
];

const scenarios: readonly {
  name: string;
  world: () => ReturnType<typeof world>;
  /** Exits before the deadline, or, `late`, after it. */
  exit?: Partial<ProcessResult>;
  late?: true;
  /** Exceeds the output cap before it exits. */
  capped?: true;
  cls: "config" | "timeout";
  text: string;
  step: LifecycleStep["outcome"];
  kills: readonly string[];
}[] = [
  ...exits.map(([name, exit, text]) => ({
    name,
    text,
    world: () => world("linux"),
    exit,
    cls: "config" as const,
    step: "failed" as const,
    kills: [],
  })),
  {
    name: "an answer above the cap that the kill ends",
    world: () => world("linux"),
    capped: true,
    exit: { exit: null, truncated: true },
    cls: "config",
    text: "native introspection failed",
    step: "failed",
    kills: ["-50:SIGKILL"],
  },
  {
    name: "an answer above the cap whose process group survives the kill",
    world: () =>
      world("linux", { settleGroup: async () => await Promise.resolve(false) }),
    capped: true,
    exit: { exit: null, truncated: true },
    cls: "timeout",
    text: "process group exit unconfirmed",
    step: "unconfirmed",
    kills: ["-50:SIGKILL"],
  },
  {
    name: "a process that never started",
    world: () => world("win32", { pid: -1 }),
    exit: { exit: null, stderrTail: "spawn opencode ENOENT" },
    late: true,
    cls: "config",
    text: "native introspection failed",
    step: "failed",
    kills: [],
  },
  {
    name: "a process group that outlives its leader",
    world: () =>
      world("linux", { settleGroup: async () => await Promise.resolve(false) }),
    exit: {},
    cls: "timeout",
    text: "process group exit unconfirmed",
    step: "unconfirmed",
    kills: [],
  },
  ...[
    { os: "linux", kills: ["-50:SIGKILL"] },
    { os: "win32", kills: ["taskkill"] },
  ].flatMap(({ os, kills }) => [
    {
      name: `a hung process that the kill ends on ${os}`,
      world: () => world(os, { dies: true }),
      cls: "timeout" as const,
      text: "native introspection exceeded its command deadline",
      step: "timeout" as const,
      kills,
    },
    {
      name: `a hung process that survives the kill on ${os}`,
      world: () => world(os),
      cls: "timeout" as const,
      text: "owned process tree 50 exit was not confirmed within",
      step: "unconfirmed" as const,
      kills,
    },
  ]),
  {
    name: "a taskkill that hangs",
    world: () => world("win32", { dies: true, killerHangs: true }),
    cls: "timeout",
    text: "owned process tree 50 taskkill exit was not confirmed within",
    step: "unconfirmed",
    kills: ["taskkill"],
  },
];

for (const scenario of scenarios) {
  test(`OpenCode introspection: ${scenario.name} fails as ${scenario.cls} within the command deadline plus the teardown waits`, async (t) => {
    t.mock.timers.enable();
    const w = scenario.world();
    const steps: LifecycleStep[] = [];

    const pending = defined(opencode.resolveLaunch)(
      "opencode",
      { ...req, timeoutMs: 60_000 },
      w.ports,
      steps
    );

    if (scenario.capped === true) {
      w.cap();
    }

    if (scenario.exit === undefined || scenario.late === true) {
      t.mock.timers.tick(10_000);
      await flush();
    }

    if (scenario.exit === undefined) {
      t.mock.timers.tick(1000);
      await flush();
      // The wait that follows the release of the pipes.
      t.mock.timers.tick(1000);
    } else {
      w.exit(sources(scenario.exit));
    }

    const resolved = await pending;

    const outcome = defined(
      resolved.kind === "fail" ? resolved.outcome : undefined
    );

    assert.equal(outcome.cls, scenario.cls, outcome.detail);
    assert.match(outcome.detail, /effective-config-unverified/u);
    assert.ok(outcome.detail.includes(scenario.text), outcome.detail);
    assert.doesNotMatch(outcome.detail, /credential-must-not-leak/u);
    assert.equal(
      /retain the worktree and verify process exit/u.test(outcome.detail),
      scenario.step === "unconfirmed",
      "every unconfirmed exit tells the caller to keep the worktree"
    );
    assert.deepEqual(
      steps.map(({ step, outcome: ended }) => [step, ended]),
      [["debug-config", scenario.step]]
    );
    assert.deepEqual(w.launches, [
      ["opencode", "--standalone", "debug", "config"],
    ]);
    assert.deepEqual(w.kills, scenario.kills);
    assert.deepEqual(
      w.logPaths.filter((logPath) => logPath !== undefined),
      [],
      "no capture that may hold credentials reaches the disk"
    );

    // The tree kill started at the 10 s deadline and may hold the process for another 10 s.
    const hung = scenario.name === "a taskkill that hangs" ? 1 : 0;
    t.mock.timers.tick(7999);
    assert.equal(w.killerReleases.length, 0);
    t.mock.timers.tick(1);
    assert.equal(w.killerReleases.length, hung);
    t.mock.timers.tick(20_000);
    assert.equal(w.killerReleases.length, hung);
    assert.deepEqual(
      w.kills,
      scenario.kills,
      "the hung killer is not signalled"
    );
  });
}

test("OpenCode introspection keeps the result of an in-budget exit whose group settles after the deadline", async (t) => {
  t.mock.timers.enable();

  for (const [exit, failure] of [
    [{}, null],
    [{ exit: 7 }, /native introspection failed/u],
    [{ truncated: true }, /native introspection failed/u],
  ] as const) {
    const group = deferred<boolean>();
    const w = world("linux", { settleGroup: async () => await group.promise });
    const pending = readNativeOpencodeConfig("opencode", req, w.ports, 100);

    const checked =
      failure === null
        ? assert.doesNotReject(pending)
        : assert.rejects(pending, failure);

    t.mock.timers.tick(90);
    w.exit(sources(exit));
    await flush();
    t.mock.timers.tick(100);
    group.resolve(true);
    await checked;
  }
});

test("OpenCode introspection accepts an exit at 9999 ms", async (t) => {
  t.mock.timers.enable();
  const w = world("linux");
  const pending = readNativeOpencodeConfig("opencode", req, w.ports, 60_000);

  t.mock.timers.tick(9999);
  await flush();
  w.exit(sources());

  assert.deepEqual(await pending, []);
  assert.deepEqual(w.kills, []);
  assert.deepEqual(w.logPaths, [undefined]);
});
