import assert from "node:assert/strict";
import { test } from "node:test";

import { hostSessionId } from "../../../skills/dispatch/scripts/lib/session-id.ts";

const envOf = (values: Record<string, string>) => (name: string) =>
  values[name];

test("the host session id comes from that host's own variables, and an unsafe or absent id gives none", () => {
  const nested = envOf({
    CODEX_THREAD_ID: "codex-1",
    CLAUDE_CODE_SESSION_ID: "claude-1",
  });

  assert.equal(hostSessionId("claude", nested), "claude-1");
  assert.equal(hostSessionId("codex", nested), "codex-1");
  assert.equal(hostSessionId("opencode", nested), undefined);
  assert.equal(
    hostSessionId("claude", envOf({ CLAUDE_CODE_SESSION_ID: "../bad" })),
    undefined
  );
  assert.equal(
    hostSessionId(
      "copilot",
      envOf({
        COPILOT_CLI_SESSION_ID: "cli",
        COPILOT_AGENT_SESSION_ID: "agent",
      })
    ),
    "agent"
  );
});
