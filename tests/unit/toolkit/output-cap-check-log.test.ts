import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";

import { foldLedger } from "../../../skills/dispatch/scripts/toolkit/ledger.ts";
import { SUMMARY_MAX_BYTES } from "../../../skills/dispatch/scripts/toolkit/output.ts";
import { rowsOf } from "../../../skills/dispatch/scripts/toolkit/records.ts";
import { planOf } from "../../helpers/artifacts.ts";
import { defined } from "../../helpers/guards.ts";
import { expectCall } from "../../helpers/session-call.ts";
import { resumeSession } from "./helpers/resume-session.ts";

const IDS = Array.from({ length: 5 }, (_, i) => `SC${i + 1}`);
const OUTPUT_BYTES = 200_000;

const PLAN = planOf(
  [{ id: "T1", title: "File", criteria: IDS, files: ["[MODIFY] src/file.ts"] }],
  {
    checks: [
      `node -e "process.stdout.write('x'.repeat(${OUTPUT_BYTES}))"`,
      "node -e \"process.stdout.write('contract')\"",
    ],
  }
);

test("a check run keeps the full 200 KB output of each check in its log file while the result stays small", async () => {
  const s = await resumeSession(PLAN);

  await s.open();

  // The model holds Git only, so every plan command prints its output through the shell stub.
  const gitRun = s.f.deps.run;

  s.f.deps.run = async (argv, options) => {
    if (argv[0] === "git") {
      return await gitRun(argv, options);
    }

    const printed = argv.join(" ").includes("repeat(");

    return {
      exit: 0,
      stdout: printed ? "x".repeat(OUTPUT_BYTES) : "contract",
      stderr: "",
    };
  };

  const { output } = await expectCall(s.f, 0, ["check", "run"]);

  assert.equal(output.ok, true);
  assert.ok(Buffer.byteLength(output.summary) <= SUMMARY_MAX_BYTES);

  const rows = rowsOf(foldLedger(s.f.session), "evidence");

  // The five criteria name one command, which the plan lists once beside the contract command.
  assert.equal(rows.length, 2);

  const large = defined(
    rows.find((row) => row.data.command.includes("repeat("))
  );

  assert.ok(
    fs.statSync(path.join(s.f.session, large.data.path)).size >= OUTPUT_BYTES
  );
});
