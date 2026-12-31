import assert from "node:assert/strict";
import { test } from "node:test";
import { zstdCompressSync } from "node:zlib";

import type { JsonObject } from "../../../../skills/dispatch/scripts/lib/json.ts";
import type { PlatformId } from "../../../../skills/dispatch/scripts/lib/platform-registry.ts";
import { USAGE_ADAPTERS } from "../../../../skills/dispatch/scripts/lib/usage/adapters.ts";
import { nodeHostUsageFs } from "../../../../skills/dispatch/scripts/lib/usage/node-usage-fs.ts";
import type { HostUsageFs } from "../../../../skills/dispatch/scripts/lib/usage/store.ts";
import { seededDb, seedOpencodeDb } from "../../../helpers/usage-db.ts";
import { lines, query, usageFs } from "../../../helpers/usage-fs.ts";

const last = (
  platform: PlatformId,
  fs: HostUsageFs,
  variables: Record<string, string> = {}
) =>
  USAGE_ADAPTERS[platform].lastCompaction(
    { ...query, env: (name) => variables[name] },
    fs
  );

const iso = (at: number) => new Date(at).toISOString();

interface TranscriptHost {
  file: string;
  moved?: [variable: string, file: string];
  record: (at: number) => JsonObject;
  /** Records with the same word that mark no finished compaction of the session itself. */
  others: JsonObject[];
}

const HOSTS: Record<Exclude<PlatformId, "opencode">, TranscriptHost> = {
  claude: {
    file: "/home/.claude/projects/p/host.jsonl",
    moved: ["CLAUDE_CONFIG_DIR", "/moved/projects/p/host.jsonl"],
    record: (at) => ({
      type: "system",
      subtype: "compact_boundary",
      timestamp: iso(at),
    }),
    others: [
      {
        type: "assistant",
        timestamp: iso(9000),
        message: { content: [{ input: { pattern: "compact_boundary" } }] },
      },
    ],
  },
  codex: {
    file: "/home/.codex/sessions/1970/01/01/rollout-1970-01-01T00-00-01-host.jsonl",
    moved: [
      "CODEX_HOME",
      "/moved/sessions/1970/01/01/rollout-1970-01-01T00-00-01-host.jsonl",
    ],
    record: (at) => ({ type: "compacted", timestamp: iso(at), payload: {} }),
    others: [
      {
        type: "event_msg",
        timestamp: iso(9000),
        payload: { type: "compacted" },
      },
    ],
  },
  copilot: {
    file: "/home/.copilot/session-state/host/events.jsonl",
    record: (at) => ({
      type: "session.compaction_complete",
      timestamp: iso(at),
      data: { success: true },
    }),
    others: [
      {
        type: "session.compaction_complete",
        timestamp: iso(9000),
        data: { success: false },
      },
      {
        type: "session.compaction_complete",
        agentId: "child",
        timestamp: iso(9000),
        data: { success: true },
      },
    ],
  },
  agy: {
    file: "/home/.gemini/antigravity/brain/host/.system_generated/logs/transcript.jsonl",
    moved: [
      "ANTIGRAVITY_APP_DATA_DIR",
      "/moved/brain/host/.system_generated/logs/transcript.jsonl",
    ],
    record: (at) => ({
      type: "CHECKPOINT",
      source: "SYSTEM",
      created_at: iso(at),
    }),
    others: [
      {
        type: "GENERIC",
        source: "MODEL",
        created_at: iso(9000),
        content: "CHECKPOINT",
      },
    ],
  },
};

for (const [name, host] of Object.entries(HOSTS)) {
  // SAFETY: the keys of HOSTS are platform ids.
  // eslint-disable-next-line typescript/no-unsafe-type-assertion -- Object.entries widens the literal keys.
  const platform = name as keyof typeof HOSTS;

  test(`${platform} gives its last finished compaction, past other records with the same word and an unfinished line`, () => {
    const { record, others, moved } = host;
    const unfinished = JSON.stringify(record(9500)).slice(0, -1);
    const text = `${lines(record(1000), record(2000), ...others)}\n${unfinished}`;

    assert.equal(last(platform, usageFs({ [host.file]: text })), 2000);
    assert.equal(
      last(platform, usageFs({ [host.file]: lines(...others) })),
      null
    );

    if (moved) {
      const [variable, file] = moved;
      const fs = usageFs({ [file]: text });

      assert.equal(last(platform, fs, { [variable]: "/moved" }), 2000);
    }
  });
}

const rollout = (time: string, id: string) =>
  `/home/.codex/sessions/1970/01/01/rollout-1970-01-01T00-${time}-${id}.jsonl.zst`;

const packed = (...records: JsonObject[]) =>
  zstdCompressSync(Buffer.from(lines(...records)));

test("codex reads compressed rollouts and takes the newest one of a resumed thread that holds a compaction", () => {
  const { record } = HOSTS.codex;

  const files = {
    [rollout("00-01", "host")]: packed(record(1000)),
    [rollout("00-02", "host")]: packed(record(2000)),
    [rollout("00-03", "host")]: packed({ type: "session_meta" }),
    [rollout("00-04", "child")]: packed(record(3000)),
  };

  const { decompress } = nodeHostUsageFs;

  assert.equal(last("codex", { ...usageFs(files), decompress }), 2000);
  assert.equal(last("codex", usageFs(files)), null, "no zstd support");
});

const compaction = (sessionId: string, createdMs: number, status: string) => ({
  sessionId,
  createdMs,
  type: "compaction",
  data: { status },
});

test("opencode gives the last completed compaction of the session itself", () => {
  const fsOf = (...messages: ReturnType<typeof compaction>[]) => ({
    ...usageFs({}),
    readDb: seededDb((db) => {
      seedOpencodeDb(
        db,
        [{ id: "host" }, { id: "child", parentId: "host" }],
        messages
      );
    }),
  });

  const others = [
    compaction("host", 3000, "failed"),
    compaction("child", 4000, "completed"),
  ];

  assert.equal(
    last(
      "opencode",
      fsOf(
        compaction("host", 1000, "completed"),
        compaction("host", 2000, "completed"),
        ...others
      )
    ),
    2000
  );
  assert.equal(last("opencode", fsOf(...others)), null);
});
