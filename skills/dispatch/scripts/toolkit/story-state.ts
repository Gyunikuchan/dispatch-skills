// Reads the story file of a session and judges it against the delivered diff and the records.
import fs from "node:fs";
import path from "node:path";

import { nodeErrorCode } from "../lib/fs-ext.ts";
import { deliveredDiff } from "./delivered-diff.ts";
import type { DeliveredFile } from "./delivered-diff.ts";
import { checkStory } from "./domain/story.ts";
import type { Story, StoryFacts, StoryProblem } from "./domain/story.ts";
import { criterionStatuses, currentTree } from "./evidence.ts";
import { headCommit } from "./git.ts";
import type { HandlerContext } from "./handler.ts";
import { preservedInspections } from "./inspection-sync.ts";
import { currentBase } from "./integration-state.ts";
import { present } from "./narrow.ts";
import { checks, loadPlan } from "./plan-view.ts";
import { proofView } from "./proof-view.ts";
import { binding } from "./records.ts";
import type { Fold } from "./records.ts";

/** The name that the story, the walkthrough page and the delivery gate share. */
export const planStem = (planPath: string, title: string | null) =>
  path.basename(planPath).replace(/\.plan\.md$/iu, "") ||
  // oxlint-disable-next-line typescript/prefer-nullish-coalescing, typescript/strict-boolean-expressions -- empty stems and titles fall through to the walkthrough default.
  title ||
  "walkthrough";

interface StoryState {
  path: string;
  state: "valid" | "missing" | "invalid";
  story?: Story;
  problems: StoryProblem[];
  files: DeliveredFile[];
}

const readSource = (file: string) => {
  try {
    return fs.readFileSync(file, "utf-8");
  } catch (error) {
    if (nodeErrorCode(error) !== "ENOENT") {
      throw error;
    }

    return null;
  }
};

/** Without a checkout there is no diff and no tree, so a story counts by its form. */
export const storyState = async (
  ctx: Pick<HandlerContext, "session" | "manifest" | "deps">,
  fold: Fold,
  checkout: string | null
): Promise<StoryState> => {
  const plan = loadPlan(fold, ctx.manifest);
  const planPath = present(binding(fold)?.plan, "the bound plan path");

  const file = path.join(
    ctx.session,
    `${planStem(planPath, plan.title)}.story.json`
  );

  const claims = proofView(fold, "integration")?.rows ?? [];
  const rows = [...claims, ...(proofView(fold, "other")?.rows ?? [])];

  let files: DeliveredFile[] = [];
  let criteria: StoryFacts["criteria"] = [];

  if (checkout !== null) {
    files = await deliveredDiff(ctx.deps, {
      root: ctx.manifest.repositoryRoot,
      session: ctx.session,
      checkout,
      from: currentBase(fold),
      to: await headCommit(ctx.deps, checkout),
      generated: plan.changes
        .filter((change) => change.action === "GENERATED")
        .map((change) => change.path),
    });

    const planChecks = checks(plan);
    const current = await currentTree(ctx.deps, ctx.session, checkout);

    criteria = criterionStatuses(
      fold,
      planChecks,
      current,
      await preservedInspections(ctx.deps, checkout, fold, planChecks, current)
    );
  }

  const source = readSource(file);

  if (source === null) {
    return { path: file, state: "missing", problems: [], files };
  }

  const checked = checkStory(source, {
    files: checkout === null ? null : files,
    claims,
    criteria,
    ids: [...plan.tasks.map((task) => task.id), ...rows.map((row) => row.id)],
  });

  return "story" in checked
    ? {
        path: file,
        state: "valid",
        story: checked.story,
        problems: [],
        files,
      }
    : { path: file, state: "invalid", problems: checked.problems, files };
};
