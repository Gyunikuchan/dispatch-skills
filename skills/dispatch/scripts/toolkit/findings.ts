import { rejectionState } from "./confirmations.ts";
import type { ConfirmationRound } from "./confirmations.ts";
import { findingUnits } from "./domain/finding-units.ts";
import { rejectionId } from "./domain/ids.ts";
import {
  collectFindings,
  identityKey,
  matchFinding,
  parseCodeLocus,
  parseReport,
  requestAliases,
  slotRequests,
} from "./domain/report.ts";
import {
  findingRulings,
  gatingSeverity,
  isOmittedRating,
  latestRuling,
} from "./domain/severity.ts";
import type {
  Finding,
  ReviewKind,
  RoundCause,
  StepBack,
} from "./domain/types.ts";
import type { SlotOutcome } from "./fanout.ts";
import { present } from "./narrow.ts";
import type { LedgerRecord, RecordInput } from "./records.ts";
import { headOf } from "./review-state.ts";
import type {
  FindingsValue,
  RejectionReply,
  RepositoryReport,
  Round,
  RoundFinding,
} from "./review-state.ts";

export type Finalized = FindingsValue & {
  escalations: RecordInput<"escalation">[];
};

const isDuplicate = ({ dupOf }: Finding) => dupOf !== undefined && dupOf !== "";

// SECTION: Replies

/** What the finished replies of a round say, before the review's earlier rounds and rulings apply. */
export const collectReplies = (
  kind: ReviewKind,
  round: Pick<Round, "round" | "requests">,
  replies: readonly SlotOutcome[]
) => {
  const confirmations: RejectionReply[] = [];
  const warnings: string[] = [];

  const drafts = replies.flatMap((reply) => {
    if (reply.state !== "done") {
      return [];
    }

    const requests = slotRequests(round.requests, reply.slot);

    const parsed = parseReport({
      kind,
      source: reply.slot,
      text: reply.text,
      expectedRequests: requestAliases(requests),
    });

    if (!parsed.ok) {
      throw new Error(`Saved report is invalid: ${parsed.failure.detail}`);
    }

    warnings.push(
      ...(parsed.warnings ?? []).map((warning) => `${reply.slot}: ${warning}`)
    );

    for (const confirmation of parsed.confirmations ?? []) {
      const request = present(
        requests.find(
          (candidate) => candidate.requestId === confirmation.requestId
        ),
        "rejection request"
      );

      confirmations.push({
        ...request,
        sourceSlot: reply.slot,
        responder: reply.responder,
        decision: confirmation.decision,
        replyRationale: confirmation.rationale,
      });
    }

    return parsed.findings;
  });

  const collected = collectFindings(round.round, drafts);

  // A merged group is omitted only when every report of it is, so a kept duplicate keeps its primary.
  const keptGroups = new Set(
    collected
      .filter(
        ({ impact, trigger, category }) =>
          !isOmittedRating(impact, trigger, category)
      )
      .map((finding) => (isDuplicate(finding) ? finding.dupOf : finding.id))
  );

  const primaries = collected.filter((finding) => !isDuplicate(finding));

  return {
    findings: primaries.filter(({ id }) => keptGroups.has(id)),
    omitted: primaries.filter(({ id }) => !keptGroups.has(id)),
    confirmations,
    warnings,
  };
};

// SECTION: Round cause

// Each finding counts once, so the counts partition the saved findings and the primary follows ROUND_CAUSES order.
export type RoundCauseScope = "standard" | "confirmation" | "coverage";

export const roundCause = (input: {
  scope: RoundCauseScope;
  findings: readonly RoundFinding[];
  omitted?: readonly RoundFinding[];
  replies: readonly SlotOutcome[];
}): RoundCause => {
  const counts = {
    fixInduced: 0,
    recurring: 0,
    unknownOrigin: 0,
    new: 0,
    failed: input.replies.filter((reply) => reply.state === "failed").length,
  };

  for (const finding of input.findings) {
    if (finding.origin === "fix-induced") {
      counts.fixInduced += 1;
    } else if (finding.recurrence || finding.unresolved) {
      counts.recurring += 1;
    } else if (finding.origin === undefined || finding.origin === "unknown") {
      counts.unknownOrigin += 1;
    } else {
      counts.new += 1;
    }
  }

  const unanswered =
    !input.replies.some((reply) => reply.state === "done") ||
    input.findings.length + (input.omitted?.length ?? 0) === 0;

  const primary = (): RoundCause["primary"] => {
    if (counts.failed > 0 && unanswered) {
      return "failed";
    }

    if (input.scope !== "standard") {
      return input.scope;
    }

    if (counts.fixInduced > 0) {
      return "fix-induced";
    }

    if (counts.recurring > 0) {
      return "recurring";
    }

    if (counts.new > 0) {
      return "new";
    }

    return counts.unknownOrigin > 0 ? "unknown-origin" : "clean";
  };

  return { primary: primary(), counts };
};

const causeScope = ({ confirmationOnly, coverage }: Round): RoundCauseScope => {
  if (confirmationOnly === true) {
    return "confirmation";
  }

  return coverage ? "coverage" : "standard";
};

// SECTION: Step-back marker

export const stepBackMark = (input: {
  round: number;
  units: readonly {
    unit: string;
    hotStreak: number;
    mustRecurrence?: boolean;
  }[];
  cause: { counts: { fixInduced: number } } | undefined;
  total: number;
}): StepBack | undefined => {
  if (input.round < 2) {
    return undefined;
  }

  const units = input.units
    .filter((entry) => entry.hotStreak >= 2 || entry.mustRecurrence === true)
    .map((entry) => entry.unit);

  const count = input.cause?.counts.fixInduced ?? 0;

  const fixInduced: StepBack["fixInduced"] =
    count >= 2 && count * 2 > input.total ? [count, input.total] : undefined;

  return units.length > 0 || fixInduced
    ? { units, ...(fixInduced && { fixInduced }) }
    : undefined;
};

// SECTION: Finalization

interface RoundHistory {
  review: string;
  round: Round;
  /** The finished rounds before this one, oldest first. */
  earlier: readonly ConfirmationRound[];
  rulings: readonly LedgerRecord<"ruling">[];
}

/** An escalation for each MUST rejection that this round leaves without an answer, or disputed again, twice in a row. */
const rejectionEscalations = (
  { review, round, earlier, rulings }: RoundHistory,
  confirmations: RejectionReply[],
  escalations: readonly LedgerRecord<"escalation">[]
) =>
  rejectionState(
    [
      ...earlier,
      { review, metadata: round, findings: { findings: [], confirmations } },
    ],
    rulings,
    escalations
  ).flatMap(
    ({
      state,
      request: { finding },
      noResponses,
      disagreements,
    }): RecordInput<"escalation">[] => {
      const disputed =
        disagreements >= 2 &&
        confirmations.some(
          (reply) => reply.finding === finding && reply.decision === "disagree"
        );

      if (state === "confirmed" || !(noResponses >= 2 || disputed)) {
        return [];
      }

      const id = rejectionId(review, finding);

      return [
        {
          kind: "escalation",
          by: "tool",
          key: `${id}:R${round.round}:g${round.generation}`,
          data: {
            id,
            state: "open",
            summary:
              noResponses >= 2
                ? `An assigned source did not reply to MUST rejection ${finding} in two consecutive past-cap rounds`
                : `Reviewer disputed MUST rejection ${finding} ${disagreements} consecutive times`,
          },
        },
      ];
    }
  );

/** What moved under an integration review since each earlier round. */
export interface IntegrationMoves {
  /** The paths changed since each earlier round, by round number. */
  changedSince: Readonly<Record<number, readonly string[]>>;
  /** The paths that each task of the plan owns. */
  owned: readonly (readonly string[])[];
}

/** The finding with its link to the latest earlier report of the same defect: `recurrence` when an accepted fix moved the target since, else `unresolved`. */
const linkEarlier = (
  finding: RoundFinding,
  { review, round, earlier, rulings }: RoundHistory,
  moves: IntegrationMoves | undefined
): RoundFinding => {
  const previous = earlier
    .toReversed()
    .flatMap(({ metadata, findings }) =>
      findings.findings.map((value) => ({ metadata, id: value.id, value }))
    )
    .find(({ value }) =>
      matchFinding(identityKey(value), identityKey(finding))
    );

  if (!previous) {
    return finding;
  }

  const { id, metadata } = previous;

  const moved = () => {
    if (moves) {
      const file = parseCodeLocus(finding.locus)?.file ?? finding.locus;
      const owned = moves.owned.find((paths) => paths.includes(file)) ?? [file];

      return (moves.changedSince[metadata.round] ?? []).some((candidate) =>
        owned.includes(candidate)
      );
    }

    return typeof round.target === "string"
      ? round.target !== metadata.target
      : round.target.head !== headOf(metadata.target);
  };

  const accepted =
    latestRuling(rulings, review, id, round.startSeq)?.data.ruling ===
    "accepted";

  return {
    ...finding,
    ...(accepted && moved()
      ? { recurrence: { of: id } }
      : { unresolved: { of: id } }),
  };
};

/** The complete saved value of a round. `inputs` holds one entry per round of the review up to this one, with the governed text that a document round reviewed. */
export const finalizeRound = (
  input: RoundHistory & {
    kind: ReviewKind;
    artifact: string;
    replies: readonly SlotOutcome[];
    reported: Omit<ReturnType<typeof collectReplies>, "findings"> & {
      findings: readonly RoundFinding[];
    };
    escalations: readonly LedgerRecord<"escalation">[];
    /** Set for an integration review, whose head also moves for changes unrelated to a finding. */
    moves: IntegrationMoves | undefined;
    inputs: readonly { startSeq: number; text?: string }[];
    report: RepositoryReport;
    wrapUps: NonNullable<FindingsValue["wrapUps"]>;
  }
): Finalized => {
  const { review, round, kind, earlier, rulings, replies, reported } = input;
  const { omitted, confirmations, warnings } = reported;
  const n = round.round;

  const findings = reported.findings.map((finding) =>
    linkEarlier(finding, input, input.moves)
  );

  const clusters = Map.groupBy(findings, ({ locus }) =>
    kind === "code" ? (parseCodeLocus(locus)?.file ?? locus) : input.artifact
  );

  const cause =
    n >= 2
      ? roundCause({ scope: causeScope(round), findings, omitted, replies })
      : undefined;

  const units = findingUnits({
    kind,
    round: n,
    rounds: input.inputs.map((entry, i) => {
      const next = input.inputs[i + 1];

      const reviewed =
        next === undefined
          ? findings
          : (earlier.find(({ metadata }) => metadata.round === i + 1)?.findings
              .findings ?? []);

      return {
        ...entry,
        findings: reviewed.map((finding) => ({
          ...finding,
          // This round's own findings have no rulings yet, so they keep their reviewer severity.
          must:
            gatingSeverity(
              finding,
              next === undefined
                ? []
                : findingRulings(rulings, review, finding.id).filter(
                    (row) => row.seq <= next.startSeq
                  )
            ) === "MUST",
        })),
      };
    }),
    ruling: (id, seq) => latestRuling(rulings, review, id, seq)?.data.ruling,
  });

  const stepBack = stepBackMark({
    round: n,
    units,
    cause,
    total: findings.length,
  });

  return {
    review,
    round: n,
    cap: round.cap,
    level: round.level,
    findings,
    ...(omitted.length > 0 && { omitted }),
    units,
    clusters: [...clusters].map(([file, items]) => ({
      file,
      findings: items.map(({ id }) => id),
    })),
    failed: replies.filter((reply) => reply.state === "failed"),
    ...(cause && { cause }),
    ...(stepBack && { stepBack }),
    confirmations,
    escalations: rejectionEscalations(input, confirmations, input.escalations),
    ...(Object.keys(input.wrapUps).length > 0 && { wrapUps: input.wrapUps }),
    ...(warnings.length > 0 && { warnings }),
    ...input.report,
  };
};
