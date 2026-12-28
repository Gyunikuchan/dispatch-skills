import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, test } from "node:test";

import {
  readDb,
  SESSION_DB,
} from "../../skills/dispatch/scripts/lib/session-db.ts";
import { foldLedger } from "../../skills/dispatch/scripts/toolkit/ledger.ts";
import {
  anything,
  defined,
  listOf,
  narrow,
  numeric,
  parseJson,
  text,
  withFields,
} from "../helpers/guards.ts";
import { skillCopyEnv } from "./helpers/repo-cli.ts";
import { toolkitRepo } from "./helpers/toolkit-repo.ts";
import type { ToolkitRepo } from "./helpers/toolkit-repo.ts";

const isRow = withFields({ seq: numeric, key: text });

const PUBLISHER = path.resolve("tests/e2e/helpers/publish-records.ts");

/** A capture row is `<ref>.json`; its storage-failure marker `<ref>.json.failure.json` is not a capture. */
const CAPTURE_KEY = /^\.state\/diagnostics\/[\da-f-]{36}\.json$/u;

const isCapture = withFields({
  tool: text,
  action: text,
  start: numeric,
  invocations: listOf(anything),
});

const note = (key: string) => ({
  kind: "note",
  by: "tool",
  key,
  data: { text: key },
});

const viewRows = (session: string, view: string) =>
  readDb(session, (db) => db.prepare(`SELECT key, body FROM ${view}`).all())
    .map((row) => ({
      key: String(row["key"]),
      body: parseJson(String(row["body"]), anything),
    }))
    .toSorted((a, b) => a.key.localeCompare(b.key));

const writeJson = (file: string, value: unknown) => {
  fs.writeFileSync(file, JSON.stringify(value));

  return file;
};

const appendFile = (f: ToolkitRepo, name: string, value: unknown) =>
  writeJson(path.join(f.session, `${name}.json`), value);

// SQLite names these side files; a closed connection leaves none beside the database.
const sideFiles = (session: string) =>
  ["-journal", "-wal", "-shm"].filter((suffix) =>
    fs.existsSync(path.join(session, `${SESSION_DB}${suffix}`))
  );

describe("session store across processes", () => {
  test("keeps ledger, quota, breaker and diagnostics rows whole when processes share one session", async () => {
    const f = await toolkitRepo();

    // The quota store accepts only a session under the workspace session root, which the fixture's first session is not.
    const mixed = await f.second("mixed-workload");
    const { session } = mixed;

    // A session-private skill copy turns diagnostics on, so no check depends on the checkout's git-ignored config.
    const skill = path.join(session, "private-skill");

    fs.cpSync(f.deps.skillRoot, skill, { recursive: true });
    fs.writeFileSync(
      path.join(skill, "config.local.jsonc"),
      JSON.stringify({
        diagnostics: true,
        reasoning: { claude: { targets: [{ low: { model: "fake" } }] } },
      })
    );

    const env = skillCopyEnv();
    const entry = path.join(skill, "scripts/dispatch.ts");
    const diagnosticsCalls = { count: 0 };

    const cli = async (args: string[]) => {
      diagnosticsCalls.count += 1;

      return await mixed.concurrent(args, entry, env);
    };

    const captures = () =>
      viewRows(session, "diagnostics").filter(({ key }) =>
        CAPTURE_KEY.test(key)
      );

    // One uncontended diagnostics-on call leaves its capture and the build cache, so the fan-out cannot pass with zero rows.
    const serial = await cli([
      "ledger",
      "append",
      appendFile(f, "serial", [note("serial")]),
    ]);

    assert.equal(serial.exit, 0, JSON.stringify(serial.output));

    const [serialCapture, ...otherCaptures] = captures();

    assert.deepEqual(otherCaptures, []);
    assert.equal(
      narrow(
        defined(serialCapture).body,
        withFields({ result: withFields({ outcome: text }) })
      ).result.outcome,
      "ok"
    );
    assert.equal(viewRows(session, "build_cache").length, 1);

    const seeded = foldLedger(session).lastSeq;

    // One process per batch; the sizes mix single records with multi-record batches.
    const sizes = [1, 3, 2, 4, 1, 2, 3, 1, 2, 3, 4, 1];

    const batchKeys = (writer: number) =>
      Array.from({ length: sizes[writer] ?? 0 }, (_, i) => `w${writer}-${i}`);

    const files = sizes.map((_, writer) =>
      appendFile(
        f,
        `batch-${writer}`,
        batchKeys(writer).map((key) => note(key))
      )
    );

    // Publishers write through the stores' own API in their own processes; a refused write retries up to 3 times.
    const failedAt = 360_000_007;
    const platform = "codex";
    const slot = "codex[0]";
    const model = "model-a";
    const quotaModels = ["model-q0", "model-q1"];
    const publishes = [1, 2, 3, 4];

    const publisherJobs = [
      ...publishes.map((n) => ({
        kind: "dead-cli",
        platform,
        name: slot,
        at: n,
      })),
      ...publishes.map((n) => ({
        kind: "empty-output",
        platform,
        name: model,
        at: n,
      })),
      ...quotaModels.flatMap((name) =>
        [0, 1].map(() => ({
          kind: "quota",
          platform,
          name,
          at: failedAt,
        }))
      ),
    ];

    const progress = { writing: true };

    const appended = Promise.all(
      files.map(async (file) => await cli(["ledger", "append", file]))
    );

    const published = Promise.all(
      publisherJobs.map(async (job) => await mixed.publish(PUBLISHER, job))
    );

    const writing = Promise.all([appended, published]).finally(() => {
      progress.writing = false;
    });

    const snapshots: { seq: number; key: string }[][] = [];

    const read = async () => {
      const query = await cli(["ledger", "query"]);

      assert.equal(query.exit, 0, JSON.stringify(query.output));
      snapshots.push(narrow(query.value, listOf(isRow)));
    };

    // Several readers poll together, so some reads land between two batch commits.
    const poll = async () => {
      do {
        await read();
      } while (progress.writing);
    };

    await Promise.all([poll(), poll(), poll()]);
    await writing;

    const results = await appended;
    const publishResults = await published;

    assert.deepEqual(
      results.map((r) => r.exit),
      sizes.map(() => 0)
    );
    assert.deepEqual(
      publishResults.map((r) => `${r.exit} ${r.stderr}`),
      publisherJobs.map(() => "0 ")
    );

    await read();

    const expectedKeys = sizes.flatMap((_, writer) => batchKeys(writer));

    const final = narrow(snapshots.at(-1), listOf(isRow));

    assert.deepEqual(
      final.map((row) => row.seq),
      Array.from({ length: seeded + expectedKeys.length }, (_, i) => i + 1)
    );
    assert.deepEqual(
      final
        .slice(seeded)
        .map((row) => row.key)
        .toSorted(),
      expectedKeys.toSorted()
    );

    for (const [writer] of sizes.entries()) {
      const seqs = batchKeys(writer).map(
        (key) => final.find((row) => row.key === key)?.seq
      );

      const [first] = seqs;

      assert.ok(first !== undefined);
      assert.deepEqual(
        seqs,
        seqs.map((_, i) => first + i),
        `batch ${writer} is contiguous`
      );
    }

    // A reader sees a batch whole or not at all, and `seq` never skips.
    for (const snapshot of snapshots) {
      assert.deepEqual(
        snapshot.map((row) => row.seq),
        snapshot.map((_, i) => i + 1)
      );

      for (const [writer, size] of sizes.entries()) {
        const seen = batchKeys(writer).filter((key) =>
          snapshot.some((row) => row.key === key)
        ).length;

        assert.ok(
          seen === 0 || seen === size,
          `batch ${writer} seen ${seen} of ${size}`
        );
      }
    }

    const failures = narrow(
      defined(viewRows(session, "dead_cli")[0]).body,
      listOf(withFields({ review: text }))
    );

    assert.deepEqual(
      failures.map(({ review }) => review).toSorted(),
      publishes.map((n) => `review-${n}`)
    );
    assert.deepEqual(viewRows(session, "empty_output"), [
      {
        key: JSON.stringify([platform, model]),
        body: { streak: publishes.length },
      },
    ]);
    assert.deepEqual(
      viewRows(session, "quota"),
      quotaModels.map((name) => ({
        key: JSON.stringify([platform, name, "cli"]),
        body: { generation: 0, failedAt },
      }))
    );

    // Capture persistence is fail-open, so a lost capture is allowed and an extra or invalid one is not.
    const finalCaptures = captures();

    assert.ok(finalCaptures.length >= 1);
    assert.ok(
      finalCaptures.length <= diagnosticsCalls.count,
      `${finalCaptures.length} captures for ${diagnosticsCalls.count} calls`
    );

    for (const { key, body } of finalCaptures) {
      assert.notEqual(narrow(body, isCapture).tool, "", key);
    }

    assert.equal(viewRows(session, "build_cache").length, 1);

    assert.deepEqual(sideFiles(session), []);
  });

  test("closes the database after a call that succeeds, a call that fails and a refusal of a file that is not a database", async () => {
    const f = await toolkitRepo();

    const invalid = appendFile(f, "invalid", {
      kind: "note",
      by: "nobody",
      key: "invalid",
      data: { text: "invalid" },
    });

    const calls = async (all: string[][], exit: number) => {
      for (const args of all) {
        const { output, ...result } = await f.run(args);

        assert.equal(result.exit, exit, JSON.stringify(output));
        assert.deepEqual(sideFiles(f.session), [], args.join(" "));

        if (exit === 2) {
          assert.equal(output.reason, "state-unreadable", args.join(" "));
        }
      }
    };

    await calls([["status", "show"]], 0);
    await calls([["ledger", "append", invalid]], 1);

    fs.writeFileSync(path.join(f.session, SESSION_DB), "this is not sqlite\n");
    await calls(
      [
        ["status", "show"],
        ["ledger", "query"],
        ["doctor", "run"],
      ],
      2
    );

    // An open handle makes this removal fail on Windows.
    fs.rmSync(f.session, { recursive: true });
  });
});
