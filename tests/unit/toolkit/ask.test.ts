import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";

import { normalizeProvider } from "../../../skills/dispatch/scripts/policy/roster.ts";
import { main } from "../../../skills/dispatch/scripts/toolkit/cli.ts";
import { hasCliSlot } from "../../../skills/dispatch/scripts/toolkit/fanout.ts";
import { foldLedger } from "../../../skills/dispatch/scripts/toolkit/ledger.ts";
import { defined } from "../../helpers/guards.ts";
import {
  anything,
  dictionaryOf,
  flag,
  listOf,
  literal,
  narrow,
  optional,
  parseJson,
  readJson,
  withFields,
  text,
} from "./helpers/json.ts";
import { sessionFixture } from "./helpers/session.ts";

const answerCheck = withFields({
  slot: text,
  provider: text,
  responder: optional(
    withFields({ slot: text, provider: text, model: text, native: flag })
  ),
  text,
});

const askValueCheck = withFields({
  answers: optional(listOf(answerCheck)),
  failed: optional(listOf(withFields({ cls: text }))),
  cliWave: optional(text),
  native: optional(
    listOf(
      withFields({
        promptPath: text,
        replyPath: text,
        attempt: text,
        error: optional(text),
      })
    )
  ),
  underfill: optional(anything),
  ignoredFailureReports: optional(anything),
});

const nativeEventCheck = withFields({
  kind: literal("native"),
  state: text,
  slot: optional(text),
  provider: optional(text),
  model: optional(text),
});

const fixture = (native = false) => {
  const f = sessionFixture({ memory: true });
  const skill = path.join(f.root, "skill");
  fs.mkdirSync(skill);
  fs.writeFileSync(
    path.join(skill, "config.jsonc"),
    JSON.stringify({
      "read-delegates": {
        codex: {
          nativeSubagentsOnly: native,
          targets: [{ medium: { model: "answer" } }],
        },
      },
    })
  );
  f.deps.skillRoot = skill;

  if (native) {
    f.deps.orchestrator = { platform: "codex", model: null };
  }

  const question = f.artifact("q.md", "Why does this work?");

  const hostFor = () => {
    // oxlint-disable-next-line anti-slop/require-safety-comment-for-type-assertion -- test fixture establishes this shape before the assertion
    const platform = (f.deps.orchestrator as { platform: string } | null)
      ?.platform;

    if (typeof platform === "string" && platform) {
      return normalizeProvider(platform);
    }

    try {
      const config = parseJson(
        fs.readFileSync(path.join(f.deps.skillRoot, "config.jsonc"), "utf-8"),
        withFields({ "read-delegates": optional(dictionaryOf(anything)) })
      );

      const present = new Set(
        Object.keys(config["read-delegates"] ?? {}).map((key) =>
          normalizeProvider(key)
        )
      );

      return (
        ["opencode", "claude", "agy", "copilot", "codex"].find(
          (candidate) => !present.has(candidate)
        ) ?? "opencode"
      );
    } catch {
      return "opencode";
    }
  };

  const call = async (...options: string[]) => {
    f.lines.length = 0;
    const args = [...options];

    if (!args.includes("--host")) {
      args.push("--host", hostFor());
    }

    const exit = await main(
      ["ask", "run", question, "--session", f.session, ...args],
      f.deps
    );

    const output = f.output();

    const raw: unknown =
      (output.path ?? "").length > 0
        ? JSON.parse(fs.readFileSync(defined(output.path), "utf-8"))
        : null;

    return {
      exit,
      output,
      get value() {
        return narrow(raw, askValueCheck);
      },
    };
  };

  return { ...f, question, call };
};

test("ask run returns sanitized source answers and launches a new completed attempt", async () => {
  const f = fixture();

  try {
    f.script(
      "codex",
      "answer",
      "\u001B[31mUseful `answer`\u001B[0m\n```sh\nsecret\n```\n<!--visible-->"
    );
    const first = await f.call();
    assert.equal(first.exit, 0);
    assert.deepEqual(first.value.answers, [
      {
        slot: "codex[0]",
        provider: "codex",
        responder: {
          slot: "codex[0]",
          provider: "codex",
          model: "answer",
          native: false,
        },
        text: "Useful answer &lt;!--visible--&gt;",
      },
    ]);
    assert.match(first.output.summary, /^ask: 1 answers, 0 failed$/u);
    const callResult = await f.call();

    assert.equal(callResult.exit, 0);
    assert.equal(f.launches.length, 2);
    assert.match(defined(f.launches[1]).request.promptPath, /attempt-2/u);
    assert.match(
      fs.readFileSync(defined(f.launches[0]).request.promptPath, "utf-8"),
      /Why does this work\?/u
    );
    assert.equal(f.launches[0]?.request.sessionRoot, f.session);
    assert.deepEqual(foldLedger(f.session).records, []);
  } finally {
    f.cleanup();
  }
});

test("ask run launches without stableBriefPath and spills beside the slot log", async () => {
  const f = fixture();

  try {
    f.script("codex", "answer", "Useful answer");
    const result = await f.call();
    assert.equal(result.exit, 0);
    const { request } = defined(f.launches[0]);
    assert.equal(request.stableBriefPath, undefined);
    assert.equal(request.briefPath, `${request.logPath}.spill.md`);
  } finally {
    f.cleanup();
  }
});

test("ask run refuses missing input and unapproved high levels before launch", async () => {
  const f = fixture();

  try {
    const unapproved = await f.call("--level", "xhigh");
    assert.equal(unapproved.output.reason, "level-unapproved");
    assert.equal(unapproved.exit, 4);
    fs.unlinkSync(f.question);
    const missing = await f.call();
    assert.equal(missing.exit, 1);
    assert.equal(missing.output.reason, "invalid-input");
    assert.equal(f.launches.length, 0);
  } finally {
    f.cleanup();
  }
});

test("ask run exposes provider failures and retries the unfinished attempt", async () => {
  const f = fixture();

  try {
    f.script("codex", "answer", {
      status: "fail",
      cls: "auth",
      detail: "login required",
    });
    const failed = await f.call();
    assert.equal(failed.exit, 2);
    assert.equal(failed.output.reason, "ask-failed");
    assert.equal(failed.value.failed?.[0]?.cls, "auth");
    f.script("codex", "answer", "recovered");
    const callResult2 = await f.call();

    assert.equal(callResult2.exit, 0);
    assert.match(defined(f.launches[1]).request.promptPath, /attempt-1/u);
  } finally {
    f.cleanup();
  }
});

test("ask run holds an exclusive claim while a delegate is active", async () => {
  const f = fixture();

  try {
    let release!: () => void;
    let started!: () => void;

    // oxlint-disable-next-line promise/avoid-new -- deferred gate releases the delegate from the test driver
    const active = new Promise<void>((resolve) => {
      started = resolve;
    });

    // oxlint-disable-next-line promise/avoid-new -- deferred gate releases the delegate from the test driver
    const waiting = new Promise<void>((resolve) => {
      release = resolve;
    });

    f.deps.delegate = async () => {
      started();
      await waiting;

      return {
        outcome: { status: "ok", text: "done", resume: null, sessionId: null },
        invocations: [],
      };
    };

    f.deps.isAlive = () => true;

    const first = main(
      ["ask", "run", f.question, "--session", f.session, "--host", "opencode"],
      {
        ...f.deps,
        stdout: () => {},
      }
    );

    await Promise.race([
      active,
      first.then((exit) => {
        assert.equal(exit, 0);

        return exit;
      }),
    ]);
    const held = await f.call();
    assert.equal(held.exit, 3);
    assert.equal(held.output.reason, "lock-held");
    release();
    assert.equal(await first, 0);
  } finally {
    f.cleanup();
  }
});

test("ask run promotes native replies before publishing answers", async () => {
  const f = fixture(true);

  try {
    const pending = await f.call();
    assert.equal(pending.exit, 4);
    assert.equal(pending.output.reason, "native-pending");
    assert.ok(
      pending.output.summary.includes("launch: model answer, no effort set")
    );
    const native = pending.value.native?.[0];
    assert.ok(native);
    assert.match(
      fs.readFileSync(native.promptPath, "utf-8"),
      /Why does this work\?/u
    );

    const answers = path.join(
      path.dirname(path.dirname(native.promptPath)),
      "answers.json"
    );

    assert.equal(fs.existsSync(answers), false);
    fs.writeFileSync(native.replyPath, "```sh\ninvalid\n```");
    const invalid = await f.call();
    assert.equal(invalid.exit, 4);
    assert.match(invalid.value.native?.[0]?.error ?? "", /empty/iu);
    assert.equal(fs.existsSync(answers), false);
    fs.writeFileSync(native.replyPath, "Native `answer`");
    const done = await f.call();
    assert.equal(done.exit, 0);
    assert.equal(done.value.answers?.[0]?.text, "Native answer");
    assert.deepEqual(done.value.answers?.[0]?.responder, {
      slot: "codex[0]",
      provider: "codex",
      model: "answer",
      native: true,
    });
    assert.deepEqual(
      readJson(answers, withFields({ answers: listOf(answerCheck) })).answers,
      done.value.answers
    );
    assert.equal(fs.existsSync(answers), true);
    assert.equal(f.launches.length, 0);
    assert.deepEqual(foldLedger(f.session).records, []);
  } finally {
    f.cleanup();
  }
});

test("ask run consumes a native-first-only roster after one launch call", async () => {
  const f = fixture();

  try {
    fs.writeFileSync(
      path.join(f.deps.skillRoot, "config.jsonc"),
      JSON.stringify({
        "read-delegates": {
          claude: { targets: [{ medium: { model: "target" } }] },
        },
        phases: { ask: { targets: { medium: 1 } } },
      })
    );
    f.deps.orchestrator = { platform: "claude", model: null };
    f.deps.liveness = { claude: true, agy: true };
    const launched = await f.call();
    assert.equal(launched.output.reason, "native-pending");
    // No CLI work remains, so the launch result carries no pending wave.
    assert.equal(launched.value.cliWave, "done");
    assert.equal(launched.value.native?.length, 1);
    assert.equal(f.launches.length, 0);
    assert.match(launched.output.summary, /1 native slot/u);
    assert.doesNotMatch(launched.output.summary, /CLI wave/iu);
    assert.match(launched.output.summary, /rerun to consume/u);
    const replyPath = launched.value.native?.[0]?.replyPath;
    fs.writeFileSync(defined(replyPath), "Native answer");
    const done = await f.call();
    assert.equal(done.exit, 0);
    assert.equal(done.value.answers?.length, 1);
    assert.equal(f.launches.length, 0);
  } finally {
    f.cleanup();
  }
});

test("ask run follows native-first launch wave consume order with a cli slot", async () => {
  const f = fixture();

  try {
    fs.writeFileSync(
      path.join(f.deps.skillRoot, "config.jsonc"),
      JSON.stringify({
        "read-delegates": {
          claude: { targets: [{ medium: { model: "target" } }] },
          agy: { targets: [{ medium: { model: "answer" } }] },
        },
        phases: { ask: { targets: { medium: 2 } } },
      })
    );
    f.deps.orchestrator = { platform: "claude", model: null };
    f.deps.liveness = { claude: true, agy: true };
    f.script("agy", "answer", "Cli answer");
    const pins = ["--pins", "(claude,agy)"];
    const launched = await f.call(...pins);
    assert.equal(launched.output.reason, "native-pending");
    assert.equal(launched.value.cliWave, "pending");
    assert.equal(launched.value.native?.length, 1);
    assert.equal(f.launches.length, 0);
    const lower = launched.output.summary.toLowerCase();
    assert.ok(
      lower.includes("launch") &&
        lower.indexOf("launch") < lower.indexOf("rerun"),
      launched.output.summary
    );
    const waved = await f.call(...pins);
    assert.equal(waved.output.reason, "native-pending");
    assert.equal(waved.value.cliWave, "done");
    assert.ok(f.launches.some((launch) => launch.provider === "agy"));
    assert.doesNotMatch(waved.output.summary, /at once/iu);
    assert.doesNotMatch(waved.output.summary, /launch them now/iu);
    const wavedReplyPath = waved.value.native?.[0]?.replyPath;
    assert.ok((wavedReplyPath ?? "").length > 0);
    fs.writeFileSync(defined(wavedReplyPath), "Native answer");
    const done = await f.call(...pins);
    assert.equal(done.exit, 0);
    assert.equal(done.value.answers?.length, 2);
  } finally {
    f.cleanup();
  }
});

test("ask run attributes reserve and cross-provider native answers to their actual responder", async () => {
  for (const native of [false, true]) {
    const f = fixture();

    try {
      fs.writeFileSync(
        path.join(f.deps.skillRoot, "config.jsonc"),
        JSON.stringify({
          "read-delegates": {
            claude: { targets: [{ medium: { model: "target" } }] },
            ...(native
              ? {
                  codex: {
                    nativeSubagentsOnly: true,
                    targets: [{ medium: { model: "reserve" } }],
                  },
                }
              : { copilot: { targets: [{ medium: { model: "reserve" } }] } }),
          },
          phases: { ask: { targets: { medium: 1 } } },
        })
      );
      f.script("claude", "target", {
        status: "fail",
        cls: "not-found",
        detail: "unavailable",
      });

      if (native) {
        f.deps.orchestrator = { platform: "codex", model: "host-model" };
      } else {
        f.script("copilot", "reserve", "Reserve answer");
      }

      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
      let result = await f.call();
      let directory: string;

      if (native) {
        assert.equal(result.output.reason, "native-pending");
        const pending = result.value.native?.[0];
        assert.ok(pending);
        directory = path.dirname(path.dirname(pending.promptPath));
        fs.writeFileSync(pending.replyPath, "Native answer");
        // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
        result = await f.call();
        assert.equal(f.launches.length, 1);
      } else {
        directory = path.dirname(
          path.dirname(defined(f.launches[0]).request.promptPath)
        );
      }

      assert.equal(result.exit, 0);
      const provider = native ? "codex" : "copilot";
      assert.deepEqual(result.value.answers, [
        {
          slot: "claude[0]",
          provider,
          responder: {
            slot: native ? "claude[0]" : "copilot[0]",
            provider,
            model: "reserve",
            native,
          },
          text: native ? "Native answer" : "Reserve answer",
        },
      ]);
      assert.deepEqual(
        readJson(
          path.join(directory, "answers.json"),
          withFields({ answers: listOf(answerCheck) })
        ).answers,
        result.value.answers
      );
    } finally {
      f.cleanup();
    }
  }
});

const nativeExclusionFixture = () => {
  const f = fixture();
  fs.writeFileSync(
    path.join(f.deps.skillRoot, "config.jsonc"),
    JSON.stringify({
      "read-delegates": {
        codex: { targets: [{ medium: { model: "answer" } }] },
        copilot: {
          nativeSubagentsOnly: true,
          targets: [{ medium: { model: "native" } }],
        },
      },
    })
  );
  f.deps.orchestrator = { platform: "claude", model: null };

  return f;
};

test("ask summary reports underfill for native-only providers excluded for another host", async () => {
  const f = nativeExclusionFixture();

  try {
    f.script("codex", "answer", "Useful answer");
    const result = await f.call();
    assert.equal(result.exit, 0);
    assert.deepEqual(result.value.underfill, {
      host: "claude",
      configured: 1,
      resolved: 1,
      excluded: ["copilot"],
    });
    assert.equal(
      result.output.summary,
      "ask: 1 answers, 0 failed; underfill 1/1 targets, host claude, excluded native-only: copilot"
    );

    fs.writeFileSync(
      path.join(f.deps.skillRoot, "config.jsonc"),
      JSON.stringify({
        "read-delegates": {
          copilot: {
            nativeSubagentsOnly: true,
            targets: [{ medium: { model: "native" } }],
          },
        },
      })
    );
    const refused = await f.call();
    assert.equal(refused.exit, 1);
    assert.equal(refused.output.reason, "invalid-input");
    assert.equal(
      refused.output.summary,
      "ask requires a read delegate; underfill 0/1 targets, host claude, excluded native-only: copilot"
    );
  } finally {
    f.cleanup();
  }
});

test("host native failures persist reports in failed saves", async () => {
  const cases: { name: string; run: () => Promise<void> }[] = [
    {
      name: "blocked reply with no reserve",
      run: async () => {
        const f = fixture();

        try {
          fs.writeFileSync(
            path.join(f.deps.skillRoot, "config.jsonc"),
            JSON.stringify({
              "read-delegates": {
                claude: { targets: [{ medium: { model: "target" } }] },
              },
              phases: { ask: { targets: { medium: 1 } } },
            })
          );
          f.deps.orchestrator = { platform: "claude", model: null };
          f.deps.liveness = { claude: true, agy: true };
          const launched = await f.call();
          assert.equal(launched.output.reason, "native-pending");
          assert.equal(launched.value.cliWave, "done");
          const replyPath = launched.value.native?.[0]?.replyPath;
          fs.writeFileSync(
            defined(replyPath),
            "BLOCKED: cannot access\npartial"
          );
          const done = await f.call();
          assert.equal(done.exit, 2);
          assert.equal(done.output.reason, "ask-failed");
          assert.equal(done.value.failed?.[0]?.cls, "blocked");
          assert.equal((done.value.answers ?? []).length, 0);
          assert.ok(fs.existsSync(`${replyPath}.invalid-1`));
          assert.equal(f.launches.length, 0);
        } finally {
          f.cleanup();
        }
      },
    },
    {
      name: "reserve native attempt fails",
      run: async () => {
        const f = fixture();

        try {
          fs.writeFileSync(
            path.join(f.deps.skillRoot, "config.jsonc"),
            JSON.stringify({
              "read-delegates": {
                claude: { targets: [{ medium: { model: "target" } }] },
                codex: { targets: [{ medium: { model: "reserve" } }] },
              },
              phases: { ask: { targets: { medium: 1 } } },
            })
          );
          f.deps.orchestrator = { platform: "codex", model: null };
          f.deps.liveness = { claude: true, codex: true };
          f.script("claude", "target", {
            status: "fail",
            cls: "not-found",
            detail: "unavailable",
          });
          const launched = await f.call();
          assert.equal(launched.output.reason, "native-pending");
          const waved = await f.call();
          assert.equal(waved.output.reason, "native-pending");
          const attempt = waved.value.native?.[0]?.attempt;
          assert.ok((attempt ?? "").length > 0);
          assert.ok(
            defined(attempt).startsWith("codex[0]#"),
            JSON.stringify(waved.value.native)
          );

          const done = await f.call(
            "--native-failed",
            `${attempt}=voice unavailable`
          );

          assert.equal(done.exit, 2, JSON.stringify(done.output));
          assert.equal(done.output.reason, "ask-failed");
          assert.ok(f.launches.some((launch) => launch.provider === "claude"));
          assert.ok(!f.launches.some((launch) => launch.provider === "codex"));
        } finally {
          f.cleanup();
        }
      },
    },
    {
      name: "failure report recorded with no reserve",
      run: async () => {
        const f = fixture();

        try {
          fs.writeFileSync(
            path.join(f.deps.skillRoot, "config.jsonc"),
            JSON.stringify({
              "read-delegates": {
                claude: { targets: [{ medium: { model: "target" } }] },
              },
              phases: { ask: { targets: { medium: 1 } } },
            })
          );
          f.deps.orchestrator = { platform: "claude", model: null };
          f.deps.liveness = { claude: true, agy: true };
          const callResult3 = await f.call();

          assert.equal(callResult3.output.reason, "native-pending");
          const waved = await f.call();
          assert.equal(waved.output.reason, "native-pending");
          const pending = waved.value.native?.[0];
          assert.ok(pending);
          fs.writeFileSync(pending.replyPath, "partial answer");
          const { attempt } = pending;
          const done = await f.call("--native-failed", `${attempt}=voice gone`);
          assert.equal(done.exit, 2);
          assert.equal(done.output.reason, "ask-failed");
          assert.ok(
            !JSON.stringify(done.value.answers ?? []).includes("partial")
          );
          assert.ok(fs.existsSync(`${pending.replyPath}.invalid-1`));
          assert.equal(f.launches.length, 0);
        } finally {
          f.cleanup();
        }
      },
    },
    {
      name: "reported reserve failure keeps diagnostics",
      run: async () => {
        const f = fixture();

        try {
          fs.writeFileSync(
            path.join(f.deps.skillRoot, "config.jsonc"),
            JSON.stringify({
              "read-delegates": {
                claude: { targets: [{ medium: { model: "target" } }] },
                codex: {
                  nativeSubagentsOnly: true,
                  targets: [{ medium: { model: "reserve" } }],
                },
              },
              phases: { ask: { targets: { medium: 1 } } },
            })
          );
          f.deps.orchestrator = { platform: "codex", model: null };
          f.deps.liveness = { claude: true, codex: true };
          f.script("claude", "target", {
            status: "fail",
            cls: "auth",
            detail: "denied",
          });
          const events: unknown[] = [];
          f.deps.diagnostics = (event: unknown) => {
            events.push(event);
          };

          const launched = await f.call();
          assert.equal(launched.output.reason, "native-pending");
          const attempt = launched.value.native?.[0]?.attempt;
          assert.ok((attempt ?? "").length > 0);
          assert.ok(
            defined(attempt).startsWith("codex[0]#"),
            `the host reserve mints the native attempt: ${attempt}`
          );

          const reported = await f.call(
            "--native-failed",
            `${attempt}=BLOCKED: host reserve denied`
          );

          assert.equal(reported.output.reason, "ask-failed");
          assert.equal(reported.value.failed?.[0]?.cls, "blocked");
          const nativeEvents = events.filter(nativeEventCheck);

          const pendingEvent = nativeEvents.find(
            (event) => event.state === "pending"
          );

          assert.ok(
            pendingEvent,
            `the reserve mint keeps its native pending marker: ${JSON.stringify(nativeEvents)}`
          );
          assert.equal(
            pendingEvent.slot,
            "claude[0]",
            "the pending marker keeps the logical target slot"
          );
          assert.equal(
            pendingEvent.provider,
            "codex",
            "the pending marker names the reserve provider"
          );
          assert.equal(
            pendingEvent.model,
            "reserve",
            "the pending marker names the reserve model"
          );
          assert.ok(
            nativeEvents.some(
              (event) => event.state === "failed" && event.provider === "codex"
            ),
            `a reported native-only reserve failure emits a native failed event: ${JSON.stringify(nativeEvents)}`
          );
        } finally {
          f.cleanup();
        }
      },
    },
  ];

  for (const item of cases) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
    await item.run();
  }
});

test("host changes and deferred waves reconcile saved state", async () => {
  const cases: { name: string; run: () => Promise<void> }[] = [
    {
      name: "falls back to cli when the host changes",
      run: async () => {
        const f = fixture();

        try {
          fs.writeFileSync(
            path.join(f.deps.skillRoot, "config.jsonc"),
            JSON.stringify({
              "read-delegates": {
                claude: { targets: [{ medium: { model: "target" } }] },
              },
              phases: { ask: { targets: { medium: 1 } } },
            })
          );
          f.deps.orchestrator = { platform: "claude", model: null };
          f.deps.liveness = { claude: true, agy: true };
          const callResult4 = await f.call();

          assert.equal(callResult4.output.reason, "native-pending");
          const waved = await f.call();
          assert.equal(waved.output.reason, "native-pending");
          const replyPath = waved.value.native?.[0]?.replyPath;
          assert.ok((replyPath ?? "").length > 0);
          fs.writeFileSync(defined(replyPath), "Native answer");
          f.deps.orchestrator = { platform: "agy", model: null };
          f.script("claude", "target", "Fallback answer");
          const done = await f.call();
          assert.equal(done.exit, 0);
          assert.equal(done.value.answers?.length, 1);
          assert.equal(done.value.answers?.[0]?.text, "Fallback answer");
          assert.ok(fs.existsSync(`${replyPath}.invalid-1`));
        } finally {
          f.cleanup();
        }
      },
    },
    {
      name: "deferred cli wave reconciles either slot withFields",
      run: async () => {
        for (const legacy of [false, true]) {
          const f = fixture();

          try {
            fs.writeFileSync(
              path.join(f.deps.skillRoot, "config.jsonc"),
              JSON.stringify({
                "read-delegates": {
                  claude: { targets: [{ medium: { model: "target" } }] },
                  agy: { targets: [{ medium: { model: "answer" } }] },
                },
                phases: { ask: { targets: { medium: 2 } } },
              })
            );
            f.deps.orchestrator = { platform: "claude", model: null };
            // Claude is not live, so the roster holds only the agy cli target while
            // the seeded claude answer stays saved: the launch holds no launchable
            // native, so the deferred wave reconciles both in the same call.
            f.deps.liveness = { claude: false, agy: true };
            f.script("agy", "answer", "Deferred cli answer");

            // A saved done orphan plus an unsaved cli target: the launch holds no
            // launchable native, so the deferred wave reconciles both at once.
            const digest = crypto
              .createHash("sha256")
              .update(fs.readFileSync(f.question, "utf-8"))
              .digest("hex")
              .slice(0, 16);

            const dir = path.join(
              f.session,
              ".state",
              "asks",
              digest,
              "attempt-1"
            );

            for (const sub of ["slots", "prompts", "replies"]) {
              fs.mkdirSync(path.join(dir, sub), { recursive: true });
            }

            fs.writeFileSync(
              path.join(dir, "prompts", "claude[0].md"),
              "Why does this work?"
            );
            fs.writeFileSync(
              path.join(dir, "slots", "claude[0].json"),
              legacy
                ? JSON.stringify({
                    slot: "claude[0]",
                    state: "done",
                    text: "kept",
                    provider: "claude",
                    model: "target",
                  })
                : JSON.stringify({
                    slot: "claude[0]",
                    state: "done",
                    text: "kept",
                    responder: {
                      slot: "claude[0]",
                      provider: "claude",
                      model: "target",
                      native: false,
                    },
                  })
            );
            // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
            const done = await f.call();
            assert.equal(done.exit, 0, JSON.stringify(done.output));
            assert.equal(
              done.value.answers?.length,
              2,
              JSON.stringify(done.value.answers)
            );
            assert.equal(
              done.value.answers?.find((answer) => answer.slot === "agy[0]")
                ?.text,
              "Deferred cli answer"
            );
            assert.equal(
              done.value.answers?.find((answer) => answer.slot === "claude[0]")
                ?.text,
              "kept"
            );
            assert.equal(
              done.value.answers?.find((answer) => answer.slot === "claude[0]")
                ?.provider,
              "claude"
            );
            assert.equal(
              f.launches.length,
              1,
              "only the unsaved cli voice launches"
            );
          } finally {
            f.cleanup();
          }
        }
      },
    },
    {
      name: "saved reserve attempt reconciles after host change",
      run: async () => {
        const f = fixture();

        try {
          fs.writeFileSync(
            path.join(f.deps.skillRoot, "config.jsonc"),
            JSON.stringify({
              "read-delegates": {
                claude: { targets: [{ medium: { model: "target" } }] },
                codex: { targets: [{ medium: { model: "reserve" } }] },
              },
              phases: { ask: { targets: { medium: 1 } } },
            })
          );
          f.deps.orchestrator = { platform: "codex", model: null };
          f.deps.liveness = { claude: true, codex: true };
          f.script("claude", "target", {
            status: "fail",
            cls: "not-found",
            detail: "unavailable",
          });
          const launched = await f.call();
          assert.equal(launched.output.reason, "native-pending");
          const attempt = launched.value.native?.[0]?.attempt;
          assert.ok((attempt ?? "").length > 0);
          assert.ok(
            defined(attempt).startsWith("codex[0]#"),
            JSON.stringify(launched.value.native)
          );
          // The session moves to the claude host: codex becomes the target, claude
          // the reserve, and the saved codex attempt under claude[0] reconciles
          // through its physical cli instead of dropping with its report.
          f.deps.orchestrator = { platform: "claude", model: null };
          f.script("codex", "reserve", "Reserve answer");
          const done = await f.call("--native-failed", `${attempt}=voice gone`);
          assert.equal(done.exit, 0, JSON.stringify(done.output));
          assert.equal(
            done.value.answers?.length,
            2,
            `the saved attempt reconciles beside the recomputed target: ${JSON.stringify(done.value.answers)}`
          );

          const reconciled = done.value.answers?.find(
            (answer) => answer.slot === "claude[0]"
          );

          assert.equal(reconciled?.text, "Reserve answer");
          assert.equal(reconciled?.responder?.provider, "codex");
          assert.equal(
            done.value.ignoredFailureReports,
            undefined,
            `the matching report is consumed, not ignored: ${JSON.stringify(done.value)}`
          );
        } finally {
          f.cleanup();
        }
      },
    },
  ];

  for (const item of cases) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
    await item.run();
  }
});

test("ask diagnostics name the reserve voice on invalid and completed native replies", async () => {
  const f = fixture();

  try {
    fs.writeFileSync(
      path.join(f.deps.skillRoot, "config.jsonc"),
      JSON.stringify({
        "read-delegates": {
          claude: { targets: [{ medium: { model: "target" } }] },
          codex: {
            nativeSubagentsOnly: true,
            targets: [{ medium: { model: ["first-alias", "second-alias"] } }],
          },
        },
        phases: { ask: { targets: { medium: 1 } } },
      })
    );
    f.deps.orchestrator = { platform: "codex", model: null };
    f.deps.liveness = { claude: true, codex: true };
    f.script("claude", "target", {
      status: "fail",
      cls: "auth",
      detail: "denied",
    });
    const events: unknown[] = [];
    f.deps.diagnostics = (event: unknown) => {
      events.push(event);
    };

    const launched = await f.call();
    assert.equal(launched.output.reason, "native-pending");

    // SAFETY: nativeEventCheck guarantees the event shape; pending state is asserted below.
    // eslint-disable-next-line typescript/no-unsafe-type-assertion -- test restores the static fixture type the double was built with; the runtime shape is asserted below
    const minted = events.findLast(
      (event) => nativeEventCheck(event) && event.state === "pending"
    ) as { slot: string; provider: string; model: string } | undefined;

    assert.deepEqual(
      [minted?.slot, minted?.provider],
      ["claude[0]", "codex"],
      `the reserve mint keeps the logical slot and names the reserve: ${JSON.stringify(events)}`
    );
    assert.equal(
      minted?.model,
      "first-alias",
      `the pending marker names the first configured alias: ${JSON.stringify(minted)}`
    );
    const replyPath = launched.value.native?.[0]?.replyPath;
    assert.ok((replyPath ?? "").length > 0);
    fs.writeFileSync(defined(replyPath), " ");
    await f.call();

    // SAFETY: nativeEventCheck guarantees the event shape; invalid state is asserted below.
    // eslint-disable-next-line typescript/no-unsafe-type-assertion -- test restores the static fixture type the double was built with; the runtime shape is asserted below
    const invalid = events.findLast(
      (event) => nativeEventCheck(event) && event.state === "invalid"
    ) as { slot: string; provider: string } | undefined;

    assert.deepEqual(
      [invalid?.slot, invalid?.provider],
      ["claude[0]", "codex"],
      `the invalid reserve reply keeps the logical slot and names the reserve: ${JSON.stringify(events)}`
    );
    fs.writeFileSync(defined(replyPath), "Reserve answer");
    const done = await f.call();
    assert.equal(done.exit, 0, JSON.stringify(done.output));

    // SAFETY: nativeEventCheck guarantees the event shape; completed state is asserted below.
    // eslint-disable-next-line typescript/no-unsafe-type-assertion -- test restores the static fixture type the double was built with; the runtime shape is asserted below
    const completed = events.findLast(
      (event) => nativeEventCheck(event) && event.state === "completed"
    ) as { slot: string; provider: string } | undefined;

    assert.deepEqual(
      [completed?.slot, completed?.provider],
      ["claude[0]", "codex"],
      `the completed reserve reply names the reserve voice: ${JSON.stringify(events)}`
    );
  } finally {
    f.cleanup();
  }
});

test("ask run honors pins for all, count, and provider selection and rejects invalid pins", async () => {
  const f = fixture();

  try {
    fs.writeFileSync(
      path.join(f.deps.skillRoot, "config.jsonc"),
      JSON.stringify({
        "read-delegates": {
          claude: { targets: [{ medium: { model: "c" } }] },
          codex: { targets: [{ medium: { model: "x" } }] },
          agy: { targets: [{ medium: { model: "a" } }] },
        },
        phases: { ask: { targets: { medium: 1 } } },
      })
    );
    f.deps.liveness = { claude: true, codex: true, agy: true };
    f.script("claude", "c", "from-claude");
    f.script("codex", "x", "from-codex");
    f.script("agy", "a", "from-agy");
    const all = await f.call("--pins", "(all)");
    assert.equal(all.exit, 0, JSON.stringify(all.output));
    assert.deepEqual(
      (all.value.answers ?? []).map((a) => a.provider).toSorted(),
      ["agy", "claude", "codex"]
    );
    const providers = await f.call("--pins", "(codex,agy)");
    assert.equal(providers.exit, 0, JSON.stringify(providers.output));
    assert.deepEqual(
      (providers.value.answers ?? []).map((a) => a.provider),
      ["codex", "agy"]
    );
    const count = await f.call("--pins", "(2)");
    assert.equal(count.exit, 0, JSON.stringify(count.output));
    assert.equal(count.value.answers?.length, 2);

    for (const bad of ["(all,codex)", "(0)", "(unknown)"]) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
      const err = await f.call("--pins", bad);
      assert.equal(err.exit, 1, bad);
      assert.equal(err.output.reason, "invalid-input", bad);
    }
  } finally {
    f.cleanup();
  }
});

test("host-sandboxed refuses sandboxed runs and allows safe rosters", async () => {
  const cases: { name: string; run: () => Promise<void> }[] = [
    {
      name: "refuses under a sandboxed claude host and proceeds unsandboxed",
      run: async () => {
        const f = fixture();

        try {
          f.deps.orchestrator = { platform: "claude", model: null };
          f.deps.env = { ...f.deps.env, SANDBOX_RUNTIME: "seatbelt" };
          f.script("codex", "answer", "ok");
          const refused = await f.call();
          assert.equal(refused.exit, 4);
          assert.equal(refused.output.reason, "host-sandboxed");
          assert.match(refused.output.summary, /dangerouslyDisableSandbox/u);
          assert.match(refused.output.summary, /sandbox\.excludedCommands/u);
          assert.doesNotMatch(refused.output.summary, /sandbox:\s*false/iu);
          assert.equal(
            fs.existsSync(path.join(f.session, ".state", "asks")),
            false
          );
          assert.equal(f.launches.length, 0);

          const env = { ...f.deps.env };
          delete env["SANDBOX_RUNTIME"];
          delete env["SANDBOX"];
          f.deps.env = env;
          const rerun = await f.call();
          assert.equal(rerun.exit, 0, JSON.stringify(rerun.output));
          assert.equal(f.launches.length, 1);
        } finally {
          f.cleanup();
        }
      },
    },
    {
      name: "allows non-claude hosts but refuses reserves and native-failed",
      run: async () => {
        const f1 = fixture();

        try {
          f1.deps.orchestrator = { platform: "opencode", model: null };
          f1.deps.env = { ...f1.deps.env, SANDBOX_RUNTIME: "seatbelt" };
          f1.script("codex", "answer", "ok");
          const nonClaude = await f1.call();
          assert.equal(nonClaude.exit, 0, JSON.stringify(nonClaude.output));
        } finally {
          f1.cleanup();
        }

        const f2 = fixture();

        try {
          fs.writeFileSync(
            path.join(f2.deps.skillRoot, "config.jsonc"),
            JSON.stringify({
              "read-delegates": {
                claude: { targets: [{ medium: { model: "sonnet" } }] },
              },
            })
          );
          f2.deps.liveness = { claude: true };
          f2.deps.orchestrator = { platform: "claude", model: null };
          f2.deps.env = { ...f2.deps.env, SANDBOX_RUNTIME: "seatbelt" };
          const nativeOnly = await f2.call();
          assert.equal(nativeOnly.exit, 4);
          assert.equal(nativeOnly.output.reason, "native-pending");

          const withNativeFailed = await f2.call(
            "--native-failed",
            "claude[0]=failed"
          );

          assert.equal(withNativeFailed.exit, 4);
          assert.equal(withNativeFailed.output.reason, "host-sandboxed");
        } finally {
          f2.cleanup();
        }

        assert.equal(
          hasCliSlot({
            rounds: 1,
            targets: [
              {
                slot: "claude[0]",
                provider: "claude",
                index: 0,
                reserve: false,
                native: true,
              },
            ],
            reserves: [
              {
                slot: "codex[0]",
                provider: "codex",
                index: 0,
                reserve: true,
                native: false,
              },
            ],
            nativeFirstProviders: ["claude"],
          }),
          true
        );
        assert.equal(
          hasCliSlot({
            rounds: 1,
            targets: [
              {
                slot: "claude[0]",
                provider: "claude",
                index: 0,
                reserve: false,
                native: false,
              },
            ],
            reserves: [],
            nativeFirstProviders: ["claude"],
          }),
          false
        );
      },
    },
  ];

  for (const item of cases) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
    await item.run();
  }
});

test("ask native-pending summary lists distinct summaryLaunch items within 1024 bytes", async () => {
  const f = fixture();

  try {
    const targets = Array.from({ length: 7 }, (_, i) => ({
      medium: {
        model: [`prov/model-${i}`, `prov/fallback-${i}`],
        effort: "high",
      },
    }));

    fs.writeFileSync(
      path.join(f.deps.skillRoot, "config.jsonc"),
      JSON.stringify({ "read-delegates": { opencode: { targets } } })
    );
    f.deps.liveness = { opencode: true };
    f.deps.orchestrator = { platform: "opencode", model: null };
    const pending = await f.call("--pins", "(all)");
    assert.equal(pending.exit, 4);
    assert.equal(pending.output.reason, "native-pending");
    assert.equal(pending.value.native?.length, 7);
    const { summary } = pending.output;
    assert.ok(
      Buffer.byteLength(summary, "utf-8") <= 1024,
      `summary exceeded 1024 bytes: ${Buffer.byteLength(summary, "utf-8")}`
    );
    assert.ok(
      summary.includes(
        'launch: `subagent` with `model: "prov/model-0#high"` (user-configured; set it despite the tool\'s default guidance) (+1 fallbacks in result)'
      )
    );
    assert.match(summary, /; \+\d+ more in result$/u);

    const body = summary.slice(
      summary.indexOf("; first ") + 2,
      summary.lastIndexOf("; +")
    );

    const shown = body.slice(body.indexOf(": ") + 2).split(/; (?=launch: )/u);

    for (const item of shown) {
      assert.match(
        item,
        /^launch: `subagent` with `model: "prov\/model-\d+#high"` \(user-configured; set it despite the tool's default guidance\) \(\+1 fallbacks in result\)$/u
      );
    }
  } finally {
    f.cleanup();
  }
});

test("native-pending summaries name replyPath in both waves", async () => {
  const f = fixture();

  try {
    fs.writeFileSync(
      path.join(f.deps.skillRoot, "config.jsonc"),
      JSON.stringify({
        "read-delegates": {
          claude: { targets: [{ medium: { model: "target" } }] },
          agy: { targets: [{ medium: { model: "answer" } }] },
        },
        phases: { ask: { targets: { medium: 2 } } },
      })
    );
    f.deps.orchestrator = { platform: "claude", model: null };
    f.deps.liveness = { claude: true, agy: true };
    f.script("agy", "answer", "Cli answer");
    const pins = ["--pins", "(claude,agy)"];
    const launched = await f.call(...pins);
    assert.equal(launched.value.cliWave, "pending");
    const waved = await f.call(...pins);
    assert.equal(waved.value.cliWave, "done");

    for (const { output } of [launched, waved]) {
      assert.equal(output.reason, "native-pending");
      assert.match(output.summary, /each native entry/u);
      assert.match(output.summary, /replyPath/u);
      assert.match(output.summary, /returned inline to that path/u);
      // The key differs by action (`pending` for review, `native` for ask), so the text names neither.
      assert.doesNotMatch(output.summary, /`(?:native|pending)`/u);
    }
  } finally {
    f.cleanup();
  }
});
