import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import { parseJson } from "../../../skills/dispatch/scripts/lib/json.ts";
import { main } from "../../../skills/dispatch/scripts/toolkit/cli.ts";
import type { CliDeps } from "../../../skills/dispatch/scripts/toolkit/handler.ts";
import { foldLedger } from "../../../skills/dispatch/scripts/toolkit/ledger.ts";
import { SUMMARY_MAX_BYTES } from "../../../skills/dispatch/scripts/toolkit/output.ts";
import {
  defined,
  flag,
  listOf,
  narrow,
  nullable,
  numeric,
  optional,
  text,
  withFields,
} from "../../helpers/guards.ts";
import { addCriterion, planSource } from "./toolkit-repo.ts";
import type { toolkitRepo } from "./toolkit-repo.ts";

export type Repo = Awaited<ReturnType<typeof toolkitRepo>>;

// What the shared readers use of a repository, so the Git model fixtures of the unit tier fit too.
interface Landed {
  session: string;
  deps: CliDeps;
}

const envelopeShape = withFields({
  ok: flag,
  summary: text,
  path: optional(nullable(text)),
  reason: optional(text),
  step: optional(text),
  help: optional(text),
});

export const landSummary = withFields({
  tasks: listOf(
    withFields({
      task: text,
      launch: numeric,
      steps: withFields({ submit: text, integrate: text }),
      commit: text,
    })
  ),
  check: text,
});

export const summaryOf = (envelope: { summary: string }) => {
  const { tasks, check } = narrow(parseJson(envelope.summary), landSummary);

  return { tasks, check, only: defined(tasks[0]) };
};

export const landValue = withFields({
  tasks: listOf(
    withFields({
      task: text,
      launch: numeric,
      steps: withFields({ submit: text, integrate: text }),
      commit: text,
    })
  ),
  check: nullable(
    withFields({
      executed: numeric,
      reused: numeric,
      failed: listOf(text),
      checks: listOf(withFields({ command: text })),
    })
  ),
});

// The shared test helper drops `step` and `help`, so this call reads the raw envelope.
export const call = async (
  r: Landed,
  args: string[],
  hook?: CliDeps["hook"]
) => {
  const lines: string[] = [];

  const exit = await main([...args, "--session", r.session], {
    ...r.deps,
    stdout: (line) => {
      lines.push(line);
    },
    ...(hook && { hook }),
  });

  assert.equal(lines.length, 1);

  const envelope = narrow(parseJson(defined(lines[0])), envelopeShape);

  assert.ok(Buffer.byteLength(envelope.summary) <= SUMMARY_MAX_BYTES);

  const value =
    envelope.path === undefined ||
    envelope.path === null ||
    envelope.path === ""
      ? null
      : parseJson(fs.readFileSync(envelope.path, "utf-8"));

  return { exit, envelope, value };
};

export const exited = async (r: Repo, args: string[]) => {
  const { exit } = await r.run(args);

  return exit;
};

export const shape = (r: Pick<Landed, "session">) =>
  foldLedger(r.session).records.map((record) => {
    const { phase } = record.data;

    return `${record.kind}:${typeof phase === "string" ? phase : ""}`;
  });

export const rows = (
  r: Pick<Landed, "session">,
  kind: string,
  phase?: string
) =>
  foldLedger(r.session).records.filter(
    (record) =>
      record.kind === kind &&
      (phase === undefined || record.data.phase === phase)
  );

export const write = async (r: Repo, task = "T1", content = "writer\n") => {
  const made = await r.run(["worktree", "create", task]);

  assert.equal(made.exit, 0, JSON.stringify(made));

  const { path: wtPath } = narrow(
    defined(made.value),
    withFields({ path: text })
  );

  fs.writeFileSync(path.join(r.session, wtPath, "src/file.ts"), content);
};

export const crashAt = (point: string, nth = 1) => {
  let seen = 0;

  return (at: string) => {
    if (at === point) {
      seen += 1;

      if (seen === nth) {
        throw new Error("simulated crash");
      }
    }
  };
};

export const conflictInIntegration = async (r: Repo) => {
  fs.writeFileSync(path.join(r.integration, "src/file.ts"), "integration\n");

  const prepared = await r.run(["worktree", "commit", "--reason", "prepare"]);

  assert.equal(prepared.exit, 0);
};

export const twoTasks = addCriterion(
  planSource
    .replace(
      "| T1 | File | Works | none | SC1 |",
      "| T1 | File | Works | none | SC1 |\n| T2 | Other | Works | none | SC2 |"
    )
    .replace(
      "## Success Criteria",
      "### T2 — Other\n#### [MODIFY] src/file.ts\n- Purpose: other.\n\n## Success Criteria"
    ),
  {
    id: "SC2",
    title: "Other works",
    evidence: "check",
  }
);

// T2 adds a file of its own, so the two tasks land without a conflict.
export const independentTasks = twoTasks.replace(
  "### T2 — Other\n#### [MODIFY] src/file.ts",
  "### T2 — Other\n#### [NEW] src/other.ts"
);

assert.notEqual(independentTasks, twoTasks, "the T2 entry is in the plan");

export const ledgerEvidence = (r: Pick<Landed, "session">) =>
  rows(r, "evidence");
