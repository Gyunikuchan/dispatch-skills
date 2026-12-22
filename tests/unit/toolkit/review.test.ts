import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { mock, test } from "node:test";

import { readManifest } from "../../../skills/dispatch/scripts/lib/session.ts";
import { artifactHash } from "../../../skills/dispatch/scripts/toolkit/artifacts.ts";
import { appendCleanupCheckpoint } from "../../../skills/dispatch/scripts/toolkit/cleanup-checkpoint.ts";
import { main } from "../../../skills/dispatch/scripts/toolkit/cli.ts";
import { atomic } from "../../../skills/dispatch/scripts/toolkit/fanout/state.ts";
import {
  appendRecords,
  foldLedger,
} from "../../../skills/dispatch/scripts/toolkit/ledger.ts";
import { SUMMARY_MAX_BYTES } from "../../../skills/dispatch/scripts/toolkit/output.ts";
import {
  both,
  defined,
  dictionaryOf,
  flag,
  jsonObject,
  jsonValue,
  listOf,
  narrow,
  numeric,
  optional,
  readJson,
  text,
  withFields,
} from "../../helpers/guards.ts";
import type { JsonObject, JsonValue } from "../../helpers/guards.ts";
import {
  CLEAN,
  designSource,
  dropProposedFix,
  fixture,
  planSource,
  report,
  taskPlan,
  treeSnapshot,
} from "../../helpers/review-fixture.ts";

const blockedReport = (reason: string) =>
  JSON.stringify({ status: "BLOCKED", reason });

// eslint-disable-next-line typescript/promise-function-async -- mock returns a Promise; async would require a no-op await
const reply = (replyText: string) =>
  Promise.resolve({
    outcome: {
      status: "ok" as const,
      text: replyText,
      sessionId: null,
    },
    invocations: [],
  });

const configure = (
  f: Awaited<ReturnType<typeof fixture>>,
  config: JsonObject,
  rounds = 2
) => {
  fs.writeFileSync(
    path.join(f.deps.skillRoot, "config.jsonc"),
    JSON.stringify({
      ...config,
      phases: {
        "plan-review": {
          targets: { low: 0, medium: 2 },
          rounds: { low: 0, medium: rounds },
        },
        "code-review": { targets: { low: 2 }, rounds: { low: 2 } },
      },
    })
  );
};

const failFirstRoundRenames = (dir: string) => {
  const rename = fs.renameSync;

  const hostOsDescriptor = defined(
    Object.getOwnPropertyDescriptor(process, "platform")
  );

  const attempts = new Map<string, number>();
  Object.defineProperty(process, "platform", { value: "win32" });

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
      Object.defineProperty(process, "platform", hostOsDescriptor);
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

test("review rename retry: fan-out atomic write persists its value", async () => {
  const f = await fixture();
  const dir = path.join(f.directory, "round-1");
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, "fanout.json");
  const locks = failFirstRoundRenames(dir);

  try {
    atomic(file, { cliWaveDone: true });
    assert.deepEqual(f.read(1, "fanout.json"), { cliWaveDone: true });
    assert.equal(locks.attempts.get(file), 2);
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

          assert.equal(callResult.exit, 0, JSON.stringify(f.output()));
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
          // oxlint-disable-next-line anti-slop/require-safety-comment-for-type-assertion -- test fixture establishes this shape before the assertion
          f.deps.orchestrator = {
            platform: "codex",
            model: "native",
          } as typeof f.deps.orchestrator;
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
          // oxlint-disable-next-line anti-slop/require-safety-comment-for-type-assertion -- test fixture establishes this shape before the assertion
          f.deps.orchestrator = {
            platform: "claude",
            model: null,
          } as typeof f.deps.orchestrator;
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

          assert.equal(callResult2.exit, 0, JSON.stringify(f.output()));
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

          assert.equal(callResult3.exit, 0, JSON.stringify(f.output()));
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

          assert.equal(callResult5.exit, 0, JSON.stringify(f.output()));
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

          assert.equal(callResult6.exit, 0, JSON.stringify(f.output()));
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

// SECTION: Review ceiling
type ReviewFixture = Awaited<ReturnType<typeof fixture>>;

const PLAN_REVIEW = "plan-work.plan";

const ceilingId = (review: string, ceiling: number) =>
  `ceiling:${review}:${ceiling}`;

const ceilingRows = (f: ReviewFixture, review = PLAN_REVIEW) =>
  foldLedger(f.session).records.filter(
    (row) =>
      row.kind === "escalation" &&
      narrow(row.data["id"], text).startsWith(`ceiling:${review}:`)
  );

const openCeilingRows = (f: ReviewFixture, review = PLAN_REVIEW) => {
  const latest = new Map<string, string>();

  for (const row of ceilingRows(f, review)) {
    latest.set(narrow(row.data["id"], text), narrow(row.data["state"], text));
  }

  return [...latest].filter(([, state]) => state === "open");
};

// The ceiling refusal names the escalation first and returns the resolution record with the review kind's options and an empty quote.
const ceilingMessage = (review: string, ceiling: number) =>
  `Review reached ceiling ${ceiling} (escalation ${ceilingId(review, ceiling)}); present the review escalation Decision Frame, then append the skeleton with the user's option, evidence and actual quote and rerun review run`;

const ceilingSkeleton = (review: string, ceiling: number, options: string) => ({
  kind: "escalation",
  by: "user",
  quote: "",
  key: `${ceilingId(review, ceiling)}:resolved`,
  data: {
    id: ceilingId(review, ceiling),
    state: "resolved",
    summary: `<${options}>: <evidence>`,
  },
});

const ceilingRefusal = (review: string, ceiling: number, options: string) =>
  `${ceilingMessage(review, ceiling)}; skeleton ${JSON.stringify(
    ceilingSkeleton(review, ceiling, options)
  )}`;

const assertCeilingValue = (
  f: ReviewFixture,
  review: string,
  ceiling: number,
  options: string
) => {
  assert.deepEqual(readJson(defined(f.output().path), jsonObject), {
    reason: "review-ceiling",
    message: ceilingMessage(review, ceiling),
    skeleton: ceilingSkeleton(review, ceiling, options),
  });
};

// While the ceiling escalation stays open, every escalation-open refusal returns the same resolution skeleton.
const OPEN_ESCALATION =
  "Resolve the open review escalation (ledger query --kind escalation) before another round";

const assertOpenCeiling = (
  f: ReviewFixture,
  review: string,
  ceiling: number,
  options: string
) => {
  const skeleton = ceilingSkeleton(review, ceiling, options);

  assert.equal(
    f.output().summary,
    `${OPEN_ESCALATION}; skeleton ${JSON.stringify(skeleton)}`
  );
  assert.deepEqual(readJson(defined(f.output().path), jsonObject), {
    reason: "escalation-open",
    message: OPEN_ESCALATION,
    skeleton,
  });
};

const PLAN_CEILING_OPTIONS =
  "re-author|upgrade-review|extend|relax-split|close|defer";

const CODE_CEILING_OPTIONS = "re-author|upgrade-review|extend|relax-split";

const addRecord = async (f: ReviewFixture, record: JsonObject) =>
  await appendRecords(f.session, record, f.deps);

const openCeiling = async (f: ReviewFixture, review: string, ceiling: number) =>
  await addRecord(f, {
    kind: "escalation",
    by: "tool",
    key: ceilingId(review, ceiling),
    data: {
      id: ceilingId(review, ceiling),
      state: "open",
      summary: `ceiling ${ceiling} reached`,
    },
  });

const resolveCeiling = async (
  f: ReviewFixture,
  review: string,
  ceiling: number,
  summary: string,
  options: { by?: string; quote?: string; key?: string } = {}
) =>
  await addRecord(f, {
    kind: "escalation",
    by: options.by ?? "user",
    quote: options.quote ?? "User decision",
    key: options.key ?? `${ceilingId(review, ceiling)}:resolved`,
    data: { id: ceilingId(review, ceiling), state: "resolved", summary },
  });

// oxlint-disable-next-line eslint/no-shadow -- local fixture binding intentionally mirrors shared name
const planDelegate = (f: ReviewFixture, text: string) => {
  f.deps.delegate = async (platform, request, mode) => {
    await Promise.resolve();
    f.launches.push({ platform, request, mode });

    return {
      outcome: { status: "ok", text, sessionId: null },
      invocations: [],
    };
  };
};

const planAccepted = async (f: ReviewFixture, step: number, change = true) => {
  planDelegate(f, report("§ Work", `Defect ${step}`, "MUST"));
  const result = await f.call();
  assert.equal(result.exit, 0, JSON.stringify(result));

  if (step >= 2) {
    // A later round repeats an accepted MUST at the same locus and may need a step-back outcome; one recorded for an unmarked round is harmless.
    await f.add("ruling", {
      subject: `step-back:${PLAN_REVIEW}:${step}`,
      ruling: "patch",
      rationale: "The cause is local to one section",
    });
  }

  await f.add("ruling", {
    subject: `review:${PLAN_REVIEW}:R${step}-F001`,
    ruling: "accepted",
    fix: "proposed",
    rationale: "Resolution",
  });

  if (change) {
    fs.appendFileSync(f.plan, `\n## Fix ${step}\nChanged.\n`);
  }

  return result;
};

const callDefaultLevel = async (f: ReviewFixture) => {
  f.lines.length = 0;

  const exit = await main(
    [
      "review",
      "run",
      f.plan,
      "--kind",
      "plan",
      "--session",
      f.session,
      "--host",
      "opencode",
    ],
    f.deps
  );

  const output = f.output();

  return {
    exit,
    output,
    // eslint-disable-next-line typescript/no-unsafe-assignment -- test binds the untyped JSON/fixture surface for assertions; narrowing would not change assertions
    value:
      (output.path ?? "").length > 0
        ? JSON.parse(fs.readFileSync(defined(output.path), "utf-8"))
        : null,
  };
};

const setPlanRounds = (f: ReviewFixture, level: string, rounds: number) => {
  const file = path.join(f.deps.skillRoot, "config.jsonc");

  const config = readJson(
    file,
    withFields({
      phases: dictionaryOf(
        withFields({
          rounds: optional(dictionaryOf(numeric)),
          targets: optional(dictionaryOf(numeric)),
        })
      ),
    })
  );

  defined(defined(config.phases["plan-review"]).rounds)[level] = rounds;
  fs.writeFileSync(file, JSON.stringify(config));
};

const singlePlanTarget = (f: ReviewFixture) => {
  const file = path.join(f.deps.skillRoot, "config.jsonc");

  const config = readJson(
    file,
    withFields({
      phases: dictionaryOf(
        withFields({
          rounds: optional(dictionaryOf(numeric)),
          targets: optional(dictionaryOf(numeric)),
        })
      ),
    })
  );

  defined(defined(config.phases["plan-review"]).targets)["medium"] = 1;
  fs.writeFileSync(file, JSON.stringify(config));
};

const seedRound = (f: ReviewFixture, round: number) => {
  const directory = path.join(f.directory, `round-${round}`);
  fs.mkdirSync(directory, { recursive: true });
  const metadata = narrow(f.read(round - 1, "round.json"), jsonObject);
  fs.writeFileSync(
    path.join(directory, "round.json"),
    JSON.stringify({ ...metadata, round, generation: 1 })
  );
};

const seededFinding = (id: string, severity: "MUST" | "SHOULD") => ({
  id,
  severity,
  category: "reliability",
  locus: "§ Work",
  defect: `Defect ${id}`,
  proposedFix: `Fix ${id}`,
  sources: ["claude[0]"],
  scope: "in",
});

const seedCompletedRound = (
  f: ReviewFixture,
  round: number,
  findings: object[],
  rulingSnapshot = "[]",
  startSeq = 0
) => {
  const directory = path.join(f.directory, `round-${round}`);
  const plan = fs.readFileSync(f.plan, "utf-8");

  const metadata = {
    round,
    generation: 1,
    cap: 2,
    level: "medium",
    roster: [
      {
        slot: "claude[0]",
        platform: "claude",
        model: "fake",
        index: 0,
        reserve: false,
      },
    ],
    scope: "Full review",
    startSeq,
    rulingSnapshot,
    spec: {
      path: fs.realpathSync.native(f.spec),
      hash: artifactHash("spec", fs.readFileSync(f.spec, "utf-8")),
    },
    target: artifactHash("plan", plan),
    artifactPath: fs.realpathSync.native(f.plan),
  };

  fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(path.join(directory, "target.snapshot.md"), plan);
  fs.writeFileSync(
    path.join(directory, "round.json"),
    JSON.stringify(metadata)
  );
  fs.writeFileSync(
    path.join(directory, "findings.json"),
    JSON.stringify({
      review: PLAN_REVIEW,
      round,
      cap: 2,
      level: "medium",
      findings,
      clusters: [],
      failed: [],
    })
  );

  // cap₁ comes from round 1, so a seeded later round needs its baseline metadata.
  if (round !== 1) {
    fs.mkdirSync(path.join(f.directory, "round-1"), { recursive: true });
    fs.writeFileSync(
      path.join(f.directory, "round-1", "round.json"),
      JSON.stringify({ ...metadata, round: 1 })
    );
  }
};

const seedAcceptedCeiling = async (f: ReviewFixture) => {
  singlePlanTarget(f);

  const ruling = await f.add("ruling", {
    subject: `review:${PLAN_REVIEW}:R4-F001`,
    ruling: "accepted",
    fix: "proposed",
    rationale: "Resolution",
  });

  seedCompletedRound(
    f,
    4,
    [seededFinding("R4-F001", "MUST")],
    JSON.stringify([["R4-F001", ruling.seq]])
  );
};

const seedAcceptedRound = async (
  f: ReviewFixture,
  round: number,
  severity: "MUST" | "SHOULD" = "MUST"
) => {
  const id = `R${round}-F001`;

  const ruling = await f.add("ruling", {
    subject: `review:${PLAN_REVIEW}:${id}`,
    ruling: "accepted",
    fix: "proposed",
    rationale: "Resolution",
  });

  seedCompletedRound(
    f,
    round,
    [seededFinding(id, severity)],
    severity === "MUST" ? JSON.stringify([[id, ruling.seq]]) : "[]",
    ruling.seq
  );
};

const grantCeiling = async (
  f: ReviewFixture,
  ceiling = 4,
  summary = "re-author: rewrite the plan under current evidence"
) => {
  await openCeiling(f, PLAN_REVIEW, ceiling);
  await resolveCeiling(f, PLAN_REVIEW, ceiling, summary);
};

const deferCeiling = async (f: ReviewFixture, ceiling = 4) => {
  await openCeiling(f, PLAN_REVIEW, ceiling);
  await resolveCeiling(
    f,
    PLAN_REVIEW,
    ceiling,
    "defer: rule the remaining MUST findings deferred"
  );
};

const confirmDelegate = (
  f: ReviewFixture,
  decision: "agree" | "disagree" = "agree"
) => {
  // eslint-disable-next-line typescript/promise-function-async -- mock returns a Promise; async would require a no-op await
  f.deps.delegate = (platform, request, mode) => {
    f.launches.push({ platform, request, mode });

    const ids = [
      ...fs
        .readFileSync(request.promptPath, "utf-8")
        .matchAll(/Request ID: `(?<g1>[^`]+)`/gu),
    ].map((match) => defined(match[1]));

    return Promise.resolve({
      outcome: {
        status: "ok",
        text: JSON.stringify({
          status: "CLEAN",
          findings: [],
          confirmations: ids.map((requestId) => ({
            requestId,
            decision,
            rationale: "Verified the captured evidence",
          })),
        }),
        resume: null,
        sessionId: null,
      },
      invocations: [],
    });
  };
};

// A confirmation-only round asks only the pending rejection's request, answered by one confirmation.
const assertConfirmationOnlyRound = (f: ReviewFixture, round: number) => {
  const metadata = narrow(
    f.read(round, "round.json"),
    withFields({
      scope: text,
      requests: listOf(jsonObject),
      confirmationOnly: flag,
    })
  );

  assert.ok(
    metadata.scope.startsWith(`Re-review round ${round} (confirmation-only)`),
    metadata.scope
  );
  assert.equal(metadata.confirmationOnly, true, metadata.scope);
  assert.equal(metadata.requests.length, 1, metadata.scope);
  assert.equal(
    narrow(
      f.read(round, "findings.json"),
      withFields({ confirmations: listOf(jsonObject) })
    ).confirmations.length,
    1,
    metadata.scope
  );
};

const worktreeRun = (f: ReviewFixture) => {
  // eslint-disable-next-line typescript/promise-function-async -- mock returns a Promise; async would require a no-op await
  f.deps.run = (argv) => {
    const [, command] = argv;
    let stdout: string;

    if (command === "diff") {
      stdout = "src.ts\0";
    } else if (command === "write-tree") {
      stdout = "tree-id";
    } else if (command === "commit-tree") {
      stdout = "snapshot-id";
    } else if (command === "rev-parse") {
      stdout = "head-id";
    } else {
      stdout = "";
    }

    return Promise.resolve({
      exit: 0,
      stdout,
      stderr: "",
    });
  };
};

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
const PendingRun = withFields({
  cliWave: optional(text),
  pending: listOf(withFields({ slot: text, replyPath: text })),
});

// Writes the source as every pending native reply.
const fillNative = (value: unknown, source: string) => {
  for (const slot of narrow(value, PendingRun).pending) {
    fs.writeFileSync(slot.replyPath, source);
  }
};

const hintOf = (output: unknown) =>
  narrow(output, withFields({ hint: optional(text) })).hint;

// The host platform claude runs natively first; agy is the CLI voice and answers CLEAN.
const nativeBesideCli = async () => {
  const f = await fixture();

  worktreeRun(f);
  f.deps.orchestrator = { platform: "claude", model: null };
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

    const first = narrow(launched.value, PendingRun);

    assert.equal(first.cliWave, "pending");
    assert.deepEqual(
      first.pending.map((slot) => slot.slot),
      ["claude[0]"]
    );
    assert.equal(f.launches.length, 0);

    const waved = await run();

    assert.equal(waved.output.reason, "native-pending");
    assert.equal(narrow(waved.value, PendingRun).cliWave, "done");
    assert.deepEqual(
      f.launches.map((launch) => launch.platform),
      ["agy"]
    );
    fillNative(waved.value, CLEAN);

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
    fillNative(launched.value, CLEAN);

    const waved = await run();

    assert.equal(waved.exit, 0, JSON.stringify(waved.output));
    assert.equal(waved.output.reason, "complete");
    assert.equal(
      hintOf(waved.output),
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

    const { replyPath } = defined(
      narrow(launched.value, PendingRun).pending[0]
    );

    const partial = '{"status":"FIND';

    fs.writeFileSync(replyPath, partial);

    const waved = await run();

    assert.equal(waved.output.reason, "native-pending");
    assert.equal(narrow(waved.value, PendingRun).cliWave, "done");
    assert.equal(fs.readFileSync(replyPath, "utf-8"), partial);
    assert.deepEqual(
      fs
        .readdirSync(path.dirname(replyPath))
        .filter((name) => name.includes(".invalid-")),
      []
    );
    assert.equal(hintOf(waved.output), undefined);
    fillNative(waved.value, CLEAN);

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

    fillNative(
      launched.value,
      report("src.ts:L1", "Writes are unbounded", "MUST")
    );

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
      hintOf(done.output),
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
    fillNative(waved.value, CLEAN);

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
    f.deps.orchestrator = { platform: "codex", model: "native" };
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

const codeAccepted = async (
  f: ReviewFixture,
  step: number,
  review?: string
) => {
  // eslint-disable-next-line typescript/promise-function-async -- mock returns a Promise; async would require a no-op await
  f.deps.delegate = (platform, request, mode) => {
    f.launches.push({ platform, request, mode });

    return Promise.resolve({
      outcome: {
        status: "ok",
        text: report("src.ts:L1", `Defect ${step}`, "MUST"),
        sessionId: null,
      },
      invocations: [],
    });
  };

  const result = await f.call("code", "worktree");
  assert.equal(result.exit, 0, JSON.stringify(result));

  const id =
    review ?? narrow(result.value, withFields({ review: text })).review;

  // Round 2 and later repeat an accepted MUST at `src.ts:L1`, so they need a step-back ruling before their accepted rulings.
  if (step >= 2) {
    await f.add("ruling", {
      subject: `step-back:${id}:${step}`,
      ruling: "patch",
      rationale: "Narrow fix",
    });
  }

  await f.add("ruling", {
    subject: `review:${id}:R${step}-F001`,
    ruling: "accepted",
    fix: "proposed",
    rationale: "Resolution",
  });

  return result;
};

const viaPlan = async (f: ReviewFixture) => {
  const result = await f.call();

  return { exit: result.exit, reason: result.output.reason };
};

const viaLow = async (f: ReviewFixture) => {
  f.lines.length = 0;

  const exit = await main(
    [
      "review",
      "run",
      f.plan,
      "--kind",
      "plan",
      "--level",
      "low",
      "--session",
      f.session,
      "--host",
      "opencode",
    ],
    f.deps
  );

  return { exit, reason: f.output().reason };
};

// A worktree code review with round cap 1 at level low, so its ceiling is 3.
const lowCodeCap = (f: ReviewFixture) => {
  worktreeRun(f);
  const file = path.join(f.deps.skillRoot, "config.jsonc");

  const config = readJson(
    file,
    withFields({
      phases: dictionaryOf(
        withFields({
          rounds: optional(dictionaryOf(numeric)),
          targets: optional(dictionaryOf(numeric)),
        })
      ),
    })
  );

  defined(defined(config.phases["code-review"]).targets)["low"] = 1;
  defined(defined(config.phases["code-review"]).rounds)["low"] = 1;
  fs.writeFileSync(file, JSON.stringify(config));
};

type CeilingSeed =
  // eslint-disable-next-line typescript/no-invalid-void-type -- ceiling seeds legitimately resolve with no value; void keeps that contract exact
  void | { launches: number; seq: number } | { review: string };

test("review ceiling admission grants rounds by resolution and refuses otherwise", async () => {
  const rows: {
    name: string;
    seed: (f: ReviewFixture) => Promise<CeilingSeed>;
    invoke?: "low";
    run?: (
      f: ReviewFixture,
      ctx: CeilingSeed
    ) => Promise<{ exit: number; reason?: string }>;
    exit: number;
    reason?: string;
    check?: (f: ReviewFixture, ctx: CeilingSeed) => void | Promise<void>;
  }[] = [
    {
      name: "accepted MUST past the ceiling opens an escalation",
      seed: async (f) => {
        await seedAcceptedCeiling(f);
      },
      exit: 4,
      reason: "review-ceiling",
      check: (f) => {
        assert.equal(
          f.output().summary,
          ceilingRefusal(PLAN_REVIEW, 4, PLAN_CEILING_OPTIONS)
        );
        assertCeilingValue(f, PLAN_REVIEW, 4, PLAN_CEILING_OPTIONS);
        assert.equal(f.launches.length, 0);
        assert.equal(fs.existsSync(path.join(f.directory, "round-5")), false);
        const escalation = defined(foldLedger(f.session).records.at(-1));
        assert.equal(escalation.kind, "escalation");
        assert.equal(escalation.key, ceilingId(PLAN_REVIEW, 4));
        assert.equal(escalation.data["id"], ceilingId(PLAN_REVIEW, 4));
        assert.equal(escalation.data["state"], "open");
      },
    },
    {
      name: "rejected MUST past the ceiling opens an escalation",
      seed: async (f) => {
        await seedAcceptedCeiling(f);
        await f.add("ruling", {
          subject: `review:${PLAN_REVIEW}:R4-F001`,
          ruling: "rejected",
          rationale: "Still broken",
        });
      },
      exit: 4,
      reason: "review-ceiling",
      check: (f) => {
        assert.equal(f.launches.length, 0);
        assert.equal(fs.existsSync(path.join(f.directory, "round-5")), false);
        assert.equal(
          defined(foldLedger(f.session).records.at(-1)).data["state"],
          "open"
        );
      },
    },
    {
      name: "duplicate ruling past the ceiling stays round-cap",
      seed: async (f) => {
        await seedAcceptedCeiling(f);
        await f.add("ruling", {
          subject: `review:${PLAN_REVIEW}:R4-F001`,
          ruling: "duplicate",
          rationale: "Same original claim",
        });
      },
      exit: 4,
      reason: "round-cap",
      check: (f) => {
        assert.equal(openCeilingRows(f).length, 0);
        assert.equal(fs.existsSync(path.join(f.directory, "round-5")), false);
      },
    },
    {
      name: "open ceiling blocks review at any level",
      seed: async (f) => {
        await seedAcceptedCeiling(f);
        await openCeiling(f, PLAN_REVIEW, 4);

        return {
          launches: f.launches.length,
          seq: foldLedger(f.session).lastSeq,
        };
      },
      exit: 4,
      reason: "escalation-open",
      check: async (f, ctx) => {
        const base = narrow(
          ctx,
          withFields({ launches: numeric, seq: numeric })
        );

        assert.equal(f.launches.length, base.launches);
        assert.equal(foldLedger(f.session).lastSeq, base.seq);
        f.lines.length = 0;

        const exit = await main(
          [
            "review",
            "run",
            f.plan,
            "--kind",
            "plan",
            "--level",
            "low",
            "--session",
            f.session,
            "--host",
            "opencode",
          ],
          f.deps
        );

        assert.equal(exit, 4);
        assert.equal(f.output().reason, "escalation-open");
        assertOpenCeiling(f, PLAN_REVIEW, 4, PLAN_CEILING_OPTIONS);
      },
    },
    {
      name: "zero round level opens the saved ceiling",
      seed: seedAcceptedCeiling,
      invoke: "low",
      exit: 4,
      reason: "review-ceiling",
      check: (f) => {
        assert.deepEqual(openCeilingRows(f), [
          [ceilingId(PLAN_REVIEW, 4), "open"],
        ]);
      },
    },
    {
      name: "zero round level refuses a saved round cap",
      // oxlint-disable-next-line eslint/require-await -- type requires a Promise return; this mock has no awaitable work
      seed: async (f) => {
        seedCompletedRound(f, 2, [seededFinding("R2-F001", "SHOULD")]);
      },
      invoke: "low",
      exit: 4,
      reason: "round-cap",
      check: (f) => {
        assert.match(f.output().summary, /round cap 2/u);
        assert.ok(!fs.existsSync(path.join(f.directory, "round-3")));
      },
    },
    {
      name: "zero round level runs a pending rejection confirmation",
      seed: async (f) => {
        seedCompletedRound(f, 2, [seededFinding("R2-F001", "MUST")]);
        await f.add("ruling", {
          subject: `review:${PLAN_REVIEW}:R2-F001`,
          ruling: "rejected",
          rationale: "Still broken",
        });
        confirmDelegate(f);
      },
      invoke: "low",
      exit: 0,
      check: (f) => {
        assertConfirmationOnlyRound(f, 3);
      },
    },
    {
      name: "zero round level reuses an incomplete saved round",
      seed: async (f) => {
        await seedAcceptedCeiling(f);
        seedRound(f, 5);
        planDelegate(f, report("§ Work", "Defect 5", "MUST"));
      },
      invoke: "low",
      exit: 0,
      check: (f) => {
        assert.ok(
          fs.existsSync(path.join(f.directory, "round-5/findings.json"))
        );
        assert.equal(openCeilingRows(f).length, 0);
      },
    },
    {
      name: "zero round level reuses a staffed reviewer on a moved round",
      // oxlint-disable-next-line eslint/require-await -- type requires a Promise return; this mock has no awaitable work
      seed: async (f) => {
        seedCompletedRound(f, 1, []);
        seedRound(f, 2);
        fs.appendFileSync(f.plan, "\n## Moved\nChanged.\n");
        planDelegate(f, CLEAN);
      },
      invoke: "low",
      exit: 0,
      check: (f) => {
        assert.ok(
          fs.existsSync(path.join(f.directory, "round-2/findings.json"))
        );
      },
    },
    {
      name: "resolved ceiling grants two rounds",
      seed: async (f) => {
        await seedAcceptedCeiling(f);
        await grantCeiling(f);
      },
      run: async (f) => {
        await planAccepted(f, 5);
        const sixth = await planAccepted(f, 6);
        assert.match(sixth.output.summary, /round 6\/2/u);

        return { exit: sixth.exit };
      },
      exit: 0,
      check: (f) => {
        assert.equal(
          narrow(f.read(5, "round.json"), withFields({ cap: numeric })).cap,
          2
        );
        assert.equal(
          narrow(f.read(6, "round.json"), withFields({ cap: numeric })).cap,
          2
        );
        assert.ok(
          fs.existsSync(path.join(f.directory, "round-6/findings.json"))
        );
      },
    },
    {
      name: "extend ceiling grants two rounds",
      seed: async (f) => {
        await seedAcceptedCeiling(f);
        await grantCeiling(f, 4, "extend: converging review needs rounds");
      },
      run: async (f) => {
        await planAccepted(f, 5);
        const sixth = await planAccepted(f, 6);
        assert.match(sixth.output.summary, /round 6\/2/u);

        return { exit: sixth.exit };
      },
      exit: 0,
      check: (f) => {
        assert.ok(
          fs.existsSync(path.join(f.directory, "round-6/findings.json"))
        );
      },
    },
    {
      name: "deferred ceiling grants no rounds",
      seed: async (f) => {
        await seedAcceptedCeiling(f);
        await deferCeiling(f);
      },
      exit: 4,
      reason: "round-cap",
      check: async (f) => {
        assert.equal(fs.existsSync(path.join(f.directory, "round-5")), false);
        assert.equal(openCeilingRows(f).length, 0);
        await f.add("ruling", {
          subject: `review:${PLAN_REVIEW}:R4-F001`,
          ruling: "deferred",
          rationale: "Follow-up",
        });
        const second = await f.call();
        assert.equal(second.exit, 4);
        assert.equal(second.output.reason, "round-cap");
        assert.equal(openCeilingRows(f).length, 0);
      },
    },
    {
      name: "closed ceiling grants no rounds",
      seed: async (f) => {
        await seedAcceptedCeiling(f);
        await openCeiling(f, PLAN_REVIEW, 4);
        await resolveCeiling(f, PLAN_REVIEW, 4, "close: proceed with fixes");
      },
      exit: 4,
      reason: "round-cap",
      check: (f) => {
        assert.equal(fs.existsSync(path.join(f.directory, "round-5")), false);
        assert.equal(openCeilingRows(f).length, 0);
      },
    },
    {
      name: "closed ceiling runs full review for mixed MUSTs",
      seed: async (f) => {
        singlePlanTarget(f);

        const rejected = await f.add("ruling", {
          subject: `review:${PLAN_REVIEW}:R4-F001`,
          ruling: "rejected",
          rationale: "Still broken",
        });

        const accepted = await f.add("ruling", {
          subject: `review:${PLAN_REVIEW}:R4-F002`,
          ruling: "accepted",
          fix: "proposed",
          rationale: "Fixed",
        });

        const findings = [
          seededFinding("R4-F001", "MUST"),
          seededFinding("R4-F002", "MUST"),
        ];

        seedCompletedRound(
          f,
          4,
          findings,
          JSON.stringify([
            ["R4-F001", rejected.seq],
            ["R4-F002", accepted.seq],
          ])
        );
        await openCeiling(f, PLAN_REVIEW, 4);
        await resolveCeiling(f, PLAN_REVIEW, 4, "close: proceed with fixes");
        confirmDelegate(f);
      },
      exit: 0,
      check: (f) => {
        const round = narrow(
          f.read(5, "round.json"),
          withFields({ scope: text, requests: listOf(jsonObject) })
        );

        assert.match(round.scope, /^Re-review round 5 \(full\)/u);
        assert.equal(round.requests.length, 1);
        assert.equal(
          narrow(
            f.read(5, "findings.json"),
            withFields({ confirmations: listOf(jsonObject) })
          ).confirmations.length,
          1
        );
      },
    },
    {
      name: "accepted MUST after a granted ceiling opens an escalation",
      seed: async (f) => {
        await seedAcceptedCeiling(f);
        await grantCeiling(f);
        await seedAcceptedRound(f, 5);
        await seedAcceptedRound(f, 6);
      },
      exit: 4,
      reason: "review-ceiling",
      check: (f) => {
        assert.deepEqual(defined(foldLedger(f.session).records.at(-1)).data, {
          id: ceilingId(PLAN_REVIEW, 6),
          state: "open",
          summary: "ceiling 6 reached",
        });
      },
    },
    {
      name: "code review ceiling names only the grant options",
      seed: async (f) => {
        lowCodeCap(f);
        const first = await codeAccepted(f, 1);
        const { review } = narrow(first.value, withFields({ review: text }));

        await codeAccepted(f, 2, review);
        await codeAccepted(f, 3, review);

        return { review };
      },
      run: async (f) => {
        const blocked = await f.call("code", "worktree");

        return { exit: blocked.exit, reason: blocked.output.reason ?? "" };
      },
      exit: 4,
      reason: "review-ceiling",
      check: (f, ctx) => {
        const { review } = narrow(ctx, withFields({ review: text }));

        assert.equal(
          f.output().summary,
          ceilingRefusal(review, 3, CODE_CEILING_OPTIONS)
        );
        assertCeilingValue(f, review, 3, CODE_CEILING_OPTIONS);
      },
    },
    {
      name: "code review extend raises the ceiling by two rounds",
      seed: async (f) => {
        lowCodeCap(f);
        const first = await codeAccepted(f, 1);
        const { review } = narrow(first.value, withFields({ review: text }));

        await codeAccepted(f, 2, review);
        await codeAccepted(f, 3, review);
        await openCeiling(f, review, 3);
        await resolveCeiling(f, review, 3, "extend: converging review");

        return { review };
      },
      run: async (f, ctx) => {
        const { review } = narrow(ctx, withFields({ review: text }));

        await codeAccepted(f, 4, review);
        await codeAccepted(f, 5, review);
        const blocked = await f.call("code", "worktree");

        return { exit: blocked.exit, reason: blocked.output.reason ?? "" };
      },
      exit: 4,
      reason: "review-ceiling",
      check: (f, ctx) => {
        const { review } = narrow(ctx, withFields({ review: text }));

        assert.equal(
          f.output().summary,
          ceilingRefusal(review, 5, CODE_CEILING_OPTIONS)
        );
      },
    },
    {
      name: "code review defer grants nothing",
      seed: async (f) => {
        lowCodeCap(f);
        const first = await codeAccepted(f, 1);

        const firstReview = narrow(
          first.value,
          withFields({ review: text })
        ).review;

        await openCeiling(f, firstReview, 3);

        return { review: firstReview };
      },
      run: async (f, ctx) => {
        const { review } = narrow(ctx, withFields({ review: text }));
        const launches = f.launches.length;
        await assert.rejects(
          resolveCeiling(f, review, 3, "defer: accept as follow-up"),
          { reason: "invalid-record" }
        );
        const blocked = await f.call("code", "worktree");
        assert.equal(f.launches.length, launches);

        return {
          exit: blocked.exit,
          reason: blocked.output.reason ?? "",
        };
      },
      exit: 4,
      reason: "escalation-open",
      check: (f, ctx) => {
        const { review } = narrow(ctx, withFields({ review: text }));

        assertOpenCeiling(f, review, 3, CODE_CEILING_OPTIONS);
      },
    },
    {
      name: "cap past without a ceiling starts a round",
      seed: async (f) => {
        singlePlanTarget(f);

        const ruling = await f.add("ruling", {
          subject: `review:${PLAN_REVIEW}:R2-F001`,
          ruling: "accepted",
          fix: "proposed",
          rationale: "Resolution",
        });

        seedCompletedRound(
          f,
          2,
          [seededFinding("R2-F001", "MUST")],
          JSON.stringify([["R2-F001", ruling.seq]])
        );
      },
      run: async (f) => {
        const result = await planAccepted(f, 3);
        assert.match(result.output.summary, /round 3\/2/u);

        return { exit: result.exit };
      },
      exit: 0,
      check: (f) => {
        assert.equal(
          narrow(f.read(3, "round.json"), withFields({ cap: numeric })).cap,
          2
        );
      },
    },
    {
      name: "granted clean round then launch stays round-cap",
      seed: async (f) => {
        await seedAcceptedCeiling(f);
        await grantCeiling(f);
        seedCompletedRound(f, 5, [], "[]", foldLedger(f.session).lastSeq);
      },
      exit: 4,
      reason: "round-cap",
      check: (f) => {
        assert.equal(f.launches.length, 0);
      },
    },
    {
      name: "incomplete round above the ceiling is reused",
      seed: async (f) => {
        await seedAcceptedCeiling(f);
        seedRound(f, 5);
        await openCeiling(f, PLAN_REVIEW, 4);
        planDelegate(f, report("§ Work", "Defect 5", "MUST"));
      },
      exit: 0,
      check: (f) => {
        assert.ok(
          fs.existsSync(path.join(f.directory, "round-5/findings.json"))
        );
      },
    },
    {
      name: "incomplete round past the cap without a MUST stays round-cap",
      // oxlint-disable-next-line eslint/require-await -- type requires a Promise return; this mock has no awaitable work
      seed: async (f) => {
        seedCompletedRound(f, 2, [seededFinding("R2-F001", "SHOULD")]);
        seedRound(f, 3);
      },
      exit: 4,
      reason: "round-cap",
      check: (f) => {
        assert.equal(f.launches.length, 0);
        assert.equal(
          fs.existsSync(path.join(f.directory, "round-3/findings.json")),
          false
        );
      },
    },
  ];

  for (const row of rows) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
    const f = await fixture();

    try {
      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
      const ctx = await row.seed(f);

      let outcome:
        | Awaited<ReturnType<typeof viaLow>>
        | Awaited<ReturnType<typeof viaPlan>>
        | { exit: number; reason?: string };

      if (row.run) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
        outcome = await row.run(f, ctx);
      } else if (row.invoke === "low") {
        // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
        outcome = await viaLow(f);
      } else {
        // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
        outcome = await viaPlan(f);
      }

      assert.equal(outcome.exit, row.exit, row.name);

      if (row.reason !== undefined) {
        assert.equal(outcome.reason, row.reason, row.name);
      }

      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
      await row.check?.(f, ctx);
    } finally {
      f.cleanup();
    }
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
      f.lines.length = 0;

      const exit = await main(
        [
          "review",
          "run",
          f.plan,
          "--kind",
          "plan",
          "--level",
          "low",
          "--session",
          f.session,
          "--host",
          "opencode",
        ],
        f.deps
      );

      assert.equal(exit, 4);
      assert.equal(f.output().reason, "level-unapproved");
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
        ],
        f.deps
      );

      assert.equal(exit, 4);
      assert.equal(f.output().reason, "level-unapproved");
      assert.match(f.output().summary, /no live or usable reviewer/iu);
      assert.match(f.output().summary, /underfill 0\/2 targets/u);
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

test("zero-round ceiling resolutions run required review for pending rejections", async () => {
  // Case 1: Rejection ruled before defer
  {
    const f = await fixture();

    try {
      await seedAcceptedCeiling(f);
      await f.add("ruling", {
        subject: `review:${PLAN_REVIEW}:R4-F001`,
        ruling: "rejected",
        rationale: "Still broken",
      });
      await deferCeiling(f);
      confirmDelegate(f);
      const result = await f.call();
      assert.equal(result.exit, 0, JSON.stringify(result));

      assertConfirmationOnlyRound(f, 5);
    } finally {
      f.cleanup();
    }
  }

  // Case 2: Rejection ruled after defer
  {
    const f = await fixture();

    try {
      await seedAcceptedCeiling(f);
      await deferCeiling(f);
      await f.add("ruling", {
        subject: `review:${PLAN_REVIEW}:R4-F001`,
        ruling: "rejected",
        rationale: "Late evidence",
      });
      confirmDelegate(f);
      const result = await f.call();
      assert.equal(result.exit, 0, JSON.stringify(result));

      assertConfirmationOnlyRound(f, 5);
    } finally {
      f.cleanup();
    }
  }

  // Case 3: Mixed accepted and rejected findings with deferred ceiling
  {
    const f = await fixture();

    try {
      singlePlanTarget(f);

      const accepted = await f.add("ruling", {
        subject: `review:${PLAN_REVIEW}:R4-F001`,
        ruling: "accepted",
        fix: "proposed",
        rationale: "Resolution",
      });

      const rejected = await f.add("ruling", {
        subject: `review:${PLAN_REVIEW}:R4-F002`,
        ruling: "rejected",
        rationale: "Still broken",
      });

      seedCompletedRound(
        f,
        4,
        [seededFinding("R4-F001", "MUST"), seededFinding("R4-F002", "MUST")],
        JSON.stringify([
          ["R4-F001", accepted.seq],
          ["R4-F002", rejected.seq],
        ])
      );
      await deferCeiling(f);
      confirmDelegate(f);
      const result = await f.call();
      assert.equal(result.exit, 0, JSON.stringify(result));

      const round = narrow(
        f.read(5, "round.json"),
        withFields({ scope: text, requests: listOf(jsonObject) })
      );

      assert.match(round.scope, /^Re-review round 5 \(full\)/u);
      assert.equal(round.requests.length, 1);
      assert.equal(
        narrow(
          f.read(5, "findings.json"),
          withFields({ confirmations: listOf(jsonObject) })
        ).confirmations.length,
        1
      );
    } finally {
      f.cleanup();
    }
  }

  // Case 4: Close with a pending rejection uses the confirmation-only prompt
  {
    const f = await fixture();

    try {
      singlePlanTarget(f);

      const rejected = await f.add("ruling", {
        subject: `review:${PLAN_REVIEW}:R4-F001`,
        ruling: "rejected",
        rationale: "Still broken",
      });

      const findings = [seededFinding("R4-F001", "MUST")];
      const rulings = [["R4-F001", rejected.seq]];
      seedCompletedRound(f, 4, findings, JSON.stringify(rulings));
      await openCeiling(f, PLAN_REVIEW, 4);
      await resolveCeiling(f, PLAN_REVIEW, 4, "close: proceed with fixes");
      confirmDelegate(f);
      const result = await f.call();
      assert.equal(result.exit, 0, JSON.stringify(result));

      assertConfirmationOnlyRound(f, 5);
    } finally {
      f.cleanup();
    }
  }
});

test("first round saves current cap", async () => {
  const f = await fixture();

  try {
    singlePlanTarget(f);
    setPlanRounds(f, "medium", 3);
    planDelegate(f, CLEAN);
    const result = await f.call();
    assert.equal(result.exit, 0, JSON.stringify(result));
    assert.equal(
      narrow(f.read(1, "round.json"), withFields({ cap: numeric })).cap,
      3
    );
    assert.match(result.output.summary, /round 1\/3/u);
  } finally {
    f.cleanup();
  }
});

test("ceiling resolution grants once through the matching open key", async () => {
  // Orphan resolution with a non-open key grants nothing.
  {
    const f = await fixture();

    try {
      await seedAcceptedCeiling(f);
      await resolveCeiling(f, PLAN_REVIEW, 4, "re-author: rewrite the plan", {
        key: `${ceilingId(PLAN_REVIEW, 4)}:orphan`,
      });
      const result = await f.call();
      assert.equal(result.exit, 4);
      assert.equal(result.output.reason, "review-ceiling");
      assert.deepEqual(defined(foldLedger(f.session).records.at(-1)).data, {
        id: ceilingId(PLAN_REVIEW, 4),
        state: "open",
        summary: "ceiling 4 reached",
      });
    } finally {
      f.cleanup();
    }
  }

  // A repeated resolution for the same open ceiling grants only once.
  {
    const f = await fixture();

    try {
      await seedAcceptedCeiling(f);
      await openCeiling(f, PLAN_REVIEW, 4);
      await resolveCeiling(f, PLAN_REVIEW, 4, "re-author: first decision", {
        key: `${ceilingId(PLAN_REVIEW, 4)}:resolved-1`,
      });
      await resolveCeiling(f, PLAN_REVIEW, 4, "re-author: repeated decision", {
        key: `${ceilingId(PLAN_REVIEW, 4)}:resolved-2`,
      });
      await seedAcceptedRound(f, 5);
      await seedAcceptedRound(f, 6);
      const result = await f.call();
      assert.equal(result.exit, 4);
      assert.equal(result.output.reason, "review-ceiling");
      assert.equal(
        defined(foldLedger(f.session).records.at(-1)).data["id"],
        ceilingId(PLAN_REVIEW, 6)
      );
    } finally {
      f.cleanup();
    }
  }
});

test("saved ceiling and round cap ignore subsequent level cap raises", async () => {
  // Saved ceiling ignores later level cap
  {
    const f = await fixture();

    try {
      await seedAcceptedCeiling(f);
      await grantCeiling(f);
      setPlanRounds(f, "high", 8);
      await f.add("level", { level: "high" });
      await seedAcceptedRound(f, 5);
      await seedAcceptedRound(f, 6);
      const result = await callDefaultLevel(f);
      assert.equal(result.exit, 4);
      assert.equal(result.output.reason, "review-ceiling");
      assert.equal(
        defined(foldLedger(f.session).records.at(-1)).data["id"],
        ceilingId(PLAN_REVIEW, 6)
      );
    } finally {
      f.cleanup();
    }
  }

  // Saved round cap ignores later level cap
  {
    const f = await fixture();

    try {
      singlePlanTarget(f);
      setPlanRounds(f, "high", 8);
      seedCompletedRound(f, 1, []);
      await f.add("level", { level: "high" });
      const second = await callDefaultLevel(f);
      assert.equal(second.exit, 0, JSON.stringify(second));
      assert.equal(
        narrow(f.read(2, "round.json"), withFields({ cap: numeric })).cap,
        2
      );
      const third = await callDefaultLevel(f);
      assert.equal(third.exit, 4);
      assert.equal(third.output.reason, "round-cap");
    } finally {
      f.cleanup();
    }
  }
});

// SECTION: Advisory review budget
const statusBudget = async (f: ReviewFixture) => {
  f.lines.length = 0;
  assert.equal(
    await main(["status", "show", "--session", f.session], f.deps),
    0
  );

  const parsed = readJson(
    defined(f.output().path),
    withFields({
      reviews: dictionaryOf(
        withFields({
          cap: numeric,
          ceiling: numeric,
          nextRound: numeric,
          asOfSeq: numeric,
          state: text,
        })
      ),
    })
  );

  return defined(parsed.reviews[PLAN_REVIEW]);
};

test("review budget matches admission after rulings and ceiling resolutions", async () => {
  const f = await fixture();

  try {
    await seedAcceptedCeiling(f);
    const records = foldLedger(f.session).records.length;
    const boundary = await statusBudget(f);
    assert.deepEqual(
      { ...boundary, asOfSeq: undefined },
      {
        cap: 2,
        ceiling: 4,
        nextRound: 5,
        asOfSeq: undefined,
        state: "requires-ceiling-resolution",
      }
    );
    // Reporting the boundary opens no escalation and grants no round.
    assert.equal(foldLedger(f.session).records.length, records);
    const callResult7 = await f.call();

    assert.equal(callResult7.output.reason, "review-ceiling");
    const statusBudgetResult = await statusBudget(f);

    assert.equal(statusBudgetResult.state, "escalation-open");
    const callResult8 = await f.call();

    assert.equal(callResult8.output.reason, "escalation-open");
    assertOpenCeiling(f, PLAN_REVIEW, 4, PLAN_CEILING_OPTIONS);

    await resolveCeiling(
      f,
      PLAN_REVIEW,
      4,
      "re-author: rewrite the plan under current evidence"
    );
    const granted = await statusBudget(f);
    assert.deepEqual(
      {
        ceiling: granted.ceiling,
        nextRound: granted.nextRound,
        state: granted.state,
      },
      { ceiling: 6, nextRound: 5, state: "allowed" }
    );
    planDelegate(f, report("§ Work", "Defect 5", "MUST"));
    const fifth = await f.call();
    assert.equal(fifth.exit, 0, JSON.stringify(fifth));

    // The completed result is historical at its asOfSeq; the unruled round-5 MUST needs a continuation for round 6.
    const fifthBudget = narrow(
      fifth.value,
      withFields({
        budget: withFields({
          cap: numeric,
          ceiling: numeric,
          nextRound: numeric,
          asOfSeq: numeric,
          state: text,
        }),
      })
    ).budget;

    assert.deepEqual(fifthBudget, {
      cap: 2,
      ceiling: 6,
      nextRound: 6,
      asOfSeq: foldLedger(f.session).lastSeq,
      state: "requires-continuation",
    });
    assert.deepEqual(await statusBudget(f), fifthBudget);
    const callResult9 = await f.call();

    assert.equal(callResult9.output.reason, "round-cap");

    await f.add("ruling", {
      subject: `review:${PLAN_REVIEW}:R5-F001`,
      ruling: "accepted",
      fix: "proposed",
      rationale: "Resolution",
    });
    const accepted = await statusBudget(f);
    assert.equal(accepted.state, "allowed");
    assert.ok(accepted.asOfSeq > fifthBudget.asOfSeq);
  } finally {
    f.cleanup();
  }
});

// SECTION: Confirmation-only fast path

const VALID_TASK_PLAN = [
  "# Work",
  "## Task Map",
  "| ID | Title | Outcome | Prerequisites | Criteria |",
  "| --- | --- | --- | --- | --- |",
  "| T1 | File | Works | none | SC1 |",
  "## Proposed Changes",
  "### T1 — File",
  "#### [NEW] src/file.ts",
  "- Purpose: behavior.",
  "## Success Criteria",
  "",
  "- [SC1] Works (REQ-1 · check)",
  "",
  "## Agent Details",
  "",
  "<details>",
  "<summary>Worker constraints, automated tests & design traceability</summary>",
  "",
  "### Checks & Seams",
  "- `node check`",
  "- `node contract`",
  "",
  "</details>",
  "",
].join("\n");

const delegateSlots = (f: ReviewFixture) =>
  f.launches.map((launch) => launch.platform);

const targetSlotIds = (metadata: {
  roster: { slot: string; reserve: boolean }[];
}) => metadata.roster.filter((slot) => !slot.reserve).map((slot) => slot.slot);

const reserveSlotIds = (metadata: {
  roster: { slot: string; reserve: boolean }[];
}) => metadata.roster.filter((slot) => slot.reserve).map((slot) => slot.slot);

const configureAssignable = (f: ReviewFixture) => {
  configure(f, {
    reasoning: {
      claude: { targets: [{ low: { model: "fake" } }] },
      agy: { targets: [{ low: { model: "fake" } }] },
      copilot: { targets: [{ low: { model: "fake" } }] },
    },
  });
};

const rejectedMustRound = async (
  f: ReviewFixture,
  target: string,
  kind: "plan" | "code",
  level = "medium"
) => {
  f.deps.delegate = async (platform, request, mode) => {
    await Promise.resolve();
    f.launches.push({ platform, request, mode });

    // oxlint-disable-next-line eslint/no-shadow -- local fixture binding intentionally mirrors shared name
    const text =
      platform === "agy"
        ? report(
            kind === "code" ? "src/file.ts:L1" : "§ Work",
            "Writes are unbounded",
            "MUST"
          )
        : CLEAN;

    return {
      outcome: { status: "ok", text, sessionId: null },
      invocations: [],
    };
  };

  const first = await f.call(kind, target, level);
  assert.equal(first.exit, 0, JSON.stringify(first));
  await f.add("ruling", {
    subject: `review:${narrow(first.value, withFields({ review: text })).review}:R1-F001`,
    ruling: "rejected",
    rationale: "The captured implementation bounds each write",
  });

  return first;
};

const answerConfirmation = (f: ReviewFixture) => {
  const reads: { platform: string; prompt: string }[] = [];
  f.deps.delegate = async (platform, request, mode) => {
    await Promise.resolve();
    f.launches.push({ platform, request, mode });
    const prompt = fs.readFileSync(request.promptPath, "utf-8");
    reads.push({ platform, prompt });

    const ids = [...prompt.matchAll(/Request ID: `(?<g2>[^`]+)`/gu)].map(
      (match) => defined(match[1])
    );

    // oxlint-disable-next-line eslint/no-shadow -- local fixture binding intentionally mirrors shared name
    const text = ids.length
      ? JSON.stringify({
          status: "CLEAN",
          findings: [],
          confirmations: ids.map((requestId) => ({
            requestId,
            decision: "agree",
            rationale: "The captured evidence bounds each write",
          })),
        })
      : CLEAN;

    return {
      outcome: { status: "ok", text, sessionId: null },
      invocations: [],
    };
  };

  return reads;
};

const seedConfirmationRound = (
  f: ReviewFixture,
  round: number,
  metadata: JsonObject,
  findings: object[] = []
) => {
  const dir = path.join(f.directory, `round-${round}`);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, "round.json"),
    JSON.stringify({ ...metadata, round })
  );
  fs.writeFileSync(
    path.join(dir, "findings.json"),
    JSON.stringify({
      review: PLAN_REVIEW,
      round,
      cap: 2,
      level: "medium",
      findings,
      clusters: [],
      failed: [],
    })
  );
  fs.writeFileSync(
    path.join(dir, "target.snapshot.md"),
    fs.readFileSync(f.plan, "utf-8")
  );
};

const rewriteRound = (
  f: ReviewFixture,
  round: number,
  change: (metadata: { [key: string]: JsonValue }) => void
) => {
  const file = path.join(f.directory, `round-${round}`, "round.json");
  const metadata = readJson(file, dictionaryOf(jsonValue));
  change(metadata);
  fs.writeFileSync(file, JSON.stringify(metadata));
};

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
        `- Checkout Path: ${fs.realpathSync(f.root)}`,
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
      assert.doesNotMatch(prompt, /### Review against/u);
      assert.doesNotMatch(prompt, /turn target/iu);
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
        await f.add("integrate", {
          phase: "opened",
          path: ".state/worktrees/integration",
          branch: "integration",
          base: "c".repeat(40),
          dest: { path: f.root, branch: "main" },
        });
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
        await f.add("writer", {
          phase: "launched",
          task: "T1",
          path: ".state/worktrees/T1-1",
          base: {
            commit: "e".repeat(40),
            taskSection: `sha256:${"1".repeat(64)}`,
            seq: 1,
          },
        });
        await f.add("writer", {
          phase: "finished",
          task: "T1",
          launch: 1,
          candidate: "f".repeat(40),
        });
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
        assert.equal(
          narrow(f.read(2, "round.json"), jsonObject)["confirmationOnly"],
          undefined
        );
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
    // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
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
        confirmationOnly: true,
      });
      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
      await f.add("ruling", {
        subject: `review:${PLAN_REVIEW}:R1-F001`,
        ruling: "accepted",
        fix: "proposed",
        rationale: "Resolution",
      });
      planDelegate(f, CLEAN);
      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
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
    // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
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
        confirmationOnly: true,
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
      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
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
      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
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
    // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
    const f = await fixture();

    try {
      seedCompletedRound(f, 1, [
        { ...seededFinding("R1-F001", "MUST"), sources: ["ghost[0]"] },
      ]);
      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
      await f.add("ruling", {
        subject: `review:${PLAN_REVIEW}:R1-F001`,
        ruling: "rejected",
        rationale: "Still broken",
      });
      planDelegate(f, CLEAN);
      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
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
    // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
    const f = await fixture();

    try {
      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
      await rejectedMustRound(f, f.plan, "plan");
      // eslint-disable-next-line typescript/promise-function-async -- mock returns a Promise; async would require a no-op await
      f.deps.delegate = () =>
        Promise.resolve({
          outcome: { status: "fail", cls: "auth", detail: "No credentials" },
          invocations: [],
        });
      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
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
    // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
    const f = await fixture();

    try {
      configureAssignable(f);
      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
      await rejectedMustRound(f, f.plan, "plan");
      const reads: { platform: string; prompt: string }[] = [];
      f.deps.delegate = async (platform, request, mode) => {
        // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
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
      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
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
      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
      const callResult10 = await f.call();

      assert.equal(callResult10.output.reason, "round-cap");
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
        confirmationOnly: true,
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
        confirmationOnly: true,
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

const runPinned = async (
  f: Awaited<ReturnType<typeof fixture>>,
  pins: string
) => {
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
      "--pins",
      pins,
    ],
    f.deps
  );

  return { exit, output: f.output() };
};

test("review run honors pins for all and platform selection and rejects invalid pins", async () => {
  {
    const f = await fixture();

    try {
      fs.writeFileSync(
        path.join(f.deps.skillRoot, "config.jsonc"),
        JSON.stringify({
          reasoning: {
            claude: { targets: [{ medium: { model: "fake" } }] },
            agy: { targets: [{ medium: { model: "fake" } }] },
          },
          phases: {
            "plan-review": { targets: { medium: 1 }, rounds: { medium: 2 } },
            "code-review": { targets: { low: 2 }, rounds: { low: 2 } },
          },
        })
      );
      // eslint-disable-next-line typescript/promise-function-async -- mock returns a Promise; async would require a no-op await
      f.deps.delegate = () => reply(CLEAN);
      const all = await runPinned(f, "(all)");
      assert.equal(all.exit, 0, JSON.stringify(all));
      assert.deepEqual(
        narrow(
          f.read(1, "round.json"),
          withFields({ roster: listOf(withFields({ platform: text })) })
        ).roster.map((r) => r.platform),
        ["claude", "agy"]
      );
    } finally {
      f.cleanup();
    }
  }

  {
    const f = await fixture();

    try {
      // eslint-disable-next-line typescript/promise-function-async -- mock returns a Promise; async would require a no-op await
      f.deps.delegate = () => reply(CLEAN);
      const single = await runPinned(f, "(agy)");
      assert.equal(single.exit, 0, JSON.stringify(single));
      assert.deepEqual(
        narrow(
          f.read(1, "round.json"),
          withFields({ roster: listOf(withFields({ platform: text })) })
        ).roster.map((r) => r.platform),
        ["agy"]
      );

      for (const bad of ["(0)", "(unknown)"]) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
        const err = await runPinned(f, bad);
        assert.equal(err.exit, 1, bad);
        assert.equal(err.output.reason, "invalid-input", bad);
      }
    } finally {
      f.cleanup();
    }
  }
});

test("explicit pins override prior-round narrowing on a non-decisive follow-up round", async () => {
  const f = await fixture();

  try {
    // eslint-disable-next-line typescript/promise-function-async -- mock returns a Promise; async would require a no-op await
    f.deps.delegate = () => reply(report("§ Work", "Minor note", "SHOULD"));
    const first = await f.call();
    assert.equal(first.exit, 0, JSON.stringify(first));
    assert.deepEqual(
      narrow(
        f.read(1, "round.json"),
        withFields({ roster: listOf(withFields({ platform: text })) })
      ).roster.map((r) => r.platform),
      ["claude", "agy"]
    );
    f.launches.length = 0;
    fs.appendFileSync(f.plan, "\n## Update\nRevised.\n");
    // eslint-disable-next-line typescript/promise-function-async -- mock returns a Promise; async would require a no-op await
    f.deps.delegate = (platform, request, mode) => {
      f.launches.push({ platform, request, mode });

      return reply(CLEAN);
    };

    f.lines.length = 0;

    const secondExit = await main(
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
        "--pins",
        "(agy)",
      ],
      f.deps
    );

    assert.equal(secondExit, 0, JSON.stringify(f.output()));
    assert.deepEqual(
      narrow(
        f.read(2, "round.json"),
        withFields({ roster: listOf(withFields({ platform: text })) })
      ).roster.map((r) => r.platform),
      ["agy"]
    );
    assert.deepEqual(
      f.launches.map((l) => l.platform),
      ["agy"]
    );
    assert.match(
      narrow(f.read(2, "round.json"), withFields({ scope: text })).scope,
      /^Re-review round 2 \(full\)/u
    );
  } finally {
    f.cleanup();
  }
});

test("explicit pins override saved roster on an admitted repository rerun", async () => {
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
      confirmationOnly: true,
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
    f.launches.length = 0;
    // eslint-disable-next-line typescript/promise-function-async -- mock returns a Promise; async would require a no-op await
    f.deps.delegate = (platform, request, mode) => {
      f.launches.push({ platform, request, mode });

      return reply(CLEAN);
    };

    f.lines.length = 0;

    const thirdExit = await main(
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
        "--pins",
        "(agy)",
      ],
      f.deps
    );

    assert.equal(thirdExit, 0, JSON.stringify(f.output()));
    assert.deepEqual(
      narrow(
        f.read(3, "round.json"),
        withFields({ roster: listOf(withFields({ platform: text })) })
      ).roster.map((r) => r.platform),
      ["agy"]
    );
    assert.deepEqual(
      f.launches.map((l) => l.platform),
      ["agy"]
    );
  } finally {
    f.cleanup();
  }
});

test("review run refuses with host-sandboxed under sandboxed claude host", async () => {
  // Sandboxed host refuses before creating review state and proceeds when unsandboxed.
  {
    const f = await fixture();

    try {
      // oxlint-disable-next-line anti-slop/require-safety-comment-for-type-assertion -- test fixture establishes this shape before the assertion
      f.deps.orchestrator = {
        platform: "claude",
        model: null,
      } as typeof f.deps.orchestrator;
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
      // oxlint-disable-next-line anti-slop/require-safety-comment-for-type-assertion -- test fixture establishes this shape before the assertion
      f.deps.orchestrator = {
        platform: "claude",
        model: null,
      } as typeof f.deps.orchestrator;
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
      f.lines.length = 0;

      const refusedExit = await main(
        [
          "review",
          "run",
          f.plan,
          "--kind",
          "plan",
          "--level",
          "low",
          "--session",
          f.session,
          "--host",
          "claude",
          "--native-failed",
          "claude[0]=failed",
        ],
        f.deps
      );

      assert.equal(refusedExit, 4);
      assert.equal(f.output().reason, "host-sandboxed");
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

const NO_VERIFICATION =
  "no current runtime verification recorded before integration review";

const NO_TEST_CLEANUP = "no test cleanup recorded before integration review";
const INTEGRATION_BASE = "c".repeat(40);
const INTEGRATION_HEAD = "d".repeat(40);
const CLEANUP_HEAD = "e".repeat(40);
const integrationPath = ".state/worktrees/integration";

const openReviewIntegration = async (f: ReviewFixture) => {
  fs.mkdirSync(path.join(f.session, integrationPath), { recursive: true });
  await f.add("integrate", {
    phase: "opened",
    path: integrationPath,
    branch: "integration",
    base: INTEGRATION_BASE,
    dest: { path: f.root, branch: "main" },
  });
  await f.add("integrate", {
    phase: "done",
    task: "T1",
    commit: INTEGRATION_HEAD,
  });
};

const recordReviewVerification = async (
  f: ReviewFixture,
  open: string[] = [],
  variant: { cycle?: number; target?: "other" } = {}
) => {
  fs.mkdirSync(path.join(f.session, "verification"), { recursive: true });
  fs.writeFileSync(path.join(f.session, "verification.md"), "# Report\n");
  fs.writeFileSync(
    path.join(f.session, "verification/claims.json"),
    JSON.stringify({
      rows: [
        {
          id: "C1",
          req: "REQ-1",
          claim: "runtime checks pass",
          grade: "observed",
          action: "ran the checks",
          observed: "they passed",
          evidence: ["verification.md"],
        },
      ],
    })
  );
  await f.add("integrate", {
    phase: "verification",
    cycle: variant.cycle ?? 1,
    outcome: open.length ? "partial" : "proved",
    head: INTEGRATION_HEAD,
    reason: "Runtime checks",
    open,
    report: "verification.md",
    claims: ["verification/claims.json"],
    ...(variant.target && { target: variant.target }),
  });
};

const recordReviewNoop = async (f: ReviewFixture, cycle: number) => {
  await f.add("integrate", {
    phase: "verification",
    cycle,
    outcome: "no-op",
    head: INTEGRATION_HEAD,
    reason: "No verifier launched",
    open: [],
  });
};

// A clean integration checkout at `head()`: a commit's tree id is the commit id, and the diff holds one path.
const integrationGit =
  (head: () => string): ReviewFixture["deps"]["run"] =>
  // eslint-disable-next-line typescript/promise-function-async -- mock returns a Promise; async would require a no-op await
  (argv) => {
    const [, command] = argv;
    const last = argv.at(-1) ?? "";
    let stdout = "";

    if (command === "rev-parse") {
      stdout = last.endsWith("^{tree}")
        ? last.slice(0, -"^{tree}".length)
        : head();
    } else if (command === "diff") {
      stdout = "src/file.ts\0";
    }

    return Promise.resolve({ exit: 0, stderr: "", stdout });
  };

const recordCleanupSkip = async (f: ReviewFixture) => {
  const { run } = f.deps;
  f.deps.run = integrationGit(() => INTEGRATION_HEAD);

  try {
    await appendCleanupCheckpoint(
      f.session,
      "skip",
      { head: INTEGRATION_HEAD },
      readManifest(f.session),
      f.deps
    );
  } finally {
    f.deps.run = run;
  }
};

const recordToolCleanup = async (f: ReviewFixture, to: string) => {
  await addRecord(f, {
    kind: "integrate",
    by: "tool",
    data: {
      phase: "test-cleanup",
      from: INTEGRATION_HEAD,
      fromTree: INTEGRATION_HEAD,
      to,
      deleted: to === INTEGRATION_HEAD ? 0 : 1,
      merged: 0,
    },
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

const integrationWarningCases: {
  name: string;
  prepare?: (f: ReviewFixture) => Promise<void>;
  arrange?: (f: ReviewFixture) => Promise<void>;
  warning?: string;
  cleanupCommit?: boolean;
}[] = [
  {
    name: "missing verification and cleanup",
    warning: `${NO_VERIFICATION}; ${NO_TEST_CLEANUP}`,
  },
  {
    name: "verification from before integration opened",
    prepare: recordReviewVerification,
    arrange: recordCleanupSkip,
    warning: NO_VERIFICATION,
  },
  {
    name: "verification still has open items",
    arrange: async (f) => {
      await recordReviewVerification(f);
      await recordReviewVerification(f, ["1:V1"]);
      await recordCleanupSkip(f);
    },
    warning: NO_VERIFICATION,
  },
  {
    name: "verification overturned by an accepted ruling",
    arrange: async (f) => {
      await recordReviewVerification(f);
      await f.add("ruling", {
        subject: "verification:1:V1",
        ruling: "accepted",
        rationale: "Needs repair",
      });
      await recordCleanupSkip(f);
    },
    warning: NO_VERIFICATION,
  },
  {
    name: "other-target verification with open items after integration proof",
    arrange: async (f) => {
      await recordReviewVerification(f);
      await recordReviewVerification(f, ["2:V1"], {
        cycle: 2,
        target: "other",
      });
      await recordCleanupSkip(f);
    },
  },
  {
    name: "other-target verification without integration proof",
    arrange: async (f) => {
      await recordReviewVerification(f, [], { target: "other" });
      await recordCleanupSkip(f);
    },
    warning: NO_VERIFICATION,
  },
  {
    name: "no-op verification after open items",
    arrange: async (f) => {
      await recordReviewVerification(f, ["1:V1"]);
      await recordReviewNoop(f, 2);
      await recordCleanupSkip(f);
    },
    warning: NO_VERIFICATION,
  },
  {
    name: "no-op verification after integration proof",
    arrange: async (f) => {
      await recordReviewVerification(f);
      await recordReviewNoop(f, 2);
      await recordCleanupSkip(f);
    },
  },
  {
    name: "cleanup brief with no report",
    arrange: async (f) => {
      await recordReviewVerification(f);
      fs.mkdirSync(path.join(f.session, ".state/briefs"), { recursive: true });
      fs.writeFileSync(
        path.join(f.session, ".state/briefs/test-cleanup-1.md"),
        "Cleanup requested"
      );
    },
    warning: NO_TEST_CLEANUP,
  },
  {
    name: "unbound cleanup skip note",
    arrange: async (f) => {
      await recordReviewVerification(f);
      await addRecord(f, {
        kind: "note",
        by: "orchestrator",
        key: "test-cleanup:skip",
        data: { text: "Reviewed src/file.ts" },
      });
    },
    warning: NO_TEST_CLEANUP,
  },
  {
    name: "zero-count cleanup record",
    arrange: async (f) => {
      await recordReviewVerification(f);
      await recordToolCleanup(f, INTEGRATION_HEAD);
    },
  },
  {
    name: "verification followed by recorded cleanup commit",
    arrange: async (f) => {
      await recordReviewVerification(f);
      await recordToolCleanup(f, CLEANUP_HEAD);
    },
    cleanupCommit: true,
  },
  {
    name: "verification and cleanup skip",
    arrange: async (f) => {
      await f.add("ruling", {
        subject: "verification:1:V1",
        ruling: "accepted",
        rationale: "Needs repair",
      });
      await recordReviewVerification(f);
      await recordCleanupSkip(f);
    },
  },
];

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

test("review warning on an integration target names the first unmet proof", async () => {
  for (const item of integrationWarningCases) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
    const f = await fixture();

    try {
      fs.writeFileSync(f.plan, VALID_TASK_PLAN);
      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
      await item.prepare?.(f);
      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
      await openReviewIntegration(f);
      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
      await item.arrange?.(f);
      f.deps.run = integrationGit(() =>
        item.cleanupCommit === true ? CLEANUP_HEAD : INTEGRATION_HEAD
      );

      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
      const result = await f.call("code", "integration", "low");
      assertReviewWarning(f, result, item.warning, item.name);
    } finally {
      f.cleanup();
    }
  }
});

test("re-review reports missing verification ahead of long repository-change paths", async () => {
  const f = await fixture();

  try {
    fs.writeFileSync(f.plan, VALID_TASK_PLAN);
    await openReviewIntegration(f);
    await recordReviewVerification(f);
    await recordCleanupSkip(f);
    let head = INTEGRATION_HEAD;
    f.deps.run = integrationGit(() => head);

    const first = await f.call("code", "integration", "low");
    assert.equal(first.exit, 0, JSON.stringify(first));
    const firstPath = narrow(first.value, withFields({ path: text })).path;

    const { findings } = readJson(
      firstPath,
      withFields({ findings: listOf(withFields({ id: text })) })
    );

    for (const finding of findings) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
      await f.add("ruling", {
        subject: `review:code-integration:${finding.id}`,
        ruling: "accepted",
        fix: "proposed",
        rationale: "Fixed",
      });
    }

    await recordReviewVerification(f, ["1:V1"]);
    head = CLEANUP_HEAD;

    const fanout = path.join(
      f.session,
      ".state/reviews/code-integration/round-2/gen-1"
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
            cwd: path.join(f.session, integrationPath),
            head,
            entries: removedPaths,
          },
        ],
      })
    );
    planDelegate(f, CLEAN);
    const second = await f.call("code", "integration", "low");
    assertReviewWarning(f, second, NO_VERIFICATION, "re-review");
    assert.equal(narrow(second.value, withFields({ round: numeric })).round, 2);
    assert.match(second.output.summary, /repository changes: .*…$/u);
  } finally {
    f.cleanup();
  }
});

const cleanupSummaryCases: {
  name: string;
  arrange: (f: ReviewFixture) => Promise<void>;
  head: string;
  cleanupCommit?: boolean;
}[] = [
  {
    name: "a current cleanup commit",
    arrange: async (f) => {
      await recordToolCleanup(f, CLEANUP_HEAD);
    },
    head: CLEANUP_HEAD,
    cleanupCommit: true,
  },
  {
    name: "a zero-count cleanup record",
    arrange: async (f) => {
      await recordToolCleanup(f, INTEGRATION_HEAD);
    },
    head: INTEGRATION_HEAD,
  },
  {
    name: "a cleanup record from an earlier opening",
    arrange: async (f) => {
      await recordToolCleanup(f, CLEANUP_HEAD);
      await openReviewIntegration(f);
    },
    head: INTEGRATION_HEAD,
  },
  {
    name: "no cleanup record",
    arrange: async () => {
      await Promise.resolve();
    },
    head: INTEGRATION_HEAD,
  },
];

test("integration review task summary names the test cleanup commit only when one is recorded", async () => {
  for (const item of cleanupSummaryCases) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
    const f = await fixture();

    try {
      fs.writeFileSync(f.plan, VALID_TASK_PLAN);
      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
      await openReviewIntegration(f);
      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
      await recordReviewVerification(f);
      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
      await item.arrange(f);
      f.deps.run = integrationGit(() => item.head);

      const reads = answerConfirmation(f);
      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
      const result = await f.call("code", "integration", "low");
      assert.equal(result.exit, 0, `${item.name}: ${JSON.stringify(result)}`);

      const { prompt } = defined(reads[0]);

      assert.ok(
        prompt.includes("Integrated tasks: T1"),
        `${item.name}: ${prompt}`
      );
      assert.equal(
        prompt.includes("Test cleanup commit"),
        item.cleanupCommit === true,
        item.name
      );

      if (item.cleanupCommit === true) {
        assert.ok(
          prompt.includes(`Test cleanup commit ${CLEANUP_HEAD.slice(0, 12)}:`),
          `${item.name}: ${prompt}`
        );
      }
    } finally {
      f.cleanup();
    }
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
    // oxlint-disable-next-line anti-slop/require-safety-comment-for-type-assertion -- test fixture establishes this shape before the assertion
    f4.deps.orchestrator = {
      platform: "claude",
      model: null,
    } as typeof f4.deps.orchestrator;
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

// SECTION: Saved findings from an earlier version

const staleFinding = (id: string, severity: "MUST" | "SHOULD") =>
  Object.fromEntries(
    Object.entries(seededFinding(id, severity)).filter(
      ([name]) => name !== "proposedFix"
    )
  );

const runPlan = async (
  f: ReviewFixture,
  level: string,
  extra: string[] = []
) => {
  f.lines.length = 0;

  const exit = await main(
    [
      "review",
      "run",
      f.plan,
      "--kind",
      "plan",
      "--level",
      level,
      "--session",
      f.session,
      "--host",
      "opencode",
      ...extra,
    ],
    f.deps
  );

  return { exit, reason: f.output().reason };
};

const durableState = (f: ReviewFixture) => ({
  ledger: foldLedger(f.session).records,
  review: treeSnapshot(f.directory),
});

const noteFile = (
  f: ReviewFixture,
  body = "kind plan; raised 1; confirmed 1; mode inline"
) => {
  const file = path.join(f.root, "note.json");

  fs.writeFileSync(
    file,
    JSON.stringify({
      kind: "note",
      by: "orchestrator",
      key: `fix-review-lite:${PLAN_REVIEW}:1:1`,
      data: { text: body },
    })
  );

  return file;
};

const hashOfPlan = (f: ReviewFixture) =>
  artifactHash("plan", fs.readFileSync(f.plan, "utf-8"));

test("stale findings: --note is not appended when the saved round lacks proposedFix", async () => {
  // Control: the same note on current findings appends.
  {
    const f = await fixture();

    try {
      seedCompletedRound(f, 1, [seededFinding("R1-F001", "SHOULD")]);
      const result = await runPlan(f, "medium", ["--note", noteFile(f)]);

      assert.equal(result.exit, 0);
      assert.ok(
        foldLedger(f.session).records.some(
          (row) => row.key === `fix-review-lite:${PLAN_REVIEW}:1:1`
        )
      );
    } finally {
      f.cleanup();
    }
  }

  const f = await fixture();

  try {
    seedCompletedRound(f, 1, [staleFinding("R1-F001", "SHOULD")]);
    const before = durableState(f);
    const result = await runPlan(f, "medium", ["--note", noteFile(f)]);

    assert.deepEqual(result, { exit: 4, reason: "stale-findings" });
    assert.equal(f.launches.length, 0);
    assert.deepEqual(durableState(f), before);
  } finally {
    f.cleanup();
  }
});

test("stale findings: the refusal beats the ceiling and opens no escalation", async () => {
  const f = await fixture();

  try {
    await seedAcceptedCeiling(f);
    dropProposedFix(path.join(f.directory, "round-4", "findings.json"));
    const before = durableState(f);
    const result = await runPlan(f, "medium");

    assert.deepEqual(result, { exit: 4, reason: "stale-findings" });
    assert.equal(openCeilingRows(f).length, 0);
    assert.deepEqual(durableState(f), before);
  } finally {
    f.cleanup();
  }
});

test("stale findings: a resumed round whose pending payload lacks proposedFix is not finalized", async () => {
  const f = await fixture();

  try {
    seedCompletedRound(f, 1, [seededFinding("R1-F001", "SHOULD")]);
    seedRound(f, 2);

    fs.writeFileSync(
      path.join(f.directory, "round-2", "pending.json"),
      JSON.stringify({
        findings: [staleFinding("R2-F001", "SHOULD")],
        failed: [],
        escalations: [],
      })
    );
    const before = durableState(f);
    const result = await runPlan(f, "medium");

    assert.deepEqual(result, { exit: 4, reason: "stale-findings" });
    assert.equal(f.launches.length, 0);
    assert.ok(
      !fs.existsSync(path.join(f.directory, "round-2", "findings.json"))
    );
    assert.deepEqual(durableState(f), before);
  } finally {
    f.cleanup();
  }
});

test("review run --note at the ceiling appends the note and still returns the ceiling skeleton", async () => {
  const f = await fixture();

  try {
    await seedAcceptedCeiling(f);

    const file = path.join(f.root, "ceiling-note.json");

    fs.writeFileSync(
      file,
      JSON.stringify({
        kind: "note",
        by: "orchestrator",
        key: `fix-review-lite:${PLAN_REVIEW}:4:1`,
        data: { text: "kind plan; raised 1; confirmed 1; mode inline" },
      })
    );

    const result = await runPlan(f, "medium", ["--note", file]);

    assert.deepEqual(result, { exit: 4, reason: "review-ceiling" });

    const note = defined(
      foldLedger(f.session).records.find(
        (row) => row.key === `fix-review-lite:${PLAN_REVIEW}:4:1`
      )
    );

    const out = f.output();

    assert.equal(
      out.summary,
      `review: review-ceiling: note seq ${note.seq} appended; ${ceilingRefusal(
        PLAN_REVIEW,
        4,
        PLAN_CEILING_OPTIONS
      )}`
    );
    assert.ok(Buffer.byteLength(out.summary, "utf-8") <= SUMMARY_MAX_BYTES);
    assert.deepEqual(
      readJson(defined(out.path), withFields({ skeleton: jsonObject }))
        .skeleton,
      ceilingSkeleton(PLAN_REVIEW, 4, PLAN_CEILING_OPTIONS)
    );
    assert.equal(openCeilingRows(f).length, 1);
  } finally {
    f.cleanup();
  }
});

test("a round file stores no turn target and no narrowed flag for a full round of a 20-task plan", async () => {
  const f = await fixture();

  try {
    fs.writeFileSync(
      f.plan,
      taskPlan(
        Array.from({ length: 20 }, (_, index) => [
          `T${index + 1}`,
          `Task ${index + 1}`,
          "Keep it small.",
        ])
      )
    );

    const result = await f.call("plan", f.plan);
    assert.equal(result.exit, 0, JSON.stringify(result.output));
    const round = narrow(f.read(1, "round.json"), jsonObject);
    assert.equal("turnTarget" in round, false);
    assert.equal("narrowed" in round, false);
  } finally {
    f.cleanup();
  }
});

// SECTION: owed fix-review-lite round

// A SHOULD batch of a round-1 cap of 1 has no admitted round 2, so the bound plan owes its lite review. Only a run of another plan starts a round while it is owed.
const acceptedRoundOne = async (f: ReviewFixture) => {
  singlePlanTarget(f);
  await seedAcceptedRound(f, 1, "SHOULD");
  rewriteRound(f, 1, (metadata) => {
    metadata["cap"] = 1;
  });
  fs.appendFileSync(f.plan, "\n## Fix\nChanged.\n");
  planDelegate(f, CLEAN);
  const other = path.join(path.dirname(f.plan), "other.plan.md");
  fs.writeFileSync(other, planSource("Another body."));

  return other;
};

const resultWithHint = (f: ReviewFixture) =>
  narrow(
    // oxlint-disable-next-line typescript/no-unsafe-argument -- the CLI output line is untyped JSON narrowed by the checker
    JSON.parse(defined(f.lines[0])),
    withFields({ path: text, hint: optional(text) })
  );

const runValue = (f: ReviewFixture) =>
  readJson(
    defined(f.output().path),
    withFields({
      owedLite: optional(jsonObject),
      warning: optional(text),
    })
  );

test("review run reports an earlier accepted round that has no lite note as skipped", async () => {
  const f = await fixture();

  try {
    const other = await acceptedRoundOne(f);

    const result = await f.call("plan", other);
    assert.equal(result.exit, 0, JSON.stringify(result));

    const { owedLite, warning } = runValue(f);
    assert.deepEqual(owedLite, { review: PLAN_REVIEW, round: 1 });
    assert.match(
      defined(warning),
      new RegExp(
        `fix-review-lite skipped for ${PLAN_REVIEW} round 1; record a note`,
        "u"
      )
    );
    assert.match(f.output().summary, /^warning: fix-review-lite skipped for /u);

    // A clean round has no findings hint to keep, so the hint names the skip and prescribes no lint run.
    const hint = defined(resultWithHint(f).hint);
    assert.match(hint, new RegExp(`${PLAN_REVIEW} round 1`, "u"));
    assert.doesNotMatch(hint, /lint run/u);
  } finally {
    f.cleanup();
  }
});

// NOTE: the name lengths place the bare summary near 1.0 KB and near the cap, so the ~110 B owed-lite prefix fits the 2,048 B cap only for the first.
test("review run prefixes the owed-lite warning while the summary fits the byte cap and keeps the bare summary above it", async () => {
  for (const [length, prefixed] of [
    [450, true],
    [1850, false],
  ] as const) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
    const f = await fixture();

    try {
      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
      await acceptedRoundOne(f);

      const other = path.join(
        path.dirname(f.plan),
        `${"o".repeat(length)}.plan.md`
      );

      fs.writeFileSync(other, planSource("Another body."));

      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
      const result = await f.call("plan", other);
      assert.equal(result.exit, 0, JSON.stringify(result));

      const { summary } = f.output();
      const size = Buffer.byteLength(summary, "utf-8");

      assert.ok(size <= SUMMARY_MAX_BYTES, String(size));
      assert.equal(
        summary.startsWith("warning: fix-review-lite skipped"),
        prefixed,
        String(size)
      );
      assert.match(defined(runValue(f).warning), /fix-review-lite skipped/u);

      if (prefixed) {
        // The old 1,024 B bound would have dropped this prefix.
        assert.ok(size > 1024, String(size));
      }
    } finally {
      f.cleanup();
    }
  }
});

test("review run keeps the adjudication hint when an earlier round was skipped", async () => {
  const f = await fixture();

  try {
    const other = await acceptedRoundOne(f);
    planDelegate(f, report("§ Work", "Defect 2", "MUST"));

    const result = await f.call("plan", other);
    assert.equal(result.exit, 0, JSON.stringify(result));
    assert.deepEqual(runValue(f).owedLite, { review: PLAN_REVIEW, round: 1 });
    assert.match(defined(resultWithHint(f).hint), /^Adjudicate findings — /u);
  } finally {
    f.cleanup();
  }
});

test("review run --note for the earlier round lands before the round-cap refusal and clears the owed review", async () => {
  const f = await fixture();

  try {
    await acceptedRoundOne(f);
    assert.equal(await resumeReason(f), "fix-review-lite-pending");

    // The note lands before the round-cap refusal and stays durable.
    const noted = await runPlan(f, "medium", [
      "--note",
      noteFile(
        f,
        `mode=reviewed; hash=${hashOfPlan(f)}; kind plan; raised 1; confirmed 1; unhandled mechanism 0/0; rejected none`
      ),
    ]);

    assert.equal(noted.exit, 4);
    assert.equal(await resumeReason(f), "approval-pending");
  } finally {
    f.cleanup();
  }
});

test("review run --note refuses an orchestrator note that declares mode=skipped and writes nothing", async () => {
  const f = await fixture();

  try {
    seedCompletedRound(f, 1, [seededFinding("R1-F001", "SHOULD")]);
    const before = durableState(f);

    const result = await runPlan(f, "medium", [
      "--note",
      noteFile(f, `mode=skipped; hash=${hashOfPlan(f)}; reason=Glance only`),
    ]);

    assert.deepEqual(result, { exit: 1, reason: "invalid-input" });
    assert.deepEqual(durableState(f), before);
  } finally {
    f.cleanup();
  }
});

test("review run --note refuses an unfilled skeleton and writes nothing, then takes the filled note and clears the owed review", async () => {
  const f = await fixture();

  try {
    await acceptedRoundOne(f);
    assert.equal(await resumeReason(f), "fix-review-lite-pending");

    const before = durableState(f);

    const refused = await runPlan(f, "medium", [
      "--note",
      noteFile(
        f,
        `mode=reviewed; hash=${hashOfPlan(f)}; kind plan; raised <n>`
      ),
    ]);

    assert.deepEqual(refused, { exit: 1, reason: "invalid-record" });
    assert.deepEqual(durableState(f), before);
    assert.equal(await resumeReason(f), "fix-review-lite-pending");

    const noted = await runPlan(f, "medium", [
      "--note",
      noteFile(f, `mode=reviewed; hash=${hashOfPlan(f)}; kind plan`),
    ]);

    assert.equal(noted.exit, 4);
    assert.equal(await resumeReason(f), "approval-pending");
  } finally {
    f.cleanup();
  }
});

test("review run on an earlier round the brief cannot render adds a warning and no owed round", async () => {
  const f = await fixture();

  try {
    const other = await acceptedRoundOne(f);
    rewriteRound(f, 1, (metadata) => {
      delete metadata["spec"];
    });

    const result = await f.call("plan", other);
    assert.equal(result.exit, 0, JSON.stringify(result));

    const { owedLite, warning } = runValue(f);
    assert.equal(owedLite, undefined);
    assert.match(
      defined(warning),
      new RegExp(
        `round 1 of ${PLAN_REVIEW}.*Round records no spec path and hash`,
        "u"
      )
    );
    assert.match(f.output().summary, /^warning: .*round 1 of/u);
  } finally {
    f.cleanup();
  }
});

const resumeReason = async (f: ReviewFixture) => {
  f.lines.length = 0;

  assert.equal(
    await main(["status", "show", "--resume", "--session", f.session], f.deps),
    0
  );

  return readJson(defined(f.output().path), withFields({ reason: text }))
    .reason;
};

// A batch of either severity that the next round re-reviews owes no lite review; only the severity of the accepted batch differs.
for (const severity of ["MUST", "SHOULD"] as const) {
  test(`a ${severity} batch that the next round re-reviews owes no lite review in review run or status show`, async () => {
    const f = await fixture();

    try {
      await seedAcceptedRound(f, 1, severity);
      fs.appendFileSync(f.plan, "\n## Fix\nChanged.\n");
      assert.equal(await resumeReason(f), "review-required", severity);

      planDelegate(f, CLEAN);
      const result = await f.call();
      assert.equal(result.exit, 0, `${severity}: ${JSON.stringify(result)}`);

      const { owedLite, warning } = runValue(f);
      assert.equal(owedLite, undefined, severity);
      assert.equal(warning, undefined, severity);
    } finally {
      f.cleanup();
    }
  });
}

test("a MUST batch past the ceiling still owes its lite review in status show", async () => {
  const f = await fixture();

  try {
    await seedAcceptedCeiling(f);
    fs.appendFileSync(f.plan, "\n## Fix\nChanged.\n");
    assert.equal(await resumeReason(f), "fix-review-lite-pending");
    assert.deepEqual(await runPlan(f, "medium"), {
      exit: 4,
      reason: "review-ceiling",
    });
  } finally {
    f.cleanup();
  }
});

// SECTION: review run --model and --effort grants

const rosterOf = (f: ReviewFixture, round = 1) =>
  narrow(
    f.read(round, "round.json"),
    withFields({
      roster: listOf(
        withFields({
          slot: text,
          platform: text,
          reserve: flag,
          model: optional(text),
          effort: optional(text),
        })
      ),
    })
  ).roster.map(({ slot, reserve, model, effort }) => ({
    slot,
    reserve,
    model,
    effort,
  }));

const reasoningOf = (platforms: Record<string, JsonValue[]>) => ({
  reasoning: Object.fromEntries(
    Object.entries(platforms).map(([platform, targets]) => [
      platform,
      { targets },
    ])
  ),
});

test("review run grants a pinned platform its model and effort in the roster, launch and attribution", async () => {
  const f = await fixture();

  try {
    const result = await runPlan(f, "medium", [
      "--pins",
      "(claude)",
      "--model",
      "granted-model",
      "--effort",
      "high",
    ]);

    assert.equal(result.exit, 0, JSON.stringify(result));
    assert.deepEqual(rosterOf(f), [
      {
        slot: "claude[0]",
        reserve: false,
        model: "granted-model",
        effort: "high",
      },
    ]);
    assert.equal(f.launches[0]?.request.model, "granted-model");
    assert.equal(f.launches[0]?.request.effort, "high");
    assert.match(fs.readFileSync(f.plan, "utf-8"), /granted-model\/high/u);
  } finally {
    f.cleanup();
  }
});

// Each row is one grant shape; the roster must carry it to every target and reserve the flags reach.
test("review run --model and --effort grants reach each target of the roster", async () => {
  const rows: {
    name: string;
    setup: (f: ReviewFixture) => void;
    flags: string[];
    roster: ReturnType<typeof rosterOf>;
  }[] = [
    {
      name: "effort alone reaches a target and a reserve and leaves models alone",
      setup: (f) => {
        configure(
          f,
          reasoningOf({
            claude: [{ medium: { model: "fake" } }],
            agy: [{ medium: { model: "fake" } }],
          })
        );
        singlePlanTarget(f);
      },
      flags: ["--effort", "high"],
      roster: [
        { slot: "claude[0]", reserve: false, model: "fake", effort: "high" },
        { slot: "agy[0]", reserve: true, model: "fake", effort: "high" },
      ],
    },
    {
      name: "model without pins grants the only reasoning platform",
      setup: (f) => {
        configure(f, reasoningOf({ claude: [{ medium: { model: "fake" } }] }));
      },
      flags: ["--model", "granted-model"],
      roster: [
        {
          slot: "claude[0]",
          reserve: false,
          model: "granted-model",
          effort: undefined,
        },
      ],
    },
    {
      name: "effort keeps both targets of a two-target platform",
      setup: (f) => {
        configure(
          f,
          reasoningOf({
            claude: [{ medium: { model: "a" } }, { medium: { model: "b" } }],
          })
        );
      },
      flags: ["--effort", "high"],
      roster: [
        { slot: "claude[0]", reserve: false, model: "a", effort: "high" },
        { slot: "claude[1]", reserve: false, model: "b", effort: "high" },
      ],
    },
  ];

  for (const row of rows) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
    const f = await fixture();

    try {
      row.setup(f);

      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
      const result = await runPlan(f, "medium", row.flags);
      assert.equal(result.exit, 0, `${row.name}: ${JSON.stringify(result)}`);
      assert.deepEqual(rosterOf(f), row.roster, row.name);
    } finally {
      f.cleanup();
    }
  }
});

test("review run without the flags saves the configured roster", async () => {
  const f = await fixture();

  try {
    const result = await runPlan(f, "medium");
    assert.equal(result.exit, 0, JSON.stringify(result));
    assert.deepEqual(rosterOf(f), [
      { slot: "claude[0]", reserve: false, model: "fake", effort: undefined },
      { slot: "agy[0]", reserve: false, model: "fake", effort: undefined },
    ]);
  } finally {
    f.cleanup();
  }
});

test("review run --model needs one pinned platform, as delegate run does", async () => {
  const f = await fixture();

  try {
    const result = await runPlan(f, "medium", ["--model", "granted-model"]);
    assert.equal(result.exit, 1);
    assert.equal(result.reason, "invalid-input");
    assert.match(f.output().summary, /--model/u);
  } finally {
    f.cleanup();
  }
});

test("review run grants confirmation-only source slots and reserves", async () => {
  {
    const f = await fixture();

    try {
      configureAssignable(f);
      await rejectedMustRound(f, f.plan, "plan");
      answerConfirmation(f);

      const result = await runPlan(f, "medium", ["--effort", "high"]);
      assert.equal(result.exit, 0, JSON.stringify(result));
      assert.deepEqual(rosterOf(f, 2), [
        { slot: "agy[0]", reserve: false, model: "fake", effort: "high" },
        { slot: "copilot[0]", reserve: true, model: "fake", effort: "high" },
      ]);
    } finally {
      f.cleanup();
    }
  }

  {
    const f = await fixture();

    try {
      configureAssignable(f);
      await rejectedMustRound(f, f.plan, "plan");
      answerConfirmation(f);

      const result = await runPlan(f, "medium", [
        "--pins",
        "(agy)",
        "--model",
        "granted-model",
      ]);

      assert.equal(result.exit, 0, JSON.stringify(result));
      assert.deepEqual(rosterOf(f, 2), [
        {
          slot: "agy[0]",
          reserve: false,
          model: "granted-model",
          effort: undefined,
        },
      ]);
    } finally {
      f.cleanup();
    }
  }
});

test("review run keeps the model of a confirmation-only slot on another platform and warns naming it", async () => {
  const f = await fixture();

  try {
    configureAssignable(f);
    await rejectedMustRound(f, f.plan, "plan");
    answerConfirmation(f);

    const result = await runPlan(f, "medium", [
      "--pins",
      "(copilot)",
      "--model",
      "granted-model",
      "--effort",
      "high",
    ]);

    assert.equal(result.exit, 0, JSON.stringify(result));
    assert.deepEqual(rosterOf(f, 2), [
      { slot: "agy[0]", reserve: false, model: "fake", effort: "high" },
    ]);
    assert.match(defined(runValue(f).warning), /--model.*agy\[0\]/u);
  } finally {
    f.cleanup();
  }
});

test("review run grants a pending-rejection request slot added to a moved-target round", async () => {
  {
    const f = await fixture();

    try {
      configureAssignable(f);
      await rejectedMustRound(f, f.plan, "plan");
      fs.appendFileSync(f.plan, "\n## Fix\nChanged.\n");
      answerConfirmation(f);

      const result = await runPlan(f, "medium", ["--effort", "high"]);
      assert.equal(result.exit, 0, JSON.stringify(result));
      assert.deepEqual(
        rosterOf(f, 2).map(({ slot, effort }) => ({ slot, effort })),
        [
          { slot: "claude[0]", effort: "high" },
          { slot: "copilot[0]", effort: "high" },
          { slot: "agy[0]", effort: "high" },
        ]
      );
    } finally {
      f.cleanup();
    }
  }

  {
    const f = await fixture();

    try {
      configureAssignable(f);
      await rejectedMustRound(f, f.plan, "plan");
      fs.appendFileSync(f.plan, "\n## Fix\nChanged.\n");
      answerConfirmation(f);

      const result = await runPlan(f, "medium", [
        "--pins",
        "(claude)",
        "--model",
        "granted-model",
      ]);

      assert.equal(result.exit, 0, JSON.stringify(result));
      assert.deepEqual(
        rosterOf(f, 2).map(({ slot, model }) => ({ slot, model })),
        [
          { slot: "claude[0]", model: "granted-model" },
          { slot: "agy[0]", model: "fake" },
        ]
      );
      assert.match(defined(runValue(f).warning), /--model.*agy\[0\]/u);
    } finally {
      f.cleanup();
    }
  }
});

test("review run grants a request slot on the pinned platform that no target covers", async () => {
  const f = await fixture();

  try {
    singlePlanTarget(f);
    seedCompletedRound(f, 1, [
      { ...seededFinding("R1-F001", "MUST"), sources: ["agy[1]"] },
    ]);
    rewriteRound(f, 1, (metadata) => {
      metadata["roster"] = [
        {
          slot: "agy[1]",
          platform: "agy",
          model: "fake",
          index: 1,
          reserve: false,
        },
      ];
    });
    await f.add("ruling", {
      subject: `review:${PLAN_REVIEW}:R1-F001`,
      ruling: "rejected",
      rationale: "The captured implementation bounds each write",
    });
    fs.appendFileSync(f.plan, "\n## Fix\nChanged.\n");
    answerConfirmation(f);

    const result = await runPlan(f, "medium", [
      "--pins",
      "(agy)",
      "--model",
      "granted-model",
    ]);

    assert.equal(result.exit, 0, JSON.stringify(result));
    assert.deepEqual(
      rosterOf(f, 2).map(({ slot, model }) => ({ slot, model })),
      [
        { slot: "agy[0]", model: "granted-model" },
        { slot: "agy[1]", model: "granted-model" },
      ]
    );
  } finally {
    f.cleanup();
  }
});

test("review run continuing a saved round keeps its roster and warns naming the ignored flags", async () => {
  const f = await fixture();

  try {
    f.deps.delegate = async (platform, request, mode) => {
      await Promise.resolve();
      f.launches.push({ platform, request, mode });

      return {
        outcome: {
          status: "ok",
          text: blockedReport("fixture"),
          sessionId: null,
        },
        invocations: [],
      };
    };

    const first = await runPlan(f, "medium");
    assert.equal(first.exit, 2);
    planDelegate(f, CLEAN);

    const second = await runPlan(f, "medium", [
      "--pins",
      "(claude)",
      "--model",
      "granted-model",
      "--effort",
      "high",
    ]);

    assert.equal(second.exit, 0, JSON.stringify(second));
    assert.deepEqual(rosterOf(f), [
      { slot: "claude[0]", reserve: false, model: "fake", effort: undefined },
      { slot: "agy[0]", reserve: false, model: "fake", effort: undefined },
    ]);
    assert.match(
      defined(runValue(f).warning),
      /--model.*--effort|--effort.*--model/u
    );
  } finally {
    f.cleanup();
  }
});

test("a later round without the flags keeps the granted values of a reused slot", async () => {
  const f = await fixture();

  try {
    singlePlanTarget(f);
    planDelegate(f, report("§ Work", "Minor note", "SHOULD"));

    const first = await runPlan(f, "medium", ["--effort", "high"]);
    assert.equal(first.exit, 0, JSON.stringify(first));

    fs.appendFileSync(f.plan, "\n## Update\nRevised.\n");
    planDelegate(f, CLEAN);

    const second = await runPlan(f, "medium");
    assert.equal(second.exit, 0, JSON.stringify(second));
    assert.deepEqual(
      rosterOf(f, 2).filter(({ reserve }) => !reserve),
      [{ slot: "claude[0]", reserve: false, model: "fake", effort: "high" }]
    );
  } finally {
    f.cleanup();
  }
});
