import fs from "node:fs";
import path from "node:path";

import { errorMessage } from "../lib/fs-ext.ts";
import { sha256 } from "../lib/hash.ts";
import type { Manifest } from "../lib/session.ts";
import { ToolError } from "../lib/tool-error.ts";
import {
  rejectionId,
  reviewKindOf,
  reviewSubjectPrefix,
} from "./domain/ids.ts";
import { parseSlotReport, slotRequests } from "./domain/review-reply.ts";
import type { ConfirmationDecision } from "./domain/review-reply.ts";
import {
  effectiveSeverity,
  findingRulings,
  isDecisiveRuling,
  isSeverity,
  refutedRating,
} from "./domain/severity.ts";
import type { Finding } from "./domain/types.ts";
import { readSlot } from "./fanout/store.ts";
import type { SlotOutcome } from "./fanout/store.ts";
import { present } from "./narrow.ts";
import { rowsOf } from "./records.ts";
import type { Fold, LedgerRecord, RecordInput } from "./records.ts";
import { applicableReviewIds } from "./review-binding.ts";
import {
  reviewDirectory,
  reviewGenerationDirectory,
  savedRounds,
} from "./review-state.ts";
import type {
  FindingsValue,
  FinishedRound,
  RejectionRequest,
  Round,
} from "./review-state.ts";

export interface RejectionState {
  request: RejectionRequest;
  state: "pending" | "confirmed" | "escalated";
  disagreements: number;
  noResponses: number;
}

type RejectionReply = RejectionRequest & {
  sourceSlot: string;
  decision: ConfirmationDecision;
};

interface RejectionRound {
  metadata: Pick<
    Round,
    "round" | "cap" | "startSeq" | "target" | "spec" | "requests"
  >;
  findings: Pick<FindingsValue, "findings">;
  confirmations: readonly RejectionReply[];
}

/** The answers of a round's voices to the rejections that it asked about; a report that does not parse answers none. */
const confirmationsOf = (
  review: string,
  { requests }: Pick<Round, "requests">,
  outcomes: readonly SlotOutcome[]
) =>
  outcomes.flatMap((outcome): RejectionReply[] => {
    if (
      outcome.state !== "done" ||
      slotRequests(requests, outcome.slot).length === 0
    ) {
      return [];
    }

    const parsed = parseSlotReport(
      present(reviewKindOf(review), "review kind"),
      requests,
      outcome.slot,
      outcome.text
    );

    return (parsed.ok ? (parsed.confirmations ?? []) : []).map(
      ({ requestId, decision }) => ({
        ...present(
          requests?.find((request) => request.requestId === requestId),
          "rejection request"
        ),
        sourceSlot: outcome.slot,
        decision,
      })
    );
  });

const withConfirmations = (
  review: string,
  { dir, metadata, findings }: FinishedRound
): RejectionRound => {
  const generation = reviewGenerationDirectory(dir, metadata.generation);

  const sources = new Set(
    metadata.requests?.flatMap(({ sourceSlots }) => sourceSlots)
  );

  const outcomes = [...sources].flatMap((slot) => {
    const saved = readSlot(generation, slot);

    return saved.state === "ok" ? [saved.value] : [];
  });

  return {
    metadata,
    findings,
    confirmations: confirmationsOf(review, metadata, outcomes),
  };
};

export const rejectionRequest = (
  request: Omit<RejectionRequest, "requestId">
) => ({
  ...request,
  requestId: sha256(
    JSON.stringify([
      request.review,
      request.finding,
      request.rulingSeq,
      request.target,
      request.spec,
    ])
  ),
});

/** `rounds` are the rounds of `review`, oldest first. */
// oxlint-disable-next-line eslint/complexity -- rejection fold branches per round severity, ruling state, and reply confirmation.
export const rejectionState = (
  review: string,
  rounds: readonly RejectionRound[],
  rulings: readonly LedgerRecord<"ruling">[],
  escalations: readonly LedgerRecord<"escalation">[]
) => {
  const states: RejectionState[] = [];

  for (const round of rounds) {
    for (const finding of round.findings.findings) {
      const history = findingRulings(rulings, review, finding.id);

      if (effectiveSeverity(finding, history) !== "MUST") {
        continue;
      }

      const ruling = history.findLast((row) =>
        isDecisiveRuling(row.data.ruling)
      );

      if (ruling?.data.ruling !== "rejected") {
        continue;
      }

      const { metadata: current } = present(rounds.at(-1), "review round");
      const { sources: sourceSlots } = finding;

      let request = rejectionRequest({
        review,
        finding: finding.id,
        rulingSeq: ruling.seq,
        claim: finding,
        rating: refutedRating(finding, history),
        rationale: ruling.data.rationale,
        target: current.target,
        spec: current.spec,
        sourceSlots,
      });

      const accepted =
        history.findLast((row) => row.data.ruling === "accepted")?.seq ?? 0;

      const resolved =
        escalations.findLast(
          (row) =>
            row.data.id === rejectionId(review, finding.id) &&
            row.data.state === "resolved"
        )?.seq ?? 0;

      let disagreements = 0;
      const unanswered = new Map<string, number>();
      const agreements = new Map<string, Set<string>>();
      let confirmed = false;

      for (const replyRound of rounds) {
        let agreement = false;
        let disagreed = false;

        const responded = new Set<string>();

        for (const reply of replyRound.confirmations) {
          if (
            reply.finding !== finding.id ||
            reply.rulingSeq <= accepted ||
            reply.rulingSeq > replyRound.metadata.startSeq ||
            !history.some(
              (row) =>
                row.seq === reply.rulingSeq && row.data.ruling === "rejected"
            )
          ) {
            continue;
          }

          responded.add(reply.sourceSlot);
          const agreed = agreements.get(reply.requestId) ?? new Set<string>();
          agreements.set(reply.requestId, agreed);

          if (reply.decision === "agree") {
            agreement = true;

            if (reply.rulingSeq === ruling.seq) {
              agreed.add(reply.sourceSlot);
            }
          } else {
            disagreed = true;
            agreed.delete(reply.sourceSlot);
          }

          if (!confirmed && sourceSlots.every((slot) => agreed.has(slot))) {
            confirmed = true;
            request = rejectionRequest({
              ...request,
              target: reply.target,
              spec: reply.spec,
            });
          }
        }

        if (disagreed) {
          disagreements += 1;
        } else if (agreement) {
          disagreements = 0;
        }

        if (replyRound.metadata.startSeq >= Math.max(accepted, resolved)) {
          for (const slot of sourceSlots) {
            if (
              replyRound.metadata.requests?.some(
                (value) =>
                  value.finding === finding.id &&
                  value.sourceSlots.includes(slot)
              ) !== true
            ) {
              continue;
            }

            const previous = unanswered.get(slot) ?? 0;
            unanswered.set(
              slot,
              responded.has(slot)
                ? 0
                : previous +
                    Number(replyRound.metadata.round > replyRound.metadata.cap)
            );
          }
        }
      }

      const escalation = escalations.findLast(
        (row) => row.data.id === rejectionId(review, finding.id)
      );

      let state: "confirmed" | "escalated" | "pending" = "pending";

      if (confirmed) {
        state = "confirmed";
      } else if (escalation?.data.state === "open") {
        state = "escalated";
      }

      states.push({
        request,
        state,
        disagreements,
        noResponses: Math.max(0, ...unanswered.values()),
      });
    }
  }

  return states;
};

/** An escalation for each MUST rejection that `round` leaves without an answer, or disputed again, twice in a row. */
export const rejectionEscalations = (
  {
    review,
    round,
    earlier,
    replies,
  }: {
    review: string;
    round: Round;
    /** The finished rounds before this one, oldest first. */
    earlier: readonly FinishedRound[];
    replies: readonly SlotOutcome[];
  },
  rulings: readonly LedgerRecord<"ruling">[],
  escalations: readonly LedgerRecord<"escalation">[]
) => {
  const confirmations = confirmationsOf(review, round, replies);

  return rejectionState(
    review,
    [
      ...earlier.map((entry) => withConfirmations(review, entry)),
      { metadata: round, findings: { findings: [] }, confirmations },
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
};

// SECTION: Saved round validation
// Stored rounds are trusted past these checks: they prove what rejection confirmation reads.
const isConfirmableFinding = (finding: Finding) =>
  isSeverity(finding.severity) &&
  Array.isArray(finding.sources) &&
  finding.sources.every((source) => typeof source === "string");

/** Covers MUST findings only. */
export const loadRejections = (
  session: string,
  fold: Fold,
  review: string,
  applies: (round: Round) => boolean = () => true
) => {
  const rounds: RejectionRound[] = [];
  const rulings = rowsOf(fold, "ruling");

  if (
    !rulings.some(
      (row) =>
        row.data.subject.startsWith(reviewSubjectPrefix(review)) &&
        row.data.ruling === "rejected"
    )
  ) {
    return [];
  }

  for (const saved of savedRounds(reviewDirectory(session, review))) {
    if (
      saved.round.state === "missing" &&
      fs.readdirSync(saved.dir).length === 0
    ) {
      continue;
    }

    const unproven = (): never => {
      throw new ToolError(
        "review-confirmation-required",
        `Cannot establish rejection confirmation for ${review}/${path.basename(saved.dir)}`
      );
    };

    const metadata =
      saved.round.state === "ok" ? saved.round.value : unproven();

    if (!applies(metadata)) {
      continue;
    }

    if (!saved.complete) {
      continue;
    }

    const findings =
      saved.findings.state === "ok" &&
      saved.findings.value.findings.every(isConfirmableFinding)
        ? saved.findings.value
        : unproven();

    rounds.push(
      withConfirmations(review, { dir: saved.dir, metadata, findings })
    );
  }

  return rejectionState(review, rounds, rulings, rowsOf(fold, "escalation"));
};

export const boundRejections = (
  scope: { session: string; manifest: Pick<Manifest, "repositoryRoot"> },
  fold: Fold
) =>
  [...applicableReviewIds(scope.manifest, fold)].flatMap(([review, applies]) =>
    loadRejections(scope.session, fold, review, applies)
  );

/** An unreadable state warns with its reason, because a warning never refuses. */
export const pendingRejectionWarnings = (
  session: string,
  repositoryRoot: string,
  fold: Fold
) => {
  try {
    return boundRejections({ session, manifest: { repositoryRoot } }, fold)
      .filter(({ state }) => state !== "confirmed")
      .map(
        ({ request, state }) =>
          `${state} MUST rejection ${request.review}/${request.finding}: ${
            state === "escalated"
              ? "record the user's decision on the open escalation, then confirm through a confirmation-only round before delivery"
              : "confirm through a confirmation-only round before delivery"
          }`
      );
  } catch (error) {
    return [`rejection state unreadable: ${errorMessage(error)}`];
  }
};
