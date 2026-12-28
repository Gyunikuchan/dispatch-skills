import fs from "node:fs";

import { storedPath } from "./contained-path.ts";
import type { StoredPath } from "./contained-path.ts";
import type { CriterionStatus } from "./domain/types.ts";
import { currentTree, isProved } from "./evidence.ts";
import type { CurrentTree } from "./evidence.ts";
import { headCommit, isClean } from "./git.ts";
import type { CliDeps } from "./handler.ts";
import { criteriaOn } from "./inspection-sync.ts";
import {
  currentBase,
  integrationCheckout,
  integrationClosed,
  integrationRecord,
  landedDelivery,
  pendingIntegration,
} from "./integration-state.ts";
import { present } from "./narrow.ts";
import { boundPlan, checks } from "./plan-view.ts";
import type { Check } from "./plan-view.ts";
import { rowsOf } from "./records.ts";
import type { Fold, LedgerRecord } from "./records.ts";
import {
  currentRuntimeVerification,
  lateFixes,
  testedHeadSeq,
} from "./verification-state.ts";
import { writerReportFile, writerStates } from "./writer-state.ts";
import type { WriterStatus } from "./writer-state.ts";

interface Unavailable {
  state: string;
  reason: string;
}

interface IntegrationView {
  source: string | null;
  path: string;
  branch: string;
  head: string | null;
  state: string;
  pendingConflict: Extract<
    LedgerRecord<"integrate">["data"],
    { phase: "conflict" }
  > | null;
  undelivered: boolean;
  closed: boolean;
}

type PlanRead = ReturnType<typeof boundPlan>;

const unavailable = (reason: string): Unavailable => ({
  state: "unavailable",
  reason,
});

/** A launch path that leaves the session hides every task's state. */
export const writerSection = async (
  session: string,
  deps: CliDeps,
  fold: Fold,
  read: PlanRead
): Promise<WriterStatus[] | Unavailable> => {
  const worktrees = new Map<string, Extract<StoredPath, { ok: true }>>();

  for (const { data } of rowsOf(fold, "writer", "launched")) {
    const stored = storedPath(session, data.path);

    if (!stored.ok) {
      return unavailable(stored.reason);
    }

    worktrees.set(data.path, stored);
  }

  if (read.state !== "ok") {
    return unavailable(read.reason);
  }

  const observations = new Map<
    string,
    { exists: boolean; dirty: boolean; head: string }
  >();

  for (const [relative, { file, real }] of worktrees) {
    observations.set(
      relative,
      real === null
        ? { exists: false, dirty: false, head: "" }
        : {
            exists: true,
            // oxlint-disable-next-line eslint/no-await-in-loop -- one Git process at a time.
            dirty: !(await isClean(deps, file)),
            // oxlint-disable-next-line eslint/no-await-in-loop -- one Git process at a time.
            head: await headCommit(deps, file),
          }
    );
  }

  return writerStates(
    fold,
    read.plan.tasks.map((task) => task.id),
    (relative, task, launch) => ({
      ...present(observations.get(relative), "the observed writer worktree"),
      reported: fs.existsSync(writerReportFile(session, task, launch)),
    })
  );
};

export const integrationSection = async (
  session: string,
  deps: CliDeps,
  fold: Fold
): Promise<IntegrationView | Unavailable | null> => {
  const opened = integrationRecord(fold);

  if (!opened) {
    return null;
  }

  const stored = storedPath(session, opened.data.path);

  if (!stored.ok) {
    return unavailable(stored.reason);
  }

  const exists = stored.real !== null;
  const head = exists ? await headCommit(deps, stored.file) : null;
  const pending = pendingIntegration(fold);

  const conflict = pending
    ? rowsOf(fold, "integrate", "conflict").findLast(
        (record) => record.seq > pending.seq
      )
    : undefined;

  const source = landedDelivery(fold)?.record.data.source ?? null;

  return {
    source,
    path: opened.data.path,
    branch: opened.data.branch,
    head,
    state: exists ? "present" : "missing",
    pendingConflict: conflict?.data ?? null,
    undelivered: head !== null && head !== (source ?? currentBase(fold)),
    closed: integrationClosed(fold),
  };
};

/** Null when Git cannot read the tree of `cwd`. */
export const observedCriteria = async (
  session: string,
  deps: CliDeps,
  fold: Fold,
  all: readonly Check[],
  cwd: string
): Promise<CriterionStatus[] | null> => {
  let tree: CurrentTree;

  try {
    tree = await currentTree(deps, session, cwd);
  } catch {
    return null;
  }

  return await criteriaOn(deps, cwd, fold, all, tree);
};

const criteriaSection = async (
  session: string,
  deps: CliDeps,
  fold: Fold,
  read: PlanRead,
  integration: IntegrationView | Unavailable | null
) => {
  const unreadable =
    integration !== null && "reason" in integration ? integration : undefined;

  if (unreadable || read.state !== "ok") {
    return {
      criteria:
        unreadable ?? unavailable(read.state === "ok" ? "" : read.reason),
      criterionStatuses: [],
    };
  }

  const all = checks(read.plan);
  const cwd = integrationCheckout(session, fold);

  const rows =
    cwd === null ? null : await observedCriteria(session, deps, fold, all, cwd);

  return {
    criteria: (rows?.filter((row) => !isProved(row)) ?? all).map(
      ({ criterion }) => criterion
    ),
    criterionStatuses: rows ?? [],
  };
};

export const worktreeSections = async (
  session: string,
  repositoryRoot: string,
  deps: CliDeps,
  fold: Fold
) => {
  if (!integrationRecord(fold) && rowsOf(fold, "writer").length === 0) {
    return {};
  }

  const read = boundPlan(fold, repositoryRoot);
  const writers = await writerSection(session, deps, fold, read);
  const integration = await integrationSection(session, deps, fold);

  return {
    writers,
    integration,
    ...(await criteriaSection(session, deps, fold, read, integration)),
  };
};

// SECTION: Late fixes
const LATE_FIX_DECISION = "re-check or record late-fix:<commit> unaffected";

export const lateFixView = (fold: Fold) => {
  const { fixes } = lateFixes(fold);
  const proof = currentRuntimeVerification(fold);
  const tested = proof && testedHeadSeq(fold, proof);
  const unaddressed = fixes.filter((fix) => fix.state === "unaddressed").length;

  return {
    counts: {
      afterProof:
        tested === undefined
          ? null
          : fixes.filter((fix) => fix.seq > tested).length,
      unaddressed,
      ...(unaddressed > 0 && { decision: LATE_FIX_DECISION }),
    },
    fixes: fixes.map(({ commit, state }) => ({ commit, state })),
  };
};

export const compactLateFixes = (fold: Fold) => {
  const { counts, fixes } = lateFixView(fold);

  return fixes.length > 0 ? { lateFixes: counts } : {};
};
