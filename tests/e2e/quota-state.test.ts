import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";

import { parseJson } from "../../skills/dispatch/scripts/lib/json.ts";
import type { JsonValue } from "../../skills/dispatch/scripts/lib/json.ts";
import type {
  EmptyOutputKey,
  QuotaKey,
} from "../../skills/dispatch/scripts/lib/quota-record.ts";
import {
  publishQuotaFailure,
  readEmptyOutputBreaker,
  readQuotaState,
} from "../../skills/dispatch/scripts/lib/quota-store.ts";
import {
  listDocs,
  readDb,
} from "../../skills/dispatch/scripts/lib/session-db.ts";
import { initSession } from "../../skills/dispatch/scripts/lib/session.ts";
import {
  H,
  quotaSnapshot,
} from "../../skills/dispatch/scripts/policy/quota.ts";
import { defined, flag, narrow, text, withFields } from "../helpers/guards.ts";

const execute = async (
  file: string,
  args: string[],
  options: { cwd: string; windowsHide: boolean; env: NodeJS.ProcessEnv }
) => {
  const child = spawn(file, args, {
    cwd: options.cwd,
    windowsHide: options.windowsHide,
    env: options.env,
  });

  let stdout = "";

  let stderr = "";

  let spawnError: Error | undefined;

  child.stdout?.on("data", (chunk) => {
    stdout += String(chunk);
  });

  child.stderr?.on("data", (chunk) => {
    stderr += String(chunk);
  });

  child.on("error", (cause) => {
    spawnError = cause;
  });

  await once(child, "close");

  if (spawnError !== undefined) {
    throw spawnError;
  }

  const code = child.exitCode ?? 1;

  if (code !== 0) {
    throw Object.assign(new Error(`command failed with exit ${code}`), {
      code,
      stdout,
      stderr,
    });
  }

  return { stdout, stderr };
};

const key: QuotaKey = { platform: "codex", model: null, mode: "cli" };

/** Interfaces lack implicit index signatures; pass a JSON-shaped copy across the subprocess boundary. */
const jsonKey = (value: QuotaKey): JsonValue => ({
  platform: value.platform,
  model: value.model,
  mode: value.mode,
});

const now = 100 * H + 100;

const quotaPrefix = `.state/quota/${crypto
  .createHash("sha256")
  .update(JSON.stringify(["v2", key.platform, key.model, key.mode]))
  .digest("hex")}/`;

const storeUrl = new URL(
  "../../skills/dispatch/scripts/lib/quota-store.ts",
  import.meta.url
).href;

const policyUrl = new URL(
  "../../skills/dispatch/scripts/policy/quota.ts",
  import.meta.url
).href;

const setup = () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "quota-state-"));

  const repo = path.join(root, "repo");

  fs.mkdirSync(path.join(repo, ".git"), { recursive: true });

  const sessionDir = initSession({
    repositoryRoot: repo,
    sessionId: crypto.randomUUID(),
    sessionTitle: "Quota fixture",
    now: new Date("2026-10-19T00:00:00Z"),
  }).path;

  const options = { sessionDir, repositoryRoot: repo, bucketWidth: H };

  const capture = (keys: QuotaKey[] = [key], clock = now) => {
    const state = readQuotaState(options, keys, clock);

    return {
      ...state,
      snapshot: quotaSnapshot(
        keys,
        state.generations,
        state.observations,
        clock
      ),
    };
  };

  const subprocess = async (body: string, value: JsonValue) => {
    const script = `import * as store from ${JSON.stringify(storeUrl)}; import * as policy from ${JSON.stringify(policyUrl)}; const x=JSON.parse(process.argv[1]); ${body}`;

    const result = await execute(
      process.execPath,
      ["--input-type=module", "-e", script, JSON.stringify(value)],
      {
        cwd: repo,
        windowsHide: true,
        env: { ...process.env, NODE_OPTIONS: "", NODE_TEST_CONTEXT: "" },
      }
    );

    return parseJson(result.stdout);
  };

  /** Quota rows of the session's database under `prefix`. */
  const quotaRows = (prefix = ".state/quota/") =>
    readDb(sessionDir, (db) => listDocs(db, "quota", prefix));

  /** The quota records live in the database; the folder never gains a quota directory. */
  const assertNoQuotaFolder = () => {
    assert.equal(
      fs.existsSync(path.join(sessionDir, ".state", "quota")),
      false
    );
  };

  const cleanup = () => {
    try {
      fs.rmSync(root, {
        recursive: true,
        force: true,
        maxRetries: 5,
        retryDelay: 100,
      });
    } catch {
      /* Windows locked handle */
      // WARNING: Windows holds quota fixtures briefly; a leftover temp dir must not fail the suite.
    }
  };

  return {
    repo,
    sessionDir,
    options,
    capture,
    subprocess,
    quotaRows,
    assertNoQuotaFolder,
    cleanup,
  };
};

describe("quota state survives sessions and reprobe races", () => {
  test("complete observations survive another process and remain isolated to their session", async () => {
    const f = setup();

    try {
      const { generation } = defined(f.capture().generations[0], "generation");

      assert.equal(
        publishQuotaFailure(f.options, key, generation, now).published,
        true
      );

      const state = await f.subprocess(
        "const s=store.readQuotaState(x.options,[x.key],x.now); console.log(JSON.stringify(policy.quotaSnapshot([x.key],s.generations,s.observations,x.now).decisions[0]));",
        { options: f.options, key: jsonKey(key), now: now + 1 }
      );

      assert.equal(narrow(state, withFields({ skipped: flag })).skipped, true);

      const other = initSession({
        repositoryRoot: f.repo,
        sessionId: crypto.randomUUID(),
        sessionTitle: "Other quota fixture",
        now: new Date("2026-10-19T00:01:00Z"),
      }).path;

      assert.equal(
        readQuotaState({ ...f.options, sessionDir: other }, [key], now + 1)
          .observations.length,
        0
      );
      assert.equal(
        defined(f.capture([key], now + H).snapshot.decisions[0], "decision")
          .skipped,
        false
      );

      const records = f
        .quotaRows(quotaPrefix)
        .map((row) => JSON.stringify(row.body))
        .join("");

      assert.equal(records.includes(f.repo), false);
      assert.equal(records.includes("prompt"), false);
      f.assertNoQuotaFolder();
    } finally {
      f.cleanup();
    }
  });

  test("concurrent reprobes and late completions cannot revive an old generation", async () => {
    const f = setup();

    try {
      const { generation: old } = defined(
        f.capture().generations[0],
        "generation"
      );

      publishQuotaFailure(f.options, key, old, now);

      const results = await Promise.all(
        [1, 2].map(
          async () =>
            await f.subprocess(
              "console.log(JSON.stringify(store.reprobeQuota(x.options,x.key)));",
              {
                options: f.options,
                key: jsonKey(key),
              }
            )
        )
      );

      const { generation: active } = defined(
        f.capture().generations[0],
        "generation"
      );

      assert.ok(
        results.some(
          (result) =>
            narrow(result, withFields({ generation: text })).generation ===
            active
        )
      );
      assert.notEqual(active, old);
      assert.equal(
        publishQuotaFailure(f.options, key, old, now + 1).warning,
        undefined
      );
      assert.equal(
        defined(f.capture([key], now + 1).snapshot.decisions[0], "decision")
          .skipped,
        false
      );
      assert.equal(
        publishQuotaFailure(f.options, key, active, now + 2).published,
        true
      );
      assert.equal(
        defined(f.capture([key], now + 2).snapshot.decisions[0], "decision")
          .skipped,
        true
      );
    } finally {
      f.cleanup();
    }
  });
});

describe("empty-output breaker allocates sequences across processes", () => {
  const target: EmptyOutputKey = { platform: "codex", model: "m" };

  test("failures from concurrent processes publish distinct sequence records", async () => {
    const f = setup();

    try {
      const publish =
        "console.log(JSON.stringify(store.recordEmptyOutputFailure(x.options,x.key,x.now)));";

      const published = await Promise.all(
        Array.from(
          { length: 4 },
          async () =>
            await f.subprocess(publish, {
              options: f.options,
              key: { platform: target.platform, model: target.model },
              now,
            })
        )
      );

      assert.equal(
        published.every(
          (result) => narrow(result, withFields({ published: flag })).published
        ),
        true
      );
      assert.deepEqual(
        readEmptyOutputBreaker(f.options, target)
          .records.map((row) => row.seq)
          .toSorted((a, b) => a - b),
        [1, 2, 3, 4]
      );
      f.assertNoQuotaFolder();
    } finally {
      f.cleanup();
    }
  });
});
