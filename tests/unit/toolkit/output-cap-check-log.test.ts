import assert from "node:assert/strict";
import fs from "node:fs";
import { test } from "node:test";

import { SUMMARY_MAX_BYTES } from "../../../skills/dispatch/scripts/toolkit/output.ts";
import { planOf } from "../../helpers/artifacts.ts";
import {
  listOf,
  narrow,
  optional,
  text,
  withFields,
} from "../../helpers/guards.ts";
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

  try {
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

    const { output, value } = await expectCall(s.f, 0, ["check", "run"]);

    assert.equal(output.ok, true);
    assert.ok(Buffer.byteLength(output.summary) <= SUMMARY_MAX_BYTES);

    const { checks } = narrow(
      value,
      withFields({
        checks: listOf(withFields({ command: text, logPath: optional(text) })),
      })
    );

    // The five criteria name one command, which the plan lists once beside the contract command.
    assert.equal(checks.length, 2);

    for (const check of checks.filter((row) =>
      row.command.includes("repeat(")
    )) {
      assert.ok(
        fs.statSync(narrow(check.logPath, text)).size >= OUTPUT_BYTES,
        `${check.command} keeps its whole output`
      );
    }
  } finally {
    s.f.cleanup();
  }
});
