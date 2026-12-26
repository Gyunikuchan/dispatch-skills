import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";

import { nodeHostUsageFs } from "../../../../skills/dispatch/scripts/lib/usage/node-usage-fs.ts";

test("the node database port opens a file read-only and never creates a missing one", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "usage-db-"));
  t.after(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const missing = path.join(dir, "nested", "missing.db");

  assert.throws(() => nodeHostUsageFs.readDb(missing, () => 0), {
    code: "ENOENT",
  });
  assert.equal(fs.existsSync(missing), false);

  const file = path.join(dir, "store.db");
  new DatabaseSync(file).close();

  assert.throws(() => {
    nodeHostUsageFs.readDb(file, (db) => {
      db.exec("CREATE TABLE t (id INTEGER)");
    });
  }, /readonly/u);
});

test("node filesystem treats paths beneath regular files as absent", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "host-usage-"));
  const file = path.join(dir, "file");

  try {
    fs.writeFileSync(file, "x");
    assert.deepEqual(nodeHostUsageFs.list(path.join(file, "missing")), []);
    assert.equal(nodeHostUsageFs.stat(path.join(file, "missing")), null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
