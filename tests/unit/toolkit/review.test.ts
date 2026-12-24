import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { mock, test } from "node:test";

import { readManifest } from "../../../skills/dispatch/scripts/lib/session.ts";
import { appendRecords } from "../../../skills/dispatch/scripts/toolkit/ledger-append.ts";
import { foldLedger } from "../../../skills/dispatch/scripts/toolkit/ledger.ts";
import { SUMMARY_MAX_BYTES } from "../../../skills/dispatch/scripts/toolkit/output.ts";
import {
  both,
  defined,
  flag,
  jsonObject,
  listOf,
  narrow,
  numeric,
  optional,
  readJson,
  text,
  withFields,
} from "../../helpers/guards.ts";
import { pretendOs } from "../../helpers/host-os.ts";
import { recordOpened, integrationDir } from "../../helpers/ledger-setup.ts";
import {
  CLEAN,
  designSource,
  fixture,
  planSource,
  report,
} from "../../helpers/review-fixture.ts";
import { expectCall } from "../../helpers/session-call.ts";
import { pendingRun } from "../../helpers/session-results.ts";
import { answer } from "./helpers/review-model-fixture.ts";
import {
  blockedReport,
  reply,
  configure,
  PLAN_REVIEW,
  addRecord,
  planDelegate,
  seedRound,
  seededFinding,
  seedCompletedRound,
  seedAcceptedCeiling,
  worktreeRun,
  VALID_TASK_PLAN,
  seedConfirmationRound,
  rewriteRound,
} from "./helpers/review-seeds.ts";
import type { ReviewFixture } from "./helpers/review-seeds.ts";

const failFirstRoundRenames = (dir: string) => {
  const rename = fs.renameSync;

  const attempts = new Map<string, number>();
  const restoreOs = pretendOs("win32");

  const lockedRename = mock.method(
    fs,
    "renameSync",
    (from: fs.PathLike, to: fs.PathLike) => {
      const destination = String(to);

      if (destination.startsWith(dir + path.sep)) {
        const count = (attempts.get(destination) ?? 0) + 1;
        attempts.set(destination, count);

        if (count === 1) {
          throw Object.assign(new Error("Transient rename lock"), {
            code: "EPERM",
          });
        }
      }

      rename(from, to);
    }
  );

  return {
    attempts,
    restore() {
      lockedRename.mock.restore();
      restoreOs();
    },
  };
};

test("review rename retry: round completes and retains the reviewed spec", async () => {
  const f = await fixture();
  const dir = path.join(f.directory, "round-1");
  const findings = path.join(dir, "findings.json");
  const snapshot = path.join(dir, "spec.snapshot.md");
  const locks = failFirstRoundRenames(dir);

  try {
    const spec = fs.readFileSync(f.spec, "utf-8");
    const result = await f.call();
    assert.equal(result.exit, 0, JSON.stringify(result.output));
    assert.equal(
      narrow(f.read(1, "findings.json"), withFields({ round: numeric })).round,
      1
    );
    assert.equal(locks.attempts.get(findings), 2);
    assert.equal(locks.attempts.get(snapshot), 2);
    assert.equal(fs.readFileSync(snapshot, "utf-8"), spec);
  } finally {
    locks.restore();
    f.cleanup();
  }
});

test("blocked reasons list distinctly, carry failures and survive sanitizing", async () => {
  const cases: { name: string; run: () => Promise<void> }[] = [
    {
      name: "lists and orders before findings",
      run: async () => {
        const f = await fixture();

        try {
          // eslint-disable-next-line typescript/promise-function-async -- mock returns a Promise; async would require a no-op await
          f.deps.delegate = (platform) =>
            reply(
              platform === "claude"
                ? blockedReport("Cannot read the session artifact")
                : report("§ Work", "A defect", "SHOULD")
            );
          const result = await f.call();
          assert.equal(result.exit, 0, JSON.stringify(result));
          assert.deepEqual(
            narrow(result.value, withFields({ blocked: listOf(jsonObject) }))
              .blocked,
            [
              {
                slot: "claude[0]",
                platform: "claude",
                model: "fake",
                reason: "Cannot read the session artifact",
              },
            ]
          );
          assert.match(
            result.output.summary,
            /blocked claude\[0\]: Cannot read the session artifact/u
          );
          const { summary } = result.output;
          assert.ok(
            summary.indexOf("blocked claude[0]:") < summary.indexOf("R1-F001"),
            summary
          );
        } finally {
          f.cleanup();
        }
      },
    },
    {
      name: "all blocked carries reasons",
      run: async () => {
        const f = await fixture();

        try {
          // eslint-disable-next-line typescript/promise-function-async -- mock returns a Promise; async would require a no-op await
          f.deps.delegate = (platform) =>
            reply(blockedReport(`${platform} cannot read the artifact`));
          const result = await f.call();
          assert.equal(result.exit, 2);
          assert.equal(result.output.reason, "review-failed");
          assert.match(
            result.output.summary,
            /^blocked claude\[0\]: claude cannot read the artifact; blocked agy\[0\]: agy cannot read the artifact; Every review slot failed/u
          );
        } finally {
          f.cleanup();
        }
      },
    },
    {
      name: "shared prefix stays distinct",
      run: async () => {
        const f = await fixture();

        try {
          configure(f, {
            reasoning: {
              claude: { targets: [{ low: { model: ["a", "b", "ok"] } }] },
              agy: { targets: [{ low: { model: "fake" } }] },
            },
          });
          const prefix = "p".repeat(240);
          // eslint-disable-next-line typescript/promise-function-async -- mock returns a Promise; async would require a no-op await
          f.deps.delegate = (platform, request) => {
            let body = CLEAN;

            if (platform === "claude" && request.model === "a") {
              body = blockedReport(`${prefix}A`);
            } else if (platform === "claude" && request.model === "b") {
              body = blockedReport(`${prefix}B`);
            }

            return reply(body);
          };

          const result = await f.call();
          assert.equal(result.exit, 0, JSON.stringify(result));
          assert.deepEqual(
            narrow(
              result.value,
              withFields({
                blocked: listOf(withFields({ model: text, reason: text })),
              })
            ).blocked.map((entry) => [entry.model, entry.reason]),
            [
              ["a", "p".repeat(200)],
              ["b", "p".repeat(200)],
            ]
          );
        } finally {
          f.cleanup();
        }
      },
    },
    {
      name: "sanitized-empty stays distinct",
      run: async () => {
        const f = await fixture();

        try {
          // eslint-disable-next-line typescript/promise-function-async -- mock returns a Promise; async would require a no-op await
          f.deps.delegate = (platform) =>
            reply(
              platform === "claude"
                ? blockedReport('<invoke name="alpha">')
                : report()
            );
          const callResult = await f.call();

          assert.equal(callResult.exit, 0, JSON.stringify(callResult.output));
          await f.add("ruling", {
            subject: "review:plan-work.plan:R1-F001",
            ruling: "accepted",
            fix: "proposed",
            rationale: "Fixed",
          });
          fs.appendFileSync(f.plan, "\n## Fix\nChanged.\n");
          // eslint-disable-next-line typescript/promise-function-async -- mock returns a Promise; async would require a no-op await
          f.deps.delegate = (platform) =>
            reply(
              platform === "claude"
                ? blockedReport('<invoke name="beta">')
                : CLEAN
            );
          const second = await f.call();
          assert.equal(second.exit, 0, JSON.stringify(second));

          const secondValue = narrow(
            second.value,
            withFields({
              blocked: listOf(withFields({ reason: text })),
              blockers: optional(listOf(jsonObject)),
            })
          );

          assert.equal(
            defined(secondValue.blocked[0]).reason,
            "(reason removed by sanitizer)"
          );
          assert.equal(secondValue.blockers, undefined);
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

test("blocked slots, blockers and pending keep their notice", async () => {
  const cases: { name: string; run: () => Promise<void> }[] = [
    {
      name: "native pending lists blocked",
      run: async () => {
        const f = await fixture();

        try {
          configure(f, {
            reasoning: {
              claude: { targets: [{ low: { model: "fake" } }] },
              codex: {
                nativeSubagentsOnly: true,
                targets: [{ low: { model: "native", effort: "high" } }],
              },
            },
          });
          f.deps.liveness = { claude: true };
          f.caller.host = "codex";
          // eslint-disable-next-line typescript/promise-function-async -- mock returns a Promise; async would require a no-op await
          f.deps.delegate = () =>
            reply(blockedReport("Cannot read the session artifact"));
          const launched = await f.call();
          assert.equal(launched.exit, 4);
          assert.equal(launched.output.reason, "native-pending");
          assert.doesNotMatch(launched.output.summary, /blocked claude\[0\]/u);

          // The CLI reviewer runs on the next call, so its blocked report appears there.
          const pending = await f.call();
          assert.equal(pending.exit, 4);
          assert.equal(pending.output.reason, "native-pending");

          const pendingValue = narrow(
            pending.value,
            withFields({
              blocked: listOf(jsonObject),
              pending: listOf(withFields({ replyPath: text })),
            })
          );

          assert.deepEqual(pendingValue.blocked, [
            {
              slot: "claude[0]",
              platform: "claude",
              model: "fake",
              reason: "Cannot read the session artifact",
            },
          ]);
          assert.match(
            pending.output.summary,
            /blocked claude\[0\]: Cannot read the session artifact/u
          );

          for (const slot of pendingValue.pending) {
            fs.writeFileSync(slot.replyPath, CLEAN);
          }

          const done = await f.call();
          assert.equal(done.exit, 0, JSON.stringify(done));
          assert.deepEqual(
            narrow(done.value, withFields({ blocked: listOf(jsonObject) }))
              .blocked,
            pendingValue.blocked
          );
        } finally {
          f.cleanup();
        }
      },
    },
    {
      name: "native pending summary order",
      run: async () => {
        const f = await fixture();

        try {
          f.caller.host = "claude";
          const pending = await f.call();
          assert.equal(pending.exit, 4);
          assert.equal(pending.output.reason, "native-pending");
          assert.equal(
            narrow(pending.value, withFields({ cliWave: text })).cliWave,
            "pending"
          );
          assert.match(pending.output.summary, /1 native slot/u);
          const lower = pending.output.summary.toLowerCase();
          assert.ok(
            lower.includes("launch") &&
              lower.indexOf("launch") < lower.indexOf("rerun"),
            pending.output.summary
          );
          const waved = await f.call();
          assert.equal(waved.exit, 4);
          assert.equal(waved.output.reason, "native-pending");
          assert.equal(
            narrow(waved.value, withFields({ cliWave: text })).cliWave,
            "done"
          );
          assert.doesNotMatch(waved.output.summary, /at once/iu);
          assert.doesNotMatch(waved.output.summary, /launch them now/iu);
        } finally {
          f.cleanup();
        }
      },
    },
    {
      name: "many blocked keep notice",
      run: async () => {
        const f = await fixture();

        try {
          const models = Array.from({ length: 10 }, (_, index) => `m${index}`);
          configure(f, {
            reasoning: {
              claude: { targets: [{ low: { model: [...models, "ok"] } }] },
              agy: { targets: [{ low: { model: "fake" } }] },
            },
          });

          const delegate = async (
            platform: string,
            request: { model: string | null },
            finding: string
          ) => {
            let body = CLEAN;

            if (platform === "claude" && models.includes(request.model ?? "")) {
              body = blockedReport(`${request.model} denied`);
            } else if (platform === "agy") {
              body = finding;
            }

            return await reply(body);
          };

          // eslint-disable-next-line typescript/promise-function-async -- mock returns a Promise; async would require a no-op await
          f.deps.delegate = (platform, request) =>
            delegate(platform, request, report());
          const callResult2 = await f.call();

          assert.equal(callResult2.exit, 0, JSON.stringify(callResult2.output));
          await f.add("ruling", {
            subject: "review:plan-work.plan:R1-F001",
            ruling: "accepted",
            fix: "proposed",
            rationale: "Fixed",
          });
          fs.appendFileSync(f.plan, "\n## Fix\nChanged.\n");
          // eslint-disable-next-line typescript/promise-function-async -- mock returns a Promise; async would require a no-op await
          f.deps.delegate = (platform, request) =>
            delegate(platform, request, CLEAN);
          const second = await f.call();
          assert.equal(second.exit, 0, JSON.stringify(second));

          const secondValue = narrow(
            second.value,
            withFields({
              blocked: listOf(jsonObject),
              blockers: listOf(jsonObject),
            })
          );

          assert.equal(secondValue.blocked.length, 10);
          assert.equal(secondValue.blockers.length, 10);
          assert.match(
            second.output.summary,
            /orchestrator blocker claude\[0\]: m0 denied/u
          );
          assert.match(second.output.summary, /\+\d+ more blocked/u);
          assert.ok(
            Buffer.byteLength(second.output.summary, "utf-8") <=
              SUMMARY_MAX_BYTES
          );
        } finally {
          f.cleanup();
        }
      },
    },
    {
      name: "repeated becomes blocker and survives interruption",
      run: async () => {
        const f = await fixture();

        try {
          // eslint-disable-next-line typescript/promise-function-async -- mock returns a Promise; async would require a no-op await
          f.deps.delegate = (platform) =>
            reply(
              platform === "claude"
                ? blockedReport("Artifact denied by the guard")
                : report()
            );
          const callResult3 = await f.call();

          assert.equal(callResult3.exit, 0, JSON.stringify(callResult3.output));
          await f.add("ruling", {
            subject: "review:plan-work.plan:R1-F001",
            ruling: "accepted",
            fix: "proposed",
            rationale: "Fixed",
          });
          fs.appendFileSync(f.plan, "\n## Fix\nChanged.\n");
          // eslint-disable-next-line typescript/promise-function-async -- mock returns a Promise; async would require a no-op await
          f.deps.delegate = (platform) =>
            reply(
              platform === "claude"
                ? blockedReport("Artifact denied by the guard")
                : CLEAN
            );
          f.deps.hook = (point) => {
            if (point === "review:after-pending") {
              throw new Error("Interrupted");
            }
          };

          const callResult4 = await f.call();

          assert.equal(callResult4.exit, 2);
          delete f.deps.hook;
          const resumed = await f.call();
          assert.equal(resumed.exit, 0, JSON.stringify(resumed));

          const resumedValue = narrow(
            resumed.value,
            withFields({
              blocked: listOf(jsonObject),
              blockers: listOf(jsonObject),
            })
          );

          assert.deepEqual(resumedValue.blocked, [
            {
              slot: "claude[0]",
              platform: "claude",
              model: "fake",
              reason: "Artifact denied by the guard",
            },
          ]);
          assert.deepEqual(resumedValue.blockers, [
            {
              slot: "claude[0]",
              reason: "Artifact denied by the guard",
              rounds: [1, 2],
            },
          ]);
          assert.match(
            resumed.output.summary,
            /orchestrator blocker claude\[0\]: Artifact denied by the guard \(rounds 1-2\)/u
          );
        } finally {
          f.cleanup();
        }
      },
    },
    {
      name: "all blocked names blocker",
      run: async () => {
        const f = await fixture();

        try {
          // eslint-disable-next-line typescript/promise-function-async -- mock returns a Promise; async would require a no-op await
          f.deps.delegate = (platform) =>
            reply(
              platform === "claude"
                ? blockedReport("Artifact denied by the guard")
                : report()
            );
          const callResult5 = await f.call();

          assert.equal(callResult5.exit, 0, JSON.stringify(callResult5.output));
          await f.add("ruling", {
            subject: "review:plan-work.plan:R1-F001",
            ruling: "accepted",
            fix: "proposed",
            rationale: "Fixed",
          });
          fs.appendFileSync(f.plan, "\n## Fix\nChanged.\n");
          // eslint-disable-next-line typescript/promise-function-async -- mock returns a Promise; async would require a no-op await
          f.deps.delegate = (platform) =>
            reply(
              platform === "claude"
                ? blockedReport("Artifact denied by the guard")
                : blockedReport("Second blocker")
            );
          const failed = await f.call();
          assert.equal(failed.exit, 2);
          assert.equal(failed.output.reason, "review-failed");
          assert.match(
            failed.output.summary,
            /^orchestrator blocker claude\[0\]: Artifact denied by the guard \(rounds 1-2\)/u
          );
          assert.match(
            failed.output.summary,
            /blocked agy\[0\]: Second blocker/u
          );
        } finally {
          f.cleanup();
        }
      },
    },
    {
      name: "blocker compares last round",
      run: async () => {
        const f = await fixture();

        try {
          configure(
            f,
            {
              reasoning: {
                claude: { targets: [{ low: { model: "fake" } }] },
                agy: { targets: [{ low: { model: "fake" } }] },
              },
            },
            3
          );
          // eslint-disable-next-line typescript/promise-function-async -- mock returns a Promise; async would require a no-op await
          f.deps.delegate = (platform) =>
            reply(
              platform === "claude" ? blockedReport("First blocker") : CLEAN
            );
          const callResult6 = await f.call();

          assert.equal(callResult6.exit, 0, JSON.stringify(callResult6.output));
          fs.mkdirSync(path.join(f.directory, "round-2"), { recursive: true });
          const metadata = narrow(f.read(1, "round.json"), jsonObject);
          fs.mkdirSync(path.join(f.directory, "round-3"), { recursive: true });
          fs.writeFileSync(
            path.join(f.directory, "round-3/round.json"),
            JSON.stringify({ ...metadata, round: 3 })
          );
          const result = await f.call();
          assert.equal(result.exit, 0, JSON.stringify(result));
          assert.deepEqual(
            narrow(result.value, withFields({ blockers: listOf(jsonObject) }))
              .blockers,
            [{ slot: "claude[0]", reason: "First blocker", rounds: [1, 3] }]
          );
        } finally {
          f.cleanup();
        }
      },
    },
    {
      name: "raw absent from files",
      run: async () => {
        const f = await fixture();

        try {
          const raw = `Denied because ${"x".repeat(300)} TAILMARKER`;
          // eslint-disable-next-line typescript/promise-function-async -- mock returns a Promise; async would require a no-op await
          f.deps.delegate = (platform) =>
            reply(platform === "claude" ? blockedReport(raw) : CLEAN);
          const result = await f.call();
          assert.equal(result.exit, 0, JSON.stringify(result));

          const slotFile = path.join(
            f.directory,
            "round-1/gen-1/slots/claude[0].json"
          );

          const findingsFile = path.join(f.directory, "round-1/findings.json");

          const slotText = fs.readFileSync(slotFile, "utf-8");
          const findingsText = fs.readFileSync(findingsFile, "utf-8");

          assert.ok(
            !slotText.includes("TAILMARKER"),
            "slot keeps only the clipped display reason"
          );
          assert.ok(
            !findingsText.includes("TAILMARKER"),
            "findings keep only the clipped display reason"
          );
          // eslint-disable-next-line typescript/no-unsafe-assignment -- test binds the untyped JSON/fixture surface for assertions; narrowing would not change assertions
          const slot = JSON.parse(slotText);
          assert.equal(
            // eslint-disable-next-line typescript/no-unsafe-member-access -- test reads the untyped JSON/fixture surface under assertion; narrowing would not change assertions
            slot.blocked[0].reason,
            `Denied because ${"x".repeat(300)}`.slice(0, 200)
          );
          assert.equal(
            // eslint-disable-next-line typescript/no-unsafe-member-access -- test reads the untyped JSON/fixture surface under assertion; narrowing would not change assertions
            slot.blocked[0].reasonHash,
            createHash("sha256").update(raw.trim()).digest("hex")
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

test("report failure class names a missing report and keeps refusal wording", async () => {
  const cases = [
    {
      name: "missing",
      text: "Analysis finished; the plan shows no blocking defects.",
      cls: "no-report",
      reason: /^uncovered-scope: /u,
    },
    {
      name: "refusal",
      text: "I can't review this plan.",
      cls: "refusal",
      reason: /^refusal: /u,
    },
    {
      name: "blocked",
      text: blockedReport("Cannot read the plan"),
      cls: "blocked",
      reason: /^blocked: /u,
    },
    {
      name: "empty",
      text: "",
      cls: "empty-output",
      reason: /^empty-output: /u,
    },
  ] as const;

  for (const item of cases) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
    const f = await fixture();

    try {
      // eslint-disable-next-line typescript/promise-function-async -- mock returns a Promise; async would require a no-op await
      f.deps.delegate = (platform) =>
        reply(platform === "claude" ? item.text : CLEAN);
      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
      const result = await f.call();
      assert.equal(result.exit, 0, `${item.name}: ${JSON.stringify(result)}`);

      const { failed } = narrow(
        f.read(1, "findings.json"),
        withFields({
          failed: listOf(withFields({ slot: text, cls: text, reason: text })),
        })
      );

      assert.deepEqual(
        failed.map((row) => [row.slot, row.cls]),
        [["claude[0]", item.cls]],
        item.name
      );
      assert.match(defined(failed[0]).reason, item.reason, item.name);
    } finally {
      f.cleanup();
    }
  }
});

test("toolkit code review refuses an empty worktree diff before launching voices", async () => {
  const f = await fixture();

  try {
    // The snapshot holds no change against HEAD, so the diff lists no path.
    const outputs = new Map([
      ["rev-parse", "head-id"],
      ["write-tree", "tree-id"],
      ["commit-tree", "snapshot-id"],
    ]);

    // eslint-disable-next-line typescript/promise-function-async -- mock returns a Promise; async would require a no-op await
    f.deps.run = (argv) =>
      Promise.resolve({
        exit: 0,
        stdout: outputs.get(argv[1] ?? "") ?? "",
        stderr: "",
      });

    const recordsBefore = foldLedger(f.session).records.length;
    const result = await f.call("code", "worktree", "low");

    assert.equal(result.exit, 4, JSON.stringify(result.output));
    assert.equal(result.output.reason, "nothing-to-review");
    assert.equal(f.launches.length, 0);
    assert.equal(foldLedger(f.session).records.length, recordsBefore);

    const reviews = path.join(f.session, ".state/reviews");

    const rounds = fs.existsSync(reviews)
      ? fs
          .readdirSync(reviews)
          .flatMap((review) =>
            fs
              .readdirSync(path.join(reviews, review))
              .filter((name) => /^round-\d+$/u.test(name))
          )
      : [];

    assert.deepEqual(rounds, []);
  } finally {
    f.cleanup();
  }
});

// SECTION: Native-first voice beside a CLI voice on a worktree target
// The host platform claude runs natively first; agy is the CLI voice and answers CLEAN.
const nativeBesideCli = async () => {
  const f = await fixture();

  worktreeRun(f);
  f.caller.host = "claude";
  f.deps.delegate = async (platform, request, mode) => {
    await Promise.resolve();

    if (platform !== "agy") {
      throw new Error(`native-first launch must not call ${platform}`);
    }

    f.launches.push({ platform, request, mode });

    return {
      outcome: { status: "ok", text: CLEAN, sessionId: null },
      invocations: [],
    };
  };

  const run = async () => await f.call("code", "worktree", "low");

  return { f, run };
};

test("native-first round runs native beside the cli wave", async () => {
  const { f, run } = await nativeBesideCli();

  try {
    const launched = await run();

    assert.equal(launched.output.reason, "native-pending");

    const first = pendingRun(launched);

    assert.equal(first.cliWave, "pending");
    assert.deepEqual(
      first.pending.map((slot) => slot.slot),
      ["claude[0]"]
    );
    assert.equal(f.launches.length, 0);

    const waved = await run();

    assert.equal(waved.output.reason, "native-pending");
    assert.equal(pendingRun(waved).cliWave, "done");
    assert.deepEqual(
      f.launches.map((launch) => launch.platform),
      ["agy"]
    );
    answer(waved);

    const done = await run();

    assert.equal(done.exit, 0, JSON.stringify(done.output));
    assert.equal(f.launches.length, 1);
  } finally {
    f.cleanup();
  }
});

test("a re-entered round renders the diff packet it saved, not a fresh read", async () => {
  const { f, run } = await nativeBesideCli();

  try {
    const git = f.deps.run;
    let patches = 0;

    f.deps.run = async (argv, options) => {
      let stdout: string | undefined;

      if (argv.includes("--name-status")) {
        stdout = "M\0src.ts\0";
      } else if (argv.includes("--numstat")) {
        stdout = "1\t1\tsrc.ts\0";
      } else if (argv.includes("--submodule=short")) {
        patches += 1;
        stdout = `diff --git a/src.ts b/src.ts\n--- a/src.ts\n+++ b/src.ts\n@@ -1 +1 @@\n-old\n+read ${patches}\n`;
      }

      return stdout === undefined
        ? await git(argv, options)
        : { exit: 0, stdout, stderr: "" };
    };

    await run();
    await run();

    assert.match(
      fs.readFileSync(defined(f.launches[0]).request.promptPath, "utf-8"),
      /^\+read 1$/mu
    );
    assert.equal(patches, 1);
  } finally {
    f.cleanup();
  }
});

test("a native reply that is ready after the cli wave settles and finalizes in the same call", async () => {
  const { f, run } = await nativeBesideCli();

  try {
    const launched = await run();

    assert.equal(launched.output.reason, "native-pending");
    answer(launched);

    const waved = await run();

    assert.equal(waved.exit, 0, JSON.stringify(waved.output));
    assert.equal(waved.output.reason, "complete");
    assert.equal(
      waved.output.hint,
      "Review clean — help status show — status show --resume --session <session>"
    );
  } finally {
    f.cleanup();
  }
});

test("a partial native reply after the cli wave stays pending and unchanged until it is complete", async () => {
  const { f, run } = await nativeBesideCli();

  try {
    const launched = await run();

    const { replyPath } = defined(pendingRun(launched).pending[0]);

    const partial = '{"status":"FIND';

    fs.writeFileSync(replyPath, partial);

    const waved = await run();

    assert.equal(waved.output.reason, "native-pending");
    assert.equal(pendingRun(waved).cliWave, "done");
    assert.equal(fs.readFileSync(replyPath, "utf-8"), partial);
    assert.deepEqual(
      fs
        .readdirSync(path.dirname(replyPath))
        .filter((name) => name.includes(".invalid-")),
      []
    );
    assert.equal(waved.output.hint, undefined);
    answer(waved);

    const done = await run();

    assert.equal(done.exit, 0, JSON.stringify(done.output));
  } finally {
    f.cleanup();
  }
});

test("a completed review round carries findingsCount, stepBackDue and the rulings hint", async () => {
  const { f, run } = await nativeBesideCli();

  try {
    const launched = await run();

    answer(launched, report("src.ts:L1", "Writes are unbounded", "MUST"));

    const done = await run();

    assert.equal(done.exit, 0, JSON.stringify(done.output));

    const value = narrow(
      done.value,
      withFields({
        findingsCount: numeric,
        stepBackDue: flag,
        rulingsFile: text,
      })
    );

    assert.equal(value.stepBackDue, false);
    assert.equal(value.findingsCount, 1);
    assert.equal(
      done.output.hint,
      "Adjudicate findings — help ruling — fill every ruling (fix: proposed | alternative: <reason> if accepted), then ledger append <rulingsFile> --session <session>"
    );
  } finally {
    f.cleanup();
  }
});

test("a worktree target that changes during native finalization returns target-moved", async () => {
  const { f, run } = await nativeBesideCli();

  try {
    const launched = await run();

    assert.equal(launched.output.reason, "native-pending");

    const waved = await run();

    assert.equal(waved.output.reason, "native-pending");
    answer(waved);

    const captured = f.deps.run;

    const snapshot = new Map([
      ["write-tree", "moved-tree-id"],
      ["commit-tree", "moved-snapshot-id"],
      ["diff", "src.ts\0other.ts\0"],
    ]);

    let edited = false;

    // A target edit after the pending replies settle gives Git a new snapshot.
    f.deps.hook = (point) => {
      if (point === "review:after-pending") {
        edited = true;
      }
    };

    // eslint-disable-next-line typescript/promise-function-async -- mock returns a Promise; async would require a no-op await
    f.deps.run = (argv, ...rest) => {
      const stdout = edited ? snapshot.get(argv[1] ?? "") : undefined;

      return stdout === undefined
        ? captured(argv, ...rest)
        : Promise.resolve({ exit: 0, stdout, stderr: "" });
    };

    const moved = await run();

    assert.equal(
      moved.output.reason,
      "target-moved",
      JSON.stringify(moved.output)
    );
  } finally {
    f.cleanup();
  }
});

test("a pending MUST rejection keeps its prompt ID across a native retry on a moved worktree target", async () => {
  const f = await fixture();

  try {
    fs.writeFileSync(
      path.join(f.deps.skillRoot, "config.jsonc"),
      JSON.stringify({
        reasoning: {
          codex: {
            nativeSubagentsOnly: true,
            targets: [{ low: { model: "native", effort: "high" } }],
          },
        },
        phases: { "code-review": { targets: { low: 1 }, rounds: { low: 1 } } },
      })
    );
    f.caller.host = "codex";
    f.deps.liveness = {};

    // Each checkout edit gives Git a new snapshot of the worktree target.
    let snapshot = "snapshot-1";
    // eslint-disable-next-line typescript/promise-function-async -- mock returns a Promise; async would require a no-op await
    f.deps.run = (argv) => {
      const outputs = new Map([
        ["diff", "src.ts\0"],
        ["write-tree", `tree-${snapshot}`],
        ["commit-tree", snapshot],
        ["rev-parse", "head-id"],
      ]);

      return Promise.resolve({
        exit: 0,
        stdout: outputs.get(argv[1] ?? "") ?? "",
        stderr: "",
      });
    };

    const Pending = withFields({
      pending: listOf(withFields({ replyPath: text, promptPath: text })),
    });

    const run = async () => await f.call("code", "worktree", "low");

    const slot = (value: unknown) =>
      defined(narrow(value, Pending).pending[0], "pending");

    const requestIn = (value: unknown) =>
      defined(
        /Request ID: `(?<request>[^`]+)`/u.exec(
          fs.readFileSync(slot(value).promptPath, "utf-8")
        )?.groups?.["request"],
        "request"
      );

    const agree = (value: unknown, requestId: string) => {
      fs.writeFileSync(
        slot(value).replyPath,
        JSON.stringify({
          status: "CLEAN",
          findings: [],
          confirmations: [
            {
              requestId,
              decision: "agree",
              rationale: "The captured writes have a bound",
            },
          ],
        })
      );
    };

    const first = await run();

    assert.equal(first.output.reason, "native-pending");
    fs.writeFileSync(
      slot(first.value).replyPath,
      report("src.ts:L1", "Writes are unbounded", "MUST")
    );

    const finding = await run();

    assert.equal(finding.exit, 0, JSON.stringify(finding.output));

    const { review } = narrow(finding.value, withFields({ review: text }));
    const directory = path.join(f.session, ".state/reviews", review);

    // The prompt shows the finding ID; the stored request keeps its hash identity.
    const storedRequestId = () => {
      const newest = fs
        .readdirSync(directory)
        .filter((name) => /^round-\d+$/u.test(name))
        .toSorted((a, b) => Number(a.slice(6)) - Number(b.slice(6)))
        .at(-1);

      return defined(
        readJson(
          path.join(directory, defined(newest), "round.json"),
          withFields({ requests: listOf(withFields({ requestId: text })) })
        ).requests[0],
        "stored request"
      ).requestId;
    };

    await f.add("ruling", {
      subject: `review:${review}:R1-F001`,
      ruling: "rejected",
      rationale: "Captured writes have a bound",
    });

    const second = await run();

    assert.equal(second.output.reason, "native-pending");

    const oldId = requestIn(second.value);
    const oldStored = storedRequestId();

    assert.equal(oldId, "R1-F001");
    agree(second.value, oldId);
    snapshot = "snapshot-2";

    const moved = await run();

    assert.equal(moved.output.reason, "native-pending");
    assert.equal(requestIn(moved.value), oldId);
    assert.notEqual(storedRequestId(), oldStored);
    assert.equal(
      fs.existsSync(path.join(directory, "round-2/findings.json")),
      false
    );
    agree(moved.value, oldId);

    const confirmed = await run();

    assert.equal(confirmed.exit, 0, JSON.stringify(confirmed.output));
    assert.equal(
      readJson(
        path.join(directory, "round-2/findings.json"),
        withFields({
          confirmations: listOf(
            withFields({ responder: withFields({ native: flag }) })
          ),
        })
      ).confirmations[0]?.responder.native,
      true
    );

    const capped = await run();

    assert.equal(capped.output.reason, "round-cap");
  } finally {
    f.cleanup();
  }
});

test("moved incomplete round is refused without replacing pending state", async () => {
  // Zero round level with a moved target keeps the saved round, snapshot, and pending payload.
  {
    const f = await fixture();

    try {
      await seedAcceptedCeiling(f);
      seedRound(f, 5);

      const snapshotPath = path.join(
        f.directory,
        "round-5",
        "target.snapshot.md"
      );

      const snapshot = fs.existsSync(snapshotPath)
        ? fs.readFileSync(snapshotPath, "utf-8")
        : null;

      const generations = fs
        .readdirSync(path.join(f.directory, "round-5"))
        .filter((name) => name.startsWith("gen-"));

      const pendingPath = path.join(f.directory, "round-5", "pending.json");

      const pendingEscalation = {
        kind: "escalation",
        by: "tool",
        key: "pending-esc",
        data: { id: "pending-esc", state: "open", summary: "pending" },
      };

      await addRecord(f, pendingEscalation);
      fs.writeFileSync(
        pendingPath,
        JSON.stringify({
          findings: [],
          failed: [],
          escalations: [pendingEscalation],
        })
      );
      const pendingBytes = fs.readFileSync(pendingPath, "utf-8");
      fs.appendFileSync(f.plan, "\n## Moved\nChanged.\n");

      const { output } = await expectCall(f, 4, [
        "review",
        "run",
        f.plan,
        "--kind",
        "plan",
        "--level",
        "low",
        "--host",
        "opencode",
      ]);

      assert.equal(output.reason, "level-unapproved");
      assert.ok(
        narrow(
          f.read(5, "round.json"),
          withFields({ roster: listOf(jsonObject) })
        ).roster.length > 0
      );
      assert.equal(
        fs.existsSync(snapshotPath)
          ? fs.readFileSync(snapshotPath, "utf-8")
          : null,
        snapshot
      );
      assert.deepEqual(
        fs
          .readdirSync(path.join(f.directory, "round-5"))
          .filter((name) => name.startsWith("gen-")),
        generations
      );
      assert.ok(fs.existsSync(pendingPath));
      assert.equal(fs.readFileSync(pendingPath, "utf-8"), pendingBytes);
      assert.ok(
        !foldLedger(f.session).records.some(
          (row) => row.key === "pending-esc:superseded"
        )
      );
    } finally {
      f.cleanup();
    }
  }

  // Staffed level with no live reviewer keeps the pending payload and names the underfill.
  {
    const f = await fixture();

    try {
      const ruling = await f.add("ruling", {
        subject: `review:${PLAN_REVIEW}:R4-F001`,
        ruling: "accepted",
        fix: "proposed",
        rationale: "Fixed",
      });

      seedCompletedRound(
        f,
        4,
        [seededFinding("R4-F001", "MUST")],
        JSON.stringify([["R4-F001", ruling.seq]]),
        ruling.seq
      );
      seedRound(f, 5);
      const pendingPath = path.join(f.directory, "round-5", "pending.json");

      const pendingEscalation = {
        kind: "escalation",
        by: "tool",
        key: "pending-esc",
        data: { id: "pending-esc", state: "open", summary: "pending" },
      };

      await addRecord(f, pendingEscalation);
      fs.writeFileSync(
        pendingPath,
        JSON.stringify({
          findings: [],
          failed: [],
          escalations: [pendingEscalation],
        })
      );
      const pendingBytes = fs.readFileSync(pendingPath, "utf-8");
      fs.appendFileSync(f.plan, "\n## Moved\nChanged.\n");
      f.deps.liveness = {
        claude: false,
        agy: false,
        codex: false,
        copilot: false,
        opencode: false,
      };

      const { output } = await expectCall(f, 4, [
        "review",
        "run",
        f.plan,
        "--kind",
        "plan",
        "--level",
        "medium",
        "--host",
        "opencode",
      ]);

      assert.equal(output.reason, "level-unapproved");
      assert.match(output.summary, /no live or usable reviewer/iu);
      assert.match(output.summary, /underfill 0\/2 targets/u);
      assert.equal(fs.readFileSync(pendingPath, "utf-8"), pendingBytes);
      assert.ok(
        !foldLedger(f.session).records.some(
          (row) => row.key === "pending-esc:superseded"
        )
      );
    } finally {
      f.cleanup();
    }
  }
});

test("non-code rerun scope names changed headings only with a prior snapshot", async () => {
  // Prior snapshot present: the rerun scope names the changed headings.
  {
    const f = await fixture();

    try {
      seedCompletedRound(f, 1, []);
      rewriteRound(f, 1, (metadata) => {
        metadata["roster"] = [
          {
            slot: "claude[0]",
            platform: "claude",
            model: "fake",
            index: 0,
            reserve: false,
          },
          {
            slot: "agy[0]",
            platform: "agy",
            model: "fake",
            index: 1,
            reserve: false,
          },
        ];
      });

      const first = narrow(
        f.read(1, "round.json"),
        both(jsonObject, withFields({ target: text }))
      );

      seedConfirmationRound(f, 2, {
        ...first,
        generation: 1,
        scope: `Re-review round 2 (confirmation-only) — comparison: ${first.target}..${first.target}`,
        mode: "confirmation",
      });
      const second = narrow(f.read(2, "findings.json"), jsonObject);
      fs.writeFileSync(
        path.join(f.directory, "round-2", "findings.json"),
        JSON.stringify({
          ...second,
          asOfSeq: 1,
          repositoryCheck: { state: "unavailable", reason: "fixture" },
        })
      );
      await appendRecords(
        f.session,
        {
          kind: "note",
          by: "user",
          quote: "Grant one rerun",
          key: `repository-rerun:${PLAN_REVIEW}:2:1`,
          data: { text: "Grant one rerun" },
        },
        f.deps
      );
      fs.appendFileSync(f.plan, "\n## Fix\nChanged.\n");
      planDelegate(f, CLEAN);
      const third = await f.call();
      assert.equal(third.exit, 0, JSON.stringify(third));
      assert.match(
        narrow(f.read(3, "round.json"), withFields({ scope: text })).scope,
        /^Full review — changed: Fix; comparison: sha256:[a-f0-9]{64}$/u
      );
    } finally {
      f.cleanup();
    }
  }

  // Prior snapshot removed: the rerun scope omits the changed segment.
  {
    const f = await fixture();

    try {
      seedCompletedRound(f, 1, []);
      rewriteRound(f, 1, (metadata) => {
        metadata["roster"] = [
          {
            slot: "claude[0]",
            platform: "claude",
            model: "fake",
            index: 0,
            reserve: false,
          },
          {
            slot: "agy[0]",
            platform: "agy",
            model: "fake",
            index: 1,
            reserve: false,
          },
        ];
      });

      const first = narrow(
        f.read(1, "round.json"),
        both(jsonObject, withFields({ target: text }))
      );

      seedConfirmationRound(f, 2, {
        ...first,
        generation: 1,
        scope: `Re-review round 2 (confirmation-only) — comparison: ${first.target}..${first.target}`,
        mode: "confirmation",
      });
      const second = narrow(f.read(2, "findings.json"), jsonObject);
      fs.writeFileSync(
        path.join(f.directory, "round-2", "findings.json"),
        JSON.stringify({
          ...second,
          asOfSeq: 1,
          repositoryCheck: { state: "unavailable", reason: "fixture" },
        })
      );
      fs.rmSync(path.join(f.directory, "round-2", "target.snapshot.md"));
      await appendRecords(
        f.session,
        {
          kind: "note",
          by: "user",
          quote: "Grant one rerun",
          key: `repository-rerun:${PLAN_REVIEW}:2:1`,
          data: { text: "Grant one rerun" },
        },
        f.deps
      );
      planDelegate(f, CLEAN);
      const third = await f.call();
      assert.equal(third.exit, 0, JSON.stringify(third));
      assert.match(
        narrow(f.read(3, "round.json"), withFields({ scope: text })).scope,
        /^Full review — comparison: sha256:[a-f0-9]{64}$/u
      );
    } finally {
      f.cleanup();
    }
  }
});

test("non-code re-review omits the changed segment without changed headings", async () => {
  for (const [name, edit, expected] of [
    [
      "names changed headings",
      true,
      /^Re-review round 2 \((?<g4>full|narrowed)\) — changed: Fix; comparison: sha256:[a-f0-9]{64}\.\.sha256:[a-f0-9]{64}$/u,
    ],
    [
      "omits the changed segment",
      false,
      /^Re-review round 2 \((?<g5>full|narrowed)\) — comparison: sha256:[a-f0-9]{64}\.\.sha256:[a-f0-9]{64}$/u,
    ],
  ] as const) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
    const f = await fixture();

    try {
      seedCompletedRound(f, 1, []);
      planDelegate(f, CLEAN);

      if (edit) {
        fs.appendFileSync(f.plan, "\n## Fix\nChanged.\n");
      }

      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
      const second = await f.call();
      assert.equal(second.exit, 0, `${name}: ${JSON.stringify(second)}`);

      const { scope } = narrow(
        f.read(2, "round.json"),
        withFields({ scope: text })
      );

      assert.match(scope, expected, name);

      if (!edit) {
        assert.doesNotMatch(scope, /changed:/u, name);
      }
    } finally {
      f.cleanup();
    }
  }
});

test("review run refuses with host-sandboxed under sandboxed claude host", async () => {
  // Sandboxed host refuses before creating review state and proceeds when unsandboxed.
  {
    const f = await fixture();

    try {
      f.caller.host = "claude";
      f.deps.env = { ...f.deps.env, SANDBOX_RUNTIME: "seatbelt" };
      const refused = await f.call();
      assert.equal(refused.exit, 4);
      assert.equal(refused.output.reason, "host-sandboxed");
      assert.match(refused.output.summary, /references\/hosts\/claude\.md/u);
      assert.doesNotMatch(refused.output.summary, /sandbox:\s*false/iu);
      assert.equal(
        fs.existsSync(path.join(f.session, ".state", "reviews")),
        false
      );
      assert.equal(f.launches.length, 0);

      const env = { ...f.deps.env };
      delete env["SANDBOX_RUNTIME"];
      delete env["SANDBOX"];
      f.deps.env = env;
      const rerun = await f.call();
      assert.equal(rerun.exit, 4);
      assert.equal(rerun.output.reason, "native-pending");
      assert.equal(
        fs.existsSync(path.join(f.session, ".state", "reviews")),
        true
      );
    } finally {
      f.cleanup();
    }
  }

  // A native-first-only roster still refuses once --native-failed marks the slot failed.
  {
    const f = await fixture();

    try {
      configure(f, {
        reasoning: { claude: { targets: [{ low: { model: "fake" } }] } },
      });
      f.caller.host = "claude";
      f.deps.env = { ...f.deps.env, SANDBOX_RUNTIME: "seatbelt" };
      const nativeOnly = await f.call();
      assert.equal(nativeOnly.exit, 4);
      assert.equal(nativeOnly.output.reason, "native-pending");
      assert.equal(
        fs.existsSync(path.join(f.session, ".state", "reviews")),
        true
      );

      fs.rmSync(path.join(f.session, ".state", "reviews"), {
        recursive: true,
        force: true,
      });

      const { output } = await expectCall(f, 4, [
        "review",
        "run",
        f.plan,
        "--kind",
        "plan",
        "--level",
        "low",
        "--host",
        "claude",
        "--native-failed",
        "claude[0]=failed",
      ]);

      assert.equal(output.reason, "host-sandboxed");
      assert.equal(
        fs.existsSync(path.join(f.session, ".state", "reviews")),
        false
      );
    } finally {
      f.cleanup();
    }
  }
});

const WRONG_REVIEW_TARGET =
  "implement code review targets integration, not worktree";

const INTEGRATION_BASE = "c".repeat(40);

const INTEGRATION_HEAD = "d".repeat(40);

const openReviewIntegration = async (f: ReviewFixture) => {
  fs.mkdirSync(integrationDir(f.session), { recursive: true });
  await recordOpened(f, INTEGRATION_BASE);
  await f.add("integrate", {
    phase: "done",
    task: "T1",
    commit: INTEGRATION_HEAD,
  });
};

const assertReviewWarning = (
  f: ReviewFixture,
  result: Awaited<ReturnType<ReviewFixture["call"]>>,
  warning: string | undefined,
  name: string
) => {
  assert.equal(result.exit, 0, `${name}: ${JSON.stringify(result)}`);

  const value = narrow(
    result.value,
    withFields({ findingsFile: text, warning: optional(text) })
  );

  assert.ok(
    fs.existsSync(path.join(f.session, value.findingsFile)),
    `${name}: round persisted findings.json`
  );
  assert.equal(value.warning, warning, name);

  const prefix =
    warning === undefined ? "review " : `warning: ${warning}; review `;

  assert.ok(
    result.output.summary.startsWith(prefix),
    `${name}: ${result.output.summary}`
  );
  assert.ok(
    Buffer.byteLength(result.output.summary, "utf-8") <= SUMMARY_MAX_BYTES,
    name
  );
};

const worktreeWarningCases: {
  name: string;
  integrate: boolean;
  warning?: string;
}[] = [
  {
    name: "worktree after task integration",
    integrate: true,
    warning: WRONG_REVIEW_TARGET,
  },
  { name: "standalone worktree has none", integrate: false },
];

test("review warning on a worktree target names the wrong target only after task integration", async () => {
  for (const item of worktreeWarningCases) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
    const f = await fixture();

    try {
      worktreeRun(f);

      if (item.integrate) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
        await openReviewIntegration(f);
      }

      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
      const result = await f.call("code", "worktree", "low");
      assertReviewWarning(f, result, item.warning, item.name);
    } finally {
      f.cleanup();
    }
  }
});

test("re-review reports the wrong target ahead of long repository-change paths", async () => {
  const f = await fixture();

  try {
    fs.writeFileSync(f.plan, VALID_TASK_PLAN);
    await openReviewIntegration(f);
    worktreeRun(f);

    const first = await f.call("code", "worktree", "low");
    assert.equal(first.exit, 0, JSON.stringify(first));

    const { path: firstPath, findingsFile } = narrow(
      first.value,
      withFields({ path: text, findingsFile: text })
    );

    const review = defined(findingsFile.split("/")[2]);

    const { findings } = readJson(
      firstPath,
      withFields({ findings: listOf(withFields({ id: text })) })
    );

    for (const finding of findings) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
      await f.add("ruling", {
        subject: `review:${review}:${finding.id}`,
        ruling: "accepted",
        fix: "proposed",
        rationale: "Fixed",
      });
    }

    const fanout = path.join(
      f.session,
      `.state/reviews/${review}/round-2/gen-1`
    );

    fs.mkdirSync(fanout, { recursive: true });

    const removedPaths = Object.fromEntries(
      Array.from({ length: 30 }, (_, i) => [
        `src/${"a".repeat(115)}${i}.ts`,
        "? removed - old-hash",
      ])
    );

    fs.writeFileSync(
      path.join(fanout, "checkout-baseline.json"),
      JSON.stringify({
        checkouts: [
          {
            cwd: readManifest(f.session).repositoryRoot,
            head: "head-id",
            entries: removedPaths,
          },
        ],
      })
    );
    planDelegate(f, CLEAN);
    const second = await f.call("code", "worktree", "low");
    assertReviewWarning(f, second, WRONG_REVIEW_TARGET, "re-review");
    assert.equal(narrow(second.value, withFields({ round: numeric })).round, 2);
    assert.match(second.output.summary, /repository changes: .*…$/u);
  } finally {
    f.cleanup();
  }
});

test("reviewRun refuses broken-citation on new and superseded rounds but not native-pending resume", async () => {
  // 1. New round start refuses broken citation in plan and design without creating round.json or launching reviewers.
  const f1 = await fixture();

  try {
    fs.writeFileSync(f1.plan, planSource("See `src/missing.ts:1`."));
    const refusedPlan = await f1.call("plan", f1.plan);
    assert.equal(refusedPlan.exit, 4);
    assert.equal(refusedPlan.output.reason, "lint-errors");
    assert.match(refusedPlan.output.summary, /broken-citation/u);
    assert.equal(f1.launches.length, 0);
    assert.equal(
      fs.existsSync(path.join(f1.directory, "round-1", "round.json")),
      false
    );

    const design = f1.artifact(
      "strategy.design.md",
      designSource("See `src/missing.ts:1`.", "Strategy")
    );

    const refusedDesign = await f1.call("design", design);
    assert.equal(refusedDesign.exit, 4);
    assert.equal(refusedDesign.output.reason, "lint-errors");
    assert.match(refusedDesign.output.summary, /broken-citation/u);
    assert.equal(f1.launches.length, 0);
  } finally {
    f1.cleanup();
  }

  // 2. Target acquiring broken citation after pending.json (supersede) refuses before deleting pending.json or mutating round state.
  const f2 = await fixture();

  try {
    fs.mkdirSync(path.join(f2.root, "src"), { recursive: true });
    fs.writeFileSync(
      path.join(f2.root, "src", "real.ts"),
      "export const x = 1;\n"
    );
    fs.writeFileSync(f2.plan, planSource("See `src/real.ts:1`."));
    f2.deps.hook = (point) => {
      if (point === "review:after-pending") {
        fs.writeFileSync(f2.plan, planSource("See `src/missing.ts:1`."));
      }
    };

    const duringFinalize = await f2.call("plan", f2.plan);
    assert.equal(duringFinalize.exit, 4);
    assert.equal(duringFinalize.output.reason, "lint-errors");
    assert.match(duringFinalize.output.summary, /broken-citation/u);
    const pendingPath = path.join(f2.directory, "round-1", "pending.json");
    assert.equal(fs.existsSync(pendingPath), true);
    assert.equal(
      narrow(f2.read(1, "round.json"), withFields({ generation: numeric }))
        .generation,
      1
    );

    // Retry while pending.json exists and target still has broken citation also refuses before deleting pending.json.
    delete f2.deps.hook;
    const retry = await f2.call("plan", f2.plan);
    assert.equal(retry.exit, 4);
    assert.equal(retry.output.reason, "lint-errors");
    assert.equal(fs.existsSync(pendingPath), true);
    assert.equal(
      narrow(f2.read(1, "round.json"), withFields({ generation: numeric }))
        .generation,
      1
    );
  } finally {
    f2.cleanup();
  }

  // 3. Target acquiring broken citation during fan-out (before pending.json) refuses in supersede() before incrementing generation.
  const f3 = await fixture();

  try {
    fs.mkdirSync(path.join(f3.root, "src"), { recursive: true });
    fs.writeFileSync(
      path.join(f3.root, "src", "real.ts"),
      "export const x = 1;\n"
    );
    fs.writeFileSync(f3.plan, planSource("See `src/real.ts:1`."));
    f3.deps.delegate = async (platform, request, mode) => {
      await Promise.resolve();
      f3.launches.push({ platform, request, mode });
      fs.writeFileSync(f3.plan, planSource("See `src/missing.ts:1`."));

      return {
        outcome: { status: "ok", text: CLEAN, sessionId: null },
        invocations: [],
      };
    };

    const duringFanout = await f3.call("plan", f3.plan);
    assert.equal(duringFanout.exit, 4);
    assert.equal(duringFanout.output.reason, "lint-errors");
    assert.match(duringFanout.output.summary, /broken-citation/u);
    assert.equal(
      narrow(f3.read(1, "round.json"), withFields({ generation: numeric }))
        .generation,
      1
    );
  } finally {
    f3.cleanup();
  }

  // 4. Native-pending resume on an unchanged round is unaffected even if cited file disappears externally.
  const f4 = await fixture();

  try {
    fs.mkdirSync(path.join(f4.root, "src"), { recursive: true });
    const realFile = path.join(f4.root, "src", "real.ts");
    fs.writeFileSync(realFile, "export const x = 1;\n");
    fs.writeFileSync(f4.plan, planSource("See `src/real.ts:1`."));
    f4.caller.host = "claude";
    const pending = await f4.call("plan", f4.plan);
    assert.equal(pending.exit, 4);
    assert.equal(pending.output.reason, "native-pending");

    fs.rmSync(realFile);

    for (const slot of narrow(
      pending.value,
      withFields({ pending: listOf(withFields({ replyPath: text })) })
    ).pending) {
      fs.writeFileSync(slot.replyPath, CLEAN);
    }

    // The CLI wave call settles the ready replies and finalizes without relinting.
    const resumed = await f4.call("plan", f4.plan);
    assert.equal(resumed.exit, 0, JSON.stringify(resumed.output));
  } finally {
    f4.cleanup();
  }
});
