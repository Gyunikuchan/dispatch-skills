import fs from "node:fs";
import path from "node:path";

import { errorMessage, nodeErrorCode } from "../../lib/fs-ext.ts";
import { isRecord } from "../../lib/json.ts";
import { configEnv, isPlatformId } from "../../lib/platform-registry.ts";
import type { PlatformId } from "../../lib/platform-registry.ts";
import { isSlotSkipClass } from "../../lib/quota-record.ts";
import type { SlotSkipClass } from "../../lib/quota-record.ts";
import {
  readDeadCliBreaker,
  readEmptyOutputBreaker,
  readQuotaState,
  publishQuotaFailure,
  publishDeadCli,
  recordEmptyOutputFailure,
  resetEmptyOutputBreaker,
} from "../../lib/quota-store.ts";
import { validSessionId } from "../../lib/session.ts";
import type { DiagnosticUsage } from "../../lib/usage/rows.ts";
import { SPECS } from "../../platforms/index.ts";
import { CONTINUE_PROMPT, sumSessionUsage } from "../../platforms/runner.ts";
import {
  DEFAULT_OUTPUT_CAP_BYTES,
  LAUNCH_MARKS,
  launchMarksOf,
  MAX_RESUMES,
} from "../../platforms/types.ts";
import type {
  Invocation,
  LaunchStart,
  UsageBaseline,
} from "../../platforms/types.ts";
import { next as nextCascade } from "../../policy/cascade.ts";
import {
  deadCliBreakerOpen,
  emptyOutputBreakerOpen,
  quotaSnapshot,
} from "../../policy/quota.ts";
import { failureReasonDisplay } from "../domain/blocker.ts";
import type { RosterSlot } from "../domain/types.ts";
import type { CliDeps } from "../handler.ts";
import { present } from "../narrow.ts";
import type { FailureClass } from "../types.ts";
import { atomic, mergeBlocked } from "./state.ts";
import type {
  BlockedAttempt,
  Emit,
  FanOutInput,
  SlotOutcome,
  Validation,
  VoiceFailure,
  slotFiles,
  wrapUpCoordinator,
} from "./state.ts";

type WrapUpSlot = ReturnType<ReturnType<typeof wrapUpCoordinator>>;

export const VOICE_DEADLINE_MS = 30 * 60 * 1000;

// The classes a dead CLI shows: it returns nothing, is not launchable, stays silent until its window ends, or offers none of its configured models.
const dead = (cls: FailureClass): cls is SlotSkipClass => isSlotSkipClass(cls);

// A resume that fails this way may only mean the session is gone, so the slot asks once more in a fresh one.
const RESUME_RETRY: ReadonlySet<FailureClass> = new Set([
  "not-found",
  "empty-output",
  "context-overflow",
  "launch-error",
  "refusal",
]);

const hasUsageCounters = (part: unknown) =>
  isRecord(part) &&
  [
    "input",
    "output",
    "cacheRead",
    "cacheWrite",
    "cacheWrite5m",
    "cacheWrite1h",
    "reasoning",
  ].every((key) => {
    const field = part[key];

    return field === undefined
      ? key !== "input" && key !== "output"
      : typeof field === "number" && Number.isFinite(field) && field >= 0;
  });

const isSavedUsage = (value: unknown): value is DiagnosticUsage => {
  if (!isRecord(value)) {
    return false;
  }

  if (
    !hasUsageCounters(value) ||
    value["scope"] !== "invocation" ||
    (value["provenance"] !== "session" && value["provenance"] !== "stdout") ||
    value["inputSemantics"] !== "uncached"
  ) {
    return false;
  }

  const { actualModels } = value;

  if (
    actualModels !== undefined &&
    (!Array.isArray(actualModels) ||
      !actualModels.every((item) => typeof item === "string"))
  ) {
    return false;
  }

  const { models } = value;

  return (
    models === undefined ||
    (isRecord(models) && Object.values(models).every(hasUsageCounters))
  );
};

const savedUsage = (value: unknown) =>
  isSavedUsage(value) ? value : undefined;

// An invalid saved launch is dropped whole; it never marks the state stale.
const validOpenLaunch = (value: unknown): LaunchStart | undefined => {
  if (!isRecord(value)) {
    return undefined;
  }

  const { startMs } = value;

  if (
    typeof startMs !== "number" ||
    !Number.isSafeInteger(startMs) ||
    startMs < 0 ||
    LAUNCH_MARKS.some(
      (mark) => value[mark] !== undefined && value[mark] !== true
    )
  ) {
    return undefined;
  }

  return { startMs, ...launchMarksOf(value) };
};

const MAX_REPORT_RESUMES = 3;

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
  input: Pick<
    FanOutInput,
    | "dir"
    | "quota"
    | "sessionRoot"
    | "spillDir"
    | "validate"
    | "round"
    | "pinsBypass"
    | "priorSessions"
  >,
  deps: Pick<CliDeps, "clock" | "modes" | "delegate" | "env">,
  ports: {
    cwd: string;
    store: Parameters<typeof readQuotaState>[0];
    deadline: number;
    rerun: boolean;
    files: Pick<ReturnType<typeof slotFiles>, "name" | "readSaved">;
    emit: Emit;
    beginAttempt: (logical: string) => void;
    setFailures: (
      logical: string,
      change: (failures: readonly VoiceFailure[]) => readonly VoiceFailure[]
    ) => void;
    wrapUp?: ReturnType<typeof wrapUpCoordinator>;
  }
) => {
  const {
    cwd,
    store,
    deadline,
    rerun,
    files: { name, readSaved },
    emit,
    beginAttempt,
    setFailures,
  } = ports;

  // Reused outcomes need no quota reads; each launched key keeps one frozen decision.
  const decisions = new Map<
    string,
    ReturnType<typeof quotaSnapshot>["decisions"][number]
  >();

  const quotaFor = (
    platform: PlatformId,
    model: string | null,
    mode: string
  ) => {
    const key = { platform, model, mode };
    const id = JSON.stringify(key);

    if (input.quota) {
      return input.quota.decisions.find(
        (row) =>
          row.key.platform === platform &&
          row.key.model === model &&
          row.key.mode === mode
      );
    }

    if (!decisions.has(id)) {
      const state = readQuotaState(store, [key], deps.clock());

      const [decided] = quotaSnapshot(
        [key],
        state.generations,
        state.observations,
        deps.clock()
      ).decisions;

      decisions.set(id, present(decided, "quota decision"));
    }

    return decisions.get(id);
  };

  // oxlint-disable-next-line eslint/complexity -- voice launch branches per platform id, model shape, and mode availability.
  const runVoice = async (
    wrapUpSlot: WrapUpSlot | undefined,
    physical: RosterSlot,
    logicalSlot: string,
    promptPath: string,
    nativeFallback: boolean
  ): Promise<SlotOutcome> => {
    const failed = (
      cls: Extract<SlotOutcome, { state: "failed" }>["cls"],
      reason: string,
      attempts: BlockedAttempt[] = []
    ): SlotOutcome => ({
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
    const round = nativeFallback ? undefined : input.round;
    const deadKey = { platform, slot: physical.slot };
    // Every attempted (model, mode) ended dead so far; undefined once a resumed voice lacks the earlier classes.
    let allDead: boolean | undefined = true;
    // A deadline that passes before the first launch says nothing about the CLI.
    let attemptBegun = false;

    const deadRecords =
      round === undefined ? [] : readDeadCliBreaker(store, deadKey).records;

    // A cascade settles once: all-dead exhaustion fails the round, success or a mixed cascade resets.
    const settleRound = (exhausted?: FailureClass) => {
      if (exhausted === "timeout" && !attemptBegun) {
        return;
      }

      const failing =
        exhausted !== undefined && dead(exhausted) && allDead === true;

      // A reset goes only over a failure since the latest reset, so healthy slots write no files.
      if (
        round === undefined ||
        (exhausted !== undefined && allDead === undefined) ||
        (!failing && !deadRecords.some((row) => row.kind === "round-failure"))
      ) {
        return;
      }

      try {
        publishDeadCli(
          store,
          deadKey,
          failing
            ? { kind: "round-failure", ...round, cls: exhausted }
            : { kind: "round-reset", ...round, reason: "settled" },
          deps.clock()
        );
      } catch {
        void 0;
        // Fail open: a store fault never fails a launch.
      }
    };

    if (
      round !== undefined &&
      input.pinsBypass !== true &&
      deadCliBreakerOpen({ records: deadRecords }, round)
    ) {
      return unlaunched(
        deadRecords.findLast((row) => row.kind === "round-failure")?.cls ??
          "empty-output",
        "dead-cli-breaker"
      );
    }

    if (!modes.length) {
      settleRound("not-found");

      return unlaunched("not-found", `No launchable ${platform} binary`);
    }

    let blocked: BlockedAttempt[] = [];

    const config = {
      slot: physical.slot,
      platform,
      models,
      modes,
      modeCascadeOn: SPECS[platform].modeCascadeOn,
    };

    let position = { model: 0, mode: 0 };
    const targetForEmit: RosterSlot = { ...physical, slot: logicalSlot };

    // A reserve runs on its own 30-minute budget from its start; targets share the wave deadline.
    const voiceDeadline = physical.reserve
      ? deps.clock() + VOICE_DEADLINE_MS
      : deadline;

    let reportResumes = 0;
    let resumeSessionId: string | null = null;
    let resumesUsed = 0;

    let sessionUsage: DiagnosticUsage | undefined;
    let usageBaseline: UsageBaseline = "cumulative";
    let usageWindowEndMs: number | undefined;
    const logPath = path.join(input.dir, "logs", `${name(logicalSlot)}.log`);

    const statePath = path.join(
      input.dir,
      "logs",
      `${name(logicalSlot)}.state.json`
    );

    let crossRun = false;
    // The launch continues the session a failed alias left; the next alias keeps it.
    let handoff = false;
    // The session comes from an earlier round: it gets the whole prompt and never a handoff.
    let seeded = false;
    let pending: "stall" | "report" = "stall";
    let restart: string | undefined;
    // The open launch stays in the state file until its row is recorded; a continuation passes its saved start once.
    let openLaunch: LaunchStart | undefined;
    let pendingOpenLaunch: LaunchStart | undefined;

    // A fresh provider session starts with no resumes, usage window or pending report.
    const resetSession = () => {
      resumesUsed = 0;
      reportResumes = 0;
      resumeSessionId = null;
      sessionUsage = undefined;
      usageBaseline = "cumulative";
      usageWindowEndMs = undefined;
      pending = "stall";
      handoff = false;
      crossRun = false;
      seeded = false;
    };

    interface SlotState {
      physicalSlot: string;
      platform: string;
      model: string | null;
      position: { model: number; mode: number };
      pending: "stall" | "report";
      resumesUsed: number;
      reportResumes: number;
      sessionId: string | null;
      handoff?: boolean;
      mode?: string;
      seeded?: boolean;
      sessionUsage?: DiagnosticUsage;
      usageBaseline?: UsageBaseline;
      usageWindowEndMs?: number;
      openLaunch?: LaunchStart;
    }

    let saved: Partial<SlotState> | undefined;
    const priorOutcome = rerun ? readSaved(logicalSlot) : undefined;

    if (priorOutcome?.state === "done" || priorOutcome?.state === "failed") {
      restart = "saved outcome retake";
    } else {
      try {
        const parsed: unknown = JSON.parse(fs.readFileSync(statePath, "utf-8"));

        if (
          parsed !== null &&
          parsed !== undefined &&
          typeof parsed === "object" &&
          !Array.isArray(parsed)
        ) {
          saved = parsed;
        } else {
          restart = "stale: unreadable state";
        }
      } catch {
        if (rerun) {
          restart = "stale: missing or unreadable state";
        }
      }
    }

    let leftover = "";
    let logPreserved = true;

    try {
      leftover = fs.readFileSync(logPath, "utf-8");

      if (leftover) {
        fs.appendFileSync(`${logPath}.stalled`, leftover);
      }
    } catch (error) {
      if (nodeErrorCode(error) !== "ENOENT") {
        logPreserved = false;
      }
    }

    if (saved) {
      const pos = saved.position;

      const validBaseline: UsageBaseline | undefined =
        saved.usageBaseline === "cumulative" || saved.usageBaseline === "none"
          ? saved.usageBaseline
          : undefined;

      const validWindowEnd =
        typeof saved.usageWindowEndMs === "number" &&
        Number.isFinite(saved.usageWindowEndMs)
          ? saved.usageWindowEndMs
          : undefined;

      if (
        saved.physicalSlot !== physical.slot ||
        saved.platform !== platform ||
        !pos ||
        typeof pos.model !== "number" ||
        typeof pos.mode !== "number" ||
        !Number.isInteger(pos.model) ||
        !Number.isInteger(pos.mode) ||
        pos.model < 0 ||
        pos.model >= models.length ||
        pos.mode < 0 ||
        pos.mode >= modes.length ||
        saved.model !== (models[pos.model] ?? null)
      ) {
        restart = "stale: slot, platform, model or position changed";
      } else if (
        SPECS[platform].resumeUsage === "cumulative" &&
        saved.sessionUsage !== undefined &&
        !savedUsage(saved.sessionUsage)
      ) {
        restart = "stale: invalid session usage";
      } else if (
        saved.pending === "report" &&
        !fs.existsSync(reportResumePromptPath(promptPath))
      ) {
        restart = "stale: missing report prompt";
      } else if (
        typeof saved.resumesUsed !== "number" ||
        typeof saved.reportResumes !== "number" ||
        !Number.isInteger(saved.resumesUsed) ||
        saved.resumesUsed < 0 ||
        saved.resumesUsed >= MAX_RESUMES ||
        !Number.isInteger(saved.reportResumes) ||
        saved.reportResumes < 0 ||
        saved.reportResumes > MAX_REPORT_RESUMES ||
        (saved.pending !== "stall" && saved.pending !== "report")
      ) {
        restart = "stale: invalid resume state";
      } else {
        let id = validSessionId(saved.sessionId);

        if (id === null && leftover) {
          id = validSessionId(SPECS[platform].attemptSession?.(leftover, {}));
        }

        if (id === null) {
          restart = "stale: no valid session ID";
        } else if (
          SPECS[platform].resumeUsage === "cumulative" &&
          validBaseline === undefined
        ) {
          restart = "stale: invalid session usage";
        } else {
          position = pos;
          ({ resumesUsed } = saved);
          ({ reportResumes } = saved);
          resumeSessionId = id;
          ({ pending } = saved);
          sessionUsage =
            SPECS[platform].resumeUsage === "cumulative"
              ? savedUsage(saved.sessionUsage)
              : undefined;
          // A cumulative platform without a valid baseline restarted above.
          usageBaseline = validBaseline ?? "none";
          usageWindowEndMs = validWindowEnd;
          crossRun = true;
          handoff = saved.handoff === true;
          seeded = saved.seeded === true;
          openLaunch = validOpenLaunch(saved.openLaunch);
          pendingOpenLaunch = openLaunch;
        }
      }
    }

    const prior = input.priorSessions?.[logicalSlot];

    // A state file means this generation already launched the voice, so it never seeds twice.
    if (
      prior?.platform === platform &&
      physical.slot === logicalSlot &&
      restart !== "saved outcome retake" &&
      !fs.existsSync(statePath)
    ) {
      const at = {
        model: models.indexOf(prior.model),
        mode: modes.map(String).indexOf(prior.mode),
      };

      if (at.model !== -1 && at.mode !== -1) {
        const cumulative = SPECS[platform].resumeUsage === "cumulative";

        position = at;
        resumeSessionId = prior.sessionId;
        seeded = true;
        restart = undefined;
        sessionUsage = cumulative ? savedUsage(prior.sessionUsage) : undefined;
        // Without the prior total a cumulative report has no known baseline.
        usageBaseline =
          prior.usageBaseline === "cumulative" &&
          (!cumulative || sessionUsage !== undefined)
            ? "cumulative"
            : "none";
        usageWindowEndMs =
          typeof prior.usageWindowEndMs === "number" &&
          Number.isFinite(prior.usageWindowEndMs)
            ? prior.usageWindowEndMs
            : undefined;
      }
    }

    let stateEnabled = logPreserved;

    const disableState = () => {
      stateEnabled = false;

      try {
        fs.rmSync(statePath, { force: true });
      } catch {
        void 0;
        // State writes stay disabled; a leftover file is rejected as stale.
      }
    };

    const checkpoint = (model: string | null) => {
      if (!stateEnabled) {
        return;
      }

      try {
        atomic(statePath, {
          physicalSlot: physical.slot,
          platform,
          model,
          mode: modes[position.mode],
          position,
          pending,
          resumesUsed,
          reportResumes,
          sessionId: resumeSessionId,
          ...(handoff && { handoff }),
          ...(seeded && { seeded }),
          usageBaseline,
          ...(usageWindowEndMs !== undefined && { usageWindowEndMs }),
          ...(openLaunch !== undefined && { openLaunch }),
          ...(restart !== undefined && restart !== "" && { restart }),
          ...(sessionUsage &&
            SPECS[platform].resumeUsage === "cumulative" && { sessionUsage }),
        });
      } catch {
        disableState();
      }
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
        round === undefined &&
        emptyOutputBreakerOpen(
          readEmptyOutputBreaker(store, { platform, model })
        )
    );

    if (tripped.length) {
      return unlaunched("empty-output", "empty-output-breaker", tripped);
    }

    // Each settled attempt group counts once: empty-output extends the streak, any other outcome resets it. Store faults fail open.
    const settleAttempt = (model: string | null, emptyOutput: boolean) => {
      if (round !== undefined) {
        return;
      }

      const key = { platform, model };

      if (emptyOutput) {
        recordEmptyOutputFailure(store, key, deps.clock());
      } else {
        resetEmptyOutputBreaker(store, key, deps.clock());
      }
    };

    if (position.model !== 0 || position.mode !== 0) {
      allDead = undefined;
    }

    for (;;) {
      const remaining = voiceDeadline - deps.clock();

      if (remaining <= 0) {
        settleRound("timeout");

        return failed("timeout", "Fan-out deadline passed", blocked);
      }

      const model = models[position.model] ?? null;
      const mode = present(modes[position.mode], "platform mode");

      const decision = quotaFor(platform, model, mode);
      let failure: Extract<Validation, { ok: false }>;
      // The signal of this cascade attempt's latest fresh launch.
      let early: ReturnType<WrapUpSlot["attempt"]> | undefined;

      if (decision?.skipped === true) {
        failure = {
          ok: false,
          cls: "quota",
          reason: "skipped-quota: quota-cooldown",
        };
      } else {
        for (;;) {
          const budget = voiceDeadline - deps.clock();

          if (budget <= 0) {
            failure = {
              ok: false,
              cls: "timeout",
              reason: "Fan-out deadline passed",
            };
            break;
          }

          beginAttempt(logicalSlot);
          attemptBegun = true;
          stateEnabled = logPreserved;

          if (resumeSessionId === null) {
            sessionUsage = undefined;
            usageBaseline = "cumulative";
            usageWindowEndMs = undefined;

            // Clear the previous attempt before publishing a fresh session checkpoint.
            try {
              if (fs.existsSync(logPath) && logPreserved) {
                const old = fs.readFileSync(logPath);

                if (old.length && !leftover) {
                  fs.appendFileSync(`${logPath}.stalled`, old);
                }

                fs.writeFileSync(logPath, "");
              }
            } catch {
              disableState();
            }
          }

          const fresh =
            resumeSessionId === null ? wrapUpSlot?.attempt() : undefined;

          early = fresh ?? early;
          leftover = "";

          const continued =
            (crossRun || handoff) && !seeded && pending === "stall";

          const launchedHandoff = handoff;

          if (crossRun && !handoff && pending === "stall") {
            resumesUsed += 1;
          }

          const continuePath = `${promptPath}.continue.md`;

          if (continued) {
            fs.writeFileSync(continuePath, CONTINUE_PROMPT, { mode: 0o600 });
          }

          checkpoint(model);
          const observed = new Set<Invocation>();
          let resumeCallback = false;

          // oxlint-disable-next-line eslint/no-loop-func -- recordUsage intentionally folds the latest per-model usage inside this sequential model loop.
          const recordUsage = (row: Invocation) => {
            if (row.usageBaseline !== undefined) {
              ({ usageBaseline } = row);
            }

            if (row.usageWindowEndMs !== undefined) {
              ({ usageWindowEndMs } = row);
            }

            if (SPECS[platform].resumeUsage === "cumulative" && row.usage) {
              try {
                sessionUsage = sumSessionUsage([sessionUsage, row.usage]);
              } catch {
                sessionUsage = undefined;
              }
            }

            // A row with the saved start is that launch's record, so the launch is no longer open.
            if (
              openLaunch !== undefined &&
              row.startMs === openLaunch.startMs
            ) {
              openLaunch = undefined;
            }

            checkpoint(model);
          };

          let result: Awaited<ReturnType<CliDeps["delegate"]>>;
          const launchToRecover = pendingOpenLaunch;

          pendingOpenLaunch = undefined;

          try {
            let activePromptPath = promptPath;

            if (continued) {
              activePromptPath = continuePath;
            } else if (pending === "report" && resumeSessionId !== null) {
              activePromptPath = reportResumePromptPath(promptPath);
            }

            // oxlint-disable-next-line eslint/no-await-in-loop -- iterations share mutable orchestration state and control flow; sequential execution is by design.
            result = await deps.delegate(
              platform,
              {
                promptPath: activePromptPath,
                model,
                effort: physical.effort ?? null,
                sandbox: physical.sandbox ?? true,
                schemaPath: null,
                resume: resumeSessionId,
                ...(activePromptPath !== promptPath && {
                  inlineNudge: true as const,
                }),
                cwd,
                resumesUsed,
                ...(resumeSessionId !== null &&
                  sessionUsage !== undefined && { priorUsage: sessionUsage }),
                ...(launchToRecover !== undefined && {
                  openLaunch: launchToRecover,
                }),
                usageBaseline,
                ...(usageWindowEndMs !== undefined && { usageWindowEndMs }),
                timeoutMs: budget,
                ...(fresh && { softWrapUp: fresh.softWrapUp }),
                outputCapBytes:
                  SPECS[platform].outputCapBytes ?? DEFAULT_OUTPUT_CAP_BYTES,
                attachments: [],
                logPath,
                briefPath: `${logPath}.spill.md`,
                // Fresh launches only: a resume keeps its per-attempt spill file.
                ...(input.spillDir !== undefined &&
                  !crossRun &&
                  pending === "stall" &&
                  resumeSessionId === null && {
                    stableBriefPath: path.join(
                      input.spillDir,
                      `brief-${logicalSlot.replaceAll(/[^A-Za-z0-9._-]/gu, "-")}.md`
                    ),
                  }),
                // oxlint-disable-next-line eslint/no-loop-func -- onResume intentionally mutates this iteration's resume state during the in-iteration delegate call.
                onResume: (id, count) => {
                  resumeCallback = true;
                  resumeSessionId = id;
                  resumesUsed = count;
                  pending = "stall";
                  checkpoint(model);
                },
                // oxlint-disable-next-line eslint/no-loop-func -- onLaunch intentionally records each launch start into this sequential model loop's state.
                onLaunch: (launch) => {
                  openLaunch = launch;
                  checkpoint(model);
                },
                onInvocation: (row) => {
                  if (!observed.has(row)) {
                    observed.add(row);
                    recordUsage(row);
                  }
                },
                configSelectors: Object.fromEntries(
                  configEnv("opencode").flatMap((key) =>
                    deps.env[key] === undefined ? [] : [[key, deps.env[key]]]
                  )
                ),
                ...(!(input.sessionRoot === undefined) && {
                  sessionRoot: input.sessionRoot,
                }),
                ...(!(logicalSlot === physical.slot) && {
                  targetSlot: logicalSlot,
                }),
              },
              mode
            );
          } catch (error) {
            if (seeded) {
              failure = {
                ok: false,
                cls: "launch-error",
                reason: errorMessage(error),
              };
              break;
            }

            // A handoff that throws fails its alias, so the next alias still resumes the session.
            if (launchedHandoff && position.model + 1 < models.length) {
              crossRun = false;
              openLaunch = undefined;
              failure = {
                ok: false,
                cls: "launch-error",
                reason: errorMessage(error),
              };
              break;
            }

            if (!crossRun) {
              throw error;
            }

            crossRun = false;
            restart = "failed cross-run resume: launch error";
            openLaunch = undefined;
            resetSession();
            continue;
          }

          for (const row of result.invocations) {
            if (!observed.has(row)) {
              recordUsage(row);
            }
          }

          // Fakes may return rows without invoking the callback. Wrap-up resumes ride outside the stall count.
          if (!resumeCallback) {
            resumesUsed += result.invocations
              .slice(1)
              .filter(
                (invocation) =>
                  invocation.nudge === true && invocation.wrapUp !== true
              ).length;
          }

          resumeSessionId =
            validSessionId(result.outcome.sessionId) ?? resumeSessionId;

          checkpoint(model);

          if (
            crossRun &&
            !launchedHandoff &&
            !seeded &&
            result.outcome.status === "fail"
          ) {
            crossRun = false;
            restart = `failed cross-run resume: ${result.outcome.cls}`;
            openLaunch = undefined;
            resetSession();
            continue;
          }

          crossRun = false;
          handoff = false;

          if (result.outcome.status === "ok") {
            const checked = input.validate(result.outcome.text, logicalSlot);
            emit(targetForEmit, {
              kind: "validation",
              surface: "cli",
              outcome: checked.ok ? "ok" : checked.cls,
            });

            if (checked.ok) {
              settleAttempt(model, false);
              settleRound();

              return {
                slot: logicalSlot,
                state: "done",
                text: checked.text ?? result.outcome.text,
                responder: {
                  slot: physical.slot,
                  platform,
                  model,
                  native: false,
                },
                ...(blocked.length && { blocked }),
              };
            }

            failure = checked;

            if (checked.blocked) {
              blocked = mergeBlocked(blocked, [
                { platform, model, ...checked.blocked },
              ]);
            }

            const sessionId = validSessionId(result.outcome.sessionId);

            if (sessionId !== null) {
              resumeSessionId = sessionId;
            }

            if (
              checked.cls === "no-report" &&
              resumeSessionId !== null &&
              reportResumes < MAX_REPORT_RESUMES &&
              deps.clock() < voiceDeadline
            ) {
              // A reply without a report is a live CLI; the resume skips the settle below.
              allDead &&= dead(checked.cls);
              reportResumes += 1;
              pending = "report";

              try {
                fs.copyFileSync(logPath, `${logPath}.no-report`);
              } catch {
                void 0;
                // The log copy is evidence only; the resume proceeds without it.
              }

              fs.writeFileSync(
                reportResumePromptPath(promptPath),
                reportResumePrompt(checked.reason),
                { mode: 0o600 }
              );
              continue;
            }
          } else {
            failure = {
              ok: false,
              cls: result.outcome.cls,
              reason: result.outcome.detail,
            };

            const generation = decision?.generation;

            if (
              failure.cls === "quota" &&
              typeof generation === "string" &&
              generation !== ""
            ) {
              publishQuotaFailure(
                store,
                { platform, model, mode },
                generation,
                deps.clock()
              );
            }
          }

          break;
        }
      }

      // The seeded session ends with its first failure, so no later model takes it over.
      if (seeded) {
        openLaunch = undefined;
        resetSession();

        if (RESUME_RETRY.has(failure.cls)) {
          restart = `failed confirmation resume: ${failure.cls}`;
          position = { model: 0, mode: 0 };
          allDead = true;
          continue;
        }
      }

      // An attempt cut short early says nothing about a dead CLI or model.
      if (early?.triggered() === true) {
        allDead = false;
      } else {
        settleAttempt(model, failure.cls === "empty-output");
        allDead &&= dead(failure.cls);
      }

      noteFailure(model, failure.cls, failure.reason);

      const cascade = nextCascade(failure.cls, position, config);
      emit(targetForEmit, {
        kind: "routing",
        state: cascade.kind === "terminal" ? "stop" : cascade.kind,
        cls: failure.cls,
      });

      if (cascade.kind === "next-model" || cascade.kind === "next-mode") {
        ({ position } = cascade);

        if (cascade.kind === "next-model" && resumeSessionId !== null) {
          resumesUsed = 0;
          reportResumes = 0;
          pending = "stall";
          handoff = true;
        } else {
          resetSession();
        }

        continue;
      }

      settleRound(failure.cls);

      return failed(failure.cls, failure.reason, blocked);
    }
  };

  const voiceCLI = async (
    physical: RosterSlot,
    logicalSlot: string,
    promptPath: string,
    nativeFallback = false
  ): Promise<SlotOutcome> => {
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
