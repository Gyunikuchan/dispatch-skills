import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import { isRecord } from "../../../skills/dispatch/scripts/lib/json.ts";
import { appendRecords } from "../../../skills/dispatch/scripts/toolkit/ledger-append.ts";
import { FILE_PLAN } from "../../helpers/artifacts.ts";
import { narrow, text, withFields } from "../../helpers/guards.ts";
import { head, landTask } from "./delivery-run.ts";
import { snapshot } from "./repo-snapshot.ts";
import { toolkitRepo } from "./toolkit-repo.ts";

export type Repo = Awaited<ReturnType<typeof toolkitRepo>>;

export const base = {
  "keep.txt": "keep\n",
  "other.txt": "other\n",
  "second.txt": "second\n",
};

// One integrated increment: the integration holds the default T1 change; each call gets its own copy of one build per argument list.
const integratedIncrement = snapshot(
  "sync-increment",
  async (files: Record<string, string>, source: string) => {
    const r = await toolkitRepo(source, files);

    await landTask(r);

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

export const integrationHead = (r: Repo) =>
  r.git(["rev-parse", "HEAD"], r.integration);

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

// Commits a change in the integration worktree as a repair; a null content removes the file.
export const repair = async (r: Repo, files: Record<string, string | null>) => {
  for (const [name, content] of Object.entries(files)) {
    const file = path.join(r.integration, name);

    if (content === null) {
      fs.rmSync(file);
    } else {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, content);
    }
  }

  const fixed = await r.run(["worktree", "commit", "--reason", "fix"]);

  assert.equal(fixed.exit, 0, JSON.stringify(fixed));

  return integrationHead(r);
};

// The no-target `brief fix-review-lite` of a session: its result fields, brief text and diff text.
export const syncBrief = async (r: Repo) => {
  const result = await r.run(["brief", "fix-review-lite"]);

  assert.equal(result.exit, 0, JSON.stringify(result));
  assert.ok(isRecord(result.value));

  const { briefPath, diffPath } = narrow(
    result.value,
    withFields({ briefPath: text, diffPath: text })
  );

  return {
    value: result.value,
    brief: fs.readFileSync(briefPath, "utf-8"),
    diff: fs.readFileSync(diffPath, "utf-8"),
  };
};

// The labelled sections of a sync diff file, one title per section.
export const sectionTitles = (diff: string) =>
  diff.split("\n").filter((line) => line.startsWith("=== "));
