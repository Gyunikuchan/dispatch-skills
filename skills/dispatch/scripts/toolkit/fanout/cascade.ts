import fs from "node:fs";
import path from "node:path";

import { FAILURE_RULES } from "../../lib/failure-class.ts";
import { writeJsonAtomic } from "../../lib/node-fs-ext.ts";
import { lastSeq } from "../../lib/session-db.ts";
import { hostOwns, slotRoute } from "../../policy/roster.ts";
import type { RosterSlot } from "../../policy/roster.ts";
import type { CliDeps } from "../handler.ts";
import type { nativeVoice } from "./native.ts";
import type { reserveHold } from "./reserve.ts";
import type { physicalIn, Step } from "./step.ts";
import {
  appendFailedAttempt,
  mergeBlocked,
  PROMPTS_DIR,
  slotFile,
} from "./store.ts";
import type {
  BlockedAttempt,
  Emit,
  FailedOutcome,
  FanOutInput,
  SlotOutcome,
} from "./store.ts";
import type { cliVoice } from "./voice.ts";

const withBlocked = <T extends SlotOutcome>(
  outcome: T,
  blocked: readonly BlockedAttempt[] | undefined
): T => {
  const merged = mergeBlocked(blocked, outcome.blocked);

  return merged.length ? { ...outcome, blocked: merged } : outcome;
};

/** What follows when a slot has no open native voice: its CLI voice, then the one reserve. */
export const slotCascade = (
  input: Pick<FanOutInput, "dir" | "prompt" | "review">,
  deps: Pick<CliDeps, "orchestrator" | "hook">,
  ports: {
    session: string;
    reserve: RosterSlot | undefined;
    physicalOf: ReturnType<typeof physicalIn>;
    hold: ReturnType<typeof reserveHold>;
    native: ReturnType<typeof nativeVoice>;
    voice: ReturnType<typeof cliVoice>;
    emit: Emit;
  }
) => {
  const { dir } = input;
  const { orchestrator: host } = deps;
  const { session, reserve, physicalOf, hold, native, voice, emit } = ports;

  const save = async (slot: RosterSlot, outcome: SlotOutcome) => {
    if (outcome.state === "failed" && input.review) {
      appendFailedAttempt(dir, {
        slot: outcome.slot,
        seq: lastSeq(session),
        wholeTarget: input.review.wholeTarget,
        outcome: outcome.cls,
      });
    }

    writeJsonAtomic(slotFile(dir, outcome.slot), outcome);
    emit(slot, {
      kind: "slot",
      state: outcome.state,
      ...(outcome.state === "failed" && { cls: outcome.cls }),
    });
    await deps.hook?.("fanout:after-slot");

    return outcome;
  };

  const runCli = async (
    logical: RosterSlot,
    physical: RosterSlot,
    nativeFallback: boolean
  ) => {
    const promptPath = path.join(dir, PROMPTS_DIR, `${logical.slot}.md`);

    fs.writeFileSync(
      promptPath,
      typeof input.prompt === "string" ? input.prompt : input.prompt(logical),
      { mode: 0o600 }
    );

    return {
      ...(await voice(physical, logical.slot, promptPath, nativeFallback)),
      slot: logical.slot,
    };
  };

  /** The answer of the reserve in place of `failed`, or `failed` when no reserve can launch. A native voice that failed spends the reserve; a CLI voice frees it again when the reserve fails too. */
  const reserveAfter = async (
    logical: RosterSlot,
    failed: FailedOutcome,
    { afterNative }: { afterNative: boolean }
  ): Promise<SlotOutcome> => {
    const launchable =
      reserve !== undefined &&
      FAILURE_RULES[failed.cls].disposition !== "terminal-run" &&
      (!reserve.native || hostOwns(host, reserve.platform)) &&
      hold.claim(logical.slot);

    if (!afterNative) {
      emit(logical, {
        kind: "routing",
        state: launchable ? "reserve" : "stop",
        cls: failed.cls,
      });
    }

    if (!launchable) {
      return failed;
    }

    if (slotRoute(reserve, host) !== "cli") {
      return native.launchNative(logical, reserve, failed.blocked);
    }

    const substitute = await runCli(logical, reserve, false);

    emit(reserve, {
      kind: "slot",
      state: substitute.state,
      targetSlot: logical.slot,
      ...(substitute.state === "failed" && { cls: substitute.cls }),
    });

    if (substitute.state === "failed") {
      if (afterNative) {
        hold.consume(logical.slot);
      } else {
        hold.release(logical.slot);
      }
    }

    return withBlocked(substitute, failed.blocked);
  };

  /** Runs the CLI voice of `slot` itself, then the reserve when it fails. */
  const cliThenReserve = async (
    slot: RosterSlot,
    blocked: readonly BlockedAttempt[] | undefined,
    { afterNative }: { afterNative: boolean }
  ) => {
    const outcome = withBlocked(await runCli(slot, slot, afterNative), blocked);

    if (outcome.state === "failed") {
      return await reserveAfter(slot, outcome, { afterNative });
    }

    hold.release(slot.slot);

    return outcome;
  };

  /** Saves what a CLI voice or a failure ended with; a launched native voice is saved already. */
  const settle = async (slot: RosterSlot, outcome: SlotOutcome) =>
    outcome.state === "native" ? outcome : await save(slot, outcome);

  return {
    /** Runs the slot's CLI voice; `blocked` is the evidence of the voices before it. */
    run: async (
      slot: RosterSlot,
      blocked: readonly BlockedAttempt[] | undefined
    ) =>
      await settle(
        slot,
        await cliThenReserve(slot, blocked, { afterNative: false })
      ),
    /** Ends a native attempt and answers its slot another way. */
    end: async (slot: RosterSlot, step: Extract<Step, { do: "end" }>) => {
      const ended = native.endAttempt(slot, step);
      const physical = physicalOf(ended);
      const own = physical?.slot === slot.slot;

      if (!own && physical?.reserve === true) {
        hold.consume(slot.slot);
      }

      if (physical && slotRoute(physical, host) === "cli") {
        if (own) {
          return await settle(
            slot,
            await cliThenReserve(slot, ended.blocked, { afterNative: true })
          );
        }

        return await save(
          slot,
          withBlocked(await runCli(slot, physical, true), ended.blocked)
        );
      }

      const failed = withBlocked<FailedOutcome>(
        { slot: slot.slot, state: "failed", ...step.end },
        ended.blocked
      );

      return own && hostOwns(host, physical.platform)
        ? await settle(
            slot,
            await reserveAfter(slot, failed, { afterNative: true })
          )
        : await save(slot, failed);
    },

    /** Gives a failure from an earlier call its one more voice. */
    retry: async (slot: RosterSlot, failed: FailedOutcome) => {
      if (slotRoute(slot, host) === "cli") {
        return await settle(
          slot,
          await cliThenReserve(slot, failed.blocked, { afterNative: false })
        );
      }

      const outcome = await reserveAfter(slot, failed, { afterNative: true });

      return outcome === failed ? failed : await settle(slot, outcome);
    },
  };
};
