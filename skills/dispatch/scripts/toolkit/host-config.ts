import type { LaunchEntry, Phases } from "../lib/config-types.ts";
import { configProblems, DEFAULT_WRITE_CONCURRENCY } from "../lib/config.ts";
import type { ConfigFile } from "../lib/config.ts";
import type { Level } from "../lib/level.ts";
import { isPlatformId } from "../lib/platform-registry.ts";
import type { PlatformId } from "../lib/platform-registry.ts";
import type { Manifest } from "../lib/session.ts";
import { ToolError } from "../lib/tool-error.ts";
import { resolveLevel } from "../policy/roster.ts";

export const hostOf = ({ host }: Pick<Manifest, "host">) =>
  host !== undefined && isPlatformId(host) ? host : null;

export const assertConfigUsable = (file: ConfigFile) => {
  if (file.state === "unreadable" || file.state === "invalid") {
    throw new ToolError("config-invalid", configProblems(file).join(" "));
  }
};

export const configOf = (file: ConfigFile) =>
  file.state === "ok" ? file.config : null;

/** Without a validated config every gate stays required. */
export const phasesOf = (file: ConfigFile): Phases =>
  configOf(file)?.phases ?? {};

/** `doctor` reports the fault of an unusable config. */
export const writeConcurrency = (file: ConfigFile) =>
  configOf(file)?.writeConcurrency ?? DEFAULT_WRITE_CONCURRENCY;

/** An invalid config still decides, and an unreadable one reads as off. */
export const diagnosticsOn = (file: ConfigFile) =>
  "config" in file && file.config.diagnostics;

export const withLaunch = <T extends LaunchEntry>(entry: T) => ({
  ...entry,
  launchAs: launchLine(entry.models, entry.effort),
});

/** The host file maps this onto the host's launch tool. */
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

export const summaryLaunch = (
  models: readonly string[],
  effort: string | null
) =>
  models.length <= 1
    ? launchLine(models, effort)
    : `${launchLine(models.slice(0, 1), effort)} (+${models.length - 1} fallbacks in result)`;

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
