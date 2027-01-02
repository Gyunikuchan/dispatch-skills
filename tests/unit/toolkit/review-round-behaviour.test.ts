import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";

import { writeDb } from "../../../skills/dispatch/scripts/lib/session-db.ts";
import { artifactHash } from "../../../skills/dispatch/scripts/toolkit/artifacts.ts";
import { appendRecords } from "../../../skills/dispatch/scripts/toolkit/ledger-append.ts";
import { foldLedger } from "../../../skills/dispatch/scripts/toolkit/ledger.ts";
import { SUMMARY_MAX_BYTES } from "../../../skills/dispatch/scripts/toolkit/output.ts";
import { planOf, withHeader } from "../../helpers/artifacts.ts";
import { gitId } from "../../helpers/git-id.ts";
import {
  anything,
  defined,
  listOf,
  narrow,
  optional,
  numeric,
  jsonObject,
  readJson,
  text,
  withFields,
} from "../../helpers/guards.ts";
import {
  recordOpened,
  recordBound,
  launchedWriter,
  finishedWriter,
  recordLanded,
} from "../../helpers/ledger-setup.ts";
import { scriptDelegate, failReply } from "../../helpers/reporting-delegate.ts";
import {
  CLEAN,
  CONTEXT_MAP,
  designSource,
  fixture,
  report,
  taskPlan,
  requestIds,
  confirmReply,
  reviewConfig,
} from "../../helpers/review-fixture.ts";
import type { ReviewFixture } from "../../helpers/review-fixture.ts";
import { expectCall } from "../../helpers/session-call.ts";
import { findingsJsonOf } from "../../helpers/session-results.ts";
import { oneReviewer } from "./helpers/review-rounds.ts";
import { leaseNames, patchManifest } from "./helpers/session.ts";

test("a round saves one finding with both sources and the next prompt lists its ruling as settled", async () => {
  const f = await fixture();

  const reviewedSource = fs.readFileSync(f.plan, "utf-8");
  const first = await f.call();
  assert.equal(first.exit, 0);

  const { findings } = narrow(
    f.read(1, "findings.json"),
    withFields({
      findings: listOf(withFields({ id: text, sources: listOf(text) })),
    })
  );

  assert.deepEqual(
    findings.map(({ id, sources }) => [id, sources.toSorted()]),
    [["R1-F001", ["agy[0]", "claude[0]"]]]
  );
  assert.equal(
    fs.readFileSync(
      path.join(f.directory, "round-1/target.snapshot.md"),
      "utf-8"
    ),
    reviewedSource
  );
  assert.match(
    narrow(first.value, withFields({ counts: text })).counts,
    /1 SHOULD/u
  );
  await f.add("ruling", {
    subject: "review:plan-work.plan:R1-F001",
    ruling: "accepted",
    fix: "proposed",
    rationale: "Fixed the race",
  });
  fs.appendFileSync(f.plan, "\n## New work\nChanged.\n");
  const second = await f.call();

  assert.equal(second.exit, 0);

  const prompt = fs.readFileSync(
    defined(f.launches.at(-1)).request.promptPath,
    "utf-8"
  );

  assert.match(prompt, /changed: New work/u);
  assert.match(prompt, /accepted \(new\): Fixed the race/u);
});

test("a plan review is refused at an unapproved level and skipped at a zero-round level", async () => {
  const f = await fixture();

  const refused = await f.call("plan", f.plan, "max");

  assert.equal(refused.output.reason, "level-unapproved");
  assert.equal(f.launches.length, 0);

  const low = await f.call("plan", f.plan, "low");

  assert.equal(low.exit, 0);
  assert.deepEqual(low.value, { skipped: true, level: "low" });
  assert.equal(f.launches.length, 0);
  assert.equal(fs.existsSync(path.join(f.directory, "round-1")), false);
});

test("a round whose every slot fails publishes no findings", async () => {
  const f = await fixture();

  f.caller.host = null;
  scriptDelegate(f, () => failReply("config", "Invalid launch"));
  const result = await f.call();
  assert.equal(result.exit, 2);
  assert.equal(result.output.reason, "review-failed");

  for (const file of ["findings.json", "findings.md", "rulings.json"]) {
    assert.equal(
      fs.existsSync(path.join(f.directory, "round-1", file)),
      false,
      file
    );
  }
});

// Any Git call rejects in this fixture, so a check that ran would report
// repositoryCheck unavailable.
const unchecked = async (f: ReviewFixture, value: unknown) => {
  const result = narrow(value, withFields({ review: text }));

  assert.ok(!("repositoryChanges" in result), JSON.stringify(result));
  assert.ok(!("repositoryCheck" in result), JSON.stringify(result));

  const { value: raw } = await expectCall(f, 0, ["status", "show"]);

  const status = narrow(raw, withFields({}));

  assert.ok(!("openRepositoryChanges" in status), "no open report");
};

test("a cli-only round that a target edit supersedes carries no baseline", async () => {
  const f = await fixture();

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
});

test("review rounds see a ruling appended during fan-out and a hook write through the cached ledger", async () => {
  for (const point of ["fanout:after-slot", "review:after-pending"]) {
    const f = await fixture();

    scriptDelegate(f, () => report("§ Work", "A blocking defect", "MUST"));

    const subject = "review:plan-work.plan:R1-F001";
    const first = await f.call();
    assert.equal(first.exit, 0, first.output.summary);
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

    const second = await f.call();
    assert.equal(second.output.reason, "target-moved", point);
    assert.equal(
      fs.existsSync(path.join(f.directory, "round-2/findings.json")),
      false,
      `${point}: a moved ruling publishes nothing`
    );
  }
});

test("a round interrupted after its slots settle launches only the slot whose reply is gone", async () => {
  const f = await fixture();

  let crash = true;
  f.deps.hook = (point) => {
    if (point === "fanout:after-slot" && crash) {
      crash = false;
      throw new Error("Interrupted");
    }
  };

  const interrupted = await f.call();

  assert.equal(interrupted.exit, 2);
  const count = f.launches.length;
  delete f.deps.hook;
  const slots = path.join(f.directory, "round-1/gen-1/slots");
  fs.unlinkSync(path.join(slots, defined(fs.readdirSync(slots)[0])));
  const resumed = await f.call();

  assert.equal(resumed.exit, 0);
  assert.equal(f.launches.length, count + 1);
});

test("a target or spec that moves during fan-out is refused and the next call reviews it in a new generation", async () => {
  for (const moved of ["plan", "spec"]) {
    const f = await fixture();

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

    const result = await f.call();
    assert.equal(result.output.reason, "target-moved");
    assert.equal(
      fs.existsSync(path.join(f.directory, "round-1/findings.json")),
      false
    );

    const gen1 = fs.readdirSync(path.join(f.directory, "round-1/gen-1/slots"));

    if (moved === "spec") {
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
  }
});

const integratedTask = async (files: string) => {
  const f = await fixture();

  fs.writeFileSync(
    f.plan,
    planOf(
      [
        {
          id: "T1",
          title: "First",
          criteria: ["SC1"],
          files: ["[NEW] src/first.ts"],
        },
      ],
      { checks: ["node check"] }
    )
  );
  await f.add("writer", launchedWriter("T1"));
  await f.add("writer", finishedWriter("T1", "c".repeat(40)));
  f.deps.run = async () => {
    await Promise.resolve();

    return { exit: 0, stdout: files, stderr: "" };
  };

  return f;
};

test("a task review prompt carries the raw task section alone, and keeps findings on every changed file", async () => {
  const f = await integratedTask("src/first.ts\0src/second.ts\0");

  scriptDelegate(f, (platform) =>
    report(platform === "claude" ? "src/first.ts:L1" : "src/second.ts:L1")
  );

  const result = await f.call("code", "T1");
  assert.equal(result.exit, 0);

  const prompt = fs.readFileSync(
    defined(f.launches[0]).request.promptPath,
    "utf-8"
  );

  const summary = defined(
    defined(prompt.split("- Task: ")[1]).split("\n- Spec Path:")[0]
  );

  assert.equal(
    summary,
    "### T1 — First\n#### [NEW] src/first.ts\n- Purpose: implements behavior.\n\n- [SC1] First works (REQ-1 · check)"
  );

  const { findings } = readJson(
    findingsJsonOf(f.session, result.value),
    withFields({ findings: listOf(withFields({ locus: text })) })
  );

  assert.deepEqual(
    findings.map(({ locus }) => locus),
    ["src/first.ts:L1", "src/second.ts:L1"]
  );
});

test("a task review refuses when a design binds during its fan-out", async () => {
  const f = await integratedTask("src/first.ts\0");

  f.artifact("strategy.design.md", "# Strategy\n");
  let rebind = true;
  scriptDelegate(f, async () => {
    if (rebind) {
      rebind = false;
      await recordBound(f, {
        spec: "mission.spec.md",
        design: "strategy.design.md",
      });
    }

    return CLEAN;
  });

  const moved = await f.call("code", "T1");
  assert.equal(moved.exit, 4);
  assert.equal(moved.output.reason, "lint-errors");
});

test("each reviewer's prompt opens with another finding family", async () => {
  const f = await integratedTask("src/first.ts\0");

  scriptDelegate(f, () => CLEAN);

  const result = await f.call("code", "T1");

  assert.equal(result.exit, 0);

  const families = f.launches.map(
    ({ request }) =>
      defined(
        /^- \*\*(?<family>[^*]+)\*\* —/mu.exec(
          fs.readFileSync(request.promptPath, "utf-8")
        )
      )[1]
  );

  assert.equal(families.length, 2);
  assert.equal(new Set(families).size, 2, families.join(", "));
});

test("review rounds hold an exclusive lease while a run is in flight", async () => {
  const f = await fixture();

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

  scriptDelegate(f, async () => {
    started();
    await held;

    return CLEAN;
  });

  f.deps.isAlive = () => true;

  const first = expectCall(f, 0, [
    "review",
    "run",
    f.plan,
    "--kind",
    "plan",
    "--host",
    "opencode",
  ]);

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
  await first;
  assert.deepEqual(leaseNames(f.session), []);
});

test("a late native reply to a superseded generation is ignored and the new generation stays pending", async () => {
  const n = await fixture();

  reviewConfig(n, { platforms: { codex: { native: ["native"] } } });
  n.deps.liveness = {};
  n.caller.host = "codex";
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
});

test("review run refuses a live lease owner and takes over a dead one", async () => {
  const f = await fixture();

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
});

const underfillFixture = async () => {
  const f = await fixture();
  reviewConfig(f, {
    platforms: {
      codex: { native: ["native"] },
      agy: ["fake"],
      copilot: { native: ["other"] },
    },
  });
  f.caller.host = "codex";

  return f;
};

const underfilled = {
  host: "codex",
  configured: 2,
  resolved: 2,
  excluded: ["copilot"],
};

test("review native-pending and resumed final results report and retain underfill for excluded native-only platforms", async () => {
  const f = await underfillFixture();

  const pending = await f.call();
  assert.equal(pending.exit, 4);
  assert.equal(pending.output.reason, "native-pending");
  assert.deepEqual(
    narrow(pending.value, withFields({ underfill: anything })).underfill,
    underfilled
  );

  // The resumed run keeps the roster that it started with, so this change must not reach it.
  reviewConfig(f, {
    platforms: {
      codex: { native: ["native"] },
      agy: ["fake"],
    },
  });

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
});

test("review run summary lists first findings by severity", async () => {
  const f = await fixture();

  const rating = {
    MUST: { impact: "blocks", trigger: "realistic" },
    SHOULD: { impact: "degrades", trigger: "realistic" },
    CONSIDER: { impact: "minor", trigger: "realistic" },
  } as const;

  const finding = (severity: keyof typeof rating, i: number) => ({
    ...rating[severity],
    tag: "reliability",
    // Loci long enough to push the result past the printed limit, so the summary prints.
    locus: `Loose – ${i} – ${"x".repeat(400)}`,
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

  const text = JSON.stringify({ status: "FINDINGS", findings });
  // Unmatched loci do not merge across reviewers, so one reviewer answers.
  scriptDelegate(f, oneReviewer(text));
  const first = await f.call();
  assert.equal(first.exit, 0, JSON.stringify(first));
  assert.notEqual(first.output.path, null, JSON.stringify(first.value));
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
});

test("review run reports native-pending for the recorded host when env carries no platform marker", async () => {
  const f = await fixture();

  reviewConfig(f, {
    platforms: { copilot: { native: ["native-a", "native-b"] } },
  });
  patchManifest(f.session, { host: "copilot" });
  f.caller.host = null;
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
});

test("findings file: completed review writes raw Markdown and a JSON template beside findings.json", async () => {
  const f = await fixture();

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

  const markdown = fs.readFileSync(path.join(f.session, findingsFile), "utf-8");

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
});

test("findings file: long review IDs and trailing notices retain both paths in the capped summary", async () => {
  const f = await fixture(false);

  const planName = `${"a".repeat(245)}.plan`;
  const review = `plan-${planName}`;
  assert.equal(Buffer.byteLength(review), 255);
  const plan = f.artifact(`${planName}.md`, fs.readFileSync(f.plan, "utf-8"));
  f.artifact(`${planName}.context.md`, CONTEXT_MAP);
  await f.add("bind", { spec: "mission.spec.md", plan: `${planName}.md` });
  const directory = path.join(f.session, ".state", "reviews", review);

  scriptDelegate(f, (platform) =>
    platform === "agy"
      ? JSON.stringify({
          status: "BLOCKED",
          reason: `Denied ${"x".repeat(170)}`,
        })
      : report("§ Work", "Defect", "MUST")
  );
  const pendingFile = path.join(directory, "round-1", "pending.json");
  f.deps.hook = (point) => {
    if (point === "review:after-pending") {
      throw new Error("Interrupted after writing pending findings");
    }
  };

  const interrupted = await f.call("plan", plan);

  assert.equal(interrupted.exit, 2);
  delete f.deps.hook;

  // Resume from saved evidence sized to stress each summary count and suffix.
  const pending = readJson(
    pendingFile,
    withFields({ findings: listOf(withFields({})) })
  );

  const [first] = pending.findings;

  const findings = (["MUST", "SHOULD", "CONSIDER"] as const).flatMap(
    (severity, group) =>
      Array.from({ length: 100 }, (_, i) => ({
        ...first,
        severity,
        id: `R1-F${String(group * 100 + i + 1).padStart(3, "0")}`,
        ...(group === 0 && {
          locus: "unresolved-locus: missing",
          origin: "fix-induced",
          recurrence: { of: "R1-F001" },
        }),
      }))
  );

  const failed = Array.from({ length: 100 }, (_, i) => ({
    slot: `agy[${i}]`,
    reason: "blocked",
  }));

  const repositoryChanges = [
    {
      paths: Array.from({ length: 5 }, (_, i) => `src/${"p".repeat(220)}${i}`),
    },
  ];

  fs.writeFileSync(
    pendingFile,
    JSON.stringify({ ...pending, findings, failed, repositoryChanges })
  );

  const result = await f.call("plan", plan);
  assert.equal(result.exit, 0, result.output.summary);

  const resultValue = narrow(
    result.value,
    withFields({
      blocked: listOf(anything),
      repositoryChanges: listOf(withFields({ paths: listOf(text) })),
    })
  );

  assert.match(
    result.output.summary,
    /100 MUST, 100 SHOULD, 100 CONSIDER, 100 recurrences, .*100 failed slots, 100 unresolved loci, 100 fix-induced/u
  );
  assert.ok(resultValue.blocked.length);
  assert.equal(defined(resultValue.repositoryChanges[0]).paths.length, 5);
  assert.ok(Buffer.byteLength(result.output.summary) <= SUMMARY_MAX_BYTES);
  const round = `.state/reviews/${review}/round-1`;
  assert.ok(
    result.output.summary.includes(
      `; findings ${round}/findings.md; rulings ${round}/rulings.json;`
    )
  );
});

// SECTION: Bookkeeping that must not depend on unrelated state

test("review round resumes a finalizing round after a deferred ruling but not after an accepted one", async () => {
  for (const [ruling, resumes] of [
    ["deferred", true],
    ["duplicate", true],
    ["accepted", false],
  ] as const) {
    const f = await fixture();

    scriptDelegate(f, () => report("§ Work", "Writes overlap", "MUST"));

    const first = await f.call();
    assert.equal(first.exit, 0, JSON.stringify(first.output));
    fs.appendFileSync(f.plan, "\n## Fix\nChanged.\n");
    f.deps.hook = (point) => {
      if (point === "review:after-pending") {
        throw new Error("interrupt");
      }
    };

    await f.add("ruling", {
      subject: "review:plan-work.plan:R1-F001",
      ruling: "deferred",
      rationale: "Later",
    });
    await f.call();
    delete f.deps.hook;

    await f.add("ruling", {
      subject: "review:plan-work.plan:R1-F001",
      ruling,
      ...(ruling === "accepted" && { fix: "proposed" }),
      rationale: "Recorded",
    });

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
  }
});

test("code review without a bound plan names no literal undefined plan path", async () => {
  const f = await fixture();

  f.artifact("strategy.design.md", designSource());
  f.artifact("strategy.design.context.md", CONTEXT_MAP);
  await recordBound(f, {
    spec: "mission.spec.md",
    design: "strategy.design.md",
  });
  f.deps.run = (argv) => {
    const [, command] = argv;

    const stdout =
      {
        diff: "src.ts\0",
        "rev-parse": gitId("head-id"),
        "write-tree": gitId("tree-id"),
        "commit-tree": gitId("snapshot-id"),
      }[command ?? ""] ?? "";

    return Promise.resolve({
      exit: 0,
      stdout,
      stderr: "",
    });
  };

  scriptDelegate(f, () =>
    report("src.ts:L1", "The function returns a stale value")
  );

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
});

const designRound = async (
  pinned: boolean,
  bindDesign: boolean,
  prepare?: (root: string) => void
) => {
  const f = await fixture();

  f.artifact("strategy.design.md", designSource());

  const body = taskPlan([["T1", "First", "Keep work recoverable."]]);

  fs.writeFileSync(
    f.plan,
    pinned ? withHeader(body, { parent: "`strategy.design.md` · I01" }) : body
  );
  await f.add("bind", {
    spec: "mission.spec.md",
    plan: "work.plan.md",
    ...(bindDesign && { design: "strategy.design.md" }),
  });
  await f.add("writer", launchedWriter("T1"));
  await f.add("writer", finishedWriter("T1", "c".repeat(40)));
  f.deps.run = () =>
    Promise.resolve({ exit: 0, stdout: "src/t1.ts\0", stderr: "" });
  scriptDelegate(f, () => CLEAN);

  prepare?.(f.root);
  const result = await f.call("code", "T1");
  assert.equal(result.exit, 0, JSON.stringify(result.output));

  return {
    warning: narrow(result.value, withFields({ warning: optional(text) }))
      .warning,
    prompt: fs.readFileSync(defined(f.launches[0]).request.promptPath, "utf-8"),
  };
};

test("review prompts attach the pinned design increment and omit it when the plan pins none", async () => {
  const { prompt: bound } = await designRound(true, true);
  assert.match(bound, /### Approved technical-design context/u);
  assert.match(bound, /Increment I01 of `strategy\.design\.md`/u);
  assert.match(bound, /- Behaviour: I01 behaviour is implemented\./u);

  // The plan's own pin locates the design when the ledger binds none.
  const unbound = await designRound(true, false);
  assert.match(unbound.prompt, /Approved technical-design context/u);

  const unpinned = await designRound(false, true);
  assert.doesNotMatch(unpinned.prompt, /Approved technical-design context/u);
});

test("a code review whose pinned design is gone still runs and warns that its reviewers lack the design", async () => {
  const { warning, prompt } = await designRound(true, false, (root) => {
    fs.rmSync(path.join(root, "strategy.design.md"));
  });

  assert.match(
    defined(warning),
    /^pinned design strategy\.design\.md cannot be read; the reviewers get no design context for I01/u
  );
  assert.doesNotMatch(prompt, /Approved technical-design context/u);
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

test("review run leaves contrived low-impact findings out of the adjudicated set and counts them", async () => {
  const f = await fixture();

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
      rated("security", "degrades", "contrived", "§ Gamma", "Gamma odd header"),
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

  scriptDelegate(f, () => reply);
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
    narrow(result.value, withFields({ findingsCount: numeric })).findingsCount,
    3
  );
  assert.match(
    narrow(result.value, withFields({ counts: text })).counts,
    /, 2 omitted[,;]/u
  );
});

test("review run settles a slot whose reply finding carries an extra key and warns with the key count", async () => {
  const f = await fixture();

  scriptDelegate(f, () =>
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
});

const finding = (impact: string, trigger: string) =>
  JSON.stringify({
    status: "FINDINGS",
    findings: [
      rated("reliability", impact, trigger, "§ Work", "Shared write race"),
    ],
  });

test("review run keeps a merged group when any duplicate is not contrived low-impact", async () => {
  const f = await fixture();

  scriptDelegate(f, (platform) =>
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
      path.join(f.session, ".state/reviews/plan-work.plan/round-1/findings.md"),
      "utf-8"
    ),
    /Shared write race/u
  );
});

test("review run does not read a round with only omitted findings as unanswered", async () => {
  const f = await fixture();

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
      rated("reliability", "minor", "contrived", "§ Work", "Alpha stale cache"),
    ],
  });

  scriptDelegate(f, (platform) =>
    platform === "claude" ? omittedOnly : failReply("config", "No reply")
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
});

// SECTION: Refusals that must precede fan-out and publication

test("integration review refuses a lint-failing bound plan before any reviewer launches and runs once it passes", async () => {
  const f = await fixture();

  fs.writeFileSync(f.plan, taskPlan([["T1", "File", "Keeps work correct."]]));
  await recordBound(f, { spec: "mission.spec.md", plan: "work.plan.md" });

  const head = "a".repeat(40);

  await recordOpened(f, head);
  await recordLanded(f, "T1", head);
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
  await recordBound(f, { spec: "mission.spec.md", plan: "work.plan.md" });

  const accepted = await f.call("code", "integration");

  assert.equal(accepted.exit, 0, JSON.stringify(accepted.output));
  assert.ok(f.launches.length > 0);
});

test("a round whose target moves while it publishes appends no escalation", async () => {
  for (const move of [false, true]) {
    const f = await fixture();

    const ceiling = "ceiling:plan-work.plan:4";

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

    scriptDelegate(f, (_platform, request) =>
      confirming
        ? confirmReply(requestIds(request), "disagree")
        : report("§ Work", "Writes overlap", "MUST")
    );

    const first = await f.call();
    assert.equal(first.exit, 0);
    await f.add("ruling", {
      subject: "review:plan-work.plan:R1-F001",
      ruling: "rejected",
      rationale: "Writes are isolated",
    });
    confirming = true;
    const confirmation = await f.call();
    assert.equal(confirmation.exit, 0);

    if (move) {
      f.deps.hook = (point) => {
        if (point === "review:after-pending") {
          delete f.deps.hook;
          fs.appendFileSync(f.plan, "\n## Moved\nChanged while publishing.\n");
        }
      };
    }

    const third = await f.call();

    const opened = foldLedger(f.session).records.filter(
      (row) =>
        row.kind === "escalation" &&
        row.data.id === "rejection:plan-work.plan:R1-F001"
    );

    if (move) {
      assert.equal(third.output.reason, "target-moved");
      assert.equal(opened.length, 0);
    } else {
      assert.equal(third.exit, 0, JSON.stringify(third.output));
      assert.equal(opened.length, 1);
    }
  }
});

// SECTION: Findings without a ruling

const twoFindings = (f: ReviewFixture) => {
  scriptDelegate(f, (platform) =>
    report("§ Work", platform === "agy" ? "Writes overlap" : "Reads stall")
  );
};

const ruleFirstRound = async (f: ReviewFixture, id: string) =>
  await f.add("ruling", {
    subject: `review:plan-work.plan:${id}`,
    ruling: "deferred",
    rationale: "Later",
  });

test("a new round is refused until every finding of the last round has a ruling", async () => {
  const f = await fixture();

  twoFindings(f);
  const result1 = await f.call();

  assert.equal(result1.exit, 0);
  await ruleFirstRound(f, "R1-F001");
  fs.appendFileSync(f.plan, "\n## Fix\nChanged.\n");
  f.launches.length = 0;
  const refused = await f.call();

  assert.equal(refused.exit, 4, JSON.stringify(refused.output));
  assert.equal(refused.output.reason, "findings-pending");
  assert.match(refused.output.summary, /R1-F002/u);
  assert.doesNotMatch(refused.output.summary, /R1-F001/u);
  assert.equal(f.launches.length, 0);
  assert.equal(fs.existsSync(path.join(f.directory, "round-2")), false);

  await ruleFirstRound(f, "R1-F002");
  const run = await f.call();

  assert.equal(run.exit, 0, JSON.stringify(run.output));
  assert.ok(f.launches.length > 0);
});

// A finding added to the finished round 1 is one that no ruling names.
const addUnruled = (f: ReviewFixture) => {
  const file = path.join(f.directory, "round-1/findings.json");
  const saved = readJson(file, withFields({ findings: listOf(jsonObject) }));
  const [first] = saved.findings;

  fs.writeFileSync(
    file,
    JSON.stringify({
      ...saved,
      findings: [...saved.findings, { ...first, id: "R1-F009" }],
    })
  );
};

test("a new round is refused while a finding of an older round has no ruling", async () => {
  const f = await fixture();

  scriptDelegate(f, () => report("§ Work", "Note", "CONSIDER"));
  const first = await f.call();
  assert.equal(first.exit, 0);
  await ruleFirstRound(f, "R1-F001");
  fs.appendFileSync(f.plan, "\n## Fix\nChanged.\n");
  scriptDelegate(f, () => CLEAN);
  const second = await f.call();
  assert.equal(second.exit, 0);
  addUnruled(f);
  fs.appendFileSync(f.plan, "\nChanged again.\n");
  const refused = await f.call();

  assert.equal(refused.output.reason, "findings-pending");
  assert.match(refused.output.summary, /R1-F009.*round-1\/rulings\.json/u);
  assert.equal(fs.existsSync(path.join(f.directory, "round-3")), false);
});

test("an interrupted round still runs while a finding of the round before has no ruling", async () => {
  const f = await fixture();

  scriptDelegate(f, () => report("§ Work", "Note", "CONSIDER"));
  const result2 = await f.call();

  assert.equal(result2.exit, 0);
  await ruleFirstRound(f, "R1-F001");
  fs.appendFileSync(f.plan, "\n## Fix\nChanged.\n");
  f.deps.hook = (point) => {
    if (point === "review:after-pending") {
      throw new Error("interrupt");
    }
  };

  await f.call();
  delete f.deps.hook;
  addUnruled(f);
  const resumed = await f.call();

  assert.equal(resumed.exit, 0, JSON.stringify(resumed.output));
});

test("a native-pending round still runs while a finding of the round before has no ruling", async () => {
  const f = await fixture();

  reviewConfig(f, { platforms: { codex: { native: ["native"] } } });
  f.deps.liveness = {};
  f.caller.host = "codex";
  const launched = await f.call();

  const [{ replyPath } = { replyPath: "" }] = narrow(
    launched.value,
    withFields({ pending: listOf(withFields({ replyPath: text })) })
  ).pending;

  fs.writeFileSync(replyPath, report("§ Work", "Note", "CONSIDER"));
  const result3 = await f.call();

  assert.equal(result3.exit, 0);
  await ruleFirstRound(f, "R1-F001");
  fs.appendFileSync(f.plan, "\n## Fix\nChanged.\n");
  const result4 = await f.call();

  assert.equal(result4.output.reason, "native-pending");
  addUnruled(f);
  const resumed = await f.call();

  assert.equal(resumed.output.reason, "native-pending");
});

test("a user-quoted rerun runs while a finding has no ruling", async () => {
  const f = await fixture();

  twoFindings(f);
  const result5 = await f.call();

  assert.equal(result5.exit, 0);
  fs.mkdirSync(path.join(f.directory, "round-1/gen-1"), { recursive: true });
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
  const rerun = await f.call();

  assert.equal(rerun.exit, 0, JSON.stringify(rerun.output));
  assert.ok(fs.existsSync(path.join(f.directory, "round-2/round.json")));
});

test("symbol extraction starts distinct-file git show reads concurrently and preserves symbols", async () => {
  const f = await integratedTask("src/first.ts\0src/second.ts\0");

  let inFlight = 0;
  let maxInFlight = 0;
  let bothStarted!: () => void;

  // oxlint-disable-next-line promise/avoid-new -- deferred barrier proves both git show calls overlap.
  const ready = new Promise<void>((resolve) => {
    bothStarted = resolve;
  });

  const sources = new Map([
    ["src/first.ts", "export function alpha() {\n  return 1;\n}\n"],
    ["src/second.ts", "export function beta() {\n  return 2;\n}\n"],
  ]);

  f.deps.run = async (argv) => {
    if (argv[1] === "show") {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);

      if (inFlight >= 2) {
        bothStarted();
      }

      const spec = argv[2] ?? "";
      const file = spec.slice(spec.indexOf(":") + 1);

      await ready;

      inFlight -= 1;

      return { exit: 0, stdout: sources.get(file) ?? "", stderr: "" };
    }

    return { exit: 0, stdout: "src/first.ts\0src/second.ts\0", stderr: "" };
  };

  scriptDelegate(f, (platform) =>
    report(
      platform === "claude" ? "src/first.ts:L2" : "src/second.ts:L2",
      "Returns stale value"
    )
  );

  const result = await f.call("code", "T1");
  assert.equal(result.exit, 0, JSON.stringify(result.output));
  assert.equal(maxInFlight, 2);

  const { findings } = readJson(
    findingsJsonOf(f.session, result.value),
    withFields({ findings: listOf(withFields({ locus: text, symbol: text })) })
  );

  assert.deepEqual(
    findings
      .map(({ locus, symbol }) => [locus, symbol] as const)
      .toSorted(([left], [right]) => left.localeCompare(right)),
    [
      ["src/first.ts:L2", "alpha"],
      ["src/second.ts:L2", "beta"],
    ]
  );
});
