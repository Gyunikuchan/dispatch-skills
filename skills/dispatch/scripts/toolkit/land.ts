import { runChecks } from "./check.ts";
import type { HandlerContext, HandlerResult } from "./handler.ts";
import { integrate } from "./integrate.ts";
import { foldLedger } from "./ledger.ts";
import { present } from "./narrow.ts";
import { inStep, stepPrefix, summaryWithItems, ToolError } from "./output.ts";
import { loadPlan, ownedPaths } from "./plan-view.ts";
import { launches, submit } from "./writers.ts";

/** The reply for a step that stopped the call: the reason and the counts, then the items to read; the full value stays in the result file. */
const landFailure = (
  step: "integrate" | "check",
  outcome: { exit: number; reason: string; value: unknown },
  counts: string,
  items: readonly string[]
): HandlerResult => ({
  ok: false,
  exit: outcome.exit,
  reason: outcome.reason,
  step,
  value: outcome.value,
  summary: summaryWithItems(
    `${outcome.reason}; ${counts}`,
    items,
    Buffer.byteLength(stepPrefix(step))
  ),
});

// The CLI prefixes a step's refusal with its name, so a fault outside a ToolError needs the same step; `task` names the task of a multi-task call.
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
}

/** Runs submit and integrate for one task. Each step reads the ledger first and skips when its durable record exists; `label` names the task in a failure of a multi-task call. */
const landTask = async (
  ctx: HandlerContext,
  id: string,
  label: string | undefined
): Promise<{ failure: HandlerResult } | { landed: LandedTask }> => {
  const latest = () => launches(foldLedger(ctx.session), id).at(-1);
  const before = latest();
  const needsSubmit = before === undefined || !("finished" in before);

  if (needsSubmit) {
    await runInStep("submit", async () => await submit(ctx, id), label);
  }

  const launch = present(latest(), "the submitted launch");

  if (launch.state === "integration-abandoned") {
    const { candidate } = launch.finished.data;

    return {
      failure: {
        ok: false,
        exit: 0,
        reason: "integration-abandoned",
        step: "integrate",
        value: { task: id, launch: launch.launch, candidate },
        summary: `integration-abandoned; candidate ${candidate} was abandoned; run worktree create ${id} for a new launch`,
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
    },
  };
};

const taskList = (ctx: HandlerContext) => {
  const [list] = ctx.args;

  if (ctx.args.length !== 1 || list === undefined) {
    throw new ToolError(1, "invalid-input", "One task ID is required");
  }

  const ids = list
    .split(",")
    .map((id) => id.trim())
    .filter(Boolean);

  if (ids.length === 0 || new Set(ids).size !== ids.length) {
    throw new ToolError(
      1,
      "invalid-input",
      "worktree land takes distinct comma-separated task IDs"
    );
  }

  return ids;
};

/** Lands the tasks in the given order, then runs one `check run` over the plan checks. The first failure stops the call and keeps the earlier tasks landed, so a rerun resumes. */
export const land = async (ctx: HandlerContext): Promise<HandlerResult> => {
  const skipChecks = ctx.values["no-check"] === true;

  if (skipChecks && ctx.values["no-reuse"] === true) {
    throw new ToolError(
      1,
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
    const step = await landTask(ctx, id, named ? id : undefined);

    if ("failure" in step) {
      return step.failure;
    }

    landed.push(step.landed);
  }

  const checked =
    skipChecks || plan.checks.length === 0
      ? null
      : await runInStep("check", async () => await runChecks(ctx));

  if (checked && checked.reason !== undefined) {
    const { checks, failed, mutated, dirty } = checked.value;
    const evidence = new Map(checks.map((row) => [row.command, row.path]));

    return landFailure(
      "check",
      { ...checked, reason: checked.reason },
      `${checks.length} checks, ${failed.length} failed, ${mutated.length} mutated, ${dirty.length} dirty`,
      [...new Set([...failed, ...mutated, ...dirty])].map(
        (command) => `${command} (${evidence.get(command)})`
      )
    );
  }

  let checkLabel = "skipped";

  if (checked) {
    checkLabel = `${checked.value.checks.length} passed`;
  } else if (!skipChecks) {
    checkLabel = "no checks";
  }

  return {
    ok: true,
    exit: 0,
    summary: JSON.stringify({
      tasks: landed,
      check: checkLabel,
    }),
    value: { tasks: landed, check: checked?.value ?? null },
    ...(checked?.postFold && { postFold: checked.postFold }),
  };
};
