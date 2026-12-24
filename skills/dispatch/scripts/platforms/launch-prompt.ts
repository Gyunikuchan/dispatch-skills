// The prompt of each launch: the guarded brief or a one-line nudge, on argv or in a spill file.
import { toPosixPath } from "../lib/fs-ext.ts";
import { validSessionId } from "../lib/session.ts";
import { mustSpill } from "./process-policy.ts";
import { formatSafetyPrompt } from "./sensitive-paths.ts";
import type {
  DelegateRequest,
  LaunchRequest,
  ModeId,
  PlatformSpec,
  RunnerFs,
} from "./types.ts";

export const CONTINUE_PROMPT =
  "Your previous turn stopped before a final answer. Continue the task from where you stopped and return your final answer in the format the original prompt requires.";

/** Prompt for the one-time wrap-up resume; `nudgeLine` prepends the run deadline. */
export const WRAP_UP_PROMPT =
  "The delegate run is about to reach its deadline. Make no further tool calls. Wrap up now and return your final answer in the format the original prompt requires, based on the work done so far.";

const GUARDRAIL_REMINDER =
  "The security guardrail from your first prompt still applies.";

/** The one-line prompt of a resume: the session already holds the full guardrail from its first prompt, and on Windows a line break would spill the prompt to a file. */
export const nudgeLine = (notice: string, instruction: string) =>
  `${notice} ${instruction} ${GUARDRAIL_REMINDER}`;

/** One-line deadline notice inside every guarded prompt. */
export const deadlineNotice = (
  deadlineMs: number,
  remainingMs: number,
  wrapUpAtMs?: number
) =>
  `[DEADLINE]: ${new Date(deadlineMs).toISOString()} (${Math.max(0, Math.round(remainingMs / 60_000))}m remaining${wrapUpAtMs === undefined ? "" : `; wrap-up at ${new Date(wrapUpAtMs).toISOString()}`})`;

/** The prompt of the first launch. The notice follows the body, so the body stays a stable prefix across launches. */
export const firstPrompt = (
  req: DelegateRequest,
  notice: string,
  fs: RunnerFs
) => {
  const body = fs.readText(req.promptPath);

  return req.inlineNudge === true && validSessionId(req.resume) !== null
    ? nudgeLine(notice, body.trim())
    : formatSafetyPrompt(`${body}\n\n${notice}`, fs, {
        workspaceRoot: req.cwd,
        sessionRoot: req.sessionRoot,
      });
};

const bytes = (text: string) => Buffer.byteLength(text, "utf-8");

/** Single line with no `%`: the pointer itself must survive a batch launcher. */
const spillPointer = (briefFile: string) =>
  "Your full task brief was written to a file to keep it off the command line. " +
  `FIRST ACTION: read this file in full, then carry out the instructions it contains. Brief file: ${toPosixPath(briefFile)}`;

/** Writes the prompt to the per-slot stable file when the launch has one; any failure there falls back to `briefPath`. */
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

/** `launch` with `prompt` on its argv, or with a pointer to the file that holds a prompt too long for it. */
export const withPrompt = (
  spec: PlatformSpec,
  mode: ModeId,
  launch: LaunchRequest,
  prompt: string,
  fs: RunnerFs,
  stable?: string
): LaunchRequest => {
  // The batch ceiling covers the whole command line, so fixed arguments spend budget too.
  const reserved = bytes(
    spec.argv({ ...launch, prompt: "" }, mode).argv.join(" ")
  );

  if (!mustSpill(prompt, launch.osEnv, launch.binary, reserved)) {
    return { ...launch, prompt, briefFile: null };
  }

  const briefFile = spill(prompt, launch, stable, fs);

  return { ...launch, prompt: spillPointer(briefFile), briefFile };
};
