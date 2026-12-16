import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";

import { writeDb } from "../../../skills/dispatch/scripts/lib/session-db.ts";
import { artifactHash } from "../../../skills/dispatch/scripts/toolkit/artifacts.ts";
import { main } from "../../../skills/dispatch/scripts/toolkit/cli.ts";
import type { Finding } from "../../../skills/dispatch/scripts/toolkit/domain/types.ts";
import {
  appendRecords,
  foldLedger,
} from "../../../skills/dispatch/scripts/toolkit/ledger.ts";
import { SUMMARY_MAX_BYTES } from "../../../skills/dispatch/scripts/toolkit/output.ts";
import { createReviewCache } from "../../../skills/dispatch/scripts/toolkit/review-round.ts";
import {
  anything,
  defined,
  flag,
  listOf,
  narrow,
  numeric,
  readJson,
  text,
  withFields,
} from "../../helpers/guards.ts";
import {
  CLEAN,
  CONTEXT_MAP,
  designSource,
  fixture,
  report,
  taskPlan,
} from "../../helpers/review-fixture.ts";
import { leaseNames, patchManifest } from "./helpers/session.ts";

// SECTION: Ceiling helpers shared with review.test.ts (duplicated for split)

test("review rounds capture dedupe clusters scope caps and design prompts", async () => {
  const f = await fixture();

  try {
    const reviewedSource = fs.readFileSync(f.plan, "utf-8");
    const first = await f.call();
    assert.equal(first.exit, 0);

    const round = narrow(
      f.read(1, "round.json"),
      withFields({ generation: numeric, cap: numeric, target: text })
    );

    const findings = narrow(
      f.read(1, "findings.json"),
      withFields({
        findings: listOf(withFields({ id: text, sources: listOf(anything) })),
        clusters: listOf(withFields({ file: text })),
      })
    );

    assert.equal(round.generation, 1);
    assert.equal(round.cap, 2);
    assert.match(round.target, /^sha256:/u);
    assert.equal(
      fs.readFileSync(
        path.join(f.directory, "round-1/target.snapshot.md"),
        "utf-8"
      ),
      reviewedSource
    );
    assert.equal(findings.findings[0]?.id, "R1-F001");
    assert.equal(findings.clusters.length, 1);
    assert.equal(findings.clusters[0]?.file, f.plan);
    assert.ok((findings.findings[0]?.sources.length ?? 0) >= 2);
    assert.match(first.output.summary, /round 1\/2/u);
    assert.match(first.output.summary, /1 SHOULD/u);
    assert.match(
      fs.readFileSync(defined(f.launches[0]).request.promptPath, "utf-8"),
      /Full review/u
    );
    await f.add("ruling", {
      subject: "review:plan-work.plan:R1-F001",
      ruling: "accepted",
      fix: "proposed",
      rationale: "Fixed the race",
    });
    fs.appendFileSync(f.plan, "\n## New work\nChanged.\n");
    const callResult = await f.call();

    assert.equal(callResult.exit, 0);

    const prompt = fs.readFileSync(
      defined(f.launches.at(-1)).request.promptPath,
      "utf-8"
    );

    assert.match(prompt, /changed: New work/u);
    assert.match(prompt, /Settled in earlier rounds/u);
    assert.match(prompt, /accepted/u);
    assert.doesNotMatch(
      defined(defined(prompt.split("- Scope: ")[1]).split("\n")[0]),
      /Review Findings & Resolutions/u
    );
    const callResult2 = await f.call();

    assert.equal(callResult2.output.reason, "round-cap");

    const design = f.artifact(
      "strategy.design.md",
      designSource("A boundary.", "Strategy")
    );

    f.artifact("strategy.design.context.md", CONTEXT_MAP);
    const callResult3 = await f.call("design", design);

    assert.equal(callResult3.exit, 0);
    assert.match(
      fs.readFileSync(defined(f.launches.at(-1)).request.promptPath, "utf-8"),
      /Design Path:|Design:/u
    );
  } finally {
    f.cleanup();
  }
});

test("review rounds gate skip native pending and all failed slots", async () => {
  const f = await fixture();

  const callResult4 = await f.call("plan", f.plan, "max");

  try {
    assert.equal(callResult4.output.reason, "level-unapproved");
    assert.equal(f.launches.length, 0);
    const low = await f.call("plan", f.plan, "low");
    assert.equal(low.exit, 0);
    assert.equal(low.output.summary, "review skipped at low");
    assert.equal(fs.existsSync(path.join(f.directory, "round-1")), false);
    f.config(true);
    f.deps.liveness = {};
    // oxlint-disable-next-line anti-slop/require-safety-comment-for-type-assertion -- test fixture establishes this shape before the assertion
    f.deps.orchestrator = {
      platform: "codex",
      model: "native",
    } as typeof f.deps.orchestrator;
    const pending = await f.call();
    assert.equal(pending.exit, 4);
    assert.equal(pending.output.reason, "native-pending");
    assert.equal(f.launches.length, 0);

    const pendingSlots = narrow(
      pending.value,
      withFields({ pending: listOf(withFields({ replyPath: text })) })
    ).pending;

    assert.ok(pendingSlots.length > 0);
    assert.equal(
      fs.existsSync(path.join(f.directory, "round-1/pending.json")),
      false
    );

    for (const slot of pendingSlots) {
      fs.writeFileSync(slot.replyPath, CLEAN);
    }

    const callResult = await f.call();
    assert.equal(callResult.exit, 0);
    assert.equal(f.launches.length, 0);
  } finally {
    f.cleanup();
  }

  const failed = await fixture();

  try {
    failed.deps.orchestrator = null;
    // eslint-disable-next-line typescript/promise-function-async -- mock returns a Promise; async would require a no-op await
    failed.deps.delegate = () =>
      Promise.resolve({
        outcome: { status: "fail", cls: "config", detail: "Invalid launch" },
        invocations: [],
      });
    const result = await failed.call();
    assert.equal(result.exit, 2);
    assert.equal(result.output.reason, "review-failed");
    assert.equal(
      fs.existsSync(path.join(failed.directory, "round-1/findings.json")),
      false
    );
  } finally {
    failed.cleanup();
  }
});

// Any Git call rejects in this fixture, so a check that ran would report
// repositoryCheck unavailable.
const unchecked = async (
  f: Awaited<ReturnType<typeof fixture>>,
  value: unknown
) => {
  const result = narrow(value, withFields({ review: text }));

  assert.ok(!("repositoryChanges" in result), JSON.stringify(result));
  assert.ok(!("repositoryCheck" in result), JSON.stringify(result));
  f.lines.length = 0;
  assert.equal(
    await main(["status", "show", "--session", f.session], f.deps),
    0
  );

  const status = readJson(defined(f.output().path), withFields({}));

  assert.ok(!("openRepositoryChanges" in status), "no open report");
};

test("cli-only rounds run no repository check and carry no baseline", async () => {
  {
    const f = await fixture();

    try {
      const done = await f.call();

      assert.equal(done.exit, 0, JSON.stringify(done.output));
      await unchecked(f, done.value);
    } finally {
      f.cleanup();
    }
  }

  // A target edit during fan-out supersedes the round to gen-2; with no
  // native voice no baseline exists to carry.
  {
    const f = await fixture();

    try {
      let edit = true;
      const { delegate } = f.deps;
      f.deps.delegate = async (...args) => {
        const value = await delegate(...args);

        if (edit) {
          edit = false;
          fs.appendFileSync(f.plan, "\n## Added\nMoved.\n");
        }

        return value;
      };

      const moved = await f.call();

      assert.equal(moved.output.reason, "target-moved");

      const done = await f.call();

      assert.equal(done.exit, 0, JSON.stringify(done.output));
      assert.equal(
        fs.existsSync(
          path.join(f.directory, "round-1/gen-2/checkout-baseline.json")
        ),
        false,
        "a cli-only supersede carries no baseline"
      );
      await unchecked(f, done.value);
    } finally {
      f.cleanup();
    }
  }
});

test("a review cache reuses reads until the ledger moves or a write invalidates them", async () => {
  const f = await fixture();

  try {
    const cache = createReviewCache(f.session, "plan-work.plan");
    const fold = cache.fold();
    const rejections = cache.rejections();

    assert.equal(cache.fold(), fold, "an unmoved ledger keeps the fold");
    assert.equal(cache.rejections(), rejections, "and its rejection states");

    const template = path.join(f.directory, "template.md");
    fs.mkdirSync(f.directory, { recursive: true });
    fs.writeFileSync(template, "before");
    assert.equal(cache.template(template), "before");
    fs.writeFileSync(template, "after");
    assert.equal(cache.template(template), "before", "a template reads once");

    await f.add("ruling", {
      subject: "review:plan-work.plan:R1-F001",
      ruling: "rejected",
      rationale: "Appended outside the cache",
    });

    const moved = cache.fold();
    assert.notEqual(moved, fold, "a moved MAX(seq) refolds");
    assert.equal(moved.lastSeq, fold.lastSeq + 1);
    assert.notEqual(cache.rejections(), rejections, "and reloads rejections");

    cache.invalidate();
    assert.notEqual(cache.fold(), moved, "invalidate refolds without a move");
    assert.equal(
      cache.template(template),
      "before",
      "invalidate keeps templates"
    );
  } finally {
    f.cleanup();
  }
});

test("review rounds see a ruling appended during fan-out and a hook write through the cached ledger", async () => {
  for (const point of ["fanout:after-slot", "review:after-pending"]) {
    // oxlint-disable-next-line eslint/no-shadow, eslint/no-await-in-loop -- local fixture binding intentionally mirrors shared name; sequential awaits build and observe fixture state
    const f = await fixture();

    try {
      // eslint-disable-next-line typescript/promise-function-async -- mock returns a Promise; async would require a no-op await
      f.deps.delegate = () =>
        Promise.resolve({
          outcome: {
            status: "ok",
            text: report("§ Work", "A blocking defect", "MUST"),
            sessionId: null,
          },
          invocations: [],
        });

      const subject = "review:plan-work.plan:R1-F001";
      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
      const first = await f.call();
      assert.equal(first.exit, 0, first.output.summary);
      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
      await f.add("ruling", {
        subject,
        ruling: "accepted",
        fix: "proposed",
        rationale: "Fix the defect",
      });
      fs.appendFileSync(f.plan, "\n## New work\nChanged.\n");

      f.deps.hook = async (name) => {
        if (name === point) {
          delete f.deps.hook;
          await f.add("ruling", {
            subject,
            ruling: "accepted",
            fix: "proposed",
            rationale: "Second look",
          });
        }
      };

      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
      const second = await f.call();
      assert.equal(second.output.reason, "target-moved", point);
      assert.equal(
        fs.existsSync(path.join(f.directory, "round-2/findings.json")),
        false,
        `${point}: a moved ruling publishes nothing`
      );
    } finally {
      f.cleanup();
    }
  }
});

test("review rounds reuse slots supersede generations and reject moving targets", async () => {
  const f = await fixture();

  try {
    let crash = true;
    f.deps.hook = (point) => {
      if (point === "fanout:after-slot" && crash) {
        crash = false;
        throw new Error("Interrupted");
      }
    };

    const callResult6 = await f.call();

    assert.equal(callResult6.exit, 2);
    const count = f.launches.length;
    delete f.deps.hook;
    const slots = path.join(f.directory, "round-1/gen-1/slots");
    fs.unlinkSync(path.join(slots, defined(fs.readdirSync(slots)[0])));
    const callResult7 = await f.call();

    assert.equal(callResult7.exit, 0);
    assert.equal(f.launches.length, count + 1);
  } finally {
    f.cleanup();
  }

  for (const moved of ["plan", "spec"]) {
    // oxlint-disable-next-line eslint/no-shadow, eslint/no-await-in-loop -- local fixture binding intentionally mirrors shared name; sequential awaits build and observe fixture state
    const f = await fixture();

    try {
      let edit = true;
      const specBefore = artifactHash("spec", fs.readFileSync(f.spec, "utf-8"));
      const { delegate } = f.deps;
      f.deps.delegate = async (...args) => {
        const value = await delegate(...args);

        if (edit) {
          edit = false;
          fs.appendFileSync(
            moved === "plan" ? f.plan : f.spec,
            "\n## Added\nMoved.\n"
          );
        }

        return value;
      };

      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
      const result = await f.call();
      assert.equal(result.output.reason, "target-moved");
      assert.equal(
        fs.existsSync(path.join(f.directory, "round-1/findings.json")),
        false
      );

      const gen1 = fs.readdirSync(
        path.join(f.directory, "round-1/gen-1/slots")
      );

      if (moved === "spec") {
        // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
        await f.add("edit", {
          artifact: "spec",
          before: specBefore,
          after: artifactHash("spec", fs.readFileSync(f.spec, "utf-8")),
          class: "non-intent",
          affects: [],
          rationale: "Record the spec revision",
          diffRef: "test diff",
        });
      }

      const reviewedSource = fs.readFileSync(f.plan, "utf-8");
      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
      const callResult8 = await f.call();

      assert.equal(callResult8.exit, 0);
      assert.equal(
        narrow(f.read(1, "round.json"), withFields({ generation: numeric }))
          .generation,
        2
      );

      if (moved === "spec") {
        assert.equal(
          narrow(
            f.read(1, "round.json"),
            withFields({ spec: withFields({ hash: text }) })
          ).spec.hash,
          artifactHash("spec", fs.readFileSync(f.spec, "utf-8"))
        );
      }

      assert.deepEqual(
        fs.readdirSync(path.join(f.directory, "round-1/gen-1/slots")),
        gen1
      );
      assert.equal(
        fs.readFileSync(
          path.join(f.directory, "round-1/target.snapshot.md"),
          "utf-8"
        ),
        reviewedSource
      );
      assert.ok(
        !fs
          .readdirSync(path.join(f.directory, "round-1"))
          .some((name) => name.startsWith("superseded-"))
      );
    } finally {
      f.cleanup();
    }
  }
});

test("review rounds code review prompt uses intent and raw task markdown and refuses a design-stage rebind", async () => {
  const f = await fixture();

  try {
    fs.writeFileSync(
      f.plan,
      `# Work
## Task Map
| ID | Title | Outcome | Prerequisites | Criteria |
| --- | --- | --- | --- | --- |
| T1 | First | Works | none | SC1 |
## Proposed Changes
### T1 — First
#### [NEW] src/first.ts
- Purpose: Keep captured work recoverable.
## Success Criteria

- [SC1] Works

<details>
<summary>Verification fields (1)</summary>

- [SC1]
  - Satisfies: REQ-1
  - Changes: src/first.ts
  - Check: \`node check\`
  - Evidence: check

</details>

## Agent Details

<details>
<summary>Worker constraints, automated tests & design traceability</summary>

### Automated Tests & Seams
- \`node check\`

</details>
`
    );
    await f.add("writer", {
      phase: "launched",
      task: "T1",
      path: ".state/worktrees/T1-1",
      base: {
        commit: "a".repeat(40),
        taskSection: `sha256:${"b".repeat(64)}`,
        seq: 1,
      },
    });
    await f.add("writer", {
      phase: "finished",
      task: "T1",
      launch: 1,
      candidate: "c".repeat(40),
    });
    f.deps.run = async () => {
      await Promise.resolve();

      return { exit: 0, stdout: "src/first.ts\0src/second.ts\0", stderr: "" };
    };

    f.deps.delegate = async (platform, request, mode) => {
      await Promise.resolve();
      f.launches.push({ platform, request, mode });

      // oxlint-disable-next-line eslint/no-shadow -- local fixture binding intentionally mirrors shared name
      const text = report(
        platform === "claude" ? "src/first.ts:L1" : "src/second.ts:L1"
      );

      return {
        outcome: { status: "ok", text, sessionId: null },
        invocations: [],
      };
    };

    const result = await f.call("code", "T1");
    assert.equal(result.exit, 0);

    const prompt = fs.readFileSync(
      defined(f.launches[0]).request.promptPath,
      "utf-8"
    );

    const summary = defined(
      defined(prompt.split("- Task: ")[1]).split("\n- Spec Path:")[0]
    );

    assert.doesNotMatch(prompt, /absent or unfilled table/u);
    assert.match(prompt, /selected diff and tests/u);
    assert.equal(
      summary,
      "Keep captured work recoverable.\n\n### T1 — First\n#### [NEW] src/first.ts\n- Purpose: Keep captured work recoverable.\n\n- [SC1] Works\n  - Satisfies: REQ-1\n  - Changes: src/first.ts\n  - Check: `node check`\n  - Evidence: check"
    );
    assert.doesNotMatch(summary, /sha256:/u);
    const resultPath = narrow(result.value, withFields({ path: text })).path;

    const findings = readJson(
      resultPath,
      withFields({ clusters: listOf(withFields({ file: text })) })
    );

    assert.deepEqual(
      findings.clusters.map((cluster) => cluster.file),
      ["src/first.ts", "src/second.ts"]
    );
    f.deps.delegate = async (platform, request, mode) => {
      await Promise.resolve();
      f.launches.push({ platform, request, mode });

      return platform === "agy"
        ? await Promise.resolve({
            outcome: { status: "fail", cls: "auth", detail: "No access" },
            invocations: [],
          })
        : await Promise.resolve({
            outcome: {
              status: "ok",
              text: CLEAN,
              sessionId: null,
            },
            invocations: [],
          });
    };

    const callResult9 = await f.call();

    assert.equal(callResult9.exit, 0);
    assert.equal(
      narrow(
        f.read(1, "findings.json"),
        withFields({ failed: listOf(anything) })
      ).failed.length,
      1
    );
    f.artifact("strategy.design.md", "# Strategy\n");
    let rebind = true;
    f.deps.delegate = async () => {
      if (rebind) {
        rebind = false;
        await f.add("bind", {
          spec: "mission.spec.md",
          design: "strategy.design.md",
        });
      }

      return {
        outcome: { status: "ok", text: CLEAN, sessionId: null },
        invocations: [],
      };
    };

    const moved = await f.call("code", "T1");
    assert.equal(moved.exit, 4);
    assert.equal(moved.output.reason, "lint-errors");
  } finally {
    f.cleanup();
  }
});

test("review voices receive prompts rotated by roster position", async () => {
  const f = await fixture();

  try {
    fs.writeFileSync(
      f.plan,
      `# Work
## Task Map
| ID | Title | Outcome | Prerequisites | Criteria |
| --- | --- | --- | --- | --- |
| T1 | First | Works | none | SC1 |
## Proposed Changes
### T1 — First
#### [NEW] src/first.ts
- Purpose: Keep captured work recoverable.
## Success Criteria

- [SC1] Works

<details>
<summary>Verification fields (1)</summary>

- [SC1]
  - Satisfies: REQ-1
  - Changes: src/first.ts
  - Check: \`node check\`
  - Evidence: check

</details>

## Agent Details

<details>
<summary>Worker constraints, automated tests & design traceability</summary>

### Automated Tests & Seams
- \`node check\`

</details>
`
    );
    await f.add("writer", {
      phase: "launched",
      task: "T1",
      path: ".state/worktrees/T1-1",
      base: {
        commit: "a".repeat(40),
        taskSection: `sha256:${"b".repeat(64)}`,
        seq: 1,
      },
    });
    await f.add("writer", {
      phase: "finished",
      task: "T1",
      launch: 1,
      candidate: "c".repeat(40),
    });
    f.deps.run = async () => {
      await Promise.resolve();

      return { exit: 0, stdout: "src/first.ts\0src/second.ts\0", stderr: "" };
    };

    f.deps.delegate = async (platform, request, mode) => {
      await Promise.resolve();
      f.launches.push({ platform, request, mode });

      return {
        outcome: { status: "ok", text: CLEAN, sessionId: null },
        invocations: [],
      };
    };

    const callResult10 = await f.call("code", "T1");

    assert.equal(callResult10.exit, 0);
    assert.equal(f.launches.length, 2);

    const roundFile = path.resolve(
      path.dirname(defined(f.launches[0]).request.promptPath),
      "..",
      "..",
      "round.json"
    );

    const round = readJson(
      roundFile,
      withFields({
        roster: listOf(
          withFields({
            slot: text,
            platform: text,
            index: numeric,
            reserve: flag,
          })
        ),
      })
    );

    const targets = round.roster.filter((slot) => !slot.reserve);
    assert.equal(targets.length, 2);
    assert.deepEqual(
      targets.map((slot) => slot.index),
      [0, 0]
    );

    for (const [position, slot] of targets.entries()) {
      const launch = f.launches.find((item) => item.platform === slot.platform);
      assert.ok(launch, `missing launch for ${slot.platform}`);
      const prompt = fs.readFileSync(launch.request.promptPath, "utf-8");

      const tagsLines = defined(
        defined(prompt.split("### Tags\n")[1]).split("\n### ")[0]
      )
        .trim()
        .split("\n");

      assert.equal(
        tagsLines.length,
        1,
        `roster position ${position} (${slot.slot}): one Tags line`
      );
      const firstFamily = /^- \*\*(?<g1>[^*]+)\*\* —/mu.exec(prompt)?.[1];
      assert.equal(
        firstFamily,
        ["intent", "maintainability"][position],
        `roster position ${position} (${slot.slot})`
      );
    }
  } finally {
    f.cleanup();
  }
});

test("review rounds exclusive lease and late native replies stay isolated", async () => {
  const f = await fixture();

  try {
    let release!: () => void;
    let started!: () => void;

    // oxlint-disable-next-line promise/avoid-new -- deferred gate releases the delegate from the test driver
    const ready = new Promise<void>((resolve) => {
      started = resolve;
    });

    // oxlint-disable-next-line promise/avoid-new -- deferred gate releases the delegate from the test driver
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });

    f.deps.delegate = async () => {
      started();
      await held;

      return {
        outcome: { status: "ok", text: CLEAN, sessionId: null },
        invocations: [],
      };
    };

    f.deps.isAlive = () => true;

    const first = main(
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
      {
        ...f.deps,
        stdout: () => {},
      }
    );

    assert.equal(
      await Promise.race([ready.then(() => true), first.then(() => false)]),
      true
    );
    assert.deepEqual(leaseNames(f.session), [
      `review:${path.basename(f.directory)}`,
    ]);
    const other = await f.call();
    assert.equal(other.exit, 3);
    assert.equal(other.output.reason, "lock-held");
    release();
    assert.equal(await first, 0);
    assert.deepEqual(leaseNames(f.session), []);
    assert.equal(fs.existsSync(path.join(f.directory, "claim")), false);
  } finally {
    f.cleanup();
  }

  const n = await fixture();

  try {
    n.config(true);
    n.deps.liveness = {};
    // oxlint-disable-next-line anti-slop/require-safety-comment-for-type-assertion -- test fixture establishes this shape before the assertion
    n.deps.orchestrator = {
      platform: "codex",
      model: "native",
    } as typeof n.deps.orchestrator;
    const first = await n.call();

    const old = defined(
      narrow(
        first.value,
        withFields({ pending: listOf(withFields({ replyPath: text })) })
      ).pending[0]
    ).replyPath;

    fs.appendFileSync(n.plan, "\n## Added\nNew generation.\n");
    const second = await n.call();
    assert.equal(second.output.reason, "native-pending");
    fs.writeFileSync(old, CLEAN);
    const third = await n.call();
    assert.equal(third.output.reason, "native-pending");
    assert.equal(
      narrow(n.read(1, "round.json"), withFields({ generation: numeric }))
        .generation,
      2
    );
    assert.ok(
      narrow(
        third.value,
        withFields({ pending: listOf(withFields({ replyPath: text })) })
      ).pending.every((slot) => slot.replyPath.includes("gen-2"))
    );
  } finally {
    n.cleanup();
  }
});

test("review run refuses a live lease owner and takes over a dead one", async () => {
  const f = await fixture();

  try {
    writeDb(f.session, (db) => {
      db.prepare(
        "INSERT INTO leases(name, pid, host, at) VALUES (?, ?, ?, ?)"
      ).run(
        `review:${path.basename(f.directory)}`,
        99,
        f.deps.host,
        "2026-01-01T00:00:00.000Z"
      );
    });

    f.deps.isAlive = () => true;
    const refused = await f.call();
    assert.equal(refused.exit, 3);
    assert.equal(refused.output.reason, "lock-held");
    assert.equal(f.launches.length, 0);
    assert.deepEqual(leaseNames(f.session), [
      `review:${path.basename(f.directory)}`,
    ]);

    f.deps.isAlive = () => false;
    const taken = await f.call();
    assert.equal(taken.exit, 0);
    assert.ok(f.launches.length > 0);
    assert.deepEqual(leaseNames(f.session), []);
  } finally {
    f.cleanup();
  }
});

const underfillFixture = async () => {
  const f = await fixture();
  fs.writeFileSync(
    path.join(f.deps.skillRoot, "config.jsonc"),
    JSON.stringify({
      reasoning: {
        codex: {
          nativeSubagentsOnly: true,
          targets: [{ low: { model: "native", effort: "high" } }],
        },
        agy: { targets: [{ low: { model: "fake" } }] },
        copilot: {
          nativeSubagentsOnly: true,
          targets: [{ low: { model: "other", effort: "high" } }],
        },
      },
      phases: {
        "plan-review": {
          targets: { low: 0, medium: 2 },
          rounds: { low: 0, medium: 2 },
        },
        "code-review": { targets: { low: 2 }, rounds: { low: 2 } },
      },
    })
  );
  // oxlint-disable-next-line anti-slop/require-safety-comment-for-type-assertion -- test fixture establishes this shape before the assertion
  f.deps.orchestrator = {
    platform: "codex",
    model: "native",
  } as typeof f.deps.orchestrator;

  return f;
};

const underfilled = {
  host: "codex",
  configured: 2,
  resolved: 2,
  excluded: ["copilot"],
};

test("review rounds drop the deadline sentence from a native-only reviewer prompt and keep it on a CLI reviewer", async () => {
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
          agy: { targets: [{ low: { model: "fake" } }] },
        },
        phases: {
          "plan-review": {
            targets: { low: 0, medium: 2 },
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

    const pending = await f.call();
    assert.equal(pending.output.reason, "native-pending");
    assert.equal(
      narrow(pending.value, withFields({ cliWave: text })).cliWave,
      "pending"
    );
    assert.equal(f.launches.length, 0, "no CLI before the host launches");

    const deadline = /Platform delegates get a `\[DEADLINE\]` line/u;

    const [native] = narrow(
      pending.value,
      withFields({ pending: listOf(withFields({ promptPath: text })) })
    ).pending;

    assert.ok(native, "the native reviewer is pending");

    const nativePrompt = fs.readFileSync(native.promptPath, "utf-8");

    assert.match(nativePrompt, /### Budget\nStop early when grounded/u);
    assert.doesNotMatch(nativePrompt, deadline);

    await f.call();
    const cli = f.launches.find((launch) => launch.platform === "agy");
    assert.ok(cli, "the CLI reviewer launched on the next call");
    assert.match(fs.readFileSync(cli.request.promptPath, "utf-8"), deadline);
  } finally {
    f.cleanup();
  }
});

test("review native-pending and resumed final results report and retain underfill for excluded native-only platforms", async () => {
  const f = await underfillFixture();

  try {
    const pending = await f.call();
    assert.equal(pending.exit, 4);
    assert.equal(pending.output.reason, "native-pending");
    assert.deepEqual(
      narrow(pending.value, withFields({ underfill: anything })).underfill,
      underfilled
    );
    assert.match(
      pending.output.summary,
      /; underfill 2\/2 targets, host codex, excluded native-only: copilot; first 1: launch: model native, effort high$/u
    );

    // Modify configuration before resuming to ensure resumed run retains roster underfill
    fs.writeFileSync(
      path.join(f.deps.skillRoot, "config.jsonc"),
      JSON.stringify({
        reasoning: {
          codex: {
            nativeSubagentsOnly: true,
            targets: [{ low: { model: "native", effort: "high" } }],
          },
          agy: { targets: [{ low: { model: "fake" } }] },
        },
        phases: {
          "plan-review": {
            targets: { low: 0, medium: 2 },
            rounds: { low: 0, medium: 2 },
          },
          "code-review": { targets: { low: 2 }, rounds: { low: 2 } },
        },
      })
    );

    for (const slot of narrow(
      pending.value,
      withFields({ pending: listOf(withFields({ replyPath: text })) })
    ).pending) {
      fs.writeFileSync(slot.replyPath, CLEAN);
    }

    const done = await f.call();
    assert.equal(done.exit, 0);
    assert.deepEqual(
      narrow(done.value, withFields({ underfill: anything })).underfill,
      underfilled
    );
    assert.match(
      done.output.summary,
      /failed slots; .*underfill 2\/2 targets, host codex, excluded native-only: copilot, repository check unavailable: Unit tests must not spawn processes; Git did not start \(no code\): git rev-parse in [^;]+; first 1: R1-F\d{3} SHOULD/u
    );
  } finally {
    f.cleanup();
  }
});

test("review run summary lists first findings by severity", async () => {
  const f = await fixture();

  try {
    const rating = {
      MUST: { impact: "blocks", trigger: "realistic" },
      SHOULD: { impact: "degrades", trigger: "realistic" },
      CONSIDER: { impact: "minor", trigger: "realistic" },
    } as const;

    const finding = (severity: keyof typeof rating, i: number) => ({
      ...rating[severity],
      tag: "reliability",
      locus: `§ Work ${i}`,
      defect: `${severity} defect ${i}`,
      proposedFix: `Fix defect ${i}`,
    });

    const findings = [
      finding("CONSIDER", 1),
      finding("SHOULD", 2),
      finding("MUST", 3),
      finding("SHOULD", 4),
      finding("CONSIDER", 5),
      finding("SHOULD", 6),
      finding("MUST", 7),
    ];

    // oxlint-disable-next-line eslint/no-shadow -- local fixture binding intentionally mirrors shared name
    const text = JSON.stringify({ status: "FINDINGS", findings });
    // eslint-disable-next-line typescript/promise-function-async -- mock returns a Promise; async would require a no-op await
    f.deps.delegate = () =>
      Promise.resolve({
        outcome: { status: "ok", text, sessionId: null },
        invocations: [],
      });
    const first = await f.call();
    assert.equal(first.exit, 0, JSON.stringify(first));
    assert.match(
      first.output.summary,
      /round 1\/2: 2 MUST, 3 SHOULD, 2 CONSIDER, /u
    );

    const listed = [
      ...first.output.summary.matchAll(
        /R1-F\d{3} (?<g2>MUST|SHOULD|CONSIDER): /gu
      ),
    ].map((match) => match[1]);

    assert.deepEqual(listed, ["MUST", "MUST", "SHOULD", "SHOULD", "SHOULD"]);
    assert.match(first.output.summary, /; \+2 more in result$/u);
    assert.ok(
      Buffer.byteLength(first.output.summary, "utf-8") <= SUMMARY_MAX_BYTES
    );
  } finally {
    f.cleanup();
  }
});

test("review run reports native-pending for the recorded host when env carries no platform marker", async () => {
  const f = await fixture();

  try {
    fs.writeFileSync(
      path.join(f.deps.skillRoot, "config.jsonc"),
      JSON.stringify({
        reasoning: {
          copilot: {
            nativeSubagentsOnly: true,
            targets: [
              { low: { model: "native-a", effort: "high" } },
              { low: { model: "native-b", effort: "high" } },
            ],
          },
        },
        phases: {
          "plan-review": {
            targets: { low: 0, medium: 2 },
            rounds: { low: 0, medium: 2 },
          },
        },
      })
    );
    patchManifest(f.session, { host: "copilot" });
    f.deps.orchestrator = null;
    f.deps.env = {};
    const pending = await f.call();
    assert.equal(pending.exit, 4, JSON.stringify(pending.output));
    assert.equal(pending.output.reason, "native-pending");
    assert.equal(f.launches.length, 0);
    assert.deepEqual(
      narrow(
        pending.value,
        withFields({ pending: listOf(withFields({ slot: text })) })
      ).pending.map((slot) => slot.slot),
      ["copilot[0]", "copilot[1]"]
    );
  } finally {
    f.cleanup();
  }
});

test("review run forwards round 2 on repository-rerun with empty settled", async () => {
  const f = await fixture();

  try {
    f.deps.delegate = async (platform, request, mode) => {
      await Promise.resolve();
      f.launches.push({ platform, request, mode });

      return {
        outcome: { status: "ok", text: CLEAN, sessionId: null },
        invocations: [],
      };
    };

    const first = await f.call();
    assert.equal(first.exit, 0, JSON.stringify(first.output));

    const firstPrompt = fs.readFileSync(
      defined(f.launches[0]).request.promptPath,
      "utf-8"
    );

    assert.doesNotMatch(firstPrompt, /On re-review,/u);
    assert.doesNotMatch(firstPrompt, /Settled in earlier rounds/u);
    const round1Dir = path.join(f.directory, "round-1/gen-1");
    fs.mkdirSync(round1Dir, { recursive: true });
    fs.writeFileSync(
      path.join(round1Dir, "checkout-report.json"),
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
    const second = await f.call();
    assert.equal(second.exit, 0, JSON.stringify(second.output));
    assert.equal(narrow(second.value, withFields({ round: numeric })).round, 2);

    // eslint-disable-next-line typescript/no-unsafe-assignment -- test binds the untyped JSON/fixture surface for assertions; narrowing would not change assertions
    const round2 = JSON.parse(
      fs.readFileSync(path.join(f.directory, "round-2/round.json"), "utf-8")
    );

    // eslint-disable-next-line typescript/no-unsafe-member-access -- test reads the untyped JSON/fixture surface under assertion; narrowing would not change assertions
    assert.equal(round2.round, 2);
    // eslint-disable-next-line typescript/no-unsafe-argument, typescript/no-unsafe-member-access -- test forwards the untyped fixture value under assertion; narrowing would not change assertions; test reads the untyped JSON/fixture surface under assertion; narrowing would not change assertions
    assert.match(round2.scope, /^Full review/u);

    const secondPrompt = fs.readFileSync(
      defined(f.launches.at(-1)).request.promptPath,
      "utf-8"
    );

    assert.equal(secondPrompt.split("On re-review,").length - 1, 1);
  } finally {
    f.cleanup();
  }
});

test("findings file: completed review writes raw Markdown and a JSON template beside findings.json", async () => {
  const f = await fixture();

  try {
    const result = await f.call();
    assert.equal(result.exit, 0, result.output.summary);
    const round = ".state/reviews/plan-work.plan/round-1";

    const findingsFile = `${round}/findings.md`;
    const rulingsFile = `${round}/rulings.json`;

    const resultValue = narrow(
      result.value,
      withFields({ findingsFile: text, rulingsFile: text })
    );

    assert.equal(resultValue.findingsFile, findingsFile);
    assert.equal(resultValue.rulingsFile, rulingsFile);
    assert.ok(
      result.output.summary.includes(
        `; findings ${findingsFile}; rulings ${rulingsFile}`
      )
    );

    const markdown = fs.readFileSync(
      path.join(f.session, findingsFile),
      "utf-8"
    );

    assert.match(
      markdown,
      /\n\n### R1-F001 SHOULD\n- Rating: degrades\/realistic; category reliability; scope in; origin original\n/u
    );
    assert.match(
      markdown,
      /\n- Defect: Concurrent writes overwrite captured results\n/u
    );
    assert.deepEqual(f.read(1, "rulings.json"), [
      {
        kind: "ruling",
        by: "orchestrator",
        key: "ruling:plan-work.plan:1:R1-F001",
        data: {
          subject: "review:plan-work.plan:R1-F001",
          ruling: "",
          rationale: "",
          fix: "",
        },
      },
    ]);
  } finally {
    f.cleanup();
  }
});

test("findings file: an all-failed round publishes neither file", async () => {
  const f = await fixture();

  try {
    // eslint-disable-next-line typescript/promise-function-async -- mock returns a Promise; async would require a no-op await
    f.deps.delegate = () =>
      Promise.resolve({
        outcome: { status: "fail", cls: "config", detail: "Invalid launch" },
        invocations: [],
      });
    const result = await f.call();
    assert.equal(result.output.reason, "review-failed");

    for (const file of ["findings.md", "rulings.json"]) {
      assert.equal(
        fs.existsSync(path.join(f.directory, "round-1", file)),
        false,
        file
      );
    }
  } finally {
    f.cleanup();
  }
});

test("findings file: long review IDs and trailing notices retain both paths in the capped summary", async () => {
  const f = await fixture(false);

  try {
    const planName = `${"a".repeat(245)}.plan`;
    const review = `plan-${planName}`;
    assert.equal(Buffer.byteLength(review), 255);
    const plan = f.artifact(`${planName}.md`, fs.readFileSync(f.plan, "utf-8"));
    f.artifact(`${planName}.context.md`, CONTEXT_MAP);
    await f.add("bind", { spec: "mission.spec.md", plan: `${planName}.md` });
    const directory = path.join(f.session, ".state", "reviews", review);

    for (let round = 1; round <= 3; round += 1) {
      // eslint-disable-next-line typescript/promise-function-async -- mock returns a Promise; async would require a no-op await
      f.deps.delegate = () =>
        Promise.resolve({
          outcome: {
            status: "ok",
            text: report("§ Work", `Defect ${round}`, "MUST"),
            sessionId: null,
          },
          invocations: [],
        });
      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
      const result = await f.call("plan", plan);
      assert.equal(result.exit, 0, result.output.summary);
      assert.match(result.output.summary, /1 MUST/u);

      const { findings } = readJson(
        narrow(result.value, withFields({ path: text })).path,
        withFields({ findings: listOf(withFields({ id: text })) })
      );

      assert.equal(findings.length, 1, result.output.summary);

      if (round >= 2) {
        // Each round repeats an accepted MUST on one unit, so its rulings need a step-back outcome.
        // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
        await f.add("ruling", {
          subject: `step-back:${review}:${round}`,
          ruling: "patch",
          rationale: "The cause is local to one section",
        });
      }

      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
      await f.add("ruling", {
        subject: `review:${review}:${defined(findings[0]).id}`,
        ruling: "accepted",
        fix: "proposed",
        rationale: "Fix the defect",
      });
      fs.appendFileSync(plan, `\n## New work ${round}\nChanged.\n`);
    }

    await f.add("ruling", {
      subject: `review:${review}:R4-F001`,
      ruling: "accepted",
      fix: "proposed",
      rationale: "Fix the defect",
    });
    // eslint-disable-next-line typescript/promise-function-async -- mock returns a Promise; async would require a no-op await
    f.deps.delegate = (platform) =>
      Promise.resolve({
        outcome: {
          status: "ok",
          text:
            platform === "agy"
              ? JSON.stringify({
                  status: "BLOCKED",
                  reason: `Denied ${"x".repeat(170)}`,
                })
              : report("§ Work", "Defect four", "MUST"),
          resume: null,
          sessionId: null,
        },
        invocations: [],
      });
    const pendingFile = path.join(directory, "round-4", "pending.json");
    f.deps.hook = (point) => {
      if (point === "review:after-pending") {
        throw new Error("Interrupted after writing pending findings");
      }
    };

    const callResult11 = await f.call("plan", plan);

    assert.equal(callResult11.exit, 2);
    delete f.deps.hook;

    // Resume from saved evidence sized to stress each summary count and suffix.
    // eslint-disable-next-line typescript/no-unsafe-assignment -- test binds the untyped JSON/fixture surface for assertions; narrowing would not change assertions
    const pending = JSON.parse(fs.readFileSync(pendingFile, "utf-8"));
    // eslint-disable-next-line typescript/no-unsafe-assignment, typescript/no-unsafe-member-access -- test binds the untyped JSON/fixture surface for assertions; narrowing would not change assertions; test reads the untyped JSON/fixture surface under assertion; narrowing would not change assertions
    const first: Finding = pending.findings[0];
    // eslint-disable-next-line typescript/no-unsafe-member-access -- test reads the untyped JSON/fixture surface under assertion; narrowing would not change assertions
    pending.findings = (["MUST", "SHOULD", "CONSIDER"] as const).flatMap(
      (severity, group) =>
        Array.from({ length: 100 }, (_, i) => ({
          ...first,
          severity,
          id: `R4-F${String(group * 100 + i + 1).padStart(3, "0")}`,
          ...(group === 0 && {
            locus: "unresolved-locus: missing",
            origin: "fix-induced",
            recurrence: { of: "R3-F001" },
          }),
        }))
    );
    // eslint-disable-next-line typescript/no-unsafe-member-access -- test reads the untyped JSON/fixture surface under assertion; narrowing would not change assertions
    pending.failed = Array.from({ length: 100 }, (_, i) => ({
      slot: `agy[${i}]`,
      reason: "blocked",
    }));
    // eslint-disable-next-line typescript/no-unsafe-member-access -- test reads the untyped JSON/fixture surface under assertion; narrowing would not change assertions
    pending.repositoryChanges = [
      {
        paths: Array.from(
          { length: 5 },
          (_, i) => `src/${"p".repeat(220)}${i}`
        ),
      },
    ];
    fs.writeFileSync(pendingFile, JSON.stringify(pending));

    const result = await f.call("plan", plan);
    assert.equal(result.exit, 0, result.output.summary);

    const resultValue = narrow(
      result.value,
      withFields({
        budget: withFields({ state: text }),
        blocked: listOf(anything),
        repositoryChanges: listOf(withFields({ paths: listOf(text) })),
      })
    );

    assert.equal(resultValue.budget.state, "requires-ceiling-resolution");
    assert.match(
      result.output.summary,
      /100 MUST, 100 SHOULD, 100 CONSIDER, 300 recurrences, .*100 failed slots, 100 unresolved loci, 100 fix-induced/u
    );
    assert.ok(resultValue.blocked.length);
    assert.equal(defined(resultValue.repositoryChanges[0]).paths.length, 5);
    assert.ok(Buffer.byteLength(result.output.summary) <= SUMMARY_MAX_BYTES);
    const round = `.state/reviews/${review}/round-4`;
    assert.ok(
      result.output.summary.includes(
        `; findings ${round}/findings.md; rulings ${round}/rulings.json;`
      )
    );
  } finally {
    f.cleanup();
  }
});

// SECTION: Bookkeeping that must not depend on unrelated state

test("review round resumes a finalizing round after a deferred ruling but not after an accepted one", async () => {
  for (const [ruling, resumes] of [
    ["deferred", true],
    ["duplicate", true],
    ["accepted", false],
  ] as const) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
    const f = await fixture();

    try {
      // eslint-disable-next-line typescript/promise-function-async -- mock returns a Promise; async would require a no-op await
      f.deps.delegate = () =>
        Promise.resolve({
          outcome: {
            status: "ok",
            text: report("§ Work", "Writes overlap", "MUST"),
            sessionId: null,
          },
          invocations: [],
        });

      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
      const first = await f.call();
      assert.equal(first.exit, 0, JSON.stringify(first.output));
      fs.appendFileSync(f.plan, "\n## Fix\nChanged.\n");
      f.deps.hook = (point) => {
        if (point === "review:after-pending") {
          throw new Error("interrupt");
        }
      };

      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
      await f.call();
      delete f.deps.hook;

      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
      await f.add("ruling", {
        subject: "review:plan-work.plan:R1-F001",
        ruling,
        ...(ruling === "accepted" && { fix: "proposed" }),
        rationale: "Recorded",
      });

      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
      const second = await f.call();

      if (resumes) {
        assert.equal(
          second.exit,
          0,
          `${ruling}: ${JSON.stringify(second.output)}`
        );
      } else {
        assert.equal(second.output.reason, "target-moved", ruling);
      }
    } finally {
      f.cleanup();
    }
  }
});

test("code review without a bound plan names no literal undefined plan path", async () => {
  const f = await fixture();

  try {
    f.artifact("strategy.design.md", designSource());
    f.artifact("strategy.design.context.md", CONTEXT_MAP);
    await f.add("bind", {
      spec: "mission.spec.md",
      design: "strategy.design.md",
    });
    // eslint-disable-next-line typescript/promise-function-async -- mock returns a Promise; async would require a no-op await
    f.deps.run = (argv) => {
      const [, command] = argv;

      const stdout =
        {
          diff: "src.ts\0",
          "write-tree": "tree-id",
          "commit-tree": "snapshot-id",
        }[command ?? ""] ?? "";

      return Promise.resolve({
        exit: 0,
        stdout,
        stderr: "",
      });
    };

    // eslint-disable-next-line typescript/promise-function-async -- mock returns a Promise; async would require a no-op await
    f.deps.delegate = () =>
      Promise.resolve({
        outcome: {
          status: "ok",
          text: report("src.ts:L1", "The function returns a stale value"),
          sessionId: null,
        },
        invocations: [],
      });

    const result = await f.call("code", "worktree");
    assert.equal(result.exit, 0, JSON.stringify(result.output));

    const review = defined(
      fs
        .readdirSync(path.join(f.session, ".state/reviews"))
        .find((name) => name.startsWith("code-worktree-"))
    );

    const { units } = readJson(
      path.join(f.session, ".state/reviews", review, "round-1/findings.json"),
      withFields({ units: listOf(withFields({ unit: text })) })
    );

    assert.ok(units.length > 0);
    assert.ok(
      units.every(({ unit }) => unit !== "undefined"),
      JSON.stringify(units)
    );
  } finally {
    f.cleanup();
  }
});

const designContextOf = async (pinned: boolean, bindDesign: boolean) => {
  const f = await fixture();

  try {
    f.artifact("strategy.design.md", designSource());

    const body = taskPlan([["T1", "First", "Keep work recoverable."]]);

    fs.writeFileSync(
      f.plan,
      pinned
        ? body.replace(
            "# Work\n",
            "# Work\n\n> **Parent:** `strategy.design.md` · I01\n> **Decide:** none\n> **Risk:** low — fixture\n"
          )
        : body
    );
    await f.add("bind", {
      spec: "mission.spec.md",
      plan: "work.plan.md",
      ...(bindDesign && { design: "strategy.design.md" }),
    });
    await f.add("writer", {
      phase: "launched",
      task: "T1",
      path: ".state/worktrees/T1-1",
      base: {
        commit: "a".repeat(40),
        taskSection: `sha256:${"b".repeat(64)}`,
        seq: 1,
      },
    });
    await f.add("writer", {
      phase: "finished",
      task: "T1",
      launch: 1,
      candidate: "c".repeat(40),
    });
    // eslint-disable-next-line typescript/promise-function-async -- mock returns a Promise; async would require a no-op await
    f.deps.run = () =>
      Promise.resolve({ exit: 0, stdout: "src/t1.ts\0", stderr: "" });
    // eslint-disable-next-line typescript/promise-function-async -- mock returns a Promise; async would require a no-op await
    f.deps.delegate = (platform, request, mode) => {
      f.launches.push({ platform, request, mode });

      return Promise.resolve({
        outcome: { status: "ok", text: CLEAN, sessionId: null },
        invocations: [],
      });
    };

    const result = await f.call("code", "T1");
    assert.equal(result.exit, 0, JSON.stringify(result.output));

    return fs.readFileSync(defined(f.launches[0]).request.promptPath, "utf-8");
  } finally {
    f.cleanup();
  }
};

test("review prompts attach the pinned design increment and omit it when the plan pins none", async () => {
  const bound = await designContextOf(true, true);
  assert.match(bound, /### Approved technical-design context/u);
  assert.match(bound, /Increment I01 of `strategy\.design\.md`/u);
  assert.match(bound, /- Behaviour: I01 keeps work recoverable\./u);

  // The plan's own pin locates the design when the ledger binds none.
  assert.match(
    await designContextOf(true, false),
    /Approved technical-design context/u
  );
  assert.doesNotMatch(
    await designContextOf(false, true),
    /Approved technical-design context/u
  );
});

// SECTION: Omission of contrived low-impact findings

const rated = (
  tag: string,
  impact: string,
  trigger: string,
  locus: string,
  defect: string
) => ({
  impact,
  trigger,
  tag,
  locus,
  defect,
  proposedFix: `Repair ${defect}`,
});

const scripted = (
  f: Awaited<ReturnType<typeof fixture>>,
  textFor: (platform: string) => string | undefined
) => {
  f.deps.delegate = async (platform) => {
    await Promise.resolve();
    const reply = textFor(platform);

    return reply === undefined
      ? {
          outcome: { status: "fail", cls: "config", detail: "No reply" },
          invocations: [],
        }
      : {
          outcome: { status: "ok", text: reply, sessionId: null },
          invocations: [],
        };
  };
};

test("review run leaves contrived low-impact findings out of the adjudicated set and counts them", async () => {
  const f = await fixture();

  try {
    const reply = JSON.stringify({
      status: "FINDINGS",
      findings: [
        rated(
          "reliability",
          "minor",
          "contrived",
          "§ Alpha",
          "Alpha stale cache"
        ),
        rated(
          "reliability",
          "degrades",
          "realistic",
          "§ Beta",
          "Beta lost update"
        ),
        rated(
          "security",
          "degrades",
          "contrived",
          "§ Gamma",
          "Gamma odd header"
        ),
        rated(
          "maintainability",
          "minor",
          "contrived",
          "§ Delta",
          "Delta long helper"
        ),
        rated(
          "standards",
          "degrades",
          "contrived",
          "§ Epsilon",
          "Epsilon naming drift"
        ),
      ],
    });

    scripted(f, () => reply);
    const result = await f.call();
    assert.equal(result.exit, 0, JSON.stringify(result.output));

    const saved = narrow(
      f.read(1, "findings.json"),
      withFields({
        findings: listOf(withFields({ id: text, locus: text })),
        omitted: listOf(withFields({ id: text, locus: text })),
      })
    );

    assert.deepEqual(
      saved.findings.map(({ locus }) => locus),
      ["§ Beta", "§ Delta", "§ Epsilon"]
    );
    assert.deepEqual(
      saved.omitted.map(({ id, locus }) => ({ id, locus })),
      [
        { id: "R1-F001", locus: "§ Alpha" },
        { id: "R1-F003", locus: "§ Gamma" },
      ]
    );

    const markdown = fs.readFileSync(
      path.join(f.session, ".state/reviews/plan-work.plan/round-1/findings.md"),
      "utf-8"
    );

    assert.doesNotMatch(markdown, /Alpha|Gamma/u);
    assert.match(markdown, /Beta/u);

    const rulings = narrow(
      f.read(1, "rulings.json"),
      listOf(withFields({ data: withFields({ subject: text }) }))
    ).map((row) => row.data.subject);

    assert.deepEqual(rulings, [
      "review:plan-work.plan:R1-F002",
      "review:plan-work.plan:R1-F004",
      "review:plan-work.plan:R1-F005",
    ]);
    assert.equal(
      narrow(result.value, withFields({ findingsCount: numeric }))
        .findingsCount,
      3
    );
    assert.match(result.output.summary, /, 2 omitted[,;]/u);
  } finally {
    f.cleanup();
  }
});

test("review run settles a slot whose reply finding carries an extra key and warns with the key count", async () => {
  const f = await fixture();

  try {
    scripted(f, () =>
      JSON.stringify({
        status: "FINDINGS",
        findings: [
          {
            ...rated(
              "reliability",
              "degrades",
              "realistic",
              "§ Work",
              "Lost update"
            ),
            failure_scenario: "Two writers race on the same file",
          },
        ],
      })
    );

    const result = await f.call();
    assert.equal(result.exit, 0, JSON.stringify(result.output));

    const saved = narrow(
      f.read(1, "findings.json"),
      withFields({
        findings: listOf(withFields({ defect: text })),
        failed: listOf(anything),
        warnings: listOf(text),
      })
    );

    assert.equal(saved.failed.length, 0);

    assert.deepEqual(
      saved.findings.map(({ defect }) => defect),
      ["Lost update Two writers race on the same file"]
    );
    assert.ok(saved.warnings.length > 0);

    for (const warning of saved.warnings) {
      assert.match(
        warning,
        /^\S+: 1 unknown finding key dropped; any string value joined its finding's defect$/u
      );
      assert.doesNotMatch(warning, /failure_scenario/u);
    }

    const { warnings } = narrow(
      result.value,
      withFields({ warnings: listOf(text) })
    );

    assert.deepEqual(warnings, saved.warnings);
    assert.match(
      result.output.summary,
      /; warnings: \S+: 1 unknown finding key/u
    );
  } finally {
    f.cleanup();
  }
});

test("review run keeps a merged group when any duplicate is not contrived low-impact", async () => {
  const f = await fixture();

  try {
    const finding = (impact: string, trigger: string) =>
      JSON.stringify({
        status: "FINDINGS",
        findings: [
          rated("reliability", impact, trigger, "§ Work", "Shared write race"),
        ],
      });

    scripted(f, (platform) =>
      platform === "claude"
        ? finding("minor", "contrived")
        : finding("degrades", "realistic")
    );

    const result = await f.call();
    assert.equal(result.exit, 0, JSON.stringify(result.output));

    const saved = narrow(
      f.read(1, "findings.json"),
      withFields({
        findings: listOf(
          withFields({ id: text, trigger: text, sources: listOf(text) })
        ),
      })
    );

    assert.equal(saved.findings.length, 1);
    assert.equal(saved.findings[0]?.trigger, "contrived");
    assert.equal(saved.findings[0]?.sources.length, 2);
    assert.equal(
      Object.hasOwn(
        narrow(f.read(1, "findings.json"), withFields({ findings: anything })),
        "omitted"
      ),
      false
    );
    assert.doesNotMatch(result.output.summary, /omitted/u);
    assert.match(
      fs.readFileSync(
        path.join(
          f.session,
          ".state/reviews/plan-work.plan/round-1/findings.md"
        ),
        "utf-8"
      ),
      /Shared write race/u
    );
  } finally {
    f.cleanup();
  }
});

test("review run does not read a round with only omitted findings as unanswered", async () => {
  const f = await fixture();

  try {
    const first = await f.call();
    assert.equal(first.exit, 0);
    await f.add("ruling", {
      subject: "review:plan-work.plan:R1-F001",
      ruling: "accepted",
      fix: "proposed",
      rationale: "Fixed the race",
    });
    fs.appendFileSync(f.plan, "\n## New work\nChanged.\n");

    const omittedOnly = JSON.stringify({
      status: "FINDINGS",
      findings: [
        rated(
          "reliability",
          "minor",
          "contrived",
          "§ Work",
          "Alpha stale cache"
        ),
      ],
    });

    scripted(f, (platform) =>
      platform === "claude" ? omittedOnly : undefined
    );
    const second = await f.call();
    assert.equal(second.exit, 0, JSON.stringify(second.output));

    const saved = narrow(
      f.read(2, "findings.json"),
      withFields({
        findings: listOf(anything),
        omitted: listOf(anything),
        failed: listOf(anything),
        cause: withFields({ primary: text }),
      })
    );

    assert.equal(saved.findings.length, 0);
    assert.equal(saved.omitted.length, 1);
    assert.equal(saved.failed.length, 1);
    assert.equal(saved.cause.primary, "clean");
  } finally {
    f.cleanup();
  }
});

// SECTION: Refusals that must precede fan-out and publication

test("integration review refuses an unloadable bound plan before any reviewer launches", async () => {
  const f = await fixture();

  try {
    fs.writeFileSync(f.plan, taskPlan([["T1", "File", "Keeps work correct."]]));
    await f.add("bind", { spec: "mission.spec.md", plan: "work.plan.md" });

    const head = "a".repeat(40);

    await f.add("integrate", {
      phase: "opened",
      path: ".state/worktrees/integration",
      branch: "integration",
      base: head,
      dest: { path: f.root, branch: "main" },
    });
    await f.add("integrate", { phase: "done", task: "T1", commit: head });
    // eslint-disable-next-line typescript/promise-function-async -- mock returns a Promise; async would require a no-op await
    f.deps.run = (argv) =>
      Promise.resolve({
        exit: 0,
        stdout: argv[1] === "diff" ? "src/t1.ts\0" : head,
        stderr: "",
      });

    fs.writeFileSync(f.plan, "# Work\nNo task map.\n");

    const refused = await f.call("code", "integration");

    assert.equal(refused.exit, 4, JSON.stringify(refused.output));
    assert.equal(refused.output.reason, "lint-errors");
    assert.equal(f.launches.length, 0);

    fs.writeFileSync(f.plan, taskPlan([["T1", "File", "Keeps work correct."]]));
    await f.add("bind", { spec: "mission.spec.md", plan: "work.plan.md" });

    const accepted = await f.call("code", "integration");

    assert.equal(accepted.exit, 0, JSON.stringify(accepted.output));
    assert.ok(f.launches.length > 0);
  } finally {
    f.cleanup();
  }
});

test("a round whose target moves while it publishes appends no escalation", async () => {
  for (const move of [false, true]) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
    const f = await fixture();

    try {
      const ceiling = "ceiling:plan-work.plan:4";

      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
      await appendRecords(
        f.session,
        {
          kind: "escalation",
          by: "tool",
          key: ceiling,
          data: { id: ceiling, state: "open", summary: "ceiling 4 reached" },
        },
        f.deps
      );
      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
      await appendRecords(
        f.session,
        {
          kind: "escalation",
          by: "user",
          quote: "User decision",
          key: `${ceiling}:resolved`,
          data: {
            id: ceiling,
            state: "resolved",
            summary: "re-author: allow the rejection retry",
          },
        },
        f.deps
      );

      let confirming = false;

      f.deps.delegate = async (_platform, request) => {
        await Promise.resolve();

        const ids = [
          ...fs
            .readFileSync(request.promptPath, "utf-8")
            .matchAll(/Request ID: `(?<g4>[^`]+)`/gu),
        ].map((match) => defined(match[1]));

        return {
          outcome: {
            status: "ok",
            text: confirming
              ? JSON.stringify({
                  status: "CLEAN",
                  findings: [],
                  confirmations: ids.map((requestId) => ({
                    requestId,
                    decision: "disagree",
                    rationale: "The captured evidence still leaves the defect",
                  })),
                })
              : report("§ Work", "Writes overlap", "MUST"),
            sessionId: null,
          },
          invocations: [],
        };
      };

      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
      const first = await f.call();
      assert.equal(first.exit, 0);
      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
      await f.add("ruling", {
        subject: "review:plan-work.plan:R1-F001",
        ruling: "rejected",
        rationale: "Writes are isolated",
      });
      confirming = true;
      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
      const confirmation = await f.call();
      assert.equal(confirmation.exit, 0);

      if (move) {
        f.deps.hook = (point) => {
          if (point === "review:after-pending") {
            delete f.deps.hook;
            fs.appendFileSync(
              f.plan,
              "\n## Moved\nChanged while publishing.\n"
            );
          }
        };
      }

      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
      const third = await f.call();

      const opened = foldLedger(f.session).records.filter(
        (row) =>
          row.kind === "escalation" &&
          row.data["id"] === "rejection:plan-work.plan:R1-F001"
      );

      if (move) {
        assert.equal(third.output.reason, "target-moved");
        assert.equal(opened.length, 0);
      } else {
        assert.equal(third.exit, 0, JSON.stringify(third.output));
        assert.equal(opened.length, 1);
      }
    } finally {
      f.cleanup();
    }
  }
});
