import fs from "node:fs";

import { planGate } from "./gates.ts";
import { treeOf } from "./git.ts";
import type { SessionScope } from "./handler.ts";
import { integrationCheckout } from "./integration-state.ts";
import { checkoutLag } from "./integration.ts";
import { boundPlan } from "./plan-view.ts";
import { rowsOf } from "./records.ts";
import type { Fold } from "./records.ts";
import { openArtifactReview } from "./review-resume.ts";

/** A plan that does not read owes a run, so that `check run` reports why. */
const baselineIncomplete = async (
  { session, deps, manifest }: SessionScope,
  fold: Fold
) => {
  const read = boundPlan(fold, manifest.repositoryRoot);

  if (read.state !== "ok") {
    return true;
  }

  const { checks: commands } = read.plan;

  if (commands.length === 0) {
    return false;
  }

  const cwd = integrationCheckout(session, fold);

  if (
    cwd === null ||
    !fs.existsSync(cwd) ||
    (await checkoutLag(deps, manifest.repositoryRoot, fold, cwd))
  ) {
    return true;
  }

  const tree = await treeOf(deps, cwd);
  const runs = rowsOf(fold, "evidence");

  return commands.some(
    (command) =>
      !runs.some(
        ({ data }) =>
          data.command === command && data.clean && data.tree === tree
      )
  );
};

/** What the first writer waits for. Null once a writer launched, so a plan edit during implementation never traps a relaunch or a later task. */
export const firstLaunchBlock = async (
  ctx: SessionScope,
  fold: Fold,
  { approval = true } = {}
) => {
  if (rowsOf(fold, "writer", "launched").length > 0) {
    return null;
  }

  const step = openArtifactReview(ctx, fold, "plan");

  if (step) {
    return { state: "review" as const, step };
  }

  if (approval) {
    const decision = planGate(ctx, fold);

    if (!decision.allowed) {
      return { state: "approval" as const, decision };
    }
  }

  return (await baselineIncomplete(ctx, fold))
    ? { state: "baseline" as const }
    : null;
};
