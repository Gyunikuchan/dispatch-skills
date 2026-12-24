// Preloading this hides the maintainer's config files of the repository skill from the process: a test worker (hermetic-config.ts), or a toolkit process that a test spawns from the repository.
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import path from "node:path";

import { CONFIG_CANDIDATES } from "../../skills/dispatch/scripts/lib/config.ts";

const hidden = new Set(
  CONFIG_CANDIDATES.map((name) =>
    path.resolve(import.meta.dirname, "../../skills/dispatch", name)
  )
);

// NOTE: the default export is the shared module object; syncing updates `import { readFileSync }` bindings too.
const read = fs.readFileSync;

Object.assign(fs, {
  readFileSync: (...args: Parameters<typeof read>) => {
    const [file] = args;

    if (typeof file === "string" && hidden.has(path.resolve(file))) {
      throw Object.assign(
        new Error(`ENOENT: hidden from tests, open '${file}'`),
        { code: "ENOENT", syscall: "open", path: file }
      );
    }

    return read(...args);
  },
});

syncBuiltinESMExports();
