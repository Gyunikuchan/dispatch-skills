import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import { appendRecords } from "../../../skills/dispatch/scripts/toolkit/ledger-append.ts";
import { foldLedger } from "../../../skills/dispatch/scripts/toolkit/ledger.ts";
import { rowsOf } from "../../../skills/dispatch/scripts/toolkit/records.ts";
import type { PhaseOf } from "../../../skills/dispatch/scripts/toolkit/records.ts";
import { FILE_PLAN } from "../../helpers/artifacts.ts";
import {
  flag,
  listOf,
  narrow,
  optional,
  text,
  withFields,
} from "../../helpers/guards.ts";
import { snapshot } from "./repo-snapshot.ts";
import { DELIVER, toolkitRepo } from "./toolkit-repo.ts";

export type Repo = Awaited<ReturnType<typeof toolkitRepo>>;

export const rows = <P extends PhaseOf<"integrate">>(
  r: Pick<Repo, "session">,
  phase: P
) => rowsOf(foldLedger(r.session), "integrate", phase);

export const base = {
  "keep.txt": "keep\n",
  "other.txt": "other\n",
  "second.txt": "second\n",
};

export const createdGuard = withFields({ path: text });

export const deliveredGuard = withFields({
  committed: flag,
  commit: text,
  source: text,
  from: text,
  noop: optional(flag),
  paths: listOf(text),
});

// Cases use independent repositories, so run them concurrently and name the failing case.
export const each = async (
  modes: string[],
  fn: (mode: string) => Promise<void>
) => {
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
};

// One integrated increment: the writer changes src/file.ts, integration holds it; each call gets its own copy of one build per argument list.
const integratedIncrement = snapshot(
  "sync-increment",
  async (files: Record<string, string>, source: string) => {
    const r = await toolkitRepo(source, files);

    await r.level();

    const made = await r.run(["worktree", "create", "T1"]);

    const writer = path.join(r.session, narrow(made.value, createdGuard).path);

    fs.mkdirSync(path.join(writer, "src"), { recursive: true });
    fs.writeFileSync(path.join(writer, "src/file.ts"), "delivered\n");

    const landed = await r.run(["worktree", "land", "T1"]);

    assert.equal(landed.exit, 0, JSON.stringify(landed));

    return { r };
  }
);

export const prepared = async (
  files: Record<string, string> = base,
  source = FILE_PLAN
) => {
  const { r } = await integratedIncrement(files, source);

  return r;
};

export const head = (r: Pick<Repo, "git">) => r.git(["rev-parse", "HEAD"]);

export const integrationHead = (r: Repo) =>
  r.git(["rev-parse", "HEAD"], r.integration);

export const tree = (r: Pick<Repo, "git">, rev: string, cwd?: string) =>
  r.git(["rev-parse", `${rev}^{tree}`], cwd);

// A commit by another session or the user, made on the caller branch.
export const callerCommit = (
  r: Pick<Repo, "git" | "root">,
  files: Record<string, string>,
  message = "caller change"
) => {
  for (const [name, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(r.root, name)), { recursive: true });
    fs.writeFileSync(path.join(r.root, name), content);
  }

  r.git(["add", "--", ...Object.keys(files)]);
  r.git(["commit", "-q", "-m", message]);

  return head(r);
};

export const callerState = (r: Pick<Repo, "git">) => ({
  head: head(r),
  ref: r.git(["rev-parse", "--abbrev-ref", "HEAD"]),
  index: r.git(["ls-files", "--stage"]),
  status: r.git(["status", "--porcelain", "--untracked-files=all"]),
  diff: r.git(["diff"]),
});

export const deliver = async (
  r: Pick<Repo, "run">,
  hook?: Parameters<Repo["run"]>[1]
) => await r.run(DELIVER, hook);

export const refused = (
  result: { exit: number; output: { reason: string | undefined } },
  reason: string
) => {
  assert.equal(result.exit, 4, JSON.stringify(result));
  assert.equal(result.output.reason, reason, JSON.stringify(result.output));
};

// Hook that stops the run at one point, as a killed process would.
export const stopAt = (point: string) => (at: string) => {
  if (at === point) {
    throw new Error("stop");
  }
};

export const hook = (r: Repo, name: string, body: string) => {
  fs.writeFileSync(
    path.join(r.root, ".git/hooks", name),
    `#!/bin/sh\n${body}\n`,
    { mode: 0o755 }
  );
};

export const resolveInIntegration = (
  r: Repo,
  files: Record<string, string>
) => {
  for (const [name, content] of Object.entries(files)) {
    fs.writeFileSync(path.join(r.integration, name), content);
    r.git(["add", "--", name], r.integration);
  }
};

export const unmerged = (r: Repo) =>
  r
    .git(["diff", "--name-only", "--diff-filter=U"], r.integration)
    .split("\n")
    .filter(Boolean);

export const parentsOf = (r: Repo, commit: string) =>
  r.git(["rev-list", "--parents", "-n", "1", commit], r.integration).split(" ");

export const resumeOf = async (r: Repo) => {
  const status = await r.run(["status", "show", "--resume"]);

  assert.equal(status.exit, 0, JSON.stringify(status.output));

  const { next, reason, action } = narrow(
    status.value,
    withFields({ next: text, reason: text, action: text })
  );

  return { next, reason, action };
};

// Runs the plan checks on the merged integration tree.
export const checked = async (r: Pick<Repo, "run">) => {
  const run = await r.run(["check", "run"]);

  assert.equal(run.exit, 0, JSON.stringify(run));
};

// The orchestrator's lite review note for the merge of one sync.
export const noteSyncReview = async (
  r: Pick<Repo, "deps">,
  session: string,
  merge: string
) => {
  await appendRecords(
    session,
    {
      kind: "note",
      by: "orchestrator",
      key: `sync-review:${merge}:1`,
      data: {
        text: `kind sync; commits=${merge}; raised 0; confirmed 0; rejected none; mode inline`,
      },
    },
    r.deps
  );
};
