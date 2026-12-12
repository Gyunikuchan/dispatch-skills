import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { isRecord, parseJson } from "../../skills/dispatch/scripts/lib/json.ts";
import type { JsonValue } from "../../skills/dispatch/scripts/lib/json.ts";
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
import { CLEAN } from "./helpers/e2e.ts";
import {
  setupTestSkill,
  toolkitRepo as createToolkitRepo,
} from "./helpers/toolkit-repo.ts";

const RepoChangeEntryGuard = withFields({
  cwd: text,
  paths: listOf(text),
});

const CreatedGuard = withFields({ path: text });

const PendingSlotDetailGuard = withFields({
  slot: text,
  replyPath: text,
  promptPath: optional(text),
  attempt: optional(text),
});

const PendingRunGuard = withFields({
  cliWave: optional(text),
  review: optional(text),
  pending: listOf(PendingSlotDetailGuard),
});

const RepositoryCheckGuard = withFields({
  state: text,
  reason: optional(text),
});

const ReviewResultGuard = withFields({
  path: optional(text),
  review: optional(text),
  round: optional(numeric),
  repositoryChanges: optional(listOf(RepoChangeEntryGuard)),
  repositoryCheck: optional(RepositoryCheckGuard),
});

const StatusShowGuard = withFields({
  openRepositoryChanges: optional(listOf(isRecord)),
});

const createdPath = (result: { value: JsonValue }) =>
  narrow(result.value, CreatedGuard).path;

const pendingRun = (result: { value: JsonValue }) =>
  narrow(result.value, PendingRunGuard);

const reviewResult = (result: { value: JsonValue }) =>
  narrow(result.value, ReviewResultGuard);

const statusChanges = (result: { value: JsonValue }) =>
  narrow(result.value, StatusShowGuard).openRepositoryChanges;

const repositoryPaths = (value: JsonValue) =>
  narrow(value, listOf(RepoChangeEntryGuard)).flatMap((entry) => entry.paths);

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

const toolkitRepo = async (...args: Parameters<typeof createToolkitRepo>) => {
  const fixture = await createToolkitRepo(...args);

  const { deps } = fixture;

  // Mock review platforms expose one CLI mode when the test marks them live.
  deps.liveness = {};

  deps.modes = (platform) => (deps.liveness[platform] === true ? ["cli"] : []);

  return fixture;
};

// Runs only the submit step of `worktree land`, so the task candidate stays unintegrated for a task review.
const submitOnly = async (
  f: Pick<Awaited<ReturnType<typeof toolkitRepo>>, "run">,
  task = "T1"
) =>
  await f.run(["worktree", "land", task], undefined, true, undefined, {
    handler: submit,
  });

test("repository changes list a tracked edit and rename made during a native round and keep every reply", async () => {
  const f = await toolkitRepo();

  try {
    f.deps.skillRoot = setupTestSkill(f.deps, f.session, "checkout-skill", {
      reasoning: {
        claude: { targets: [{ low: { model: "native-model" } }] },
      },
      phases: { "code-review": { targets: { low: 1 }, rounds: { low: 2 } } },
    });
    f.deps.orchestrator = { platform: "claude", model: null };
    f.deps.liveness = { claude: true };
    f.deps.delegate = async () => {
      await Promise.resolve();

      return {
        outcome: {
          status: "ok",
          text: JSON.stringify(CLEAN),
          sessionId: null,
        },
        invocations: [],
      };
    };

    await f.level("low");
    await f.approve();

    const made = await f.run(["worktree", "create", "T1"]);

    assert.equal(made.exit, 0, JSON.stringify(made.output));
    fs.writeFileSync(
      path.resolve(f.session, createdPath(made), "src/file.ts"),
      "candidate\n"
    );

    const submitted = await submitOnly(f);

    assert.equal(submitted.exit, 0);

    const run = async () =>
      await f.run([
        "review",
        "run",
        "T1",
        "--kind",
        "code",
        "--spec",
        "work.spec.md",
        "--level",
        "low",
      ]);

    const launched = await run();

    assert.equal(launched.output.reason, "native-pending");

    const waved = await run();

    assert.equal(waved.output.reason, "native-pending");
    fs.writeFileSync(
      path.join(f.root, "src/file.ts"),
      "native edit during round\n"
    );
    f.git(["mv", "src/file.ts", "src/renamed.ts"]);

    await Promise.all(
      pendingRun(waved).pending.map(async (slot) => {
        await fs.promises.writeFile(slot.replyPath, JSON.stringify(CLEAN));
      })
    );

    const done = await run();

    assert.equal(done.exit, 0, JSON.stringify(done.output));
    assert.ok(
      Array.isArray(reviewResult(done).repositoryChanges),
      "result lists repositoryChanges"
    );

    const listed = new Set(
      repositoryPaths(defined(reviewResult(done).repositoryChanges, "changes"))
    );

    assert.ok(
      listed.has("src/file.ts") && listed.has("src/renamed.ts"),
      `tracked edit and rename are listed: ${JSON.stringify(reviewResult(done).repositoryChanges)}`
    );

    const persisted = narrow(
      parseJson(
        fs.readFileSync(
          narrow(defined(reviewResult(done).path, "path"), text),
          "utf-8"
        )
      ),
      withFields({ repositoryChanges: listOf(RepoChangeEntryGuard) })
    );

    assert.deepEqual(
      persisted.repositoryChanges,
      reviewResult(done).repositoryChanges
    );

    const status = await f.run(["status", "show"]);

    assert.ok(Array.isArray(statusChanges(status)));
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

test("repository changes skip ignored and session files while listing untracked and deleted paths", async () => {
  const f = await toolkitRepo();

  try {
    f.deps.skillRoot = setupTestSkill(f.deps, f.session, "checkout-skill", {
      reasoning: {
        claude: { targets: [{ low: { model: "native-model" } }] },
      },
      phases: { "code-review": { targets: { low: 1 }, rounds: { low: 2 } } },
    });
    f.deps.orchestrator = { platform: "claude", model: null };
    f.deps.liveness = { claude: true };
    f.deps.delegate = async () => {
      await Promise.resolve();

      return {
        outcome: {
          status: "ok",
          text: JSON.stringify(CLEAN),
          sessionId: null,
        },
        invocations: [],
      };
    };

    await f.level("low");
    await f.approve();

    const made = await f.run(["worktree", "create", "T1"]);

    assert.equal(made.exit, 0);
    fs.writeFileSync(
      path.resolve(f.session, createdPath(made), "src/file.ts"),
      "candidate\n"
    );

    const submitted = await submitOnly(f);

    assert.equal(submitted.exit, 0);

    const run = async () =>
      await f.run([
        "review",
        "run",
        "T1",
        "--kind",
        "code",
        "--spec",
        "work.spec.md",
        "--level",
        "low",
      ]);

    const launched = await run();

    assert.equal(launched.output.reason, "native-pending");

    const waved = await run();

    assert.equal(waved.output.reason, "native-pending");
    fs.writeFileSync(path.join(f.root, "ignored"), "ignored edit\n");
    fs.writeFileSync(
      path.join(f.session, "untracked-session.txt"),
      "session edit\n"
    );
    fs.writeFileSync(path.join(f.root, "src/new-untracked.ts"), "untracked\n");
    fs.mkdirSync(path.join(f.root, "src", "newdir"), { recursive: true });
    fs.writeFileSync(
      path.join(f.root, "src", "newdir", "inner.ts"),
      "untracked inner\n"
    );
    fs.rmSync(path.join(f.root, "src/file.ts"));

    await Promise.all(
      pendingRun(waved).pending.map(async (slot) => {
        await fs.promises.writeFile(slot.replyPath, JSON.stringify(CLEAN));
      })
    );

    const done = await run();

    assert.equal(done.exit, 0, JSON.stringify(done.output));

    const listed = repositoryPaths(
      defined(reviewResult(done).repositoryChanges, "changes")
    );

    assert.ok(
      listed.includes("src/new-untracked.ts"),
      JSON.stringify(reviewResult(done).repositoryChanges)
    );
    assert.ok(
      listed.includes("src/newdir/inner.ts"),
      JSON.stringify(reviewResult(done).repositoryChanges)
    );
    assert.ok(
      listed.includes("src/file.ts"),
      JSON.stringify(reviewResult(done).repositoryChanges)
    );
    assert.ok(
      !listed.includes("ignored"),
      JSON.stringify(reviewResult(done).repositoryChanges)
    );
    assert.ok(
      !listed.some((entry) => entry.includes("untracked-session")),
      JSON.stringify(reviewResult(done).repositoryChanges)
    );
  } finally {
    f.cleanup();
  }
});

test("repository changes list a mode change and an assume-unchanged edit", async () => {
  const f = await toolkitRepo();

  try {
    f.deps.skillRoot = setupTestSkill(f.deps, f.session, "checkout-skill", {
      reasoning: {
        claude: { targets: [{ low: { model: "native-model" } }] },
      },
      phases: { "code-review": { targets: { low: 1 }, rounds: { low: 2 } } },
    });
    f.deps.orchestrator = { platform: "claude", model: null };
    f.deps.liveness = { claude: true };
    f.deps.delegate = async () => {
      await Promise.resolve();

      return {
        outcome: {
          status: "ok",
          text: JSON.stringify(CLEAN),
          sessionId: null,
        },
        invocations: [],
      };
    };

    await f.level("low");
    await f.approve();

    const made = await f.run(["worktree", "create", "T1"]);

    assert.equal(made.exit, 0);
    fs.writeFileSync(
      path.resolve(f.session, createdPath(made), "src/file.ts"),
      "candidate\n"
    );

    const submitted = await submitOnly(f);

    assert.equal(submitted.exit, 0);
    fs.writeFileSync(path.join(f.root, "src/mode.sh"), "echo hi\n");
    fs.writeFileSync(path.join(f.root, "src/staged.ts"), "staged base\n");
    f.git(["add", "src/mode.sh", "src/staged.ts"]);
    f.git(["commit", "-qm", "mode file"]);
    f.git(["update-index", "--assume-unchanged", "src/file.ts"]);

    const run = async () =>
      await f.run([
        "review",
        "run",
        "T1",
        "--kind",
        "code",
        "--spec",
        "work.spec.md",
        "--level",
        "low",
      ]);

    const launched = await run();

    assert.equal(launched.output.reason, "native-pending");

    const waved = await run();

    assert.equal(waved.output.reason, "native-pending");
    f.git(["update-index", "--chmod=+x", "src/mode.sh"]);
    fs.writeFileSync(
      path.join(f.root, "src/file.ts"),
      "assume-unchanged edit\n"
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

    await Promise.all(
      pendingRun(waved).pending.map(async (slot) => {
        await fs.promises.writeFile(slot.replyPath, JSON.stringify(CLEAN));
      })
    );

    const done = await run();

    assert.equal(done.exit, 0, JSON.stringify(done.output));

    const listed = new Set(
      repositoryPaths(defined(reviewResult(done).repositoryChanges, "changes"))
    );

    assert.ok(
      listed.has("src/mode.sh"),
      JSON.stringify(reviewResult(done).repositoryChanges)
    );
    assert.ok(
      listed.has("src/file.ts"),
      JSON.stringify(reviewResult(done).repositoryChanges)
    );
    assert.ok(
      listed.has("src/untracked-mode.sh"),
      JSON.stringify(reviewResult(done).repositoryChanges)
    );
    assert.ok(
      listed.has("src/staged.ts"),
      JSON.stringify(reviewResult(done).repositoryChanges)
    );
  } finally {
    f.cleanup();
  }
});

test("repository changes list task worktree and nested integration changes from their own roots", async () => {
  {
    const f = await toolkitRepo();

    try {
      f.deps.skillRoot = setupTestSkill(f.deps, f.session, "checkout-skill", {
        reasoning: {
          claude: { targets: [{ low: { model: "native-model" } }] },
        },
        phases: { "code-review": { targets: { low: 1 }, rounds: { low: 2 } } },
      });
      f.deps.orchestrator = { platform: "claude", model: null };
      f.deps.liveness = { claude: true };
      f.deps.delegate = async () => {
        await Promise.resolve();

        return {
          outcome: {
            status: "ok",
            text: JSON.stringify(CLEAN),
            sessionId: null,
          },
          invocations: [],
        };
      };

      await f.level("low");
      await f.approve();

      const made = await f.run(["worktree", "create", "T1"]);

      assert.equal(made.exit, 0, JSON.stringify(made));
      fs.writeFileSync(
        path.resolve(f.session, createdPath(made), "src/file.ts"),
        "candidate\n"
      );

      const landed = await f.run(["worktree", "land", "T1"]);

      assert.equal(landed.exit, 0, JSON.stringify(landed.output));

      const run = async () =>
        await f.run([
          "review",
          "run",
          "integration",
          "--kind",
          "code",
          "--spec",
          "work.spec.md",
          "--level",
          "low",
        ]);

      const launched = await run();

      assert.equal(launched.output.reason, "native-pending");

      const waved = await run();

      assert.equal(waved.output.reason, "native-pending");
      fs.writeFileSync(
        path.join(f.integration, "src/file.ts"),
        "integration edit during round\n"
      );

      for (const slot of pendingRun(waved).pending) {
        fs.writeFileSync(slot.replyPath, JSON.stringify(CLEAN));
      }

      const done = await run();

      assert.equal(done.exit, 0, JSON.stringify(done.output));
      assert.ok(
        reviewResult(done).repositoryChanges !== undefined,
        JSON.stringify(done.value)
      );

      const entry = narrow(
        defined(reviewResult(done).repositoryChanges, "changes"),
        listOf(RepoChangeEntryGuard)
      ).find((row) => path.resolve(row.cwd) === path.resolve(f.integration));

      const resolved = defined(entry, "entry");

      assert.ok(
        resolved.paths.includes("src/file.ts"),
        JSON.stringify(reviewResult(done).repositoryChanges)
      );
    } finally {
      f.cleanup();
    }
  }

  {
    const f = await toolkitRepo();

    try {
      f.deps.skillRoot = setupTestSkill(f.deps, f.session, "checkout-skill", {
        reasoning: {
          claude: { targets: [{ low: { model: "native-model" } }] },
        },
        phases: { "code-review": { targets: { low: 1 }, rounds: { low: 2 } } },
      });
      f.deps.orchestrator = { platform: "claude", model: null };
      f.deps.liveness = { claude: true };
      f.deps.delegate = async () => {
        await Promise.resolve();

        return {
          outcome: {
            status: "ok",
            text: JSON.stringify(CLEAN),
            sessionId: null,
          },
          invocations: [],
        };
      };

      await f.level("low");
      await f.approve();

      const made = await f.run(["worktree", "create", "T1"]);

      assert.equal(made.exit, 0);

      const worktree = path.resolve(f.session, createdPath(made));

      fs.writeFileSync(path.join(worktree, "src/file.ts"), "candidate\n");

      const submitted = await submitOnly(f);

      assert.equal(submitted.exit, 0);

      const run = async () =>
        await f.run([
          "review",
          "run",
          "T1",
          "--kind",
          "code",
          "--spec",
          "work.spec.md",
          "--level",
          "low",
        ]);

      const launched = await run();

      assert.equal(launched.output.reason, "native-pending");

      const waved = await run();

      assert.equal(waved.output.reason, "native-pending");
      fs.writeFileSync(
        path.join(worktree, "src/file.ts"),
        "worktree edit during round\n"
      );

      for (const slot of pendingRun(waved).pending) {
        fs.writeFileSync(slot.replyPath, JSON.stringify(CLEAN));
      }

      const done = await run();

      assert.equal(done.exit, 0, JSON.stringify(done.output));

      const entry = narrow(
        defined(reviewResult(done).repositoryChanges, "changes"),
        listOf(RepoChangeEntryGuard)
      ).find((row) => path.resolve(row.cwd) === worktree);

      const resolved = defined(entry, "entry");

      assert.ok(
        resolved.paths.includes("src/file.ts"),
        JSON.stringify(reviewResult(done).repositoryChanges)
      );
    } finally {
      f.cleanup();
    }
  }
});

test("repository changes report unavailable for a dirty submodule re-edit with ignore dirty", async () => {
  const f = await toolkitRepo();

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
      f.deps.skillRoot = setupTestSkill(f.deps, f.session, "checkout-skill", {
        reasoning: {
          claude: { targets: [{ low: { model: "native-model" } }] },
        },
        phases: { "code-review": { targets: { low: 1 }, rounds: { low: 2 } } },
      });
      f.deps.orchestrator = { platform: "claude", model: null };
      f.deps.liveness = { claude: true };
      f.deps.delegate = async () => {
        await Promise.resolve();

        return {
          outcome: {
            status: "ok",
            text: JSON.stringify(CLEAN),
            sessionId: null,
          },
          invocations: [],
        };
      };

      await f.level("low");
      await f.approve();

      const made = await f.run(["worktree", "create", "T1"]);

      assert.equal(made.exit, 0);
      fs.writeFileSync(
        path.resolve(f.session, createdPath(made), "src/file.ts"),
        "candidate\n"
      );

      const submitted = await submitOnly(f);

      assert.equal(submitted.exit, 0);

      const run = async () =>
        await f.run([
          "review",
          "run",
          "T1",
          "--kind",
          "code",
          "--spec",
          "work.spec.md",
          "--level",
          "low",
        ]);

      const launched = await run();

      assert.equal(launched.output.reason, "native-pending");

      const waved = await run();

      assert.equal(waved.output.reason, "native-pending");
      fs.writeFileSync(
        path.join(f.root, "submod", "file.txt"),
        "dirty after\n"
      );

      for (const slot of pendingRun(waved).pending) {
        fs.writeFileSync(slot.replyPath, JSON.stringify(CLEAN));
      }

      const done = await run();

      assert.equal(done.exit, 0, JSON.stringify(done.output));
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
