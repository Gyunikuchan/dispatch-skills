import { sha256 } from "../lib/hash.ts";
import type { Manifest } from "../lib/session.ts";
import { containedSessionPath } from "./contained-path.ts";
import { STEERING_KEY } from "./domain/ids.ts";
import { textValue } from "./narrow.ts";
import { allRows, binding, isPhase, rowsOf } from "./records.ts";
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

/** The deliveries that landed, of the first update and of each follow-up. */
export const landedUpdates = (fold: Fold) => {
  const rows = reopenings(fold);

  return [openingSeq(fold), ...rows.map(({ seq }) => seq)].flatMap(
    (after, index) => landingBetween(fold, after, rows[index]?.seq) ?? []
  );
};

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
  /** What the follow-ups committed, as before any squash, without the commits of the first delivery. */
  followUpCommits: string[];
  /** Every commit that ever belonged to the work, the replaced ones too. */
  ownCommits: ReadonlySet<string>;
  /** Includes the open one. */
  followUps: number;
}

/** `perUpdate` holds the commits of each update as before any squash. */
const committedByFollowUps = (
  fold: Fold,
  [first = [], ...later]: readonly string[][]
) => {
  const since = reopenings(fold)[0]?.seq ?? Number.POSITIVE_INFINITY;

  const fixed = openingFixes(fold).flatMap(({ seq, commit }) =>
    seq >= since ? [commit] : []
  );

  // A squashed commit holds the whole work, so it says nothing of what a follow-up changed.
  const without = new Set([
    ...first,
    ...openingRows(fold, "squashed").map(({ data }) => data.commit),
  ]);

  return [...new Set([...later.flat(), ...fixed])].filter(
    (commit) => !without.has(commit)
  );
};

export const workHistory = (fold: Fold): WorkHistory => {
  const followUps = reopenings(fold);
  const fixes = openingFixes(fold);
  const landings: Landing[] = [];
  const perUpdate: string[][] = [];
  const unsquashed: string[][] = [];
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

    unsquashed.push(commits);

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
    followUpCommits: committedByFollowUps(fold, unsquashed),
    base: base ?? landings[0]?.from ?? currentBase(fold),
    landings,
    perUpdate,
    commits: [...new Set(perUpdate.flat())],
    ownCommits,
    followUps: followUps.length,
  };
};

/** A session of a design or of one of its increments takes none. */
export const takesFollowUp = (
  fold: Fold,
  { increment }: Pick<Manifest, "increment">
) => increment === undefined && binding(fold)?.design === undefined;

/** The commits that steering notes name, those of dropped follow-ups too, because a drop must not lose a note. */
export const steeringCommits = (fold: Fold): ReadonlySet<string> =>
  new Set(
    rowsOf({ records: allRows(fold) }, "note").flatMap(
      ({ key }) => STEERING_KEY.parse(key)?.["commit"] ?? []
    )
  );

// SECTION: Caller sync

/** The rows that moved the caller commit that the integration holds, in order. */
export const baseMoves = (fold: Fold) =>
  openingRows(fold, "synced", "reopened");

/** The caller commit that the integration holds. */
export const currentBase = (fold: Fold) =>
  textValue(
    baseMoves(fold).at(-1)?.data.to ?? integrationRecord(fold)?.data.base
  );

/** Where the integration review starts: before the commits that the open follow-up included, else `currentBase`. */
export const reviewBase = (fold: Fold) =>
  openFollowUp(fold)?.data.reviewFrom ?? currentBase(fold);

/** Every base that a review round of this integration can have. */
export const openingBases = (fold: Fold) => [
  textValue(integrationRecord(fold)?.data.base),
  ...baseMoves(fold).map((row) => row.data.to),
  ...reopenings(fold).flatMap(({ data }) => data.reviewFrom ?? []),
];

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
