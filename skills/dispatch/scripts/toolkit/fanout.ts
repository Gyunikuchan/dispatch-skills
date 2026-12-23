import fs from "node:fs";
import path from "node:path";

import { quotaStore } from "../lib/quota-store.ts";
import { readManifest } from "../lib/session.ts";
import { slotRoute } from "../policy/roster.ts";
import type { RosterSlot } from "../policy/roster.ts";
import { cliHealth } from "./cli-health.ts";
import { parseBlockedReply } from "./domain/blocker.ts";
import {
  attemptOf,
  blockedEntryOf,
  firstModelOf,
  nativeVoice,
  reportEvidence,
} from "./fanout/native.ts";
import {
  cliWaveState,
  mergeBlocked,
  persistDeferredMarker,
  readState,
  REPLIES_DIR,
  reportOf,
  savedOrphans,
  sessionOf,
  slotFile,
  slotFiles,
  SLOTS_DIR,
  throwRejected,
  writeState,
} from "./fanout/store.ts";
import type {
  BlockedAttempt,
  Emit,
  FanOutInput,
  FanoutState,
  SlotOutcome,
} from "./fanout/store.ts";
import { cliVoice, VOICE_DEADLINE_MS } from "./fanout/voice.ts";
import { runNativeWave } from "./fanout/wave.ts";
import { wrapUpCoordinator } from "./fanout/wrap-up.ts";
import type { CliDeps } from "./handler.ts";

const uniq = (list: string[], attempt: string) => {
  if (!list.includes(attempt)) {
    list.push(attempt);
  }
};

// oxlint-disable-next-line eslint/complexity -- fan-out branches per diagnostics presence, slot/reserve split, and saved-state resumption.
export const fanOut = async (input: FanOutInput, deps: CliDeps) => {
  const ordinals = new Map<string, number>();

  const emit: Emit = (slot, event) => {
    if (!deps.diagnostics) {
      return;
    }

    try {
      const model =
        typeof slot.model === "string" ? slot.model : slot.model?.[0];

      deps.diagnostics({
        ...event,
        subject: input.dir,
        slot: slot.slot,
        platform: slot.platform,
        ...(slot.effort !== undefined && { effort: slot.effort }),
        ...(model !== undefined && { model }),
        attempt: ordinals.get(slot.slot) ?? 0,
      });
    } catch {
      void 0;
      // Diagnostics never alter routing.
    }
  };

  const all = input.slots;
  const targets = all.filter((slot) => !slot.reserve);
  const firstReserve = all.find((slot) => slot.reserve);
  const nativeFailures = input.nativeFailures ?? [];

  const session = sessionOf(input.dir);
  const manifest = readManifest(session);

  const cwd = input.cwd ?? manifest.repositoryRoot;

  const deadline = deps.clock() + VOICE_DEADLINE_MS;
  const rerun = fs.existsSync(path.join(input.dir, "logs"));

  for (const dir of ["prompts", SLOTS_DIR, REPLIES_DIR, "logs"]) {
    fs.mkdirSync(path.join(input.dir, dir), { recursive: true });
  }

  const files = slotFiles(
    input.dir,
    (slot, outcome) => input.onFailed?.(slot, outcome),
    emit,
    async (name) => await deps.hook?.(name)
  );

  const { readSaved, saveLogical } = files;

  const wrapUp =
    input.review?.wrapUp &&
    wrapUpCoordinator(input.review.wrapUp, deps.clock, (logical, record) => {
      try {
        patchState({
          wrapUps: {
            ...state.wrapUps,
            [logical]: [...(state.wrapUps?.[logical] ?? []), record],
          },
        });
      } catch {
        void 0;
        // Fail open: the record is advisory, so a write fault never fails a voice.
      }
    });

  const runCliVoice = cliVoice(input, deps, {
    ...(wrapUp && { wrapUp }),
    cwd,
    health: cliHealth(quotaStore(session, manifest.repositoryRoot)),
    deadline,
    rerun,
    files,
    emit,
    beginAttempt: (logical) => {
      ordinals.set(logical, (ordinals.get(logical) ?? 0) + 1);
    },
    setFailures: (logical, change) => {
      const before = state.failures?.[logical] ?? [];
      const after = change(before);

      if (!before.length && !after.length) {
        return;
      }

      try {
        patchState({ failures: { ...state.failures, [logical]: after } });
      } catch {
        void 0;
        // Fail open: the record is advisory, so a write fault never fails a voice.
      }
    },
  });

  // A native-first target, or a native-only slot beside a CLI slot, starts the
  // two-call wave, so the host launches before any CLI starts. A round of only
  // native-only slots does not start it, and appended orphans never mix it.
  const startsNativeWave =
    targets.some(
      (slot) => slotRoute(slot, deps.orchestrator) === "native-first"
    ) ||
    (input.withOrphans === undefined &&
      targets.some((slot) => slot.native) &&
      targets.some((slot) => !slot.native));

  let state = readState(input.dir);
  const useNativeWave = startsNativeWave || !!state.nativeFirst;
  // Reserve ownership persists across calls; in-memory copy guards concurrent targets in one call.
  let reserveOwner: string | undefined = state.reserveUsedBy;

  const patchState = (patch: FanoutState) => {
    state = { ...state, ...patch };
    writeState(input.dir, state);
  };

  // Synchronous claim before any async launch: check and claim stay adjacent
  // with no await between, so concurrent cascades cannot double-claim.
  const claimReserve = (logical: string) => {
    if (reserveOwner === logical) {
      return;
    }

    reserveOwner = logical;
    patchState({ reserveUsedBy: logical });
  };

  // Durable per-generation evidence that a native voice launched, covering
  // every native descriptor (native-first, native-only, reserve
  // substitutes). The change check reads it to tell a lost baseline from a
  // round that never needed one. It never affects routing.
  const markNativeLaunched = () => {
    if (state.nativeLaunched === true) {
      return;
    }

    patchState({ nativeLaunched: true });
  };

  const finishCliWave = () => {
    state = { ...readState(input.dir), cliWaveDone: true };

    if (reserveOwner !== undefined) {
      state.reserveUsedBy = reserveOwner;
    }

    writeState(input.dir, state);
  };

  const native = nativeVoice(input, {
    all,
    firstReserve,
    host: () => deps.orchestrator,
    cwd,
    files,
    emit,
    markNativeLaunched,
    claimReserve,
    ownerOfReserve: () => reserveOwner,
    voiceCLI: runCliVoice,
    ...(deps.launch !== undefined && { launch: deps.launch }),
  });

  if (useNativeWave) {
    return await runNativeWave(input, {
      dir: input.dir,
      targets,
      host: deps.orchestrator,
      nativeFailures,
      files,
      native,
      emit,
      stateOf: () => state,
      patchState,
      finishCliWave,
    });
  }

  const {
    mintNativeOnly,
    invalidateReply,
    markInvalid,
    fallbackToCli,
    isCurrentHost,
    cliThenReserve,
    nativeRouteOf,
    saveReportFailure,
    saveDoneFromNative,
    settleHostBlocked,
    emitNativeValidation,
  } = native;

  // CLI-only path: the roster has no wave trigger. Keeps today's immediate CLI
  // with persistent reserve; reserve substitutes stay here too (no wave is
  // advertised for them) and are consumed via their physical route.
  const savedBlocked = new Map<string, BlockedAttempt[]>();
  const savedOutcomes = new Map<string, SlotOutcome>();
  const matchedReportAttempts = new Set<string>();
  const prepassDone = new Set<string>();
  // Independent prepass fallbacks run together in one concurrent batch (as
  // the wave does): each slot decides synchronously, and the fallback
  // marker precedes its CLI inside fallbackToCli, so batching changes
  // timing but not durable transition ordering. Reserve claims stay
  // synchronous claimReserve calls before any launch.
  const deferredFallbacks: Promise<void>[] = [];

  const deferFallback = (
    slot: RosterSlot,
    nativeOutcome: Extract<SlotOutcome, { state: "native" }>,
    reason: string,
    extra?: BlockedAttempt[]
  ) => {
    deferredFallbacks.push(
      (async () => {
        const outcome = await fallbackToCli(slot, nativeOutcome, reason, extra);
        savedOutcomes.set(slot.slot, outcome);
        prepassDone.add(slot.slot);
      })()
    );
  };

  for (const slot of targets) {
    const saved = readSaved(slot.slot);

    if (saved?.blocked !== undefined && saved.blocked.length > 0) {
      savedBlocked.set(slot.slot, saved.blocked);
    }

    const nativeSaved = saved?.state === "native" ? saved : undefined;

    // Same physical-route gate as the wave and consume paths: a missing physical fails closed instead of consuming under saved platform.
    // Route validity follows the current platforms and opt-outs: a saved
    // native whose physical platform is still native-first consumes here, so
    // a crash between a reserve save and its wave flag replays with
    // native-first behavior. A native-only attempt from the current host
    // consumes like a native-only slot; its platform never runs the CLI
    // cascade. Anything else takes the full fallback below.
    const route = nativeSaved ? nativeRouteOf(slot, nativeSaved) : undefined;

    if (nativeSaved && route === "native-only") {
      // Native-only immediate consume, as today, plus report handling.
      const report = reportOf(nativeFailures, nativeSaved.attempt);

      if (report) {
        matchedReportAttempts.add(report.attempt);
        invalidateReply(nativeSaved.replyPath);
        // oxlint-disable-next-line eslint/no-await-in-loop -- iterations share mutable orchestration state and control flow; sequential execution is by design.
        const reported = await saveReportFailure(slot, nativeSaved, report);
        savedOutcomes.set(slot.slot, reported);
        prepassDone.add(slot.slot);
        continue;
      }

      if (fs.existsSync(nativeSaved.replyPath)) {
        const text = fs.readFileSync(nativeSaved.replyPath, "utf-8");
        const { isBlocked, raw } = parseBlockedReply(text);
        const checked = input.validate(text, slot.slot);
        const jsonReason = checked.ok ? undefined : checked.blocked?.reason;
        const blockedReason = isBlocked ? raw : jsonReason;

        if (
          blockedReason !== undefined &&
          isCurrentHost(nativeSaved.platform)
        ) {
          // oxlint-disable-next-line eslint/no-await-in-loop -- iterations share mutable orchestration state and control flow; sequential execution is by design.
          const outcome = await settleHostBlocked(
            slot,
            nativeSaved,
            blockedReason,
            attemptOf(slot, nativeSaved)
          );

          savedOutcomes.set(slot.slot, outcome);
          prepassDone.add(slot.slot);
          continue;
        }

        emitNativeValidation(slot, nativeSaved, checked);
        emit(attemptOf(slot, nativeSaved), {
          kind: "native",
          state: checked.ok ? "completed" : "invalid",
          replay: true,
        });

        if (checked.ok) {
          savedOutcomes.set(
            slot.slot,
            saveDoneFromNative(slot, nativeSaved, checked.text ?? text)
          );
          continue;
        }

        savedOutcomes.set(slot.slot, markInvalid(slot, nativeSaved, checked));
        continue;
      }

      savedOutcomes.set(slot.slot, nativeSaved);
      continue;
    }

    if (nativeSaved && route === "native-first") {
      // Valid native-first route: a saved fallback transition resumes
      // without its report, before any report or reply check, so an
      // interrupted fallback is never returned as pending and a late reply
      // is never consumed for it. A report wins over any reply file, and a
      // BLOCKED or invalid reply falls back instead of validating as an answer.
      if (nativeSaved.cliFallback === true) {
        deferFallback(slot, nativeSaved, nativeSaved.nativeError ?? "failed");
        continue;
      }

      const report = reportOf(nativeFailures, nativeSaved.attempt);

      if (report) {
        matchedReportAttempts.add(report.attempt);
        deferFallback(
          slot,
          nativeSaved,
          report.reason,
          reportEvidence(nativeSaved, report)
        );
        continue;
      }

      if (fs.existsSync(nativeSaved.replyPath)) {
        const text = fs.readFileSync(nativeSaved.replyPath, "utf-8");
        const { isBlocked, raw } = parseBlockedReply(text);

        if (isBlocked) {
          const entry = blockedEntryOf(nativeSaved, raw);

          deferFallback(slot, nativeSaved, `blocked: ${entry.reason}`, [entry]);
          continue;
        }

        const checked = input.validate(text, slot.slot);
        emitNativeValidation(slot, nativeSaved, checked);

        if (checked.ok) {
          emit(attemptOf(slot, nativeSaved), {
            kind: "native",
            state: "completed",
          });
          savedOutcomes.set(
            slot.slot,
            saveDoneFromNative(slot, nativeSaved, checked.text ?? text)
          );
          continue;
        }

        emit(attemptOf(slot, nativeSaved), { kind: "native", state: "failed" });

        const invalidEvidence = checked.blocked
          ? [
              {
                platform: nativeSaved.platform,
                model: firstModelOf({ model: nativeSaved.model }),
                ...checked.blocked,
              },
            ]
          : undefined;

        deferFallback(slot, nativeSaved, checked.reason, invalidEvidence);
        continue;
      }

      savedOutcomes.set(slot.slot, nativeSaved);
      continue;
    }

    if (nativeSaved) {
      // Route is now false in this CLI-only directory: take the full fallback
      // transition. A matching report wins over the host-change reason with its
      // BLOCKED evidence, like the wave path. A substitute never takes a second
      // reserve, and a native-only attempt with no host route saves failed.
      const report = reportOf(nativeFailures, nativeSaved.attempt);

      if (report !== undefined) {
        matchedReportAttempts.add(report.attempt);
        deferFallback(
          slot,
          nativeSaved,
          report.reason,
          reportEvidence(nativeSaved, report)
        );
        continue;
      }

      deferFallback(slot, nativeSaved, "host changed");
      continue;
    }

    if (saved?.state === "done" && !input.validate(saved.text, slot.slot).ok) {
      void 0;
      // Drop stale done, rerun below.
    } else if (saved && saved.state !== "failed") {
      savedOutcomes.set(slot.slot, saved);
      continue;
    }
  }

  throwRejected(await Promise.allSettled(deferredFallbacks));

  // Report unmatched attempts as ignored. Matched reports were consumed above,
  // even when the saved file no longer holds the native attempt.
  for (const report of nativeFailures) {
    if (matchedReportAttempts.has(report.attempt)) {
      continue;
    }

    const matched = targets.some((slot) => {
      const saved = readSaved(slot.slot);

      return saved?.state === "native" && saved.attempt === report.attempt;
    });

    if (!matched) {
      input.onIgnoredReport?.(report.attempt);
    }
  }

  const results = await Promise.allSettled(
    targets.map(async (slot) => {
      const saved = savedOutcomes.get(slot.slot);

      if (prepassDone.has(slot.slot) && saved) {
        emit(slot, { kind: "slot", state: saved.state, replay: true });

        return saved;
      }

      if (saved && saved.state !== "failed") {
        emit(slot, { kind: "slot", state: saved.state, replay: true });

        return saved;
      }

      // Failed reruns immediately, as today. A report-driven native-only failure
      // was already saved and returned above via prepassDone.
      if (slot.native) {
        return mintNativeOnly(slot, savedBlocked.get(slot.slot));
      }

      // No cliWave advertisement: this path never starts a wave, and it
      // consumes a native reserve on the next call via its physical route.
      let outcome = await cliThenReserve(slot, { routing: true });

      if (outcome.state === "native") {
        const blockedReserve = mergeBlocked(
          savedBlocked.get(slot.slot),
          outcome.blocked
        );

        return blockedReserve.length
          ? { ...outcome, blocked: blockedReserve }
          : outcome;
      }

      const blocked = mergeBlocked(
        savedBlocked.get(slot.slot),
        outcome.blocked
      );

      if (blocked.length) {
        outcome = { ...outcome, blocked };
      }

      return await saveLogical(slot, outcome);
    })
  );

  throwRejected(results);

  return results.flatMap((result) =>
    result.status === "fulfilled" ? [result.value] : []
  );
};

// Shared completeness for every caller: a launchable native returns at once
// with matched orphan markers saved and every unconsumed ignore forwarded;
// with no launchable the deferred wave runs once and retries ignores there.
// oxlint-disable-next-line eslint/complexity -- completion fold branches per launchable set, orphan state, and report consumption.
export const fanOutComplete = async (input: FanOutInput, deps: CliDeps) => {
  const firstIgnored: string[] = [];

  const first = await fanOut(
    {
      ...input,
      onIgnoredReport: (attempt) => {
        uniq(firstIgnored, attempt);
      },
    },
    deps
  );

  const have = new Set(first.map((outcome) => outcome.slot));
  const rostered = input.slots;

  const targeted = new Set(
    rostered.filter((slot) => !slot.reserve).map((slot) => slot.slot)
  );

  const orphans = savedOrphans(input.dir).filter(
    ({ target }) => !have.has(target.slot) && !targeted.has(target.slot)
  );

  const extra = orphans.map(({ target }) => target);

  const launchable = first.filter(
    (outcome) => outcome.state === "native" && !outcome.cliFallback
  );

  if (launchable.length) {
    // Descriptors-first: a launchable native returns before any CLI work. A
    // matched orphan report persists its fallback marker, reconciled next call;
    // every ignore that no orphan consumed reaches the callback on this call.
    // A fallback marker saved before this call runs its CLI cascade now, while
    // other native replies stay unread: only pre-marked orphans run, through a
    // call that lists just them, so no other reply is read or consumed.
    const consumed = new Set<string>();
    const marked: RosterSlot[] = [];

    for (const { target: orphan, saved } of orphans) {
      if (saved.state !== "native") {
        continue;
      }

      if (saved.cliFallback) {
        marked.push(orphan);
        continue;
      }

      const native = saved;

      const report = (input.nativeFailures ?? []).find(
        (entry) =>
          entry.attempt === native.attempt &&
          firstIgnored.includes(entry.attempt)
      );

      if (!report) {
        continue;
      }

      persistDeferredMarker(
        slotFile(input.dir, orphan.slot),
        native,
        report.reason,
        reportEvidence(native, report)
      );
      consumed.add(report.attempt);
    }

    for (const attempt of firstIgnored) {
      if (!consumed.has(attempt)) {
        input.onIgnoredReport?.(attempt);
      }
    }

    if (marked.length) {
      const resumed = await fanOut(
        { ...input, slots: marked, nativeFailures: [] },
        deps
      );

      return [...first, ...resumed];
    }

    return first;
  }

  if (
    !extra.length &&
    !rostered.some((slot) => !slot.reserve && !have.has(slot.slot))
  ) {
    for (const attempt of firstIgnored) {
      input.onIgnoredReport?.(attempt);
    }

    return first;
  }

  // In a wave round, a native-only failure this call settled stays final: the
  // second pass would retry it and hide the failure from the caller. A round of
  // only native-only slots keeps its immediate retry.
  const final =
    cliWaveState(input.dir) === undefined
      ? []
      : first.filter(
          (outcome) =>
            outcome.state === "failed" &&
            rostered.some((slot) => slot.slot === outcome.slot && slot.native)
        );

  const kept = (list: readonly RosterSlot[]) =>
    list.filter((slot) => !final.some((outcome) => outcome.slot === slot.slot));

  const slots = [...kept(input.slots), ...extra];

  const retry = (input.nativeFailures ?? []).filter((report) =>
    firstIgnored.includes(report.attempt)
  );

  const secondIgnored: string[] = [];

  const second = await fanOut(
    {
      ...input,
      slots,
      withOrphans: true,
      nativeFailures: retry,
      onIgnoredReport: (attempt) => {
        uniq(secondIgnored, attempt);
      },
    },
    deps
  );

  for (const attempt of secondIgnored) {
    input.onIgnoredReport?.(attempt);
  }

  return [...second, ...final];
};
