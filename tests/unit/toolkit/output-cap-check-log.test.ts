import assert from "node:assert/strict";
import fs from "node:fs";
import { test } from "node:test";

import { main } from "../../../skills/dispatch/scripts/toolkit/cli.ts";
import { SUMMARY_MAX_BYTES } from "../../../skills/dispatch/scripts/toolkit/output.ts";
import {
  defined,
  listOf,
  narrow,
  optional,
  readJson,
  text,
  withFields,
} from "../../helpers/guards.ts";
import { resumeSession } from "./helpers/resume-session.ts";

const IDS = Array.from({ length: 5 }, (_, i) => `SC${i + 1}`);
const OUTPUT_BYTES = 200_000;

const PLAN = [
  "# Work",
  "",
  "## Task Map",
  "| ID | Title | Outcome | Prerequisites | Criteria |",
  "| --- | --- | --- | --- | --- |",
  `| T1 | File | Works | none | ${IDS.join(", ")} |`,
  "",
  "## Proposed Changes",
  "### T1 — File",
  "#### [MODIFY] src/file.ts",
  "- Purpose: implements file.",
  "",
  "## Success Criteria",
  "",
  ...IDS.map((id) => `- [${id}] Works`),
  "",
  "<details>",
  `<summary>Verification fields (${IDS.length})</summary>`,
  "",
  ...IDS.flatMap((id) => [
    `- [${id}]`,
    "  - Changes: src/file.ts",
    `  - Check: \`node -e "process.stdout.write('x'.repeat(${OUTPUT_BYTES}))"\``,
    "  - Evidence: check",
  ]),
  "",
  "</details>",
  "",
  "## Agent Details",
  "",
  "<details>",
  "<summary>Worker constraints, automated tests & design traceability</summary>",
  "",
  "### Automated Tests & Seams",
  "- `node -e \"process.stdout.write('contract')\"`",
  "",
  "</details>",
  "",
].join("\n");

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

    s.f.lines.length = 0;

    const exit = await main(
      ["check", "run", "--session", s.f.session],
      s.f.deps
    );

    const output = s.f.output();

    assert.equal(exit, 0, s.f.lines.join("\n"));
    assert.equal(output.ok, true);
    assert.ok(Buffer.byteLength(output.summary) <= SUMMARY_MAX_BYTES);

    const { checks } = readJson(
      defined(output.path),
      withFields({
        checks: listOf(
          withFields({ criterion: text, logPath: optional(text) })
        ),
      })
    );

    assert.equal(checks.length, IDS.length + 1);

    for (const check of checks.filter((row) => row.criterion !== "contract")) {
      assert.ok(
        fs.statSync(narrow(check.logPath, text)).size >= OUTPUT_BYTES,
        `${check.criterion} keeps its whole output`
      );
    }
  } finally {
    s.f.cleanup();
  }
});
