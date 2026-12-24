import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";

import { readManifest } from "../../../skills/dispatch/scripts/lib/session.ts";
import { appendRecords } from "../../../skills/dispatch/scripts/toolkit/ledger-append.ts";
import { foldLedger } from "../../../skills/dispatch/scripts/toolkit/ledger.ts";
import {
  both,
  defined,
  flag,
  jsonObject,
  listOf,
  narrow,
  numeric,
  optional,
  text,
  withFields,
  anything,
} from "../../helpers/guards.ts";
import {
  recordOpened,
  launchedWriter,
  finishedWriter,
} from "../../helpers/ledger-setup.ts";
import { CLEAN, fixture, report } from "../../helpers/review-fixture.ts";
import {
  blockedReport,
  reply,
  configure,
  PLAN_REVIEW,
  openCeiling,
  resolveCeiling,
  planDelegate,
  seededFinding,
  seedCompletedRound,
  VALID_TASK_PLAN,
  configureAssignable,
  rejectedMustRound,
  answerConfirmation,
  seedConfirmationRound,
  rewriteRound,
} from "./helpers/review-seeds.ts";
import type { ReviewFixture } from "./helpers/review-seeds.ts";

// SECTION: Confirmation-only fast path

const delegateSlots = (f: ReviewFixture) =>
  f.launches.map((launch) => launch.platform);

const targetSlotIds = (metadata: {
  roster: { slot: string; reserve: boolean }[];
}) => metadata.roster.filter((slot) => !slot.reserve).map((slot) => slot.slot);

const reserveSlotIds = (metadata: {
  roster: { slot: string; reserve: boolean }[];
}) => metadata.roster.filter((slot) => slot.reserve).map((slot) => slot.slot);

test("unchanged target with pending MUST rejection runs confirmation-only prompt", async () => {
  // Plan target: one source slot, reserves carried, focused prompt contents.
  {
    const f = await fixture();

    try {
      configureAssignable(f);
      await rejectedMustRound(f, f.plan, "plan");
      const reads = answerConfirmation(f);
      f.launches.length = 0;
      const second = await f.call();
      assert.equal(second.exit, 0, JSON.stringify(second));

      const round = narrow(
        f.read(2, "round.json"),
        withFields({
          scope: text,
          roster: listOf(withFields({ slot: text, reserve: flag })),
          requests: listOf(jsonObject),
          spec: withFields({ path: text, hash: text }),
          target: text,
        })
      );

      assert.match(
        round.scope,
        /^Re-review round 2 \(confirmation-only\) — comparison: sha256:[a-f0-9]+\.\.sha256:[a-f0-9]+$/u
      );
      assert.deepEqual(targetSlotIds(round), ["agy[0]"]);
      assert.deepEqual(reserveSlotIds(round), ["copilot[0]"]);
      assert.deepEqual(delegateSlots(f), ["agy"]);
      assert.equal(round.requests.length, 1);
      assert.equal(
        narrow(
          f.read(2, "findings.json"),
          withFields({ confirmations: listOf(jsonObject) })
        ).confirmations.length,
        1
      );
      const { prompt } = defined(reads[0]);

      for (const expected of [
        "Confirm or dispute the host's evidence-backed rejection of your earlier MUST finding(s) on this unchanged target.",
        `- Spec Path: ${round.spec.path}`,
        `- Spec Hash: ${round.spec.hash}`,
        `- Target: ${path.join(f.directory, "round-2.input.md")}`,
        `- Target Revision: ${round.target}`,
        `- Checkout Path: ${readManifest(f.session).repositoryRoot}`,
        `- Plan: ${path.join(f.directory, "round-2.input.md")}`,
        `- Scope: ${round.scope}`,
        "- Finding: R1-F001",
        "- Target: § Work",
        `- Spec: ${round.spec.path}`,
        "- Original finding: Writes are unbounded",
        "- Proposed fix: Keep writes isolated until finalization",
        "- Host rejection: The captured implementation bounds each write",
        '{"status":"CLEAN","findings":[],"confirmations":[{"requestId":"<assigned ID>","decision":"agree|disagree","rationale":"<nonblank evidence-based reason>"}]}',
      ]) {
        assert.ok(prompt.includes(expected), expected);
      }

      assert.ok(
        prompt.includes(
          // NOTE: parity: the confirmation prompt holds the read-only sentence once.
          "Work read-only: output only your reply; launch no subagents."
        )
      );
      assert.match(prompt, /Request ID: `R1-F001`/u);
      assert.equal(prompt.split('"status":"BLOCKED"').length, 2, prompt);
      assert.doesNotMatch(prompt, /### Review against/u);
      assert.doesNotMatch(prompt, /turn target/iu);
    } finally {
      f.cleanup();
    }
  }

  // A blocked confirmation reply hands the request to the reserve.
  {
    const f = await fixture();

    try {
      configureAssignable(f);
      await rejectedMustRound(f, f.plan, "plan");
      answerConfirmation(f);
      const { delegate } = f.deps;

      // eslint-disable-next-line typescript/promise-function-async -- mock returns a Promise; async would require a no-op await
      f.deps.delegate = (platform, request, mode) => {
        if (platform !== "agy") {
          return defined(delegate)(platform, request, mode);
        }

        f.launches.push({ platform, request, mode });

        return reply(blockedReport("Cannot read the target"));
      };

      f.launches.length = 0;
      const second = await f.call();
      assert.equal(second.exit, 0, JSON.stringify(second));
      assert.deepEqual(delegateSlots(f), ["agy", "copilot"]);
      assert.equal(
        narrow(
          f.read(2, "findings.json"),
          withFields({ confirmations: listOf(jsonObject) })
        ).confirmations.length,
        1
      );
    } finally {
      f.cleanup();
    }
  }

  // Code revision-range target renders a base..head revision and the task context.
  {
    const f = await fixture();

    try {
      configure(f, {
        reasoning: {
          claude: { targets: [{ low: { model: "fake" } }] },
          agy: { targets: [{ low: { model: "fake" } }] },
        },
      });

      const base = "a".repeat(40);
      const head = "b".repeat(40);

      // eslint-disable-next-line typescript/promise-function-async -- mock returns a Promise; async would require a no-op await
      f.deps.run = (argv) => {
        if (argv[1] === "rev-parse") {
          return Promise.resolve({
            exit: 0,
            stdout: argv.at(-1) === "main^{commit}" ? base : head,
            stderr: "",
          });
        }

        if (argv[1] === "diff") {
          return Promise.resolve({
            exit: 0,
            stdout: "src/file.ts\0",
            stderr: "",
          });
        }

        return Promise.resolve({ exit: 0, stdout: "", stderr: "" });
      };

      await rejectedMustRound(f, "main..feature", "code", "low");
      const reads = answerConfirmation(f);
      f.launches.length = 0;
      const second = await f.call("code", "main..feature", "low");
      assert.equal(second.exit, 0, JSON.stringify(second));

      // eslint-disable-next-line typescript/no-unsafe-assignment -- test binds the untyped JSON/fixture surface for assertions; narrowing would not change assertions
      const round = JSON.parse(
        fs.readFileSync(
          path.join(
            f.session,
            ".state/reviews",
            narrow(second.value, withFields({ review: text })).review,
            "round-2",
            "round.json"
          ),
          "utf-8"
        )
      );

      assert.match(
        // eslint-disable-next-line typescript/no-unsafe-argument, typescript/no-unsafe-member-access -- test forwards the untyped fixture value under assertion; narrowing would not change assertions; test reads the untyped JSON/fixture surface under assertion; narrowing would not change assertions
        round.scope,
        /^Re-review round 2 \(confirmation-only\) — comparison: b{40}\.\.b{40}$/u
      );
      // eslint-disable-next-line typescript/no-unsafe-argument -- test forwards the untyped fixture value under assertion; narrowing would not change assertions
      assert.deepEqual(targetSlotIds(round), ["agy[0]"]);
      const { prompt } = defined(reads[0]);
      assert.ok(prompt.includes(`- Target Revision: ${base}..${head}`), prompt);
      assert.match(prompt, /- Plan: .*work\.plan\.md/u);
      assert.match(prompt, /- Task: /u);
    } finally {
      f.cleanup();
    }
  }

  // Integration and bound-plan task targets render a base..head revision.
  for (const item of [
    {
      target: "integration",
      base: "c".repeat(40),
      head: "d".repeat(40),
      seed: async (f: ReviewFixture) => {
        await recordOpened(f, "c".repeat(40));
        await f.add("integrate", {
          phase: "done",
          task: "T1",
          commit: "d".repeat(40),
        });
      },
    },
    {
      target: "T1",
      base: "e".repeat(40),
      head: "f".repeat(40),
      seed: async (f: ReviewFixture) => {
        await f.add("writer", launchedWriter("T1", { commit: "e".repeat(40) }));
        await f.add("writer", finishedWriter("T1", "f".repeat(40)));
      },
    },
  ]) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
    const f = await fixture();

    try {
      configure(f, {
        reasoning: {
          claude: { targets: [{ low: { model: "fake" } }] },
          agy: { targets: [{ low: { model: "fake" } }] },
        },
      });
      fs.writeFileSync(f.plan, VALID_TASK_PLAN);
      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
      await item.seed(f);
      // eslint-disable-next-line typescript/promise-function-async -- mock returns a Promise; async would require a no-op await
      f.deps.run = (argv) => {
        const [, command] = argv;
        let stdout: string;

        if (command === "diff") {
          stdout = "src/file.ts\0";
        } else if (command === "rev-parse") {
          stdout = item.head;
        } else {
          stdout = "";
        }

        return Promise.resolve({
          exit: 0,
          stdout,
          stderr: "",
        });
      };

      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
      await rejectedMustRound(f, item.target, "code", "low");
      const reads = answerConfirmation(f);
      f.launches.length = 0;
      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
      const second = await f.call("code", item.target, "low");
      assert.equal(second.exit, 0, JSON.stringify(second));

      // eslint-disable-next-line typescript/no-unsafe-assignment -- test binds the untyped JSON/fixture surface for assertions; narrowing would not change assertions
      const round = JSON.parse(
        fs.readFileSync(
          path.join(
            f.session,
            ".state/reviews",
            narrow(second.value, withFields({ review: text })).review,
            "round-2",
            "round.json"
          ),
          "utf-8"
        )
      );

      // eslint-disable-next-line typescript/no-unsafe-argument, typescript/no-unsafe-member-access -- test forwards the untyped fixture value under assertion; narrowing would not change assertions; test reads the untyped JSON/fixture surface under assertion; narrowing would not change assertions
      assert.match(round.scope, /^Re-review round 2 \(confirmation-only\)/u);
      // eslint-disable-next-line typescript/no-unsafe-argument -- test forwards the untyped fixture value under assertion; narrowing would not change assertions
      assert.deepEqual(targetSlotIds(round), ["agy[0]"]);
      assert.ok(
        defined(reads[0]).prompt.includes(
          `- Target Revision: ${item.base}..${item.head}`
        )
      );
    } finally {
      f.cleanup();
    }
  }

  // An accepted MUST keeps the standard prompt and every target; an accepted SHOULD stays confirmation-only.
  for (const severity of ["MUST", "SHOULD"] as const) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- each severity builds its own fixture
    const f = await fixture();

    try {
      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
      const accepted = await f.add("ruling", {
        subject: `review:${PLAN_REVIEW}:R1-F001`,
        ruling: "accepted",
        fix: "proposed",
        rationale: "Resolution",
      });

      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
      const rejected = await f.add("ruling", {
        subject: `review:${PLAN_REVIEW}:R1-F002`,
        ruling: "rejected",
        rationale: "Still broken",
      });

      seedCompletedRound(
        f,
        1,
        [seededFinding("R1-F001", severity), seededFinding("R1-F002", "MUST")],
        JSON.stringify([
          ["R1-F001", accepted.seq],
          ["R1-F002", rejected.seq],
        ]),
        rejected.seq
      );
      const reads = answerConfirmation(f);
      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
      const second = await f.call();
      assert.equal(second.exit, 0, JSON.stringify(second));

      const round = narrow(
        f.read(2, "round.json"),
        withFields({
          mode: text,
          scope: text,
          roster: listOf(withFields({ slot: text, reserve: flag })),
        })
      );

      if (severity === "SHOULD") {
        assert.match(round.scope, /^Re-review round 2 \(confirmation-only\)/u);
        assert.deepEqual(targetSlotIds(round), ["claude[0]"]);
      } else {
        assert.match(round.scope, /^Re-review round 2 \(full\)/u);
        assert.deepEqual(targetSlotIds(round), ["claude[0]", "agy[0]"]);
        assert.doesNotMatch(round.scope, /confirmation-only/u);
        assert.equal(round.mode, "rereview");
        assert.match(defined(reads[0]).prompt, /### Review against/u);
        assert.match(
          defined(reads[0]).prompt,
          /### Pending MUST rejection confirmation/u
        );
      }
    } finally {
      f.cleanup();
    }
  }

  // A later round after a confirmation-only round anchors decisive and targets to the substantive round.
  {
    const f = await fixture();

    try {
      seedCompletedRound(f, 1, [seededFinding("R1-F001", "SHOULD")]);
      rewriteRound(f, 1, (metadata) => {
        metadata["cap"] = 3;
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
      await f.add("ruling", {
        subject: `review:${PLAN_REVIEW}:R1-F001`,
        ruling: "accepted",
        fix: "proposed",
        rationale: "Resolution",
      });
      planDelegate(f, CLEAN);
      const third = await f.call();
      assert.equal(third.exit, 0, JSON.stringify(third));

      const round = narrow(
        f.read(3, "round.json"),
        withFields({
          scope: text,
          roster: listOf(withFields({ slot: text, reserve: flag })),
        })
      );

      assert.match(round.scope, /^Re-review round 3 \(full\)/u);
      assert.deepEqual(targetSlotIds(round), ["claude[0]", "agy[0]"]);
    } finally {
      f.cleanup();
    }
  }

  // A granted repository rerun after a confirmation-only round reruns every substantive slot.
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
        roster: [
          {
            slot: "agy[0]",
            platform: "agy",
            model: "fake",
            index: 0,
            reserve: false,
          },
        ],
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
      planDelegate(f, CLEAN);
      const third = await f.call();
      assert.equal(third.exit, 0, JSON.stringify(third));

      const round = narrow(
        f.read(3, "round.json"),
        withFields({
          scope: text,
          roster: listOf(withFields({ slot: text, reserve: flag })),
        })
      );

      assert.match(
        round.scope,
        /^Full review — comparison: sha256:[a-f0-9]{64}$/u
      );
      assert.doesNotMatch(round.scope, /changed paths:/u);
      assert.deepEqual(targetSlotIds(round), ["claude[0]", "agy[0]"]);
    } finally {
      f.cleanup();
    }
  }

  // Missing original source slot refuses the round.
  {
    const f = await fixture();

    try {
      seedCompletedRound(f, 1, [
        { ...seededFinding("R1-F001", "MUST"), sources: ["ghost[0]"] },
      ]);
      await f.add("ruling", {
        subject: `review:${PLAN_REVIEW}:R1-F001`,
        ruling: "rejected",
        rationale: "Still broken",
      });
      planDelegate(f, CLEAN);
      const result = await f.call();
      assert.equal(result.exit, 4);
      assert.equal(result.output.reason, "review-confirmation-required");
      assert.match(
        result.output.summary,
        /Missing original reviewer slot ghost\[0\]/u
      );
    } finally {
      f.cleanup();
    }
  }

  // Every confirmation slot failing keeps review-failed.
  {
    const f = await fixture();

    try {
      await rejectedMustRound(f, f.plan, "plan");
      // eslint-disable-next-line typescript/promise-function-async -- mock returns a Promise; async would require a no-op await
      f.deps.delegate = () =>
        Promise.resolve({
          outcome: { status: "fail", cls: "auth", detail: "No credentials" },
          invocations: [],
        });
      const failed = await f.call();
      assert.equal(failed.exit, 2);
      assert.equal(failed.output.reason, "review-failed");
      assert.match(
        narrow(f.read(2, "round.json"), withFields({ scope: text })).scope,
        /\(confirmation-only\)/u
      );
    } finally {
      f.cleanup();
    }
  }

  // A failed source slot falls back to a reserve and confirms the rejection.
  {
    const f = await fixture();

    try {
      configureAssignable(f);
      await rejectedMustRound(f, f.plan, "plan");
      const reads: { platform: string; prompt: string }[] = [];
      f.deps.delegate = async (platform, request, mode) => {
        await Promise.resolve();
        f.launches.push({ platform, request, mode });

        if (platform === "agy") {
          return {
            outcome: { status: "fail", cls: "auth", detail: "No credentials" },
            invocations: [],
          };
        }

        const prompt = fs.readFileSync(request.promptPath, "utf-8");
        reads.push({ platform, prompt });

        const ids = [...prompt.matchAll(/Request ID: `(?<g3>[^`]+)`/gu)].map(
          (match) => defined(match[1])
        );

        return {
          outcome: {
            status: "ok",
            text: JSON.stringify({
              status: "CLEAN",
              findings: [],
              confirmations: ids.map((requestId) => ({
                requestId,
                decision: "agree",
                rationale: "The reserve checked the captured bound",
              })),
            }),
            resume: null,
            sessionId: null,
          },
          invocations: [],
        };
      };

      f.launches.length = 0;
      const second = await f.call();
      assert.equal(second.exit, 0, JSON.stringify(second));

      const round = narrow(
        f.read(2, "round.json"),
        withFields({
          scope: text,
          roster: listOf(withFields({ slot: text, reserve: flag })),
        })
      );

      assert.deepEqual(targetSlotIds(round), ["agy[0]"]);
      assert.deepEqual(reserveSlotIds(round), ["copilot[0]"]);
      assert.deepEqual(delegateSlots(f), ["agy", "copilot"]);
      assert.match(defined(reads[0]).prompt, /\(confirmation-only\)/u);

      const [confirmation] = narrow(
        f.read(2, "findings.json"),
        withFields({
          confirmations: listOf(
            withFields({
              sourceSlot: text,
              responder: withFields({ slot: text }),
            })
          ),
        })
      ).confirmations;

      assert.equal(defined(confirmation).sourceSlot, "agy[0]");
      assert.equal(defined(confirmation).responder.slot, "copilot[0]");
      const callResult10 = await f.call();

      assert.equal(callResult10.output.reason, "round-cap");
    } finally {
      f.cleanup();
    }
  }
});

// SECTION: Rejection confirmations

test("rejected MUST remains pending beyond cap and requires source-specific explicit agreement", async () => {
  const f = await fixture();

  try {
    let phase = 0;
    // eslint-disable-next-line typescript/promise-function-async -- mock returns a Promise; async would require a no-op await
    f.deps.delegate = (_platform, request) => {
      const prompt = fs.readFileSync(request.promptPath, "utf-8");

      if (!phase) {
        return Promise.resolve({
          outcome: {
            status: "ok",
            text: report(
              "§ Work",
              "Concurrent writes overwrite captured results",
              "MUST"
            ),
            resume: null,
            sessionId: null,
          },
          invocations: [],
        });
      }

      const ids = [...prompt.matchAll(/Request ID: `(?<g1>[^`]+)`/gu)].map(
        (m) => defined(m[1])
      );

      assert.doesNotMatch(prompt, /### Settled in earlier rounds/u);
      assert.equal(ids.length, 1);

      return Promise.resolve({
        outcome: {
          status: "ok",
          text: JSON.stringify({
            status: "CLEAN",
            findings: [],
            confirmations: ids.map((requestId) => ({
              requestId,
              decision: "agree",
              rationale:
                "Captured implementation proves the claim does not apply",
            })),
          }),
          resume: null,
          sessionId: null,
        },
        invocations: [],
      });
    };

    const callResult = await f.call();

    assert.equal(callResult.exit, 0);
    await f.add("ruling", {
      subject: "review:plan-work.plan:R1-F001",
      ruling: "rejected",
      rationale: "The captured implementation prevents this",
    });
    await f.add("ruling", {
      subject: "review:plan-work.plan:R1-F001",
      ruling: "duplicate",
      rationale: "Same original claim; confirmation remains pending",
    });
    phase = 1;
    const callResult2 = await f.call();

    assert.equal(callResult2.exit, 0);
    assert.equal(
      narrow(
        f.read(2, "findings.json"),
        withFields({ confirmations: listOf(anything) })
      ).confirmations.length,
      2
    );
    const callResult3 = await f.call();

    assert.equal(callResult3.output.reason, "round-cap");
  } finally {
    f.cleanup();
  }
});

test("confirmed rejection survives ordinary target edits and a changed ruling needs fresh agreement", async () => {
  const f = await fixture();

  try {
    const configFile = path.join(f.deps.skillRoot, "config.jsonc");
    // eslint-disable-next-line typescript/no-unsafe-assignment -- test binds the untyped JSON/fixture surface for assertions; narrowing would not change assertions
    const config = JSON.parse(fs.readFileSync(configFile, "utf-8"));

    // eslint-disable-next-line typescript/no-unsafe-member-access -- test reads the untyped JSON/fixture surface under assertion; narrowing would not change assertions
    config.phases["plan-review"].rounds.medium = 4;
    fs.writeFileSync(configFile, JSON.stringify(config));

    let expected = 0;
    let phase = 0;

    const ids: string[] = [];
    // eslint-disable-next-line typescript/promise-function-async -- mock returns a Promise; async would require a no-op await
    f.deps.delegate = (_platform, request) => {
      const assigned = [
        ...fs
          .readFileSync(request.promptPath, "utf-8")
          .matchAll(/Request ID: `(?<g2>[^`]+)`/gu),
      ].map((m) => defined(m[1]));

      if (phase) {
        assert.equal(assigned.length, expected);
      }

      ids.push(...assigned);

      return Promise.resolve({
        outcome: {
          status: "ok",
          text: phase
            ? JSON.stringify({
                status: "CLEAN",
                findings: [],
                confirmations: assigned.map((requestId) => ({
                  requestId,
                  decision: "agree",
                  rationale: "Verified the captured isolated writes",
                })),
              })
            : report(undefined, undefined, "MUST"),
          resume: null,
          sessionId: null,
        },
        invocations: [],
      });
    };

    {
      const result = await f.call();
      assert.equal(result.exit, 0, JSON.stringify(result));
    }

    await f.add("ruling", {
      subject: "review:plan-work.plan:R1-F001",
      ruling: "rejected",
      rationale: "Writes are isolated",
    });
    phase = 1;
    expected = 1;
    {
      const result = await f.call();
      assert.equal(result.exit, 0, JSON.stringify(result));
    }

    // The prompt shows the finding ID; the stored request keeps its hash identity.
    const storedIds = () =>
      fs
        .readdirSync(f.directory)
        .filter((name) => /^round-\d+$/u.test(name))
        .toSorted((a, b) => Number(a.slice(6)) - Number(b.slice(6)))
        .flatMap(
          (name) =>
            narrow(
              JSON.parse(
                fs.readFileSync(
                  path.join(f.directory, name, "round.json"),
                  "utf-8"
                )
              ),
              withFields({ requests: optional(listOf(jsonObject)) })
            ).requests ?? []
        )
        .map(
          (request) =>
            narrow(request, withFields({ requestId: text })).requestId
        );

    const [original] = storedIds();
    expected = 0;
    fs.appendFileSync(f.plan, "\n## New context\nMore detail.\n");
    {
      const result = await f.call();
      assert.equal(result.exit, 0, JSON.stringify(result));
    }

    {
      const result = await f.call();
      assert.equal(result.exit, 0, JSON.stringify(result));
    }

    await f.add("ruling", {
      subject: "review:plan-work.plan:R1-F001",
      ruling: "rejected",
      rationale: "Updated rejection evidence",
    });
    expected = 1;
    {
      const result = await f.call();
      assert.equal(result.exit, 0, JSON.stringify(result));
    }

    assert.deepEqual(new Set(ids), new Set(["R1-F001"]));
    assert.match(defined(original), /^[a-f0-9]{64}$/u);
    assert.notEqual(storedIds().at(-1), original);
  } finally {
    f.cleanup();
  }
});

test("tool-only MUST rejection assigns the saved configured reviewer and fails closed without one", async () => {
  const f = await fixture();

  try {
    await f.call();

    const file = path.join(f.directory, "round-1/findings.json");

    const saved = narrow(
      f.read(1, "findings.json"),
      withFields({ findings: listOf(jsonObject) })
    );

    const first = defined(saved.findings[0]);
    saved.findings[0] = { ...first, severity: "MUST", sources: ["tool"] };
    fs.writeFileSync(file, JSON.stringify(saved));
    await f.add("ruling", {
      subject: "review:plan-work.plan:R1-F001",
      ruling: "rejected",
      rationale: "Tool gap is covered by retained evidence",
    });
    let assigned = 0;
    // eslint-disable-next-line typescript/promise-function-async -- mock returns a Promise; async would require a no-op await
    f.deps.delegate = (_platform, request) => {
      const ids = [
        ...fs
          .readFileSync(request.promptPath, "utf-8")
          .matchAll(/Request ID: `(?<g3>[^`]+)`/gu),
      ].map((m) => defined(m[1]));

      assigned += ids.length;

      return Promise.resolve({
        outcome: {
          status: "ok",
          text: JSON.stringify({
            status: "CLEAN",
            findings: [],
            confirmations: ids.map((requestId) => ({
              requestId,
              decision: "agree",
              rationale: "Checked the retained evidence",
            })),
          }),
          resume: null,
          sessionId: null,
        },
        invocations: [],
      });
    };

    const callResult4 = await f.call();

    assert.equal(callResult4.exit, 0);
    assert.equal(assigned, 1);
    assert.deepEqual(
      defined(
        narrow(
          f.read(2, "round.json"),
          withFields({
            requests: listOf(withFields({ sourceSlots: listOf(text) })),
          })
        ).requests[0]
      ).sourceSlots,
      [
        defined(
          narrow(
            f.read(1, "round.json"),
            withFields({
              roster: listOf(
                withFields({ reserve: optional(flag), slot: text })
              ),
            })
          ).roster.find((slot) => slot.reserve !== true)
        ).slot,
      ]
    );

    const metadataFile = path.join(f.directory, "round-1/round.json");
    const metadata = narrow(f.read(1, "round.json"), jsonObject);

    fs.writeFileSync(metadataFile, JSON.stringify({ ...metadata, roster: [] }));
    const callResult5 = await f.call();

    assert.equal(callResult5.output.reason, "review-confirmation-required");
  } finally {
    f.cleanup();
  }
});

test("rejected MUST disagreement escalates and explicit resolution re-arms retained count", async () => {
  const f = await fixture();

  try {
    // One recorded grant keeps the rejection retry below its ceiling.
    await openCeiling(f, PLAN_REVIEW, 4);
    await resolveCeiling(
      f,
      PLAN_REVIEW,
      4,
      "re-author: allow the rejection retry"
    );

    let decision = "disagree";
    let launched = 0;
    let phase = 0;

    f.deps.delegate = async (_platform, request) => {
      await Promise.resolve();
      launched += 1;
      const prompt = fs.readFileSync(request.promptPath, "utf-8");

      const ids = [...prompt.matchAll(/Request ID: `(?<g4>[^`]+)`/gu)].map(
        (match) => defined(match[1])
      );

      // oxlint-disable-next-line eslint/no-shadow -- local fixture binding intentionally mirrors shared name
      const text = phase
        ? JSON.stringify({
            status: "CLEAN",
            findings: [],
            confirmations: ids.map((requestId) => ({
              requestId,
              decision,
              rationale:
                "The captured evidence still leaves the original defect",
            })),
          })
        : report(
            "§ Work",
            "Concurrent writes overwrite captured results",
            "MUST"
          );

      return {
        outcome: { status: "ok", text, sessionId: null },
        invocations: [],
      };
    };

    const callResult6 = await f.call();

    assert.equal(callResult6.exit, 0);
    await f.add("ruling", {
      subject: "review:plan-work.plan:R1-F001",
      ruling: "rejected",
      rationale: "Writes are isolated",
    });
    phase = 1;
    const callResult7 = await f.call();

    assert.equal(callResult7.exit, 0);
    const callResult8 = await f.call();

    assert.equal(callResult8.exit, 0);
    const id = "rejection:plan-work.plan:R1-F001";
    assert.equal(
      foldLedger(f.session).records.findLast((row) => row.kind === "escalation")
        ?.data.id,
      id
    );
    fs.appendFileSync(
      f.plan,
      "\n## New evidence\nWrites use separate records.\n"
    );

    const before = launched;
    const seq = foldLedger(f.session).lastSeq;
    const callResult9 = await f.call();

    assert.equal(callResult9.output.reason, "escalation-open");
    assert.equal(launched, before);
    assert.equal(foldLedger(f.session).lastSeq, seq);
    await f.add("escalation", {
      id,
      state: "resolved",
      summary: "User decision: recheck the separate record evidence",
    });
    const callResult10 = await f.call();

    assert.equal(callResult10.exit, 0);
    assert.equal(
      foldLedger(f.session).records.findLast((row) => row.kind === "escalation")
        ?.data.state,
      "open"
    );
    const callResult11 = await f.call();

    assert.equal(callResult11.output.reason, "escalation-open");
    await f.add("escalation", {
      id,
      state: "resolved",
      summary: "User decision: confirm isolated records",
    });
    decision = "agree";
    const callResult12 = await f.call();

    assert.equal(callResult12.exit, 0);
    const callResult13 = await f.call();

    assert.equal(callResult13.output.reason, "round-cap");
  } finally {
    f.cleanup();
  }
});

test("unanswered source in past-cap rejection rounds escalate across edits and resolution grants a bounded retry", async () => {
  const f = await fixture();

  try {
    // Three recorded grants keep the no-response retry below its ceiling.
    for (const ceiling of [4, 6, 8]) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
      await openCeiling(f, PLAN_REVIEW, ceiling);
      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
      await resolveCeiling(
        f,
        PLAN_REVIEW,
        ceiling,
        "upgrade-review: retry the missing source"
      );
    }

    let launches = 0;
    let phase = "finding";

    f.deps.delegate = async (platform, request) => {
      await Promise.resolve();
      launches += 1;

      const ids = [
        ...fs
          .readFileSync(request.promptPath, "utf-8")
          .matchAll(/Request ID: `(?<g5>[^`]+)`/gu),
      ].map((m) => defined(m[1]));

      if (phase === "finding") {
        return {
          outcome: {
            status: "ok",
            text: report(undefined, undefined, "MUST"),
            sessionId: null,
          },
          invocations: [],
        };
      }

      if (ids.length && phase === "missing" && platform === "claude") {
        return {
          outcome: {
            status: "fail",
            cls: "auth",
            detail: "Source credentials unavailable",
          },
          invocations: [],
        };
      }

      return {
        outcome: {
          status: "ok",
          text: JSON.stringify({
            status: "CLEAN",
            findings: [],
            confirmations: ids.map((requestId) => ({
              requestId,
              decision: platform === "agy" ? "agree" : phase,
              rationale: "Checked the captured evidence",
            })),
          }),
          resume: null,
          sessionId: null,
        },
        invocations: [],
      };
    };

    const callResult14 = await f.call();

    assert.equal(callResult14.exit, 0);
    await f.add("ruling", {
      subject: "review:plan-work.plan:R1-F001",
      ruling: "rejected",
      rationale: "Writes are isolated",
    });
    phase = "missing";
    const callResult15 = await f.call();

    assert.equal(callResult15.exit, 0);
    const callResult16 = await f.call();

    assert.equal(callResult16.exit, 0);
    const id = "rejection:plan-work.plan:R1-F001";
    assert.equal(
      foldLedger(f.session).records.some(
        (row) => row.kind === "escalation" && row.data.id === id
      ),
      false
    );
    fs.appendFileSync(f.plan, "\n## New evidence\nCaptured isolation.\n");
    await f.add("ruling", {
      subject: "review:plan-work.plan:R1-F001",
      ruling: "rejected",
      rationale: "New evidence for isolation",
    });
    const callResult17 = await f.call();

    assert.equal(callResult17.exit, 0);
    assert.equal(
      foldLedger(f.session).records.findLast((row) => row.kind === "escalation")
        ?.data.id,
      id
    );

    const before = launches;
    const seq = foldLedger(f.session).lastSeq;
    const callResult18 = await f.call();

    assert.equal(callResult18.output.reason, "escalation-open");
    assert.equal(launches, before);
    assert.equal(foldLedger(f.session).lastSeq, seq);
    await f.add("escalation", {
      id,
      state: "resolved",
      summary: "User decision: retry source credentials",
    });
    const callResult19 = await f.call();

    assert.equal(callResult19.exit, 0);
    phase = "disagree";
    const callResult20 = await f.call();

    assert.equal(callResult20.exit, 0);
    phase = "missing";
    const callResult21 = await f.call();

    assert.equal(callResult21.exit, 0);
    assert.equal(
      foldLedger(f.session).records.findLast((row) => row.kind === "escalation")
        ?.data.state,
      "resolved"
    );
    const callResult22 = await f.call();

    assert.equal(callResult22.exit, 0);
    assert.equal(
      foldLedger(f.session).records.findLast((row) => row.kind === "escalation")
        ?.data.state,
      "open"
    );
    await f.add("ruling", {
      subject: "review:plan-work.plan:R1-F001",
      ruling: "accepted",
      fix: "proposed",
      rationale: "Repair the original finding",
    });
    phase = "agree";
    const callResult23 = await f.call();

    assert.equal(callResult23.exit, 0);
  } finally {
    f.cleanup();
  }
});

test("rejected MUST saved confirmation generation survives crashes and supersedes relevant rulings only", async () => {
  for (const changed of [false, true]) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
    const f = await fixture();

    try {
      // eslint-disable-next-line typescript/promise-function-async -- mock returns a Promise; async would require a no-op await
      f.deps.delegate = () =>
        Promise.resolve({
          outcome: {
            status: "ok",
            text: report(
              "§ Work",
              "Concurrent writes overwrite captured results",
              "MUST"
            ),
            resume: null,
            sessionId: null,
          },
          invocations: [],
        });
      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
      await f.call();
      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
      await f.add("ruling", {
        subject: "review:plan-work.plan:R1-F001",
        ruling: "rejected",
        rationale: "Isolated writes",
      });
      let launches = 0;
      // eslint-disable-next-line typescript/promise-function-async -- mock returns a Promise; async would require a no-op await
      f.deps.delegate = (_platform, request) => {
        launches += 1;
        const prompt = fs.readFileSync(request.promptPath, "utf-8");

        const ids = [...prompt.matchAll(/Request ID: `(?<g6>[^`]+)`/gu)].map(
          (m) => defined(m[1])
        );

        return Promise.resolve({
          outcome: {
            status: "ok",
            text: JSON.stringify({
              status: "CLEAN",
              findings: [],
              confirmations: ids.map((requestId) => ({
                requestId,
                decision: "agree",
                rationale: "Checked the isolated writes",
              })),
            }),
            resume: null,
            sessionId: null,
          },
          invocations: [],
        });
      };

      f.deps.hook = (point) => {
        if (point === "review:after-pending") {
          throw new Error("crash");
        }
      };

      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
      const callResult24 = await f.call();

      assert.equal(callResult24.exit, 2);
      delete f.deps.hook;

      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
      await (changed
        ? f.add("ruling", {
            subject: "review:plan-work.plan:R1-F001",
            ruling: "rejected",
            rationale: "New evidence for isolated writes",
          })
        : f.add("note", { text: "Unrelated observation" }));

      const before = launches;
      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
      const result = await f.call();
      assert.equal(result.exit, changed ? 4 : 0);
      assert.equal(launches, before);

      if (changed) {
        assert.equal(result.output.reason, "target-moved");
        // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
        const callResult25 = await f.call();

        assert.equal(callResult25.exit, 0);
        assert.ok(launches > before);
        assert.equal(
          narrow(f.read(2, "round.json"), withFields({ generation: numeric }))
            .generation,
          2
        );
      } else {
        assert.equal(
          narrow(f.read(2, "round.json"), withFields({ generation: numeric }))
            .generation,
          1
        );
      }
    } finally {
      f.cleanup();
    }
  }
});
