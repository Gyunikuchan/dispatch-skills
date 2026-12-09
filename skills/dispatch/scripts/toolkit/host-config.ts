import { loadCandidateConfig, validateConfig } from "../lib/config.ts";
import type { loadConfig } from "../lib/config.ts";
import { normalizePlatform } from "../lib/platform-registry.ts";
import { resolveUtility } from "../policy/roster.ts";
import { isUtilityTable } from "./narrow.ts";
import { ToolError } from "./output.ts";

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

  const loaded = loadCandidateConfig(skillRoot);

  if (!loaded.ok) {
    if (loaded.path !== null) {
      throw new ToolError(2, "config-invalid", loaded.message);
    }

    return { config: null, warnings: [loaded.message] };
  }

  const problems = validateConfig(loaded.config);

  if (problems.length > 0) {
    throw new ToolError(2, "config-invalid", problems.join(" "));
  }

  return { config: loaded.config, warnings: [] };
};

/** Every resolvable utility entry, keyed by canonical platform. */
export const utilityEntries = (config: Config) => {
  const section = config["utility"];

  return resolveUtility(isUtilityTable(section) ? section : {});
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

  return utilityEntries(config)[normalizePlatform(host)];
};
