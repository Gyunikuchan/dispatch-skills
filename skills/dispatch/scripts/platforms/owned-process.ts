// One launched process tree that Dispatch owns from start to exit: deadline, tree kill, escalation and exit evidence.
// The probe stays outside (`probe.ts` `nodeProbeSpawn`): it answers at its deadline and never waits for a teardown.
import {
  KILL_ESCALATION_MS,
  TREE_KILL_HOLD_MS,
  killArgv,
} from "./process-policy.ts";
import type { Clock, Launch, ProcessPort, ProcessResult } from "./types.ts";

/** A taskkill launch that cannot start throws. */
const startTreeKill = (
  { process: port, clock }: { process: ProcessPort; clock: Clock },
  os: string,
  pid: number,
  launch: Pick<Launch, "env" | "cwd">,
  posixSignal: "SIGTERM" | "SIGKILL"
): Promise<ProcessResult> | null => {
  if (os === "win32") {
    const { done, release } = port.start(
      { argv: killArgv(pid), env: launch.env, cwd: launch.cwd },
      { capBytes: 4096 }
    );

    // NOTE: the hold belongs to the tree kill, so it outlasts a launch that settles first.
    const cancelHold = clock.after(TREE_KILL_HOLD_MS, release);

    return done.finally(cancelHold);
  }

  port.signal(-pid, posixSignal);

  return null;
};

const waitWithin = async <T>(clock: Clock, promise: Promise<T>, ms: number) => {
  let cancel: (() => void) | undefined;

  // oxlint-disable-next-line promise/avoid-new -- a timer callback resolves this deferred; no async boundary exists to await.
  const expired = new Promise<null>((resolve) => {
    cancel = clock.after(Math.max(0, ms), () => {
      resolve(null);
    });
  });

  try {
    return await Promise.race([promise, expired]);
  } finally {
    cancel?.();
  }
};

/** Why Dispatch stopped a launch that had not ended. */
export type Stop =
  | { by: "deadline" }
  /** Its output exceeded the cap. */
  | { by: "cap" }
  | { by: "idle"; silentMs: number }
  /** `early`: at the time that the caller armed, not at the lead time before the deadline. */
  | { by: "wrap-up"; sessionId: string; early: boolean };

interface OwnedOptions {
  io: Omit<Parameters<ProcessPort["start"]>[1], "onCap">;
  timeoutMs: number;
  /** POSIX time from SIGTERM to SIGKILL; 0 sends SIGKILL at once. */
  graceMs: number;
  /** False waits for the process alone, and reports a teardown only when even its own exit is not confirmed. */
  confirmTeardown: boolean;
}

interface Teardown {
  elapsedMs: number;
  budgetMs: number;
  /** Why the exit of the tree is not proven; absent when it is. */
  unconfirmed?: string;
}

export interface Settled {
  result: ProcessResult;
  /** Absent when the process ended by itself or when its output passed the cap, which `result.truncated` tells. */
  stop?: Exclude<Stop, { by: "cap" }>;
  /** Present when the exit of the whole tree was checked, or when the exit of a stopped process was not confirmed. */
  teardown?: Teardown;
}

export const startOwned = (
  launch: Launch,
  ports: { process: ProcessPort; clock: Clock; os: string },
  { io, timeoutMs, graceMs, confirmTeardown }: OwnedOptions
) => {
  const { process, clock, os } = ports;
  const windows = os === "win32";

  const startedAt = clock.now();

  const { pid, done, release } = process.start(launch, {
    ...io,
    onCap: () => {
      try {
        stop({ by: "cap" });
      } catch {
        /* the deadline still kills a launch whose stop failed */
      }
    },
  });

  let stopped: Stop | undefined;
  let exited = false;
  let killer: Promise<ProcessResult> | null = null;
  let killerFailed = false;
  let cancelEscalation: (() => void) | undefined;
  let markStopped!: () => void;

  // oxlint-disable-next-line promise/avoid-new -- a timer callback resolves this deferred; no async boundary exists to await.
  const stopStarted = new Promise<void>((resolve) => {
    markStopped = resolve;
  });

  const stop = (reason: Stop) => {
    if (stopped || exited || pid <= 1) {
      cancelDeadline();

      return;
    }

    // NOTE: the kill runs before the deadline timer cancels so a failed stop keeps the deadline kill.
    try {
      killer = startTreeKill(
        ports,
        os,
        pid,
        launch,
        graceMs > 0 ? "SIGTERM" : "SIGKILL"
      );
    } catch (error) {
      if (!confirmTeardown || !windows) {
        throw error;
      }

      killerFailed = true;
    }

    cancelDeadline();
    stopped = reason;
    markStopped();

    if (!windows && graceMs > 0) {
      cancelEscalation = clock.after(graceMs, () => {
        process.signal(-pid, "SIGKILL");
      });
    }
  };

  // oxlint-disable-next-line unicorn/no-array-method-this-argument -- clock.every is a timer, not Array#every; no thisArg is passed.
  const cancelDeadline = clock.every(timeoutMs, () => {
    stop({ by: "deadline" });
  });

  const teardownOf = (
    since: number,
    budgetMs: number,
    unconfirmed: string | undefined
  ): Teardown => ({
    elapsedMs: Math.round(clock.now() - since),
    budgetMs,
    ...(unconfirmed !== undefined && {
      unconfirmed: `${unconfirmed}; retain the worktree and verify process exit before cleanup`,
    }),
  });

  const settleGroup = async (budgetMs: number) =>
    (await process.settleGroup(pid, budgetMs))
      ? undefined
      : "process group exit unconfirmed";

  // NOTE: a descendant that holds the output pipes keeps `done` open after the process has exited.
  const endStopped = async (budgetMs: number) => {
    const inTime = await waitWithin(clock, done, budgetMs);

    if (inTime) {
      return { inTime, result: inTime };
    }

    release();

    return {
      inTime,
      result: await waitWithin(clock, done, KILL_ESCALATION_MS),
    };
  };

  const settleStopped = async (): Promise<Settled> => {
    const budgetMs = KILL_ESCALATION_MS + (windows ? 0 : graceMs);
    const since = clock.now();

    const [{ inTime, result }, killed] = await Promise.all([
      endStopped(budgetMs),
      !confirmTeardown || killer === null
        ? null
        : waitWithin(clock, killer, budgetMs),
    ]);

    const settled = {
      result: result ?? {
        exit: null,
        stdout: "",
        stderrTail: "",
        durationMs: Math.round(clock.now() - startedAt),
        truncated: stopped?.by === "cap",
      },
      ...(stopped && stopped.by !== "cap" && { stop: stopped }),
    };

    const notExited = `owned process tree ${pid} exit was not confirmed within ${budgetMs} ms`;

    if (!confirmTeardown) {
      return result
        ? settled
        : {
            ...settled,
            teardown: teardownOf(since, budgetMs, notExited),
          };
    }

    let unconfirmed: string | undefined;

    if (!inTime) {
      unconfirmed = notExited;
    } else if (killerFailed) {
      unconfirmed = `owned process tree ${pid} teardown could not start`;
    } else if (windows && !killed) {
      unconfirmed = `owned process tree ${pid} taskkill exit was not confirmed within ${budgetMs} ms`;
    } else if (windows && killed?.exit !== 0) {
      unconfirmed = `owned process tree ${pid} taskkill exited with status ${String(killed?.exit)}`;
    }

    if (!windows) {
      const remaining = Math.max(0, since + budgetMs - clock.now());

      unconfirmed = (await settleGroup(remaining)) ?? unconfirmed;
    }

    return {
      ...settled,
      teardown: teardownOf(since, budgetMs, unconfirmed),
    };
  };

  const settle = async (): Promise<Settled> => {
    const result = await Promise.race([done, stopStarted]);

    if (stopped || result === undefined) {
      return await settleStopped();
    }

    exited = true;
    cancelDeadline();

    if (!confirmTeardown || windows || pid <= 1) {
      return { result };
    }

    const since = clock.now();
    const unconfirmed = await settleGroup(KILL_ESCALATION_MS);

    return {
      result,
      teardown: teardownOf(since, KILL_ESCALATION_MS, unconfirmed),
    };
  };

  const settleAndRelease = async () => {
    try {
      return await settle();
    } finally {
      cancelDeadline();
      // A process that died from SIGTERM needs no SIGKILL.
      cancelEscalation?.();
    }
  };

  return {
    /** A process that never started or already ended is left alone; the first reason stands. */
    stop,
    isOver: () => stopped !== undefined || exited,
    settled: settleAndRelease(),
  };
};
