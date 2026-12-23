import { containedSessionPath } from "./contained-path.ts";
import { parseCommitNote } from "./domain/fix-review-lite.ts";
import {
  INTEGRATION_REVIEW,
  parseLiteNoteKey,
  SYNC_REVIEW_KEY,
} from "./domain/ids.ts";
import type { ParsedPlan } from "./domain/types.ts";
import { textValue } from "./narrow.ts";
import { isPhase, rowsOf } from "./records.ts";
import type { Fold, LedgerRecord, PhaseOf } from "./records.ts";

/** A stored `integrate` record in one of the phases `P`. */
export type IntegrateRow<P extends PhaseOf<"integrate">> = Extract<
  LedgerRecord,
  { kind: "integrate"; data: { phase: P } }
>;

export const integrationRecord = (fold: Fold) =>
  rowsOf(fold, "integrate", "opened").at(-1);

/** The open integration's checkout inside the session; null when none is open or its recorded path no longer resolves. */
export const integrationCheckout = (session: string, fold: Fold) => {
  const opened = integrationRecord(fold);

  if (!opened) {
    return null;
  }

  try {
    return containedSessionPath(session, opened.data.path);
  } catch {
    return null;
  }
};

/** The seq of the opening record; 0 without an opening. */
export const openingSeq = (fold: Fold) => integrationRecord(fold)?.seq ?? 0;

/** The `integrate` records of the opening in `phases`, oldest first. */
export const openingRows = <P extends PhaseOf<"integrate">>(
  fold: Fold,
  ...phases: readonly [P, ...P[]]
) => {
  const opening = openingSeq(fold);

  return rowsOf(fold, "integrate", ...phases).filter(
    (row) => row.seq > opening
  );
};

/** A `closed` record follows the opening. */
export const integrationClosed = (fold: Fold) =>
  openingRows(fold, "closed").length > 0;

/** A `closed` or `delivered` record follows the opening: the checkout takes no more cleanup checkpoints. */
export const integrationClosedOrDelivered = (fold: Fold) =>
  openingRows(fold, "closed", "delivered").length > 0;

interface LandedDelivery {
  record: IntegrateRow<"delivered">;
  committed?: IntegrateRow<"committed">;
  /** The caller commit that holds the content; for a no-op, the commit that already did. */
  commit: string;
}

/** The latest `delivered` record of the opening when it landed: a no-op, or a `committed` record for its source. */
export const landedDelivery = (fold: Fold): LandedDelivery | undefined => {
  const record = openingRows(fold, "delivered").at(-1);

  if (!record) {
    return undefined;
  }

  if (record.data.noop === true) {
    return { record, commit: record.data.from };
  }

  const committed = rowsOf(fold, "integrate", "committed").findLast(
    (row) => row.seq > record.seq && row.data.source === record.data.source
  );

  return committed
    ? { record, committed, commit: committed.data.commit }
    : undefined;
};

/** The write of this opening that no `committed` record or `withdrawn` record has ended: the latest `deliver-started` or `delivered` record after the latest `withdrawn` record. */
export const unlandedWrite = (fold: Fold) => {
  const ended = openingRows(fold, "withdrawn").at(-1)?.seq ?? 0;

  const write = openingRows(fold, "deliver-started", "delivered").findLast(
    (row) => row.seq > ended
  );

  return write && !landedDelivery(fold) ? write : undefined;
};

// SECTION: Caller sync
/** The `synced` records of the opening, oldest first. */
export const syncedRecords = (fold: Fold) => openingRows(fold, "synced");

/** The caller commit that the integration holds: `to` of the latest `synced` record, else the opening base. */
export const currentBase = (fold: Fold) =>
  textValue(
    syncedRecords(fold).at(-1)?.data.to ?? integrationRecord(fold)?.data.base
  );

/** Every caller commit that the integration has held as its base: the opening base and each `synced` target. */
export const openingBases = (fold: Fold) => [
  textValue(integrationRecord(fold)?.data.base),
  ...syncedRecords(fold).map((row) => row.data.to),
];

/** The plan paths marked `[GENERATED]`; empty without a readable plan. */
export const generatedPaths = (plan: ParsedPlan | undefined) =>
  new Set(
    plan?.changes
      .filter((change) => change.action === "GENERATED")
      .map((change) => change.path)
  );

interface OwedSyncReview {
  /** The merge commit of the sync that owes the review. */
  merge: string;
  /** Hand-resolved paths of the sync: a `resolved` path that the plan does not mark `[GENERATED]`. */
  paths: string[];
  /** Owed repair commits made after the sync and before the next one. */
  repairs: string[];
}

/** A fix commit without review-fix metadata, made after a sync: it repairs the merged content. */
export const isSyncRepair = (row: IntegrateRow<"fix">) =>
  row.data.reviewFix === undefined;

/** The lite note kind that a key of the integration takes; undefined for any other key. */
const integrationNoteKind = (key: string) => {
  if (parseLiteNoteKey(key)?.review === INTEGRATION_REVIEW) {
    return "code";
  }

  return SYNC_REVIEW_KEY.parse(key) === null ? undefined : "sync";
};

/** The commits that the code and sync lite notes of the integration name: both debt routes read this one set. */
export const liteCoveredCommits = (fold: Fold) =>
  new Set(
    rowsOf(fold, "note").flatMap((row) => {
      const note = parseCommitNote(row.data.text);

      return note && note.kind === integrationNoteKind(row.key)
        ? note.commits
        : [];
    })
  );

/** The oldest sync whose lite review is owed: a hand-resolved path until a note names the merge, or a repair commit until a note names it or a full round after it (`reviewedSeq`) reads it. A later sync never clears it. `generated` lists the plan paths marked `[GENERATED]`; an empty set owes every resolved path. */
export const owedSyncReview = (
  fold: Fold,
  generated: ReadonlySet<string>,
  reviewedSeq: number
): OwedSyncReview | undefined => {
  const synced = syncedRecords(fold);
  const covered = liteCoveredCommits(fold);

  for (const [index, sync] of synced.entries()) {
    const end = synced[index + 1]?.seq ?? Number.POSITIVE_INFINITY;
    const { merge, resolved = [] } = sync.data;

    const paths = covered.has(merge)
      ? []
      : resolved.filter((file) => !generated.has(file));

    const repairs = rowsOf(fold, "integrate", "fix")
      .filter(
        (row) =>
          row.seq > Math.max(sync.seq, reviewedSeq) &&
          row.seq < end &&
          isSyncRepair(row)
      )
      .map((row) => row.data.commit)
      .filter((commit) => !covered.has(commit));

    if (paths.length > 0 || repairs.length > 0) {
      return { merge, paths, repairs };
    }
  }

  // oxlint-disable-next-line unicorn/no-useless-undefined -- explicit undefined keeps consistent-return satisfied across the early-exit and valued branches.
  return undefined;
};

/** The latest `sync-started` record that no later `synced` record of the same `to` and `head` ended. */
export const pendingSync = (fold: Fold) => {
  const started = openingRows(fold, "sync-started").at(-1);

  const ended = fold.records.some(
    (row) =>
      started !== undefined &&
      row.seq > started.seq &&
      isPhase(row, "integrate", "synced") &&
      row.data.to === started.data.to &&
      row.data.head === started.data.head
  );

  return ended ? undefined : started;
};

export const integrationEnded = (fold: Fold, task: string, after: number) =>
  fold.records.some(
    (row) =>
      row.seq > after &&
      isPhase(row, "integrate", "done", "abandoned") &&
      row.data.task === task
  );

/** The latest `done` record of `task` after seq `after`. */
export const taskIntegrated = (fold: Fold, task: string, after = 0) =>
  rowsOf(fold, "integrate", "done").findLast(
    (row) => row.seq > after && row.data.task === task
  );

/** The tasks with a `done` record, in first-integration order. */
export const integratedTasks = (fold: Fold) => [
  ...new Set(rowsOf(fold, "integrate", "done").map((row) => row.data.task)),
];

export const pendingIntegration = (fold: Fold) =>
  rowsOf(fold, "integrate", "started").findLast(
    (row) => !integrationEnded(fold, row.data.task, row.seq)
  );
