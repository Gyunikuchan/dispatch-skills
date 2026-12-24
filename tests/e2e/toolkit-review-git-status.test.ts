import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { isRecord, parseJson } from "../../skills/dispatch/scripts/lib/json.ts";
import type { JsonValue } from "../../skills/dispatch/scripts/lib/json.ts";
import { canonicalRepositoryRoot } from "../../skills/dispatch/scripts/lib/session.ts";
import { submit } from "../../skills/dispatch/scripts/toolkit/writers.ts";
import {
  defined,
  listOf,
  narrow,
  numeric,
  optional,
  text,
  withFields,
} from "../helpers/guards.ts";
import {
  createdPath,
  isRepositoryChange,
  pendingRun,
  reviewResult,
} from "../helpers/session-results.ts";
import { copySkill } from "../helpers/skill-copy.ts";
import { taskStep } from "../helpers/task-step.ts";
import { CLEAN } from "./helpers/e2e.ts";
import { reviewRepo, cleanReviewer } from "./helpers/review-run.ts";
import type { ReviewRepo } from "./helpers/review-run.ts";

// A report names a checkout by its stored path, which folds case on Windows.
const isSameCheckout = (left: string, right: string) =>
  canonicalRepositoryRoot(left) === canonicalRepositoryRoot(right);

const StatusShowGuard = withFields({
  openRepositoryChanges: optional(listOf(isRecord)),
});

const statusChanges = (result: { value: JsonValue }) =>
  narrow(result.value, StatusShowGuard).openRepositoryChanges;

const openChanges = (value: JsonValue) =>
  narrow(value, listOf(isRecord)).map((row) => {
    const review = narrow(defined(row["review"], "review"), text);

    const round = narrow(defined(row["round"], "round"), numeric);

    const check = row["repositoryCheck"];

    return {
      review,
      round,
      reportSeq: row["reportSeq"],
      rerunPending: row["rerunPending"],
      repositoryChanges: row["repositoryChanges"],
      repositoryCheck: isRecord(check) ? { state: check["state"] } : undefined,
    };
  });

// Runs only the submit step of `worktree land`, so the task candidate stays unintegrated for a task review.
const submitOnly = async (f: Pick<ReviewRepo, "run">, task = "T1") =>
  await f.run(["worktree", "land", task], undefined, {
    handler: taskStep(submit),
  });

// Sets up a native review round for T1 with one clean reviewer and one review level.
const nativeRound = async (f: ReviewRepo) => {
  f.deps.skillRoot = copySkill(path.join(f.session, "checkout-skill"), {
    reasoning: {
      claude: { targets: [{ low: { model: "native-model" } }] },
    },
    phases: { "code-review": { targets: { low: 1 }, rounds: { low: 2 } } },
  });
  f.caller.host = "claude";
  f.deps.liveness = { claude: true };
  f.deps.delegate = cleanReviewer;

  await f.approveLow();
};

// Creates T1 with a candidate edit to src/file.ts, then submits it without integrating; returns the task worktree.
const submitCandidate = async (f: ReviewRepo) => {
  const made = await f.run(["worktree", "create", "T1"]);

  assert.equal(made.exit, 0, JSON.stringify(made.output));

  const worktree = path.resolve(f.session, createdPath(made));

  fs.writeFileSync(path.join(worktree, "src/file.ts"), "candidate\n");

  const submitted = await submitOnly(f);

  assert.equal(submitted.exit, 0, JSON.stringify(submitted.output));

  return worktree;
};

const reviewRun = async (f: ReviewRepo, target: string) =>
  await f.run([
    "review",
    "run",
    target,
    "--kind",
    "code",
    "--spec",
    "work.spec.md",
    "--level",
    "low",
  ]);

// Launches a native round and waves it to pending; the caller edits the repository, then calls finishNativeRound.
const launchNativeRound = async (f: ReviewRepo, target: string) => {
  const launched = await reviewRun(f, target);

  assert.equal(launched.output.reason, "native-pending");

  const waved = await reviewRun(f, target);

  assert.equal(waved.output.reason, "native-pending");

  return waved;
};

const finishNativeRound = async (
  f: ReviewRepo,
  target: string,
  waved: { value: JsonValue }
) => {
  await Promise.all(
    pendingRun(waved).pending.map(async (slot) => {
      await fs.promises.writeFile(slot.replyPath, JSON.stringify(CLEAN));
    })
  );

  const done = await reviewRun(f, target);

  assert.equal(done.exit, 0, JSON.stringify(done.output));

  return done;
};

test("a native-round review lists each class of repository change and a task worktree edit, and skips ignored and session files", async () => {
  const f = await reviewRepo();

  try {
    await nativeRound(f);

    const worktree = await submitCandidate(f);

    // Each class edits its own tracked file, committed before the round so that the round sees it as a change.
    fs.writeFileSync(path.join(f.root, "src/tracked.ts"), "tracked base\n");
    fs.writeFileSync(path.join(f.root, "src/doomed.ts"), "doomed base\n");
    fs.writeFileSync(path.join(f.root, "src/hidden.ts"), "hidden base\n");
    fs.writeFileSync(path.join(f.root, "src/mode.sh"), "echo hi\n");
    fs.writeFileSync(path.join(f.root, "src/staged.ts"), "staged base\n");
    f.git(["add", "src"]);
    f.git(["commit", "-qm", "round fixtures"]);
    f.git(["update-index", "--assume-unchanged", "src/hidden.ts"]);

    const waved = await launchNativeRound(f, "T1");

    f.git(["mv", "src/file.ts", "src/renamed.ts"]);
    fs.writeFileSync(path.join(f.root, "src/tracked.ts"), "tracked edit\n");
    fs.rmSync(path.join(f.root, "src/doomed.ts"));
    fs.writeFileSync(
      path.join(f.root, "src/hidden.ts"),
      "assume-unchanged edit\n"
    );
    f.git(["update-index", "--chmod=+x", "src/mode.sh"]);
    fs.writeFileSync(path.join(f.root, "src/new-untracked.ts"), "untracked\n");
    fs.mkdirSync(path.join(f.root, "src", "newdir"), { recursive: true });
    fs.writeFileSync(
      path.join(f.root, "src", "newdir", "inner.ts"),
      "untracked inner\n"
    );
    fs.writeFileSync(
      path.join(f.root, "src", "untracked-mode.sh"),
      "echo hi\n"
    );
    f.git(["update-index", "--add", "--chmod=+x", "src/untracked-mode.sh"]);
    fs.writeFileSync(
      path.join(f.root, "src/staged.ts"),
      "staged new content\n"
    );
    f.git(["add", "src/staged.ts"]);
    fs.writeFileSync(path.join(f.root, "src/staged.ts"), "staged base\n");
    fs.writeFileSync(path.join(f.root, "ignored"), "ignored edit\n");
    fs.writeFileSync(
      path.join(worktree, "src/file.ts"),
      "worktree edit during round\n"
    );
    fs.writeFileSync(
      path.join(f.session, "untracked-session.txt"),
      "session edit\n"
    );

    const done = await finishNativeRound(f, "T1", waved);

    const changes = defined(reviewResult(done).repositoryChanges, "changes");
    const dump = JSON.stringify(changes);

    // Each checkout reports under its own directory, so the worktree edit cannot stand in for a root change.
    const listedUnder = (checkout: string) =>
      new Set(
        narrow(changes, listOf(isRepositoryChange))
          .filter((row) => isSameCheckout(row.cwd, checkout))
          .flatMap((row) => row.paths)
      );

    const listed = listedUnder(f.root);

    assert.deepEqual([...listedUnder(worktree)], ["src/file.ts"], dump);

    const expectListed = (file: string, cls: string) => {
      assert.ok(listed.has(file), `${cls} ${file} is listed: ${dump}`);
    };

    expectListed("src/file.ts", "rename source");
    expectListed("src/renamed.ts", "rename target");
    expectListed("src/tracked.ts", "tracked edit");
    expectListed("src/doomed.ts", "deletion");
    expectListed("src/new-untracked.ts", "untracked file");
    expectListed("src/newdir/inner.ts", "untracked nested file");
    expectListed("src/mode.sh", "mode change");
    expectListed("src/untracked-mode.sh", "untracked mode file");
    expectListed("src/staged.ts", "staged change");
    expectListed("src/hidden.ts", "assume-unchanged edit");
    assert.ok(!listed.has("ignored"), `ignored file is skipped: ${dump}`);
    assert.ok(
      ![...listed].some((entry) => entry.includes("untracked-session")),
      `session file is skipped: ${dump}`
    );

    const persisted = narrow(
      parseJson(
        fs.readFileSync(
          narrow(defined(reviewResult(done).path, "path"), text),
          "utf-8"
        )
      ),
      withFields({ repositoryChanges: listOf(isRepositoryChange) })
    );

    assert.deepEqual(persisted.repositoryChanges, changes);

    const status = await f.run(["status", "show"]);

    assert.ok(
      openChanges(defined(statusChanges(status), "changes")).some(
        (entry) =>
          entry.review ===
          narrow(defined(reviewResult(done).review, "review"), text)
      )
    );
  } finally {
    f.cleanup();
  }
});

test("integration-root changes list an edit made during a native round", async () => {
  const f = await reviewRepo();

  try {
    await nativeRound(f);

    const made = await f.run(["worktree", "create", "T1"]);

    assert.equal(made.exit, 0, JSON.stringify(made));
    fs.writeFileSync(
      path.resolve(f.session, createdPath(made), "src/file.ts"),
      "candidate\n"
    );

    const landed = await f.run(["worktree", "land", "T1"]);

    assert.equal(landed.exit, 0, JSON.stringify(landed.output));

    const waved = await launchNativeRound(f, "integration");

    fs.writeFileSync(
      path.join(f.integration, "src/file.ts"),
      "integration edit during round\n"
    );

    const done = await finishNativeRound(f, "integration", waved);

    assert.ok(
      reviewResult(done).repositoryChanges !== undefined,
      JSON.stringify(done.value)
    );

    const entry = narrow(
      defined(reviewResult(done).repositoryChanges, "changes"),
      listOf(isRepositoryChange)
    ).find((row) => isSameCheckout(row.cwd, f.integration));

    assert.ok(
      defined(entry, "integration entry").paths.includes("src/file.ts"),
      JSON.stringify(reviewResult(done).repositoryChanges)
    );
  } finally {
    f.cleanup();
  }
});

test("repository changes report unavailable for a dirty submodule re-edit with ignore dirty", async () => {
  const f = await reviewRepo();

  try {
    const subSrc = fs.mkdtempSync(path.join(os.tmpdir(), "submod-src-"));

    try {
      const gitSrc = (args: string[]) => {
        const result = spawnSync("git", args, {
          cwd: subSrc,
          encoding: "utf-8",
        });

        assert.equal(result.status, 0, result.stderr);
      };

      gitSrc(["init", "-b", "main"]);
      gitSrc(["config", "user.email", "test@example.test"]);
      gitSrc(["config", "user.name", "Toolkit Test"]);
      fs.writeFileSync(path.join(subSrc, "file.txt"), "base\n");
      gitSrc(["add", "."]);
      gitSrc(["commit", "-m", "base"]);

      const subUrl = subSrc.split(path.sep).join("/");

      const add = spawnSync(
        "git",
        [
          "-c",
          "protocol.file.allow=always",
          "submodule",
          "add",
          subUrl,
          "submod",
        ],
        {
          cwd: f.root,
          encoding: "utf-8",
        }
      );

      assert.equal(add.status, 0, add.stderr);
      f.git(["add", ".gitmodules", "submod"]);
      f.git(["commit", "-qm", "add submodule"]);
      f.git([
        "config",
        "-f",
        ".gitmodules",
        "submodule.submod.ignore",
        "dirty",
      ]);
      f.git(["add", ".gitmodules"]);
      f.git(["commit", "-qm", "ignore dirty"]);
      fs.writeFileSync(
        path.join(f.root, "submod", "file.txt"),
        "dirty before\n"
      );
      await nativeRound(f);
      await submitCandidate(f);

      const waved = await launchNativeRound(f, "T1");

      fs.writeFileSync(
        path.join(f.root, "submod", "file.txt"),
        "dirty after\n"
      );

      const done = await finishNativeRound(f, "T1", waved);

      assert.ok(
        reviewResult(done).repositoryCheck?.state === "unavailable",
        JSON.stringify(done.value)
      );
      assert.match(
        defined(reviewResult(done).repositoryCheck?.reason, "reason"),
        /Dirty submodule/u
      );
      assert.ok(
        reviewResult(done).repositoryChanges === undefined,
        JSON.stringify(done.value)
      );
    } finally {
      fs.rmSync(subSrc, { recursive: true, force: true });
    }
  } finally {
    f.cleanup();
  }
});
