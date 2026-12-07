import type { ParsedPlan } from "./domain/types.ts";
import type { Fold } from "./ledger.ts";
import { stringList, textValue } from "./narrow.ts";
import { VERIFICATION_SUBJECT } from "./records.ts";
import type { LedgerRecord } from "./records.ts";

export const integrationRecord = (fold: Fold) =>
  fold.records.findLast(
    (r) => r.kind === "integrate" && r.data["phase"] === "opened"
  );

const integratePhase = (row: LedgerRecord, ...phases: string[]) =>
  row.kind === "integrate" && phases.includes(textValue(row.data["phase"]));

interface LandedDelivery {
  record: LedgerRecord;
  committed?: LedgerRecord;
  /** The caller commit that holds the content; for a no-op, the commit that already did. */
  commit: string;
}

/** The latest `delivered` record of the opening when it landed: a no-op, or a `committed` record for its source. */
export const landedDelivery = (fold: Fold): LandedDelivery | undefined => {
  const opened = integrationRecord(fold);

  const record = fold.records.findLast(
    (row) => row.seq > (opened?.seq ?? 0) && integratePhase(row, "delivered")
  );

  if (!record) {
    return undefined;
  }

  if (record.data["noop"] === true) {
    return { record, commit: textValue(record.data["from"]) };
  }

  const committed = fold.records.findLast(
    (row) =>
      row.seq > record.seq &&
      integratePhase(row, "committed") &&
      row.data["source"] === record.data["source"]
  );

  return committed
    ? { record, committed, commit: textValue(committed.data["commit"]) }
    : undefined;
};

/** The write of this opening that no `committed` record or `withdrawn` record has ended: the latest `deliver-started` or `delivered` record after the latest `withdrawn` record. */
export const unlandedWrite = (fold: Fold) => {
  const opened = integrationRecord(fold);

  const ended = fold.records.findLast(
    (row) => row.seq > (opened?.seq ?? 0) && integratePhase(row, "withdrawn")
  );

  const write = fold.records.findLast(
    (row) =>
      row.seq > Math.max(opened?.seq ?? 0, ended?.seq ?? 0) &&
      integratePhase(row, "deliver-started", "delivered")
  );

  return write && !landedDelivery(fold) ? write : undefined;
};

// SECTION: Caller sync
const openedSeq = (fold: Fold) => integrationRecord(fold)?.seq ?? 0;

/** The `synced` records of the opening, oldest first. */
export const syncedRecords = (fold: Fold) =>
  fold.records.filter(
    (row) => row.seq > openedSeq(fold) && integratePhase(row, "synced")
  );

/** The caller commit that the integration holds: `to` of the latest `synced` record, else the opening base. */
export const currentBase = (fold: Fold) =>
  textValue(
    syncedRecords(fold).at(-1)?.data["to"] ??
      integrationRecord(fold)?.data["base"]
  );

/** Every caller commit that the integration has held as its base: the opening base and each `synced` target. */
export const openingBases = (fold: Fold) => [
  textValue(integrationRecord(fold)?.data["base"]),
  ...syncedRecords(fold).map((row) => textValue(row.data["to"])),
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
  /** Repair commits made after the sync and before the next one. */
  repairs: string[];
}

const SYNC_REVIEW_NOTE = /^sync-review:(?<merge>[^:\s]+):\d+$/u;

/** A fix commit without review-fix metadata, made after a sync: it repairs the merged content. */
export const isSyncRepair = (row: LedgerRecord) =>
  integratePhase(row, "fix") && !Object.hasOwn(row.data, "reviewFix");

/** The oldest sync whose lite review is owed: a hand-resolved path or a repair commit has no later `sync-review:<merge>:<n>` note. A later sync never clears it. `generated` lists the plan paths marked `[GENERATED]`; an empty set (no readable plan) owes every resolved path. */
export const owedSyncReview = (
  fold: Fold,
  generated: ReadonlySet<string>
): OwedSyncReview | undefined => {
  const synced = syncedRecords(fold);

  for (const [index, sync] of synced.entries()) {
    const end = synced[index + 1]?.seq ?? Number.POSITIVE_INFINITY;
    const merge = textValue(sync.data["merge"]);

    // A clean sync records no `resolved` field.
    const paths = (
      Object.hasOwn(sync.data, "resolved")
        ? stringList(sync.data["resolved"])
        : []
    ).filter((file) => !generated.has(file));

    const repairRows = fold.records.filter(
      (row) => row.seq > sync.seq && row.seq < end && isSyncRepair(row)
    );

    const latestOwed = Math.max(
      paths.length > 0 ? sync.seq : 0,
      ...repairRows.map((row) => row.seq)
    );

    const reviewed = fold.records.some(
      (row) =>
        row.seq > latestOwed &&
        row.kind === "note" &&
        SYNC_REVIEW_NOTE.exec(row.key)?.groups?.["merge"] === merge
    );

    if (latestOwed > 0 && !reviewed) {
      return {
        merge,
        paths,
        repairs: repairRows.map((row) => textValue(row.data["commit"])),
      };
    }
  }

  // oxlint-disable-next-line unicorn/no-useless-undefined -- explicit undefined keeps consistent-return satisfied across the early-exit and valued branches.
  return undefined;
};

/** The latest `sync-started` record that no later `synced` record of the same `to` and `head` ended. */
export const pendingSync = (fold: Fold) => {
  const started = fold.records.findLast(
    (row) => row.seq > openedSeq(fold) && integratePhase(row, "sync-started")
  );

  const ended = fold.records.some(
    (row) =>
      started !== undefined &&
      row.seq > started.seq &&
      integratePhase(row, "synced") &&
      row.data["to"] === started.data["to"] &&
      row.data["head"] === started.data["head"]
  );

  return ended ? undefined : started;
};

export const integrationEnded = (fold: Fold, task: string, after: number) =>
  fold.records.some(
    (row) =>
      row.kind === "integrate" &&
      row.seq > after &&
      row.data["task"] === task &&
      (row.data["phase"] === "done" || row.data["phase"] === "abandoned")
  );

export const pendingIntegration = (fold: Fold) =>
  fold.records.findLast(
    (row) =>
      row.kind === "integrate" &&
      row.data["phase"] === "started" &&
      !integrationEnded(fold, textValue(row.data["task"]), row.seq)
  );

// A record without a target reads as integration, so earlier sessions behave as before.
export const isIntegrationTarget = (row: LedgerRecord) =>
  row.data["target"] !== "other";

// A ruling on `verification:<cycle>:V<n>` spares integration proof only when every record of that cycle targets another tree; an unparsable subject, a cycle without records or mixed targets invalidates.
const concernsOtherTargetOnly = (
  ruling: LedgerRecord,
  verifications: LedgerRecord[]
) => {
  const cycle = VERIFICATION_SUBJECT.exec(textValue(ruling.data["subject"]))
    ?.groups?.["cycle"];

  const ofCycle = verifications.filter(
    (row) => cycle !== undefined && row.data["cycle"] === Number(cycle)
  );

  return ofCycle.length > 0 && !ofCycle.some((row) => isIntegrationTarget(row));
};

export const currentRuntimeVerification = (fold: Fold, openingSeq: number) => {
  const verifications = fold.records.filter(
    (row) =>
      row.seq > openingSeq &&
      row.kind === "integrate" &&
      row.data["phase"] === "verification"
  );

  const integration = verifications.filter((row) => isIntegrationTarget(row));

  // A no-op record verified nothing, so it never replaces an earlier record's proof or open issues.
  const proof =
    integration.findLast((row) => row.data["outcome"] !== "no-op") ??
    integration.at(-1);

  const open: unknown = proof?.data["open"];

  if (!proof || !Array.isArray(open) || open.length) {
    // oxlint-disable-next-line unicorn/no-useless-undefined -- explicit undefined keeps consistent-return satisfied across the early-exit and valued branches.
    return undefined;
  }

  const invalidated = fold.records.some(
    (row) =>
      row.seq > proof.seq &&
      row.kind === "ruling" &&
      textValue(row.data["subject"]).startsWith("verification:") &&
      row.data["ruling"] === "accepted" &&
      !concernsOtherTargetOnly(row, verifications)
  );

  // A re-check after the proof asks for a newer proof until `isRecheckClosed` holds.
  const rechecking = fold.records.some(
    (row) =>
      row.seq > Math.max(proof.seq, openingSeq) &&
      integratePhase(row, "verification-recheck") &&
      !isRecheckClosed(fold, openingSeq, row)
  );

  return invalidated || rechecking ? undefined : proof;
};

// SECTION: Late fixes
export interface LateFix {
  commit: string;
  reason: string;
  seq: number;
  state: "re-checked" | "unaffected" | "unaddressed";
  cycle?: number;
  rationale?: string;
}

export interface LateFixes {
  fixes: LateFix[];
  warnings: { integration: string[]; other: string[] };
}

const isVerification = (row: LedgerRecord) =>
  row.kind === "integrate" && row.data["phase"] === "verification";

const emptyOpen = (row: LedgerRecord) => {
  const { open } = row.data;

  return Array.isArray(open) && open.length === 0;
};

const coversOf = (row: LedgerRecord) => {
  const { covers } = row.data;

  return Array.isArray(covers)
    ? covers.filter((entry) => typeof entry === "string")
    : [];
};

const LATE_FIX_PREFIX = "late-fix:";

/** Fix commits after the first proof of the integration, each with its state; the proof gate never reads them. */
export const lateFixes = (fold: Fold): LateFixes => {
  const warnings = new Set<string>();
  const otherWarnings: string[] = [];

  const latestOther = fold.records.findLast(
    (row) => isVerification(row) && !isIntegrationTarget(row)
  );

  if (latestOther && coversOf(latestOther).length > 0) {
    otherWarnings.push(
      `covers in cycle ${Number(latestOther.data["cycle"])} re-checks nothing (record of another tree)`
    );
  }

  const opening = integrationRecord(fold);

  if (!opening) {
    return { fixes: [], warnings: { integration: [], other: otherWarnings } };
  }

  const rows = fold.records.filter((row) => row.seq > opening.seq);

  const verifications = rows.filter(
    (row) => isVerification(row) && isIntegrationTarget(row)
  );

  // The window opens like the proof gate reads: a no-op record counts only when no other record has an empty open list.
  const proofs = verifications.filter((row) => emptyOpen(row));

  const start =
    proofs.find((row) => row.data["outcome"] !== "no-op") ?? proofs.at(0);

  // A zero-count cleanup rewrite is no fix: its checkpoint note follows it with no verification between.
  const isRewrite = (fix: LedgerRecord) => {
    const key = `test-cleanup:zero:${opening.seq}:${textValue(fix.data["commit"])}`;
    const note = rows.find((row) => row.seq > fix.seq && row.key === key);

    return (
      note !== undefined &&
      !verifications.some((row) => row.seq > fix.seq && row.seq < note.seq)
    );
  };

  const fixes = rows
    .filter(
      (row) =>
        start !== undefined &&
        row.seq > start.seq &&
        row.kind === "integrate" &&
        row.data["phase"] === "fix" &&
        !isRewrite(row)
    )
    .map((fix): LateFix => {
      const commit = textValue(fix.data["commit"]);

      const known = {
        commit,
        reason: textValue(fix.data["reason"]),
        seq: fix.seq,
      };

      const recheck = verifications.find(
        (row) =>
          row.seq > fix.seq &&
          row.data["outcome"] !== "no-op" &&
          coversOf(row).includes(commit)
      );

      if (recheck) {
        return {
          ...known,
          state: "re-checked",
          cycle: Number(recheck.data["cycle"]),
        };
      }

      const unaffected = rows.findLast(
        (row) =>
          row.seq > fix.seq &&
          row.kind === "ruling" &&
          row.data["subject"] === `${LATE_FIX_PREFIX}${commit}` &&
          row.data["ruling"] === "unaffected"
      );

      return unaffected
        ? {
            ...known,
            state: "unaffected",
            rationale: textValue(unaffected.data["rationale"]),
          }
        : { ...known, state: "unaddressed" };
    });

  const isLate = (commit: string, before: number) =>
    fixes.some((fix) => fix.commit === commit && fix.seq < before);

  for (const row of verifications) {
    const cycle = Number(row.data["cycle"]);

    if (row.data["outcome"] === "no-op") {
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

  for (const row of rows) {
    const subject = row.kind === "ruling" ? textValue(row.data["subject"]) : "";

    if (!subject.startsWith(LATE_FIX_PREFIX)) {
      continue;
    }

    if (!isLate(subject.slice(LATE_FIX_PREFIX.length), row.seq)) {
      warnings.add(`late-fix subject ${subject} matches no late fix`);
    }

    if (row.data["ruling"] !== "unaffected") {
      warnings.add(
        `late-fix ruling ${textValue(row.data["ruling"])} on ${subject} is not unaffected`
      );
    }
  }

  return {
    fixes,
    warnings: { integration: [...warnings], other: otherWarnings },
  };
};

// SECTION: Re-check closure
/** The record field that holds the commit a phase moved the integration head to. */
const HEAD_FIELDS = new Map([
  ["fix", "commit"],
  ["done", "commit"],
  ["helper-cleanup", "commit"],
  ["synced", "merge"],
  ["test-cleanup", "to"],
]);

/** The commit that the records after the re-check advanced the head to, oldest first. */
const advancedHeads = (fold: Fold, recheck: LedgerRecord) =>
  fold.records.flatMap((row) => {
    const field =
      row.seq > recheck.seq && row.kind === "integrate"
        ? HEAD_FIELDS.get(textValue(row.data["phase"]))
        : undefined;

    return field === undefined ? [] : [textValue(row.data[field])];
  });

/** The commit that a closing verification must name: the latest head that a record after the re-check advanced, else the re-check head. */
export const expectedHead = (fold: Fold, recheck: LedgerRecord): string =>
  advancedHeads(fold, recheck).at(-1) ?? textValue(recheck.data["head"]);

const prefixFold = (fold: Fold, seq: number): Fold => ({
  ...fold,
  records: fold.records.filter((row) => row.seq <= seq),
});

/** A re-check is closed by a later integration verification at the expected head that proves with empty `open` and covers every fix still unaddressed before it, among those owed at the re-check or made after it, or by unaffected rulings after it for every fix that was unaddressed at the re-check when no record advanced the head since. An empty set of unaddressed fixes closes nothing through rulings. */
export const isRecheckClosed = (
  fold: Fold,
  openingSeq: number,
  recheck: LedgerRecord
): boolean => {
  const head = expectedHead(fold, recheck);

  const owed = new Set(
    lateFixes(prefixFold(fold, recheck.seq))
      .fixes.filter((fix) => fix.state === "unaddressed")
      .map((fix) => fix.commit)
  );

  const closing = fold.records.find(
    (row) =>
      row.seq > Math.max(recheck.seq, openingSeq) &&
      isVerification(row) &&
      isIntegrationTarget(row) &&
      row.data["outcome"] !== "no-op" &&
      emptyOpen(row) &&
      row.data["head"] === head &&
      lateFixes(prefixFold(fold, row.seq - 1))
        .fixes.filter((fix) => fix.state === "unaddressed")
        .every((fix) => coversOf(row).includes(fix.commit))
  );

  if (closing) {
    return true;
  }

  return (
    owed.size > 0 &&
    head === textValue(recheck.data["head"]) &&
    [...owed].every((commit) =>
      fold.records.some(
        (row) =>
          row.seq > recheck.seq &&
          row.kind === "ruling" &&
          row.data["subject"] === `${LATE_FIX_PREFIX}${commit}` &&
          row.data["ruling"] === "unaffected"
      )
    )
  );
};

// SECTION: Verification cycles
export interface VerificationCycle {
  cycle: number;
  /** The latest verification record of the cycle, any target. */
  record?: LedgerRecord;
  /** The cycle's latest `verification-recheck` record before `record` (the step 9 launch boundary). */
  boundary?: LedgerRecord;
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
  start?: LedgerRecord;
}

const phaseRows = (fold: Fold, phase: string) =>
  fold.records.filter(
    (row) => row.kind === "integrate" && row.data["phase"] === phase
  );

const listLength = (value: unknown) =>
  Array.isArray(value) ? value.length : 0;

/** One entry per cycle with a verification or brief record; a span runs from the cycle's first brief after its launch boundary to its latest verification record. */
export const verificationCycles = (fold: Fold): VerificationCycle[] => {
  const verifications = phaseRows(fold, "verification");
  const briefRows = phaseRows(fold, "verification-brief");
  const rechecks = phaseRows(fold, "verification-recheck");
  const openingSeq = integrationRecord(fold)?.seq ?? 0;

  const cycles = [
    ...new Set(
      [...verifications, ...briefRows].map((row) => Number(row.data["cycle"]))
    ),
  ].toSorted((a, b) => a - b);

  return cycles.map((cycle): VerificationCycle => {
    const ofCycle = (rows: LedgerRecord[]) =>
      rows.filter((row) => Number(row.data["cycle"]) === cycle);

    const cycleBriefs = ofCycle(briefRows);
    const record = ofCycle(verifications).at(-1);

    const briefs = cycleBriefs.reduce(
      (sum, row) => sum + listLength(row.data["briefs"]),
      0
    );

    if (!record) {
      return { cycle, briefs, span: "pending", verifiers: 0 };
    }

    const boundary = ofCycle(rechecks).findLast((row) => row.seq < record.seq);

    // An unclosed re-check after the latest record is itself the launch boundary: the run after it has no brief yet.
    const reopens = ofCycle(rechecks).some(
      (row) => row.seq > record.seq && !isRecheckClosed(fold, openingSeq, row)
    );

    const start = reopens
      ? undefined
      : cycleBriefs.find(
          (row) => row.seq < record.seq && row.seq > (boundary?.seq ?? 0)
        );

    const verifiers = listLength(record.data["claims"]);
    const ms = start && Date.parse(record.at) - Date.parse(start.at);

    let span: VerificationCycle["span"] = "no verifier launched";

    if (reopens || cycleBriefs.some((row) => row.seq > record.seq)) {
      span = "pending";
    } else if (record.data["outcome"] !== "no-op") {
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
