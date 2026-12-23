import fs from "node:fs";
import path from "node:path";

import { isRecord } from "../lib/json.ts";
import { readDeadCliBreaker } from "../lib/quota-store.ts";
import { readManifest } from "../lib/session.ts";
import { deadCliBreakerOpen, H } from "../policy/quota.ts";
import { roundApplies } from "./confirmations.ts";
import { coverageIdPrefix } from "./domain/ids.ts";
import { atomic, slotFile } from "./fanout/state.ts";
import { ToolError } from "./output.ts";
import { coverageDecision, isQuotedByUser, rowsOf } from "./records.ts";
import type { Fold } from "./records.ts";
import {
  isBoundRound,
  isSlotOutcome,
  isWholeTargetRound,
  readStoredAs,
  reviewAttemptsFile,
  reviewDirectory,
  reviewGenerationDirectory,
  reviewGenerationNumber,
  savedRounds,
  valueOrRefuse,
} from "./review-state.ts";
import type { Stored } from "./review-state.ts";

export type CoverageDecision = "none" | "rerun" | "majority" | "user";

export interface CoverageState {
  // saved non-reserve logical slots across applicable rounds
  targets: string[];
  // closed targets whose latest event in applicable rounds is a whole-target completion
  completed: string[];
  // failed targets with no later whole-target completion and no override
  open: string[];
  // open slots whose failures after the first include a whole-target failure
  reran: string[];
  overridden: { slot: string; quote: string; seq: number }[];
  // round numbers that carry a `coverage` field
  coverageRounds: number[];
  // a round before the current incomplete round has `coverageUse: 'free'`
  freeUsed: boolean;
  // grant records outnumber such rounds with `coverageUse: 'grant'`
  unusedGrant: boolean;
  // latest applicable round when it has no findings.json and not every slot failed
  incomplete: number | null;
  decision: CoverageDecision;
}

/** One failed attempt row of a generation's attempts.json. */
interface Attempt {
  slot: string;
  seq: number;
  wholeTarget: boolean;
  outcome: string;
}

interface Tracked {
  complete: boolean;
  failures: { seq: number; whole: boolean }[];
  last: number;
}

const isAttempts = (value: unknown): value is Attempt[] =>
  Array.isArray(value) &&
  value.every(
    (item) =>
      isRecord(item) &&
      typeof item["slot"] === "string" &&
      Number.isSafeInteger(item["seq"]) &&
      typeof item["wholeTarget"] === "boolean"
  );

/** Appends one failed attempt; call it before the failed slot file, since coverage state reads a failed slot file without an entry as unreadable. */
export const appendAttempt = (generationDir: string, attempt: Attempt) => {
  const file = reviewAttemptsFile(generationDir);
  atomic(file, [
    ...(valueOrRefuse(readStoredAs(file, isAttempts)) ?? []),
    attempt,
  ]);
};

/**
 * Folds saved round files and user records into per-slot coverage over the rounds that apply to the bound artifacts. Failures come from every generation's attempts.json;
 * completions come from the current generation of a finalized round. It writes nothing; unreadable files fail closed.
 */
export const coverageState = (session: string, fold: Fold, review: string) => {
  const applies = roundApplies(session, fold, review);
  const root = reviewDirectory(session, review);

  /** The stored value, or null for a missing file. */
  const trusted = <T>(read: Stored<T>) => {
    if (read.state === "ok") {
      return read.value;
    }

    if (read.state === "missing") {
      return null;
    }

    return unreadable(read.file);
  };

  const unreadable = (file: string): never => {
    throw new ToolError(
      4,
      "coverage-required",
      `Cannot establish coverage for ${review}: ${path.relative(root, file)}`
    );
  };

  const rounds = savedRounds(root).flatMap(
    ({ number, dir, round, complete }) => {
      const metadata = trusted(round);

      // A round without a round file never started.
      if (!metadata) {
        return [];
      }

      if (!isBoundRound(metadata)) {
        unreadable(round.file);
      }

      if (!applies(metadata)) {
        return [];
      }

      const attempts = fs
        .readdirSync(dir)
        .map(reviewGenerationNumber)
        .filter((gen) => gen !== undefined)
        .toSorted((a, b) => a - b)
        .flatMap((gen) => {
          const file = reviewAttemptsFile(reviewGenerationDirectory(dir, gen));
          const list = trusted(readStoredAs(file, isAttempts)) ?? [];

          return list.map((item) => ({ ...item, gen }));
        });

      const slots = metadata.roster
        .filter((slot) => !slot.reserve)
        .map((slot) => slot.slot);

      const saved = slots.map(
        (slot) =>
          [
            slot,
            trusted(
              readStoredAs(
                slotFile(
                  reviewGenerationDirectory(dir, metadata.generation),
                  slot
                ),
                isSlotOutcome
              )
            ),
          ] as const
      );

      for (const [slot, outcome] of saved) {
        if (
          outcome?.state === "failed" &&
          !attempts.some(
            (item) => item.slot === slot && item.gen === metadata.generation
          )
        ) {
          unreadable(
            slotFile(reviewGenerationDirectory(dir, metadata.generation), slot)
          );
        }
      }

      return [
        {
          number,
          metadata,
          slots,
          attempts,
          saved,
          finalized: complete,
          whole: isWholeTargetRound(metadata),
          allFailed:
            saved.length > 0 &&
            saved.every(([, outcome]) => outcome?.state === "failed"),
        },
      ];
    }
  );

  const targets = [...new Set(rounds.flatMap((round) => round.slots))];
  const tracked = new Map<string, Tracked>();

  const slotOf = (slot: string) => {
    const found = tracked.get(slot);

    if (found) {
      return found;
    }

    const created: Tracked = { complete: false, failures: [], last: -1 };
    tracked.set(slot, created);

    return created;
  };

  for (const round of rounds) {
    for (const item of round.attempts) {
      Object.assign(slotOf(item.slot), {
        complete: false,
        failures: [
          ...slotOf(item.slot).failures,
          { seq: item.seq, whole: item.wholeTarget },
        ],
        last: Math.max(slotOf(item.slot).last, item.seq),
      });
    }

    if (round.finalized && round.whole) {
      for (const [slot, outcome] of round.saved) {
        if (outcome?.state === "done") {
          Object.assign(slotOf(slot), { complete: true, failures: [] });
        }
      }
    }
  }

  const decisions = rowsOf(fold, "escalation")
    .filter(isQuotedByUser)
    .filter(
      (row) =>
        row.data.state === "resolved" &&
        row.data.id.startsWith(coverageIdPrefix(review))
    )
    .map((row) => ({ row, decision: coverageDecision(row.data.summary) }));

  const open: string[] = [];
  const overridden: CoverageState["overridden"] = [];

  for (const slot of targets) {
    const item = slotOf(slot);

    if (!item.failures.length) {
      continue;
    }

    const cover = decisions.findLast(
      ({ row, decision }) =>
        row.seq > item.last &&
        !!decision &&
        "accept" in decision &&
        decision.accept.includes(slot)
    );

    if (cover) {
      overridden.push({
        slot,
        quote: cover.row.quote,
        seq: cover.row.seq,
      });
    } else {
      open.push(slot);
    }
  }

  const latest = rounds.at(-1);

  const incomplete =
    latest && !latest.finalized && !latest.allFailed ? latest.number : null;

  const completed = targets.filter((slot) => slotOf(slot).complete);

  const rerun = (slot: string) =>
    slotOf(slot)
      .failures.slice(1)
      .some((failure) => failure.whole);

  let decision: CoverageDecision = "rerun";

  if (incomplete === null) {
    if (open.length === 0) {
      decision = "none";
    } else if (open.every(rerun)) {
      decision = completed.length * 2 > targets.length ? "majority" : "user";
    }
  }

  return {
    targets,
    completed,
    open,
    reran: open.filter(rerun),
    overridden,
    coverageRounds: rounds
      .filter((round) => round.metadata.coverage !== undefined)
      .map((round) => round.number),
    decision,
    incomplete,
    freeUsed: rounds.some(
      (round) =>
        round.metadata.coverageUse === "free" && round.number !== incomplete
    ),
    unusedGrant:
      decisions.filter(
        ({ decision: outcome }) => !!outcome && "grant" in outcome
      ).length >
      rounds.filter((round) => round.metadata.coverageUse === "grant").length,
  };
};

/**
 * Splits the open slots of review round `round` into the ones a launch can still serve and the ones it would only fail: a slot whose physical CLI breaker is open, that already counts a whole-target rerun, and that has no reserve to substitute for it. Skipping leaves the slot open in the coverage state, so the coverage decision does not change.
 * A breaker store fault reads the breaker closed, as at launch; a slot with no saved roster entry stays live.
 */
export const liveCoverageSlots = (
  session: string,
  state: Pick<CoverageState, "open" | "reran">,
  review: string,
  round: number
) => {
  const unchanged = { live: state.open, skipped: [] };
  const candidates = state.open.filter((slot) => state.reran.includes(slot));

  if (!candidates.length) {
    return unchanged;
  }

  const rosters = savedRounds(reviewDirectory(session, review))
    .toReversed()
    .flatMap((saved) => valueOrRefuse(saved.round) ?? [])
    .map(({ roster }) => roster);

  if (rosters[0]?.some((slot) => slot.reserve) !== false) {
    return unchanged;
  }

  const store = {
    sessionDir: session,
    repositoryRoot: readManifest(session).repositoryRoot,
    bucketWidth: H,
  };

  const skipped = candidates.filter((slot) => {
    const platform = rosters
      .map((roster) => roster.find((entry) => entry.slot === slot))
      .find((entry) => entry !== undefined)?.platform;

    return (
      platform !== undefined &&
      deadCliBreakerOpen(readDeadCliBreaker(store, { platform, slot }), {
        review,
        round,
      })
    );
  });

  return {
    live: state.open.filter((slot) => !skipped.includes(slot)),
    skipped,
  };
};
