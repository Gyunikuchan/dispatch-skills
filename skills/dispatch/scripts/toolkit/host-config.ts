import type { LaunchEntry, Phases } from "../lib/config-types.ts";
import { configProblems, DEFAULT_WRITE_CONCURRENCY } from "../lib/config.ts";
import type { ConfigFile } from "../lib/config.ts";
import type { Level } from "../lib/level.ts";
import { isPlatformId } from "../lib/platform-registry.ts";
import type { PlatformId } from "../lib/platform-registry.ts";
import type { Manifest } from "../lib/session.ts";
import { resolveLevel } from "../policy/roster.ts";
import { ToolError } from "./output.ts";

/** The host that a manifest names, when it is a known platform. */
export const hostOf = ({ host }: Pick<Manifest, "host">) =>
  host !== undefined && isPlatformId(host) ? host : null;

/** Refuses `config-invalid` for a file that is unreadable or invalid; no file at all passes. */
export const assertConfigUsable = (file: ConfigFile) => {
  if (file.state === "unreadable" || file.state === "invalid") {
    throw new ToolError("config-invalid", configProblems(file).join(" "));
  }
};

/** The validated config, or null when the file holds none. */
export const configOf = (file: ConfigFile) =>
  file.state === "ok" ? file.config : null;

/** The review policies that gate plan approval and code review; without a validated config every gate stays required. */
export const phasesOf = (file: ConfigFile): Phases =>
  configOf(file)?.phases ?? {};

/** The config's `write-concurrency`; an unusable config gives the default, and `doctor` reports its fault. */
export const writeConcurrency = (file: ConfigFile) =>
  configOf(file)?.writeConcurrency ?? DEFAULT_WRITE_CONCURRENCY;

/** Whether diagnostics are on; an invalid config still decides, and an unreadable one reads as off. */
export const diagnosticsOn = (file: ConfigFile) =>
  "config" in file && file.config.diagnostics;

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
  file: ConfigFile,
  host: PlatformId | null,
  level: Level
) => {
  const entry =
    host === null
      ? undefined
      : resolveLevel(configOf(file)?.coding[host], level);

  return entry && withLaunch(entry).launchAs;
};
