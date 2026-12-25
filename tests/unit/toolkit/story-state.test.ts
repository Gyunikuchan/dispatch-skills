import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";

import { readManifest } from "../../../skills/dispatch/scripts/lib/session.ts";
import { foldLedger } from "../../../skills/dispatch/scripts/toolkit/ledger.ts";
import { storyState } from "../../../skills/dispatch/scripts/toolkit/story-state.ts";
import { openIntegration } from "./helpers/integration-git.ts";
import { append, reportFixture, reportPlan } from "./helpers/report-fixture.ts";

const story = (lines: string) =>
  JSON.stringify({
    title: "A title",
    outcome: "An outcome.",
    why: { text: "A reason" },
    ideas: [
      {
        title: "An idea",
        before: "Old",
        after: "New",
        code: [{ path: "src/task-1.ts", lines }],
        proof: [{ refs: ["A1.1"], text: "It works" }],
      },
    ],
    risks: [{ text: "A risk", effect: "An effect" }],
    undo: { text: "Revert it" },
    checks: [{ title: "Try", why: "To see" }],
  });

test("the story of a landed session is missing, then invalid, then valid against the diff and the claims", async () => {
  const f = await reportFixture(reportPlan(1));
  const { checkout, head } = await openIntegration(f);

  fs.writeFileSync(path.join(f.session, "report.txt"), "report\n");
  fs.writeFileSync(
    path.join(f.session, "claims.json"),
    JSON.stringify({
      rows: [
        {
          id: "A1.1",
          req: "REQ-1",
          claim: "It works",
          grade: "not proved",
          reason: "no browser",
        },
      ],
    })
  );

  await append(f, {
    kind: "integrate",
    by: "orchestrator",
    data: {
      phase: "verification",
      cycle: 1,
      head,
      reason: "cycle 1",
      open: [],
      report: "report.txt",
      claims: ["claims.json"],
    },
  });

  const ctx = {
    session: f.session,
    manifest: readManifest(f.session),
    deps: f.deps,
  };

  const state = async (at: string | null) =>
    await storyState(ctx, foldLedger(f.session), at);

  const file = path.join(f.session, "report.story.json");

  const missing = await state(checkout);
  assert.equal(missing.state, "missing");
  assert.equal(missing.path, file);
  assert.deepEqual(
    missing.files.map((entry) => entry.path),
    ["src/task-1.ts"]
  );

  fs.writeFileSync(file, story("7"));
  const invalid = await state(checkout);
  assert.equal(invalid.state, "invalid");
  assert.deepEqual(
    invalid.problems.map(({ part }) => part),
    ["ideas[0].code[0].lines"]
  );

  fs.writeFileSync(file, story("1"));
  const valid = await state(checkout);
  assert.equal(valid.state, "valid");
  assert.equal(valid.story?.title, "A title");

  fs.writeFileSync(file, story("7"));
  const landed = await state(null);
  assert.equal(landed.state, "valid");
  assert.deepEqual(landed.files, []);
});
