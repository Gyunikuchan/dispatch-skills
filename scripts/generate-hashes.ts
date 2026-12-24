import fs from "node:fs";
import path from "node:path";

import { nodeErrorCode } from "../skills/dispatch/scripts/lib/fs-ext.ts";
import {
  checkIntegrity,
  generateSkillHashes,
  MANIFEST_NAME,
} from "../skills/dispatch/scripts/lib/integrity.ts";
import { isEntry } from "../skills/dispatch/scripts/lib/node-fs-ext.ts";

/** `$version` from the repository package.json; omitted when it is absent. */
const packageVersion = (root: string) => {
  try {
    const manifest: unknown = JSON.parse(
      fs.readFileSync(path.resolve(root, "package.json"), "utf-8")
    );

    const version =
      typeof manifest === "object" && manifest !== null && "version" in manifest
        ? manifest.version
        : null;

    return typeof version === "string" ? { $version: version } : {};
  } catch (error) {
    // A missing package.json means a bare skill root; a corrupt one must not drop `$version` silently.
    if (nodeErrorCode(error) === "ENOENT") {
      return {};
    }

    throw error;
  }
};

export const hashes = (root: string, check = false) => {
  const skill = path.resolve(root, "skills/dispatch");

  if (check) {
    const result = checkIntegrity(skill);

    if (result.status === "ok") {
      return [];
    }

    if (result.status === "drift" && "violations" in result) {
      return result.violations.map((file) => `${skill}/${file}: hash drift`);
    }

    return [result.warning];
  }

  const entries = generateSkillHashes(skill);
  const manifest = path.join(skill, MANIFEST_NAME);
  const generated = `${JSON.stringify({ ...packageVersion(root), ...entries }, null, 2)}\n`;

  // NOTE: Windows can refuse to truncate the manifest during the pre-commit hook (UNKNOWN), so skip a same-bytes rewrite.
  if (
    !fs.existsSync(manifest) ||
    fs.readFileSync(manifest, "utf-8") !== generated
  ) {
    fs.writeFileSync(manifest, generated);
  }

  return [];
};

/** The `--root <dir>` that the pre-commit hook passes for the staged tree, or `.` when absent; throws when the flag has no value. */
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

if (isEntry(import.meta.url)) {
  const args = process.argv.slice(2);
  const errors = hashes(toolingRoot(args), args.includes("--check"));

  if (errors.length) {
    process.stderr.write(`${errors.join("\n")}\n`);
    process.exitCode = 1;
  }
}
