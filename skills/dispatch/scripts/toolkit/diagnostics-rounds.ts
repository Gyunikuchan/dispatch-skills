import { isLevel } from "../lib/level.ts";
import type { Level } from "../lib/level.ts";
import { opt } from "./domain/defined.ts";
import {
  diagnosticSubject,
  reviewKey,
  UNRECORDED_NAME,
} from "./domain/diagnostic-events.ts";
import type {
  InvocationFacts,
  ReviewChoiceFacts,
} from "./domain/diagnostics-facts.ts";
import {
  parseReviewSubject,
  reviewKindOf,
  STEP_BACK_SUBJECT,
} from "./domain/ids.ts";
import {
  byRulingState,
  isRuling,
  isSeverity,
  latestRuling,
  noSeverities,
} from "./domain/severity.ts";
import { ROUND_CAUSES, STEP_BACK_OUTCOMES } from "./domain/types.ts";
import { readSlots } from "./fanout/store.ts";
import type { SlotOutcome } from "./fanout/store.ts";
import type { Fold } from "./records.ts";
import { rowsOf, isAlternativeFix } from "./records.ts";
import type { ReviewRound } from "./review-state.ts";
import {
  reviewDirectory,
  scanReviews,
  isRoundFile,
  reviewGenerationDirectory,
  isFindingsFile,
  slotRecord,
} from "./review-state.ts";
import { shapedAs } from "./stored-file.ts";
import type { Stored } from "./stored-file.ts";

export interface RoundGeneration {
  generation: number;
  subject: string;
  dir: string;
  slots: SlotOutcome[];
}

/** A review round with every generation, so a launch of a superseded generation still maps to its review. */
export interface ReviewedRound extends Pick<
  ReviewRound,
  "review" | "round" | "cap" | "roster" | "findings"
> {
  key: string;
  kind: ReturnType<typeof reviewKindOf>;
  level?: Level;
  current: RoundGeneration;
  generations: RoundGeneration[];
}

export const keyOf = (session: string, review: string) =>
  reviewKey(diagnosticSubject(reviewDirectory(session, review)));

export const readReviewedRounds = (
  session: string,
  report: (problem: "corrupt" | "unreadable") => void
): ReviewedRound[] => {
  const accepted = <T>(
    stored: Stored<T>,
    accepts: (value: T) => boolean = () => true
  ) => {
    if (stored.state === "ok" && accepts(stored.value)) {
      return stored.value;
    }

    report(stored.state === "unreadable" ? "unreadable" : "corrupt");

    return null;
  };

  // Earlier generations hold the findings of a re-run round; `scanReviews` reads only the current one.
  const earlierSlots = (roundDir: string, generation: number) => {
    try {
      return readSlots(reviewGenerationDirectory(roundDir, generation)).flatMap(
        (slot) => accepted(slot) ?? []
      );
    } catch {
      report("unreadable");

      return [];
    }
  };

  const scan = scanReviews(session);

  for (const _ of scan.unreadable) {
    report("unreadable");
  }

  return scan.rounds
    .flatMap((scanned): ReviewedRound[] => {
      const round = accepted(shapedAs(scanned.round, isRoundFile));

      if (round === null) {
        return [];
      }

      const generationOf = (
        generation: number,
        slots: SlotOutcome[]
      ): RoundGeneration => {
        const dir = reviewGenerationDirectory(scanned.dir, generation);

        return { generation, subject: diagnosticSubject(dir), dir, slots };
      };

      const current = generationOf(
        round.generation,
        scanned.slots.flatMap(
          (saved) =>
            accepted(saved, ({ slot }) =>
              round.roster.some((entry) => entry.slot === slot)
            ) ?? []
        )
      );

      return [
        {
          review: scanned.review,
          key: keyOf(session, scanned.review),
          kind: reviewKindOf(scanned.review),
          round: round.round,
          cap: round.cap,
          ...(isLevel(round.level) && { level: round.level }),
          roster: round.roster,
          findings:
            scanned.findings.state === "missing"
              ? null
              : accepted(shapedAs(scanned.findings, isFindingsFile)),
          current,
          generations: scanned.generations.map((generation) =>
            generation === round.generation
              ? current
              : generationOf(generation, earlierSlots(scanned.dir, generation))
          ),
        },
      ];
    })
    .toSorted((a, b) => a.review.localeCompare(b.review) || a.round - b.round);
};

/** A null model means the actor ran unconfigured. */
export const recordedModel = (
  model: string | readonly string[] | null | undefined
) => {
  const first = typeof model === "object" ? model?.[0] : model;

  return first !== undefined && first.trim() !== "" ? first : UNRECORDED_NAME;
};

export const placesOf = (rounds: readonly ReviewedRound[]) =>
  new Map(
    rounds.flatMap((round) =>
      round.generations.map(
        (generation) => [generation.subject, { round, generation }] as const
      )
    )
  );

// SECTION: slot runs

export const recordedAsNative = ({
  target,
  outcome,
  responder,
}: ReturnType<typeof slotRecord>) =>
  responder?.native ?? (outcome?.state === "native" || target?.native === true);

/** A reserve's launch counts for the slot it serves. */
export const slotRunKey = (row: {
  subject?: string | undefined;
  slot?: string | undefined;
  targetSlot?: string | undefined;
}) => JSON.stringify([row.subject, row.targetSlot ?? row.slot]);

export const slotRuns = (invocations: readonly InvocationFacts[]) => {
  const rows = Map.groupBy(invocations, slotRunKey);

  return (
    { roster }: ReviewedRound,
    { subject, slots }: RoundGeneration,
    slot: string
  ) => {
    const record = slotRecord({ roster, slots }, slot);
    const launches = rows.get(slotRunKey({ subject, slot })) ?? [];

    return {
      ...record,
      launches,
      /** Whether a native reviewer took the slot, also when a CLI fallback then answered. */
      ranNative:
        record.outcome?.state === "native" ||
        record.responder?.native === true ||
        launches.some((row) => row.surface === "native"),
    };
  };
};

export type SlotRunOf = ReturnType<typeof slotRuns>;

export const roundTimingOf = (
  rounds: readonly ReviewedRound[],
  runOf: SlotRunOf
) =>
  rounds.map((round) => ({
    review: round.key,
    round: round.round,
    cap: round.cap,
    slots: round.roster
      .filter((slot) => slot.reserve !== true)
      .map(({ slot }) => {
        const run = runOf(round, round.current, slot);

        const attempts = run.launches.flatMap((row) =>
          row.launched ||
          (row.surface === "native" && row.startMs !== undefined)
            ? [
                {
                  surface: row.surface,
                  ...opt("startMs", row.startMs),
                  ...opt("endMs", row.endMs),
                  ...(row.outcome !== "" && { outcome: row.outcome }),
                  ...(row.wrapUp === true && { wrapUp: true as const }),
                },
              ]
            : []
        );

        // A saved done outcome is authoritative; launch history only fills in when none exists.
        const served = run.launches.findLast((row) => row.launched);

        const reserve =
          served?.targetSlot === undefined ? undefined : served.slot;

        const responder =
          run.outcome?.state === "done" ? run.responder?.slot : reserve;

        const model = recordedModel(
          run.responder?.model ?? served?.model ?? run.target?.model
        );

        return {
          slot,
          ...(responder !== slot && opt("responder", responder)),
          ...(model !== UNRECORDED_NAME && { model }),
          attempts: run.ranNative
            ? [...attempts, { surface: "native" as const }]
            : attempts,
        };
      }),
  }));

// SECTION: findings and choices

export const reviewFacts = (round: ReviewedRound, fold: Fold) => {
  const findings = round.findings?.findings;

  if (!findings) {
    return null;
  }

  const ruled = byRulingState(() => 0);
  const raised = noSeverities();
  const reraised = new Set<string>();
  let recurring = 0;
  let fixInduced = 0;

  const rulings = rowsOf(fold, "ruling");

  const rulingOf = (id: string) =>
    latestRuling(rulings, round.review, id)?.data.ruling;

  for (const finding of findings) {
    const ruling = rulingOf(finding.id);

    ruled[isRuling(ruling) ? ruling : "open"] += 1;

    if (isSeverity(finding.severity)) {
      raised[finding.severity] += 1;
    }

    if (finding.recurrence || finding.unresolved) {
      recurring += 1;
    }

    if (finding.origin === "fix-induced") {
      fixInduced += 1;
    }

    // Only a re-raise of a rejected finding is churn; an accepted or unruled finding returns by design.
    for (const earlier of [finding.recurrence?.of, finding.unresolved?.of]) {
      if (typeof earlier === "string" && rulingOf(earlier) === "rejected") {
        reraised.add(earlier);
      }
    }
  }

  const cause = ROUND_CAUSES.find(
    (primary) => primary === round.findings?.cause?.primary
  );

  return {
    phase: round.key,
    round: round.round,
    ...ruled,
    raised,
    recurring,
    ...(reraised.size && { reraised: [...reraised] }),
    ...(cause && { cause }),
    ...(fixInduced > 0 && { fixInduced }),
  };
};

/** Reads rulings only, never `findings.json`, so a step-back for a round without a findings file still counts. */
export const reviewChoiceFacts = (
  session: string,
  fold: Fold
): ReviewChoiceFacts[] => {
  const reviews = new Map<
    string,
    {
      fixes: Map<string, string | undefined>;
      stepBacks: ReviewChoiceFacts["stepBacks"];
    }
  >();

  for (const { data } of rowsOf(fold, "ruling")) {
    const finding = parseReviewSubject(data.subject);
    const stepBack = STEP_BACK_SUBJECT.parse(data.subject);
    const review = finding?.review ?? stepBack?.["review"];

    if (review === undefined) {
      continue;
    }

    const entry = reviews.get(review) ?? {
      fixes: new Map<string, string | undefined>(),
      stepBacks: [],
    };

    reviews.set(review, entry);

    if (finding) {
      // NOTE: the latest ruling per finding wins, as in the accepted and rejected counts; a later non-accepted ruling clears the choice.
      entry.fixes.set(
        finding.finding,
        data.ruling === "accepted" ? data.fix : undefined
      );
    } else {
      const outcome = STEP_BACK_OUTCOMES.find((name) => name === data.ruling);

      if (outcome !== undefined) {
        entry.stepBacks.push({ round: Number(stepBack?.["round"]), outcome });
      }
    }
  }

  return [...reviews].flatMap(([review, { fixes, stepBacks }]) => {
    const choices = [...fixes.values()];
    const proposed = choices.filter((fix) => fix === "proposed").length;
    const alternative = choices.filter(isAlternativeFix).length;

    return proposed + alternative + stepBacks.length
      ? [{ phase: keyOf(session, review), proposed, alternative, stepBacks }]
      : [];
  });
};
