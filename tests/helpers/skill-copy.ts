import fs from "node:fs";
import path from "node:path";

import type { JsonObject } from "./guards.ts";

const SHIPPED = path.resolve("skills/dispatch");

// What a render or a check reads of the shipped skill, by path. The scripts stay out, because copying them slows every run.
const SOURCES = [
  "SKILL.md",
  ...fs
    .readdirSync(path.join(SHIPPED, "references"), {
      recursive: true,
      withFileTypes: true,
    })
    .filter((entry) => entry.isFile())
    .map((entry) =>
      path.relative(SHIPPED, path.join(entry.parentPath, entry.name))
    ),
].map((file) => ({ file, body: fs.readFileSync(path.join(SHIPPED, file)) }));

/** A valid config: the smallest `reasoning` table that the toolkit accepts, and `fields`. */
export const minimalConfig = (fields: JsonObject = {}): JsonObject => ({
  reasoning: { claude: { targets: [{ low: { model: "fake" } }] } },
  ...fields,
});

/** Writes the shipped skill without its scripts to `skill`, and `config` as its `config.jsonc`; a string is written as it is, and without a config the copy has none. */
export const copySkill = (skill: string, config?: JsonObject | string) => {
  for (const { file, body } of SOURCES) {
    const target = path.join(skill, file);

    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, body);
  }

  if (config !== undefined) {
    fs.writeFileSync(
      path.join(skill, "config.jsonc"),
      typeof config === "string" ? config : JSON.stringify(config)
    );
  }

  return skill;
};
