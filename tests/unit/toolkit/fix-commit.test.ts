import assert from "node:assert/strict";
import { test } from "node:test";

import {
  formatFixCommit,
  isFixFor,
  parseFixCommit,
} from "../../../skills/dispatch/scripts/toolkit/fix-commit.ts";

const isFix = (message: string, session: string, why: string) =>
  isFixFor(parseFixCommit(message), session, why);

test("recovers a fix commit whose message Git kept with CRLF line ends", () => {
  const message = "fix(dispatch): fix\r\n\r\nDispatch-Fix: s1";

  assert.equal(isFix(message, "s1", "fix"), true);
  assert.equal(isFix(message, "s2", "fix"), false);
});

test("clips a plain-fix header to 100 characters and recovers it from the clipped header", () => {
  const why = "x".repeat(150);
  const clipped = `fix(dispatch): ${"x".repeat(85)}`;
  const [header, trailer] = formatFixCommit({ session: "s1", why });

  assert.equal(header, clipped);
  assert.equal(clipped.length, 100);
  assert.equal(isFix(`${header}\n\n${trailer}`, "s1", why), true);
});

test("reads the data of its own messages back, a damaged cleanup trailer as no counts, and no other message", () => {
  const cleanup = { deleted: 2, merged: 1 };

  const message = formatFixCommit({
    session: "s1",
    why: "drop stale tests",
    cleanup,
  }).join("\n\n");

  assert.deepEqual(parseFixCommit(message), {
    session: "s1",
    reason: "drop stale tests",
    cleanup: '{"deleted":2,"merged":1}',
  });
  assert.equal(parseFixCommit(`${message}!`)?.cleanup, "");
  assert.equal(parseFixCommit("fix(dispatch): by hand"), undefined);
  assert.equal(parseFixCommit("chore: other\n\nDispatch-Fix: s1"), undefined);
});
