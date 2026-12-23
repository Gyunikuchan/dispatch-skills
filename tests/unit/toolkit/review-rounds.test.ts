import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";

import type { FailureClass } from "../../../skills/dispatch/scripts/lib/failure-class.ts";
import {
  listDocs,
  readDb,
} from "../../../skills/dispatch/scripts/lib/session-db.ts";
import { canonicalRepositoryRoot } from "../../../skills/dispatch/scripts/lib/session.ts";
import { GUARDRAIL_HEADER } from "../../../skills/dispatch/scripts/platforms/sensitive-paths.ts";
import type { RunOutcome } from "../../../skills/dispatch/scripts/platforms/types.ts";
import { main } from "../../../skills/dispatch/scripts/toolkit/cli.ts";
import { rejectionState } from "../../../skills/dispatch/scripts/toolkit/confirmations.ts";
import { appendRecords } from "../../../skills/dispatch/scripts/toolkit/ledger.ts";
import { SUMMARY_MAX_BYTES } from "../../../skills/dispatch/scripts/toolkit/output.ts";
import type { LedgerRecord } from "../../../skills/dispatch/scripts/toolkit/records.ts";
import { hotUnitsNotice } from "../../../skills/dispatch/scripts/toolkit/review-notices.ts";
import {
  completedReviewRounds,
  reviewedRound,
  reviewRulingSnapshot,
} from "../../../skills/dispatch/scripts/toolkit/review-state.ts";
import {
  defined,
  dictionaryOf,
  flag,
  jsonObject,
  listOf,
  literal,
  narrow,
  numeric,
  optional,
  parseJson,
  readJson,
  text,
  withFields,
} from "../../helpers/guards.ts";
import {
  CLEAN,
  CONTEXT_MAP,
  designSource,
  fixture,
  planSource,
  report,
  taskPlan,
  treeSnapshot,
} from "../../helpers/review-fixture.ts";
import { patchManifest } from "./helpers/session.ts";
import {
  planSource as cleanPlanSource,
  warnedPlanSource,
} from "./helpers/spec.ts";

// SECTION: Later-round roster policy

const READ_ONLY =
  // NOTE: parity: the full, confirmation and delegate prompts hold this exact sentence once.
  "Work read-only: output only your reply; launch no subagents.";

type RoundFixture = Awaited<ReturnType<typeof fixture>>;

const roundCheck = withFields({
  round: numeric,
  scope: text,
  startSeq: numeric,
  roster: listOf(withFields({ slot: text, platform: text, reserve: flag })),
  coverage: optional(text),
  narrowed: optional(flag),
  rulingSnapshot: optional(text),
  interRound: optional(
    withFields({
      diff: text,
      accepted: listOf(jsonObject),
      packet: optional(listOf(text)),
    })
  ),
});

const findingsCheck = withFields({
  asOfSeq: numeric,
  cause: optional(
    withFields({
      primary: text,
      counts: withFields({
        fixInduced: numeric,
        recurring: numeric,
        unknownOrigin: numeric,
        new: numeric,
        failed: numeric,
      }),
    })
  ),
  stepBack: optional(
    withFields({
      units: listOf(text),
      fixInduced: optional(listOf(numeric)),
    })
  ),
  findings: listOf(withFields({ id: text, origin: optional(text) })),
  clusters: listOf(jsonObject),
  units: listOf(
    withFields({
      unit: text,
      hot: optional(flag),
      hotStreak: optional(numeric),
      delta: optional(numeric),
    })
  ),
});

const readRound = (f: RoundFixture, round: number) =>
  narrow(f.read(round, "round.json"), roundCheck);

const readFindings = (f: RoundFixture, round: number) =>
  narrow(f.read(round, "findings.json"), findingsCheck);

const targetSlots = (metadata: {
  roster: { slot: string; reserve: boolean }[];
}) => metadata.roster.filter((slot) => !slot.reserve).map((slot) => slot.slot);

const promptsOf = (f: RoundFixture) =>
  f.launches.map((launch) =>
    fs.readFileSync(launch.request.promptPath, "utf-8")
  );

const spillDirectory = (f: RoundFixture) => path.join(f.directory, "spill");

test("review round passes a stableBriefPath per slot beside the review spill directory", async () => {
  const f = await fixture();

  try {
    script(f, () => CLEAN);
    const result = await f.call();
    assert.equal(result.exit, 0);
    assert.ok(fs.statSync(spillDirectory(f)).isDirectory());
    assert.ok(f.launches.length > 0);

    for (const { request } of f.launches) {
      const stable = defined(request.stableBriefPath);
      assert.equal(path.dirname(stable), spillDirectory(f));
      assert.match(path.basename(stable), /^brief-[\w.-]+\.md$/u);
      assert.equal(request.briefPath, `${request.logPath}.spill.md`);
    }

    assert.equal(
      new Set(f.launches.map(({ request }) => request.stableBriefPath)).size,
      f.launches.length
    );
  } finally {
    f.cleanup();
  }
});

test("review round still runs when its stableBriefPath directory cannot be created", async () => {
  const f = await fixture();

  try {
    // A file at the spill path makes the directory creation fail.
    fs.mkdirSync(f.directory, { recursive: true });
    fs.writeFileSync(spillDirectory(f), "");
    script(f, () => CLEAN);
    const result = await f.call();
    assert.equal(result.exit, 0);
    assert.ok(f.launches.length > 0);
    assert.ok(fs.statSync(spillDirectory(f)).isFile());
  } finally {
    f.cleanup();
  }
});

test("roster: later rounds roster scoping and labeling reflect finding severity", async () => {
  // CONSIDER narrows next round to first target and labels narrowed scope
  {
    const f = await fixture();

    try {
      // eslint-disable-next-line typescript/promise-function-async -- mock returns a Promise; async would require a no-op await
      f.deps.delegate = () =>
        Promise.resolve({
          outcome: {
            status: "ok",
            text: report("§ Work", "Naming could be clearer", "CONSIDER"),
            sessionId: null,
          },
          invocations: [],
        });
      const callResult = await f.call();

      assert.equal(callResult.exit, 0);
      const [first] = targetSlots(readRound(f, 1));
      const callResult2 = await f.call();

      assert.equal(callResult2.exit, 0);
      assert.deepEqual(targetSlots(readRound(f, 2)), [first]);
      assert.match(readRound(f, 2).scope, /^Re-review round 2 \(narrowed\)/u);
      assert.equal(readRound(f, 1).narrowed, undefined);
      assert.equal(readRound(f, 2).narrowed, true);
    } finally {
      f.cleanup();
    }
  }

  // Accepted MUST or SHOULD preserves every target and labels full scope
  for (const severity of ["MUST", "SHOULD"] as const) {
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
              severity
            ),
            resume: null,
            sessionId: null,
          },
          invocations: [],
        });
      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
      const callResult3 = await f.call();

      assert.equal(callResult3.exit, 0);
      const everyTarget = targetSlots(readRound(f, 1));
      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
      await f.add("ruling", {
        subject: "review:plan-work.plan:R1-F001",
        ruling: "accepted",
        fix: "proposed",
        rationale: "Fixed",
      });
      fs.appendFileSync(f.plan, "\n## Fix\nChanged.\n");
      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
      const callResult4 = await f.call();

      assert.equal(callResult4.exit, 0);
      assert.deepEqual(targetSlots(readRound(f, 2)), everyTarget);
      assert.match(readRound(f, 2).scope, /^Re-review round 2 \(full\)/u);
      assert.equal(readRound(f, 2).narrowed, undefined);
    } finally {
      f.cleanup();
    }
  }
});

test("roster: an accepted MUST past the round cap keeps every target", async () => {
  const f = await fixture();

  try {
    let step = 0;
    // eslint-disable-next-line typescript/promise-function-async -- mock returns a Promise; async would require a no-op await
    f.deps.delegate = () =>
      Promise.resolve({
        outcome: {
          status: "ok",
          // A SHOULD first keeps round 2 clear of a MUST-recurrence step-back.
          text: report(
            "§ Work",
            `Defect ${step}`,
            step === 1 ? "SHOULD" : "MUST"
          ),
          sessionId: null,
        },
        invocations: [],
      });

    const round = async () => {
      step += 1;
      const callResult5 = await f.call();

      assert.equal(callResult5.exit, 0);
      await f.add("ruling", {
        subject: `review:plan-work.plan:R${step}-F001`,
        ruling: "accepted",
        fix: "proposed",
        rationale: "Resolution",
      });
      fs.appendFileSync(f.plan, `\n## Fix ${step}\nChanged.\n`);
    };

    await round();
    const everyTarget = targetSlots(readRound(f, 1));
    await round();
    const callResult6 = await f.call();

    assert.equal(callResult6.exit, 0);
    assert.deepEqual(targetSlots(readRound(f, 3)), everyTarget);
  } finally {
    f.cleanup();
  }
});

test("roster: a Round-2 accepted SHOULD below cap1 keeps every target", async () => {
  // Round 2 raises and accepts a SHOULD; only the saved cap decides whether Round 3 runs.
  for (const cap of [3, 2]) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
    const f = await fixture();

    try {
      const file = path.join(f.deps.skillRoot, "config.jsonc");
      // eslint-disable-next-line typescript/no-unsafe-assignment -- test binds the untyped JSON/fixture surface for assertions; narrowing would not change assertions
      const config = JSON.parse(fs.readFileSync(file, "utf-8"));

      // eslint-disable-next-line typescript/no-unsafe-member-access -- test reads the untyped JSON/fixture surface under assertion; narrowing would not change assertions
      config.phases["plan-review"].rounds.medium = cap;
      fs.writeFileSync(file, JSON.stringify(config));
      let step = 0;
      // eslint-disable-next-line typescript/promise-function-async -- mock returns a Promise; async would require a no-op await
      f.deps.delegate = () =>
        Promise.resolve({
          outcome: {
            status: "ok",
            text: report("§ Work", `Defect ${step}`, "SHOULD"),
            sessionId: null,
          },
          invocations: [],
        });

      for (step = 1; step <= 2; step += 1) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
        const ran = await f.call();

        assert.equal(ran.exit, 0);
        // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
        await f.add("ruling", {
          subject: `review:plan-work.plan:R${step}-F001`,
          ruling: "accepted",
          fix: "proposed",
          rationale: "Resolution",
        });
        fs.appendFileSync(
          f.plan,
          `
## Fix ${step}
Changed.
`
        );
      }

      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
      const third = await f.call();

      if (cap === 3) {
        assert.equal(third.exit, 0);

        assert.deepEqual(
          targetSlots(readRound(f, 3)),
          targetSlots(readRound(f, 1))
        );

        assert.match(readRound(f, 3).scope, /^Re-review round 3 \(full\)/u);
      } else {
        assert.equal(third.exit, 4);
        assert.equal(third.output.reason, "round-cap");
      }
    } finally {
      f.cleanup();
    }
  }
});

test("roster: a narrowed round keeps the source slot of a pending rejection", async () => {
  const f = await fixture();

  try {
    let phase = "finding";
    // eslint-disable-next-line typescript/promise-function-async -- mock returns a Promise; async would require a no-op await
    f.deps.delegate = (platform, request) => {
      const ids = [
        ...fs
          .readFileSync(request.promptPath, "utf-8")
          .matchAll(/Request ID: `(?<g1>[^`]+)`/gu),
      ].map((match) => defined(match[1]));

      if (phase === "finding" && platform === "agy") {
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

      return Promise.resolve({
        outcome: {
          status: "ok",
          text: JSON.stringify({
            status: "CLEAN",
            findings: [],
            confirmations: ids.map((requestId) => ({
              requestId,
              decision: "agree",
              rationale: "Checked the captured isolation",
            })),
          }),
          resume: null,
          sessionId: null,
        },
        invocations: [],
      });
    };

    const callResult7 = await f.call();

    assert.equal(callResult7.exit, 0);

    const source = defined(
      defined(
        narrow(
          f.read(1, "findings.json"),
          withFields({
            findings: listOf(withFields({ sources: listOf(text) })),
          })
        ).findings[0]
      ).sources[0]
    );

    assert.equal(
      narrow(
        f.read(1, "round.json"),
        withFields({
          roster: listOf(withFields({ slot: text, platform: text })),
        })
      ).roster.find((slot) => slot.slot === source)?.platform,
      "agy"
    );
    await f.add("ruling", {
      subject: "review:plan-work.plan:R1-F001",
      ruling: "rejected",
      rationale: "The captured implementation prevents this",
    });
    phase = "rejection";
    const callResult8 = await f.call();

    assert.equal(callResult8.exit, 0);
    assert.ok(targetSlots(readRound(f, 2)).includes(source));
  } finally {
    f.cleanup();
  }
});

// Git stub for code-range tests

const rangeGit = (
  f: Awaited<ReturnType<typeof fixture>>,
  state: { feature: string },
  diffs: Record<string, string[]>
) => {
  // eslint-disable-next-line typescript/promise-function-async -- mock returns a Promise; async would require a no-op await
  f.deps.run = (argv) => {
    if (argv[1] === "rev-parse") {
      return Promise.resolve({
        exit: 0,
        stdout: argv.at(-1) === "feature^{commit}" ? state.feature : "main-id",
        stderr: "",
      });
    }

    if (argv[1] === "diff") {
      const range = argv.slice(2).filter((arg) => !arg.startsWith("-"));

      return Promise.resolve({
        exit: 0,
        stdout: (diffs[range.join("..")] ?? [])
          .map((file) => `${file}\0`)
          .join(""),
        stderr: "",
      });
    }

    return Promise.resolve({ exit: 0, stdout: "", stderr: "" });
  };
};

// SECTION: Corrected severity governs rounds

const CORRECTIONS = {
  consider: {
    impact: "minor",
    trigger: "contrived",
    rationale: "impact and trigger: a cosmetic point on a contrived path",
  },
  should: {
    impact: "degrades",
    trigger: "realistic",
    rationale: "impact: the Verify gate surfaces this gap",
  },
  must: {
    impact: "blocks",
    trigger: "realistic",
    rationale: "impact: the promised outcome fails",
  },
} as const;

const outcomeRuling = (ruling: string, round = 3) => ({
  subject: `step-back:plan-work.plan:${round}`,
  ruling,
  rationale: "Checked the shared cause",
});

const correct = async (
  f: Awaited<ReturnType<typeof fixture>>,
  id: string,
  to: keyof typeof CORRECTIONS
) =>
  await f.add("ruling", {
    subject: `review:plan-work.plan:${id}`,
    ruling: "accepted",
    fix: "proposed",
    ...CORRECTIONS[to],
  });

const findingsDelegate =
  // oxlint-disable-next-line eslint/require-await -- type requires a Promise return; this mock has no awaitable work
  (severity: "MUST" | "SHOULD", counter: { step: number }) => async () => ({
    outcome: {
      status: "ok" as const,
      text: report("§ Work", `Defect ${counter.step}`, severity),
      sessionId: null,
    },
    invocations: [],
  });

test("corrected finding severity governs roster, continuation, snapshot and confirmation", async () => {
  for (const plainRulingAfter of [false, true]) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
    const f = await fixture();

    try {
      f.deps.delegate = findingsDelegate("MUST", { step: 1 });
      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
      const callResult9 = await f.call();

      assert.equal(callResult9.exit, 0);
      const [first] = targetSlots(readRound(f, 1));
      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
      await correct(f, "R1-F001", "consider");

      if (plainRulingAfter) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
        await f.add("ruling", {
          subject: "review:plan-work.plan:R1-F001",
          ruling: "accepted",
          fix: "proposed",
          rationale: "Applied the fix",
        });
      }

      fs.appendFileSync(f.plan, "\n## Fix\nChanged.\n");
      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
      const callResult10 = await f.call();

      assert.equal(callResult10.exit, 0);
      assert.deepEqual(targetSlots(readRound(f, 2)), [first]);
    } finally {
      f.cleanup();
    }
  }

  // corrected severity governs continuation and roster past the round cap
  // oxlint-disable-next-line eslint/no-lone-blocks -- scoped block keeps fixture bindings isolated
  {
    // MUST downgraded to SHOULD still earns continuation past cap
    {
      const f = await fixture();

      try {
        const counter = { step: 0 };
        f.deps.delegate = findingsDelegate("MUST", counter);

        for (const id of ["R1-F001", "R2-F001"]) {
          counter.step += 1;
          // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
          const callResult11 = await f.call();

          assert.equal(callResult11.exit, 0);

          if (id === "R2-F001") {
            // Round 2 repeats the gating MUST of round 1 on one unit, so it needs its step-back outcome first.
            // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
            await f.add("ruling", outcomeRuling("patch", 2));
          }

          // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
          await correct(f, id, "should");
          fs.appendFileSync(f.plan, `\n## Fix ${counter.step}\nChanged.\n`);
        }

        const continued = await f.call();
        assert.equal(continued.exit, 0);
      } finally {
        f.cleanup();
      }
    }

    // SHOULD raised to MUST earns continuation and a full roster past the cap
    {
      const f = await fixture();

      try {
        const counter = { step: 0 };
        f.deps.delegate = findingsDelegate("SHOULD", counter);
        let everyTarget: string[] = [];

        for (const id of ["R1-F001", "R2-F001"]) {
          counter.step += 1;
          // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
          const callResult12 = await f.call();

          assert.equal(callResult12.exit, 0);

          if (id === "R1-F001") {
            everyTarget = targetSlots(readRound(f, 1));
          }

          // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
          await correct(f, id, "must");
          fs.appendFileSync(f.plan, `\n## Fix ${counter.step}\nChanged.\n`);
        }

        const callResult13 = await f.call();
        assert.equal(callResult13.exit, 0);
        assert.deepEqual(targetSlots(readRound(f, 3)), everyTarget);
      } finally {
        f.cleanup();
      }
    }
  }

  // the ruling snapshot lists a finding at its higher stored or corrected severity
  // oxlint-disable-next-line eslint/no-lone-blocks -- scoped block keeps fixture bindings isolated
  {
    for (const [stored, to] of [
      ["SHOULD", "must"],
      ["MUST", "should"],
    ] as const) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
      const f = await fixture();

      try {
        f.deps.delegate = findingsDelegate(stored, { step: 1 });
        // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
        const callResult14 = await f.call();

        assert.equal(callResult14.exit, 0);
        // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
        const ruling = await correct(f, "R1-F001", to);
        fs.appendFileSync(f.plan, "\n## Fix\nChanged.\n");
        // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
        const callResult15 = await f.call();

        assert.equal(callResult15.exit, 0);
        assert.equal(
          readRound(f, 2).rulingSnapshot,
          JSON.stringify([["R1-F001", ruling.seq]])
        );
      } finally {
        f.cleanup();
      }
    }
  }

  // settled rows hide a rejected SHOULD raised to MUST until confirmed
  {
    const run = async (raise: boolean) => {
      const f = await fixture();

      try {
        let phase = "finding";
        // eslint-disable-next-line typescript/promise-function-async -- mock returns a Promise; async would require a no-op await
        f.deps.delegate = (platform, request, mode) => {
          f.launches.push({ platform, request, mode });

          const ids = [
            ...fs
              .readFileSync(request.promptPath, "utf-8")
              .matchAll(/Request ID: `(?<g2>[^`]+)`/gu),
          ].map((match) => defined(match[1]));

          if (phase === "finding" && platform === "agy") {
            return Promise.resolve({
              outcome: {
                status: "ok",
                text: report("§ Work", "Retries are unbounded", "SHOULD"),
                sessionId: null,
              },
              invocations: [],
            });
          }

          return Promise.resolve({
            outcome: {
              status: "ok",
              text: JSON.stringify({
                status: "CLEAN",
                findings: [],
                confirmations: ids.map((requestId) => ({
                  requestId,
                  decision: "agree",
                  rationale: "Checked the captured isolation",
                })),
              }),
              resume: null,
              sessionId: null,
            },
            invocations: [],
          });
        };

        const callResult16 = await f.call();

        assert.equal(callResult16.exit, 0);

        if (raise) {
          await correct(f, "R1-F001", "must");
        }

        await f.add("ruling", {
          subject: "review:plan-work.plan:R1-F001",
          ruling: "rejected",
          rationale: "The captured implementation bounds the retries",
        });
        phase = "rejection";
        f.launches.length = 0;
        const callResult17 = await f.call();

        assert.equal(callResult17.exit, 0);

        return promptsOf(f).some((prompt) =>
          prompt.includes("### Settled in earlier rounds")
        );
      } finally {
        f.cleanup();
      }
    };

    assert.equal(await run(false), true);
    assert.equal(await run(true), false);
  }

  // rejection confirmation follows the higher of the stored and corrected severities
  {
    // SECTION: Rejection confirmation after corrections (helpers stay with this case)

    const rejectionStatesFor = (
      stored: "MUST" | "SHOULD",
      chain: readonly ("must" | "should" | "rejected")[]
    ) => {
      const finding = {
        id: "R1-F001",
        severity: stored,
        impact: stored === "MUST" ? ("blocks" as const) : ("degrades" as const),
        trigger: "realistic" as const,
        category: "correctness" as const,
        sources: ["reviewer"],
        scope: "in" as const,
        defect: "Defect",
        locus: "§ Work",
        proposedFix: "Fix",
      };

      const round: Parameters<typeof rejectionState>[0][number] = {
        review: "plan-work.plan",
        metadata: {
          round: 1,
          generation: 1,
          startSeq: 0,
          target: { base: "a".repeat(40), head: "b".repeat(40) },
          spec: { path: "spec", hash: `sha256:${"a".repeat(64)}` },
          roster: [
            {
              slot: "reviewer",
              platform: "codex",
              index: 0,
              native: false,
              reserve: false,
            },
          ],
        },
        findings: {
          review: "plan-work.plan",
          round: 1,
          cap: 2,
          level: "medium",
          findings: [finding],
          units: [],
          clusters: [],
          failed: [],
        },
      };

      const rulings = chain.map((step, index) => ({
        kind: "ruling" as const,
        seq: index + 1,
        key: `k${index}`,
        at: "",
        by: "orchestrator",
        data: {
          subject: "review:plan-work.plan:R1-F001",
          ...(step === "rejected"
            ? { ruling: "rejected", rationale: `Ruling ${index}` }
            : { ruling: "accepted", ...CORRECTIONS[step] }),
        },
      }));

      return rejectionState([round], rulings, []);
    };

    assert.equal(rejectionStatesFor("MUST", ["should", "rejected"]).length, 1);
    assert.equal(rejectionStatesFor("SHOULD", ["must", "rejected"]).length, 1);
    assert.equal(
      rejectionStatesFor("SHOULD", ["must", "should", "rejected"]).length,
      0
    );
    assert.equal(rejectionStatesFor("SHOULD", ["rejected"]).length, 0);
    assert.equal(rejectionStatesFor("MUST", ["rejected"]).length, 1);
  }
});

// SECTION: Refuted ratings reach confirmations, settled rows and snapshots

const refutedFinding = {
  id: "R1-F001",
  severity: "MUST" as const,
  impact: "blocks" as const,
  trigger: "realistic" as const,
  category: "correctness" as const,
  sources: ["reviewer"],
  scope: "in" as const,
  defect: "Defect",
  locus: "§ Work",
  proposedFix: "Fix",
};

type RulingStep = Omit<LedgerRecord<"ruling">["data"], "subject">;

const refutedRulings = (
  ...steps: readonly RulingStep[]
): Parameters<typeof rejectionState>[1] =>
  steps.map((data, index) => ({
    kind: "ruling",
    seq: index + 1,
    key: `k${index}`,
    at: "",
    by: "orchestrator",
    data: { subject: "review:plan-work.plan:R1-F001", ...data },
  }));

const refutedRound = (): Parameters<typeof rejectionState>[0][number] => ({
  review: "plan-work.plan",
  metadata: {
    round: 1,
    generation: 1,
    startSeq: 0,
    target: { base: "a".repeat(40), head: "b".repeat(40) },
    spec: { path: "spec", hash: `sha256:${"a".repeat(64)}` },
    roster: [
      {
        slot: "reviewer",
        platform: "codex",
        index: 0,
        native: false,
        reserve: false,
      },
    ],
  },
  findings: {
    review: "plan-work.plan",
    round: 1,
    cap: 2,
    level: "medium",
    findings: [refutedFinding],
    units: [],
    clusters: [],
    failed: [],
  },
});

const requestFor = (...steps: RulingStep[]) =>
  defined(rejectionState([refutedRound()], refutedRulings(...steps), [])[0])
    .request;

const snapshot = (...steps: RulingStep[]) =>
  reviewRulingSnapshot(
    "plan-work.plan",
    [refutedRound().findings],
    refutedRulings(...steps)
  );

test("confirmation request carries the refuted rating only when a ruling changed it", () => {
  const rejected = { ruling: "rejected", rationale: "Bounded by the guard" };

  const plain = requestFor(rejected);
  assert.equal(plain.rating, undefined);

  // A downgrade of one dimension on a rejection keeps the MUST request and records the host rating.
  assert.deepEqual(requestFor({ ...rejected, impact: "degrades" }).rating, {
    impact: "degrades",
    trigger: "realistic",
    severity: "SHOULD",
  });
  assert.deepEqual(requestFor({ ...rejected, trigger: "contrived" }).rating, {
    impact: "blocks",
    trigger: "contrived",
    severity: "SHOULD",
  });

  // A refuted rating leaves the request identity unchanged for the same ruling.
  assert.equal(
    requestFor({ ...rejected, impact: "minor", trigger: "contrived" })
      .requestId,
    plain.requestId
  );
});

test("round ruling snapshot changes on a trigger-only override of a deferred MUST", () => {
  const deferred = { ruling: "deferred", rationale: "Later" };

  assert.equal(snapshot(deferred), JSON.stringify([["R1-F001", 0]]));
  assert.equal(
    snapshot(deferred, { ...deferred, trigger: "contrived" }),
    JSON.stringify([["R1-F001", 2]])
  );
});

test("settled rows of a re-review carry the refuted rating", async () => {
  const f = await fixture();

  try {
    f.deps.delegate = async (platform, request, mode) => {
      await Promise.resolve();
      f.launches.push({ platform, request, mode });

      return {
        outcome: {
          status: "ok",
          text:
            platform === "agy" ? report("§ Work", "Retries", "SHOULD") : CLEAN,
          sessionId: null,
        },
        invocations: [],
      };
    };

    const first = await f.call();
    assert.equal(first.exit, 0);
    await f.add("ruling", {
      subject: "review:plan-work.plan:R1-F001",
      ruling: "accepted",
      fix: "proposed",
      trigger: "contrived",
      rationale: "Only a hand-edited input reaches the retry",
    });
    fs.appendFileSync(f.plan, "\n## Fix\nChanged.\n");
    f.launches.length = 0;
    const second = await f.call();
    assert.equal(second.exit, 0);

    assert.ok(
      promptsOf(f).some((prompt) =>
        prompt.includes(
          "— accepted (new): Only a hand-edited input reaches the retry [rating: degrades/contrived (CONSIDER)]"
        )
      )
    );
  } finally {
    f.cleanup();
  }
});

// SECTION: Review budget boundaries

test("review budget keeps the saved cap when the level cap changes", async () => {
  const f = await fixture();

  try {
    // eslint-disable-next-line typescript/promise-function-async -- mock returns a Promise; async would require a no-op await
    f.deps.delegate = () =>
      Promise.resolve({
        outcome: {
          status: "ok",
          text: report("§ Work", "Defect", "MUST"),
          sessionId: null,
        },
        invocations: [],
      });
    const callResult18 = await f.call();

    assert.deepEqual(
      narrow(callResult18.value, withFields({ budget: jsonObject })).budget,
      {
        cap: 2,
        ceiling: 4,
        nextRound: 2,
        asOfSeq: 2,
        state: "allowed",
      }
    );

    const file = path.join(f.deps.skillRoot, "config.jsonc");
    // eslint-disable-next-line typescript/no-unsafe-assignment -- test binds the untyped JSON/fixture surface for assertions; narrowing would not change assertions
    const config = JSON.parse(fs.readFileSync(file, "utf-8"));

    // eslint-disable-next-line typescript/no-unsafe-member-access -- test reads the untyped JSON/fixture surface under assertion; narrowing would not change assertions
    config.phases["plan-review"].rounds.medium = 5;
    fs.writeFileSync(file, JSON.stringify(config));
    fs.appendFileSync(f.plan, "\n## Fix\nChanged.\n");
    const second = await f.call();
    // Round 3 would pass the saved cap, and the unruled MUST is not an accepted continuation.
    assert.deepEqual(
      narrow(second.value, withFields({ budget: jsonObject })).budget,
      {
        cap: 2,
        ceiling: 4,
        nextRound: 3,
        asOfSeq: 2,
        state: "requires-continuation",
      }
    );
  } finally {
    f.cleanup();
  }
});

// SECTION: Loose-locus findings

const LOOSE = "A – T5 – Fix skill";

const replyOf = (...items: readonly (readonly [string, string, string])[]) =>
  JSON.stringify({
    status: "FINDINGS",
    findings: items.flatMap(
      ([locus, defect, severity]) =>
        parseJson(
          report(locus, defect, severity),
          withFields({ findings: listOf(jsonObject) })
        ).findings
    ),
  });

// oxlint-disable-next-line eslint/require-await -- type requires a Promise return; this mock has no awaitable work
const oneReviewerDelegate = (body: string) => async (platform: string) => ({
  outcome: {
    status: "ok" as const,
    text: platform === "agy" ? body : CLEAN,
    sessionId: null,
  },
  invocations: [],
});

test("round keeps loose-locus findings listed, counted and unlinked", async () => {
  for (const kind of ["plan", "code"] as const) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
    const f = await fixture();

    try {
      const valid = kind === "plan" ? "§ Work" : "src/a.ts:L3";
      f.deps.delegate = oneReviewerDelegate(
        replyOf(
          [LOOSE, "Naming drifts here", "CONSIDER"],
          [valid, "Retries never stop", "MUST"],
          [LOOSE, "Writes get lost", "MUST"]
        )
      );

      if (kind === "code") {
        rangeGit(
          f,
          { feature: "feature-1" },
          { "main-id..feature-1": ["src/a.ts"] }
        );
      }

      const result =
        kind === "plan"
          ? // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
            await f.call()
          : // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
            await f.call("code", "main..feature", "low");

      assert.equal(result.exit, 0);
      const marked = `unresolved-locus: ${LOOSE}`;

      const resultValue = narrow(
        result.value,
        withFields({
          path: text,
          unresolvedLoci: listOf(withFields({ id: text, locus: text })),
        })
      );

      assert.deepEqual(resultValue.unresolvedLoci, [
        { id: "R1-F003", locus: marked },
        { id: "R1-F001", locus: marked },
      ]);
      assert.match(result.output.summary, /, 2 unresolved loci/u);
      assert.ok(
        result.output.summary.includes(
          `first 3: R1-F003 MUST: ${
            marked
          } — Writes get lost; R1-F001 CONSIDER: ${
            marked
          } — Naming drifts here; R1-F002 MUST: Retries never stop`
        ),
        result.output.summary
      );

      const roundDir = path.dirname(resultValue.path);

      const saved = readJson(
        resultValue.path,
        withFields({
          findings: listOf(withFields({ id: text, locus: text, scope: text })),
          clusters: listOf(withFields({ findings: listOf(text) })),
          failed: listOf(jsonObject),
        })
      );

      assert.deepEqual(
        saved.findings.map((finding) => [
          finding.id,
          finding.locus,
          finding.scope,
        ]),
        [
          ["R1-F001", marked, "in"],
          ["R1-F002", valid, "in"],
          ["R1-F003", marked, "in"],
        ]
      );
      assert.deepEqual(
        saved.clusters.flatMap((cluster) => cluster.findings).toSorted(),
        ["R1-F001", "R1-F002", "R1-F003"]
      );
      assert.deepEqual(saved.failed, []);

      const { roster } = readJson(
        path.join(roundDir, "round.json"),
        withFields({
          roster: listOf(withFields({ slot: text, reserve: flag })),
        })
      );

      for (const { slot } of roster.filter((entry) => !entry.reserve)) {
        assert.equal(
          JSON.parse(
            fs.readFileSync(
              path.join(roundDir, "gen-1/slots", `${slot}.json`),
              "utf-8"
            )
            // eslint-disable-next-line typescript/no-unsafe-member-access -- test reads the untyped JSON/fixture surface under assertion; narrowing would not change assertions
          ).state,
          "done",
          slot
        );
      }
    } finally {
      f.cleanup();
    }
  }

  // all six past the summary bound
  {
    const f = await fixture();

    try {
      f.deps.delegate = oneReviewerDelegate(
        replyOf(
          ...Array.from(
            { length: 6 },
            (_, index) =>
              [`loose ${index}`, `Defect number ${index}`, "SHOULD"] as const
          )
        )
      );
      const result = await f.call();
      assert.equal(result.exit, 0);
      assert.deepEqual(
        narrow(
          result.value,
          withFields({ unresolvedLoci: listOf(withFields({ locus: text })) })
        ).unresolvedLoci.map((entry) => entry.locus),
        Array.from(
          { length: 6 },
          (_, index) => `unresolved-locus: loose ${index}`
        )
      );
      assert.match(result.output.summary, /, 6 unresolved loci/u);
      assert.match(result.output.summary, /\+1 more in result/u);
    } finally {
      f.cleanup();
    }
  }

  // a repeat in a later round links to no earlier finding
  {
    const f = await fixture();

    try {
      f.deps.delegate = oneReviewerDelegate(
        replyOf([LOOSE, "Writes get lost", "SHOULD"])
      );
      const callResult19 = await f.call();

      assert.equal(callResult19.exit, 0);
      await f.add("ruling", {
        subject: "review:plan-work.plan:R1-F001",
        ruling: "accepted",
        fix: "proposed",
        rationale: "Fixed",
      });
      fs.appendFileSync(f.plan, "\n## Fix\nChanged.\n");
      const second = await f.call();
      assert.equal(second.exit, 0);

      // eslint-disable-next-line typescript/no-unsafe-assignment -- test binds the untyped JSON/fixture surface for assertions; narrowing would not change assertions
      const [finding] = JSON.parse(
        fs.readFileSync(
          narrow(second.value, withFields({ path: text })).path,
          "utf-8"
        )
        // eslint-disable-next-line typescript/no-unsafe-member-access -- test reads the untyped JSON/fixture surface under assertion; narrowing would not change assertions
      ).findings;

      // eslint-disable-next-line typescript/no-unsafe-member-access -- test reads the untyped JSON/fixture surface under assertion; narrowing would not change assertions
      assert.equal(finding.recurrence, undefined);
      // eslint-disable-next-line typescript/no-unsafe-member-access -- test reads the untyped JSON/fixture surface under assertion; narrowing would not change assertions
      assert.equal(finding.unresolved, undefined);
    } finally {
      f.cleanup();
    }
  }
});

// SECTION: Inter-round information

const SINCE = "### Since the previous round";
const DIFF = "diff --git a/x b/x\n-Original body.\n+Changed body.\n";

const UNCHANGED_TARGET =
  "none; the target is unchanged since the previous round.";

const UNCHANGED_TEXT =
  "none; the governed text is unchanged since the previous round.";

const NO_ACCEPTED = "No accepted findings since the previous round.";

const FIX_HEADER =
  "Fixes that differ from the proposal, accepted since the previous review:";

const diffGit = (f: RoundFixture, result: { exit: number; stdout: string }) => {
  // eslint-disable-next-line typescript/promise-function-async -- mock returns a Promise; async would require a no-op await
  f.deps.run = (argv) =>
    Promise.resolve(
      argv.includes("--no-index")
        ? { ...result, stderr: "" }
        : { exit: 0, stdout: "", stderr: "" }
    );
};

const script = (
  f: RoundFixture,
  reply: (platform: string, prompt: string) => string
) => {
  // eslint-disable-next-line typescript/promise-function-async -- mock returns a Promise; async would require a no-op await
  f.deps.delegate = (platform, request, mode) => {
    f.launches.push({ platform, request, mode });

    return Promise.resolve({
      outcome: {
        status: "ok",
        text: reply(platform, fs.readFileSync(request.promptPath, "utf-8")),
        resume: null,
        sessionId: null,
      },
      invocations: [],
    });
  };
};

const roomy = (f: RoundFixture, providers = ["claude", "agy"]) => {
  fs.writeFileSync(
    path.join(f.deps.skillRoot, "config.jsonc"),
    JSON.stringify({
      reasoning: Object.fromEntries(
        providers.map((provider) => [
          provider,
          { targets: [{ low: { model: "fake" } }] },
        ])
      ),
      phases: {
        "plan-review": {
          targets: { low: 0, medium: 2 },
          rounds: { low: 0, medium: 6 },
        },
        "code-review": { targets: { low: 2 }, rounds: { low: 6 } },
      },
    })
  );
};

const blockBody = (lines: string[]) => lines.join("\n");

const since = (diff: string, accepted: readonly string[]) =>
  blockBody([
    SINCE,
    `Inter-round diff: ${diff}`,
    ...(accepted.length
      ? [
          "Check these accepted-finding loci and their interactions first:",
          ...accepted.map((entry) => `- ${entry}`),
        ]
      : [NO_ACCEPTED]),
  ]);

const sinceStandard = (diff: string) =>
  blockBody([SINCE, `Inter-round diff: ${diff}`]);

test("inter-round diff, rerun labels and unavailable inputs carry the accepted list", async () => {
  const f = await fixture();

  try {
    diffGit(f, { exit: 1, stdout: DIFF });
    const callResult20 = await f.call();

    assert.equal(callResult20.exit, 0);
    assert.ok(promptsOf(f).every((prompt) => !prompt.includes(SINCE)));
    await f.add("ruling", {
      subject: "review:plan-work.plan:R1-F001",
      ruling: "accepted",
      fix: "proposed",
      rationale: "Fixed",
    });
    fs.appendFileSync(f.plan, "\n## Fix\nChanged.\n");
    const before = f.launches.length;
    const callResult21 = await f.call();

    assert.equal(callResult21.exit, 0);
    const file = path.join(f.directory, "round-2", "inter-round.diff");
    const diff = `\`${file}\` (unified diff of the governed text)`;
    const later = promptsOf(f).slice(before);
    assert.ok(later.length > 0);

    for (const prompt of later) {
      assert.ok(prompt.includes(`${sinceStandard(diff)}\n`), prompt);
      assert.doesNotMatch(prompt, /Check these accepted-finding loci/u);
      assert.doesNotMatch(
        prompt,
        /No accepted findings since the previous round/u
      );
      // NOTE: rendered re-review text; the reviewer must learn which accepted rows are new this round.
      assert.ok(
        prompt.includes(
          "Rows marked `(new)` were accepted since the previous round; inspect their loci and interactions first."
        ),
        prompt
      );
      assert.match(
        prompt,
        /^- R1-F001 § Work: [^\n]+ — accepted \(new\): [^\n]+$/mu
      );
    }

    assert.equal(fs.readFileSync(file, "utf-8"), DIFF);
    assert.deepEqual(readRound(f, 2).interRound, {
      diff,
      accepted: [{ id: "R1-F001", locus: "§ Work" }],
    });
    assert.equal(readRound(f, 1).interRound, undefined);
  } finally {
    f.cleanup();
  }

  // a code round names the head range and equal heads state no change
  {
    // oxlint-disable-next-line eslint/no-shadow -- local fixture binding intentionally mirrors shared name
    const f = await fixture();

    try {
      roomy(f);
      const state = { feature: "feature-1" };
      rangeGit(f, state, {
        "main-id..feature-1": ["src/a.ts"],
        "main-id..feature-2": ["src/b.ts"],
        "feature-1..feature-2": ["src/b.ts"],
      });
      script(f, () => report("src/a.ts:L3", "Retries never stop", "SHOULD"));
      const first = await f.call("code", "main..feature", "low");
      assert.equal(first.exit, 0, JSON.stringify(first.output));
      await f.add("ruling", {
        subject: `review:${narrow(first.value, withFields({ review: text })).review}:R1-F001`,
        ruling: "accepted",
        fix: "proposed",
        rationale: "Fixed",
      });
      state.feature = "feature-2";
      const launched = f.launches.length;
      const second = await f.call("code", "main..feature", "low");
      assert.equal(second.exit, 0, JSON.stringify(second.output));

      const roundOf = (round: number) =>
        readJson(
          path.join(
            path.dirname(
              path.dirname(
                narrow(second.value, withFields({ path: text })).path
              )
            ),
            `round-${round}`,
            "round.json"
          ),
          withFields({ interRound: optional(jsonObject) })
        );

      assert.deepEqual(roundOf(2).interRound, {
        diff: "`git diff feature-1 feature-2`",
        accepted: [{ id: "R1-F001", locus: "src/a.ts:L3" }],
      });

      for (const prompt of promptsOf(f).slice(launched)) {
        assert.ok(
          prompt.includes(
            `${sinceStandard("`git diff feature-1 feature-2`")}\n`
          ) && prompt.includes("— accepted (new)"),
          prompt
        );
      }

      const third = await f.call("code", "main..feature", "low");
      assert.equal(third.exit, 0, JSON.stringify(third.output));
      assert.equal(roundOf(3).interRound?.["diff"], UNCHANGED_TARGET);
    } finally {
      f.cleanup();
    }
  }

  // the confirmation-only prompt keeps the accepted list and the window moves on review
  {
    // oxlint-disable-next-line eslint/no-shadow -- local fixture binding intentionally mirrors shared name
    const f = await fixture();

    try {
      roomy(f);
      diffGit(f, { exit: 1, stdout: DIFF });
      let phase = "finding";
      script(f, (platform, prompt) => {
        const ids = [...prompt.matchAll(/Request ID: `(?<g3>[^`]+)`/gu)].map(
          (match) => defined(match[1])
        );

        if (phase === "finding" && platform === "agy") {
          return replyOf(
            ["§ Work", "Concurrent writes overwrite captured results", "MUST"],
            ["§ Notes", "Naming could be clearer today", "CONSIDER"]
          );
        }

        return JSON.stringify({
          status: "CLEAN",
          findings: [],
          confirmations: ids.map((requestId) => ({
            requestId,
            decision: "agree",
            rationale: "Checked the captured isolation",
          })),
        });
      });
      const callResult22 = await f.call();

      assert.equal(callResult22.exit, 0);
      await f.add("ruling", {
        subject: "review:plan-work.plan:R1-F001",
        ruling: "rejected",
        rationale: "The captured implementation prevents this",
      });
      await f.add("ruling", {
        subject: "review:plan-work.plan:R1-F002",
        ruling: "accepted",
        fix: "proposed",
        rationale: "Renamed",
      });
      phase = "later";
      // Round 2: unchanged target with a pending rejection.
      let before = f.launches.length;
      const callResult23 = await f.call();

      assert.equal(callResult23.exit, 0);
      assert.match(readRound(f, 2).scope, /\(confirmation-only\)/u);
      assert.equal(readFindings(f, 2).cause?.primary, "confirmation");
      assert.deepEqual(readRound(f, 2).interRound, {
        diff: UNCHANGED_TARGET,
        accepted: [{ id: "R1-F002", locus: "§ Notes" }],
      });

      for (const prompt of promptsOf(f).slice(before)) {
        assert.ok(
          prompt.includes(
            `\n${since(UNCHANGED_TARGET, ["R1-F002 § Notes"])}\n\nRequest ID: `
          ),
          prompt
        );
      }

      // Round 3: the confirmation-only round did not move the window.
      fs.appendFileSync(f.plan, "\n## Fix\nChanged.\n");
      before = f.launches.length;
      const callResult24 = await f.call();

      assert.equal(callResult24.exit, 0);
      assert.deepEqual(readRound(f, 3).interRound?.accepted, [
        { id: "R1-F002", locus: "§ Notes" },
      ]);
      assert.ok(
        promptsOf(f)
          .slice(before)
          .every((prompt) =>
            /^- R1-F002 § Notes: [^\n]+ — accepted \(new\): [^\n]+$/mu.test(
              prompt
            )
          )
      );
      // Round 4: round 3 reviewed the target; only a findings-section refresh changed the plan.
      before = f.launches.length;
      const callResult25 = await f.call();

      assert.equal(callResult25.exit, 0, JSON.stringify(f.output()));
      assert.doesNotMatch(readRound(f, 4).scope, /confirmation-only/u);
      assert.deepEqual(readRound(f, 4).interRound, {
        diff: UNCHANGED_TEXT,
        accepted: [],
      });
      assert.ok(
        promptsOf(f)
          .slice(before)
          .every((prompt) => prompt.includes(sinceStandard(UNCHANGED_TEXT)))
      );
    } finally {
      f.cleanup();
    }
  }

  // a rerun round keeps its label and receives the block
  {
    // oxlint-disable-next-line eslint/no-shadow -- local fixture binding intentionally mirrors shared name
    const f = await fixture();

    try {
      script(f, () => CLEAN);
      const callResult26 = await f.call();

      assert.equal(callResult26.exit, 0);
      fs.mkdirSync(path.join(f.directory, "round-1/gen-1"), {
        recursive: true,
      });
      fs.writeFileSync(
        path.join(f.directory, "round-1/gen-1/checkout-report.json"),
        JSON.stringify({
          repositoryCheck: { state: "unavailable", reason: "test" },
          asOfSeq: 0,
        })
      );
      await appendRecords(
        f.session,
        {
          kind: "note",
          by: "user",
          quote: "Rerun after inspection",
          key: "repository-rerun:plan-work.plan:1:0",
          data: { text: "rerun" },
        },
        f.deps
      );
      const before = f.launches.length;
      const callResult27 = await f.call();

      assert.equal(callResult27.exit, 0, JSON.stringify(f.output()));
      const round = readRound(f, 2);
      assert.match(round.scope, /^Full review/u);
      assert.doesNotMatch(round.scope, /Re-review/u);
      assert.deepEqual(round.interRound, {
        diff: UNCHANGED_TEXT,
        accepted: [],
      });

      for (const prompt of promptsOf(f).slice(before)) {
        assert.ok(
          prompt.includes(round.scope) &&
            prompt.includes(sinceStandard(UNCHANGED_TEXT)),
          prompt
        );
      }
    } finally {
      f.cleanup();
    }
  }

  // a rerun after an all-failed round diffs against that round
  {
    // oxlint-disable-next-line eslint/no-shadow -- local fixture binding intentionally mirrors shared name
    const f = await fixture();

    try {
      diffGit(f, { exit: 1, stdout: DIFF });
      // eslint-disable-next-line typescript/promise-function-async -- mock returns a Promise; async would require a no-op await
      f.deps.delegate = () =>
        Promise.resolve({
          outcome: {
            status: "ok",
            text: JSON.stringify({
              status: "BLOCKED",
              reason: "cannot read the artifact",
            }),
            sessionId: null,
          },
          invocations: [],
        });
      const callResult28 = await f.call();

      assert.equal(callResult28.output.reason, "review-failed");
      assert.equal(
        fs.existsSync(path.join(f.directory, "round-1", "findings.json")),
        false
      );
      fs.mkdirSync(path.join(f.directory, "round-1/gen-1"), {
        recursive: true,
      });
      fs.writeFileSync(
        path.join(f.directory, "round-1/gen-1/checkout-report.json"),
        JSON.stringify({
          repositoryCheck: { state: "unavailable", reason: "test" },
          asOfSeq: 0,
        })
      );
      await appendRecords(
        f.session,
        {
          kind: "note",
          by: "user",
          quote: "Rerun after inspection",
          key: "repository-rerun:plan-work.plan:1:0",
          data: { text: "rerun" },
        },
        f.deps
      );
      fs.appendFileSync(f.plan, "\n## Fix\nChanged.\n");
      script(f, () => CLEAN);
      const callResult29 = await f.call();

      assert.equal(callResult29.exit, 0, JSON.stringify(f.output()));
      const file = path.join(f.directory, "round-2", "inter-round.diff");
      assert.deepEqual(readRound(f, 2).interRound, {
        diff: `\`${file}\` (unified diff of the governed text)`,
        accepted: [],
      });
      assert.equal(fs.readFileSync(file, "utf-8"), DIFF);
    } finally {
      f.cleanup();
    }
  }

  // a failed diff or missing input leaves the round unavailable
  {
    const cases: [string, (f: RoundFixture) => void][] = [
      ["spawn failure", () => {}],
      [
        "git error",
        // oxlint-disable-next-line eslint/no-shadow -- local fixture binding intentionally mirrors shared name
        (f) => {
          diffGit(f, { exit: 128, stdout: "" });
        },
      ],
      [
        "exit 1 with no output",
        // oxlint-disable-next-line eslint/no-shadow -- local fixture binding intentionally mirrors shared name
        (f) => {
          diffGit(f, { exit: 1, stdout: "" });
        },
      ],
      [
        "missing governed input",
        // oxlint-disable-next-line eslint/no-shadow -- local fixture binding intentionally mirrors shared name
        (f) => {
          diffGit(f, { exit: 1, stdout: DIFF });
          fs.rmSync(path.join(f.directory, "round-1.input.md"));
        },
      ],
    ];

    for (const [name, arrange] of cases) {
      // oxlint-disable-next-line eslint/no-shadow, eslint/no-await-in-loop -- local fixture binding intentionally mirrors shared name; sequential awaits build and observe fixture state
      const f = await fixture();

      try {
        script(f, () => CLEAN);
        // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
        const callResult30 = await f.call();

        assert.equal(callResult30.exit, 0);
        fs.appendFileSync(f.plan, "\n## Fix\nChanged.\n");
        arrange(f);
        const before = f.launches.length;
        // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
        const callResult31 = await f.call();

        assert.equal(callResult31.exit, 0, name);
        assert.equal(readRound(f, 2).interRound?.diff, "unavailable.", name);
        assert.equal(
          fs.existsSync(path.join(f.directory, "round-2", "inter-round.diff")),
          false,
          name
        );

        for (const prompt of promptsOf(f).slice(before)) {
          assert.ok(prompt.includes("Inter-round diff: unavailable."), name);
        }
      } finally {
        f.cleanup();
      }
    }
  }
});

// SECTION: Round-2+ packet

/** Git stub for packet rounds: the inter-round diff text, the file listing (or its failure) and every call made. */
const packetGit = (
  f: RoundFixture,
  diff: string,
  listing: readonly string[] | Error
) => {
  const calls: string[][] = [];

  // eslint-disable-next-line typescript/promise-function-async -- mock returns a Promise; async would require a no-op await
  f.deps.run = (argv) => {
    calls.push(argv);

    if (argv.includes("--no-index")) {
      return Promise.resolve({ exit: 1, stdout: diff, stderr: "" });
    }

    if (argv.includes("ls-files")) {
      return listing instanceof Error
        ? Promise.reject(listing)
        : Promise.resolve({
            exit: 0,
            stdout: listing.map((name) => `${name}\0`).join(""),
            stderr: "",
          });
    }

    return Promise.resolve({ exit: 0, stdout: "", stderr: "" });
  };

  return calls;
};

const putFiles = (f: RoundFixture, names: readonly string[]) => {
  for (const name of names) {
    const file = path.join(f.root, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, "content\n");
  }
};

const findingsOf = (
  ...items: readonly { defect: string; fix: string; locus?: string }[]
) =>
  JSON.stringify({
    status: "FINDINGS",
    findings: items.map((item) => ({
      impact: "degrades",
      trigger: "realistic",
      tag: "reliability",
      locus: item.locus ?? "§ Work",
      defect: item.defect,
      proposedFix: item.fix,
    })),
  });

/** Round 1 with one reviewer reporting `body`; every later reply is clean. */
const reviewOnce = async (f: RoundFixture, body: string) => {
  let first = true;
  script(f, (platform) => (first && platform === "agy" ? body : CLEAN));
  const result = await f.call();
  first = false;
  assert.equal(result.exit, 0, JSON.stringify(f.output()));
};

const acceptWith = async (f: RoundFixture, id: string, fix: string) => {
  await f.add("ruling", {
    subject: `review:plan-work.plan:${id}`,
    ruling: "accepted",
    fix,
    rationale: "Fixed",
  });
};

const savedFindings = (f: RoundFixture, round: number) =>
  narrow(
    f.read(round, "findings.json"),
    withFields({
      findings: listOf(
        withFields({
          id: text,
          defect: text,
          proposedFix: text,
          alternateFixes: optional(listOf(text)),
        })
      ),
    })
  ).findings;

const numbered = (prefix: string, suffix: string, count = 13) =>
  Array.from(
    { length: count },
    (_unused, index) =>
      `${prefix}${String(index + 1).padStart(2, "0")}${suffix}`
  );

const bytes = (value: string) => Buffer.byteLength(value, "utf-8");

/** The lines a full review prompt renders after its `Inter-round diff:` line, up to the next section. */
const renderedPacket = (prompt: string) => {
  const from = prompt.slice(prompt.indexOf(SINCE));

  const section = from
    .slice(0, from.indexOf("\n### ", 1))
    .trimEnd()
    .split("\n");

  assert.match(section[1] ?? "", /^Inter-round diff: /u);

  return section.slice(2);
};

const changeInput = (f: RoundFixture) => {
  fs.appendFileSync(f.plan, "\n## Fix\nChanged.\n");
};

const interDiffText = (f: RoundFixture) =>
  `\`${path.join(f.directory, "round-2", "inter-round.diff")}\` (unified diff of the governed text)`;

test("packet: a plan round 2 prompt lists changed citations, the check and accepted fix choices after the diff line", async () => {
  const f = await fixture();

  try {
    putFiles(f, ["src/git.ts", ".env"]);

    const calls = packetGit(
      f,
      "+Cites `src/git.ts:14-30`, `nowhere.ts` and `.env`.\n",
      ["src/git.ts", ".env"]
    );

    await reviewOnce(
      f,
      findingsOf(
        { defect: "Writes overwrite results", fix: "Isolate writes" },
        { defect: "Writes overwrite results", fix: "Queue the writes" },
        { defect: "Names drift", fix: "Rename them", locus: "§ Notes" }
      )
    );

    const saved = savedFindings(f, 1);

    const front = defined(
      saved.find((finding) => finding.defect === "Writes overwrite results")
    );

    const back = defined(
      saved.find((finding) => finding.defect === "Names drift")
    );

    assert.equal((front.alternateFixes ?? []).length, 1);
    await acceptWith(f, front.id, "alternative: use X");
    await acceptWith(f, back.id, "proposed");
    changeInput(f);
    const before = f.launches.length;
    const result = await f.call();
    assert.equal(result.exit, 0, JSON.stringify(f.output()));
    assert.ok(calls.some((argv) => argv.includes("ls-files")));

    const expected = [
      "Changed citations (readable and listed):",
      "- `src/git.ts:14-30`",
      "Citation check: 1 resolved, 1 unresolved, 1 withheld.",
      "- `nowhere.ts`: no match",
      "- `.env`: sensitive",
      FIX_HEADER,
      [
        `- ${front.id}`,
        "  - Fix choice: alternative: use X",
        `  - Alternate fix: ${defined(front.alternateFixes?.[0])}`,
      ].join("\n"),
    ];

    // The stored packet keeps the Defect line; the render drops it where Settled shows the defect whole. The proposed `back` choice has no entry.
    const stored = [...expected];

    stored[stored.length - 1] = [
      `- ${front.id}`,
      "  - Fix choice: alternative: use X",
      `  - Defect: ${front.defect}`,
      `  - Alternate fix: ${defined(front.alternateFixes?.[0])}`,
    ].join("\n");

    assert.deepEqual(readRound(f, 2).interRound, {
      diff: interDiffText(f),
      accepted: [
        { id: front.id, locus: "§ Work" },
        { id: back.id, locus: "§ Notes" },
      ],
      packet: stored,
    });

    const delivered = promptsOf(f).slice(before);
    assert.ok(delivered.length > 0);

    for (const prompt of delivered) {
      assert.deepEqual(renderedPacket(prompt), expected.join("\n").split("\n"));
      assert.ok(
        prompt.includes(
          `${sinceStandard(interDiffText(f))}\n${expected.join("\n")}\n`
        )
      );
    }
  } finally {
    f.cleanup();
  }
});

test("packet: a plan round 2 neither lists nor counts a cited path the plan declares [NEW] and still reports an unplanned missing path", async () => {
  const f = await fixture();

  try {
    packetGit(f, "+Creates `src/work.ts:3`; cites `nowhere.ts`.\n", []);
    script(f, () => CLEAN);
    const firstRun = await f.call();
    assert.equal(firstRun.exit, 0);
    changeInput(f);
    const before = f.launches.length;
    const second = await f.call();
    assert.equal(second.exit, 0, JSON.stringify(f.output()));

    const expected = [
      "Citation check: 0 resolved, 1 unresolved, 0 withheld.",
      "- `nowhere.ts`: no match",
    ];

    assert.deepEqual(readRound(f, 2).interRound?.packet, expected);

    for (const prompt of promptsOf(f).slice(before)) {
      assert.deepEqual(renderedPacket(prompt), expected);
      assert.doesNotMatch(prompt, /src\/work\.ts:3/u);
    }
  } finally {
    f.cleanup();
  }
});

test("packet: a code round 2 lists no files and no entry for a proposed fix choice", async () => {
  const f = await fixture();

  try {
    roomy(f);
    const state = { feature: "feature-1" };

    rangeGit(f, state, {
      "main-id..feature-1": ["src/a.ts"],
      "main-id..feature-2": ["src/b.ts"],
      "feature-1..feature-2": ["src/b.ts"],
    });

    const { run } = f.deps;
    const calls: string[][] = [];

    // eslint-disable-next-line typescript/promise-function-async -- mock returns a Promise; async would require a no-op await
    f.deps.run = (argv, options) => {
      calls.push(argv);

      return run(argv, options);
    };

    script(f, () => report("src/a.ts:L3", "Retries never stop", "SHOULD"));
    const first = await f.call("code", "main..feature", "low");
    assert.equal(first.exit, 0, JSON.stringify(first.output));
    await f.add("ruling", {
      subject: `review:${narrow(first.value, withFields({ review: text })).review}:R1-F001`,
      ruling: "accepted",
      fix: "proposed",
      rationale: "Fixed",
    });
    state.feature = "feature-2";
    const before = f.launches.length;
    const second = await f.call("code", "main..feature", "low");
    assert.equal(second.exit, 0, JSON.stringify(second.output));

    const range = "`git diff feature-1 feature-2`";
    const delivered = promptsOf(f).slice(before);
    assert.ok(delivered.length > 0);

    for (const prompt of delivered) {
      assert.ok(prompt.includes(`${sinceStandard(range)}\n`), prompt);
      assert.doesNotMatch(prompt, /Changed citations|Citation check/u);
      assert.doesNotMatch(prompt, /Fixes that differ|Fix choice:/u);
    }

    assert.equal(
      calls.some((argv) => argv.includes("ls-files")),
      false
    );
  } finally {
    f.cleanup();
  }
});

// Git folds a rename into its new path unless the call turns renames off.
const renamed = (argv: string[], old: string, now: string) =>
  argv.includes("--no-renames") ? `${old}\0${now}\0` : `${now}\0`;

test("a code round lists both paths of a rename in its range and since the previous round", async () => {
  const f = await fixture();

  try {
    const state = { feature: "feature-1" };

    // eslint-disable-next-line typescript/promise-function-async -- mock returns a Promise; async would require a no-op await
    f.deps.run = (argv) => {
      let stdout = "";

      if (argv[1] === "rev-parse") {
        stdout = argv.at(-1) === "feature^{commit}" ? state.feature : "main-id";
      } else if (argv[1] === "diff" && argv.includes("--name-only")) {
        stdout = argv.includes("main-id")
          ? renamed(argv, "src/old.ts", "src/new.ts")
          : renamed(argv, "src/new.ts", "src/newer.ts");
      }

      return Promise.resolve({ exit: 0, stdout, stderr: "" });
    };

    const scopeOf = async () => {
      const result = await f.call("code", "main..feature", "low");

      assert.equal(result.exit, 0, JSON.stringify(result.output));

      const { path: file } = narrow(result.value, withFields({ path: text }));

      return readJson(
        path.join(path.dirname(file), "round.json"),
        withFields({ scope: text })
      ).scope;
    };

    script(f, () => CLEAN);
    assert.match(
      await scopeOf(),
      /changed paths: src\/old\.ts, src\/new\.ts;/u
    );

    state.feature = "feature-2";
    assert.match(await scopeOf(), /src\/new\.ts, src\/newer\.ts/u);
  } finally {
    f.cleanup();
  }
});

test("packet: round 1 and a confirmation-only round store and render none", async () => {
  const f = await fixture();

  try {
    roomy(f);
    packetGit(f, DIFF, []);
    let phase = "finding";

    script(f, (platform, prompt) => {
      if (phase === "finding" && platform === "agy") {
        return replyOf(
          ["§ Work", "Concurrent writes overwrite captured results", "MUST"],
          ["§ Notes", "Naming could be clearer today", "CONSIDER"]
        );
      }

      const ids = [...prompt.matchAll(/Request ID: `(?<g3>[^`]+)`/gu)].map(
        (match) => defined(match[1])
      );

      return JSON.stringify({
        status: "CLEAN",
        findings: [],
        confirmations: ids.map((requestId) => ({
          requestId,
          decision: "agree",
          rationale: "Checked the captured isolation",
        })),
      });
    });
    const firstRun = await f.call();
    assert.equal(firstRun.exit, 0);
    assert.equal(readRound(f, 1).interRound, undefined);
    assert.ok(promptsOf(f).every((prompt) => !prompt.includes(SINCE)));
    await f.add("ruling", {
      subject: "review:plan-work.plan:R1-F001",
      ruling: "rejected",
      rationale: "The captured implementation prevents this",
    });
    await acceptWith(f, "R1-F002", "proposed");
    phase = "later";
    const before = f.launches.length;
    const second = await f.call();
    assert.equal(second.exit, 0);
    assert.match(readRound(f, 2).scope, /\(confirmation-only\)/u);
    assert.equal(readRound(f, 2).narrowed, undefined);
    assert.equal(readRound(f, 2).interRound?.packet, undefined);

    const delivered = promptsOf(f).slice(before);
    assert.ok(delivered.length > 0);

    for (const prompt of delivered) {
      assert.ok(prompt.includes(SINCE), prompt);
      assert.doesNotMatch(prompt, /Fixes that differ|Fix choice:/u);
    }
  } finally {
    f.cleanup();
  }
});

test("confirmation: a reply keyed by the finding ID closes the stored hash request", async () => {
  const f = await fixture();

  try {
    roomy(f);
    let phase = "finding";

    script(f, (platform, prompt) =>
      phase === "finding" && platform === "agy"
        ? replyOf([
            "§ Work",
            "Concurrent writes overwrite captured results",
            "MUST",
          ])
        : JSON.stringify({
            status: "CLEAN",
            findings: [],
            confirmations: prompt.includes("Request ID: `R1-F001`")
              ? [
                  {
                    requestId: "R1-F001",
                    decision: "agree",
                    rationale: "Checked the captured isolation",
                  },
                ]
              : [],
          })
    );
    const first = await f.call();
    assert.equal(first.exit, 0);
    await f.add("ruling", {
      subject: "review:plan-work.plan:R1-F001",
      ruling: "rejected",
      rationale: "The captured implementation prevents this",
    });
    phase = "confirm";
    const second = await f.call();
    assert.equal(second.exit, 0);

    const stored = narrow(
      f.read(2, "round.json"),
      withFields({ requests: listOf(withFields({ requestId: text })) })
    ).requests;

    const recorded = narrow(
      f.read(2, "findings.json"),
      withFields({
        confirmations: listOf(withFields({ requestId: text, decision: text })),
      })
    ).confirmations;

    assert.equal(stored.length, 1);
    assert.match(defined(stored[0]).requestId, /^[a-f0-9]{64}$/u);
    assert.deepEqual(recorded, [
      { ...defined(recorded[0]), requestId: defined(stored[0]).requestId },
    ]);
    assert.equal(defined(recorded[0]).decision, "agree");

    // The loader re-parses the saved reply: the rejection stays closed, so no later prompt assigns it again.
    const before = f.launches.length;
    const third = await f.call();
    assert.equal(third.exit, 0);
    assert.ok(
      promptsOf(f)
        .slice(before)
        .every((prompt) => !prompt.includes("Request ID:"))
    );
  } finally {
    f.cleanup();
  }
});

test("packet: a file listing failure omits the packet while the round completes", async () => {
  const f = await fixture();

  try {
    putFiles(f, ["src/git.ts"]);
    packetGit(f, "+Cites `src/git.ts:1`.\n", new Error("ls-files failed"));
    await reviewOnce(
      f,
      findingsOf({ defect: "Writes overwrite", fix: "Isolate" })
    );
    await acceptWith(f, "R1-F001", "proposed");
    changeInput(f);
    const before = f.launches.length;
    const result = await f.call();
    assert.equal(result.exit, 0, JSON.stringify(f.output()));

    assert.deepEqual(readRound(f, 2).interRound, {
      diff: interDiffText(f),
      accepted: [{ id: "R1-F001", locus: "§ Work" }],
    });

    const delivered = promptsOf(f).slice(before);
    assert.ok(delivered.length > 0);

    for (const prompt of delivered) {
      assert.deepEqual(renderedPacket(prompt), []);
    }
  } finally {
    f.cleanup();
  }
});

test("packet: a cited untracked env file is withheld by name and never resolved", async () => {
  const f = await fixture();

  try {
    putFiles(f, [".env"]);
    packetGit(f, "+Reads `.env`.\n", [".env"]);
    script(f, () => CLEAN);
    const firstRun = await f.call();
    assert.equal(firstRun.exit, 0);
    changeInput(f);
    const before = f.launches.length;
    const second = await f.call();
    assert.equal(second.exit, 0, JSON.stringify(f.output()));

    const expected = [
      "Citation check: 0 resolved, 0 unresolved, 1 withheld.",
      "- `.env`: sensitive",
    ];

    assert.deepEqual(readRound(f, 2).interRound?.packet, expected);

    for (const prompt of promptsOf(f).slice(before)) {
      assert.deepEqual(renderedPacket(prompt), expected);
    }
  } finally {
    f.cleanup();
  }
});

test("packet bounds: each list shows 12 entries then a count and every line and entry stays within its byte cap", async () => {
  const f = await fixture();

  try {
    const resolved = numbered("src/r", ".ts");
    const sensitive = numbered("keys/k", ".pem");
    const longName = `lib/${"x".repeat(450)}.ts`;
    const missing = [longName, ...numbered("missing/m", ".ts", 12)];
    putFiles(f, [...resolved, ...sensitive]);

    const diff = [...resolved, ...missing, ...sensitive]
      .map((name) => `+See \`${name}:1\`.\n`)
      .join("");

    packetGit(f, diff, [...resolved, ...sensitive]);

    const longDefect = `${"A".repeat(600)}\n${"B".repeat(600)}`;

    const body = findingsOf(
      { defect: longDefect, fix: "Base fix" },
      ...["1", "2", "3", "4"].map((mark) => ({
        defect: longDefect,
        fix: `${mark.repeat(399)}z`,
      })),
      { defect: "Choice is blank", fix: "Blank base" },
      { defect: "Choice is blank", fix: "Blank alternate" },
      ...numbered("", "", 11).map((mark) => ({
        defect: `Plain defect ${mark}`,
        fix: `Plain fix ${mark}`,
        locus: `§ Part ${mark}`,
      }))
    );

    await reviewOnce(f, body);
    const saved = savedFindings(f, 1);

    const withAlternates = (defect: string) =>
      defined(
        saved.find(
          (finding) =>
            finding.defect.startsWith(defect) &&
            (finding.alternateFixes ?? []).length > 0
        )
      );

    const heavy = withAlternates("A");
    const blank = withAlternates("Choice is blank");
    const plain = saved.filter((finding) => finding.defect.startsWith("Plain"));
    assert.equal(plain.length, 11);
    assert.equal(defined(heavy.alternateFixes).length, 4);
    await acceptWith(f, heavy.id, "alternative: use the long form");
    await acceptWith(f, blank.id, "proposed");

    for (const finding of plain) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
      await acceptWith(f, finding.id, "alternative: plain form");
    }

    changeInput(f);
    const before = f.launches.length;
    const result = await f.call();
    assert.equal(result.exit, 0, JSON.stringify(f.output()));
    const prompt = defined(promptsOf(f).slice(before)[0]);
    const lines = renderedPacket(prompt);

    const count = (pattern: RegExp) =>
      lines.filter((line) => pattern.test(line)).length;

    assert.ok(
      lines.includes("Citation check: 13 resolved, 13 unresolved, 13 withheld.")
    );
    assert.equal(count(/^- `src\/r\d\d\.ts:1`$/u), 12);
    assert.equal(count(/^- `keys\/k\d\d\.pem`: sensitive$/u), 12);
    assert.equal(count(/^- `(?:lib|missing)\//u), 12);
    assert.equal(count(/^- \+1 more$/u), 4);

    // A citation line over 400 B renders clipped.
    const clipped = defined(lines.find((line) => line.startsWith("- `lib/")));
    assert.equal(bytes(clipped), 400);
    assert.ok(clipped.endsWith("…"));
    assert.ok(bytes(lines.join("\n")) < 40_000);

    const entries = lines
      .slice(lines.indexOf(FIX_HEADER) + 1)
      .join("\n")
      .split(/\n(?=- )/u);

    assert.equal(entries.length, 13);
    assert.equal(entries.at(-1), "- +1 more");
    assert.ok(entries.every((entry) => bytes(entry) <= 2048));

    const entryOf = (id: string) =>
      defined(entries.find((entry) => entry.startsWith(`- ${id}\n`)));

    // A proposed choice with an alternate renders the alternate only: no choice line, no defect.
    const blankLines = entryOf(blank.id).split("\n");
    assert.deepEqual(blankLines, [
      `- ${blank.id}`,
      "  - Alternate fix: Blank alternate",
    ]);

    // An alternative choice adds its one-line defect before the alternates, and the 2,048 B clip cuts only the tail.
    const heavyLines = entryOf(heavy.id).split("\n");
    assert.equal(
      heavyLines[1],
      "  - Fix choice: alternative: use the long form"
    );
    assert.ok(
      defined(heavyLines[2]).startsWith(`  - Defect: ${"A".repeat(600)} B`)
    );
    assert.ok(bytes(defined(heavyLines[2])) <= 1024);
    assert.ok(defined(heavyLines[2]).endsWith("…"));
    assert.match(defined(heavyLines[3]), /^ {2}- Alternate fix: /u);
    assert.ok(entryOf(heavy.id).endsWith("…"));
  } finally {
    f.cleanup();
  }
});

// SECTION: User decisions

let decisionKey = 0;

const escalate = async (
  f: RoundFixture,
  id: string,
  state: "open" | "resolved",
  summary: string,
  by: "user" | "orchestrator" | "tool",
  quote?: string
) =>
  await appendRecords(
    f.session,
    {
      kind: "escalation",
      by,
      ...(!(quote === undefined) && { quote }),
      key: `decision-${(decisionKey += 1) - 1}`,
      data: { id, state, summary },
    },
    f.deps
  );

const decisionLine = (id: string, summary: string, quote: string) =>
  `- ${id} — user decision: ${summary} — quote: "${quote}"`;

const decisionLines = (prompt: string) =>
  prompt.split("\n").filter((line) => line.includes(" — user decision: "));

// NOTE: rendered rule text; a closed user decision must reach every re-review prompt.
const DECISION_CLOSED =
  "Listed user decisions are closed; re-raise one only with evidence that was not available when the user decided.";

test("accepted findings and user decisions persist across rounds", async () => {
  const f = await fixture();

  try {
    script(f, () => report());
    const callResult32 = await f.call();

    assert.equal(callResult32.exit, 0);
    await escalate(
      f,
      "ceiling:plan-work.plan:4",
      "resolved",
      "re-author: Keep the compact stdout line",
      "user",
      "approve"
    );
    await escalate(
      f,
      "ceiling:plan-other.plan:4",
      "resolved",
      "re-author: Other review",
      "user",
      "approve"
    );
    await escalate(
      f,
      "recurrence:plan-work.plan:R1-F001:g1",
      "resolved",
      "Keep the recurrence closed",
      "user",
      "keep"
    );
    await escalate(
      f,
      "recurrence:plan-work.plan:R1-F002:g1",
      "open",
      "Still open",
      "tool"
    );
    await escalate(
      f,
      "recurrence:plan-work.plan:R1-F003:g1",
      "resolved",
      "Orchestrator closed",
      "orchestrator"
    );
    await escalate(
      f,
      "recurrence:plan-work.plan:R1-F004:g1",
      "resolved",
      "Kept closed",
      "user",
      "keep"
    );
    await escalate(
      f,
      "recurrence:plan-work.plan:R1-F004:g1",
      "open",
      "Reopened",
      "tool"
    );
    await escalate(
      f,
      "coverage:plan-work.plan:claude",
      "resolved",
      "accept: claude[0]",
      "user",
      "accept"
    );
    await escalate(
      f,
      "recurrence:plan-work.plan:R1-F006:g1",
      "resolved",
      "Keep the superseded decision",
      "user",
      "yes"
    );
    await escalate(
      f,
      "recurrence:plan-work.plan:R1-F006:g1",
      "resolved",
      "superseded: target moved",
      "tool"
    );
    await f.add("ruling", {
      subject: "review:plan-work.plan:R1-F001",
      ruling: "accepted",
      fix: "proposed",
      rationale: "Fixed",
    });
    fs.appendFileSync(f.plan, "\n## Fix\nChanged.\n");
    const before = f.launches.length;
    const callResult33 = await f.call();

    assert.equal(callResult33.exit, 0);

    const expected = [
      decisionLine(
        "ceiling:plan-work.plan:4",
        "re-author: Keep the compact stdout line",
        "approve"
      ),
      decisionLine(
        "recurrence:plan-work.plan:R1-F001:g1",
        "Keep the recurrence closed",
        "keep"
      ),
      decisionLine(
        "coverage:plan-work.plan:claude",
        "accept: claude[0]",
        "accept"
      ),
      decisionLine(
        "recurrence:plan-work.plan:R1-F006:g1",
        "Keep the superseded decision",
        "yes"
      ),
    ];

    const prompts = promptsOf(f).slice(before);
    assert.ok(prompts.length > 0);

    for (const prompt of prompts) {
      assert.deepEqual(decisionLines(prompt), expected);
    }
  } finally {
    f.cleanup();
  }

  // a confirmation-only round lists the decisions with the closed sentence
  {
    // oxlint-disable-next-line eslint/no-shadow -- local fixture binding intentionally mirrors shared name
    const f = await fixture();

    try {
      let phase = "finding";
      script(f, (platform, prompt) => {
        const ids = [...prompt.matchAll(/Request ID: `(?<g4>[^`]+)`/gu)].map(
          (match) => defined(match[1])
        );

        if (phase === "finding" && platform === "agy") {
          return report(
            "§ Work",
            "Concurrent writes overwrite captured results",
            "MUST"
          );
        }

        return JSON.stringify({
          status: "CLEAN",
          findings: [],
          confirmations: ids.map((requestId) => ({
            requestId,
            decision: "agree",
            rationale: "Checked the captured isolation",
          })),
        });
      });
      const callResult34 = await f.call();

      assert.equal(callResult34.exit, 0);
      await f.add("ruling", {
        subject: "review:plan-work.plan:R1-F001",
        ruling: "rejected",
        rationale: "The captured implementation prevents this",
      });
      await escalate(
        f,
        "recurrence:plan-work.plan:R1-F002:g1",
        "resolved",
        "Keep the recurrence closed",
        "user",
        "keep"
      );
      phase = "confirmation";
      const before = f.launches.length;
      const callResult35 = await f.call();

      assert.equal(callResult35.exit, 0);
      assert.match(readRound(f, 2).scope, /\(confirmation-only\)/u);
      const prompts = promptsOf(f).slice(before);
      assert.ok(prompts.length > 0);

      for (const prompt of prompts) {
        assert.deepEqual(decisionLines(prompt), [
          decisionLine(
            "recurrence:plan-work.plan:R1-F002:g1",
            "Keep the recurrence closed",
            "keep"
          ),
        ]);
        assert.ok(prompt.includes(DECISION_CLOSED), prompt);
      }
    } finally {
      f.cleanup();
    }
  }

  // a re-entered round keeps the decisions recorded before its start
  {
    // oxlint-disable-next-line eslint/no-shadow -- local fixture binding intentionally mirrors shared name
    const f = await fixture();

    try {
      script(f, () => report());
      const callResult36 = await f.call();

      assert.equal(callResult36.exit, 0);
      await f.add("ruling", {
        subject: "review:plan-work.plan:R1-F001",
        ruling: "accepted",
        fix: "proposed",
        rationale: "Fixed",
      });
      await escalate(
        f,
        "recurrence:plan-work.plan:R1-F002:g1",
        "resolved",
        "Keep the recurrence closed",
        "user",
        "keep"
      );
      fs.appendFileSync(f.plan, "\n## Fix\nChanged.\n");
      script(f, () =>
        JSON.stringify({
          status: "BLOCKED",
          reason: "cannot read the artifact",
        })
      );
      const callResult37 = await f.call();

      assert.equal(callResult37.output.reason, "review-failed");
      const { startSeq } = readRound(f, 2);
      await escalate(
        f,
        "recurrence:plan-work.plan:R1-F003:g1",
        "resolved",
        "Recorded after the round started",
        "user",
        "late"
      );
      script(f, () => report());
      const before = f.launches.length;
      const callResult38 = await f.call();

      assert.equal(callResult38.exit, 0);
      assert.equal(readRound(f, 2).startSeq, startSeq);
      const prompts = promptsOf(f).slice(before);
      assert.ok(prompts.length > 0);

      for (const prompt of prompts) {
        assert.deepEqual(decisionLines(prompt), [
          decisionLine(
            "recurrence:plan-work.plan:R1-F002:g1",
            "Keep the recurrence closed",
            "keep"
          ),
        ]);
      }
    } finally {
      f.cleanup();
    }
  }
});

const withOrigin = () => {
  // eslint-disable-next-line typescript/no-unsafe-assignment -- test binds the untyped JSON/fixture surface for assertions; narrowing would not change assertions
  const body = JSON.parse(
    report("§ Work", "Concurrent writes overwrite captured results", "SHOULD")
  );

  // eslint-disable-next-line typescript/no-unsafe-member-access -- test reads the untyped JSON/fixture surface under assertion; narrowing would not change assertions
  body.findings[0].origin = "fix-induced";

  return JSON.stringify(body);
};

// SECTION: Finding origin

test("origin: the round-2 prompt asks for it and findings.json and the summary carry the reply value", async () => {
  const f = await fixture();

  try {
    script(f, withOrigin);
    const first = await f.call();
    assert.equal(first.exit, 0, JSON.stringify(first.output));
    assert.equal(readFindings(f, 1).findings[0]?.origin, "original");
    assert.equal(readFindings(f, 1).cause, undefined);
    assert.doesNotMatch(first.output.summary, /fix-induced/u);
    assert.ok(promptsOf(f).every((prompt) => !prompt.includes("add `origin`")));
    await f.add("ruling", {
      subject: "review:plan-work.plan:R1-F001",
      ruling: "accepted",
      fix: "proposed",
      rationale: "Fixed",
    });
    fs.appendFileSync(f.plan, "\n## Fix\nChanged.\n");
    const before = f.launches.length;
    const second = await f.call();
    assert.equal(second.exit, 0, JSON.stringify(second.output));
    assert.equal(readFindings(f, 2).findings[0]?.origin, "fix-induced");
    assert.deepEqual(readFindings(f, 2).cause, {
      primary: "fix-induced",
      counts: {
        fixInduced: 1,
        recurring: 0,
        unknownOrigin: 0,
        new: 0,
        failed: 0,
      },
    });
    assert.match(second.output.summary, /, 1 fix-induced/u);
    assert.ok(
      promptsOf(f)
        .slice(before)
        .every((prompt) => prompt.includes("add `origin`"))
    );
  } finally {
    f.cleanup();
  }
});

test("cause: a round-2 review interrupted after pending keeps the same cause in findings.json", async () => {
  const f = await fixture();

  try {
    script(f, withOrigin);
    const first = await f.call();
    assert.equal(first.exit, 0, JSON.stringify(first.output));
    await f.add("ruling", {
      subject: "review:plan-work.plan:R1-F001",
      ruling: "accepted",
      fix: "proposed",
      rationale: "Fixed",
    });
    fs.appendFileSync(f.plan, "\n## Fix\nChanged.\n");

    const expected = {
      primary: "fix-induced",
      counts: {
        fixInduced: 1,
        recurring: 0,
        unknownOrigin: 0,
        new: 0,
        failed: 0,
      },
    };

    let pendingCause: unknown;

    f.deps.hook = (point) => {
      if (point === "review:after-pending") {
        pendingCause = readJson(
          path.join(f.directory, "round-2", "pending.json"),
          findingsCheck
        ).cause;
        throw new Error("interrupt");
      }
    };

    await f.call();
    delete f.deps.hook;
    assert.deepEqual(pendingCause, expected);
    const resumed = await f.call();
    assert.equal(resumed.exit, 0, JSON.stringify(resumed.output));
    assert.deepEqual(readFindings(f, 2).cause, expected);
  } finally {
    f.cleanup();
  }
});

test("review run stores finding units for every round", async () => {
  const f = await fixture();

  try {
    fs.writeFileSync(f.plan, taskPlan([["T1", "Task", "Original."]]));
    const clean = false;
    // eslint-disable-next-line typescript/promise-function-async -- mock returns a Promise; async would require a no-op await
    f.deps.delegate = () =>
      Promise.resolve({
        outcome: {
          status: "ok",
          text: clean ? CLEAN : report("§ T1 — Task", "A defect", "SHOULD"),
          sessionId: null,
        },
        invocations: [],
      });
    const callResult39 = await f.call();

    assert.equal(callResult39.exit, 0);
    const first = readFindings(f, 1);
    assert.equal(first.units[0]?.unit, "T1");
    assert.deepEqual(first.clusters, [
      { file: f.plan, findings: [first.findings[0]?.id] },
    ]);
    await f.add("ruling", {
      subject: "review:plan-work.plan:R1-F001",
      ruling: "accepted",
      fix: "proposed",
      rationale: "Fixed",
    });
    fs.writeFileSync(
      f.plan,
      taskPlan([["T1", "Task", "Original and expanded."]])
    );
    const callResult40 = await f.call();

    assert.equal(callResult40.exit, 0);
    const second = readFindings(f, 2);
    assert.deepEqual(
      [second.units[0]?.unit, second.units[0]?.hot, second.units[0]?.hotStreak],
      ["T1", true, 1]
    );
    assert.ok((second.units[0]?.delta ?? 0) > 0);
  } finally {
    f.cleanup();
  }

  const designFixture = await fixture();

  try {
    const design = designFixture.artifact(
      "strategy.design.md",
      designSource("### AD-4 — Boundary\nDesign.", "Strategy")
    );

    // eslint-disable-next-line typescript/promise-function-async -- mock returns a Promise; async would require a no-op await
    designFixture.deps.delegate = () =>
      Promise.resolve({
        outcome: {
          status: "ok",
          text: report("§ AD-4 — Boundary"),
          sessionId: null,
        },
        invocations: [],
      });
    const result = await designFixture.call("design", design);
    assert.equal(result.exit, 0, JSON.stringify(result));

    // eslint-disable-next-line typescript/no-unsafe-assignment -- test binds the untyped JSON/fixture surface for assertions; narrowing would not change assertions
    const designResult = JSON.parse(
      fs.readFileSync(
        path.join(
          designFixture.session,
          ".state/reviews/design-strategy.design/round-1/findings.json"
        ),
        "utf-8"
      )
    );

    // eslint-disable-next-line typescript/no-unsafe-member-access -- test reads the untyped JSON/fixture surface under assertion; narrowing would not change assertions
    assert.equal(designResult.units[0].unit, "AD-4");
  } finally {
    designFixture.cleanup();
  }

  const g = await fixture();

  try {
    let saved = 0;
    g.deps.hook = (point) => {
      if (point === "review:after-pending") {
        const file = path.join(g.directory, "round-1", "pending.json");
        // eslint-disable-next-line typescript/no-unsafe-assignment -- test binds the untyped JSON/fixture surface for assertions; narrowing would not change assertions
        const value = JSON.parse(fs.readFileSync(file, "utf-8"));
        // eslint-disable-next-line typescript/no-unsafe-assignment, typescript/no-unsafe-member-access -- test binds the untyped JSON/fixture surface for assertions; narrowing would not change assertions; test reads the untyped JSON/fixture surface under assertion; narrowing would not change assertions
        saved = value.asOfSeq;
        // eslint-disable-next-line typescript/no-unsafe-member-access -- test reads the untyped JSON/fixture surface under assertion; narrowing would not change assertions
        delete value.units;
        fs.writeFileSync(file, JSON.stringify(value));
        throw new Error("interrupt");
      }
    };

    await g.call();
    delete g.deps.hook;
    const callResult41 = await g.call();

    assert.equal(callResult41.exit, 0);
    const result = readFindings(g, 1);
    assert.ok(Array.isArray(result.units));
    assert.equal(result.asOfSeq, saved);
    // eslint-disable-next-line typescript/promise-function-async -- mock returns a Promise; async would require a no-op await
    g.deps.delegate = () =>
      Promise.resolve({
        outcome: { status: "ok", text: CLEAN, sessionId: null },
        invocations: [],
      });
    const callResult42 = await g.call();

    assert.equal(callResult42.exit, 0);
    assert.deepEqual(readFindings(g, 2).units, []);
  } finally {
    g.cleanup();
  }
});

// SECTION: Hot units in the summary

const acceptAll = async (f: RoundFixture, ids: readonly string[]) => {
  for (const id of ids) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
    await f.add("ruling", {
      subject: `review:plan-work.plan:${id}`,
      ruling: "accepted",
      fix: "proposed",
      rationale: "Fixed",
    });
  }
};

const itemsOf = (f: RoundFixture, round: number) =>
  narrow(
    f.read(round, "findings.json"),
    withFields({
      findings: listOf(withFields({ id: text, severity: text, defect: text })),
    })
  ).findings.map(
    (finding) => `${finding.id} ${finding.severity}: ${finding.defect}`
  );

test("hot units are named with streak and byte delta within the bound", async () => {
  const f = await fixture();

  try {
    fs.writeFileSync(
      f.plan,
      taskPlan([
        ["T1", "Task", "Original."],
        ["T2", "Other", "Original."],
      ])
    );
    f.deps.delegate = oneReviewerDelegate(
      replyOf(
        ["§ T1 — Task", "Defect on T1", "SHOULD"],
        ["§ T2 — Other", "Defect on T2", "SHOULD"]
      )
    );
    const callResult43 = await f.call();

    assert.equal(callResult43.exit, 0);
    await acceptAll(f, ["R1-F001", "R1-F002"]);
    fs.writeFileSync(
      f.plan,
      taskPlan([
        ["T1", "Task", "Original and expanded."],
        ["T2", "Other", "Original and expanded too."],
      ])
    );
    const second = await f.call();
    assert.equal(second.exit, 0);

    const { units } = narrow(
      f.read(2, "findings.json"),
      withFields({
        units: listOf(withFields({ unit: text, delta: optional(numeric) })),
      })
    );

    const t1 = defined(units.find((entry) => entry.unit === "T1"));
    const t2 = defined(units.find((entry) => entry.unit === "T2"));

    assert.ok(
      defined(t1.delta) > 0 && defined(t2.delta) > 0,
      JSON.stringify(units)
    );
    assert.ok(
      second.output.summary.includes(
        `; 2 hot units: T1 ×1 +${t1.delta} B, T2 ×1 +${t2.delta} B; first 2: ${itemsOf(f, 2).join("; ")}`
      ),
      second.output.summary
    );
  } finally {
    f.cleanup();
  }

  // a spec unit names its streak alone
  {
    // oxlint-disable-next-line eslint/no-shadow -- local fixture binding intentionally mirrors shared name
    const f = await fixture();

    try {
      f.deps.delegate = oneReviewerDelegate(
        replyOf(["§ REQ-1", "Spec gap", "SHOULD"])
      );
      const callResult44 = await f.call();

      assert.equal(callResult44.exit, 0);
      await acceptAll(f, ["R1-F001"]);
      fs.appendFileSync(f.plan, "\n## Fix\nChanged.\n");
      const second = await f.call();
      assert.equal(second.exit, 0);
      assert.ok(
        second.output.summary.includes(
          `; 1 hot unit: spec:REQ-1 ×1; first 1: ${itemsOf(f, 2).join("; ")}`
        ),
        second.output.summary
      );
      assert.equal(
        defined(
          narrow(
            f.read(2, "findings.json"),
            withFields({
              units: listOf(
                withFields({ unit: text, delta: optional(numeric) })
              ),
            })
          ).units.find((entry) => entry.unit === "spec:REQ-1")
        ).delta,
        undefined
      );
    } finally {
      f.cleanup();
    }
  }

  // six long-named units are all named and items drop first
  {
    // oxlint-disable-next-line eslint/no-shadow -- local fixture binding intentionally mirrors shared name
    const f = await fixture();

    try {
      const titles = Array.from(
        { length: 6 },
        (_, i) =>
          `Unit ${i + 1} of six with a long descriptive heading that the summary clips`
      );

      fs.writeFileSync(
        f.plan,
        planSource(titles.map((title) => `### ${title}\nOriginal.\n`).join(""))
      );
      f.deps.delegate = oneReviewerDelegate(
        replyOf(
          ...titles.map(
            (title) =>
              [
                `§ ${title}`,
                `Long defect ${"word ".repeat(30)}`,
                "SHOULD",
              ] as const
          )
        )
      );
      const callResult45 = await f.call();

      assert.equal(callResult45.exit, 0);
      await acceptAll(
        f,
        Array.from({ length: 6 }, (_, i) => `R1-F00${i + 1}`)
      );
      fs.writeFileSync(
        f.plan,
        planSource(
          titles
            .map((title) => `### ${title}\nOriginal and expanded.\n`)
            .join("")
        )
      );
      const second = await f.call();
      assert.equal(second.exit, 0);
      const { summary } = second.output;
      assert.ok(summary.includes("; 6 hot units: "), summary);

      for (let i = 1; i <= 6; i += 1) {
        assert.ok(summary.includes(`§ Unit ${i} of six with a long`), summary);
      }

      assert.ok(Buffer.byteLength(summary) <= SUMMARY_MAX_BYTES, summary);
      assert.ok(summary.includes(" more in result"), summary);
    } finally {
      f.cleanup();
    }
  }
});

test("hot-unit summary truncation, pointers and absence stay within the bound", async () => {
  const f = await fixture();

  try {
    const titles = Array.from(
      { length: 60 },
      (_, i) => `Unit ${i + 1} of many with a long descriptive heading`
    );

    fs.writeFileSync(
      f.plan,
      planSource(titles.map((title) => `### ${title}\nOriginal.\n`).join(""))
    );
    f.deps.delegate = oneReviewerDelegate(
      replyOf(
        ...titles.map((title) => [`§ ${title}`, "A defect", "SHOULD"] as const)
      )
    );
    const callResult46 = await f.call();

    assert.equal(callResult46.exit, 0);
    await acceptAll(
      f,
      Array.from(
        { length: 60 },
        (_, i) => `R1-F${String(i + 1).padStart(3, "0")}`
      )
    );
    fs.writeFileSync(
      f.plan,
      planSource(
        titles.map((title) => `### ${title}\nOriginal and expanded.\n`).join("")
      )
    );
    const second = await f.call();
    assert.equal(second.exit, 0);
    const { summary } = second.output;

    const match =
      /; 60 hot units: (?<g5>.+), \+(?<g6>\d+) more in findings\.json units/u.exec(
        summary
      );

    assert.ok(match, summary);
    const named = defined(match[1]).split(", ");
    assert.ok(
      named.length >= 1 && named.length + Number(match[2]) === 60,
      summary
    );
    assert.ok(Buffer.byteLength(summary) <= SUMMARY_MAX_BYTES, summary);
  } finally {
    f.cleanup();
  }

  // a near-bound base head keeps the count and pointer before the repository suffix
  {
    // oxlint-disable-next-line eslint/no-shadow -- local fixture binding intentionally mirrors shared name
    const f = await fixture();

    try {
      fs.writeFileSync(f.plan, taskPlan([["T1", "Task", "Original."]]));
      f.deps.delegate = oneReviewerDelegate(
        replyOf(["§ T1 — Task", "A defect", "SHOULD"])
      );
      const callResult47 = await f.call();

      assert.equal(callResult47.exit, 0);
      await acceptAll(f, ["R1-F001"]);
      fs.writeFileSync(
        f.plan,
        taskPlan([["T1", "Task", "Original and expanded."]])
      );

      const paths = Array.from(
        { length: 26 },
        (_, i) => `src/generated/${i}/${"x".repeat(80)}.ts`
      );

      f.deps.hook = (point) => {
        if (point === "review:after-pending") {
          const file = path.join(f.directory, "round-2", "pending.json");
          // eslint-disable-next-line typescript/no-unsafe-assignment -- test binds the untyped JSON/fixture surface for assertions; narrowing would not change assertions
          const value = JSON.parse(fs.readFileSync(file, "utf-8"));
          // eslint-disable-next-line typescript/no-unsafe-member-access -- test reads the untyped JSON/fixture surface under assertion; narrowing would not change assertions
          value.repositoryChanges = [{ cwd: ".", paths }];
          fs.writeFileSync(file, JSON.stringify(value));
          throw new Error("interrupt");
        }
      };

      await f.call();
      delete f.deps.hook;
      const second = await f.call();
      assert.equal(second.exit, 0);
      const { summary } = second.output;

      const pointer = summary.indexOf(
        "; 1 hot unit: +1 more in findings.json units"
      );

      assert.ok(
        pointer !== -1 && pointer < summary.indexOf(", repository changes: "),
        summary
      );
    } finally {
      f.cleanup();
    }
  }

  // a round with no hot unit adds no hot-unit text
  {
    // oxlint-disable-next-line eslint/no-shadow -- local fixture binding intentionally mirrors shared name
    const f = await fixture();

    try {
      fs.writeFileSync(
        f.plan,
        taskPlan([
          ["T1", "Task", "Original."],
          ["T2", "Other", "Original."],
        ])
      );
      f.deps.delegate = oneReviewerDelegate(
        replyOf(["§ T1 — Task", "A defect", "SHOULD"])
      );
      const callResult48 = await f.call();

      assert.equal(callResult48.exit, 0);
      await acceptAll(f, ["R1-F001"]);
      f.deps.delegate = oneReviewerDelegate(
        replyOf(["§ T2 — Other", "Other defect", "SHOULD"])
      );
      const second = await f.call();
      assert.equal(second.exit, 0);
      assert.doesNotMatch(second.output.summary, /hot unit/u);
      assert.ok(
        second.output.summary.endsWith(
          "; first 1: R2-F001 SHOULD: Other defect"
        ),
        second.output.summary
      );
    } finally {
      f.cleanup();
    }
  }
});

// SECTION: Reviewed spec snapshot

test("spec snapshot: round directory holds the captured spec text for a plan round and no temporary file", async () => {
  const f = await fixture();

  const callResult49 = await f.call();

  try {
    assert.equal(callResult49.exit, 0);
    const roundDir = path.join(f.directory, "round-1");
    assert.equal(
      fs.readFileSync(path.join(roundDir, "spec.snapshot.md"), "utf-8"),
      fs.readFileSync(f.spec, "utf-8")
    );
    assert.deepEqual(
      fs.readdirSync(roundDir).filter((name) => name.endsWith(".tmp")),
      []
    );
  } finally {
    f.cleanup();
  }
});

test("spec snapshot: a failed snapshot write does not refuse the round", async (t) => {
  const f = await fixture();
  const write = fs.writeFileSync;

  const snapshotWrite = t.mock.method(
    fs,
    "writeFileSync",
    (...args: Parameters<typeof write>) => {
      if (String(args[0]).includes("spec.snapshot.md")) {
        throw new Error("EPERM: simulated snapshot failure");
      }

      write(...args);
    }
  );

  try {
    const result = await f.call();
    assert.equal(result.exit, 0);
    assert.equal(readRound(f, 1).round, 1);
  } finally {
    snapshotWrite.mock.restore();
    f.cleanup();
  }
});

// SECTION: Saved findings from an earlier version

test("stale findings: one old finding among current ones refuses the review", async () => {
  const f = await fixture();

  try {
    const first = await f.call();

    assert.equal(first.exit, 0);
    const file = path.join(f.directory, "round-1", "findings.json");

    const payload = readJson(
      file,
      withFields({ findings: listOf(jsonObject) })
    );

    const [current] = payload.findings;

    fs.writeFileSync(
      file,
      JSON.stringify({
        ...payload,
        findings: [
          current,
          { ...current, id: "R1-F099", proposedFix: undefined },
        ],
      })
    );

    const refused = await f.call();

    assert.equal(refused.output.reason, "stale-findings");
  } finally {
    f.cleanup();
  }
});

test("stale findings: current saved findings and another review's old findings do not refuse", async () => {
  const f = await fixture();

  try {
    const first = await f.call();

    assert.equal(first.exit, 0);
    await f.add("ruling", {
      subject: "review:plan-work.plan:R1-F001",
      ruling: "accepted",
      fix: "proposed",
      rationale: "Fixed",
    });

    // An older review of another artifact holds old findings; it is a different review.
    const other = path.join(
      f.session,
      ".state/reviews/plan-other.plan/round-1"
    );

    fs.mkdirSync(other, { recursive: true });
    fs.writeFileSync(
      path.join(other, "findings.json"),
      JSON.stringify({ findings: [{ id: "R1-F001" }] })
    );

    const next = await f.call();

    assert.equal(next.exit, 0, JSON.stringify(next.output));
    assert.equal(readRound(f, 2).round, 2);
  } finally {
    f.cleanup();
  }
});

// SECTION: Step-back

const planOf = (body: string) => taskPlan([["T1", "Task", body]]);

const DEFECTS = [
  "Retries never stop",
  "Writes get lost",
  "Locks leak",
] as const;

/** Runs rounds 1 to 3 over one unit that every round hits and every fix touches, so round 3 shows a streak of two; round 1 draws a SHOULD so round 2 leaves the MUST recurrence to round 3. */
const churned = async () => {
  const f = await fixture();
  fs.writeFileSync(f.plan, planOf("Original."));

  for (const [index, defect] of DEFECTS.entries()) {
    const round = index + 1;

    f.deps.delegate = oneReviewerDelegate(
      replyOf(["§ T1 — Task", defect, round === 1 ? "SHOULD" : "MUST"])
    );
    // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
    const result = await f.call();
    assert.equal(result.exit, 0, JSON.stringify(result.output));

    if (round < DEFECTS.length) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
      await acceptAll(f, [`R${round}-F001`]);
      fs.writeFileSync(
        f.plan,
        planOf(`Revised ${round} ${"x".repeat(round)}.`)
      );
    }
  }

  return f;
};

const rulingsOf = (f: RoundFixture, round: number) =>
  narrow(
    f.read(round, "rulings.json"),
    listOf(withFields({ key: text, data: jsonObject }))
  );

test("step-back: a unit hot for two rounds saves the marker, names it in the summary and adds the outcome skeleton", async () => {
  const f = await churned();

  try {
    assert.deepEqual(readFindings(f, 3).stepBack, { units: ["T1"] });
    assert.equal(readFindings(f, 2).stepBack, undefined);
    assert.equal(readFindings(f, 1).stepBack, undefined);
    assert.match(f.output().summary, /; step-back due: T1(?:;|$)/u);

    assert.deepEqual(
      rulingsOf(f, 3).map((entry) => entry.key),
      ["ruling:plan-work.plan:3:R3-F001", "step-back:plan-work.plan:3"]
    );
    assert.deepEqual(rulingsOf(f, 3)[1]?.data, {
      subject: "step-back:plan-work.plan:3",
      ruling: "",
      rationale: "",
    });
    assert.equal(rulingsOf(f, 2).length, 1);
  } finally {
    f.cleanup();
  }
});

test("step-back: a round of mostly fix-induced findings is marked from round 2 by share alone", async () => {
  const f = await fixture();

  try {
    // Round 1 draws SHOULD gaps so the MUST-recurrence rule leaves round 2 to the fix-induced share alone.
    const gaps = (
      names: readonly string[],
      severity: string,
      origin?: string
    ) =>
      JSON.stringify({
        status: "FINDINGS",
        findings: parseJson(
          replyOf(...names.map((name) => ["§ Work", name, severity] as const)),
          withFields({ findings: listOf(jsonObject) })
        ).findings.map((finding, index) => ({
          ...finding,
          proposedFix: `Close gap ${names[index]}`,
          origin,
        })),
      });

    f.deps.delegate = oneReviewerDelegate(
      gaps(["Retries never stop", "Writes get lost"], "SHOULD")
    );
    const first = await f.call();
    assert.equal(first.exit, 0);
    await acceptAll(f, ["R1-F001", "R1-F002"]);
    fs.appendFileSync(f.plan, "\n## Fix\nChanged.\n");
    f.deps.delegate = oneReviewerDelegate(
      gaps(["Locks leak", "Handles stay open"], "MUST", "fix-induced")
    );

    const second = await f.call();
    assert.equal(second.exit, 0, JSON.stringify(second.output));
    assert.deepEqual(readFindings(f, 2).stepBack, {
      units: [],
      fixInduced: [2, 2],
    });
    assert.match(second.output.summary, /; step-back due: fix-induced 2 of 2/u);
    assert.deepEqual(
      rulingsOf(f, 2).map((entry) => entry.key),
      [
        "ruling:plan-work.plan:2:R2-F001",
        "ruling:plan-work.plan:2:R2-F002",
        "step-back:plan-work.plan:2",
      ]
    );
  } finally {
    f.cleanup();
  }
});

test("step-back: a marked round refuses its accepted rulings until an outcome is recorded", async () => {
  const f = await churned();

  try {
    await assert.rejects(acceptAll(f, ["R3-F001"]), {
      reason: "invalid-record",
      message: /step-back:plan-work\.plan:3/u,
    });
  } finally {
    f.cleanup();
  }
});

/** Round 1 draws `first` on a unit, the fix is accepted (with `correction` when given), and round 2 draws a MUST on the same unit. */
const recurredMust = async (
  first: "MUST" | "SHOULD",
  correction?: keyof typeof CORRECTIONS
) => {
  const f = await fixture();
  fs.writeFileSync(f.plan, planOf("Original."));
  f.deps.delegate = oneReviewerDelegate(
    replyOf(["§ T1 — Task", DEFECTS[0], first])
  );
  const opening = await f.call();
  assert.equal(opening.exit, 0);

  await (correction
    ? correct(f, "R1-F001", correction)
    : acceptAll(f, ["R1-F001"]));

  fs.writeFileSync(f.plan, planOf("Revised."));
  f.deps.delegate = oneReviewerDelegate(
    replyOf(["§ T1 — Task", DEFECTS[1], "MUST"])
  );

  const second = await f.call();
  assert.equal(second.exit, 0, JSON.stringify(second.output));

  return f;
};

test("step-back: a MUST that recurs after an accepted MUST marks round 2 and gates its accepted rulings", async () => {
  // A MUST corrected down to SHOULD still gates, so only the gating-severity read marks it.
  for (const [first, correction] of [
    ["MUST", undefined],
    ["SHOULD", "must"],
    ["MUST", "should"],
  ] as const) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
    const f = await recurredMust(first, correction);

    try {
      assert.deepEqual(
        readFindings(f, 2).stepBack,
        { units: ["T1"] },
        `${first} ${correction}`
      );
      assert.match(f.output().summary, /; step-back due: T1(?:;|$)/u);
      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
      await assert.rejects(acceptAll(f, ["R2-F001"]), {
        reason: "invalid-record",
        message: /step-back:plan-work\.plan:2/u,
      });
      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
      await f.add("ruling", outcomeRuling("patch", 2));
      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
      await acceptAll(f, ["R2-F001"]);
    } finally {
      f.cleanup();
    }
  }
});

test("step-back: no outcome value changes the next round's admission or roster", async () => {
  for (const ruling of ["patch", "rewrite", "re-author", "user"]) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
    const f = await churned();

    try {
      const roster = targetSlots(readRound(f, 3));
      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
      await f.add("ruling", outcomeRuling(ruling));
      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
      await acceptAll(f, ["R3-F001"]);
      fs.writeFileSync(f.plan, planOf(`Rewritten ${ruling}.`));
      f.deps.delegate = oneReviewerDelegate(
        replyOf(["§ T1 — Task", `Fresh gap ${ruling}`, "SHOULD"])
      );
      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
      const fourth = await f.call();

      assert.equal(
        fourth.exit,
        0,
        `${ruling} ${JSON.stringify(fourth.output)}`
      );
      assert.deepEqual(targetSlots(readRound(f, 4)), roster, ruling);
      assert.match(readRound(f, 4).scope, /^Re-review round 4 \(full\)/u);
    } finally {
      f.cleanup();
    }
  }
});

const hotUnit = (unit: string, hotStreak: number) => ({
  unit,
  hot: true,
  hotStreak,
});

test("hotUnitsNotice formats units, step-back clause and bounds", () => {
  const withCold = [
    { ...hotUnit("T1", 1), delta: 12 },
    { unit: "T2", hot: false, hotStreak: 0 },
  ];

  assert.equal(
    hotUnitsNotice(withCold, 100),
    "; 1 hot unit: T1 ×1 +12 B",
    "no marker"
  );
  assert.equal(
    hotUnitsNotice(withCold, 100, undefined),
    "; 1 hot unit: T1 ×1 +12 B",
    "undefined marker"
  );
  assert.equal(hotUnitsNotice([], 100), "", "no hot unit");

  assert.equal(
    hotUnitsNotice([hotUnit("T1", 2), hotUnit("T2", 1)], 100, {
      units: ["T1"],
      fixInduced: [5, 8],
    }),
    "; 2 hot units: T1 ×2, T2 ×1; step-back due: T1; fix-induced 5 of 8"
  );
  assert.equal(
    hotUnitsNotice([], 100, { units: [], fixInduced: [2, 3] }),
    "; step-back due: fix-induced 2 of 3"
  );

  const units = Array.from(
    { length: 100 },
    (_, i) => `Unit number ${i} of many`
  );

  const notice = hotUnitsNotice(
    units.map((unit) => hotUnit(unit, 2)),
    200,
    { units, fixInduced: [9, 10] }
  );

  assert.ok(Buffer.byteLength(notice) <= SUMMARY_MAX_BYTES - 200, notice);
  assert.match(
    notice,
    /; step-back due: \+100 more in findings\.json stepBack; fix-induced 9 of 10$/u
  );
  assert.match(notice, /^; 100 hot units: Unit number 0 of many ×2, /u);

  assert.match(
    hotUnitsNotice([hotUnit("T1", 2)], SUMMARY_MAX_BYTES - 70, {
      units: ["T1"],
      fixInduced: [9, 10],
    }),
    /; step-back due: \+1 more in findings\.json stepBack; fix-induced 9 of 10$/u
  );
});

// SECTION: Dead-CLI breaker

// The quota store checks the manifest's repository root against the canonical root.
const canonicalQuotaRoot = (f: RoundFixture) => {
  patchManifest(f.session, {
    repositoryRoot: canonicalRepositoryRoot(f.root),
  });
};

// claude returns no output on every alias; every other provider reports one defect per step.
const deadClaude = (
  f: RoundFixture,
  step: () => number,
  providers = ["claude", "agy", "copilot"]
) => {
  canonicalQuotaRoot(f);
  roomy(f, providers);
  script(f, (platform) =>
    platform === "claude" ? "" : report("§ Work", `Defect ${step()}`, "SHOULD")
  );
};

// One review round: run it and report which providers launched.
const deadRound = async (f: RoundFixture, pins?: string): Promise<string[]> => {
  f.launches.length = 0;
  f.lines.length = 0;

  const exit = await main(
    [
      "review",
      "run",
      f.plan,
      "--kind",
      "plan",
      "--level",
      "medium",
      "--session",
      f.session,
      "--host",
      "opencode",
      ...(pins === undefined ? [] : ["--pins", pins]),
    ],
    f.deps
  );

  assert.equal(exit, 0, JSON.stringify(f.output()));

  return f.launches.map((launch) => launch.platform);
};

// Accepting the round's finding and editing the plan makes the next round a full re-review of every target.
const settleRound = async (f: RoundFixture, step: number) => {
  await f.add("ruling", {
    subject: `review:plan-work.plan:R${step}-F001`,
    ruling: "accepted",
    fix: "proposed",
    rationale: "Fixed",
  });
  fs.appendFileSync(f.plan, `\n## Fix ${step}\nChanged.\n`);
};

const count = (platforms: readonly string[], platform: string) =>
  platforms.filter((name) => name === platform).length;

// The round-level breaker keeps one verdict row per voice call under each physical slot's key.
const deadCliDocs = (f: RoundFixture) =>
  readDb(f.session, (db) => listDocs(db, "dead_cli", ".state/quota/dead-cli/"));

const deadCliVerdicts = (f: RoundFixture) => deadCliDocs(f).length;

test("dead-CLI breaker routes round 3 to the reserve", async () => {
  const f = await fixture();
  let step = 0;
  deadClaude(f, () => step);

  try {
    const claudeLaunches: number[] = [];
    const reserveLaunches: number[] = [];

    for (step = 1; step <= 3; step += 1) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
      const providers = await deadRound(f);
      claudeLaunches.push(count(providers, "claude"));
      reserveLaunches.push(count(providers, "copilot"));
      // The routed round launches no claude, so only the summary shows why the reserve answers.
      assert.match(
        f.output().summary,
        step < 3
          ? /; fallback claude\[0\]: \S+ took over from \S+ \(/u
          : /; fallback claude\[0\]: \S+ took over from \S+ \(dead-cli-breaker\)/u
      );

      if (step < 3) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
        await settleRound(f, step);
      }
    }

    assert.deepEqual(claudeLaunches, [1, 1, 0]);
    assert.deepEqual(reserveLaunches, [1, 1, 1]);
    // Only the two full-cascade rounds write verdicts; the routed round writes none.
    assert.equal(deadCliVerdicts(f), 2);
  } finally {
    f.cleanup();
  }
});

test("a host reserve reports the failed CLI model while it is pending and after it answers", async () => {
  const f = await fixture();
  deadClaude(f, () => 1, ["claude", "agy", "codex"]);

  const call = async () => {
    f.lines.length = 0;

    const exit = await main(
      [
        "review",
        "run",
        f.plan,
        "--kind",
        "plan",
        "--level",
        "medium",
        "--session",
        f.session,
        "--host",
        "codex",
      ],
      f.deps
    );

    const output = f.output();

    return {
      exit,
      output,
      value: readJson(
        defined(output.path),
        withFields({
          pending: optional(listOf(withFields({ replyPath: text }))),
          fallbacks: listOf(withFields({ slot: text, by: jsonObject })),
        })
      ),
    };
  };

  const note = /; fallback claude\[0\]: fake took over from fake \(/u;

  const taken = [
    { slot: "claude[0]", by: { platform: "codex", model: "fake" } },
  ];

  const reported = ({ value }: Awaited<ReturnType<typeof call>>) =>
    value.fallbacks.map(({ slot, by }) => ({ slot, by }));

  try {
    const launched = await call();
    assert.equal(launched.output.reason, "native-pending");
    assert.match(launched.output.summary, note);
    assert.deepEqual(reported(launched), taken);

    fs.writeFileSync(
      defined(launched.value.pending?.[0]).replyPath,
      report("§ Work", "Reserve defect", "SHOULD")
    );
    const settled = await call();
    assert.equal(settled.exit, 0, JSON.stringify(settled.output));
    assert.match(settled.output.summary, note);
    assert.deepEqual(reported(settled), taken);
  } finally {
    f.cleanup();
  }
});

test("dead-CLI breaker is bypassed in round 3 by pins naming the target", async () => {
  const f = await fixture();
  let step = 0;
  deadClaude(f, () => step);

  try {
    for (step = 1; step <= 2; step += 1) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
      await deadRound(f);
      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
      await settleRound(f, step);
    }

    assert.equal(count(await deadRound(f, "(claude, agy)"), "claude"), 1);
  } finally {
    f.cleanup();
  }
});

test("dead-CLI breaker holds in a later review", async () => {
  const f = await fixture();
  let step = 0;
  deadClaude(f, () => step);

  try {
    for (step = 1; step <= 3; step += 1) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
      await deadRound(f);

      if (step < 3) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
        await settleRound(f, step);
      }
    }

    assert.equal(deadCliVerdicts(f), 2);

    const design = f.artifact(
      "strategy.design.md",
      designSource("A boundary.", "Strategy")
    );

    f.artifact("strategy.design.context.md", CONTEXT_MAP);
    f.launches.length = 0;
    const second = await f.call("design", design);

    assert.equal(second.exit, 0, JSON.stringify(second.output));
    assert.deepEqual(f.launches.map((launch) => launch.platform).toSorted(), [
      "agy",
      "copilot",
    ]);
  } finally {
    f.cleanup();
  }
});

test("dead-CLI breaker ignores a same-round supersede", async () => {
  const f = await fixture();
  let step = 0;
  deadClaude(f, () => step, ["claude", "copilot"]);

  try {
    // The host runs codex natively, so claude's reserve is a native slot that keeps each round open.
    fs.writeFileSync(
      path.join(f.deps.skillRoot, "config.jsonc"),
      JSON.stringify({
        reasoning: {
          claude: { targets: [{ low: { model: "fake" } }] },
          codex: {
            nativeSubagentsOnly: true,
            targets: [{ low: { model: "native", effort: "high" } }],
          },
          copilot: { targets: [{ low: { model: "fake" } }] },
        },
        phases: {
          "plan-review": {
            targets: { low: 0, medium: 2 },
            rounds: { low: 0, medium: 6 },
          },
          "code-review": { targets: { low: 2 }, rounds: { low: 6 } },
        },
      })
    );
    // oxlint-disable-next-line anti-slop/require-safety-comment-for-type-assertion -- test fixture establishes this shape before the assertion
    f.deps.orchestrator = {
      platform: "codex",
      model: "native",
    } as typeof f.deps.orchestrator;

    const claudeLaunches: number[] = [];

    const pendingCall = async () => {
      f.launches.length = 0;
      const result = await f.call();
      claudeLaunches.push(
        count(
          f.launches.map((l) => l.platform),
          "claude"
        )
      );

      return result;
    };

    for (step = 1; step <= 2; step += 1) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
      const first = await pendingCall();
      assert.equal(first.output.reason, "native-pending");

      // The artifact change supersedes the open round as generation 2 under the same round number.
      fs.appendFileSync(
        f.plan,
        `
## Revision ${step}
After.
`
      );
      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
      const second = await pendingCall();
      assert.equal(second.output.reason, "native-pending");

      for (const slot of narrow(
        second.value,
        withFields({ pending: listOf(withFields({ replyPath: text })) })
      ).pending) {
        fs.writeFileSync(slot.replyPath, report("§ Work", `Defect ${step}`));
      }

      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
      const third = await pendingCall();
      assert.equal(third.exit, 0);
      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
      await settleRound(f, step);
    }

    const last = await pendingCall();

    assert.equal(last.output.reason, "native-pending");
    assert.deepEqual(
      f.launches.map((launch) => launch.platform),
      ["copilot"]
    );
    // Rounds 1 and 2 ran claude in both generations; round 3 is the first to skip it.
    assert.deepEqual(claudeLaunches, [1, 1, 0, 1, 1, 0, 0]);
  } finally {
    f.cleanup();
  }
});

// SECTION: Dead-CLI breaker on timed-out slots

const SLOW_CLI_MS = 31 * 60 * 1000;

// claude runs the models `a` then `b`; `claudeReply` scripts each claude attempt, every other provider reports one defect per step.
const timedOutClaude = (
  f: RoundFixture,
  step: () => number,
  claudeReply: (model: string | null) => RunOutcome
) => {
  canonicalQuotaRoot(f);

  fs.writeFileSync(
    path.join(f.deps.skillRoot, "config.jsonc"),
    JSON.stringify({
      reasoning: {
        claude: { targets: [{ low: { model: ["a", "b"] } }] },
        agy: { targets: [{ low: { model: "fake" } }] },
        copilot: { targets: [{ low: { model: "fake" } }] },
      },
      phases: {
        "plan-review": {
          targets: { low: 0, medium: 2 },
          rounds: { low: 0, medium: 6 },
        },
        "code-review": { targets: { low: 2 }, rounds: { low: 6 } },
      },
    })
  );

  // eslint-disable-next-line typescript/promise-function-async -- mock returns a Promise; async would require a no-op await
  f.deps.delegate = (platform, request, mode) => {
    f.launches.push({ platform, request, mode });

    return Promise.resolve({
      outcome:
        platform === "claude"
          ? claudeReply(request.model)
          : {
              status: "ok",
              text: report("§ Work", `Defect ${step()}`, "SHOULD"),
              sessionId: null,
            },
      invocations: [],
    });
  };
};

const slowCli = (cls: FailureClass): RunOutcome => ({
  status: "fail",
  cls,
  detail: `claude ${cls}`,
});

// Verdicts of the breaker store as `<kind>:<round>:<class or reason>`, per slot in write order.
const deadCliRows = (f: RoundFixture) =>
  deadCliDocs(f)
    .map(({ body }) =>
      narrow(
        body,
        withFields({
          seq: numeric,
          kind: text,
          round: optional(numeric),
          cls: optional(text),
          reason: optional(text),
        })
      )
    )
    .toSorted((a, b) => a.seq - b.seq)
    .map((row) => `${row.kind}:${row.round}:${row.cls ?? row.reason}`);

test("timed-out cascade trips the breaker after two rounds", async () => {
  const f = await fixture();
  let step = 0;

  timedOutClaude(
    f,
    () => step,
    () => slowCli("timeout")
  );

  try {
    const claudeLaunches: number[] = [];
    const reserveLaunches: number[] = [];

    for (step = 1; step <= 3; step += 1) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
      const providers = await deadRound(f);
      claudeLaunches.push(count(providers, "claude"));
      reserveLaunches.push(count(providers, "copilot"));

      if (step < 3) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
        await settleRound(f, step);
      }
    }

    // Each full cascade tries both models; the tripped round skips claude and the reserve answers all three.
    assert.deepEqual(claudeLaunches, [2, 2, 0]);
    assert.deepEqual(reserveLaunches, [1, 1, 1]);
    assert.deepEqual(deadCliRows(f), [
      "round-failure:1:timeout",
      "round-failure:2:timeout",
    ]);
  } finally {
    f.cleanup();
  }
});

test("timed-out deadline exit records a round failure", async () => {
  const f = await fixture();
  let now = 0;
  f.deps.clock = () => now;

  // The first claude attempt outlasts the voice deadline, so the cascade ends at the loop top before model `b`.
  timedOutClaude(
    f,
    () => 1,
    () => {
      now += SLOW_CLI_MS;

      return slowCli("timeout");
    }
  );

  try {
    const providers = await deadRound(f);

    assert.equal(count(providers, "claude"), 1);
    assert.deepEqual(deadCliRows(f), ["round-failure:1:timeout"]);
  } finally {
    f.cleanup();
  }
});

test("timed-out cascade with another failure class resets the breaker", async () => {
  const f = await fixture();
  let step = 0;

  // Round 1 times out on both models; round 2 times out on `a` and ends on a capacity failure on `b`.
  timedOutClaude(
    f,
    () => step,
    (model) => slowCli(step === 2 && model === "b" ? "capacity" : "timeout")
  );

  try {
    for (step = 1; step <= 3; step += 1) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
      const providers = await deadRound(f);

      assert.equal(count(providers, "claude"), 2, `round ${step}`);

      if (step < 3) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
        await settleRound(f, step);
      }
    }

    assert.deepEqual(deadCliRows(f), [
      "round-failure:1:timeout",
      "round-reset:2:settled",
      "round-failure:3:timeout",
    ]);
  } finally {
    f.cleanup();
  }
});

// SECTION: Lint gate on new and superseded rounds

test("review run refuses lint errors on a new plan or design round before any snapshot or launch", async () => {
  const f = await fixture();

  try {
    fs.writeFileSync(f.plan, "# Work\n## Work\nNo task map.\n");

    const plan = await f.call("plan", f.plan);
    assert.equal(plan.exit, 4);
    assert.equal(plan.output.reason, "lint-errors");
    assert.match(plan.output.summary, /task-map/u);
    assert.equal(f.launches.length, 0);
    // NOTE: the empty round directory predates the gate; snapshots and the round record must be absent.
    assert.deepEqual(treeSnapshot(f.directory), { "round-1": "" });

    const design = f.artifact(
      "strategy.design.md",
      "# Strategy\n## Boundaries\nA boundary.\n"
    );

    const designRefused = await f.call("design", design);
    assert.equal(designRefused.exit, 4);
    assert.equal(designRefused.output.reason, "lint-errors");
    assert.match(designRefused.output.summary, /missing-section/u);
    assert.equal(f.launches.length, 0);

    assert.deepEqual(
      treeSnapshot(
        path.join(f.session, ".state/reviews/design-strategy.design")
      ),
      { "round-1": "" }
    );

    fs.writeFileSync(f.plan, planSource());
    const clean = await f.call("plan", f.plan);
    assert.equal(clean.exit, 0, JSON.stringify(clean.output));
  } finally {
    f.cleanup();
  }
});

test("review run refuses lint errors on a superseded plan round and keeps the round generation", async () => {
  const f = await fixture();

  try {
    // oxlint-disable-next-line eslint/no-shadow -- local fixture binding intentionally mirrors shared name
    f.deps.delegate = async (platform, request, mode) => {
      await Promise.resolve();
      f.launches.push({ platform, request, mode });
      fs.writeFileSync(f.plan, "# Work\n## Work\nNo task map.\n");

      return {
        outcome: { status: "ok", text: CLEAN, sessionId: null },
        invocations: [],
      };
    };

    const superseded = await f.call("plan", f.plan);
    assert.equal(superseded.exit, 4);
    assert.equal(superseded.output.reason, "lint-errors");
    assert.match(superseded.output.summary, /task-map/u);

    assert.equal(
      narrow(f.read(1, "round.json"), withFields({ generation: numeric }))
        .generation,
      1
    );
  } finally {
    f.cleanup();
  }
});

// SECTION: Dead-slot coverage

// A code-integration review of three reviewers with no reserve: the `silent` providers (default `agy`) return no output, so its breaker opens once two rounds failed it.
const deadCoverage = async (
  rounds: number,
  silent = ["agy"],
  providers = ["claude", "agy", "codex"]
) => {
  const f = await fixture();

  fs.writeFileSync(
    path.join(f.deps.skillRoot, "config.jsonc"),
    JSON.stringify({
      reasoning: Object.fromEntries(
        providers.map((provider) => [
          provider,
          { targets: [{ low: { model: "fake" } }] },
        ])
      ),
      phases: {
        "plan-review": {
          targets: { low: 0, medium: 2 },
          rounds: { low: 0, medium: 6 },
        },
        "code-review": { targets: { low: 3 }, rounds: { low: rounds } },
      },
    })
  );

  const checkout = ".state/worktrees/integration";
  fs.mkdirSync(path.join(f.session, checkout), { recursive: true });

  await appendRecords(
    f.session,
    {
      kind: "integrate",
      by: "tool",
      key: "integrate:opened",
      data: {
        phase: "opened",
        path: checkout,
        branch: "dispatch/test/integration",
        base: "a".repeat(40),
        dest: { path: f.root, branch: "main" },
      },
    },
    f.deps
  );

  await appendRecords(
    f.session,
    {
      kind: "integrate",
      by: "tool",
      key: "integrate:done:T1",
      data: { phase: "done", task: "T1", commit: "b".repeat(40) },
    },
    f.deps
  );

  let head = "head-0";

  // eslint-disable-next-line typescript/promise-function-async -- mock returns a Promise; async would require a no-op await
  f.deps.run = (argv) =>
    Promise.resolve({
      exit: 0,
      stdout: (() => {
        if (argv[1] === "rev-parse") {
          return head;
        }

        return argv[1] === "diff" ? "src/a.ts\0" : "";
      })(),
      stderr: "",
    });

  const replies = new Map<string, string>(
    silent.map((provider) => [provider, ""])
  );

  script(f, (platform) => replies.get(platform) ?? CLEAN);

  canonicalQuotaRoot(f);
  const review = "code-integration";
  let round = 0;

  return {
    f,
    replies,
    // One review round on a new head; reports which providers launched.
    run: async () => {
      round += 1;
      head = `head-${round}`;
      f.launches.length = 0;
      const result = await f.call("code", "integration", "low");

      return {
        result,
        platforms: f.launches.map((launch) => launch.platform).toSorted(),
      };
    },
    accept: async (id: string) =>
      await f.add("ruling", {
        subject: `review:${review}:${id}`,
        ruling: "accepted",
        fix: "proposed",
        rationale: "Fixed",
      }),
    round: (number: number) =>
      narrow(
        readJson(
          path.join(
            f.session,
            ".state/reviews",
            review,
            `round-${number}`,
            "round.json"
          ),
          jsonObject
        ),
        roundCheck
      ),
  };
};

type DeadCoverage = Awaited<ReturnType<typeof deadCoverage>>;

// Rounds 1 and 2 fail `agy` as the whole-target runs that make it a rerun, and round 2 reports `severity` for the accepted fix; round 3 follows that fix.
const reachDeadContinuation = async (d: DeadCoverage, severity: string) => {
  d.replies.set(
    "claude",
    report("src/a.ts:L3", "Retries never stop", "SHOULD")
  );
  const first = await d.run();

  assert.equal(first.result.exit, 0);
  await d.accept("R1-F001");
  d.replies.set("claude", report("src/a.ts:L9", "Name is vague", severity));

  const second = await d.run();

  assert.equal(second.result.exit, 0, JSON.stringify(second.result.output));
  await d.accept("R2-F001");
  d.replies.delete("claude");
};

const deadSlot = (d: DeadCoverage) =>
  defined(
    d.round(1).roster.find((slot) => slot.platform === "agy"),
    "dead slot"
  ).slot;

test("coverage: a continuation whose only open slot is dead runs the narrowed live target and names the skipped slot", async () => {
  const d = await deadCoverage(6);

  try {
    await reachDeadContinuation(d, "CONSIDER");
    const third = await d.run();
    assert.equal(third.result.exit, 0, JSON.stringify(third.result.output));
    assert.deepEqual(third.platforms, ["claude"]);
    assert.match(d.round(3).scope, /^Re-review round 3 \(narrowed\)/u);
    assert.equal(d.round(3).coverage, undefined);
    assert.ok(
      third.result.output.summary.includes(
        `${deadSlot(d)} skipped (dead-cli-breaker)`
      ),
      third.result.output.summary
    );

    // A skipped slot stays open, so the decision that delivery reads is unchanged.
    assert.ok(
      third.result.output.summary.includes(
        `coverage majority, open: ${deadSlot(d)}`
      ),
      third.result.output.summary
    );
  } finally {
    d.f.cleanup();
  }
});

test("coverage: a dead slot first in the previous roster is not the narrowed target", async () => {
  const d = await deadCoverage(6, ["agy"], ["agy", "claude", "codex"]);

  try {
    await reachDeadContinuation(d, "CONSIDER");
    assert.equal(
      d.round(2).roster.find((slot) => !slot.reserve)?.platform,
      "agy"
    );
    const third = await d.run();
    assert.equal(third.result.exit, 0, JSON.stringify(third.result.output));
    assert.deepEqual(third.platforms, ["claude"]);
    assert.match(d.round(3).scope, /^Re-review round 3 \(narrowed\)/u);
  } finally {
    d.f.cleanup();
  }
});

test("coverage: a decisive finding keeps the full roster while the dead slot is skipped from coverage", async () => {
  const d = await deadCoverage(6);

  try {
    await reachDeadContinuation(d, "SHOULD");
    const third = await d.run();
    assert.equal(third.result.exit, 0, JSON.stringify(third.result.output));
    assert.deepEqual(third.platforms, ["claude", "codex"]);
    assert.deepEqual(
      d.round(3).roster.map((slot) => slot.platform),
      ["claude", "agy", "codex"]
    );
    assert.match(d.round(3).scope, /^Re-review round 3 \(full\)/u);
    assert.equal(d.round(3).coverage, undefined);
    assert.ok(
      third.result.output.summary.includes(
        `${deadSlot(d)} skipped (dead-cli-breaker)`
      ),
      third.result.output.summary
    );
  } finally {
    d.f.cleanup();
  }
});

test("coverage: past the cap a dead slot admits no free or granted coverage round", async () => {
  const d = await deadCoverage(2);

  try {
    const first = await d.run();
    assert.equal(first.result.exit, 0);

    const second = await d.run();
    assert.equal(second.result.exit, 0, JSON.stringify(second.result.output));
    assert.deepEqual(second.platforms, ["agy"]);

    const stopped = await d.run();
    assert.equal(stopped.result.output.reason, "round-cap");

    await appendRecords(
      d.f.session,
      {
        kind: "escalation",
        by: "user",
        quote: "one more try",
        key: "coverage:code-integration:1",
        data: {
          id: "coverage:code-integration:1",
          state: "resolved",
          summary: "grant: platform restored",
        },
      },
      d.f.deps
    );

    const granted = await d.run();
    assert.equal(granted.result.output.reason, "round-cap");
    assert.deepEqual(granted.platforms, []);
  } finally {
    d.f.cleanup();
  }
});

test("coverage: when every open slot is dead and the decision is user, past the cap the round asks for the user's accept", async () => {
  // Only claude completes, so two dead slots leave no coverage majority.
  const d = await deadCoverage(2, ["agy", "codex"]);

  try {
    const first = await d.run();
    assert.equal(first.result.exit, 0, JSON.stringify(first.result.output));

    const second = await d.run();
    assert.equal(second.result.exit, 0, JSON.stringify(second.result.output));
    assert.deepEqual(second.platforms, ["agy", "codex"]);

    const stopped = await d.run();
    assert.equal(stopped.result.output.reason, "coverage-decision");
    assert.match(stopped.result.output.summary, /accept/u);
    assert.deepEqual(stopped.platforms, []);
  } finally {
    d.f.cleanup();
  }
});

// SECTION: Rulings file

test("review run writes no rulings file and advertises none for a clean round", async () => {
  const clean = await fixture();

  try {
    script(clean, () => CLEAN);
    const result = await clean.call();
    assert.equal(result.exit, 0, JSON.stringify(result.output));

    assert.equal(
      fs.existsSync(path.join(clean.directory, "round-1", "rulings.json")),
      false
    );
    assert.equal(
      fs.existsSync(path.join(clean.directory, "round-1", "findings.md")),
      true
    );
    assert.doesNotMatch(result.output.summary, /rulings/u);
    assert.equal(
      Object.hasOwn(narrow(result.value, jsonObject), "rulingsFile"),
      false
    );
  } finally {
    clean.cleanup();
  }
});

// SECTION: completed rounds of one review

const seedStoredRound = (
  f: RoundFixture,
  review: string,
  round: number,
  { generation = 1, confirmationOnly = false, done = true } = {}
) => {
  const dir = path.join(
    f.session,
    ".state",
    "reviews",
    review,
    `round-${round}`
  );

  fs.mkdirSync(path.join(dir, `gen-${generation}`, "slots"), {
    recursive: true,
  });
  fs.writeFileSync(
    path.join(dir, "round.json"),
    JSON.stringify({
      round,
      generation,
      startSeq: 0,
      target: { base: "a".repeat(40), head: String(round).repeat(40) },
      ...(confirmationOnly && { confirmationOnly: true }),
    })
  );
  fs.writeFileSync(
    path.join(dir, `gen-${generation}`, "slots", "reviewer.json"),
    JSON.stringify({ slot: "reviewer", state: done ? "done" : "failed" })
  );
  fs.writeFileSync(
    path.join(dir, "findings.json"),
    JSON.stringify({ review, round, failed: [], findings: [] })
  );
};

test("completed rounds read the named review and carry each round's generation", async () => {
  const f = await fixture();

  try {
    seedStoredRound(f, "code-integration", 1);
    seedStoredRound(f, "code-worktree-abc", 1, { generation: 2 });

    const integration = completedReviewRounds(f.session);

    const other = completedReviewRounds(f.session, {
      review: "code-worktree-abc",
    });

    assert.deepEqual(
      integration.map(({ round, generation }) => ({ round, generation })),
      [{ round: 1, generation: 1 }]
    );
    assert.deepEqual(
      other.map(({ round, generation, head }) => ({ round, generation, head })),
      [{ round: 1, generation: 2, head: "1".repeat(40) }]
    );
  } finally {
    f.cleanup();
  }
});

test("the reviewed round is the last done round that is not confirmation-only", async () => {
  const f = await fixture();

  try {
    assert.equal(reviewedRound([]), undefined);

    seedStoredRound(f, "code-integration", 1);
    seedStoredRound(f, "code-integration", 2, { done: false });
    seedStoredRound(f, "code-integration", 3, { confirmationOnly: true });

    const rounds = completedReviewRounds(f.session);

    assert.equal(rounds.length, 3);
    assert.equal(reviewedRound(rounds)?.round, 1);

    seedStoredRound(f, "code-integration", 4, { generation: 2 });

    const latest = defined(reviewedRound(completedReviewRounds(f.session)));

    assert.deepEqual([latest.round, latest.generation], [4, 2]);
  } finally {
    f.cleanup();
  }
});

// SECTION: Summary bound and stored narrowing

test("round summary keeps the whole review ID until the byte cap leaves no room, then clips it to 40 bytes", async () => {
  for (const [length, whole] of [
    [400, true],
    [1200, false],
  ] as const) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
    const f = await fixture();

    try {
      roomy(f);
      const target = `main..${"f".repeat(length)}`;

      // eslint-disable-next-line typescript/promise-function-async -- mock returns a Promise; async would require a no-op await
      f.deps.run = (argv) => {
        if (argv[1] === "rev-parse") {
          return Promise.resolve({
            exit: 0,
            stdout: argv.at(-1) === "main^{commit}" ? "main-id" : "head-id",
            stderr: "",
          });
        }

        return Promise.resolve({
          exit: 0,
          stdout: argv[1] === "diff" ? "src/a.ts\0" : "",
          stderr: "",
        });
      };

      script(f, () => CLEAN);
      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
      const result = await f.call("code", target, "low");
      assert.equal(result.exit, 0, JSON.stringify(result.output));
      const { review } = narrow(result.value, withFields({ review: text }));
      const { summary } = result.output;

      assert.ok(bytes(summary) <= 2048);
      assert.equal(
        summary.includes(`review ${review} round`),
        whole,
        String(length)
      );

      if (whole) {
        // Between the old 1,021 B threshold and the byte cap the ID stays whole.
        assert.ok(bytes(summary) > 1021, String(bytes(summary)));
      }
    } finally {
      f.cleanup();
    }
  }
});

// SECTION: Native-only prompt and stored round of an earlier version

const nativeOnlyHost = (f: RoundFixture) => {
  fs.writeFileSync(
    path.join(f.deps.skillRoot, "config.jsonc"),
    JSON.stringify({
      reasoning: {
        codex: {
          nativeSubagentsOnly: true,
          targets: [{ low: { model: "native", effort: "high" } }],
        },
      },
      phases: {
        "plan-review": {
          targets: { low: 0, medium: 1 },
          rounds: { low: 0, medium: 2 },
        },
      },
    })
  );
  // oxlint-disable-next-line anti-slop/require-safety-comment-for-type-assertion -- test fixture establishes this shape before the assertion
  f.deps.orchestrator = {
    platform: "codex",
    model: "native",
  } as typeof f.deps.orchestrator;
};

const nativeSlot = (result: { value: unknown }) =>
  defined(
    narrow(
      result.value,
      withFields({
        pending: listOf(withFields({ promptPath: text, replyPath: text })),
      })
    ).pending[0]
  );

test("a native-only review prompt holds the safety scope, one reply-file exception and the read-only sentence, and forbids no write the exception allows", async () => {
  const f = await fixture();

  try {
    nativeOnlyHost(f);
    const pending = await f.call();
    assert.equal(pending.output.reason, "native-pending");
    const slot = nativeSlot(pending);
    const prompt = fs.readFileSync(slot.promptPath, "utf-8");
    const exception = prompt.indexOf("[REPLY FILE EXCEPTION]");

    assert.ok(prompt.startsWith(GUARDRAIL_HEADER));
    assert.match(prompt, /\[SESSION ARTIFACTS\]/u);
    assert.equal(prompt.split("[REPLY FILE EXCEPTION]").length, 2);
    assert.ok(prompt.includes(`\`${slot.replyPath}\``));
    assert.equal(prompt.split(READ_ONLY).length, 2);
    assert.ok(prompt.indexOf(READ_ONLY) < exception);
    assert.doesNotMatch(prompt, /Edit no files|Do not edit|write the ledger/iu);
  } finally {
    f.cleanup();
  }
});

test("a round file of an earlier version, with a turn target and no narrowed field, reads and resumes", async () => {
  const f = await fixture();

  try {
    nativeOnlyHost(f);
    const pending = await f.call();
    assert.equal(pending.output.reason, "native-pending");
    const slot = nativeSlot(pending);
    const file = path.join(f.directory, "round-1", "round.json");
    const stored = readJson(file, jsonObject);
    assert.equal("narrowed" in stored, false);
    fs.writeFileSync(file, JSON.stringify({ ...stored, turnTarget: 8 }));
    fs.writeFileSync(slot.replyPath, CLEAN);

    const settled = await f.call();

    assert.equal(settled.exit, 0, JSON.stringify(settled.output));
    assert.equal(readRound(f, 1).round, 1);
  } finally {
    f.cleanup();
  }
});

test("a review round passes its wrap-up policy to the voices and saves their records in findings.json", async () => {
  const f = await fixture();

  try {
    script(f, () => CLEAN);
    const reply = f.deps.delegate;

    // eslint-disable-next-line typescript/promise-function-async -- forwards the scripted Promise
    f.deps.delegate = (platform, request, mode) => {
      request.softWrapUp?.onOutcome({ state: "triggered" });

      return reply(platform, request, mode);
    };

    const result = await f.call();
    assert.equal(result.exit, 0);

    assert.ok(f.launches.every(({ request }) => request.softWrapUp));

    const { wrapUps } = narrow(
      f.read(1, "findings.json"),
      withFields({
        wrapUps: dictionaryOf(
          listOf(withFields({ state: literal("triggered") }))
        ),
      })
    );

    assert.deepEqual(
      Object.keys(wrapUps).toSorted(),
      targetSlots(readRound(f, 1)).toSorted()
    );
    assert.ok(Object.values(wrapUps).every((records) => records.length === 1));
  } finally {
    f.cleanup();
  }
});

const lintValue = (result: { output: { path?: string | null } }) =>
  readJson(
    defined(result.output.path),
    withFields({ lintWarnings: optional(listOf(text)) })
  );

test("review run returns every lint warning with the round that it starts or supersedes, native-pending included", async () => {
  for (const native of [false, true]) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
    const f = await fixture();

    try {
      if (native) {
        f.config(true);
        f.deps.liveness = {};
        // oxlint-disable-next-line anti-slop/require-safety-comment-for-type-assertion -- test fixture establishes this shape before the assertion
        f.deps.orchestrator = {
          platform: "codex",
          model: "native",
        } as typeof f.deps.orchestrator;
      }

      fs.writeFileSync(f.plan, cleanPlanSource());
      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
      const clean = await f.call("plan", f.plan);

      assert.equal(lintValue(clean).lintWarnings, undefined);

      fs.writeFileSync(f.plan, warnedPlanSource());
      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
      const moved = await f.call("plan", f.plan);
      const lines = defined(lintValue(moved).lintWarnings);

      assert.equal(moved.exit, native ? 4 : 0, moved.output.summary);
      assert.equal(lines.length, 2);

      for (const code of ["missing-seams", "missing-section"]) {
        assert.ok(lines.some((line) => line.includes(` ${code}: `)));
        assert.ok(moved.output.summary.includes(code), code);
      }
    } finally {
      f.cleanup();
    }
  }
});
