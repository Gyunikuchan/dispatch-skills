import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import { foldLedger } from "../../../skills/dispatch/scripts/toolkit/ledger.ts";
import { rowsOf } from "../../../skills/dispatch/scripts/toolkit/records.ts";
import type { PhaseOf } from "../../../skills/dispatch/scripts/toolkit/records.ts";
import { writeFiles } from "../../helpers/files.ts";
import {
  flag,
  listOf,
  narrow,
  optional,
  text,
  withFields,
} from "../../helpers/guards.ts";
import { createdPath } from "../../helpers/session-results.ts";
import type { ToolkitRepo } from "./toolkit-repo.ts";

export const rows = <P extends PhaseOf<"integrate">>(
  r: Pick<ToolkitRepo, "session">,
  phase: P
) => rowsOf(foldLedger(r.session), "integrate", phase);

export const deliveredGuard = withFields({
  committed: flag,
  commit: text,
  source: text,
  from: text,
  ref: optional(text),
  noop: optional(flag),
  paths: listOf(text),
});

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

export const head = (r: Pick<ToolkitRepo, "git">) =>
  r.git(["rev-parse", "HEAD"]);

export const integrationHead = (r: Pick<ToolkitRepo, "git" | "integration">) =>
  r.git(["rev-parse", "HEAD"], r.integration);

export const tree = (r: Pick<ToolkitRepo, "git">, rev: string, cwd?: string) =>
  r.git(["rev-parse", `${rev}^{tree}`], cwd);

export const succeeds = async (
  r: Pick<ToolkitRepo, "run">,
  args: string[],
  hook?: Parameters<ToolkitRepo["run"]>[1]
) => {
  const result = await r.run(args, hook);

  assert.equal(result.exit, 0, JSON.stringify(result.output));

  return result.value;
};

const resumeGuard = withFields({
  next: text,
  reason: text,
  action: optional(text),
  guide: optional(text),
});

/** The step that `status show --resume` names. */
export const resume = async (r: Pick<ToolkitRepo, "run">) => {
  const { next, reason, action, guide } = narrow(
    await succeeds(r, ["status", "show", "--resume"]),
    resumeGuard
  );

  return { next, reason, action, guide };
};

/** Commits `files` on the caller's branch outside Dispatch, as the user or another session does. */
export const callerCommit = (
  r: Pick<ToolkitRepo, "git" | "root">,
  files: Record<string, string>,
  message = "caller change"
) => {
  writeFiles(r.root, files);
  r.git(["add", "--", ...Object.keys(files)]);
  r.git(["commit", "-qm", message]);

  return head(r);
};

export const refused = (
  result: { exit: number; output: { reason: string | undefined } },
  reason: string
) => {
  assert.equal(result.exit, 4, JSON.stringify(result));
  assert.equal(result.output.reason, reason, JSON.stringify(result.output));
};

export const gitHook = (
  r: Pick<ToolkitRepo, "root">,
  name: string,
  body: string
) => {
  fs.writeFileSync(
    path.join(r.root, ".git/hooks", name),
    `#!/bin/sh\n${body}\n`,
    { mode: 0o755 }
  );
};

export const landTask = async (
  r: Pick<ToolkitRepo, "session" | "run" | "approveLow">,
  files?: Record<string, string>
) => {
  await r.approveLow();

  const baseline = await r.run(["check", "run"]);

  assert.equal(baseline.exit, 0, JSON.stringify(baseline.output));

  const made = await r.run(["worktree", "create", "T1"]);

  const writer = path.join(r.session, createdPath(made));

  writeFiles(writer, files ?? { "src/file.ts": "delivered\n" });

  const landed = await r.run(["worktree", "land", "T1"]);

  assert.equal(landed.exit, 0, JSON.stringify(landed.output));

  return writer;
};
