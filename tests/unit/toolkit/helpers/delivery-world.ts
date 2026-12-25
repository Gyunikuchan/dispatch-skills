import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import type { JsonObject } from "../../../../skills/dispatch/scripts/lib/json.ts";
import { appendRecords } from "../../../../skills/dispatch/scripts/toolkit/ledger-append.ts";
import {
  abandonedRef,
  candidateRef,
} from "../../../../skills/dispatch/scripts/toolkit/refs.ts";
import {
  contextMap,
  FILE_PLAN,
  minimalSpec,
} from "../../../helpers/artifacts.ts";
import { parseJson } from "../../../helpers/guards.ts";
import {
  recordOpened,
  recordPlanChecks,
  recordBound,
  recordLevel,
  recordConfirmed,
  recordFinished,
  recordVerified,
  launchedWriter,
  noOpVerification,
  writerPath,
  integrationDir,
  INTEGRATION_BRANCH,
} from "../../../helpers/ledger-setup.ts";
import { saveIntegrationRound } from "../../../helpers/review-round.ts";
import { callTool } from "../../../helpers/session-call.ts";
import { isCleanup } from "../../../helpers/session-results.ts";
import { sessionFixture } from "../../../helpers/session-world.ts";
import { writeStory } from "../../../helpers/story.ts";
import { gitModel } from "./git-model.ts";

const slash = (file: string) => file.replaceAll("\\", "/");

/**
 * A repository on the Git model with the integration worktree opened and the session ledger of a delivery in flight.
 * Worktrees are registered the way Git leaves them: model registration, `.git/worktrees/<name>` control files and the `.git` link file.
 */
export type World = Awaited<ReturnType<typeof world>>;

export const world = async (options: { bound?: boolean } = {}) => {
  const f = sessionFixture({ memory: true });
  // A test may push more prefixes after the commits it wants to keep tracked.
  const ignored = [".scratch", "ignored"];
  const model = gitModel(ignored);
  const { root, session } = f;

  f.deps.run = model.run;
  // NOTE: the memory FS cannot rename a directory, so the Windows move probe stays out of these rows.
  f.deps.hostOs = "linux";
  fs.mkdirSync(path.join(root, "src"), { recursive: true });
  fs.writeFileSync(path.join(root, "src/file.ts"), "initial\n");

  if (options.bound === true) {
    fs.writeFileSync(path.join(root, "work.plan.md"), FILE_PLAN);
    fs.writeFileSync(path.join(root, "work.plan.context.md"), contextMap());
    fs.writeFileSync(path.join(root, "work.spec.md"), minimalSpec());
  }

  const base = model.commit(root, "base");

  const git = async (cwd: string, ...args: string[]) => {
    const out = await model.run(["git", ...args], { cwd });

    assert.equal(out.exit, 0, out.stderr);

    return out.stdout.trim();
  };

  const control = (dir: string) => {
    const admin = path.join(root, ".git", "worktrees", path.basename(dir));

    fs.mkdirSync(admin, { recursive: true });
    fs.writeFileSync(path.join(admin, "commondir"), "../..\n");
    fs.writeFileSync(path.join(admin, "gitdir"), `${slash(dir)}/.git\n`);
    fs.writeFileSync(path.join(admin, "HEAD"), "0".repeat(40));
    fs.writeFileSync(path.join(dir, ".git"), `gitdir: ${slash(admin)}\n`);
  };

  const add = async (
    kind: string,
    data: JsonObject,
    key?: string,
    by = "tool"
  ) => {
    await appendRecords(
      session,
      { kind, by, ...(key !== undefined && { key }), data },
      f.deps
    );
  };

  if (options.bound === true) {
    await recordBound(f, { spec: "work.spec.md", plan: "work.plan.md" });
    await recordConfirmed(f);
    await recordLevel(f, "low");
  }

  const dest = { path: root, branch: "main" };
  const integration = integrationDir(session);

  const registered = async () => {
    const listing = await git(root, "worktree", "list", "--porcelain");

    return listing
      .split("\n")
      .filter((line) => line.startsWith("worktree "))
      .map((line) => path.resolve(line.slice(9)));
  };

  const isRegistered = async (dir: string) => {
    const dirs = await registered();

    return dirs.some(
      (one) => one.toLowerCase() === path.resolve(dir).toLowerCase()
    );
  };

  await git(
    root,
    "worktree",
    "add",
    "-b",
    INTEGRATION_BRANCH,
    integration,
    base
  );
  control(integration);
  await recordOpened(f, base);

  let launches = 0;

  /** Launches T1 into its own detached worktree at the base commit. */
  const launch = async () => {
    launches += 1;

    const relative = writerPath("T1", launches);
    const dir = path.join(session, relative);

    model.worktree(dir, base);
    control(dir);
    await add(
      "writer",
      launchedWriter("T1", { launch: launches, commit: base, seq: 4 })
    );

    return { relative, dir, number: launches };
  };

  type Writer = Awaited<ReturnType<typeof launch>>;

  /** The commit `worktree abandon` keeps for a writer: its working tree on a temporary index, parented on the base. */
  const snapshot = async (dir: string) => {
    const env = {
      GIT_INDEX_FILE: path.join(session, ".state/tmp", "snapshot.index"),
    };

    const step = async (...args: string[]) => {
      const out = await model.run(["git", ...args], { cwd: dir, env });

      assert.equal(out.exit, 0, out.stderr);

      return out.stdout.trim();
    };

    await step("read-tree", "HEAD");
    await step("add", "-A");

    const tree = await step("write-tree");

    return await git(root, "commit-tree", tree, "-p", base, "-m", "snapshot");
  };

  const setRef = async (name: string, commit: string) => {
    await git(root, "update-ref", name, commit);
  };

  /** The writer edits `src/file.ts` and finishes with a candidate; `integrated` adds the cherry-pick records and the integration commit. */
  const finish = async (
    writer: Writer,
    content = `work ${writer.number}\n`
  ) => {
    fs.writeFileSync(path.join(writer.dir, "src/file.ts"), content);

    const candidate = model.commit(writer.dir, `T1 ${writer.number}`);

    await setRef(candidateRef("test", "T1", writer.number), candidate);
    await recordFinished(f, "T1", candidate, writer.number);

    return candidate;
  };

  const integrate = async (writer: Writer, candidate: string) => {
    await add(
      "integrate",
      { phase: "started", task: "T1", candidate },
      `integrate-started:T1:${writer.number}:${candidate}`
    );
    fs.writeFileSync(
      path.join(integration, "src/file.ts"),
      `work ${writer.number}\n`
    );

    const commit = model.commit(integration, `integrated ${writer.number}`);

    await add("integrate", { phase: "done", task: "T1", commit });

    return commit;
  };

  /** Records a landed delivery of the integration head and the caller commit that followed it. */
  const deliver = async () => {
    const source = await git(integration, "rev-parse", "HEAD");

    await add("integrate", noOpVerification(source));
    await add("integrate", {
      phase: "deliver-started",
      dest,
      from: base,
      source,
    });
    await add("integrate", { phase: "delivered", dest, from: base, source });
    await add("integrate", { phase: "committed", commit: source, source });

    return source;
  };

  const abandon = async (writer: Writer, reason = "preserve snapshot") => {
    const saved = await snapshot(writer.dir);

    await setRef(abandonedRef("test", "T1", writer.number), saved);
    await add("writer", {
      phase: "abandoned",
      task: "T1",
      launch: writer.number,
      reason,
    });

    return saved;
  };

  const close = async () => {
    await add("integrate", { phase: "closed", reason: "stop" });
  };

  const cleanup = async () => {
    const { exit, output } = await callTool(f, ["worktree", "cleanup"]);

    return {
      exit,
      reason: output.reason,
      value: parseJson(output.summary, isCleanup),
    };
  };

  const has = async (name: string) => (await ref(name)) !== undefined;

  /** A finished clean review round of the integration at its current head, as `review run` leaves it. */
  const review = async (round = 1, findings: JsonObject[] = []) => {
    const head = await git(integration, "rev-parse", "HEAD");

    saveIntegrationRound(f, head, { round, findings });
  };

  /** Current check evidence for every automated criterion on the integration head tree. */
  const evidence = async () => {
    const tree = await git(integration, "rev-parse", "HEAD^{tree}");

    await recordPlanChecks(f, tree);
  };

  /** The check evidence and the verification outcome a delivery needs, recorded by the orchestrator. */
  const prove = async () => {
    await evidence();
    await recordVerified(f, await git(integration, "rev-parse", "HEAD"));
  };

  const deliverCli = async (args: string[] = []) => {
    // The story gate is last, so a bound session needs a story of the diff it delivers.
    if (options.bound === true) {
      await writeStory(f);
    }

    const { exit, output } = await callTool(f, [
      "worktree",
      "deliver",
      "--message",
      "deliver the increment",
      ...args,
    ]);

    return { exit, ...output };
  };

  const ref = async (name: string) => {
    const out = await model.run(
      ["git", "rev-parse", "--verify", "--quiet", name],
      {
        cwd: root,
      }
    );

    return out.exit === 0 ? out.stdout.trim() : undefined;
  };

  return {
    f,
    model,
    ignored,
    root,
    session,
    base,
    integration,
    git,
    add,
    launch,
    finish,
    integrate,
    deliver,
    abandon,
    close,
    cleanup,
    ref,
    review,
    prove,
    evidence,
    deliverCli,
    has,
    setRef,
    isRegistered,
    registered,
    relative: (dir: string) => slash(path.relative(session, dir)),
  };
};

/** A writer that landed and an integration that holds its commit, undelivered: what `worktree land` leaves. */
export const landed = async (options: { bound?: boolean } = {}) => {
  const w = await world(options);
  const writer = await w.launch();
  const candidate = await w.finish(writer);

  await w.integrate(writer, candidate);

  return { w, writer, candidate };
};

export { keptRow as row } from "../../../helpers/session-results.ts";

export const same = (left: string, right: string) =>
  path.resolve(left).toLowerCase() === path.resolve(right).toLowerCase();
