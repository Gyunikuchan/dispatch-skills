import assert from "node:assert/strict";
import { test } from "node:test";
import { zstdCompressSync } from "node:zlib";

import { nodeHostUsageFs } from "../../../../skills/dispatch/scripts/lib/usage/node-usage-fs.ts";
import {
  readRoleTranscript,
  transcriptRows,
} from "../../../../skills/dispatch/scripts/lib/usage/read.ts";
import type { StoreRead } from "../../../../skills/dispatch/scripts/lib/usage/store.ts";
import { usageFs } from "../../../helpers/usage-fs.ts";

test("a compressed transcript gives its decoded bytes, and a missing zstd support or file its reason", () => {
  const fs = usageFs({ "x.zst": zstdCompressSync(Buffer.from("abc")) });
  const supported = { ...fs, decompress: nodeHostUsageFs.decompress };
  const result: StoreRead = { calls: [] };

  assert.equal(
    readRoleTranscript(supported, "x.zst", result, "host")?.toString(),
    "abc"
  );
  assert.equal(result.unavailable, undefined);

  readRoleTranscript(fs, "x.zst", result, "host");
  assert.equal(result.unavailable, "zstd unavailable");

  readRoleTranscript(fs, "gone", result, "host");
  assert.equal(result.unavailable, "read-error:ENOENT");
});

test("transcript rows skip blank lines and yield undefined for a bad line, from text and from bytes", () => {
  const text = '{"a":"é€😀"}\r\n\n  \nnot json\n[1]\n{"b":2}';
  const rows = [{ a: "é€😀" }, undefined, null, { b: 2 }];

  assert.deepEqual([...transcriptRows(text)], rows);
  assert.deepEqual([...transcriptRows(Buffer.from(text))], rows);
  assert.deepEqual([...transcriptRows(Buffer.alloc(0))], []);
});
