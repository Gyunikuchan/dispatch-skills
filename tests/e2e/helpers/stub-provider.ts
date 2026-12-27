// The OpenCode CLI of the e2e fixture, reached only through its PATH shim: `<reply file> <launch log> <OpenCode arguments>`.
import fs from "node:fs";

import type { JsonObject } from "../../../skills/dispatch/scripts/lib/json.ts";

const [replyFile = "", launchLog = "", , command, topic] =
  process.argv.slice(2);

const AGENTS = [
  {
    id: "explore",
    permissions: [
      { action: "*", resource: "*", effect: "deny" },
      { action: "read", resource: "*", effect: "allow" },
    ],
  },
];

const event = (type: string, part: JsonObject) =>
  JSON.stringify({
    type,
    timestamp: 0,
    sessionID: "stub-session",
    part: { sessionID: "stub-session", messageID: "stub-message", ...part },
  });

if (command === "debug") {
  process.stdout.write(`${JSON.stringify(topic === "config" ? [] : AGENTS)}\n`);
} else {
  fs.appendFileSync(launchLog, "launch\n");

  const events = [
    event("text", {
      id: "stub-text",
      type: "text",
      text: fs.readFileSync(replyFile, "utf-8"),
    }),
    event("step_finish", {
      id: "stub-step",
      type: "step-finish",
      reason: "stop",
      cost: 0,
      tokens: {
        input: 0,
        output: 0,
        reasoning: 0,
        cache: { read: 0, write: 0 },
      },
    }),
  ];

  process.stdout.write(`${events.join("\n")}\n`);
}
