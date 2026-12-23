import fs from "node:fs";
import path from "node:path";

import {
  isSlotSkipClass,
  retriesAfterResume,
} from "../../lib/failure-class.ts";
import type { FailureClass } from "../../lib/failure-class.ts";
import { errorMessage } from "../../lib/fs-ext.ts";
import { isPlatformId } from "../../lib/platform-registry.ts";
import { validSessionId } from "../../lib/session.ts";
import { SPECS } from "../../platforms/index.ts";
import { CONTINUE_PROMPT, sumSessionUsage } from "../../platforms/runner.ts";
import type { RunOutcome, ModeId, Invocation } from "../../platforms/types.ts";
import { DEFAULT_OUTPUT_CAP_BYTES } from "../../platforms/types.ts";
import { nextPosition } from "../../policy/cascade.ts";
import { deadCliBreakerOpen } from "../../policy/quota.ts";
import type { RosterSlot } from "../../policy/roster.ts";
import type { cliHealth } from "../cli-health.ts";
import { failureReasonDisplay } from "../domain/blocker.ts";
import type { CliDeps } from "../handler.ts";
import { present } from "../narrow.ts";
import type {
  VoiceEnd,
  BlockedAttempt,
  Emit,
  FailedOutcome,
  FanOutInput,
  SlotOutcome,
  VoiceFailure,
} from "./store.ts";
import { mergeBlocked, savedOutcome } from "./store.ts";
import {
  freshSession,
  MAX_REPORT_RESUMES,
  openVoiceSession,
} from "./voice-session.ts";
import type { VoiceStart } from "./voice-session.ts";
import type { wrapUpCoordinator } from "./wrap-up.ts";

type VoiceOutcome = Exclude<SlotOutcome, { state: "native" }>;

type WrapUpSlot = ReturnType<ReturnType<typeof wrapUpCoordinator>>;

export const VOICE_DEADLINE_MS = 30 * 60 * 1000;

// A report resume asks the same session for only the final report. Its prompt
// sits beside the voice prompt because the runner reads the body from promptPath.
const reportResumePromptPath = (promptPath: string) =>
  path.join(
    path.dirname(promptPath),
    `${path.basename(promptPath, ".md")}.no-report.md`
  );

// One line, so a Windows launch passes it inline instead of spilling it to a file; the runner adds the guardrail reminder.
const reportResumePrompt = (reason: string) =>
  `Your previous answer did not include a valid final report. Reply with only the final JSON report in the required format (a JSON object with "status" and "findings", plus "confirmations" with requestId (the assigned Request ID), decision and rationale for every assigned confirmation request), or {"status":"BLOCKED","reason":"<what you could not read, and why>"} if you cannot read the target or the governing spec. Do not repeat the review. Validation failure: ${reason.replaceAll(/\s*[\r\n]+\s*/gu, " ")}`;

export const cliVoice = (
  input: Pick<FanOutInput, "dir" | "review" | "sessionRoot" | "validate">,
  deps: Pick<CliDeps, "clock" | "modes" | "delegate">,
  ports: {
    cwd: string;
    health: ReturnType<typeof cliHealth>;
    deadline: number;
    rerun: boolean;
    emit: Emit;
    beginAttempt: (logical: string) => void;
    setFailures: (
      logical: string,
      change: (failures: readonly VoiceFailure[]) => readonly VoiceFailure[]
    ) => void;
    wrapUp?: ReturnType<typeof wrapUpCoordinator>;
  }
) => {
  const { cwd, health, deadline, rerun, emit, beginAttempt, setFailures } =
    ports;

  // oxlint-disable-next-line eslint/complexity -- one closure holds the breakers and the cascade, which share the attempt state.
  const runVoice = async (
    wrapUpSlot: WrapUpSlot | undefined,
    physical: RosterSlot,
    logicalSlot: string,
    promptPath: string,
    nativeFallback: boolean
  ): Promise<VoiceOutcome> => {
    const failed = (
      cls: FailureClass,
      reason: string,
      attempts: BlockedAttempt[] = []
    ): FailedOutcome => ({
      slot: physical.slot,
      state: "failed",
      cls,
      reason,
      ...(attempts.length && { blocked: attempts }),
    });

    if (!isPlatformId(physical.platform)) {
      return failed("config", `Unknown platform ${physical.platform}`);
    }

    const { platform } = physical;
    const modes = deps.modes(platform);

    let models: readonly (string | null)[];

    if (physical.model === undefined) {
      models = [null];
    } else if (typeof physical.model === "string") {
      models = [physical.model];
    } else {
      models = physical.model;
    }

    // The first failure of a model keeps its place, so the record holds the cascade order.
    const noteFailure = (
      model: string | null,
      cls: FailureClass,
      reason: string
    ) => {
      setFailures(logicalSlot, (failures) =>
        failures.some(
          (entry) => entry.platform === platform && entry.model === model
        )
          ? failures
          : [
              ...failures,
              { platform, model, cls, reason: failureReasonDisplay(reason) },
            ]
      );
    };

    // The voice ends before any of its models launches.
    const unlaunched = (
      cls: FailureClass,
      reason: string,
      failing: typeof models = models
    ) => {
      for (const model of failing) {
        noteFailure(model, cls, reason);
      }

      return failed(cls, reason);
    };

    // Review rounds trade the attempt-level breaker for one round-level record per physical slot, kept apart from a reserve substitute; a native slot's CLI fallback stays outside it.
    const round = nativeFallback ? undefined : input.review?.round;
    const deadKey = { platform, slot: physical.slot };
    // Every attempted (model, mode) ended dead so far; undefined once a resumed voice lacks the earlier classes.
    let allDead: boolean | undefined = true;
    // A deadline that passes before the first launch says nothing about the CLI.
    let attemptBegun = false;

    const deadRounds =
      round === undefined ? [] : health.deadCliFailures(deadKey);

    // A cascade settles once: all-dead exhaustion fails the round, success or a mixed cascade resets.
    const settleRound = (exhausted?: FailureClass) => {
      if (exhausted === "timeout" && !attemptBegun) {
        return;
      }

      const failing = isSlotSkipClass(exhausted) && allDead === true;

      // A reset goes only over a failure since the latest reset, so healthy slots write no files.
      if (
        round === undefined ||
        (exhausted !== undefined && allDead === undefined) ||
        (!failing && !deadRounds.length)
      ) {
        return;
      }

      health.settleDeadCli(
        deadKey,
        failing
          ? { kind: "round-failure", ...round, cls: exhausted }
          : { kind: "round-reset", ...round, reason: "settled" },
        deps.clock()
      );
    };

    if (
      round !== undefined &&
      input.review?.pinned !== true &&
      deadCliBreakerOpen(deadRounds, round)
    ) {
      return unlaunched(
        deadRounds[0]?.cls ?? "empty-output",
        "dead-cli-breaker"
      );
    }

    if (!modes.length) {
      settleRound("not-found");

      return unlaunched("not-found", `No launchable ${platform} binary`);
    }

    let blocked: BlockedAttempt[] = [];

    const targetForEmit: RosterSlot = { ...physical, slot: logicalSlot };

    // A reserve runs on its own 30-minute budget from its start; targets share the wave deadline.
    const voiceDeadline = physical.reserve
      ? deps.clock() + VOICE_DEADLINE_MS
      : deadline;

    const reportPromptPath = reportResumePromptPath(promptPath);

    const priorState = rerun
      ? savedOutcome(input.dir, logicalSlot)?.state
      : undefined;

    const files = openVoiceSession(input.dir, logicalSlot, {
      physicalSlot: physical.slot,
      platform,
      models,
      modes,
      reportPromptPath,
    });

    const { logPath } = files;
    // A saved answer or failure that runs again starts over.
    const retake = priorState === "done" || priorState === "failed";
    const interrupted = retake ? undefined : files.load();
    const priorDir = input.review?.priorDir;

    const prior =
      retake ||
      priorDir === undefined ||
      physical.slot !== logicalSlot ||
      files.launchedBefore()
        ? undefined
        : files.loadPrior(priorDir);

    let {
      session,
      position,
      // The open launch stays in the state file until its row is recorded.
      openLaunch,
    }: VoiceStart = interrupted ??
      prior ?? {
        session: freshSession(),
        position: { model: 0, mode: 0 },
        openLaunch: undefined,
      };

    // The first launch hands the interrupted one to the runner, once.
    let launchToRecover = openLaunch;
    // Until the first launch ends, a failure may be the saved session's own fault.
    let loaded = interrupted !== undefined;

    const resetSession = () => {
      session = freshSession();
      loaded = false;
    };

    const checkpoint = () => {
      files.checkpoint({ session, position, openLaunch });
    };

    // A slot that starts its own cascade again drops the failures of the earlier one.
    if (
      physical.slot === logicalSlot &&
      position.model === 0 &&
      position.mode === 0
    ) {
      setFailures(logicalSlot, () => []);
    }

    // Any open (platform, model) breaker ends the voice before an alias launches, so the wave reserves directly.
    const tripped = models.filter(
      (model) =>
        round === undefined && health.emptyOutputOpen({ platform, model })
    );

    if (tripped.length) {
      return unlaunched("empty-output", "empty-output-breaker", tripped);
    }

    // Each settled attempt group counts once: empty-output extends the streak, any other outcome resets it.
    const settleAttempt = (model: string | null, emptyOutput: boolean) => {
      if (round === undefined) {
        health.settleEmptyOutput(
          { platform, model },
          emptyOutput,
          deps.clock()
        );
      }
    };

    if (position.model !== 0 || position.mode !== 0) {
      allDead = undefined;
    }

    /** The prompt of the next launch: the whole one, only its report, or a nudge to continue. */
    const nextPrompt = () => {
      if (session.pending === "report") {
        return reportPromptPath;
      }

      if (
        session.origin === "confirmation" ||
        !(loaded || session.origin === "handoff")
      ) {
        return promptPath;
      }

      const continuePath = `${promptPath}.continue.md`;

      fs.writeFileSync(continuePath, CONTINUE_PROMPT, { mode: 0o600 });

      return continuePath;
    };

    const launch = async (
      { model, mode }: { model: string | null; mode: ModeId },
      activePromptPath: string,
      timeoutMs: number,
      wrapUp: ReturnType<WrapUpSlot["attempt"]> | undefined
    ) => {
      const { sessionId, sessionUsage, usageBaseline, usageWindowEndMs } =
        session;

      const recover = launchToRecover;
      const observed = new Set<Invocation>();
      let resumeCallback = false;

      launchToRecover = undefined;

      const recordUsage = (row: Invocation) => {
        observed.add(row);
        session.usageBaseline = row.usageBaseline ?? session.usageBaseline;
        session.usageWindowEndMs =
          row.usageWindowEndMs ?? session.usageWindowEndMs;

        if (SPECS[platform].resumeUsage === "cumulative" && row.usage) {
          try {
            session.sessionUsage = sumSessionUsage([
              session.sessionUsage,
              row.usage,
            ]);
          } catch {
            session.sessionUsage = undefined;
          }
        }

        // A row with the saved start is that launch's record, so the launch is no longer open.
        if (openLaunch !== undefined && row.startMs === openLaunch.startMs) {
          openLaunch = undefined;
        }

        checkpoint();
      };

      const { outcome, invocations } = await deps.delegate(
        platform,
        {
          promptPath: activePromptPath,
          model,
          effort: physical.effort ?? null,
          sandbox: physical.sandbox ?? true,
          schemaPath: null,
          resume: sessionId,
          ...(activePromptPath !== promptPath && {
            inlineNudge: true as const,
          }),
          cwd,
          resumesUsed: session.resumesUsed,
          ...(sessionUsage !== undefined && { priorUsage: sessionUsage }),
          ...(recover !== undefined && { openLaunch: recover }),
          usageBaseline,
          ...(usageWindowEndMs !== undefined && { usageWindowEndMs }),
          timeoutMs,
          ...(wrapUp && { softWrapUp: wrapUp.softWrapUp }),
          outputCapBytes:
            SPECS[platform].outputCapBytes ?? DEFAULT_OUTPUT_CAP_BYTES,
          attachments: [],
          logPath,
          briefPath: `${logPath}.spill.md`,
          // Fresh launches only: a resume keeps its per-attempt spill file.
          ...(input.review &&
            sessionId === null && {
              stableBriefPath: path.join(
                input.review.spillDir,
                `brief-${logicalSlot.replaceAll(/[^A-Za-z0-9._-]/gu, "-")}.md`
              ),
            }),
          onResume: (id, count) => {
            resumeCallback = true;
            session.sessionId = id;
            session.resumesUsed = count;
            session.pending = "stall";
            checkpoint();
          },
          onLaunch: (started) => {
            openLaunch = started;
            checkpoint();
          },
          onInvocation: (row) => {
            if (!observed.has(row)) {
              recordUsage(row);
            }
          },
          ...(input.sessionRoot !== undefined && {
            sessionRoot: input.sessionRoot,
          }),
          ...(logicalSlot !== physical.slot && { targetSlot: logicalSlot }),
        },
        mode
      );

      for (const row of invocations) {
        if (!observed.has(row)) {
          recordUsage(row);
        }
      }

      // Fakes may return rows without invoking the callback. Wrap-up resumes ride outside the stall count.
      if (!resumeCallback) {
        session.resumesUsed += invocations
          .slice(1)
          .filter((row) => row.nudge === true && row.wrapUp !== true).length;
      }

      session.sessionId =
        validSessionId(outcome.sessionId) ?? session.sessionId;
      checkpoint();

      return outcome;
    };

    /** Asks the same session for its missing report; false when it has none or its tries are spent. */
    const askForReport = (rejected: VoiceEnd) => {
      if (
        rejected.cls !== "no-report" ||
        session.sessionId === null ||
        session.reportResumes >= MAX_REPORT_RESUMES ||
        deps.clock() >= voiceDeadline
      ) {
        return false;
      }

      // A reply without a report is a live CLI; the resume skips the settle of a failed attempt.
      allDead &&= isSlotSkipClass(rejected.cls);
      session.reportResumes += 1;
      session.pending = "report";

      try {
        fs.copyFileSync(logPath, `${logPath}.no-report`);
      } catch {
        void 0;
        // The log copy is evidence only; the resume proceeds without it.
      }

      fs.writeFileSync(reportPromptPath, reportResumePrompt(rejected.reason), {
        mode: 0o600,
      });

      return true;
    };

    /** Launches and says whether the same model starts over, because a session saved by an interrupted call failed. */
    const launchOrRestart = async (
      ...args: Parameters<typeof launch>
    ): Promise<{ outcome: RunOutcome; restart: boolean }> => {
      const { origin } = session;

      try {
        const outcome = await launch(...args);

        return {
          outcome,
          restart: loaded && origin === "own" && outcome.status === "fail",
        };
      } catch (error) {
        // A resume that throws fails its attempt: a confirmation starts fresh and the next alias takes the handoff.
        const fails =
          origin === "confirmation" ||
          (origin === "handoff" && position.model + 1 < models.length);

        if (!fails && !loaded) {
          throw error;
        }

        openLaunch = undefined;

        return {
          outcome: {
            status: "fail",
            cls: "launch-error",
            detail: errorMessage(error),
          },
          restart: !fails,
        };
      }
    };

    /** Launches one model in one mode until it answers or fails. */
    const runAttempt = async (target: {
      model: string | null;
      mode: ModeId;
    }): Promise<
      | { answer: string }
      /** `cutShort`: the latest fresh launch was stopped early to wrap up. */
      | (VoiceEnd & { cutShort: boolean })
    > => {
      let early: ReturnType<WrapUpSlot["attempt"]> | undefined;

      const end = (cls: FailureClass, reason: string) => ({
        cls,
        reason,
        cutShort: early?.triggered() === true,
      });

      for (;;) {
        const budget = voiceDeadline - deps.clock();

        if (budget <= 0) {
          return end("timeout", "Fan-out deadline passed");
        }

        beginAttempt(logicalSlot);
        attemptBegun = true;

        const fresh = session.sessionId === null;

        files.beginLaunch({ fresh });

        const wrapUp = fresh ? wrapUpSlot?.attempt() : undefined;

        early = wrapUp ?? early;

        if (
          loaded &&
          session.origin !== "handoff" &&
          session.pending === "stall"
        ) {
          session.resumesUsed += 1;
        }

        const activePromptPath = nextPrompt();

        checkpoint();

        // oxlint-disable-next-line eslint/no-await-in-loop -- each launch continues the session the one before left
        const { outcome, restart } = await launchOrRestart(
          target,
          activePromptPath,
          budget,
          wrapUp
        );

        if (restart) {
          openLaunch = undefined;
          resetSession();
          continue;
        }

        loaded = false;

        if (session.origin === "handoff") {
          session.origin = "own";
        }

        if (outcome.status === "fail") {
          if (outcome.cls === "quota") {
            health.quotaFailed({ platform, ...target }, deps.clock());
          }

          return end(outcome.cls, outcome.detail);
        }

        const checked = input.validate(outcome.text, logicalSlot);

        emit(targetForEmit, {
          kind: "validation",
          surface: "cli",
          outcome: checked.ok ? "ok" : checked.cls,
        });

        if (checked.ok) {
          return { answer: checked.text ?? outcome.text };
        }

        if (checked.blocked) {
          blocked = mergeBlocked(blocked, [
            { platform, model: target.model, ...checked.blocked },
          ]);
        }

        if (!askForReport(checked)) {
          return end(checked.cls, checked.reason);
        }
      }
    };

    for (;;) {
      const now = deps.clock();

      if (now >= voiceDeadline) {
        settleRound("timeout");

        return failed("timeout", "Fan-out deadline passed", blocked);
      }

      const model = models[position.model] ?? null;
      const mode = present(modes[position.mode], "platform mode");

      const ended = health.quotaCooling({ platform, model, mode }, now)
        ? {
            cls: "quota" as const,
            reason: "skipped-quota: quota-cooldown",
            cutShort: false,
          }
        : // oxlint-disable-next-line eslint/no-await-in-loop -- the next model runs only after this one failed
          await runAttempt({ model, mode });

      if ("answer" in ended) {
        settleAttempt(model, false);
        settleRound();

        return {
          slot: logicalSlot,
          state: "done",
          text: ended.answer,
          responder: { slot: physical.slot, platform, model, native: false },
          ...(blocked.length && { blocked }),
        };
      }

      const { cls, reason, cutShort } = ended;

      // The session of an earlier round ends with its first failure, so no later model takes it over.
      if (session.origin === "confirmation") {
        openLaunch = undefined;
        resetSession();

        if (retriesAfterResume(cls)) {
          position = { model: 0, mode: 0 };
          allDead = true;
          continue;
        }
      }

      // An attempt cut short early says nothing about a dead CLI or model.
      if (cutShort) {
        allDead = false;
      } else {
        settleAttempt(model, cls === "empty-output");
        allDead &&= isSlotSkipClass(cls);
      }

      noteFailure(model, cls, reason);

      const next = nextPosition(position, cls, {
        models,
        modes,
        modeCascadeOn: SPECS[platform].modeCascadeOn,
      });

      const sameMode = next?.mode === position.mode;
      const move = sameMode ? "next-model" : "next-mode";

      emit(targetForEmit, {
        kind: "routing",
        state: next === null ? "stop" : move,
        cls,
      });

      if (next === null) {
        settleRound(cls);

        return failed(cls, reason, blocked);
      }

      position = next;

      if (sameMode && session.sessionId !== null) {
        // The next alias continues the session of the failed one.
        session = {
          ...session,
          origin: "handoff",
          pending: "stall",
          resumesUsed: 0,
          reportResumes: 0,
        };
      } else {
        resetSession();
      }
    }
  };

  const voiceCLI = async (
    physical: RosterSlot,
    logicalSlot: string,
    promptPath: string,
    nativeFallback = false
  ): Promise<VoiceOutcome> => {
    const wrapUpSlot = ports.wrapUp?.(logicalSlot);
    let answered = false;

    try {
      const outcome = await runVoice(
        wrapUpSlot,
        physical,
        logicalSlot,
        promptPath,
        nativeFallback
      );

      answered = outcome.state === "done";

      return outcome;
    } finally {
      wrapUpSlot?.settle(answered);
    }
  };

  return voiceCLI;
};
