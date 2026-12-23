import fs from "node:fs";
import path from "node:path";

import { recordOpened } from "../../../helpers/ledger-setup.ts";
import type { sessionFixture } from "../../../helpers/session-world.ts";
import { gitModel } from "./git-model.ts";

/**
 * Gives a memory session the verified Git model: `base` is the caller commit, and the integration checkout stands one
 * commit (`head`, `tree`) above it with `src/task-1.ts` added. The ledger stays the caller's to write.
 */
export const integrationGit = async (
  f: Pick<ReturnType<typeof sessionFixture>, "root" | "session" | "deps">
) => {
  const git = gitModel([".scratch"]);
  const checkout = path.join(f.session, ".state", "worktrees", "integration");

  const write = (files: Record<string, string>) => {
    for (const [name, body] of Object.entries(files)) {
      const file = path.join(checkout, name);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, body);
    }
  };

  /** Commits `files` on the integration checkout. */
  const commit = async (files: Record<string, string>, message = "") => {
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

/** The same checkouts with the integration recorded as opened. */
export const openIntegration = async (
  f: Pick<ReturnType<typeof sessionFixture>, "root" | "session" | "deps">
) => {
  const repo = await integrationGit(f);
  await recordOpened(f, repo.base);

  return repo;
};
