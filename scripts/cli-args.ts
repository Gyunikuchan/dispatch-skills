import path from "node:path";
import { pathToFileURL } from "node:url";

/** True when Node started this module as the script, not through an import. */
export const isMain = (moduleUrl: string) =>
  process.argv[1] !== undefined &&
  pathToFileURL(path.resolve(process.argv[1])).href === moduleUrl;

/** The `--root <dir>` of a maintainer check, or `.` when absent; throws when the flag has no value. */
export const toolingRoot = (args: readonly string[]) => {
  const index = args.indexOf("--root");

  if (index === -1) {
    return ".";
  }

  const value = args[index + 1];

  if (value === undefined || value === "" || value.startsWith("--")) {
    throw new Error("--root requires a directory value");
  }

  return value;
};
