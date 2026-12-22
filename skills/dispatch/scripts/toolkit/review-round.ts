import fs from "node:fs";
import path from "node:path";

import { errorMessage, nodeErrorCode } from "../lib/fs-ext.ts";
import type { Level } from "../lib/level.ts";
import {
  readTextIfPresent,
  renameRetrying,
  writeAtomic,
} from "../lib/node-fs-ext.ts";
import { lastSeq } from "../lib/session-db.ts";
import type { Manifest } from "../lib/session.ts";
import { resolveWrapUp } from "../policy/roster.ts";
import type { Pins, Roster } from "../policy/roster.ts";
import { hasCleanupCheckpoint } from "./cleanup-checkpoint.ts";
import {
  loadRejections,
  rejectionRequest,
  requestAliases,
} from "./confirmations.ts";
import type { ConfirmationRound } from "./confirmations.ts";
import { repositoryReader } from "./contained-path.ts";
import { appendAttempt, coverageState, liveCoverageSlots } from "./coverage.ts";
import { failureReasonEvidence } from "./domain/blocker.ts";
import { enclosingSymbol } from "./domain/code-symbol.ts";
import {
  ceilingId,
  isArtifactReviewKind,
  reviewSubject,
  INTEGRATION_REVIEW,
} from "./domain/ids.ts";
import type { Settled } from "./domain/prompt.ts";
import { toPosixPath } from "./domain/relative-path.ts";
import { isUnresolvedLocus, parseReport } from "./domain/report.ts";
import {
  effectiveSeverity,
  findingRulings,
  gatingSeverity,
  refutedRating,
  reviewRulings,
  SEVERITIES,
} from "./domain/severity.ts";
import type { Finding, ReviewKind, RosterSlot } from "./domain/types.ts";
import {
  cliWaveState,
  fanOutComplete,
  nativePendingNote,
  fallbackNote,
  fallbacksOf,
  wrapUpsOf,
  nativeSummaryItems,
  underfillNote,
} from "./fanout.ts";
import type { Overrides, SlotOutcome, Validation } from "./fanout.ts";
import { atomic } from "./fanout/state.ts";
import type { PriorSession } from "./fanout/state.ts";
import {
  admission,
  finalizeRound,
  findingUnits,
  isReportsClosed,
  renderBudget,
  reportSeqs,
  repositoryRerunRounds,
  rerunGranted,
  rerunNotesFor,
  roundCause,
  stepBackMark,
} from "./findings.ts";
import type { Finalized, ReviewBudget, RoundCauseScope } from "./findings.ts";
import { git, gitPaths, readOnlyEnv } from "./git.ts";
import type { CliDeps, HandlerContext } from "./handler.ts";
import {
  currentRuntimeVerification,
  integratedTasks,
  integrationRecord,
} from "./integration-state.ts";
import { foldLedger, withLedger } from "./ledger.ts";
import { lintArtifact } from "./lint.ts";
import { present, textValue } from "./narrow.ts";
import {
  clipBytes,
  refuse,
  summaryWithItems,
  SUMMARY_MAX_BYTES,
  ToolError,
} from "./output.ts";
import { loadPlan, ownedPaths } from "./plan-view.ts";
import {
  changedHeadings,
  confirmationPrompt,
  designContextSection,
  reviewPrompt,
} from "./prompts.ts";
import { ceilingOptions, latest } from "./records.ts";
import type { Fold, LedgerRecord } from "./records.ts";
import {
  captureReviewTarget,
  writeReviewerInput,
  writeRoundSnapshots,
} from "./review-capture.ts";
import type { Capture, CodeTarget } from "./review-capture.ts";
import {
  carryCheckoutBaseline,
  compareForRound,
  comparedDirsFor,
  writeBaselineIfMissing,
  writeCheckoutReport,
} from "./review-checkout.ts";
import {
  refreshFindingsSection,
  renderFindingsFile,
  rulingsTemplate,
} from "./review-findings.ts";
import {
  blockedNotice,
  blockedStateFor,
  hotUnitsNotice,
  userDecisions,
} from "./review-notices.ts";
import type { BlockedState } from "./review-notices.ts";
import {
  acceptedFindings,
  diffPacket,
  inputDiff,
  plannedNewPaths,
  reviewerPacket,
} from "./review-packet.ts";
import {
  baseOf,
  canonical,
  headOf,
  label,
  isWholeTargetRound,
  priorSlotSession,
  readRound,
  readStoredJson,
  reviewFindingsFile,
  reviewGenerationDirectory,
  reviewPacketFile,
  reviewPendingFile,
  reviewerInputPath,
  reviewRoundDirectory,
  reviewRoundFile,
  reviewRulingSnapshot,
  roundMoved,
  sameReviewCapture,
  targetSnapshotFile,
} from "./review-state.ts";
import type {
  FindingsValue,
  RejectionRequest,
  ReviewTarget,
  Round,
  RoundFinding,
} from "./review-state.ts";

interface Replacement {
  targets: readonly RosterSlot[];
  narrowed: boolean;
  coverage?: "open" | "full";
  // open coverage slots left out because a launch would only fail them
  skipped?: readonly string[];
}

const UNCHANGED_TARGET =
  "none; the target is unchanged since the previous round.";

const UNCHANGED_TEXT =
  "none; the governed text is unchanged since the previous round.";

// Launching a voice, saving a CLI outcome or settling a reply rewrites a file under the fan-out directory; an unreadable listing returns a unique symbol, so it never matches and counts as work.
const fanoutFingerprint = (dir: string) => {
  try {
    return fs
      .readdirSync(dir, { recursive: true })
      .map((name) => {
        const stat = fs.statSync(path.join(dir, String(name)));

        return `${String(name)}:${stat.size}:${stat.mtimeMs}`;
      })
      .toSorted()
      .join("\n");
  } catch {
    return Symbol("unreadable");
  }
};

const reviewWarning = async (
  ctx: HandlerContext,
  fold: Fold,
  target: string,
  cwd: string,
  head: string
) => {
  if (
    target === "worktree" &&
    Boolean(latest(fold, "bind")?.data["plan"]) &&
    integratedTasks(fold).length > 0
  ) {
    return "implement code review targets integration, not worktree";
  }

  if (target !== "integration") {
    return "";
  }

  const opened = present(
    integrationRecord(fold),
    "the opened integration record"
  );

  // Use the delivery proof rule so a subsequent cleanup commit preserves verification.
  const warnings: string[] = [];

  if (!currentRuntimeVerification(fold, opened.seq)) {
    warnings.push(
      "no current runtime verification recorded before integration review"
    );
  }

  if (!(await hasCleanupCheckpoint(fold, ctx.deps, cwd, head))) {
    warnings.push("no test cleanup recorded before integration review");
  }

  return warnings.join("; ");
};

type Rejections = ReturnType<typeof loadRejections>;

/** One `review run` call's reads. The ledger fold and the rejection states reload once `MAX(seq)` moves or `invalidate()` runs; templates never change during a call. A cached fold is read-only: no caller mutates it or hands it to a ledger write, which folds its own copy. */
export interface ReviewCache {
  template: (file: string) => string;
  fold: () => Fold;
  rejections: () => Rejections;
  /** Call after a write that `MAX(seq)` cannot show: a round or findings file, or an await that ran fan-out or a hook. */
  invalidate: () => void;
}

export const createReviewCache = (
  session: string,
  review: string
): ReviewCache => {
  const templates = new Map<string, string>();
  let folded: Fold | undefined;
  let rejected: { seq: number; states: Rejections } | undefined;

  const fold = () => {
    if (folded === undefined || folded.lastSeq !== lastSeq(session)) {
      folded = foldLedger(session);
    }

    return folded;
  };

  return {
    template: (file) => {
      const cached = templates.get(file) ?? fs.readFileSync(file, "utf-8");
      templates.set(file, cached);

      return cached;
    },
    fold,
    rejections: () => {
      const current = fold();

      if (rejected?.seq !== current.lastSeq) {
        rejected = {
          seq: current.lastSeq,
          states: loadRejections(session, current, [review]),
        };
      }

      return rejected.states;
    },
    invalidate: () => {
      folded = undefined;
      rejected = undefined;
    },
  };
};

interface ReviewRoundEnv {
  ctx: HandlerContext;
  cache: ReviewCache;
  session: string;
  manifest: Manifest;
  deps: CliDeps;
  kind: ReviewKind;
  level: Level;
  review: string;
  cap: number;
  roster: Roster & { nativeFirstPlatforms: readonly string[] };
  pins: Pins | null;
  overrides: Overrides;
  /** The one platform that may take `overrides.model`; absent without `--model`. */
  modelPlatform: string | undefined;
  directory: string;
  artifact: string;
  requested: string;
  /** Absent for plan and design reviews. */
  target: CodeTarget | undefined;
  series: string;
}

/** The admitted round and the earlier rounds it builds on, read once; ledger-derived state is re-read where a move check needs it. */
interface RoundView {
  env: ReviewRoundEnv;
  admitted: ReviewBudget;
  n: number;
  cap1: number;
  dir: string;
  roundFile: string;
  pendingFile: string;
  prior: FindingsValue[];
  priorTargets: Record<number, ReviewTarget>;
  confirmationRounds: ConfirmationRound[];
  settledRulings: LedgerRecord[];
  settled: Settled[];
  contextMapFile: string | undefined;
}

/** The saved round, replaced by each supersede, and the grant and skip notices that join the target warning. */
interface RoundState {
  round: Round | null;
  grantWarnings: Set<string>;
}

// SECTION: Shared readers

const captureTarget = async (env: ReviewRoundEnv) =>
  await captureReviewTarget(
    env.ctx,
    env.kind,
    env.artifact,
    env.requested,
    env.target
  );

const rejectionStates = ({ cache }: ReviewRoundEnv) => cache.rejections();

const noReviewer = ({ cap, roster, level }: ReviewRoundEnv) =>
  cap > 0
    ? `No live or usable reviewer is configured for this review; restore a platform or configure one${underfillNote(
        roster
      )}`
    : `Review at ${level} has no reviewers; raise the level to continue`;

const rulingRows = ({ cache, review }: ReviewRoundEnv) =>
  reviewRulings(cache.fold().records, review);

const rulingSnapshot = (view: RoundView) =>
  reviewRulingSnapshot(view.env.review, view.prior, rulingRows(view.env));

// The corrected severity of a finding, from every ruling recorded for it.
const effective = (
  review: string,
  finding: Finding,
  rows: readonly LedgerRecord[]
) => effectiveSeverity(finding, findingRulings(rows, review, finding.id));

const publicBlocked = (state: BlockedState) =>
  state.blocked.map(({ slot, platform, model, reason }) => ({
    slot,
    platform,
    model,
    reason,
  }));

// SECTION: Admission

// The empty quote fails validation until the user's own words fill it.
const ceilingSkeleton = (review: string, id: string) => ({
  kind: "escalation",
  by: "user",
  quote: "",
  key: `${id}:resolved`,
  data: {
    id,
    state: "resolved",
    summary: `<${ceilingOptions(review).join("|")}>: <evidence>`,
  },
});

/** The admitted budget, or the skip result of a fresh review at a zero-round level; every other admission outcome refuses. */
const admit = async (env: ReviewRoundEnv) => {
  const { session, deps, level, review, cap, directory } = env;

  const {
    budget: admitted,
    rounds,
    openCeiling,
  } = admission(session, env.cache.fold(), review, cap, env.cache.rejections());

  const n = admitted.nextRound;

  // A fresh review may skip at a zero-round level; an existing review runs the saved-cap checks below.
  if (!cap && !rounds) {
    return {
      skipped: {
        ok: true,
        exit: 0,
        value: { skipped: true },
        summary: `review skipped at ${level}`,
      },
    } as const;
  }

  // An incomplete round is reused before the ceiling checks; the round-cap predicate still applies.
  // An open ceiling keeps its resolution skeleton on every later refusal.
  if (admitted.state === "escalation-open") {
    refuse(
      "escalation-open",
      "Resolve the open review escalation (ledger query --kind escalation) before another round",
      openCeiling === undefined
        ? undefined
        : ceilingSkeleton(review, openCeiling)
    );
  }

  if (admitted.state === "requires-continuation") {
    throw new ToolError(
      4,
      "round-cap",
      `Review reached round cap ${admitted.cap}`
    );
  }

  if (admitted.state === "requires-ceiling-resolution") {
    const id = ceilingId(review, admitted.ceiling);
    await withLedger(session, deps, async (tx) => {
      await tx.append({
        kind: "escalation",
        by: "tool",
        key: id,
        data: {
          id,
          state: "open",
          summary: `ceiling ${admitted.ceiling} reached`,
        },
      });
    });
    refuse(
      "review-ceiling",
      `Review reached ceiling ${admitted.ceiling} (escalation ${id}); present the review escalation Decision Frame, then append the skeleton with the user's option, evidence and actual quote and rerun review run`,
      ceilingSkeleton(review, id)
    );
  }

  if (admitted.coverage?.state === "unreadable") {
    throw new ToolError(
      4,
      "coverage-required",
      `Cannot establish coverage for ${review}`
    );
  }

  // NOTE: a started all-failed round has no findings.json and counts as neither complete nor incomplete, so its reuse skips the new-round decision.
  if (admitted.state === "requires-coverage-decision") {
    throw new ToolError(
      4,
      "coverage-decision",
      `Coverage stays open for ${
        admitted.coverage?.state === "readable"
          ? admitted.coverage.open.join(", ")
          : review
      }; ask the user to accept reduced coverage (user escalation coverage:${
        review
      }:<key>, summary "accept: <slot>[, <slot>]")${
        n > admitted.ceiling
          ? `; no round fits within ceiling ${admitted.ceiling}`
          : ' or grant one more coverage round (summary "grant: <reason>")'
      }, with their quote`
    );
  }

  // A zero-round level reuses an incomplete round or pending rejection's saved source slots, but refuses a new unstaffed round.
  const existingRound = readRound(reviewRoundDirectory(directory, n));

  if (
    !cap &&
    !existingRound &&
    !rejectionStates(env).some((state) => state.state === "pending")
  ) {
    throw new ToolError(
      4,
      "level-unapproved",
      `Review at ${level} has no reviewers; raise the level to continue`
    );
  }

  return { admitted } as const;
};

const readRoundView = (
  env: ReviewRoundEnv,
  admitted: ReviewBudget
): RoundView => {
  const { session, kind, review, directory, artifact } = env;
  const n = admitted.nextRound;
  const dir = reviewRoundDirectory(directory, n);
  const prior: FindingsValue[] = [];
  const priorTargets: Record<number, ReviewTarget> = {};
  const confirmationRounds: ConfirmationRound[] = [];

  for (let i = 1; i < n; i += 1) {
    const value = readStoredJson<FindingsValue>(
      reviewFindingsFile(reviewRoundDirectory(directory, i))
    );

    const metadata = readRound(reviewRoundDirectory(directory, i));

    if (value && metadata) {
      prior.push(value);
      priorTargets[i] = metadata.target;
      confirmationRounds.push({ review, metadata, findings: value });
    }
  }

  const settledRulings = rulingRows(env);
  const settledRejections = rejectionStates(env);

  const settled: Settled[] = prior.flatMap((value) =>
    value.findings.flatMap((finding) => {
      const history = findingRulings(settledRulings, review, finding.id);

      const ruling = history.at(-1);
      const rating = refutedRating(finding, history);

      const state = settledRejections.find(
        (rejection) => rejection.request.finding === finding.id
      );

      return ruling
        ? [
            {
              id: finding.id,
              locus: finding.locus,
              defect: finding.defect,
              severity: effectiveSeverity(finding, history),
              ...(rating && {
                rating: `${rating.impact}/${rating.trigger} (${rating.severity})`,
              }),
              ...(state && {
                rejectionConfirmed: state.state === "confirmed",
              }),
              ruling: textValue(ruling.data["ruling"]),
              reason: textValue(ruling.data["rationale"]),
            },
          ]
        : [];
    })
  );

  return {
    env,
    admitted,
    n,
    cap1: admitted.cap,
    dir,
    roundFile: reviewRoundFile(dir),
    pendingFile: reviewPendingFile(dir),
    prior,
    priorTargets,
    confirmationRounds,
    settledRulings,
    settled,
    // Maps are per-session, keyed by artifact basename (phase-named); code reviews never receive one because the pre-change map is stale for code.
    contextMapFile:
      kind === "code"
        ? undefined
        : path.join(
            session,
            path.basename(artifact).replace(/\.md$/u, ".context.md")
          ),
  };
};

// SECTION: Roster replacement

const savedSlot = (view: RoundView, round: Round | null, name: string) =>
  [
    ...view.confirmationRounds.flatMap((value) => value.metadata.roster),
    ...(round?.roster ?? []),
  ].find((slot) => slot.slot === name);

// Later rounds anchor target selection and decisive rulings to the latest substantive round.
const latestSubstantive = ({ n, confirmationRounds }: RoundView) =>
  n > 1
    ? confirmationRounds.findLast(
        (value) =>
          value.metadata.round < n && value.metadata.confirmationOnly !== true
      )
    : undefined;

// The corrected severities of the findings whose latest ruling accepts them.
const acceptedSeverities = (
  view: RoundView,
  value: ConfirmationRound | undefined
) => {
  const { review } = view.env;
  const rulings = rulingRows(view.env);

  return (value?.findings.findings ?? []).flatMap((finding) =>
    rulings.findLast(
      (row) => row.data["subject"] === reviewSubject(review, finding.id)
    )?.data["ruling"] === "accepted"
      ? [effective(review, finding, rulings)]
      : []
  );
};

const decisiveRound = (
  view: RoundView,
  value: ConfirmationRound | undefined
) => {
  if (!value) {
    return false;
  }

  const accepted = acceptedSeverities(view, value);

  return (
    accepted.includes("MUST") ||
    (accepted.includes("SHOULD") && value.metadata.round < view.cap1)
  );
};

const isRerunRound = ({ env: { session, review, cache }, n }: RoundView) => {
  if (n <= 1) {
    return false;
  }

  const fold = cache.fold();

  if (!repositoryRerunRounds(fold, review).includes(n - 1)) {
    return false;
  }

  if (!rerunNotesFor(fold, review, n - 1).length) {
    return false;
  }

  // The decision binds to the report it acknowledges: a stale decision
  // for an earlier report under a reused number grants nothing for the
  // current one.
  if (!rerunGranted(session, fold, review, n - 1)) {
    return false;
  }

  // The close decision binds to the actual report acknowledged: a later
  // report under a reused round number still admits the rerun, including
  // the equal-seq case with no intervening ledger record.
  const seqs = reportSeqs(session, review, n - 1);

  if (!seqs.length) {
    return false;
  }

  if (isReportsClosed(fold, review, n - 1, seqs)) {
    return false;
  }

  return true;
};

const replacement = (view: RoundView, round: Round | null): Replacement => {
  const { session, review, pins, roster, directory, cache } = view.env;
  const { n } = view;

  if (pins) {
    return { targets: roster.targets, narrowed: false };
  }

  const previous = latestSubstantive(view);

  // A rerun note admits its named round + 1 at whole-target scope with every
  // logical target of the named round on its current route. Earlier findings stay
  // in `prior`; the next round uses normal targets.
  if (isRerunRound(view)) {
    const logical =
      previous?.metadata.roster.filter((slot) => !slot.reserve) ?? [];

    if (logical.length) {
      return { targets: logical, narrowed: false };
    }

    // An all-failed named round has no findings and no confirmation
    // round: its saved round.json keeps the roster for the same
    // whole-target rerun, and its failed report stays open until that
    // rerun finalizes.
    const failedRound = readRound(reviewRoundDirectory(directory, n - 1));

    const failedLogical =
      failedRound?.roster.filter((slot) => !slot.reserve) ?? [];

    if (failedLogical.length) {
      return { targets: failedLogical, narrowed: false };
    }
  }

  // Open coverage replaces the narrowed slot, and a decisive finding keeps the full roster; both run at whole-target scope. A slot that only fails at launch replaces nothing, nor serves as the narrowed target.
  const { live: open, skipped } =
    review === INTEGRATION_REVIEW
      ? liveCoverageSlots(
          session,
          coverageState(session, cache.fold(), review),
          review,
          n
        )
      : { live: [], skipped: [] };

  const target = previous?.metadata.roster.find(
    (slot) => !slot.reserve && !skipped.includes(slot.slot)
  );

  const decisive = decisiveRound(view, previous);

  if (open.length && n > 1) {
    return {
      targets:
        target && !decisive
          ? open.flatMap((name) => {
              const slot = savedSlot(view, round, name);

              return slot ? [{ ...slot, reserve: false }] : [];
            })
          : roster.targets,
      narrowed: false,
      coverage: target && !decisive ? "open" : "full",
      skipped,
    };
  }

  return {
    targets: target && !decisive ? [target] : roster.targets,
    narrowed: !!target && !decisive,
    skipped,
  };
};

// SECTION: Generation start

// Accepted findings that no reviewer has checked yet: accepted after the latest round that reviewed a target.
const acceptedSinceReview = (view: RoundView) => {
  const window = latestSubstantive(view)?.metadata.startSeq;

  if (window === undefined) {
    return [];
  }

  return acceptedFindings(
    rulingRows(view.env),
    view.env.review,
    view.prior.flatMap((value) => value.findings),
    window
  ).map(({ finding }) => finding);
};

// NOTE: a failed diff never refuses the round; the diff only adds context, and every gate still holds without it.
const interRoundDiff = async (
  { env: { kind, deps, directory }, n, dir }: RoundView,
  captured: Capture,
  confirmationOnlyRound: boolean
): Promise<{ text: string; patch?: string }> => {
  if (confirmationOnlyRound) {
    return { text: UNCHANGED_TARGET };
  }

  try {
    const previous = readRound(reviewRoundDirectory(directory, n - 1));

    if (!previous) {
      return { text: "unavailable." };
    }

    if (kind === "code") {
      return {
        text:
          label(previous.target) === label(captured.target)
            ? UNCHANGED_TARGET
            : `\`git diff ${label(previous.target)} ${label(captured.target)}\``,
      };
    }

    const before = reviewerInputPath(directory, n - 1);
    const after = reviewerInputPath(directory, n);

    if (!fs.existsSync(before) || !fs.existsSync(after)) {
      return { text: "unavailable." };
    }

    if (fs.readFileSync(before).equals(fs.readFileSync(after))) {
      return { text: UNCHANGED_TEXT };
    }

    const result = await inputDiff(deps, directory, before, after);

    if (!result.ok || !result.changed) {
      return { text: "unavailable." };
    }

    const file = path.resolve(dir, "inter-round.diff");
    fs.writeFileSync(file, result.stdout);

    return {
      text: `\`${file}\` (unified diff of the governed text)`,
      patch: result.stdout,
    };
  } catch {
    return { text: "unavailable." };
  }
};

// Code reads its captured range; a document reads the governed-text diff, which only round 2 and later have.
const saveDiffPacket = async (
  {
    env: { deps, manifest, session, artifact },
    priorTargets,
    n,
    dir,
  }: RoundView,
  generation: number,
  captured: Capture,
  patch: string | undefined
) => {
  const previous = priorTargets[n - 1];
  const since = previous === undefined ? undefined : headOf(previous);

  const packet = await diffPacket({
    deps,
    root: canonical(manifest.repositoryRoot),
    session,
    source:
      typeof captured.target === "string"
        ? { artifact: captured.artifactPath ?? artifact, patch }
        : {
            cwd: captured.cwd,
            ...captured.target,
            ...(since !== undefined && { since }),
          },
  });

  if (packet !== "") {
    writeAtomic(
      reviewPacketFile(reviewGenerationDirectory(dir, generation)),
      packet
    );
  }
};

// oxlint-disable-next-line eslint/complexity -- generation start branches per rerun state, replacement targets, and coverage narrowing.
const startGeneration = async (
  view: RoundView,
  roundState: RoundState,
  generation: number,
  captured: Capture
) => {
  const {
    ctx,
    session,
    manifest,
    deps,
    kind,
    level,
    review,
    roster,
    overrides,
    modelPlatform,
    directory,
  } = view.env;

  const {
    admitted,
    n,
    cap1,
    dir,
    roundFile,
    priorTargets,
    confirmationRounds,
    contextMapFile,
  } = view;

  const rerun = isRerunRound(view);

  const { targets, narrowed, coverage, skipped } = replacement(
    view,
    roundState.round
  );

  for (const slot of skipped ?? []) {
    roundState.grantWarnings.add(`${slot} skipped (dead-cli-breaker)`);
  }

  const requests = rejectionStates(view.env)
    .filter((state) => state.state === "pending")
    .map((state) =>
      rejectionRequest({
        ...state.request,
        target: captured.target,
        spec: captured.spec,
      })
    );

  const previousRound =
    n > 1
      ? confirmationRounds.find((value) => value.metadata.round === n - 1)
      : undefined;

  // The fast path needs the captured identity the previous round reviewed; a
  // rerun, coverage grant, accepted MUST or moved target keeps the standard prompt.
  const confirmationOnlyRound =
    n > 1 &&
    !rerun &&
    !coverage &&
    requests.length > 0 &&
    !acceptedSeverities(view, latestSubstantive(view)).includes("MUST") &&
    previousRound !== undefined &&
    sameReviewCapture(previousRound.metadata, captured);

  let scope = "Full review";

  // What changed since round n-1: code names the given paths, a document its changed headings; "" when no heading changed.
  const changedSincePrevious = (codePaths: readonly string[]) => {
    if (kind === "code") {
      return `changed paths: ${codePaths.join(", ")}`;
    }

    const snapshot = targetSnapshotFile(reviewRoundDirectory(directory, n - 1));

    const headings =
      captured.source !== undefined && fs.existsSync(snapshot)
        ? changedHeadings(fs.readFileSync(snapshot, "utf-8"), captured.source)
        : [];

    return headings.length ? `changed: ${headings.join(", ")}` : "";
  };

  if (confirmationOnlyRound) {
    scope = `Re-review round ${n} (confirmation-only) — comparison: ${label(present(priorTargets[n - 1], "the previous round target"))}..${label(captured.target)}`;
  } else if (rerun && !coverage) {
    const comparison =
      typeof captured.target === "string"
        ? captured.target
        : `${baseOf(captured.target)}..${label(captured.target)}`;

    const changed = changedSincePrevious(captured.changed);

    scope += ` — ${changed ? `${changed}; ` : ""}comparison: ${comparison}`;
  } else if (coverage) {
    scope = `Re-review round ${n} (coverage) — changed paths: ${captured.changed.join(", ")}; comparison: ${String(baseOf(captured.target))}..${label(captured.target)}`;
  } else if (n > 1) {
    const changed = changedSincePrevious(
      kind === "code"
        ? await gitPaths(deps, manifest.repositoryRoot, [
            "diff",
            "--name-only",
            "-z",
            label(present(priorTargets[n - 1], "the previous round target")),
            label(captured.target),
          ])
        : []
    );

    scope = `Re-review round ${n} (full) — ${changed ? `${changed}; ` : ""}comparison: ${label(present(priorTargets[n - 1], "the previous round target"))}..${label(captured.target)}`;
  } else if (kind === "code") {
    const comparison = `${String(baseOf(captured.target))}..${String(
      headOf(captured.target)
    )}`;

    scope += ` — changed paths: ${captured.changed.join(
      ", "
    )}; comparison: ${comparison}`;
  }

  // Narrowing reads the previous round's own findings: a MUST accepted there, or a SHOULD accepted before the cap, keeps the full roster.
  if (narrowed && !confirmationOnlyRound) {
    scope = scope.replace("(full)", "(narrowed)");
  }

  // A confirmation request names its source slot, which the round must still hold from its original run.
  const savedSourceOf = (source: string) => {
    const saved = savedSlot(view, roundState.round, source);

    if (!saved) {
      throw new ToolError(
        4,
        "review-confirmation-required",
        `Missing original reviewer slot ${source}`
      );
    }

    return saved;
  };

  const unstaffedReserves = (staffed: readonly RosterSlot[]) =>
    roster.reserves.filter(
      (reserve) => !staffed.some((slot) => slot.slot === reserve.slot)
    );

  let slots: RosterSlot[];

  if (confirmationOnlyRound) {
    // Only the assigned source slots and configured reserves are staffed; the
    // reserves answer the source slot's own prompt when that slot fails.
    const resolved: RosterSlot[] = [];

    for (const source of new Set(
      requests.flatMap((request) => request.sourceSlots)
    )) {
      const saved = savedSourceOf(source);

      if (!resolved.some((slot) => slot.slot === source)) {
        resolved.push({ ...saved, reserve: false });
      }
    }

    slots = [...resolved, ...unstaffedReserves(resolved)];
  } else {
    slots = [...targets, ...unstaffedReserves(targets)];

    for (const request of requests) {
      for (const source of request.sourceSlots) {
        if (!slots.some((slot) => slot.slot === source && !slot.reserve)) {
          const saved = savedSourceOf(source);

          const existing = slots.findIndex((slot) => slot.slot === source);

          if (existing !== -1) {
            slots.splice(existing, 1);
          }

          slots.push({ ...saved, reserve: false });
        }
      }
    }
  }

  // The roster saved here also feeds `launchAs` and findings attribution, so one step grants every staffed slot.
  slots = slots.map((slot) => {
    const granted = { ...slot };

    if (overrides.effort !== undefined) {
      granted.effort = overrides.effort;
    }

    if (overrides.model !== undefined) {
      if (slot.platform === modelPlatform) {
        granted.model = overrides.model;
      } else {
        roundState.grantWarnings.add(
          `--model not applied to ${slot.slot}: it is not on ${String(modelPlatform)}`
        );
      }
    }

    return granted;
  });

  const contextMapPath =
    contextMapFile !== undefined && fs.existsSync(contextMapFile)
      ? contextMapFile
      : undefined;

  const pinsFlag: unknown = ctx.values["pins"];

  const value: Round = {
    round: n,
    generation,
    cap: cap1,
    level,
    pins: typeof pinsFlag === "string" ? pinsFlag : null,
    roster: slots,
    requests,
    rulingSnapshot: rulingSnapshot(view),
    scope,
    ...(confirmationOnlyRound && { confirmationOnly: true }),
    startSeq: view.env.cache.fold().lastSeq,
    spec: captured.spec,
    target: captured.target,
    ...(narrowed && !confirmationOnlyRound && { narrowed: true as const }),
    ...(contextMapPath !== undefined && { contextMapPath }),
    ...(captured.artifactPath !== undefined && {
      artifactPath: captured.artifactPath,
    }),
    ...(captured.artifacts && { artifacts: captured.artifacts }),
    ...(roster.underfill && { underfill: roster.underfill }),
    ...(coverage && { coverage }),
    ...(admitted.coverage?.state === "readable" &&
      admitted.coverage.use && { coverageUse: admitted.coverage.use }),
  };

  if (!slots.some((entry) => !entry.reserve)) {
    throw new ToolError(4, "level-unapproved", noReviewer(view.env));
  }

  // The reviewer input is governed text only; artifactHash and review identity keep the original artifact.
  if (isArtifactReviewKind(kind) && captured.source !== undefined) {
    writeReviewerInput(directory, n, captured.source);
  }

  let patch: string | undefined;

  if (n > 1) {
    const since = await interRoundDiff(view, captured, confirmationOnlyRound);
    ({ patch } = since);
    const acceptedSince = acceptedSinceReview(view);

    // A confirmation-only round renders no packet, so it builds none.
    const packet = confirmationOnlyRound
      ? []
      : await reviewerPacket({
          ...(kind === "plan" &&
            captured.source !== undefined && {
              planned: plannedNewPaths(captured.source),
            }),
          deps,
          root: canonical(manifest.repositoryRoot),
          session,
          patch: since.patch,
          fold: view.env.cache.fold(),
          review,
          findings: acceptedSince,
        });

    value.interRound = {
      diff: since.text,
      accepted: acceptedSince.map(({ id, locus }) => ({ id, locus })),
      ...(packet.length > 0 && { packet }),
    };
  }

  fs.mkdirSync(reviewGenerationDirectory(dir, generation), {
    recursive: true,
  });
  writeRoundSnapshots(dir, kind, captured);

  if (!confirmationOnlyRound) {
    await saveDiffPacket(view, generation, captured, patch);
  }

  atomic(roundFile, value);
  view.env.cache.invalidate();

  return value;
};

// The artifact lints against its bound governing artifacts before any snapshot or reviewer launch.
const assertLint = ({ kind, cache, artifact, manifest }: ReviewRoundEnv) => {
  if (!isArtifactReviewKind(kind)) {
    return;
  }

  const fold = cache.fold();
  const bind = latest(fold, "bind");

  const { errors } = lintArtifact(artifact, {
    repositoryRoot: manifest.repositoryRoot,
    fold,
    ...(bind && { bind }),
  });

  if (errors.length) {
    throw new ToolError(4, "lint-errors", JSON.stringify(errors));
  }
};

const supersede = async (
  view: RoundView,
  roundState: RoundState,
  captured: Capture
) => {
  const { session, deps } = view.env;
  const { dir, pendingFile, confirmationRounds } = view;
  assertLint(view.env);

  const staffed =
    replacement(view, roundState.round).targets.some((slot) => !slot.reserve) ||
    rejectionStates(view.env)
      .filter((state) => state.state === "pending")
      .some((state) =>
        state.request.sourceSlots.some((source) =>
          confirmationRounds.some((confirmation) =>
            confirmation.metadata.roster.some((slot) => slot.slot === source)
          )
        )
      );

  if (!staffed) {
    throw new ToolError(4, "level-unapproved", noReviewer(view.env));
  }

  const previousGeneration = present(
    roundState.round,
    "the review round"
  ).generation;

  const pending = readStoredJson<Finalized>(pendingFile);

  if (pending) {
    await withLedger(session, deps, async (tx) => {
      for (const escalation of pending.escalations) {
        // oxlint-disable-next-line typescript/no-base-to-string -- record data fields are schema-validated scalars; stringification renders their scalar text.
        if (String(escalation.data["id"]).startsWith("rejection:")) {
          continue;
        }

        if (!tx.fold.records.some((row) => row.key === escalation.key)) {
          continue;
        }

        const id: unknown = escalation.data["id"];
        // oxlint-disable-next-line eslint/no-await-in-loop -- iterations share mutable orchestration state and control flow; sequential execution is by design.
        await tx.append({
          kind: "escalation",
          by: "tool",
          key: `${escalation.key}:superseded`,
          data: {
            id,
            state: "resolved",
            summary: "superseded: target moved",
          },
        });
      }
    });
    fs.rmSync(pendingFile, { force: true });
  }

  carryCheckoutBaseline(dir, previousGeneration);
  roundState.round = await startGeneration(
    view,
    roundState,
    previousGeneration + 1,
    captured
  );
  // A change made before target movement reaches a later compare: a carried
  // baseline also lists the target's own change, which the orchestrator explains.
};

/** Starts generation 1, supersedes a moved round or keeps the saved one; returns the round this call runs. */
const chooseRound = async (
  view: RoundView,
  roundState: RoundState,
  current: Capture
) => {
  const { overrides } = view.env;
  const { round } = roundState;
  const hadPending = fs.existsSync(view.pendingFile);

  if (!round) {
    if (!hadPending) {
      assertLint(view.env);
    }

    roundState.round = await startGeneration(view, roundState, 1, current);
  } else if (roundMoved(round, current, rulingSnapshot(view))) {
    await supersede(view, roundState, current);

    if (hadPending) {
      throw new ToolError(
        4,
        "target-moved",
        "Review target moved during finalization"
      );
    }
  } else if (overrides.model !== undefined || overrides.effort !== undefined) {
    roundState.grantWarnings.add(
      `${[
        overrides.model !== undefined && "--model",
        overrides.effort !== undefined && "--effort",
      ]
        .filter(Boolean)
        .join(" and ")} ignored: the saved round keeps its roster`
    );
  }

  return present(roundState.round, "the review round");
};

// Plan and design reviewers read governed text only; a resumed round reuses the same path and bytes.
const reviewerArtifactFor = (
  { kind, artifact, directory }: ReviewRoundEnv,
  n: number,
  current: Capture
) => {
  if (!isArtifactReviewKind(kind)) {
    return artifact;
  }

  const inputPath = reviewerInputPath(directory, n);

  if (!fs.existsSync(inputPath)) {
    if (current.source === undefined) {
      throw new ToolError(
        2,
        "review-failed",
        `Cannot write reviewer input ${inputPath}: missing source`
      );
    }

    writeReviewerInput(directory, n, current.source);
  }

  return inputPath;
};

// SECTION: Enclosing symbols

/** Marks each code finding with its enclosing declaration, read from the round head the reviewers saw; a finding keeps no symbol when its file is missing there, unreadable or without a listed declaration. */
const captureSymbols = async (
  deps: CliDeps,
  cwd: string,
  target: ReviewTarget,
  findings: readonly RoundFinding[]
) => {
  const head = headOf(target);
  const sources = new Map<string, string | undefined>();

  if (head === undefined) {
    return;
  }

  for (const finding of findings) {
    const [, file, line] =
      /^(?<cap1>.+):L(?<cap2>\d+)$/u.exec(finding.locus) ?? [];

    if (file === undefined || line === undefined) {
      continue;
    }

    if (!sources.has(file)) {
      try {
        // oxlint-disable-next-line eslint/no-await-in-loop -- each path reads once, in finding order.
        const shown = await git(
          deps,
          cwd,
          ["show", `${head}:${file}`],
          readOnlyEnv()
        );

        sources.set(file, shown.exit === 0 ? shown.stdout : undefined);
      } catch {
        // NOTE: a failed read only costs the symbol; the whole-file key still groups the finding.
        sources.set(file, undefined);
      }
    }

    const source = sources.get(file);

    const symbol =
      source === undefined
        ? undefined
        : enclosingSymbol(file, source, Number(line));

    if (symbol !== undefined) {
      finding.symbol = symbol;
    }
  }
};

// SECTION: Finding units

const computeUnits = (view: RoundView, round: Round, value: Finalized) => {
  const { kind, review, directory } = view.env;
  const { n, prior } = view;
  const rows = rulingRows(view.env);

  const units = Array.from({ length: n }, (_, i) => {
    const number = i + 1;

    const saved =
      number === n ? value : prior.find((item) => item.round === number);

    const metadata =
      number === n ? round : readRound(reviewRoundDirectory(directory, number));

    let text: string | undefined;

    if (kind !== "code") {
      try {
        text = fs.readFileSync(reviewerInputPath(directory, number), "utf-8");
      } catch (error) {
        if (nodeErrorCode(error) !== "ENOENT") {
          throw error;
        }
      }
    }

    return {
      findings: saved?.findings ?? [],
      ...(!(text === undefined) && { text }),
      startSeq: metadata?.startSeq ?? 0,
    };
  });

  return findingUnits({
    kind,
    round: n,
    rounds: units.map((unit, i) => {
      // A round's own findings have no rulings yet, so they keep their reviewer severity.
      const next = units[i + 1];

      return {
        ...unit,
        findings: unit.findings.map((finding) => ({
          ...finding,
          must:
            gatingSeverity(
              finding,
              next === undefined
                ? []
                : findingRulings(rows, review, finding.id).filter(
                    (row) => row.seq <= next.startSeq
                  )
            ) === "MUST",
        })),
      };
    }),
    ruling: (id, seq) => {
      const row = rows.findLast(
        (candidate) =>
          candidate.seq <= seq &&
          candidate.data["subject"] === reviewSubject(review, id)
      );

      const ruling: unknown = row?.data["ruling"];

      return typeof ruling === "string" ? ruling : undefined;
    },
  });
};

const markUnits = (view: RoundView, round: Round, value: Finalized) => {
  value.units = computeUnits(view, round, value);

  const stepBack = stepBackMark({
    round: view.n,
    units: value.units,
    cause: value.cause,
    total: value.findings.length,
  });

  if (stepBack) {
    value.stepBack = stepBack;
  }
};

// SECTION: Fan-out

/** The chosen round and what every later phase reports with it. */
interface RoundLaunch {
  round: Round;
  current: Capture;
  reviewerArtifact: string;
  fanoutDir: string;
  warningPrefix: string;
  warningValue: { warning?: string };
  ignoredFailureReports: string[];
}

/** Launches or resumes the reviewers; a native descriptor returns the pending result, and a moved target or ruling supersedes and refuses. */
// oxlint-disable-next-line eslint/complexity -- fan-out branches per prompt kind, reply validation, target move and native pending.
const fanOutRound = async (
  view: RoundView,
  roundState: RoundState,
  launch: RoundLaunch,
  observeRecovery: ((replies: readonly SlotOutcome[]) => void) | undefined
) => {
  const {
    ctx,
    session,
    manifest,
    deps,
    kind,
    review,
    pins,
    roster,
    directory,
    target,
    requested,
    cache,
  } = view.env;

  const { n, dir, settled } = view;

  const {
    round,
    current,
    reviewerArtifact,
    fanoutDir,
    warningPrefix,
    warningValue,
    ignoredFailureReports,
  } = launch;

  const nativeFailures = ctx.nativeFailures ?? [];

  const bind = latest(cache.fold(), "bind");
  const requestsBySlot = new Map<string, RejectionRequest[]>();

  for (const request of round.requests ?? []) {
    for (const slot of request.sourceSlots) {
      requestsBySlot.set(slot, [...(requestsBySlot.get(slot) ?? []), request]);
    }
  }

  const targets = round.roster.filter((entry) => !entry.reserve);
  const confirmationRound = round.confirmationOnly === true;

  const interRound = round.interRound ? { interRound: round.interRound } : {};

  // Decisions use the round's own start: a re-entered round keeps the list it first received.
  const decisions = userDecisions(cache.fold().records, review, round.startSeq);

  // A plan or code review attaches the design increment its plan pins; other rounds and unbound plans omit it.
  const read = repositoryReader(manifest.repositoryRoot);

  const boundPlan = bind?.data["plan"];

  let planSource: string | null = null;

  if (kind === "plan") {
    planSource = current.source ?? null;
  } else if (typeof boundPlan === "string") {
    planSource = read(boundPlan);
  }

  const designContext =
    kind === "design"
      ? ""
      : designContextSection(planSource, read, bind?.data["design"]);

  const packet = readTextIfPresent(reviewPacketFile(fanoutDir)) ?? "";

  const prompt = (slot: RosterSlot) => {
    const planPath =
      typeof bind?.data["plan"] === "string" && bind.data["plan"] !== ""
        ? path.resolve(manifest.repositoryRoot, textValue(bind.data["plan"]))
        : undefined;

    if (confirmationRound) {
      return confirmationPrompt(kind, {
        ...interRound,
        skillRoot: deps.skillRoot,
        readTemplate: cache.template,
        spec: round.spec,
        artifact: reviewerArtifact,
        target: round.target,
        cwd: current.cwd,
        scope: round.scope,
        taskSummary: current.taskSummary,
        ...(planPath !== undefined && { planPath }),
        requests: requestsBySlot.get(slot.slot) ?? [],
        settled: decisions,
      });
    }

    const position = targets.findIndex((entry) => entry.slot === slot.slot);

    return reviewPrompt(kind, {
      skillRoot: deps.skillRoot,
      spec: round.spec,
      artifact: reviewerArtifact,
      scope: round.scope,
      taskSummary: current.taskSummary,
      ...(round.contextMapPath !== undefined && {
        contextMapPath: round.contextMapPath,
      }),
      ...(planPath !== undefined && { planPath }),
      designContext,
      diffPacket: packet,
      readTemplate: cache.template,
      settled: [...settled, ...decisions],
      ...interRound,
      requests: requestsBySlot.get(slot.slot) ?? [],
      rotation: position === -1 ? 0 : position,
      round: round.round,
      native: slot.native,
    });
  };

  const validate = (text: string, logicalSlot: string): Validation => {
    const parsed = parseReport({
      kind,
      source: logicalSlot,
      text,
      expectedRequests: requestAliases(requestsBySlot.get(logicalSlot) ?? []),
    });

    if (parsed.ok) {
      return { ok: true };
    }

    if (parsed.failure.kind === "blocked") {
      const blocked = failureReasonEvidence(parsed.failure.detail.trim());

      return {
        ok: false,
        cls: "blocked",
        reason: `blocked: ${blocked.reason}`,
        blocked,
      };
    }

    const cls =
      parsed.failure.kind === "uncovered-scope"
        ? "no-report"
        : parsed.failure.kind;

    return {
      ok: false,
      cls,
      reason: `${parsed.failure.kind}: ${parsed.failure.detail}`,
    };
  };

  // NOTE: the entry precedes the failed slot file; coverage state reads a failed file without an entry as unreadable.
  const onFailed = (slot: string, outcome: { cls: string }) => {
    appendAttempt(reviewGenerationDirectory(dir, round.generation), {
      slot,
      seq: cache.fold().lastSeq,
      wholeTarget: isWholeTargetRound(round),
      outcome: outcome.cls,
    });
    cache.invalidate();
  };

  // Fail open: a missing directory only sends each launch to its per-attempt spill file.
  const spillDir = path.join(directory, "spill");

  try {
    fs.mkdirSync(spillDir, { recursive: true });
  } catch {
    // The runner falls back to `${logPath}.spill.md`.
  }

  // A call that launches no voice, runs no CLI and consumes no reply reuses
  // the pre-fan-out capture: nothing ran that could move the target.
  const fingerprintBefore = fanoutFingerprint(fanoutDir);

  const wrapUp = resolveWrapUp(
    ctx.phases[kind === "code" ? "code-review" : "plan-review"],
    round.level
  );

  // A confirmation-only voice continues the session that round n-1 left in its source slot.
  const previousDir = reviewRoundDirectory(directory, n - 1);

  const previousGeneration = confirmationRound
    ? readRound(previousDir)?.generation
    : undefined;

  const priorSessions: Record<string, PriorSession> = {};

  if (previousGeneration !== undefined) {
    for (const slot of requestsBySlot.keys()) {
      const prior = priorSlotSession(previousDir, previousGeneration, slot);

      if (prior) {
        priorSessions[slot] = prior;
      }
    }
  }

  const replies = await fanOutComplete(
    {
      dir: fanoutDir,
      slots: round.roster,
      prompt,
      validate,
      cwd: current.cwd,
      sessionRoot: session,
      spillDir,
      round: { review, round: round.round },
      pinsBypass: Boolean(pins),
      priorSessions,
      ...(wrapUp && { wrapUp }),
      onFailed,
      nativeFirstPlatforms: roster.nativeFirstPlatforms,
      nativeFailures,
      onIgnoredReport: (attempt) => {
        ignoredFailureReports.push(attempt);
      },
    },
    deps
  );

  cache.invalidate();
  observeRecovery?.(replies);

  const captured =
    fanoutFingerprint(fanoutDir) === fingerprintBefore
      ? current
      : await captureTarget(view.env);

  if (roundMoved(round, captured, rulingSnapshot(view))) {
    await supersede(view, roundState, captured);
    throw new ToolError(
      4,
      "target-moved",
      "Review target or ruling moved during fan-out"
    );
  }

  // fanOut never returns a fallback marker, so every native here is launchable.
  const native = replies.filter(
    (reply): reply is Extract<SlotOutcome, { state: "native" }> =>
      reply.state === "native"
  );

  if (native.length) {
    // A round that returns a native descriptor saves a baseline of each
    // compared directory before native launch, keeping any existing file.
    // Every native descriptor triggers the change check, including
    // native-only voices, which run under the same role write scope.
    const { dirs: baselineDirs } = comparedDirsFor(
      session,
      manifest.repositoryRoot,
      current.cwd,
      target,
      requested
    );

    await writeBaselineIfMissing(
      dir,
      round.generation,
      baselineDirs,
      session,
      deps
    );

    const state = blockedStateFor(directory, n);
    const notice = blockedNotice(state.blocked, state.blockers);

    const wave = cliWaveState(fanoutDir);
    const fallbacks = fallbacksOf(fanoutDir);

    return {
      nativePending: {
        ok: false,
        exit: 4,
        reason: "native-pending",
        value: {
          review,
          round: n,
          pending: native,
          ...warningValue,
          ...(wave !== undefined && { cliWave: wave }),
          ...(fallbacks.length && { fallbacks }),
          ...(ignoredFailureReports.length && { ignoredFailureReports }),
          ...(state.blocked.length && { blocked: publicBlocked(state) }),
          ...(state.blockers.length && { blockers: state.blockers }),
          ...(round.underfill && { underfill: round.underfill }),
        },
        summary: summaryWithItems(
          `${warningPrefix}review ${review}: ${nativePendingNote(
            native.length,
            wave
          )}${notice ? `; ${notice}` : ""}${fallbackNote(fallbacks)}${underfillNote(round)}`,
          nativeSummaryItems(native)
        ),
      },
    } as const;
  }

  return { replies, captured } as const;
};

// SECTION: Settle and finalize

/** Compares the checkout, finalizes the replies into the pending findings with the round cause, and saves them. */
// oxlint-disable-next-line eslint/complexity -- settling branches per all-failed state, integration target, checkout report and round cause scope.
const settleRound = async (
  view: RoundView,
  launch: RoundLaunch,
  replies: readonly SlotOutcome[],
  captured: Capture
) => {
  const {
    session,
    manifest,
    deps,
    kind,
    review,
    artifact,
    target,
    requested,
    directory,
  } = view.env;

  const { n, dir, prior, priorTargets, confirmationRounds, pendingFile } = view;

  const { round, ignoredFailureReports } = launch;

  // A capture or compare failure never blocks finalization: it keeps all
  // replies and reports repositoryCheck. Runs after the existing same check,
  // so target-moved wins.
  const { dirs: compareDirs, absentWorktree } = comparedDirsFor(
    session,
    manifest.repositoryRoot,
    captured.cwd,
    target,
    requested
  );

  const checkout = {
    ...(await compareForRound(
      dir,
      round.generation,
      compareDirs,
      session,
      absentWorktree,
      deps
    )),
    asOfSeq: view.env.cache.fold().lastSeq,
  };

  // An all-failed open-only or narrowed integration round finalizes as used, so its open slots get a whole-target rerun; a full-roster round keeps its number.
  if (
    !replies.some((reply) => reply.state === "done") &&
    round.coverage !== "open" &&
    !(review === INTEGRATION_REVIEW && round.narrowed === true)
  ) {
    const state = blockedStateFor(directory, n);
    const notice = blockedNotice(state.blocked, state.blockers);

    const changedPaths = (checkout.repositoryChanges ?? [])
      .flatMap((entry) => entry.paths)
      .toSorted();

    const changedSuffix = changedPaths.length
      ? `; repository changes: ${changedPaths.join(", ")}`
      : "";

    const checkSuffix = checkout.repositoryCheck
      ? `; repository check unavailable: ${checkout.repositoryCheck.reason}`
      : "";

    const ignoredSuffix = ignoredFailureReports.length
      ? `; ignored reports: ${ignoredFailureReports.join(", ")}`
      : "";

    const failedSummary = `${
      notice ? `${notice}; ` : ""
    }Every review slot failed${underfillNote(round)}${changedSuffix}${
      checkSuffix
    }${ignoredSuffix}`;

    try {
      writeCheckoutReport(dir, round.generation, checkout);
    } catch (error) {
      throw new ToolError(
        2,
        "review-failed",
        `${failedSummary}; checkout report unavailable: ${errorMessage(error)}`
      );
    }

    throw new ToolError(2, "review-failed", failedSummary);
  }

  const changedSince: Record<number, string[]> = {};
  const owners: Record<string, string[]> = {};

  if (target === "integration") {
    for (const [number, priorTarget] of Object.entries(priorTargets)) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- iterations share mutable orchestration state and control flow; sequential execution is by design.
      changedSince[Number(number)] = await gitPaths(
        deps,
        manifest.repositoryRoot,
        ["diff", "--name-only", "-z", label(priorTarget), label(round.target)]
      );
    }

    const plan = loadPlan(view.env.cache.fold(), manifest);

    for (const task of plan.tasks) {
      owners[task.id] = ownedPaths(plan, task.id);
    }
  }

  const pending: Finalized = finalizeRound({
    review,
    round: n,
    generation: round.generation,
    cap: round.cap,
    level: round.level,
    startSeq: round.startSeq,
    replies,
    prior,
    priorTargets,
    changedSince,
    owners,
    escalationRecords: view.env.cache
      .fold()
      .records.filter((row) => row.kind === "escalation"),
    rulings: rulingRows(view.env),
    kind,
    artifact,
    target: round.target,
    requests: round.requests ?? [],
    confirmationRounds,
    spec: round.spec,
    roster: round.roster,
    ...(checkout.repositoryChanges && {
      repositoryChanges: checkout.repositoryChanges,
    }),
    ...(checkout.repositoryCheck && {
      repositoryCheck: checkout.repositoryCheck,
    }),
  });

  try {
    writeCheckoutReport(dir, round.generation, checkout);
  } catch {
    void 0;
    // Best effort; findings.json already carries the report.
  }

  const wrapUps = wrapUpsOf(reviewGenerationDirectory(dir, round.generation));

  if (Object.keys(wrapUps).length) {
    pending.wrapUps = wrapUps;
  }

  if (n >= 2) {
    let scope: RoundCauseScope = "standard";

    if (round.confirmationOnly === true) {
      scope = "confirmation";
    } else if (round.coverage) {
      scope = "coverage";
    }

    pending.cause = roundCause({
      scope,
      findings: pending.findings,
      ...(pending.omitted && { omitted: pending.omitted }),
      replies,
    });
  }

  if (kind === "code") {
    await captureSymbols(deps, captured.cwd, round.target, pending.findings);
  }

  // The finalized findings copy carries the same durable report identity as
  // the per-generation checkout report, so one per-report decision closes
  // both copies.
  markUnits(view, round, pending);
  atomic(pendingFile, { ...pending, asOfSeq: checkout.asOfSeq });
  await deps.hook?.("review:after-pending");
  view.env.cache.invalidate();

  return pending;
};

// SECTION: Publish and summary

/** Re-checks the ruling and target, appends the escalations and publishes findings.md, rulings.json and findings.json. */
const publishRound = async (
  view: RoundView,
  roundState: RoundState,
  round: Round,
  pending: Finalized
) => {
  const { session, deps, review } = view.env;
  const { n, dir, pendingFile } = view;

  if (pending.units === undefined || pending.units === null) {
    markUnits(view, round, pending);
    atomic(pendingFile, pending);
  }

  if (round.rulingSnapshot !== rulingSnapshot(view)) {
    await supersede(view, roundState, await captureTarget(view.env));
    throw new ToolError(
      4,
      "target-moved",
      "Review ruling moved during finalization"
    );
  }

  const finalCapture = await captureTarget(view.env);

  if (roundMoved(round, finalCapture, rulingSnapshot(view))) {
    await supersede(view, roundState, finalCapture);
    throw new ToolError(
      4,
      "target-moved",
      "Review target or ruling moved during finalization"
    );
  }

  await withLedger(session, deps, async (tx) => {
    for (const escalation of pending.escalations) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- iterations share mutable orchestration state and control flow; sequential execution is by design.
      await tx.append(escalation);
    }
  });
  await deps.hook?.("review:after-append");
  view.env.cache.invalidate();

  const relativeDir = toPosixPath(path.relative(session, dir));

  const findingsFile = `${relativeDir}/findings.md`;

  const rulings = rulingsTemplate(
    review,
    n,
    pending.findings,
    pending.stepBack
  );

  // A round with nothing to rule writes no rulings file.
  const rulingsFile = rulings.length
    ? `${relativeDir}/rulings.json`
    : undefined;

  writeAtomic(
    path.join(session, findingsFile),
    renderFindingsFile(pending.findings)
  );

  if (rulingsFile !== undefined) {
    atomic(path.join(session, rulingsFile), rulings);
  }

  renameRetrying(pendingFile, reviewFindingsFile(dir));
  view.env.cache.invalidate();

  return { findingsFile, rulingsFile };
};

// oxlint-disable-next-line eslint/complexity -- the summary adds one optional field or suffix per round outcome.
const roundResult = (
  view: RoundView,
  launch: RoundLaunch,
  pending: Finalized,
  { findingsFile, rulingsFile }: Awaited<ReturnType<typeof publishRound>>
) => {
  const { session, manifest, kind, review, cap, directory } = view.env;
  const { n, dir } = view;
  const { round, warningPrefix, warningValue, ignoredFailureReports } = launch;

  const counts = (severity: string) =>
    pending.findings.filter((finding) => finding.severity === severity).length;

  const recurrences = pending.findings.filter(
    (finding) => finding.recurrence
  ).length;

  const fixInduced = pending.findings.filter(
    (finding) => finding.origin === "fix-induced"
  ).length;

  const omittedCount = pending.omitted?.length ?? 0;
  const replyWarnings = pending.warnings ?? [];

  const file = reviewFindingsFile(dir);
  let findingsSectionReason: string | undefined;

  const findings = isArtifactReviewKind(kind)
    ? refreshFindingsSection(session, manifest, review, (reason) => {
        findingsSectionReason = reason;
      })
    : null;

  const state = blockedStateFor(directory, n);
  const blockedSummary = blockedNotice(state.blocked, state.blockers);

  const fallbacks = fallbacksOf(
    reviewGenerationDirectory(dir, round.generation)
  );

  const bySeverity = SEVERITIES.flatMap((severity) =>
    pending.findings.filter((finding) => finding.severity === severity)
  );

  const unresolved = bySeverity.filter((finding) =>
    isUnresolvedLocus(finding.locus)
  );

  // Advisory only: reporting a boundary opens no escalation and grants no round.
  const { budget } = admission(
    session,
    view.env.cache.fold(),
    review,
    cap,
    view.env.cache.rejections()
  );

  const changedPaths = (pending.repositoryChanges ?? [])
    .flatMap((entry) => entry.paths)
    .toSorted();

  const changedSuffix = changedPaths.length
    ? `, repository changes: ${changedPaths.join(", ")}`
    : "";

  const checkSuffix = pending.repositoryCheck
    ? `, repository check unavailable: ${pending.repositoryCheck.reason}`
    : "";

  const countsAndFiles = ` round ${n}/${round.cap}: ${counts("MUST")} MUST, ${counts("SHOULD")} SHOULD, ${counts("CONSIDER")} CONSIDER, ${recurrences} recurrences${omittedCount ? `, ${omittedCount} omitted` : ""}, ${renderBudget(budget)}, ${pending.failed.length} failed slots${unresolved.length ? `, ${unresolved.length} unresolved loci` : ""}${fixInduced ? `, ${fixInduced} fix-induced` : ""}; findings ${findingsFile}${rulingsFile === undefined ? "" : `; rulings ${rulingsFile}`}`;

  // Leave room for the cap's ellipsis if the notices push the summary over budget.
  const summaryReview =
    Buffer.byteLength(
      `${warningPrefix}review ${review}${countsAndFiles}`,
      "utf-8"
    ) >
    SUMMARY_MAX_BYTES - Buffer.byteLength("…", "utf-8")
      ? clipBytes(review, 40)
      : review;

  const countsHead = `${warningPrefix}review ${summaryReview}${
    countsAndFiles
  }${blockedSummary ? `; ${blockedSummary}` : ""}${fallbackNote(fallbacks)}${underfillNote(round)}${
    replyWarnings.length ? `; warnings: ${replyWarnings.join("; ")}` : ""
  }`;

  const suffixes = changedSuffix + checkSuffix;

  const summaryHead =
    countsHead +
    hotUnitsNotice(
      pending.units,
      Buffer.byteLength(countsHead + suffixes, "utf-8"),
      pending.stepBack
    ) +
    suffixes;

  return {
    ok: true,
    exit: 0,
    value: {
      path: file,
      review,
      round: n,
      budget,
      findingsFile,
      findingsCount: pending.findings.length,
      stepBackDue: pending.stepBack !== undefined,
      ...(rulingsFile !== undefined && { rulingsFile }),
      ...warningValue,
      ...(replyWarnings.length > 0 && { warnings: replyWarnings }),
      ...(ignoredFailureReports.length && { ignoredFailureReports }),
      ...(pending.repositoryChanges && {
        repositoryChanges: pending.repositoryChanges,
      }),
      ...(pending.repositoryCheck && {
        repositoryCheck: pending.repositoryCheck,
      }),
      ...(typeof findings === "string" &&
        findings !== "" && {
          findingsSection: findings,
          ...(typeof findingsSectionReason === "string" &&
            findingsSectionReason !== "" && { findingsSectionReason }),
        }),
      ...(state.blocked.length && { blocked: publicBlocked(state) }),
      ...(state.blockers.length && { blockers: state.blockers }),
      ...(fallbacks.length && { fallbacks }),
      ...(round.underfill && { underfill: round.underfill }),
      // The summary is bounded, so only this list names every marked finding.
      ...(unresolved.length && {
        unresolvedLoci: unresolved.map(({ id, locus }) => ({ id, locus })),
      }),
    },
    summary: summaryWithItems(summaryHead, [
      ...unresolved.map(
        (finding) =>
          `${finding.id} ${finding.severity}: ${finding.locus} — ${finding.defect}`
      ),
      ...bySeverity.flatMap((finding) =>
        isUnresolvedLocus(finding.locus)
          ? []
          : [`${finding.id} ${finding.severity}: ${finding.defect}`]
      ),
    ]),
  };
};

// SECTION: Round

// The phases keep their durable order: admit, capture, choose, fan out, settle, publish.
export const runReviewRound = async (env: ReviewRoundEnv) => {
  const { ctx, deps, review, series, requested, target } = env;
  const admitted = await admit(env);

  if ("skipped" in admitted) {
    return admitted.skipped;
  }

  const n = admitted.admitted.nextRound;
  const dir = reviewRoundDirectory(env.directory, n);
  const current = await captureTarget(env);
  fs.mkdirSync(dir, { recursive: true });

  const roundState: RoundState = {
    round: readRound(dir),
    grantWarnings: new Set<string>(),
  };

  if (series && `@${baseOf(current.target)}` !== series) {
    throw new ToolError(
      4,
      "target-moved",
      "HEAD moved before worktree capture"
    );
  }

  const targetWarning =
    target === "integration" || target === "worktree"
      ? await reviewWarning(
          ctx,
          env.cache.fold(),
          requested,
          current.cwd,
          label(current.target)
        )
      : "";

  const view = readRoundView(env, admitted.admitted);
  const round = await chooseRound(view, roundState, current);

  const warning = [targetWarning, ...roundState.grantWarnings]
    .filter((notice) => notice !== "")
    .join("; ");

  const reviewerArtifact = reviewerArtifactFor(env, n, current);
  let pending = readStoredJson<Finalized>(view.pendingFile);
  const fanoutDir = reviewGenerationDirectory(dir, round.generation);

  const launch: RoundLaunch = {
    round,
    current,
    reviewerArtifact,
    fanoutDir,
    warningPrefix: warning ? `warning: ${warning}; ` : "",
    warningValue: warning ? { warning } : {},
    ignoredFailureReports: [],
  };

  const observeRecovery =
    review === INTEGRATION_REVIEW && typeof round.target !== "string"
      ? deps.recovery?.(
          ctx.values["resume-ref"],
          {
            review,
            target: round.target,
            round: n,
            generation: round.generation,
          },
          fanoutDir
        )
      : undefined;

  if (!pending) {
    if (target === "integration") {
      // The plan failing to load after fan-out would throw away every reply, so it refuses first.
      loadPlan(env.cache.fold(), env.manifest);
    }

    const fanned = await fanOutRound(view, roundState, launch, observeRecovery);

    if ("nativePending" in fanned) {
      return fanned.nativePending;
    }

    pending = await settleRound(view, launch, fanned.replies, fanned.captured);
  }

  const published = await publishRound(view, roundState, round, pending);

  return roundResult(view, launch, pending, published);
};
