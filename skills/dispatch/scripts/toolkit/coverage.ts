import fs from "node:fs";
import path from "node:path";

import { quotaStore } from "../lib/quota-store.ts";
import { readManifest } from "../lib/session.ts";
import { deadCliBreakerOpen } from "../policy/quota.ts";
import { cliHealth } from "./cli-health.ts";
import { coverageIdPrefix } from "./domain/ids.ts";
import {
  attemptsFile,
  isFailedAttempts,
  isSlotOutcome,
  slotFile,
} from "./fanout/store.ts";
import type { SlotOutcome } from "./fanout/store.ts";
import { coverageDecision, isQuotedByUser, rowsOf } from "./records.ts";
import type { Fold } from "./records.ts";
import { roundApplies } from "./review-binding.ts";
import {
  isBoundRound,
  isWholeTargetRound,
  reviewDirectory,
  reviewGenerationDirectory,
  reviewGenerationNumber,
  savedRounds,
} from "./review-state.ts";
import { readStoredAs, valueOrRefuse } from "./stored-file.ts";

export type CoverageDecision = "none" | "rerun" | "majority" | "user";

/** No coverage can be established; the message names the file that cannot be trusted. */
interface UnreadableCoverage {
  state: "unreadable";
  message: string;
}

export interface CoverageState {
  state: "readable";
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

export type Coverage = CoverageState | UnreadableCoverage;

interface Tracked {
  complete: boolean;
  failures: { seq: number; whole: boolean }[];
  last: number;
}

const unreadable = (file: string) => ({ state: "unreadable" as const, file });

/** The rounds that apply to the bound artifacts with their attempts and slot outcomes, or the first file that cannot be trusted. */
const coverageRounds = (session: string, fold: Fold, review: string) => {
  const applies = roundApplies(session, fold, review);
  const rounds = [];

  for (const { number, dir, round, complete } of savedRounds(
    reviewDirectory(session, review)
  )) {
    if (round.state === "missing") {
      continue;
    }

    if (round.state !== "ok" || !isBoundRound(round.value)) {
      return unreadable(round.file);
    }

    const { value: metadata } = round;

    if (!applies(metadata)) {
      continue;
    }

    const attempts = [];

    for (const gen of fs
      .readdirSync(dir)
      .map(reviewGenerationNumber)
      .filter((generation) => generation !== undefined)
      .toSorted((left, right) => left - right)) {
      const read = readStoredAs(
        attemptsFile(reviewGenerationDirectory(dir, gen)),
        isFailedAttempts
      );

      if (read.state === "ok") {
        attempts.push(...read.value.map((item) => ({ ...item, gen })));
      } else if (read.state !== "missing") {
        return unreadable(read.file);
      }
    }

    const slots = metadata.roster
      .filter((slot) => !slot.reserve)
      .map((slot) => slot.slot);

    const saved: [string, SlotOutcome | null][] = [];

    for (const slot of slots) {
      const read = readStoredAs(
        slotFile(reviewGenerationDirectory(dir, metadata.generation), slot),
        isSlotOutcome
      );

      if (read.state === "missing") {
        saved.push([slot, null]);
        continue;
      }

      if (
        read.state !== "ok" ||
        (read.value.state === "failed" &&
          !attempts.some(
            (item) => item.slot === slot && item.gen === metadata.generation
          ))
      ) {
        return unreadable(read.file);
      }

      saved.push([slot, read.value]);
    }

    rounds.push({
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
    });
  }

  return { state: "ok" as const, rounds };
};

/**
 * Folds saved round files and user records into per-slot coverage over the rounds that apply to the bound artifacts. Failures come from every generation's attempts.json;
 * completions come from the current generation of a finalized round. It writes nothing; unreadable files fail closed.
 */
export const coverageState = (
  session: string,
  fold: Fold,
  review: string
): Coverage => {
  const read = coverageRounds(session, fold, review);

  if (read.state === "unreadable") {
    return {
      state: "unreadable",
      message: `Cannot establish coverage for ${review}: ${path.relative(
        reviewDirectory(session, review),
        read.file
      )}`,
    };
  }

  const { rounds } = read;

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
      const slot = slotOf(item.slot);

      slot.complete = false;
      slot.failures.push({ seq: item.seq, whole: item.wholeTarget });
      slot.last = Math.max(slot.last, item.seq);
    }

    if (round.finalized && round.whole) {
      for (const [slot, outcome] of round.saved) {
        if (outcome?.state === "done") {
          const closed = slotOf(slot);

          closed.complete = true;
          closed.failures = [];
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
    state: "readable",
    targets,
    completed,
    open,
    reran: open.filter(rerun),
    overridden,
    coverageRounds: rounds
      .filter((round) => round.metadata.mode === "coverage")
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

  const health = cliHealth(
    quotaStore(session, readManifest(session).repositoryRoot)
  );

  const skipped = candidates.filter((slot) => {
    const platform = rosters
      .map((roster) => roster.find((entry) => entry.slot === slot))
      .find((entry) => entry !== undefined)?.platform;

    return (
      platform !== undefined &&
      deadCliBreakerOpen(health.deadCliFailures({ platform, slot }), {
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
