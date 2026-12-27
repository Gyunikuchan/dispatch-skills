import assert from "node:assert/strict";
import { test } from "node:test";

import { closestName } from "../../../../skills/dispatch/scripts/toolkit/domain/closest-match.ts";

const NAMES = [
  "ledger append",
  "ledger query",
  "worktree land",
  "worktree squash",
];

test("one edit or one swap of neighbours suggests the valid name", () => {
  assert.equal(closestName("ledger apend", NAMES), "ledger append");
  assert.equal(closestName("worktree lnad", NAMES), "worktree land");
});

test("a short name allows one edit only, and a longer one two", () => {
  assert.equal(closestName("land", ["lnd", "bread"]), "lnd");
  assert.equal(closestName("ab", ["xy"]), undefined);
  assert.equal(closestName("ledger apnd", NAMES), "ledger append");
});

test("no suggestion for a name with no close match or with two equally close", () => {
  assert.equal(closestName("worktree submit", NAMES), undefined);
  assert.equal(closestName("ab", ["ac", "ba"]), undefined);
});

test("an exact name in another case is its own suggestion", () => {
  assert.equal(closestName("LEDGER APPEND", NAMES), "ledger append");
});
