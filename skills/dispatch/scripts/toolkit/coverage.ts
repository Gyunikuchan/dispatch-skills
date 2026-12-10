import fs from "node:fs";
import path from "node:path";

import { readDeadCliBreaker } from "../lib/quota-store.ts";
import { readManifest } from "../lib/session.ts";
import { deadCliBreakerOpen, H } from "../policy/quota.ts";
import { roundApplies } from "./confirmations.ts";
import { coverageIdPrefix } from "./domain/ids.ts";
import type { SlotOutcome } from "./fanout.ts";
import { atomic, slotFile } from "./fanout/state.ts";
import { present } from "./narrow.ts";
import { ToolError } from "./output.ts";
import { coverageDecision } from "./records.ts";
import type { Fold } from "./records.ts";
import {
  isWholeTargetRound,
  listRounds,
  readRound,
  readStoredJson,
  reviewAttemptsFile,
  reviewDirectory,
  reviewGenerationNumber,
  reviewRoundFile,
  reviewFindingsFile,
  reviewGenerationDirectory,
} from "./review-state.ts";
import type { Round } from "./review-state.ts";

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

/**
 * Folds saved round files and user records into per-slot coverage over the rounds that apply to the bound artifacts. Failures come from every generation's attempts.json;
 * completions come from the current generation of a finalized round. It writes nothing; unreadable files fail closed.
 */
/** Appends one failed attempt; call it before the failed slot file, since coverage state reads a failed slot file without an entry as unreadable. */
export const appendAttempt = (generationDir: string, attempt: Attempt) => {
  const file = reviewAttemptsFile(generationDir);
  atomic(file, [...(readStoredJson<Attempt[]>(file) ?? []), attempt]);
};

export const coverageState = (session: string, fold: Fold, review: string) => {
  const applies = roundApplies(session, fold, review);
  const root = reviewDirectory(session, review);

  const unreadable = (file: string): never => {
    throw new ToolError(
      4,
      "coverage-required",
      `Cannot establish coverage for ${review}: ${path.relative(root, file)}`
    );
  };

  // oxlint-disable-next-line typescript/no-unnecessary-type-parameters -- callers instantiate T explicitly (load<SlotOutcome>); the parameter forwards to the typed boundary reader.
  const load = <T>(file: string) => {
    try {
      return readStoredJson<T>(file);
    } catch {
      return unreadable(file);
    }
  };

  const rounds = listRounds(root).flatMap(({ name, number }) => {
    const dir = path.join(root, name);
    let metadata: Round | null;

    try {
      metadata = readRound(dir);
    } catch {
      return unreadable(reviewRoundFile(dir));
    }

    if (!metadata) {
      return [];
      // no round file: the round never started
    }

    if (
      metadata.spec?.path === undefined ||
      metadata.spec.path === "" ||
      metadata.target === ""
    ) {
      unreadable(reviewRoundFile(dir));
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
        const list = load<Attempt[]>(file) ?? [];

        if (
          !Array.isArray(list) ||
          list.some(
            (item) =>
              typeof item?.slot !== "string" ||
              !Number.isSafeInteger(item.seq) ||
              typeof item.wholeTarget !== "boolean"
          )
        ) {
          unreadable(file);
        }

        return list.map((item) => ({ ...item, gen }));
      });

    const slots = metadata.roster
      .filter((slot) => !slot.reserve)
      .map((slot) => slot.slot);

    const saved = slots.map(
      (slot) =>
        [
          slot,
          load<SlotOutcome>(
            slotFile(reviewGenerationDirectory(dir, metadata.generation), slot)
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
        finalized: fs.existsSync(reviewFindingsFile(dir)),
        whole: isWholeTargetRound(metadata),
        allFailed:
          saved.length > 0 &&
          saved.every(([, outcome]) => outcome?.state === "failed"),
      },
    ];
  });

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

  const decisions = fold.records
    .filter(
      (row) =>
        row.kind === "escalation" &&
        row.by === "user" &&
        row.data["state"] === "resolved" &&
        row.quote !== undefined &&
        row.quote.trim() !== "" &&
        // oxlint-disable-next-line typescript/no-base-to-string -- escalation ids are JSON scalars; String() renders their text identically.
        String(row.data["id"]).startsWith(coverageIdPrefix(review))
    )
    .map((row) => ({ row, decision: coverageDecision(row.data["summary"]) }));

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
        quote: present(cover.row.quote, "override quote"),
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

  const root = reviewDirectory(session, review);

  const rosters = listRounds(root)
    .toReversed()
    .flatMap(({ name }) => {
      const saved = readRound(path.join(root, name));

      return saved ? [saved.roster] : [];
    });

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
