import assert from "node:assert/strict";
import { test } from "node:test";

import {
  headingSlug,
  helpSection,
  sectionOf,
} from "../../../../skills/dispatch/scripts/toolkit/domain/markdown-structure.ts";

test("headingSlug matches GitHub anchors: punctuation dropped, each space a hyphen", () => {
  assert.equal(headingSlug("Spend & Turns by Role"), "spend--turns-by-role");
  assert.equal(headingSlug("`help` <heading>"), "help-heading");
  assert.equal(headingSlug("Step 2: Plan"), "step-2-plan");
  assert.equal(headingSlug("ledger append"), "ledger-append");
});

test("sectionOf stops at a same-level heading and skips headings inside fences", () => {
  const text = [
    "## One",
    "body",
    "````md",
    "## Fake",
    "```",
    "## Still fake",
    "````",
    "### Nested",
    "## Two",
    "tail",
  ].join("\r\n");

  assert.equal(
    sectionOf(text, "one"),
    [
      "## One",
      "body",
      "````md",
      "## Fake",
      "```",
      "## Still fake",
      "````",
      "### Nested",
    ].join("\n")
  );
  assert.equal(sectionOf(text, "fake"), null);
  assert.equal(sectionOf(text, "nested", 2), null);
  assert.equal(sectionOf(text, "two"), "## Two\ntail");
});

test("helpSection matches a ## or ### heading case-insensitively and keeps nested ### under ##", () => {
  const lines = [
    "# Top",
    "## Group",
    "a",
    "### Item",
    "b",
    "### Next",
    "## Other",
  ];

  assert.deepEqual(helpSection(lines, "GROUP"), {
    heading: "Group",
    text: "## Group\na\n### Item\nb\n### Next",
  });
  assert.deepEqual(helpSection(lines, "item"), {
    heading: "Item",
    text: "### Item\nb",
  });
  assert.equal(helpSection(lines, "top"), null);
  assert.equal(helpSection(lines, ""), null);
});
