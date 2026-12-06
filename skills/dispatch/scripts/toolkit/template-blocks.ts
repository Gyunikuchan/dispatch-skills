import { loadConfig, validateConfig } from "../lib/config.ts";
import { normalizePlatform, resolveUtility } from "../policy/roster.ts";
import { isUtilityTable } from "./narrow.ts";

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

/** Explorer, test-cleanup and writer utility entry; undefined when the host or config does not resolve. */
export const resolveHostUtility = (
  skillRoot: string,
  host: string | undefined
) => {
  try {
    if (host === undefined || host === "") {
      // oxlint-disable-next-line unicorn/no-useless-undefined -- explicit undefined keeps consistent-return satisfied across the unresolved and entry branches.
      return undefined;
    }

    const { config } = loadConfig(skillRoot);

    if (validateConfig(config).length) {
      // oxlint-disable-next-line unicorn/no-useless-undefined -- explicit undefined keeps consistent-return satisfied across the unresolved and entry branches.
      return undefined;
    }

    const section = config["utility"];
    const utility = resolveUtility(isUtilityTable(section) ? section : {});

    return utility[normalizePlatform(host)];
  } catch {
    // oxlint-disable-next-line unicorn/no-useless-undefined -- explicit undefined keeps consistent-return satisfied across the resolved and failed branches.
    return undefined;
  }
};
