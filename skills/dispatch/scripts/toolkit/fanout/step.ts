import { hostOwns, slotRoute } from "../../policy/roster.ts";
import type { RosterSlot } from "../../policy/roster.ts";
import {
  failureReasonDisplay,
  isBlockedReply,
  parseBlockedReply,
} from "../domain/blocker.ts";
import type { CliDeps, NativeFailure } from "../handler.ts";
import { attemptSlot } from "./store.ts";
import type {
  BlockedAttempt,
  FailedOutcome,
  NativeOutcome,
  SlotOutcome,
  Validation,
  VoiceEnd,
} from "./store.ts";

/**
 * Where a generation stands when a call starts.
 * `direct`: no native voice runs beside a CLI voice, so one call does everything.
 * The other three are the calls of a wave: `launch` hands the native voices to the host, `cli` runs the CLI voices beside them, and `consume` reads the native replies.
 */
export type Phase = "direct" | "launch" | "cli" | "consume";

/** A native reply file as validated. */
export type NativeReply =
  | { ok: true; text: string }
  | Extract<Validation, { ok: false }>;

type RejectedReply = Extract<NativeReply, { ok: false }>;

/** What one call does with one slot. */
export type Step =
  /** The saved outcome stands. */
  | { do: "keep"; outcome: SlotOutcome }
  /** The host launches a native voice. */
  | { do: "launch" }
  /** The native reply is the slot's answer. */
  | { do: "settle"; native: NativeOutcome; text: string; reused: boolean }
  /** The native reply is set aside and the attempt stays open. */
  | { do: "reject"; native: NativeOutcome; reply: RejectedReply }
  /** The native attempt is over; a CLI voice, the reserve or a failure follows. */
  | {
      do: "end";
      native: NativeOutcome;
      end: VoiceEnd;
      evidence: BlockedAttempt[];
      /** Whether the attempt's reply, not a report or the host, ended it. */
      byReply: boolean;
      /** Whether what follows can wait for the call that runs CLI voices. */
      deferrable: boolean;
    }
  /** The slot's CLI voice runs. */
  | { do: "run" }
  /** A failure from an earlier call gets one more voice, once no native voice is open. */
  | { do: "retry"; failed: FailedOutcome };

export const firstModelOf = ({
  model,
}: {
  model?: string | readonly string[] | undefined;
}) => (typeof model === "string" ? model : (model?.[0] ?? null));

const reportEnd = (native: NativeOutcome, report: NativeFailure) => {
  // Only the exact marker is the protocol; any other casing is a refusal in the reporter's own words.
  if (!isBlockedReply(report.reason)) {
    return {
      end: {
        cls: "refusal" as const,
        reason: `refusal: ${failureReasonDisplay(report.reason.trim())}`,
      },
      evidence: [],
    };
  }

  const reason = failureReasonDisplay(parseBlockedReply(report.reason).raw);

  return {
    end: { cls: "blocked" as const, reason: `blocked: ${reason}` },
    evidence: [
      {
        platform: native.platform,
        model: firstModelOf(native),
        reason,
        reasonHash: report.reasonHash,
      },
    ],
  };
};

/** The blocked evidence of a rejected reply, attributed to the voice that ran. */
export const replyEvidence = (
  native: NativeOutcome,
  { blocked }: RejectedReply
): BlockedAttempt[] =>
  blocked
    ? [{ platform: native.platform, model: firstModelOf(native), ...blocked }]
    : [];

const replyEnd = (reply: RejectedReply): VoiceEnd => ({
  cls: reply.cls,
  reason: reply.blocked
    ? `blocked: ${reply.blocked.reason}`
    : failureReasonDisplay(reply.reason),
});

/** The roster slot whose voice ran an attempt. */
export const physicalIn =
  (slots: readonly RosterSlot[]) =>
  ({ attempt }: NativeOutcome) =>
    slots.find((entry) => entry.slot === attemptSlot(attempt));

interface StepContext {
  phase: Phase;
  host: CliDeps["orchestrator"];
  physicalOf: ReturnType<typeof physicalIn>;
  /** The host's failure report on the saved attempt. */
  report: NativeFailure | undefined;
  /** Absent also in the phases that leave replies unread. */
  reply: NativeReply | undefined;
}

/** How a saved attempt is answered now, or undefined once its voice left the roster or its platform left the host. */
const attemptRoute = (
  slot: RosterSlot,
  physical: RosterSlot | undefined,
  host: StepContext["host"]
) => {
  if (slot.native) {
    return "native-only";
  }

  return physical && hostOwns(host, physical.platform)
    ? slotRoute(physical, host)
    : undefined;
};

const nativeStep = (
  slot: RosterSlot,
  native: NativeOutcome,
  { host, physicalOf, report, reply }: StepContext
): Step => {
  const route = attemptRoute(slot, physicalOf(native), host);
  const nativeOnly = route === "native-only";

  const over = (
    end: VoiceEnd,
    evidence: BlockedAttempt[] = [],
    byReply = false
  ): Step => ({
    do: "end",
    native,
    end,
    evidence,
    byReply,
    deferrable: !nativeOnly,
  });

  if (native.failure) {
    return over(native.failure);
  }

  if (report) {
    const { end, evidence } = reportEnd(native, report);

    return over(end, evidence);
  }

  if (route === undefined) {
    return over({ cls: "refusal", reason: "refusal: host changed" });
  }

  if (!reply) {
    return { do: "keep", outcome: native };
  }

  if (reply.ok) {
    return { do: "settle", native, text: reply.text, reused: nativeOnly };
  }

  // A native-only voice has no CLI, so the host may correct a bad reply; a blocked host cannot.
  return nativeOnly && !(reply.blocked && hostOwns(host, native.platform))
    ? { do: "reject", native, reply }
    : over(replyEnd(reply), replyEvidence(native, reply), true);
};

/** What this call does with `slot`, from its saved outcome; a saved answer that no longer validates counts as unsaved. */
export const nextStep = (
  slot: RosterSlot,
  saved: SlotOutcome | undefined,
  context: StepContext
): Step => {
  if (saved?.state === "native") {
    return nativeStep(slot, saved, context);
  }

  if (saved?.state === "done") {
    return { do: "keep", outcome: saved };
  }

  const { phase, host } = context;
  const route = slotRoute(slot, host);

  if (saved && phase === "consume" && route !== "native-only") {
    return { do: "retry", failed: saved };
  }

  if (route === "cli") {
    return { do: "run" };
  }

  return saved && phase === "cli"
    ? { do: "keep", outcome: saved }
    : { do: "launch" };
};
