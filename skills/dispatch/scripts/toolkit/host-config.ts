import type {
  DispatchConfig,
  LaunchEntry,
  Phases,
} from "../lib/config-types.ts";
import {
  configProblems,
  DEFAULT_WRITE_CONCURRENCY,
  readConfig,
} from "../lib/config.ts";
import { isLevel } from "../lib/level.ts";
import { isPlatformId } from "../lib/platform-registry.ts";
import type { PlatformId } from "../lib/platform-registry.ts";
import { resolveLevel } from "../policy/roster.ts";
import type { CliDeps } from "./handler.ts";
import { ToolError } from "./output.ts";

/** The orchestrator for a recorded host, or null when the value is not a PlatformId. */
export const orchestratorFor = (host: unknown) =>
  typeof host === "string" && isPlatformId(host) ? { platform: host } : null;

interface HostConfig {
  config: DispatchConfig | null;
  warnings: string[];
}

/**
 * The validated config: an existing file that is unreadable, unparseable or invalid refuses `config-invalid`; no file at all gives a null config and a warning that names the tried paths.
 */
const loadValidated = (configRoot: string): HostConfig => {
  const file = readConfig(configRoot);

  if (file.state === "ok") {
    return { config: file.config, warnings: [] };
  }

  if (file.state === "absent") {
    return { config: null, warnings: [file.message] };
  }

  throw new ToolError(2, "config-invalid", configProblems(file).join(" "));
};

/** The validated config for a worker render, read once before the render's first side effect; no detected host gives a null config. */
export const readHostConfig = (
  skillRoot: string,
  host: PlatformId | undefined
): HostConfig =>
  host === undefined
    ? { config: null, warnings: [] }
    : loadValidated(skillRoot);

/** Where the config file is read for the review gates. */
export const configRootOf = (deps: Pick<CliDeps, "configRoot" | "skillRoot">) =>
  deps.configRoot ?? deps.skillRoot;

/** The review policies that gate plan approval and code review; an absent config gives none, so every gate stays required. */
export const loadPhases = (configRoot: string): Phases =>
  loadValidated(configRoot).config?.phases ?? {};

/** The config's `write-concurrency`; an unusable config gives the default, and `doctor` reports its fault. */
export const writeConcurrency = (skillRoot: string) => {
  const file = readConfig(skillRoot);

  return file.state === "ok"
    ? file.config.writeConcurrency
    : DEFAULT_WRITE_CONCURRENCY;
};

/** A tier entry with the launch line that the host follows. */
export const withLaunch = <T extends LaunchEntry>(entry: T) => ({
  ...entry,
  launchAs: launchLine(entry.models, entry.effort),
});

/** Launch instruction for a configured model list and effort; the host file maps it onto the host's launch tool. */
export const launchLine = (
  models: readonly string[],
  effort: string | null
) => {
  const effortText =
    effort !== null && effort !== "" ? `effort ${effort}` : "no effort set";

  const [first, ...rest] = models;

  if (first === undefined) {
    return `launch: no model configured, ${effortText}`;
  }

  return `launch: model ${first}, ${effortText}${rest.map((m) => `, else ${m}`).join("")}`;
};

/** First-model summary form of `launchLine`, with a fallback count when more models exist. */
export const summaryLaunch = (
  models: readonly string[],
  effort: string | null
) =>
  models.length <= 1
    ? launchLine(models, effort)
    : `${launchLine(models.slice(0, 1), effort)} (+${models.length - 1} fallbacks in result)`;

/** The host's `coding` launch line at `level`; undefined when the config, host or level entry does not resolve. */
export const codingLaunchAt = (
  configRoot: string,
  host: PlatformId,
  level: unknown
) => {
  const entry = isLevel(level)
    ? resolveLevel(loadValidated(configRoot).config?.coding[host], level)
    : undefined;

  return entry && withLaunch(entry).launchAs;
};
