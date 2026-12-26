import path from "node:path";

import { writeFiles } from "../../../helpers/files.ts";
import {
  integrationDir,
  recordFinished,
  recordLanded,
  recordLaunched,
  recordOpened,
  writerPath,
} from "../../../helpers/ledger-setup.ts";
import type { sessionFixture } from "../../../helpers/session-world.ts";
import { gitModel } from "./git-model.ts";

type GitSession = Pick<
  ReturnType<typeof sessionFixture>,
  "root" | "session" | "deps"
>;

type Model = ReturnType<typeof gitModel>;

type Files = Readonly<Record<string, string>>;

// SECTION: The Git steps of a session

export const openCheckout = async (f: GitSession, git: Model, base: string) => {
  const checkout = integrationDir(f.session);

  git.worktree(checkout, base);
  await recordOpened(f, base);

  return checkout;
};

export const launchWriter = async (
  f: GitSession,
  git: Model,
  task: string,
  launch: number,
  base: string
) => {
  const worktree = path.join(f.session, writerPath(task, launch));

  git.worktree(worktree, base);
  await recordLaunched(f, task, base, launch);

  return worktree;
};

export const submitWriter = async (
  f: GitSession,
  git: Model,
  task: string,
  launch: number,
  files: Files
) => {
  const worktree = path.join(f.session, writerPath(task, launch));

  writeFiles(worktree, files);

  const candidate = git.commit(worktree, `${task} candidate`);

  await recordFinished(f, task, candidate, launch);

  return candidate;
};

export const landTask = async (
  f: GitSession,
  git: Model,
  task: string,
  files: Files = {}
) => {
  const checkout = integrationDir(f.session);

  writeFiles(checkout, files);

  const commit = git.commit(checkout, `integrate ${task}`);

  await recordLanded(f, task, commit);

  return commit;
};

// SECTION: A repository with one integrated commit

/**
 * Gives a memory session the verified Git model: `base` is the caller commit, and the integration checkout stands one
 * commit (`head`, `tree`) above it with `src/task-1.ts` added. The ledger stays the caller's to write.
 */
export const integrationGit = async (f: GitSession) => {
  const git = gitModel([".scratch"]);
  const checkout = integrationDir(f.session);

  const write = (files: Files) => {
    writeFiles(checkout, files);
  };

  const commit = async (files: Files, message = "") => {
    write(files);
    const head = git.commit(checkout, message);

    const read = await git.run(["git", "rev-parse", "HEAD^{tree}"], {
      cwd: checkout,
    });

    return { head, tree: read.stdout.trim() };
  };

  const base = git.commit(f.root);
  git.worktree(checkout, base);
  f.deps.run = git.run;

  return {
    git,
    checkout,
    base,
    write,
    commit,
    ...(await commit({ "src/task-1.ts": "one\n" })),
  };
};

export type IntegrationGit = Awaited<ReturnType<typeof integrationGit>>;

export const openIntegration = async (f: GitSession) => {
  const repo = await integrationGit(f);
  await recordOpened(f, repo.base);

  return repo;
};
