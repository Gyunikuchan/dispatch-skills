import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";

import type { JsonValue } from "../../skills/dispatch/scripts/lib/json.ts";
import { appendRecords } from "../../skills/dispatch/scripts/toolkit/ledger-append.ts";
import { foldLedger } from "../../skills/dispatch/scripts/toolkit/ledger.ts";
import { defined, narrow } from "../helpers/guards.ts";
import {
  assertMatchesSource,
  caller,
  change,
  deliverGuard,
  each,
  prepared,
  ref,
  rows,
} from "./helpers/deliver-fixture.ts";
import type { Repo } from "./helpers/deliver-fixture.ts";
import { DELIVER, toolkitRepo } from "./helpers/toolkit-repo.ts";

describe("toolkit delivery and cleanup", () => {
  it("delivery lands the verified tree as one caller commit and retains the source ref", async () => {
    const { r, writer } = await prepared();

    try {
      const from = r.git(["rev-parse", "HEAD"]);

      const source = await change(r);

      const dirty = Buffer.from([1, 2, 0, 255, 13, 10]);

      fs.writeFileSync(path.join(r.root, "keep.txt"), dirty);
      fs.writeFileSync(path.join(r.root, "scratch"), "scratch");
      fs.writeFileSync(path.join(r.root, "ignored"), "ignored");

      const before = caller(r);

      const first = await r.run(DELIVER);

      assert.equal(first.exit, 0, JSON.stringify(first));

      const firstValue = narrow(first.value, deliverGuard);

      assert.equal(firstValue.source, source);
      assert.equal(firstValue.from, from);
      assert.equal(firstValue.ref, ref);
      assert.equal(firstValue.committed, true);

      const commit = r.git(["rev-parse", "HEAD"]);

      assert.equal(firstValue.commit, commit);
      assert.equal(r.git(["rev-parse", "HEAD^"]), from);
      assert.equal(
        r.git(["rev-parse", "HEAD^{tree}"]),
        r.git(["rev-parse", `${source}^{tree}`])
      );
      assert.equal(caller(r).branch, before.branch);
      assert.deepEqual(fs.readFileSync(path.join(r.root, "keep.txt")), dirty);
      assert.equal(r.git(["rev-parse", ref]), source);
      assertMatchesSource(r, from, source);
      assert.equal(r.git(["diff", "--cached", "--name-only"]), "");
      assert.equal(r.git(["diff", "--name-only"]), "keep.txt");
      assert.equal(r.git(["rev-parse", "HEAD"], r.integration), source);

      if (process.platform !== "win32") {
        let executable = false;

        try {
          fs.accessSync(path.join(r.root, "exec.sh"), fs.constants.X_OK);
          executable = true;
        } catch {
          executable = false;
        }

        assert.equal(executable, true);
      }

      assert.equal(
        fs.readFileSync(path.join(r.root, "scratch"), "utf-8"),
        "scratch"
      );
      assert.equal(
        fs.readFileSync(path.join(r.root, "ignored"), "utf-8"),
        "ignored"
      );

      const started = defined(rows(r, "deliver-started")[0], "started").data;

      const done = defined(rows(r, "delivered")[0], "done").data;

      assert.deepEqual(Object.keys(started).toSorted(), [
        "dest",
        "from",
        "phase",
        "source",
      ]);
      assert.deepEqual(Object.keys(done).toSorted(), [
        "dest",
        "from",
        "phase",
        "source",
      ]);
      assert.deepEqual(defined(rows(r, "committed")[0], "committed").data, {
        phase: "committed",
        commit,
        source,
      });

      fs.writeFileSync(path.join(r.root, "src/file.ts"), "later edit");
      fs.unlinkSync(path.join(r.root, "bin/blob.bin"));

      const recorded = foldLedger(r.session).records.length;

      const again = await r.run(DELIVER);

      assert.equal(again.exit, 0);

      const againValue = narrow(again.value, deliverGuard);

      assert.equal(againValue.committed, false);
      assert.equal(againValue.commit, commit);
      assert.equal(r.git(["rev-parse", "HEAD"]), commit);
      assert.equal(
        fs.readFileSync(path.join(r.root, "src/file.ts"), "utf-8"),
        "later edit"
      );
      assert.equal(rows(r, "delivered").length, 1);
      // A repeat delivery returns the recorded identities and appends no record.
      assert.equal(foldLedger(r.session).records.length, recorded);

      const unowned = path.join(r.root, "outside");

      r.git(["worktree", "add", "--detach", unowned, "HEAD"]);

      const beforeCleanup = caller(r);

      const cleaned = await r.run(["worktree", "cleanup"]);

      assert.equal(cleaned.exit, 0);
      assert.deepEqual(caller(r), beforeCleanup);
      assert.ok(!fs.existsSync(writer));
      assert.ok(!fs.existsSync(r.integration));
      assert.ok(fs.existsSync(unowned));
      assert.equal(
        r.git(["branch", "--list", "dispatch/test/integration"]),
        ""
      );
      assert.equal(r.git(["rev-parse", ref]), source);
      assert.equal(
        r.git(["rev-parse", "--verify", `${source}^{commit}`]),
        source
      );
    } finally {
      r.cleanup();
    }
  });

  it("delivery of a same-tree integration records a no-op, retains the source ref and makes no commit", async () => {
    const r = await toolkitRepo();

    try {
      await r.level();

      const checked = await r.run(["check", "run"]);

      assert.equal(checked.exit, 0);

      const from = r.git(["rev-parse", "HEAD"]);

      r.git(["commit", "--allow-empty", "-m", "internal empty"], r.integration);

      const source = r.git(["rev-parse", "HEAD"], r.integration);

      fs.writeFileSync(path.join(r.root, "src/file.ts"), "caller edit");

      const before = caller(r);

      const first = await r.run(DELIVER);

      assert.equal(first.exit, 0, JSON.stringify(first));

      const firstValue = narrow(first.value, deliverGuard);

      assert.equal(firstValue.noop, true);
      assert.equal(firstValue.committed, false);
      assert.equal(firstValue.commit, from);
      assert.equal(firstValue.source, source);
      assert.equal(firstValue.from, from);
      assert.deepEqual(firstValue.paths, []);
      assert.deepEqual(caller(r), before);
      assert.equal(
        fs.readFileSync(path.join(r.root, "src/file.ts"), "utf-8"),
        "caller edit"
      );
      assert.equal(r.git(["rev-parse", ref]), source);
      assert.equal(
        defined(rows(r, "delivered")[0], "delivered").data.noop,
        true
      );

      const repeat = await r.run(DELIVER);

      assert.equal(narrow(repeat.value, deliverGuard).committed, false);
      assert.equal(rows(r, "delivered").length, 1);
      assert.equal(rows(r, "committed").length, 0);

      const cleaned = await r.run(["worktree", "cleanup"]);

      assert.equal(cleaned.exit, 0);
      assert.equal(r.git(["rev-parse", ref]), source);
      assert.equal(
        r.git(["branch", "--list", "dispatch/test/integration"]),
        ""
      );
    } finally {
      r.cleanup();
    }
  });

  it("delivery recovery blocks a conflicting source ref and a source that changed after landing", async () => {
    await each(["conflicting-ref", "changed-completed"], async (mode) => {
      const { r } = await prepared();

      try {
        // An unrelated commit is not an ancestor of the source, so the ref cannot move forward.
        const unrelated = r.git([
          "commit-tree",
          "-m",
          "unrelated",
          "4b825dc642cb6eb9a060e54bf8d69288fbee4904",
        ]);

        if (mode === "conflicting-ref") {
          r.git(["update-ref", ref, unrelated]);
        }

        if (mode === "changed-completed") {
          const delivered = await r.run(DELIVER);

          assert.equal(delivered.exit, 0);
          fs.writeFileSync(path.join(r.integration, "src/file.ts"), "later");

          const committed = await r.run([
            "worktree",
            "commit",
            "--reason",
            "later",
          ]);

          assert.equal(committed.exit, 0);
        }

        const before = caller(r);

        const bytes = fs.readFileSync(path.join(r.root, "src/file.ts"));

        const retry = await r.run(DELIVER);

        assert.equal(retry.exit, 4, mode + JSON.stringify(retry));
        assert.equal(retry.output.reason, "recovery-blocked");
        assert.deepEqual(caller(r), before);
        assert.deepEqual(
          fs.readFileSync(path.join(r.root, "src/file.ts")),
          bytes
        );

        if (mode === "conflicting-ref") {
          assert.equal(r.git(["rev-parse", ref]), unrelated);
        }

        await r.run(["worktree", "cleanup"]);
        assert.ok(fs.existsSync(r.integration));
        assert.ok(r.git(["branch", "--list", "dispatch/test/integration"]));
      } finally {
        r.cleanup();
      }
    });
  });
});

// SECTION: coverage gate over saved code-integration rounds
const [slotA, slotB, slotC] = ["codex[0]", "opencode[1]", "claude[2]"];

const writeJsonFile = (file: string, value: JsonValue) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value));
};

// Writes a finished first round as `review run` leaves it, each failed slot with its failure entry.
const coverageRound = (
  r: Repo,
  input: { roster: string[]; done: string[]; failed: string[] }
) => {
  const dir = path.join(r.session, ".state/reviews/code-integration/round-1");
  const { lastSeq } = foldLedger(r.session);
  const opener = defined(rows(r, "opened")[0], "opened");

  writeJsonFile(path.join(dir, "round.json"), {
    round: 1,
    generation: 1,
    cap: 3,
    level: "low",
    startSeq: 0,
    mode: "full",
    scope: "Full review",
    spec: {
      path: path.join(r.root, "work.spec.md"),
      hash: `sha256:${"a".repeat(64)}`,
    },
    target: {
      base: opener.data.base,
      head: r.git(["rev-parse", "HEAD"], r.integration),
    },
    roster: input.roster.map((slot) => ({
      slot,
      platform: "codex",
      index: 0,
      reserve: false,
    })),
  });

  for (const slot of input.done) {
    writeJsonFile(path.join(dir, "gen-1/slots", `${slot}.json`), {
      slot,
      state: "done",
      text: '{"status":"CLEAN","findings":[]}',
      responder: { slot, platform: "codex", model: null, native: false },
    });
  }

  for (const slot of input.failed) {
    writeJsonFile(path.join(dir, "gen-1/slots", `${slot}.json`), {
      slot,
      state: "failed",
      cls: "timeout",
      reason: "slow",
    });
  }

  writeJsonFile(
    path.join(dir, "gen-1/attempts.json"),
    input.failed.map((slot) => ({
      slot,
      seq: lastSeq,
      wholeTarget: true,
      outcome: "timeout",
    }))
  );
  writeJsonFile(path.join(dir, "findings.json"), {
    review: "code-integration",
    round: 1,
    findings: [],
    failed: input.failed,
  });
};

describe("deliver coverage gate", () => {
  it("deliver coverage gate leaves a started delivery to existing recovery", async () => {
    const { r } = await prepared();

    try {
      const crash = await r.run(DELIVER, (p) => {
        if (p === "deliver:after-started") {
          throw new Error("injected");
        }
      });

      assert.equal(crash.exit, 2);
      assert.equal(rows(r, "deliver-started").length, 1);

      coverageRound(r, {
        roster: [slotA, slotB, slotC],
        done: [slotB, slotC],
        failed: [slotA],
      });

      await appendRecords(
        r.session,
        {
          kind: "integrate",
          by: "orchestrator",
          data: {
            phase: "verification-recheck",
            cycle: 2,
            head: r.git(["rev-parse", "HEAD"], r.integration),
            reason: "re-check",
          },
        },
        r.deps
      );

      const retry = await r.run(DELIVER);

      assert.equal(retry.exit, 0, JSON.stringify(retry));
      assert.equal(narrow(retry.value, deliverGuard).committed, true);
    } finally {
      r.cleanup();
    }
  });
});
