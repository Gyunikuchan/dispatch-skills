import fs from "node:fs";
import path from "node:path";

import { currentBase } from "../../../../skills/dispatch/scripts/toolkit/integration-state.ts";
import { foldLedger } from "../../../../skills/dispatch/scripts/toolkit/ledger.ts";
import { appendOne } from "../../../helpers/append-one.ts";
import { cleanSpec, planOf } from "../../../helpers/artifacts.ts";
import type { PlanTask } from "../../../helpers/artifacts.ts";
import { recordBound } from "../../../helpers/ledger-setup.ts";
import { callTool } from "../../../helpers/session-call.ts";
import type { CallScope } from "../../../helpers/session-call.ts";
import { sessionFixture } from "../../../helpers/session-world.ts";
import { minimalConfig } from "../../../helpers/skill-copy.ts";
import { writeStory } from "../../../helpers/story.ts";
import type { IntegrationGit } from "./integration-git.ts";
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
  // A med or high risk render prepares a cold read from the shipped template.
  const template = "references/templates/cold-read-brief.md";
  fs.mkdirSync(path.dirname(path.join(skillRoot, template)), {
    recursive: true,
  });
  fs.writeFileSync(
    path.join(skillRoot, template),
    fs.readFileSync(path.resolve("skills/dispatch", template))
  );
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

/** Records the delivery of the integration commit `head` as the caller commit `commit`, with the story that a delivery needs. */
export const recordDelivered = async (
  f: Pick<Session, "root" | "session" | "deps">,
  head: string,
  commit = head
) => {
  await append(f, {
    kind: "integrate",
    by: "tool",
    data: {
      phase: "delivered",
      dest: { path: f.root, branch: "main" },
      from: currentBase(foldLedger(f.session)),
      source: head,
    },
  });
  await append(f, {
    kind: "integrate",
    by: "tool",
    data: { phase: "committed", commit, source: head },
  });
  await writeStory(f);
};

/**
 * Delivers the integration, then opens a follow-up on a caller branch that another author's commit and a named commit moved, and fixes one file in it.
 * `src/both.ts` holds work of this session and of the other author; `src/other.ts` is the other author's alone.
 * Without `include`, the follow-up names no commit; without `others`, the other author makes none.
 */
export const openFollowUpWork = async (
  f: Pick<Session, "root" | "session" | "deps">,
  repo: IntegrationGit,
  { include = true, others = true } = {}
) => {
  const callerCommit = (files: Record<string, string>) => {
    for (const [name, body] of Object.entries(files)) {
      const file = path.join(f.root, name);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, body);
    }

    return repo.git.commit(f.root);
  };

  const first = await repo.commit({ "src/both.ts": "ours\n" });

  await recordDelivered(
    f,
    first.head,
    callerCommit({ "src/task-1.ts": "one\n", "src/both.ts": "ours\n" })
  );

  const theirs: Record<string, string> = others
    ? { "src/both.ts": "ours\ntheirs\n", "src/other.ts": "x\n" }
    : {};

  const named = { "src/named.ts": "named\n" };

  const foreign = others ? callerCommit(theirs) : "";
  const to = callerCommit(named);
  const merge = await repo.commit({ ...theirs, ...named });

  await append(f, {
    kind: "integrate",
    by: "tool",
    data: {
      phase: "reopened",
      from: repo.base,
      to,
      head: first.head,
      merge: merge.head,
      included: include ? [{ commit: to, reason: "asked for" }] : [],
    },
  });

  const fixed = await repo.commit({ "src/task-1.ts": "two\n" });

  await append(f, {
    kind: "integrate",
    by: "tool",
    data: { phase: "fix", commit: fixed.head, reason: "a tweak" },
  });

  return {
    ...fixed,
    /** The other author's commit, empty without one. */
    foreign,
    /** The caller commit that the follow-up starts from, which `include` names. */
    named: to,
    /** Delivers the follow-up. */
    land: async () => {
      await recordDelivered(
        f,
        fixed.head,
        callerCommit({ "src/task-1.ts": "two\n" })
      );
    },
  };
};

/** `callTool` with the arguments spread. */
export const invoke = async (f: CallScope, ...args: string[]) =>
  await callTool(f, args);
