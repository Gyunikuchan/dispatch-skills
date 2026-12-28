import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import { nodeErrorCode } from "../../skills/dispatch/scripts/lib/fs-ext.ts";
import { parseJson } from "../../skills/dispatch/scripts/lib/json.ts";
import { currentOs } from "../../skills/dispatch/scripts/lib/platform.ts";
import {
  nodeClock,
  nodeProcess,
} from "../../skills/dispatch/scripts/platforms/node-process.ts";
import { readNativeOpencodeConfig } from "../../skills/dispatch/scripts/platforms/opencode-runtime.ts";
import { opencode } from "../../skills/dispatch/scripts/platforms/opencode.ts";
import { nodeProbeSpawn } from "../../skills/dispatch/scripts/platforms/probe.ts";
import { launchDelegate } from "../../skills/dispatch/scripts/platforms/runner.ts";
import type { RunnerPorts } from "../../skills/dispatch/scripts/platforms/runner.ts";
import type {
  DelegateRequest,
  LifecycleStep,
  PreflightPorts,
  RunnerFs,
  RunOutcome,
} from "../../skills/dispatch/scripts/platforms/types.ts";
import { defined, listOf, narrow, text } from "../helpers/guards.ts";
import { withSettings } from "../unit/platforms/helpers/runner-harness.ts";
import { removeReleasedTree } from "./helpers/released-tree.ts";

type Scenario =
  | "inspect"
  | "hang"
  | "timeout"
  | "cap"
  | "exit-with-descendant"
  | "closed-stdio-success"
  | "closed-stdio-failure";

// Deadline of a fixture whose timeout is the stimulus; it counts only once the fixture has started (see `held` and `untilStarted`).
const FIXTURE_TIMEOUT_MS = 1500;

// A loaded Windows host can take seconds for the cmd shim and node to start, so a fixture that settles on its own exit gets this hang ceiling, not a tight budget.
const SETTLE_CEILING_MS = 30_000;

const TEARDOWN_SLACK_MS = 2100;

const PID_FILE_WAIT_MS = 5000;

const pidWritten = (pidPath: string) =>
  fs.existsSync(pidPath) && fs.readFileSync(pidPath, "utf-8") !== "";

// Holds the runner's interval timers (its deadline) until the fixture writes its PID file, so a slow start cannot expire the deadline first.
interface Hold {
  pidPath: string;
  armedAt: number | null;
}

/** The run ended without proof that its process tree is gone. */
const unconfirmedExit = (outcome: RunOutcome) =>
  outcome.status === "fail" && /verify process exit/u.test(outcome.detail);

const held = (pidPath: string): Hold => ({ pidPath, armedAt: null });

const whenStarted = async (
  hold: Hold,
  stopped: () => boolean,
  deadline = Date.now() + SETTLE_CEILING_MS
): Promise<void> => {
  if (stopped() || pidWritten(hold.pidPath) || Date.now() >= deadline) {
    return;
  }

  await delay(25);

  await whenStarted(hold, stopped, deadline);
};

// Introspection and probe deadlines start at spawn and take no clock port, so an attempt whose fixture never started retries with a doubled budget; each attempt keeps its own bound.
const START_BUDGETS_MS = [FIXTURE_TIMEOUT_MS, 3000, 6000, 12_000];

const untilStarted = async <T>(
  attempt: (budgetMs: number) => Promise<T | null>,
  budgets: readonly number[] = START_BUDGETS_MS
): Promise<T> => {
  const [budgetMs, ...rest] = budgets;

  if (budgetMs === undefined) {
    assert.fail(
      `fixture never started within ${String(START_BUDGETS_MS.at(-1))} ms`
    );
  }

  return (await attempt(budgetMs)) ?? (await untilStarted(attempt, rest));
};

// The fixture appends one PID per launch, because a retried run starts it again. The write follows a process spawn, so the file can trail the call that started it; an empty file is a write in progress.
const readChildPids = async (
  pidPath: string,
  settled = "",
  deadline = Date.now() + PID_FILE_WAIT_MS
): Promise<number[]> => {
  const body = fs.existsSync(pidPath) ? fs.readFileSync(pidPath, "utf-8") : "";

  if (body === "") {
    assert.ok(
      Date.now() < deadline,
      `fixture never wrote ${pidPath}${settled === "" ? "" : `; the call settled as ${settled}`}`
    );

    await delay(25);

    return await readChildPids(pidPath, settled, deadline);
  }

  const pids = body.trimEnd().split("\n").map(Number);

  assert.ok(
    pids.every((pid) => Number.isSafeInteger(pid) && pid > 0),
    "fixture wrote an invalid descendant PID"
  );

  return pids;
};

/** The descendant of the latest launch. */
const readChildPid = async (pidPath: string, settled?: string) => {
  const pids = await readChildPids(pidPath, settled);

  return defined(pids.at(-1), "descendant PID");
};

// Awaits every task so none outlives its fixture teardown, then rethrows the first failure.
const settleAll = async (tasks: Promise<void>[]) => {
  const outcomes = await Promise.allSettled(tasks);

  for (const outcome of outcomes) {
    if (outcome.status === "rejected") {
      throw outcome.reason;
    }
  }
};

const ownedProcessAlive = (pid: number) => {
  try {
    process.kill(pid, 0);

    return true;
  } catch (error) {
    if (nodeErrorCode(error) === "ESRCH") {
      return false;
    }

    throw error;
  }
};

// A detached descendant is not our child, so no exit event exists: only its PID shows the exit.
const assertOwnedProcessExited = async (
  pid: number,
  deadline = Date.now() + 10_000
) => {
  // Polls on a timer, never `Atomics.wait`: concurrent scenarios keep their timers and handle closes.
  // oxlint-disable-next-line promise/avoid-new -- the interval handler settles the promise.
  await new Promise<void>((resolve, reject) => {
    const poll = setInterval(() => {
      try {
        assert.ok(
          Date.now() < deadline,
          `owned OpenCode descendant ${pid} remained alive after teardown`
        );

        if (ownedProcessAlive(pid)) {
          return;
        }

        resolve();
      } catch (error) {
        // oxlint-disable-next-line typescript/prefer-promise-reject-errors -- forwards the assertion or probe error verbatim.
        reject(error);
      }

      clearInterval(poll);
    }, 20);
  });
};

const makeFixture = (scenario: Scenario) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "opencode-lifecycle-"));

  const worktree = path.join(root, "worktree");

  fs.mkdirSync(worktree);

  const argsPath = path.join(root, "args.json");

  const childPidPath = path.join(root, "child.pid");

  // Windows releases a killed descendant's cwd handle after reporting its exit, so an escaped one starts outside the fixture.
  const escapedCwd = JSON.stringify(path.dirname(process.execPath));

  const source = `
const fs = require('node:fs');
const { spawn } = require('node:child_process');
const args = process.argv.slice(2);
fs.writeFileSync(${JSON.stringify(argsPath)}, JSON.stringify(args));
const reply = (text) => {
  const event = (type, part) => JSON.stringify({ type, timestamp: 0, sessionID: 'lifecycle', part });
  return [
    event('text', { id: 'text-0', sessionID: 'lifecycle', messageID: 'msg', type: 'text', text }),
    event('step_finish', { id: 'step-0', sessionID: 'lifecycle', messageID: 'msg', type: 'step-finish', reason: 'stop', cost: 0, tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } } }),
  ].join('\\n');
};
if (!args.includes('--standalone')) {
  process.stderr.write("error: missing required --standalone flag\\n");
  process.exit(2);
}
if (args.includes('debug') && ${JSON.stringify(scenario)} === 'inspect') {
  process.stdout.write(JSON.stringify({ args, configDir: process.env.OPENCODE_CONFIG_DIR ?? null, hasApiKey: Object.hasOwn(process.env, 'OPENAI_API_KEY') }));
  process.exit(0);
}
if (args.includes('debug') && ${JSON.stringify(scenario)} === 'hang') {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'inherit' });
  fs.appendFileSync(${JSON.stringify(childPidPath)}, child.pid + '\\n');
  setInterval(() => {}, 1000);
} else if (${JSON.stringify(scenario)} === 'closed-stdio-success' || ${JSON.stringify(scenario)} === 'closed-stdio-failure') {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { cwd: ${escapedCwd}, stdio: 'ignore', detached: process.platform === 'win32', windowsHide: true });
  fs.appendFileSync(${JSON.stringify(childPidPath)}, child.pid + '\\n');
  process.stdout.write(args.includes('debug') ? '[]' : reply('private run complete'));
  process.exit(${JSON.stringify(scenario)} === 'closed-stdio-failure' ? 7 : 0);
} else if (${JSON.stringify(scenario)} === 'timeout' || ${JSON.stringify(scenario)} === 'cap') {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'inherit' });
  fs.appendFileSync(${JSON.stringify(childPidPath)}, child.pid + '\\n');
  if (${JSON.stringify(scenario)} === 'cap') process.stdout.write('x'.repeat(200000));
  else process.stdout.write('started\\n');
  setInterval(() => {}, 1000);
} else if (${JSON.stringify(scenario)} === 'exit-with-descendant') {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { cwd: ${escapedCwd}, stdio: 'inherit', detached: process.platform === 'win32' });
  fs.appendFileSync(${JSON.stringify(childPidPath)}, child.pid + '\\n');
  process.stdout.write(reply('private CLI exits while its server child stays open\\n'));
  process.exit(0);
}
`;

  const scriptPath = path.join(root, "fixture.cjs");

  fs.writeFileSync(scriptPath, source);

  let binary: string;

  if (process.platform === "win32") {
    binary = path.join(root, "opencode.cmd");

    fs.writeFileSync(
      binary,
      `@echo off\r\n"${process.execPath}" "${scriptPath}" %*\r\n`
    );
  } else {
    binary = path.join(root, "opencode");

    fs.writeFileSync(binary, `#!/usr/bin/env node\n${source}`, {
      mode: 0o700,
    });
  }

  const request: DelegateRequest = {
    promptPath: path.join(worktree, "prompt.md"),
    model: null,
    effort: null,
    sandbox: false,
    resume: null,
    cwd: worktree,
    timeoutMs:
      scenario === "timeout" || scenario === "exit-with-descendant"
        ? FIXTURE_TIMEOUT_MS
        : SETTLE_CEILING_MS,
    logPath: path.join(worktree, "delegate.log"),
    briefPath: path.join(worktree, "brief.md"),
  };

  let descendantStopped = false;

  const stopDescendant = async () => {
    if (descendantStopped) {
      return;
    }

    if (fs.existsSync(childPidPath)) {
      const pids = await readChildPids(childPidPath);

      await settleAll(
        pids.map(async (pid) => {
          try {
            process.kill(pid, "SIGKILL");
          } catch (error) {
            if (nodeErrorCode(error) !== "ESRCH") {
              throw error;
            }
          }

          await assertOwnedProcessExited(pid);
        })
      );
    }

    descendantStopped = true;
  };

  const cleanup = async () => {
    await stopDescendant();

    await removeReleasedTree(root);
  };

  return {
    root,
    worktree,
    argsPath,
    childPidPath,
    binary,
    request,
    cleanup,
  };
};

const runnerPorts = (binary: string, promptPath: string, hold?: Hold) => {
  const runnerFs: RunnerFs = {
    readText: (file) => (file === promptPath ? "OpenCode lifecycle probe" : ""),
    writeText: (file, content) => {
      fs.writeFileSync(file, content);
    },
    realpath: (file) => {
      try {
        return fs.realpathSync(file);
      } catch {
        return null;
      }
    },
    readdir: (dir) => fs.readdirSync(dir),
  };

  return {
    process: nodeProcess,
    clock: {
      now: () => Date.now(),
      elapsed: () => performance.now(),
      every: (ms, fn) => {
        let stopped = false;
        let timer: ReturnType<typeof setInterval> | undefined;

        const arm = () => {
          if (stopped) {
            return;
          }

          if (hold) {
            hold.armedAt ??= Date.now();
          }

          timer = setInterval(fn, ms);
          timer.unref();
        };

        if (hold) {
          void whenStarted(hold, () => stopped).then(arm);
        } else {
          arm();
        }

        return () => {
          stopped = true;
          clearInterval(timer);
        };
      },
      after: (ms, fn) => {
        const timer = setTimeout(fn, ms);

        timer.unref();

        return () => {
          clearTimeout(timer);
        };
      },
    },
    fs: runnerFs,
    env: process.env,
    osEnv: currentOs(),
    binary,
    nonce: () => "lifecycle-test",
    readSession: () => ({ complete: false }),
  } satisfies RunnerPorts;
};

const preflightPorts = (env: PreflightPorts["env"] = process.env) => ({
  process: nodeProcess,
  clock: nodeClock,
  os: process.platform,
  env,
});

const withServiceSentinel = async (run: () => Promise<void>) => {
  const service = spawn(
    process.execPath,
    ["-e", "setInterval(() => {}, 1000)"],
    {
      stdio: "ignore",
    }
  );

  try {
    await once(service, "spawn");
    await run();

    assert.equal(service.exitCode, null);
    assert.equal(service.signalCode, null);
  } finally {
    if (service.exitCode === null && service.signalCode === null) {
      const exited = once(service, "exit");

      service.kill();

      await exited;
    }
  }
};

test("OpenCode inspection uses a private server and releases its directory", async () => {
  await withServiceSentinel(async () => {
    const fixture = makeFixture("inspect");

    try {
      const configDir = path.join(fixture.root, "private-config");
      const logDir = path.dirname(fixture.request.logPath);
      const before = fs.readdirSync(logDir);

      const config = await readNativeOpencodeConfig(
        fixture.binary,
        fixture.request,
        preflightPorts({
          ...process.env,
          OPENCODE_CONFIG_DIR: configDir,
          OPENAI_API_KEY: "must-not-reach-the-child",
        }),
        SETTLE_CEILING_MS
      );

      assert.deepEqual(config, {
        args: ["--standalone", "debug", "config"],
        configDir,
        hasApiKey: false,
      });
      assert.deepEqual(fs.readdirSync(logDir), before);
      await removeReleasedTree(fixture.worktree);
      assert.equal(fs.existsSync(fixture.worktree), false);
    } finally {
      await fixture.cleanup();
    }
  });
});

test("OpenCode private runs settle a timeout, an output cap and an exit that leaves a descendant", async () => {
  await withServiceSentinel(async () => {
    const scenarios = ["timeout", "cap", "exit-with-descendant"] as const;

    await settleAll(
      scenarios.map(async (scenario) => {
        const fixture = makeFixture(scenario);

        try {
          const hold =
            fixture.request.timeoutMs === FIXTURE_TIMEOUT_MS
              ? held(fixture.childPidPath)
              : undefined;

          const ports = runnerPorts(
            fixture.binary,
            fixture.request.promptPath,
            hold
          );

          const startedAt = Date.now();

          const result = await launchDelegate(
            withSettings({
              ...opencode,
              outputCapBytes: scenario === "cap" ? 64 : 1024,
            }),
            fixture.request,
            "cli",
            ports
          );

          const elapsedMs = Date.now() - startedAt;

          // A missing args file is either a start slower than the ceiling or a launch fault; the outcome and elapsed time tell them apart.
          assert.ok(
            fs.existsSync(fixture.argsPath),
            `${scenario} fixture never started: ${JSON.stringify({
              elapsedMs,
              outcome: result.outcome,
            })}`
          );

          const args = narrow(
            parseJson(fs.readFileSync(fixture.argsPath, "utf-8")),
            listOf(text)
          );

          assert.ok(
            args.includes("--standalone"),
            `${scenario} run did not request a private server`
          );

          const formatIndex = args.indexOf("--format");

          assert.ok(
            args.includes("--format") &&
              defined(args[formatIndex + 1], "format value") === "json",
            `${scenario} run did not request JSON output`
          );

          if (scenario === "timeout") {
            assert.equal(result.outcome.status, "fail");
            assert.equal(
              result.outcome.status === "fail" ? result.outcome.cls : "",
              "timeout"
            );
          }

          if (scenario === "cap") {
            const settled = JSON.stringify(result.outcome);

            assert.ok(
              elapsedMs < fixture.request.timeoutMs,
              `the deadline, not the cap, stopped the run: ${settled}`
            );

            // The cmd shim can end by itself before taskkill reaches it, and a loaded host can pass the teardown bound: both leave the exit unconfirmed.
            assert.ok(
              (result.outcome.status === "fail" &&
                result.outcome.cls === "buffer") ||
                (process.platform === "win32" &&
                  unconfirmedExit(result.outcome)),
              settled
            );
          }

          let removable = true;

          if (scenario === "exit-with-descendant") {
            assert.ok(
              Date.now() - defined(hold?.armedAt, "armed deadline") <
                FIXTURE_TIMEOUT_MS + 2600,
              "private CLI descendant teardown exceeded its bound"
            );

            const childPid = await readChildPid(fixture.childPidPath);

            assert.equal(
              result.outcome.status,
              "fail",
              JSON.stringify({
                outcome: result.outcome,
                childAlive: ownedProcessAlive(childPid),
              })
            );
            assert.equal(
              result.outcome.status === "fail" ? result.outcome.cls : "",
              "timeout"
            );

            if (process.platform === "win32") {
              assert.equal(
                ownedProcessAlive(childPid),
                true,
                "fixture must expose the accepted escaped-child limit"
              );
              assert.match(
                result.outcome.status === "fail" ? result.outcome.detail : "",
                /retain the worktree and verify process exit/u
              );
              removable = false;
            } else {
              await assertOwnedProcessExited(childPid);
            }
          }

          if (scenario === "timeout" || scenario === "cap") {
            const childPid = await readChildPid(fixture.childPidPath);

            await assertOwnedProcessExited(childPid);
          }

          if (!removable) {
            assert.ok(fs.existsSync(fixture.worktree));

            return;
          }

          try {
            await removeReleasedTree(fixture.worktree);
          } catch (error) {
            assert.fail(
              `${scenario} worktree removal failed after the run settled: ${String(error)}`
            );
          }

          assert.equal(fs.existsSync(fixture.worktree), false);
        } finally {
          await fixture.cleanup();
        }
      })
    );
  });
});

test("OpenCode closed-stdio descendants expose the accepted Windows limit and settle the POSIX group", async () => {
  await withServiceSentinel(async () => {
    const families = ["run", "config"] as const;
    const scenarios = ["closed-stdio-success", "closed-stdio-failure"] as const;

    const cases: {
      family: (typeof families)[number];
      scenario: (typeof scenarios)[number];
    }[] = [];

    for (const family of families) {
      for (const scenario of scenarios) {
        cases.push({ family, scenario });
      }
    }

    await settleAll(
      cases.map(async ({ family, scenario }) => {
        const fixture = makeFixture(scenario);

        try {
          let lifecycleFailure = false;
          let settled = "";
          const startedAt = Date.now();

          if (family === "run") {
            const result = await launchDelegate(
              withSettings(opencode),
              fixture.request,
              "cli",
              runnerPorts(fixture.binary, fixture.request.promptPath)
            );

            lifecycleFailure = unconfirmedExit(result.outcome);
            settled = JSON.stringify(result.outcome);

            if (process.platform === "win32") {
              assert.equal(
                result.outcome.status,
                scenario === "closed-stdio-success" ? "ok" : "fail"
              );
            }
          } else {
            try {
              await readNativeOpencodeConfig(
                fixture.binary,
                fixture.request,
                preflightPorts(),
                SETTLE_CEILING_MS
              );
            } catch (error) {
              settled = String(error);
              lifecycleFailure = /opencode-lifecycle-timeout/u.test(settled);

              if (!lifecycleFailure) {
                assert.equal(scenario, "closed-stdio-failure");
              }
            }
          }

          const pid = await readChildPid(
            fixture.childPidPath,
            `${settled} after ${String(Date.now() - startedAt)} ms`
          );

          const alive = ownedProcessAlive(pid);

          if (process.platform === "win32") {
            // Immediate CLI exit cannot confirm a detached child's exit without native containment.
            assert.equal(
              alive,
              true,
              "fixture must expose the accepted detached-child limit"
            );
            assert.ok(fs.existsSync(fixture.worktree));
          } else {
            await assertOwnedProcessExited(pid);
            assert.equal(
              lifecycleFailure,
              false,
              "a confirmed POSIX process group exit must preserve the CLI result"
            );
            await removeReleasedTree(fixture.worktree);
            assert.equal(fs.existsSync(fixture.worktree), false);
          }
        } finally {
          await fixture.cleanup();
        }
      })
    );
  });
});

test("OpenCode lifecycle diagnostics preserve deadlines and exit uncertainty", async () => {
  await withServiceSentinel(async () => {
    await untilStarted(async (budgetMs) => {
      const hanging = makeFixture("hang");

      try {
        const steps: LifecycleStep[] = [];

        const startedAt = Date.now();

        await assert.rejects(
          readNativeOpencodeConfig(
            hanging.binary,
            hanging.request,
            preflightPorts(),
            budgetMs,
            steps
          ),
          /effective-config-unverified: opencode-lifecycle-timeout/u
        );
        assert.ok(
          Date.now() - startedAt < budgetMs + TEARDOWN_SLACK_MS,
          "collection must not extend the introspection bound"
        );
        assert.deepEqual(
          steps.map(({ step }) => step),
          ["debug-config"]
        );
        // A loaded host can take longer than the bounded teardown to confirm the kill; that is the reported exit uncertainty, not a missed deadline.
        assert.ok(
          ["timeout", "unconfirmed"].includes(
            defined(steps[0], "step").outcome
          ),
          `debug-config outcome ${defined(steps[0], "step").outcome}`
        );
        assert.ok(
          defined(steps[0], "step").budgetMs > 0 &&
            defined(steps[0], "step").budgetMs <= budgetMs,
          "budget is the remaining request deadline, not a storage ceiling"
        );

        if (!pidWritten(hanging.childPidPath)) {
          return null;
        }

        await assertOwnedProcessExited(
          await readChildPid(hanging.childPidPath)
        );
        await removeReleasedTree(hanging.worktree);

        return true;
      } finally {
        await hanging.cleanup();
      }
    });

    await settleAll(
      [true, false].map(async (collect) => {
        const fixture = makeFixture("exit-with-descendant");

        try {
          let request = { ...fixture.request };

          if (collect) {
            request = { ...request, collectDiagnostics: true };
          }

          const run = await launchDelegate(
            withSettings(opencode),
            request,
            "cli",
            runnerPorts(
              fixture.binary,
              fixture.request.promptPath,
              held(fixture.childPidPath)
            )
          );

          const steps = run.invocations.flatMap(
            (invocation) => invocation.lifecycleSteps ?? []
          );

          if (collect) {
            const by = new Map<string, LifecycleStep>(
              steps.map((step) => [step.step, step])
            );

            assert.equal(by.size, steps.length, "one record per step");
            assert.ok(by.has("response") && by.has("teardown"));

            for (const step of steps) {
              assert.ok(
                Number.isSafeInteger(step.elapsedMs) &&
                  step.elapsedMs >= 0 &&
                  step.budgetMs > 0 &&
                  step.budgetMs <= fixture.request.timeoutMs + 2000,
                `${step.step} stays within its real bound`
              );
            }

            // The accepted Windows limit reports an unconfirmed tree; POSIX group settlement confirms it.
            assert.equal(
              defined(by.get("teardown"), "teardown").outcome,
              unconfirmedExit(run.outcome) ? "unconfirmed" : "ok"
            );

            if (process.platform === "win32") {
              assert.equal(
                defined(by.get("teardown"), "teardown").outcome,
                "unconfirmed"
              );
            }

            assert.doesNotMatch(
              JSON.stringify(steps),
              /fixture|lifecycle-|\|\//u
            );
          } else {
            assert.deepEqual(
              steps,
              [],
              "disabled collection leaves no lifecycle steps"
            );
          }

          const childPid = await readChildPid(fixture.childPidPath);

          if (process.platform === "win32") {
            assert.equal(ownedProcessAlive(childPid), true);
          } else {
            await assertOwnedProcessExited(childPid);
            await removeReleasedTree(fixture.worktree);
          }
        } finally {
          await fixture.cleanup();
        }
      })
    );
  });
});

test("nodeProbeSpawn tears down a timed-out process tree and leaves no files", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "dispatch-probe-"));

  const probeCwd = path.join(root, "probe-cwd");

  const pidFile = path.join(root, "descendant.pid");

  fs.mkdirSync(probeCwd);

  const before = fs.readdirSync(probeCwd);

  try {
    const source = `
      const descendant = require('node:child_process').spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'inherit', windowsHide: true });
      require('node:fs').writeFileSync(${JSON.stringify(pidFile)}, String(descendant.pid));
    `;

    await untilStarted(async (budgetMs) => {
      const timedOut = await nodeProbeSpawn(
        process.execPath,
        ["-e", `${source}setInterval(() => {}, 1000);`],
        {
          cwd: probeCwd,
          timeoutMs: budgetMs,
        }
      );

      assert.equal(timedOut.timedOut, true);

      return pidWritten(pidFile) ? true : null;
    });
    await assertOwnedProcessExited(Number(fs.readFileSync(pidFile, "utf-8")));
    assert.deepEqual(fs.readdirSync(probeCwd), before);
  } finally {
    if (fs.existsSync(pidFile)) {
      const pid = Number(fs.readFileSync(pidFile, "utf-8"));

      if (ownedProcessAlive(pid)) {
        process.kill(pid, "SIGKILL");
      }
    }

    await removeReleasedTree(root);
  }
});

test(
  "nodeProbeSpawn runs Windows batch shims with a spaced path and argument",
  { skip: process.platform === "win32" ? false : "Windows .cmd shim test" },
  async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "dispatch probe-"));

    try {
      const shim = path.join(root, "probe tool.cmd");

      const script = path.join(root, "probe.cjs");

      fs.writeFileSync(script, "process.stdout.write(process.argv[2]);");
      fs.writeFileSync(
        shim,
        `@echo off\r\n"${process.execPath}" "${script}" %*\r\n`
      );

      const output = await nodeProbeSpawn(shim, ["version label"], {
        cwd: root,
        timeoutMs: SETTLE_CEILING_MS,
      });

      assert.deepEqual([output.exit, output.stdout], [0, "version label"]);
    } finally {
      await removeReleasedTree(root);
    }
  }
);

test(
  "nodeProbeSpawn tears down a POSIX process group after its leader exits",
  { skip: process.platform === "win32" ? "POSIX process-group test" : false },
  async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "dispatch-probe-"));

    const pidFile = path.join(root, "descendant.pid");

    try {
      const source = `
      const descendant = require('node:child_process').spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'inherit' });
      require('node:fs').writeFileSync(${JSON.stringify(pidFile)}, String(descendant.pid));
      process.exit(0);
    `;

      const output = await nodeProbeSpawn(process.execPath, ["-e", source], {
        cwd: root,
        timeoutMs: SETTLE_CEILING_MS,
      });

      assert.equal(output.exit, 0);
      await assertOwnedProcessExited(Number(fs.readFileSync(pidFile, "utf-8")));
    } finally {
      if (fs.existsSync(pidFile)) {
        const pid = Number(fs.readFileSync(pidFile, "utf-8"));

        if (ownedProcessAlive(pid)) {
          process.kill(pid, "SIGKILL");
        }
      }

      await removeReleasedTree(root);
    }
  }
);
