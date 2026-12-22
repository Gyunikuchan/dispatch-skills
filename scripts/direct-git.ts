import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

/** What the lookup reads from the host; tests replace it to cover each operating system. */
export interface GitHost {
  os: NodeJS.Platform;
  /** Output of `git --exec-path`; undefined when Git did not answer. */
  execPath: () => string | undefined;
  exists: (file: string) => boolean;
}

const HOST: GitHost = {
  os: process.platform,
  execPath: () => {
    const { status, stdout } = spawnSync("git", ["--exec-path"], {
      encoding: "utf-8",
      windowsHide: true,
    });

    return status === 0 ? stdout.trim() : undefined;
  },
  exists: fs.existsSync,
};

/** The folder of the `git.exe` that Git for Windows' `cmd\git.exe` wrapper starts, because the wrapper costs a second process per call; undefined on every other system or layout, where `git` stays as `PATH` finds it. */
export const directGitFolder = (host: GitHost = HOST) => {
  const execPath = host.os === "win32" ? host.execPath() : undefined;

  // `<prefix>/libexec/git-core` sits beside `<prefix>/bin`, whatever the prefix is named (mingw64, ucrt64, clangarm64).
  const folder =
    execPath === undefined || execPath === ""
      ? undefined
      : path.win32.resolve(execPath, "../../bin");

  return folder !== undefined && host.exists(path.win32.join(folder, "git.exe"))
    ? folder
    : undefined;
};
