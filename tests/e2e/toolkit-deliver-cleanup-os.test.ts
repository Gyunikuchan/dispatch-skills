import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";

import { isSharingCode } from "../../skills/dispatch/scripts/lib/fs-ext.ts";
import {
  abandonedRef,
  candidateRef,
} from "../../skills/dispatch/scripts/toolkit/refs.ts";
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
  registered,
} from "./helpers/deliver-fixture.ts";
import { toolkitRepo } from "./helpers/toolkit-repo.ts";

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

const ONLY_WINDOWS =
  process.platform === "win32"
    ? false
    : "only Windows locks a held working directory";

const isRefusedAsShared = (work: () => void) => {
  try {
    work();

    return false;
  } catch (error) {
    return isSharingCode(error);
  }
};

const keptRow = (value: unknown, relative: string) =>
  defined(
    narrow(value, cleanupGuard).kept.find((row) => row.path === relative),
    `kept row of ${relative}`
  );

describe("toolkit delivery cleanup against OS semantics", () => {
  // The unit cleanup tests simulate this refusal with an EBUSY from `rmSync`.
  it(
    "a directory that holds a working directory refuses removal and a move with a sharing code",
    { skip: ONLY_WINDOWS },
    async () => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), "held-directory-"));
      const dir = path.join(root, "held");

      fs.mkdirSync(dir);

      const holder = await holdCwd(dir);

      try {
        assert.ok(
          isRefusedAsShared(() => {
            fs.rmSync(dir, { recursive: true, force: true });
          })
        );
        assert.ok(
          isRefusedAsShared(() => {
            fs.renameSync(dir, path.join(root, "moved"));
          })
        );
        assert.ok(fs.existsSync(dir));
      } finally {
        await holder.release();
        fs.rmSync(root, { recursive: true, force: true });
      }
    }
  );

  it(
    "keeps an abandoned writer registered while it is locked, keeps bytes changed after the release and then removes it",
    { skip: ONLY_WINDOWS },
    async () => {
      const r = await toolkitRepo();

      let holder: Awaited<ReturnType<typeof holdCwd>> | undefined;

      try {
        await r.level();

        const made = await r.run(["worktree", "create", "T1"]);
        const relative = narrow(made.value, createdGuard).path;
        const writer = path.join(r.session, relative);
        const file = path.join(writer, "src/file.ts");

        fs.writeFileSync(file, "preserved\n");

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

        // Without the move probe, a removal deletes files before it reaches the held folder.
        holder = await holdCwd(path.dirname(file));

        const locked = await r.run(["worktree", "cleanup"]);

        assert.equal(locked.exit, 2, JSON.stringify(locked));
        assert.equal(locked.output.reason, "cleanup-incomplete");
        assert.equal(keptRow(locked.value, relative).reason, "removal-failed");
        assert.ok(fs.existsSync(path.join(writer, ".git")));
        assert.equal(fs.readFileSync(file, "utf-8"), "preserved\n");
        assert.ok(registered(r, writer));
        assert.equal(r.git(["rev-parse", abandonedRefName]), saved);

        await holder.release();
        fs.writeFileSync(file, "changed after interruption\n");

        const changed = await r.run(["worktree", "cleanup"]);

        assert.equal(changed.exit, 0, JSON.stringify(changed));

        const kept = keptRow(changed.value, relative);

        assert.equal(kept.reason, "unpreserved");
        assert.deepEqual(kept.paths, ["src/file.ts"]);
        assert.equal(
          fs.readFileSync(file, "utf-8"),
          "changed after interruption\n"
        );
        assert.ok(registered(r, writer));

        fs.writeFileSync(file, "preserved\n");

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

  it("refuses a cleanup recovery link, beside the worktree or in its place, without following it", async () => {
    const { r, writer } = await prepared();

    try {
      const relative = path.relative(r.session, writer).replaceAll("\\", "/");

      const recovery = path.join(
        path.dirname(writer),
        `.${path.basename(writer)}.cleanup-recovery`
      );

      const outside = path.join(r.root, "outside-recovery-target");
      const sentinel = path.join(outside, "keep.txt");

      fs.mkdirSync(outside);
      fs.writeFileSync(sentinel, "keep\n");
      fs.symlinkSync(outside, recovery, "junction");

      const refused = async (code: string) => {
        const result = await r.run(["worktree", "cleanup"]);

        assert.equal(result.exit, 2, JSON.stringify(result));
        assert.equal(result.output.reason, "cleanup-incomplete");

        const blocked = keptRow(result.value, relative);

        assert.equal(blocked.reason, "recovery-failed");
        assert.equal(blocked.code, code);
        assert.equal(
          blocked.recoveryPath,
          path.relative(r.session, recovery).replaceAll("\\", "/")
        );
        assert.ok(fs.lstatSync(recovery).isSymbolicLink());
        assert.equal(fs.readFileSync(sentinel, "utf-8"), "keep\n");
        assert.ok(registered(r, writer));
        assert.equal(
          r.git(["rev-parse", candidateRef("test", "T1", 1)]).length,
          40
        );
      };

      await refused("WORKTREE_RECOVERY_PATH_CONFLICT");
      assert.ok(fs.existsSync(path.join(writer, "src/file.ts")));

      fs.rmSync(writer, { recursive: true, force: true });
      await refused("WORKTREE_RECOVERY_UNVERIFIABLE");
      assert.ok(!fs.existsSync(writer));
    } finally {
      r.cleanup();
    }
  });

  it("removes a merged writer, and then its deregistered remnant, without following an ignored junction", async () => {
    const { r, writer } = await prepared();

    try {
      const target = path.join(r.session, "link-target");
      const relative = path.relative(r.session, writer).replaceAll("\\", "/");

      const removes = async () => {
        fs.symlinkSync(target, path.join(writer, "ignored"), "junction");

        const cleaned = await r.run(["worktree", "cleanup"]);

        assert.equal(cleaned.exit, 0, JSON.stringify(cleaned));
        assert.deepEqual(narrow(cleaned.value, cleanupGuard).removed, [
          relative,
        ]);
        assert.ok(!fs.existsSync(writer));
        assert.equal(
          fs.readFileSync(path.join(target, "keep"), "utf-8"),
          "keep"
        );
      };

      fs.mkdirSync(target);
      fs.writeFileSync(path.join(target, "keep"), "keep");
      fs.writeFileSync(path.join(writer, "src/file.ts"), "later\n");
      await removes();
      assert.ok(!registered(r, writer));

      // An interrupted cleanup leaves a directory that Git no longer registers.
      fs.mkdirSync(writer);
      fs.writeFileSync(path.join(writer, "unlinked.tmp"), "held");
      await removes();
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
