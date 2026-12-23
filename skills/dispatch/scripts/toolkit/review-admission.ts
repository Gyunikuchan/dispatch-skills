import { loadRejections } from "./confirmations.ts";
import { coverageState, liveCoverageSlots } from "./coverage.ts";
import type { CoverageDecision, CoverageState } from "./coverage.ts";
import { ceilingIdPrefix, INTEGRATION_REVIEW } from "./domain/ids.ts";
import { acceptedFindings, gatingSeverity } from "./domain/severity.ts";
import { ToolError } from "./output.ts";
import {
  CEILING_GRANTS,
  isQuotedByUser,
  latestEscalations,
  rowsOf,
} from "./records.ts";
import type { Fold, LedgerRecord } from "./records.ts";
import { rerunGranted } from "./repository-reports.ts";
import {
  reviewDirectory,
  savedRound,
  savedRounds,
  valueOrRefuse,
} from "./review-state.ts";

// SECTION: Ceiling

const CEILING_GRANT = new RegExp(`^(?:${CEILING_GRANTS.join("|")}):`, "u");

/**
 * cap₁ + 2 + 2 × R, where R counts ceiling ids that a tool opened and a later quoted user grant resolved.
 * Close and defer grant nothing and apply only to the current ceiling id.
 */
const ceilingState = (
  records: readonly LedgerRecord<"escalation">[],
  review: string,
  cap1: number
) => {
  const prefix = ceilingIdPrefix(review);

  const opened = new Map<string, number>();
  const grants = new Set<string>();
  const defers = new Set<string>();

  for (const row of records) {
    const { id, summary } = row.data;

    if (!id.startsWith(prefix)) {
      continue;
    }

    if (row.by === "tool" && row.data.state === "open" && !opened.has(id)) {
      opened.set(id, row.seq);
    }

    if (
      !isQuotedByUser(row) ||
      row.data.state !== "resolved" ||
      row.seq <= (opened.get(id) ?? Infinity)
    ) {
      continue;
    }

    if (CEILING_GRANT.test(summary)) {
      grants.add(id);
    } else if (summary.startsWith("close:") || summary.startsWith("defer:")) {
      defers.add(id);
    }
  }

  const ceiling = cap1 + 2 + 2 * grants.size;

  return {
    ceiling,
    deferred: defers.has(prefix + ceiling),
    // The id of the open ceiling escalation, if any.
    open: [...latestEscalations(records)].find(
      ([id, row]) => id.startsWith(prefix) && row.data.state === "open"
    )?.[0],
  };
};

// SECTION: Budget

type BudgetCoverage =
  | {
      state: "readable";
      open: string[];
      decision: CoverageDecision;
      use?: "free" | "grant";
    }
  | { state: "unreadable" };

export interface ReviewBudget {
  cap: number;
  ceiling: number;
  nextRound: number;
  asOfSeq: number;
  state:
    | "allowed"
    | "requires-continuation"
    | "requires-ceiling-resolution"
    | "escalation-open"
    | "requires-coverage-decision";
  coverage?: BudgetCoverage;
}

/** The coverage state of the integration review, or "unreadable" when its rounds cannot establish one. */
const readCoverage = (session: string, fold: Fold, review: string) => {
  try {
    return coverageState(session, fold, review);
  } catch (error) {
    if (error instanceof ToolError && error.reason === "coverage-required") {
      return "unreadable";
    }

    throw error;
  }
};

/** Applies open coverage to a state that the escalation, ceiling and accepted-MUST rules already set. */
const coverageAdmission = (input: {
  coverage: CoverageState;
  state: ReviewBudget["state"];
  /** The use that an incomplete coverage round saved at its start. */
  saved: "free" | "grant" | undefined;
  /** Whether round n would start fresh with no accepted MUST and no pending rejection. */
  eligible: boolean;
  past: boolean;
  withinCap: boolean;
  /** Whether round n would launch at least one open slot. */
  live: () => boolean;
}): Pick<ReviewBudget, "state"> & { use?: "free" | "grant" } => {
  const { coverage, state, saved } = input;
  const { open, decision, freeUsed, unusedGrant } = coverage;

  if (state !== "allowed" && state !== "requires-continuation") {
    return { state };
  }

  if (input.past) {
    // NOTE: past the ceiling no round can run, so only the user's accept can settle a slot that delivery refuses.
    return {
      state:
        state === "requires-continuation" &&
        open.length > 0 &&
        decision !== "majority"
          ? "requires-coverage-decision"
          : state,
    };
  }

  if (saved) {
    return { state: "allowed", use: saved };
  }

  if (!input.eligible || open.length === 0) {
    return { state };
  }

  // A round that would run only dead slots reads nothing, so such a slot admits neither a free nor a granted round; a user decision still opens the accept escalation.
  if (!input.live()) {
    return {
      state: decision === "user" ? "requires-coverage-decision" : state,
    };
  }

  if (decision !== "user" && input.withinCap) {
    return { state: "allowed" };
  }

  if (decision !== "user" && !freeUsed) {
    return { state: "allowed", use: "free" };
  }

  if (unusedGrant) {
    return { state: "allowed", use: "grant" };
  }

  return {
    state: decision === "majority" ? state : "requires-coverage-decision",
  };
};

/** The coverage part of a budget; only the integration review has one. */
const coverageBudget = (
  session: string,
  fold: Fold,
  review: string,
  input: Pick<
    Parameters<typeof coverageAdmission>[0],
    "state" | "eligible" | "past"
  > & { round: number; cap: number }
): Pick<ReviewBudget, "state" | "coverage"> => {
  const { round, cap, ...admitted } = input;

  if (review !== INTEGRATION_REVIEW) {
    return { state: input.state };
  }

  const coverage = readCoverage(session, fold, review);

  if (coverage === "unreadable") {
    return { state: input.state, coverage: { state: "unreadable" } };
  }

  const { open, decision, incomplete } = coverage;

  const { state, use } = coverageAdmission({
    ...admitted,
    coverage,
    saved:
      incomplete === round
        ? valueOrRefuse(
            savedRound(reviewDirectory(session, review), round).round
          )?.coverageUse
        : undefined,
    withinCap: round <= cap,
    live: () =>
      liveCoverageSlots(session, coverage, review, round).live.length > 0,
  });

  return {
    state,
    ...((open.length > 0 || incomplete !== null) && {
      coverage: { state: "readable", open, decision, ...(use && { use }) },
    }),
  };
};

/** The single admission policy: launch refuses by `state`; status and summaries only report it, opening and granting nothing. */
export const admission = (
  session: string,
  fold: Fold,
  review: string,
  {
    cap = 0,
    rejections = loadRejections(session, fold, [review]),
  }: {
    /** The cap for a review that has no round yet; round 1 saves it for every later round. */
    cap?: number;
    /** The review's rejection states when the caller already loaded them for this fold. */
    rejections?: ReturnType<typeof loadRejections>;
  } = {}
) => {
  const directory = reviewDirectory(session, review);
  const rounds = savedRounds(directory);
  const last = rounds.at(-1);

  // An all-failed round has no findings.json but keeps its failed report: a quoted rerun of that report completes its number, so the next call starts a fresh whole-target round instead of retrying the failed fan-out.
  const completed =
    last !== undefined &&
    (last.complete || rerunGranted(session, fold, review, last.number));

  const n = completed ? last.number + 1 : (last?.number ?? 1);

  const roundFile = (number: number) =>
    valueOrRefuse(savedRound(directory, number).round);

  const cap1 = roundFile(1)?.cap ?? cap;
  const ceiling = ceilingState(rowsOf(fold, "escalation"), review, cap1);
  const rulings = rowsOf(fold, "ruling");
  const startSeq = roundFile(n - 1)?.startSeq ?? 0;
  const pending = rejections.some((state) => state.state === "pending");

  const fixed = rounds.some(({ number, findings }) =>
    acceptedFindings(
      rulings,
      review,
      valueOrRefuse(findings)?.findings ?? [],
      number === n - 1 ? undefined : startSeq
    ).some(
      ({ finding, history }) => gatingSeverity(finding, history) === "MUST"
    )
  );

  const past = completed && n > ceiling.ceiling;

  const base = () => {
    if (
      rejections.some((rejection) => rejection.state === "escalated") ||
      (completed && ceiling.open !== undefined)
    ) {
      return "escalation-open";
    }

    // Close and defer grant no rounds; a pending MUST rejection keeps its confirmation round.
    if (n > cap1 && !pending && (!fixed || (past && ceiling.deferred))) {
      // A user's rerun decision admits the one round after the round it names, up to the ceiling.
      return n <= ceiling.ceiling && rerunGranted(session, fold, review, n - 1)
        ? "allowed"
        : "requires-continuation";
    }

    return past && !ceiling.deferred
      ? "requires-ceiling-resolution"
      : "allowed";
  };

  return {
    budget: {
      cap: cap1,
      ceiling: ceiling.ceiling,
      nextRound: n,
      asOfSeq: fold.lastSeq,
      ...coverageBudget(session, fold, review, {
        state: base(),
        eligible: !fixed && !pending && n !== last?.number,
        past,
        round: n,
        cap: cap1,
      }),
    },
    rounds: rounds.length,
    openCeiling: ceiling.open,
  };
};

export const renderBudget = (budget: ReviewBudget) => {
  let coverageSuffix = "";

  if (budget.coverage) {
    coverageSuffix =
      budget.coverage.state === "unreadable"
        ? "; coverage unreadable"
        : `; coverage ${budget.coverage.decision}, open: ${budget.coverage.open.join(", ") || "none"}`;
  }

  return `next round ${budget.nextRound} ${budget.state} (cap ${budget.cap}, ceiling ${budget.ceiling})${coverageSuffix}`;
};
