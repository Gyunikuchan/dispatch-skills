import assert from "node:assert/strict";
import { test } from "node:test";

import { nodeDeps } from "../../../skills/dispatch/scripts/toolkit/node-deps.ts";
import { pretendOs } from "../../helpers/host-os.ts";

test("the CLI deps name the platforms without a delegate sandbox on native Windows", (t) => {
  t.after(pretendOs("win32"));

  assert.deepEqual(nodeDeps().sandboxSupported, {
    claude: false,
    agy: true,
    copilot: true,
    opencode: false,
    codex: true,
  });
});
