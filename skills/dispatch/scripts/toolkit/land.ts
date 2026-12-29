import path from "node:path";

import { toPosixPath } from "../lib/fs-ext.ts";
import { ToolError } from "../lib/tool-error.ts";
import { checkRun } from "./check.ts";
import { isTestFile } from "./domain/plan-paths.ts";
import type { ParsedPlan } from "./domain/types.ts";
import { diffPaths } from "./git.ts";
import type { HandlerContext, RefusedReply } from "./handler.ts";
import { integrate } from "./integrate.ts";
import { foldLedger } from "./ledger.ts";
import { present } from "./narrow.ts";
import { inStep, steppedSummary } from "./output.ts";
import { loadPlan, ownedPaths } from "./plan-view.ts";
import { launches } from "./writer-state.ts";
import type { Launch } from "./writer-state.ts";
import { submit } from "./writers.ts";

const landFailure = (
  step: "integrate" | "check",
  outcome: Pick<RefusedReply, "reason" | "value">,
  counts: string,
  items: readonly string[]
): RefusedReply => ({
  ok: false,
  reason: outcome.reason,
  step,
  value: outcome.value,
  summary: steppedSummary(step, `${outcome.reason}; ${counts}`, items),
});

// The CLI prefixes a step's refusal with its name, so a fault outside a ToolError needs the same step.
const runInStep = async <T>(
  step: "submit" | "integrate" | "check",
  run: () => Promise<T>,
  task?: string
) => {
  try {
    return await run();
  } catch (error) {
    throw inStep(error, step, task === undefined ? undefined : `task ${task}`);
  }
};

interface LandedTask {
  task: string;
  launch: number;
  steps: { submit: string; integrate: string };
  commit: string;
  undeclaredTests: string[];
}

// Read from the launch's own commits, so a rerun that skips both steps lists the same files.
const undeclaredTests = async (
  { deps, manifest }: HandlerContext,
  plan: ParsedPlan,
  launch: Launch
) => {
  const { candidate } = present(
    "finished" in launch ? launch.finished.data : undefined,
    "the finished launch"
  );

  const changed = await diffPaths(deps, manifest.repositoryRoot, {
    from: launch.record.data.base.commit,
    to: candidate,
  });

  const listed = ownedPaths(plan, launch.task);

  return changed.filter(
    (file) => !listed.includes(file) && isTestFile(file, plan.testPaths ?? [])
  );
};

const landTask = async (
  ctx: HandlerContext,
  plan: ParsedPlan,
  id: string,
  label: string | undefined
): Promise<{ failure: RefusedReply } | { landed: LandedTask }> => {
  const latest = () => launches(foldLedger(ctx.session), id).at(-1);
  const before = latest();
  const needsSubmit = before === undefined || !("finished" in before);

  if (needsSubmit) {
    await runInStep("submit", async () => await submit(ctx, id), label);
  }

  const launch = present(latest(), "the submitted launch");

  if (launch.state === "integration-abandoned") {
    const { candidate } = launch.finished.data;
    const message = `candidate ${candidate} was abandoned; run worktree create ${id} for a new launch`;

    return {
      failure: {
        ok: false,
        reason: "integration-abandoned",
        step: "integrate",
        value: { task: id, launch: launch.launch, candidate, message },
        summary: `integration-abandoned; ${message}`,
      },
    };
  }

  const steps = { submit: needsSubmit ? "done" : "skipped" };

  if (launch.state === "integrated") {
    return {
      landed: {
        task: id,
        launch: launch.launch,
        steps: { ...steps, integrate: "skipped" },
        commit: launch.commit,
        undeclaredTests: await undeclaredTests(ctx, plan, launch),
      },
    };
  }

  const outcome = await runInStep(
    "integrate",
    async () => await integrate(ctx, id),
    label
  );

  if (!outcome.ok) {
    const { paths } = outcome.value;

    return {
      failure: landFailure(
        "integrate",
        outcome,
        `${label === undefined ? "" : `task ${label}; `}${paths.length} paths`,
        paths
      ),
    };
  }

  return {
    landed: {
      task: id,
      launch: launch.launch,
      steps: { ...steps, integrate: "done" },
      commit: outcome.value.commit,
      undeclaredTests: await undeclaredTests(ctx, plan, launch),
    },
  };
};

const taskList = (ctx: HandlerContext) => {
  const ids = present(ctx.args[0], "the task ID argument")
    .split(",")
    .map((id) => id.trim())
    .filter(Boolean);

  if (ids.length === 0 || new Set(ids).size !== ids.length) {
    throw new ToolError(
      "invalid-input",
      "worktree land takes distinct comma-separated task IDs"
    );
  }

  return ids;
};

export const land = async (ctx: HandlerContext) => {
  const skipChecks = ctx.values["no-check"] === true;

  if (skipChecks && ctx.values["no-reuse"] === true) {
    throw new ToolError(
      "invalid-input",
      "worktree land accepts --no-check or --no-reuse, not both"
    );
  }

  const ids = taskList(ctx);
  const plan = loadPlan(foldLedger(ctx.session), ctx.manifest);

  // An unknown task refuses here, before any step runs.
  for (const id of ids) {
    ownedPaths(plan, id);
  }

  const named = ids.length > 1;
  const landed: LandedTask[] = [];

  for (const id of ids) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- tasks land in the given order; each step reads the ledger the previous one wrote.
    const step = await landTask(ctx, plan, id, named ? id : undefined);

    if ("failure" in step) {
      return step.failure;
    }

    landed.push(step.landed);
  }

  const checked =
    skipChecks || plan.checks.length === 0
      ? null
      : await runInStep("check", async () => await checkRun(ctx));

  if (checked && !checked.ok) {
    const { checks, failed, mutated, dirty } = checked.value;

    const logs = new Map(
      failed.map(({ command, log }) => [
        command,
        toPosixPath(path.relative(ctx.session, log)),
      ])
    );

    return landFailure(
      "check",
      checked,
      `${checks} checks, ${failed.length} failed, ${mutated.length} mutated, ${dirty.length} dirty`,
      [...new Set([...logs.keys(), ...mutated, ...dirty])].map((command) => {
        const log = logs.get(command);

        return log === undefined ? command : `${command} (${log})`;
      })
    );
  }

  let checkLabel = "skipped";

  if (checked) {
    checkLabel = `${checked.value.checks} passed`;
  } else if (!skipChecks) {
    checkLabel = "no checks";
  }

  const undeclared = landed.reduce(
    (total, row) => total + row.undeclaredTests.length,
    0
  );

  return {
    ok: true as const,
    summary: `tasks ${landed.map(({ task }) => task).join(", ")}; check ${checkLabel}${undeclared > 0 ? `; ${undeclared} undeclared tests` : ""}`,
    value: { tasks: landed, check: checked?.value ?? null },
    ...(checked?.postFold && { postFold: checked.postFold }),
  };
};
