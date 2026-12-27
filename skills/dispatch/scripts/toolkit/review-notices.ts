import { escalationReview } from "./domain/ids.ts";
import type { StepBack } from "./domain/types.ts";
import type { BlockedAttempt } from "./fanout/store.ts";
import { readState, savedOutcome } from "./fanout/store.ts";
import { clipBytes, SUMMARY_MAX_BYTES } from "./output.ts";
import { isQuotedByUser } from "./records.ts";
import type { LedgerRecord } from "./records.ts";
import {
  readRound,
  reviewGenerationDirectory,
  reviewRoundDirectory,
  savedRounds,
} from "./review-state.ts";

type BlockedEntry = { slot: string } & BlockedAttempt;

const BREAKER_RECOVERY =
  "after its CLI works again, session quota-reprobe lets a dead-cli-breaker reviewer run";

const breakerStopped = (dir: string) => {
  try {
    return Object.values(readState(dir).failures ?? {}).some((failures) =>
      failures.some(({ reason }) => reason === "dead-cli-breaker")
    );
  } catch {
    // NOTE: the note is advisory, so an unreadable state never fails a round.
    return false;
  }
};

/** Empty unless the breaker ended a slot of the generation in `dir`, or skipped one. */
export const breakerNote = (dir: string, skipped: readonly string[]) =>
  skipped.length || breakerStopped(dir) ? `; ${BREAKER_RECOVERY}` : "";

/** For a coverage gate: empty without a breaker-closed slot, and past the ceiling, where no recovery earns another round. */
export const coverageBreakerNote = (
  { live, skipped }: { live: readonly string[]; skipped: readonly string[] },
  past: boolean
) =>
  past || !skipped.length
    ? ""
    : `; ${BREAKER_RECOVERY}${live.length ? "" : ", and a grant runs no round until then"}`;

interface BlockerEntry {
  slot: string;
  reason: string;
  rounds: [number, number];
}

// Leaves the summary room for counts and at least one finding.
const BLOCKED_NOTICE_BYTES = 400;

/** Reads the current generation, so a resumed pending run keeps its blocked attempts. */
const blockedEntries = (directory: string, number: number) => {
  const root = reviewRoundDirectory(directory, number);

  const metadata = readRound(root);

  if (!metadata) {
    return [];
  }

  const generation = reviewGenerationDirectory(root, metadata.generation);

  return metadata.roster.flatMap((slot) =>
    (savedOutcome(generation, slot.slot)?.blocked ?? []).map((entry) => ({
      slot: slot.slot,
      ...entry,
    }))
  );
};

/** Same slot and reason identity in the nearest earlier round that has findings; a narrowed slot has no partner. */
const blockersFor = (
  directory: string,
  number: number,
  blocked: readonly BlockedEntry[]
) => {
  const previous = savedRounds(directory).findLast(
    (saved) => saved.number < number && saved.complete
  )?.number;

  if (previous === undefined) {
    return [];
  }

  const prior = new Set(
    blockedEntries(directory, previous).map(
      (entry) => `${entry.slot}\0${entry.reasonHash}`
    )
  );

  const seen = new Set<string>();
  const blockers: BlockerEntry[] = [];

  for (const entry of blocked) {
    const key = `${entry.slot}\0${entry.reasonHash}`;

    if (!prior.has(key) || seen.has(key)) {
      continue;
    }

    seen.add(key);
    blockers.push({
      slot: entry.slot,
      reason: entry.reason,
      rounds: [previous, number],
    });
  }

  return blockers;
};

const blockedNotice = (
  blocked: readonly BlockedEntry[],
  blockers: readonly BlockerEntry[]
) => {
  const items = [
    ...blockers.map(
      (entry) =>
        `orchestrator blocker ${entry.slot}: ${entry.reason} (rounds ${entry.rounds[0]}-${entry.rounds[1]})`
    ),
    ...blocked.map((entry) => `blocked ${entry.slot}: ${entry.reason}`),
  ];

  const reserve = Buffer.byteLength(`; +${items.length} more blocked`, "utf-8");
  const shown: string[] = [];

  let bytes = 0;

  for (const item of items) {
    const text = clipBytes(item, 160);
    const size = Buffer.byteLength(text, "utf-8") + 2;

    if (shown.length && bytes + size + reserve > BLOCKED_NOTICE_BYTES) {
      break;
    }

    shown.push(text);
    bytes += size;
  }

  const omitted = items.length - shown.length;

  return shown.join("; ") + (omitted ? `; +${omitted} more blocked` : "");
};

const listed = (all: readonly string[], shown: number, pointer: string) =>
  all.slice(0, shown).join(", ") +
  (shown === all.length
    ? ""
    : `${shown ? ", " : ""}+${all.length - shown} more in findings.json ${pointer}`);

const fitNames = (
  count: number,
  text: (shown: number) => string,
  room: number
) => {
  let shown = count;

  while (shown > 0 && Buffer.byteLength(text(shown), "utf-8") > room) {
    shown -= 1;
  }

  return text(shown);
};

// NOTE: names take only the bytes the rest of the head leaves; the counts, the `step-back due` words and the pointers stay even when the suffixes overflow, so the CLI cap cuts the suffixes first.
export const hotUnitsNotice = (
  units: readonly {
    unit: string;
    hot: boolean;
    hotStreak: number;
    delta?: number;
  }[],
  restBytes: number,
  stepBack?: StepBack
) => {
  const hot = units.filter((unit) => unit.hot);

  const names = hot.map(
    (unit) =>
      `${clipBytes(unit.unit, 40)} ×${unit.hotStreak}${
        unit.delta === undefined
          ? ""
          : ` ${unit.delta < 0 ? "-" : "+"}${Math.abs(unit.delta)} B`
      }`
  );

  const dueNames = (stepBack?.units ?? []).map((unit) => clipBytes(unit, 40));

  const hotText = (shown: number) =>
    `; ${hot.length} hot unit${hot.length === 1 ? "" : "s"}: ${listed(names, shown, "units")}`;

  const dueText = (shown: number) =>
    `; step-back due: ${[
      ...(dueNames.length ? [listed(dueNames, shown, "stepBack")] : []),
      ...(stepBack?.fixInduced
        ? [`fix-induced ${stepBack.fixInduced[0]} of ${stepBack.fixInduced[1]}`]
        : []),
    ].join("; ")}`;

  const room = SUMMARY_MAX_BYTES - restBytes;
  // The hot-unit list yields to the clause: reserve the clause at its shortest.
  const hotRoom = stepBack ? room - Buffer.byteLength(dueText(0)) : room;
  const hotPart = hot.length ? fitNames(names.length, hotText, hotRoom) : "";

  return (
    hotPart +
    (stepBack
      ? fitNames(
          dueNames.length,
          dueText,
          room - Buffer.byteLength(hotPart, "utf-8")
        )
      : "")
  );
};

// Only a later open record of the same id reopens a decision, so tool resolutions neither list nor remove one.
export const userDecisions = (
  records: readonly LedgerRecord<"escalation">[],
  review: string,
  startSeq: number
) => {
  const ofReview = records.filter(
    (row) => row.seq <= startSeq && escalationReview(row.data.id) === review
  );

  return [...new Set(ofReview.map((row) => row.data.id))].flatMap((id) => {
    const rows = ofReview.filter((row) => row.data.id === id);

    const decision = rows
      .filter(isQuotedByUser)
      .findLast((row) => row.data.state === "resolved");

    if (
      !decision ||
      rows.some((row) => row.seq > decision.seq && row.data.state === "open")
    ) {
      return [];
    }

    return [
      {
        id,
        summary: decision.data.summary,
        quote: decision.quote,
      },
    ];
  });
};

export const blockedReport = (directory: string, number: number) => {
  const blocked = blockedEntries(directory, number);
  const blockers = blockersFor(directory, number, blocked);

  return {
    notice: blockedNotice(blocked, blockers),
    fields: {
      ...(blocked.length && {
        blocked: blocked.map(({ slot, platform, model, reason }) => ({
          slot,
          platform,
          model,
          reason,
        })),
      }),
      ...(blockers.length && { blockers }),
    },
  };
};
