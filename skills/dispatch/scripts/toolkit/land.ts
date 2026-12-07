import { isRecord } from "../lib/config.ts";
import { checkRun } from "./check.ts";
import type { HandlerContext } from "./cli.ts";
import type { ParsedPlan } from "./domain/types.ts";
import { cleanupBinding, skipsCheckEvidence } from "./evidence.ts";
import { gitPaths } from "./git.ts";
import { integrate } from "./integrate.ts";
import { foldLedger } from "./ledger.ts";
import { present, strings, textValue } from "./narrow.ts";
import { stepPrefix, summaryWithItems, ToolError } from "./output.ts";
import type { HandlerResult } from "./output.ts";
import { checks, loadPlan, taskCriteria } from "./plan-view.ts";
import { launchRedGaps } from "./red.ts";
import { completion, launches, launchBase, submit } from "./writers.ts";

const checkRows = (value: unknown) => {
  const rows: unknown = isRecord(value) ? value["checks"] : undefined;

  return Array.isArray(rows) ? rows.filter(isRecord) : [];
};

/** Composes a non-ok primitive result: reason first, then counts, then the paths to read; the full value stays in the result file. A multi-task call also names the failing task or each failing criterion's owner. */
export const landFailure = (
  step: "integrate" | "check",
  outcome: HandlerResult,
  named: { task?: string; owners?: ReadonlyMap<string, string> } = {}
): HandlerResult => {
  const reason = present(outcome.reason, "the primitive reason");
  const { value } = outcome;
  let counts: string;
  let items: string[];

  if (step === "integrate") {
    items = strings(value, "paths");
    counts = `${items.length} paths`;
  } else {
    const failed = strings(value, "failed");
    const mutated = strings(value, "mutated");
    const dirty = strings(value, "dirty");
    const rows = checkRows(value);
    const evidence = new Map<string, string>();

    for (const row of rows) {
      if (
        typeof row["criterion"] === "string" &&
        typeof row["path"] === "string"
      ) {
        evidence.set(row["criterion"], row["path"]);
      }
    }

    items = [...new Set([...failed, ...mutated, ...dirty])].map((criterion) => {
      const owner = named.owners?.get(criterion);

      return `${criterion} ${owner === undefined ? "" : `(${owner}) `}${
        evidence.get(criterion) ?? ""
      }`.trim();
    });
    counts = `${rows.length} checks, ${failed.length} failed, ${mutated.length} mutated, ${dirty.length} dirty`;
  }

  return {
    ok: false,
    exit: outcome.exit,
    reason,
    step,
    value,
    summary: summaryWithItems(
      `${reason}; ${named.task === undefined ? "" : `task ${named.task}; `}${counts}`,
      items,
      Buffer.byteLength(stepPrefix(step))
    ),
  };
};

// The CLI prefixes a step's refusal with its name, so a fault outside a ToolError needs the same step; `task` names the task of a multi-task call.
const runInStep = async <T>(
  step: "submit" | "integrate" | "check",
  run: () => Promise<T>,
  task?: string
) => {
  try {
    return await run();
  } catch (error) {
    const fault =
      error instanceof ToolError
        ? error
        : new ToolError(
            2,
            "fault",
            error instanceof Error ? error.message : String(error)
          );

    let { message } = fault;

    if (task !== undefined) {
      message =
        message === fault.reason ? `task ${task}` : `${message}; task ${task}`;
    }

    throw new ToolError(fault.exit, fault.reason, message, step);
  }
};

/** The criteria of a task that `check run --task` would run: tool-evidence criteria its test cleanup did not remove. */
const automatedCriteria = (
  ctx: HandlerContext,
  plan: ParsedPlan,
  id: string
) => {
  const all = checks(plan);
  const removed = cleanupBinding(foldLedger(ctx.session))?.removed ?? [];

  return taskCriteria(plan, id).filter(
    (criterion) =>
      !removed.includes(criterion) &&
      all.some((c) => c.criterion === criterion && !skipsCheckEvidence(c))
  );
};

interface LandedTask {
  task: string;
  launch: number;
  steps: { submit: string; integrate: string };
  commit: string;
  redGaps: { criterion: string; testsTouched: boolean }[];
}

/** Advisory: the RED criteria of the task's landed launch that its writer report and RED exits do not show failing. */
const redGapsOf = async (
  ctx: HandlerContext,
  plan: ParsedPlan,
  task: string,
  launch: NonNullable<ReturnType<typeof launches>[number]>
) => {
  const input = { session: ctx.session, plan, task, launch: launch.launch };
  const open = launchRedGaps({ ...input, changed: [] });

  if (open.length === 0) {
    return [];
  }

  // NOTE: the changed paths decide `testsTouched`, so the diff runs only when a gap exists; a Git fault keeps each gap with `testsTouched: false`.
  const changed = await gitPaths(ctx.deps, ctx.manifest.repositoryRoot, [
    "diff",
    "--name-only",
    "--no-renames",
    "-z",
    textValue(launchBase(launch.record)["commit"]),
    textValue(
      present(launch.finished, "the finished launch").data["candidate"]
    ),
    "--",
  ]).catch(() => []);

  return launchRedGaps({ ...input, changed }).map(
    ({ criterion, testsTouched }) => ({ criterion, testsTouched })
  );
};

/** Runs submit and integrate for one task. Each step reads the ledger first and skips when its durable record exists; `label` names the task in a failure of a multi-task call. */
const landTask = async (
  ctx: HandlerContext,
  plan: ParsedPlan,
  id: string,
  label: string | undefined
): Promise<{ failure: HandlerResult } | { landed: LandedTask }> => {
  const latest = (fold: ReturnType<typeof foldLedger>) =>
    launches(fold, id).at(-1);

  const needsSubmit = latest(foldLedger(ctx.session))?.finished === undefined;

  if (needsSubmit) {
    await runInStep(
      "submit",
      async () => await submit({ ...ctx, args: [id], values: {} }),
      label
    );
  }

  let fold = foldLedger(ctx.session);
  const launch = present(latest(fold), "the submitted launch");
  const ended = completion(fold, launch);

  if (ended?.data["phase"] === "abandoned") {
    const candidate = textValue(
      present(launch.finished, "the finished launch").data["candidate"]
    );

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

  if (ended === undefined) {
    const outcome: HandlerResult = await runInStep(
      "integrate",
      async () =>
        await integrate({
          ...ctx,
          args: [id],
          values: { "ack-stale": ctx.values["ack-stale"] },
        }),
      label
    );

    if (!outcome.ok) {
      return {
        failure: landFailure(
          "integrate",
          outcome,
          label === undefined ? {} : { task: label }
        ),
      };
    }

    fold = foldLedger(ctx.session);
  }

  const done = present(completion(fold, launch), "the integrate done record");

  // NOTE: red gaps are advisory, so an exit or report read error after the durable integrate record yields none instead of failing land.
  const redGaps = await redGapsOf(ctx, plan, id, launch).catch(() => []);

  return {
    landed: {
      task: id,
      launch: launch.launch,
      steps: {
        submit: needsSubmit ? "done" : "skipped",
        integrate: ended === undefined ? "done" : "skipped",
      },
      commit: textValue(done.data["commit"]),
      redGaps,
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

/** Lands the tasks in the given order, then runs one `check run` over the union of their automated criteria. The first failure stops the call and keeps the earlier tasks landed, so a rerun resumes. */
export const land = async (ctx: HandlerContext): Promise<HandlerResult> => {
  const skipChecks = ctx.values["no-check"] === true;
  const reuse = ctx.values["reuse"] === true;

  if (skipChecks && reuse) {
    throw new ToolError(
      1,
      "invalid-input",
      "worktree land accepts --no-check or --reuse, not both"
    );
  }

  const ids = taskList(ctx);
  const plan = loadPlan(ctx.session, ctx.manifest);

  // An unknown task refuses here, before any step runs.
  for (const id of ids) {
    taskCriteria(plan, id);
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

  const owners = new Map<string, string>();

  for (const id of ids) {
    for (const criterion of automatedCriteria(ctx, plan, id)) {
      owners.set(
        criterion,
        [owners.get(criterion), id].filter(Boolean).join(",")
      );
    }
  }

  const criteria = [...owners.keys()];

  const checked =
    skipChecks || criteria.length === 0
      ? null
      : await runInStep(
          "check",
          async () =>
            await checkRun({
              ...ctx,
              args: [],
              values: { criteria: criteria.join(","), ...(reuse && { reuse }) },
            })
        );

  if (checked && !checked.ok) {
    return landFailure("check", checked, named ? { owners } : {});
  }

  let checkLabel = "skipped";

  if (checked) {
    checkLabel = `${checked.value.checks.length} passed`;
  } else if (!skipChecks) {
    checkLabel = "no automated criteria";
  }

  return {
    ok: true,
    exit: 0,
    summary: JSON.stringify({
      tasks: landed.map(({ redGaps, ...row }) => ({
        ...row,
        redGaps: redGaps.length,
      })),
      check: checkLabel,
    }),
    value: { tasks: landed, check: checked?.value ?? null },
    ...(checked?.postFold && { postFold: checked.postFold }),
  };
};
