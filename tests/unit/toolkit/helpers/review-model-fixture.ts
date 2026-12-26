import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import { appendOne } from "../../../helpers/append-one.ts";
import { writeFiles } from "../../../helpers/files.ts";
import {
  defined,
  flag,
  listOf,
  narrow,
  numeric,
  optional,
  readJson,
  text,
  withFields,
} from "../../../helpers/guards.ts";
import { onRelease } from "../../../helpers/release.ts";
import {
  failReply,
  scriptDelegate,
} from "../../../helpers/reporting-delegate.ts";
import {
  CLEAN,
  fixture,
  promptOf,
  reviewConfig,
} from "../../../helpers/review-fixture.ts";
import type { ReviewFixture } from "../../../helpers/review-fixture.ts";
import { roundDirectory } from "../../../helpers/review-round.ts";
import { callTool } from "../../../helpers/session-call.ts";
import {
  isRepositoryChange,
  isRoundFile,
  pendingRun,
  reviewResult,
} from "../../../helpers/session-results.ts";
import { gitModel } from "./git-model.ts";
import {
  landTask,
  launchWriter,
  openCheckout,
  submitWriter,
} from "./integration-git.ts";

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

const OpenChange = withFields({
  review: text,
  round: numeric,
  reportSeq: optional(numeric),
  rerunPending: optional(flag),
  repositoryChanges: optional(listOf(isRepositoryChange)),
  repositoryCheck: optional(withFields({ state: text })),
});

const StatusShow = withFields({
  openRepositoryChanges: optional(listOf(OpenChange)),
});

const FindingsFile = withFields({
  failed: listOf(withFields({ slot: text })),
});

const CheckoutReport = withFields({
  asOfSeq: optional(numeric),
  repositoryChanges: optional(listOf(isRepositoryChange)),
});

const Attempt = withFields({ slot: text, seq: numeric, wholeTarget: flag });

/**
 * A repository whose base commit holds the plan's file; the session directory is
 * ignored, as in a host repository. An unmodelled Git command fails the test when it ends,
 * because the review catches Git failures and reports them as an unavailable check.
 */
export const modelRepository = (
  f: ReviewFixture,
  files?: Readonly<Record<string, string>>
) => {
  const git = gitModel([".scratch"]);
  const unmodelled: string[] = [];

  onRelease(() => {
    assert.deepEqual(unmodelled, [], "the Git model answered every command");
  });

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

  return { git, base: git.commit(f.root) };
};

type Model = ReturnType<typeof modelRepository>["git"];

export const launchTask = async (
  f: ReviewFixture,
  git: Model,
  task: string,
  launch: number,
  base: string,
  files: Readonly<Record<string, string>>
) => {
  const worktree = await launchWriter(f, git, task, launch, base);
  const candidate = await submitWriter(f, git, task, launch, files);

  return { worktree, candidate };
};

export const integrationOver = async (
  f: ReviewFixture,
  git: Model,
  base: string
) => {
  const checkout = await openCheckout(f, git, base);

  let head = base;

  return {
    checkout,
    head: () => head,
    commit: () => {
      head = git.commit(checkout);

      return head;
    },
    land: async (task: string, files: Readonly<Record<string, string>>) => {
      head = await landTask(f, git, task, files);

      return head;
    },
  };
};

export const answer = (waved: { value: unknown }, reply = CLEAN) => {
  for (const slot of pendingRun(waved).pending) {
    fs.writeFileSync(slot.replyPath, reply);
  }
};

export const reviewName = (result: { value: unknown }) =>
  defined(reviewResult(result).review, "review");

/**
 * The host platform claude reviews T1 natively with one voice per round. `launch`, `wave`
 * and `finish` are the three calls of a round: start the native voices, settle the empty CLI
 * wave, then consume the replies the test wrote.
 */
export const nativeTask = async (rounds: number, nativeOnly = false) => {
  const f = await fixture();

  if (nativeOnly) {
    // A native-only platform has no CLI mode: any delegate call fails the test.
    reviewConfig(f, {
      platforms: { codex: { native: ["native"] } },
      code: { targets: 1, rounds },
    });
    f.caller.host = "codex";
    f.deps.liveness = {};
    f.deps.delegate = async () => {
      await Promise.resolve();

      throw new Error("native-only must not call cli");
    };
  } else {
    reviewConfig(f, {
      platforms: { claude: ["native-model"] },
      code: { targets: 1, rounds },
    });
    f.caller.host = "claude";
    f.deps.liveness = { claude: true };
    scriptDelegate(f, () => CLEAN);
  }

  const { git, base } = modelRepository(f);

  const { worktree } = await launchTask(f, git, "T1", 1, base, {
    "src/work.ts": "candidate\n",
  });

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

    return { ...done, result: reviewResult(done) };
  };

  const edit = (source: string) => {
    fs.writeFileSync(path.join(f.root, "src/work.ts"), source);
  };

  const directoryOf = (review: string, round = 1) =>
    roundDirectory(f.session, review, round);

  const checkoutReport = (review: string, round = 1, generation = 1) =>
    readJson(
      path.join(
        directoryOf(review, round),
        `gen-${generation}/checkout-report.json`
      ),
      CheckoutReport
    );

  const baselineFile = (review: string, generation = 1) =>
    path.join(directoryOf(review), `gen-${generation}/checkout-baseline.json`);

  const roundFile = (review: string, round: number) =>
    readJson(path.join(directoryOf(review, round), "round.json"), isRoundFile);

  const open = async () => {
    const { value } = await callTool(f, ["status", "show"]);

    return narrow(value, StatusShow).openRepositoryChanges ?? [];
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

  return {
    f,
    git,
    worktree,
    run,
    launch,
    wave,
    finish,
    edit,
    roundDirectory: directoryOf,
    checkoutReport,
    baselineFile,
    roundFile,
    open,
    entry,
    openPaths,
    hasOpenCheck,
    note,
  };
};

/** The task reviews of the coverage rounds: T1 is integrated into the open integration checkout and every platform is a CLI voice. */
export const coverageReview = async (rounds: number) => {
  const f = await fixture();

  reviewConfig(f, { platforms: PLATFORMS, code: { targets: 3, rounds } });
  f.deps.liveness = Object.fromEntries(
    PLATFORMS.map((platform) => [platform, true])
  );

  const { git, base } = modelRepository(f);
  const integration = await integrationOver(f, git, base);

  await integration.land("T1", { "src/work.ts": "first\n" });

  const failing = new Set<string>();
  const replies = new Map<string, object>();
  const calls: { platform: string; prompt: string }[] = [];

  scriptDelegate(f, (platform, request) => {
    calls.push({ platform, prompt: promptOf(request) });

    if (failing.has(platform)) {
      return failReply("auth", "denied");
    }

    return replies.has(platform)
      ? JSON.stringify(replies.get(platform))
      : CLEAN;
  });

  const dir = (n: number) => roundDirectory(f.session, "code-integration", n);

  const roundFile = (n: number) =>
    readJson(path.join(dir(n), "round.json"), isRoundFile);

  return {
    f,
    failing,
    replies,
    calls,
    dir,
    /** The next round then has a changed target. */
    change: async () =>
      await integration.land("T1", {
        "src/work.ts": `change ${calls.length}\n`,
      }),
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
  };
};
