import fs from "node:fs";
import path from "node:path";

import { errorMessage } from "../lib/fs-ext.ts";
import { boundRejections, loadRejections } from "./confirmations.ts";
import { containedSessionPath, storedPath } from "./contained-path.ts";
import {
  isSlotLabel,
  INTEGRATION_REVIEW as REVIEW,
  reviewKindOf,
} from "./domain/ids.ts";
import type { ArtifactReviewKind } from "./domain/ids.ts";
import {
  acceptedFindings,
  currentSeverity,
  findingRulings,
  unruledFindings,
} from "./domain/severity.ts";
import type { RecoverySelection } from "./domain/types.ts";
import { parsePinsFlag } from "./fanout/launch.ts";
import {
  fanoutStateFile,
  parseAttemptId,
  readState,
  REPLIES_DIR,
  replyName,
  savedOutcome,
  savedSlots,
  slotFile,
  SLOTS_DIR,
} from "./fanout/store.ts";
import { approvalChain, gateEvidence, levelGate } from "./gates.ts";
import { treeOf } from "./git.ts";
import type { SessionScope } from "./handler.ts";
import { currentHashes } from "./ledger.ts";
import { owedLiteRound } from "./lite-debt.ts";
import { textValue, present } from "./narrow.ts";
import { rowsOf, binding } from "./records.ts";
import type { Fold, LedgerRecord } from "./records.ts";
import { admission } from "./review-admission.ts";
import { applicableReviewIds } from "./review-binding.ts";
import { captureReviewTarget } from "./review-capture.ts";
import {
  finishedRounds,
  isRecoveryRound,
  latestReview,
  recoveryTargetHash,
  reviewDirectory,
  reviewFindingsFile,
  reviewGenerationDirectory,
  reviewPointer,
  reviewRoundDirectory,
  reviewRoundEntries,
  reviewRoundFile,
  reviewRulingSnapshot,
  roundMoved,
  savedRounds,
} from "./review-state.ts";
import type { Round } from "./review-state.ts";
import { valueOrRefuse } from "./stored-file.ts";

// SECTION: Saved review files
const recoveryPath = (
  session: string,
  relative: string,
  kind: "file" | "directory" = "file"
) => {
  const stored = storedPath(session, relative);

  if (!stored.ok) {
    throw new Error(stored.reason);
  }

  if (stored.real === null) {
    // oxlint-disable-next-line unicorn/no-useless-undefined -- explicit undefined keeps consistent-return satisfied across the missing-path and resolved branches.
    return undefined;
  }

  const info = fs.statSync(stored.real);

  if (
    Buffer.byteLength(JSON.stringify(relative)) > 512 ||
    !(kind === "directory" ? info.isDirectory() : info.isFile())
  ) {
    throw new Error("Invalid recovery pointer");
  }

  return stored.real;
};

/** Unlike the delivery gate's `settled` (delivery-gates.ts), this asks only whether the orchestrator owes a fix: an accepted finding at MUST or SHOULD waits until the target moves. */
const awaitsFix = (
  rows: readonly LedgerRecord<"ruling">[],
  review: string,
  finding: { id: string } & Parameters<typeof currentSeverity>[0]
) => {
  const history = findingRulings(rows, review, finding.id);

  return (
    history.at(-1)?.data.ruling === "accepted" &&
    (finding.severity !== "CONSIDER" ||
      currentSeverity(finding, history) !== "CONSIDER")
  );
};

/** A torn slot or reply path is unreadable state, which the caller's catch reports. */
const openNativeSlot = (session: string, saved: Round, roundDir: string) => {
  const directory = reviewGenerationDirectory(roundDir, saved.generation);

  const reserveOwner = () => {
    recoveryPath(session, reviewPointer(session, fanoutStateFile(directory)));

    return readState(directory).reserve?.owner;
  };

  recoveryPath(
    session,
    reviewPointer(session, path.join(directory, SLOTS_DIR)),
    "directory"
  );

  for (const name of savedSlots(directory).filter(isSlotLabel)) {
    const pointer = reviewPointer(session, slotFile(directory, name));

    recoveryPath(session, pointer);
    const slot = savedOutcome(directory, name);

    if (slot?.slot !== name) {
      throw new Error("Invalid recovery state");
    }

    if (slot.state !== "native" || slot.failure) {
      continue;
    }

    const reply =
      typeof slot.replyPath === "string" && path.isAbsolute(slot.replyPath)
        ? reviewPointer(session, slot.replyPath)
        : "";

    const parent = reviewPointer(session, path.join(directory, REPLIES_DIR));
    const attempt = parseAttemptId(slot.attempt);

    const physical = saved.roster.find((entry) => entry.slot === attempt?.slot);

    const logical = saved.roster.find(
      (entry) => entry.slot === slot.slot && !entry.reserve
    );

    if (
      !attempt ||
      !logical ||
      !physical ||
      physical.platform !== slot.platform ||
      (physical !== logical &&
        (physical !== saved.roster.find((entry) => entry.reserve) ||
          reserveOwner() !== slot.slot)) ||
      path.posix.dirname(reply) !== parent ||
      path.posix.basename(reply) !== replyName(slot.slot, attempt.nonce)
    ) {
      throw new Error("Invalid recovery state");
    }

    containedSessionPath(session, parent);
    recoveryPath(session, reply);

    return pointer;
  }

  return null;
};

// SECTION: Shared steps
export interface ReviewStep {
  readonly reason:
    | "state-unreadable"
    | "gate-blocked"
    | "native-pending"
    | "round-pending"
    | "target-moved"
    | "findings-pending"
    | "review-required";
  readonly evidence?: string;
  readonly round?: string;
  readonly recoverySelection?: RecoverySelection;
}

export const EVIDENCE_MAX_CHARS = 300;

export const unreadableStep = (error: unknown) => ({
  reason: "state-unreadable" as const,
  evidence: errorMessage(error).slice(0, EVIDENCE_MAX_CHARS),
});

const blocked = (evidence: string): ReviewStep => ({
  reason: "gate-blocked",
  evidence,
});

const heldByUser = (
  rejections: ReturnType<typeof loadRejections>,
  escalationOpen: boolean
) => {
  if (rejections.some(({ state }) => state === "escalated")) {
    return blocked("escalated-rejection");
  }

  return escalationOpen ? blocked("escalation-open") : undefined;
};

/** The latest of `rounds` that waits for a ruling; round `current` and later ones also wait for the fix of an accepted finding, because their target has not moved. */
const unruledStep = (
  session: string,
  rounds: readonly {
    readonly metadata: Round;
    readonly findings: {
      readonly findings: readonly Parameters<typeof awaitsFix>[2][];
    };
    readonly dir: string;
  }[],
  rows: readonly LedgerRecord<"ruling">[],
  review: string,
  current: number | undefined
): ReviewStep | undefined => {
  const unruled = unruledFindings(rounds, rows, review).at(-1)?.round;

  const waiting = rounds.findLast(
    (round) =>
      round === unruled ||
      (current !== undefined &&
        round.metadata.round >= current &&
        round.findings.findings.some((finding) =>
          awaitsFix(rows, review, finding)
        ))
  );

  return (
    waiting && {
      reason: "findings-pending",
      evidence: reviewPointer(session, reviewFindingsFile(waiting.dir)),
    }
  );
};

// SECTION: Design and plan reviews
/** Null once the artifact waits only for approval. A round that holds an accepted finding is no `target-moved`: the owed fix check judges it. */
export const artifactReviewStep = (
  { session, manifest }: Pick<SessionScope, "session" | "manifest">,
  fold: Fold,
  kind: ArtifactReviewKind,
  artifact: string | null | undefined
): ReviewStep | null => {
  const [review, applies] = present(
    [...applicableReviewIds(manifest, fold)].find(
      ([id]) => reviewKindOf(id) === kind
    ),
    `${kind} review`
  );

  const directory = reviewDirectory(session, review);

  try {
    const rounds = savedRounds(directory).flatMap((saved) => {
      const metadata = valueOrRefuse(saved.round);

      return metadata !== null && applies(metadata)
        ? [
            {
              dir: saved.dir,
              metadata,
              findings: valueOrRefuse(saved.findings),
            },
          ]
        : [];
    });

    const latest = rounds.at(-1);

    if (!latest) {
      return null;
    }

    const { budget, decidedSeq } = admission(session, fold, review);

    // A close or defer newer than the start of an unfinished round lets the run go on without it.
    const last =
      (!latest.findings && decidedSeq > latest.metadata.startSeq
        ? rounds.findLast((entry) => entry.findings)
        : undefined) ?? latest;

    const { dir, metadata, findings } = last;
    const round = reviewPointer(session, reviewRoundFile(dir));
    const rejections = boundRejections({ session, manifest }, fold);

    const held = heldByUser(rejections, budget.state === "escalation-open");

    if (held) {
      return held;
    }

    const moved = metadata.target !== artifact;
    const rulings = rowsOf(fold, "ruling");

    if (!findings) {
      if (moved) {
        return { reason: "target-moved", round };
      }

      const slot = openNativeSlot(session, metadata, dir);

      return slot === null
        ? { reason: "round-pending", round }
        : { reason: "native-pending", evidence: slot, round };
    }

    const finished = rounds.flatMap((entry) =>
      entry.findings ? [{ ...entry, findings: entry.findings }] : []
    );

    const reviewed = latestReview(finished);

    const unruled = unruledStep(
      session,
      finished,
      rulings,
      review,
      moved ? undefined : reviewed?.metadata.round
    );

    if (unruled) {
      return unruled;
    }

    if (rejections.some(({ state }) => state === "pending")) {
      return { reason: "review-required" };
    }

    return moved &&
      acceptedFindings(rulings, review, reviewed?.findings ?? []).length ===
        0 &&
      !approvalChain(fold, kind, textValue(metadata.target), artifact).allowed
      ? { reason: "target-moved", round }
      : null;
  } catch (error) {
    return unreadableStep(error);
  }
};

/** The step for the accepted fixes of the last plan or design round; null when they need none. */
export const owedLiteStep = (
  { session }: Pick<SessionScope, "session">,
  fold: Fold
) => {
  const { owed, followup } = owedLiteRound(session, fold);

  if (owed) {
    return { reason: "fix-review-lite-pending" as const, owedLite: owed };
  }

  return followup ? { reason: "review-required" as const } : null;
};

/** A plan's review holds the baseline and the first writer even after approval; null once settled. */
export const openArtifactReview = (
  ctx: Pick<SessionScope, "session" | "manifest">,
  fold: Fold,
  kind: ArtifactReviewKind
) => {
  const lite = owedLiteStep(ctx, fold);

  if (lite) {
    return lite;
  }

  const current = currentHashes(ctx.manifest.repositoryRoot, binding(fold));

  return artifactReviewStep(ctx, fold, kind, current[kind]);
};

// SECTION: Integration review
/** Every path that the reader opens passes the containment check first. */
const containedRounds = (session: string) => {
  const reviewDir = reviewDirectory(session, REVIEW);

  const directory = recoveryPath(
    session,
    reviewPointer(session, reviewDir),
    "directory"
  );

  if (directory === undefined) {
    return [];
  }

  for (const { number } of reviewRoundEntries(fs.readdirSync(directory))) {
    const dir = reviewRoundDirectory(reviewDir, number);

    recoveryPath(session, reviewPointer(session, reviewRoundFile(dir)));
    recoveryPath(session, reviewPointer(session, reviewFindingsFile(dir)));
  }

  return savedRounds(reviewDir);
};

/** The integration checkout that a code round reviews; `synced` when a caller sync moved its base. */
interface ReviewedCheckout {
  readonly cwd: string;
  readonly base: string;
  readonly head: string;
  readonly synced: boolean;
}

/** Null before the first round. `held` comes before the delivery gates; `next` is the step when one of those gates asks for a review, absent while the budget admits no round. */
// oxlint-disable-next-line eslint/complexity -- one ordered scan of the round's file, gates, budget, capture and findings.
export const integrationReviewStep = async (
  ctx: SessionScope,
  fold: Fold,
  { cwd, base, head, synced }: ReviewedCheckout
): Promise<{ held?: ReviewStep; next?: ReviewStep } | null> => {
  const { session, manifest, deps } = ctx;
  const rounds = containedRounds(session);
  const latest = rounds.at(-1);

  if (latest === undefined) {
    return null;
  }

  const { number: last, dir: roundDir } = latest;
  const round = reviewPointer(session, reviewRoundFile(roundDir));
  const saved = valueOrRefuse(latest.round);

  if (saved === null || !isRecoveryRound(saved) || saved.round !== last) {
    return { held: { reason: "state-unreadable" } };
  }

  parsePinsFlag(saved.pins);
  const findings = valueOrRefuse(latest.findings);

  const current = currentHashes(manifest.repositoryRoot, binding(fold));
  const decision = levelGate(fold, saved.level);

  if (!decision.allowed) {
    return { held: blocked(gateEvidence(decision)) };
  }

  const applies = applicableReviewIds(manifest, fold).get(REVIEW);
  const rejections = loadRejections(session, fold, REVIEW);
  const { budget } = admission(session, fold, REVIEW, { rejections });

  if (budget.coverage?.state === "unreadable") {
    return { held: { reason: "state-unreadable" } };
  }

  const held = heldByUser(rejections, budget.state === "escalation-open");

  if (held) {
    return { held };
  }

  const target = { base, head };

  // A sync that leaves the tree of the base unchanged has nothing to capture.
  const sameTree =
    synced &&
    (await treeOf(deps, cwd, base)) === (await treeOf(deps, cwd, head));

  const capture = sameTree
    ? undefined
    : await captureReviewTarget(ctx, {
        kind: "code",
        artifact: "integration",
        requested: "integration",
        target: "integration",
      });

  if (
    capture !== undefined &&
    JSON.stringify(capture.target) !== JSON.stringify(target)
  ) {
    return { held: { reason: "state-unreadable" } };
  }

  const prior = finishedRounds(rounds.slice(0, -1));

  const rulings = rowsOf(fold, "ruling");

  // A finalized round's rulings do not move it; only an open round restarts on a ruling change.
  const moved =
    capture === undefined ||
    roundMoved(
      saved,
      capture,
      findings
        ? null
        : reviewRulingSnapshot(
            REVIEW,
            prior.map((row) => row.findings),
            rulings
          )
    );

  const incomplete = budget.nextRound === last;

  const recoverySelection: RecoverySelection = {
    review: REVIEW,
    targetHash: recoveryTargetHash(target),
    round: budget.nextRound,
    generation: incomplete ? saved.generation + (moved ? 1 : 0) : 1,
  };

  if (incomplete && !moved && budget.state === "allowed") {
    const slot = openNativeSlot(session, saved, roundDir);

    if (slot !== null) {
      return {
        held: {
          reason: "native-pending",
          round,
          evidence: slot,
          recoverySelection,
        },
      };
    }
  }

  const published = findings
    ? [...prior, { dir: roundDir, findings, metadata: saved }]
    : prior;

  const unruled = unruledStep(
    session,
    published.filter(
      ({ metadata }) =>
        applies?.(metadata) === true && metadata.spec.hash === current.spec
    ),
    rulings,
    REVIEW,
    moved || !findings ? undefined : latestReview(published)?.metadata.round
  );

  if (unruled) {
    return { held: unruled };
  }

  if (budget.state !== "allowed") {
    return {};
  }

  let reason: ReviewStep["reason"] = "review-required";

  if (moved) {
    reason = "target-moved";
  } else if (incomplete) {
    reason = "round-pending";
  }

  return { next: { reason, round, recoverySelection } };
};
