import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";

import { readManifest } from "../../../skills/dispatch/scripts/lib/session.ts";
import { main } from "../../../skills/dispatch/scripts/toolkit/cli.ts";
import {
  appendRecords,
  foldLedger,
} from "../../../skills/dispatch/scripts/toolkit/ledger.ts";
import {
  loadPlan,
  taskSection,
} from "../../../skills/dispatch/scripts/toolkit/plan-view.ts";
import {
  defined,
  flag,
  jsonValue,
  listOf,
  narrow,
  numeric,
  optional,
  readJson,
  text,
  withFields,
} from "../../helpers/guards.ts";
import { CLEAN, fixture } from "../../helpers/review-fixture.ts";
import { gitModel } from "./helpers/git-model.ts";

type ReviewFixture = Awaited<ReturnType<typeof fixture>>;

const PendingRun = withFields({
  pending: listOf(withFields({ slot: text, replyPath: text })),
});

const ReviewResult = withFields({
  review: optional(text),
  round: optional(numeric),
  repositoryChanges: optional(
    listOf(withFields({ cwd: text, paths: listOf(text) }))
  ),
  repositoryCheck: optional(
    withFields({ state: text, reason: optional(text) })
  ),
});

const OpenChange = withFields({
  review: text,
  round: numeric,
  rerunPending: optional(flag),
});

const StatusShow = withFields({
  openRepositoryChanges: optional(listOf(OpenChange)),
});

const RoundFile = withFields({
  scope: text,
  roster: listOf(withFields({ slot: text, reserve: optional(flag) })),
  target: withFields({ base: text, head: text }),
  coverage: optional(text),
  coverageUse: optional(text),
});

const FindingsFile = withFields({
  failed: listOf(withFields({ slot: text })),
});

const CheckoutReport = withFields({ asOfSeq: numeric });

const writeConfig = (
  f: ReviewFixture,
  platforms: readonly string[],
  model: string,
  phase: { targets: number; rounds: number }
) => {
  fs.writeFileSync(
    path.join(f.deps.skillRoot, "config.jsonc"),
    JSON.stringify({
      reasoning: Object.fromEntries(
        platforms.map((platform) => [
          platform,
          { targets: [{ low: { model } }] },
        ])
      ),
      phases: {
        "code-review": {
          targets: { low: phase.targets },
          rounds: { low: phase.rounds },
        },
      },
    })
  );
};

const cleanDelegate = (f: ReviewFixture) => {
  f.deps.delegate = async (platform, request, mode) => {
    await Promise.resolve();
    f.launches.push({ platform, request, mode });

    return {
      outcome: { status: "ok", text: CLEAN, sessionId: null },
      invocations: [],
    };
  };
};

// A repository whose base commit holds the plan's file; the session directory is ignored, as in a host repository.
const modelRepository = (f: ReviewFixture) => {
  const git = gitModel([".scratch"]);
  f.deps.run = git.run;
  fs.mkdirSync(path.join(f.root, "src"), { recursive: true });
  fs.writeFileSync(path.join(f.root, "src/work.ts"), "initial\n");

  return { git, base: git.commit(f.root) };
};

// T1 holds one candidate commit in its own worktree, as `worktree create` and the submit step of `worktree land` leave it.
const submittedTask = async (f: ReviewFixture) => {
  const { git, base } = modelRepository(f);
  const relative = ".state/worktrees/T1-1";
  const worktree = path.join(f.session, relative);

  git.worktree(worktree, base);
  fs.writeFileSync(path.join(worktree, "src/work.ts"), "candidate\n");

  const candidate = git.commit(worktree);

  const section = taskSection(
    loadPlan(foldLedger(f.session), readManifest(f.session)),
    "T1"
  );

  await f.add("writer", {
    phase: "launched",
    task: "T1",
    path: relative,
    base: { commit: base, taskSection: section, seq: 1 },
  });
  await f.add("writer", {
    phase: "finished",
    task: "T1",
    launch: 1,
    candidate,
  });

  return git;
};

// The host platform claude reviews T1 natively, one voice per round.
const nativeTaskReview = async (rounds: number) => {
  const f = await fixture();

  writeConfig(f, ["claude"], "native-model", { targets: 1, rounds });
  f.deps.orchestrator = { platform: "claude", model: null };
  f.deps.liveness = { claude: true };
  cleanDelegate(f);
  await submittedTask(f);

  const run = async () => await f.call("code", "T1", "low");

  // Launch, settle the empty CLI wave, then answer every native slot CLEAN; `during` runs while the native voices work.
  const round = async (during = () => {}) => {
    const launched = await run();

    assert.equal(launched.output.reason, "native-pending");

    const waved = await run();

    assert.equal(waved.output.reason, "native-pending");
    during();

    for (const slot of narrow(waved.value, PendingRun).pending) {
      fs.writeFileSync(slot.replyPath, CLEAN);
    }

    const done = await run();

    assert.equal(done.exit, 0, JSON.stringify(done.output));

    return { ...done, result: narrow(done.value, ReviewResult) };
  };

  // The open report `status show` lists for the review, and for round `number` when given.
  const openReport = async (review: string, number?: number) => {
    f.lines.length = 0;
    await main(["status", "show", "--session", f.session], f.deps);

    const { openRepositoryChanges = [] } = narrow(
      readJson(defined(f.output().path), jsonValue),
      StatusShow
    );

    return openRepositoryChanges.find(
      (entry) =>
        entry.review === review &&
        (number === undefined || entry.round === number)
    );
  };

  const asOfSeq = (review: string) =>
    readJson(
      path.join(
        f.session,
        ".state/reviews",
        review,
        "round-1/gen-1/checkout-report.json"
      ),
      CheckoutReport
    ).asOfSeq;

  const note = async (by: "user" | "orchestrator", key: string) =>
    await appendRecords(
      f.session,
      {
        kind: "note",
        by,
        key,
        data: { text: by === "user" ? "rerun" : "explained" },
        ...(by === "user" && { quote: "Rerun after inspection" }),
      },
      f.deps
    );

  const edit = (source: string) => () => {
    fs.writeFileSync(path.join(f.root, "src/work.ts"), source);
  };

  return { f, round, openReport, asOfSeq, note, edit };
};

test("repository changes admit one rerun round at the cap and the whole-target rerun closes them", async () => {
  const { f, round, openReport, asOfSeq, note, edit } =
    await nativeTaskReview(1);

  try {
    const done = await round(edit("rerun edit\n"));

    assert.notEqual(
      done.result.repositoryChanges,
      undefined,
      JSON.stringify(done.value)
    );

    const review = defined(done.result.review, "review");
    const seq = asOfSeq(review);

    assert.notEqual(await openReport(review, 1), undefined);
    await note("user", `repository-rerun:${review}:1:${seq}`);

    const bound = await openReport(review, 1);

    assert.equal(bound?.rerunPending, true);

    const rerun = await round();

    assert.equal(rerun.result.round, 2);
    assert.equal(await openReport(review, 1), undefined);
  } finally {
    f.cleanup();
  }
});

test("repository changes stay open after an interruption between findings and the result file", async () => {
  const { f, round, openReport, asOfSeq, note, edit } =
    await nativeTaskReview(2);

  try {
    const done = await round(edit("interrupted change\n"));

    assert.notEqual(
      done.result.repositoryChanges,
      undefined,
      JSON.stringify(done.value)
    );

    const review = defined(done.result.review, "review");

    // The interruption loses the result file after the round saved its findings and checkout report.
    fs.rmSync(defined(done.output.path), { force: true });

    assert.notEqual(
      await openReport(review),
      undefined,
      "interrupted change stays open"
    );
    await note(
      "orchestrator",
      `repository-changes:${review}:1:${asOfSeq(review)}`
    );
    assert.equal(await openReport(review), undefined);
  } finally {
    f.cleanup();
  }
});

const PLATFORMS = ["claude", "codex", "opencode"];

// T1 is integrated into the open integration checkout; every platform is a CLI voice that answers CLEAN unless it fails.
const coverageReview = async (rounds: number) => {
  const f = await fixture();

  writeConfig(f, PLATFORMS, "fake", { targets: 3, rounds });
  f.deps.liveness = Object.fromEntries(
    PLATFORMS.map((platform) => [platform, true])
  );

  const { git, base } = modelRepository(f);
  const relative = ".state/worktrees/integration";
  const checkout = path.join(f.session, relative);

  git.worktree(checkout, base);
  fs.writeFileSync(path.join(checkout, "src/work.ts"), "first\n");

  const head = git.commit(checkout);

  await f.add("integrate", {
    phase: "opened",
    path: relative,
    branch: "integration",
    base,
    dest: { path: f.root, branch: "main" },
  });
  await f.add("integrate", { phase: "done", task: "T1", commit: head });

  const failing = new Set<string>();
  const calls: { platform: string; prompt: string }[] = [];

  f.deps.delegate = async (platform, request) => {
    await Promise.resolve();
    calls.push({
      platform,
      prompt: fs.readFileSync(request.promptPath, "utf-8"),
    });

    return failing.has(platform)
      ? {
          outcome: { status: "fail", cls: "auth", detail: "denied" },
          invocations: [],
        }
      : {
          outcome: { status: "ok", text: CLEAN, sessionId: null },
          invocations: [],
        };
  };

  const dir = (n: number) =>
    path.join(f.session, ".state/reviews/code-integration", `round-${n}`);

  const roundFile = (n: number) =>
    readJson(path.join(dir(n), "round.json"), RoundFile);

  return {
    f,
    failing,
    calls,
    review: async () => await f.call("code", "integration", "low"),
    round: roundFile,
    findings: (n: number) =>
      readJson(path.join(dir(n), "findings.json"), FindingsFile),
    targets: (n: number) =>
      roundFile(n)
        .roster.filter((slot) => slot.reserve !== true)
        .map((slot) => slot.slot)
        .toSorted(),
  };
};

test("open slot rerun selects whole-target scope and leaves narrowing unchanged once nothing is open", async () => {
  const t = await coverageReview(4);

  try {
    t.failing.add("claude");

    const first = await t.review();

    assert.equal(first.exit, 0, JSON.stringify(first.output));
    assert.deepEqual(
      t.findings(1).failed.map((reply) => reply.slot),
      ["claude[0]"]
    );
    t.failing.clear();
    t.calls.length = 0;

    const second = await t.review();

    assert.equal(second.exit, 0, JSON.stringify(second.output));

    const metadata = t.round(2);

    assert.equal(metadata.coverage, "open");
    assert.equal(metadata.coverageUse, undefined);
    assert.deepEqual(t.targets(2), ["claude[0]"]);
    assert.equal(
      metadata.scope,
      `Re-review round 2 (coverage) — changed paths: src/work.ts; comparison: ${metadata.target.base}..${metadata.target.head}`
    );
    assert.deepEqual(
      t.calls.map((call) => call.platform),
      ["claude"]
    );
    assert.ok(defined(t.calls[0], "call").prompt.includes(metadata.scope));

    const third = await t.review();

    assert.equal(third.exit, 0, JSON.stringify(third.output));
    assert.match(t.round(3).scope, /^Re-review round 3 \(narrowed\)/u);
    assert.equal(t.round(3).coverage, undefined);
  } finally {
    t.f.cleanup();
  }
});
