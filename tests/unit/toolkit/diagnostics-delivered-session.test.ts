import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";

import { measureRuns, parsePairs } from "../../../scripts/measure-runs.ts";
import { parseJson } from "../../../skills/dispatch/scripts/lib/json.ts";
import { main } from "../../../skills/dispatch/scripts/toolkit/cli.ts";
import {
  defined,
  listOf,
  narrow,
  numeric,
  readJson,
  text,
  withFields,
} from "../../helpers/guards.ts";
import { resumeSession } from "./helpers/resume-session.ts";

const PLAN = [
  "# Work",
  "",
  "## Task Map",
  "| ID | Title | Outcome | Prerequisites | Criteria |",
  "| --- | --- | --- | --- | --- |",
  "| T1 | File | Works | none | SC1 |",
  "",
  "## Proposed Changes",
  "### T1 — File",
  "#### [MODIFY] src/file.ts",
  "- Purpose: implements file.",
  "",
  "## Success Criteria",
  "",
  "- [SC1] File works",
  "",
  "<details>",
  "<summary>Verification fields (1)</summary>",
  "",
  "- [SC1]",
  "  - Changes: src/file.ts",
  '  - Check: `node -e "process.exit(0)"`',
  "  - Evidence: check",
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

// A one-task session that delivered its source: the integrated task, its evidence on the delivered tree and the landed delivery.
const deliveredSession = async () => {
  // NOTE: the run measure resolves the session folder with `realpath.native`, which the memory FS does not model, so this session lives on disk.
  const s = await resumeSession(PLAN, {}, false);

  await s.open();
  await s.launch("T1");
  await s.integrate("T1", await s.finish("T1"));

  const tree = await s.tree(s.integration);

  const rev = await s.git.run(["git", "rev-parse", "HEAD"], {
    cwd: s.integration,
  });

  const head = rev.stdout.trim();

  await s.evidence(tree);
  await s.add("integrate", {
    phase: "delivered",
    dest: { path: s.f.root, branch: "main" },
    from: head,
    source: head,
    noop: true,
  });

  return s;
};

test("report complete, diagnostics render and the run measure agree on a delivered session", async () => {
  const s = await deliveredSession();
  const { f } = s;

  try {
    const skill = path.join(f.root, "private-skill");

    fs.mkdirSync(skill, { recursive: true });
    fs.writeFileSync(
      path.join(skill, "config.local.jsonc"),
      JSON.stringify({ diagnostics: true })
    );
    f.deps.skillRoot = skill;

    const call = async (...args: string[]) => {
      f.lines.length = 0;

      const exit = await main([...args, "--session", f.session], f.deps);

      assert.equal(exit, 0, f.lines.join("\n"));

      return f.output();
    };

    // The model has no `--name-status` listing, so the walkthrough diff names the one file the task changed.
    s.git.fail((args) => args.includes("--name-status"), {
      exit: 0,
      stdout: "M\0src/file.ts\0",
    });

    const complete = await call("report", "complete");

    const completeValue = readJson(
      defined(complete.path),
      withFields({
        statuses: listOf(withFields({ criterion: text })),
      })
    );

    assert.ok(
      completeValue.statuses.some((status) => status.criterion === "contract")
    );

    await call("diagnostics", "render");

    const machineReadable = narrow(
      parseJson(
        fs.readFileSync(path.join(f.session, "diagnostics.json"), "utf-8")
      ),
      withFields({
        schemaVersion: numeric,
        provenance: withFields({
          verb: withFields({ state: text, value: text }),
        }),
      })
    );

    assert.equal(machineReadable.schemaVersion, 2);
    assert.deepEqual(machineReadable.provenance.verb, {
      state: "value",
      value: "implement",
    });

    const pairs = parsePairs({
      pairs: [
        {
          name: "delivered",
          sides: [
            {
              label: "current",
              session: f.session,
              host: "codex",
              reportComplete: path
                .relative(f.session, defined(complete.path))
                .split(path.sep)
                .join("/"),
            },
          ],
        },
      ],
    });

    const comparison = measureRuns(pairs, {
      baseDir: f.root,
      home: f.root,
      env: {},
      pricing: {
        path: "pricing.json",
        text: fs.readFileSync(
          path.resolve("skills/dispatch/references/pricing.json"),
          "utf-8"
        ),
      },
    });

    assert.deepEqual(
      comparison.pairs[0]?.sides[0]?.efficiency.verification?.criteria,
      [{ id: "SC1", state: "verified" }]
    );
  } finally {
    f.cleanup();
  }
});
