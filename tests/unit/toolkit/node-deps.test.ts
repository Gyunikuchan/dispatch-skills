import assert from "node:assert/strict";
import { test } from "node:test";

import { nodeDeps } from "../../../skills/dispatch/scripts/toolkit/node-deps.ts";
import { defined } from "../../helpers/guards.ts";

test("the CLI deps name the platforms without a delegate sandbox on native Windows", (t) => {
  const descriptor = defined(
    Object.getOwnPropertyDescriptor(process, "platform")
  );

  Object.defineProperty(process, "platform", { ...descriptor, value: "win32" });
  t.after(() => Object.defineProperty(process, "platform", descriptor));

  assert.deepEqual(nodeDeps().sandboxSupported, {
    claude: false,
    agy: true,
    copilot: true,
    opencode: false,
    codex: true,
  });
});
