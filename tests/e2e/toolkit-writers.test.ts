import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";

import type { CliDeps } from "../../skills/dispatch/scripts/toolkit/handler.ts";
import { foldLedger } from "../../skills/dispatch/scripts/toolkit/ledger.ts";
import { rowsOf } from "../../skills/dispatch/scripts/toolkit/records.ts";
import { submit } from "../../skills/dispatch/scripts/toolkit/writers.ts";
import { FILE_PLAN } from "../helpers/artifacts.ts";
import { defined, narrow, text, withFields } from "../helpers/guards.ts";
import { taskStep } from "../helpers/task-step.ts";
import { toolkitRepo } from "./helpers/toolkit-repo.ts";

const isMessage = withFields({ message: text });

// Runs only the submit step of `worktree land`, so each case observes the submit outcome alone.
const submitStep = async (
  r: Awaited<ReturnType<typeof toolkitRepo>>,
  hook?: CliDeps["hook"]
) =>
  await r.run(["worktree", "land", "T1"], hook, {
    handler: taskStep(submit),
  });

const records = (r: Awaited<ReturnType<typeof toolkitRepo>>) =>
  rowsOf(foldLedger(r.session), "writer");

const launchPath = (r: Awaited<ReturnType<typeof toolkitRepo>>) =>
  path.resolve(
    r.session,
    defined(
      rowsOf(foldLedger(r.session), "writer", "launched").at(-1),
      "launched writer"
    ).data.path
  );

const crash = (point: string) => (at: string) => {
  if (at === point) {
    throw new Error("crash");
  }
};

describe("toolkit writer worktrees", () => {
  it("submits modifications additions deletions and untracked files within ownership", async (t) => {
    const source = FILE_PLAN.replace(
      "#### [MODIFY] src/file.ts",
      "#### [MODIFY] src/file.ts\n- Purpose: file.\n#### [NEW] src/add.ts\n- Purpose: addition.\n#### [DELETE] src/delete.ts\n- Purpose: deletion.\n#### [NEW] src/untracked.ts"
    );

    const r = await toolkitRepo(source);

    t.after(r.cleanup);

    fs.writeFileSync(path.join(r.root, "src/delete.ts"), "delete");

    r.git(["add", "."]);
    r.git(["commit", "-m", "fixture"]);

    const created = await r.run(["worktree", "create", "T1"]);

    assert.equal(created.exit, 0);

    const cwd = launchPath(r);
    const hooks = path.join(r.root, ".test-hooks");

    fs.mkdirSync(hooks);
    fs.writeFileSync(
      path.join(hooks, "pre-commit"),
      "#!/bin/sh\necho generated > unowned.txt\ngit add unowned.txt\n",
      {
        mode: 0o755,
      }
    );

    r.git(["config", "core.hooksPath", hooks]);
    fs.writeFileSync(path.join(cwd, "src/file.ts"), "changed");
    fs.writeFileSync(path.join(cwd, "src/add.ts"), "added");

    r.git(["add", "src/add.ts"], cwd);
    fs.unlinkSync(path.join(cwd, "src/delete.ts"));
    fs.writeFileSync(path.join(cwd, "src/untracked.ts"), "new");

    const interrupted = await submitStep(r, crash("submit:after-commit"));

    assert.equal(interrupted.exit, 2, JSON.stringify(interrupted));
    assert.equal(
      narrow(interrupted.value, isMessage).message,
      "crash",
      JSON.stringify(interrupted)
    );

    const committed = r.git(["rev-parse", "HEAD"], cwd);

    const submitted = await submitStep(r);

    assert.equal(submitted.exit, 0);
    assert.equal(r.git(["rev-parse", "HEAD"], cwd), committed);

    const finished = defined(records(r).at(-1), "finished writer record");

    assert.equal(finished.data.phase, "finished");
    assert.equal(
      r.git(["rev-parse", "refs/dispatch/test/candidates/T1-1"]),
      finished.data.candidate
    );
    assert.equal(r.git(["show", "HEAD:src/untracked.ts"], cwd), "new");
    assert.equal(r.git(["status", "--porcelain"], cwd), "");
    assert.equal(
      r.git(["log", "-1", "--format=%s"], cwd),
      "chore(dispatch): T1 launch 1"
    );
    assert.deepEqual(
      r
        .git(["diff", "--name-only", "HEAD^", "HEAD"], cwd)
        .split("\n")
        .toSorted(),
      ["src/add.ts", "src/delete.ts", "src/file.ts", "src/untracked.ts"]
    );

    const pending = await r.run(["worktree", "create", "T1"]);

    assert.equal(pending.output.reason, "candidate-pending");
  });

  // Real Git refuses to add a worktree over a registered path whose directory is gone, so the restore must end that registration first.
  it("restores a worktree directory that went missing and reopens the same launch", async (t) => {
    const r = await toolkitRepo();

    t.after(r.cleanup);

    const created = await r.run(["worktree", "create", "T1"]);

    assert.equal(created.exit, 0);

    const cwd = launchPath(r);
    const base = r.git(["rev-parse", "HEAD"], cwd);

    fs.rmSync(cwd, { recursive: true, force: true });

    const restored = await r.run(["worktree", "create", "T1"]);

    assert.equal(restored.exit, 0, JSON.stringify(restored));
    assert.equal(records(r).length, 1);
    assert.equal(r.git(["rev-parse", "HEAD"], cwd), base);
  });

  it("keeps a stranded recovery sibling registered through the restore of another worktree, so cleanup recovers it", async (t) => {
    const r = await toolkitRepo();

    t.after(r.cleanup);

    await r.run(["worktree", "create", "T1"]);

    const stranded = launchPath(r);

    const recovery = path.join(
      path.dirname(stranded),
      `.${path.basename(stranded)}.cleanup-recovery`
    );

    await r.run(["worktree", "abandon", "T1", "--reason", "restart"]);
    fs.renameSync(stranded, recovery);
    await r.run(["worktree", "create", "T1"]);

    const missing = launchPath(r);

    assert.notEqual(missing, stranded);
    fs.rmSync(missing, { recursive: true, force: true });

    const restored = await r.run(["worktree", "create", "T1"]);

    assert.equal(restored.exit, 0, JSON.stringify(restored));
    assert.ok(fs.existsSync(missing));

    const cleaned = await r.run(["worktree", "cleanup"]);

    assert.equal(cleaned.exit, 0, JSON.stringify(cleaned));
    assert.ok(!fs.existsSync(recovery));
    assert.ok(!fs.existsSync(stranded));
    assert.ok(fs.existsSync(missing));
  });

  it("restores a missing integration checkout from its own recovery sibling, so cleanup still completes", async (t) => {
    const r = await toolkitRepo();

    t.after(r.cleanup);

    await r.run(["worktree", "create", "T1"]);
    await r.run(["worktree", "abandon", "T1", "--reason", "restart"]);

    const recovery = path.join(
      path.dirname(r.integration),
      `.${path.basename(r.integration)}.cleanup-recovery`
    );

    fs.renameSync(r.integration, recovery);

    const created = await r.run(["worktree", "create", "T1"]);

    assert.equal(created.exit, 0, JSON.stringify(created));
    assert.ok(fs.existsSync(r.integration));
    assert.ok(!fs.existsSync(recovery));

    await r.run(["worktree", "abandon", "T1", "--reason", "restart"]);
    await r.run(["worktree", "close", "--reason", "stop"]);

    const cleaned = await r.run(["worktree", "cleanup"]);

    assert.equal(cleaned.exit, 0, JSON.stringify(cleaned));
    assert.ok(!fs.existsSync(r.integration));
  });
});
