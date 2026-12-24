// The verification proof that the report renders and the warnings that status shows with it, from ledger records only.

import { storedTable } from "./claim-table.ts";
import type { ClaimRow, LimitEntry } from "./claim-table.ts";
import { CONCERN_SUBJECT, concernSubject } from "./domain/ids.ts";
import { isRuling, RULINGS } from "./domain/severity.ts";
import { openingRows } from "./integration-state.ts";
import { textValue } from "./narrow.ts";
import { rowsOf } from "./records.ts";
import type { Fold } from "./records.ts";
import {
  lateFixes,
  openRechecks,
  proofOf,
  verificationCycles,
  verificationRows,
} from "./verification-state.ts";
import type {
  LateFix,
  VerificationCycle,
  VerificationRow,
  VerificationTarget,
} from "./verification-state.ts";

// SECTION: Proof view shape

interface ProofConcern {
  id: string;
  cycle: number;
  questions: string;
  evidence: string;
  alternative: string;
  disposition?: { ruling: string; rationale: string };
}

export interface ProofView {
  outcome: string;
  cycle: number;
  head: string;
  reason: string;
  dirty?: boolean;
  spec?: { path: string; hash?: string };
  report?: string;
  /** The other cycle and lane reports of the selected records. */
  reports: string[];
  rechecks: { cycle: number; head: string; reason: string }[];
  artifacts: string[];
  rows: ClaimRow[];
  limits: LimitEntry[];
  concerns: ProofConcern[];
  warnings: string[];
  cycles: {
    cycle: number;
    span: VerificationCycle["span"];
    verifiers: number;
    briefs: number;
  }[];
  laterNoOps: { cycle: number; reason: string }[];
  fixes: {
    commit: string;
    reason: string;
    state: LateFix["state"];
    cycle?: number;
    rationale?: string;
  }[];
}

// SECTION: Warnings
const storedConcerns = (list: readonly VerificationRow[]) =>
  list.flatMap((record) => storedTable(record.data).concerns);

export const storedConcernSubjects = (fold: Fold) =>
  new Set(
    storedConcerns(rowsOf(fold, "integrate", "verification")).map(
      concernSubject
    )
  );

const RULING_CHOICES = `${RULINGS.slice(0, -1).join(", ")} or ${RULINGS.at(-1)}`;

export const danglingConcernWarning = (
  stored: ReadonlySet<string>,
  subject: string
) =>
  CONCERN_SUBJECT.parse(subject) !== null && stored.has(subject)
    ? []
    : [`concern subject ${subject} matches no stored concern`];

/** An append refuses such a value, so only a stored row reaches this warning. */
const invalidConcernRulingWarning = (subject: string, ruling: string) =>
  isRuling(ruling)
    ? null
    : `concern ruling ${ruling} on ${subject} is not ${RULING_CHOICES}`;

export const noReqListWarning = (spec: string) =>
  `spec ${spec} has no readable REQ list; REQ gaps not computed`;

/** A no-op record holds no row. */
export const noOwnRowWarnings = (
  { cycle, outcome }: { cycle: number; outcome?: string },
  rows: readonly ClaimRow[]
) =>
  outcome === "no-op" || rows.some((row) => row.cycle === cycle)
    ? []
    : [`cycle ${cycle} holds no claim row of its own`];

const recordWarnings = (
  fold: Fold,
  records: readonly VerificationRow[],
  proof: VerificationRow
) => {
  const warnings: string[] = [];
  const { spec, specHash, gaps } = proof.data;

  if (spec === undefined) {
    warnings.push("no spec named; REQ gaps not computed");
  } else if (specHash === undefined) {
    warnings.push(`spec ${spec} cannot be read; REQ gaps not computed`);
  } else if (gaps !== undefined) {
    warnings.push(...gaps.map((gap) => `${gap} has no row (gap)`));
  } else if (proof.data.outcome !== "no-op") {
    warnings.push(noReqListWarning(spec));
  }

  for (const { data } of records) {
    warnings.push(...noOwnRowWarnings(data, storedTable(data).rows));
  }

  for (const concern of storedConcerns(records)) {
    if (concern.reported !== undefined) {
      warnings.push(
        `concern ${concern.cycle}:${concern.id} reported as ${concern.reported}`
      );
    }
  }

  const ofKind = new Set(storedConcerns(records).map(concernSubject));
  const ofAny = storedConcernSubjects(fold);

  for (const { data } of rowsOf(fold, "ruling")) {
    const { subject, ruling } = data;

    if (!CONCERN_SUBJECT.has(subject)) {
      continue;
    }

    const [unmatched] = danglingConcernWarning(ofAny, subject);
    const invalid = invalidConcernRulingWarning(subject, ruling);

    if (unmatched !== undefined) {
      warnings.push(unmatched);
    } else if (invalid !== null && ofKind.has(subject)) {
      warnings.push(invalid);
    }
  }

  return warnings;
};

const pendingBriefWarnings = (fold: Fold, target: VerificationTarget) => {
  const opened = new Set(
    openingRows(fold, "verification-brief").map((row) => row.seq)
  );

  return verificationCycles(fold)
    .filter((entry) => !entry.record)
    .filter((entry) => {
      const first = rowsOf(fold, "integrate", "verification-brief").find(
        (row) => row.data.cycle === entry.cycle
      );

      return (
        (first !== undefined && opened.has(first.seq)) ===
        (target === "integration")
      );
    })
    .map((entry) => `brief cycle ${entry.cycle} has no verification record`);
};

export const proofWarnings = (fold: Fold, target: VerificationTarget) => {
  const records = verificationRows(fold, target);
  const proof = proofOf(records);

  return [
    ...new Set([
      ...(proof ? recordWarnings(fold, records, proof) : []),
      ...pendingBriefWarnings(fold, target),
      ...lateFixes(fold).warnings[target],
    ]),
  ];
};

// SECTION: View

export const proofView = (
  fold: Fold,
  target: VerificationTarget
): ProofView | undefined => {
  const records = verificationRows(fold, target);
  const proof = proofOf(records);

  if (!proof) {
    return undefined;
  }

  const viewSeqs = new Set(records.map((record) => record.seq));

  const { spec, specHash, report, dirty, artifacts } = proof.data;

  const table = storedTable(proof.data);

  const reports = [
    ...new Set(
      records
        .filter((record) => record.data.outcome !== "no-op")
        .flatMap(({ data }) => [data.report, ...(data.reports ?? [])])
        .filter((entry) => entry !== undefined)
    ),
  ].filter((entry) => entry !== report);

  const rulings = rowsOf(fold, "ruling");

  return {
    outcome: textValue(proof.data.outcome),
    cycle: proof.data.cycle,
    head: proof.data.head,
    reason: proof.data.reason,
    ...(dirty === true && { dirty }),
    ...(spec !== undefined && {
      spec: {
        path: spec,
        ...(specHash !== undefined && { hash: specHash }),
      },
    }),
    ...(report !== undefined && { report }),
    reports,
    rechecks:
      target === "integration"
        ? openRechecks(fold).map(({ data }) => ({
            cycle: data.cycle,
            head: data.head,
            reason: data.reason,
          }))
        : [],
    artifacts: artifacts ?? [],
    rows: table.rows,
    limits: table.limits,
    concerns: table.concerns.map((concern) => {
      const ruling = rulings.findLast(
        (record) =>
          record.data.subject === concernSubject(concern) &&
          isRuling(record.data.ruling)
      );

      return {
        ...concern,
        ...(ruling && {
          disposition: {
            ruling: ruling.data.ruling,
            rationale: ruling.data.rationale,
          },
        }),
      };
    }),
    warnings: proofWarnings(fold, target),
    cycles: verificationCycles(fold)
      .filter((entry) => viewSeqs.has(entry.record?.seq ?? 0))
      .map(({ cycle, span, verifiers, briefs }) => ({
        cycle,
        span,
        verifiers,
        briefs,
      })),
    laterNoOps: records
      .filter((record) => record.seq > proof.seq)
      .map((record) => ({
        cycle: record.data.cycle,
        reason: record.data.reason,
      })),
    fixes:
      target === "integration"
        ? lateFixes(fold).fixes.map(
            ({ commit, reason, state, cycle, rationale }) => ({
              commit,
              reason,
              state,
              ...(cycle !== undefined && { cycle }),
              ...(rationale !== undefined && { rationale }),
            })
          )
        : [],
  };
};
