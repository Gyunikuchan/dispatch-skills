import {
  LATE_FIX_SUBJECT,
  lateFixSubject,
  VERIFICATION_SUBJECT,
} from "./domain/ids.ts";
import { commitPaths } from "./git.ts";
import type { GitDeps } from "./git.ts";
import {
  integrationRecord,
  openingFixes,
  openingRows,
  openingSeq,
} from "./integration-state.ts";
import type { IntegrateRow } from "./integration-state.ts";
import { requiredLateFixPaths } from "./late-fix-paths.ts";
import type { LateFixScope } from "./late-fix-paths.ts";
import { recordedHead, rowsOf } from "./records.ts";
import type { Fold } from "./records.ts";

export type VerificationRow = IntegrateRow<"verification">;

export type VerificationTarget = "integration" | "other";

// `target` is optional on append; an absent target means the integration checkout.
const isIntegrationTarget = (row: VerificationRow) =>
  row.data.target !== "other";

export const verificationRows = (fold: Fold, target: VerificationTarget) =>
  target === "integration"
    ? openingRows(fold, "verification").filter((row) =>
        isIntegrationTarget(row)
      )
    : rowsOf(fold, "integrate", "verification").filter(
        (row) => !isIntegrationTarget(row)
      );

/** A no-op record verified nothing, so it never replaces an earlier record. */
export const proofOf = (rows: readonly VerificationRow[]) =>
  rows.findLast((row) => row.data.outcome !== "no-op") ?? rows.at(-1);

/** NaN for any other subject. */
const subjectCycle = (subject: string) =>
  Number(VERIFICATION_SUBJECT.parse(subject)?.["cycle"]);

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

// A cycle without records or with mixed targets concerns the integration.
const concernsOtherTargetOnly = (
  cycle: number,
  verifications: readonly VerificationRow[]
) => {
  const ofCycle = verifications.filter((row) => row.data.cycle === cycle);

  return ofCycle.length > 0 && !ofCycle.some((row) => isIntegrationTarget(row));
};

export const currentRuntimeVerification = (fold: Fold) => {
  const proof = proofOf(verificationRows(fold, "integration"));

  if (!proof || proof.data.open.length > 0) {
    // oxlint-disable-next-line unicorn/no-useless-undefined -- explicit undefined keeps consistent-return satisfied across the early-exit and valued branches.
    return undefined;
  }

  const verifications = openingRows(fold, "verification");

  const invalidated = rowsOf(fold, "ruling").some(
    (row) =>
      row.seq > proof.seq &&
      VERIFICATION_SUBJECT.has(row.data.subject) &&
      row.data.ruling === "accepted" &&
      !concernsOtherTargetOnly(subjectCycle(row.data.subject), verifications)
  );

  const rechecking = openRechecks(fold).some((row) => row.seq > proof.seq);

  return invalidated || rechecking ? undefined : proof;
};

export const verifierOut = (fold: Fold) => {
  const recorded = verificationRows(fold, "integration").at(-1)?.seq ?? 0;

  return openingRows(fold, "verification-brief").some(
    (row) => row.seq > recorded
  );
};

export const testedHeadSeq = (fold: Fold, proof: VerificationRow) => {
  const opening = openingSeq(fold);

  return (
    rowsOf(fold, "integrate").find(
      (row) =>
        row.seq > opening &&
        row.seq < proof.seq &&
        recordedHead(row) === proof.data.head
    )?.seq ?? opening
  );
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

interface LateFixes {
  fixes: LateFix[];
  warnings: { integration: string[]; other: string[] };
}

const coversOf = (row: VerificationRow) => row.data.covers ?? [];

const unaffectedRuling = (fold: Fold, commit: string, seq: number) =>
  rowsOf(fold, "ruling").findLast(
    (row) =>
      row.seq > seq &&
      row.data.subject === lateFixSubject(commit) &&
      row.data.ruling === "unaffected"
  );

/** Fix commits and included commits after the head that the first proof of the integration tested. */
export const lateFixes = (fold: Fold): LateFixes => {
  const warnings = new Set<string>();
  const otherWarnings: string[] = [];

  const latestOther = verificationRows(fold, "other").at(-1);

  if (latestOther && coversOf(latestOther).length > 0) {
    otherWarnings.push(
      `covers in cycle ${latestOther.data.cycle} re-checks nothing (record of another tree)`
    );
  }

  const opening = integrationRecord(fold);

  if (!opening) {
    return { fixes: [], warnings: { integration: [], other: otherWarnings } };
  }

  const verifications = verificationRows(fold, "integration");

  // The window opens like the proof gate reads: a no-op record counts only when no other record has an empty open list.
  const proofs = verifications.filter((row) => row.data.open.length === 0);

  const proof =
    proofs.find((row) => row.data.outcome !== "no-op") ?? proofs.at(0);

  const start = proof && testedHeadSeq(fold, proof);

  const fixes = openingFixes(fold)
    .filter((fix) => start !== undefined && fix.seq > start)
    .map((fix): LateFix => {
      const { commit, reason } = fix;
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

const lateFixWarnings = (fold: Fold) => {
  const { integration, other } = lateFixes(fold).warnings;

  return [...integration, ...other];
};

export const addedLateFixWarnings = (after: Fold, seq: number) => {
  const known = new Set(
    lateFixWarnings({
      ...after,
      records: after.records.filter((row) => row.seq !== seq),
    })
  );

  return lateFixWarnings(after).filter((warning) => !known.has(warning));
};

export const unaddressedFixes = (fold: Fold) =>
  lateFixes(fold).fixes.filter((fix) => fix.state === "unaddressed");

export const unaddressedRequiredFixes = async (
  deps: GitDeps,
  cwd: string,
  fold: Fold,
  scope: LateFixScope
) => {
  const required = await Promise.all(
    unaddressedFixes(fold).map(async ({ commit }) => ({
      commit,
      paths: requiredLateFixPaths(await commitPaths(deps, cwd, commit), scope),
    }))
  );

  return required.filter(({ paths }) => paths.length > 0);
};

// SECTION: Re-check closure

const expectedHead = (
  fold: Fold,
  recheck: IntegrateRow<"verification-recheck">
) =>
  rowsOf(fold, "integrate")
    .filter((row) => row.seq > recheck.seq)
    .map((row) => recordedHead(row))
    .findLast((head) => head !== undefined) ?? recheck.data.head;

export const prefixFold = (fold: Fold, seq: number): Fold => ({
  ...fold,
  records: fold.records.filter((row) => row.seq <= seq),
});

/** The records that judge a re-check: a reopening moves the expected head, so only the records before the first one after it count. */
const recheckFold = (
  fold: Fold,
  recheck: IntegrateRow<"verification-recheck">
) => {
  const reopened = openingRows(fold, "reopened").find(
    (row) => row.seq > recheck.seq
  );

  return reopened ? prefixFold(fold, reopened.seq - 1) : fold;
};

/** A fix after the closing verification never reopens the re-check, and rulings close nothing when no fix was unaddressed at the re-check. */
const isRecheckClosed = (
  whole: Fold,
  recheck: IntegrateRow<"verification-recheck">
): boolean => {
  const fold = recheckFold(whole, recheck);

  const owed = new Set(
    unaddressedFixes(prefixFold(fold, recheck.seq)).map((fix) => fix.commit)
  );

  const closing = verificationRows(fold, "integration").find(
    (row) =>
      row.seq > recheck.seq &&
      row.data.outcome !== "no-op" &&
      row.data.open.length === 0 &&
      row.data.head === expectedHead(prefixFold(fold, row.seq), recheck) &&
      unaddressedFixes(prefixFold(fold, row.seq - 1)).every((fix) =>
        coversOf(row).includes(fix.commit)
      )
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

export const openRechecks = (fold: Fold) =>
  openingRows(fold, "verification-recheck").filter(
    (row) => !isRecheckClosed(fold, row)
  );

// SECTION: Verification cycles
export interface VerificationCycle {
  cycle: number;
  /** The latest verification record of the cycle, any target. */
  record?: VerificationRow;
  briefs: number;
  /** `pending` without `record`: a brief cycle with no verification record; with `record`: a verifier runs after the latest record, or an unclosed `verification-recheck` of the cycle follows the latest record (a re-check holds the cycle open). */
  span:
    | { ms: number }
    | "no verifier launched"
    | "start not recorded"
    | "pending";
  verifiers: number;
  start?: IntegrateRow<"verification-brief">;
}

export const verificationCycles = (fold: Fold): VerificationCycle[] => {
  const verifications = rowsOf(fold, "integrate", "verification");
  const briefRows = rowsOf(fold, "integrate", "verification-brief");
  const rechecks = rowsOf(fold, "integrate", "verification-recheck");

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
      (row) => row.seq > record.seq && !isRecheckClosed(fold, row)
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
      briefs,
      span,
      verifiers,
      ...(start && { start }),
    };
  });
};
