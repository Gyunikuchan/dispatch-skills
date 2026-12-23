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
import type { QuotaKey } from "../../skills/dispatch/scripts/lib/quota-record.ts";
import { quotaStore } from "../../skills/dispatch/scripts/lib/quota-store.ts";
import {
  listDocs,
  readDb,
} from "../../skills/dispatch/scripts/lib/session-db.ts";
import { initSession } from "../../skills/dispatch/scripts/lib/session.ts";
import { quotaBucket } from "../../skills/dispatch/scripts/policy/quota.ts";
import { cliHealth } from "../../skills/dispatch/scripts/toolkit/cli-health.ts";
import { flag, narrow, numeric, text, withFields } from "../helpers/guards.ts";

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

const HOUR = 3_600_000;
const now = 100 * HOUR + 100;

const quotaPrefix = `.state/quota/${crypto
  .createHash("sha256")
  .update(JSON.stringify(["v2", key.platform, key.model, key.mode]))
  .digest("hex")}/`;

const storeUrl = new URL(
  "../../skills/dispatch/scripts/lib/quota-store.ts",
  import.meta.url
).href;

const healthUrl = new URL(
  "../../skills/dispatch/scripts/toolkit/cli-health.ts",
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

  const store = quotaStore(sessionDir, repo);

  const cooling = (clock: number) => cliHealth(store).quotaCooling(key, clock);

  /** Runs `body` in its own process, where `store` is this session's store and `x` is `value`. */
  const subprocess = async (body: string, value: JsonValue) => {
    const script = `import { quotaStore } from ${JSON.stringify(storeUrl)}; import { cliHealth } from ${JSON.stringify(healthUrl)}; const store=quotaStore(${JSON.stringify(sessionDir)}, ${JSON.stringify(repo)}); const x=JSON.parse(process.argv[1]); ${body}`;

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
    store,
    cooling,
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
      assert.equal(
        f.store.observe(f.store.generation(key), quotaBucket(now), now),
        true
      );

      const state = await f.subprocess(
        "console.log(JSON.stringify({cooling: cliHealth(store).quotaCooling(x.key,x.now)}));",
        { key: jsonKey(key), now: now + 1 }
      );

      assert.equal(narrow(state, withFields({ cooling: flag })).cooling, true);

      const other = initSession({
        repositoryRoot: f.repo,
        sessionId: crypto.randomUUID(),
        sessionTitle: "Other quota fixture",
        now: new Date("2026-10-19T00:01:00Z"),
      }).path;

      assert.equal(
        cliHealth(quotaStore(other, f.repo)).quotaCooling(key, now + 1),
        false
      );
      assert.equal(f.cooling(now + HOUR), false);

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
      const old = f.store.generation(key);

      f.store.observe(old, quotaBucket(now), now);

      const results = await Promise.all(
        [1, 2].map(
          async () =>
            await f.subprocess(
              "console.log(JSON.stringify(store.renewGeneration(x.key)));",
              { key: jsonKey(key) }
            )
        )
      );

      const active = f.store.generation(key);

      assert.ok(
        results.some(
          (result) =>
            narrow(result, withFields({ generation: text })).generation ===
            active.generation
        )
      );
      assert.notEqual(active.generation, old.generation);
      f.store.observe(old, quotaBucket(now + 1), now + 1);
      assert.equal(f.cooling(now + 1), false);
      assert.equal(
        f.store.observe(active, quotaBucket(now + 2), now + 2),
        true
      );
      assert.equal(f.cooling(now + 2), true);
    } finally {
      f.cleanup();
    }
  });
});

describe("empty-output breaker allocates sequences across processes", () => {
  const target = { platform: "codex", model: "m" };

  test("failures from concurrent processes publish distinct sequence records", async () => {
    const f = setup();

    try {
      const published = await Promise.all(
        Array.from(
          { length: 4 },
          async () =>
            await f.subprocess(
              'console.log(JSON.stringify(store.appendEmptyOutput(x.key,"empty-output-failure",x.now)));',
              { key: target, now }
            )
        )
      );

      assert.deepEqual(
        published
          .map((row) => narrow(row, withFields({ seq: numeric })).seq)
          .toSorted((a, b) => a - b),
        [1, 2, 3, 4]
      );
      assert.deepEqual(
        f.store.emptyOutputs(target).map((row) => row?.seq),
        [4, 3, 2, 1]
      );
      f.assertNoQuotaFolder();
    } finally {
      f.cleanup();
    }
  });
});
