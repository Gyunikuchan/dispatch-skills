import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";

import { foldLedger } from "../../skills/dispatch/scripts/toolkit/ledger.ts";
import {
  arrayOf,
  defined,
  isBoolean,
  isString,
  narrow,
  objectWith,
} from "./helpers/json.ts";
import { planSource, toolkitRepo } from "./helpers/toolkit-repo.ts";

type Repo = Awaited<ReturnType<typeof toolkitRepo>>;

type Session = Pick<Repo, "session" | "run" | "level">;

const rows = (r: Pick<Repo, "session">, phase: string) =>
  foldLedger(r.session).records.filter(
    (record) => record.kind === "integrate" && record.data["phase"] === phase
  );

const base = {
  "keep.txt": "keep\n",
  "del.txt": "del\n",
  "exec.sh": "#!/bin/sh\n",
  "swap-a": "file\n",
  "swap-b/inner.txt": "inner\n",
};

const binary = Buffer.from([0, 255, 254, 10, 32, 32, 13, 10, 32, 32]);

const subject = "deliver increment";

// Cases use independent repositories, so run them concurrently and name the failing case.
const each = async (modes: string[], fn: (mode: string) => Promise<void>) => {
  await Promise.all(
    modes.map(async (mode) => {
      try {
        await fn(mode);
      } catch (error) {
        throw Object.assign(new Error(`${mode}: ${String(error)}`), {
          cause: error,
        });
      }
    })
  );
};

const integrate = async (r: Session, files: Record<string, string> = {}) => {
  await r.level();

  const made = await r.run(["worktree", "create", "T1"]);

  const { path: writerRel } = narrow(
    made.value,
    objectWith({ path: isString })
  );

  const writer = path.join(r.session, writerRel);

  fs.writeFileSync(path.join(writer, "src/file.ts"), "delivered\n");

  for (const [name, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(writer, name)), { recursive: true });
    fs.writeFileSync(path.join(writer, name), content);
  }

  const submitted = await r.run(["worktree", "submit", "T1"]);

  assert.equal(submitted.exit, 0);

  const didIntegrate = await r.run(["worktree", "integrate", "T1"]);

  assert.equal(didIntegrate.exit, 0);
};

// Integration fix touching add, edit, delete, mode, binary bytes and both directory/file swaps.
const change = async (r: Repo) => {
  const w = r.integration;

  fs.writeFileSync(path.join(w, "src/file.ts"), "final\n");
  fs.mkdirSync(path.join(w, "bin"));
  fs.writeFileSync(path.join(w, "bin/blob.bin"), binary);
  fs.rmSync(path.join(w, "del.txt"));
  fs.rmSync(path.join(w, "swap-a"));
  fs.mkdirSync(path.join(w, "swap-a"));
  fs.writeFileSync(path.join(w, "swap-a/child"), "child\n");
  fs.rmSync(path.join(w, "swap-b"), { recursive: true });
  fs.writeFileSync(path.join(w, "swap-b"), "now a file\n");

  r.git(["update-index", "--chmod=+x", "exec.sh"], w);

  const committed = await r.run(["worktree", "commit", "--reason", "final"]);

  assert.equal(committed.exit, 0);

  return r.git(["rev-parse", "HEAD"], w);
};

// A verified integration fix that is ready to deliver.
const ready = async () => {
  const r = await toolkitRepo(planSource, base);

  await integrate(r);

  const from = r.git(["rev-parse", "HEAD"]);

  const source = await change(r);

  return { r, from, source };
};

const message = (r: Pick<Repo, "session">, content = `${subject}\n`) => {
  const file = path.join(r.session, "message.txt");

  fs.writeFileSync(file, content);

  return file;
};

const land = async (
  r: Pick<Session, "session" | "run">,
  hook?: Parameters<Repo["run"]>[1]
) => await r.run(["worktree", "deliver", "--commit", message(r)], hook);

const hook = (r: Repo, name: string, body: string) => {
  fs.writeFileSync(
    path.join(r.root, ".git/hooks", name),
    `#!/bin/sh\n${body}\n`,
    { mode: 0o755 }
  );
};

const deliveredPaths = (r: Pick<Repo, "git">, from: string, source: string) =>
  r
    .git(["diff", "--name-only", "--no-renames", from, source])
    .split("\n")
    .filter(Boolean);

const head = (r: Pick<Repo, "git">) => r.git(["rev-parse", "HEAD"]);

const tree = (r: Pick<Repo, "git">, rev: string) =>
  r.git(["rev-parse", `${rev}^{tree}`]);

const noCommit = (r: Pick<Repo, "git">) => {
  assert.ok(
    !r.git(["log", "--all", "--format=%s"]).includes(subject),
    "no commit was made"
  );
};

const refused = (
  result: { exit: number; output: { reason: string | undefined } },
  reason: string
) => {
  assert.equal(result.exit, 4, JSON.stringify(result));
  assert.equal(result.output.reason, reason);
};

// Hook that stops the run at one point, as a killed process would.
const stopAt = (point: string) => (at: string) => {
  if (at === point) {
    throw new Error("stop");
  }
};

describe("worktree deliver lands one caller commit", () => {
  it("commits exactly the delivered paths on the caller branch, runs hooks and records the commit", async () => {
    const { r, from, source } = await ready();

    try {
      hook(r, "pre-commit", "echo ran > .git/hook-ran");

      fs.writeFileSync(path.join(r.root, "scratch"), "scratch");

      const branch = r.git(["symbolic-ref", "--short", "HEAD"]);

      const result = await land(r);

      assert.equal(result.exit, 0, JSON.stringify(result));

      const made = head(r);

      const val = narrow(
        result.value,
        objectWith({
          committed: isBoolean,
          commit: isString,
          source: isString,
          from: isString,
          paths: arrayOf(isString),
        })
      );

      assert.deepEqual(
        {
          committed: val.committed,
          commit: val.commit,
          source: val.source,
          from: val.from,
        },
        { committed: true, commit: made, source, from }
      );
      assert.deepEqual(
        val.paths.toSorted(),
        deliveredPaths(r, from, source).toSorted()
      );
      assert.equal(r.git(["rev-parse", `${made}^`]), from);
      assert.equal(r.git(["rev-list", "--count", `${from}..HEAD`]), "1");
      assert.equal(tree(r, made), tree(r, source));
      assert.deepEqual(
        r
          .git([
            "diff-tree",
            "-r",
            "--no-commit-id",
            "--name-only",
            "--no-renames",
            from,
            made,
          ])
          .split("\n")
          .toSorted(),
        deliveredPaths(r, from, source).toSorted()
      );
      assert.equal(r.git(["symbolic-ref", "--short", "HEAD"]), branch);
      assert.equal(r.git(["log", "-1", "--format=%s"]), subject);
      assert.ok(fs.existsSync(path.join(r.root, ".git/hook-ran")));
      assert.equal(
        r.git(["status", "--porcelain", "--untracked-files=no"]),
        ""
      );
      assert.match(r.git(["status", "--porcelain"]), /\?\? scratch/u);
      assert.deepEqual(
        rows(r, "delivered").map((record) => record.data),
        [{ phase: "delivered", dest: { path: r.root, branch }, from, source }]
      );
      assert.deepEqual(
        rows(r, "committed").map((record) => record.data),
        [{ phase: "committed", commit: made, source }]
      );
    } finally {
      r.cleanup();
    }
  });

  it("refuses without a commit when the caller state blocks it", async () => {
    await each(
      [
        "other-branch",
        "moved-head",
        "staged-other",
        "staged-edit",
        "changed-content",
        "late-index",
        "late-head",
        "late-branch",
      ],
      async (mode) => {
        const { r } = await ready();

        try {
          const file = path.join(r.root, "src/file.ts");

          if (mode === "other-branch") {
            r.git(["switch", "-q", "-c", "other"]);
          }

          if (mode === "moved-head") {
            r.git(["commit", "-q", "--allow-empty", "-m", "moved"]);
          }

          if (mode === "staged-other") {
            fs.writeFileSync(path.join(r.root, "keep.txt"), "staged");
            r.git(["add", "keep.txt"]);
          }

          if (mode === "staged-edit") {
            fs.writeFileSync(file, "different");
            r.git(["add", "src/file.ts"]);
          }

          if (mode === "changed-content") {
            fs.writeFileSync(file, "different");
          }

          const before = head(r);

          const result = await land(r, (at) => {
            if (at !== "deliver:before-commit") {
              return;
            }

            if (mode === "late-index") {
              fs.writeFileSync(path.join(r.root, "keep.txt"), "late");
              r.git(["add", "keep.txt"]);
            }

            if (mode === "late-head") {
              r.git(["commit", "-q", "--allow-empty", "-m", "late"]);
            }

            if (mode === "late-branch") {
              r.git(["switch", "-q", "-c", "other"]);
            }
          });

          const reason = defined(
            {
              "other-branch": "caller-moved",
              "moved-head": "checks-required",
              "staged-other": "caller-dirty",
              "staged-edit": "caller-dirty",
              "changed-content": "caller-dirty",
              "late-index": "staged-changes",
              "late-head": "caller-moved",
              "late-branch": "caller-moved",
            }[mode],
            `reason for ${mode}`
          );

          refused(result, reason);
          assert.equal(rows(r, "committed").length, 0);
          noCommit(r);

          if (!mode.startsWith("late-")) {
            assert.equal(head(r), before);
            assert.equal(rows(r, "delivered").length, 0);
          }
        } finally {
          r.cleanup();
        }
      }
    );
  });

  it("keeps an edit that a commit hook leaves on a delivered file and records it as differing", async () => {
    const { r, source } = await ready();

    try {
      hook(r, "pre-commit", "echo edited >> src/file.ts");

      const result = await land(r);

      assert.equal(result.exit, 0, JSON.stringify(result));

      const val = narrow(
        result.value,
        objectWith({
          differing: arrayOf(isString),
          warning: isString,
          commit: isString,
        })
      );

      assert.deepEqual(val.differing, ["src/file.ts"]);
      assert.match(val.warning, /src\/file\.ts/u);
      assert.equal(val.commit, head(r));

      const record = defined(rows(r, "committed")[0], "committed record");

      assert.deepEqual(record.data["differing"], ["src/file.ts"]);
      assert.equal(record.data["source"], source);
    } finally {
      r.cleanup();
    }
  });

  it("refuses and names the commit when a hook moves the caller to another branch", async () => {
    const { r } = await ready();

    try {
      hook(r, "post-commit", "git switch -q -c other");

      const result = await land(r);

      refused(result, "caller-moved");
      assert.match(
        JSON.stringify(result.output),
        new RegExp(r.git(["rev-parse", "other"]), "u")
      );
      assert.equal(rows(r, "committed").length, 0);
    } finally {
      r.cleanup();
    }
  });

  it("returns the recorded identities on a second run and refuses a missing, blank or unreadable message", async () => {
    const { r } = await ready();

    try {
      const first = await land(r);

      const count = foldLedger(r.session).records.length;

      const made = head(r);

      const again = await land(r);

      assert.equal(again.exit, 0);

      const firstVal = narrow(
        first.value,
        objectWith({ commit: isString, source: isString })
      );

      const againVal = narrow(
        again.value,
        objectWith({
          committed: isBoolean,
          commit: isString,
          source: isString,
        })
      );

      assert.deepEqual(
        {
          committed: againVal.committed,
          commit: againVal.commit,
          source: againVal.source,
        },
        { committed: false, commit: firstVal.commit, source: firstVal.source }
      );
      assert.equal(foldLedger(r.session).records.length, count);
      assert.equal(head(r), made);

      const other = await r.run([
        "worktree",
        "cleanup",
        "--commit",
        message(r),
      ]);

      assert.equal(other.exit, 1);
      assert.equal(other.output.reason, "invalid-input");

      for (const args of [
        ["worktree", "deliver"],
        ["worktree", "deliver", "--commit", message(r, "")],
        ["worktree", "deliver", "--commit", message(r, " \n")],
        ["worktree", "deliver", "--message", " "],
        ["worktree", "deliver", "--commit", path.join(r.session, "absent.txt")],
      ]) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- each refusal must leave the ledger as it was.
        const result = await r.run(args);

        assert.equal(result.exit, 1, JSON.stringify(args));
        assert.equal(result.output.reason, "invalid-input");
      }

      assert.equal(foldLedger(r.session).records.length, count);
    } finally {
      r.cleanup();
    }
  });

  it("removes owned worktrees after a landing and after an interrupted cleanup leaves a remnant", async () => {
    await each(["plain", "remnant"], async (mode) => {
      const { r } = await ready();

      try {
        const landed = await land(r);

        assert.equal(landed.exit, 0);

        if (mode === "remnant") {
          r.git(["worktree", "remove", "--force", r.integration]);
          fs.mkdirSync(r.integration);
          fs.writeFileSync(
            path.join(r.integration, "interrupted.tmp"),
            "left over"
          );
        }

        const cleaned = await r.run(["worktree", "cleanup"]);

        assert.equal(cleaned.exit, 0, JSON.stringify(cleaned));
        assert.ok(!fs.existsSync(r.integration));
        assert.equal(
          r.git(["branch", "--list", "dispatch/test/integration"]),
          ""
        );
      } finally {
        r.cleanup();
      }
    });
  });

  it("keeps the integration worktree while the delivery is written but not committed", async () => {
    const { r } = await ready();

    try {
      hook(r, "pre-commit", "echo blocked >&2; exit 1");

      refused(await land(r), "commit-failed");

      const cleaned = await r.run(["worktree", "cleanup"]);

      assert.ok(fs.existsSync(r.integration), JSON.stringify(cleaned));
    } finally {
      r.cleanup();
    }
  });

  it("lands two increments of one design from two session folders, the second on top of the first", async () => {
    const plan = planSource.replace(
      'node -e "process.exit(0)"',
      `node -e "require('assert').match(require('fs').readFileSync('src/file.ts','utf8'),/first[^]*second/)"`
    );

    const r = await toolkitRepo(plan);

    try {
      const start = head(r);

      const stale = await r.second("stale-increment");

      const open = async (s: Session, render: (current: string) => string) => {
        await s.level();

        const made = await s.run(["worktree", "create", "T1"]);

        const { path: writerRel } = narrow(
          made.value,
          objectWith({ path: isString })
        );

        const file = path.join(s.session, writerRel, "src/file.ts");

        fs.writeFileSync(file, render(fs.readFileSync(file, "utf-8")));

        const submitted = await s.run(["worktree", "submit", "T1"]);

        assert.equal(submitted.exit, 0);

        const didIntegrate = await s.run(["worktree", "integrate", "T1"]);

        assert.equal(didIntegrate.exit, 0);
      };

      await open(r, () => "first\n");
      await open(stale, (current) => `${current}second\n`);

      const first = await land(r);

      assert.equal(first.exit, 0, JSON.stringify(first));

      const one = head(r);

      assert.equal(r.git(["rev-parse", `${one}^`]), start);

      // An increment built without the first one fails its verification.
      const staleCheck = await stale.run(["check", "run"]);

      assert.equal(staleCheck.output.reason, "checks-failed");

      const second = await r.second("next-increment");

      await open(second, (current) => `${current}second\n`);

      r.git(["merge-base", "--is-ancestor", one, "HEAD"], second.integration);

      const secondCheck = await second.run(["check", "run"]);

      assert.equal(secondCheck.output.ok, true);

      const next = await land(second);

      assert.equal(next.exit, 0, JSON.stringify(next));
      assert.equal(r.git(["rev-parse", "HEAD^"]), one);
      assert.equal(r.git(["rev-list", "--count", `${start}..HEAD`]), "2");
      assert.equal(
        fs.readFileSync(path.join(r.root, "src/file.ts"), "utf-8"),
        "first\nsecond\n"
      );
      assert.equal(rows(r, "committed").length, 1);
      assert.equal(rows(second, "committed").length, 1);
    } finally {
      r.cleanup();
    }
  });
});

describe("worktree deliver landing recovery", () => {
  it("completes the delivery with one commit when a stopped run reruns from each boundary", async () => {
    await each(
      [
        "deliver:after-started",
        "deliver:before-apply",
        "deliver:after-apply",
        "deliver:after-delivered",
      ],
      async (point) => {
        const { r, from, source } = await ready();

        try {
          const stopped = await land(r, stopAt(point));

          assert.equal(stopped.exit, 2, JSON.stringify(stopped));
          assert.equal(rows(r, "committed").length, 0);
          assert.equal(head(r), from);

          const retry = await land(r);

          assert.equal(retry.exit, 0, JSON.stringify(retry));

          const val = narrow(
            retry.value,
            objectWith({ committed: isBoolean, commit: isString })
          );

          assert.equal(val.committed, true);
          assert.equal(val.commit, head(r));
          assert.equal(r.git(["rev-list", "--count", `${from}..HEAD`]), "1");
          assert.equal(tree(r, "HEAD"), tree(r, source));
          assert.equal(rows(r, "deliver-started").length, 1);
          assert.equal(rows(r, "delivered").length, 1);
          assert.equal(rows(r, "committed").length, 1);
        } finally {
          r.cleanup();
        }
      }
    );
  });

  it("merges a commit that Git made before the stop and lands it as a no-op without a second commit", async () => {
    const { r, from, source } = await ready();

    try {
      const stopped = await land(r, stopAt("deliver:after-commit"));

      assert.equal(stopped.exit, 2, JSON.stringify(stopped));

      const made = head(r);

      refused(await land(r), "checks-required");
      assert.equal(head(r), made);

      // The merged tree needs its own check evidence before it lands.
      const checkRun = await r.run(["check", "run"]);

      assert.equal(checkRun.exit, 0, JSON.stringify(checkRun));

      const retry = await land(r);

      assert.equal(retry.exit, 0, JSON.stringify(retry));

      const val = narrow(
        retry.value,
        objectWith({ committed: isBoolean, noop: isBoolean, commit: isString })
      );

      assert.deepEqual(
        { committed: val.committed, noop: val.noop, commit: val.commit },
        { committed: false, noop: true, commit: made }
      );
      assert.equal(r.git(["rev-list", "--count", `${from}..HEAD`]), "1");
      assert.equal(tree(r, "HEAD"), tree(r, source));
      assert.equal(rows(r, "committed").length, 0);
    } finally {
      r.cleanup();
    }
  });

  it("completes a delivery whose index still holds the staged source after a stop before the commit", async () => {
    const { r, from, source } = await ready();

    try {
      const stopped = await land(r, stopAt("deliver:before-commit"));

      assert.equal(stopped.exit, 2, JSON.stringify(stopped));

      r.git(["add", "-A", "--", ...deliveredPaths(r, from, source)]);

      const retry = await land(r);

      assert.equal(retry.exit, 0, JSON.stringify(retry));
      assert.equal(r.git(["rev-list", "--count", `${from}..HEAD`]), "1");
      assert.equal(tree(r, "HEAD"), tree(r, source));
    } finally {
      r.cleanup();
    }
  });

  it("commits once after a failed commit hook leaves the delivered paths unstaged", async () => {
    const { r, from, source } = await ready();

    try {
      hook(r, "pre-commit", "echo blocked >&2; exit 1");

      const staged = r.git(["write-tree"]);

      refused(await land(r), "commit-failed");
      assert.equal(head(r), from);
      assert.equal(r.git(["write-tree"]), staged);
      assert.equal(r.git(["diff", "--cached", "--name-only"]), "");
      assert.equal(
        fs.readFileSync(path.join(r.root, "src/file.ts"), "utf-8"),
        "final\n"
      );
      assert.equal(rows(r, "committed").length, 0);
      noCommit(r);

      fs.rmSync(path.join(r.root, ".git/hooks/pre-commit"));

      const again = await land(r);

      assert.equal(again.exit, 0, JSON.stringify(again));
      assert.equal(tree(r, "HEAD"), tree(r, source));
      assert.equal(r.git(["rev-list", "--count", `${from}..HEAD`]), "1");
      assert.equal(rows(r, "delivered").length, 1);
      assert.equal(rows(r, "committed").length, 1);
    } finally {
      r.cleanup();
    }
  });

  it("withdraws its own paths and redelivers when a repair changed the source", async () => {
    const { r, from, source } = await ready();

    try {
      hook(r, "pre-commit", "echo blocked >&2; exit 1");
      refused(await land(r), "commit-failed");

      fs.rmSync(path.join(r.root, ".git/hooks/pre-commit"));

      // The repair drops one delivered file and rewrites another.
      const w = r.integration;

      fs.rmSync(path.join(w, "bin/blob.bin"));
      fs.writeFileSync(path.join(w, "src/file.ts"), "repaired\n");

      const repaired = await r.run(["worktree", "commit", "--reason", "fix"]);

      assert.equal(repaired.exit, 0, JSON.stringify(repaired));

      const next = r.git(["rev-parse", "HEAD"], w);

      assert.notEqual(next, source);

      const again = await land(r);

      assert.equal(again.exit, 0, JSON.stringify(again));
      assert.equal(tree(r, "HEAD"), tree(r, next));
      assert.equal(r.git(["rev-parse", "HEAD^"]), from);
      assert.equal(r.git(["rev-list", "--count", `${from}..HEAD`]), "1");
      assert.ok(!fs.existsSync(path.join(r.root, "bin/blob.bin")));
      assert.equal(
        fs.readFileSync(path.join(r.root, "src/file.ts"), "utf-8"),
        "repaired\n"
      );
      assert.equal(
        r.git(["status", "--porcelain", "--untracked-files=no"]),
        ""
      );
      assert.deepEqual(
        rows(r, "withdrawn").map((record) => record.data["source"]),
        [source]
      );
      assert.equal(rows(r, "deliver-started").length, 2);
      assert.deepEqual(
        rows(r, "committed").map((record) => record.data["source"]),
        [next]
      );
      assert.equal(
        r.git(["rev-parse", "refs/dispatch/test/delivered-source"]),
        next
      );
    } finally {
      r.cleanup();
    }
  });

  it("refuses caller-dirty and keeps a caller edit on a delivered path when the source changed", async () => {
    const { r } = await ready();

    try {
      hook(r, "pre-commit", "echo blocked >&2; exit 1");
      refused(await land(r), "commit-failed");

      fs.rmSync(path.join(r.root, ".git/hooks/pre-commit"));
      fs.writeFileSync(path.join(r.root, "src/file.ts"), "mine\n");

      fs.writeFileSync(path.join(r.integration, "src/file.ts"), "repaired\n");

      const repaired = await r.run(["worktree", "commit", "--reason", "fix"]);

      assert.equal(repaired.exit, 0, JSON.stringify(repaired));

      const result = await land(r);

      refused(result, "caller-dirty");
      assert.match(JSON.stringify(result.output), /src\/file\.ts/u);
      assert.equal(
        fs.readFileSync(path.join(r.root, "src/file.ts"), "utf-8"),
        "mine\n"
      );
      assert.ok(
        fs.existsSync(path.join(r.root, "bin/blob.bin")),
        "no other delivered path was changed"
      );
      assert.equal(rows(r, "withdrawn").length, 0);
      assert.equal(rows(r, "committed").length, 0);
    } finally {
      r.cleanup();
    }
  });

  it("refuses commit-differs and records no landing when a hook changes the commit", async () => {
    await each(["tree", "parent"], async (mode) => {
      const { r, from } = await ready();

      try {
        if (mode === "tree") {
          hook(
            r,
            "post-commit",
            "[ -f .git/amended ] && exit 0\necho extra > extra.txt && git add extra.txt && : > .git/amended && git commit -q --amend --no-edit"
          );
        } else {
          hook(
            r,
            "post-commit",
            "[ -f .git/extra ] && exit 0\n: > .git/extra && git commit -q --allow-empty -m other"
          );
        }

        const result = await land(r);

        refused(result, "commit-differs");

        const made = head(r);

        assert.notEqual(made, from);
        assert.match(JSON.stringify(result.output), new RegExp(made, "u"));

        if (mode === "tree") {
          assert.match(JSON.stringify(result.output), /extra\.txt/u);
        }

        assert.equal(rows(r, "committed").length, 0);
      } finally {
        r.cleanup();
      }
    });
  });

  it("holds a second session out while the first holds the repository delivery lock", async () => {
    const r = await toolkitRepo(planSource, base);

    try {
      const other = await r.second("other-session");

      await integrate(r);
      await integrate(other);

      const from = head(r);
      const entries = foldLedger(other.session).records.length;

      let waited = 0;

      const instant = {
        clock: () => waited,
        sleep: async (ms: number) => {
          waited += ms;
          await Promise.resolve();
        },
      };

      let held: Awaited<ReturnType<typeof land>> | undefined;

      const first = await land(r, async (at) => {
        if (at === "deliver:before-apply") {
          held = await other.run(
            ["worktree", "deliver", "--commit", message(other)],
            undefined,
            true,
            undefined,
            instant
          );

          // The second call changed neither the caller nor its own record of delivery.
          assert.equal(head(r), from);
          assert.equal(
            r.git(["status", "--porcelain", "--untracked-files=no"]),
            ""
          );
        }
      });

      assert.equal(first.exit, 0, JSON.stringify(first));
      const second = defined(held, "the second session's result");

      assert.equal(second.exit, 3, JSON.stringify(second));
      assert.equal(second.output.reason, "lock-held");
      assert.equal(rows(other, "delivered").length, 0);
      assert.equal(
        foldLedger(other.session).records.length,
        entries + 1,
        "only the fixture verification record was added"
      );
    } finally {
      r.cleanup();
    }
  });
});
