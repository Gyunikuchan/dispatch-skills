import { hasText } from "../lib/json.ts";
import type { LaunchRequest } from "./types.ts";

export const flag = (name: string, value: string | null | undefined) =>
  hasText(value) ? [name, value] : [];

export const sessionFlags = ({
  resume,
  sessionPreset,
}: Pick<LaunchRequest, "resume" | "sessionPreset">) =>
  hasText(resume) ? ["--resume", resume] : flag("--session-id", sessionPreset);
