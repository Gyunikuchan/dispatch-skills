import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, test } from "node:test";

import { sha256 } from "../../skills/dispatch/scripts/lib/hash.ts";
import {
  keyTuple,
  quotaKeyTuple,
} from "../../skills/dispatch/scripts/lib/quota-record.ts";
import {
  readDb,
  SESSION_DB,
} from "../../skills/dispatch/scripts/lib/session-db.ts";
import { foldLedger } from "../../skills/dispatch/scripts/toolkit/ledger.ts";
import {
  anything,
  defined,
  flag,
  listOf,
  narrow,
  numeric,
  parseJson,
  text,
  withFields,
} from "../helpers/guards.ts";
import { toolkitRepo } from "./helpers/toolkit-repo.ts";

const isRow = withFields({ seq: numeric, key: text });

const PUBLISHER = path.resolve("tests/e2e/helpers/publish-records.ts");

/** A capture row is `<ref>.json`; its storage-failure marker `<ref>.json.failure.json` is not a capture. */
const CAPTURE_KEY = /^\.state\/diagnostics\/[\da-f-]{36}\.json$/u;

const isCapture = withFields({
  capture: withFields({ state: text }),
  phases: listOf(anything),
  invocations: listOf(anything),
  reviews: listOf(anything),
});

const note = (key: string) => ({
  kind: "note",
  by: "tool",
  key,
  data: { text: key },
});

/** Every row of one store view, parsed, in key order. */
const viewRows = (session: string, view: string) =>
  readDb(session, (db) => db.prepare(`SELECT key, body FROM ${view}`).all())
    .map((row) => ({
      key: String(row["key"]),
      body: parseJson(String(row["body"]), anything),
    }))
    .toSorted((a, b) => a.key.localeCompare(b.key));

/** The rows under `prefix` named `<seq>.json`, with `seq` parsed as a number: `10.json` sorts before `9.json` as text. */
const sequenceRows = (session: string, view: string, prefix: string) =>
  viewRows(session, view)
    .filter(({ key }) => key.startsWith(prefix))
    .map(({ key, body }) => ({
      seq: Number(key.slice(prefix.length).replace(/\.json$/u, "")),
      body,
    }))
    .toSorted((a, b) => a.seq - b.seq);

type Repo = Awaited<ReturnType<typeof toolkitRepo>>;

const writeJson = (file: string, value: unknown) => {
  fs.writeFileSync(file, JSON.stringify(value));

  return file;
};

const appendFile = (f: Repo, name: string, value: unknown) =>
  writeJson(path.join(f.session, `${name}.json`), value);

// SQLite names these side files; a closed connection leaves none beside the database.
const sideFiles = (session: string) =>
  ["-journal", "-wal", "-shm"].filter((suffix) =>
    fs.existsSync(path.join(session, `${SESSION_DB}${suffix}`))
  );

describe("session store across processes", () => {
  test("keeps ledger, quota, breaker and diagnostics rows whole when processes share one session", async () => {
    const f = await toolkitRepo();

    try {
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

      const {
        OPENCODE_CONFIG: _dropConfig,
        OPENCODE_CONFIG_DIR: _dropConfigDir,
        NODE_OPTIONS: _dropNodeOptions,
        NODE_TEST_CONTEXT: _dropTestContext,
        ...env
      } = process.env;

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
          withFields({ capture: withFields({ state: text }) })
        ).capture.state,
        "completed"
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
      const bucketWidth = 3_600_000;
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
        // Two processes publish each quota key in one bucket, so one of them finds the failure already stored.
        ...quotaModels.flatMap((name) =>
          [0, 1].map(() => ({
            kind: "quota",
            platform,
            name,
            at: 100 * bucketWidth + 7,
          }))
        ),
      ];

      const progress = { writing: true };

      const appended = Promise.all(
        files.map(async (file) => await cli(["ledger", "append", file]))
      );

      const published = Promise.all(
        publisherJobs.map(
          async (job) =>
            await mixed.publish(PUBLISHER, {
              ...job,
              repositoryRoot: f.root,
            })
        )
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
          // oxlint-disable-next-line eslint/no-await-in-loop -- a reader polls one query at a time while the writers run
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

      // Each batch holds consecutive seqs in its own order.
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

      // Each breaker store holds 1..n with one body per publish.
      const deadCli = sequenceRows(
        session,
        "dead_cli",
        `.state/quota/dead-cli/${sha256(keyTuple(platform, slot))}/`
      );

      assert.deepEqual(
        deadCli.map((row) => row.seq),
        publishes.map((_, i) => i + 1)
      );
      assert.deepEqual(
        deadCli
          .map(({ body }) => narrow(body, withFields({ review: text })).review)
          .toSorted(),
        publishes.map((n) => `review-${n}`)
      );

      const emptyOutput = sequenceRows(
        session,
        "empty_output",
        `.state/quota/empty-output-${sha256(keyTuple(platform, model))}/`
      );

      assert.deepEqual(
        emptyOutput.map((row) => row.seq),
        publishes.map((_, i) => i + 1)
      );
      assert.deepEqual(
        emptyOutput
          .map(
            ({ body }) =>
              narrow(body, withFields({ observedAt: numeric })).observedAt
          )
          .toSorted((a, b) => a - b),
        publishes
      );

      // Each quota key holds its generation marker and exactly one failure row.
      const quotaRows = viewRows(session, "quota");

      assert.equal(quotaRows.length, quotaModels.length * 2);

      for (const name of quotaModels) {
        const base = `.state/quota/${sha256(quotaKeyTuple({ platform, model: name, mode: "cli" }))}/`;
        const rows = quotaRows.filter(({ key }) => key.startsWith(base));

        assert.equal(rows.length, 2, name);
        assert.ok(rows.some(({ key }) => key === `${base}generation.json`));

        const stored = publishResults
          .filter((_, i) => publisherJobs[i]?.name === name)
          .map(
            ({ stdout }) =>
              parseJson(stdout, withFields({ published: flag })).published
          );

        assert.deepEqual(stored.filter(Boolean).length, 1, name);
        assert.equal(stored.length, 2, name);
      }

      // Capture persistence is fail-open, so a lost capture is allowed and an extra or invalid one is not.
      const finalCaptures = captures();

      assert.ok(finalCaptures.length >= 1);
      assert.ok(
        finalCaptures.length <= diagnosticsCalls.count,
        `${finalCaptures.length} captures for ${diagnosticsCalls.count} calls`
      );

      for (const { key, body } of finalCaptures) {
        assert.ok(
          ["opened", "completed"].includes(
            narrow(body, isCapture).capture.state
          ),
          key
        );
      }

      assert.equal(viewRows(session, "build_cache").length, 1);

      for (const moved of [
        ".state/quota",
        ".state/build-cache.json",
        ".state/diagnostics",
      ]) {
        assert.equal(fs.existsSync(path.join(session, moved)), false, moved);
      }

      assert.deepEqual(sideFiles(session), []);
    } finally {
      f.cleanup();
    }
  });

  test("refuses a session.db that is not a database on every session-scoped command", async () => {
    const f = await toolkitRepo();

    try {
      fs.writeFileSync(
        path.join(f.session, SESSION_DB),
        "this is not sqlite\n"
      );

      for (const args of [
        ["status", "show"],
        ["ledger", "query"],
        ["doctor", "run"],
      ]) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- each command reads the same broken file one at a time
        const result = await f.run(args);

        assert.equal(result.exit, 2, args.join(" "));
        assert.equal(result.output.reason, "state-unreadable", args.join(" "));
      }
    } finally {
      f.cleanup();
    }
  });

  describe("closes the session database after every call", () => {
    const calls = [
      {
        name: "a successful call",
        run: async (f: Repo) => await f.run(["status", "show"]),
        exit: 0,
      },
      {
        name: "a failed call",
        run: async (f: Repo) =>
          await f.run([
            "ledger",
            "append",
            appendFile(f, "invalid", {
              kind: "note",
              by: "nobody",
              key: "invalid",
              data: { text: "invalid" },
            }),
          ]),
        exit: 1,
      },
    ];

    for (const { name, run, exit } of calls) {
      test(`removes the folder right after ${name}`, async () => {
        const f = await toolkitRepo();

        try {
          const result = await run(f);

          assert.equal(result.exit, exit, JSON.stringify(result.output));
          assert.deepEqual(sideFiles(f.session), []);

          // An open handle makes this removal fail on Windows.
          fs.rmSync(f.session, { recursive: true });

          assert.equal(fs.existsSync(f.session), false);
        } finally {
          f.cleanup();
        }
      });
    }
  });
});
