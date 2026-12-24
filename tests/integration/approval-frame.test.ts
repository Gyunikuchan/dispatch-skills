import assert from "node:assert/strict";
import { test } from "node:test";

import { sectionOf } from "../../skills/dispatch/scripts/toolkit/domain/markdown-structure.ts";
import { defined } from "../helpers/guards.ts";
import { readOverlay } from "./scan.ts";

/** The fenced skeleton of one section of the decision frame, split at its fold. */
const frameOf = (anchor: string) => {
  const section = defined(
    sectionOf(
      readOverlay("skills/dispatch/references/decision-frame.md"),
      anchor
    )
  );

  const [visible, folded] = defined(
    /```markdown\n(?<body>[\s\S]*?)```/u.exec(section)?.groups?.["body"]
  ).split("<details>");

  return { visible: defined(visible), folded: defined(folded) };
};

for (const anchor of ["spec-confirmation", "plan-or-design-approval"]) {
  test(`the ${anchor} frame shows the commit on one screen and folds the hashes`, () => {
    const { visible, folded } = frameOf(anchor);

    assert.ok(visible.split("\n").length <= 30, "one screen");

    // NOTE: gate: the user's recorded answer is the instruction to commit, so the visible part names the branch and that nothing is pushed.
    assert.match(visible, /<branch>.*\bnever pushed\b/u);

    assert.doesNotMatch(visible, /SHA-256|hash>/u);
    assert.match(folded, /hash>/u);

    // The user cannot follow a link or run `help` in a copied frame.
    assert.doesNotMatch(visible + folded, /\]\(|`help /u);
  });
}

test("the approval frame offers all increments in its visible part", () => {
  // NOTE: gate: the opt-in is part of what the user approves, so the fold never hides it.
  assert.match(
    frameOf("plan-or-design-approval").visible,
    /^Approve all increments\?(?: <[^>]+>)?$/mu
  );
});
