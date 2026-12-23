import fs from "node:fs";
import path from "node:path";

import { loadRejections } from "../../../../skills/dispatch/scripts/toolkit/confirmations.ts";
import { appendRecords } from "../../../../skills/dispatch/scripts/toolkit/ledger-append.ts";
import { foldLedger } from "../../../../skills/dispatch/scripts/toolkit/ledger.ts";
import { defined } from "../../../helpers/guards.ts";
import type { sessionFixture } from "../../../helpers/session-world.ts";

type Fixture = ReturnType<typeof sessionFixture>;

/** The review of the bound `p.plan.md` and the finding that the fixtures reject. */
export const REJECTED_REVIEW = "plan-p.plan";
export const REJECTED_FINDING = "R1-F001";

const REVIEW_DIRECTORY = (f: Fixture) =>
  path.join(f.session, ".state", "reviews", REJECTED_REVIEW);

const metadata = (f: Fixture) => ({
  round: 1,
  generation: 1,
  mode: "full",
  cap: 1,
  startSeq: 0,
  target: "captured",
  spec: { path: path.join(f.root, "s.spec.md"), hash: "original" },
  artifactPath: path.join(f.root, "p.plan.md"),
  roster: [
    {
      slot: "claude[0]",
      platform: "claude",
      index: 0,
      reserve: false,
      native: false,
    },
  ],
});

/** Saves a round with one MUST finding and appends the ruling that rejects it: a pending MUST rejection of the bound plan. */
export const rejectMust = async (f: Fixture) => {
  const round = path.join(REVIEW_DIRECTORY(f), "round-1");
  fs.mkdirSync(round, { recursive: true });
  fs.writeFileSync(path.join(round, "round.json"), JSON.stringify(metadata(f)));
  fs.writeFileSync(
    path.join(round, "findings.json"),
    JSON.stringify({
      review: REJECTED_REVIEW,
      round: 1,
      findings: [
        {
          id: REJECTED_FINDING,
          severity: "MUST",
          category: "correctness",
          locus: "§ Work",
          defect: "Unbounded writes",
          proposedFix: "Bound writes",
          sources: ["claude[0]"],
          scope: "in",
        },
      ],
      failed: [],
    })
  );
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

  const second = path.join(REVIEW_DIRECTORY(f), "round-2");

  const responder = {
    slot: "claude[0]",
    platform: "claude",
    model: null,
    native: false,
  };

  const rationale = "The captured implementation has a bound";
  fs.mkdirSync(path.join(second, "gen-1", "slots"), { recursive: true });
  fs.writeFileSync(
    path.join(second, "round.json"),
    JSON.stringify({
      ...metadata(f),
      round: 2,
      mode: "confirmation",
      startSeq: foldLedger(f.session).lastSeq,
      requests: [request],
    })
  );
  fs.writeFileSync(
    path.join(second, "findings.json"),
    JSON.stringify({
      review: REJECTED_REVIEW,
      round: 2,
      findings: [],
      failed: [],
      confirmations: [
        {
          ...request,
          sourceSlot: "claude[0]",
          decision: "agree",
          replyRationale: rationale,
          responder,
        },
      ],
    })
  );
  fs.writeFileSync(
    path.join(second, "gen-1", "slots", "claude[0].json"),
    JSON.stringify({
      slot: "claude[0]",
      state: "done",
      responder,
      text: JSON.stringify({
        status: "CLEAN",
        findings: [],
        confirmations: [
          { requestId: request.requestId, decision: "agree", rationale },
        ],
      }),
    })
  );
};

/** Saves findings that fail the confirmation reader, so the rejection state cannot be read. */
export const corruptRejectionRound = (f: Fixture) => {
  fs.writeFileSync(
    path.join(REVIEW_DIRECTORY(f), "round-1", "findings.json"),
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
