import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";

import { foldLedger } from "../../../skills/dispatch/scripts/toolkit/ledger.ts";
import { rowsOf } from "../../../skills/dispatch/scripts/toolkit/records.ts";
import {
  flag,
  narrow,
  listOf,
  text,
  withFields,
} from "../../helpers/guards.ts";
import {
  INTEGRATION_BRANCH,
  recordOpened,
  noOpVerification,
} from "../../helpers/ledger-setup.ts";
import { expectCall } from "../../helpers/session-call.ts";
import { sessionFixture } from "../../helpers/session-world.ts";
import { landed } from "./helpers/delivery-world.ts";
import type { World } from "./helpers/delivery-world.ts";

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

    await w.review();
    await w.evidence();

    const before = await callerState(w);
    const result = await w.deliverCli();

    assert.equal(result.reason, "verification-required");
    assert.deepEqual(await callerState(w), before);
    assert.equal(phases(w, "deliver-started").length, 0);
  });

  it("refuses review-required for a commit after the reviewed head that no record names", async () => {
    const { w } = await landed({ bound: true });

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
  });
});

const repair = async (w: World, content: string) => {
  await change(w, { "src/file.ts": content });
  await w.evidence();

  return await w.git(w.integration, "rev-parse", "HEAD");
};

const liteNote = async (w: World, ...commits: string[]) => {
  await w.add(
    "note",
    { text: `kind code; commits=${commits.join(",")}` },
    "fix-review-lite:code-integration:1:1",
    "orchestrator"
  );
};

const unaffected = async (w: World, commit: string) => {
  await w.add(
    "ruling",
    {
      subject: `late-fix:${commit}`,
      ruling: "unaffected",
      rationale: "the repair touches no proven behaviour",
    },
    `ruling:late-fix:${commit}`,
    "orchestrator"
  );
};

const recheckCovering = async (w: World, commit: string) => {
  const dir = path.join(w.session, "verification");

  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "report.txt"), "# Report\n");
  fs.writeFileSync(
    path.join(dir, "claims.json"),
    JSON.stringify({
      rows: [
        {
          id: "C1",
          req: "REQ-1",
          claim: "the file works",
          grade: "observed",
          action: "ran it",
          observed: "it worked",
          evidence: ["verification/report.txt"],
        },
      ],
    })
  );
  await w.add(
    "integrate",
    { phase: "verification-recheck", cycle: 2, head: commit, reason: "fix" },
    undefined,
    "orchestrator"
  );
  await w.add(
    "integrate",
    {
      phase: "verification",
      cycle: 2,
      outcome: "proved",
      head: commit,
      reason: "re-checked",
      open: [],
      covers: [commit],
      report: "verification/report.txt",
      claims: ["verification/claims.json"],
    },
    undefined,
    "orchestrator"
  );
};

const refusesThen = async (w: World, reason: string) => {
  const before = await callerState(w);
  const result = await w.deliverCli();

  assert.equal(result.reason, reason, JSON.stringify(result));
  assert.deepEqual(await callerState(w), before);
};

const stubTwoTreeMerge = (w: World) => {
  const { run } = w.f.deps;
  const file = path.join(w.root, "src/file.ts");

  w.f.deps.run = async (argv, options) => {
    if (argv[0] === "git" && argv[1] === "read-tree" && argv.includes("-m")) {
      fs.writeFileSync(file, "final\n");

      return { exit: 0, stdout: "", stderr: "" };
    }

    return await run(argv, options);
  };

  return file;
};

// The model holds no two-way `read-tree`, so a pass is the delivery reaching its caller write.
const delivers = async (w: World) => {
  let reached = false;

  w.f.deps.hook = (point) => {
    if (point === "deliver:before-apply") {
      reached = true;

      throw new Error("stop before the caller write");
    }
  };

  const result = await w.deliverCli();

  assert.ok(reached, JSON.stringify(result));
};

const withWorld = async (body: (w: World) => Promise<void>) => {
  const { w } = await landed({ bound: true });

  await body(w);
};

describe("worktree deliver sign-off orders on the Git model", () => {
  it("delivers when the lite note precedes the first proof at the fixed head", async () => {
    await withWorld(async (w) => {
      await w.review();

      const fix = await repair(w, "batched\n");

      await refusesThen(w, "fix-review-lite-required");
      await liteNote(w, fix);
      await refusesThen(w, "verification-required");
      await w.prove();
      await delivers(w);
    });
  });

  for (const [name, settle] of [
    ["a re-check that covers it", recheckCovering],
    ["an unaffected ruling", unaffected],
  ] as const) {
    it(`delivers a review fix after the proof once a note names it and ${name} settles it`, async () => {
      await withWorld(async (w) => {
        await w.prove();
        await w.review();

        const fix = await repair(w, "review fix\n");

        await refusesThen(w, "fix-review-lite-required");
        await liteNote(w, fix);
        await refusesThen(w, "verification-required");
        await settle(w, fix);
        await delivers(w);
      });
    });
  }

  for (const proofAfter of [false, true]) {
    it(`refuses a fix of the lite pass until it is settled, with the proof recorded ${proofAfter ? "after it at the older head" : "before it"}`, async () => {
      await withWorld(async (w) => {
        await w.review();

        const reviewFix = await repair(w, "batched\n");

        if (!proofAfter) {
          await w.prove();
        }

        const liteFix = await repair(w, "lite pass\n");

        if (proofAfter) {
          await w.add(
            "integrate",
            noOpVerification(reviewFix),
            undefined,
            "orchestrator"
          );
        }

        await liteNote(w, reviewFix, liteFix);
        await refusesThen(w, "verification-required");
        await unaffected(w, liteFix);
        await delivers(w);
      });
    });
  }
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

      // No earlier write exists, so a restore would drop the caller's own edit.
      if (expected === undefined) {
        assert.doesNotMatch(result.summary ?? "", /git restore/u);
        assert.match(result.summary ?? "", /commit, stash or move/u);
      }

      const after = await callerState(w);

      assert.equal(after.head, before.head);
      assert.equal(after.branch, before.branch);

      if (!mode.startsWith("late-")) {
        assert.deepEqual(after, before);
      }

      assert.equal(phases(w, "delivered").length, 0);
    });
  }
});

describe("worktree deliver caller-dirty advice on the Git model", () => {
  it("names no restore command on the first write after a reopened delivery", async () => {
    await withWorld(async (w) => {
      // The Git model holds no reopen, so its record follows a delivery that left the source ref.
      const source = await w.deliver();

      await w.setRef(SOURCE_REF, source);
      await w.setRef("refs/heads/main", source);
      await w.add("integrate", {
        phase: "reopened",
        from: source,
        to: source,
        head: source,
        merge: source,
        included: [],
      });
      await change(w, { "src/file.ts": "follow-up\n" });
      await unaffected(w, await w.git(w.integration, "rev-parse", "HEAD"));
      await w.review(2);
      await w.prove();
      fs.writeFileSync(path.join(w.root, "src/file.ts"), "caller");

      const refused = await w.deliverCli();

      assert.equal(refused.reason, "caller-dirty", JSON.stringify(refused));
      assert.doesNotMatch(refused.summary ?? "", /git restore/u);
    });
  });

  it("names the restore command for the paths of a stale write alone", async () => {
    await withWorld(async (w) => {
      // The first delivery records its start and stops, so `src/file.ts` may hold its write.
      await w.review();
      await w.prove();
      await delivers(w);
      await change(w, { "new-file": "new\n" });
      await unaffected(w, await w.git(w.integration, "rev-parse", "HEAD"));
      await w.review(2);
      await w.evidence();
      delete w.f.deps.hook;
      fs.writeFileSync(path.join(w.root, "src/file.ts"), "caller");
      fs.writeFileSync(path.join(w.root, "new-file"), "caller");

      const refused = await w.deliverCli();

      assert.equal(refused.reason, "caller-dirty", JSON.stringify(refused));
      assert.match(
        refused.summary ?? "",
        /restore src\/file\.ts with git restore/u
      );
      assert.match(refused.summary ?? "", /commit, stash or move new-file/u);
    });
  });
});

const SOURCE_REF = "refs/dispatch/test/delivered-source";

const keepsIntegration = async (w: World) => {
  await w.cleanup();
  assert.ok(fs.existsSync(w.integration));
  assert.ok(await w.has(`refs/heads/${INTEGRATION_BRANCH}`));
};

describe("worktree deliver records on the Git model", () => {
  it("records a same-tree integration as a no-op, retains its source and makes no commit", async () => {
    await withWorld(async (w) => {
      await change(w, { "src/file.ts": "initial\n" });
      await w.review();
      await w.prove();
      fs.writeFileSync(path.join(w.root, "src/file.ts"), "caller edit");

      const source = await w.git(w.integration, "rev-parse", "HEAD");
      const before = await callerState(w);

      const { value: printed } = await w.deliverCli();

      const first = narrow(
        printed,
        withFields({
          commit: text,
          committed: flag,
          noop: flag,
          paths: listOf(text),
          source: text,
        })
      );

      assert.deepEqual(first, {
        ...first,
        commit: w.base,
        committed: false,
        noop: true,
        paths: [],
        source,
      });
      assert.deepEqual(await callerState(w), before);

      await w.deliverCli();
      assert.deepEqual(
        rowsOf(foldLedger(w.session), "integrate", "delivered").map(
          ({ data }) => data.noop
        ),
        [true]
      );
      assert.equal(phases(w, "committed").length, 0);

      await w.cleanup();
      assert.ok(!(await w.has(`refs/heads/${INTEGRATION_BRANCH}`)));
      assert.equal(await w.ref(SOURCE_REF), source);
    });
  });

  it("refuses to move a source ref that the integration does not descend from", async () => {
    await withWorld(async (w) => {
      await w.review();
      await w.prove();

      const tree = await w.git(w.root, "rev-parse", "HEAD^{tree}");

      const unrelated = await w.git(
        w.root,
        "commit-tree",
        tree,
        "-m",
        "unrelated"
      );

      await w.setRef(SOURCE_REF, unrelated);
      await refusesThen(w, "recovery-blocked");
      assert.equal(await w.ref(SOURCE_REF), unrelated);
      await keepsIntegration(w);
    });
  });

  it("refuses a source that changed after its delivery landed", async () => {
    await withWorld(async (w) => {
      await w.deliver();
      await change(w, { "src/file.ts": "later\n" });
      await refusesThen(w, "reopen-required");
      await keepsIntegration(w);
    });
  });

  it("refuses post-apply and post-delivered caller mutations without recording delivered on a failed requireApplied", async () => {
    await withWorld(async (w) => {
      await change(w, { "src/file.ts": "final\n" });
      await w.review();
      await w.prove();
      const file = stubTwoTreeMerge(w);

      w.f.deps.hook = (point) => {
        if (point === "deliver:after-apply") {
          fs.writeFileSync(file, "tampered-after-apply\n");
        }
      };

      const result = await w.deliverCli();

      assert.equal(result.reason, "caller-dirty", JSON.stringify(result));
      assert.equal(phases(w, "delivered").length, 0);
    });

    await withWorld(async (w) => {
      await change(w, { "src/file.ts": "final\n" });
      await w.review();
      await w.prove();
      const file = stubTwoTreeMerge(w);

      w.f.deps.hook = (point) => {
        if (point === "deliver:after-delivered") {
          fs.writeFileSync(file, "tampered-after-delivered\n");
        }
      };

      const result = await w.deliverCli();

      assert.equal(
        result.reason,
        "delivered-content-changed",
        JSON.stringify(result)
      );
      assert.equal(phases(w, "delivered").length, 1);
      assert.equal(phases(w, "committed").length, 0);
    });
  });

  it("finishes a started delivery without a new pass of the gates", async () => {
    await withWorld(async (w) => {
      await w.review();
      await w.prove();
      await delivers(w);
      await w.add(
        "integrate",
        {
          phase: "verification-recheck",
          cycle: 2,
          head: await w.git(w.integration, "rev-parse", "HEAD"),
          reason: "re-check",
        },
        undefined,
        "orchestrator"
      );
      await delivers(w);
      assert.equal(phases(w, "deliver-started").length, 1);
    });
  });
});

describe("worktree close", () => {
  it("records nothing until an integration is open, so status keeps the real next step", async () => {
    const f = sessionFixture({ memory: true });

    const close = async () => {
      const { value } = await expectCall(f, 0, [
        "worktree",
        "close",
        "--reason",
        "stop",
      ]);

      return JSON.stringify(value);
    };

    const kinds = () =>
      foldLedger(f.session).records.map((record) => record.kind);

    assert.match(await close(), /"closed":false/u);
    assert.deepEqual(kinds(), []);

    await recordOpened(f, "a".repeat(40));

    assert.match(await close(), /"closed":true/u);
    assert.deepEqual(kinds(), ["integrate", "integrate"]);
  });
});
