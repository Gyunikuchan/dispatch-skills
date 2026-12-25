import nodeFs from "node:fs";

import { escapeRegExp } from "../lib/escape-regexp.ts";
import type { PlatformId } from "../lib/platform-registry.ts";
import type { OsEnv } from "../lib/platform.ts";
import { SPECS } from "./index.ts";
import { osSeparator } from "./os-path.ts";
import type { ModeId } from "./types.ts";

export interface DiscoveryFs {
  list: (dir: string) => readonly string[];
  /** Launchable regular file (POSIX execute bit; Windows: exists). */
  executable: (file: string) => boolean;
}

const isAbsolute = (file: string) => /^(?:[a-zA-Z]:[/\\]|[/\\])/u.test(file);

const globMatch = (pattern: string, name: string) => {
  const source = pattern.split("*").map(escapeRegExp).join(".*");

  return new RegExp(`^${source}$`, "iu").test(name);
};

/** Sorted descending so the newest version-suffixed dir wins. */
export const expandCandidate = (candidate: string, fs: DiscoveryFs) => {
  const parts = candidate.split(/[/\\]/u);
  const joiner = candidate.includes("\\") ? "\\" : "/";
  let prefixes = [parts[0] ?? ""];

  for (const part of parts.slice(1)) {
    if (!part.includes("*")) {
      prefixes = prefixes.map((prefix) => `${prefix}${joiner}${part}`);
      continue;
    }

    prefixes = prefixes.flatMap((prefix) =>
      fs
        .list(prefix || joiner)
        .filter((name) => globMatch(part, name))
        .toSorted((a, b) =>
          b.localeCompare(a, undefined, { numeric: true, sensitivity: "base" })
        )
        .map((name) => `${prefix}${joiner}${name}`)
    );
  }

  return prefixes;
};

const onPath = (name: string, env: OsEnv) => {
  const exts =
    env.os === "win32" && !/\.[a-z0-9]+$/iu.test(name) ? env.pathExt : [""];

  return env.path.flatMap((dir) =>
    exts.map((ext) => `${dir}${osSeparator(env)}${name}${ext}`)
  );
};

export interface Discovery {
  /** The launchable binary of the mode; null when no candidate launches. */
  resolve: (platform: PlatformId, mode: ModeId) => string | null;
}

export const createDiscovery = (env: OsEnv, fs: DiscoveryFs): Discovery => {
  const cache = new Map<string, string | null>();
  const probed = new Map<string, boolean>();

  const executable = (file: string) => {
    const known = probed.get(file) ?? fs.executable(file);

    probed.set(file, known);

    return known;
  };

  const search = (platform: PlatformId, mode: ModeId) => {
    const spec = SPECS[platform].modes.find((entry) => entry.id === mode);

    for (const candidate of spec ? spec.candidates(env) : []) {
      const paths = isAbsolute(candidate)
        ? expandCandidate(candidate, fs)
        : onPath(candidate, env);

      const found = paths.find(executable);

      if (found !== undefined) {
        return found;
      }
    }

    return null;
  };

  const resolve = (platform: PlatformId, mode: ModeId) => {
    const key = `${platform}:${mode}`;
    const hit = cache.get(key);
    const found = hit === undefined ? search(platform, mode) : hit;

    cache.set(key, found);

    return found;
  };

  return { resolve };
};

export const createNodeDiscovery = (osEnv: OsEnv) =>
  createDiscovery(osEnv, {
    list(dir) {
      try {
        return nodeFs.readdirSync(dir);
      } catch {
        return [];
      }
    },
    executable(file) {
      try {
        const stat = nodeFs.statSync(file);

        if (!stat.isFile()) {
          return false;
        }

        if (osEnv.os === "win32") {
          return true;
        }

        try {
          nodeFs.accessSync(file, nodeFs.constants.X_OK);

          return true;
        } catch {
          return false;
        }
      } catch {
        return false;
      }
    },
  });
