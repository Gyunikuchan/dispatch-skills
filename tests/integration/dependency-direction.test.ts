import assert from "node:assert/strict";
import path from "node:path";
import { describe, test } from "node:test";

import { LanguageVariant, SyntaxKind } from "typescript/unstable/ast";
import { createScanner } from "typescript/unstable/ast/scanner";

import { defined } from "../helpers/guards.ts";
import {
  extractImports,
  OVERLAY_ROOT,
  resolveRelative,
  scanOverlay,
} from "./scan.ts";
import type { FileTable } from "./scan.ts";

const SCRIPTS = "skills/dispatch/scripts/";

type Layer = "dispatch" | "policy" | "platforms" | "lib" | "toolkit";

// Design § Layers: anything not listed is forbidden (which also rules out cycles).
type LayerRules = { readonly [K in Layer]: readonly Layer[] };

export const ALLOWED: LayerRules = {
  dispatch: ["lib", "platforms", "policy", "toolkit"],
  policy: [],
  platforms: ["lib"],
  lib: [],
  toolkit: ["toolkit", "platforms", "lib", "policy"],
};

const PURE = new Set<Layer>(["policy"]);

// The lib modules `policy` may import; they must themselves stay pure.
const POLICY_SHARED = new Set([
  `${SCRIPTS}lib/platform-registry.ts`,
  `${SCRIPTS}lib/level.ts`,
  `${SCRIPTS}lib/quota-record.ts`,
]);

const isPure = (layer: Layer, file: string) =>
  PURE.has(layer) || POLICY_SHARED.has(file);

const IMPURE_MODULES = ["fs", "child_process", "os"];

const IMPURE_TOKENS: readonly [RegExp, string][] = [
  [/\bDate\b/u, "Date"],
  [/\bMath\.random\b/u, "Math.random"],
  [/\bprocess\.env\b/u, "process.env"],
  [/\bperformance\b/u, "performance"],
];

const REGEX_PREFIXES = new Set([
  "(",
  "[",
  "{",
  ",",
  ";",
  ":",
  "?",
  "=",
  "!",
  "~",
  "+",
  "-",
  "*",
  "%",
  "&",
  "|",
  "^",
  "&&",
  "||",
  "??",
  "=>",
  "return",
  "throw",
  "case",
  "delete",
  "void",
  "typeof",
  "new",
  "yield",
  "await",
  "else",
  "do",
  "instanceof",
  "in",
  "of",
]);

const hasIdentifier = (text: string, name: string) => {
  const scanner = createScanner(true, LanguageVariant.Standard, text);
  let previous = "";

  for (
    let token = scanner.scan();
    token !== SyntaxKind.EndOfFile;
    token = scanner.scan()
  ) {
    if (token === SyntaxKind.SlashToken && REGEX_PREFIXES.has(previous)) {
      token = scanner.reScanSlashToken();
    }

    if (token === SyntaxKind.Identifier && scanner.getTokenText() === name) {
      return true;
    }

    previous = scanner.getTokenText();
  }

  return false;
};

const isLayer = (name: string): name is Layer => Object.hasOwn(ALLOWED, name);

const layerOf = (file: string) => {
  if (!file.startsWith(SCRIPTS)) {
    return null;
  }

  const rest = file.slice(SCRIPTS.length);

  if (rest === "dispatch.ts") {
    return "dispatch";
  }

  const head = rest.split("/")[0] ?? "";

  return isLayer(head) && rest.includes("/") ? head : null;
};

// eslint-disable-next-line eslint/complexity -- scenario matrix test keeps all cases in one place.
export const checkDependencies = (files: FileTable) => {
  const errors: string[] = [];

  for (const { path: file, text } of files) {
    const layer = layerOf(file);

    if (!file.endsWith(".ts") || !file.startsWith(SCRIPTS)) {
      continue;
    }

    if (!layer) {
      errors.push(
        `dependency rule: ${file} is outside the shipped layers; move it to toolkit/, platforms/, lib/ or policy/`
      );
      continue;
    }

    for (const { specifier, typeOnly } of extractImports(text)) {
      if (
        isPure(layer, file) &&
        IMPURE_MODULES.some(
          (name) => specifier === name || specifier === `node:${name}`
        )
      ) {
        errors.push(
          `purity rule: ${file} (${layer}) imports ${specifier}; pure layers do no I/O, so move it to toolkit/ or lib/`
        );
      }

      const target = resolveRelative(file, specifier);

      const hasTarget =
        target !== undefined && target !== null && target !== "";

      const targetLayer = hasTarget ? layerOf(target) : null;

      if (hasTarget && !targetLayer) {
        errors.push(
          `dependency rule: ${file} imports ${specifier} outside the shipped layers; use a surviving owner`
        );
        continue;
      }

      if (
        targetLayer === "toolkit" &&
        layer !== "toolkit" &&
        layer !== "dispatch"
      ) {
        if (
          typeOnly &&
          [
            `${SCRIPTS}toolkit/types.ts`,
            `${SCRIPTS}toolkit/domain/types.ts`,
          ].includes(defined(target))
        ) {
          continue;
        }

        errors.push(
          `dependency rule: ${file} imports ${specifier}; shared layers may only type-import toolkit/types.ts or toolkit/domain/types.ts`
        );
        continue;
      }

      if (!targetLayer || targetLayer === layer) {
        continue;
      }

      if (layer === "policy" && POLICY_SHARED.has(defined(target))) {
        continue;
      }

      if (!ALLOWED[layer].includes(targetLayer)) {
        errors.push(
          `dependency rule: ${file} (${layer}) imports ${specifier} (${targetLayer}); ${layer} may import only ${ALLOWED[layer].join(", ") || "nothing"}, so invert the dependency or move the code`
        );
      }
    }

    if (isPure(layer, file)) {
      for (const [pattern, token] of IMPURE_TOKENS) {
        if (
          pattern.test(text) &&
          (token !== "performance" || hasIdentifier(text, token))
        ) {
          errors.push(
            `purity rule: ${file} (${layer}) uses ${token}; pure layers read time and randomness only from events, so pass it in`
          );
        }
      }
    }
  }

  return errors;
};

test("the overlay obeys the dependency matrix and purity rules", () => {
  const scriptsRoot = path.join(OVERLAY_ROOT, "skills/dispatch/scripts");

  const files = scanOverlay(scriptsRoot).map((entry) => ({
    ...entry,
    path: `${SCRIPTS}${entry.path}`,
  }));

  assert.deepEqual(checkDependencies(files), []);
});

// eslint-disable-next-line no-useless-concat
const IMPORT = "imp" + "ort";

// eslint-disable-next-line eslint/no-shadow -- fixture-local name intentionally mirrors the outer contract.
const file = (path: string, ...lines: string[]) => ({
  path,
  text: lines.join("\n"),
});

test("dispatch entry imports only portable services and toolkit", () => {
  for (const layer of ["lib", "platforms", "policy", "toolkit"]) {
    assert.deepEqual(
      checkDependencies([
        file(
          `${SCRIPTS}dispatch.ts`,
          `${IMPORT} { X } from "./${layer}/example.ts";`
        ),
      ]),
      []
    );
  }

  for (const layer of ["invalid", "forbidden", "other", "unknown"]) {
    assert.equal(
      checkDependencies([
        file(
          `${SCRIPTS}dispatch.ts`,
          `${IMPORT} { X } from "./${layer}/example.ts";`
        ),
      ]).length,
      1
    );
    assert.equal(
      checkDependencies([
        file(
          `${SCRIPTS}dispatch.ts`,
          `${IMPORT} type { X } from "./${layer}/types.ts";`
        ),
      ]).length,
      1
    );
  }
});

describe("toolkit import boundary", () => {
  test("shipped layers refuse relative imports outside the scripts tree", () => {
    for (const layer of ["toolkit", "lib"]) {
      for (const type of ["", "type "]) {
        const errors = checkDependencies([
          file(
            `${SCRIPTS + layer}/example.ts`,
            `${IMPORT} ${type}{ X } from "../../../../tests/example.ts";`
          ),
        ]);

        assert.equal(errors.length, 1, `${layer}: ${type || "value"}`);
        assert.match(
          defined(errors[0]),
          /outside the shipped layers; use a surviving owner/u
        );
      }

      for (const specifier of ["node:fs", "typescript/unstable/ast"]) {
        assert.deepEqual(
          checkDependencies([
            file(
              `${SCRIPTS + layer}/example.ts`,
              `${IMPORT} { X } from ${JSON.stringify(specifier)};`
            ),
          ]),
          []
        );
      }
    }

    for (const [specifier, type] of [
      ["../invalid/types.ts", "type "],
      ["../forbidden/interpreter.ts", ""],
    ]) {
      const errors = checkDependencies([
        file(
          `${SCRIPTS}toolkit/example.ts`,
          `${IMPORT} ${type}{ X } from ${JSON.stringify(specifier)};`
        ),
      ]);

      assert.equal(errors.length, 1, specifier);
      assert.match(defined(errors[0]), /toolkit/u);
    }

    for (const specifier of [
      "./domain/plan.ts",
      "../platforms/types.ts",
      "../lib/session.ts",
      "../policy/roster.ts",
    ]) {
      assert.deepEqual(
        checkDependencies([
          file(
            `${SCRIPTS}toolkit/example.ts`,
            `${IMPORT} { X } from ${JSON.stringify(specifier)};`
          ),
        ]),
        []
      );
    }

    for (const layer of ["policy", "platforms", "lib"]) {
      for (const specifier of [
        "../toolkit/types.ts",
        "../toolkit/domain/types.ts",
      ]) {
        assert.deepEqual(
          checkDependencies([
            file(
              `${SCRIPTS + layer}/example.ts`,
              `${IMPORT} type { X } from ${JSON.stringify(specifier)};`
            ),
          ]),
          []
        );
        assert.equal(
          checkDependencies([
            file(
              `${SCRIPTS + layer}/example.ts`,
              `${IMPORT} { X } from ${JSON.stringify(specifier)};`
            ),
          ]).length,
          1
        );
      }

      assert.equal(
        checkDependencies([
          file(
            `${SCRIPTS + layer}/example.ts`,
            `${IMPORT} type { X } from "../toolkit/cli.ts";`
          ),
        ]).length,
        1
      );
    }
  });
});

// A conversion to `/` written inline: `.split(<x>.sep).join("/")`, `.replaceAll(<x>.sep, "/")` or `.replaceAll("\\", "/")`, across line breaks.
const INLINE_SLASH_CONVERSION =
  /\.split\(\s*[\w.]+\.sep\s*\)\s*\.join\(\s*["']\/["']\s*\)|\.replaceAll\(\s*(?:[\w.]+\.sep|"\\\\"|'\\\\')\s*,\s*["']\/["']\s*\)/u;

test("toolkit code converts paths to forward slashes only through toPosixPath", () => {
  const scriptsRoot = path.join(OVERLAY_ROOT, "skills/dispatch/scripts");

  const offenders = scanOverlay(scriptsRoot)
    .filter(
      (entry) =>
        entry.path.startsWith("toolkit/") &&
        entry.path !== "toolkit/domain/relative-path.ts" &&
        INLINE_SLASH_CONVERSION.test(entry.text)
    )
    .map((entry) => entry.path);

  assert.deepEqual(offenders, []);
});

test("the inline slash conversion pattern matches every spelling, including a multi-line chain", () => {
  for (const text of [
    'path.relative(a, b).split(path.sep).join("/")',
    "x.split( mod.sep ).join('/')",
    'x.replaceAll(mod.sep, "/")',
    'x.replaceAll("\\\\", "/")',
    'const relative = path\n    .relative(cwd, session)\n    .split(path.sep)\n    .join("/");',
  ]) {
    assert.match(text, INLINE_SLASH_CONVERSION, text);
  }

  for (const text of [
    "toPosixPath(path.relative(a, b))",
    "x.split(path.sep).map(String)",
    'x.replaceAll("\\\\", "-")',
    'x.split("/").join("/")',
  ]) {
    assert.doesNotMatch(text, INLINE_SLASH_CONVERSION, text);
  }
});

test("policy may import only the pure shared lib modules, and those stay pure", () => {
  for (const specifier of ["../lib/platform-registry.ts", "../lib/level.ts"]) {
    assert.deepEqual(
      checkDependencies([
        file(
          `${SCRIPTS}policy/roster.ts`,
          `${IMPORT} { X } from ${JSON.stringify(specifier)};`
        ),
      ]),
      [],
      specifier
    );
  }

  for (const specifier of ["../lib/config.ts", "../lib/platform.ts"]) {
    const errors = checkDependencies([
      file(
        `${SCRIPTS}policy/roster.ts`,
        `${IMPORT} { X } from ${JSON.stringify(specifier)};`
      ),
    ]);

    assert.equal(errors.length, 1, specifier);
    assert.match(defined(errors[0]), /\(policy\) imports .*\(lib\)/u);
  }

  for (const shared of POLICY_SHARED) {
    const sharedErrors = checkDependencies([
      file(shared, `${IMPORT} fs from "node:fs";`, "const t = new Date();"),
    ]);

    assert.equal(sharedErrors.length, 2, shared);
    assert.match(defined(sharedErrors[0]), /^purity rule: .*node:fs/u);
    assert.match(defined(sharedErrors[1]), /^purity rule: .*uses Date/u);
  }

  assert.deepEqual(
    checkDependencies([
      file(`${SCRIPTS}lib/config.ts`, `${IMPORT} fs from "node:fs";`),
    ]),
    []
  );
});

test("purity checks reject direct, computed, and captured performance identifiers", () => {
  assert.deepEqual(
    checkDependencies([
      file(
        `${SCRIPTS}policy/example.ts`,
        `const family = 'performance';`,
        // eslint-disable-next-line no-useless-concat
        "// " + "performance" + ".now() is an example only",
        `/* performance['now']() is example text */`
      ),
    ]),
    []
  );

  const errors = checkDependencies([
    // eslint-disable-next-line no-useless-concat
    file(`${SCRIPTS}policy/direct.ts`, "performance" + ".now();"),
    file(`${SCRIPTS}policy/computed.ts`, "performance['now']();"),
    file(`${SCRIPTS}policy/captured.ts`, "const clock = performance;"),
  ]);

  assert.equal(errors.length, 3);
  assert.ok(errors.every((error) => error.includes("uses performance")));
});

test("dependency and purity violations identify the broken layer rule and corrective action", () => {
  const errors = checkDependencies([
    file(
      `${SCRIPTS}policy/example.ts`,
      `${IMPORT} fs from 'node:fs';`,
      `${IMPORT} { run } from '../platforms/runner.ts';`,
      "const t = new Date();"
    ),
    file(`${SCRIPTS}unknown/example.ts`, ""),
    file(
      `${SCRIPTS}lib/config.ts`,
      `${IMPORT} type { X } from '../invalid/types.ts';`
    ),
  ]);

  assert.equal(errors.length, 5);
  assert.match(
    errors[0] ?? "",
    /^purity rule: .*policy\/example\.ts .*node:fs.*move it to toolkit\/ or lib\//u
  );
  assert.match(
    errors[1] ?? "",
    /^dependency rule: .*\(policy\) imports .*platforms.*may import only nothing/u
  );
  assert.match(errors[2] ?? "", /^purity rule: .*uses Date/u);
  assert.match(errors[3] ?? "", /outside the shipped layers; move it/u);
  assert.match(
    errors[4] ?? "",
    /outside the shipped layers; use a surviving owner/u
  );
});
