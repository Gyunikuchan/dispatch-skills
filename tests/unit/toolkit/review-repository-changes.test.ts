import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";

import {
  isRecord,
  parseJson,
} from "../../../skills/dispatch/scripts/lib/json.ts";
import { main } from "../../../skills/dispatch/scripts/toolkit/cli.ts";
import { admission } from "../../../skills/dispatch/scripts/toolkit/findings.ts";
import {
  appendRecords,
  foldLedger,
} from "../../../skills/dispatch/scripts/toolkit/ledger.ts";
import {
  defined,
  narrow,
  readJson,
  withFields,
  text,
  optional,
} from "../../helpers/guards.ts";
import {
  CLEAN,
  MUST_FINDING,
  PendingRun,
  ReviewResult,
  answer,
  answerWith,
  nativeTask,
  reviewName,
} from "./helpers/review-model-fixture.ts";

type Task = Awaited<ReturnType<typeof nativeTask>>;

const paths = (result: ReturnType<typeof narrowResult>) =>
  (result.repositoryChanges ?? []).flatMap((entry) => entry.paths);

const narrowResult = (value: unknown) => narrow(value, ReviewResult);

/** One native round that ends with `reply`, with `source` written over the root file while the voices work. */
const completeRound = async (t: Task, source: string, reply = CLEAN) => {
  await t.launch();

  const waved = await t.wave();

  t.edit(source);
  answer(waved, reply);

  return await t.finish();
};

test("repository changes report an unavailable check and keep replies when the task worktree is absent", async () => {
  const t = await nativeTask(2);

  try {
    await t.launch();

    const waved = await t.wave();

    fs.rmSync(t.worktree, { recursive: true, force: true });
    answer(waved);

    const done = await t.finish();

    assert.equal(done.result.repositoryCheck?.state, "unavailable");
    assert.equal(done.result.repositoryCheck?.reason, "Absent task worktree");
    assert.equal(done.result.repositoryChanges, undefined);

    const persisted = readJson(
      defined(done.result.path, "path"),
      withFields({ repositoryCheck: withFields({ state: text }) })
    );

    assert.equal(persisted.repositoryCheck.state, "unavailable");
  } finally {
    t.close();
  }
});

test("repository changes list edits from a native-only round", async () => {
  const t = await nativeTask(2, true);

  try {
    const launched = await t.launch();

    assert.equal(narrow(launched.value, PendingRun).pending.length, 1);
    assert.ok(!("cliWave" in narrow(launched.value, isRecord)));
    t.edit("native-only edit\n");
    answer(launched);

    const done = await t.finish();

    assert.ok(paths(done.result).includes("src/work.ts"));
  } finally {
    t.close();
  }
});

test("repository changes keep review-failed and name paths for an all-failed round", async () => {
  const t = await nativeTask(2);

  try {
    answerWith(t.f, "fail");
    await t.launch();

    const waved = await t.wave();

    t.edit("change before all-failed\n");
    answer(waved, "INVALID REPORT");

    const failed = await t.run();

    assert.equal(
      failed.output.reason,
      "review-failed",
      JSON.stringify(failed.output)
    );
    assert.match(failed.output.summary, /src\/work\.ts/u);

    const review = reviewName(waved);

    assert.ok(
      (t.checkoutReport(review).repositoryChanges ?? [])
        .flatMap((entry) => entry.paths)
        .includes("src/work.ts")
    );

    const listed = await t.openPaths();

    assert.ok(listed.includes("src/work.ts"));
  } finally {
    t.close();
  }
});

const captureFailure = async (
  mode: "missing-worktree" | "corrupt-baseline"
) => {
  const t = await nativeTask(2);

  try {
    if (mode === "missing-worktree") {
      fs.rmSync(t.worktree, { recursive: true, force: true });
    }

    await t.launch();

    const waved = await t.wave();

    if (mode === "corrupt-baseline") {
      t.edit("edit before corrupt baseline\n");
      fs.writeFileSync(t.baselineFile(reviewName(waved)), "null");
    }

    answer(waved);

    const done = await t.finish();

    assert.equal(done.result.repositoryCheck?.state, "unavailable", mode);
    assert.equal(done.result.repositoryChanges, undefined, mode);
  } finally {
    t.close();
  }
};

test("repository changes report unavailable when the baseline capture fails and keep replies", async () => {
  await captureFailure("missing-worktree");
  await captureFailure("corrupt-baseline");
});

const denied = () => {
  throw Object.assign(new Error("denied"), { code: "EACCES" });
};

// path.relative ignores the drive-letter case that a canonical path may differ in on Windows.
const isTarget = (candidate: unknown, target: string) =>
  text(candidate) && path.relative(candidate, target) === "";

// Each mode fails one read of the edited file while the round captures the checkout.
const readFailures: [
  mode: string,
  patch: (t: TestContext, target: string) => () => void,
][] = [
  [
    "stat",
    (t, target) => {
      const orig = fs.lstatSync;

      const stat = t.mock.method(
        fs,
        "lstatSync",
        (...args: Parameters<typeof orig>) => {
          const [targetPath] = args;

          if (isTarget(targetPath, target)) {
            denied();
          }

          return orig(...args);
        }
      );

      return () => {
        stat.mock.restore();
      };
    },
  ],
  [
    "read",
    (t, target) => {
      const orig = fs.openSync;

      // The content fingerprint streams through openSync; readFileSync is left alone so the failure is the fingerprint's.
      const open = t.mock.method(
        fs,
        "openSync",
        (...args: Parameters<typeof orig>) => {
          const [targetPath] = args;

          if (isTarget(targetPath, target)) {
            denied();
          }

          return orig(...args);
        }
      );

      return () => {
        open.mock.restore();
      };
    },
  ],
  [
    "readlink",
    (t, target) => {
      const origLstat = fs.lstatSync;
      const origLink = fs.readlinkSync;

      const stat = t.mock.method(
        fs,
        "lstatSync",
        (...args: Parameters<typeof origLstat>) => {
          const [targetPath] = args;

          if (isTarget(targetPath, target)) {
            return {
              isSymbolicLink: () => true,
              isDirectory: () => false,
              mode: 0,
            } satisfies {
              isSymbolicLink: () => boolean;
              isDirectory: () => boolean;
              mode: number;
            };
          }

          return origLstat(...args);
        }
      );

      const link = t.mock.method(
        fs,
        "readlinkSync",
        (...args: Parameters<typeof origLink>) => {
          const [targetPath] = args;

          if (isTarget(targetPath, target)) {
            denied();
          }

          return origLink(...args);
        }
      );

      return () => {
        link.mock.restore();
        stat.mock.restore();
      };
    },
  ],
];

test("repository changes report an unavailable check and keep replies when a stat, read or readlink of the checkout fails", async (t) => {
  // Modes share the global fs mocks, so a parallel restore would drop another mode's patch.
  for (const [mode, patch] of readFailures) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- sequential modes keep each fs patch isolated
    const task = await nativeTask(2);

    try {
      // oxlint-disable-next-line eslint/no-await-in-loop -- one task per mode
      await task.launch();

      // oxlint-disable-next-line eslint/no-await-in-loop -- one task per mode
      const waved = await task.wave();

      task.edit(`edit for ${mode}\n`);
      answer(waved);

      const restore = patch(t, path.join(task.f.root, "src/work.ts"));

      // oxlint-disable-next-line eslint/no-await-in-loop -- one task per mode
      const done = await (async () => {
        try {
          return await task.finish();
        } finally {
          restore();
        }
      })();

      assert.equal(done.result.repositoryCheck?.state, "unavailable", mode);
      assert.equal(done.result.repositoryChanges, undefined, mode);
    } finally {
      task.close();
    }
  }
});

test("repository changes stay open after an interrupted failed check until a closing note exists", async () => {
  const t = await nativeTask(2);

  try {
    await t.launch();

    const waved = await t.wave();

    fs.rmSync(t.worktree, { recursive: true, force: true });
    answer(waved);

    const done = await t.finish();

    assert.notEqual(done.result.repositoryCheck, undefined);
    // The interruption loses the result file after the round saved its checkout report.
    fs.rmSync(defined(done.output.path), { force: true });

    assert.equal(await t.hasOpenCheck(), true);
  } finally {
    t.close();
  }
});

test("repository changes keep rerunPending through an interrupted rerun round", async () => {
  const t = await nativeTask(1);

  try {
    const done = await completeRound(t, "rerun interrupt edit\n");
    const review = defined(done.result.review, "review");

    await t.note(
      "user",
      "rerun",
      review,
      1,
      defined(t.checkoutReport(review).asOfSeq, "asOfSeq")
    );
    await t.launch();

    const pending = await t.entry(review);

    assert.equal(pending?.rerunPending, true);

    const waved = await t.wave();

    answer(waved);

    const redone = await t.finish();

    assert.equal(redone.result.round, 2);
    assert.equal(await t.entry(review), undefined);
  } finally {
    t.close();
  }
});

test("repository changes refuse a rerun at the ceiling but keep the report open", async () => {
  const t = await nativeTask(1);

  try {
    const rerunNote = async (review: string, round: number) =>
      await t.note(
        "user",
        "rerun",
        review,
        round,
        defined(t.checkoutReport(review, round).asOfSeq, "asOfSeq")
      );

    const first = await completeRound(t, "ceiling edit one\n");
    const review = defined(first.result.review, "review");

    await rerunNote(review, 1);

    const second = await completeRound(t, "ceiling edit two\n");

    assert.equal(second.result.round, 2);
    await rerunNote(review, 2);

    const third = await completeRound(
      t,
      "ceiling edit three\n",
      JSON.stringify(MUST_FINDING)
    );

    assert.equal(third.result.round, 3);
    await appendRecords(
      t.f.session,
      {
        kind: "ruling",
        by: "orchestrator",
        key: "accept-ceiling",
        data: {
          subject: `review:${review}:R3-F001`,
          ruling: "accepted",
          fix: "proposed",
          rationale: "Fix accepted",
        },
      },
      t.f.deps
    );
    await rerunNote(review, 3);

    const refused = await t.run();

    assert.equal(
      refused.output.reason,
      "review-ceiling",
      JSON.stringify(refused.output)
    );

    const kept = await t.entry(review, 3);

    assert.equal(kept?.rerunPending, true);

    // The summary tail is the resolution record; the user's option, evidence and quote stay to fill.
    const tail = defined(
      /; skeleton (?<record>\{.*\})$/u.exec(refused.output.summary)?.groups?.[
        "record"
      ],
      "skeleton tail"
    );

    const skeleton = parseJson(tail);

    assert.ok(isRecord(skeleton) && isRecord(refused.value));
    assert.deepEqual(skeleton, refused.value["skeleton"]);
    assert.deepEqual(skeleton, {
      kind: "escalation",
      by: "user",
      quote: "",
      key: `ceiling:${review}:3:resolved`,
      data: {
        id: `ceiling:${review}:3`,
        state: "resolved",
        summary: "<re-author|upgrade-review|extend|relax-split>: <evidence>",
      },
    });

    const recordFile = path.join(t.f.session, "ceiling-resolution.json");

    const append = async (record: unknown) => {
      fs.writeFileSync(recordFile, JSON.stringify(record));
      t.f.lines.length = 0;

      const exit = await main(
        ["ledger", "append", recordFile, "--session", t.f.session],
        t.f.deps
      );

      return { exit, output: t.f.output() };
    };

    const unedited = await append(skeleton);

    assert.equal(unedited.exit, 1, JSON.stringify(unedited.output));
    assert.equal(unedited.output.reason, "user-only");

    const filled = await append({
      ...skeleton,
      quote: "Re-author it and run one more round",
      data: {
        id: `ceiling:${review}:3`,
        state: "resolved",
        summary: "re-author: the fix keeps failing review",
      },
    });

    assert.equal(filled.exit, 0, JSON.stringify(filled.output));

    const resumed = await t.run();

    assert.notEqual(
      resumed.output.reason,
      "review-ceiling",
      JSON.stringify(resumed.output)
    );
  } finally {
    t.close();
  }
});

test("repository changes carry the baseline across a superseded round", async () => {
  const carried = await nativeTask(2);

  try {
    const launched = await carried.launch();

    // A native-first-only roster has no CLI work: one wait, one consume call.
    assert.equal(narrow(launched.value, PendingRun).cliWave, "done");

    const review = reviewName(launched);

    carried.edit("edit before supersede\n");
    fs.appendFileSync(carried.f.spec, "\nSupersede trigger\n");

    const superseded = await carried.wave();

    const gen1 = parseJson(
      fs.readFileSync(carried.baselineFile(review, 1), "utf-8")
    );

    const gen2 = carried.baselineFile(review, 2);

    assert.ok(fs.existsSync(gen2), "carried baseline exists");
    assert.deepEqual(parseJson(fs.readFileSync(gen2, "utf-8")), gen1);
    answer(superseded);

    const done = await carried.finish();

    assert.ok(paths(done.result).includes("src/work.ts"));
  } finally {
    carried.close();
  }

  const lost = await nativeTask(2);

  try {
    const launched = await lost.launch();
    const review = reviewName(launched);

    fs.rmSync(lost.baselineFile(review, 1));
    fs.appendFileSync(lost.f.spec, "\nSupersede trigger\n");

    const superseded = await lost.wave();

    const gen2 = readJson(
      lost.baselineFile(review, 2),
      withFields({ state: text, reason: optional(text) })
    );

    assert.equal(
      gen2.state,
      "unavailable",
      "a predecessor that launched a native voice but lost its baseline carries unavailable"
    );
    assert.match(
      defined(gen2.reason, "reason"),
      /missing after native launch/u
    );
    answer(superseded);

    const done = await lost.finish();

    assert.equal(done.result.repositoryCheck?.state, "unavailable");
    assert.equal(done.result.repositoryChanges, undefined);
  } finally {
    lost.close();
  }
});

test("a reused round number keeps a later report open and admits a whole-target rerun", async () => {
  const later = await nativeTask(1);

  try {
    const done = await completeRound(later, "rerun edit\n");

    assert.notEqual(done.result.repositoryChanges, undefined);

    const review = defined(done.result.review, "review");
    const roundDir = later.roundDirectory(review);
    const firstSeq = defined(later.checkoutReport(review).asOfSeq, "asOfSeq");

    await later.note("orchestrator", "changes", review, 1, firstSeq);

    const closeSeq = defined(
      foldLedger(later.f.session).records.findLast(
        (row) =>
          row.kind === "note" &&
          row.key === `repository-changes:${review}:1:${firstSeq}`
      ),
      "note"
    ).seq;

    assert.equal(
      await later.entry(review),
      undefined,
      "the acknowledged report stays closed"
    );

    // A later report under the reused round number stays open; the rerun note names it.
    const laterSeq = closeSeq + 1;

    fs.mkdirSync(path.join(roundDir, "gen-9"), { recursive: true });
    fs.writeFileSync(
      path.join(roundDir, "gen-9", "checkout-report.json"),
      JSON.stringify({
        repositoryChanges: [{ cwd: later.f.root, paths: ["src/work.ts"] }],
        asOfSeq: laterSeq,
      })
    );
    await later.note("user", "rerun", review, 1, laterSeq);

    const open = await later.entry(review);

    assert.equal(open?.rerunPending, true, JSON.stringify(open));

    const rerun = await later.launch();

    assert.equal(
      narrowResult(rerun.value).round,
      2,
      "the rerun grant admits round 2 above the cap"
    );

    const round2 = later.roundFile(review, 2);

    assert.ok(round2.scope.startsWith("Full review"), round2.scope);
    assert.deepEqual(
      round2.roster
        .filter((slot) => slot.reserve !== true)
        .map((slot) => slot.slot),
      ["claude[0]"]
    );
  } finally {
    later.close();
  }

  const equal = await nativeTask(1);

  try {
    const done = await completeRound(equal, "rerun edit\n");

    assert.notEqual(done.result.repositoryChanges, undefined);

    const review = defined(done.result.review, "review");
    const firstSeq = defined(equal.checkoutReport(review).asOfSeq, "asOfSeq");

    await equal.note("orchestrator", "changes", review, 1, firstSeq);

    const closeSeq = defined(
      foldLedger(equal.f.session).records.findLast(
        (row) =>
          row.kind === "note" &&
          row.key === `repository-changes:${review}:1:${firstSeq}`
      ),
      "note"
    ).seq;

    // No ledger record lands between the closing note and the later report:
    // the report carries the note's own sequence and still stays open.
    const gen9 = path.join(equal.roundDirectory(review), "gen-9");

    fs.mkdirSync(gen9, { recursive: true });
    fs.writeFileSync(
      path.join(gen9, "checkout-report.json"),
      JSON.stringify({
        repositoryChanges: [{ cwd: equal.f.root, paths: ["src/work.ts"] }],
        asOfSeq: closeSeq,
      })
    );

    const open = await equal.entry(review);

    assert.ok(
      open !== undefined && open.rerunPending !== true,
      "an equal-seq later report stays open"
    );
    await equal.note("user", "rerun", review, 1, closeSeq);

    const bound = await equal.entry(review);

    assert.equal(bound?.rerunPending, true);

    const rerun = await equal.launch();

    assert.equal(
      narrowResult(rerun.value).round,
      2,
      "the equal-seq report admits the rerun grant"
    );
  } finally {
    equal.close();
  }
});

test("a retry after all-failed uses no host CLI and keeps the first report until a closing note", async () => {
  const t = await nativeTask(2);

  try {
    answerWith(t.f, "fail");
    await t.launch();

    const waved = await t.wave();
    const review = reviewName(waved);

    t.edit("change before all-failed\n");
    answer(waved, "INVALID REPORT");

    const failed = await t.run();

    assert.equal(failed.output.reason, "review-failed");

    // Restore the changed path, then retry: the new compare is clean, but the first unacknowledged report must stay open.
    t.edit("initial\n");

    const retry = await t.run();

    assert.equal(
      retry.output.reason,
      "review-failed",
      JSON.stringify(retry.output)
    );

    const kept = t.checkoutReport(review);

    assert.ok(
      (kept.repositoryChanges ?? [])
        .flatMap((entry) => entry.paths)
        .includes("src/work.ts")
    );

    const survivors = await t.openPaths();

    assert.ok(
      survivors.includes("src/work.ts"),
      "the first report survives a clean retry"
    );

    // Recovering the CLI changes nothing: the host CLI never runs for the host platform.
    answerWith(t.f, CLEAN);

    const done = await t.run();

    assert.equal(
      done.output.reason,
      "review-failed",
      JSON.stringify(done.output)
    );
    assert.notEqual(
      await t.entry(review),
      undefined,
      "the failed report stays open after a clean success"
    );
    await t.note(
      "orchestrator",
      "changes",
      review,
      1,
      defined(kept.asOfSeq, "asOfSeq")
    );
    assert.equal(
      await t.entry(review),
      undefined,
      "a closing note clears the retained report"
    );
  } finally {
    t.close();
  }
});

test("a quoted rerun for an all-failed report starts a fresh whole-target round", async () => {
  const t = await nativeTask(2);

  try {
    answerWith(t.f, "fail");
    await t.launch();

    const waved = await t.wave();
    const review = reviewName(waved);

    t.edit("change before all-failed\n");
    answer(waved, "INVALID REPORT");

    const failed = await t.run();

    assert.equal(failed.output.reason, "review-failed");
    await t.note(
      "user",
      "rerun",
      review,
      1,
      defined(t.checkoutReport(review).asOfSeq, "asOfSeq")
    );

    const rerun = await t.launch();

    assert.equal(narrowResult(rerun.value).round, 2);

    const round2 = t.roundFile(review, 2);

    assert.ok(round2.scope.startsWith("Full review"), round2.scope);
    assert.deepEqual(
      round2.roster
        .filter((slot) => slot.reserve !== true)
        .map((slot) => slot.slot),
      ["claude[0]"]
    );

    // The failed report stays open with rerunPending until the rerun completes.

    const waiting = await t.entry(review);

    assert.equal(waiting?.rerunPending, true);
    answerWith(t.f, CLEAN);

    const rewaved = await t.wave();

    answer(rewaved);
    await t.finish();
    assert.equal(
      await t.entry(review),
      undefined,
      "the failed report clears once its rerun finalizes"
    );
  } finally {
    t.close();
  }
});

const bindNotes = async (stale: boolean) => {
  const t = await nativeTask(1);

  try {
    const done = await completeRound(t, "covered edit\n");
    const review = defined(done.result.review, "review");
    const seqA = defined(t.checkoutReport(review).asOfSeq, "asOfSeq");

    // A later generation reports again under the reused round number.
    await t.f.add("level", { level: "low" });

    const seqB = foldLedger(t.f.session).lastSeq;

    assert.ok(
      seqB > seqA,
      "the later report carries a distinct later identity"
    );

    const gen9 = path.join(t.roundDirectory(review), "gen-9");

    fs.mkdirSync(gen9, { recursive: true });
    fs.writeFileSync(
      path.join(gen9, "checkout-report.json"),
      JSON.stringify({
        repositoryChanges: [{ cwd: t.f.root, paths: ["src/other.ts"] }],
        asOfSeq: seqB,
      })
    );
    await t.note("orchestrator", "changes", review, 1, seqB);
    await t.note("user", "rerun", review, 1, stale ? seqB : seqA);

    const open = defined(await t.entry(review), "open");

    assert.equal(
      open.reportSeq,
      seqA,
      "the open entry binds the remaining report"
    );

    const { budget } = admission(
      t.f.session,
      foldLedger(t.f.session),
      review,
      1
    );

    if (stale) {
      assert.equal(open.rerunPending, undefined);
      assert.equal(budget.state, "requires-continuation");

      const refused = await t.run();

      assert.equal(
        refused.output.reason,
        "round-cap",
        JSON.stringify(refused.output)
      );
    } else {
      assert.equal(open.rerunPending, true);
      assert.equal(budget.nextRound, 2);
      assert.equal(budget.state, "allowed");

      const rerun = await t.launch();

      assert.equal(narrowResult(rerun.value).round, 2);
    }
  } finally {
    t.close();
  }
};

test("quoted and stale rerun notes bind only the open report", async () => {
  await bindNotes(false);
  await bindNotes(true);
});

test("an all-failed round surfaces a checkout write failure instead of a quiet review-failed", async (t) => {
  const task = await nativeTask(2);

  try {
    answerWith(task.f, "fail");
    await task.launch();

    const waved = await task.wave();

    task.edit("change before all-failed\n");
    answer(waved, "INVALID REPORT");

    // A persistence failure must stay explicit: the thrown review-failed names the unwritten report instead of implying durable repository evidence.
    const realOpen = fs.openSync;

    const write = t.mock.method(
      fs,
      "openSync",
      (...args: Parameters<typeof realOpen>) => {
        const [targetPath] = args;

        if (text(targetPath) && targetPath.includes("checkout-report")) {
          throw new Error("injected checkout-report write failure");
        }

        return realOpen(...args);
      }
    );

    const failed = await (async () => {
      try {
        return await task.run();
      } finally {
        write.mock.restore();
      }
    })();

    assert.equal(
      failed.output.reason,
      "review-failed",
      JSON.stringify(failed.output)
    );
    assert.match(failed.output.summary, /checkout report unavailable/u);
    assert.match(
      failed.output.summary,
      /injected checkout-report write failure/u
    );
    assert.match(failed.output.summary, /Every review slot failed/u);
    assert.match(failed.output.summary, /src\/work\.ts/u);
    assert.equal(
      fs.existsSync(
        path.join(
          task.roundDirectory(reviewName(waved)),
          "gen-1/checkout-report.json"
        )
      ),
      false,
      "no report is durable"
    );
  } finally {
    task.close();
  }
});

test("an all-failed round keeps an ignored failure report visible", async () => {
  const t = await nativeTask(2);

  try {
    answerWith(t.f, "fail");
    await t.launch();

    const waved = await t.wave();

    answer(waved, "INVALID REPORT");

    // A report that matches no saved attempt is ignored, but the all-failed result still names it.
    t.f.lines.length = 0;

    await main(
      [
        "review",
        "run",
        "T1",
        "--kind",
        "code",
        "--level",
        "low",
        "--native-failed",
        "stale[0]#m9=voice gone",
        "--session",
        t.f.session,
        "--host",
        "claude",
      ],
      t.f.deps
    );

    const output = t.f.output();

    assert.equal(output.reason, "review-failed", JSON.stringify(output));
    assert.match(output.summary, /ignored reports: stale\[0\]#m9/u);
  } finally {
    t.close();
  }
});
