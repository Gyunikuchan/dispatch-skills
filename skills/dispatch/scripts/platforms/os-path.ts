import type { OsEnv } from "../lib/platform.ts";

/** The path separator of the probed OS, which may differ from the running one in tests. */
export const osSeparator = (env: OsEnv) => (env.os === "win32" ? "\\" : "/");

export const osJoin = (env: OsEnv, ...parts: string[]) =>
  parts.join(osSeparator(env));

const EDITOR_FOLDERS = [
  ".vscode",
  ".vscode-insiders",
  ".vscode-server",
  ".cursor",
];

/** The path `parts` inside the extension folder of each supported editor. */
export const inEditorExtensions = (env: OsEnv, ...parts: string[]) =>
  EDITOR_FOLDERS.map((folder) =>
    osJoin(env, env.home, folder, "extensions", ...parts)
  );

/** The directory of `file`, whichever separator it uses; a bare name is its own directory. */
export const osDirname = (file: string) =>
  file.replace(/[/\\][^/\\]*$/u, "") || file;
