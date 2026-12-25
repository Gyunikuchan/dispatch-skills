import assert from "node:assert/strict";
import { test } from "node:test";

import { SyntaxKind } from "typescript/ast";

import { isE2eFile } from "../../scripts/test-tiers.ts";
import { isTestSource, scanTree, tokensOf } from "./scan.ts";
import type { FileTable } from "./scan.ts";

/** Each banned clock API as the text of its tokens, so a string or a comment may name it. */
const CLOCK_APIS = [
  ["setTimeout"],
  ["setInterval"],
  ["sleep", "("],
  ["Date", ".", "now"],
  ["performance", ".", "now"],
];

const checkTiming = (files: FileTable) =>
  files
    .filter(({ path }) => isTestSource(path) && !isE2eFile(path))
    .flatMap(({ path, text }) => {
      const tokens = tokensOf(text);

      return CLOCK_APIS.flatMap((api) =>
        tokens.some(
          ({ kind }, at) =>
            kind === SyntaxKind.Identifier &&
            api.every((part, offset) => tokens[at + offset]?.text === part)
        )
          ? [
              `timing rule: ${path} uses ${api.join("")}; non-e2e tests never sleep or time, so inject Ports.clock`,
            ]
          : []
      );
    });

test("non-e2e tests contain no sleeps or timing and violations fail with the rule and the fix", () => {
  assert.deepEqual(checkTiming(scanTree("tests")), []);

  const path = "tests/unit/core/a.test.ts";

  for (const [text, api] of [
    ["await new Promise((r) => setTimeout(r, 10));", "setTimeout"],
    ["const t = Date.now();", "Date.now"],
    ["await sleep(5);", "sleep("],
  ] as const) {
    assert.deepEqual(
      checkTiming([
        { path, text },
        { path: "tests/e2e/b.test.ts", text },
      ]),
      [
        `timing rule: ${path} uses ${api}; non-e2e tests never sleep or time, so inject Ports.clock`,
      ]
    );
  }

  assert.deepEqual(
    checkTiming([{ path, text: '// Date.now()\nconst name = "setTimeout";' }]),
    []
  );
});
