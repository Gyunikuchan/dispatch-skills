import fs from "node:fs";
import path from "node:path";

import { nodeErrorCode } from "../../lib/fs-ext.ts";
import { isCount, isRecord, parseJson } from "../../lib/json.ts";
import { writeJsonAtomic } from "../../lib/node-fs-ext.ts";
import type { PlatformId } from "../../lib/platform-registry.ts";
import type { QuotaKey } from "../../lib/quota-store.ts";
import { validSessionId } from "../../lib/session-id.ts";
import { SPECS } from "../../platforms/index.ts";
import { savedBaseline } from "../../platforms/measure.ts";
import { reportedSession } from "../../platforms/response.ts";
import {
  LAUNCH_MARKS,
  launchMarksOf,
  MAX_RESUMES,
  NEW_SESSION,
  stalledLogOf,
} from "../../platforms/types.ts";
import type { LaunchStart, SessionBaseline } from "../../platforms/types.ts";
import type { Position } from "../../policy/cascade.ts";
import { LOGS_DIR, savedOutcome } from "./store.ts";

export const MAX_REPORT_RESUMES = 3;

interface VoiceSession {
  /** Null until the provider names one, so the next launch is fresh. */
  sessionId: string | null;
  /** `handoff`: a failed alias left the session to the next one. `confirmation`: an earlier round left it; it gets the whole prompt and no alias after `answeredModel` takes it over. */
  origin: "own" | "handoff" | "confirmation";
  /** The model that answered the earlier round, of a `confirmation` session. */
  answeredModel?: string | null;
  /** What a resumed launch asks for: the rest of the answer, or only its report. */
  pending: "stall" | "report";
  resumesUsed: number;
  reportResumes: number;
  baseline: SessionBaseline;
}

interface VoiceStart {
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

interface SavedPlace extends QuotaKey {
  physicalSlot: string;
}

type SavedSession = Omit<VoiceSession, "baseline"> & {
  baseline?: unknown;
  openLaunch?: unknown;
};

const isSavedPlace = (value: unknown): value is SavedPlace =>
  isRecord(value) &&
  typeof value["physicalSlot"] === "string" &&
  typeof value["platform"] === "string" &&
  typeof value["mode"] === "string" &&
  (value["model"] === null || typeof value["model"] === "string");

const isSavedSession = (value: unknown): value is SavedSession =>
  isRecord(value) &&
  (value["sessionId"] === null || typeof value["sessionId"] === "string") &&
  (value["origin"] === "own" ||
    value["origin"] === "handoff" ||
    value["origin"] === "confirmation") &&
  (value["answeredModel"] === undefined ||
    value["answeredModel"] === null ||
    typeof value["answeredModel"] === "string") &&
  (value["pending"] === "stall" || value["pending"] === "report") &&
  isCount(value["resumesUsed"]) &&
  isCount(value["reportResumes"]);

// An invalid saved launch is dropped whole; the rest of the state stays valid.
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
  path.join(dir, LOGS_DIR, `${slot}.state.json`);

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

export const openVoiceSession = (
  dir: string,
  logicalSlot: string,
  voice: {
    physicalSlot: string;
    platform: PlatformId;
    models: readonly (string | null)[];
    modes: readonly string[];
    reportPromptPath: string;
  }
) => {
  const { physicalSlot, platform, models, modes, reportPromptPath } = voice;
  const statePath = stateFile(dir, logicalSlot);
  const logPath = path.join(dir, LOGS_DIR, `${logicalSlot}.log`);

  // The log of the last launch; empty once it is kept in the stalled log and a new launch owns the file.
  let leftover = "";
  let logPreserved = true;

  try {
    leftover = fs.readFileSync(logPath, "utf-8");

    if (leftover) {
      fs.appendFileSync(stalledLogOf(logPath), leftover);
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
      // State writes stay off until the next launch.
    }
  };

  /** Found by name, because the launchable modes and the model order can differ between two calls. */
  const placeOf = (saved: SavedPlace): Position | undefined => {
    const model = models.indexOf(saved.model);
    const mode = modes.indexOf(saved.mode);

    return saved.physicalSlot === physicalSlot &&
      saved.platform === platform &&
      model !== -1 &&
      mode !== -1
      ? { model, mode }
      : undefined;
  };

  const startOf = (
    saved: SavedPlace & SavedSession
  ): VoiceStart | undefined => {
    const position = placeOf(saved);
    const baseline = savedBaseline(saved.baseline);

    const sessionId =
      validSessionId(saved.sessionId) ??
      (leftover ? reportedSession(SPECS[platform].report(leftover), {}) : null);

    if (
      sessionId === null ||
      position === undefined ||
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
        // NOTE: a state saved without the field is at the model that answered.
        ...(saved.origin === "confirmation" && {
          answeredModel:
            saved.answeredModel === undefined
              ? saved.model
              : saved.answeredModel,
        }),
        pending: saved.pending,
        resumesUsed: saved.resumesUsed,
        reportResumes: saved.reportResumes,
        baseline,
      },
      position,
      openLaunch: validOpenLaunch(saved.openLaunch),
    };
  };

  /** Undefined when the state file cannot continue the voice. */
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
      const position = saved && placeOf(saved);

      if (
        outcome?.state !== "done" ||
        outcome.responder.native ||
        outcome.responder.slot !== logicalSlot ||
        saved === undefined ||
        sessionId === null ||
        position === undefined
      ) {
        return undefined;
      }

      return {
        session: {
          ...freshSession(),
          sessionId,
          origin: "confirmation",
          answeredModel: saved.model,
          // Without the prior total a session-wide report has no known baseline.
          baseline: savedBaseline(saved.baseline) ?? { known: false },
        },
        position: { model: 0, mode: position.mode },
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
    beginLaunch: ({ fresh }: { fresh: boolean }) => {
      enabled = logPreserved;

      if (fresh && logPreserved) {
        try {
          if (fs.existsSync(logPath)) {
            const old = fs.readFileSync(logPath);

            if (old.length && !leftover) {
              fs.appendFileSync(stalledLogOf(logPath), old);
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
          ...session,
          openLaunch,
        });
      } catch {
        disable();
      }
    },
  };
};
