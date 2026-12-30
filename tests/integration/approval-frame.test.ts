import assert from "node:assert/strict";
import { test } from "node:test";

import { sectionOf } from "../../skills/dispatch/scripts/toolkit/domain/markdown-structure.ts";
import { defined } from "../helpers/guards.ts";
import { readOverlay } from "./scan.ts";

const FRAME = "skills/dispatch/references/decision-frame.md";

// Some hosts show HTML in chat as raw text, so no template may carry it.
const HTML_TAG = /<\/|<details|<summary/u;

const templatesOf = (text: string) =>
  [...text.matchAll(/```markdown\n(?<body>[\s\S]*?)```/gu)].map(
    (match) => match.groups?.["body"] ?? ""
  );

const frameOf = (anchor: string) => {
  const section = defined(sectionOf(readOverlay(FRAME), anchor));
  const body = defined(templatesOf(section)[0]);
  const lines = body.split("\n");

  // The decision lines come first; the first line that holds a hash starts the audit fields.
  const auditStart = lines.findIndex((line) => line.includes("hash>"));
  assert.ok(auditStart !== -1, "an audit line holds the hash");

  return {
    decision: lines.slice(0, auditStart).join("\n"),
    audit: lines.slice(auditStart).join("\n"),
  };
};

test("every message template in the decision frame is plain Markdown", () => {
  const templates = templatesOf(readOverlay(FRAME));

  assert.ok(templates.length > 0, "templates exist");

  for (const template of templates) {
    assert.doesNotMatch(template, HTML_TAG);
  }
});

for (const anchor of ["spec-confirmation", "plan-or-design-approval"]) {
  test(`the ${anchor} frame states its decision before the audit lines`, () => {
    const { decision, audit } = frameOf(anchor);

    assert.ok(decision.split("\n").length <= 30, "one screen");

    // The user's recorded answer is the instruction to commit, so it comes before the hashes and names the branch and that nothing is pushed.
    assert.match(decision, /<branch>.*\bnever pushed\b/u);

    // One line holds the hashes, so no other field repeats them.
    assert.equal(
      audit.split("\n").filter((line) => line.includes("hash>")).length,
      1,
      "one line holds the hash"
    );

    // The user cannot follow a link or run `help` in a copied frame.
    assert.doesNotMatch(`${decision}\n${audit}`, /\]\(|`help /u);
  });
}

test("the approval frame offers all increments in its decision part", () => {
  // The opt-in is part of what the user approves, so it stays before the audit lines.
  assert.match(
    frameOf("plan-or-design-approval").decision,
    /^Approve all increments\?(?: <[^>]+>)?$/mu
  );
});
