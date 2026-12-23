import fs from "node:fs";
import path from "node:path";

import { loadRejections } from "../../../../skills/dispatch/scripts/toolkit/confirmations.ts";
import { appendRecords } from "../../../../skills/dispatch/scripts/toolkit/ledger-append.ts";
import { foldLedger } from "../../../../skills/dispatch/scripts/toolkit/ledger.ts";
import type { RejectionRequest } from "../../../../skills/dispatch/scripts/toolkit/review-state.ts";
import { defined } from "../../../helpers/guards.ts";
import type { JsonObject } from "../../../helpers/guards.ts";
import { saveRound, roundDirectory } from "../../../helpers/review-round.ts";
import type { sessionFixture } from "../../../helpers/session-world.ts";

type Fixture = ReturnType<typeof sessionFixture>;

/** The review of the bound `p.plan.md` and the finding that the fixtures reject. */
export const REJECTED_REVIEW = "plan-p.plan";
export const REJECTED_FINDING = "R1-F001";

const RESPONDER = {
  slot: "claude[0]",
  platform: "claude",
  model: null,
  native: false,
};

export const REJECTED_ROSTER = [
  {
    slot: "claude[0]",
    platform: "claude",
    index: 0,
    reserve: false,
    native: false,
  },
];

/** The stored finding of the source slot that a ruling rejects. */
export const rejectedFinding = (severity = "MUST", id = REJECTED_FINDING) => ({
  id,
  severity,
  category: "correctness",
  locus: "§ Work",
  defect: "Unbounded writes",
  proposedFix: "Bound writes",
  sources: ["claude[0]"],
  scope: "in",
});

/** The slots and findings of a confirmation-only round in which `responder` answers `request` for the source slot. */
export const answeredRequest = (
  request: RejectionRequest,
  {
    rationale = "The captured implementation has a bound",
    responder = RESPONDER,
  }: { rationale?: string; responder?: JsonObject | null } = {}
) => ({
  slots: [
    {
      slot: "claude[0]",
      state: "done",
      ...(responder && { responder }),
      text: JSON.stringify({
        status: "CLEAN",
        findings: [],
        confirmations: [
          { requestId: request.requestId, decision: "agree", rationale },
        ],
      }),
    },
  ],
  findings: [],
  result: {
    confirmations: [
      {
        ...request,
        sourceSlot: "claude[0]",
        decision: "agree",
        replyRationale: rationale,
        ...(responder && { responder }),
      },
    ],
  },
});

const metadata = (f: Fixture) => ({
  cap: 1,
  startSeq: 0,
  target: "captured",
  spec: { path: path.join(f.root, "s.spec.md"), hash: "original" },
  artifactPath: path.join(f.root, "p.plan.md"),
  roster: REJECTED_ROSTER,
});

/** Saves a round with one MUST finding and appends the ruling that rejects it: a pending MUST rejection of the bound plan. */
export const rejectMust = async (f: Fixture) => {
  saveRound(f.session, REJECTED_REVIEW, 1, {
    metadata: metadata(f),
    findings: [rejectedFinding()],
  });
  await appendRecords(
    f.session,
    {
      kind: "ruling",
      by: "orchestrator",
      key: "rejection",
      data: {
        subject: `review:${REJECTED_REVIEW}:${REJECTED_FINDING}`,
        ruling: "rejected",
        rationale: "Writes have a bound",
      },
    },
    f.deps
  );
};

/** Saves the confirmation-only round in which the source slot agrees with the rejection. */
export const confirmRejection = (f: Fixture) => {
  const { request } = defined(
    loadRejections(f.session, foldLedger(f.session), [REJECTED_REVIEW])[0]
  );

  saveRound(f.session, REJECTED_REVIEW, 2, {
    metadata: {
      ...metadata(f),
      mode: "confirmation",
      startSeq: foldLedger(f.session).lastSeq,
    },
    requests: [request],
    ...answeredRequest(request),
  });
};

/** Saves findings that fail the confirmation reader, so the rejection state cannot be read. */
export const corruptRejectionRound = (f: Fixture) => {
  fs.writeFileSync(
    path.join(roundDirectory(f.session, REJECTED_REVIEW, 1), "findings.json"),
    JSON.stringify({ findings: "unreadable" })
  );
};

/** Opens the escalation that the review tool raises for a disputed MUST rejection, which leaves its state `escalated`. */
export const escalateRejection = async (f: Fixture) => {
  await appendRecords(
    f.session,
    {
      kind: "escalation",
      by: "tool",
      key: "rejection-escalation",
      data: {
        id: `rejection:${REJECTED_REVIEW}:${REJECTED_FINDING}`,
        state: "open",
        summary: "Reviewer disputed the MUST rejection",
      },
    },
    f.deps
  );
};
