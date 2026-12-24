import fs from "node:fs";
import path from "node:path";

import { errorMessage, toPosixPath } from "../lib/fs-ext.ts";
import { isRecord } from "../lib/json.ts";
import { boundRejections, loadRejections } from "./confirmations.ts";
import { containedSessionPath, storedPath } from "./contained-path.ts";
import {
  ceilingIdPrefix,
  isSlotLabel,
  INTEGRATION_REVIEW as REVIEW,
} from "./domain/ids.ts";
import { currentSeverity, findingRulings } from "./domain/severity.ts";
import type { RecoverySelection } from "./domain/types.ts";
import { parsePinsFlag } from "./fanout/launch.ts";
import {
  isSlotOutcome,
  parseAttemptId,
  fanoutStateFile,
  readFanoutState,
  SLOTS_DIR,
  REPLIES_DIR,
  replyName,
} from "./fanout/store.ts";
import { approvalChain, levelGate, gate } from "./gates.ts";
import { treeOf } from "./git.ts";
import type { SessionScope } from "./handler.ts";
import { currentHashes } from "./ledger.ts";
import { owedLiteRound } from "./lite-debt.ts";
import { textValue, present } from "./narrow.ts";
import { openEscalations, rowsOf, binding } from "./records.ts";
import type { Fold, LedgerRecord } from "./records.ts";
import { admission } from "./review-admission.ts";
import { applicableReviewIds } from "./review-binding.ts";
import { captureReviewTarget } from "./review-capture.ts";
import {
  isRecoveryRound,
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

// A saved file that fails its guard is unreadable state, which the caller's catch reports.
const readOptional = <T>(
  session: string,
  relative: string,
  guard: (value: unknown) => value is T
) => {
  const file = recoveryPath(session, relative);

  if (file === undefined) {
    // oxlint-disable-next-line unicorn/no-useless-undefined -- explicit undefined keeps consistent-return satisfied across the missing-file and guarded branches.
    return undefined;
  }

  const value: unknown = JSON.parse(fs.readFileSync(file, "utf-8"));

  if (!guard(value)) {
    throw new Error("Invalid recovery state");
  }

  return value;
};

/** Unlike the delivery gate's `settled` (delivery-gates.ts), this asks only whether the orchestrator owes a ruling or, with `fixOwed`, a fix: an accepted finding at MUST or SHOULD waits until the target moves. */
const awaitsAdjudication = (
  rows: readonly LedgerRecord<"ruling">[],
  review: string,
  finding: { id: string } & Parameters<typeof currentSeverity>[0],
  fixOwed: boolean
) => {
  const history = findingRulings(rows, review, finding.id);
  const ruling = history.at(-1);

  if (!ruling) {
    return true;
  }

  return (
    fixOwed &&
    ruling.data.ruling === "accepted" &&
    (finding.severity !== "CONSIDER" ||
      currentSeverity(finding, history) !== "CONSIDER")
  );
};

/** The slot file of the first native reviewer that still owes a reply in the round's generation, else null; a torn slot or reply path is unreadable state, which the caller's catch reports. */
// oxlint-disable-next-line eslint/complexity -- slot scan branches per file name, slot state, roster match, and reply path.
const openNativeSlot = (session: string, saved: Round, roundDir: string) => {
  const generation = reviewPointer(
    session,
    reviewGenerationDirectory(roundDir, saved.generation)
  );

  const slots = `${generation}/${SLOTS_DIR}`;

  const reserveOwner = () => {
    const directory = path.join(session, generation);
    recoveryPath(session, reviewPointer(session, fanoutStateFile(directory)));
    const read = readFanoutState(directory);

    if (read.state === "unreadable") {
      throw new Error("Invalid recovery state");
    }

    return read.state === "ok" ? read.value.reserve?.owner : undefined;
  };

  const slotsDir = recoveryPath(session, slots, "directory");

  if (slotsDir === undefined) {
    return null;
  }

  for (const name of fs.readdirSync(slotsDir).toSorted()) {
    if (!name.endsWith(".json") || !isSlotLabel(name.slice(0, -5))) {
      continue;
    }

    const pointer = `${slots}/${name}`;
    const slot = readOptional(session, pointer, isSlotOutcome);

    if (!slot || slot.slot !== name.slice(0, -5)) {
      throw new Error("Invalid recovery state");
    }

    if (slot.state !== "native" || slot.failure) {
      continue;
    }

    const reply =
      typeof slot.replyPath === "string" && path.isAbsolute(slot.replyPath)
        ? toPosixPath(path.relative(session, slot.replyPath))
        : "";

    const parent = `${generation}/${REPLIES_DIR}`;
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
/** What a review asks for next, with the files that show it. */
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

const blocked = (evidence?: string): ReviewStep => ({
  reason: "gate-blocked",
  ...(evidence !== undefined && { evidence }),
});

/** The user decision that holds every later step of a review. */
const heldByUser = (
  rejections: ReturnType<typeof loadRejections>,
  escalationOpen: boolean
) => {
  if (rejections.some(({ state }) => state === "escalated")) {
    return blocked("escalated-rejection");
  }

  return escalationOpen ? blocked("escalation-open") : undefined;
};

/** The latest of `rounds` that waits for a ruling; the round numbered `current` also waits for the fix of an accepted finding, because its target has not moved. */
const unruledStep = (
  rounds: readonly {
    readonly metadata: Round;
    readonly findings: {
      readonly findings: readonly Parameters<typeof awaitsAdjudication>[2][];
    };
    readonly pointer: string;
  }[],
  rows: readonly LedgerRecord<"ruling">[],
  review: string,
  current: number | undefined
): ReviewStep | undefined => {
  const unruled = rounds.findLast(({ metadata, findings }) =>
    findings.findings.some((finding) =>
      awaitsAdjudication(rows, review, finding, metadata.round === current)
    )
  );

  return unruled && { reason: "findings-pending", evidence: unruled.pointer };
};

// SECTION: Design and plan reviews
/** The first open step of the bound `kind` artifact's review; null once the artifact waits only for approval. A round that holds an accepted finding is no `target-moved`: the owed fix check judges it. A round without a spec path stays out of every step: its status warning reports it. */
export const artifactReviewStep = (
  { session, manifest }: Pick<SessionScope, "session" | "manifest">,
  fold: Fold,
  kind: "design" | "plan",
  artifact: string | null | undefined
): ReviewStep | null => {
  const [review, applies] = present(
    [...applicableReviewIds(manifest, fold)].find(([id]) =>
      id.startsWith(`${kind}-`)
    ),
    `${kind} review`
  );

  const directory = reviewDirectory(session, review);

  try {
    const rounds = savedRounds(directory).flatMap((saved) => {
      const metadata = valueOrRefuse(saved.round);

      return metadata !== null && isRecord(metadata.spec) && applies(metadata)
        ? [
            {
              roundDir: saved.dir,
              metadata,
              pointer: reviewPointer(session, reviewFindingsFile(saved.dir)),
              findings: valueOrRefuse(saved.findings),
            },
          ]
        : [];
    });

    const last = rounds.at(-1);

    if (!last) {
      return null;
    }

    const { roundDir, metadata, findings } = last;
    const round = reviewPointer(session, reviewRoundFile(roundDir));
    const rejections = boundRejections({ session, manifest }, fold);

    const held = heldByUser(
      rejections,
      openEscalations(fold).some(({ data }) =>
        data.id.startsWith(ceilingIdPrefix(review))
      )
    );

    if (held) {
      return held;
    }

    const moved = metadata.target !== artifact;
    const rulings = rowsOf(fold, "ruling");

    if (!findings) {
      if (moved) {
        return { reason: "target-moved", round };
      }

      const slot = openNativeSlot(session, metadata, roundDir);

      return slot === null
        ? { reason: "round-pending", round }
        : { reason: "native-pending", evidence: slot, round };
    }

    const unruled = unruledStep(
      rounds.flatMap((entry) =>
        entry.findings ? [{ ...entry, findings: entry.findings }] : []
      ),
      rulings,
      review,
      moved ? undefined : metadata.round
    );

    if (unruled) {
      return unruled;
    }

    if (rejections.some(({ state }) => state === "pending")) {
      return { reason: "review-required" };
    }

    const accepted = findings.findings.some(
      ({ id }) =>
        findingRulings(rulings, review, id).at(-1)?.data.ruling === "accepted"
    );

    return moved &&
      !accepted &&
      !approvalChain(fold, kind, textValue(metadata.target), artifact).allowed
      ? { reason: "target-moved", round }
      : null;
  } catch (error) {
    return unreadableStep(error);
  }
};

/** The first open step of the bound plan's review, which holds the baseline and the first writer even after approval: an owed lite review, then an owed follow-up round, then the latest round's step; null once settled. */
export const openPlanReview = (
  ctx: Pick<SessionScope, "session" | "manifest">,
  fold: Fold
) => {
  const { owed, followup } = owedLiteRound(ctx.session, fold);

  if (owed) {
    return { reason: "fix-review-lite-pending" as const, owedLite: owed };
  }

  if (followup) {
    return { reason: "review-required" as const };
  }

  const { plan } = currentHashes(ctx.manifest.repositoryRoot, binding(fold));

  return artifactReviewStep(ctx, fold, "plan", plan);
};

// SECTION: Integration review
/** The saved rounds of the integration review; every path that the reader opens passes the containment check first. */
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

/** The integration review of a session; null before its first round. `held` comes before the delivery gates; `next` is the step when one of those gates asks for a review, absent while the budget admits no round. Unlike a design review, an open round waits behind those gates, and its target is a Git capture. */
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

  if (!isRecoveryRound(saved) || saved.round !== last) {
    return { held: { reason: "state-unreadable" } };
  }

  parsePinsFlag(saved.pins);
  const evidence = reviewPointer(session, reviewFindingsFile(roundDir));
  const findings = valueOrRefuse(latest.findings);

  const bound = binding(fold);
  const current = currentHashes(manifest.repositoryRoot, bound);

  if (
    bound?.plan === undefined ||
    (current.plan ?? "") === "" ||
    (current.spec ?? "") === ""
  ) {
    return { held: blocked() };
  }

  if (!gate(fold, current, ctx.phases["plan-review"]).allowed) {
    return { held: blocked("approval") };
  }

  if (!levelGate(fold, saved.level).allowed) {
    return { held: blocked("level") };
  }

  const applies = applicableReviewIds(manifest, fold).get(REVIEW);
  const rejections = loadRejections(session, fold, [REVIEW]);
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

  const prior = rounds.slice(0, -1).flatMap(({ dir, ...read }) => {
    const value = valueOrRefuse(read.findings);
    const metadata = value && valueOrRefuse(read.round);
    const pointer = reviewPointer(session, reviewFindingsFile(dir));

    return value && metadata ? [{ findings: value, metadata, pointer }] : [];
  });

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
    ? [...prior, { findings, metadata: saved, pointer: evidence }]
    : prior;

  const unruled = unruledStep(
    published.filter(
      ({ metadata }) =>
        applies?.(metadata) === true && metadata.spec.hash === current.spec
    ),
    rulings,
    REVIEW,
    moved ? undefined : last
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
