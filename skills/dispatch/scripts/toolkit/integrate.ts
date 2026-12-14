import { errorMessage } from "../lib/fs-ext.ts";
import { isNonBlank } from "../lib/json.ts";
import {
  integrationLaneState,
  refuseNonCleanupPaths,
} from "./cleanup-checkpoint.ts";
import {
  CLEANUP_OBJECT_HINT,
  cleanupObject,
  deleteLaneState,
  isCleanupOwned,
  resolveCleanup,
} from "./cleanup-lanes.ts";
import { stableValue } from "./domain/stable-value.ts";
import {
  cleanupBinding,
  cleanupEvidence,
  latestCleanup,
  matchesDeclared,
  strictEvidence,
} from "./evidence.ts";
import {
  git,
  gitOk,
  gitPaths,
  gitRaw,
  changedPaths,
  pathsDigest,
} from "./git.ts";
import type { HandlerContext } from "./handler.ts";
import { readJsonPayload, readRequiredReason } from "./input.ts";
import { pendingIntegration, pendingSync } from "./integration-state.ts";
import { ensureIntegration } from "./integration.ts";
import { withPostFold, foldLedger, gate, currentHashes } from "./ledger.ts";
import type { LedgerTransaction } from "./ledger.ts";
import { present, textValue } from "./narrow.ts";
import { result, refuse, ToolError } from "./output.ts";
import { checks, loadPlan, taskSection } from "./plan-view.ts";
import { isPhase, latest, validateReviewFix } from "./records.ts";
import type { Fold } from "./records.ts";
import {
  dataTrailers,
  fixTrailer,
  reviewFixFromCommit,
  reviewFixTrailers,
  TEST_CLEANUP_DATA,
} from "./review-fix.ts";
import { candidate, isStale, abandonedRef } from "./writers.ts";

const readReviewFix = (ctx: HandlerContext) => {
  const parsed = readJsonPayload(ctx, {
    fileFlag: "review-fix",
    inlineFlag: "review-fix-json",
    optional: true,
    label: "review-fix",
    unreadableHint:
      "--review-fix expects a file path, so pass inline JSON with --review-fix-json",
  });

  if (parsed === undefined) {
    // oxlint-disable-next-line unicorn/no-useless-undefined -- explicit undefined keeps consistent-return satisfied across the absent and validated branches.
    return undefined;
  }

  return validateReviewFix(parsed);
};

const readTestCleanup = (ctx: HandlerContext) => {
  const value = readJsonPayload(ctx, {
    fileFlag: "test-cleanup",
    inlineFlag: "test-cleanup-json",
    optional: true,
    label: "test-cleanup",
  });

  if (value === undefined) {
    // oxlint-disable-next-line unicorn/no-useless-undefined -- explicit undefined keeps consistent-return satisfied across the absent and validated branches.
    return undefined;
  }

  // The payload is one cleanup object or an array of lane report paths; the transaction decides which one the lane state allows.
  if (!Array.isArray(value) && !cleanupObject(value)) {
    throw new ToolError(1, "invalid-input", CLEANUP_OBJECT_HINT);
  }

  return value;
};

// Every `fix(dispatch)` commit and its recovery compare use this header: whitespace collapses and the reason clips to 85 characters in all.
export const fixHeader = (why: string) =>
  `fix(dispatch): ${why
    .replaceAll(/\s+/gu, " ")
    .slice(0, 85)
    .replace(/[\uD800-\uDBFF]$/u, "")
    .trimEnd()}`;

/** The reason a test-cleanup commit takes when `--reason` is omitted; it reads only the canonical payload, so a dirty attempt and its clean recovery compute the same header. */
export const cleanupReason = (cleanup: {
  removed: readonly string[];
  deleted: number;
  merged: number;
}) =>
  `test cleanup: deleted ${cleanup.deleted}, merged ${cleanup.merged}, removed ${
    cleanup.removed.join(", ") || "none"
  }`;

/** The commit message is this session's fix for `why`: its first line is the fix header and a line is the session's fix trailer, with LF or CRLF line ends. */
export const isFixMessage = (
  message: string,
  why: string,
  safeSessionId: string
) => {
  const lines = message.split(/\r?\n/u);

  return (
    lines[0] === fixHeader(why) && lines.includes(fixTrailer(safeSessionId))
  );
};

// NOTE: -z keeps a path with a quote, tab or non-ASCII letter as one raw entry instead of Git's quoted form.
const unmergedPaths = async (ctx: HandlerContext, cwd: string) =>
  await gitPaths(ctx.deps, cwd, [
    "diff",
    "--name-only",
    "--diff-filter=U",
    "-z",
  ]);

const hasUnmerged = async (ctx: HandlerContext, cwd: string) => {
  const paths = await unmergedPaths(ctx, cwd);

  return paths.length > 0;
};

const readBoundPlan = (ctx: HandlerContext, fold: Fold) => {
  try {
    return loadPlan(fold, ctx.manifest);
  } catch (error) {
    const text = errorMessage(error);

    throw new ToolError(
      1,
      "invalid-input",
      `--helper-cleanup needs a readable bound plan: ${text.slice(0, 200)}`
    );
  }
};

const task = (ctx: HandlerContext) => {
  if (ctx.args.length !== 1) {
    throw new ToolError(1, "invalid-input", "One task ID is required");
  }

  const id = present(ctx.args[0], "the task ID argument");
  taskSection(loadPlan(foldLedger(ctx.session), ctx.manifest), id);

  return id;
};

const checkGate = (ctx: HandlerContext, fold: Fold) => {
  const checked = gate(
    fold,
    currentHashes(ctx.manifest.repositoryRoot, latest(fold, "bind")),
    ctx.phases["plan-review"]
  );

  if (!checked.allowed) {
    refuse(checked.reason, JSON.stringify(checked));
  }
};

const cherryHead = async (ctx: HandlerContext, cwd: string) => {
  const picked = await git(ctx.deps, cwd, [
    "rev-parse",
    "--verify",
    "CHERRY_PICK_HEAD",
  ]);

  return picked.exit === 0 ? picked.stdout.trim() : undefined;
};

const pickedCommit = async (ctx: HandlerContext, cwd: string, hash: string) => {
  const head = await gitOk(ctx.deps, cwd, ["rev-parse", "HEAD"]);
  const message = await gitOk(ctx.deps, cwd, ["log", "-1", "--format=%B"]);

  if (message.includes(`(cherry picked from commit ${hash})`)) {
    return head;
  }

  const patchId = async (commit: string) => {
    const patch = await gitOk(ctx.deps, cwd, [
      "show",
      "--format=",
      "--no-ext-diff",
      commit,
    ]);

    const value = await gitRaw(
      ctx.deps,
      cwd,
      ["patch-id", "--stable"],
      undefined,
      `${patch}\n`
    );

    return value.split(/\s/u)[0];
  };

  const expected = await patchId(hash);

  return expected !== undefined &&
    expected !== "" &&
    expected === (await patchId(head))
    ? head
    : undefined;
};

const done = async (tx: LedgerTransaction, id: string, commit: string) => {
  await tx.append({
    kind: "integrate",
    by: "tool",
    data: { phase: "done", task: id, commit },
  });

  return result({ task: id, commit });
};

// A pending caller sync owns the integration worktree until `worktree deliver` completes it.
const refuseSyncPending = (fold: Fold) => {
  if (pendingSync(fold)) {
    refuse(
      "sync-pending",
      "A caller sync is pending in the integration worktree; run worktree deliver to complete it"
    );
  }
};

const conflicts = async (
  ctx: HandlerContext,
  tx: LedgerTransaction,
  cwd: string,
  id: string
) => {
  const paths = await unmergedPaths(ctx, cwd);

  // NOTE: the started seq and paths digest keep relaunch and rerun conflicts from hitting key-conflict.
  const attempt = present(
    pendingIntegration(tx.fold),
    "the started integration"
  );

  await tx.append({
    kind: "integrate",
    by: "tool",
    key: `integrate:conflict:${id}:${attempt.seq}:${pathsDigest(paths)}`,
    data: { phase: "conflict", task: id, paths },
  });

  return {
    ok: false,
    exit: 0,
    reason: "conflict",
    summary: JSON.stringify({ task: id, paths }),
    value: { task: id, paths, reason: "conflict" },
  };
};

export const integrate = async (ctx: HandlerContext) => {
  const id = task(ctx);

  return await withPostFold(ctx.session, ctx.deps, async (tx) => {
    checkGate(ctx, tx.fold);
    const active = pendingIntegration(tx.fold);

    if (active && active.data["task"] !== id) {
      refuse("integration-pending", textValue(active.data["task"]));
    }

    refuseSyncPending(tx.fold);

    const launch = candidate(tx.fold, id);

    if (!launch) {
      refuse("no-candidate");
    }

    const hash = textValue(
      present(launch.finished, "the finished launch").data["candidate"]
    );

    const integration = await ensureIntegration(tx, ctx);
    const cwd = integration.path;

    const cherry = await cherryHead(ctx, cwd);

    if (active && cherry === hash) {
      return await conflicts(ctx, tx, cwd, id);
    }

    if (cherry !== undefined && cherry !== "") {
      refuse("integration-dirty");
    }

    if (active) {
      const commit = await pickedCommit(ctx, cwd, hash);

      if (commit !== undefined && commit !== "") {
        return await done(tx, id, commit);
      }
    }

    const headPaths = await changedPaths(ctx.deps, cwd, "HEAD");

    if (headPaths.length) {
      refuse("integration-dirty");
    }

    if (
      isStale(
        tx.fold,
        launch.record,
        taskSection(loadPlan(tx.fold, ctx.manifest), id)
      )
    ) {
      const ack = ctx.values["ack-stale"];

      if (typeof ack !== "string" || !ack.trim()) {
        refuse("stale-candidate");
      }

      await tx.append({
        kind: "ruling",
        by: "orchestrator",
        key: `ack-stale:${hash}`,
        data: {
          subject: `stale-candidate ${id} ${hash}`,
          ruling: "accepted",
          rationale: ack,
        },
      });
    }

    if (!active) {
      await tx.append({
        kind: "integrate",
        by: "tool",
        key: `integrate-started:${id}:${launch.launch}:${hash}`,
        data: { phase: "started", task: id, candidate: hash },
      });
    }

    const picked = await git(ctx.deps, cwd, ["cherry-pick", "-x", hash]);

    if (picked.exit) {
      if (await hasUnmerged(ctx, cwd)) {
        return await conflicts(ctx, tx, cwd, id);
      }

      throw new ToolError(2, "fault", picked.stderr || picked.stdout);
    }

    await ctx.deps.hook?.("integrate:after-pick");

    return await done(
      tx,
      id,
      await gitOk(ctx.deps, cwd, ["rev-parse", "HEAD"])
    );
  });
};

export const continueIntegration = async (ctx: HandlerContext) => {
  const id = task(ctx);

  return await withPostFold(ctx.session, ctx.deps, async (tx) => {
    checkGate(ctx, tx.fold);
    const active = pendingIntegration(tx.fold);

    const integration = await ensureIntegration(tx, ctx);
    const cwd = integration.path;

    const cherry = await cherryHead(ctx, cwd);

    if (cherry !== undefined && cherry !== "" && active?.data["task"] !== id) {
      refuse("wrong-task");
    }

    if (!active || active.data["task"] !== id) {
      refuse("no-pending-integration");
    }

    const hash = textValue(active.data["candidate"]);

    if (cherry !== undefined && cherry !== "") {
      if (cherry !== hash) {
        refuse("wrong-task");
      }

      if (await hasUnmerged(ctx, cwd)) {
        refuse("unresolved-conflict");
      }

      await gitOk(ctx.deps, cwd, ["add", "-A"]);
      await gitOk(
        ctx.deps,
        cwd,
        ["-c", "core.editor=true", "cherry-pick", "--continue"],
        { GIT_EDITOR: "true" }
      );
      await ctx.deps.hook?.("continue:after-commit");

      return await done(
        tx,
        id,
        await gitOk(ctx.deps, cwd, ["rev-parse", "HEAD"])
      );
    }

    const commit = await pickedCommit(ctx, cwd, hash);

    if (commit !== undefined && commit !== "") {
      return await done(tx, id, commit);
    }

    return refuse("no-pending-integration");
  });
};

export const commit = async (ctx: HandlerContext) => {
  if (ctx.args.length) {
    throw new ToolError(1, "invalid-input", "commit takes no task");
  }

  const hasReviewFix =
    ctx.values["review-fix"] !== undefined ||
    ctx.values["review-fix-json"] !== undefined;

  const hasTestCleanup =
    ctx.values["test-cleanup"] !== undefined ||
    ctx.values["test-cleanup-json"] !== undefined;

  if (hasReviewFix && hasTestCleanup) {
    throw new ToolError(
      1,
      "invalid-input",
      "--test-cleanup and --review-fix are mutually exclusive"
    );
  }

  const helperCleanup = ctx.values["helper-cleanup"] === true;

  if (helperCleanup && (hasReviewFix || hasTestCleanup)) {
    throw new ToolError(
      1,
      "invalid-input",
      "--helper-cleanup is mutually exclusive with --review-fix and --test-cleanup"
    );
  }

  let reviewFix = readReviewFix(ctx);
  const payload = readTestCleanup(ctx);
  const stated = isNonBlank(ctx.values["reason"]);

  // A cleanup commit is self-describing from its canonical payload, which the transaction resolves, so it needs no reason; every other commit states why.
  const why = payload !== undefined && !stated ? "" : readRequiredReason(ctx);

  return await withPostFold(
    ctx.session,
    ctx.deps,
    // oxlint-disable-next-line eslint/complexity -- integrate branches per pending state, cleanup set, and plan/check gate.
    async (tx) => {
      const active = pendingIntegration(tx.fold);

      if (active) {
        refuse("integration-pending", textValue(active.data["task"]));
      }

      refuseSyncPending(tx.fold);

      const integration = await ensureIntegration(tx, ctx);
      const cwd = integration.path;

      let hash = await gitOk(ctx.deps, cwd, ["rev-parse", "HEAD"]);
      const changedPathsNow = await changedPaths(ctx.deps, cwd, "HEAD");
      const dirty = changedPathsNow.length > 0;

      const message = dirty
        ? ""
        : await gitOk(ctx.deps, cwd, ["log", "-1", "--format=%B"]);

      const lines = message.split(/\r?\n/u);

      const cleanupTrailers = lines.filter((line) =>
        line.startsWith(TEST_CLEANUP_DATA)
      );

      if (helperCleanup) {
        // SECTION: helper cleanup commit; a crash after the commit leaves a clean tree, so a rerun refuses no-changes and no record exists (a late fix then reads as unaddressed)
        const plan = readBoundPlan(ctx, tx.fold);

        if (!dirty) {
          refuse("no-changes");
        }

        const removed = new Set(
          await gitPaths(ctx.deps, cwd, [
            "diff",
            "--name-only",
            "--diff-filter=D",
            "--no-renames",
            "-z",
            "HEAD",
            "--",
          ])
        );

        const outside = changedPathsNow.filter(
          (file) => !removed.has(file) || !isCleanupOwned(file, plan.criteria)
        );

        if (outside.length) {
          const shown = outside.slice(0, 5).join(", ");

          const more =
            outside.length > 5 ? ` and ${outside.length - 5} more` : "";

          refuse(
            "helper-cleanup-out-of-scope",
            `Only deleted test paths qualify; found ${shown}${more}`
          );
        }

        await gitOk(ctx.deps, cwd, ["add", "-A"]);
        await gitOk(ctx.deps, cwd, [
          "commit",
          "-m",
          fixHeader(why),
          "-m",
          fixTrailer(ctx.manifest.safeSessionId),
        ]);
        await ctx.deps.hook?.("commit:after-commit");
        hash = await gitOk(ctx.deps, cwd, ["rev-parse", "HEAD"]);

        await tx.append({
          kind: "integrate",
          by: "tool",
          data: { phase: "helper-cleanup", commit: hash, reason: why },
        });

        return result({ commit: hash, reason: why });
      }

      if (payload !== undefined) {
        // SECTION: test cleanup commit; a clean tree recovers an interrupted commit from its trailer, or with zero counts and no trailer records the head as is
        // A cleanup that covers HEAD is final; a late landing moves HEAD past it and allows a new record.
        if (latestCleanup(tx.fold)?.data["to"] === hash) {
          refuse("test-cleanup-recorded");
        }

        const plan = loadPlan(tx.fold, ctx.manifest);

        const state = await integrationLaneState(
          ctx.session,
          tx.fold,
          ctx.deps,
          cwd,
          hash
        );

        // NOTE: a clean retry after the commit reads the lane plan's head as HEAD^; every other commit starts from HEAD.
        const { counts, warnings } = resolveCleanup(
          ctx.session,
          state,
          payload,
          !dirty && state.kind === "committed" ? state.manifest.head : hash,
          plan.criteria.map(({ id }) => id)
        );

        const intended = stated ? why : cleanupReason(counts);
        const canonical = stableValue(counts);

        // A criterion an earlier cleanup of the opening removed keeps that binding, so only a newly removed one needs evidence and a changed Tests path.
        const binding = cleanupBinding(tx.fold);
        const prior = new Set(binding?.removed);
        const fresh = counts.removed.filter((id) => !prior.has(id));

        const commitFree =
          !dirty &&
          cleanupTrailers.length === 0 &&
          !fresh.length &&
          !counts.deleted &&
          !counts.merged;

        // NOTE: an explicit-reason commit that crashed before its record recovers under the header form of that reason.
        const reason =
          !dirty && !commitFree && !stated && lines[0] !== fixHeader(intended)
            ? (lines[0] ?? "").slice(fixHeader("").length)
            : intended;

        if (!dirty && !commitFree) {
          const encoded = cleanupTrailers
            .map((line) => line.slice(TEST_CLEANUP_DATA.length))
            .join("");

          if (
            !isFixMessage(message, reason, ctx.manifest.safeSessionId) ||
            !/^[A-Za-z0-9_-]+$/u.test(encoded) ||
            Buffer.from(encoded, "base64url").toString("utf-8") !== canonical
          ) {
            refuse("no-changes");
          }
        }

        const header = fixHeader(reason);

        const from =
          dirty || commitFree
            ? hash
            : await gitOk(ctx.deps, cwd, ["rev-parse", "HEAD^"]);

        const fromTree = await gitOk(ctx.deps, cwd, [
          "rev-parse",
          `${from}^{tree}`,
        ]);

        const planChecks = checks(plan);
        const checkById = new Map(planChecks.map((c) => [c.criterion, c]));
        const diffs = new Map<string, string[]>();

        for (const id of counts.removed) {
          if (!plan.criteria.some((c) => c.id === id)) {
            continue;
          }

          const check = checkById.get(id);

          if (!check) {
            continue;
          }

          const row = strictEvidence(tx.fold, check);

          if (!row) {
            continue;
          }

          // oxlint-disable-next-line typescript/no-base-to-string -- record data fields are schema-validated scalars; stringification renders their scalar text.
          const tree = String(row.data["tree"]);

          if (tree === fromTree || diffs.has(tree)) {
            continue;
          }

          diffs.set(
            tree,
            // oxlint-disable-next-line eslint/no-await-in-loop -- iterations share mutable orchestration state and control flow; sequential execution is by design.
            await gitPaths(ctx.deps, cwd, [
              "diff",
              "--name-only",
              "--no-renames",
              "-z",
              tree,
              fromTree,
              "--",
            ])
          );
        }

        const evidence = cleanupEvidence(
          tx.fold,
          planChecks,
          plan.criteria,
          fresh,
          fromTree,
          diffs
        );

        if (!evidence.ok) {
          refuse(
            "test-cleanup-evidence-required",
            `Stale or missing evidence on pre-cleanup tree for: ${evidence.stale.join(
              ", "
            )}`
          );
        }

        const trees = { ...evidence.trees };

        for (const id of counts.removed.filter((removed) =>
          prior.has(removed)
        )) {
          const rebound = cleanupEvidence(
            tx.fold,
            planChecks,
            plan.criteria,
            [id],
            fromTree,
            diffs
          );

          Object.assign(
            trees,
            rebound.ok ? rebound.trees : { [id]: binding?.trees[id] ?? "" }
          );
        }

        const changed = await gitPaths(
          ctx.deps,
          cwd,
          dirty
            ? ["diff", "-z", "--name-only", "--no-renames", "HEAD", "--"]
            : ["diff", "-z", "--name-only", "--no-renames", from, "HEAD", "--"]
        );

        const untouched = fresh.filter(
          (id) =>
            !changed.some((file) =>
              matchesDeclared(
                file,
                present(
                  plan.criteria.find((c) => c.id === id),
                  "the removed criterion"
                ).tests
              )
            )
        );

        if (untouched.length) {
          refuse(
            "test-cleanup-paths-unchanged",
            `No declared Tests path changed for ${untouched.join(", ")}`
          );
        }

        if (dirty) {
          // A worker edit outside the cleanup scope never reaches the commit.
          refuseNonCleanupPaths(changedPathsNow, plan.criteria);

          const trailer = dataTrailers(
            TEST_CLEANUP_DATA,
            Buffer.from(canonical).toString("base64url")
          ).join("\n");

          await gitOk(ctx.deps, cwd, ["add", "-A"]);
          await gitOk(ctx.deps, cwd, [
            "commit",
            "-m",
            header,
            "-m",
            fixTrailer(ctx.manifest.safeSessionId),
            "-m",
            trailer,
          ]);
          await ctx.deps.hook?.("commit:after-commit");
          hash = await gitOk(ctx.deps, cwd, ["rev-parse", "HEAD"]);
        }

        await tx.append({
          kind: "integrate",
          by: "tool",
          data: {
            phase: "test-cleanup",
            from,
            fromTree,
            to: hash,
            ...counts,
            trees,
            reason,
          },
        });

        deleteLaneState(ctx.session);

        return result({
          commit: hash,
          reason,
          from,
          ...counts,
          trees,
          ...(warnings.length > 0 && { warnings }),
        });
      }

      if (dirty) {
        const identity = reviewFix ? ["-m", reviewFixTrailers(reviewFix)] : [];
        await gitOk(ctx.deps, cwd, ["add", "-A"]);
        await gitOk(ctx.deps, cwd, [
          "commit",
          "-m",
          fixHeader(why),
          "-m",
          fixTrailer(ctx.manifest.safeSessionId),
          ...identity,
        ]);
        await ctx.deps.hook?.("commit:after-commit");
        hash = await gitOk(ctx.deps, cwd, ["rev-parse", "HEAD"]);
      } else {
        if (
          cleanupTrailers.length ||
          tx.fold.records.some(
            (r) =>
              isPhase(r, "integrate", "test-cleanup") && r.data["to"] === hash
          )
        ) {
          refuse("no-changes");
        }

        if (
          !isFixMessage(message, why, ctx.manifest.safeSessionId) ||
          tx.fold.records.some(
            (r) => isPhase(r, "integrate", "fix") && r.data["commit"] === hash
          )
        ) {
          refuse("no-changes");
        }

        const recorded = reviewFixFromCommit(message);

        if (
          recorded &&
          reviewFix &&
          stableValue(recorded) !== stableValue(reviewFix)
        ) {
          refuse("no-changes");
        }

        if (recorded) {
          reviewFix = recorded;
        } else if (reviewFix) {
          refuse("no-changes");
        }
      }

      await tx.append({
        kind: "integrate",
        by: "tool",
        data: {
          phase: "fix",
          commit: hash,
          reason: why,
          ...(reviewFix && { reviewFix }),
        },
      });

      return result({ commit: hash, reason: why });
    }
  );
};

export const abort = async (ctx: HandlerContext) => {
  const id = task(ctx);
  const why = readRequiredReason(ctx);

  return await withPostFold(ctx.session, ctx.deps, async (tx) => {
    const active = pendingIntegration(tx.fold);
    const launch = candidate(tx.fold, id);

    const integration = await ensureIntegration(tx, ctx);
    const cwd = integration.path;

    const cherry = await cherryHead(ctx, cwd);

    if (cherry !== undefined && cherry !== "" && active?.data["task"] !== id) {
      refuse("wrong-task");
    }

    if (!launch) {
      refuse("no-candidate");
    }

    const hash = textValue(
      present(launch.finished, "the finished launch").data["candidate"]
    );

    if (cherry !== undefined && cherry !== "" && cherry !== hash) {
      refuse("wrong-task");
    }

    if (
      (cherry === undefined || cherry === "") &&
      active?.data["task"] === id
    ) {
      const picked = await pickedCommit(ctx, cwd, hash);

      if (picked !== undefined && picked !== "") {
        await done(tx, id, picked);
        refuse("already-integrated");
      }
    }

    if (cherry !== undefined && cherry !== "") {
      await gitOk(ctx.deps, cwd, ["cherry-pick", "--abort"]);
    }

    await gitOk(ctx.deps, cwd, [
      "update-ref",
      abandonedRef(ctx.manifest.safeSessionId, id, launch.launch),
      hash,
    ]);
    await tx.append({
      kind: "integrate",
      by: "tool",
      key: `integrate-abandoned:${id}:${launch.launch}:${hash}`,
      data: { phase: "abandoned", task: id, candidate: hash, reason: why },
    });

    return result({ task: id, candidate: hash, abandoned: true });
  });
};
