import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";

import { appendRecords } from "../../skills/dispatch/scripts/toolkit/ledger.ts";
import { textValue } from "../../skills/dispatch/scripts/toolkit/narrow.ts";
import { defined } from "../helpers/guards.ts";
import {
  rows,
  base,
  each,
  prepared,
  callerCommit,
  deliver,
  refused,
  hook,
  resolveInIntegration,
  unmerged,
  checked,
  noteSyncReview,
} from "./helpers/sync-fixture.ts";
import type { Repo } from "./helpers/sync-fixture.ts";
import { planSource } from "./helpers/toolkit-repo.ts";

// Plan variants: generated outputs that nobody edits by hand, and criteria that only a person settles.
const generatedSource = planSource.replace(
  "- Purpose: implements behavior.\n",
  [
    "- Purpose: implements behavior.",
    "#### [GENERATED] gen.txt",
    '- Command: `node -e "0"`',
    "- Inputs: src/file.ts",
    "#### [GENERATED] gen-two.txt",
    '- Command: `node -e "0"`',
    "- Inputs: src/file.ts",
    "",
  ].join("\n")
);

const generatedFiles = { ...base, "gen.txt": "gen\n", "gen-two.txt": "two\n" };

// The integration keeps a change as a commit of its own.
const repairInIntegration = async (r: Repo, files: Record<string, string>) => {
  for (const [name, content] of Object.entries(files)) {
    fs.writeFileSync(path.join(r.integration, name), content);
  }

  const fixed = await r.run(["worktree", "commit", "--reason", "fix"]);

  assert.equal(fixed.exit, 0, JSON.stringify(fixed));
};

const firstMerge = (r: Repo) => {
  const { data } = defined(rows(r, "synced")[0], "synced record");

  return textValue(data["merge"]);
};

// Each case builds its own repository, so the cases run concurrently.
describe("delivery after a sync", { concurrency: true }, () => {
  it("keeps an inspection ruling through a clean sync unless the caller changed the inspected file", async () => {
    const inspectPlan = planSource.replace(
      '  - Check: `node -e "process.exit(0)"`\n  - Evidence: check',
      "  - Evidence: inspect\n  - Review: artifact: other.txt; scenario: read the file; pass: it holds the agreed text"
    );

    await each(["uninspected", "inspected"], async (mode) => {
      const r = await prepared(base, inspectPlan);

      try {
        await appendRecords(
          r.session,
          {
            kind: "ruling",
            by: "orchestrator",
            key: "inspection-1",
            data: {
              subject: "inspection:SC1",
              ruling: "met",
              rationale: "read other.txt",
            },
          },
          r.deps
        );
        callerCommit(
          r,
          mode === "inspected"
            ? { "other.txt": "changed\n" }
            : { "second.txt": "changed\n" }
        );

        refused(await deliver(r), "checks-required");
        await checked(r);

        if (mode === "inspected") {
          refused(await deliver(r), "checks-required");

          return;
        }

        const landed = await deliver(r);

        assert.equal(landed.exit, 0, JSON.stringify(landed));
      } finally {
        r.cleanup();
      }
    });
  });

  it("owes the sync review after a sync only for paths that the plan does not mark GENERATED", async () => {
    await each(
      [
        "hand-edit-unstaged",
        "hand-edit-staged",
        "hook-changed",
        "last-unmerged-generated",
      ],
      async (mode) => {
        const r = await prepared(generatedFiles, generatedSource);

        try {
          await repairInIntegration(r, { "gen.txt": "integration\n" });
          callerCommit(
            r,
            mode === "last-unmerged-generated"
              ? { "gen.txt": "caller\n", "src/file.ts": "caller\n" }
              : { "gen.txt": "caller\n" }
          );
          refused(await deliver(r), "sync-conflict");

          if (mode === "last-unmerged-generated") {
            resolveInIntegration(r, { "src/file.ts": "resolved\n" });
            refused(await deliver(r), "sync-conflict");
            assert.deepEqual(unmerged(r), ["gen.txt"]);
          }

          resolveInIntegration(r, { "gen.txt": "regenerated\n" });

          if (mode.startsWith("hand-edit")) {
            fs.writeFileSync(path.join(r.integration, "other.txt"), "edited\n");
          }

          if (mode === "hand-edit-staged") {
            r.git(["add", "other.txt"], r.integration);
          }

          if (mode === "hook-changed") {
            hook(
              r,
              "pre-commit",
              "echo hooked > hooked.txt\ngit add hooked.txt"
            );
          }

          refused(await deliver(r), "checks-required");
          await checked(r);

          refused(await deliver(r), "sync-review-required");
          await noteSyncReview(r, r.session, firstMerge(r));

          const landed = await deliver(r);

          assert.equal(landed.exit, 0, JSON.stringify(landed));
        } finally {
          r.cleanup();
        }
      }
    );
  });
});
