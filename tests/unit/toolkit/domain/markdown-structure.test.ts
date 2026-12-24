import assert from "node:assert/strict";
import { test } from "node:test";

import {
  headingSlug,
  helpHeadings,
  helpSection,
  isDetailOpen,
  isDetailWrapper,
  sectionOf,
  structuralLines,
  subsectionsNamed,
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
  assert.equal(sectionOf(text, "two"), "## Two\ntail");
});

test("helpSection matches a ## or ### heading case-insensitively and keeps nested ### under ##", () => {
  const text = [
    "# Top",
    "## Group",
    "a",
    "### Item",
    "b",
    "### Next",
    "## Other",
  ].join("\n");

  assert.deepEqual(helpSection(text, "GROUP"), {
    heading: "Group",
    text: "## Group\na\n### Item\nb\n### Next",
  });
  assert.deepEqual(helpSection(text, "item"), {
    heading: "Item",
    text: "### Item\nb",
  });
  assert.equal(helpSection(text, "top"), null);
  assert.equal(helpSection(text, ""), null);
});

test("helpHeadings lists only headings that helpSection finds, so a fenced one is absent", () => {
  assert.deepEqual(
    helpHeadings("# Top\n## Group\n```md\n## Fake\n```\n### Item\n"),
    ["Group", "Item"]
  );
});

test("isDetailWrapper accepts only whole-line detail tags and isDetailOpen only openers", () => {
  for (const text of [
    "<details>",
    " <details open> ",
    "</details>",
    "<summary>Round 1 details (2)</summary>",
  ]) {
    assert.equal(isDetailWrapper(text), true, text);
  }

  for (const text of [
    "<details open>x",
    "<details closed>",
    "text </details>",
    "<summary>a</summary> tail",
  ]) {
    assert.equal(isDetailWrapper(text), false, text);
  }

  assert.equal(isDetailOpen("<details>"), true);
  assert.equal(isDetailOpen("  <details open>"), true);
  assert.equal(isDetailOpen("</details>"), false);
  assert.equal(isDetailOpen("<summary>x</summary>"), false);
});

test("a fence that opens on a list marker closes at its own closer and hides its headings", () => {
  const source = [
    "- ```sh",
    "  ## In code",
    "  ```",
    "",
    "1. > ```md",
    "   > ## Quoted",
    "",
    "## After",
  ].join("\n");

  const lines = structuralLines(source);

  assert.deepEqual(
    lines.flatMap(({ line, text }) => (/^\s*##/u.test(text) ? [line] : [])),
    [8]
  );
  assert.deepEqual(
    lines.flatMap(({ fenced, line }) => (fenced ? [line] : [])),
    [2, 3]
  );
  // The marker line stays a bullet, so a lint of bullets still reports it.
  assert.equal(lines[0]?.text, "- ```sh");
});

/** The lines that a reader of prose sees: outside each fence and comment. */
const texts = (source: readonly string[]) =>
  structuralLines(source.join("\n")).flatMap(({ fenced, text }) =>
    fenced || text === "" ? [] : [text]
  );

test("only a bare fence line closes a fence, and a fence inside a comment opens none", () => {
  assert.deepEqual(
    texts(["```", "```markdown", "## Success Criteria", "```", "## Real"]),
    ["## Real"]
  );
  assert.deepEqual(texts(["<!--", "```", "-->", "## Real"]), ["## Real"]);
});

test("a list fence with under-indented code runs to its closer at every list depth", () => {
  for (const indent of ["  ", "    "]) {
    const lines = structuralLines(
      [
        indent.length === 2 ? "- item" : "10. item",
        `${indent}\`\`\`sh`,
        "## not a heading",
        `${indent}\`\`\``,
        "## After",
      ].join("\n")
    );

    assert.deepEqual(
      lines.map(({ text }) => text).filter(Boolean),
      [indent.length === 2 ? "- item" : "10. item", "## After"],
      indent
    );
  }
});

test("subsectionsNamed stops at a sibling ###, a ##, or </details> and ignores other parents", () => {
  const source = [
    "## Other",
    "### Constraints",
    "outside",
    "## Agent Details",
    "<details>",
    "### Constraints",
    "- one",
    "#### Deeper",
    "### Checks & Seams",
    "- two",
    "### Constraints",
    "- three",
    "</details>",
    "### Constraints",
    "- after fold",
    "## Next",
  ];

  const sections = subsectionsNamed(
    structuralLines(source.join("\n")),
    "## Agent Details",
    "### Constraints"
  );

  assert.deepEqual(
    sections.map(({ heading, body }) => [
      heading.line,
      ...body.map(({ text }) => text),
    ]),
    [
      [6, "- one", "#### Deeper"],
      [11, "- three"],
      [14, "- after fold"],
    ]
  );
  assert.deepEqual(
    subsectionsNamed(
      structuralLines(source.join("\n")),
      "## Agent Details",
      "### Missing"
    ),
    []
  );
});
