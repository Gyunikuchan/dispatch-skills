import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import { earlierRuns } from "../../../skills/dispatch/scripts/toolkit/diagnostics-compare.ts";
import { serializeDiagnostics } from "../../../skills/dispatch/scripts/toolkit/domain/diagnostics-json.ts";
import { memoryFs } from "../../helpers/memory-fs.ts";

const ROOT = path.resolve("virtual-earlier-runs");
const RUN = { verb: "implement", startedAt: "2026-05-10T12:00:00.000Z" };
const { schemaVersion } = serializeDiagnostics({ truncated: true });

interface Stored {
  cost?: { low: number; high: number } | { state: "unavailable" };
  spanMs?: number;
  verb?: string;
  startedAt?: string;
  costPartial?: boolean;
  schemaVersion?: number;
  truncated?: boolean;
}

const sessionDir = (name: string) => path.join(ROOT, `20260501T0000Z-${name}`);

const writeText = (name: string, text: string) => {
  fs.mkdirSync(sessionDir(name), { recursive: true });
  fs.writeFileSync(path.join(sessionDir(name), "diagnostics.json"), text);
};

const writeReport = (name: string, stored: Stored = {}) => {
  writeText(
    name,
    JSON.stringify({
      schemaVersion: stored.schemaVersion ?? schemaVersion,
      truncated: stored.truncated ?? false,
      provenance: {
        startedAt: {
          state: "value",
          value: stored.startedAt ?? "2026-05-01T08:00:00.000Z",
        },
      },
      summary: {
        verb: { state: "value", value: stored.verb ?? RUN.verb },
        cost: stored.cost ?? { low: 1, high: 1 },
        costPartial: stored.costPartial ?? false,
        captureSpanMs: { state: "exact", value: stored.spanMs ?? 1000 },
      },
    })
  );
};

test("earlier runs of a verb give their medians, and only comparable reports count", (t) => {
  t.after(memoryFs(ROOT));

  const compare = () => earlierRuns(sessionDir("current"), RUN);

  assert.deepEqual(compare(), { state: "too few", count: 0 });

  // The low and the high medians come from different reports.
  writeReport("first", { cost: { low: 1, high: 9 }, spanMs: 300 });
  writeReport("second", {
    cost: { low: 2, high: 3 },
    spanMs: 100,
    costPartial: true,
  });
  writeReport("current");
  writeReport("later", { startedAt: "2026-05-11T08:00:00.000Z" });
  writeReport("same-start", { startedAt: RUN.startedAt });
  writeReport("other-verb", { verb: "design" });
  writeReport("older-schema", { schemaVersion: schemaVersion - 1 });
  writeReport("cut", { truncated: true });
  writeReport("no-cost", { cost: { state: "unavailable" } });
  writeText("corrupt", '{"schemaVersion":');
  writeText("empty", JSON.stringify({ schemaVersion }));
  fs.mkdirSync(sessionDir("no-report"), { recursive: true });

  assert.deepEqual(compare(), { state: "too few", count: 2 });

  writeReport("third", { cost: { low: 7, high: 8 }, spanMs: 200 });

  assert.deepEqual(compare(), {
    state: "compared",
    count: 3,
    partial: 1,
    cost: { low: 2, high: 8 },
    spanMs: 200,
  });
});
