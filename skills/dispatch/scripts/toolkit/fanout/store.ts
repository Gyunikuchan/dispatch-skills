import crypto from "node:crypto";
import path from "node:path";

import type { FailureClass } from "../../lib/failure-class.ts";
import { isRecord } from "../../lib/json.ts";
import { writeJsonAtomic } from "../../lib/node-fs-ext.ts";
import { isPlatformId } from "../../lib/platform-registry.ts";
import type { DelegateRequest } from "../../platforms/types.ts";
import type { WrapUpPolicy, RosterSlot } from "../../policy/roster.ts";
import type { DiagnosticEvent } from "../domain/diagnostic-events.ts";
import { isSlotLabel, SLOT_LABEL_SOURCE } from "../domain/ids.ts";
import type { NativeFailure } from "../handler.ts";
import { launchLine, summaryLaunch } from "../host-config.ts";
import { entriesOrEmpty, readStoredAs, valueOrRefuse } from "../stored-file.ts";

export type SoftWrapUp = NonNullable<DelegateRequest["softWrapUp"]>;

export type WrapUpRecord = Parameters<SoftWrapUp["onOutcome"]>[0] & {
  trigger: "peers" | "soft-cap";
  elapsedMs: number;
};

export interface BlockedAttempt {
  platform: string;
  model: string | null;
  reason: string;
  reasonHash: string;
}

export interface VoiceFailure {
  platform: string;
  model: string | null;
  cls: FailureClass;
  reason: string;
}

export type Validation =
  | { ok: true; text: string }
  | {
      ok: false;
      cls: FailureClass;
      reason: string;
      blocked?: { reason: string; reasonHash: string };
    };

/** `reason` is the text shown to the host. */
export interface VoiceEnd {
  cls: FailureClass;
  reason: string;
}

export type SlotOutcome = { slot: string; blocked?: BlockedAttempt[] } & (
  | {
      state: "done";
      text: string;
      responder: {
        slot: string;
        platform: string;
        model: string | null;
        native: boolean;
        effort?: string;
      };
    }
  | {
      state: "native";
      promptPath: string;
      replyPath: string;
      platform: string;
      attempt: string;
      cwd: string;
      model?: string | readonly string[];
      effort?: string;
      launchAs: string;
      /** Why the last reply was rejected; the attempt stays open. */
      error?: string;
      /** The attempt has ended; the call that saved it, or the next one, launches what answers instead. */
      failure?: VoiceEnd;
    }
  | ({ state: "failed" } & VoiceEnd)
);

export type NativeOutcome = Extract<SlotOutcome, { state: "native" }>;

export type FailedOutcome = Extract<SlotOutcome, { state: "failed" }>;

/** Null leaves the choice to the platform. */
export const firstModelOf = ({
  model,
}: {
  model?: string | readonly string[] | undefined;
}) => (typeof model === "string" ? model : (model?.[0] ?? null));

const nativeModels = (model: string | readonly string[] | undefined) => {
  if (model === undefined) {
    return [];
  }

  return typeof model === "string" ? [model] : [...model];
};

export const nativeLaunchAs = (
  model: string | readonly string[] | undefined,
  effort: string | undefined
) => launchLine(nativeModels(model), effort ?? null);

export const nativeSummaryItems = (outcomes: readonly NativeOutcome[]) => [
  ...new Set(
    outcomes.map((outcome) =>
      summaryLaunch(nativeModels(outcome.model), outcome.effort ?? null)
    )
  ),
];

// Only fan-out writes slot and state files; these guards prove the tag and the table, not every field.
const isSlotOutcome = (value: unknown): value is SlotOutcome =>
  isRecord(value) &&
  typeof value["slot"] === "string" &&
  (value["state"] === "done" ||
    value["state"] === "native" ||
    value["state"] === "failed");

const isFanoutState = (value: unknown): value is FanoutState =>
  isRecord(value) &&
  (value["reserve"] === undefined ||
    (isRecord(value["reserve"]) &&
      typeof value["reserve"]["owner"] === "string")) &&
  (value["failures"] === undefined || isRecord(value["failures"])) &&
  (value["wrapUps"] === undefined || isRecord(value["wrapUps"])) &&
  (value["wave"] === undefined ||
    value["wave"] === "pending" ||
    value["wave"] === "done") &&
  (value["nativeLaunched"] === undefined || value["nativeLaunched"] === true);

export interface ReviewLaunch {
  round: { review: string; round: number };
  /** Saved with each failed attempt. */
  wholeTarget: boolean;
  /** Gives a fresh CLI launch the same brief file in every round. */
  spillDir: string;
  /** Explicit pins skip the dead-CLI open check. */
  pinned: boolean;
  /** The generation directory of the round whose sessions a confirmation-only voice resumes. */
  priorDir?: string;
  /** Asks a voice for the report that its answer lacks, in one line; the failed check follows it. */
  reportRequest: string;
  wrapUp?: WrapUpPolicy;
}

export interface FanOutInput {
  dir: string;
  slots: readonly RosterSlot[];
  prompt: (slot: RosterSlot) => string;
  validate: (text: string, logicalSlot: string) => Validation;
  cwd: string;
  /** Active session directory; also forwarded so the delegate guard can exempt its artifacts. */
  sessionRoot: string;
  /** Present only for a review round; it also selects the round-level dead-CLI breaker in place of the attempt-level one. */
  review?: ReviewLaunch;
  nativeFailures?: readonly NativeFailure[];
}

export const fanoutStateFile = (dir: string) => path.join(dir, "fanout.json");

export const LOGS_DIR = "logs";

export const PROMPTS_DIR = "prompts";

export const REPLIES_DIR = "replies";

export const SLOTS_DIR = "slots";

const SLOT_FILE_EXTENSION = ".json";

export const slotFile = (dir: string, slot: string) =>
  path.join(dir, SLOTS_DIR, `${slot}${SLOT_FILE_EXTENSION}`);

/** A name need not be a valid slot label. */
export const savedSlots = (dir: string) =>
  entriesOrEmpty(path.join(dir, SLOTS_DIR))
    .filter(({ name }) => name.endsWith(SLOT_FILE_EXTENSION))
    .map(({ name }) => path.basename(name, SLOT_FILE_EXTENSION))
    .toSorted((a, b) => a.localeCompare(b));

export const readSlot = (dir: string, slot: string) =>
  readStoredAs(slotFile(dir, slot), isSlotOutcome);

/** Each caller decides what an unusable file means. */
export const readSlots = (dir: string) =>
  savedSlots(dir).map((slot) => readSlot(dir, slot));

/** The nonce keeps a late write of a stopped attempt out of the next one. */
export const replyName = (slot: string, nonce: string) => `${slot}.${nonce}.md`;

/** `<slot>.md` beside it is the prompt of the CLI voice. */
export const nativePromptName = (slot: string) => `${slot}.native.md`;

export const attemptsFile = (dir: string) => path.join(dir, "attempts.json");

interface FailedAttempt {
  slot: string;
  seq: number;
  wholeTarget: boolean;
  outcome: string;
}

export const isFailedAttempts = (value: unknown): value is FailedAttempt[] =>
  Array.isArray(value) &&
  value.every(
    (item) =>
      isRecord(item) &&
      typeof item["slot"] === "string" &&
      Number.isSafeInteger(item["seq"]) &&
      typeof item["wholeTarget"] === "boolean"
  );

/** Precedes the failed slot file, because coverage reads a failed slot without an entry as unreadable. */
export const appendFailedAttempt = (dir: string, attempt: FailedAttempt) => {
  const file = attemptsFile(dir);

  writeJsonAtomic(file, [
    ...(valueOrRefuse(readStoredAs(file, isFailedAttempts)) ?? []),
    attempt,
  ]);
};

const ATTEMPT_ID = new RegExp(
  `^(?<slot>${SLOT_LABEL_SOURCE})#(?<nonce>[a-f0-9]{6})$`,
  "u"
);

/** 6 hex characters, the only form that `ATTEMPT_ID` accepts. */
export const makeNonce = () =>
  crypto.randomUUID().replaceAll("-", "").slice(0, 6);

export const attemptId = (slot: string, nonce: string) => `${slot}#${nonce}`;

export const attemptSlot = (attempt: string) => attempt.split("#")[0] ?? "";

/** Undefined for a malformed attempt ID, which recovery does not trust. */
export const parseAttemptId = (value: unknown) => {
  const groups =
    typeof value === "string" ? ATTEMPT_ID.exec(value)?.groups : undefined;

  return groups?.["slot"] !== undefined && groups["nonce"] !== undefined
    ? { slot: groups["slot"], nonce: groups["nonce"] }
    : undefined;
};

export const readFanoutState = (dir: string) =>
  readStoredAs(fanoutStateFile(dir), isFanoutState);

export interface FanoutState {
  /** Set once the host's native voices are launched and saved; `pending` until the CLI voices beside them have run. */
  wave?: "pending" | "done";
  /** `claimed` lets its owner take the reserve again after a crash; `consumed` ends it for every slot. */
  reserve?: { owner: string; state: "claimed" | "consumed" } | undefined;
  /** A native voice launched in this generation: the change check tells a lost baseline from a round that never needed one. */
  nativeLaunched?: true;
  /** Failed CLI models by logical slot, in cascade order. */
  failures?: Readonly<Record<string, readonly VoiceFailure[]>>;
  /** Triggered and skipped early wrap-ups by logical slot, one per attempt. */
  wrapUps?: Readonly<Record<string, readonly WrapUpRecord[]>>;
}

/** One entry per logical blocked attempt: repeated modes keep the same alias once, distinct reasons stay apart. */
export const mergeBlocked = (
  ...lists: readonly (readonly BlockedAttempt[] | undefined)[]
) => {
  const out: BlockedAttempt[] = [];

  for (const list of lists) {
    for (const entry of list ?? []) {
      if (
        out.some(
          (item) =>
            item.platform === entry.platform &&
            item.model === entry.model &&
            item.reasonHash === entry.reasonHash
        )
      ) {
        continue;
      }

      out.push(entry);
    }
  }

  return out;
};

export const readState = (dir: string): FanoutState =>
  valueOrRefuse(readFanoutState(dir)) ?? {};

const answeringVoice = (dir: string, slot: string) => {
  const saved = savedOutcome(dir, slot);

  if (saved?.state === "native") {
    return { platform: saved.platform, model: firstModelOf(saved) };
  }

  return saved?.state === "done"
    ? { platform: saved.responder.platform, model: saved.responder.model }
    : null;
};

/** Slots where another voice took over from a failed CLI model; a slot without an answer reports its own failure. */
export const fallbacksOf = (dir: string) => {
  try {
    const { failures = {} } = readState(dir);

    return Object.entries(failures).flatMap(([slot, all]) => {
      const by = answeringVoice(dir, slot);

      // A model that answers in a later mode took over only from the models before it.
      const own = all.findIndex(
        (entry) => entry.platform === by?.platform && entry.model === by.model
      );

      const failed = own === -1 ? all : all.slice(0, own);

      return by && failed.length ? [{ slot, failed, by }] : [];
    });
  } catch {
    // Fail open: the report is advisory, so a file fault never fails a finished round.
    return [];
  }
};

export const wrapUpsOf = (dir: string) => {
  try {
    return readState(dir).wrapUps ?? {};
  } catch {
    // Fail open: the record is advisory, so a file fault never fails a finished round.
    return {};
  }
};

export const writeState = (dir: string, state: FanoutState) => {
  writeJsonAtomic(fanoutStateFile(dir), state);
};

/** Undefined before the slot has an outcome; a malformed file refuses as `review-corrupt`. */
export const savedOutcome = (dir: string, slot: string) =>
  valueOrRefuse(readSlot(dir, slot)) ?? undefined;

/** Saved voices whose slot left the roster, with a target rebuilt from each; a settled failure stays dropped, and so does an unreadable file. */
export const savedOrphans = (dir: string, targets: readonly RosterSlot[]) => {
  let slots: string[];

  try {
    slots = savedSlots(dir).filter(isSlotLabel);
  } catch {
    return [];
  }

  return slots.flatMap((slot) => {
    const read = readSlot(dir, slot);

    if (
      targets.some((entry) => entry.slot === slot) ||
      read.state !== "ok" ||
      read.value.state === "failed"
    ) {
      return [];
    }

    const { value: saved } = read;

    const { platform, model, effort } =
      saved.state === "native" ? saved : saved.responder;

    if (!isPlatformId(platform)) {
      return [];
    }

    const target: RosterSlot = {
      slot,
      platform,
      native: false,
      reserve: false,
      ...(model !== undefined && model !== null && { model }),
      ...(effort !== undefined && { effort }),
    };

    return [{ target, saved }];
  });
};

// Distributes over the event union so each kind keeps its own detail fields.
type EventDetail<T> = T extends unknown
  ? Omit<T, "subject" | "slot" | "platform" | "model" | "attempt">
  : never;

export type Emit = (
  slot: {
    slot: string;
    platform: string;
    model?: string | readonly string[] | undefined;
    effort?: string;
  },
  event: EventDetail<DiagnosticEvent>
) => void;

/** Slot names become file names, so a malformed one must not lead a path out of its directory. */
export const assertSlotLabels = (slots: readonly RosterSlot[]) => {
  for (const { slot } of slots) {
    if (!isSlotLabel(slot)) {
      throw new Error(`Invalid roster slot ${JSON.stringify(slot)}`);
    }
  }
};

export const throwRejected = (
  results: readonly PromiseSettledResult<unknown>[]
) => {
  const rejected = results.find((result) => result.status === "rejected");

  if (rejected?.status === "rejected") {
    throw rejected.reason;
  }
};
