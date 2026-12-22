import fs from "node:fs";
import path from "node:path";

import { nodeErrorCode } from "../../lib/fs-ext.ts";
import { isRecord, parseJson } from "../../lib/json.ts";
import { writeAtomic } from "../../lib/node-fs-ext.ts";
import { launchLine, summaryLaunch } from "../../lib/platform.ts";
import { sessionDbExists } from "../../lib/session-db.ts";
import type { DelegateRequest } from "../../platforms/types.ts";
import type { quotaSnapshot } from "../../policy/quota.ts";
import type { Roster, WrapUpPolicy } from "../../policy/roster.ts";
import type { DiagnosticEvent } from "../domain/diagnostics-types.ts";
import { isSlotLabel, SLOT_LABEL_SOURCE } from "../domain/ids.ts";
import type { RosterSlot } from "../domain/types.ts";
import type { CliDeps, NativeFailure } from "../handler.ts";
import type { FailureClass } from "../types.ts";

type SoftWrapUp = NonNullable<DelegateRequest["softWrapUp"]>;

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

export type SlotOutcome = { slot: string; blocked?: BlockedAttempt[] } & (
  | {
      state: "done";
      text: string;
      responder?: {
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
      launchAs?: string;
      error?: string;
      cliFallback?: true;
      nativeError?: string;
    }
  | { state: "failed"; cls: FailureClass; reason: string; cliOnly?: true }
);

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
export const nativeSummaryItems = (
  outcomes: readonly Extract<SlotOutcome, { state: "native" }>[]
) => [
  ...new Set(
    outcomes.map((outcome) =>
      summaryLaunch(nativeModels(outcome.model), outcome.effort ?? null)
    )
  ),
];

const normalizeNative = (outcome: SlotOutcome) => {
  if (outcome.state !== "native") {
    return outcome;
  }

  return {
    ...outcome,
    launchAs: outcome.launchAs ?? nativeLaunchAs(outcome.model, outcome.effort),
  };
};

// Only fan-out writes slot and state files; these guards prove the tag and the table, not every field.
const isSavedOutcome = (value: unknown): value is SlotOutcome =>
  isRecord(value) && typeof value["state"] === "string";

const isFanoutState = (value: unknown): value is FanoutState =>
  isRecord(value) &&
  (value["reserveUsedBy"] === undefined ||
    typeof value["reserveUsedBy"] === "string") &&
  (value["failures"] === undefined || isRecord(value["failures"])) &&
  (value["wrapUps"] === undefined || isRecord(value["wrapUps"])) &&
  ["nativeFirst", "cliWaveDone", "nativeLaunched"].every(
    (flag) => value[flag] === undefined || value[flag] === true
  );

const parseSavedOutcome = (text: string) => {
  const parsed: unknown = parseJson(text);

  if (!isSavedOutcome(parsed)) {
    throw new TypeError("Saved slot outcome has no state");
  }

  return parsed;
};

/** The CLI session a voice left in an earlier round; usage fields are saved values the voice validates. */
export interface PriorSession {
  sessionId: string;
  platform: string;
  model: string | null;
  mode: string;
  sessionUsage?: unknown;
  usageBaseline?: unknown;
  usageWindowEndMs?: unknown;
}

export interface FanOutInput {
  dir: string;
  slots: readonly RosterSlot[] | Roster;
  prompt: string | ((slot: RosterSlot) => string);
  validate: (text: string, logicalSlot: string) => Validation;
  cwd?: string;
  /** Active session directory; forwarded so the delegate guard can exempt its artifacts. */
  sessionRoot?: string;
  /** Review spill directory; set only by review rounds so fresh CLI launches get a stable per-slot brief file. */
  spillDir?: string;
  /** Set only by review rounds: the review and its live round. Selects the round-level dead-CLI breaker in place of the attempt-level one. */
  round?: { review: string; round: number };
  /** Set only by review rounds: explicit pins skip the dead-CLI open check. */
  pinsBypass?: boolean;
  /** Set only by review rounds: by logical slot, the session a confirmation-only voice resumes. */
  priorSessions?: Readonly<Record<string, PriorSession>>;
  quota?: ReturnType<typeof quotaSnapshot>;
  /** Set only by review rounds: when to wrap up a slow CLI voice early. */
  wrapUp?: WrapUpPolicy;
  onFailed?: (
    slot: string,
    outcome: Extract<SlotOutcome, { state: "failed" }>
  ) => void;
  nativeFirstPlatforms?: readonly string[];
  nativeFailures?: readonly NativeFailure[];
  onIgnoredReport?: (attempt: string) => void;
  /** Set only by the second pass of `fanOutComplete`: appended orphans never make a round mixed. */
  withOrphans?: true;
}

/** The fan-out state file of one generation directory. */
export const fanoutStateFile = (dir: string) => path.join(dir, "fanout.json");

/** The replies directory of one generation directory. */
export const REPLIES_DIR = "replies";

/** The saved-outcome directory of one generation directory. */
export const SLOTS_DIR = "slots";

/** The saved outcome file of one slot. */
export const slotFile = (dir: string, slot: string) =>
  path.join(dir, SLOTS_DIR, `${slot}.json`);

/** A native reply file name: `<slot>.<nonce>.md`, or `<slot>.md` for a reply written before attempts carried a nonce. */
export const replyName = (slot: string, nonce?: string) =>
  nonce === undefined ? `${slot}.md` : `${slot}.${nonce}.md`;

const ATTEMPT_ID = new RegExp(
  `^(?<slot>${SLOT_LABEL_SOURCE})#(?<nonce>[a-f0-9]{6})$`,
  "u"
);

/** A native attempt ID `<physical slot>#<nonce>`. */
export const attemptId = (slot: string, nonce: string) => `${slot}#${nonce}`;

/** The physical slot an attempt ID names. */
export const attemptSlot = (attempt: string) => attempt.split("#")[0] ?? "";

/** The failure report for an attempt, if the caller sent one. */
export const reportOf = (failures: readonly NativeFailure[], attempt: string) =>
  failures.find((entry) => entry.attempt === attempt);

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
  nativeFirst?: true;
  cliWaveDone?: true;
  reserveUsedBy?: string;
  nativeLaunched?: true;
  /** Failed CLI models by logical slot, in cascade order. */
  failures?: Readonly<Record<string, readonly VoiceFailure[]>>;
  /** Triggered and skipped early wrap-ups by logical slot, one per attempt. */
  wrapUps?: Readonly<Record<string, readonly WrapUpRecord[]>>;
}

export const cliWaveState = (dir: string) => {
  const read = readFanoutState(dir);

  if (read.state !== "ok" || !read.value.nativeFirst) {
    // oxlint-disable-next-line unicorn/no-useless-undefined -- explicit undefined keeps consistent-return satisfied across the unreadable-state and decided branches.
    return undefined;
  }

  return read.value.cliWaveDone ? "done" : "pending";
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

export const atomic = (file: string, value: unknown) => {
  writeAtomic(file, `${JSON.stringify(value)}\n`);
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

// Step 1 of the fallback transition only: persist the marker with the
// native error and merged blocked evidence, without running the CLI
// cascade. The deferred wave resumes the cascade, so the marker never
// returns as a launchable pending voice.
export const persistDeferredMarker = (
  file: string,
  nativeSaved: Extract<SlotOutcome, { state: "native" }>,
  nativeError: string,
  extraBlocked?: BlockedAttempt[]
) => {
  const merged = mergeBlocked(nativeSaved.blocked, extraBlocked);
  atomic(file, {
    ...nativeSaved,
    cliFallback: true as const,
    nativeError,
    ...(merged.length && { blocked: merged }),
  });
};

export const readState = (dir: string): FanoutState => {
  const read = readFanoutState(dir);

  if (read.state === "unreadable") {
    throw new TypeError(`Fan-out state is unreadable: ${fanoutStateFile(dir)}`);
  }

  return read.state === "ok" ? read.value : {};
};

const answeringVoice = (dir: string, slot: string) => {
  const saved = parseSavedOutcome(
    fs.readFileSync(slotFile(dir, slot), "utf-8")
  );

  if (saved.state === "native") {
    return {
      platform: saved.platform,
      model: nativeModels(saved.model)[0] ?? null,
    };
  }

  return saved.state === "done" && saved.responder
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
  atomic(fanoutStateFile(dir), state);
};

// Saved voices whose logical slot left the recomputed roster reconcile as
// targets, with their saved outcome; settled failures stay dropped.
export const savedOrphans = (dir: string) => {
  let files: string[];

  try {
    files = fs.readdirSync(path.join(dir, SLOTS_DIR));
  } catch {
    return [];
  }

  const out: { target: RosterSlot; saved: SlotOutcome }[] = [];

  for (const file of files) {
    const name = file.endsWith(".json") ? file.slice(0, -5) : undefined;

    if (!isSlotLabel(name)) {
      continue;
    }

    let saved: SlotOutcome;

    try {
      saved = normalizeNative(
        parseSavedOutcome(fs.readFileSync(slotFile(dir, name), "utf-8"))
      );
    } catch {
      continue;
    }

    // A legacy done outcome keeps platform, model and effort beside its text.
    const fields: {
      state: string;
      platform?: unknown;
      model?: string | readonly string[];
      effort?: string;
      responder?: { platform?: unknown };
    } = saved;

    const platform =
      typeof fields.platform === "string"
        ? fields.platform
        : fields.responder?.platform;

    if (
      (fields.state !== "native" && fields.state !== "done") ||
      typeof platform !== "string"
    ) {
      continue;
    }

    out.push({
      saved,
      target: {
        slot: name,
        platform,
        index: Number(name.slice(name.lastIndexOf("[") + 1, -1)),
        native: false,
        reserve: false,
        ...(!(fields.model === undefined) && { model: fields.model }),
        ...(!(fields.effort === undefined) && { effort: fields.effort }),
      },
    });
  }

  return out;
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

const name = (slot: string) => {
  if (!isSlotLabel(slot)) {
    throw new Error(`Invalid roster slot ${JSON.stringify(slot)}`);
  }

  return slot;
};

export const slotFiles = (
  dir: string,
  onFailed: FanOutInput["onFailed"],
  emit: Emit,
  hook: CliDeps["hook"]
) => {
  const fileOfLogical = (logical: string) => slotFile(dir, name(logical));

  const basePathOf = (logical: string) =>
    path.join(dir, "prompts", `${name(logical)}.md`);

  const nativePathOf = (logical: string) =>
    path.join(dir, "prompts", `${name(logical)}.native.md`);

  const replayMarkerOf = (logical: string) =>
    path.join(dir, `replay-emitted-${name(logical)}.flag`);

  const replyPathFor = (logical: string, nonce: string) =>
    path.join(dir, REPLIES_DIR, replyName(name(logical), nonce));

  const oldReplyPathOf = (logical: string) =>
    path.join(dir, REPLIES_DIR, replyName(name(logical)));

  const readSaved = (logical: string) => {
    try {
      return normalizeNative(
        parseSavedOutcome(fs.readFileSync(fileOfLogical(logical), "utf-8"))
      );
    } catch (error) {
      if (nodeErrorCode(error) === "ENOENT") {
        // oxlint-disable-next-line unicorn/no-useless-undefined -- explicit undefined keeps consistent-return satisfied across the missing-file and parsed branches.
        return undefined;
      }

      throw error;
    }
  };

  const hasNativeHistory = (logical: string) => {
    try {
      if (fs.existsSync(nativePathOf(logical))) {
        return true;
      }
    } catch {
      return true;
    }

    try {
      const prior = readSaved(logical);

      if (prior?.state === "native") {
        return true;
      }

      if (prior?.state === "failed" && prior.cliOnly !== true) {
        return true;
      }
    } catch {
      return true;
    }

    return false;
  };

  const saveLogical = async (target: RosterSlot, outcome: SlotOutcome) => {
    // CLI-only-ness is crash-consistent: the marker rides the atomic failed write.
    // A lost write means no saved failed to retake; an old file without the marker
    // fails closed to no-retake. Any native history bars the marker: the prompt
    // file, a still-pending native attempt, or a prior failed save without the
    // marker (which itself saw native history).
    let toSave = outcome;

    if (
      outcome.state === "failed" &&
      !target.native &&
      !hasNativeHistory(target.slot)
    ) {
      toSave = { ...outcome, cliOnly: true as const };
    }

    if (toSave.state === "failed") {
      onFailed?.(toSave.slot, toSave);
    }

    atomic(fileOfLogical(target.slot), toSave);
    emit(target, {
      kind: "slot",
      state: toSave.state,
      ...(toSave.state === "failed" && { cls: toSave.cls }),
    });
    await hook?.("fanout:after-slot");

    return toSave;
  };

  return {
    name,
    fileOfLogical,
    basePathOf,
    nativePathOf,
    replayMarkerOf,
    replyPathFor,
    oldReplyPathOf,
    readSaved,
    saveLogical,
  };
};

export const throwRejected = (
  results: readonly PromiseSettledResult<unknown>[]
) => {
  const rejected = results.find((result) => result.status === "rejected");

  if (rejected?.status === "rejected") {
    throw rejected.reason;
  }
};

// SECTION: early wrap-up
const median = (values: readonly number[]) => {
  const sorted = values.toSorted((a, b) => a - b);
  const middle = sorted.length / 2;

  return (
    ((sorted[Math.floor(middle)] ?? 0) + (sorted[Math.ceil(middle) - 1] ?? 0)) /
    2
  );
};

interface SlotTiming {
  startedAt: number;
  settled?: { at: number; ok: boolean };
}

/** The active CLI slots of one fan-out call; it only times the stop, the runner owns the clock. */
export const wrapUpCoordinator = (
  policy: WrapUpPolicy,
  now: () => number,
  onRecord: (slot: string, record: WrapUpRecord) => void
) => {
  const slots = new Map<string, SlotTiming>();

  const running = new Set<() => void>();

  const rearm = () => {
    for (const update of running) {
      update();
    }
  };

  const stopOf = (
    slot: string,
    start: number
  ): { atMs: number; trigger: WrapUpRecord["trigger"] } => {
    const cap = start + policy.softCapMs;
    const settledAt: number[] = [];
    const durations: number[] = [];
    let waiting = false;

    for (const [key, peer] of slots) {
      if (key === slot) {
        continue;
      }

      if (!peer.settled) {
        waiting = true;
        continue;
      }

      settledAt.push(peer.settled.at);

      if (peer.settled.ok) {
        durations.push(peer.settled.at - peer.startedAt);
      }
    }

    const afterPeers =
      waiting || !durations.length
        ? cap
        : Math.max(
            start + policy.floorMs,
            Math.max(...settledAt) +
              Math.max(
                policy.peerGraceMinMs,
                policy.peerGraceFactor * median(durations)
              )
          );

    return afterPeers < cap
      ? { atMs: afterPeers, trigger: "peers" }
      : { atMs: cap, trigger: "soft-cap" };
  };

  /** Opens a logical slot before its first launch; a reserve reopens its slot from its own start. */
  return (slot: string) => {
    const entry: SlotTiming = { startedAt: now() };

    slots.set(slot, entry);
    rearm();

    return {
      /** The signal of one fresh attempt, and whether its early stop fired. */
      attempt: () => {
        const start = now();
        let trigger: WrapUpRecord["trigger"] = "soft-cap";
        let triggered = false;

        const softWrapUp: SoftWrapUp = {
          subscribe: (arm) => {
            const update = () => {
              const stop = stopOf(slot, start);
              ({ trigger } = stop);
              arm(stop.atMs);
            };

            running.add(update);
            update();

            return () => {
              running.delete(update);
            };
          },
          onOutcome: (outcome) => {
            triggered = outcome.state === "triggered";
            onRecord(slot, {
              ...outcome,
              trigger,
              elapsedMs: Math.round(now() - start),
            });
          },
        };

        return { softWrapUp, triggered: () => triggered };
      },
      settle: (ok: boolean) => {
        entry.settled = { at: now(), ok };
        rearm();
      },
    };
  };
};
