import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { isRecord } from "../../../skills/dispatch/scripts/lib/json.ts";
import type { JsonObject } from "../../../skills/dispatch/scripts/lib/json.ts";
import { createSessionDb } from "../../../skills/dispatch/scripts/lib/session-db.ts";
import { initSession } from "../../../skills/dispatch/scripts/lib/session.ts";
import { nextNoteOrdinal } from "../../../skills/dispatch/scripts/toolkit/domain/fix-review-lite.ts";
import type { CliDeps } from "../../../skills/dispatch/scripts/toolkit/handler.ts";
import { appendRecords } from "../../../skills/dispatch/scripts/toolkit/ledger-append.ts";
import { foldLedger } from "../../../skills/dispatch/scripts/toolkit/ledger.ts";
import { nodeDeps } from "../../../skills/dispatch/scripts/toolkit/node-deps.ts";
import { rowsOf } from "../../../skills/dispatch/scripts/toolkit/records.ts";
import { contextMap, FILE_PLAN, minimalSpec } from "../../helpers/artifacts.ts";
import type { Caller } from "../../helpers/call-context.ts";
import { writeFiles } from "../../helpers/files.ts";
import { text } from "../../helpers/guards.ts";
import {
  recordPlanChecks,
  recordBound,
  recordLevel,
  recordConfirmed,
  recordApproved,
  integrationDir,
  recordVerified,
} from "../../helpers/ledger-setup.ts";
import { onRelease } from "../../helpers/release.ts";
import { saveIntegrationRound } from "../../helpers/review-round.ts";
import type { CallPorts } from "../../helpers/session-call.ts";
import { callTool, withHost } from "../../helpers/session-call.ts";
import {
  SESSION_FOLDER,
  sessionManifest,
} from "../../helpers/session-world.ts";
import { writeStory } from "../../helpers/story.ts";
import { processReply, REPO_CLI, REPO_CLI_ENV } from "./repo-cli.ts";

// One caller commit lands the delivery; the message is the only required input.
export const DELIVER = [
  "worktree",
  "deliver",
  "--message",
  "deliver the increment",
];

/** Delivers after seeding what the test did not record itself; `hook` fires at the named delivery points. */
export const deliver = async (
  r: Pick<ToolkitRepo, "run" | "seedDeliverable">,
  hook?: CliDeps["hook"]
) => {
  await r.seedDeliverable();

  return await r.run(DELIVER, hook);
};

/** Initializes a Git repository on branch main with a fixed identity and no line-ending conversion; a `message` commits `files`. */
export const initRepo = (
  dir: string,
  files: Readonly<Record<string, string>> = {},
  message?: string
) => {
  const git = (args: string[]) => {
    const r = spawnSync("git", args, {
      cwd: dir,
      encoding: "utf-8",
      windowsHide: true,
    });

    assert.equal(r.status, 0, r.stderr);
  };

  git(["init", "-q", "-b", "main"]);
  git(["config", "core.autocrlf", "false"]);
  git(["config", "user.name", "Toolkit Test"]);
  git(["config", "user.email", "test@example.test"]);
  // Each commit would spawn a background maintenance run (about 25 ms); fixture repos are short-lived.
  git(["config", "maintenance.auto", "false"]);

  writeFiles(dir, files);

  if (message !== undefined) {
    git(["add", "."]);
    git(["commit", "-qm", message]);
  }
};

/** Spawns node with `args`, waits for the process to close and returns its output and exit code. */
const spawnNode = async (args: string[], env?: NodeJS.ProcessEnv) => {
  const child = spawn(process.execPath, args, {
    windowsHide: true,
    env: env ?? process.env,
  });

  let stdout = "";
  let stderr = "";
  let spawnError: Error | undefined;

  child.stdout.on("data", (chunk) => {
    stdout += chunk;
  });

  child.stderr.on("data", (chunk) => {
    stderr += chunk;
  });

  child.on("error", (cause) => {
    spawnError = cause;
  });

  await once(child, "close");

  if (spawnError !== undefined) {
    throw spawnError;
  }

  return { stdout, stderr, exit: child.exitCode ?? 1 };
};

let baseTemplate: string | null = null;

const getBaseTemplate = () => {
  if (baseTemplate === null) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "toolkit-template-"));
    baseTemplate = dir;
    process.on("exit", () => {
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {
        // A held Windows handle leaves it for the OS.
      }
    });

    initRepo(
      dir,
      {
        "src/file.ts": "initial\n",
        ".gitignore": `${SESSION_FOLDER}/\nignored\n`,
        "work.plan.md": FILE_PLAN,
        "work.plan.context.md": contextMap(),
        "work.spec.md": minimalSpec(),
      },
      "base"
    );
  }

  return baseTemplate;
};

const gitIn =
  (root: string) =>
  (args: string[], cwd = root) => {
    const r = spawnSync("git", args, {
      cwd,
      encoding: "utf-8",
      windowsHide: true,
    });

    assert.equal(r.status, 0, r.stderr);

    return r.stdout.trim();
  };

/** The helpers of the toolkit repository at `root`; `bind` binds and confirms its first session folder, which a restored snapshot already holds. */
const repoAt = async (root: string, bind: boolean) => {
  const session = path.join(root, SESSION_FOLDER);
  const git = gitIn(root);
  const deps: CliDeps = nodeDeps();
  // These tests stub `delegate`, so rosters must not depend on the host sandbox.
  deps.sandboxSupported = {};
  const caller: Caller = { host: null };

  // Each session folder binds the same spec and plan and gets its own run helpers.
  const attach = async (target: string, seed = true) => {
    const world = { session: target, deps, caller };
    const integration = integrationDir(target);

    if (seed) {
      await recordBound(world, { spec: "work.spec.md", plan: "work.plan.md" });
      await recordConfirmed(world);
    }

    const approve = async () => {
      await recordConfirmed(world);
      await recordApproved(world);
    };

    /** Sets the session to `low` with its artifacts approved, because the config keeps `plan-review` targets at that level. */
    const approveLow = async () => {
      await recordLevel(world, "low");
      await approve();
    };

    const edit = async (data: JsonObject) =>
      await appendRecords(
        target,
        {
          kind: "edit",
          by: "orchestrator",
          key: `edit:${foldLedger(target).lastSeq}`,
          data,
        },
        deps
      );

    // A test that saved no integration round gets a clean one at HEAD.
    const seedReviewed = () => {
      const fold = foldLedger(target);
      const reviews = path.join(target, ".state/reviews/code-integration");

      if (
        fold.records.some(
          (r) => r.kind === "integrate" && r.data.phase === "opened"
        ) &&
        fs.existsSync(integration) &&
        !(
          fs.existsSync(reviews) &&
          fs.readdirSync(reviews).some((name) => /^round-\d+$/u.test(name))
        )
      ) {
        saveIntegrationRound(
          { session: target, root },
          git(["rev-parse", "HEAD"], integration)
        );
      }
    };

    const seedProof = async () => {
      const fold = foldLedger(target);

      const opened = fold.records.findLast(
        (r) => r.kind === "integrate" && r.data.phase === "opened"
      );

      if (
        opened &&
        !fold.records.some(
          (r) =>
            r.seq > opened.seq &&
            r.kind === "integrate" &&
            r.data.phase === "verification"
        )
      ) {
        await recordVerified(world, git(["rev-parse", "HEAD"], integration));
      }
    };

    // Seeded once per session, so a later tree move still needs its own check.
    let evidenceSeeded = false;

    const seedEvidence = async () => {
      const fold = foldLedger(target);

      if (
        evidenceSeeded ||
        !fold.records.some(
          (r) => r.kind === "integrate" && r.data.phase === "opened"
        )
      ) {
        return;
      }

      evidenceSeeded = true;
      await recordPassingChecks({
        session: target,
        deps,
        integration,
      });
    };

    /** Records what `worktree deliver` needs and the test did not record: a review round, check evidence, a verification outcome and a story of the integration diff. */
    const seedDeliverable = async () => {
      seedReviewed();
      await seedEvidence();
      await seedProof();

      if (rowsOf(foldLedger(target), "integrate", "opened").length > 0) {
        await writeStory(world);
      }
    };

    const run = async (
      args: string[],
      hook?: CliDeps["hook"],
      overrides: CallPorts = {}
    ) =>
      await callTool(world, withHost(world, args), {
        ...(hook && { hook }),
        ...overrides,
      });

    const spawned = (
      args: string[],
      entry = REPO_CLI,
      env: NodeJS.ProcessEnv = REPO_CLI_ENV
    ) =>
      spawnSync(
        process.execPath,
        [entry, ...withHost(world, args), "--session", target],
        { encoding: "utf-8", windowsHide: true, env }
      );

    const concurrent = async (
      args: string[],
      entry = REPO_CLI,
      env: NodeJS.ProcessEnv = REPO_CLI_ENV
    ) => {
      const child = await spawnNode(
        [entry, ...withHost(world, args), "--session", target],
        env
      );

      return { exit: child.exit, ...processReply(args, child) };
    };

    /** Runs `script` as a node process on this session with `job` as its JSON argument; the script judges its own work by exit code. */
    const publish = async (script: string, job: JsonObject) =>
      await spawnNode([script, target, JSON.stringify(job)]);

    return {
      session: target,
      run,
      seedDeliverable,
      spawned,
      concurrent,
      publish,
      approve,
      approveLow,
      edit,
      integration,
    };
  };

  const first = await attach(session, bind);

  // Opens another session folder in this repository, as `session init --session-id` does.
  const second = async (sessionId: string) => {
    const located: unknown = initSession({
      repositoryRoot: root,
      sessionId,
      sessionTitle: "second",
      objective: "second",
      now: new Date("2026-10-23T00:01:00Z"),
    });

    if (!isRecord(located) || !text(located["path"])) {
      throw new Error("session init failed");
    }

    return await attach(located["path"]);
  };

  return {
    root,
    deps,
    caller,
    git,
    ...first,
    second,
  };
};

/** A root that the current test owns; see `onRelease` for when to call it. */
export const repoRoot = (prefix: string) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));

  onRelease(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  return root;
};

export const toolkitRepo = async (
  source = FILE_PLAN,
  files: Record<string, string> = {}
) => {
  const root = repoRoot("toolkit-git-");
  const session = path.join(root, SESSION_FOLDER);
  const git = gitIn(root);

  fs.cpSync(getBaseTemplate(), root, { recursive: true });

  if (source !== FILE_PLAN || Object.keys(files).length > 0) {
    if (source !== FILE_PLAN) {
      fs.writeFileSync(path.join(root, "work.plan.md"), source);
    }

    writeFiles(root, files);

    git(["add", "."]);
    git(["commit", "--amend", "-m", "base"]);
  }

  // The spawned toolkit reads this file, so it is a real database, not the in-memory one.
  fs.mkdirSync(session);
  createSessionDb(session, {
    manifest: sessionManifest(root, path.basename(session)),
  });

  return await repoAt(root, true);
};

export type ToolkitRepo = Awaited<ReturnType<typeof repoAt>>;

/** The helpers of an existing toolkit repository, such as a restored snapshot, without binding its session again. */
export const openRepo = async (root: string) => await repoAt(root, false);

/** Records one passing evidence row per automated criterion for the integration head tree, as a clean `check run` there leaves it. */
const recordPassingChecks = async (r: {
  session: string;
  deps: CliDeps;
  integration: string;
}) => {
  const tree = spawnSync("git", ["rev-parse", "HEAD^{tree}"], {
    cwd: r.integration,
    encoding: "utf-8",
  }).stdout.trim();

  await recordPlanChecks(r, tree);
};

// The orchestrator rules each integration fix unaffected, as a re-check does when a repair leaves proof intact, and notes its lite review.
export const ruleFixesUnaffected = async (
  r: Pick<
    Awaited<ReturnType<typeof toolkitRepo>>,
    "session" | "deps" | "integration"
  >
) => {
  await recordPassingChecks(r);

  const commits = rowsOf(foldLedger(r.session), "integrate", "fix").map(
    ({ data }) => data.commit
  );

  if (commits.length > 0) {
    await appendRecords(
      r.session,
      {
        kind: "note",
        by: "orchestrator",
        key: `fix-review-lite:code-integration:1:${nextNoteOrdinal(foldLedger(r.session).records, "fix-review-lite:code-integration:1:")}`,
        data: {
          text: `kind code; commits=${commits.join(",")}; raised 0; confirmed 0; rejected none`,
        },
      },
      r.deps
    );
  }

  for (const commit of commits) {
    await appendRecords(
      r.session,
      {
        kind: "ruling",
        by: "orchestrator",
        key: `late-fix-ruling:${commit}`,
        data: {
          subject: `late-fix:${commit}`,
          ruling: "unaffected",
          rationale: "The repair leaves proved behaviour intact",
        },
      },
      r.deps
    );
  }
};
