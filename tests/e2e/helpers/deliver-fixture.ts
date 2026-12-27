import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import { FILE_PLAN } from "../../helpers/artifacts.ts";
import { head, integrationHead, landTask } from "./delivery-run.ts";
import { snapshot } from "./repo-snapshot.ts";
import { toolkitRepo } from "./toolkit-repo.ts";
import type { ToolkitRepo } from "./toolkit-repo.ts";

export const ref = "refs/dispatch/test/delivered-source";

export const base = {
  "keep.txt": "keep\n",
  "del.txt": "del\n",
  "exec.sh": "#!/bin/sh\n",
  "swap-a": "file\n",
  "swap-b/inner.txt": "inner\n",
};

export const binary = Buffer.from([0, 255, 254, 10, 32, 32, 13, 10, 32, 32]);

/** A landed T1 increment; each call gets its own copy of one build. */
export const prepared = snapshot("deliver-prepared", async () => {
  const r = await toolkitRepo(FILE_PLAN, base);

  const writer = await landTask(r);

  return { r, writer };
});

export const change = async (r: ToolkitRepo) => {
  const w = r.integration;

  fs.writeFileSync(path.join(w, "src/file.ts"), "final\n");
  fs.mkdirSync(path.join(w, "bin"));
  fs.writeFileSync(path.join(w, "bin/blob.bin"), binary);
  fs.rmSync(path.join(w, "del.txt"));
  fs.rmSync(path.join(w, "swap-a"));
  fs.mkdirSync(path.join(w, "swap-a"));
  fs.writeFileSync(path.join(w, "swap-a/child"), "child\n");
  fs.rmSync(path.join(w, "swap-b"), { recursive: true });
  fs.writeFileSync(path.join(w, "swap-b"), "now a file\n");

  if (process.platform === "win32") {
    r.git(["update-index", "--chmod=+x", "exec.sh"], w);
  } else {
    fs.chmodSync(path.join(w, "exec.sh"), 0o755);
  }

  const committed = await r.run(["worktree", "commit", "--reason", "final"]);

  assert.equal(committed.exit, 0);

  return integrationHead(r);
};

// A verified integration fix that is ready to deliver; each call gets its own copy of one build.
export const ready = snapshot("deliver-ready", async () => {
  const { r, writer } = await prepared();

  const from = head(r);

  const source = await change(r);

  return { r, from, source, writer };
});

export const caller = (r: ToolkitRepo) => ({
  head: head(r),
  branch: r.git(["symbolic-ref", "--short", "HEAD"]),
  index: r.git(["ls-files", "--stage", "-z"]),
  keep: fs.existsSync(path.join(r.root, "keep.txt"))
    ? fs.readFileSync(path.join(r.root, "keep.txt"))
    : null,
});

const cat = (r: ToolkitRepo, spec: string) => {
  const t = spawnSync("git", ["cat-file", "-t", spec], {
    cwd: r.root,
    encoding: "utf-8",
  });

  if (t.status !== 0 && t.status !== null) {
    return null;
  }

  const type = t.stdout.trim();

  return type === "blob"
    ? spawnSync("git", ["cat-file", "blob", spec], { cwd: r.root }).stdout
    : type;
};

const pathKey = (value: string) => {
  const resolved = path.resolve(value).replace(/^\\\\\?\\/u, "");

  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
};

export const registered = (r: ToolkitRepo, cwd: string) =>
  r
    .git(["worktree", "list", "--porcelain"])
    .split(/\r?\n/u)
    .filter((line) => line.startsWith("worktree "))
    .some((line) => pathKey(line.slice(9)) === pathKey(cwd));

export const assertMatchesSource = (
  r: ToolkitRepo,
  from: string,
  source: string
) => {
  const names = r
    .git(["diff", "--name-only", "--no-renames", "-z", from, source])
    .split("\0")
    .filter(Boolean);

  assert.ok(names.length >= 6, names.join(","));

  for (const name of names) {
    const want = cat(r, `${source}:${name}`);

    const file = path.join(r.root, name);

    if (want === null) {
      assert.equal(fs.existsSync(file), false, name);
    } else if (want === "tree") {
      assert.ok(fs.statSync(file).isDirectory(), name);
    } else {
      assert.ok(fs.statSync(file).isFile(), name);
      assert.deepEqual(fs.readFileSync(file), want, name);
    }
  }
};

export const subject = "deliver increment";

const message = (r: Pick<ToolkitRepo, "session">) => {
  const file = path.join(r.session, "message.txt");

  fs.writeFileSync(file, `${subject}\n`);

  return file;
};

export const deliverCommit = async (
  r: Pick<ToolkitRepo, "session" | "run" | "seedDeliverable">,
  hook?: Parameters<ToolkitRepo["run"]>[1]
) => {
  await r.seedDeliverable();

  return await r.run(["worktree", "deliver", "--commit", message(r)], hook);
};

export const deliveredPaths = (
  r: Pick<ToolkitRepo, "git">,
  from: string,
  source: string
) =>
  r
    .git(["diff", "--name-only", "--no-renames", from, source])
    .split("\n")
    .filter(Boolean);

export const noCommit = (r: Pick<ToolkitRepo, "git">) => {
  assert.ok(
    !r.git(["log", "--all", "--format=%s"]).includes(subject),
    "no commit was made"
  );
};
