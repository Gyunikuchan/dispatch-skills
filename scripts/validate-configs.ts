import fs from "node:fs";
import path from "node:path";

import {
  configProblems,
  readConfig,
} from "../skills/dispatch/scripts/lib/config.ts";
import { isEntry } from "../skills/dispatch/scripts/lib/node-fs-ext.ts";

export const validateConfigs = (root: string) => {
  const skill = path.resolve(root, "skills/dispatch");
  const file = path.join(skill, "config.sample.jsonc");

  const sample = readConfig(skill, () => fs.readFileSync(file, "utf-8"));

  return configProblems(sample).map((problem) => `${file}: ${problem}`);
};

if (isEntry(import.meta.url)) {
  const errors = validateConfigs(".");

  if (errors.length) {
    process.stderr.write(`${errors.join("\n")}\n`);
    process.exitCode = 1;
  }
}
