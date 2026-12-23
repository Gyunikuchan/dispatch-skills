import fs from "node:fs";
import path from "node:path";

import type { FailureClass } from "../../lib/failure-class.ts";
import { nodeErrorCode } from "../../lib/fs-ext.ts";
import { isRecord, parseJson } from "../../lib/json.ts";
import { readTextIfPresent, writeJsonAtomic } from "../../lib/node-fs-ext.ts";
import { launchLine, summaryLaunch } from "../../lib/platform.ts";
import { sessionDbExists } from "../../lib/session-db.ts";
import type { DelegateRequest } from "../../platforms/types.ts";
import type { WrapUpPolicy, RosterSlot } from "../../policy/roster.ts";
import type { DiagnosticEvent } from "../domain/diagnostics-types.ts";
import { isSlotLabel, SLOT_LABEL_SOURCE } from "../domain/ids.ts";
import type { NativeFailure } from "../handler.ts";
import { ToolError } from "../output.ts";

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

/** A CLI model that failed in a slot's cascade. */
export interface VoiceFailure {
  platform: string;
  model: string | null;
  cls: FailureClass;
  reason: string;
}

export type Validation =
  | { ok: true; text?: string }
  | {
      ok: false;
      cls: FailureClass;
      reason: string;
      blocked?: { reason: string; reasonHash: string };
    };

/** Why a voice gave no answer; `reason` is the text shown to the host. */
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

/** Distinct first-model summary launch lines for pending native descriptors. */
export const nativeSummaryItems = (outcomes: readonly NativeOutcome[]) => [
  ...new Set(
    outcomes.map((outcome) =>
      summaryLaunch(nativeModels(outcome.model), outcome.effort ?? null)
    )
  ),
];

// Only fan-out writes slot and state files; these guards prove the tag and the table, not every field.
export const isSlotOutcome = (value: unknown): value is SlotOutcome =>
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

const parseSavedOutcome = (text: string) => {
  const parsed: unknown = parseJson(text);

  if (!isSlotOutcome(parsed)) {
    throw new TypeError("Saved slot outcome has no state");
  }

  return parsed;
};

export interface ReviewLaunch {
  round: { review: string; round: number };
  /** Whether the round reviews its whole target; saved with each failed attempt. */
  wholeTarget: boolean;
  /** Gives a fresh CLI launch the same brief file in every round. */
  spillDir: string;
  /** Explicit pins skip the dead-CLI open check. */
  pinned: boolean;
  /** The generation directory of the round whose sessions a confirmation-only voice resumes. */
  priorDir?: string;
  /** When to wrap up a slow CLI voice early. */
  wrapUp?: WrapUpPolicy;
}

export interface FanOutInput {
  dir: string;
  /** The targets, then the reserve. */
  slots: readonly RosterSlot[];
  prompt: string | ((slot: RosterSlot) => string);
  validate: (text: string, logicalSlot: string) => Validation;
  cwd?: string;
  /** Active session directory; forwarded so the delegate guard can exempt its artifacts. */
  sessionRoot?: string;
  /** Present only for a review round; it also selects the round-level dead-CLI breaker in place of the attempt-level one. */
  review?: ReviewLaunch;
  nativeFailures?: readonly NativeFailure[];
  /** Called for each report whose attempt no slot held when the call started. */
  onIgnoredReport?: (attempt: string) => void;
}

/** The fan-out state file of one generation directory. */
export const fanoutStateFile = (dir: string) => path.join(dir, "fanout.json");

/** The prompts directory of one generation directory. */
export const PROMPTS_DIR = "prompts";

/** The replies directory of one generation directory. */
export const REPLIES_DIR = "replies";

/** The saved-outcome directory of one generation directory. */
export const SLOTS_DIR = "slots";

/** The saved outcome file of one slot. */
export const slotFile = (dir: string, slot: string) =>
  path.join(dir, SLOTS_DIR, `${slot}.json`);

/** The reply file name of one native attempt; the nonce keeps a late write of a stopped attempt out of the next one. */
export const replyName = (slot: string, nonce: string) => `${slot}.${nonce}.md`;

/** The prompt file of a native attempt; `<slot>.md` beside it is the CLI voice's. */
export const nativePromptName = (slot: string) => `${slot}.native.md`;

/** The failed attempts of one generation directory. */
export const attemptsFile = (dir: string) => path.join(dir, "attempts.json");

/** One failed attempt of a review slot; coverage counts them. */
export interface FailedAttempt {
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

const savedAttempts = (file: string) => {
  const text = readTextIfPresent(file);
  let saved: unknown;

  try {
    saved = text === null ? [] : parseJson(text);
  } catch {
    saved = undefined;
  }

  if (!isFailedAttempts(saved)) {
    throw new ToolError(
      2,
      "review-corrupt",
      `Malformed review JSON at ${file}`
    );
  }

  return saved;
};

/** Appends one failed attempt. It precedes the failed slot file, because coverage reads a failed slot without an entry as unreadable. */
export const appendFailedAttempt = (dir: string, attempt: FailedAttempt) => {
  const file = attemptsFile(dir);

  writeJsonAtomic(file, [...savedAttempts(file), attempt]);
};

const ATTEMPT_ID = new RegExp(
  `^(?<slot>${SLOT_LABEL_SOURCE})#(?<nonce>[a-f0-9]{6})$`,
  "u"
);

/** A native attempt ID `<physical slot>#<nonce>`. */
export const attemptId = (slot: string, nonce: string) => `${slot}#${nonce}`;

/** The physical slot an attempt ID names. */
export const attemptSlot = (attempt: string) => attempt.split("#")[0] ?? "";

/** A well-formed attempt ID's slot and 6-hex nonce, as `makeNonce` writes it; recovery trusts no other form. */
export const parseAttemptId = (value: unknown) => {
  const groups =
    typeof value === "string" ? ATTEMPT_ID.exec(value)?.groups : undefined;

  return groups?.["slot"] !== undefined && groups["nonce"] !== undefined
    ? { slot: groups["slot"], nonce: groups["nonce"] }
    : undefined;
};

/** One generation's fan-out state; a torn, null or non-object file is unreadable, and any read error other than ENOENT is rethrown. */
export const readFanoutState = (
  dir: string
):
  | { state: "missing" }
  | { state: "unreadable" }
  | { state: "ok"; value: FanoutState } => {
  let raw: string;

  try {
    raw = fs.readFileSync(fanoutStateFile(dir), "utf-8");
  } catch (error) {
    if (nodeErrorCode(error) === "ENOENT") {
      return { state: "missing" };
    }

    throw error;
  }

  let data: unknown;

  try {
    data = parseJson(raw);
  } catch (error) {
    if (error instanceof SyntaxError) {
      return { state: "unreadable" };
    }

    throw error;
  }

  return isFanoutState(data)
    ? { state: "ok", value: data }
    : { state: "unreadable" };
};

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

export const cliWaveState = (dir: string) => {
  const read = readFanoutState(dir);

  return read.state === "ok" ? read.value.wave : undefined;
};

export const sessionOf = (directory: string) => {
  let current = path.resolve(directory);

  for (;;) {
    if (sessionDbExists(current)) {
      return current;
    }

    const parent = path.dirname(current);

    if (parent === current) {
      throw new Error("Fan-out directory has no session.db ancestor");
    }

    current = parent;
  }
};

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

export const readState = (dir: string): FanoutState => {
  const read = readFanoutState(dir);

  if (read.state === "unreadable") {
    throw new TypeError(`Fan-out state is unreadable: ${fanoutStateFile(dir)}`);
  }

  return read.state === "ok" ? read.value : {};
};

const answeringVoice = (dir: string, slot: string) => {
  const saved = readOutcome(dir, slot);

  if (saved.state === "native") {
    return {
      platform: saved.platform,
      model: nativeModels(saved.model)[0] ?? null,
    };
  }

  return saved.state === "done"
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

/** The early wrap-ups a generation recorded. */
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

const readOutcome = (dir: string, slot: string) =>
  parseSavedOutcome(fs.readFileSync(slotFile(dir, slot), "utf-8"));

/** The saved outcome of `slot`, or undefined when none is saved. */
export const savedOutcome = (dir: string, slot: string) => {
  try {
    return readOutcome(dir, slot);
  } catch (error) {
    if (nodeErrorCode(error) === "ENOENT") {
      // oxlint-disable-next-line unicorn/no-useless-undefined -- explicit undefined keeps consistent-return satisfied across the missing-file and parsed branches.
      return undefined;
    }

    throw error;
  }
};

/** Saved voices whose slot left the roster, with a target rebuilt from each; a settled failure stays dropped, and so does an unreadable file. */
export const savedOrphans = (dir: string, targets: readonly RosterSlot[]) => {
  let files: string[];

  try {
    files = fs.readdirSync(path.join(dir, SLOTS_DIR));
  } catch {
    return [];
  }

  return files.flatMap((file) => {
    const slot = file.endsWith(".json") ? file.slice(0, -5) : undefined;

    if (!isSlotLabel(slot) || targets.some((entry) => entry.slot === slot)) {
      return [];
    }

    let saved: SlotOutcome;

    try {
      saved = readOutcome(dir, slot);
    } catch {
      return [];
    }

    if (saved.state === "failed") {
      return [];
    }

    const { platform, model, effort } =
      saved.state === "native" ? saved : saved.responder;

    const target: RosterSlot = {
      slot,
      platform,
      index: Number(slot.slice(slot.lastIndexOf("[") + 1, -1)),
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
