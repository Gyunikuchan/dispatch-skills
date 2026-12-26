import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import {
  compareBriefGoldens,
  writeBriefGoldens,
} from "../../scripts/brief-golden.ts";

test("a drifted, missing or stale golden fails the check by name until the goldens are written again", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "brief-golden-"));

  t.after(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const rendered = new Map([
    ["host.md", "# Host\n"],
    ["writer.md", "# Writer\n"],
    ["verifier.md", "# Verifier\n"],
  ]);

  writeBriefGoldens(dir, rendered);
  assert.deepEqual(compareBriefGoldens(dir, rendered), []);

  fs.appendFileSync(path.join(dir, "host.md"), "drift\n");
  fs.rmSync(path.join(dir, "writer.md"));
  fs.writeFileSync(path.join(dir, "stale.md"), "old\n");

  assert.deepEqual(
    compareBriefGoldens(dir, rendered).map(
      (error) => /(?<file>\w+\.md):/u.exec(error)?.groups?.["file"]
    ),
    ["host.md", "writer.md", "stale.md"]
  );

  writeBriefGoldens(dir, rendered);
  assert.deepEqual(compareBriefGoldens(dir, rendered), []);
});
