import { loadCandidateConfig, validateConfig } from "../lib/config.ts";
import type { loadConfig } from "../lib/config.ts";
import { isLevel } from "../lib/level.ts";
import { normalizePlatform } from "../lib/platform-registry.ts";
import { launchLine } from "../lib/platform.ts";
import {
  resolveLevel,
  resolveSubagent,
  resolveUtility,
} from "../policy/roster.ts";
import type { CliDeps, Phases } from "./handler.ts";
import { isCodingTable, isPhaseTable, isUtilityTable } from "./narrow.ts";
import { ToolError } from "./output.ts";

type Config = ReturnType<typeof loadConfig>["config"];

interface HostConfig {
  config: Config | null;
  warnings: string[];
}

/**
 * The validated config: an existing file that is unreadable, unparseable or invalid refuses `config-invalid`; no file at all gives a null config and a warning that names the tried paths.
 */
const loadValidated = (configRoot: string) => {
  const loaded = loadCandidateConfig(configRoot);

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

/** The validated config for a worker render, read once before the render's first side effect; no detected host gives a null config. */
export const readHostConfig = (
  skillRoot: string,
  host: string | undefined
): HostConfig =>
  host === undefined || host === ""
    ? { config: null, warnings: [] }
    : loadValidated(skillRoot);

/** Where the config file is read for the review gates. */
export const configRootOf = (deps: Pick<CliDeps, "configRoot" | "skillRoot">) =>
  deps.configRoot ?? deps.skillRoot;

/** The review policies that gate plan approval and code review; an absent config gives none, so every gate stays required. */
export const loadPhases = (configRoot: string): Phases => {
  const phases: unknown = loadValidated(configRoot).config?.["phases"];

  return isPhaseTable(phases) ? phases : {};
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

/** The host's `coding` launch line at `level`; undefined when the config, host or level entry does not resolve. */
export const codingLaunchAt = (
  configRoot: string,
  host: string,
  level: unknown
) => {
  const section: unknown = loadValidated(configRoot).config?.["coding"];

  const levels = isCodingTable(section)
    ? Object.entries(section).find(
        ([platform]) => normalizePlatform(platform) === normalizePlatform(host)
      )?.[1]
    : undefined;

  const entry = isLevel(level) ? resolveLevel(levels, level) : undefined;

  if (entry === undefined) {
    // oxlint-disable-next-line unicorn/no-useless-undefined -- explicit undefined keeps consistent-return satisfied across the unresolved and launch branches.
    return undefined;
  }

  const { models, effort } = resolveSubagent(entry);

  return launchLine(models, effort);
};
