import fs from "node:fs";
import path from "node:path";

import { isRecord, parseJson } from "../../skills/dispatch/scripts/lib/json.ts";
import {
  normalizePlatform,
  PLATFORMS,
} from "../../skills/dispatch/scripts/lib/platform-registry.ts";

/** The host a test takes when no orchestrator or manifest names one: the first platform (opencode first) with no `reasoning` entry in the skill config, else `opencode`. */
export const defaultTestHost = (skillRoot: string) => {
  try {
    const config = parseJson(
      fs.readFileSync(path.join(skillRoot, "config.jsonc"), "utf-8")
    );

    const reasoning =
      isRecord(config) && isRecord(config["reasoning"])
        ? config["reasoning"]
        : {};

    const present = new Set(
      Object.keys(reasoning).map((key) => normalizePlatform(key))
    );

    return (
      ["opencode", ...PLATFORMS.filter((id) => id !== "opencode")].find(
        (candidate) => !present.has(candidate)
      ) ?? "opencode"
    );
  } catch {
    return "opencode";
  }
};
