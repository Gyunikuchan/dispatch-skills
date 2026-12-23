import fs from "node:fs";
import path from "node:path";

import { nodeErrorCode } from "../../lib/fs-ext.ts";
import { isCount, isRecord, parseJson } from "../../lib/json.ts";
import { writeJsonAtomic } from "../../lib/node-fs-ext.ts";
import type { PlatformId } from "../../lib/platform-registry.ts";
import { validSessionId } from "../../lib/session.ts";
import { SPECS } from "../../platforms/index.ts";
import { savedBaseline } from "../../platforms/measure.ts";
import {
  LAUNCH_MARKS,
  launchMarksOf,
  MAX_RESUMES,
  NEW_SESSION,
} from "../../platforms/types.ts";
import type { LaunchStart, SessionBaseline } from "../../platforms/types.ts";
import type { Position } from "../../policy/cascade.ts";
import { savedOutcome } from "./store.ts";

export const MAX_REPORT_RESUMES = 3;

/** What a CLI voice needs to continue the provider session of its last launch. */
export interface VoiceSession {
  /** Null until the provider names one, so the next launch is fresh. */
  sessionId: string | null;
  /** `handoff`: a failed alias left the session to the next one. `confirmation`: an earlier round left it; it gets the whole prompt and no later alias takes it over. */
  origin: "own" | "handoff" | "confirmation";
  /** What a resumed launch asks for: the rest of the answer, or only its report. */
  pending: "stall" | "report";
  resumesUsed: number;
  reportResumes: number;
  /** The usage that the next launch starts from. */
  baseline: SessionBaseline;
}

export interface VoiceStart {
  session: VoiceSession;
  position: Position;
  /** A launch whose row is not recorded yet; it stays in the state file until then. */
  openLaunch: LaunchStart | undefined;
}

export const freshSession = (): VoiceSession => ({
  sessionId: null,
  origin: "own",
  pending: "stall",
  resumesUsed: 0,
  reportResumes: 0,
  baseline: NEW_SESSION,
});

// SECTION: State file

interface SavedPlace {
  physicalSlot: string;
  platform: string;
  model: string | null;
  mode: string;
  position: Position;
}

type SavedSession = Omit<VoiceSession, "baseline"> & {
  baseline?: unknown;
  openLaunch?: unknown;
};

const isSavedPlace = (value: unknown): value is SavedPlace =>
  isRecord(value) &&
  typeof value["physicalSlot"] === "string" &&
  typeof value["platform"] === "string" &&
  (value["model"] === null || typeof value["model"] === "string") &&
  typeof value["mode"] === "string" &&
  isRecord(value["position"]) &&
  isCount(value["position"]["model"]) &&
  isCount(value["position"]["mode"]);

const isSavedSession = (value: unknown): value is SavedSession =>
  isRecord(value) &&
  (value["sessionId"] === null || typeof value["sessionId"] === "string") &&
  (value["origin"] === "own" ||
    value["origin"] === "handoff" ||
    value["origin"] === "confirmation") &&
  (value["pending"] === "stall" || value["pending"] === "report") &&
  isCount(value["resumesUsed"]) &&
  isCount(value["reportResumes"]);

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

const stateFile = (dir: string, slot: string) =>
  path.join(dir, "logs", `${slot}.state.json`);

const readSaved = (file: string) => {
  let saved: unknown;

  try {
    saved = parseJson(fs.readFileSync(file, "utf-8"));
  } catch {
    saved = undefined;
  }

  return isSavedPlace(saved) && isSavedSession(saved) ? saved : undefined;
};

// SECTION: Live file

/** The state file and log of one CLI voice; opening it keeps what an interrupted launch logged. */
export const openVoiceSession = (
  dir: string,
  logicalSlot: string,
  voice: {
    physicalSlot: string;
    platform: PlatformId;
    models: readonly (string | null)[];
    modes: readonly string[];
    /** The prompt a report resume sends. */
    reportPromptPath: string;
  }
) => {
  const { physicalSlot, platform, models, modes, reportPromptPath } = voice;
  const statePath = stateFile(dir, logicalSlot);
  const logPath = path.join(dir, "logs", `${logicalSlot}.log`);

  // The log of the last launch; empty once it is kept in the stalled log and a new launch owns the file.
  let leftover = "";
  let logPreserved = true;

  try {
    leftover = fs.readFileSync(logPath, "utf-8");

    if (leftover) {
      fs.appendFileSync(`${logPath}.stalled`, leftover);
    }
  } catch (error) {
    logPreserved = nodeErrorCode(error) === "ENOENT";
  }

  // A state file that may not match its log would resume the wrong session.
  let enabled = logPreserved;

  const disable = () => {
    enabled = false;

    try {
      fs.rmSync(statePath, { force: true });
    } catch {
      void 0;
      // State writes stay disabled; a leftover file is rejected as stale.
    }
  };

  const startOf = (
    saved: SavedPlace & SavedSession
  ): VoiceStart | undefined => {
    const { position, openLaunch } = saved;
    const baseline = savedBaseline(saved.baseline);

    const sessionId =
      validSessionId(saved.sessionId) ??
      (leftover ? SPECS[platform].report(leftover).session({}) : null);

    if (
      sessionId === null ||
      saved.physicalSlot !== physicalSlot ||
      saved.platform !== platform ||
      position.model >= models.length ||
      position.mode >= modes.length ||
      saved.model !== models[position.model] ||
      saved.resumesUsed >= MAX_RESUMES ||
      saved.reportResumes > MAX_REPORT_RESUMES ||
      baseline === undefined ||
      (saved.pending === "report" && !fs.existsSync(reportPromptPath))
    ) {
      return undefined;
    }

    return {
      session: {
        sessionId,
        origin: saved.origin,
        pending: saved.pending,
        resumesUsed: saved.resumesUsed,
        reportResumes: saved.reportResumes,
        baseline,
      },
      position,
      openLaunch: validOpenLaunch(openLaunch),
    };
  };

  /** Where the last run of this voice in this generation stopped; undefined when its file cannot continue it. */
  const load = () => {
    const saved = readSaved(statePath);

    return saved && startOf(saved);
  };

  /** The session in which this voice itself answered in the earlier generation at `from`; undefined for any other answer or an unreadable file. */
  const loadPrior = (from: string): VoiceStart | undefined => {
    try {
      const outcome = savedOutcome(from, logicalSlot);
      const saved = readSaved(stateFile(from, logicalSlot));
      const sessionId = validSessionId(saved?.sessionId);

      const position = {
        model: saved ? models.indexOf(saved.model) : -1,
        mode: saved ? modes.indexOf(saved.mode) : -1,
      };

      if (
        outcome?.state !== "done" ||
        outcome.responder.native ||
        outcome.responder.slot !== logicalSlot ||
        saved?.physicalSlot !== logicalSlot ||
        saved.platform !== platform ||
        sessionId === null ||
        position.model === -1 ||
        position.mode === -1
      ) {
        return undefined;
      }

      return {
        session: {
          ...freshSession(),
          sessionId,
          origin: "confirmation",
          // Without the prior total a session-wide report has no known baseline.
          baseline: savedBaseline(saved.baseline) ?? { known: false },
        },
        position,
        openLaunch: undefined,
      };
    } catch {
      return undefined;
    }
  };

  return {
    logPath,
    /** Where the voice starts: where its interrupted run stopped, else in the session of its answer in the earlier generation at `priorDir`, else fresh. A slot whose saved answer or failure runs again starts fresh. */
    start: (
      priorDir: string | undefined
    ): VoiceStart & { interrupted: boolean } => {
      const outcome = savedOutcome(dir, logicalSlot);
      const over = outcome?.state === "done" || outcome?.state === "failed";
      const own = over ? undefined : load();

      if (own) {
        return { ...own, interrupted: true };
      }

      const prior =
        over ||
        priorDir === undefined ||
        physicalSlot !== logicalSlot ||
        fs.existsSync(statePath)
          ? undefined
          : loadPrior(priorDir);

      return {
        ...(prior ?? {
          session: freshSession(),
          position: { model: 0, mode: 0 },
          openLaunch: undefined,
        }),
        interrupted: false,
      };
    },
    /** Prepares the files for the next launch; a fresh one starts with an empty log. */
    beginLaunch: ({ fresh }: { fresh: boolean }) => {
      enabled = logPreserved;

      if (fresh && logPreserved) {
        try {
          if (fs.existsSync(logPath)) {
            const old = fs.readFileSync(logPath);

            if (old.length && !leftover) {
              fs.appendFileSync(`${logPath}.stalled`, old);
            }

            fs.writeFileSync(logPath, "");
          }
        } catch {
          disable();
        }
      }

      leftover = "";
    },
    checkpoint: ({ session, position, openLaunch }: VoiceStart) => {
      if (!enabled) {
        return;
      }

      try {
        writeJsonAtomic(statePath, {
          physicalSlot,
          platform,
          model: models[position.model],
          mode: modes[position.mode],
          position,
          ...session,
          openLaunch,
        });
      } catch {
        disable();
      }
    },
  };
};
