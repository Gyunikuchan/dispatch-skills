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

export type IntegrateRow<P extends PhaseOf<"integrate">> = Extract<
  LedgerRecord,
  { kind: "integrate"; data: { phase: P } }
>;

export const integrationRecord = (fold: Fold) =>
  rowsOf(fold, "integrate", "opened").at(-1);

/** Null: no integration is open or its recorded path no longer resolves. */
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

export const openingSeq = (fold: Fold) => integrationRecord(fold)?.seq ?? 0;

export const openingRows = <P extends PhaseOf<"integrate">>(
  fold: Fold,
  ...phases: readonly [P, ...P[]]
) => {
  const opening = openingSeq(fold);

  return rowsOf(fold, "integrate", ...phases).filter(
    (row) => row.seq > opening
  );
};

export const integrationClosed = (fold: Fold) =>
  openingRows(fold, "closed").length > 0;

interface LandedDelivery {
  record: IntegrateRow<"delivered">;
  committed?: IntegrateRow<"committed">;
  /** The caller commit that holds the content; for a no-op, the commit that already did. */
  commit: string;
}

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

export const unlandedWrite = (fold: Fold) => {
  const ended = openingRows(fold, "withdrawn").at(-1)?.seq ?? 0;

  const write = openingRows(fold, "deliver-started", "delivered").findLast(
    (row) => row.seq > ended
  );

  return write && !landedDelivery(fold) ? write : undefined;
};

// SECTION: Caller sync
export const syncedRecords = (fold: Fold) => openingRows(fold, "synced");

/** The caller commit that the integration holds. */
export const currentBase = (fold: Fold) =>
  textValue(
    syncedRecords(fold).at(-1)?.data.to ?? integrationRecord(fold)?.data.base
  );

/** Every caller commit that the integration has held as its base. */
export const openingBases = (fold: Fold) => [
  textValue(integrationRecord(fold)?.data.base),
  ...syncedRecords(fold).map((row) => row.data.to),
];

export const generatedPaths = (plan: ParsedPlan | undefined) =>
  new Set(
    plan?.changes
      .filter((change) => change.action === "GENERATED")
      .map((change) => change.path)
  );

export interface OwedSyncReview {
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

const integrationNoteKind = (key: string) => {
  if (parseLiteNoteKey(key)?.review === INTEGRATION_REVIEW) {
    return "code";
  }

  return SYNC_REVIEW_KEY.parse(key) === null ? undefined : "sync";
};

export const liteCoveredCommits = (fold: Fold) =>
  new Set(
    rowsOf(fold, "note").flatMap((row) => {
      const note = parseCommitNote(row.data.text);

      return note && note.kind === integrationNoteKind(row.key)
        ? note.commits
        : [];
    })
  );

/** A later sync never clears an owed review; `reviewedSeq` is the last full round, which reads earlier repairs. */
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

const integrationEnded = (fold: Fold, task: string, after: number) =>
  fold.records.some(
    (row) =>
      row.seq > after &&
      isPhase(row, "integrate", "done", "abandoned") &&
      row.data.task === task
  );

export const integratedTasks = (fold: Fold) => [
  ...new Set(rowsOf(fold, "integrate", "done").map((row) => row.data.task)),
];

export const pendingIntegration = (fold: Fold) =>
  rowsOf(fold, "integrate", "started").findLast(
    (row) => !integrationEnded(fold, row.data.task, row.seq)
  );

/** The note that marks `report complete` done, keyed by the latest non-note record so any later record reopens the completion. */
export const completionNote = (fold: Fold) => {
  const seq = fold.records.findLast((row) => row.kind !== "note")?.seq ?? 0;

  return {
    kind: "note",
    by: "tool",
    key: `report-complete:${seq}`,
    data: { text: `report complete ${seq}` },
  } as const;
};
