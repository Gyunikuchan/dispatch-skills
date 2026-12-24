import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import { main } from "../../../../skills/dispatch/scripts/toolkit/cli.ts";
import { foldLedger } from "../../../../skills/dispatch/scripts/toolkit/ledger.ts";
import { appendOne } from "../../../helpers/append-one.ts";
import { cleanSpec, planOf } from "../../../helpers/artifacts.ts";
import type { PlanTask } from "../../../helpers/artifacts.ts";
import { recordBound } from "../../../helpers/ledger-setup.ts";
import { sessionFixture } from "../../../helpers/session-world.ts";
import { minimalConfig } from "../../../helpers/skill-copy.ts";
import type { LedgerInput } from "./ledger-row.ts";

type Session = ReturnType<typeof sessionFixture>;

/** A plan of `count` independent tasks, each with one new file, one criterion and one command, beside a shared contract command. */
export const reportPlan = (count = 4) => {
  const numbers = Array.from({ length: count }, (_, index) => index + 1);

  return planOf(
    numbers.map((n): PlanTask => ({
      id: `T${n}`,
      title: `Task ${n}`,
      criteria: [`SC${n}`],
      files: [`[NEW] src/task-${n}.ts`],
    })),
    {
      checks: [
        ...numbers.map((n) => `node verify-${n}.js`),
        "node contract-check.js",
      ],
    }
  ).replace("# Work\n", "# Report fixture\n");
};

/** Appends one ledger record, past the command line, under its own key or one that no earlier record holds. */
export const append = async (
  f: Pick<Session, "session" | "deps">,
  record: LedgerInput
) =>
  await appendOne(
    f.session,
    { key: `${record.kind}:${foldLedger(f.session).lastSeq}`, ...record },
    f.deps
  );

/** A memory session bound to `source` as its plan, on a skill root that holds only the configuration a test writes there. */
export const reportFixture = async (
  source: string,
  { diagnostics = true } = {}
) => {
  const f = sessionFixture({ memory: true });
  const skillRoot = path.join(f.root, "isolated-skill");
  fs.mkdirSync(skillRoot);
  f.deps.skillRoot = skillRoot;

  if (!diagnostics) {
    fs.writeFileSync(
      path.join(skillRoot, "config.local.jsonc"),
      JSON.stringify(minimalConfig({ diagnostics: false }))
    );
  }

  f.artifact("brief.spec.md", cleanSpec());
  f.artifact("report.plan.md", source);
  await recordBound(f, { spec: "brief.spec.md", plan: "report.plan.md" });

  return { ...f, skillRoot };
};

/** Runs one toolkit action on the session through the command line and reads its one reply. */
export const invoke = async (f: Session, ...args: string[]) => {
  f.lines.splice(0);
  const exit = await main([...args, "--session", f.session], f.deps);
  assert.equal(f.lines.length, 1);

  return { exit, output: f.output() };
};

/** Records the delivery of the integration commit `head` as one that the caller already holds. */
export const recordDelivered = async (
  f: Pick<Session, "root" | "session" | "deps">,
  head: string
) => {
  await append(f, {
    kind: "integrate",
    by: "tool",
    data: {
      phase: "delivered",
      dest: { path: f.root, branch: "main" },
      from: head,
      source: head,
      noop: true,
    },
  });
};
