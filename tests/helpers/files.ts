import fs from "node:fs";
import path from "node:path";

/** Writes a file under a directory that may not exist yet. */
export const writeFile = (file: string, content: string) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
};

/** Writes `files`, a table of relative path and content, under `dir`. */
export const writeFiles = (
  dir: string,
  files: Readonly<Record<string, string>>
) => {
  for (const [name, content] of Object.entries(files)) {
    writeFile(path.join(dir, name), content);
  }
};

/** Writes `value` as one JSON line. */
export const writeJson = (file: string, value: unknown) => {
  writeFile(file, `${JSON.stringify(value)}\n`);
};
