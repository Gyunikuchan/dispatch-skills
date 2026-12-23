import {
  LATE_FIX_SUBJECT,
  lateFixSubject,
  VERIFICATION_SUBJECT,
} from "./domain/ids.ts";
import { commitPaths } from "./git.ts";
import type { GitDeps } from "./git.ts";
import {
  integrationRecord,
  openingRows,
  openingSeq,
} from "./integration-state.ts";
import type { IntegrateRow } from "./integration-state.ts";
import { requiredLateFixPaths } from "./late-fix-paths.ts";
import type { LateFixScope } from "./late-fix-paths.ts";
import { recordedHead, rowsOf } from "./records.ts";
import type { Fold } from "./records.ts";

export type VerificationRow = IntegrateRow<"verification">;

/** The tree that a verification record tested: the integration checkout, or any other tree. */
export type VerificationTarget = "integration" | "other";

// `target` is optional on append; an absent target means the integration checkout.
const isIntegrationTarget = (row: VerificationRow) =>
  row.data.target !== "other";

/** The verification records of one target, oldest first; an integration record counts only after the opening. */
export const verificationRows = (fold: Fold, target: VerificationTarget) =>
  target === "integration"
    ? openingRows(fold, "verification").filter((row) =>
        isIntegrationTarget(row)
      )
    : rowsOf(fold, "integrate", "verification").filter(
        (row) => !isIntegrationTarget(row)
      );

/** The record that holds the proof of `rows`: the latest one, but a no-op record verified nothing, so it never replaces an earlier record. */
export const proofOf = (rows: readonly VerificationRow[]) =>
  rows.findLast((row) => row.data.outcome !== "no-op") ?? rows.at(-1);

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

/** The proof of the integration while nothing invalidates it: no open issue, no accepted issue ruling and no open re-check. */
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

  // A re-check after the proof asks for a newer proof.
  const rechecking = openRechecks(fold).some((row) => row.seq > proof.seq);

  return invalidated || rechecking ? undefined : proof;
};

/** A verifier is out: a verifier brief follows both the opening and the latest integration-target verification record. */
export const verifierOut = (fold: Fold) => {
  const recorded = verificationRows(fold, "integration").at(-1)?.seq ?? 0;

  return openingRows(fold, "verification-brief").some(
    (row) => row.seq > recorded
  );
};

/** The seq of the record that advanced the head to the commit that `proof` names as tested; the opening when no record between them holds that commit. */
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

const lateFixWarnings = (fold: Fold) => {
  const { integration, other } = lateFixes(fold).warnings;

  return [...integration, ...other];
};

/** Late-fix warnings that the record with this seq adds: those of the fold that the fold without it lacks. */
export const addedLateFixWarnings = (after: Fold, seq: number) => {
  const known = new Set(
    lateFixWarnings({
      ...after,
      records: after.records.filter((row) => row.seq !== seq),
    })
  );

  return lateFixWarnings(after).filter((warning) => !known.has(warning));
};

/** The late fixes that no re-check and no ruling has addressed. */
export const unaddressedFixes = (fold: Fold) =>
  lateFixes(fold).fixes.filter((fix) => fix.state === "unaddressed");

/** The unaddressed late-fix commits whose changed paths include a required path, each with those paths. */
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
const isRecheckClosed = (
  fold: Fold,
  recheck: IntegrateRow<"verification-recheck">
): boolean => {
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

/** The re-checks of the opening that no verification or ruling has closed. */
export const openRechecks = (fold: Fold) =>
  openingRows(fold, "verification-recheck").filter(
    (row) => !isRecheckClosed(fold, row)
  );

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
      ...(boundary && { boundary }),
      briefs,
      span,
      verifiers,
      ...(start && { start }),
    };
  });
};
