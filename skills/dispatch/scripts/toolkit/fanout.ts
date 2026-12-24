import fs from "node:fs";
import path from "node:path";

import type { PlatformId } from "../lib/platform-registry.ts";
import { quotaStore } from "../lib/quota-store.ts";
import { readManifest } from "../lib/session.ts";
import { slotRoute } from "../policy/roster.ts";
import type { RosterSlot } from "../policy/roster.ts";
import { cliHealth } from "./cli-health.ts";
import { slotCascade } from "./fanout/cascade.ts";
import { nativeVoice } from "./fanout/native.ts";
import { reserveHold } from "./fanout/reserve.ts";
import { nextStep, physicalIn } from "./fanout/step.ts";
import type { Phase, Step } from "./fanout/step.ts";
import {
  assertSlotLabels,
  firstModelOf,
  PROMPTS_DIR,
  readState,
  REPLIES_DIR,
  savedOrphans,
  savedOutcome,
  SLOTS_DIR,
  throwRejected,
  writeState,
} from "./fanout/store.ts";
import type {
  Emit,
  FanOutInput,
  FanoutState,
  SlotOutcome,
} from "./fanout/store.ts";
import { cliVoice, VOICE_DEADLINE_MS } from "./fanout/voice.ts";
import { wrapUpCoordinator } from "./fanout/wrap-up.ts";
import type { CallObserver, CliDeps, HandlerContext } from "./handler.ts";

/** What a fan-out needs of the call that runs it. */
export type FanOutCall = Pick<HandlerContext, "host" | "deps" | "observer">;

/** A wave puts the native voices in the host's hands before any long CLI run starts; a round whose voices are all of one kind needs none. */
const phaseOf = (
  targets: readonly RosterSlot[],
  wave: FanoutState["wave"],
  host: PlatformId | null
): Phase => {
  const routes = new Set(targets.map((slot) => slotRoute(slot, host)));

  if (
    wave === undefined &&
    !routes.has("native-first") &&
    !(routes.has("native-only") && routes.size > 1)
  ) {
    return "direct";
  }

  if (wave === undefined) {
    return "launch";
  }

  return wave === "pending" ? "cli" : "consume";
};

const isOpen = (outcome: SlotOutcome | undefined) =>
  outcome?.state === "native";

/** How often a call looks for native replies while its CLI voices run. */
const NATIVE_LOOK_MS = 30_000;

const unreferencedInterval: NonNullable<CliDeps["every"]> = (run, ms) => {
  const timer = setInterval(run, ms);

  timer.unref();

  return () => {
    clearInterval(timer);
  };
};

type WrapUpRound = ReturnType<typeof wrapUpCoordinator>;

/** One slot of a call: its saved outcome and what the call does with it. */
interface Entry {
  slot: RosterSlot;
  saved: SlotOutcome | undefined;
  step: Step;
}

/** Counts every slot of the round before its first CLI voice starts: an earlier call ended it, or it runs. */
const seatRound = (
  wrapUp: WrapUpRound | undefined,
  entries: readonly Entry[]
) => {
  for (const { slot, saved, step } of entries) {
    const ended =
      (saved?.state === "failed" && step.do !== "launch") ||
      (saved?.state === "done" && step.do === "keep");

    wrapUp?.seat(slot.slot, ended ? saved.state === "done" : undefined);
  }
};

/** Counts what a call ended with for a slot; a native reserve reopens its slot. */
const recount = (
  wrapUp: WrapUpRound | undefined,
  { slot, step }: Entry,
  outcome: SlotOutcome
) => {
  if (step.do === "keep") {
    return;
  }

  if (outcome.state === "native") {
    wrapUp?.seat(slot.slot);
  } else {
    wrapUp?.settle(slot.slot, outcome.state === "done");
  }
};

/** Settles each open native voice in the wrap-up count once its reply is valid; it only reads, at once and then at each interval, until stopped. */
const watchNativeReplies = (
  wrapUp: WrapUpRound | undefined,
  entries: readonly Entry[],
  every: CliDeps["every"],
  replyOf: ReturnType<typeof nativeVoice>["replyOf"]
) => {
  const open = entries.flatMap(({ step }) =>
    step.do === "keep" && step.outcome.state === "native" ? [step.outcome] : []
  );

  if (!wrapUp || !open.length) {
    return () => {
      void 0;
    };
  }

  const look = () => {
    for (const native of open) {
      try {
        if (replyOf(native)?.ok === true) {
          wrapUp.settle(native.slot, true);
        }
      } catch {
        void 0;
        // The later steps read the reply again and report the fault.
      }
    }
  };

  look();

  return (every ?? unreferencedInterval)(look, NATIVE_LOOK_MS);
};

/** Reports slot events; `ordinals` counts the CLI launches of each slot. */
const emitter =
  (
    observer: CallObserver | undefined,
    subject: string,
    ordinals: ReadonlyMap<string, number>
  ): Emit =>
  (slot, event) => {
    if (!observer) {
      return;
    }

    try {
      const model = firstModelOf(slot);

      observer.event({
        ...event,
        subject,
        slot: slot.slot,
        platform: slot.platform,
        ...(slot.effort !== undefined && { effort: slot.effort }),
        ...(model !== null && { model }),
        attempt: ordinals.get(slot.slot) ?? 0,
      });
    } catch {
      void 0;
      // Diagnostics never alter routing.
    }
  };

/** Whether the step waits for the next call when this one hands native voices to the host. */
const isDeferrable = (step: Step) =>
  step.do === "run" || (step.do === "end" && step.deferrable);

const openGeneration = (
  input: FanOutInput,
  { host, deps, observer }: FanOutCall,
  targets: readonly RosterSlot[]
) => {
  const ordinals = new Map<string, number>();
  const emit = emitter(observer, input.dir, ordinals);
  const { dir, sessionRoot: session } = input;
  const deadline = deps.clock() + VOICE_DEADLINE_MS;

  for (const name of [PROMPTS_DIR, SLOTS_DIR, REPLIES_DIR, "logs"]) {
    fs.mkdirSync(path.join(dir, name), { recursive: true });
  }

  let state = readState(dir);

  const patchState = (patch: FanoutState) => {
    state = { ...state, ...patch };
    writeState(dir, state);
  };

  // The wrap-up and failure records are advisory, so a write fault never fails a voice.
  const patchRecords = (patch: Pick<FanoutState, "wrapUps" | "failures">) => {
    try {
      patchState(patch);
    } catch {
      void 0;
    }
  };

  const wrapUp =
    input.review?.wrapUp &&
    wrapUpCoordinator(input.review.wrapUp, deps.clock, (logical, record) => {
      patchRecords({
        wrapUps: {
          ...state.wrapUps,
          [logical]: [...(state.wrapUps?.[logical] ?? []), record],
        },
      });
    });

  const voice = cliVoice(input, deps, {
    ...(wrapUp && { wrapUp }),
    health: cliHealth(
      quotaStore(session, readManifest(session).repositoryRoot)
    ),
    deadline,
    emit,
    beginAttempt: (logical) => {
      ordinals.set(logical, (ordinals.get(logical) ?? 0) + 1);
    },
    setFailures: (logical, change) => {
      const before = state.failures?.[logical] ?? [];
      const after = change(before);

      if (before.length || after.length) {
        patchRecords({ failures: { ...state.failures, [logical]: after } });
      }
    },
  });

  const native = nativeVoice(input, {
    emit,
    onLaunch: () => {
      if (!state.nativeLaunched) {
        patchState({ nativeLaunched: true });
      }
    },
    launch: observer?.launch,
  });

  const orphans = savedOrphans(dir, targets);

  const physicalOf = physicalIn([
    ...input.slots,
    ...orphans.map(({ target }) => target),
  ]);

  const cascade = slotCascade(
    input,
    { host, deps },
    {
      session,
      reserve: input.slots.find((slot) => slot.reserve),
      physicalOf,
      hold: reserveHold({ read: () => state, patch: patchState }),
      native,
      voice,
      emit,
    }
  );

  return {
    emit,
    native,
    wrapUp,
    cascade,
    orphans,
    physicalOf,
    wave: () => state.wave,
    setWave: (wave: NonNullable<FanoutState["wave"]>) => {
      patchState({ wave });
    },
  };
};

/**
 * Advances every slot of one generation: `nextStep` decides from the saved files, this driver performs.
 * Each outcome and each move of the reserve is saved before the next one, so a repeated call continues an interrupted one.
 * A slot absent from `outcomes` waits for the next call.
 */
export const fanOut = async (input: FanOutInput, call: FanOutCall) => {
  const { dir, nativeFailures = [] } = input;
  const { host, deps } = call;
  const targets = input.slots.filter((slot) => !slot.reserve);

  assertSlotLabels(input.slots);

  const generation = openGeneration(input, call, targets);
  const { emit, native, wrapUp, cascade, orphans, physicalOf } = generation;
  const phase = phaseOf(targets, generation.wave(), host);

  const stepOf = (
    slot: RosterSlot,
    saved: SlotOutcome | undefined,
    readsReply: boolean
  ) => {
    const open =
      saved?.state === "native" && !saved.failure ? saved : undefined;

    const report = nativeFailures.find(
      (entry) => entry.attempt === open?.attempt
    );

    return nextStep(
      slot,
      saved?.state === "done" && !input.validate(saved.text, slot.slot).ok
        ? undefined
        : saved,
      {
        phase,
        host,
        physicalOf,
        report,
        reply: open && !report && readsReply ? native.replyOf(open) : undefined,
      }
    );
  };

  const entries = [
    ...targets.map((slot) => ({ slot, saved: savedOutcome(dir, slot.slot) })),
    ...orphans.map(({ target, saved }) => ({ slot: target, saved })),
  ].map(({ slot, saved }) => ({
    slot,
    saved,
    step: stepOf(slot, saved, phase === "direct" || phase === "consume"),
  }));

  seatRound(wrapUp, entries);

  const openAttempts = new Set(
    entries.flatMap(({ saved }) =>
      saved?.state === "native" && !saved.failure ? [saved.attempt] : []
    )
  );

  const ignoredReports = [
    ...new Set(nativeFailures.map((entry) => entry.attempt)),
  ].filter((attempt) => !openAttempts.has(attempt));

  const outcomes = new Map<string, SlotOutcome>();
  const steps = entries.map(({ step }) => step);

  for (const { slot, saved, step } of entries) {
    if (step.do === "launch") {
      outcomes.set(slot.slot, native.launchNative(slot, slot, saved?.blocked));
    }
  }

  // New native voices reach the host before this process starts a long CLI run beside them.
  const handsOver =
    (phase !== "consume" && outcomes.size > 0) ||
    (phase === "launch" &&
      steps.some((step) => step.do === "keep" && isOpen(step.outcome)));

  // Saved after the descriptors: a crash before this line keeps the attempts that the host has not seen.
  if (phase === "launch") {
    generation.setWave("pending");
  }

  const perform = async ({
    slot,
    saved,
    step,
  }: (typeof entries)[number]): Promise<SlotOutcome | undefined> => {
    if (step.do === "keep") {
      emit(slot, { kind: "slot", state: step.outcome.state, replay: true });

      return step.outcome;
    }

    if (step.do === "settle") {
      return native.settle(slot, step);
    }

    if (step.do === "reject") {
      return native.reject(slot, step);
    }

    if (step.do === "end") {
      if (!handsOver || !step.deferrable) {
        return await cascade.end(slot, step);
      }

      native.endAttempt(slot, step);

      return undefined;
    }

    if (step.do === "run") {
      if (!handsOver) {
        return await cascade.run(slot, saved?.blocked);
      }

      return saved?.state === "failed" ? saved : undefined;
    }

    return step.do === "retry" ? step.failed : undefined;
  };

  const forEach = async (
    run: (entry: (typeof entries)[number]) => Promise<SlotOutcome | undefined>
  ) => {
    throwRejected(
      await Promise.allSettled(
        entries.map(async (entry) => {
          const outcome = await run(entry);

          if (outcome) {
            outcomes.set(entry.slot.slot, outcome);

            recount(wrapUp, entry, outcome);
          }
        })
      )
    );
  };

  const stopWatching = watchNativeReplies(
    wrapUp,
    entries,
    deps.every,
    native.replyOf
  );

  try {
    await forEach(perform);
  } finally {
    stopWatching();
  }

  if (
    generation.wave() === "pending" &&
    !(handsOver && steps.some(isDeferrable))
  ) {
    generation.setWave("done");
  }

  let ran = steps.some((step) => step.do !== "keep" && step.do !== "retry");

  // The native voices ran beside the CLI voices: a valid reply on disk saves the host a call.
  if (phase === "cli" && !handsOver) {
    for (const { slot } of entries) {
      const step = stepOf(slot, outcomes.get(slot.slot), true);

      if (step.do === "settle") {
        outcomes.set(slot.slot, native.settle(slot, step));
        ran = true;
      }
    }
  }

  // An earlier failure gets its one retry in the call that settles the last native voice, so the host never waits on both.
  const isLast = ![...outcomes.values()].some(isOpen);

  if (isLast) {
    ran ||= steps.some((step) => step.do === "retry");

    await forEach(async ({ slot, step }) =>
      step.do === "retry" ? await cascade.retry(slot, step.failed) : undefined
    );
  }

  return {
    outcomes: entries.flatMap(({ slot }) => outcomes.get(slot.slot) ?? []),
    /** Whether a voice launched, answered or ended in this call; otherwise the call only read saved outcomes. */
    ran,
    /** The reported attempts that no slot held when the call started. */
    ignoredReports,
  };
};
