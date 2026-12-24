import assert from "node:assert/strict";
import { test } from "node:test";

import { normalizeAgyModelEffort } from "../../../skills/dispatch/scripts/lib/usage/agy.ts";
import { agy } from "../../../skills/dispatch/scripts/platforms/agy.ts";
import { copilot } from "../../../skills/dispatch/scripts/platforms/copilot.ts";
import { failOutcome } from "../../../skills/dispatch/scripts/platforms/response.ts";
import { launchDelegate } from "../../../skills/dispatch/scripts/platforms/runner.ts";
import type {
  Invocation,
  PlatformSpec,
} from "../../../skills/dispatch/scripts/platforms/types.ts";
import { defined } from "../../helpers/guards.ts";
import {
  flush,
  harness,
  makeNudgeSpec,
  ok,
  posix,
  req,
} from "./helpers/runner-harness.ts";

type Resolve = NonNullable<PlatformSpec["resolveLaunch"]>;

const resolving = (resolveLaunch: Resolve): PlatformSpec => ({
  ...makeNudgeSpec("sess1"),
  resolveLaunch,
});

const refusals: readonly [string, "config" | "timeout" | "not-found"][] = [
  ["a missing executable", "not-found"],
  ["settings that cannot be read", "config"],
  ["settings that miss their deadline", "timeout"],
];

for (const [name, cls] of refusals) {
  test(`${name} gives one unlaunched row and starts no process`, async () => {
    const h = harness(posix);
    const rows: Invocation[] = [];

    const run = await launchDelegate(
      resolving(async (_binary, _request, _env, steps) => {
        await Promise.resolve();
        steps?.push({
          step: "debug-config",
          elapsedMs: 1,
          budgetMs: 2,
          outcome: "failed",
        });

        return { kind: "fail", outcome: failOutcome(cls, "no settings") };
      }),
      {
        ...req,
        model: "m",
        effort: "high",
        collectLifecycle: true,
        onInvocation: (row) => {
          rows.push(row);
          throw new Error("observer");
        },
      },
      "cli",
      { ...h.ports, binary: cls === "not-found" ? null : "bin" }
    );

    assert.equal(run.outcome.status === "fail" && run.outcome.cls, cls);
    assert.deepEqual(run.invocations, rows);
    assert.deepEqual(
      rows.map(({ lifecycleSteps, ...row }) => ({
        ...row,
        steps: lifecycleSteps?.map(({ step }) => step),
      })),
      [
        {
          platform: "codex",
          model: "m",
          mode: "cli",
          effort: "high",
          launched: false,
          outcome: cls,
          steps: cls === "not-found" ? undefined : ["debug-config"],
        },
      ]
    );
    assert.deepEqual(h.launches, []);
  });
}

test("the settings are read on the run's own ports, without steps when nobody asked for them", async () => {
  const h = harness(posix);

  await launchDelegate(
    resolving(async (_binary, _request, ports, steps) => {
      await Promise.resolve();
      assert.deepEqual(ports, {
        process: h.ports.process,
        clock: h.ports.clock,
        os: posix.os,
        env: h.ports.env,
        unlink: h.ports.fs.unlink,
      });
      assert.equal(steps, undefined);

      return { kind: "fail", outcome: failOutcome("config", "no settings") };
    }),
    req,
    "cli",
    h.ports
  );
});

test("the run launches the resolved request with the time that preflight left", async () => {
  for (const [spent, left] of [
    [2000, req.timeoutMs - 2000],
    [req.timeoutMs + 1, 1],
  ] as const) {
    const h = harness(posix);

    const pending = launchDelegate(
      resolving(async (_binary, request) => {
        await Promise.resolve();
        h.clock.advance(spent);

        return { kind: "launch", request: { ...request, cwd: "/resolved" } };
      }),
      req,
      "cli",
      h.ports
    );

    // eslint-disable-next-line no-await-in-loop
    await flush();
    assert.equal(h.launches[0]?.cwd, "/resolved");
    h.clock.advance(left - 1);
    assert.deepEqual(h.signals, []);
    h.clock.advance(1);
    assert.deepEqual(h.signals, ["-50:SIGTERM"]);
    h.finish(ok());
    // eslint-disable-next-line no-await-in-loop
    await pending;
  }
});

test("a blocked sandbox refuses the run before the settings are read", async () => {
  const h = harness(posix);
  let reads = 0;

  const run = await launchDelegate(
    {
      ...resolving(async (_binary, request) => {
        await Promise.resolve();
        reads += 1;

        return { kind: "launch", request };
      }),
      sandbox: { inactive: /never/u, supported: () => false },
    },
    { ...req, sandbox: true },
    "cli",
    h.ports
  );

  assert.equal(
    run.outcome.status === "fail" && run.outcome.cls,
    "sandbox-unsupported"
  );
  assert.equal(reads, 0);
  assert.deepEqual(h.launches, []);
});

test("preflight steps go once to the first row that this call launches, never to a recovered or later row", async () => {
  for (const openLaunch of [undefined, { startMs: -1000 }]) {
    const h = harness(posix);
    const rows: Invocation[] = [];

    const pending = launchDelegate(
      resolving(async (_binary, request, _env, steps) => {
        await Promise.resolve();
        defined(steps, "steps").push({
          step: "debug-config",
          elapsedMs: 1,
          budgetMs: 2,
          outcome: "ok",
        });

        return { kind: "launch", request };
      }),
      {
        ...req,
        resume: "sess1",
        collectUsage: true,
        collectLifecycle: true,
        ...(openLaunch && { openLaunch }),
        onInvocation: (row) => {
          rows.push(row);
        },
      },
      "cli",
      h.ports
    );

    // eslint-disable-next-line no-await-in-loop
    await flush();
    h.finish(ok({ stdout: "empty" }));
    // eslint-disable-next-line no-await-in-loop
    await flush();
    h.finish(ok({ stdout: "FINAL" }));
    // eslint-disable-next-line no-await-in-loop
    const run = await pending;

    assert.equal(run.outcome.status, "ok");
    assert.deepEqual(
      rows.map((row) => row.lifecycleSteps?.map(({ step }) => step)),
      [...(openLaunch ? [undefined] : []), ["debug-config"], undefined]
    );
  }
});

test("a run that never launched attributes its row as a launched one without usage", async () => {
  for (const [spec, model, identity] of [
    [copilot, "m", { model: null, effort: null, configuredEffort: "high" }],
    [agy, "gemini-3-pro", normalizeAgyModelEffort("gemini-3-pro", "high")],
  ] as const) {
    const h = harness(posix);

    // eslint-disable-next-line no-await-in-loop
    const run = await launchDelegate(
      spec,
      { ...req, model, effort: "high" },
      "cli",
      { ...h.ports, binary: null }
    );

    assert.deepEqual(run.invocations, [
      {
        platform: spec.id,
        ...identity,
        mode: "cli",
        launched: false,
        outcome: "not-found",
      },
    ]);
  }
});
