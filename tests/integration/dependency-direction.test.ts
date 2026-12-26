import assert from "node:assert/strict";
import { test } from "node:test";

import { SyntaxKind } from "typescript/ast";

import { defined } from "../helpers/guards.ts";
import { extractImports, resolveRelative, scanTree, tokensOf } from "./scan.ts";
import type { FileTable } from "./scan.ts";

const SCRIPTS = "skills/dispatch/scripts/";

type Layer = "dispatch" | "policy" | "platforms" | "lib" | "toolkit" | "domain";

// Anything not listed is forbidden, which also rules out cycles.
type LayerRules = { readonly [K in Layer]: readonly Layer[] };

const ALLOWED: LayerRules = {
  dispatch: ["lib", "platforms", "policy", "toolkit", "domain"],
  policy: [],
  platforms: ["lib"],
  lib: [],
  toolkit: ["toolkit", "platforms", "lib", "policy", "domain"],
  domain: ["platforms", "lib"],
};

const PURE = new Set<Layer>(["policy"]);

// The lib modules `policy` may import; they must themselves stay pure.
const POLICY_SHARED = new Set([
  `${SCRIPTS}lib/config-types.ts`,
  `${SCRIPTS}lib/platform-registry.ts`,
  `${SCRIPTS}lib/level.ts`,
  `${SCRIPTS}lib/failure-class.ts`,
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

const hasIdentifier = (text: string, name: string) =>
  tokensOf(text).some(
    (token) => token.kind === SyntaxKind.Identifier && token.text === name
  );

const isLayer = (name: string): name is Layer => Object.hasOwn(ALLOWED, name);

const layerOf = (file: string) => {
  if (!file.startsWith(SCRIPTS)) {
    return null;
  }

  const rest = file.slice(SCRIPTS.length);

  if (rest === "dispatch.ts") {
    return "dispatch";
  }

  if (rest.startsWith("toolkit/domain/")) {
    return "domain";
  }

  const head = rest.split("/")[0] ?? "";

  return isLayer(head) && rest.includes("/") ? head : null;
};

// eslint-disable-next-line eslint/complexity -- one pass reports every rule in file order.
const checkDependencies = (files: FileTable) => {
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

    for (const specifier of extractImports(text)) {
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

      if (!specifier.startsWith(".") && !specifier.startsWith("node:")) {
        errors.push(
          `dependency rule: ${file} imports ${specifier}; the skill ships as files with no install step, so it may import only node: modules and its own files`
        );
        continue;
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
  assert.deepEqual(checkDependencies(scanTree(SCRIPTS)), []);
});

for (const { name, path, text, error } of [
  {
    name: "a layer that imports a layer it may not",
    path: "lib/example.ts",
    text: 'import { X } from "../toolkit/domain/types.ts";',
    error: /^dependency rule: .*\(lib\) imports .*\(domain\)/u,
  },
  {
    name: "a domain file that imports a toolkit type",
    path: "toolkit/domain/example.ts",
    text: 'import type { X } from "../claim-table.ts";',
    error: /^dependency rule: .*\(domain\) imports .*\(toolkit\)/u,
  },
  {
    name: "policy that imports a lib module outside the shared ones",
    path: "policy/example.ts",
    text: 'import { X } from "../lib/config.ts";',
    error: /^dependency rule: .*\(policy\) imports .*\(lib\)/u,
  },
  {
    name: "an import from outside the scripts tree",
    path: "toolkit/example.ts",
    text: 'import { X } from "../../../../tests/example.ts";',
    error: /outside the shipped layers/u,
  },
  {
    name: "an import of a package",
    path: "toolkit/example.ts",
    text: 'import { X } from "typescript/ast";',
    error: /no install step/u,
  },
  {
    name: "a script outside every layer",
    path: "unknown/example.ts",
    text: "",
    error: /outside the shipped layers/u,
  },
  {
    name: "I/O in policy",
    path: "policy/example.ts",
    text: 'import fs from "node:fs";',
    error: /^purity rule: .*node:fs/u,
  },
  {
    name: "I/O in a lib module that policy shares",
    path: "lib/level.ts",
    text: 'import fs from "node:fs";',
    error: /^purity rule: .*node:fs/u,
  },
  {
    name: "a clock read in policy",
    path: "policy/example.ts",
    text: "const t = new Date();",
    error: /^purity rule: .*uses Date/u,
  },
  {
    name: "a computed performance read in policy",
    path: "policy/example.ts",
    text: "performance['now']();",
    error: /^purity rule: .*uses performance/u,
  },
]) {
  test(`the layer check reports ${name}`, () => {
    const errors = checkDependencies([{ path: SCRIPTS + path, text }]);

    assert.equal(errors.length, 1, errors.join("\n"));
    assert.match(defined(errors[0]), error);
  });
}

test("a string or comment that names performance is no clock read", () => {
  assert.deepEqual(
    checkDependencies([
      {
        path: `${SCRIPTS}policy/example.ts`,
        text: "const family = 'performance'; // performance.now()",
      },
    ]),
    []
  );
});
