import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { errorMessage } from "../../lib/fs-ext.ts";
import { readTextIfPresent, writeJsonAtomic } from "../../lib/node-fs-ext.ts";
import type { LaunchRole } from "../../lib/usage/dispatch-role.ts";
import { nodeRunnerFs } from "../../platforms/node-process.ts";
import {
  formatSafetyPrompt,
  sessionScope,
} from "../../platforms/sensitive-paths.ts";
import type { RosterSlot } from "../../policy/roster.ts";
import {
  BLOCKED_MARKER,
  failureReasonEvidence,
  parseBlockedReply,
} from "../domain/blocker.ts";
import { replyEvidence } from "./step.ts";
import type { NativeReply, Step } from "./step.ts";
import {
  attemptId,
  firstModelOf,
  mergeBlocked,
  nativeLaunchAs,
  nativePromptName,
  PROMPTS_DIR,
  REPLIES_DIR,
  replyName,
  slotFile,
} from "./store.ts";
import type {
  BlockedAttempt,
  Emit,
  FanOutInput,
  NativeOutcome,
  SlotOutcome,
} from "./store.ts";

type StepFields<K extends Step["do"]> = Omit<Extract<Step, { do: K }>, "do">;

const newNativeReply = (cwd: string, replyPath: string) =>
  `\n\n## Native reply\n\nWork in \`${cwd}\` for reads and Git commands.\n\nWrite the reply that the instructions above require, in their exact format, to \`${replyPath}\`; do not return it inline. Then reply only \`wrote ${replyPath}\`, or \`${BLOCKED_MARKER} <reason>\` when you cannot write it.\n`;

const makeNonce = () => crypto.randomUUID().replaceAll("-", "").slice(0, 6);

// Native events name the voice that launched: a reserve attempt reports the reserve's platform and model under the logical slot.
const attemptOf = (
  logical: RosterSlot,
  {
    platform,
    model,
    effort,
  }: Pick<NativeOutcome, "platform" | "model" | "effort">
) => ({
  slot: logical.slot,
  platform,
  model,
  ...(effort !== undefined && { effort }),
});

const invalidateReply = (replyPath: string) => {
  if (!fs.existsSync(replyPath)) {
    return;
  }

  let suffix = 1;

  while (fs.existsSync(`${replyPath}.invalid-${suffix}`)) {
    suffix += 1;
  }

  const target = `${replyPath}.invalid-${suffix}`;

  try {
    fs.renameSync(replyPath, target);
  } catch (error) {
    // A sharing violation or permission error leaves the rejected reply in
    // place while an unconfirmed native handle may still change it: never
    // treat quarantine as done. Preserve the evidence under the quarantine
    // name, then surface when the original cannot be removed.
    fs.copyFileSync(replyPath, target);

    try {
      fs.rmSync(replyPath);
    } catch {
      throw new Error(
        `Cannot quarantine rejected reply ${replyPath}: ${errorMessage(error)}`
      );
    }
  }
};

/** The launch, reply and end of native voices; every outcome is saved before it returns. */
export const nativeVoice = (
  input: Pick<FanOutInput, "dir" | "sessionRoot" | "prompt" | "validate">,
  ports: {
    cwd: string;
    emit: Emit;
    onLaunch: () => void;
    launch: ((role: LaunchRole, file: string) => void) | undefined;
  }
) => {
  const { dir } = input;
  const { cwd, emit, onLaunch, launch } = ports;

  const save = <T extends SlotOutcome>(outcome: T) => {
    writeJsonAtomic(slotFile(dir, outcome.slot), outcome);

    return outcome;
  };

  const promptText = (logical: RosterSlot, replyPath: string) => {
    const text =
      typeof input.prompt === "string" ? input.prompt : input.prompt(logical);

    const guarded = formatSafetyPrompt(text, {
      ...sessionScope(input.sessionRoot, nodeRunnerFs),
      workspaceRoot: cwd,
    });

    return `${guarded}\n\n[REPLY FILE EXCEPTION]: You may write only to \`${replyPath}\`; all other project file writes stay denied.\n${newNativeReply(
      cwd,
      replyPath
    )}`;
  };

  return {
    /** Writes the prompt of `physical`'s native voice for `logical` and saves the descriptor that the host launches; `blocked` is the evidence of the voices before it. */
    launchNative: (
      logical: RosterSlot,
      physical: RosterSlot,
      blocked: readonly BlockedAttempt[] = []
    ) => {
      const { platform, model, effort } = physical;
      const nonce = makeNonce();

      const promptPath = path.join(
        dir,
        PROMPTS_DIR,
        nativePromptName(logical.slot)
      );

      const replyPath = path.join(
        dir,
        REPLIES_DIR,
        replyName(logical.slot, nonce)
      );

      fs.writeFileSync(promptPath, promptText(logical, replyPath), {
        mode: 0o600,
      });
      emit(attemptOf(logical, physical), { kind: "native", state: "pending" });
      onLaunch();
      launch?.("reviewer", promptPath);

      const native = save<NativeOutcome>({
        slot: logical.slot,
        state: "native",
        promptPath,
        replyPath,
        platform,
        attempt: attemptId(physical.slot, nonce),
        cwd,
        ...(model !== undefined && { model }),
        ...(effort !== undefined && { effort }),
        launchAs: nativeLaunchAs(model, effort),
        ...(blocked.length && { blocked: [...blocked] }),
      });

      emit(logical, { kind: "slot", state: "native" });

      return native;
    },
    /** The validated reply of an open attempt, or undefined while its file is missing. */
    replyOf: (native: NativeOutcome): NativeReply | undefined => {
      const text = readTextIfPresent(native.replyPath);

      if (text === null) {
        // oxlint-disable-next-line unicorn/no-useless-undefined -- explicit undefined keeps consistent-return satisfied across the missing-file and validated branches.
        return undefined;
      }

      const { isBlocked, raw } = parseBlockedReply(text);

      if (isBlocked) {
        const blocked = failureReasonEvidence(raw);

        return {
          ok: false,
          cls: "blocked",
          reason: `blocked: ${blocked.reason}`,
          blocked,
        };
      }

      const checked = input.validate(text, native.slot);

      return checked.ok ? { ok: true, text: checked.text ?? text } : checked;
    },
    /** Saves the native reply as the answer. */
    settle: (
      slot: RosterSlot,
      { native, text, reused }: StepFields<"settle">
    ) => {
      const { platform, effort, blocked } = native;

      emit(attemptOf(slot, native), {
        kind: "validation",
        surface: "native",
        outcome: "ok",
      });
      emit(attemptOf(slot, native), {
        kind: "native",
        state: "completed",
        ...(reused && { replay: true as const }),
      });

      return save({
        slot: slot.slot,
        state: "done",
        text,
        // The voice that launched, not the current roster: a config change since then must not claim the answer.
        responder: {
          slot: slot.slot,
          platform,
          model: firstModelOf(native),
          native: true,
          ...(effort !== undefined && { effort }),
        },
        ...(blocked && { blocked }),
      });
    },
    /** Sets the reply file aside and leaves the attempt open, with the reason for the host. */
    reject: (slot: RosterSlot, { native, reply }: StepFields<"reject">) => {
      const blocked = mergeBlocked(
        native.blocked,
        replyEvidence(native, reply)
      );

      emit(attemptOf(slot, native), {
        kind: "validation",
        surface: "native",
        outcome: reply.cls,
      });
      emit(attemptOf(slot, native), { kind: "native", state: "invalid" });
      invalidateReply(native.replyPath);

      return save<NativeOutcome>({
        ...native,
        error: reply.reason,
        ...(blocked.length && { blocked }),
      });
    },
    /** Saves why the attempt ended before anything else happens, so an interrupted call resumes with the same reason and never reads a late reply; then sets the reply aside. */
    endAttempt: (
      slot: RosterSlot,
      { native, end, evidence, byReply }: StepFields<"end">
    ) => {
      const blocked = mergeBlocked(native.blocked, evidence);

      const ended = {
        ...native,
        failure: end,
        ...(blocked.length && { blocked }),
      };

      if (byReply) {
        emit(attemptOf(slot, native), {
          kind: "validation",
          surface: "native",
          outcome: end.cls,
        });
      }

      if (!native.failure) {
        save(ended);
        emit(attemptOf(slot, native), { kind: "native", state: "failed" });
      }

      invalidateReply(native.replyPath);

      return ended;
    },
  };
};
