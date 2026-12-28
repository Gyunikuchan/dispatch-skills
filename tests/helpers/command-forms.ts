import { PLATFORMS } from "../../skills/dispatch/scripts/lib/platform-registry.ts";
import { readArguments } from "../../skills/dispatch/scripts/toolkit/contracts.ts";
import {
  OPTIONS,
  USAGE,
} from "../../skills/dispatch/scripts/toolkit/domain/tool-actions.ts";
import type { ActionName } from "../../skills/dispatch/scripts/toolkit/domain/tool-actions.ts";

const COMMAND_PARTS = new RegExp(
  `${Object.keys(USAGE).join("|")}|--[a-z][a-z-]*`,
  "gu"
);

const ACCEPTED = new Set(
  OPTIONS.map(({ action, flag }) => `${action} --${flag}`)
);

/** The options in `text` that the action named before them does not accept; one with no action before it is a fault too. */
export const flagFaults = (text: string) => {
  const faults: string[] = [];
  let action = "";

  for (const [part] of text.matchAll(COMMAND_PARTS)) {
    if (!part.startsWith("--")) {
      action = part;
    } else if (!ACCEPTED.has(`${action} ${part}`)) {
      faults.push(`"${action}" does not accept ${part}`);
    }
  }

  return faults;
};

/** A valid value for each placeholder that the reader checks the form of; any other takes `value`. */
const PLACEHOLDERS = new Map([
  ["<platform>", String(PLATFORMS[0])],
  ["<id>", "I01"],
  ["<n>", "1"],
]);

/** The arguments of a shown form, placeholders filled and usage brackets dropped. */
export const argumentsOf = (text: string) =>
  Array.from(
    text
      .replaceAll(/<[^<>]*>/gu, (name) => PLACEHOLDERS.get(name) ?? "value")
      .replaceAll(/[[\]]/gu, "")
      .matchAll(/"(?<double>[^"]*)"|'(?<single>[^']*)'|(?<bare>\S+)/gu),
    ({ groups }) =>
      groups?.["double"] ?? groups?.["single"] ?? groups?.["bare"] ?? ""
  );

/** The faults that the toolkit's argument reader finds in one shown call. `--session` is supplied when the form omits it, because guides give it once for all calls. */
export const callFaults = (action: ActionName, argv: readonly string[]) => {
  const supplied =
    OPTIONS.some(
      (option) => option.action === action && option.flag === "session"
    ) && !argv.some((arg) => arg.split("=", 1)[0] === "--session");

  return readArguments(action, [
    ...argv,
    ...(supplied ? ["--session", "value"] : []),
  ]).faults;
};
