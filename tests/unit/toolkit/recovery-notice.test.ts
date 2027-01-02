import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";

import { SESSION_ROOT } from "../../../skills/dispatch/scripts/lib/session-paths.ts";
import { readManifest } from "../../../skills/dispatch/scripts/lib/session.ts";
import { recoveryNotice } from "../../../skills/dispatch/scripts/toolkit/recovery-notice.ts";
import { writeFile } from "../../helpers/files.ts";
import { createSession, sessionFixture } from "../../helpers/session-world.ts";
import { lines, usageFs } from "../../helpers/usage-fs.ts";

const RECOVERED_AT = 5000;

const hostBrief = (session: string) => {
  const file = path.join(session, ".state", "briefs", "host.md");

  writeFile(file, "# Host brief\n");
  fs.utimesSync(file, RECOVERED_AT / 1000, RECOVERED_AT / 1000);
};

/** A design session with its increment session; only the design session holds a recovery time. */
const world = () => {
  const f = sessionFixture({ memory: true });

  const design = createSession(f.root, "20261023T0000Z-design", {
    host: "claude",
  });

  const increment = createSession(f.root, "20261023T0000Z-i01", {
    host: "claude",
    increment: "I01",
    designSession: `${SESSION_ROOT}/20261023T0000Z-design`,
  });

  const alone = createSession(f.root, "20261023T0000Z-alone", {
    host: "claude",
  });

  hostBrief(design);
  hostBrief(alone);

  const notice = (session: string, compactedAt: number) =>
    recoveryNotice(session, {
      ...f.deps,
      env: {
        HOME: "/home",
        USERPROFILE: "/home",
        CLAUDE_CODE_SESSION_ID: "host",
      },
      hostUsageFs: usageFs({
        "/home/.claude/projects/p/host.jsonl": lines({
          type: "system",
          subtype: "compact_boundary",
          timestamp: new Date(compactedAt).toISOString(),
        }),
      }),
    });

  // The increment names its design by the stored relative folder, resolved against the canonical repository root.
  const stored = path.resolve(
    readManifest(increment).repositoryRoot,
    `${SESSION_ROOT}/20261023T0000Z-design`
  );

  return { design, increment, alone, stored, notice };
};

test("a compaction after the last recovery names the session to reactivate, which for an increment is its design", () => {
  const { design, increment, alone, stored, notice } = world();

  for (const [called, named] of [
    [alone, alone],
    [design, design],
    [increment, stored],
  ] as const) {
    assert.ok(
      notice(called, RECOVERED_AT + 1)?.includes(`--session-dir "${named}"`) ===
        true,
      called
    );
    assert.equal(notice(called, RECOVERED_AT - 1), null, called);
  }
});
