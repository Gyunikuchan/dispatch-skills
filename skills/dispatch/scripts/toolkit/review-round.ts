import fs from "node:fs";
import path from "node:path";

import { errorMessage } from "../lib/fs-ext.ts";
import { isRecord } from "../lib/json.ts";
import type { Level } from "../lib/level.ts";
import {
  readTextIfPresent,
  renameRetrying,
  writeAtomic,
} from "../lib/node-fs-ext.ts";
import { lastSeq } from "../lib/session-db.ts";
import { resolveWrapUp } from "../policy/roster.ts";
import type { Pins, Roster, RosterSlot } from "../policy/roster.ts";
import { hasCleanupCheckpoint } from "./cleanup-checkpoint.ts";
import { loadRejections, rejectionRequest } from "./confirmations.ts";
import type { ConfirmationRound } from "./confirmations.ts";
import { repositoryReader } from "./contained-path.ts";
import { appendAttempt, coverageState, liveCoverageSlots } from "./coverage.ts";
import { failureReasonEvidence } from "./domain/blocker.ts";
import { enclosingSymbol } from "./domain/code-symbol.ts";
import { governedText } from "./domain/document-lint.ts";
import {
  ceilingId,
  isArtifactReviewKind,
  INTEGRATION_REVIEW,
  REJECTION_ID,
  reviewPhase,
  worktreeSeries,
} from "./domain/ids.ts";
import { changedHeadings } from "./domain/markdown-structure.ts";
import type { Settled } from "./domain/prompt.ts";
import { toPosixPath } from "./domain/relative-path.ts";
import {
  isUnresolvedLocus,
  parseCodeLocus,
  parseReport,
  requestAliases,
  slotRequests,
} from "./domain/report.ts";
import {
  acceptedFindings,
  effectiveSeverity,
  findingRulings,
  refutedRating,
  reviewRulings,
  SEVERITIES,
} from "./domain/severity.ts";
import type { ReviewKind } from "./domain/types.ts";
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
import { collectReplies, finalizeRound } from "./findings.ts";
import type { Finalized, IntegrationMoves } from "./findings.ts";
import { diffPaths, git, readOnlyEnv } from "./git.ts";
import type { CliDeps, HandlerContext } from "./handler.ts";
import { integratedTasks } from "./integration-state.ts";
import { foldLedger, withLedger } from "./ledger.ts";
import { assertLintClean } from "./lint.ts";
import { present } from "./narrow.ts";
import {
  clipBytes,
  refuse,
  summaryWithItems,
  SUMMARY_MAX_BYTES,
  ToolError,
} from "./output.ts";
import { loadPlan, ownedPaths } from "./plan-view.ts";
import {
  confirmationPrompt,
  designContextSection,
  reviewPrompt,
} from "./prompts.ts";
import { ceilingOptions, latest, rowsOf } from "./records.ts";
import type { Fold } from "./records.ts";
import {
  repositoryNotice,
  rerunGranted,
  writeRepositoryReport,
} from "./repository-reports.ts";
import { admission, renderBudget } from "./review-admission.ts";
import type { ReviewBudget } from "./review-admission.ts";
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
  isFinalizedFindings,
  isWholeTargetRound,
  priorSlotSession,
  readRound,
  readStoredAs,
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
  savedRounds,
  targetSnapshotFile,
  valueOrRefuse,
} from "./review-state.ts";
import type {
  ReviewTarget,
  Round,
  RoundFinding,
  RoundMode,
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
    latest(fold, "bind")?.data.plan !== undefined &&
    integratedTasks(fold).length > 0
  ) {
    return "implement code review targets integration, not worktree";
  }

  if (target !== "integration") {
    return "";
  }

  return (await hasCleanupCheckpoint(fold, ctx.deps, cwd, head))
    ? ""
    : "no test cleanup recorded before integration review";
};

type Rejections = ReturnType<typeof loadRejections>;

/** One `review run` call's reads. The ledger fold and the rejection states reload once `MAX(seq)` moves; templates never change during a call. A cached fold is read-only: no caller mutates it or hands it to a ledger write, which folds its own copy. */
export interface ReviewCache {
  template: (file: string) => string;
  fold: () => Fold;
  rejections: () => Rejections;
  /** Runs every write of this review's round.json or findings.json: the rejection states read both, and `MAX(seq)` does not show the write. */
  writeRound: (write: () => void) => void;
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
    writeRound: (write) => {
      write();
      rejected = undefined;
    },
  };
};

interface ReviewRoundEnv {
  ctx: HandlerContext;
  cache: ReviewCache;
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
  /** The finished rounds before this one, oldest first. */
  earlier: ConfirmationRound[];
  /** Round n - 1, when it finished. */
  previous: ConfirmationRound | undefined;
  settled: Settled[];
  contextMapFile: string | undefined;
}

/** The saved round, replaced by each supersede, the grant and skip notices that join the target warning, and the warnings of the lint that admitted it. */
interface RoundState {
  round: Round | null;
  grantWarnings: Set<string>;
  lintWarnings: string[];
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
  reviewRulings(rowsOf(cache.fold(), "ruling"), review);

const rulingSnapshot = (view: RoundView) =>
  reviewRulingSnapshot(
    view.env.review,
    view.earlier.map(({ findings }) => findings),
    rulingRows(view.env)
  );

// `settleRound` is the only writer of pending.json; the guard proves the fields that publishing keys on.
const isPending = (value: unknown): value is Finalized =>
  isFinalizedFindings(value) &&
  isRecord(value) &&
  Array.isArray(value["escalations"]);

const readPending = ({ pendingFile }: RoundView) =>
  valueOrRefuse(readStoredAs(pendingFile, isPending));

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
  const { level, review, cap, directory } = env;
  const { session, deps } = env.ctx;

  const {
    budget: admitted,
    rounds,
    openCeiling,
  } = admission(session, env.cache.fold(), review, {
    cap,
    rejections: env.cache.rejections(),
  });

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
  const { kind, review, directory, artifact } = env;
  const n = admitted.nextRound;
  const dir = reviewRoundDirectory(directory, n);

  const earlier = savedRounds(directory).flatMap(
    ({ number, round, findings }): ConfirmationRound[] => {
      const metadata = number < n ? valueOrRefuse(round) : null;
      const reported = number < n ? valueOrRefuse(findings) : null;

      return metadata && reported
        ? [{ review, metadata, findings: reported }]
        : [];
    }
  );

  const settledRulings = rulingRows(env);
  const settledRejections = rejectionStates(env);

  const settled: Settled[] = earlier.flatMap((value) =>
    value.findings.findings.flatMap((finding) => {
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
              ruling: ruling.data.ruling,
              reason: ruling.data.rationale,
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
    earlier,
    previous: earlier.find(({ metadata }) => metadata.round === n - 1),
    settled,
    // Maps are per-session, keyed by artifact basename (phase-named); code reviews never receive one because the pre-change map is stale for code.
    contextMapFile:
      kind === "code"
        ? undefined
        : path.join(
            env.ctx.session,
            path.basename(artifact).replace(/\.md$/u, ".context.md")
          ),
  };
};

// SECTION: Roster replacement

const savedSlot = (view: RoundView, round: Round | null, name: string) =>
  [
    ...view.earlier.flatMap((value) => value.metadata.roster),
    ...(round?.roster ?? []),
  ].find((slot) => slot.slot === name);

// Later rounds anchor target selection and decisive rulings to the latest substantive round.
const latestSubstantive = ({ earlier }: RoundView) =>
  earlier.findLast(({ metadata }) => metadata.mode !== "confirmation");

// The corrected severities of the findings whose latest ruling accepts them.
const acceptedSeverities = (
  view: RoundView,
  value: ConfirmationRound | undefined
) => {
  const { review } = view.env;
  const rulings = rulingRows(view.env);

  return acceptedFindings(rulings, review, value?.findings.findings ?? []).map(
    ({ finding, history }) => effectiveSeverity(finding, history)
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

const isRerunRound = ({ env: { ctx, review, cache }, n }: RoundView) =>
  n > 1 && rerunGranted(ctx.session, cache.fold(), review, n - 1);

const replacement = (view: RoundView, round: Round | null): Replacement => {
  const { ctx, review, pins, roster, directory, cache } = view.env;
  const { n } = view;

  if (pins) {
    return { targets: roster.targets, narrowed: false };
  }

  const previous = latestSubstantive(view);

  // A rerun note admits its named round + 1 at whole-target scope with every
  // logical target of the named round on its current route. Earlier findings stay
  // in `earlier`; the next round uses normal targets.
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
          ctx.session,
          coverageState(ctx.session, cache.fold(), review),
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

// SECTION: Change since the last review

// Accepted findings that no reviewer has checked yet: accepted after the latest round that reviewed a target.
const acceptedSinceReview = (view: RoundView) => {
  const window = latestSubstantive(view)?.metadata.startSeq;

  if (window === undefined) {
    return [];
  }

  return acceptedFindings(
    rulingRows(view.env),
    view.env.review,
    view.earlier.flatMap(({ findings }) => findings.findings),
    window
  ).map(({ finding }) => finding);
};

// NOTE: a failed diff never refuses the round; the diff only adds context, and every gate still holds without it.
const interRoundDiff = async (
  { env: { ctx, kind, directory }, n, dir }: RoundView,
  captured: Capture,
  mode: RoundMode
): Promise<{ text: string; patch?: string }> => {
  if (mode === "confirmation") {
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

    const result = await inputDiff(ctx.deps, directory, before, after);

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
    env: {
      ctx: { deps, manifest, session },
      artifact,
    },
    previous,
    dir,
  }: RoundView,
  generation: number,
  captured: Capture,
  patch: string | undefined
) => {
  const since = previous && headOf(previous.metadata.target);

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

// SECTION: Round mode and scope

// The reviewer reads this text, and references/review-coverage.md quotes its coverage form.
const REREVIEW_LABELS = {
  rereview: "full",
  narrowed: "narrowed",
  coverage: "coverage",
  confirmation: "confirmation-only",
} as const satisfies Record<Exclude<RoundMode, "full">, string>;

/** What changed since round n - 1: code names the given paths, a document its changed headings; "" when no heading changed. */
const changedSincePrevious = (
  { env: { kind, directory }, n }: RoundView,
  captured: Capture,
  codePaths: readonly string[]
) => {
  if (kind === "code") {
    return `changed paths: ${codePaths.join(", ")}`;
  }

  const snapshot = targetSnapshotFile(reviewRoundDirectory(directory, n - 1));

  const headings =
    captured.source !== undefined && fs.existsSync(snapshot)
      ? changedHeadings(
          governedText(fs.readFileSync(snapshot, "utf-8")),
          governedText(captured.source)
        )
      : [];

  return headings.length ? `changed: ${headings.join(", ")}` : "";
};

/** The scope line of a round: its mode, then what it compares. */
const scopeText = async (
  view: RoundView,
  mode: RoundMode,
  captured: Capture
) => {
  const {
    env: { ctx, kind },
    n,
    previous,
  } = view;

  const { target } = captured;

  const head =
    mode === "full"
      ? "Full review"
      : `Re-review round ${n} (${REREVIEW_LABELS[mode]})`;

  // The first round of a document has nothing to compare with.
  if (n === 1 && kind !== "code") {
    return head;
  }

  let changed: string;
  let comparison: string;

  if (isWholeTargetRound({ mode })) {
    changed = changedSincePrevious(view, captured, captured.changed);
    comparison =
      typeof target === "string" ? target : `${target.base}..${target.head}`;
  } else {
    const from = label(present(previous, "the previous round").metadata.target);
    const to = label(target);
    comparison = `${from}..${to}`;

    changed =
      mode === "confirmation"
        ? ""
        : changedSincePrevious(
            view,
            captured,
            kind === "code"
              ? await diffPaths(ctx.deps, ctx.manifest.repositoryRoot, {
                  from,
                  to,
                })
              : []
          );
  }

  return `${head} — ${changed ? `${changed}; ` : ""}comparison: ${comparison}`;
};

// SECTION: Generation start

// oxlint-disable-next-line eslint/complexity -- generation start branches per rerun state, replacement targets, and coverage narrowing.
const startGeneration = async (
  view: RoundView,
  roundState: RoundState,
  generation: number,
  captured: Capture
) => {
  const {
    ctx,
    kind,
    level,
    review,
    roster,
    overrides,
    modelPlatform,
    directory,
    cache,
  } = view.env;

  const { session, manifest, deps } = ctx;

  const { admitted, n, cap1, dir, roundFile, previous, contextMapFile } = view;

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

  const chooseMode = (): RoundMode => {
    if (coverage) {
      return "coverage";
    }

    if (n === 1 || rerun) {
      return "full";
    }

    // The fast path needs the captured identity the previous round reviewed; an accepted MUST or a moved target keeps the standard prompt.
    if (
      requests.length > 0 &&
      !acceptedSeverities(view, latestSubstantive(view)).includes("MUST") &&
      previous !== undefined &&
      sameReviewCapture(previous.metadata, captured)
    ) {
      return "confirmation";
    }

    // Narrowing reads the previous round's own findings: a MUST accepted there, or a SHOULD accepted before the cap, keeps the full roster.
    return narrowed ? "narrowed" : "rereview";
  };

  const mode = chooseMode();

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

  if (mode === "confirmation") {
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
    mode,
    scope: await scopeText(view, mode, captured),
    startSeq: cache.fold().lastSeq,
    spec: captured.spec,
    target: captured.target,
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
    const since = await interRoundDiff(view, captured, mode);
    ({ patch } = since);
    const acceptedSince = acceptedSinceReview(view);

    // A confirmation-only round renders no packet, so it builds none.
    const packet =
      mode === "confirmation"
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
            fold: cache.fold(),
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

  if (mode !== "confirmation") {
    await saveDiffPacket(view, generation, captured, patch);
  }

  cache.writeRound(() => {
    atomic(roundFile, value);
  });

  return value;
};

// The artifact lints against its bound governing artifacts before any snapshot or reviewer launch.
const assertLint = ({ kind, cache, artifact, ctx }: ReviewRoundEnv) => {
  if (!isArtifactReviewKind(kind)) {
    return [];
  }

  const fold = cache.fold();
  const bind = latest(fold, "bind");

  return assertLintClean(artifact, {
    repositoryRoot: ctx.manifest.repositoryRoot,
    fold,
    ...(bind && { bind }),
  });
};

const supersede = async (
  view: RoundView,
  roundState: RoundState,
  captured: Capture
) => {
  const { session, deps } = view.env.ctx;
  const { dir, pendingFile, earlier } = view;
  roundState.lintWarnings = assertLint(view.env);

  const staffed =
    replacement(view, roundState.round).targets.some((slot) => !slot.reserve) ||
    rejectionStates(view.env)
      .filter((state) => state.state === "pending")
      .some((state) =>
        state.request.sourceSlots.some((source) =>
          earlier.some(({ metadata }) =>
            metadata.roster.some((slot) => slot.slot === source)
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

  const pending = readPending(view);

  if (pending) {
    await withLedger(session, deps, async (tx) => {
      for (const escalation of pending.escalations) {
        if (REJECTION_ID.has(escalation.data.id)) {
          continue;
        }

        if (!tx.fold.records.some((row) => row.key === escalation.key)) {
          continue;
        }

        // oxlint-disable-next-line eslint/no-await-in-loop -- iterations share mutable orchestration state and control flow; sequential execution is by design.
        await tx.append({
          kind: "escalation",
          by: "tool",
          key: `${escalation.key}:superseded`,
          data: {
            id: escalation.data.id,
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

/** Supersedes the round and refuses when the target or a ruling moved since it started; returns the capture that still matches. */
const refuseIfMoved = async (
  view: RoundView,
  roundState: RoundState,
  round: Round,
  phase: "fan-out" | "finalization",
  captured?: Capture
) => {
  const current = captured ?? (await captureTarget(view.env));

  if (roundMoved(round, current, rulingSnapshot(view))) {
    await supersede(view, roundState, current);
    throw new ToolError(
      4,
      "target-moved",
      `Review target or ruling moved during ${phase}`
    );
  }

  return current;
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
      roundState.lintWarnings = assertLint(view.env);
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

/** The code findings, each with its enclosing declaration read from the round head the reviewers saw; a finding keeps no symbol when its file is missing there, unreadable or without a listed declaration. */
const withSymbols = async (
  deps: CliDeps,
  cwd: string,
  target: ReviewTarget,
  findings: readonly RoundFinding[]
) => {
  const head = headOf(target);
  const files = new Map<string, Promise<string | null>>();

  const read = async (file: string) => {
    try {
      const shown = await git(
        deps,
        cwd,
        ["show", `${head}:${file}`],
        readOnlyEnv()
      );

      return shown.exit === 0 ? shown.stdout : null;
    } catch {
      // NOTE: a failed read only costs the symbol; the whole-file key still groups the finding.
      return null;
    }
  };

  const marked: RoundFinding[] = [];

  for (const finding of findings) {
    const location = parseCodeLocus(finding.locus);

    if (location === null) {
      marked.push(finding);
      continue;
    }

    const { file, line } = location;
    const pending = files.get(file) ?? read(file);
    files.set(file, pending);
    // oxlint-disable-next-line eslint/no-await-in-loop -- each path reads once, in finding order.
    const source = await pending;

    const symbol =
      source === null ? undefined : enclosingSymbol(file, source, line);

    marked.push({ ...finding, ...(symbol !== undefined && { symbol }) });
  }

  return marked;
};

// SECTION: Round inputs

/** The start of every round up to this one, with the governed text that a plan or design round reviewed. */
const roundInputs = (
  { env: { kind, directory }, n }: RoundView,
  round: Round
) =>
  Array.from({ length: n }, (_, i) => {
    const number = i + 1;

    const metadata =
      number === n ? round : readRound(reviewRoundDirectory(directory, number));

    const text =
      kind === "code"
        ? null
        : readTextIfPresent(reviewerInputPath(directory, number));

    return {
      startSeq: metadata?.startSeq ?? 0,
      ...(text !== null && { text }),
    };
  });

// SECTION: Fan-out

/** The chosen round and what every later phase reports with it. */
interface RoundLaunch {
  round: Round;
  current: Capture;
  reviewerArtifact: string;
  fanoutDir: string;
  warningPrefix: string;
  warningValue: { warning?: string; lintWarnings?: string[] };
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
    kind,
    review,
    pins,
    roster,
    directory,
    target,
    requested,
    cache,
  } = view.env;

  const { session, manifest, deps } = ctx;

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
  const targets = round.roster.filter((entry) => !entry.reserve);
  const confirmationRound = round.mode === "confirmation";

  const interRound = round.interRound ? { interRound: round.interRound } : {};

  // Decisions use the round's own start: a re-entered round keeps the list it first received.
  const decisions = userDecisions(
    rowsOf(cache.fold(), "escalation"),
    review,
    round.startSeq
  );

  // A plan or code review attaches the design increment its plan pins; other rounds and unbound plans omit it.
  const read = repositoryReader(manifest.repositoryRoot);

  const boundPlan = bind?.data.plan;

  let planSource: string | null = null;

  if (kind === "plan") {
    planSource = current.source ?? null;
  } else if (boundPlan !== undefined) {
    planSource = read(boundPlan);
  }

  const designContext =
    kind === "design"
      ? ""
      : designContextSection(planSource, read, bind?.data.design);

  const packet = readTextIfPresent(reviewPacketFile(fanoutDir)) ?? "";

  const prompt = (slot: RosterSlot) => {
    const planPath =
      boundPlan === undefined
        ? undefined
        : path.resolve(manifest.repositoryRoot, boundPlan);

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
        requests: slotRequests(round.requests, slot.slot),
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
      requests: slotRequests(round.requests, slot.slot),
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
      expectedRequests: requestAliases(
        slotRequests(round.requests, logicalSlot)
      ),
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

  const wrapUp = resolveWrapUp(ctx.phases[reviewPhase(kind)], round.level);

  // A confirmation-only voice continues the session that round n-1 left in its source slot.
  const previousDir = reviewRoundDirectory(directory, n - 1);

  const previousGeneration = confirmationRound
    ? readRound(previousDir)?.generation
    : undefined;

  const priorSessions: Record<string, PriorSession> = {};

  if (previousGeneration !== undefined) {
    for (const slot of new Set(
      (round.requests ?? []).flatMap((request) => request.sourceSlots)
    )) {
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

  observeRecovery?.(replies);

  const captured = await refuseIfMoved(
    view,
    roundState,
    round,
    "fan-out",
    fanoutFingerprint(fanoutDir) === fingerprintBefore ? current : undefined
  );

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
    ctx: { session, manifest, deps },
    kind,
    review,
    artifact,
    target,
    requested,
    directory,
    cache,
  } = view.env;

  const { n, dir, earlier, pendingFile } = view;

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
    asOfSeq: cache.fold().lastSeq,
  };

  // An all-failed open-only or narrowed integration round finalizes as used, so its open slots get a whole-target rerun; a full-roster round keeps its number.
  if (
    !replies.some((reply) => reply.state === "done") &&
    round.coverage !== "open" &&
    !(review === INTEGRATION_REVIEW && round.mode === "narrowed")
  ) {
    const state = blockedStateFor(directory, n);
    const notice = blockedNotice(state.blocked, state.blockers);

    const ignoredSuffix = ignoredFailureReports.length
      ? `; ignored reports: ${ignoredFailureReports.join(", ")}`
      : "";

    const failedSummary = `${
      notice ? `${notice}; ` : ""
    }Every review slot failed${underfillNote(round)}${repositoryNotice(checkout, "; ")}${ignoredSuffix}`;

    try {
      writeRepositoryReport(dir, round.generation, checkout);
    } catch (error) {
      throw new ToolError(
        2,
        "review-failed",
        `${failedSummary}; checkout report unavailable: ${errorMessage(error)}`
      );
    }

    throw new ToolError(2, "review-failed", failedSummary);
  }

  let moves: IntegrationMoves | undefined;

  if (target === "integration") {
    const changedSince: Record<number, string[]> = {};

    for (const { metadata } of earlier) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- iterations share mutable orchestration state and control flow; sequential execution is by design.
      changedSince[metadata.round] = await diffPaths(
        deps,
        manifest.repositoryRoot,
        { from: label(metadata.target), to: label(round.target) }
      );
    }

    const plan = loadPlan(cache.fold(), manifest);

    moves = {
      changedSince,
      owned: plan.tasks.map((task) => ownedPaths(plan, task.id)),
    };
  }

  const reported = collectReplies(kind, round, replies);

  const findings =
    kind === "code"
      ? await withSymbols(deps, captured.cwd, round.target, reported.findings)
      : reported.findings;

  const pending = finalizeRound({
    review,
    kind,
    artifact,
    round,
    earlier,
    replies,
    reported: { ...reported, findings },
    rulings: rulingRows(view.env),
    escalations: rowsOf(cache.fold(), "escalation"),
    moves,
    inputs: roundInputs(view, round),
    report: checkout,
    wrapUps: wrapUpsOf(reviewGenerationDirectory(dir, round.generation)),
  });

  try {
    writeRepositoryReport(dir, round.generation, checkout);
  } catch {
    void 0;
    // Best effort; findings.json already carries the report.
  }

  atomic(pendingFile, pending);
  await deps.hook?.("review:after-pending");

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
  const {
    ctx: { session, deps },
    cache,
    review,
  } = view.env;

  const { n, dir, pendingFile } = view;

  await refuseIfMoved(view, roundState, round, "finalization");

  await withLedger(session, deps, async (tx) => {
    for (const escalation of pending.escalations) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- iterations share mutable orchestration state and control flow; sequential execution is by design.
      await tx.append(escalation);
    }
  });
  await deps.hook?.("review:after-append");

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

  cache.writeRound(() => {
    renameRetrying(pendingFile, reviewFindingsFile(dir));
  });

  return { findingsFile, rulingsFile };
};

// oxlint-disable-next-line eslint/complexity -- the summary adds one optional field or suffix per round outcome.
const roundResult = (
  view: RoundView,
  launch: RoundLaunch,
  pending: Finalized,
  { findingsFile, rulingsFile }: Awaited<ReturnType<typeof publishRound>>
) => {
  const { ctx, cache, kind, review, directory } = view.env;
  const { session, manifest } = ctx;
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
  const { budget } = admission(session, cache.fold(), review, {
    rejections: cache.rejections(),
  });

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

  const suffixes = repositoryNotice(pending, ", ");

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
  const { ctx, review, series, requested, target } = env;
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
    lintWarnings: [],
  };

  if (series && worktreeSeries(String(baseOf(current.target))) !== series) {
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

  const { lintWarnings } = roundState;
  const lintCount = lintWarnings.length;

  const lintNotice = lintCount
    ? `${summaryWithItems(
        `${lintCount} lint warning${lintCount === 1 ? "" : "s"}`,
        lintWarnings
      )}; `
    : "";

  const reviewerArtifact = reviewerArtifactFor(env, n, current);
  let pending = readPending(view);
  const fanoutDir = reviewGenerationDirectory(dir, round.generation);

  const launch: RoundLaunch = {
    round,
    current,
    reviewerArtifact,
    fanoutDir,
    warningPrefix: `${warning ? `warning: ${warning}; ` : ""}${lintNotice}`,
    warningValue: {
      ...(warning && { warning }),
      ...(lintCount > 0 && { lintWarnings }),
    },
    ignoredFailureReports: [],
  };

  const observeRecovery =
    review === INTEGRATION_REVIEW && typeof round.target !== "string"
      ? ctx.deps.recovery?.(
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
      loadPlan(env.cache.fold(), ctx.manifest);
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
