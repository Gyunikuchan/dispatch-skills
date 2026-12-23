// What every e2e delivery test reads and drives: integration records, commits, refusals and stops.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import { foldLedger } from "../../../skills/dispatch/scripts/toolkit/ledger.ts";
import { rowsOf } from "../../../skills/dispatch/scripts/toolkit/records.ts";
import type { PhaseOf } from "../../../skills/dispatch/scripts/toolkit/records.ts";
import {
  flag,
  listOf,
  optional,
  text,
  withFields,
  narrow,
} from "../../helpers/guards.ts";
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

export const head = (r: Pick<ToolkitRepo, "git">) =>
  r.git(["rev-parse", "HEAD"]);

export const tree = (r: Pick<ToolkitRepo, "git">, rev: string, cwd?: string) =>
  r.git(["rev-parse", `${rev}^{tree}`], cwd);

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

/** Lands a T1 writer that holds `files`, by default a changed `src/file.ts`; returns the writer directory. */
export const landTask = async (
  r: Pick<ToolkitRepo, "session" | "run" | "level">,
  files?: Record<string, string>
) => {
  await r.level();

  const made = await r.run(["worktree", "create", "T1"]);

  const writer = path.join(
    r.session,
    narrow(made.value, withFields({ path: text })).path
  );

  for (const [name, content] of Object.entries(
    files ?? { "src/file.ts": "delivered\n" }
  )) {
    fs.mkdirSync(path.dirname(path.join(writer, name)), { recursive: true });
    fs.writeFileSync(path.join(writer, name), content);
  }

  const landed = await r.run(["worktree", "land", "T1"]);

  assert.equal(landed.exit, 0, JSON.stringify(landed.output));

  return writer;
};
