import assert from "node:assert/strict";
import { test } from "node:test";
import { zstdCompressSync } from "node:zlib";

import { nodeHostUsageFs } from "../../../../skills/dispatch/scripts/lib/usage/node-usage-fs.ts";
import {
  MAX_FILE_BYTES,
  MAX_TOTAL_BYTES,
  readTranscript,
  transcriptRows,
} from "../../../../skills/dispatch/scripts/lib/usage/read.ts";
import { missingDb } from "../../../helpers/usage-fs.ts";

const fileFs = (
  read: (max: number) => Buffer,
  size = 1
): Parameters<typeof readTranscript>[0] => ({
  list: () => [],
  stat: () => ({ size, mtimeMs: 0 }),
  read: (_, max) => read(max),
  decompress: nodeHostUsageFs.decompress,
  readDb: missingDb,
});

const unread = () => assert.fail("read a file over its limit");

test("a file that grows past the budget after its stat stops the read and spends the budget", () => {
  const budget = { remaining: 4 };
  const growing = fileFs((max) => Buffer.alloc(max));

  assert.equal(readTranscript(growing, "x", budget).stop, "budget");
  assert.equal(budget.remaining, 0);
});

const stopOf = (size: number, file: string, remaining: number) =>
  readTranscript(fileFs(unread, size), file, { remaining }).stop;

test("a file over the budget or the file cap is never read", () => {
  assert.equal(stopOf(6, "x", 5), "budget");
  assert.equal(stopOf(MAX_FILE_BYTES + 1, "x", MAX_TOTAL_BYTES), "file cap");
  assert.equal(stopOf(MAX_FILE_BYTES * 2 + 1, "x.zst", 1), "file cap");
});

test("a compressed file spends its decoded bytes", () => {
  const compressed = zstdCompressSync(Buffer.from("abcdefghij"));
  const compressedFs = fileFs(() => compressed, compressed.length);

  const decoded = { remaining: 20 };
  assert.equal(
    readTranscript(compressedFs, "x.zst", decoded).text,
    "abcdefghij"
  );
  assert.equal(decoded.remaining, 10);

  const stopped = { remaining: 5 };
  assert.equal(readTranscript(compressedFs, "x.zst", stopped).stop, "budget");
  assert.equal(stopped.remaining, 0);
});

test("each compressed file that overflows the file cap spends one cap of the budget", () => {
  const overflowFs = {
    ...fileFs(() => Buffer.from("x")),
    decompress: () => {
      throw Object.assign(new Error("large"), { code: "ERR_BUFFER_TOO_LARGE" });
    },
  };

  const budget = { remaining: MAX_FILE_BYTES * 2 };
  const stop = () => readTranscript(overflowFs, "a.zst", budget).stop;

  assert.deepEqual(
    [stop(), stop(), stop()],
    ["file cap", "file cap", "budget"]
  );
  assert.equal(budget.remaining, 0);
});

test("transcript rows skip blank lines and yield undefined for a bad line", () => {
  const text = '{"a":1}\r\n\n  \nnot json\n[1]\n{"b":2}\n';

  assert.deepEqual(
    [...transcriptRows(text)],
    [{ a: 1 }, undefined, null, { b: 2 }]
  );
  assert.deepEqual([...transcriptRows("")], []);
});
