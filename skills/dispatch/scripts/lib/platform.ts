// OS facts and the recorded host.
// Pure over injected getters; `currentOs()` binds the real process.

import fs from "node:fs";
import nodeOs from "node:os";
import path from "node:path";

import { hostSandbox, isPlatformId, modelEnv } from "./platform-registry.ts";
import type { PlatformId } from "./platform-registry.ts";

const XDG_DEFAULTS = {
  data: ".local/share",
  cache: ".cache",
  state: ".local/state",
} as const;

/** One XDG base directory: its override when set, else its default under `home`. */
export const xdgDir = (
  kind: keyof typeof XDG_DEFAULTS,
  home: string,
  override: string | undefined
) =>
  override === undefined || override === ""
    ? `${home}/${XDG_DEFAULTS[kind]}`
    : override;

/** XDG base-dir overrides that are set; omitted entirely when none are. */
const xdgOverrides = (env: EnvGet) => {
  const xdg = Object.fromEntries(
    (["data", "cache", "state"] as const).flatMap((key) => {
      const value = env(`XDG_${key.toUpperCase()}_HOME`);

      return value === undefined || value === "" ? [] : [[key, value] as const];
    })
  );

  return Object.keys(xdg).length ? { xdg } : {};
};

export type OsId = "win32" | "darwin" | "linux";

export interface OsEnv {
  os: OsId;
  arch: string;
  wsl: boolean;
  bubblewrap: boolean;
  /** Conservative per-argv-element ceiling in bytes. */
  argvLimit: number;
  home: string;
  /** PATH directories, in order. */
  path: readonly string[];
  /** Windows executable extensions (lowercase, with dot); empty elsewhere. */
  pathExt: readonly string[];
  /** XDG_DATA_HOME / XDG_CACHE_HOME / XDG_STATE_HOME when set. */
  xdg?: { data?: string; cache?: string; state?: string };
}

type EnvGet = (name: string) => string | undefined;

interface OsInput {
  os: string;
  arch: string;
  release: string;
  home: string;
  env: EnvGet;
  bubblewrap: boolean;
}

const toOs: (os: string) => OsId = (os) => {
  if (os === "win32") {
    return "win32";
  }

  if (os === "darwin") {
    return "darwin";
  }

  return "linux";
};

// NOTE: Windows caps a whole command line at 32767 chars; POSIX ARG_MAX is shared with the environment block.
const argvLimitFor = (osId: OsId) => (osId === "win32" ? 24_000 : 100_000);

export const osFacts = (input: OsInput) => {
  const osId = toOs(input.os);

  const wsl =
    osId === "linux" &&
    (Boolean(input.env("WSL_DISTRO_NAME")) ||
      /microsoft/iu.test(input.release));

  const sep = osId === "win32" ? ";" : ":";
  const rawPath = input.env("PATH") ?? input.env("Path") ?? "";

  return {
    os: osId,
    arch: input.arch,
    wsl,
    bubblewrap: osId === "linux" && input.bubblewrap,
    argvLimit: argvLimitFor(osId),
    home: input.home,
    ...xdgOverrides(input.env),
    path: rawPath.split(sep).filter(Boolean),
    pathExt:
      osId === "win32"
        ? (input.env("PATHEXT") ?? ".COM;.EXE;.BAT;.CMD")
            .split(";")
            .filter(Boolean)
            .map((ext) => ext.toLowerCase())
        : [],
  };
};

const processEnv: EnvGet = (name) => process.env[name];

/** Real process facts; bubblewrap is present when `bwrap` sits on PATH. */
export const currentOs: () => OsEnv = () => {
  const dirs = (process.env["PATH"] ?? "")
    .split(path.delimiter)
    .filter(Boolean);

  const bubblewrap =
    process.platform === "linux" &&
    dirs.some((dir) => fs.existsSync(path.join(dir, "bwrap")));

  return osFacts({
    os: process.platform,
    arch: process.arch,
    release: nodeOs.release(),
    home: nodeOs.homedir(),
    env: processEnv,
    bubblewrap,
  });
};

// SECTION: Host

/** The OS a brief renders for and Windows-only retries follow; tests set `hostOs` so neither depends on the machine that runs it. Lives here, not in `cli.ts`: `contracts.ts` imports `brief.ts`, so `brief.ts` cannot value-import the CLI. */
export const hostOsOf = (deps: { hostOs?: NodeJS.Platform }) =>
  deps.hostOs ?? process.platform;

/** The orchestrator for a recorded host, or null when the value is not a PlatformId. */
export const orchestratorFor = (host: unknown) =>
  typeof host === "string" && isPlatformId(host) ? { platform: host } : null;

/** The host model that the environment names. */
export const hostModel = (host: PlatformId, env: EnvGet) =>
  modelEnv(host).map(env).find(Boolean);

/** The way out of the host sandbox that the environment marks, or null when platform delegates can start. */
export const hostSandboxHelp = (host: PlatformId, env: EnvGet) => {
  const sandbox = hostSandbox(host);

  if (!sandbox) {
    return null;
  }

  return sandbox.env.some(([name, value]) =>
    value === null ? Boolean(env(name)) : env(name) === value
  )
    ? sandbox.help
    : null;
};
