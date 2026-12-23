import { isRecord } from "../lib/json.ts";
import type { Manifest } from "../lib/session.ts";
import {
  deleteLaneState,
  noLaneManifest,
  openLaneState,
  planLanes,
  readLanes,
  readLaneState,
  unreadableLaneState,
} from "./cleanup-lanes.ts";
import {
  cleanupScope,
  nonCleanupPaths,
  testTouchedPaths,
} from "./cleanup-scope.ts";
import type { CleanupScope } from "./cleanup-scope.ts";
import { CLEANUP_KEY, cleanupKey } from "./domain/ids.ts";
import { latestCleanup } from "./evidence.ts";
import { parseFixCommit } from "./fix-commit.ts";
import {
  diffPaths,
  gitRaw,
  headCommit,
  headMessage,
  isAncestor,
  isClean,
  parentsOf,
  treeOf,
} from "./git.ts";
import type { GitDeps } from "./git.ts";
import type { NativeFailure } from "./handler.ts";
import {
  integrationCheckout,
  integrationClosedOrDelivered,
  integrationRecord,
} from "./integration-state.ts";
import { withLedger } from "./ledger-append.ts";
import type { LockDeps } from "./lock.ts";
import { ToolError } from "./output.ts";
import { loadPlan } from "./plan-view.ts";
import { rowsOf } from "./records.ts";
import type { Fold } from "./records.ts";
import { addedLateFixWarnings } from "./verification-state.ts";

const cleanupPaths = async (
  deps: GitDeps,
  cwd: string,
  base: string,
  head: string
) => {
  const paths = await diffPaths(deps, cwd, { from: base, to: head });

  return paths.toSorted();
};

/** The open integration's recorded base, absolute checkout, HEAD and the paths changed since that base: the set a `skip` checkpoint proves. */
export const integrationDelta = async (
  session: string,
  fold: Fold,
  deps: GitDeps
) => {
  const opened = integrationRecord(fold);
  // A recorded checkout that no longer resolves leaves no integration to classify.
  const cwd = integrationCheckout(session, fold);

  if (!opened || cwd === null) {
    throw new ToolError(4, "nothing-to-review", "No open integration checkout");
  }

  const { base } = opened.data;
  const head = await headCommit(deps, cwd);

  return {
    base,
    cwd,
    head,
    paths: await cleanupPaths(deps, cwd, base, head),
  };
};

/** The lane state of the open integration. A `moved` manifest whose cleanup commit exists is `committed`: it awaits its record and stays for a commit retry. Git is read only for a moved one, and the caller that plans deletes a stale state. */
export const integrationLaneState = async (
  session: string,
  fold: Fold,
  deps: GitDeps,
  cwd: string,
  head: string
) => {
  const state = readLaneState(session, fold, head);

  if (state.kind !== "moved") {
    return state;
  }

  const [parent] = await parentsOf(deps, cwd, head);
  const made = parseFixCommit(await headMessage(deps, cwd));

  return parent === state.manifest.head && made?.cleanup !== undefined
    ? { kind: "committed" as const, manifest: state.manifest }
    : state;
};

/** The lanes this brief call works from, or null when one worker handles the diff. An active, committed or moved manifest continues, with `--lane-failed` applied to its open attempts; with none, a large cleanup-owned delta plans lanes. A moved manifest with an open attempt stays: that worker may still edit this checkout, so the call warns and launches nothing, and the manifest is planned again once no attempt is open. */
export const cleanupLanes = async (
  session: string,
  fold: Fold,
  deps: GitDeps,
  delta: Awaited<ReturnType<typeof integrationDelta>>,
  scope: CleanupScope,
  failures: readonly NativeFailure[]
) => {
  const state = await integrationLaneState(
    session,
    fold,
    deps,
    delta.cwd,
    delta.head
  );

  if (state.kind === "fault") {
    throw unreadableLaneState(session);
  }

  if (state.kind === "stale") {
    deleteLaneState(session);
  }

  if ("manifest" in state) {
    const read = readLanes(session, state.manifest, failures);

    if (state.kind !== "moved" || read.open.length > 0) {
      return state.kind === "moved"
        ? {
            ...read,
            warnings: [
              ...read.warnings,
              "HEAD moved since the lane plan, so an open attempt may still edit this checkout; after each handle ended, pass `--lane-failed '<lane-id>@<attempt>=<reason>'` to plan the lanes again",
            ],
          }
        : read;
    }

    deleteLaneState(session);
  } else if (failures.length > 0) {
    throw noLaneManifest();
  }

  const lanes = await planLanes(
    testTouchedPaths(delta.paths, scope),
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
    ? {
        manifest: openLaneState(
          session,
          { base: delta.base, head: delta.head },
          lanes
        ),
        open: [],
        warnings: [],
      }
    : null;
};

/** What a resume shows of the lane state: each open attempt for the host to confirm, or the recovery for a manifest that cannot be read. It writes and deletes nothing. */
export const resumeLanes = async (
  session: string,
  fold: Fold,
  deps: GitDeps,
  cwd: string,
  head: string
) => {
  const state = await integrationLaneState(session, fold, deps, cwd, head);

  if (state.kind === "fault") {
    return { evidence: unreadableLaneState(session).message };
  }

  const { open } =
    "manifest" in state ? readLanes(session, state.manifest) : { open: [] };

  return open.length === 0
    ? {}
    : {
        openLanes: open.map(
          ({ id, attempt, reportPath, launchedAt, diagnostic }) => ({
            id,
            attempt,
            reportPath,
            status: `open since ${launchedAt}; confirm the handle`,
            ...(diagnostic !== undefined && { diagnostic }),
          })
        ),
        evidence:
          "Pass `--lane-failed '<lane-id>@<attempt>=<reason>'` to `brief test-cleanup` after a confirmed end of a lane handle (errored, stopped, or returned with a report that is not valid), never on age alone",
      };
};

/** Refuses a dirty path no cleanup worker may leave behind, so neither a brief nor a commit stages it; the dirty paths come from `changedPaths` against HEAD. */
export const refuseNonCleanupPaths = (
  dirty: readonly string[],
  scope: CleanupScope
) => {
  const outside = nonCleanupPaths(dirty, scope);

  if (outside.length > 0) {
    throw new ToolError(
      1,
      "invalid-input",
      `Test cleanup edits only cleanup-owned paths (test paths and the plan's \`Test paths:\`); restore each of these to its HEAD content with file edits (read it through \`git show HEAD:<path>\`) or delete a file the worker created, then rerun: ${outside.join(", ")}`
    );
  }
};

/** Records that the clean integration `head` needs no cleanup, because its diff touches no test path. */
export const appendCleanupCheckpoint = async (
  session: string,
  requested: string,
  manifest: Manifest,
  deps: GitDeps & LockDeps
) =>
  await withLedger(session, deps, async ({ fold, append }) => {
    const opened = integrationRecord(fold);
    const cwd = integrationCheckout(session, fold);

    if (!opened || cwd === null || integrationClosedOrDelivered(fold)) {
      throw new ToolError(
        4,
        "nothing-to-review",
        "No open integration checkout"
      );
    }

    const head = await headCommit(deps, cwd);

    if (head !== requested) {
      throw new ToolError(
        4,
        "target-moved",
        "Cleanup requires the current clean integration HEAD"
      );
    }

    const tree = await treeOf(deps, cwd, head);
    const paths = await cleanupPaths(deps, cwd, opened.data.base, head);

    if (head !== (await headCommit(deps, cwd)) || !(await isClean(deps, cwd))) {
      throw new ToolError(
        4,
        "target-moved",
        "Cleanup requires the current clean integration HEAD"
      );
    }

    // A skip proves no test path changed, so a diff that touches one must go through the brief.
    const touched = testTouchedPaths(
      paths,
      cleanupScope(loadPlan(fold, manifest))
    );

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

/** The commit that the skip note `text` proves needs no cleanup: its tree and its paths since `base` still match. */
const skipHolds = async (
  deps: GitDeps,
  cwd: string,
  base: string,
  checkpoint: string,
  text: string
) => {
  const proof: unknown = JSON.parse(text);

  return (
    isRecord(proof) &&
    proof["head"] === checkpoint &&
    proof["tree"] === (await treeOf(deps, cwd, checkpoint)) &&
    JSON.stringify(proof["paths"]) ===
      JSON.stringify(await cleanupPaths(deps, cwd, base, checkpoint))
  );
};

/** Whether the latest cleanup or skip covers a commit that the clean `head` contains. */
export const hasCleanupCheckpoint = async (
  fold: Fold,
  deps: GitDeps,
  cwd: string,
  head: string
) => {
  const opened = integrationRecord(fold);
  const cleanup = latestCleanup(fold);

  const skip = rowsOf(fold, "note").findLast(
    (row) => row.by === "tool" && CLEANUP_KEY.has(row.key)
  );

  const current = skip && skip.seq > (cleanup?.seq ?? 0) ? skip : undefined;

  const checkpoint = current
    ? CLEANUP_KEY.parse(current.key)?.["head"]
    : cleanup?.data.to;

  if (opened === undefined || checkpoint === undefined) {
    return false;
  }

  try {
    return (
      (await isClean(deps, cwd)) &&
      (await isAncestor(deps, cwd, checkpoint, head)) &&
      (current === undefined ||
        (await skipHolds(
          deps,
          cwd,
          opened.data.base,
          checkpoint,
          current.data.text
        )))
    );
  } catch {
    // Fail closed: a checkpoint that Git cannot read, such as a pruned commit, covers nothing.
    return false;
  }
};
