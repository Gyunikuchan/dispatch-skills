import type { OsEnv } from "../lib/platform.ts";

/** The probed OS may differ from the running one in tests. */
export const osSeparator = (env: OsEnv) => (env.os === "win32" ? "\\" : "/");

export const osJoin = (env: OsEnv, ...parts: string[]) =>
  parts.join(osSeparator(env));

/** A Windows path under the `AppData\Local` folder of the probed home. */
export const localAppData = (env: OsEnv, ...parts: string[]) =>
  osJoin(env, env.home, "AppData", "Local", ...parts);

const EDITOR_FOLDERS = [
  ".vscode",
  ".vscode-insiders",
  ".vscode-server",
  ".cursor",
];

export const inEditorExtensions = (env: OsEnv, ...parts: string[]) =>
  EDITOR_FOLDERS.map((folder) =>
    osJoin(env, env.home, folder, "extensions", ...parts)
  );

/** Takes either separator; a bare name is its own directory. */
export const osDirname = (file: string) =>
  file.replace(/[/\\][^/\\]*$/u, "") || file;
