import fs from "node:fs";

import { loadConfig, validateConfig } from "../lib/config.ts";
import { nodeErrorCode } from "../lib/fs-ext.ts";
import { normalizePlatform, resolveUtility } from "../policy/roster.ts";
import { isUtilityTable } from "./narrow.ts";
import { ToolError } from "./output.ts";

/** Shared `{{slot}}` substitution; an unknown slot name refuses instead of emitting raw braces. */
export const fillSlots = (
  label: string,
  text: string,
  slots: Record<string, string>
) =>
  text.replaceAll(/\{\{(?<cap1>\w+)\}\}/gu, (_, name: string) => {
    if (!Object.hasOwn(slots, name)) {
      throw new Error(`Unknown ${label} brief slot ${name}`);
    }

    return String(slots[name]);
  });

type Config = ReturnType<typeof loadConfig>["config"];

interface HostConfig {
  config: Config | null;
  warnings: string[];
}

/**
 * The validated config for a worker render, read once before the render's first side effect.
 * An existing file that is unreadable, unparseable or invalid refuses `config-invalid`; no file at all, or no detected host, gives a null config and (for no file) a warning that names the tried paths.
 */
export const readHostConfig = (
  skillRoot: string,
  host: string | undefined
): HostConfig => {
  if (host === undefined || host === "") {
    return { config: null, warnings: [] };
  }

  // NOTE: mirrors the candidate-seen read of `readDiagnosticsConfig`, which lives outside this task's paths; a read or parse fault after a candidate was seen is a refusal, not a missing config.
  let candidateSeen = false;

  const read = (file: string) => {
    try {
      const contents = fs.readFileSync(file, "utf-8");
      candidateSeen = true;

      return contents;
    } catch (error) {
      if (nodeErrorCode(error) === "ENOENT") {
        return null;
      }

      candidateSeen = true;
      throw error;
    }
  };

  let loaded: ReturnType<typeof loadConfig>;

  try {
    loaded = loadConfig(skillRoot, read);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);

    if (candidateSeen) {
      throw new ToolError(2, "config-invalid", message);
    }

    return { config: null, warnings: [message] };
  }

  const problems = validateConfig(loaded.config);

  if (problems.length > 0) {
    throw new ToolError(2, "config-invalid", problems.join(" "));
  }

  return { config: loaded.config, warnings: [] };
};

/** Explorer, test-cleanup and writer utility entry; undefined when the host or config does not resolve. */
export const utilityEntry = (
  config: Config | null,
  host: string | undefined
) => {
  if (config === null || host === undefined || host === "") {
    // oxlint-disable-next-line unicorn/no-useless-undefined -- explicit undefined keeps consistent-return satisfied across the unresolved and entry branches.
    return undefined;
  }

  const section = config["utility"];

  return resolveUtility(isUtilityTable(section) ? section : {})[
    normalizePlatform(host)
  ];
};
