import { sha256 } from "../lib/hash.ts";
import { containedSessionPath } from "./contained-path.ts";
import { parseCommitNote } from "./domain/fix-review-lite.ts";
import {
  INTEGRATION_REVIEW,
  parseLiteNoteKey,
  SYNC_REVIEW_KEY,
} from "./domain/ids.ts";
import type { ParsedPlan } from "./domain/types.ts";
import { textValue } from "./narrow.ts";
import { allRows, isPhase, rowsOf } from "./records.ts";
import type { Fold, LedgerRecord, PhaseOf, ReviewFix } from "./records.ts";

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

// SECTION: Follow-ups

/** A reopening, drop or squash that started and has no end row yet. */
export const pendingMove = (fold: Fold) => {
  const started = openingRows(fold, "move-started").at(-1);

  const ended = fold.records.some(
    (row) =>
      started !== undefined &&
      row.seq > started.seq &&
      isPhase(row, "integrate", started.data.end.phase)
  );

  return ended ? undefined : started;
};

/** Counts the ended moves up to row `through`, those of dropped follow-ups too, so a saved folder or ref never takes a used number. */
export const finishedMoves = (
  fold: Fold,
  phase: IntegrateRow<"move-started">["data"]["end"]["phase"],
  through = Number.POSITIVE_INFINITY
) =>
  rowsOf({ records: allRows(fold) }, "integrate", phase).filter(
    ({ seq }) => seq <= through
  ).length;

const reopenings = (fold: Fold) => openingRows(fold, "reopened");

const squashedInto = (fold: Fold, commit: string) => {
  let current = commit;

  for (const { data } of openingRows(fold, "squashed")) {
    if (data.replaced.includes(current)) {
      current = data.commit;
    }
  }

  return current;
};

interface LandedDelivery {
  record: IntegrateRow<"delivered">;
  committed?: IntegrateRow<"committed">;
  /** The caller commit that holds the content; for a no-op, the commit that already did. */
  commit: string;
}

/** `commit` is the commit as it landed, before a squash replaced it. */
const landingBetween = (
  fold: Fold,
  after: number,
  before = Number.POSITIVE_INFINITY
): LandedDelivery | undefined => {
  const record = openingRows(fold, "delivered").findLast(
    (row) => row.seq > after && row.seq < before
  );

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

export const followUpLandings = (fold: Fold) =>
  reopenings(fold).map((row, index, all) => ({
    row,
    landed: landingBetween(fold, row.seq, all[index + 1]?.seq),
  }));

const lastReopening = (fold: Fold) => reopenings(fold).at(-1)?.seq ?? 0;

export const landedDelivery = (fold: Fold): LandedDelivery | undefined => {
  const landed = landingBetween(fold, lastReopening(fold));

  return landed && { ...landed, commit: squashedInto(fold, landed.commit) };
};

export const unlandedWrite = (fold: Fold) => {
  const ended = Math.max(
    lastReopening(fold),
    openingRows(fold, "withdrawn").at(-1)?.seq ?? 0
  );

  const write = openingRows(fold, "deliver-started", "delivered").findLast(
    (row) => row.seq > ended
  );

  return write && !landedDelivery(fold) ? write : undefined;
};

export const openFollowUp = (fold: Fold) => {
  const row = reopenings(fold).at(-1);

  return row && !landedDelivery(fold)
    ? { ...row, n: finishedMoves(fold, "reopened", row.seq) }
    : undefined;
};

export interface OpeningFix {
  /** The seq of the `reopened` row for an included commit. */
  seq: number;
  commit: string;
  reason: string;
  reviewFix?: ReviewFix;
  /** The user named this commit at a reopening; the integration never made it. */
  included: boolean;
}

/** The fix commits and the included commits of the open integration, in order. */
export const openingFixes = (fold: Fold) =>
  openingRows(fold, "fix", "reopened").flatMap(
    ({ seq, data }): OpeningFix[] => {
      if (data.phase === "reopened") {
        return data.included.map((commit) => ({
          seq,
          ...commit,
          included: true,
        }));
      }

      const { commit, reason, reviewFix } = data;

      return [
        {
          seq,
          commit,
          reason,
          ...(reviewFix && { reviewFix }),
          included: false,
        },
      ];
    }
  );

interface Landing {
  from: string;
  source: string;
  /** Absent for a no-op whose content other commits of the work hold: named ones, or one that a hook changed. */
  commit?: string;
  /** Counts live follow-ups; 0 is the first delivery. */
  followUp: number;
}

interface WorkHistory {
  /** The caller commit before the first commit of the work. */
  base: string;
  landings: Landing[];
  /** For display: the commits of each update, by `followUp`. */
  perUpdate: string[][];
  /** For display: every commit of the work once, oldest first. */
  commits: string[];
  /** Every commit that ever belonged to the work, the replaced ones too. */
  ownCommits: ReadonlySet<string>;
  /** Includes the open one. */
  followUps: number;
}

export const workHistory = (fold: Fold): WorkHistory => {
  const followUps = reopenings(fold);
  const fixes = openingFixes(fold);
  const landings: Landing[] = [];
  const perUpdate: string[][] = [];
  let base: string | undefined;

  const ownCommits = new Set(
    openingRows(fold, "squashed").flatMap(({ data }) => [
      data.commit,
      ...data.replaced,
    ])
  );

  for (const [followUp, reopened] of [undefined, ...followUps].entries()) {
    const start = reopened?.seq ?? openingSeq(fold);
    const end = followUps[followUp]?.seq;
    const landed = landingBetween(fold, start, end);

    const inUpdate = ({ seq }: { seq: number }) =>
      seq > start && seq < (end ?? Number.POSITIVE_INFINITY);

    const included = reopened?.data.included.map(({ commit }) => commit) ?? [];

    const namedOnly =
      included.length > 0 &&
      !fixes.some((fix) => !fix.included && inUpdate(fix));

    const changed = openingRows(fold, "synced").filter(
      (row) => row.data.own !== undefined && inUpdate(row)
    );

    const changedCommits = changed.flatMap(({ data }) => data.own ?? []);

    if (followUp === 0) {
      base = changed[0]?.data.from;
    }

    // A no-op lands at whatever commit the caller held, so another record must show whose commit holds the content.
    const landedCommits =
      landed &&
      !(
        landed.record.data.noop === true &&
        (namedOnly || changedCommits.length > 0)
      )
        ? [landed.commit]
        : [];

    const commits = [...included, ...changedCommits, ...landedCommits];

    for (const commit of commits) {
      ownCommits.add(commit);
    }

    perUpdate.push([
      ...new Set(commits.map((commit) => squashedInto(fold, commit))),
    ]);

    if (landed) {
      const { from, source } = landed.record.data;
      const [commit] = landedCommits;

      landings.push({
        from,
        source,
        ...(commit !== undefined && { commit: squashedInto(fold, commit) }),
        followUp,
      });
    }
  }

  return {
    base: base ?? landings[0]?.from ?? currentBase(fold),
    landings,
    perUpdate,
    commits: [...new Set(perUpdate.flat())],
    ownCommits,
    followUps: followUps.length,
  };
};

// SECTION: Caller sync

/** The rows that moved the caller commit that the integration holds, in order. */
export const baseMoves = (fold: Fold) =>
  openingRows(fold, "synced", "reopened");

/** The caller commit that the integration holds. */
export const currentBase = (fold: Fold) =>
  textValue(
    baseMoves(fold).at(-1)?.data.to ?? integrationRecord(fold)?.data.base
  );

/** Every caller commit that the integration has held as its base. */
export const openingBases = (fold: Fold) => [
  textValue(integrationRecord(fold)?.data.base),
  ...baseMoves(fold).map((row) => row.data.to),
];

export const generatedPaths = (plan: ParsedPlan | undefined) =>
  new Set(
    plan?.changes
      .filter((change) => change.action === "GENERATED")
      .map((change) => change.path)
  );

export interface OwedSyncReview {
  merge: string;
  /** Hand-resolved paths of the sync: a `resolved` path that the plan does not mark `[GENERATED]`. */
  paths: string[];
  /** Owed repair commits made after the sync and before the next one. */
  repairs: string[];
}

/** A fix commit without review-fix metadata whose last base move is a sync: it repairs the merged content. */
export const isSyncRepair = (fold: Fold, fix: OpeningFix) =>
  !fix.included &&
  fix.reviewFix === undefined &&
  baseMoves(fold).findLast((row) => row.seq < fix.seq)?.data.phase === "synced";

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
  const synced = openingRows(fold, "synced");
  const covered = liteCoveredCommits(fold);

  for (const [index, sync] of synced.entries()) {
    const end = synced[index + 1]?.seq ?? Number.POSITIVE_INFINITY;
    const { merge, resolved = [] } = sync.data;

    const paths = covered.has(merge)
      ? []
      : resolved.filter((file) => !generated.has(file));

    const repairs = openingFixes(fold)
      .filter(
        (fix) =>
          fix.seq > Math.max(sync.seq, reviewedSeq) &&
          fix.seq < end &&
          isSyncRepair(fold, fix)
      )
      .map(({ commit }) => commit)
      .filter((commit) => !covered.has(commit));

    if (paths.length > 0 || repairs.length > 0) {
      return { merge, paths, repairs };
    }
  }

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

/** A rerun that meets the same paths in the same attempt records nothing new. */
export const conflictKey = (
  attempt: { seq: number },
  paths: readonly string[]
) => `${attempt.seq}:${sha256(JSON.stringify(paths.toSorted())).slice(0, 16)}`;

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

export const completionRecorded = (fold: Fold) => {
  const { key } = completionNote(fold);

  return fold.records.some((row) => row.key === key);
};
