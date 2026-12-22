import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { runScenario, scenarios } from "../../helpers/git-contract.ts";
import type { GitDriver } from "../../helpers/git-contract.ts";
import { memoryFs } from "../../helpers/memory-fs.ts";
import { gitModel } from "./helpers/git-model.ts";

const base = path.join(os.tmpdir(), "git-model-contract");
const restoreFs = memoryFs(base);

test.after(restoreFs);

const modelDriver = (
  root: string,
  ignored: readonly string[] = []
): GitDriver => {
  const model = gitModel(ignored);

  return {
    root,
    init: (dir) => {
      model.init(dir);
    },
    commit: (dir, message) => model.commit(dir, message),
    run: async (args, options) => await model.run(["git", ...args], options),
  };
};

for (const [index, scenario] of scenarios.entries()) {
  test(`git-model: ${scenario.name}`, async () => {
    await runScenario(
      scenario,
      modelDriver(
        path.join(base, String(index)).replaceAll("\\", "/"),
        scenario.ignored
      )
    );
  });
}

// A command the model does not hold throws, so a test never passes on an answer Git would not give.
test("git-model: unmodelled argv throws", async () => {
  const dir = path.join(base, "unmodelled");
  const model = gitModel();

  const run = async (...args: string[]) =>
    await model.run(["git", ...args], { cwd: dir });

  const id = async (...args: string[]) => {
    const result = await run(...args);

    return result.stdout.trim();
  };

  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "a.txt"), "one\n");
  const first = model.commit(dir, "first");
  fs.writeFileSync(path.join(dir, "a.txt"), "two\n");
  const second = model.commit(dir, "second");
  const tree = await id("rev-parse", `${first}^{tree}`);
  const left = await id("commit-tree", tree, "-p", first, "-m", "left");
  const right = await id("commit-tree", tree, "-p", first, "-m", "right");

  // Each merge has both sides as parents, so the two merges share two best common ancestors.
  const merged = await id(
    "commit-tree",
    tree,
    "-p",
    left,
    "-p",
    right,
    "-m",
    "merged"
  );

  const crossed = await id(
    "commit-tree",
    tree,
    "-p",
    right,
    "-p",
    left,
    "-m",
    "crossed"
  );

  const unmodelled = [
    ["add", "."],
    ["add", "-u"],
    ["commit"],
    ["commit", "-am", "all"],
    ["commit", "-m", "kept", "--amend", "--no-edit"],
    ["log", "-2", "--format=%B"],
    ["log", "-1", "--format=%H"],
    ["reset", "--hard", first],
    ["reset", "-q", first],
    ["cherry-pick", first],
    ["cherry-pick", "--skip"],
    // A merge has no single change to pick.
    ["cherry-pick", "-x", merged],
    ["-c", "core.editor=vi", "commit", "-m", "x"],
    ["rev-list", "--count", "HEAD"],
    // A merge makes Git's order depend on dates, so only `--first-parent` or one commit is modelled.
    ["rev-list", merged],
    ["rev-list", "A...B"],
    ["diff", "--raw", first, second],
    ["diff", "--raw", "--no-abbrev", "HEAD", "--"],
    ["diff", "--cached", "--name-only", first, second],
    ["diff", "--name-only", first, second, "--", "a.txt"],
    ["diff", "--numstat", "--no-renames", "-z", first, second, "--", "a.txt"],
    ["ls-files", "--others", "--ignored"],
    ["ls-files", "--cached"],
    ["config", "--get", "core.sparsecheckout"],
    ["config", "nodot"],
    ["update-index", "--refresh"],
    ["update-index", "-z", "--index-info"],
    ["diff-files", "--name-only", "--", "a.txt"],
    ["diff-files", "-p"],
    ["ls-files", "--stage", "--others"],
    ["read-tree", "-m", "-u", first, second],
    ["rev-parse", "--git-common-dir"],
    ["rev-parse", "HEAD:a.txt"],
    ["read-tree", "-m", "HEAD"],
    // The checkout's own index takes no other tree this way.
    ["read-tree", `${first}^{tree}`],
    ["status", "--porcelain", "--branch"],
    ["branch", "--list"],
    ["worktree", "add", "--lock", "x"],
    ["update-ref", "--no-deref", "HEAD", first],
    ["merge-base", "--all", first, second],
    ["merge-base", merged, crossed],
    ["cat-file", "-p", first],
    ["show", first],
    ["show", `${first}:a.txt`, "--"],
    ["ls-tree", "-r", "-l", first],
  ];

  // A temporary index takes only `add -A`.
  await assert.rejects(
    model.run(["git", "add", "-A", "--", "a.txt"], {
      cwd: dir,
      env: { GIT_INDEX_FILE: path.join(base, "scratch-index") },
    }),
    /Unmodelled Git argv/u
  );

  for (const args of unmodelled) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- cases share one model; each failure is independent.
    await assert.rejects(run(...args), /Unmodelled Git argv/u, args.join(" "));
  }
});

test("git-model: fail answers matching argv with the chosen result", async () => {
  const dir = path.join(base, "faults");
  const model = gitModel();

  const run = async (...args: string[]) =>
    await model.run(["git", ...args], { cwd: dir });

  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "a.txt"), "one\n");
  const first = model.commit(dir, "first");

  model.fail(
    ([command, name]) => command === "branch" && name === "-D",
    {
      exit: 1,
      stderr: "error: locked\n",
    },
    1
  );

  await run("branch", "keep");

  const failed = await run("branch", "-D", "keep");
  assert.deepEqual(failed, { exit: 1, stdout: "", stderr: "error: locked\n" });

  // The failed run changed nothing, and the fault is spent after one use.
  const kept = await run("rev-parse", "--verify", "keep");
  assert.equal(kept.stdout, `${first}\n`);

  const deleted = await run("branch", "-D", "keep");
  assert.equal(deleted.exit, 0);

  const gone = await run("rev-parse", "--verify", "--quiet", "keep");
  assert.equal(gone.exit, 1);
});
