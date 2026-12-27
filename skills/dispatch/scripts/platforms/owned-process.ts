// One launched process tree that Dispatch owns from start to exit: deadline, tree kill, escalation and exit evidence.
// The probe stays outside (`probe.ts` `nodeProbeSpawn`): it answers at its deadline and never waits for a teardown.
import { KILL_ESCALATION_MS, killArgv } from "./process-policy.ts";
import type { Clock, Launch, ProcessPort, ProcessResult } from "./types.ts";

/** A taskkill launch that cannot start throws. */
const startTreeKill = (
  port: Pick<ProcessPort, "start" | "signal">,
  os: string,
  pid: number,
  launch: Pick<Launch, "env" | "cwd">,
  posixSignal: "SIGTERM" | "SIGKILL"
): Promise<ProcessResult> | null => {
  if (os === "win32") {
    return port.start(
      { argv: killArgv(pid), env: launch.env, cwd: launch.cwd },
      { capBytes: 4096 }
    ).done;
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
  | { by: "idle"; silentMs: number }
  /** `early`: at the time that the caller armed, not at the lead time before the deadline. */
  | { by: "wrap-up"; sessionId: string; early: boolean };

interface OwnedOptions {
  io: Parameters<ProcessPort["start"]>[1];
  timeoutMs: number;
  /** POSIX time from SIGTERM to SIGKILL; 0 sends SIGKILL at once. */
  graceMs: number;
  /** False waits for the process alone, not for the whole tree. */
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
  /** Absent when the process ended by itself. */
  stop?: Stop | undefined;
  /** Present when the exit of the whole tree was checked. */
  teardown?: Teardown;
}

export const startOwned = (
  launch: Launch,
  ports: { process: ProcessPort; clock: Clock; os: string },
  { io, timeoutMs, graceMs, confirmTeardown }: OwnedOptions
) => {
  const { process, clock, os } = ports;
  const windows = os === "win32";
  const { pid, done } = process.start(launch, io);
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
        process,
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

  const settleStopped = async () => {
    const budgetMs = KILL_ESCALATION_MS + (windows ? 0 : graceMs);
    const since = clock.now();

    const [result, killed] = await Promise.all([
      waitWithin(clock, done, budgetMs),
      killer === null ? null : waitWithin(clock, killer, budgetMs),
    ]);

    let unconfirmed: string | undefined;

    if (!result) {
      unconfirmed = `owned process tree ${pid} exit was not confirmed within ${budgetMs} ms`;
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
      result: result ?? {
        exit: null,
        stdout: "",
        stderrTail: "",
        durationMs: timeoutMs + KILL_ESCALATION_MS,
        truncated: false,
      },
      stop: stopped,
      teardown: teardownOf(since, budgetMs, unconfirmed),
    };
  };

  const settle = async (): Promise<Settled> => {
    if (!confirmTeardown) {
      const result = await done;

      exited = true;

      return { result, stop: stopped };
    }

    const result = await Promise.race([done, stopStarted]);

    if (stopped || result === undefined) {
      return await settleStopped();
    }

    exited = true;
    cancelDeadline();

    if (windows || pid <= 1) {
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
