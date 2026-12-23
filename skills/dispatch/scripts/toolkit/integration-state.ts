import { containedSessionPath } from "./contained-path.ts";
import { parseCommitNote } from "./domain/fix-review-lite.ts";
import {
  INTEGRATION_REVIEW,
  LATE_FIX_SUBJECT,
  lateFixSubject,
  parseLiteNoteKey,
  SYNC_REVIEW_KEY,
  VERIFICATION_SUBJECT,
} from "./domain/ids.ts";
import type { ParsedPlan } from "./domain/types.ts";
import { textValue } from "./narrow.ts";
import { isPhase, recordedHead, rowsOf } from "./records.ts";
import type { Fold, LedgerRecord, PhaseOf } from "./records.ts";

/** A stored `integrate` record in one of the phases `P`. */
export type IntegrateRow<P extends PhaseOf<"integrate">> = Extract<
  LedgerRecord,
  { kind: "integrate"; data: { phase: P } }
>;

export type VerificationRow = IntegrateRow<"verification">;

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

// `target` is optional on append; an absent target means the integration checkout.
export const isIntegrationTarget = (row: VerificationRow) =>
  row.data.target !== "other";

/** The cycle that a `verification:<cycle>:V<n>` subject names; NaN for any other subject. */
const subjectCycle = (subject: string) =>
  Number(VERIFICATION_SUBJECT.parse(subject)?.["cycle"]);

/** The highest cycle that a verification record, a verifier brief or an issue ruling after the opening names, without a cycle whose records all target another tree. */
export const currentVerificationCycle = (fold: Fold) => {
  const opening = openingSeq(fold);
  const verifications = openingRows(fold, "verification");

  return [
    ...rowsOf(fold, "ruling")
      .filter((row) => row.seq > opening)
      .map((row) => subjectCycle(row.data.subject)),
    ...verifications.map((row) => row.data.cycle),
    ...openingRows(fold, "verification-brief").map((row) => row.data.cycle),
  ]
    .filter(
      (cycle) =>
        Number.isInteger(cycle) &&
        !concernsOtherTargetOnly(cycle, verifications)
    )
    .toSorted((a, b) => a - b)
    .at(-1);
};

// A ruling on `verification:<cycle>:V<n>` spares integration proof only when every record of that cycle targets another tree; an unparsable subject, a cycle without records or mixed targets invalidates.
const concernsOtherTargetOnly = (
  cycle: number,
  verifications: readonly VerificationRow[]
) => {
  const ofCycle = verifications.filter((row) => row.data.cycle === cycle);

  return ofCycle.length > 0 && !ofCycle.some((row) => isIntegrationTarget(row));
};

export const currentRuntimeVerification = (fold: Fold, opening: number) => {
  const verifications = rowsOf(fold, "integrate", "verification").filter(
    (row) => row.seq > opening
  );

  const integration = verifications.filter((row) => isIntegrationTarget(row));

  // A no-op record verified nothing, so it never replaces an earlier record's proof or open issues.
  const proof =
    integration.findLast((row) => row.data.outcome !== "no-op") ??
    integration.at(-1);

  if (!proof || proof.data.open.length > 0) {
    // oxlint-disable-next-line unicorn/no-useless-undefined -- explicit undefined keeps consistent-return satisfied across the early-exit and valued branches.
    return undefined;
  }

  const invalidated = fold.records.some(
    (row) =>
      row.seq > proof.seq &&
      row.kind === "ruling" &&
      VERIFICATION_SUBJECT.has(row.data.subject) &&
      row.data.ruling === "accepted" &&
      !concernsOtherTargetOnly(subjectCycle(row.data.subject), verifications)
  );

  // A re-check after the proof asks for a newer proof until `isRecheckClosed` holds.
  const rechecking = fold.records.some(
    (row) =>
      row.seq > Math.max(proof.seq, opening) &&
      isPhase(row, "integrate", "verification-recheck") &&
      !isRecheckClosed(fold, opening, row)
  );

  return invalidated || rechecking ? undefined : proof;
};

/** A verifier is out: a verifier brief follows both the opening and the latest integration-target verification record. */
export const verifierOut = (fold: Fold, opening: number) => {
  const recorded = rowsOf(fold, "integrate", "verification").findLast((row) =>
    isIntegrationTarget(row)
  );

  return fold.records.some(
    (row) =>
      row.seq > Math.max(opening, recorded?.seq ?? 0) &&
      isPhase(row, "integrate", "verification-brief")
  );
};

/** The seq of the record that advanced the head to the commit that `proof` names as tested; `opening` when no record between them holds that commit. */
export const testedHeadSeq = (
  fold: Fold,
  opening: number,
  proof: VerificationRow
) =>
  rowsOf(fold, "integrate").find(
    (row) =>
      row.seq > opening &&
      row.seq < proof.seq &&
      recordedHead(row) === proof.data.head
  )?.seq ?? opening;

// SECTION: Late fixes
export interface LateFix {
  commit: string;
  reason: string;
  seq: number;
  state: "re-checked" | "unaffected" | "unaddressed";
  cycle?: number;
  rationale?: string;
}

interface LateFixes {
  fixes: LateFix[];
  warnings: { integration: string[]; other: string[] };
}

const coversOf = (row: VerificationRow) => row.data.covers ?? [];

/** The latest `unaffected` ruling on the late fix `commit` after `seq`. */
const unaffectedRuling = (fold: Fold, commit: string, seq: number) =>
  rowsOf(fold, "ruling").findLast(
    (row) =>
      row.seq > seq &&
      row.data.subject === lateFixSubject(commit) &&
      row.data.ruling === "unaffected"
  );

/** Fix commits after the head that the first proof of the integration tested, each with its state; the proof gate never reads them. */
export const lateFixes = (fold: Fold): LateFixes => {
  const warnings = new Set<string>();
  const otherWarnings: string[] = [];

  const latestOther = rowsOf(fold, "integrate", "verification").findLast(
    (row) => !isIntegrationTarget(row)
  );

  if (latestOther && coversOf(latestOther).length > 0) {
    otherWarnings.push(
      `covers in cycle ${latestOther.data.cycle} re-checks nothing (record of another tree)`
    );
  }

  const opening = integrationRecord(fold);

  if (!opening) {
    return { fixes: [], warnings: { integration: [], other: otherWarnings } };
  }

  const verifications = openingRows(fold, "verification").filter((row) =>
    isIntegrationTarget(row)
  );

  // The window opens like the proof gate reads: a no-op record counts only when no other record has an empty open list.
  const proofs = verifications.filter((row) => row.data.open.length === 0);

  const proof =
    proofs.find((row) => row.data.outcome !== "no-op") ?? proofs.at(0);

  const start = proof && testedHeadSeq(fold, opening.seq, proof);

  const fixes = openingRows(fold, "fix")
    .filter((row) => start !== undefined && row.seq > start)
    .map((fix): LateFix => {
      const { commit, reason } = fix.data;
      const known = { commit, reason, seq: fix.seq };

      const recheck = verifications.find(
        (row) =>
          row.seq > fix.seq &&
          row.data.outcome !== "no-op" &&
          coversOf(row).includes(commit)
      );

      if (recheck) {
        return {
          ...known,
          state: "re-checked",
          cycle: recheck.data.cycle,
        };
      }

      const unaffected = unaffectedRuling(fold, commit, fix.seq);

      return unaffected
        ? {
            ...known,
            state: "unaffected",
            rationale: unaffected.data.rationale,
          }
        : { ...known, state: "unaddressed" };
    });

  const isLate = (commit: string, before: number) =>
    fixes.some((fix) => fix.commit === commit && fix.seq < before);

  for (const row of verifications) {
    const { cycle, outcome } = row.data;

    if (outcome === "no-op") {
      if (coversOf(row).length > 0) {
        warnings.add(
          `covers in cycle ${cycle} re-checks nothing (no-op record)`
        );
      }

      continue;
    }

    for (const commit of coversOf(row)) {
      if (!isLate(commit, row.seq)) {
        warnings.add(`covers ${commit} in cycle ${cycle} matches no late fix`);
      }
    }
  }

  for (const { seq, data } of rowsOf(fold, "ruling")) {
    const { subject, ruling } = data;

    if (seq <= opening.seq || !LATE_FIX_SUBJECT.has(subject)) {
      continue;
    }

    if (!isLate(subject.slice(LATE_FIX_SUBJECT.prefix.length), seq)) {
      warnings.add(`late-fix subject ${subject} matches no late fix`);
    }

    if (ruling !== "unaffected") {
      warnings.add(`late-fix ruling ${ruling} on ${subject} is not unaffected`);
    }
  }

  return {
    fixes,
    warnings: { integration: [...warnings], other: otherWarnings },
  };
};

// SECTION: Re-check closure

/** The commit that a closing verification must name: the latest head that a record after the re-check advanced, else the re-check head. */
const expectedHead = (
  fold: Fold,
  recheck: IntegrateRow<"verification-recheck">
) =>
  rowsOf(fold, "integrate")
    .filter((row) => row.seq > recheck.seq)
    .map((row) => recordedHead(row))
    .findLast((head) => head !== undefined) ?? recheck.data.head;

const prefixFold = (fold: Fold, seq: number): Fold => ({
  ...fold,
  records: fold.records.filter((row) => row.seq <= seq),
});

/** A re-check is closed by a later integration verification at the head expected at that record (a fix after it never reopens the re-check) that proves with empty `open` and covers every fix still unaddressed before it, among those owed at the re-check or made after it, or by unaffected rulings after it for every fix that was unaddressed at the re-check when no record advanced the head since. An empty set of unaddressed fixes closes nothing through rulings. */
export const isRecheckClosed = (
  fold: Fold,
  opening: number,
  recheck: IntegrateRow<"verification-recheck">
): boolean => {
  const owed = new Set(
    lateFixes(prefixFold(fold, recheck.seq))
      .fixes.filter((fix) => fix.state === "unaddressed")
      .map((fix) => fix.commit)
  );

  const closing = rowsOf(fold, "integrate", "verification").find(
    (row) =>
      row.seq > Math.max(recheck.seq, opening) &&
      isIntegrationTarget(row) &&
      row.data.outcome !== "no-op" &&
      row.data.open.length === 0 &&
      row.data.head === expectedHead(prefixFold(fold, row.seq), recheck) &&
      lateFixes(prefixFold(fold, row.seq - 1))
        .fixes.filter((fix) => fix.state === "unaddressed")
        .every((fix) => coversOf(row).includes(fix.commit))
  );

  if (closing) {
    return true;
  }

  return (
    owed.size > 0 &&
    expectedHead(fold, recheck) === recheck.data.head &&
    [...owed].every(
      (commit) => unaffectedRuling(fold, commit, recheck.seq) !== undefined
    )
  );
};

// SECTION: Verification cycles
export interface VerificationCycle {
  cycle: number;
  /** The latest verification record of the cycle, any target. */
  record?: VerificationRow;
  /** The cycle's latest `verification-recheck` record before `record` (the step 9 launch boundary). */
  boundary?: IntegrateRow<"verification-recheck">;
  /** Briefs listed by every brief record of the cycle. */
  briefs: number;
  /** `pending` without `record`: a brief cycle with no verification record; with `record`: a verifier runs after the latest record, or an unclosed `verification-recheck` of the cycle follows the latest record (step 9). */
  span:
    | { ms: number }
    | "no verifier launched"
    | "start not recorded"
    | "pending";
  /** Claims files named by `record`. */
  verifiers: number;
  /** The brief record that starts `span.ms`. */
  start?: IntegrateRow<"verification-brief">;
}

/** One entry per cycle with a verification or brief record; a span runs from the cycle's first brief after its launch boundary to its latest verification record. */
export const verificationCycles = (fold: Fold): VerificationCycle[] => {
  const verifications = rowsOf(fold, "integrate", "verification");
  const briefRows = rowsOf(fold, "integrate", "verification-brief");
  const rechecks = rowsOf(fold, "integrate", "verification-recheck");
  const opening = openingSeq(fold);

  const cycles = [
    ...new Set([...verifications, ...briefRows].map((row) => row.data.cycle)),
  ].toSorted((a, b) => a - b);

  return cycles.map((cycle): VerificationCycle => {
    const ofCycle = <R extends { data: { cycle: number } }>(
      rows: readonly R[]
    ) => rows.filter((row) => row.data.cycle === cycle);

    const cycleBriefs = ofCycle(briefRows);
    const record = ofCycle(verifications).at(-1);

    const briefs = cycleBriefs.reduce(
      (sum, row) => sum + row.data.briefs.length,
      0
    );

    if (!record) {
      return { cycle, briefs, span: "pending", verifiers: 0 };
    }

    const boundary = ofCycle(rechecks).findLast((row) => row.seq < record.seq);

    // An unclosed re-check after the latest record is itself the launch boundary: the run after it has no brief yet.
    const reopens = ofCycle(rechecks).some(
      (row) => row.seq > record.seq && !isRecheckClosed(fold, opening, row)
    );

    const start = reopens
      ? undefined
      : cycleBriefs.find(
          (row) => row.seq < record.seq && row.seq > (boundary?.seq ?? 0)
        );

    const verifiers = record.data.claims?.length ?? 0;
    const ms = start && Date.parse(record.at) - Date.parse(start.at);

    let span: VerificationCycle["span"] = "no verifier launched";

    if (reopens || cycleBriefs.some((row) => row.seq > record.seq)) {
      span = "pending";
    } else if (record.data.outcome !== "no-op") {
      if (ms !== undefined && Number.isFinite(ms)) {
        span = { ms: Math.max(0, ms) };
      } else if (verifiers > 0) {
        span = "start not recorded";
      }
    }

    return {
      cycle,
      record,
      ...(boundary && { boundary }),
      briefs,
      span,
      verifiers,
      ...(start && { start }),
    };
  });
};
