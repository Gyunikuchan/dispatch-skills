import { hasText } from "../lib/json.ts";
import type { LaunchRequest } from "./types.ts";

/** The arguments that set `name`; none without a value. */
export const flag = (name: string, value: string | null | undefined) =>
  hasText(value) ? [name, value] : [];

/** Resumes a session, else names the new one. */
export const sessionFlags = ({
  resume,
  sessionPreset,
}: Pick<LaunchRequest, "resume" | "sessionPreset">) =>
  hasText(resume) ? ["--resume", resume] : flag("--session-id", sessionPreset);
