import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import { readManifest } from "../../../../skills/dispatch/scripts/lib/session.ts";
import { appendRecords } from "../../../../skills/dispatch/scripts/toolkit/ledger-append.ts";
import { foldLedger } from "../../../../skills/dispatch/scripts/toolkit/ledger.ts";
import { loadPlan } from "../../../../skills/dispatch/scripts/toolkit/plan-view.ts";
import { planOf } from "../../../helpers/artifacts.ts";
import { writeFiles } from "../../../helpers/files.ts";
import { jsonObject, narrow } from "../../../helpers/guards.ts";
import type { JsonObject } from "../../../helpers/guards.ts";
import {
  integrationDir,
  recordFinished,
  recordLaunched,
  recordOpened,
  recordPlanChecks,
  recordBound,
  recordLevel,
  recordConfirmed,
  writerPath,
} from "../../../helpers/ledger-setup.ts";
import { expectCall } from "../../../helpers/session-call.ts";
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

// Comparisons that are not about the guide drop it.
export const withoutGuide = (value: unknown) => {
  assert.ok(jsonObject(value));

  const { guide: _guide, ...rest } = value;

  return rest;
};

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
  writeFiles(f.root, {
    "src/file.ts": "initial\n",
    "src/other.ts": "initial other\n",
    "work.spec.md": "mission",
    "work.plan.md": source,
    ...files,
  });

  const base = git.commit(f.root);
  const integration = integrationDir(f.session);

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

  const shown = async () => {
    const { value } = await expectCall(f, 0, ["status", "show", "--resume"]);

    return { value: narrow(value, jsonObject) };
  };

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
      const dir = path.join(f.session, writerPath(task, launch));

      if (checkedOut) {
        git.worktree(dir, base);
      }

      await recordLaunched(f, task, base, launch);

      return dir;
    },
    finish: async (task: string, launch = 1) => {
      const dir = path.join(f.session, writerPath(task, launch));
      fs.writeFileSync(path.join(dir, "src/file.ts"), `${task} candidate\n`);
      const candidate = git.commit(dir, `${task} candidate`);

      await recordFinished(f, task, candidate, launch);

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
      const { value } = await shown();

      return withoutGuide(value);
    },
    guide: async () => {
      const { value } = await shown();

      return value["guide"];
    },
  };

  return state;
};

export type Session = Awaited<ReturnType<typeof resumeSession>>;
