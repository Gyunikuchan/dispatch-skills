import { isRecord } from "../lib/json.ts";
import type { Manifest } from "../lib/session.ts";
import {
  deleteLaneState,
  isCleanupOwned,
  nonCleanupPaths,
  openLaneState,
  planLanes,
  readLaneState,
} from "./cleanup-lanes.ts";
import { containedSessionPath } from "./contained-path.ts";
import { CLEANUP_KEY, cleanupKey, isGitObjectId } from "./domain/ids.ts";
import type { PlanCriterion } from "./domain/types.ts";
import { testTouchedPaths } from "./evidence.ts";
import { git, gitOk, gitPaths, gitRaw } from "./git.ts";
import type { GitDeps } from "./git.ts";
import {
  integrationCheckout,
  integrationClosedOrDelivered,
  integrationRecord,
} from "./integration-state.ts";
import { addedLateFixWarnings, withLedger } from "./ledger.ts";
import type { LockDeps } from "./lock.ts";
import { textValue } from "./narrow.ts";
import { ToolError } from "./output.ts";
import { loadPlan } from "./plan-view.ts";
import { isPhase } from "./records.ts";
import type { Fold } from "./records.ts";
import { TEST_CLEANUP_DATA } from "./review-fix.ts";

const cleanupPaths = async (
  deps: GitDeps,
  cwd: string,
  base: string,
  head: string
) => {
  if (base === head) {
    return [];
  }

  const diff = await gitPaths(deps, cwd, [
    "diff",
    "--name-only",
    "--no-renames",
    "-z",
    base,
    head,
    "--",
  ]);

  return diff.toSorted();
};

/** The open integration's recorded base, absolute checkout, HEAD and the paths changed since that base: the set a `skip` checkpoint proves. */
export const integrationDelta = async (
  session: string,
  fold: Fold,
  deps: GitDeps
) => {
  const opened = integrationRecord(fold);
  const base: unknown = opened?.data["base"];
  // A recorded checkout that no longer resolves leaves no integration to classify.
  const cwd = integrationCheckout(session, fold);

  if (!opened || !isGitObjectId(base) || cwd === null) {
    throw new ToolError(4, "nothing-to-review", "No open integration checkout");
  }

  const head = await gitOk(deps, cwd, ["rev-parse", "HEAD"]);

  return {
    base,
    cwd,
    head,
    openingSeq: opened.seq,
    paths: await cleanupPaths(deps, cwd, base, head),
  };
};

/** The lane state of the open integration; Git is read only when HEAD moved past the planned head. */
export const integrationLaneState = async (
  session: string,
  fold: Fold,
  deps: GitDeps,
  cwd: string,
  head: string
) =>
  await readLaneState(session, fold, head, async () => {
    const parent = await git(deps, cwd, [
      "rev-parse",
      "--verify",
      "--quiet",
      "HEAD^",
    ]);

    const message = await gitOk(deps, cwd, ["log", "-1", "--format=%B"]);

    return {
      parent: parent.exit === 0 ? parent.stdout.trim() : null,
      trailer: message
        .split(/\r?\n/u)
        .some((line) => line.startsWith(TEST_CLEANUP_DATA)),
    };
  });

/** The manifest this brief call works from: an active or committed one continues, a stale one is already gone and a fault one is discarded; with none, a large cleanup-owned delta plans lanes. Null means one worker. */
export const cleanupLaneManifest = async (
  session: string,
  fold: Fold,
  deps: GitDeps,
  delta: Awaited<ReturnType<typeof integrationDelta>>,
  criteria: readonly Pick<PlanCriterion, "tests">[]
) => {
  const state = await integrationLaneState(
    session,
    fold,
    deps,
    delta.cwd,
    delta.head
  );

  if (state.kind === "active" || state.kind === "committed") {
    return state.manifest;
  }

  if (state.kind === "fault") {
    deleteLaneState(session);
  }

  const lanes = await planLanes(
    delta.paths.filter((file) => isCleanupOwned(file, criteria)),
    async () =>
      await gitRaw(deps, delta.cwd, [
        "diff",
        "--numstat",
        "--no-renames",
        "-z",
        delta.base,
        delta.head,
        "--",
      ])
  );

  return lanes
    ? openLaneState(
        session,
        { openingSeq: delta.openingSeq, base: delta.base, head: delta.head },
        lanes
      )
    : null;
};

/** Refuses a dirty path no cleanup worker may leave behind, so neither a brief nor a commit stages it; the dirty paths come from `changedPaths` against HEAD. */
export const refuseNonCleanupPaths = (
  dirty: readonly string[],
  criteria: readonly Pick<PlanCriterion, "tests">[]
) => {
  const outside = nonCleanupPaths(dirty, criteria);

  if (outside.length > 0) {
    throw new ToolError(
      1,
      "invalid-input",
      `Test cleanup edits only cleanup-owned paths (test paths and declared Tests); restore each of these to its HEAD content with file edits (read it through \`git show HEAD:<path>\`) or delete a file the worker created, then rerun: ${outside.join(", ")}`
    );
  }
};

const cleanCheckout = async (deps: GitDeps, cwd: string) =>
  !(await gitOk(deps, cwd, [
    "--no-optional-locks",
    "status",
    "--porcelain",
    "--untracked-files=all",
  ]));

export const appendCleanupCheckpoint = async (
  session: string,
  mode: unknown,
  value: unknown,
  manifest: Manifest,
  deps: GitDeps & LockDeps
) => {
  const input = isRecord(value) ? value : null;

  if (
    mode !== "skip" ||
    !input ||
    Object.keys(input).join(",") !== "head" ||
    !isGitObjectId(input["head"])
  ) {
    throw new ToolError(
      1,
      "invalid-input",
      "Cleanup requires --cleanup skip with {head}; `brief test-cleanup` appends the skip on a diff that touches no test path, and `worktree commit --test-cleanup-json` records zero counts"
    );
  }

  return await withLedger(session, deps, async ({ fold, append }) => {
    const opened = integrationRecord(fold);

    if (
      !opened ||
      !isGitObjectId(opened.data["base"]) ||
      integrationClosedOrDelivered(fold)
    ) {
      throw new ToolError(
        4,
        "nothing-to-review",
        "No open integration checkout"
      );
    }

    const cwd = containedSessionPath(session, textValue(opened.data["path"]));
    const head = await gitOk(deps, cwd, ["rev-parse", "HEAD"]);

    if (head !== input["head"]) {
      throw new ToolError(
        4,
        "target-moved",
        "Cleanup requires the current clean integration HEAD"
      );
    }

    const tree = await gitOk(deps, cwd, ["rev-parse", `${head}^{tree}`]);

    if (!isGitObjectId(tree)) {
      throw new ToolError(2, "fault", "Cannot establish the integration tree");
    }

    const paths = await cleanupPaths(
      deps,
      cwd,
      textValue(opened.data["base"]),
      head
    );

    if (
      head !== (await gitOk(deps, cwd, ["rev-parse", "HEAD"])) ||
      !(await cleanCheckout(deps, cwd))
    ) {
      throw new ToolError(
        4,
        "target-moved",
        "Cleanup requires the current clean integration HEAD"
      );
    }

    // A skip proves no test path changed, so a diff that touches one must go through the brief.
    const touched = testTouchedPaths(paths, loadPlan(fold, manifest).criteria);

    if (touched.length > 0) {
      throw new ToolError(
        4,
        "review-required",
        `Cleanup skip refused: the diff touches test paths; run \`brief test-cleanup\`: ${touched.join(", ")}`
      );
    }

    const result = await append({
      kind: "note",
      by: "tool",
      key: cleanupKey(opened.seq, head),
      data: {
        text: JSON.stringify({
          openingSeq: opened.seq,
          head,
          tree,
          paths,
        }),
      },
    });

    const warnings = result.deduped
      ? []
      : addedLateFixWarnings(fold, result.seq);

    return {
      result: { ...result, ...(warnings.length > 0 && { warnings }) },
      fold,
    };
  });
};

// oxlint-disable-next-line eslint/complexity -- checkpoint probe branches per integration record, note kind, and ancestry exit.
export const hasCleanupCheckpoint = async (
  fold: Fold,
  deps: GitDeps,
  cwd: string,
  head: string
) => {
  const opened = integrationRecord(fold);

  if (!opened) {
    return false;
  }

  try {
    const row = fold.records.findLast(
      (candidate) =>
        candidate.seq > opened.seq &&
        candidate.by === "tool" &&
        (isPhase(candidate, "integrate", "test-cleanup") ||
          (candidate.kind === "note" &&
            CLEANUP_KEY.parse(candidate.key)?.["openingSeq"] ===
              String(opened.seq)))
    );

    if (!row) {
      return false;
    }

    const checkpoint: unknown =
      row.kind === "note"
        ? CLEANUP_KEY.parse(row.key)?.["head"]
        : row.data["to"];

    if (
      !isGitObjectId(checkpoint) ||
      !isGitObjectId(head) ||
      !(await cleanCheckout(deps, cwd))
    ) {
      return false;
    }

    const ancestry = await git(deps, cwd, [
      "merge-base",
      "--is-ancestor",
      checkpoint,
      head,
    ]);

    if (ancestry.exit !== 0) {
      return false;
    }

    if (row.kind !== "note") {
      return true;
    }

    const proof: unknown = JSON.parse(textValue(row.data["text"]));

    if (
      !isRecord(proof) ||
      proof["openingSeq"] !== opened.seq ||
      proof["head"] !== checkpoint ||
      !isGitObjectId(proof["tree"]) ||
      proof["tree"] !==
        (await gitOk(deps, cwd, ["rev-parse", `${checkpoint}^{tree}`]))
    ) {
      return false;
    }

    const base: unknown = opened.data["base"];

    return (
      isGitObjectId(base) &&
      Array.isArray(proof["paths"]) &&
      JSON.stringify(proof["paths"]) ===
        JSON.stringify(await cleanupPaths(deps, cwd, base, checkpoint))
    );
  } catch {
    return false;
  }
};
