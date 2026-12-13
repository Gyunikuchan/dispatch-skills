import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";

import { foldLedger } from "../../../skills/dispatch/scripts/toolkit/ledger.ts";
import { landed } from "./helpers/delivery-world.ts";
import type { World } from "./helpers/delivery-world.ts";

/** The caller checkout as a refusal must leave it. */
const callerState = async (w: World) => {
  const read = (file: string) =>
    fs.existsSync(path.join(w.root, file)) &&
    fs.statSync(path.join(w.root, file)).isFile()
      ? fs.readFileSync(path.join(w.root, file), "utf-8")
      : null;

  return {
    head: await w.git(w.root, "rev-parse", "HEAD"),
    branch: await w.git(w.root, "symbolic-ref", "--short", "HEAD"),
    file: read("src/file.ts"),
    added: read("new-file"),
  };
};

const phases = (w: World, phase: string) =>
  foldLedger(w.session).records.filter(
    (record) => record.kind === "integrate" && record.data.phase === phase
  );

/** An integration change as `worktree commit` leaves it: the files, one commit and its fix record. */
const change = async (w: World, files: Record<string, string>) => {
  for (const [name, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(w.integration, name)), {
      recursive: true,
    });
    fs.writeFileSync(path.join(w.integration, name), content);
  }

  await w.add("integrate", {
    phase: "fix",
    commit: w.model.commit(w.integration, "add"),
    reason: "add",
  });
};

describe("worktree deliver gates on the Git model", () => {
  it("refuses an absent verification outcome before caller writes", async () => {
    const { w } = await landed({ bound: true });

    try {
      await w.review();
      await w.evidence();

      const before = await callerState(w);
      const result = await w.deliverCli();

      assert.equal(result.reason, "verification-required");
      assert.deepEqual(await callerState(w), before);
      assert.equal(phases(w, "deliver-started").length, 0);
    } finally {
      w.f.cleanup();
    }
  });

  it("refuses review-required for a commit after the reviewed head that no record names", async () => {
    const { w } = await landed({ bound: true });

    try {
      await change(w, { "src/file.ts": "changed\n" });
      await w.review();
      await w.prove();

      // A commit made outside the toolkit leaves no fix record.
      fs.writeFileSync(path.join(w.integration, "src/file.ts"), "stray\n");

      const stray = w.model.commit(w.integration, "stray");
      const before = await callerState(w);
      const result = await w.deliverCli();

      assert.equal(result.exit, 4, JSON.stringify(result));
      assert.equal(result.reason, "review-required");
      assert.ok(result.summary.includes(stray), result.summary);
      assert.deepEqual(await callerState(w), before);
      assert.equal(phases(w, "deliver-started").length, 0);
    } finally {
      w.f.cleanup();
    }
  });
});

describe("worktree deliver refusals on the Git model", () => {
  const modes = [
    "tracked-edit",
    "untracked",
    "ignored",
    "ancestor",
    "descendant",
    "other-branch",
    "sparse",
    "late-edit",
    "late-untracked",
  ];

  for (const mode of modes) {
    it(`delivery refuses ${mode} caller state and keeps the caller unchanged`, async () => {
      const { w } = await landed({ bound: true });

      try {
        const nested = mode === "descendant";

        await change(w, {
          [nested ? "new-file/child" : "new-file"]: "new",
          "src/file.ts": "final\n",
        });
        await w.review();
        await w.prove();

        const file = path.join(w.root, "src/file.ts");

        if (mode === "tracked-edit") {
          fs.writeFileSync(file, "caller");
        }

        if (mode === "untracked" || mode === "ignored" || nested) {
          fs.writeFileSync(path.join(w.root, "new-file"), "caller");
        }

        if (mode === "ignored") {
          w.ignored.push("new-file");
        }

        if (mode === "ancestor") {
          fs.mkdirSync(path.join(w.root, "new-file"));
          fs.writeFileSync(path.join(w.root, "new-file/child"), "caller");
        }

        if (mode === "other-branch") {
          await w.git(w.root, "branch", "other");
          await w.git(w.root, "symbolic-ref", "HEAD", "refs/heads/other");
        }

        if (mode === "sparse") {
          await w.git(w.root, "config", "core.sparseCheckout", "true");
        }

        w.f.deps.hook = (point) => {
          if (point !== "deliver:before-apply") {
            return;
          }

          if (mode === "late-edit") {
            fs.writeFileSync(file, "late");
          }

          if (mode === "late-untracked") {
            fs.writeFileSync(path.join(w.root, "new-file"), "late");
          }
        };

        const before = await callerState(w);
        const result = await w.deliverCli();

        const expected = {
          "other-branch": "caller-moved",
          sparse: "unsupported-sparse",
        }[mode];

        assert.equal(result.exit, 4, JSON.stringify(result));
        assert.equal(result.reason, expected ?? "caller-dirty");

        const after = await callerState(w);

        assert.equal(after.head, before.head);
        assert.equal(after.branch, before.branch);

        if (!mode.startsWith("late-")) {
          assert.deepEqual(after, before);
        }

        assert.equal(phases(w, "delivered").length, 0);
      } finally {
        w.f.cleanup();
      }
    });
  }
});
