// Ledger-only gate views that status, delivery and the report share: the plan risk, the focus gate, the verification proof view and the completion note.

import { storedTable } from "./claim-table.ts";
import type { ClaimRow, LimitEntry } from "./claim-table.ts";
import { CONCERN_SUBJECT, concernSubject } from "./domain/ids.ts";
import { toPosixPath } from "./domain/relative-path.ts";
import { isRuling, RULINGS } from "./domain/severity.ts";
import type { ParsedPlan } from "./domain/types.ts";
import {
  isIntegrationTarget,
  isRecheckClosed,
  lateFixes,
  openingSeq,
  verificationCycles,
} from "./integration-state.ts";
import type { LateFix, VerificationCycle } from "./integration-state.ts";
import { stringList, strings, textValue } from "./narrow.ts";
import { ToolError } from "./output.ts";
import { isPhase, latest } from "./records.ts";
import type { Fold, LedgerRecord } from "./records.ts";
import { laneGroup, reportRel } from "./verifier-lanes.ts";

// SECTION: Proof view shape

interface ProofConcern {
  id: string;
  cycle: number;
  questions: string;
  evidence: string;
  alternative: string;
  disposition?: { ruling: string; rationale: string };
}

/** The selected verification record of one target kind, as ledger records give it; the renderer reads no file. */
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
  /** Re-checks that no verification or ruling has closed yet. */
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

/** `med` or `high` from the plan's `Risk` field; any other value reads as `low`. */
export const riskOf = (plan: ParsedPlan) => {
  const token = plan.box["Risk"]?.trim().split(/\s+/u, 1)[0];

  return token === "med" || token === "high" ? token : "low";
};

/** The `focus-required` refusal for a med- or high-risk plan whose latest `focus` record holds fewer than three bullets. */
export const focusRefusal = (fold: Fold, plan: ParsedPlan) => {
  const bullets: unknown = latest(fold, "focus")?.data["bullets"];

  return riskOf(plan) !== "low" &&
    (!Array.isArray(bullets) || bullets.length < 3)
    ? new ToolError(
        4,
        "focus-required",
        "At least three review focus bullets are required for med- or high-risk plans"
      )
    : undefined;
};

export type ProofKind = "integration" | "other";

/** The `verification-recheck` records of the opening that no verification or ruling has closed. */
export const openRechecks = (fold: Fold, opening: number) =>
  fold.records.filter(
    (record) =>
      record.seq > opening &&
      isPhase(record, "integrate", "verification-recheck") &&
      !isRecheckClosed(fold, opening, record)
  );

const storedConcerns = (list: readonly LedgerRecord[]) =>
  list.flatMap((record) => storedTable(record.data).concerns);

/** The `concern:` subjects of every concern stored in a verification record of the fold. */
export const storedConcernSubjects = (fold: Fold) =>
  new Set(
    storedConcerns(
      fold.records.filter((record) =>
        isPhase(record, "integrate", "verification")
      )
    ).map(concernSubject)
  );

const RULING_CHOICES = `${RULINGS.slice(0, -1).join(", ")} or ${RULINGS.at(-1)}`;

/** The warning for a `concern:` ruling whose subject is outside `stored`. */
export const danglingConcernWarning = (
  stored: ReadonlySet<string>,
  subject: string
) =>
  CONCERN_SUBJECT.parse(subject) !== null && stored.has(subject)
    ? []
    : [`concern subject ${subject} matches no stored concern`];

/** The warning for a stored `concern:` ruling whose value is outside `RULINGS`; an append refuses that value, so only a stored row reaches it. */
const invalidConcernRulingWarning = (subject: string, ruling: unknown) =>
  typeof ruling === "string" && !isRuling(ruling)
    ? `concern ruling ${ruling} on ${subject} is not ${RULING_CHOICES}`
    : null;

/** Spec, REQ gap, cycle-row, renumbered-concern and concern-ruling warnings, re-derived from stored fields. */
const proofWarnings = (
  fold: Fold,
  records: readonly LedgerRecord[],
  proof: LedgerRecord
) => {
  const warnings: string[] = [];
  const { spec, specHash, gaps } = proof.data;

  if (typeof spec !== "string") {
    warnings.push("no spec named; REQ gaps not computed");
  } else if (typeof specHash !== "string") {
    warnings.push(`spec ${spec} cannot be read; REQ gaps not computed`);
  } else if (Array.isArray(gaps)) {
    warnings.push(...stringList(gaps).map((gap) => `${gap} has no row (gap)`));
  } else if (proof.data["outcome"] !== "no-op") {
    warnings.push(
      `spec ${spec} has no readable REQ list; REQ gaps not computed`
    );
  }

  for (const record of records) {
    const cycle = Number(record.data["cycle"]);

    if (
      record.data["outcome"] !== "no-op" &&
      !storedTable(record.data).rows.some((row) => row.cycle === cycle)
    ) {
      warnings.push(`cycle ${cycle} holds no claim row of its own`);
    }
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

  for (const ruling of fold.records) {
    const subject = ruling.kind === "ruling" ? ruling.data["subject"] : "";

    if (!CONCERN_SUBJECT.has(subject)) {
      continue;
    }

    const [unmatched] = danglingConcernWarning(ofAny, subject);
    const invalid = invalidConcernRulingWarning(subject, ruling.data["ruling"]);

    if (unmatched !== undefined) {
      warnings.push(unmatched);
    } else if (invalid !== null && ofKind.has(subject)) {
      warnings.push(invalid);
    }
  }

  return [...new Set(warnings)];
};

/** Warns of each brief cycle with no verification record, in the kind of the integration opening it follows. */
export const pendingBriefWarnings = (
  fold: Fold,
  kind: ProofKind,
  opening: number
) => {
  // The `other` call sites pass no opening, so the opening comes from the fold.
  const start = kind === "integration" ? opening : openingSeq(fold);

  return verificationCycles(fold)
    .filter((entry) => !entry.record)
    .filter((entry) => {
      const first = fold.records.find(
        (row) =>
          isPhase(row, "integrate", "verification-brief") &&
          Number(row.data["cycle"]) === entry.cycle
      );

      return (
        (start > 0 && (first?.seq ?? 0) > start) === (kind === "integration")
      );
    })
    .map((entry) => `brief cycle ${entry.cycle} has no verification record`);
};

/** The report paths beside the lane claims files of a record, one per claims file. */
const laneReports = (record: LedgerRecord) =>
  strings(record.data, "claims").flatMap((file) => {
    const normal = toPosixPath(file);

    return laneGroup(normal) === "" ? [] : [reportRel(normal)];
  });

/** The proof of one target kind from ledger records only; the latest non-no-op record is the proof, as `currentRuntimeVerification` reads it. */
export const proofView = (
  fold: Fold,
  kind: ProofKind,
  opening: number
): ProofView | undefined => {
  const records = fold.records.filter(
    (record) =>
      isPhase(record, "integrate", "verification") &&
      (kind === "integration"
        ? record.seq > opening && isIntegrationTarget(record)
        : !isIntegrationTarget(record))
  );

  const proof =
    records.findLast((record) => record.data["outcome"] !== "no-op") ??
    records.at(-1);

  if (!proof) {
    return undefined;
  }

  const viewSeqs = new Set(records.map((record) => record.seq));

  const { spec, specHash, report, dirty, artifacts } = proof.data;
  const table = storedTable(proof.data);

  const late = lateFixes(fold);

  // Every cycle and lane report of the view, in record order, besides the one the proof names.
  const reports = [
    ...new Set(
      records.flatMap((record) =>
        record.data["outcome"] === "no-op"
          ? []
          : [
              ...(typeof record.data["report"] === "string"
                ? [record.data["report"]]
                : []),
              ...laneReports(record),
            ]
      )
    ),
  ].filter((entry) => entry !== report);

  const rulings = fold.records.filter((record) => record.kind === "ruling");

  return {
    outcome: textValue(proof.data["outcome"]),
    cycle: Number(proof.data["cycle"]),
    head: textValue(proof.data["head"]),
    reason: textValue(proof.data["reason"]),
    ...(dirty === true && { dirty }),
    ...(typeof spec === "string" && {
      spec: {
        path: spec,
        ...(typeof specHash === "string" && { hash: specHash }),
      },
    }),
    ...(typeof report === "string" && { report }),
    reports,
    rechecks:
      kind === "integration"
        ? openRechecks(fold, opening).map(({ data }) => ({
            cycle: Number(data["cycle"]),
            head: textValue(data["head"]),
            reason: textValue(data["reason"]),
          }))
        : [],
    artifacts: Array.isArray(artifacts) ? stringList(artifacts) : [],
    rows: table.rows,
    limits: table.limits,
    concerns: table.concerns.map((concern) => {
      const ruling = rulings.findLast(
        (record) =>
          record.data["subject"] === concernSubject(concern) &&
          isRuling(record.data["ruling"])
      );

      return {
        ...concern,
        ...(ruling && {
          disposition: {
            ruling: textValue(ruling.data["ruling"]),
            rationale: textValue(ruling.data["rationale"]),
          },
        }),
      };
    }),
    warnings: [
      ...new Set([
        ...proofWarnings(fold, records, proof),
        ...pendingBriefWarnings(fold, kind, opening),
        ...(kind === "integration"
          ? late.warnings.integration
          : late.warnings.other),
      ]),
    ],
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
        cycle: Number(record.data["cycle"]),
        reason: textValue(record.data["reason"]),
      })),
    fixes:
      kind === "integration"
        ? late.fixes.map(({ commit, reason, state, cycle, rationale }) => ({
            commit,
            reason,
            state,
            ...(cycle !== undefined && { cycle }),
            ...(rationale !== undefined && { rationale }),
          }))
        : [],
  };
};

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
