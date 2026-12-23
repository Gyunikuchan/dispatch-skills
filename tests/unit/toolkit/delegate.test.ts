import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";

import type { JsonObject } from "../../../skills/dispatch/scripts/lib/json.ts";
import { normalizePlatform } from "../../../skills/dispatch/scripts/lib/platform-registry.ts";
import { writeDb } from "../../../skills/dispatch/scripts/lib/session-db.ts";
import { main } from "../../../skills/dispatch/scripts/toolkit/cli.ts";
import { delegateStateKey } from "../../../skills/dispatch/scripts/toolkit/delegate.ts";
import { hasCliSlot } from "../../../skills/dispatch/scripts/toolkit/fanout.ts";
import { appendRecords } from "../../../skills/dispatch/scripts/toolkit/ledger-append.ts";
import { foldLedger } from "../../../skills/dispatch/scripts/toolkit/ledger.ts";
import { SUMMARY_MAX_BYTES } from "../../../skills/dispatch/scripts/toolkit/output.ts";
import { defaultTestHost } from "../../helpers/default-host.ts";
import {
  anything,
  defined,
  flag,
  listOf,
  literal,
  narrow,
  optional,
  readJson,
  text,
  withFields,
} from "../../helpers/guards.ts";
import { leaseNames, sessionFixture } from "./helpers/session.ts";

const answerCheck = withFields({
  slot: text,
  platform: text,
  responder: optional(
    withFields({ slot: text, platform: text, model: text, native: flag })
  ),
  text,
});

const delegateValueCheck = withFields({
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
  fallbacks: optional(anything),
  ignoredFailureReports: optional(anything),
});

const nativeEventCheck = withFields({
  kind: literal("native"),
  state: text,
  slot: optional(text),
  platform: optional(text),
  model: optional(text),
});

const fixture = (native = false) => {
  const f = sessionFixture({ memory: true });
  const skill = path.join(f.root, "skill");
  fs.mkdirSync(skill);
  fs.writeFileSync(
    path.join(skill, "config.jsonc"),
    JSON.stringify({
      reasoning: {
        codex: {
          nativeSubagentsOnly: native,
          targets: [{ medium: { model: "answer", effort: "high" } }],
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
      return normalizePlatform(platform);
    }

    return defaultTestHost(f.deps.skillRoot);
  };

  const call = async (...options: string[]) => {
    f.lines.length = 0;
    const args = [...options];

    if (!args.includes("--host")) {
      args.push("--host", hostFor());
    }

    const exit = await main(
      ["delegate", "run", question, "--session", f.session, ...args],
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
        return narrow(raw, delegateValueCheck);
      },
    };
  };

  const digest = () =>
    delegateStateKey({
      host: hostFor(),
      question: fs.readFileSync(question, "utf-8"),
      level: "medium",
      pins: null,
    });

  const digestDirectory = () =>
    path.join(f.session, ".state", "delegates", digest());

  const seedLease = (pid: number) => {
    writeDb(f.session, (db) => {
      db.prepare(
        "INSERT INTO leases(name, pid, host, at) VALUES (?, ?, ?, ?)"
      ).run(
        `delegate:${digest()}`,
        pid,
        f.deps.host,
        "2026-01-01T00:00:00.000Z"
      );
    });
  };

  return { ...f, question, call, digest, digestDirectory, seedLease };
};

test("delegate run returns sanitized source answers and launches a new completed attempt", async () => {
  const f = fixture();

  try {
    f.script(
      "codex",
      "answer",
      "\u001B[31mUseful `answer`\u001B[0m\n```sh\nsecret\n```\n<!--visible-->"
    );
    assert.equal(fs.existsSync(f.digestDirectory()), false);
    const first = await f.call();
    assert.equal(first.exit, 0);
    assert.equal(
      fs.existsSync(
        path.join(f.digestDirectory(), "attempt-1", "answers.json")
      ),
      true
    );
    assert.deepEqual(first.value.answers, [
      {
        slot: "codex[0]",
        platform: "codex",
        responder: {
          slot: "codex[0]",
          platform: "codex",
          model: "answer",
          native: false,
        },
        text: "Useful answer &lt;!--visible--&gt;",
      },
    ]);
    assert.match(first.output.summary, /^delegate: 1 answers, 0 failed$/u);
    const callResult = await f.call();

    assert.equal(callResult.exit, 0);
    assert.equal(f.launches.length, 2);
    assert.match(defined(f.launches[1]).request.promptPath, /attempt-2/u);

    const firstPrompt = fs.readFileSync(
      defined(f.launches[0]).request.promptPath,
      "utf-8"
    );

    assert.match(firstPrompt, /Why does this work\?/u);
    assert.match(firstPrompt, /Platform delegates receive a `\[DEADLINE\]`/u);
    assert.doesNotMatch(firstPrompt, /CLI delegates/u);
    assert.equal(f.launches[0]?.request.sessionRoot, f.session);
    assert.deepEqual(foldLedger(f.session).records, []);
  } finally {
    f.cleanup();
  }
});

test("delegate run takes the question from stdin - or inline --text and refuses a question file beside --text or a blank --text", async () => {
  const f = fixture();

  try {
    f.script("codex", "answer", "Answer");

    const host = defaultTestHost(f.deps.skillRoot);

    const run = async (args: string[], stdin?: string) => {
      f.lines.length = 0;
      f.deps.readStdin = () => defined(stdin, "stdin");

      return await main(
        ["delegate", "run", ...args, "--session", f.session, "--host", host],
        f.deps
      );
    };

    assert.equal(await run(["-"], "\uFEFFQuestion via stdin?"), 0);
    assert.equal(await run(["--text", "Question via inline?"]), 0);
    assert.deepEqual(
      f.launches.map(
        ({ request }) =>
          /Question via (?<form>\w+)\?/u.exec(
            fs.readFileSync(request.promptPath, "utf-8")
          )?.groups?.["form"]
      ),
      ["stdin", "inline"]
    );

    for (const refused of [
      [f.question, "--text", "Conflict?"],
      ["--text", "   "],
    ]) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- each refusal is observed against the same session
      assert.equal(await run(refused), 1, refused.join(" "));
      assert.equal(f.output().reason, "invalid-input", refused.join(" "));
    }

    assert.equal(f.launches.length, 2);
  } finally {
    f.cleanup();
  }
});

test("delegate run launches without stableBriefPath and spills beside the slot log", async () => {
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

test("delegate run refuses missing input before launch", async () => {
  const f = fixture();

  try {
    fs.unlinkSync(f.question);
    const missing = await f.call();
    assert.equal(missing.exit, 1);
    assert.equal(missing.output.reason, "invalid-input");
    assert.equal(f.launches.length, 0);
  } finally {
    f.cleanup();
  }
});

test("delegate run exposes platform failures and retries the unfinished attempt", async () => {
  const f = fixture();

  try {
    f.script("codex", "answer", {
      status: "fail",
      cls: "auth",
      detail: "login required",
    });
    const failed = await f.call();
    assert.equal(failed.exit, 2);
    assert.equal(failed.output.reason, "delegate-failed");
    assert.equal(failed.value.failed?.[0]?.cls, "auth");
    f.script("codex", "answer", "recovered");
    const callResult2 = await f.call();

    assert.equal(callResult2.exit, 0);
    assert.match(defined(f.launches[1]).request.promptPath, /attempt-1/u);
  } finally {
    f.cleanup();
  }
});

test("delegate run holds an exclusive lease while a delegate is active", async () => {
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
        outcome: { status: "ok", text: "done", sessionId: null },
        invocations: [],
      };
    };

    f.deps.isAlive = () => true;

    const first = main(
      [
        "delegate",
        "run",
        f.question,
        "--session",
        f.session,
        "--host",
        "opencode",
      ],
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
    assert.deepEqual(leaseNames(f.session), [`delegate:${f.digest()}`]);
    const held = await f.call();
    assert.equal(held.exit, 3);
    assert.equal(held.output.reason, "lock-held");
    release();
    assert.equal(await first, 0);
    assert.deepEqual(leaseNames(f.session), []);
    assert.equal(fs.existsSync(path.join(f.digestDirectory(), "claim")), false);
  } finally {
    f.cleanup();
  }
});

test("delegate run refuses a live lease owner and takes over a dead one", async () => {
  const f = fixture();

  try {
    f.script("codex", "answer", "Useful answer");
    f.seedLease(99);
    f.deps.isAlive = () => true;
    const refused = await f.call();
    assert.equal(refused.exit, 3);
    assert.equal(refused.output.reason, "lock-held");
    assert.equal(f.launches.length, 0);
    assert.deepEqual(leaseNames(f.session), [`delegate:${f.digest()}`]);

    f.deps.isAlive = () => false;
    const taken = await f.call();
    assert.equal(taken.exit, 0);
    assert.equal(f.launches.length, 1);
    assert.deepEqual(leaseNames(f.session), []);
  } finally {
    f.cleanup();
  }
});

test("delegate run promotes native replies before publishing answers", async () => {
  const f = fixture(true);

  try {
    const pending = await f.call();
    assert.equal(pending.exit, 4);
    assert.equal(pending.output.reason, "native-pending");
    assert.ok(
      pending.output.summary.includes("launch: model answer, effort high")
    );
    const native = pending.value.native?.[0];
    assert.ok(native);
    const prompt = fs.readFileSync(native.promptPath, "utf-8");
    assert.match(prompt, /Why does this work\?/u);
    assert.ok(
      prompt.includes(
        `[REPLY FILE EXCEPTION]: You may write only to \`${native.replyPath}\``
      )
    );
    assert.ok(
      prompt.includes(
        // NOTE: parity: the shipped delegate prompt carries this sentence once, so the test repeats it to catch a reworded limit.
        "Work read-only: output only your reply; launch no subagents."
      )
    );
    assert.doesNotMatch(prompt, /edit no files/iu);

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
      platform: "codex",
      model: "answer",
      effort: "high",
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

test("delegate run consumes a native-first-only roster after one launch call", async () => {
  const f = fixture();

  try {
    fs.writeFileSync(
      path.join(f.deps.skillRoot, "config.jsonc"),
      JSON.stringify({
        reasoning: {
          claude: { targets: [{ medium: { model: "target" } }] },
        },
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

test("delegate run follows native-first launch wave consume order with a cli slot", async () => {
  const f = fixture();

  try {
    fs.writeFileSync(
      path.join(f.deps.skillRoot, "config.jsonc"),
      JSON.stringify({
        reasoning: {
          claude: { targets: [{ medium: { model: "target" } }] },
          agy: { targets: [{ medium: { model: "answer" } }] },
        },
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
    assert.ok(f.launches.some((launch) => launch.platform === "agy"));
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

test("delegate run keeps an unusable native reply pending in place after the cli wave", async () => {
  const f = fixture();

  try {
    fs.writeFileSync(
      path.join(f.deps.skillRoot, "config.jsonc"),
      JSON.stringify({
        reasoning: {
          claude: { targets: [{ medium: { model: "target" } }] },
          agy: { targets: [{ medium: { model: "answer" } }] },
        },
      })
    );
    f.deps.orchestrator = { platform: "claude", model: null };
    f.deps.liveness = { claude: true, agy: true };
    f.script("agy", "answer", "Cli answer");
    const pins = ["--pins", "(claude,agy)"];
    const launched = await f.call(...pins);
    assert.equal(launched.output.reason, "native-pending");

    const replyPath = defined(launched.value.native?.[0]?.replyPath);

    // An unusable reply stays pending in place; the wave never quarantines it.
    const unusable = "```sh\ninvalid\n```";
    fs.writeFileSync(replyPath, unusable);
    const held = await f.call(...pins);
    assert.equal(held.output.reason, "native-pending");
    assert.equal(held.value.cliWave, "done");
    assert.equal(fs.readFileSync(replyPath, "utf-8"), unusable);
    assert.equal(fs.existsSync(`${replyPath}.invalid-1`), false);

    fs.writeFileSync(replyPath, "Native answer");
    const done = await f.call(...pins);
    assert.equal(done.exit, 0, JSON.stringify(done.output));
    assert.equal(done.value.answers?.length, 2);
  } finally {
    f.cleanup();
  }
});

test("delegate run settles a ready native reply in the same call as the cli wave", async () => {
  const f = fixture();

  try {
    fs.writeFileSync(
      path.join(f.deps.skillRoot, "config.jsonc"),
      JSON.stringify({
        reasoning: {
          claude: { targets: [{ medium: { model: "target" } }] },
          agy: { targets: [{ medium: { model: "answer" } }] },
        },
      })
    );
    f.deps.orchestrator = { platform: "claude", model: null };
    f.deps.liveness = { claude: true, agy: true };
    f.script("agy", "answer", "Cli answer");
    const pins = ["--pins", "(claude,agy)"];
    const launched = await f.call(...pins);
    assert.equal(launched.output.reason, "native-pending");

    fs.writeFileSync(
      defined(launched.value.native?.[0]?.replyPath),
      "Native answer"
    );

    const waved = await f.call(...pins);
    assert.equal(waved.exit, 0, JSON.stringify(waved.output));
    assert.equal(waved.output.reason, "complete");
    assert.equal(waved.value.answers?.length, 2);
  } finally {
    f.cleanup();
  }
});

test("delegate run attributes reserve and cross-platform native answers to their actual responder", async () => {
  for (const native of [false, true]) {
    const f = fixture();

    try {
      fs.writeFileSync(
        path.join(f.deps.skillRoot, "config.jsonc"),
        JSON.stringify({
          reasoning: {
            claude: { targets: [{ medium: { model: "target" } }] },
            ...(native
              ? {
                  codex: {
                    targets: [{ medium: { model: "reserve" } }],
                  },
                }
              : { copilot: { targets: [{ medium: { model: "reserve" } }] } }),
          },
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

      const note =
        /; fallback claude\[0\]: reserve took over from target \(unavailable\)/u;

      if (native) {
        assert.equal(result.output.reason, "native-pending");
        assert.match(result.output.summary, note);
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
      const platform = native ? "codex" : "copilot";
      assert.match(result.output.summary, note);
      assert.deepEqual(result.value.fallbacks, [
        {
          slot: "claude[0]",
          failed: [
            {
              platform: "claude",
              model: "target",
              cls: "not-found",
              reason: "unavailable",
            },
          ],
          by: { platform, model: "reserve" },
        },
      ]);
      assert.deepEqual(result.value.answers, [
        {
          slot: "claude[0]",
          platform,
          responder: {
            slot: native ? "claude[0]" : "copilot[0]",
            platform,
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

test("delegate run drops the deadline sentence from a native-only slot prompt and keeps it on a CLI slot", async () => {
  const f = fixture();

  try {
    fs.writeFileSync(
      path.join(f.deps.skillRoot, "config.jsonc"),
      JSON.stringify({
        reasoning: {
          claude: { targets: [{ medium: { model: "cli" } }] },
          codex: {
            nativeSubagentsOnly: true,
            targets: [{ medium: { model: "native", effort: "high" } }],
          },
        },
      })
    );
    f.deps.orchestrator = { platform: "codex", model: "host-model" };
    f.script("claude", "cli", "CLI answer");

    const pending = await f.call("--pins", "(codex,claude)");
    assert.equal(pending.output.reason, "native-pending");
    assert.equal(pending.value.cliWave, "pending");
    assert.equal(f.launches.length, 0, "no CLI before the host launches");

    const deadline = /Platform delegates receive a `\[DEADLINE\]`/u;

    assert.doesNotMatch(
      fs.readFileSync(defined(pending.value.native?.[0]).promptPath, "utf-8"),
      deadline
    );

    const waved = await f.call("--pins", "(codex,claude)");
    assert.equal(waved.value.cliWave, "done");

    assert.match(
      fs.readFileSync(defined(f.launches[0]).request.promptPath, "utf-8"),
      deadline
    );
  } finally {
    f.cleanup();
  }
});

const nativeExclusionFixture = () => {
  const f = fixture();
  fs.writeFileSync(
    path.join(f.deps.skillRoot, "config.jsonc"),
    JSON.stringify({
      reasoning: {
        codex: { targets: [{ medium: { model: "answer" } }] },
        copilot: {
          nativeSubagentsOnly: true,
          targets: [{ medium: { model: "native", effort: "high" } }],
        },
      },
    })
  );
  f.deps.orchestrator = { platform: "claude", model: null };

  return f;
};

test("delegate summary reports underfill for native-only platforms excluded for another host", async () => {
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
      "delegate: 1 answers, 0 failed; underfill 1/1 targets, host claude, excluded native-only: copilot"
    );

    fs.writeFileSync(
      path.join(f.deps.skillRoot, "config.jsonc"),
      JSON.stringify({
        reasoning: {
          copilot: {
            nativeSubagentsOnly: true,
            targets: [{ medium: { model: "native", effort: "high" } }],
          },
        },
      })
    );
    const refused = await f.call();
    assert.equal(refused.exit, 1);
    assert.equal(refused.output.reason, "invalid-input");
    assert.equal(
      refused.output.summary,
      "delegate run requires a reasoning delegate; underfill 0/1 targets, host claude, excluded native-only: copilot"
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
              reasoning: {
                claude: { targets: [{ medium: { model: "target" } }] },
              },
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
          assert.equal(done.output.reason, "delegate-failed");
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
              reasoning: {
                claude: { targets: [{ medium: { model: "target" } }] },
                codex: { targets: [{ medium: { model: "reserve" } }] },
              },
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
          assert.equal(done.output.reason, "delegate-failed");
          assert.ok(f.launches.some((launch) => launch.platform === "claude"));
          assert.ok(!f.launches.some((launch) => launch.platform === "codex"));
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
              reasoning: {
                claude: { targets: [{ medium: { model: "target" } }] },
              },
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
          assert.equal(done.output.reason, "delegate-failed");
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
              reasoning: {
                claude: { targets: [{ medium: { model: "target" } }] },
                codex: {
                  nativeSubagentsOnly: true,
                  targets: [{ medium: { model: "reserve", effort: "high" } }],
                },
              },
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

          assert.equal(reported.output.reason, "delegate-failed");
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
            pendingEvent.platform,
            "codex",
            "the pending marker names the reserve platform"
          );
          assert.equal(
            pendingEvent.model,
            "reserve",
            "the pending marker names the reserve model"
          );
          assert.ok(
            nativeEvents.some(
              (event) => event.state === "failed" && event.platform === "codex"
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

test("host changes start a new state key and deferred waves reconcile saved state", async () => {
  const cases: { name: string; run: () => Promise<void> }[] = [
    {
      name: "a host change runs the cli under its own state key",
      run: async () => {
        const f = fixture();

        try {
          fs.writeFileSync(
            path.join(f.deps.skillRoot, "config.jsonc"),
            JSON.stringify({
              reasoning: {
                claude: { targets: [{ medium: { model: "target" } }] },
              },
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
          // The native reply belongs to the claude-host key and stays unread.
          assert.equal(
            fs.readFileSync(defined(replyPath), "utf-8"),
            "Native answer"
          );
          assert.equal(
            fs.readdirSync(path.join(f.session, ".state", "delegates")).length,
            2
          );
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
                reasoning: {
                  claude: { targets: [{ medium: { model: "target" } }] },
                  agy: { targets: [{ medium: { model: "answer" } }] },
                },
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
            const digest = delegateStateKey({
              host: "claude",
              question: fs.readFileSync(f.question, "utf-8"),
              level: "medium",
              pins: null,
            });

            const dir = path.join(
              f.session,
              ".state",
              "delegates",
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
                    platform: "claude",
                    model: "target",
                  })
                : JSON.stringify({
                    slot: "claude[0]",
                    state: "done",
                    text: "kept",
                    responder: {
                      slot: "claude[0]",
                      platform: "claude",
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
                ?.platform,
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
  ];

  for (const item of cases) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
    await item.run();
  }
});

test("delegate diagnostics name the reserve voice on invalid and completed native replies", async () => {
  const f = fixture();

  try {
    fs.writeFileSync(
      path.join(f.deps.skillRoot, "config.jsonc"),
      JSON.stringify({
        reasoning: {
          claude: { targets: [{ medium: { model: "target" } }] },
          codex: {
            nativeSubagentsOnly: true,
            targets: [
              {
                medium: {
                  model: ["first-alias", "second-alias"],
                  effort: "high",
                },
              },
            ],
          },
        },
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
    ) as { slot: string; platform: string; model: string } | undefined;

    assert.deepEqual(
      [minted?.slot, minted?.platform],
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
    ) as { slot: string; platform: string } | undefined;

    assert.deepEqual(
      [invalid?.slot, invalid?.platform],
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
    ) as { slot: string; platform: string } | undefined;

    assert.deepEqual(
      [completed?.slot, completed?.platform],
      ["claude[0]", "codex"],
      `the completed reserve reply names the reserve voice: ${JSON.stringify(events)}`
    );
  } finally {
    f.cleanup();
  }
});

test("delegate run honors pins for all, count, and platform selection and rejects invalid pins", async () => {
  const f = fixture();

  try {
    fs.writeFileSync(
      path.join(f.deps.skillRoot, "config.jsonc"),
      JSON.stringify({
        reasoning: {
          claude: { targets: [{ medium: { model: "c" } }] },
          codex: { targets: [{ medium: { model: "x" } }] },
          agy: { targets: [{ medium: { model: "a" } }] },
        },
      })
    );
    f.deps.liveness = { claude: true, codex: true, agy: true };
    f.script("claude", "c", "from-claude");
    f.script("codex", "x", "from-codex");
    f.script("agy", "a", "from-agy");
    const all = await f.call("--pins", "(all)");
    assert.equal(all.exit, 0, JSON.stringify(all.output));
    assert.deepEqual(
      (all.value.answers ?? []).map((a) => a.platform).toSorted(),
      ["agy", "claude", "codex"]
    );
    const platforms = await f.call("--pins", "(codex,agy)");
    assert.equal(platforms.exit, 0, JSON.stringify(platforms.output));
    assert.deepEqual(
      (platforms.value.answers ?? []).map((a) => a.platform),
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
          assert.match(
            refused.output.summary,
            /references\/hosts\/claude\.md/u
          );
          assert.doesNotMatch(refused.output.summary, /sandbox:\s*false/iu);
          assert.equal(
            fs.existsSync(path.join(f.session, ".state", "delegates")),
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
              reasoning: {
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
                platform: "claude",
                index: 0,
                reserve: false,
                native: true,
              },
            ],
            reserves: [
              {
                slot: "codex[0]",
                platform: "codex",
                index: 0,
                reserve: true,
                native: false,
              },
            ],
            nativeFirstPlatforms: ["claude"],
          }),
          true
        );
        assert.equal(
          hasCliSlot({
            rounds: 1,
            targets: [
              {
                slot: "claude[0]",
                platform: "claude",
                index: 0,
                reserve: false,
                native: false,
              },
            ],
            reserves: [],
            nativeFirstPlatforms: ["claude"],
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

test("delegate native-pending summary lists distinct summaryLaunch items within the summary cap", async () => {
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
      JSON.stringify({ reasoning: { opencode: { targets } } })
    );
    f.deps.liveness = { opencode: true };
    f.deps.orchestrator = { platform: "opencode", model: null };
    const pending = await f.call("--pins", "(all)");
    assert.equal(pending.exit, 4);
    assert.equal(pending.output.reason, "native-pending");
    assert.equal(pending.value.native?.length, 7);
    const { summary } = pending.output;
    assert.ok(
      Buffer.byteLength(summary, "utf-8") <= SUMMARY_MAX_BYTES,
      `summary exceeded ${SUMMARY_MAX_BYTES} bytes: ${Buffer.byteLength(summary, "utf-8")}`
    );
    assert.ok(
      summary.includes(
        "launch: model prov/model-0, effort high (+1 fallbacks in result)"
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
        /^launch: model prov\/model-\d+, effort high \(\+1 fallbacks in result\)$/u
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
        reasoning: {
          claude: { targets: [{ medium: { model: "target" } }] },
          agy: { targets: [{ medium: { model: "answer" } }] },
        },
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
      // The key differs by action (`pending` for review, `native` for delegate run), so the text names neither.
      assert.doesNotMatch(output.summary, /`(?:native|pending)`/u);
    }
  } finally {
    f.cleanup();
  }
});

const writeConfig = (f: ReturnType<typeof fixture>, reasoning: JsonObject) => {
  fs.writeFileSync(
    path.join(f.deps.skillRoot, "config.jsonc"),
    JSON.stringify({ reasoning })
  );
};

const levelTargets = {
  targets: [
    {
      medium: { model: "answer", effort: "medium-effort" },
      xhigh: { model: "deep", effort: "xhigh-effort" },
      max: { model: "deepest" },
    },
  ],
};

test("delegate run runs an explicit --level without a user level record", async () => {
  const f = fixture();

  try {
    writeConfig(f, { codex: levelTargets });
    f.script("codex", "deepest", "Max answer");
    const result = await f.call("--level", "max");
    assert.equal(result.exit, 0, JSON.stringify(result.output));
    assert.equal(defined(f.launches[0]).request.model, "deepest");
    assert.deepEqual(foldLedger(f.session).records, []);
  } finally {
    f.cleanup();
  }
});

test("delegate run applies --model and --effort on the folded session level", async () => {
  const unrecorded = fixture();

  try {
    writeConfig(unrecorded, { codex: levelTargets });
    unrecorded.script("codex", "custom", "Override answer");
    const medium = await unrecorded.call("--model", "custom");
    assert.equal(medium.exit, 0, JSON.stringify(medium.output));
    assert.deepEqual(
      {
        model: defined(unrecorded.launches[0]).request.model,
        effort: defined(unrecorded.launches[0]).request.effort,
      },
      { model: "custom", effort: "medium-effort" }
    );
  } finally {
    unrecorded.cleanup();
  }

  const recorded = fixture();

  try {
    writeConfig(recorded, { codex: levelTargets });
    await appendRecords(
      recorded.session,
      {
        kind: "level",
        by: "user",
        key: "level",
        quote: "use xhigh",
        data: { level: "xhigh" },
      },
      recorded.deps
    );
    recorded.script("codex", "custom", "Override answer");
    const xhigh = await recorded.call("--model", "custom");
    assert.equal(xhigh.exit, 0, JSON.stringify(xhigh.output));
    assert.equal(defined(recorded.launches[0]).request.effort, "xhigh-effort");
    const both = await recorded.call("--model", "custom", "--effort", "low");
    assert.equal(both.exit, 0, JSON.stringify(both.output));
    assert.deepEqual(
      {
        model: defined(recorded.launches[1]).request.model,
        effort: defined(recorded.launches[1]).request.effort,
      },
      { model: "custom", effort: "low" }
    );
  } finally {
    recorded.cleanup();
  }
});

test("delegate run refuses blank, trailing-colon and dash-led overrides before launch", async () => {
  const f = fixture();

  try {
    for (const flags of [
      ["--model", " "],
      ["--model", "name:"],
      ["--model=-x"],
      ["--effort", " "],
      ["--effort", "low:"],
      ["--effort=-x"],
    ]) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
      const refused = await f.call(...flags);
      assert.equal(refused.exit, 1, flags.join(" "));
      assert.equal(refused.output.reason, "invalid-input", flags.join(" "));
    }

    assert.equal(f.launches.length, 0);
    assert.equal(
      fs.existsSync(path.join(f.session, ".state", "delegates")),
      false
    );
  } finally {
    f.cleanup();
  }
});

test("delegate run sends --model to one platform only", async () => {
  const f = fixture();

  try {
    writeConfig(f, {
      codex: { targets: [{ medium: { model: "x" } }] },
      claude: { targets: [{ medium: { model: "c" } }] },
    });

    for (const flags of [
      ["--model", "m"],
      ["--pins", "(all)", "--model", "m"],
      ["--pins", "(2)", "--model", "m"],
      ["--pins", "(codex,claude)", "--model", "m"],
    ]) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
      const refused = await f.call(...flags);
      assert.equal(refused.exit, 1, flags.join(" "));
      assert.equal(refused.output.reason, "invalid-input", flags.join(" "));
      assert.equal(
        refused.output.summary,
        "--model needs --pins naming one platform, or reasoning with one platform",
        flags.join(" ")
      );
    }

    assert.equal(f.launches.length, 0);
    f.script("codex", "m", "Pinned answer");
    const pinned = await f.call("--pins", "(codex)", "--model", "m");
    assert.equal(pinned.exit, 0, JSON.stringify(pinned.output));
    assert.deepEqual(
      f.launches.map((launch) => [launch.platform, launch.request.model]),
      [["codex", "m"]]
    );
    f.script("codex", "x", "Codex answer");
    f.script("claude", "c", "Claude answer");
    const effort = await f.call("--pins", "(all)", "--effort", "low");
    assert.equal(effort.exit, 0, JSON.stringify(effort.output));
    assert.deepEqual(
      f.launches.slice(1).map((launch) => launch.request.effort),
      ["low", "low"]
    );
  } finally {
    f.cleanup();
  }
});

test("delegate run refuses a pinned platform absent from reasoning", async () => {
  const f = fixture();

  try {
    const refused = await f.call("--pins", "(claude)", "--model", "m");
    assert.equal(refused.exit, 1);
    assert.equal(refused.output.reason, "invalid-input");
    assert.match(refused.output.summary, /claude/u);
    assert.equal(f.launches.length, 0);
  } finally {
    f.cleanup();
  }
});

test("delegate run keeps answers apart per host and override set and reuses them for the same inputs", async () => {
  const f = fixture();

  try {
    f.script("codex", "answer", "Useful answer");

    const directories = () =>
      fs.readdirSync(path.join(f.session, ".state", "delegates")).length;

    for (const flags of [
      [],
      ["--effort", "low"],
      ["--host", "claude"],
      ["--host", "agy"],
    ]) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
      const result = await f.call(...flags);
      assert.equal(result.exit, 0, JSON.stringify(result.output));
    }

    assert.equal(directories(), 4);
    // An alias of a used host normalizes to the same key and starts the next attempt there.
    const alias = await f.call("--host", "claude-code");
    assert.equal(alias.exit, 0, JSON.stringify(alias.output));
    assert.equal(directories(), 4);
    assert.match(defined(f.launches.at(-1)).request.promptPath, /attempt-2/u);
  } finally {
    f.cleanup();
  }
});

test("the retired verb run action is unknown", async () => {
  const f = fixture();

  try {
    const exit = await main(
      // oxlint-disable-next-line eslint/no-inline-comments -- the stale-reference check reads its marker from the token line
      ["ask", "run", f.question, "--session", f.session], // retired verb
      f.deps
    );

    assert.equal(exit, 1);
    assert.equal(f.output().summary, "Unknown tool or action");
  } finally {
    f.cleanup();
  }
});
