import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import { readManifest } from "../../../../skills/dispatch/scripts/lib/session.ts";
import { main } from "../../../../skills/dispatch/scripts/toolkit/cli.ts";
import { foldLedger } from "../../../../skills/dispatch/scripts/toolkit/ledger.ts";
import {
  loadPlan,
  taskSection,
} from "../../../../skills/dispatch/scripts/toolkit/plan-view.ts";
import { appendOne } from "../../../helpers/append-one.ts";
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
} from "../../../helpers/guards.ts";
import { CLEAN, fixture } from "../../../helpers/review-fixture.ts";
import { gitModel } from "./git-model.ts";

export { CLEAN } from "../../../helpers/review-fixture.ts";

export type ReviewFixture = Awaited<ReturnType<typeof fixture>>;

export const PLATFORMS = ["claude", "codex", "opencode"];

export const MUST_FINDING = {
  status: "FINDINGS",
  findings: [
    {
      impact: "blocks",
      trigger: "realistic",
      tag: "correctness",
      locus: "src/work.ts:L1",
      defect: "The file returns an invalid result",
      proposedFix: "Return the expected result",
    },
  ],
};

const RepoChange = withFields({ cwd: text, paths: listOf(text) });

export const PendingRun = withFields({
  cliWave: optional(text),
  review: optional(text),
  pending: listOf(withFields({ slot: text, replyPath: text })),
});

export const ReviewResult = withFields({
  path: optional(text),
  review: optional(text),
  round: optional(numeric),
  repositoryChanges: optional(listOf(RepoChange)),
  repositoryCheck: optional(
    withFields({ state: text, reason: optional(text) })
  ),
});

const OpenChange = withFields({
  review: text,
  round: numeric,
  reportSeq: optional(numeric),
  rerunPending: optional(flag),
  repositoryChanges: optional(listOf(RepoChange)),
  repositoryCheck: optional(withFields({ state: text })),
});

const StatusShow = withFields({
  openRepositoryChanges: optional(listOf(OpenChange)),
});

export const RoundFile = withFields({
  scope: text,
  roster: listOf(withFields({ slot: text, reserve: optional(flag) })),
  target: withFields({ base: text, head: text }),
  coverage: optional(text),
  coverageUse: optional(text),
  narrowed: optional(flag),
});

export const FindingsFile = withFields({
  failed: listOf(withFields({ slot: text })),
});

export const CheckoutReport = withFields({
  asOfSeq: optional(numeric),
  repositoryChanges: optional(listOf(RepoChange)),
});

const Attempt = withFields({ slot: text, seq: numeric, wholeTarget: flag });

export const writeConfig = (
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

/** Every launch answers with `reply`, or fails with an auth error when `reply` is `"fail"`. */
export const answerWith = (f: ReviewFixture, reply: string) => {
  f.deps.delegate = async (platform, request, mode) => {
    await Promise.resolve();
    f.launches.push({ platform, request, mode });

    return reply === "fail"
      ? {
          outcome: { status: "fail", cls: "auth", detail: "denied" },
          invocations: [],
        }
      : {
          outcome: { status: "ok", text: reply, sessionId: null },
          invocations: [],
        };
  };
};

const writeFiles = (dir: string, files: Readonly<Record<string, string>>) => {
  for (const [name, content] of Object.entries(files)) {
    const file = path.join(dir, name);

    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
  }
};

/**
 * A repository whose base commit holds the plan's file; the session directory is
 * ignored, as in a host repository. A throw for an unmodelled Git command is kept in
 * `unmodelled`, because the review catches Git failures and reports them as an
 * unavailable check, so a missing model command would otherwise pass a test unseen.
 */
export const modelRepository = (
  f: ReviewFixture,
  files?: Readonly<Record<string, string>>
) => {
  const git = gitModel([".scratch"]);
  const unmodelled: string[] = [];

  f.deps.run = async (argv, options) => {
    try {
      return await git.run(argv, options);
    } catch (error) {
      if (error instanceof Error && error.message.startsWith("Unmodelled")) {
        unmodelled.push(error.message);
      }

      throw error;
    }
  };

  writeFiles(f.root, files ?? { "src/work.ts": "initial\n" });

  return { git, base: git.commit(f.root), unmodelled };
};

const TASK_PATH = ".state/worktrees/T1-1";

/** T1 holds one candidate commit in its own worktree, as `worktree create` and the submit step of `worktree land` leave it. */
export const submittedTask = async (f: ReviewFixture) => {
  const { git, base, unmodelled } = modelRepository(f);
  const worktree = path.join(f.session, TASK_PATH);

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
    path: TASK_PATH,
    base: { commit: base, taskSection: section, seq: 1 },
  });
  await f.add("writer", {
    phase: "finished",
    task: "T1",
    launch: 1,
    candidate,
  });

  return { git, unmodelled, worktree };
};

/** Writes `reply` to every pending native slot of a call result. */
export const answer = (waved: { value: unknown }, reply = CLEAN) => {
  for (const slot of narrow(waved.value, PendingRun).pending) {
    fs.writeFileSync(slot.replyPath, reply);
  }
};

export const reviewName = (result: { value: unknown }) =>
  defined(narrow(result.value, ReviewResult).review, "review");

const reviewsDirectory = (f: ReviewFixture) =>
  path.join(f.session, ".state/reviews");

/**
 * The host platform claude reviews T1 natively with one voice per round. `launch`, `wave`
 * and `finish` are the three calls of a round: start the native voices, settle the empty CLI
 * wave, then consume the replies the test wrote.
 */
export const nativeTask = async (rounds: number, nativeOnly = false) => {
  const f = await fixture();

  if (nativeOnly) {
    // A native-only platform has no CLI mode: any delegate call fails the test.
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
          "code-review": { targets: { low: 1 }, rounds: { low: rounds } },
        },
      })
    );
    f.deps.orchestrator = { platform: "codex", model: null };
    f.deps.liveness = {};
    f.deps.delegate = async () => {
      await Promise.resolve();

      throw new Error("native-only must not call cli");
    };
  } else {
    writeConfig(f, ["claude"], "native-model", { targets: 1, rounds });
    f.deps.orchestrator = { platform: "claude", model: null };
    f.deps.liveness = { claude: true };
    answerWith(f, CLEAN);
  }

  const { git, unmodelled, worktree } = await submittedTask(f);

  const run = async () => await f.call("code", "T1", "low");

  const launch = async () => {
    const launched = await run();

    assert.equal(
      launched.output.reason,
      "native-pending",
      JSON.stringify(launched.output)
    );

    return launched;
  };

  const wave = async () => {
    const waved = await run();

    assert.equal(
      waved.output.reason,
      "native-pending",
      JSON.stringify(waved.output)
    );

    return waved;
  };

  const finish = async () => {
    const done = await run();

    assert.equal(done.exit, 0, JSON.stringify(done.output));

    return { ...done, result: narrow(done.value, ReviewResult) };
  };

  /** Writes `source` over T1's file in the repository root, as an edit made while the native voices work. */
  const edit = (source: string) => {
    fs.writeFileSync(path.join(f.root, "src/work.ts"), source);
  };

  const roundDirectory = (review: string, round = 1) =>
    path.join(reviewsDirectory(f), review, `round-${round}`);

  const checkoutReport = (review: string, round = 1, generation = 1) =>
    readJson(
      path.join(
        roundDirectory(review, round),
        `gen-${generation}/checkout-report.json`
      ),
      CheckoutReport
    );

  const baselineFile = (review: string, generation = 1) =>
    path.join(
      roundDirectory(review),
      `gen-${generation}/checkout-baseline.json`
    );

  const roundFile = (review: string, round: number) =>
    readJson(path.join(roundDirectory(review, round), "round.json"), RoundFile);

  /** The open reports `status show` lists. */
  const open = async () => {
    f.lines.length = 0;
    await main(["status", "show", "--session", f.session], f.deps);

    return (
      narrow(readJson(defined(f.output().path), jsonValue), StatusShow)
        .openRepositoryChanges ?? []
    );
  };

  const entry = async (review: string, round = 1) => {
    const rows = await open();

    return rows.find((row) => row.review === review && row.round === round);
  };

  const openPaths = async () => {
    const rows = await open();

    return rows
      .flatMap((row) => row.repositoryChanges ?? [])
      .flatMap((change) => change.paths);
  };

  const hasOpenCheck = async () => {
    const rows = await open();

    return rows.some((row) => row.repositoryCheck !== undefined);
  };

  const note = async (
    by: "user" | "orchestrator",
    kind: "changes" | "rerun",
    review: string,
    round: number,
    seq: number
  ) =>
    await appendOne(
      f.session,
      {
        kind: "note",
        by,
        key: `repository-${kind}:${review}:${round}:${seq}`,
        data: { text: kind },
        ...(by === "user" && { quote: "Rerun after inspection" }),
      },
      f.deps
    );

  const close = () => {
    try {
      assert.deepEqual(unmodelled, [], "the Git model answered every command");
    } finally {
      f.cleanup();
    }
  };

  return {
    f,
    git,
    worktree,
    run,
    launch,
    wave,
    finish,
    edit,
    roundDirectory,
    checkoutReport,
    baselineFile,
    roundFile,
    open,
    entry,
    openPaths,
    hasOpenCheck,
    note,
    close,
  };
};

/** The task reviews of the coverage rounds: T1 is integrated into the open integration checkout and every platform is a CLI voice. */
export const coverageReview = async (rounds: number) => {
  const f = await fixture();

  writeConfig(f, PLATFORMS, "fake", { targets: 3, rounds });
  f.deps.liveness = Object.fromEntries(
    PLATFORMS.map((platform) => [platform, true])
  );

  const { git, base, unmodelled } = modelRepository(f);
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
  const replies = new Map<string, object>();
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
          outcome: {
            status: "ok",
            text: replies.has(platform)
              ? JSON.stringify(replies.get(platform))
              : CLEAN,
            sessionId: null,
          },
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
    replies,
    calls,
    dir,
    review: async () => await f.call("code", "integration", "low"),
    round: roundFile,
    findings: (n: number) =>
      readJson(path.join(dir(n), "findings.json"), FindingsFile),
    attempts: (n: number) =>
      readJson(path.join(dir(n), "gen-1/attempts.json"), listOf(Attempt)),
    targets: (n: number) =>
      roundFile(n)
        .roster.filter((slot) => slot.reserve !== true)
        .map((slot) => slot.slot)
        .toSorted(),
    accept: async (id: string) =>
      await appendOne(
        f.session,
        {
          kind: "ruling",
          by: "orchestrator",
          key: `accept-${id}`,
          data: {
            subject: `review:code-integration:${id}`,
            ruling: "accepted",
            fix: "proposed",
            rationale: "Fix accepted",
          },
        },
        f.deps
      ),
    close: () => {
      try {
        assert.deepEqual(
          unmodelled,
          [],
          "the Git model answered every command"
        );
      } finally {
        f.cleanup();
      }
    },
  };
};

type Model = ReturnType<typeof modelRepository>["git"];

/** One writer launch of `task` whose worktree holds `files` over `base`, as `worktree create` and the submit step leave it; returns the candidate commit. */
export const launchTask = async (
  f: ReviewFixture,
  git: Model,
  task: string,
  launch: number,
  base: string,
  files: Readonly<Record<string, string>>
) => {
  const relative = `.state/worktrees/${task}-${launch}`;
  const worktree = path.join(f.session, relative);

  git.worktree(worktree, base);
  writeFiles(worktree, files);

  const candidate = git.commit(worktree);

  const section = taskSection(
    loadPlan(foldLedger(f.session), readManifest(f.session)),
    task
  );

  await f.add("writer", {
    phase: "launched",
    task,
    path: relative,
    base: { commit: base, taskSection: section, seq: launch },
  });
  await f.add("writer", { phase: "finished", task, launch, candidate });

  return candidate;
};

/** The open integration checkout over `base`; `land` commits a task's files into it, as the land step leaves it. */
export const openIntegration = async (
  f: ReviewFixture,
  git: Model,
  base: string
) => {
  const relative = ".state/worktrees/integration";
  const checkout = path.join(f.session, relative);

  git.worktree(checkout, base);
  await f.add("integrate", {
    phase: "opened",
    path: relative,
    branch: "integration",
    base,
    dest: { path: f.root, branch: "main" },
  });

  let head = base;

  return {
    checkout,
    head: () => head,
    commit: () => {
      head = git.commit(checkout);

      return head;
    },
    land: async (task: string, files: Readonly<Record<string, string>>) => {
      writeFiles(checkout, files);
      head = git.commit(checkout);
      await f.add("integrate", { phase: "done", task, commit: head });

      return head;
    },
  };
};
