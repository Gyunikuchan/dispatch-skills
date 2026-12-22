import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";

import {
  abandonedRef,
  candidateRef,
} from "../../skills/dispatch/scripts/toolkit/writers.ts";
import {
  defined,
  narrow,
  parseJson,
  text,
  withFields,
} from "../helpers/guards.ts";
import {
  cleanupGuard,
  createdGuard,
  prepared,
  ref,
  registered,
} from "./helpers/deliver-fixture.ts";
import { DELIVER, toolkitRepo } from "./helpers/toolkit-repo.ts";

const holdCwd = async (cwd: string) => {
  const child = spawn(
    process.execPath,
    [
      "-e",
      String.raw`process.stdout.write('ready\n');setInterval(()=>{},1000)`,
    ],
    {
      cwd,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    }
  );

  await once(defined(child.stdout, "stdout"), "data");

  const exited = once(child, "exit");

  return {
    release: async () => {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill();
      }

      await exited;
    },
  };
};

describe("toolkit delivery cleanup against OS semantics", () => {
  it(
    "cleanup continues after an owned removal fault and retains recovery refs",
    {
      skip:
        process.platform === "win32"
          ? false
          : "a held cwd blocks directory removal only on Windows",
    },
    async () => {
      const { r, writer } = await prepared();

      let holder: Awaited<ReturnType<typeof holdCwd>> | undefined;

      try {
        const next = await r.run(["worktree", "create", "T1"]);

        const nextPath = narrow(next.value, createdGuard).path;

        const other = path.join(r.session, nextPath);

        fs.writeFileSync(path.join(other, "src/file.ts"), "second delivered\n");

        const landed = await r.run(["worktree", "land", "T1"]);

        assert.equal(landed.exit, 0, JSON.stringify(landed.output));

        const delivered = await r.run(DELIVER);

        assert.equal(delivered.exit, 0, JSON.stringify(delivered));

        const unrelated = path.join(r.root, "outside-worktree");

        const unrelatedRef = "refs/dispatch/unrelated";

        r.git(["worktree", "add", "--detach", unrelated, "HEAD"]);
        r.git(["update-ref", unrelatedRef, "HEAD"]);
        // Model Git deregistering the integrated path before a held directory handle blocks cleanup.
        r.git(["worktree", "remove", "--force", writer]);
        fs.mkdirSync(writer);
        fs.writeFileSync(
          path.join(writer, "interrupted.tmp"),
          "retained until retry"
        );

        holder = await holdCwd(writer);

        const partial = await r.run(["worktree", "cleanup"]);

        assert.equal(partial.exit, 2, JSON.stringify(partial));
        assert.equal(partial.output.ok, false);
        assert.equal(partial.output.reason, "cleanup-incomplete");

        const partialValue = narrow(partial.value, cleanupGuard);

        assert.ok(
          partialValue.removed.includes(nextPath),
          JSON.stringify(partialValue)
        );

        const writerRelative = path
          .relative(r.session, writer)
          .replaceAll("\\", "/");

        const blocked = defined(
          partialValue.kept.find((row) => row.path === writerRelative),
          "blocked"
        );

        assert.equal(blocked.reason, "removal-failed");

        const code = defined(blocked.code, "code");

        assert.ok(code.length > 0);

        const message = defined(blocked.message, "message");

        assert.ok(message.length > 0);
        assert.ok(Buffer.byteLength(message, "utf-8") <= 1024);
        assert.match(message, /permission|busy|in use|remove/iu);
        assert.ok(fs.existsSync(writer));

        const listed = registered(r, writer);

        assert.equal(fs.existsSync(path.join(writer, ".git")), listed);
        assert.equal(
          r.git(["rev-parse", candidateRef("test", "T1", 1)]).length,
          40
        );
        assert.notEqual(
          spawnSync(
            "git",
            ["show-ref", "--verify", "--quiet", candidateRef("test", "T1", 2)],
            { cwd: r.root }
          ).status,
          0
        );
        assert.ok(r.git(["branch", "--list", "dispatch/test/integration"]));
        assert.equal(r.git(["rev-parse", ref]).length, 40);
        assert.ok(fs.existsSync(unrelated));
        assert.equal(
          r.git(["rev-parse", unrelatedRef]),
          r.git(["rev-parse", "HEAD"])
        );

        await defined(holder, "holder").release();

        const retry = await r.run(["worktree", "cleanup"]);

        assert.equal(retry.exit, 0, JSON.stringify(retry));
        assert.ok(!fs.existsSync(writer));
        assert.equal(
          r.git(["branch", "--list", "dispatch/test/integration"]),
          ""
        );
        assert.notEqual(
          spawnSync(
            "git",
            ["show-ref", "--verify", "--quiet", candidateRef("test", "T1", 1)],
            { cwd: r.root }
          ).status,
          0
        );
        assert.equal(r.git(["rev-parse", ref]).length, 40);
        assert.ok(fs.existsSync(unrelated));
        assert.equal(
          r.git(["rev-parse", unrelatedRef]),
          r.git(["rev-parse", "HEAD"])
        );
      } finally {
        await holder?.release();
        r.cleanup();
      }
    }
  );

  it("retains work when registered control metadata cannot be verified", async () => {
    const { r, writer } = await prepared();

    try {
      const control = fs.readFileSync(path.join(writer, ".git"), "utf-8");

      const target = defined(
        /^gitdir:\s*(?<link>.+?)\s*$/mu.exec(control)?.groups?.["link"],
        "link"
      );

      const admin = path.resolve(writer, target);

      fs.rmSync(path.join(writer, ".git"));
      fs.writeFileSync(
        path.join(admin, "commondir"),
        "../missing-common-dir\n"
      );

      const result = await r.run(["worktree", "cleanup"]);

      const relative = path.relative(r.session, writer).replaceAll("\\", "/");

      assert.equal(result.exit, 2, JSON.stringify(result));
      assert.equal(result.output.reason, "cleanup-incomplete");
      assert.ok(fs.existsSync(writer));
      assert.ok(
        narrow(result.value, cleanupGuard).kept.some(
          (row) =>
            row.path === relative &&
            row.reason === "control-metadata-unverifiable"
        )
      );
      assert.equal(
        r.git(["rev-parse", candidateRef("test", "T1", 1)]).length,
        40
      );
      assert.ok(registered(r, writer));
    } finally {
      r.cleanup();
    }
  });

  it(
    "keeps a preserved non-integrated writer registered across a lock and retries after release",
    {
      skip:
        process.platform === "win32"
          ? false
          : "a held cwd blocks directory removal only on Windows",
    },
    async () => {
      const r = await toolkitRepo();

      let holder: Awaited<ReturnType<typeof holdCwd>> | undefined;

      try {
        await r.level();

        const made = await r.run(["worktree", "create", "T1"]);

        const madeValue = narrow(made.value, createdGuard);

        const relative = madeValue.path;

        const writer = path.join(r.session, relative);

        fs.writeFileSync(path.join(writer, "src/file.ts"), "preserved\n");

        const abandoned = await r.run([
          "worktree",
          "abandon",
          "T1",
          "--reason",
          "preserve snapshot",
        ]);

        assert.equal(abandoned.exit, 0);

        const closed = await r.run(["worktree", "close", "--reason", "stop"]);

        assert.equal(closed.exit, 0);

        const abandonedRefName = abandonedRef("test", "T1", 1);

        const saved = r.git(["rev-parse", abandonedRefName]);

        holder = await holdCwd(writer);

        const partial = await r.run(["worktree", "cleanup"]);

        assert.equal(partial.exit, 2, JSON.stringify(partial));
        assert.equal(partial.output.reason, "cleanup-incomplete");
        assert.ok(
          narrow(partial.value, cleanupGuard).kept.some(
            (row) => row.path === relative && row.reason === "removal-failed"
          )
        );
        assert.ok(fs.existsSync(writer));
        assert.ok(fs.existsSync(path.join(writer, ".git")));
        assert.ok(registered(r, writer));
        assert.equal(r.git(["rev-parse", abandonedRefName]), saved);

        await defined(holder, "holder").release();

        const retry = await r.run(["worktree", "cleanup"]);

        assert.equal(retry.exit, 0, JSON.stringify(retry));
        assert.ok(!fs.existsSync(writer));
        assert.ok(!registered(r, writer));
        assert.equal(r.git(["rev-parse", abandonedRefName]), saved);
      } finally {
        await holder?.release();
        r.cleanup();
      }
    }
  );

  it("refuses a colliding cleanup recovery symlink without following it", async () => {
    const r = await toolkitRepo();

    try {
      await r.level();

      const made = await r.run(["worktree", "create", "T1"]);

      const madeValue = narrow(made.value, createdGuard);

      const relative = madeValue.path;

      const writer = path.join(r.session, relative);

      fs.writeFileSync(path.join(writer, "src/file.ts"), "preserved\n");

      const abandoned = await r.run([
        "worktree",
        "abandon",
        "T1",
        "--reason",
        "preserve snapshot",
      ]);

      assert.equal(abandoned.exit, 0);

      const closed = await r.run(["worktree", "close", "--reason", "stop"]);

      assert.equal(closed.exit, 0);

      const recovery = path.join(
        path.dirname(writer),
        `.${path.basename(writer)}.cleanup-recovery`
      );

      const outside = path.join(r.root, "outside-recovery-target");

      const sentinel = path.join(outside, "keep.txt");

      fs.mkdirSync(outside);
      fs.writeFileSync(sentinel, "keep\n");
      fs.symlinkSync(
        outside,
        recovery,
        process.platform === "win32" ? "junction" : "dir"
      );

      const abandonedRefName = abandonedRef("test", "T1", 1);

      const saved = r.git(["rev-parse", abandonedRefName]);

      const result = await r.run(["worktree", "cleanup"]);

      assert.equal(result.exit, 2, JSON.stringify(result));
      assert.equal(result.output.reason, "cleanup-incomplete");

      const blocked = defined(
        narrow(result.value, cleanupGuard).kept.find(
          (row) => row.path === relative
        ),
        "blocked"
      );

      assert.equal(blocked.reason, "recovery-failed");
      assert.equal(blocked.code, "WORKTREE_RECOVERY_PATH_CONFLICT");
      assert.equal(
        blocked.recoveryPath,
        path.relative(r.session, recovery).replaceAll("\\", "/")
      );
      assert.ok(fs.existsSync(writer));
      assert.equal(fs.lstatSync(recovery).isSymbolicLink(), true);
      assert.equal(fs.readFileSync(sentinel, "utf-8"), "keep\n");
      assert.ok(registered(r, writer));
      assert.equal(r.git(["rev-parse", abandonedRefName]), saved);
    } finally {
      r.cleanup();
    }
  });

  it(
    "keeps changed writer bytes after a locked cleanup retry",
    {
      skip:
        process.platform === "win32"
          ? false
          : "only Windows locks a held working directory",
    },
    async () => {
      const r = await toolkitRepo();

      let holder: Awaited<ReturnType<typeof holdCwd>> | undefined;

      try {
        await r.level();

        const made = await r.run(["worktree", "create", "T1"]);

        const madeValue = narrow(made.value, createdGuard);

        const relative = madeValue.path;

        const writer = path.join(r.session, relative);

        fs.writeFileSync(path.join(writer, "src/file.ts"), "preserved\n");

        const abandoned = await r.run([
          "worktree",
          "abandon",
          "T1",
          "--reason",
          "preserve snapshot",
        ]);

        assert.equal(abandoned.exit, 0);

        const closed = await r.run(["worktree", "close", "--reason", "stop"]);

        assert.equal(closed.exit, 0);

        const abandonedRefName = abandonedRef("test", "T1", 1);

        const saved = r.git(["rev-parse", abandonedRefName]);

        holder = await holdCwd(writer);

        const locked = await r.run(["worktree", "cleanup"]);

        assert.equal(locked.exit, 2);

        await defined(holder, "holder").release();

        fs.writeFileSync(
          path.join(writer, "src/file.ts"),
          "changed after interruption\n"
        );

        const retry = await r.run(["worktree", "cleanup"]);

        assert.equal(retry.exit, 0, JSON.stringify(retry));
        assert.ok(fs.existsSync(writer));
        assert.equal(
          fs.readFileSync(path.join(writer, "src/file.ts"), "utf-8"),
          "changed after interruption\n"
        );
        assert.ok(
          narrow(retry.value, cleanupGuard).kept.some(
            (row) =>
              row.path === relative &&
              row.reason === "unpreserved" &&
              (row.paths ?? []).includes("src/file.ts")
          )
        );
        assert.equal(r.git(["rev-parse", abandonedRefName]), saved);
        assert.ok(registered(r, writer));
      } finally {
        await holder?.release();
        r.cleanup();
      }
    }
  );

  it("retries removal of a deregistered worktree remnant without following links", async () => {
    const { r, writer } = await prepared();

    try {
      const target = path.join(r.session, "link-target");

      fs.mkdirSync(target);
      fs.writeFileSync(path.join(target, "keep"), "keep");
      // Simulate a cleanup interrupted after Git deregistered the worktree but before the directory was removed.
      r.git(["worktree", "remove", "--force", writer]);
      fs.mkdirSync(writer);
      fs.writeFileSync(path.join(writer, "unlinked.tmp"), "held");
      fs.symlinkSync(target, path.join(writer, "ignored"), "junction");

      const cleaned = await r.run(["worktree", "cleanup"]);

      assert.equal(cleaned.exit, 0);
      assert.ok(!fs.existsSync(writer));
      assert.equal(fs.readFileSync(path.join(target, "keep"), "utf-8"), "keep");
      assert.ok(
        JSON.stringify(narrow(cleaned.value, cleanupGuard).removed).includes(
          path.basename(writer)
        )
      );
    } finally {
      r.cleanup();
    }
  });

  it("keeps the worktree that holds the working directory of the spawned CLI", async () => {
    const { r, writer } = await prepared();

    try {
      const spawned = spawnSync(
        process.execPath,
        [
          path.resolve("skills/dispatch/scripts/dispatch.ts"),
          "worktree",
          "cleanup",
          "--session",
          r.session,
        ],
        { cwd: path.join(writer, "src"), encoding: "utf-8", windowsHide: true }
      );

      const envelope = parseJson(
        spawned.stdout.trim(),
        withFields({ summary: text, reason: text })
      );

      const value = parseJson(envelope.summary, cleanupGuard);
      const relative = path.relative(r.session, writer).replaceAll("\\", "/");

      assert.equal(spawned.status, 2, spawned.stderr);
      assert.equal(envelope.reason, "cleanup-incomplete");
      assert.equal(
        defined(
          value.kept.find((row) => row.path === relative),
          "kept row"
        ).reason,
        "caller-cwd"
      );
      assert.ok(fs.existsSync(path.join(writer, "src/file.ts")));
      assert.ok(registered(r, writer));
    } finally {
      r.cleanup();
    }
  });
});
