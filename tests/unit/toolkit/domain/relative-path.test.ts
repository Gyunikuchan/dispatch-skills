import assert from "node:assert/strict";
import { test } from "node:test";

import { toPosixPath } from "../../../../skills/dispatch/scripts/toolkit/domain/relative-path.ts";

test("toPosixPath turns every backslash into a forward slash and leaves other text unchanged", () => {
  assert.equal(toPosixPath("a\\b\\c.ts"), "a/b/c.ts");
  assert.equal(toPosixPath("a/b/c.ts"), "a/b/c.ts");
  assert.equal(toPosixPath("C:\\repo\\a/b\\"), "C:/repo/a/b/");
  assert.equal(toPosixPath(""), "");
});
