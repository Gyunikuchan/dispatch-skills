import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";

import { main } from "../../../skills/dispatch/scripts/toolkit/cli.ts";
import {
  abandonedRef,
  candidateRef,
} from "../../../skills/dispatch/scripts/toolkit/refs.ts";
import { defined } from "../../helpers/guards.ts";
import {
  INTEGRATION_BRANCH,
  INTEGRATION_PATH,
} from "../../helpers/ledger-setup.ts";
import { landed, row, same, world } from "./helpers/delivery-world.ts";

const copy = (from: string, to: string) => {
  fs.mkdirSync(to, { recursive: true });

  for (const entry of fs.readdirSync(from, { withFileTypes: true })) {
    const source = path.join(from, entry.name);
    const target = path.join(to, entry.name);

    if (entry.isDirectory()) {
      copy(source, target);
    } else {
      fs.writeFileSync(target, fs.readFileSync(source));
    }
  }
};

describe("worktree cleanup on the Git model", () => {
  it("removes a landed writer, releases its candidate ref and keeps the open integration", async () => {
    const { w, writer } = await landed();

    try {
      const cleaned = await w.cleanup();

      assert.equal(cleaned.exit, 0, JSON.stringify(cleaned));
      assert.deepEqual(cleaned.value.removed, [writer.relative]);
      assert.equal(row(cleaned.value, INTEGRATION_PATH).reason, "non-terminal");
      assert.ok(!fs.existsSync(writer.dir));
      assert.ok(!(await w.isRegistered(writer.dir)));
      assert.equal(await w.ref(candidateRef("test", "T1", 1)), undefined);
      assert.ok(await w.has(`refs/heads/${INTEGRATION_BRANCH}`));
    } finally {
      w.f.cleanup();
    }
  });

  // oxlint-disable eslint/no-await-in-loop -- each mode builds its own world; the modes run in turn
  it("removes merged worktrees without preservation checks, for a writer and for a delivered integration", async () => {
    for (const mode of ["writer", "delivered"]) {
      const { w, writer } = await landed();

      try {
        if (mode === "delivered") {
          await w.deliver();
        }

        const dir = mode === "writer" ? writer.dir : w.integration;

        fs.writeFileSync(path.join(dir, "src/file.ts"), "later\n");
        fs.writeFileSync(path.join(dir, "ignored"), "later\n");

        const cleaned = await w.cleanup();

        assert.equal(cleaned.exit, 0, `${mode}: ${JSON.stringify(cleaned)}`);
        assert.ok(!fs.existsSync(dir), mode);
        assert.ok(!(await w.isRegistered(dir)), mode);
        assert.ok(!JSON.stringify(cleaned.value).includes("unpreserved"), mode);

        if (mode === "delivered") {
          assert.equal(
            await w.ref(`refs/heads/${INTEGRATION_BRANCH}`),
            undefined,
            mode
          );
        }
      } finally {
        w.f.cleanup();
      }
    }
  });
  // oxlint-enable eslint/no-await-in-loop

  it("restores a missing registered control link before cleanup checks", async () => {
    const { w, writer } = await landed();

    try {
      fs.rmSync(path.join(writer.dir, ".git"));

      const cleaned = await w.cleanup();

      assert.equal(cleaned.exit, 0, JSON.stringify(cleaned));
      assert.ok(cleaned.value.removed.includes(writer.relative));
      assert.ok(!fs.existsSync(writer.dir));
    } finally {
      w.f.cleanup();
    }
  });

  it("removes a writer abandoned with a commit beyond base and keeps that commit", async () => {
    const w = await world({ bound: true });

    try {
      const writer = await w.launch();

      fs.writeFileSync(path.join(writer.dir, "src/file.ts"), "committed\n");
      const head = w.model.commit(writer.dir, "writer commit");

      const abandoned = await main(
        [
          "worktree",
          "abandon",
          "T1",
          "--reason",
          "stop",
          "--session",
          w.f.session,
        ],
        w.f.deps
      );

      assert.equal(abandoned, 0);
      await w.close();

      const cleaned = await w.cleanup();

      assert.equal(cleaned.exit, 0, JSON.stringify(cleaned));
      assert.ok(cleaned.value.removed.includes(writer.relative));
      assert.ok(!fs.existsSync(writer.dir));
      assert.equal(await w.ref(abandonedRef("test", "T1", 1)), head);
    } finally {
      w.f.cleanup();
    }
  });

  it("finishes deregistration after an interrupted directory removal", async () => {
    const w = await world();

    try {
      const writer = await w.launch();

      fs.writeFileSync(path.join(writer.dir, "src/file.ts"), "preserved\n");
      await w.abandon(writer);
      await w.close();
      fs.rmSync(writer.dir, { recursive: true, force: true });
      assert.ok(await w.isRegistered(writer.dir));

      const cleaned = await w.cleanup();

      assert.equal(cleaned.exit, 0, JSON.stringify(cleaned));
      assert.ok(cleaned.value.removed.includes(writer.relative));
      assert.ok(!(await w.isRegistered(writer.dir)));
    } finally {
      w.f.cleanup();
    }
  });

  it("deregisters a missing integration whose only candidate was abandoned and keeps that candidate", async () => {
    const w = await world();

    try {
      const writer = await w.launch();
      const candidate = await w.finish(writer);

      await w.setRef(abandonedRef("test", "T1", 1), candidate);
      await w.add("integrate", {
        phase: "abandoned",
        task: "T1",
        candidate,
        reason: "drop the task",
      });
      w.model.commit(w.integration, "internal empty");

      const source = await w.git(w.integration, "rev-parse", "HEAD");

      await w.add("integrate", {
        phase: "delivered",
        dest: { path: w.root, branch: "main" },
        from: w.base,
        source,
        noop: true,
      });
      fs.rmSync(w.integration, { recursive: true, force: true });

      const cleaned = await w.cleanup();

      assert.equal(cleaned.exit, 0, JSON.stringify(cleaned));
      assert.ok(!(await w.isRegistered(w.integration)));
      assert.ok(
        !cleaned.value.kept.some((one) => one.path === INTEGRATION_PATH),
        JSON.stringify(cleaned)
      );
      assert.equal(await w.ref(candidateRef("test", "T1", 1)), candidate);
      assert.equal(await w.ref(abandonedRef("test", "T1", 1)), candidate);
    } finally {
      w.f.cleanup();
    }
  });

  it("reports incomplete cleanup when Git prune fails after a worktree is removed", async () => {
    const { w, writer } = await landed();

    try {
      w.model.fail(
        (args) => args[0] === "worktree" && args[1] === "prune",
        { exit: 1, stderr: "fatal: simulated prune failure" },
        1
      );

      const partial = await w.cleanup();

      assert.equal(partial.exit, 2, JSON.stringify(partial));
      assert.equal(partial.reason, "cleanup-incomplete");
      assert.ok(partial.value.removed.includes(writer.relative));

      const blocked = row(partial.value, writer.relative);

      assert.equal(blocked.reason, "prune-failed");
      assert.equal(blocked.code, "GIT_EXIT_1");
      assert.ok(await w.has(candidateRef("test", "T1", 1)));
      assert.ok(await w.has(`refs/heads/${INTEGRATION_BRANCH}`));

      const retry = await w.cleanup();

      assert.equal(retry.exit, 0, JSON.stringify(retry));
      assert.equal(await w.ref(candidateRef("test", "T1", 1)), undefined);
    } finally {
      w.f.cleanup();
    }
  });

  // oxlint-disable eslint/no-await-in-loop -- each release builds its own world; they run in turn
  it("keeps a ref that Git refuses to delete and releases it on the next cleanup, for a candidate and for the integration branch", async () => {
    for (const release of ["candidate", "branch"]) {
      const { w, writer } = await landed();

      try {
        await w.deliver();

        const [refused, ref, relative] =
          release === "candidate"
            ? ["update-ref", candidateRef("test", "T1", 1), writer.relative]
            : ["branch", `refs/heads/${INTEGRATION_BRANCH}`, INTEGRATION_PATH];

        w.model.fail(
          (args) => args[0] === refused && ["-d", "-D"].includes(args[1] ?? ""),
          { exit: 1, stderr: "error: simulated ref lock" },
          1
        );

        const partial = await w.cleanup();

        assert.equal(partial.exit, 2, JSON.stringify(partial));
        assert.ok(partial.value.removed.includes(relative));
        assert.equal(row(partial.value, relative).reason, "ref-release-failed");
        assert.equal(row(partial.value, relative).code, "GIT_EXIT_1");
        assert.ok(await w.has(ref));
        // A kept path of any owned worktree also keeps the branch for the retry.
        assert.ok(await w.has(`refs/heads/${INTEGRATION_BRANCH}`));

        const retry = await w.cleanup();

        assert.equal(retry.exit, 0, JSON.stringify(retry));
        assert.ok(!(await w.has(ref)));
        assert.ok(!(await w.has(`refs/heads/${INTEGRATION_BRANCH}`)));
      } finally {
        w.f.cleanup();
      }
    }
  });
  // oxlint-enable eslint/no-await-in-loop

  it("keeps an abandoned writer whose index holds content that its files do not", async () => {
    const w = await world();

    try {
      const writer = await w.launch();
      const file = path.join(writer.dir, "src/file.ts");
      const base = fs.readFileSync(file);

      await w.abandon(writer);
      fs.writeFileSync(file, "staged only\n");
      await w.git(writer.dir, "add", "-A");
      fs.writeFileSync(file, base);

      const cleaned = await w.cleanup();

      assert.equal(cleaned.exit, 0, JSON.stringify(cleaned));
      assert.equal(row(cleaned.value, writer.relative).reason, "unpreserved");
      assert.ok(fs.existsSync(file));
    } finally {
      w.f.cleanup();
    }
  });

  it("keeps registered control metadata when Git refuses an owned removal", async () => {
    const w = await world();

    try {
      const first = await w.launch();

      await w.integrate(first, await w.finish(first));

      const second = await w.launch();

      await w.integrate(second, await w.finish(second));
      await w.deliver();

      w.model.fail(
        (args) =>
          args[0] === "worktree" &&
          args[1] === "remove" &&
          same(defined(args[3], "argument"), first.dir),
        { exit: 1, stderr: "fatal: simulated permission refusal" },
        1
      );

      const partial = await w.cleanup();

      assert.equal(partial.exit, 2, JSON.stringify(partial));
      assert.equal(partial.reason, "cleanup-incomplete");

      const blocked = row(partial.value, first.relative);

      assert.equal(blocked.reason, "removal-failed");
      assert.ok(fs.existsSync(path.join(first.dir, ".git")));
      assert.ok(await w.isRegistered(first.dir));
      assert.ok(await w.has(candidateRef("test", "T1", 1)));
      assert.ok(await w.has(`refs/heads/${INTEGRATION_BRANCH}`));

      const retry = await w.cleanup();

      assert.equal(retry.exit, 0, JSON.stringify(retry));
      assert.ok(!fs.existsSync(first.dir));
      assert.equal(await w.ref(`refs/heads/${INTEGRATION_BRANCH}`), undefined);
    } finally {
      w.f.cleanup();
    }
  });

  // oxlint-disable eslint/no-await-in-loop -- each mode builds its own world; the modes run in turn
  it("reports a path-specific Git read fault and removes independent writers, for a HEAD read and a tree-diff read", async () => {
    for (const failure of ["head", "tree-diff"]) {
      const w = await world();

      try {
        const blocked = await w.launch();

        fs.writeFileSync(
          path.join(blocked.dir, "src/file.ts"),
          "preserved 1\n"
        );

        const saved = await w.abandon(blocked);
        const other = await w.launch();

        fs.writeFileSync(path.join(other.dir, "src/file.ts"), "preserved 2\n");
        await w.abandon(other);
        await w.close();

        if (failure === "tree-diff") {
          fs.writeFileSync(path.join(blocked.dir, "ignored"), "ignored\n");
        }

        const snapshotTree = await w.git(
          w.root,
          "rev-parse",
          `${saved}^{tree}`
        );

        w.model.fail(
          (args, cwd) =>
            same(cwd, blocked.dir) &&
            (failure === "head"
              ? args[0] === "rev-parse" && args[1] === "HEAD"
              : args[0] === "diff" &&
                args[1] === "--name-only" &&
                args.includes(snapshotTree)),
          { exit: 1, stderr: `fatal: simulated ${failure} read failure` },
          1
        );

        const partial = await w.cleanup();

        assert.equal(partial.exit, 2, JSON.stringify(partial));
        assert.equal(partial.reason, "cleanup-incomplete");

        const blockedRow = row(partial.value, blocked.relative);

        assert.equal(
          blockedRow.reason,
          failure === "head"
            ? "head-check-failed"
            : "preservation-check-failed",
          failure
        );
        assert.equal(blockedRow.code, "GIT_EXIT_1");
        assert.match(defined(blockedRow.message, "message"), /simulated/u);
        assert.ok(fs.existsSync(blocked.dir));
        assert.ok(await w.isRegistered(blocked.dir));
        assert.equal(await w.ref(abandonedRef("test", "T1", 1)), saved);
        assert.ok(partial.value.removed.includes(other.relative), failure);
        assert.ok(!fs.existsSync(other.dir));
        assert.ok(!(await w.isRegistered(other.dir)));

        fs.rmSync(path.join(blocked.dir, "ignored"), { force: true });

        const retry = await w.cleanup();

        assert.equal(retry.exit, 0, JSON.stringify(retry));
        assert.ok(!fs.existsSync(blocked.dir));
        assert.ok(!(await w.isRegistered(blocked.dir)));
        assert.equal(await w.ref(abandonedRef("test", "T1", 1)), saved);
      } finally {
        w.f.cleanup();
      }
    }
  });
  // oxlint-enable eslint/no-await-in-loop

  it("continues cleanup when the missing integration branch probe throws", async () => {
    const { w, writer } = await landed();

    try {
      await w.deliver();
      fs.rmSync(w.integration, { recursive: true, force: true });

      const { run } = w.f.deps;
      let probes = 0;

      w.f.deps.run = async (argv, options) => {
        if (
          same(options.cwd, w.root) &&
          argv[1] === "rev-parse" &&
          argv[2] === "--verify" &&
          argv[4] === `refs/heads/${INTEGRATION_BRANCH}`
        ) {
          probes += 1;
          throw new Error("simulated integration branch verification failure");
        }

        return await run(argv, options);
      };

      const partial = await w.cleanup();

      assert.equal(probes, 1);
      assert.equal(partial.exit, 2, JSON.stringify(partial));
      assert.equal(partial.reason, "cleanup-incomplete");

      const blocked = row(partial.value, INTEGRATION_PATH);

      assert.equal(blocked.reason, "registration-check-failed");
      assert.equal(blocked.code, "CLEANUP_FAILED");
      assert.match(
        defined(blocked.message, "message"),
        /simulated integration branch verification failure/u
      );
      assert.ok(partial.value.removed.includes(writer.relative));
      assert.ok(!fs.existsSync(writer.dir));
      assert.ok(await w.has(`refs/heads/${INTEGRATION_BRANCH}`));
    } finally {
      w.f.cleanup();
    }
  });

  it("removes the remnant and branch of a delivered integration after an interrupted cleanup", async () => {
    const { w } = await landed();

    try {
      await w.deliver();
      await w.git(w.root, "worktree", "remove", "--force", w.integration);
      fs.mkdirSync(w.integration);
      fs.writeFileSync(
        path.join(w.integration, "interrupted.tmp"),
        "left over"
      );

      const cleaned = await w.cleanup();

      assert.equal(cleaned.exit, 0, JSON.stringify(cleaned));
      assert.ok(!fs.existsSync(w.integration));
      assert.equal(await w.ref(`refs/heads/${INTEGRATION_BRANCH}`), undefined);
    } finally {
      w.f.cleanup();
    }
  });

  // oxlint-disable eslint/no-await-in-loop -- each mode builds its own world; the modes run in turn
  it("keeps deregistered remnants of unmerged work, for an active writer and for a moved integration", async () => {
    for (const mode of ["active-writer", "moved-integration"]) {
      const w = await world();

      try {
        const writer = await w.launch();
        const dir = mode === "moved-integration" ? w.integration : writer.dir;

        if (mode === "moved-integration") {
          await w.integrate(writer, await w.finish(writer));

          const source = await w.deliver();

          // A fix after the delivery moves the integration past the delivered source.
          fs.writeFileSync(path.join(w.integration, "src/file.ts"), "after\n");
          await w.add("integrate", {
            phase: "fix",
            commit: w.model.commit(w.integration, "after"),
            reason: "after",
          });
          assert.notEqual(
            source,
            await w.git(w.integration, "rev-parse", "HEAD")
          );
        }

        await w.git(w.root, "worktree", "remove", "--force", dir);
        fs.mkdirSync(dir);
        fs.writeFileSync(path.join(dir, "work"), "kept");

        const cleaned = await w.cleanup();

        assert.equal(cleaned.exit, 0, `${mode}: ${JSON.stringify(cleaned)}`);
        assert.equal(fs.readFileSync(path.join(dir, "work"), "utf-8"), "kept");
        assert.equal(row(cleaned.value, w.relative(dir)).reason, "unpreserved");
      } finally {
        w.f.cleanup();
      }
    }
  });
  // oxlint-enable eslint/no-await-in-loop

  it("keeps a registered integration that moved past its delivered source", async () => {
    const { w } = await landed();

    try {
      await w.deliver();
      fs.writeFileSync(path.join(w.integration, "src/file.ts"), "after\n");
      w.model.commit(w.integration, "after");

      const cleaned = await w.cleanup();

      assert.equal(cleaned.exit, 0, JSON.stringify(cleaned));
      assert.equal(row(cleaned.value, INTEGRATION_PATH).reason, "non-terminal");
      assert.ok(fs.existsSync(w.integration));
    } finally {
      w.f.cleanup();
    }
  });

  it("lists an ignored folder once and a lone ignored file by its path", async () => {
    const w = await world();

    try {
      const writer = await w.launch();

      await w.abandon(writer);
      await w.close();
      w.ignored.push("lone.tmp", "src/gen.tmp");

      for (const file of [
        "ignored/a",
        "ignored/b",
        "lone.tmp",
        "src/gen.tmp",
      ]) {
        fs.mkdirSync(path.dirname(path.join(writer.dir, file)), {
          recursive: true,
        });
        fs.writeFileSync(path.join(writer.dir, file), "kept\n");
      }

      // An empty ignored folder holds no file, so it neither keeps the worktree nor shows.
      fs.mkdirSync(path.join(writer.dir, "empty"));
      w.ignored.push("empty");

      const cleaned = await w.cleanup();
      const kept = row(cleaned.value, writer.relative);

      assert.equal(kept.reason, "unpreserved");
      assert.deepEqual(kept.paths, ["ignored/", "lone.tmp", "src/gen.tmp"]);
    } finally {
      w.f.cleanup();
    }
  });

  it("finishes after an interruption that follows the integration branch deletion", async () => {
    const { w, writer } = await landed();

    try {
      await w.deliver();

      const outside = path.join(w.root, "outside");

      w.model.worktree(outside, w.base);

      const head = await w.git(w.root, "rev-parse", "HEAD");
      const { run } = w.f.deps;
      let interrupted = 0;

      w.f.deps.run = async (argv, options) => {
        const out = await run(argv, options);

        if (argv[1] === "branch" && argv[2] === "-D" && out.exit === 0) {
          interrupted += 1;
          throw new Error("interrupted after branch deletion");
        }

        return out;
      };

      const failed = await w.cleanup();

      assert.equal(interrupted, 1, JSON.stringify(failed));
      assert.equal(failed.exit, 2);
      assert.equal(await w.ref(`refs/heads/${INTEGRATION_BRANCH}`), undefined);

      const cleaned = await w.cleanup();

      assert.equal(cleaned.exit, 0, JSON.stringify(cleaned));
      assert.ok(!fs.existsSync(writer.dir));
      assert.ok(!fs.existsSync(w.integration));
      assert.ok(await w.isRegistered(outside));
      assert.equal(await w.git(w.root, "rev-parse", "HEAD"), head);
    } finally {
      w.f.cleanup();
    }
  });

  it("keeps open writers and the integration until close, then removes settled launches and keeps the undelivered branch", async () => {
    const w = await world();

    try {
      const first = await w.launch();

      fs.writeFileSync(path.join(first.dir, "src/file.ts"), "abandoned\n");

      const open = await w.cleanup();

      assert.equal(open.exit, 0, JSON.stringify(open));
      assert.ok(fs.existsSync(first.dir));
      assert.ok(fs.existsSync(w.integration));

      await w.abandon(first, "discard");

      const second = await w.launch();
      const candidate = await w.finish(second, "rejected\n");

      await w.add("integrate", {
        phase: "abandoned",
        task: "T1",
        candidate,
        reason: "reject",
      });
      await w.close();

      const cleaned = await w.cleanup();

      assert.equal(cleaned.exit, 0, JSON.stringify(cleaned));
      assert.ok(!fs.existsSync(first.dir));
      assert.ok(!fs.existsSync(second.dir));
      assert.ok(!fs.existsSync(w.integration));
      assert.ok(await w.has(`refs/heads/${INTEGRATION_BRANCH}`));
    } finally {
      w.f.cleanup();
    }
  });
  it("keeps a worktree that holds the caller working directory and removes the rest", async () => {
    const { w, writer } = await landed();

    try {
      await w.deliver();

      w.f.deps.cwd = () => path.join(w.integration, "src");

      const partial = await w.cleanup();

      assert.equal(partial.exit, 2, JSON.stringify(partial));
      assert.equal(partial.reason, "cleanup-incomplete");

      const held = row(partial.value, INTEGRATION_PATH);

      assert.equal(held.reason, "caller-cwd");
      assert.equal(held.code, "WORKTREE_HOLDS_CALLER_CWD");
      assert.ok(
        defined(held.message, "message")
          .replaceAll("\\", "/")
          .toLowerCase()
          .includes(w.root.replaceAll("\\", "/").toLowerCase())
      );
      assert.ok(!defined(held.message, "message").includes("Close processes"));
      assert.ok(fs.existsSync(path.join(w.integration, "src/file.ts")));
      assert.ok(await w.isRegistered(w.integration));
      assert.deepEqual(partial.value.removed, [writer.relative]);
      assert.ok(!fs.existsSync(writer.dir));

      w.f.deps.cwd = () => w.root;

      const retry = await w.cleanup();

      assert.equal(retry.exit, 0, JSON.stringify(retry));
      assert.ok(!fs.existsSync(w.integration));
      assert.ok(!(await w.isRegistered(w.integration)));
    } finally {
      w.f.cleanup();
    }
  });

  it("keeps a worktree whose recovery sibling holds the caller working directory", async (t) => {
    const { w } = await landed();

    try {
      await w.deliver();

      const recovery = path.join(
        path.dirname(w.integration),
        `.${path.basename(w.integration)}.cleanup-recovery`
      );

      copy(w.integration, recovery);
      fs.rmSync(w.integration, { recursive: true, force: true });
      w.f.deps.cwd = () => path.join(recovery, "src");

      const partial = await w.cleanup();

      assert.equal(partial.exit, 2, JSON.stringify(partial));

      const held = row(partial.value, INTEGRATION_PATH);

      assert.equal(held.reason, "caller-cwd");
      assert.equal(held.recoveryPath, w.relative(recovery));
      assert.ok(fs.existsSync(recovery));
      assert.ok(!fs.existsSync(w.integration));

      // Git follows the `.git` link file of the moved checkout back to its registration.
      const { run } = w.f.deps;

      w.f.deps.run = async (argv, options) =>
        await run(
          argv,
          same(options.cwd, recovery)
            ? { ...options, cwd: w.integration }
            : options
        );

      // The memory FS cannot rename a directory, so the mock moves it entry by entry.
      const original = fs.renameSync;

      const rename = t.mock.method(
        fs,
        "renameSync",
        (from: fs.PathLike, to: fs.PathLike) => {
          if (!fs.statSync(from).isDirectory()) {
            original(from, to);

            return;
          }

          copy(from.toString(), path.resolve(to.toString()));
          fs.rmSync(from.toString(), { recursive: true, force: true });
        }
      );

      try {
        w.f.deps.cwd = () => w.root;

        const retry = await w.cleanup();

        assert.equal(retry.exit, 0, JSON.stringify(retry));
        assert.ok(!fs.existsSync(w.integration));
        assert.ok(!fs.existsSync(recovery));
      } finally {
        rename.mock.restore();
      }
    } finally {
      w.f.cleanup();
    }
  });

  it("names the session working directory when Git refuses a removal of a present registered path", async () => {
    const { w, writer } = await landed();

    try {
      w.model.fail(
        (args) =>
          args[0] === "worktree" &&
          args[1] === "remove" &&
          same(defined(args[3], "argument"), writer.dir),
        { exit: 1, stderr: "fatal: simulated refusal" },
        1
      );

      const partial = await w.cleanup();

      assert.equal(partial.exit, 2, JSON.stringify(partial));

      const blocked = row(partial.value, writer.relative);

      assert.equal(blocked.reason, "removal-failed");
      assert.match(
        defined(blocked.message, "message"),
        /^Close processes using this path, including this session's own working directory,/u
      );
      assert.ok(fs.existsSync(writer.dir));
      assert.ok(await w.isRegistered(writer.dir));
    } finally {
      w.f.cleanup();
    }
  });

  it("names the session working directory when a sharing error blocks removal", async (t) => {
    const { w, writer } = await landed();

    try {
      w.f.deps.sleep = async () => {};

      const original = fs.rmSync;

      const rm = t.mock.method(
        fs,
        "rmSync",
        (target: fs.PathLike, options?: fs.RmOptions) => {
          if (same(target.toString(), writer.dir)) {
            throw Object.assign(new Error("simulated busy directory"), {
              code: "EBUSY",
            });
          }

          original(target, options);
        }
      );

      try {
        const partial = await w.cleanup();

        assert.equal(partial.exit, 2, JSON.stringify(partial));

        const blocked = row(partial.value, writer.relative);

        assert.equal(blocked.reason, "removal-failed");
        assert.match(
          defined(blocked.message, "message"),
          /^Close processes using this path, including this session's own working directory,/u
        );
      } finally {
        rm.mock.restore();
      }
    } finally {
      w.f.cleanup();
    }
  });

  it("removes the other worktrees while a remnant is locked, and the remnant and its refs after the release", async (t) => {
    const w = await world();

    try {
      const locked = await w.launch();
      const candidate = await w.finish(locked);

      await w.integrate(locked, candidate);

      const other = await w.launch();

      await w.integrate(other, await w.finish(other));
      await w.deliver();

      const outside = path.join(w.root, "outside");

      w.model.worktree(outside, w.base);
      await w.setRef("refs/dispatch/unrelated", w.base);

      // An interrupted cleanup leaves a directory that Git no longer registers.
      await w.git(w.root, "worktree", "remove", "--force", locked.dir);
      fs.mkdirSync(locked.dir);
      fs.writeFileSync(path.join(locked.dir, "interrupted.tmp"), "left over");
      w.f.deps.sleep = async () => {};

      const original = fs.rmSync;

      const rm = t.mock.method(
        fs,
        "rmSync",
        (target: fs.PathLike, options?: fs.RmOptions) => {
          if (same(target.toString(), locked.dir)) {
            throw Object.assign(new Error("simulated busy directory"), {
              code: "EBUSY",
            });
          }

          original(target, options);
        }
      );

      try {
        const partial = await w.cleanup();

        assert.equal(partial.exit, 2, JSON.stringify(partial));
        assert.equal(partial.reason, "cleanup-incomplete");
        assert.deepEqual(
          partial.value.removed.toSorted(),
          [other.relative, INTEGRATION_PATH].toSorted()
        );

        const blocked = row(partial.value, locked.relative);

        assert.equal(blocked.reason, "removal-failed");
        assert.equal(blocked.code, "EBUSY");
        assert.match(
          defined(blocked.message, "message"),
          /simulated busy directory/u
        );
        assert.ok(fs.existsSync(locked.dir));
        assert.equal(await w.ref(candidateRef("test", "T1", 1)), candidate);
        assert.equal(await w.ref(candidateRef("test", "T1", 2)), undefined);
        assert.ok(await w.has(`refs/heads/${INTEGRATION_BRANCH}`));
      } finally {
        rm.mock.restore();
      }

      const retry = await w.cleanup();

      assert.equal(retry.exit, 0, JSON.stringify(retry));
      assert.ok(!fs.existsSync(locked.dir));
      assert.equal(await w.ref(candidateRef("test", "T1", 1)), undefined);
      assert.equal(await w.ref(`refs/heads/${INTEGRATION_BRANCH}`), undefined);
      assert.equal(row(retry.value, outside).reason, "unowned");
      assert.ok(await w.isRegistered(outside));
      assert.equal(await w.ref("refs/dispatch/unrelated"), w.base);
    } finally {
      w.f.cleanup();
    }
  });

  it("keeps a writer whose registered control metadata cannot be verified", async () => {
    const { w, writer, candidate } = await landed();

    try {
      fs.rmSync(path.join(writer.dir, ".git"));
      fs.writeFileSync(
        path.join(
          w.root,
          ".git/worktrees",
          path.basename(writer.dir),
          "commondir"
        ),
        "../missing-common-dir\n"
      );

      const partial = await w.cleanup();

      assert.equal(partial.exit, 2, JSON.stringify(partial));
      assert.equal(partial.reason, "cleanup-incomplete");
      assert.equal(
        row(partial.value, writer.relative).reason,
        "control-metadata-unverifiable"
      );
      assert.ok(fs.existsSync(path.join(writer.dir, "src/file.ts")));
      assert.ok(await w.isRegistered(writer.dir));
      assert.equal(await w.ref(candidateRef("test", "T1", 1)), candidate);
    } finally {
      w.f.cleanup();
    }
  });

  it("reports and recovers a stranded cleanup preflight path", async (t) => {
    const w = await world();

    try {
      w.f.deps.hostOs = "win32";

      const writer = await w.launch();

      fs.writeFileSync(path.join(writer.dir, "src/file.ts"), "preserved\n");

      const saved = await w.abandon(writer);

      await w.close();

      const recovery = path.join(
        path.dirname(writer.dir),
        `.${path.basename(writer.dir)}.cleanup-recovery`
      );

      // Git follows the `.git` link file of the moved checkout back to its registration.
      const { run } = w.f.deps;

      w.f.deps.run = async (argv, options) =>
        await run(
          argv,
          same(options.cwd, recovery)
            ? { ...options, cwd: writer.dir }
            : options
        );

      let waits = 0;

      const wait = t.mock.method(Atomics, "wait", () => {
        waits += 1;

        return "timed-out";
      });

      let held = true;
      let refused = false;
      const original = fs.renameSync;

      // The memory FS cannot rename a directory, so the mock moves it entry by entry.
      const rename = t.mock.method(
        fs,
        "renameSync",
        (from: fs.PathLike, to: fs.PathLike) => {
          if (!fs.statSync(from).isDirectory()) {
            original(from, to);

            return;
          }

          const target = path.resolve(to.toString());
          const source = path.basename(from.toString());

          if (
            same(target, writer.dir) &&
            source.startsWith(`.${path.basename(writer.dir)}.cleanup-`)
          ) {
            // Without a holder, each move back is refused once.
            refused = held || !refused;

            if (refused) {
              throw Object.assign(new Error("simulated restore refusal"), {
                code: "EPERM",
              });
            }
          }

          copy(from.toString(), target);
          fs.rmSync(from.toString(), { recursive: true, force: true });
        }
      );

      try {
        const partial = await w.cleanup();

        assert.ok(waits > 0);
        assert.equal(partial.exit, 2, JSON.stringify(partial));
        assert.equal(partial.reason, "cleanup-incomplete");

        const blocked = row(partial.value, writer.relative);

        assert.equal(blocked.reason, "removal-failed");
        assert.equal(blocked.code, "WORKTREE_RESTORE_FAILED");
        assert.match(
          defined(blocked.message, "message"),
          /^Close processes using this path or fix its permissions,/u
        );
        assert.equal(blocked.recoveryPath, w.relative(recovery));
        assert.ok(fs.existsSync(recovery));
        assert.ok(!fs.existsSync(writer.dir));
        assert.ok(await w.isRegistered(writer.dir));
        assert.equal(await w.ref(abandonedRef("test", "T1", 1)), saved);

        held = false;
        refused = false;
        waits = 0;

        const retry = await w.cleanup();

        assert.equal(retry.exit, 0, JSON.stringify(retry));
        assert.equal(
          waits,
          2,
          "the move from the recovery path and the move of the probe each ride out one refusal"
        );
        assert.ok(!fs.existsSync(writer.dir));
        assert.ok(!fs.existsSync(recovery));
        assert.ok(!(await w.isRegistered(writer.dir)));
        assert.equal(await w.ref(abandonedRef("test", "T1", 1)), saved);
      } finally {
        rename.mock.restore();
        wait.mock.restore();
      }
    } finally {
      w.f.cleanup();
    }
  });
});
