// Preloaded by `npm test` (`--import`): test workers outside tests/e2e/ read the repository skill as a fresh clone does.
// A maintainer's git-ignored config would otherwise change routing and enable diagnostics, which hashes the whole skill on every CLI call.

import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import path from "node:path";

import { isE2eFile } from "../../scripts/test-tiers.ts";

export const HIDDEN_CONFIGS = ["config.local.jsonc", "config.jsonc"].map(
  (name) => path.resolve("skills/dispatch", name)
);

if (
  process.env["NODE_TEST_CONTEXT"] !== undefined &&
  process.env["NODE_TEST_CONTEXT"] !== "" &&
  !process.argv.some(isE2eFile)
) {
  // NOTE: the default export is the shared module object; syncing updates `import { readFileSync }` bindings too.
  const read = fs.readFileSync;
  const hidden = new Set(HIDDEN_CONFIGS);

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
}
