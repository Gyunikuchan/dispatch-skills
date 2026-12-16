import crypto from "node:crypto";
import fs from "node:fs";

import { errorMessage } from "../../lib/fs-ext.ts";
import { normalizePlatform } from "../../lib/platform-registry.ts";
import type { LaunchRole } from "../../lib/usage/dispatch-role.ts";
import { nodeRunnerFs } from "../../platforms/node-process.ts";
import {
  formatSafetyPrompt,
  sessionScope,
} from "../../platforms/sensitive-paths.ts";
import { failureDisposition } from "../../policy/cascade.ts";
import {
  BLOCKED_MARKER,
  failureReasonDisplay,
  failureReasonEvidence,
  isBlockedReply,
  parseBlockedReply,
} from "../domain/blocker.ts";
import type { RosterSlot } from "../domain/types.ts";
import type { CliDeps, NativeFailure } from "../handler.ts";
import type { FailureClass } from "../types.ts";
import {
  atomic,
  attemptId,
  attemptSlot,
  mergeBlocked,
  nativeLaunchAs,
} from "./state.ts";
import type {
  BlockedAttempt,
  Emit,
  FanOutInput,
  SlotOutcome,
  Validation,
  slotFiles,
} from "./state.ts";
import type { cliVoice } from "./voice.ts";

const newNativeReply = (cwd: string, replyPath: string) =>
  `\n\n## Native reply\n\nWork in \`${cwd}\` for reads and Git commands.\n\nWrite the reply that the instructions above require, in their exact format, to \`${replyPath}\`; do not return it inline. Then reply only \`wrote ${replyPath}\`, or \`${BLOCKED_MARKER} <reason>\` when you cannot write it.\n`;

export const firstModelOf = (slot: {
  model?: string | readonly string[] | undefined;
}) => {
  if (slot.model === undefined) {
    return null;
  }

  if (typeof slot.model === "string") {
    return slot.model;
  }

  return slot.model[0] ?? null;
};

export const isNativeFirstSlot = (
  slot: RosterSlot,
  platforms: readonly string[] | undefined
) =>
  !slot.native &&
  !slot.reserve &&
  isNativeFirstPlatform(slot.platform, platforms);

export const isNativeFirstPlatform = (
  platform: string,
  platforms: readonly string[] | undefined
) => {
  if (platforms === undefined || platforms.length === 0) {
    return false;
  }

  const normalized = normalizePlatform(platform);

  return platforms.some(
    (candidate) => normalizePlatform(candidate) === normalized
  );
};

const makeNonce = () => crypto.randomUUID().replaceAll("-", "").slice(0, 6);

const blockedEntry = (
  platform: string,
  model: string | null,
  raw: string
): BlockedAttempt => ({ platform, model, ...failureReasonEvidence(raw) });

export const blockedEntryOf = (
  voice: { platform: string; model?: string | readonly string[] },
  raw: string
) => blockedEntry(voice.platform, firstModelOf(voice), raw);

// Display form of a failure reason: reported BLOCKED evidence wins, the
// protocol marker recovers its raw text, anything else keeps its wording.
const blockedDisplayOf = (reason: string, evidence?: BlockedAttempt[]) => {
  const firstReason = evidence?.[0]?.reason;

  if (firstReason !== undefined && firstReason !== "") {
    return firstReason;
  }

  const raw = isBlockedReply(reason)
    ? parseBlockedReply(reason).raw
    : reason.trim();

  return failureReasonDisplay(raw);
};

// Blocked evidence for a reported attempt, attributed to the voice that ran it.
export const reportEvidence = (
  native: { platform: string; model?: string | readonly string[] },
  report: NativeFailure
): BlockedAttempt[] | undefined => {
  if (!isBlockedReply(report.reason)) {
    // oxlint-disable-next-line unicorn/no-useless-undefined -- explicit undefined keeps consistent-return satisfied across the unblocked and blocked branches.
    return undefined;
  }

  return [
    {
      platform: native.platform,
      model: firstModelOf(native),
      reason: blockedDisplayOf(report.reason),
      reasonHash: report.reasonHash,
    },
  ];
};

// Native events name the voice that launched: a reserve attempt reports the reserve's platform and model under the logical slot.
export const attemptOf = (
  logical: RosterSlot,
  voice: {
    platform: string;
    model?: string | readonly string[];
    effort?: string;
  }
) => ({
  slot: logical.slot,
  platform: voice.platform,
  model: voice.model,
  ...(voice.effort !== undefined && { effort: voice.effort }),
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

// A launched reserve carries the failed voice's blocked evidence.
const withFailedBlocked = (
  launched: Extract<SlotOutcome, { state: "native" }>,
  failed: SlotOutcome
) =>
  (failed.blocked?.length ?? 0) > 0
    ? { ...launched, blocked: mergeBlocked(launched.blocked, failed.blocked) }
    : launched;

export const nativeVoice = (
  input: Pick<FanOutInput, "sessionRoot" | "prompt">,
  ports: {
    all: readonly RosterSlot[];
    firstReserve: RosterSlot | undefined;
    nativeFirstPlatforms: readonly string[];
    host: () => CliDeps["orchestrator"];
    cwd: string;
    files: Omit<ReturnType<typeof slotFiles>, "name">;
    emit: Emit;
    markNativeLaunched: () => void;
    claimReserve: (logical: string) => void;
    ownerOfReserve: () => string | undefined;
    voiceCLI: ReturnType<typeof cliVoice>;
    launch?: (role: LaunchRole, file: string) => void;
  }
) => {
  const {
    all,
    firstReserve,
    nativeFirstPlatforms,
    host: orchestrator,
    cwd,
    files,
    emit,
    markNativeLaunched,
    claimReserve,
    ownerOfReserve,
    voiceCLI,
    launch,
  } = ports;

  const {
    fileOfLogical,
    basePathOf,
    nativePathOf,
    replyPathFor,
    oldReplyPathOf,
    readSaved,
    saveLogical,
  } = files;

  const baseTextOf = (slot: RosterSlot) =>
    typeof input.prompt === "string" ? input.prompt : input.prompt(slot);

  const buildNativePrompt = (baseText: string, replyPath: string) => {
    const scope = sessionScope(input.sessionRoot, nodeRunnerFs);

    const guarded = formatSafetyPrompt(baseText, {
      ...scope,
      ...(cwd && { workspaceRoot: cwd }),
    });

    return `${guarded}\n\n[REPLY FILE EXCEPTION]: You may write only to \`${replyPath}\`; all other project file writes stay denied.\n${newNativeReply(
      cwd,
      replyPath
    )}`;
  };

  const descriptor = (
    logical: RosterSlot,
    physical: RosterSlot,
    promptPath: string,
    replyPath: string,
    attempt: string
  ): Extract<SlotOutcome, { state: "native" }> => {
    // Every native route builds its descriptor after writing the prompt, so the record follows the write.
    launch?.("reviewer", promptPath);

    return {
      slot: logical.slot,
      state: "native",
      promptPath,
      replyPath,
      platform: physical.platform,
      attempt,
      cwd,
      ...(physical.model !== undefined && { model: physical.model }),
      ...(physical.effort !== undefined && { effort: physical.effort }),
      launchAs: nativeLaunchAs(physical.model, physical.effort),
    };
  };

  // Every CLI and reserve launch rewrites the base prompt: a native-only mint appends its reply section to this file, and a CLI voice must never read it.
  const writeBase = (slot: RosterSlot) => {
    const baseFile = basePathOf(slot.slot);
    fs.writeFileSync(baseFile, baseTextOf(slot), { mode: 0o600 });

    return baseFile;
  };

  const publishNative = (
    slot: RosterSlot,
    outcome: Extract<SlotOutcome, { state: "native" }>
  ): SlotOutcome => {
    atomic(fileOfLogical(slot.slot), outcome);
    emit(slot, { kind: "slot", state: "native" });

    return outcome;
  };

  // A native-only voice (the slot itself, or a native-only reserve under the
  // logical slot) never runs the CLI: its prompt is the logical slot's base
  // text plus the reply section naming the working directory.
  const createNativeOnly = (
    logical: RosterSlot,
    physical: RosterSlot = logical
  ): Extract<SlotOutcome, { state: "native" }> => {
    const baseText = baseTextOf(logical);
    const baseFile = basePathOf(logical.slot);
    const replyPath = oldReplyPathOf(logical.slot);

    fs.writeFileSync(
      baseFile,
      baseText.includes("## Native reply")
        ? baseText
        : baseText + newNativeReply(cwd, replyPath),
      { mode: 0o600 }
    );

    const attempt = attemptId(physical.slot, makeNonce());
    emit(attemptOf(logical, physical), { kind: "native", state: "pending" });
    const outcome = descriptor(logical, physical, baseFile, replyPath, attempt);
    markNativeLaunched();

    return outcome;
  };

  // A fresh native-only attempt that keeps the blocked evidence of the saved failure it replaces.
  const mintNativeOnly = (logical: RosterSlot, blocked?: BlockedAttempt[]) => {
    const created = createNativeOnly(logical);

    return publishNative(
      logical,
      blocked !== undefined && blocked.length > 0
        ? { ...created, blocked }
        : created
    );
  };

  const createNativeFirst = (
    logical: RosterSlot,
    physical: RosterSlot
  ): Extract<SlotOutcome, { state: "native" }> => {
    const baseText = baseTextOf(logical);
    const baseFile = basePathOf(logical.slot);

    if (!fs.existsSync(baseFile)) {
      fs.writeFileSync(baseFile, baseText, { mode: 0o600 });
    }

    const nonce = makeNonce();
    const attempt = attemptId(physical.slot, nonce);
    const replyPath = replyPathFor(logical.slot, nonce);
    const nativeFile = nativePathOf(logical.slot);
    fs.writeFileSync(nativeFile, buildNativePrompt(baseText, replyPath), {
      mode: 0o600,
    });
    emit(attemptOf(logical, physical), { kind: "native", state: "pending" });
    markNativeLaunched();

    return descriptor(logical, physical, nativeFile, replyPath, attempt);
  };

  // An invalid native reply is quarantined and the attempt stays pending with the checked reason and evidence.
  const markInvalid = (
    slot: RosterSlot,
    native: Extract<SlotOutcome, { state: "native" }>,
    checked: Extract<Validation, { ok: false }>
  ): SlotOutcome => {
    invalidateReply(native.replyPath);

    const blocked = checked.blocked
      ? mergeBlocked(native.blocked, [
          {
            platform: native.platform,
            model: firstModelOf(native),
            ...checked.blocked,
          },
        ])
      : native.blocked;

    const pending: SlotOutcome = {
      ...native,
      error: checked.reason,
      ...(blocked !== undefined && blocked.length > 0 && { blocked }),
    };

    atomic(fileOfLogical(slot.slot), pending);

    return pending;
  };

  // Validation event for a native reply, attributed to the voice that launched.
  const emitNativeValidation = (
    slot: RosterSlot,
    native: Parameters<typeof attemptOf>[1],
    checked: Validation
  ) => {
    emit(attemptOf(slot, native), {
      kind: "validation",
      surface: "native",
      outcome: checked.ok ? "ok" : checked.cls,
    });
  };

  // A launched native reserve stays unsaved (its reply is consumed later); any other launched outcome is saved.
  const saveLaunched = async (slot: RosterSlot, launched: SlotOutcome) =>
    launched.state === "native" ? launched : await saveLogical(slot, launched);

  // One fallback transition for a saved native attempt, in this order:
  // (1) atomic slot file write with cliFallback, the native error and merged
  // blocked evidence; (2) rename any reply to .invalid-<n>; (3) run the
  // physical platform's CLI cascade from the base prompt under the logical
  // slot; (4) on CLI failure a non-substitute takes the reserve once, else the
  // slot saves failed. A substitute (physical.slot !== logical slot) never
  // takes a second reserve, and a native-only attempt whose platform is no
  // longer the host saves failed without minting a descriptor. The current
  // host never runs its CLI: it takes the reserve or saves failed.
  const fallbackToCli = async (
    logical: RosterSlot,
    nativeSaved: Extract<SlotOutcome, { state: "native" }>,
    nativeError: string,
    extraBlocked?: BlockedAttempt[]
  ): Promise<SlotOutcome> => {
    const merged = mergeBlocked(nativeSaved.blocked, extraBlocked);

    // Fail closed on the recorded error: the exact external marker, or an
    // internal 'blocked: ' reason with its blocked evidence.
    const blockedFailure =
      isBlockedReply(nativeError) ||
      (nativeError.startsWith("blocked: ") && merged.length > 0);

    const display = blockedDisplayOf(nativeError, extraBlocked);

    const withFallback = {
      ...nativeSaved,
      cliFallback: true as const,
      nativeError,
      ...(merged.length && { blocked: merged }),
    };

    atomic(fileOfLogical(logical.slot), withFallback);
    emit(attemptOf(logical, nativeSaved), { kind: "native", state: "failed" });
    invalidateReply(nativeSaved.replyPath);
    const { physical } = routeForNative(nativeSaved);

    const failedForHost = (): Extract<SlotOutcome, { state: "failed" }> => ({
      slot: logical.slot,
      state: "failed",
      cls: blockedFailure ? "blocked" : "refusal",
      reason: (blockedFailure ? "blocked: " : "refusal: ") + display,
      ...(merged.length && { blocked: merged }),
    });

    if (physical !== undefined && isCurrentHost(physical.platform)) {
      const failed = failedForHost();

      const launched =
        physical.slot === logical.slot
          ? await reserveAfter(logical, failed)
          : undefined;

      return await saveLaunched(logical, launched ?? failed);
    }

    if (physical === undefined || physical.native) {
      return await saveLogical(logical, failedForHost());
    }

    const outcome = await cliThenReserve(logical, {
      physical,
      nativeFallback: true,
      blocked: merged,
    });

    return await saveLaunched(logical, { ...outcome, slot: logical.slot });
  };

  const isCurrentHost = (platform: string) => {
    const host = orchestrator()?.platform;

    if (!host) {
      return false;
    }

    return normalizePlatform(platform) === normalizePlatform(host);
  };

  // A done owner frees the reserve only when it never consumed it: a CLI
  // substitute saves done under the owner with the reserve as responder, and
  // a consumed native substitute answers natively as the reserve platform. A
  // pending native substitute for the reserve, or a fallback still running
  // under the owner, keeps holding it, so substitutes stay single-use.
  const reserveConsumedBy = (ownerSaved: SlotOutcome | undefined) => {
    if (ownerSaved === undefined || firstReserve === undefined) {
      return false;
    }

    if (ownerSaved.state === "done") {
      const { responder } = ownerSaved;

      if (responder?.slot === firstReserve.slot) {
        return true;
      }

      if (
        responder?.native === true &&
        responder?.platform === firstReserve.platform
      ) {
        return true;
      }

      return false;
    }

    if (ownerSaved.state === "native") {
      if (attemptSlot(ownerSaved.attempt) === firstReserve.slot) {
        return true;
      }

      if (ownerSaved.cliFallback === true) {
        return true;
      }
    }

    return false;
  };

  const reserveAvailableFor = (logical: string) => {
    const reserveOwner = ownerOfReserve();

    if (!firstReserve) {
      return false;
    }

    if (reserveOwner !== undefined && reserveOwner !== logical) {
      // A recorded owner that no longer holds the reserve releases it for
      // another eligible target: a failed CLI-only retake (the plan
      // exception), or a done owner that never consumed the reserve. A
      // pending native attempt, a fallback rerun, an interrupted reservation
      // (a native prompt on disk under a cliOnly failure), or a substitute
      // (CLI or native) that already ran stays with its owner, so reserve
      // substitutes stay single-use.
      let released: boolean;

      try {
        const ownerSaved = readSaved(reserveOwner);
        released =
          (ownerSaved?.state === "done" && !reserveConsumedBy(ownerSaved)) ||
          (ownerSaved?.state === "failed" &&
            ownerSaved.cliOnly === true &&
            !fs.existsSync(nativePathOf(reserveOwner)));
      } catch {
        released = false;
      }

      if (!released) {
        return false;
      }
    }

    if (reserveOwner === logical) {
      const saved = readSaved(logical);

      if (saved === undefined) {
        return true;
      }

      if (saved.state === "native" && saved.cliFallback) {
        return true;
      }

      // A saved failed outcome with a durable cliOnly marker may retake, which
      // also resumes an interrupted native reservation for its owner. A lost
      // marker fails closed to no-retake.
      if (saved.state === "failed" && saved.cliOnly === true) {
        return true;
      }

      return false;
    }

    return true;
  };

  const reserveAllowed = (logical: string, cls: FailureClass) => {
    if (failureDisposition(cls) === "terminal-run") {
      return false;
    }

    return reserveAvailableFor(logical);
  };

  // The reserve's launch route: a native-only reserve mints a descriptor on
  // the current host and keeps the failed outcome elsewhere ("none"); a
  // native-first or current-host reserve mints a native-first descriptor
  // (the current host never runs its CLI); any other reserve runs its CLI.
  const reservePlan = (reserve: RosterSlot) => {
    if (reserve.native) {
      return isCurrentHost(reserve.platform) ? "native-only" : "none";
    }

    return isNativeFirstPlatform(reserve.platform, nativeFirstPlatforms) ||
      isCurrentHost(reserve.platform)
      ? "native-first"
      : "cli";
  };

  // A saved native consumes on its physical route: native-first, or a
  // native-only attempt from the current host. ONE per-slot native resolution
  // shared by every path: physical route BEFORE substitution (missing
  // physical fails closed on saved evidence, no CLI under the wrong voice)
  // and the exact BLOCKED report marker in every report and replay path.
  const routeForNative = (saved: { attempt: string; platform: string }) => {
    const physicalSlot = attemptSlot(saved.attempt);
    const physical = all.find((entry) => entry.slot === physicalSlot);

    const first = isNativeFirstPlatform(
      physical?.platform ?? saved.platform,
      nativeFirstPlatforms
    );

    const routeOk =
      physical !== undefined &&
      (first ||
        ((physical.native ?? false) && isCurrentHost(physical.platform)));

    return { physical, routeOk, first };
  };

  // How `slot` consumes its saved native attempt before any fallback: a
  // native slot or a route-ok native-only attempt consumes the native-only
  // way, a route-ok native-first attempt on its native-first route, and
  // anything else takes the full CLI fallback.
  const nativeRouteOf = (
    slot: RosterSlot,
    saved: { attempt: string; platform: string }
  ) => {
    const { routeOk, first } = routeForNative(saved);

    if (slot.native || (routeOk && !first)) {
      return "native-only";
    }

    return routeOk ? "native-first" : "off-route";
  };

  // The only reserve launch. Check and claim stay adjacent with no await
  // between, so concurrent cascades cannot double-claim the reserve.
  const takeReserve = async (
    logical: RosterSlot,
    failed: SlotOutcome,
    promptPath: string,
    reserve: RosterSlot,
    plan: "native-only" | "native-first" | "cli"
  ): Promise<SlotOutcome> => {
    if (plan === "native-only") {
      claimReserve(logical.slot);

      return publishNative(
        logical,
        withFailedBlocked(createNativeOnly(logical, reserve), failed)
      );
    }

    if (plan === "native-first") {
      const native = createNativeFirst(logical, reserve);
      claimReserve(logical.slot);

      return publishNative(logical, withFailedBlocked(native, failed));
    }

    claimReserve(logical.slot);
    const substitute = await voiceCLI(reserve, logical.slot, promptPath);
    emit(reserve, {
      kind: "slot",
      state: substitute.state,
      targetSlot: logical.slot,
      ...(substitute.state === "failed" && { cls: substitute.cls }),
    });
    const blocked = mergeBlocked(failed.blocked, substitute.blocked);

    return {
      ...substitute,
      slot: logical.slot,
      ...(blocked.length && { blocked }),
    };
  };

  // A failed voice takes the reserve once when its class and the reserve
  // owner allow it and the reserve can launch; `routing` records that
  // decision. Returns the launched outcome (a native one is already
  // published), or undefined when no reserve launched.
  const reserveAfter = async (
    logical: RosterSlot,
    failed: Extract<SlotOutcome, { state: "failed" }>,
    options: { promptPath?: string; routing?: true } = {}
  ): Promise<SlotOutcome | undefined> => {
    const plan =
      firstReserve !== undefined && reserveAllowed(logical.slot, failed.cls)
        ? reservePlan(firstReserve)
        : "none";

    if (options.routing) {
      emit(logical, {
        kind: "routing",
        state: plan === "none" ? "stop" : "reserve",
        cls: failed.cls,
      });
    }

    if (plan === "none" || firstReserve === undefined) {
      // oxlint-disable-next-line unicorn/no-useless-undefined -- explicit undefined keeps consistent-return satisfied across the unreserved and reserved branches.
      return undefined;
    }

    return await takeReserve(
      logical,
      failed,
      options.promptPath ?? writeBase(logical),
      firstReserve,
      plan
    );
  };

  // Runs `physical`'s CLI cascade for `logical` from a fresh base prompt,
  // merging carried `blocked` evidence first; a failed non-substitute then
  // takes the reserve (reserveAfter). A substitute never takes a second
  // reserve. The caller saves the result unless it is a launched native.
  const cliThenReserve = async (
    logical: RosterSlot,
    options: {
      physical?: RosterSlot;
      nativeFallback?: true;
      blocked?: readonly BlockedAttempt[];
      routing?: true;
    } = {}
  ): Promise<SlotOutcome> => {
    const physical = options.physical ?? logical;
    const promptPath = writeBase(logical);

    let outcome = await voiceCLI(
      physical,
      logical.slot,
      promptPath,
      options.nativeFallback
    );

    if (options.blocked !== undefined && options.blocked.length > 0) {
      outcome = {
        ...outcome,
        blocked: mergeBlocked(options.blocked, outcome.blocked),
      };
    }

    if (outcome.state !== "failed" || physical.slot !== logical.slot) {
      return outcome;
    }

    return (
      (await reserveAfter(logical, outcome, {
        promptPath,
        ...(options.routing && { routing: true }),
      })) ?? outcome
    );
  };

  // A reported native failure ends its attempt. External reports use the exact
  // 'BLOCKED:' marker only; any other casing is a refusal, not the protocol marker.
  // A current-host attempt that is not a substitute takes its reserve when allowed.
  const saveReportFailure = async (
    slot: RosterSlot,
    native: Extract<SlotOutcome, { state: "native" }>,
    report: NativeFailure
  ): Promise<SlotOutcome> => {
    const sanitized = blockedDisplayOf(report.reason);
    invalidateReply(native.replyPath);
    emit(attemptOf(slot, native), { kind: "native", state: "failed" });

    const canSubstitute =
      isCurrentHost(native.platform) &&
      attemptSlot(native.attempt) === slot.slot;

    const cls = isBlockedReply(report.reason) ? "blocked" : "refusal";

    const blocked =
      cls === "blocked"
        ? mergeBlocked(native.blocked, reportEvidence(native, report))
        : native.blocked;

    const failed: Extract<SlotOutcome, { state: "failed" }> = {
      slot: slot.slot,
      state: "failed",
      cls,
      reason: `${cls}: ${sanitized}`,
      ...(blocked !== undefined && blocked.length > 0 && { blocked }),
    };

    const launched = canSubstitute
      ? await reserveAfter(slot, failed)
      : undefined;

    return await saveLaunched(slot, launched ?? failed);
  };

  // The responder records the launched voice, not the current roster: a config
  // change between launch and consumption must not attribute the answer to a
  // model or effort that never launched.
  const saveDoneFromNative = (
    slot: RosterSlot,
    native: Extract<SlotOutcome, { state: "native" }>,
    text: string
  ): SlotOutcome => {
    const done: SlotOutcome = {
      slot: slot.slot,
      state: "done",
      text,
      responder: {
        slot: slot.slot,
        platform: native.platform,
        model: firstModelOf(native),
        native: true,
        ...(native.effort !== undefined && { effort: native.effort }),
      },
      ...(native.blocked !== undefined &&
        native.blocked.length > 0 && { blocked: native.blocked }),
    };

    atomic(fileOfLogical(slot.slot), done);

    return done;
  };

  // Settles a host-blocked native attempt: a launched reserve replaces the
  // failed outcome, and only a launched non-native outcome is saved here.
  const settleHostBlocked = async (
    slot: RosterSlot,
    native: Extract<SlotOutcome, { state: "native" }>,
    raw: string,
    voice: Parameters<Emit>[0]
  ): Promise<SlotOutcome> => {
    const entry = blockedEntryOf(native, raw);
    emit(voice, { kind: "validation", surface: "native", outcome: "blocked" });
    emit(voice, { kind: "native", state: "failed", replay: true });
    invalidateReply(native.replyPath);
    const blocked = mergeBlocked(native.blocked, [entry]);

    const failed: Extract<SlotOutcome, { state: "failed" }> = {
      slot: slot.slot,
      state: "failed",
      cls: "blocked",
      reason: `blocked: ${entry.reason}`,
      blocked,
    };

    const launched =
      attemptSlot(native.attempt) === slot.slot
        ? await reserveAfter(slot, failed)
        : undefined;

    return await saveLaunched(slot, launched ?? failed);
  };

  return {
    baseTextOf,
    publishNative,
    createNativeOnly,
    mintNativeOnly,
    createNativeFirst,
    invalidateReply,
    markInvalid,
    fallbackToCli,
    isCurrentHost,
    reserveAfter,
    cliThenReserve,
    routeForNative,
    nativeRouteOf,
    saveReportFailure,
    saveDoneFromNative,
    settleHostBlocked,
    emitNativeValidation,
  };
};
