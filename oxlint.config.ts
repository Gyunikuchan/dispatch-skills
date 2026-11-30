import { defineConfig } from "oxlint";
import antiSlop from "ultracite/oxlint/anti-slop";
import core from "ultracite/oxlint/core";

export default defineConfig({
  env: {
    ...core.env,
    node: true,
  },
  extends: [core, antiSlop],
  ignorePatterns: core.ignorePatterns,
  // NOTE: Ultracite's landmines preset still loads the pre-0.2 sub-path plugins; register the single plugin directly.
  jsPlugins: [{ name: "landmines", specifier: "@interfere/landmines" }],
  options: { typeAware: true },
  overrides: [
    {
      files: ["tests/**/*.ts"],
      rules: {
        "typescript/no-floating-promises": [
          "error",
          {
            allowForKnownSafeCalls: [
              {
                from: "package",
                name: ["test", "it", "suite", "describe"],
                package: "@types/node",
              },
            ],
          },
        ],
      },
    },
  ],
  rules: {
    // Parser layer: unknown enters at I/O boundaries; strict tsc forces narrowing before use.
    "anti-slop/no-unknown-parameters": "off",
    // Same boundary rationale: parse results legitimately start as unknown.
    "anti-slop/no-unknown-returns": "off",
    // typeof is the standard narrowing mechanism; banning it forces redesign for no safety gain.
    "anti-slop/no-runtime-typeof": "off",
    // Shape-guard vocabulary (isRecord) is this repo's core idiom, not slop.
    "anti-slop/no-shape-in-symbol-names": "off",
    // Arrow-only enforcement would rewrite every module; function declarations are the repo convention.
    "func-style": "off",
    "import/extensions": [
      "error",
      "always",
      { checkTypeImports: true, ignorePackages: true },
    ],
    // Off: colocated-tests and test-file-names (tests/ layout per AGENTS.md test layers), no-comments (AGENTS.md owns SECTION/NOTE/TODO), no-explicit-return-types (annotations pin inference).
    "landmines/no-fixed-sleep": "error",
    "landmines/no-flake-masking": "error",
    "landmines/no-test-doubles": "error",
    "landmines/no-unsignaled-poll": "error",
    "landmines/package-exports": "error",
    "landmines/strict-msw": "error",
    // AGENTS.md owns active TODO/FIXME markers; keep rejecting XXX and @todo.
    "no-warning-comments": [
      "error",
      { decoration: ["*"], terms: ["xxx", "@todo"] },
    ],
    // Spread-first pressure conflicts with typescript/no-misused-spread on string iteration; the safety rule wins.
    "prefer-spread": "off",
    // Contradicts unicorn/new-for-builtins on Array(n); explicit new wins.
    "unicorn/no-new-array": "off",
    // Same pair conflict as prefer-spread (suggests [...str], which typescript/no-misused-spread flags); the safety rule wins.
    "unicorn/prefer-spread": "off",
  },
});
