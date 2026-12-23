import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import { readManifest } from "../../../../skills/dispatch/scripts/lib/session.ts";
import { main } from "../../../../skills/dispatch/scripts/toolkit/cli.ts";
import { appendRecords } from "../../../../skills/dispatch/scripts/toolkit/ledger-append.ts";
import { foldLedger } from "../../../../skills/dispatch/scripts/toolkit/ledger.ts";
import {
  loadPlan,
  taskSection,
} from "../../../../skills/dispatch/scripts/toolkit/plan-view.ts";
import { planOf } from "../../../helpers/artifacts.ts";
import { defined, jsonObject, readJson } from "../../../helpers/guards.ts";
import type { JsonObject } from "../../../helpers/guards.ts";
import {
  recordOpened,
  recordPlanChecks,
  recordBound,
  recordLevel,
  recordConfirmed,
} from "../../../helpers/ledger-setup.ts";
import { sessionFixture } from "../../../helpers/session-world.ts";
import { gitModel } from "./git-model.ts";
import { skipLowApproval } from "./session.ts";

export const PLAN = planOf([
  {
    id: "T1",
    title: "File",
    criteria: ["SC1"],
    files: ["[MODIFY] src/file.ts"],
  },
  {
    id: "T2",
    title: "Other",
    prerequisites: "T1",
    criteria: ["SC2"],
    files: ["[MODIFY] src/other.ts"],
  },
]);

const WORKTREES = ".state/worktrees";

// A session of PLAN whose integration and writer checkouts live in the Git model; each helper appends the records that the toolkit writes between two resumes.
export const resumeSession = async (
  source = PLAN,
  files: Record<string, string> = {},
  memory = true
) => {
  const f = sessionFixture({ memory });
  const git = gitModel([".scratch"]);
  f.deps.run = git.run;
  // The session runs at `low`, where plan approval is skipped only by config.
  skipLowApproval(f);
  fs.mkdirSync(path.join(f.root, "src"), { recursive: true });
  fs.writeFileSync(path.join(f.root, "src/file.ts"), "initial\n");
  fs.writeFileSync(path.join(f.root, "src/other.ts"), "initial other\n");
  f.artifact("work.spec.md", "mission");
  f.artifact("work.plan.md", source);

  for (const [file, body] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(f.root, file)), { recursive: true });
    fs.writeFileSync(path.join(f.root, file), body);
  }

  const base = git.commit(f.root);
  const integration = path.join(f.session, WORKTREES, "integration");

  const add = async (
    kind: string,
    data: JsonObject,
    by = "tool",
    quote?: string
  ) =>
    await appendRecords(
      f.session,
      {
        kind,
        by,
        data,
        ...(quote !== undefined && { quote }),
      },
      f.deps
    );

  await recordBound(f, { spec: "work.spec.md", plan: "work.plan.md" });
  await recordLevel(f, "low");
  await recordConfirmed(f);

  const tree = async (cwd: string) => {
    const result = await git.run(["git", "rev-parse", "HEAD^{tree}"], { cwd });

    return result.stdout.trim();
  };

  const rows = () => foldLedger(f.session);

  const plan = () => loadPlan(rows(), readManifest(f.session));

  const state = {
    f,
    git,
    base,
    integration,
    add,
    tree,
    plan,
    open: async () => {
      git.worktree(integration, base);
      await recordOpened(f, base);
    },
    // Launch `task`; `checkedOut: false` leaves the recorded worktree absent.
    launch: async (task: string, launch = 1, checkedOut = true) => {
      const relative = `${WORKTREES}/${task}-${launch}`;
      const dir = path.join(f.session, relative);

      if (checkedOut) {
        git.worktree(dir, base);
      }

      await add("writer", {
        phase: "launched",
        task,
        path: relative,
        base: {
          commit: base,
          taskSection: taskSection(plan(), task),
          seq: rows().records.length,
        },
      });

      return dir;
    },
    finish: async (task: string, launch = 1) => {
      const dir = path.join(f.session, `${WORKTREES}/${task}-${launch}`);
      fs.writeFileSync(path.join(dir, "src/file.ts"), `${task} candidate\n`);
      const candidate = git.commit(dir, `${task} candidate`);

      await add("writer", { phase: "finished", task, launch, candidate });

      return candidate;
    },
    integrate: async (task: string, candidate: string) => {
      await add("integrate", { phase: "started", task, candidate });
      await add("integrate", {
        phase: "done",
        task,
        commit: git.commit(integration, `integrate ${task}`),
      });
    },
    // One evidence row per plan command (all by default), recorded at `at`.
    evidence: async (at: string, exit = 0, commands?: string[]) => {
      await recordPlanChecks(f, at, {
        run: `run-${rows().records.length}`,
        exits: Object.fromEntries(plan().checks.map((one) => [one, exit])),
        ...(commands && { commands }),
      });
    },
    resume: async () => {
      f.lines.length = 0;
      assert.equal(
        await main(
          ["status", "show", "--resume", "--session", f.session],
          f.deps
        ),
        0
      );

      return readJson(defined(f.output().path), jsonObject);
    },
  };

  return state;
};

export type Session = Awaited<ReturnType<typeof resumeSession>>;
