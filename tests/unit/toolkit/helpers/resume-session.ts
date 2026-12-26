import assert from "node:assert/strict";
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
  recordLaunched,
  recordPlanChecks,
  recordBound,
  recordLevel,
  recordConfirmed,
  writerPath,
} from "../../../helpers/ledger-setup.ts";
import { expectCall } from "../../../helpers/session-call.ts";
import { sessionFixture } from "../../../helpers/session-world.ts";
import { gitModel } from "./git-model.ts";
import {
  landTask,
  launchWriter,
  openCheckout,
  submitWriter,
} from "./integration-git.ts";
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

export const resumeStep = (value: unknown) => {
  assert.ok(jsonObject(value));

  const { guide: _guide, governing: _governing, ...step } = value;

  return step;
};

// A session of PLAN whose integration and writer checkouts live in the Git model; each helper appends the records that the toolkit writes between two resumes.
export const resumeSession = async (
  source = PLAN,
  files: Record<string, string> = {}
) => {
  const f = sessionFixture({ memory: true });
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
      await openCheckout(f, git, base);
    },
    // `checkedOut: false` leaves the recorded worktree absent.
    launch: async (task: string, launch = 1, checkedOut = true) => {
      if (checkedOut) {
        return await launchWriter(f, git, task, launch, base);
      }

      await recordLaunched(f, task, base, launch);

      return path.join(f.session, writerPath(task, launch));
    },
    finish: async (task: string, launch = 1) =>
      await submitWriter(f, git, task, launch, {
        "src/file.ts": `${task} candidate\n`,
      }),
    integrate: async (task: string, candidate: string) => {
      await add("integrate", { phase: "started", task, candidate });
      await landTask(f, git, task);
    },
    evidence: async (at: string, exit = 0, commands?: string[]) => {
      await recordPlanChecks(f, at, {
        run: `run-${rows().records.length}`,
        exits: Object.fromEntries(plan().checks.map((one) => [one, exit])),
        ...(commands && { commands }),
      });
    },
    resume: async () => {
      const { value } = await shown();

      return resumeStep(value);
    },
    guide: async () => {
      const { value } = await shown();

      return value["guide"];
    },
  };

  return state;
};

export type Session = Awaited<ReturnType<typeof resumeSession>>;
