import assert from "node:assert/strict";
import { test } from "node:test";

import {
  fixHeader,
  isFixMessage,
} from "../../../skills/dispatch/scripts/toolkit/integrate.ts";

test("recovers a fix commit whose message Git kept with CRLF line ends", () => {
  const message = "fix(dispatch): fix\r\n\r\nDispatch-Fix: s1";

  assert.equal(isFixMessage(message, "fix", "s1"), true);
  assert.equal(isFixMessage(message, "fix", "s2"), false);
});

test("clips a plain-fix header to 100 characters and recovers it from the clipped header", () => {
  const reason = "x".repeat(150);
  const clipped = `fix(dispatch): ${"x".repeat(85)}`;

  assert.equal(fixHeader(reason), clipped);
  assert.equal(clipped.length, 100);
  assert.equal(
    isFixMessage(`${clipped}\n\nDispatch-Fix: s1`, reason, "s1"),
    true
  );
});
