import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";

import { defined } from "../helpers/guards.ts";
import { OVERLAY_ROOT } from "./scan.ts";

const section = (text: string, heading: string) =>
  text.split(`### ${heading}\n`)[1]?.split(/\n#{1,3} /u)[0] ?? "";

const frame = () =>
  section(
    fs.readFileSync(
      path.join(OVERLAY_ROOT, "skills/dispatch/references/decision-frame.md"),
      "utf-8"
    ),
    "Plan or design approval"
  );

test("plan or design approval frame fits one screen with machine fields collapsed", () => {
  const source = frame();
  assert.notEqual(source, "", "approval frame exists");
  const [, skeleton] = source.split("```markdown\n");
  assert.ok(
    skeleton !== undefined && skeleton !== null && skeleton !== "",
    "approval skeleton exists"
  );

  const filled = defined(skeleton.split("```")[0])
    .replace(
      "<path>",
      ".scratch/dispatch/session-20261117-abc123/.state/artifacts/design.md"
    )
    .replace("<level>", "medium")
    .replace(
      "<reason>",
      "because the prose edits are bounded\n  and the cross-file links need review\n  without runtime or data changes"
    )
    .replace(
      "<risk and alternatives>",
      "medium: the layout changes; defer T2 or split the frame edit"
    )
    .replace("<bounded unit>", "T2")
    .replace("<why>", "it covers linked artifacts and approval")
    .replace(
      "<strategy>",
      "link governing artifacts and collapse machine detail"
    )
    .replace("<scope>", "the assigned walkthrough and approval-frame paths")
    .replace("<branch>", "feature/approval-delivery")
    .replace("<hash>", `sha256:${"a".repeat(64)}`)
    .replace("<hash>", `sha256:${"b".repeat(64)}`)
    .replace("<hash>", `sha256:${"c".repeat(64)}`)
    .replace("<tasks/increments>", "I01, I02, I03, I04, I05, I06, I07")
    .replace("<commands>", "npm test; npm run typecheck")
    .replace("<tuple>", "spec, plan and design hashes with the user quote");

  assert.doesNotMatch(
    filled.replaceAll(/<\/?(?:details|summary)[^>]*>/gu, ""),
    /<[^>]+>/u,
    "all placeholders are filled"
  );

  const plan = filled
    .replace("/design.md", "/plan.md")
    .replace(/^Approve all increments\?\n/mu, "");

  assert.ok(plan.slice(0, plan.indexOf("<details>")).split("\n").length <= 30);
  assert.match(plan, /artifacts\/plan\.md/u);
  assert.doesNotMatch(
    plan.slice(0, plan.indexOf("<details>")),
    /approve all increments/iu
  );
  const detailsAt = filled.indexOf("<details>");
  assert.notEqual(detailsAt, -1, "machine fields use details");
  const visible = filled.slice(0, detailsAt);
  assert.match(visible, /^Approve all increments\?$/mu);
  assert.ok(
    visible.split("\n").length <= 30,
    "visible approval frame fits one screen"
  );

  // The filled values must land in the visible part; label wording is free.
  for (const value of [
    ".scratch/dispatch/session-20261117-abc123/.state/artifacts/design.md",
    "because the prose edits are bounded",
    "cross-file links need review",
    "without runtime or data changes",
    "medium: the layout changes; defer T2 or split the frame edit",
    "it covers linked artifacts and approval",
    "link governing artifacts and collapse machine detail",
    "the assigned walkthrough and approval-frame paths",
  ]) {
    assert.ok(visible.includes(value), value);
  }

  // NOTE: gate: the user's recorded approval is the instruction to commit, so the visible frame states the branch, one local commit and no push.
  assert.match(
    visible,
    /^Delivery: one local commit \(one per increment for a design\) on feature\/approval-delivery, never pushed$/mu
  );

  // eslint-disable-next-line unicorn/prefer-set-has -- values below are substrings of filled lines, not set members; new Set(string) would test single characters.
  const machine = filled.slice(detailsAt);

  for (const value of [
    `sha256:${"a".repeat(64)}`,
    `sha256:${"b".repeat(64)}`,
    `sha256:${"c".repeat(64)}`,
    "I01, I02, I03, I04, I05, I06, I07",
    "npm test; npm run typecheck",
  ]) {
    assert.ok(machine.includes(value), value);
  }
});

test("plan or design approval section stays within its byte limit", () => {
  const source = frame();

  // The limit equals the section size in UTF-8 bytes without a trailing newline; the visible Delivery line adds 86 bytes.
  const sectionText = `### Plan or design approval\n${source}`.replace(
    /\n+$/u,
    ""
  );

  assert.ok(
    Buffer.byteLength(sectionText, "utf-8") <= 546,
    `approval section is ${Buffer.byteLength(sectionText, "utf-8")} bytes; limit is 546`
  );
});

test("approval template holds no link or help pointer and the line rules omit Delivery and the offer for a standalone plan", () => {
  const decisionFrame = fs.readFileSync(
    path.join(OVERLAY_ROOT, "skills/dispatch/references/decision-frame.md"),
    "utf-8"
  );

  const [, fenced] = frame().split("```markdown\n");

  // The user cannot follow a link or run `help` in a copied frame.
  assert.doesNotMatch(
    defined(fenced).split("```")[0] ?? "",
    /\]\(|`help |help approval/u
  );

  const rules = defined(
    defined(decisionFrame.split("## Templates by trigger\n")[1]).split(
      "\n### "
    )[0]
  );

  // NOTE: gate: the frame shows Delivery only when the run delivers a commit, and offers all increments only for a design.
  const [deliveryRule = "", offerRule = ""] = rules.split(". ");

  for (const token of [
    "`Delivery`",
    "design",
    "`implement`",
    "standalone `plan`",
  ]) {
    assert.ok(deliveryRule.includes(token), token);
  }

  for (const token of ["`Approve all increments?`", "design only", "plan"]) {
    assert.ok(offerRule.includes(token), token);
  }
});
