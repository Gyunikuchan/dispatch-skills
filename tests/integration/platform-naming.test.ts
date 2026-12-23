import assert from "node:assert/strict";
import path from "node:path";
import { test } from "node:test";

import { SyntaxKind } from "typescript/ast";

import { lineAt, OVERLAY_ROOT, scanOverlay, tokensOf } from "./scan.ts";
import type { FileTable } from "./scan.ts";

// ADR 0023: `platform` names an agent harness; an operating system is `os` or `osEnv`.
const OS_MODULES = new Set([
  "skills/dispatch/scripts/lib/platform.ts",
  "skills/dispatch/scripts/lib/node-fs-ext.ts",
]);

/** An operating-system type or value, as the source text that follows `platform:` or `platform =`. */
const OS_VALUE =
  /^(?:OsEnv|OsInput|OsId|currentOs|osFacts|hostOsOf|NodeJS\.Platform|process\.platform|env\(["'](?:win32|darwin|linux)["'])/u;

const auditPlatformNames = (files: FileTable) =>
  files.flatMap(({ path: file, text }) => {
    const tokens = tokensOf(text);

    return tokens.flatMap((token, index) => {
      if (
        token.kind !== SyntaxKind.Identifier ||
        token.text !== "platform" ||
        (tokens[index - 1]?.text === "." &&
          tokens[index - 2]?.text === "process")
      ) {
        return [];
      }

      const after = tokens
        .slice(index + 1, index + 6)
        .map((next) => next.text)
        .join("");

      const bound = /^\??[:=](?<value>.*)$/u.exec(after)?.groups?.["value"];
      const at = `${file}:${lineAt(text, token.start)}`;

      if (OS_MODULES.has(file)) {
        return [`${at}: name an operating-system fact os or osEnv`];
      }

      return bound !== undefined && OS_VALUE.test(bound)
        ? [`${at}: platform holds an operating system; name it os or osEnv`]
        : [];
    });
  });

test("platform names an agent harness and never an operating system", () => {
  const files = ["skills/dispatch/scripts", "scripts", "tests"].flatMap((dir) =>
    scanOverlay(path.join(OVERLAY_ROOT, dir))
      .filter((entry) => entry.path.endsWith(".ts"))
      .map((entry) => ({ path: `${dir}/${entry.path}`, text: entry.text }))
  );

  assert.deepEqual(auditPlatformNames(files), []);
});

const violationLines = (file: string, text: readonly string[]) =>
  auditPlatformNames([{ path: file, text: text.join("\n") }]).map(
    (error) => /:(?<line>\d+):/u.exec(error)?.groups?.["line"]
  );

test("the platform naming audit reports each operating-system binding by line", () => {
  const bindings = [
    "const platform = currentOs();",
    "const f = (platform: OsEnv, ok: OsId) => ok;",
    "interface Bad { platform?: NodeJS.Platform; }",
    "const g = ({ platform = process.platform } = {}) => platform;",
    'const p = { platform: env("win32", {}) };',
  ];

  assert.deepEqual(
    violationLines("scripts/example.ts", bindings),
    bindings.map((_, index) => String(index + 1))
  );
  assert.deepEqual(
    violationLines("scripts/example.ts", [
      "const hostOs: NodeJS.Platform = process.platform;",
      'const row = { platform: "claude", osEnv: currentOs() };',
      "const keep = ({ platform, osEnv }: { platform: PlatformId; osEnv: OsEnv }) => [platform, osEnv];",
    ]),
    []
  );
  assert.deepEqual(
    violationLines("skills/dispatch/scripts/lib/platform.ts", [
      "export const currentOs = () => process.platform;",
      'const toOs = (platform: string) => platform === "win32";',
    ]),
    ["2", "2"]
  );
});
