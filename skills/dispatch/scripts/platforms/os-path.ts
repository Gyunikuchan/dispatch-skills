import type { OsEnv } from "./types.ts";

/** The path separator of the probed OS, which may differ from the running one in tests. */
export const osSeparator = (env: OsEnv) => (env.os === "win32" ? "\\" : "/");

export const osJoin = (env: OsEnv, ...parts: string[]) =>
  parts.join(osSeparator(env));
