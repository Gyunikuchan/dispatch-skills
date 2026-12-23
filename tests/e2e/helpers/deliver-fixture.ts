import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import { foldLedger } from "../../../skills/dispatch/scripts/toolkit/ledger.ts";
import { rowsOf } from "../../../skills/dispatch/scripts/toolkit/records.ts";
import type { PhaseOf } from "../../../skills/dispatch/scripts/toolkit/records.ts";
import { FILE_PLAN } from "../../helpers/artifacts.ts";
import {
  flag,
  listOf,
  narrow,
  numeric,
  optional,
  text,
  withFields,
} from "../../helpers/guards.ts";
import { snapshot } from "./repo-snapshot.ts";
import { toolkitRepo } from "./toolkit-repo.ts";

export type Repo = Awaited<ReturnType<typeof toolkitRepo>>;

export type Session = Pick<
  Repo,
  "session" | "run" | "level" | "seedDeliverable"
>;

export const createdGuard = withFields({
  path: text,
  launch: optional(numeric),
});

export const deliverGuard = withFields({
  committed: flag,
  commit: optional(text),
  source: optional(text),
  from: optional(text),
  ref: optional(text),
  noop: optional(flag),
  paths: optional(listOf(text)),
});

export const cleanupGuard = withFields({
  removed: listOf(text),
  kept: listOf(
    withFields({
      path: text,
      reason: text,
      code: optional(text),
      message: optional(text),
      recoveryPath: optional(text),
      paths: optional(listOf(text)),
    })
  ),
});

export const rows = <P extends PhaseOf<"integrate">>(
  r: Pick<Repo, "session">,
  phase: P
) => rowsOf(foldLedger(r.session), "integrate", phase);

export const ref = "refs/dispatch/test/delivered-source";

export const base = {
  "keep.txt": "keep\n",
  "del.txt": "del\n",
  "exec.sh": "#!/bin/sh\n",
  "swap-a": "file\n",
  "swap-b/inner.txt": "inner\n",
};

export const binary = Buffer.from([0, 255, 254, 10, 32, 32, 13, 10, 32, 32]);

// Cases use independent repositories, so run them concurrently and name the failing case.
export const each = async (
  modes: string[],
  fn: (mode: string) => Promise<void>
) =>
  await Promise.all(
    modes.map(async (mode) => {
      try {
        await fn(mode);
      } catch (error) {
        throw Object.assign(new Error(`${mode}: ${String(error)}`), {
          cause: error,
        });
      }
    })
  );

/** Creates the T1 writer, edits `src/file.ts` (and `files`) and lands it; returns the writer directory. */
export const landTask = async (
  r: Session,
  files: Record<string, string> = {}
) => {
  await r.level();

  const made = await r.run(["worktree", "create", "T1"]);

  const writer = path.join(
    r.session,
    narrow(made.value, withFields({ path: text })).path
  );

  fs.writeFileSync(path.join(writer, "src/file.ts"), "delivered\n");

  for (const [name, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(writer, name)), { recursive: true });
    fs.writeFileSync(path.join(writer, name), content);
  }

  const landed = await r.run(["worktree", "land", "T1"]);

  assert.equal(landed.exit, 0, JSON.stringify(landed.output));

  return writer;
};

/** A landed T1 increment; each call gets its own copy of one build. */
export const prepared = snapshot("deliver-prepared", async () => {
  const r = await toolkitRepo(FILE_PLAN, base);

  const writer = await landTask(r);

  return { r, writer };
});

// Integration fix touching add, edit, delete, mode, binary bytes and both directory/file swaps.
export const change = async (r: Repo) => {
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

  return r.git(["rev-parse", "HEAD"], w);
};

// A verified integration fix that is ready to deliver; each call gets its own copy of one build.
export const ready = snapshot("deliver-ready", async () => {
  const { r } = await prepared();

  const from = r.git(["rev-parse", "HEAD"]);

  const source = await change(r);

  return { r, from, source };
});

export const caller = (r: Repo) => ({
  head: r.git(["rev-parse", "HEAD"]),
  branch: r.git(["symbolic-ref", "--short", "HEAD"]),
  index: r.git(["ls-files", "--stage", "-z"]),
  keep: fs.existsSync(path.join(r.root, "keep.txt"))
    ? fs.readFileSync(path.join(r.root, "keep.txt"))
    : null,
});

const cat = (r: Repo, spec: string) => {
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

export const registered = (r: Repo, cwd: string) =>
  r
    .git(["worktree", "list", "--porcelain"])
    .split(/\r?\n/u)
    .filter((line) => line.startsWith("worktree "))
    .some((line) => pathKey(line.slice(9)) === pathKey(cwd));

export const assertMatchesSource = (r: Repo, from: string, source: string) => {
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

// SECTION: commit-side helpers
export const subject = "deliver increment";

export const message = (r: Pick<Repo, "session">) => {
  const file = path.join(r.session, "message.txt");

  fs.writeFileSync(file, `${subject}\n`);

  return file;
};

/** Delivers with a commit message file; `hook` fires at the named delivery points. */
export const deliverCommit = async (
  r: Pick<Session, "session" | "run" | "seedDeliverable">,
  hook?: Parameters<Repo["run"]>[1]
) => {
  await r.seedDeliverable();

  return await r.run(["worktree", "deliver", "--commit", message(r)], hook);
};

export const gitHook = (r: Repo, name: string, body: string) => {
  fs.writeFileSync(
    path.join(r.root, ".git/hooks", name),
    `#!/bin/sh\n${body}\n`,
    { mode: 0o755 }
  );
};

export const deliveredPaths = (
  r: Pick<Repo, "git">,
  from: string,
  source: string
) =>
  r
    .git(["diff", "--name-only", "--no-renames", from, source])
    .split("\n")
    .filter(Boolean);

export const head = (r: Pick<Repo, "git">) => r.git(["rev-parse", "HEAD"]);

export const tree = (r: Pick<Repo, "git">, rev: string) =>
  r.git(["rev-parse", `${rev}^{tree}`]);

export const noCommit = (r: Pick<Repo, "git">) => {
  assert.ok(
    !r.git(["log", "--all", "--format=%s"]).includes(subject),
    "no commit was made"
  );
};

export const refused = (
  result: { exit: number; output: { reason: string | undefined } },
  reason: string
) => {
  assert.equal(result.exit, 4, JSON.stringify(result));
  assert.equal(result.output.reason, reason);
};

// Hook that stops the run at one point, as a killed process would.
export const stopAt = (point: string) => (at: string) => {
  if (at === point) {
    throw new Error("stop");
  }
};
