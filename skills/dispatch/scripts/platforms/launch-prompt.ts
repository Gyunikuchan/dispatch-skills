import { toPosixPath } from "../lib/fs-ext.ts";
import { mustSpill } from "./process-policy.ts";
import { formatSafetyPrompt } from "./sensitive-paths.ts";
import type {
  DelegateRequest,
  LaunchRequest,
  PlatformSpec,
  RunnerFs,
} from "./types.ts";

export const CONTINUE_PROMPT =
  "Your previous turn stopped before a final answer. Continue the task from where you stopped and return your final answer in the format the original prompt requires.";

export const WRAP_UP_PROMPT =
  "The delegate run is about to reach its deadline. Make no further tool calls. Wrap up now and return your final answer in the format the original prompt requires, based on the work done so far.";

const GUARDRAIL_REMINDER =
  "The security guardrail from your first prompt still applies.";

/** The one-line prompt of a resume: the session already holds the full guardrail from its first prompt, and on Windows a line break would spill the prompt to a file. */
export const nudgeLine = (notice: string, instruction: string) =>
  `${notice} ${instruction} ${GUARDRAIL_REMINDER}`;

export const deadlineNotice = (
  deadlineMs: number,
  remainingMs: number,
  wrapUpAtMs?: number
) =>
  `[DEADLINE]: ${new Date(deadlineMs).toISOString()} (${Math.max(0, Math.round(remainingMs / 60_000))}m remaining${wrapUpAtMs === undefined ? "" : `; wrap-up at ${new Date(wrapUpAtMs).toISOString()}`})`;

const DEADLINE_RULE =
  "The `[DEADLINE]` line below ends this run: return your final answer before it. If a wrap-up prompt comes first, stop tool calls and answer from the work done so far.";

/** The rule and the notice follow the body, so the body stays a stable prefix across launches. */
export const firstPrompt = (
  req: DelegateRequest,
  notice: string,
  fs: RunnerFs
) =>
  req.nudge !== undefined && req.resume !== null
    ? nudgeLine(notice, req.nudge.trim())
    : formatSafetyPrompt(
        `${fs.readText(req.promptPath)}\n\n${DEADLINE_RULE}\n\n${notice}`,
        fs,
        {
          workspaceRoot: req.cwd,
          sessionRoot: req.sessionRoot,
        }
      );

const bytes = (text: string) => Buffer.byteLength(text, "utf-8");

/** Single line with no `%`: the pointer itself must survive a batch launcher. */
const spillPointer = (briefFile: string) =>
  "Your full task brief was written to a file to keep it off the command line. " +
  `FIRST ACTION: read this file in full, then carry out the instructions it contains. Brief file: ${toPosixPath(briefFile)}`;

const spill = (
  prompt: string,
  { briefPath }: DelegateRequest,
  stable: string | undefined,
  fs: RunnerFs
) => {
  if (stable === undefined) {
    fs.writeText(briefPath, prompt);

    return briefPath;
  }

  try {
    fs.writeText(stable, prompt);

    return stable;
  } catch (error) {
    try {
      fs.writeText(briefPath, prompt);

      return briefPath;
    } catch {
      throw error;
    }
  }
};

export const withPrompt = (
  spec: PlatformSpec,
  launch: LaunchRequest,
  prompt: string,
  fs: RunnerFs,
  stable?: string
): LaunchRequest => {
  // The batch ceiling covers the whole command line, so fixed arguments spend budget too.
  const reserved = bytes(spec.argv({ ...launch, prompt: "" }).join(" "));

  if (!mustSpill(prompt, launch.osEnv, launch.binary, reserved)) {
    return { ...launch, prompt, briefFile: null };
  }

  const briefFile = spill(prompt, launch, stable, fs);

  return { ...launch, prompt: spillPointer(briefFile), briefFile };
};
