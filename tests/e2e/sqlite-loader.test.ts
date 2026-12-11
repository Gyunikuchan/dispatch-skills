import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { describe, test } from "node:test";
import { pathToFileURL } from "node:url";

const loaderUrl = pathToFileURL(
  path.resolve(
    import.meta.dirname,
    "../../skills/dispatch/scripts/lib/sqlite.ts"
  )
).href;

const probe = `
import { getSqlite } from ${JSON.stringify(loaderUrl)};

const { DatabaseSync } = getSqlite();
new DatabaseSync(":memory:").close();

const sqliteError = new Error("SQLite is an experimental feature (error form)");
sqliteError.name = "ExperimentalWarning";

process.emitWarning("SQLite is an experimental feature (type string form)", "ExperimentalWarning");
process.emitWarning("SQLite is an experimental feature (options form)", { type: "ExperimentalWarning" });
process.emitWarning(sqliteError);
process.emitWarning("control experimental feature (not the database)", "ExperimentalWarning");
process.emitWarning("control sqlite deprecation", "DeprecationWarning");
`;

describe("shared sqlite loader", () => {
  test("hides only SQLite ExperimentalWarning output in a fresh process", () => {
    const run = spawnSync(
      process.execPath,
      ["--input-type=module", "--eval", probe],
      { encoding: "utf-8", windowsHide: true }
    );

    assert.equal(run.status, 0, run.stderr);

    const lines = run.stderr.split(/\r?\n/u);

    assert.deepEqual(
      lines.filter((line) => /ExperimentalWarning.*sqlite/iu.test(line)),
      []
    );
    assert.ok(
      lines.some((line) =>
        line.includes("ExperimentalWarning: control experimental feature")
      ),
      run.stderr
    );
    assert.ok(
      lines.some((line) =>
        line.includes("DeprecationWarning: control sqlite deprecation")
      ),
      run.stderr
    );
  });
});
