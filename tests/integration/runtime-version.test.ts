import assert from "node:assert/strict";
import path from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";

import { OVERLAY_ROOT, scanOverlay } from "./scan.ts";
import type { FileTable } from "./scan.ts";

// The root manifest is not shipped, so the script tree declares its own type; other subtrees must not introduce package boundaries.
export const checkRuntimeVersion = (files: FileTable) => {
  const errors: string[] = [];

  for (const { path: file } of files) {
    if (file.endsWith(".mjs")) {
      errors.push(
        `runtime rule: ${file} is .mjs; shipped code is TypeScript run by type stripping, so rename it to .ts`
      );
    }

    // The sample manifest belongs to a disposable external repository. The scripts manifest declares the shipped module type.
    if (
      file !== "package.json" &&
      file !== "docs/evaluations/samples/textstats/package.json" &&
      file !== "skills/dispatch/scripts/package.json" &&
      file.split("/").pop() === "package.json"
    ) {
      errors.push(
        `runtime rule: ${file} is a nested package.json; the root manifest is not shipped, so only skills/dispatch/scripts/package.json may declare the module type`
      );
    }
  }

  return errors;
};

test("shipped code has no .mjs or nested package.json and violations identify the runtime rule", () => {
  assert.deepEqual(checkRuntimeVersion(scanOverlay(undefined, false)), []);

  const errors = checkRuntimeVersion([
    { path: "skills/dispatch/scripts/guard.mjs", text: "" },
    { path: "skills/dispatch/package.json", text: "{}" },
  ]);

  assert.deepEqual(errors, [
    "runtime rule: skills/dispatch/scripts/guard.mjs is .mjs; shipped code is TypeScript run by type stripping, so rename it to .ts",
    "runtime rule: skills/dispatch/package.json is a nested package.json; the root manifest is not shipped, so only skills/dispatch/scripts/package.json may declare the module type",
  ]);
  assert.deepEqual(
    checkRuntimeVersion([
      {
        path: "skills/dispatch/scripts/package.json",
        text: '{"type":"module"}',
      },
    ]),
    []
  );
  assert.equal(
    checkRuntimeVersion([
      { path: "skills/dispatch/scripts/lib/package.json", text: "{}" },
    ]).length,
    1
  );
  assert.deepEqual(
    checkRuntimeVersion([
      { path: "docs/evaluations/samples/textstats/package.json", text: "{}" },
    ]),
    []
  );
  assert.equal(
    checkRuntimeVersion([
      {
        path: "docs/evaluations/samples/textstats/src/package.json",
        text: "{}",
      },
    ]).length,
    1
  );
});

// The type check passes syntax and `.js` specifiers that type stripping on the Node 22 floor rejects; CI runs this load on Node 22.
export const checkModulesLoad = async (
  files: readonly string[],
  load: (file: string) => Promise<unknown>
) => {
  const results = await Promise.allSettled(
    files.map(async (file) => await load(file))
  );

  return results.flatMap((result, index) =>
    result.status === "rejected"
      ? [
          `runtime rule: ${files[index]} fails to load on Node ${process.version} (${result.reason instanceof Error ? result.reason.message.split("\n")[0] : String(result.reason)}); shipped code must run by type stripping on the engines floor`,
        ]
      : []
  );
};

test("every shipped module loads by type stripping and a load failure identifies the module and the runtime rule", async () => {
  const shipped = scanOverlay(undefined, false)
    .map(({ path: file }) => file)
    .filter((file) => file.startsWith("skills/") && file.endsWith(".ts"));

  assert.ok(shipped.includes("skills/dispatch/scripts/dispatch.ts"));
  assert.deepEqual(
    await checkModulesLoad(shipped, async (file) => {
      await import(pathToFileURL(path.join(OVERLAY_ROOT, file)).href);
    }),
    []
  );

  const errors = await checkModulesLoad(
    ["skills/dispatch/scripts/a.ts", "skills/dispatch/scripts/b.ts"],
    async (file) => {
      if (file.endsWith("b.ts")) {
        await Promise.reject(
          new SyntaxError("Unexpected identifier 'r'\n    at stack")
        );
      }
    }
  );

  assert.deepEqual(errors, [
    `runtime rule: skills/dispatch/scripts/b.ts fails to load on Node ${process.version} (Unexpected identifier 'r'); shipped code must run by type stripping on the engines floor`,
  ]);
});
