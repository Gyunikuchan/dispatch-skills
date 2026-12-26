import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { parseJson } from "../../../skills/dispatch/scripts/lib/json.ts";
import {
  capSummary,
  skeletonSummary,
  SUMMARY_MAX_BYTES,
  stepPrefix,
  summaryWithItems,
  writeResult,
} from "../../../skills/dispatch/scripts/toolkit/output.ts";
import { defined } from "../../helpers/guards.ts";

test("two results of one action keep a file each, so parallel calls never replace each other's result", () => {
  const session = fs.mkdtempSync(path.join(os.tmpdir(), "results-"));

  const files = ["first", "second"].map((name) =>
    writeResult(session, "ledger", "append", { name })
  );

  assert.deepEqual(
    files.map((file) => parseJson(fs.readFileSync(file, "utf-8"))),
    [{ name: "first" }, { name: "second" }]
  );
});

test("summary byte cap includes marker and preserves multibyte code points", () => {
  for (const text of [
    "a".repeat(SUMMARY_MAX_BYTES * 2),
    "a".repeat(SUMMARY_MAX_BYTES - 4) + "😀".repeat(600),
    "界".repeat(SUMMARY_MAX_BYTES),
  ]) {
    const summary = capSummary(text);
    assert.ok(Buffer.byteLength(summary) <= SUMMARY_MAX_BYTES);
    assert.ok(summary.endsWith("…"));
    assert.equal(Buffer.from(summary).toString("utf-8"), summary);
    assert.ok(text.startsWith(summary.slice(0, -1)));
  }
});

test("summary items keep totals and remaining count within the cap", () => {
  const head = `plan: 4 errors, 2 warnings; sha256:${"a".repeat(64)}`;
  assert.equal(summaryWithItems(head, []), head);

  const long = [
    ...Array.from(
      { length: 4 },
      (_, i) => `L${i} long-${i} ${"x".repeat(600)}`
    ),
    ...Array.from(
      { length: 4 },
      (_, i) => `L${i} multi-${i} ${"界".repeat(300)}`
    ),
  ];

  const summary = summaryWithItems(head, long);
  assert.ok(Buffer.byteLength(summary, "utf-8") <= SUMMARY_MAX_BYTES);
  assert.equal(capSummary(summary), summary);
  assert.equal(Buffer.from(summary, "utf-8").toString("utf-8"), summary);
  assert.ok(summary.startsWith(`${head}; first `));
  const shown = Number(defined(/; first (?<g1>\d): /u.exec(summary))[1]);

  const omitted = Number(
    defined(/; \+(?<g2>\d+) more in result$/u.exec(summary))[1]
  );

  assert.ok(shown >= 1 && shown <= 5);
  assert.equal(shown + omitted, long.length);
  assert.ok(summary.includes("…"));
  const short = Array.from({ length: 8 }, (_, i) => `L${i} short`);
  const shortSummary = summaryWithItems(head, short);
  assert.match(
    shortSummary,
    /; first 5: L0 short; L1 short; L2 short; L3 short; L4 short; \+3 more in result$/u
  );
});

const bytes = (value: string) => Buffer.byteLength(value, "utf-8");

test("skeleton summary keeps the whole skeleton tail and clips the message from its end", () => {
  const skeleton = {
    kind: "note",
    by: "orchestrator",
    key: "sync-review:abc123:1",
    data: { text: "" },
  };

  const tail = `; skeleton ${JSON.stringify(skeleton)}`;

  assert.equal(
    skeletonSummary("Sync merge abc123 needs a lite review", skeleton),
    `Sync merge abc123 needs a lite review${tail}`
  );

  for (const [label, message, step] of [
    ["ascii", `Sync merge abc123; ${"resolved src/x.ts, ".repeat(160)}`],
    [
      "stepped",
      `Sync merge abc123; ${"resolved src/x.ts, ".repeat(160)}`,
      "review",
    ],
    ["multibyte", `Sync merge abc123; ${"界".repeat(800)}`],
  ] as const) {
    const summary = skeletonSummary(message, skeleton, step);
    const reserve = step === undefined ? 0 : bytes(stepPrefix(step));

    assert.ok(summary.endsWith(`…${tail}`), label);
    assert.ok(summary.startsWith("Sync merge abc123; "), label);
    assert.ok(bytes(summary) + reserve <= SUMMARY_MAX_BYTES, label);
    // A clip never splits a code point and leaves no more than one code point of room unused.
    assert.equal(Buffer.from(summary, "utf-8").toString("utf-8"), summary);
    assert.ok(bytes(summary) + reserve > SUMMARY_MAX_BYTES - 3, label);
  }

  const exact = "m".repeat(
    SUMMARY_MAX_BYTES - bytes(stepPrefix("review")) - bytes(tail)
  );

  assert.equal(skeletonSummary(exact, skeleton, "review"), `${exact}${tail}`);
});

test("skeleton summary falls back to the plain cap when the skeleton alone exceeds the budget", () => {
  const skeleton = {
    kind: "note",
    data: { text: "x".repeat(SUMMARY_MAX_BYTES + 100) },
  };

  const message = "Sync merge abc123 needs a lite review";

  assert.equal(
    skeletonSummary(message, skeleton),
    capSummary(`${message}; skeleton ${JSON.stringify(skeleton)}`)
  );

  // A tail that leaves less room than the clip marker also falls back.
  const near = {
    data: {
      text: "y".repeat(
        SUMMARY_MAX_BYTES -
          2 -
          Buffer.byteLength('; skeleton {"data":{"text":""}}')
      ),
    },
  };

  assert.equal(
    skeletonSummary(message, near),
    capSummary(`${message}; skeleton ${JSON.stringify(near)}`)
  );
});
