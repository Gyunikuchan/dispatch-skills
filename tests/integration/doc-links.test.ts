import assert from "node:assert/strict";
import { test } from "node:test";

import {
  pointerErrors,
  requiredLinks,
  stepReads,
} from "../../scripts/doc-links.ts";
import type { Read } from "../../scripts/doc-links.ts";

const GUIDE = "references/verbs/fake.md";

const absent = (file: string): never => {
  throw Object.assign(new Error(`${file} is absent`), { code: "ENOENT" });
};

const reader = (guide: string): Read => {
  const files = new Map([
    [GUIDE, guide],
    ["references/toolkit.md", "# Toolkit\n\n### Check Run\n\nRuns checks.\n"],
    ["references/rules.md", "# Rules\n\n## Fix steps\n\nFix.\n"],
  ]);

  return (file) => files.get(file) ?? absent(file);
};

const errorsOf = (guide: string) => pointerErrors(GUIDE, reader(guide));

const stepTable = (...cells: string[]) =>
  [
    "## Step reads",
    "",
    "| Step | Reads |",
    "| --- | --- |",
    ...cells.map((cell) => `| Do it | ${cell} |`),
    "",
  ].join("\n");

test("a link that leaves the root, or names an absent file or heading, is broken; placeholders and URLs are no links", () => {
  assert.deepEqual(
    errorsOf(
      "[a](../rules.md) [b](../rules.md#fix-steps) [c](https://example.com/x.md) [d](<relative href>)"
    ),
    []
  );

  assert.deepEqual(
    errorsOf(
      "[a](../absent.md) [b](../rules.md#absent) [c](#absent) [d](../../../README.md)"
    ),
    [
      `${GUIDE}: broken link references/absent.md`,
      `${GUIDE}: broken link references/rules.md#absent`,
      `${GUIDE}: broken link ${GUIDE}#absent`,
      `${GUIDE}: broken link ../README.md`,
    ]
  );
});

test("a help pointer names a toolkit heading in any case, and a placeholder names none", () => {
  assert.deepEqual(errorsOf("`help check run` and `help <action>`"), []);
  assert.deepEqual(errorsOf("`help check-run`"), [
    `${GUIDE}: no toolkit.md heading "check-run"`,
  ]);
});

test("a step read cell holds one link outside toolkit.md or one known help pointer", () => {
  const good = ["[fix](../rules.md#fix-steps)", "`help Check Run`"];

  const bad = [
    "`help <action>`",
    "`help check run` and `help check run`",
    "[fix](../rules.md) or `help check run`",
    "[check run](../toolkit.md#check-run)",
    "check run",
  ];

  assert.deepEqual(errorsOf(stepTable(...good)), []);

  assert.deepEqual(
    stepReads(GUIDE, reader(stepTable(...good))).map(({ target }) => target),
    ["references/rules.md#fix-steps", "references/toolkit.md#check-run"]
  );

  for (const cell of bad) {
    assert.deepEqual(errorsOf(stepTable(cell)), [
      `${GUIDE}: invalid step read ${cell}`,
    ]);
  }
});

const required = (text: string, conditions?: Record<string, string>) => [
  ...requiredLinks("a.md", text, conditions),
];

test("a link is required unless its step row, sentence, clause or declared phrase states a condition", () => {
  assert.deepEqual(
    required(
      "Read [one](one.md); read [two](two.md) only when needed. For a design, read [three](three.md)."
    ),
    ["one.md"]
  );

  // One unconditional mention is enough.
  assert.deepEqual(required("If absent, read [one](one.md).\n[one](one.md)"), [
    "one.md",
  ]);

  // A step row decides over the prose around the table.
  assert.deepEqual(
    required(
      `[one](one.md) and, when needed, [two](two.md).\n\n## Step reads\n\n| Step | Reads |\n| --- | --- |\n| Spec, only when absent | [one](one.md) |\n| Review | [two](two.md) |\n`
    ),
    ["two.md"]
  );

  const phrase = "The [brief](one.md) classifies approvals.";
  assert.deepEqual(required(phrase), ["one.md"]);
  assert.deepEqual(required(phrase, { "one.md": "approvals" }), []);
  assert.deepEqual(required(phrase, { "one.md": "waivers" }), ["one.md"]);
});
