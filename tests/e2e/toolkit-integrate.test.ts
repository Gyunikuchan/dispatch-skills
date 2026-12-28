import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";

import type { CliDeps } from "../../skills/dispatch/scripts/toolkit/handler.ts";
import { integrate } from "../../skills/dispatch/scripts/toolkit/integrate.ts";
import { submit } from "../../skills/dispatch/scripts/toolkit/writers.ts";
import { FILE_PLAN } from "../helpers/artifacts.ts";
import { listOf, narrow, text, withFields } from "../helpers/guards.ts";
import { crashAt } from "../helpers/session-call.ts";
import { taskStep } from "../helpers/task-step.ts";
import { integrationHead, rows } from "./helpers/delivery-run.ts";
import { toolkitRepo } from "./helpers/toolkit-repo.ts";
import type { ToolkitRepo } from "./helpers/toolkit-repo.ts";

const SPECIAL = "src/fïle.ts";

const candidate = async (
  r: ToolkitRepo,
  task = "T1",
  content = "writer\n",
  written?: Record<string, string>
) => {
  const baseline = await r.run(["check", "run"]);

  assert.equal(baseline.exit, 0, JSON.stringify(baseline.output));

  const made = await r.run(["worktree", "create", task]);

  assert.equal(made.exit, 0);

  const { path: wtPath } = narrow(made.value, withFields({ path: text }));

  for (const [file, body] of Object.entries(
    written ?? { "src/file.ts": content }
  )) {
    fs.writeFileSync(path.join(r.session, wtPath, file), body);
  }

  // Only the submit step of `worktree land` runs, so each case drives the integrate step itself.
  const submitted = await r.run(["worktree", "land", task], undefined, {
    handler: taskStep(submit),
  });

  assert.equal(submitted.exit, 0, JSON.stringify(submitted.output));

  return narrow(submitted.value, withFields({ candidate: text })).candidate;
};

// Runs only the integrate step of `worktree land` so a conflict it leaves is the state an older version left for continue and abort.
const integrateStep = async (
  r: ToolkitRepo,
  task: string,
  { hook, ackStale }: { hook?: CliDeps["hook"]; ackStale?: string } = {}
) =>
  await r.run(
    [
      "worktree",
      "land",
      task,
      ...(ackStale === undefined ? [] : ["--ack-stale", ackStale]),
    ],
    hook,
    { handler: taskStep(integrate) }
  );

describe("toolkit integrate step", () => {
  it("tells an applied pick from one that never ran by patch-id, and faults with the subcommand and cwd when patch-id fails", async () => {
    const r = await toolkitRepo();

    await candidate(r);
    await r.approve();

    const base = r.deps.run;
    let broken = "cherry-pick";

    r.deps.run = async (argv, opts) =>
      argv[1] === broken
        ? { exit: 1, stdout: "", stderr: `${broken} broke` }
        : await base(argv, opts);

    const unpicked = await integrateStep(r, "T1");

    assert.equal(unpicked.exit, 2);

    const start = integrationHead(r);

    broken = "";

    // The recorded start has no pick behind it, so the retry must pick instead of taking HEAD for the applied candidate.
    const crashed = await integrateStep(r, "T1", {
      hook: crashAt("integrate:after-pick"),
    });

    assert.equal(crashed.exit, 2);
    assert.equal(r.git(["rev-parse", "HEAD^"], r.integration), start);

    // Without Git's cherry-pick footer the reconcile compares patch IDs instead.
    r.git(["commit", "--amend", "-m", "pick without footer"], r.integration);
    broken = "patch-id";

    const failed = await integrateStep(r, "T1");

    assert.equal(failed.exit, 2);
    assert.equal(failed.output.reason, "fault");
    assert.match(failed.output.summary, /patch-id broke/u);
    assert.ok(
      failed.output.summary.includes(`git patch-id in ${r.integration}`),
      failed.output.summary
    );
    assert.equal(rows(r, "done").length, 0);

    const head = integrationHead(r);

    broken = "";

    const recovered = await integrateStep(r, "T1");

    assert.equal(recovered.exit, 0, JSON.stringify(recovered.output));
    assert.equal(integrationHead(r), head);
    assert.equal(rows(r, "done").length, 1);
  });

  it("keeps the candidate's author and message when a conflict resolves to the integration side", async () => {
    const r = await toolkitRepo();

    await r.approveLow();

    const hash = await candidate(r);

    fs.writeFileSync(path.join(r.integration, "src/file.ts"), "integration\n");

    const prepared = await r.run([
      "worktree",
      "commit",
      "--reason",
      "prepare conflict",
    ]);

    assert.equal(prepared.exit, 0);
    const conflict = await integrateStep(r, "T1");

    assert.equal(conflict.output.reason, "conflict");

    fs.writeFileSync(path.join(r.integration, "src/file.ts"), "integration\n");
    r.git(["add", "src/file.ts"], r.integration);

    const continued = await r.run(["worktree", "continue", "T1"]);

    assert.equal(continued.exit, 0, JSON.stringify(continued.output));
    assert.equal(rows(r, "done").length, 1);

    const read = (format: string, commit: string) =>
      r.git(["log", "-1", `--format=${format}`, commit], r.integration);

    assert.equal(read("%an <%ae> %ad", "HEAD"), read("%an <%ae> %ad", hash));

    const message = read("%B", "HEAD");

    assert.ok(message.includes(`(cherry picked from commit ${hash})`), message);
    assert.doesNotMatch(message, /^#/mu);
  });

  // Both callers test the -z unmerged-path read only for emptiness; this case pins a quoted non-ASCII path through the conflict, continue and done records (a plan cannot declare a path with a space).
  it("reports and resolves a conflict on a path that Git quotes without -z", async () => {
    const r = await toolkitRepo(FILE_PLAN.replaceAll("src/file.ts", SPECIAL), {
      [SPECIAL]: "base\n",
    });

    await r.approveLow();
    await candidate(r, "T1", "writer\n", { [SPECIAL]: "writer\n" });
    fs.writeFileSync(path.join(r.integration, SPECIAL), "integration\n");

    const prepared = await r.run([
      "worktree",
      "commit",
      "--reason",
      "prepare conflict",
    ]);

    assert.equal(prepared.exit, 0);

    const conflict = await integrateStep(r, "T1");

    assert.equal(conflict.output.reason, "conflict");
    assert.deepEqual(
      narrow(conflict.value, withFields({ paths: listOf(text) })).paths,
      [SPECIAL]
    );

    const unresolved = await r.run(["worktree", "continue", "T1"]);

    assert.equal(unresolved.output.reason, "unresolved-conflict");

    fs.writeFileSync(path.join(r.integration, SPECIAL), "resolved\n");

    r.git(["add", SPECIAL], r.integration);

    const resolved = await r.run(["worktree", "continue", "T1"]);

    assert.equal(resolved.exit, 0, JSON.stringify(resolved.output));
    assert.equal(rows(r, "done").length, 1);
  });
});
