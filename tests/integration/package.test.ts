import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";

import { isRecord } from "../../skills/dispatch/scripts/lib/json.ts";
import { OVERLAY_ROOT } from "./scan.ts";

const manifest = (file: string) => {
  const value: unknown = JSON.parse(
    fs.readFileSync(path.join(OVERLAY_ROOT, file), "utf-8")
  );

  assert.ok(isRecord(value));

  return value;
};

// The user approves each dependency and the engine floor, so a change of either needs a new approval before it lands here.
test("the root manifest holds only what the user approved", () => {
  const root = manifest("package.json");

  assert.equal(root["dependencies"], undefined);
  assert.deepEqual(Object.keys(root["devDependencies"] ?? {}).toSorted(), [
    "@colbymchenry/codegraph",
    "@commitlint/cli",
    "@commitlint/config-conventional",
    "@interfere/landmines",
    "@types/node",
    "typescript",
    "ultracite",
    "vite-plus",
  ]);
  assert.deepEqual(root["engines"], { node: "^22.23.5 || >=24.11" });
});

// npm does not ship the root manifest beside an installed skill, so a CommonJS host repository would decide the module type.
test("the shipped scripts declare their own module type", () => {
  assert.equal(
    manifest("skills/dispatch/scripts/package.json")["type"],
    "module"
  );
});
