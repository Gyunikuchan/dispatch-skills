import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";

import { artifactHash } from "../../../skills/dispatch/scripts/toolkit/artifacts.ts";
import { foldLedger } from "../../../skills/dispatch/scripts/toolkit/ledger.ts";
import {
  anything,
  defined,
  jsonObject,
  listOf,
  narrow,
  numeric,
  optional,
  readJson,
  text,
  withFields,
} from "../../helpers/guards.ts";
import {
  CLEAN,
  fixture,
  report,
  taskPlan,
} from "../../helpers/review-fixture.ts";

// SECTION: Ceiling helpers shared with review.test.ts (duplicated for split)

test("review recurrence marks a finding without opening an escalation", async () => {
  for (const variant of ["accepted", "unchanged", "rejected", "late"]) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
    const f = await fixture();

    // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
    const callResult = await f.call();

    try {
      assert.equal(callResult.exit, 0);

      if (variant !== "late") {
        // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
        await f.add("ruling", {
          subject: "review:plan-work.plan:R1-F001",
          ruling: variant === "rejected" ? "rejected" : "accepted",
          rationale: "Resolution",
          fix: variant === "rejected" ? "" : "proposed",
        });
      }

      if (variant !== "unchanged") {
        fs.appendFileSync(f.plan, "\n## Fixed\nChanged.\n");
      }

      if (variant === "late") {
        f.deps.hook = async (point) => {
          if (point === "fanout:after-slot") {
            delete f.deps.hook;
            await f.add("ruling", {
              subject: "review:plan-work.plan:R1-F001",
              ruling: "accepted",
              fix: "proposed",
              rationale: "Late",
            });
          }
        };
      }

      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
      const result = await f.call();
      assert.equal(result.exit, 0);

      const [finding] = narrow(
        f.read(2, "findings.json"),
        withFields({ findings: listOf(jsonObject) })
      ).findings;

      assert.ok(finding);
      assert.deepEqual(
        finding[variant === "accepted" ? "recurrence" : "unresolved"],
        { of: "R1-F001" }
      );
      assert.equal(
        foldLedger(f.session).records.filter((row) => row.kind === "escalation")
          .length,
        0
      );

      if (variant === "accepted") {
        assert.match(result.output.summary, /1 recurrences/u);
      }
    } finally {
      f.cleanup();
    }
  }
});

test("review recurrence recovers durable boundaries without recurrence escalations", async () => {
  for (const [point, move] of [
    ["review:after-pending", false],
    ["review:after-append", true],
  ] as const) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
    const f = await fixture();

    // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
    const callResult2 = await f.call();

    try {
      assert.equal(callResult2.exit, 0);
      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
      await f.add("ruling", {
        subject: "review:plan-work.plan:R1-F001",
        ruling: "accepted",
        fix: "proposed",
        rationale: "Fixed",
      });
      fs.appendFileSync(f.plan, "\n## Fix\nFirst fix.\n");
      f.deps.hook = (p) => {
        if (p === point) {
          throw new Error("Interrupted boundary");
        }
      };

      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
      const callResult3 = await f.call();

      assert.equal(callResult3.exit, 2);
      const launched = f.launches.length;
      delete f.deps.hook;

      if (move) {
        fs.appendFileSync(f.plan, "\n## Second fix\nMoved again.\n");
      }

      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
      const resumed = await f.call();
      assert.equal(resumed.exit, move ? 4 : 0);
      assert.equal(f.launches.length, launched);

      if (move) {
        assert.equal(resumed.output.reason, "target-moved");
        assert.equal(
          fs.existsSync(path.join(f.directory, "round-2/findings.json")),
          false
        );
        // eslint-disable-next-line typescript/promise-function-async -- mock returns a Promise; async would require a no-op await
        f.deps.delegate = () =>
          Promise.resolve({
            outcome: {
              status: "ok",
              text: CLEAN,
              sessionId: null,
            },
            invocations: [],
          });
        // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
        const callResult4 = await f.call();

        assert.equal(callResult4.exit, 0);
      }

      assert.deepEqual(
        foldLedger(f.session).records.filter(
          (row) => row.kind === "escalation"
        ),
        []
      );
    } finally {
      f.cleanup();
    }
  }
});

const reworkedFixReply = (proposedFix: string) => ({
  outcome: {
    status: "ok" as const,
    text: JSON.stringify({
      status: "FINDINGS",
      findings: [
        {
          impact: "degrades",
          trigger: "realistic",
          tag: "reliability",
          locus: "§ Work",
          defect: "Writes are lost",
          proposedFix,
        },
      ],
    }),
    resume: null,
    sessionId: null,
  },
  invocations: [],
});

test("review recurrence matches on defect text across a reworded proposed fix", async () => {
  for (const variant of ["accepted", "unchanged"]) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
    const f = await fixture();

    try {
      // eslint-disable-next-line typescript/promise-function-async -- mock returns a Promise; async would require a no-op await
      f.deps.delegate = () =>
        Promise.resolve(reworkedFixReply("Serialize all writes with a queue"));
      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
      const first = await f.call();

      assert.equal(first.exit, 0);

      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
      await f.add("ruling", {
        subject: "review:plan-work.plan:R1-F001",
        ruling: "accepted",
        rationale: "Resolution",
        fix: "proposed",
      });

      if (variant === "accepted") {
        fs.appendFileSync(f.plan, "\n## Fixed\nChanged.\n");
      }

      // eslint-disable-next-line typescript/promise-function-async -- mock returns a Promise; async would require a no-op await
      f.deps.delegate = () =>
        Promise.resolve(
          reworkedFixReply("Journal each update before applying")
        );
      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
      const second = await f.call();

      assert.equal(second.exit, 0);

      const [finding] = narrow(
        f.read(2, "findings.json"),
        withFields({ findings: listOf(jsonObject) })
      ).findings;

      assert.deepEqual(
        finding?.[variant === "accepted" ? "recurrence" : "unresolved"],
        { of: "R1-F001" }
      );
    } finally {
      f.cleanup();
    }
  }
});

const taggedReply = (tag: string) => ({
  outcome: {
    status: "ok" as const,
    text: JSON.stringify({
      status: "FINDINGS",
      findings: [
        {
          impact: "degrades",
          trigger: "realistic",
          tag,
          locus: "§ Work",
          defect: "Writes are lost",
          proposedFix: "Serialize all writes with a queue",
        },
      ],
    }),
    resume: null,
    sessionId: null,
  },
  invocations: [],
});

test("review recurrence matches a finding re-raised in a category merged into its round-1 primary", async () => {
  const f = await fixture();

  try {
    const tags = ["reliability", "correctness"];
    let launched = 0;

    // eslint-disable-next-line typescript/promise-function-async -- mock returns a Promise; async would require a no-op await
    f.deps.delegate = () => {
      launched += 1;

      return Promise.resolve(taggedReply(tags[launched - 1] ?? "correctness"));
    };

    const first = await f.call();

    assert.equal(first.exit, 0);

    const [primary, ...others] = narrow(
      f.read(1, "findings.json"),
      withFields({ findings: listOf(jsonObject) })
    ).findings;

    assert.equal(others.length, 0);
    assert.ok(primary);

    const alternateTags = narrow(
      primary["alternateTags"],
      listOf((value): value is string => typeof value === "string")
    );

    assert.equal(alternateTags.length, 1);
    assert.deepEqual(
      new Set([primary["category"], ...alternateTags]),
      new Set(tags)
    );
    assert.ok(
      fs
        .readFileSync(path.join(f.directory, "round-1", "findings.md"), "utf-8")
        .includes(`(alternate tags: ${alternateTags.join(", ")})`)
    );

    await f.add("ruling", {
      subject: "review:plan-work.plan:R1-F001",
      ruling: "accepted",
      rationale: "Resolution",
      fix: "proposed",
    });
    fs.appendFileSync(f.plan, "\n## Fixed\nChanged.\n");

    const reraised = alternateTags[0] ?? "";

    // eslint-disable-next-line typescript/promise-function-async -- mock returns a Promise; async would require a no-op await
    f.deps.delegate = () => Promise.resolve(taggedReply(reraised));

    const second = await f.call();

    assert.equal(second.exit, 0);

    const [finding] = narrow(
      f.read(2, "findings.json"),
      withFields({ findings: listOf(jsonObject) })
    ).findings;

    assert.equal(finding?.["category"], reraised);
    assert.deepEqual(finding?.["recurrence"], { of: "R1-F001" });
  } finally {
    f.cleanup();
  }
});

test("review recurrence refuses changed bound spec before recovering pending findings", async () => {
  const f = await fixture();

  try {
    await f.call();
    await f.add("ruling", {
      subject: "review:plan-work.plan:R1-F001",
      ruling: "accepted",
      fix: "proposed",
      rationale: "Fixed",
    });
    fs.appendFileSync(f.plan, "\n## Fixed\nChanged.\n");
    f.deps.hook = (point) => {
      if (point === "review:after-pending") {
        throw new Error("Interrupted");
      }
    };

    const callResult5 = await f.call();

    assert.equal(callResult5.exit, 2);
    delete f.deps.hook;
    fs.appendFileSync(f.spec, "\n## New constraint\nChanged.\n");
    await f.add("edit", {
      artifact: "spec",
      before: narrow(
        f.read(1, "round.json"),
        withFields({ spec: withFields({ hash: text }) })
      ).spec.hash,
      after: artifactHash("spec", fs.readFileSync(f.spec, "utf-8")),
      class: "non-intent",
      affects: [],
      rationale: "Record the spec revision",
      diffRef: "test diff",
    });
    const count = f.launches.length;
    const callResult6 = await f.call();

    assert.equal(callResult6.output.reason, "target-moved");
    assert.equal(f.launches.length, count);
    assert.equal(
      fs.existsSync(path.join(f.directory, "round-2/findings.json")),
      false
    );
    assert.equal(
      foldLedger(f.session).records.filter((row) => row.kind === "escalation")
        .length,
      0
    );
  } finally {
    f.cleanup();
  }
});

test("review recurrence rejects invalid review ruling and keeps other subjects free text", async () => {
  const f = await fixture();

  try {
    await assert.rejects(
      f.add("ruling", {
        subject: "review:plan-work.plan:R1-F001",
        ruling: "fixed",
        rationale: "Fixed",
      }),
      { reason: "invalid-record" }
    );
    await f.add("ruling", {
      subject: "other",
      ruling: "fixed",
      rationale: "Fixed",
    });
    assert.equal(
      defined(foldLedger(f.session).records.at(-1)).data["ruling"],
      "fixed"
    );
  } finally {
    f.cleanup();
  }
});

test("bound code review supersedes unrecorded plan and design edits during native continuation", async () => {
  for (const artifact of ["plan", "design"]) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
    const f = await fixture();

    try {
      const source = taskPlan([["T1", "File", "Keeps the file correct."]]);

      fs.writeFileSync(f.plan, source);

      const design = f.artifact(
        "work.design.md",
        "# Design\n## Boundaries\nBefore.\n"
      );

      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
      await f.add("bind", {
        spec: "mission.spec.md",
        plan: "work.plan.md",
        design: "work.design.md",
      });
      const head = "a".repeat(40);
      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
      await f.add("integrate", {
        phase: "opened",
        path: ".state/worktrees/integration",
        branch: "integration",
        base: head,
        dest: { path: f.root, branch: "main" },
      });
      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
      await f.add("integrate", { phase: "done", task: "T1", commit: head });
      // eslint-disable-next-line typescript/promise-function-async -- mock returns a Promise; async would require a no-op await
      f.deps.run = (argv) =>
        Promise.resolve({
          exit: 0,
          stdout: argv[1] === "diff" ? "src/t1.ts\0" : head,
          stderr: "",
        });
      f.config(true);
      f.deps.liveness = {};
      // oxlint-disable-next-line anti-slop/require-safety-comment-for-type-assertion -- test fixture establishes this shape before the assertion
      f.deps.orchestrator = {
        platform: "codex",
        model: "native",
      } as typeof f.deps.orchestrator;
      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
      const first = await f.call("code", "integration");
      assert.equal(first.output.reason, "native-pending");

      const dir = path.join(
        f.session,
        ".state/reviews/code-integration/round-1"
      );

      const before = readJson(
        path.join(dir, "round.json"),
        withFields({
          target: anything,
          artifacts: withFields({ [artifact]: text }),
        })
      );

      fs.appendFileSync(
        artifact === "plan" ? f.plan : design,
        "\n## Revision\nAfter.\n"
      );

      for (const slot of narrow(
        first.value,
        withFields({ pending: listOf(withFields({ replyPath: text })) })
      ).pending) {
        fs.writeFileSync(slot.replyPath, CLEAN);
      }

      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
      const second = await f.call("code", "integration");
      assert.equal(second.output.reason, "native-pending");

      const after = readJson(
        path.join(dir, "round.json"),
        withFields({
          generation: numeric,
          target: anything,
          artifacts: withFields({ [artifact]: text }),
        })
      );

      assert.equal(after.generation, 2);
      assert.notEqual(after.artifacts[artifact], before.artifacts[artifact]);
      assert.deepEqual(after.target, before.target);
      assert.ok(
        narrow(
          second.value,
          withFields({ pending: listOf(withFields({ replyPath: text })) })
        ).pending.every((slot) => slot.replyPath.includes("gen-2"))
      );
    } finally {
      f.cleanup();
    }
  }
});

// SECTION: Enclosing symbol capture

const CACHE_SOURCE = [
  "class Cache {",
  "  get() {",
  "    stale();",
  "  }",
  "  put() {",
  "    stale();",
  "  }",
  "}",
].join("\n");

interface Shown {
  exit: number;
  stdout: string;
}

/** A code review of the working tree whose fake Git answers `show` from `shown` and moves the snapshot head with `head.value`. */
const worktreeReview = async (shown: (argv: string[]) => Shown) => {
  const f = await fixture();
  const head = { value: "snapshot-1" };
  const shows: string[][] = [];

  // eslint-disable-next-line typescript/promise-function-async -- mock returns a Promise; async would require a no-op await
  f.deps.run = (argv) => {
    const [, command] = argv;

    if (command === "show") {
      shows.push(argv);

      return Promise.resolve({ ...shown(argv), stderr: "" });
    }

    return Promise.resolve({
      exit: 0,
      stdout:
        {
          diff: "src.ts\0",
          "write-tree": "tree-id",
          "commit-tree": head.value,
        }[command ?? ""] ?? "",
      stderr: "",
    });
  };

  const review = () =>
    defined(
      fs
        .readdirSync(path.join(f.session, ".state/reviews"))
        .find((name) => name.startsWith("code-worktree-"))
    );

  const findings = (round: number) =>
    readJson(
      path.join(
        f.session,
        ".state/reviews",
        review(),
        `round-${round}/findings.json`
      ),
      withFields({
        findings: listOf(withFields({ id: text, symbol: optional(text) })),
        units: listOf(withFields({ unit: text })),
        stepBack: optional(withFields({ units: listOf(text) })),
      })
    );

  const reply = (locus: string) => {
    // eslint-disable-next-line typescript/promise-function-async -- mock returns a Promise; async would require a no-op await
    f.deps.delegate = () =>
      Promise.resolve({
        outcome: {
          status: "ok",
          text: report(locus, "The cached value goes stale", "MUST"),
          sessionId: null,
        },
        invocations: [],
      });
  };

  return { f, head, shows, review, findings, reply };
};

test("code review captures the enclosing symbol from the round head and keys the unit on it", async () => {
  const w = await worktreeReview(() => ({ exit: 0, stdout: CACHE_SOURCE }));

  try {
    w.reply("src.ts:L3");
    const result = await w.f.call("code", "worktree");

    assert.equal(result.exit, 0, JSON.stringify(result.output));
    assert.deepEqual(w.shows, [["git", "show", "snapshot-1:src.ts"]]);

    const saved = w.findings(1);

    assert.equal(saved.findings[0]?.symbol, "Cache.get");
    assert.deepEqual(
      saved.units.map(({ unit }) => unit),
      ["src.ts::Cache.get"]
    );
  } finally {
    w.f.cleanup();
  }
});

test("code review recurs only on the same declaration even when lines move between rounds", async () => {
  for (const [locus, recurs] of [
    ["src.ts:L15", true],
    ["src.ts:L18", false],
  ] as const) {
    const padding = Array.from({ length: 12 }, (_, i) => `const x${i} = ${i};`);

    // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
    const w = await worktreeReview((argv) => ({
      exit: 0,
      stdout:
        argv[2] === "snapshot-1:src.ts"
          ? CACHE_SOURCE
          : [...padding, CACHE_SOURCE].join("\n"),
    }));

    try {
      w.reply("src.ts:L3");
      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
      await w.f.call("code", "worktree");
      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
      await w.f.add("ruling", {
        subject: `review:${w.review()}:R1-F001`,
        ruling: "accepted",
        fix: "proposed",
        rationale: "Fixed",
      });
      w.head.value = "snapshot-2";
      w.reply(locus);

      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
      const second = await w.f.call("code", "worktree");

      assert.equal(second.exit, 0, JSON.stringify(second.output));
      assert.deepEqual(
        w.findings(2).stepBack?.units,
        recurs ? ["src.ts::Cache.get"] : undefined,
        locus
      );
    } finally {
      w.f.cleanup();
    }
  }
});

test("code review keeps the whole-file key when the head file is missing or unreadable", async () => {
  for (const shown of [
    () => ({ exit: 128, stdout: "" }),
    () => {
      throw new Error("git is unavailable");
    },
  ]) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
    const w = await worktreeReview(shown);

    try {
      w.reply("src.ts:L3");
      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
      const result = await w.f.call("code", "worktree");

      assert.equal(result.exit, 0, JSON.stringify(result.output));

      const saved = w.findings(1);

      assert.equal(saved.findings[0]?.symbol, undefined);
      assert.deepEqual(
        saved.units.map(({ unit }) => unit),
        ["src.ts"]
      );
    } finally {
      w.f.cleanup();
    }
  }
});
