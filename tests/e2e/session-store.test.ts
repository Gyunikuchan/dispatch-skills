import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, test } from "node:test";

import { SESSION_DB } from "../../skills/dispatch/scripts/lib/session-db.ts";
import { foldLedger } from "../../skills/dispatch/scripts/toolkit/ledger.ts";
import {
  listOf,
  narrow,
  numeric,
  text,
  withFields,
} from "../helpers/guards.ts";
import { toolkitRepo } from "./helpers/toolkit-repo.ts";

const isRow = withFields({ seq: numeric, key: text });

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
  test("serializes concurrent batch appends so every reader sees only whole batches", async () => {
    const f = await toolkitRepo();

    try {
      // The fixture binds and confirms before the writers start.
      const seeded = foldLedger(f.session).lastSeq;

      // One process per batch; the sizes mix single records with multi-record batches.
      const sizes = [1, 3, 2, 4, 1, 2, 3, 1, 2, 3, 4, 1];

      const batchKeys = (writer: number) =>
        Array.from({ length: sizes[writer] ?? 0 }, (_, i) => `w${writer}-${i}`);

      const files = sizes.map((_, writer) =>
        appendFile(
          f,
          `batch-${writer}`,
          batchKeys(writer).map((key) => ({
            kind: "note",
            by: "tool",
            key,
            data: { text: key },
          }))
        )
      );

      const progress = { writing: true };

      const appended = Promise.all(
        files.map(
          async (file) => await f.concurrent(["ledger", "append", file])
        )
      ).finally(() => {
        progress.writing = false;
      });

      const snapshots: { seq: number; key: string }[][] = [];

      const read = async () => {
        const query = await f.concurrent(["ledger", "query"]);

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

      const results = await appended;

      assert.deepEqual(
        results.map((r) => r.exit),
        sizes.map(() => 0)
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
