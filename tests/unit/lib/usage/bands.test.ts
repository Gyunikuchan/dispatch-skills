import assert from "node:assert/strict";
import { test } from "node:test";

import {
  boundModels,
  foldRows,
} from "../../../../skills/dispatch/scripts/lib/usage/bands.ts";
import type { UsageRow } from "../../../../skills/dispatch/scripts/toolkit/domain/host-calls.ts";
import { defined } from "../../../helpers/guards.ts";

const row = (over: Partial<UsageRow> = {}) => ({
  model: "claude-sonnet-4-5",
  effort: "high",
  role: "host" as const,
  depth: 0,
  atMs: 1000,
  input: 10,
  output: 5,
  ...over,
});

test("band fold: prompt-size edges take lower band and split fields stay out of totals", () => {
  const edges: [counters: Partial<UsageRow>, band: string][] = [
    [{ input: 0 }, "le100k"],
    [{ input: 60_000, cacheRead: 30_000, cacheWrite: 10_000 }, "le100k"],
    [{ input: 60_001, cacheRead: 30_000, cacheWrite: 10_000 }, "le200k"],
    [{ input: 200_000 }, "le200k"],
    [{ input: 200_001 }, "le272k"],
    [{ input: 272_000 }, "le272k"],
    [{ input: 272_001 }, "gt272k"],
  ];

  for (const [counters, band] of edges) {
    const { bands } = defined(
      foldRows([row(counters)]).models["claude-sonnet-4-5#high"]
    );

    assert.deepEqual(
      Object.keys(defined(bands)),
      [band],
      JSON.stringify(counters)
    );
  }

  const folded = foldRows([
    row({
      input: 90_000,
      output: 10,
      cacheWrite: 10_000,
      cacheWrite5m: 6000,
      cacheWrite1h: 4000,
      reasoning: 3,
    }),
    row({
      input: 150_000,
      output: 20,
      cacheRead: 10_000,
      cacheWrite: 5000,
      cacheWrite5m: 5000,
      reasoning: 7,
    }),
  ]);

  assert.deepEqual(folded.total, {
    input: 240_000,
    output: 30,
    cacheRead: 10_000,
    cacheWrite: 15_000,
    cacheWrite5m: 11_000,
    cacheWrite1h: 4000,
    reasoning: 10,
  });

  const entry = folded.models["claude-sonnet-4-5#high"];
  assert.ok(entry);
  assert.deepEqual(entry.bands, {
    le100k: {
      input: 90_000,
      output: 10,
      cacheWrite: 10_000,
      cacheWrite5m: 6000,
      cacheWrite1h: 4000,
      reasoning: 3,
    },
    le200k: {
      input: 150_000,
      output: 20,
      cacheRead: 10_000,
      cacheWrite: 5000,
      cacheWrite5m: 5000,
      reasoning: 7,
    },
  });
});

test("key bound: keeps 32 largest keys and merges overflow and existing other into other", () => {
  const input: Record<
    string,
    {
      input: number;
      output: number;
      bands?: { le100k: { input: number; output: number } };
    }
  > = {};

  for (let i = 1; i <= 34; i += 1) {
    const key = `m${String(i).padStart(2, "0")}#high`;
    const tokens = i <= 4 ? 10 : i * 100;
    input[key] = {
      input: tokens,
      output: 0,
      bands: { le100k: { input: tokens, output: 0 } },
    };
  }

  input["other"] = { input: 5, output: 1 };

  const bounded = boundModels(input);
  const keys = Object.keys(bounded);
  assert.equal(keys.length, 33);
  assert.ok(keys.includes("other"));
  // m01..m04 all tied at 10, smallest -> m01 and m02 merge first (ascending key order), m03 and m04 remain
  assert.equal("m01#high" in bounded, false);
  assert.equal("m02#high" in bounded, false);
  assert.equal("m03#high" in bounded, true);
  assert.equal("m04#high" in bounded, true);
  assert.deepEqual(bounded["other"], { input: 25, output: 1 });
  assert.equal("bands" in bounded["other"], false);
});
