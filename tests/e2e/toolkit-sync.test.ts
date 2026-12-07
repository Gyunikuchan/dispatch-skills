import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";

import { isRecord } from "../../skills/dispatch/scripts/lib/config.ts";
import { parseJson } from "../../skills/dispatch/scripts/lib/integrity.ts";
import { integrate } from "../../skills/dispatch/scripts/toolkit/integrate.ts";
import {
  appendRecord,
  foldLedger,
} from "../../skills/dispatch/scripts/toolkit/ledger.ts";
import { textValue } from "../../skills/dispatch/scripts/toolkit/narrow.ts";
import {
  arrayOf,
  defined,
  isBoolean,
  isString,
  maybe,
  narrow,
  objectWith,
} from "./helpers/json.ts";
import {
  DELIVER,
  captureIntegrationReview,
  planSource,
  ruleFixesUnaffected,
  toolkitRepo,
} from "./helpers/toolkit-repo.ts";

type Repo = Awaited<ReturnType<typeof toolkitRepo>>;

type GitRun = Repo["deps"]["run"];

const rows = (r: Pick<Repo, "session">, phase: string) =>
  foldLedger(r.session).records.filter(
    (record) => record.kind === "integrate" && record.data["phase"] === phase
  );

const base = {
  "keep.txt": "keep\n",
  "other.txt": "other\n",
  "second.txt": "second\n",
};

const createdGuard = objectWith({ path: isString });

const deliveredGuard = objectWith({
  committed: isBoolean,
  commit: isString,
  source: isString,
  from: isString,
  noop: maybe(isBoolean),
  paths: arrayOf(isString),
});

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

// One integrated increment: the writer changes src/file.ts, integration holds it.
const prepared = async (
  files: Record<string, string> = base,
  source = planSource
) => {
  const r = await toolkitRepo(source, files);

  await r.level();

  const made = await r.run(["worktree", "create", "T1"]);

  const writer = path.join(r.session, narrow(made.value, createdGuard).path);

  fs.mkdirSync(path.join(writer, "src"), { recursive: true });
  fs.writeFileSync(path.join(writer, "src/file.ts"), "delivered\n");

  const landed = await r.run(["worktree", "land", "T1"]);

  assert.equal(landed.exit, 0, JSON.stringify(landed));

  return r;
};

const head = (r: Pick<Repo, "git">) => r.git(["rev-parse", "HEAD"]);

const integrationHead = (r: Repo) =>
  r.git(["rev-parse", "HEAD"], r.integration);

const tree = (r: Pick<Repo, "git">, rev: string, cwd?: string) =>
  r.git(["rev-parse", `${rev}^{tree}`], cwd);

// A commit by another session or the user, made on the caller branch.
const callerCommit = (
  r: Pick<Repo, "git" | "root">,
  files: Record<string, string>,
  message = "caller change"
) => {
  for (const [name, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(r.root, name)), { recursive: true });
    fs.writeFileSync(path.join(r.root, name), content);
  }

  r.git(["add", "--", ...Object.keys(files)]);
  r.git(["commit", "-q", "-m", message]);

  return head(r);
};

const callerState = (r: Pick<Repo, "git">) => ({
  head: head(r),
  ref: r.git(["rev-parse", "--abbrev-ref", "HEAD"]),
  index: r.git(["ls-files", "--stage"]),
  status: r.git(["status", "--porcelain", "--untracked-files=all"]),
  diff: r.git(["diff"]),
});

const deliver = async (
  r: Pick<Repo, "run">,
  hook?: Parameters<Repo["run"]>[1]
) => await r.run(DELIVER, hook);

const refused = (
  result: { exit: number; output: { reason: string | undefined } },
  reason: string
) => {
  assert.equal(result.exit, 4, JSON.stringify(result));
  assert.equal(result.output.reason, reason, JSON.stringify(result.output));
};

// Hook that stops the run at one point, as a killed process would.
const stopAt = (point: string) => (at: string) => {
  if (at === point) {
    throw new Error("stop");
  }
};

const hook = (r: Repo, name: string, body: string) => {
  fs.writeFileSync(
    path.join(r.root, ".git/hooks", name),
    `#!/bin/sh\n${body}\n`,
    { mode: 0o755 }
  );
};

const resolveInIntegration = (r: Repo, files: Record<string, string>) => {
  for (const [name, content] of Object.entries(files)) {
    fs.writeFileSync(path.join(r.integration, name), content);
    r.git(["add", "--", name], r.integration);
  }
};

const unmerged = (r: Repo) =>
  r
    .git(["diff", "--name-only", "--diff-filter=U"], r.integration)
    .split("\n")
    .filter(Boolean);

const parentsOf = (r: Repo, commit: string) =>
  r.git(["rev-list", "--parents", "-n", "1", commit], r.integration).split(" ");

// Reports what `git --version` prints; every other command runs for real.
const versioned =
  (r: Repo, text: string, exit = 0): GitRun =>
  async (argv, options) =>
    argv.join(" ") === "git --version"
      ? { exit, stdout: `${text}\n`, stderr: exit ? "boom" : "" }
      : await r.deps.run(argv, options);

const resumeOf = async (r: Repo) => {
  const status = await r.run(["status", "show", "--resume"]);

  assert.equal(status.exit, 0, JSON.stringify(status.output));

  const { next, reason, action } = narrow(
    status.value,
    objectWith({ next: isString, reason: isString, action: isString })
  );

  return { next, reason, action };
};

// Runs the plan checks on the merged integration tree.
const checked = async (r: Pick<Repo, "run">) => {
  const run = await r.run(["check", "run"]);

  assert.equal(run.exit, 0, JSON.stringify(run));
};

// The orchestrator's lite review note for the merge of one sync.
const noteSyncReview = async (
  r: Pick<Repo, "deps">,
  session: string,
  merge: string
) => {
  await appendRecord(
    session,
    {
      kind: "note",
      by: "orchestrator",
      key: `sync-review:${merge}:1`,
      data: { text: "raised 0; confirmed 0; rejected none; mode inline" },
    },
    r.deps
  );
};

// The note skeleton that ends a `sync-review-required` summary, checked against the result file copy.
const syncReviewSkeleton = (result: Awaited<ReturnType<typeof deliver>>) => {
  refused(result, "sync-review-required");

  const tail = defined(
    /; skeleton (?<record>\{.*\})$/u.exec(result.output.summary)?.groups?.[
      "record"
    ],
    "skeleton tail"
  );

  const skeleton = parseJson(tail);

  assert.ok(isRecord(skeleton) && isRecord(result.value));
  assert.deepEqual(skeleton, result.value["skeleton"]);
  assert.deepEqual(
    { kind: skeleton["kind"], by: skeleton["by"], data: skeleton["data"] },
    { kind: "note", by: "orchestrator", data: { text: "" } }
  );

  return skeleton;
};

const appendThroughCli = async (
  r: Pick<Repo, "run" | "session">,
  record: unknown
) => {
  const file = path.join(r.session, "sync-review-note.json");

  fs.writeFileSync(file, JSON.stringify(record));

  return await r.run(["ledger", "append", file]);
};

describe("caller sync into integration", () => {
  it("merges a new caller commit into integration, leaves the caller unchanged and lands on the new base", async () => {
    const r = await prepared();

    try {
      const start = head(r);
      const before = integrationHead(r);
      const moved = callerCommit(r, { "other.txt": "changed\n" });

      // An uncommitted edit on a path that the delivery does not touch.
      fs.writeFileSync(path.join(r.root, "keep.txt"), "user edit\n");

      const caller = callerState(r);
      const result = await deliver(r);

      refused(result, "checks-required");
      assert.deepEqual(callerState(r), caller);

      const merged = integrationHead(r);

      assert.deepEqual(parentsOf(r, merged), [merged, before, moved]);
      assert.equal(r.git(["show", `${merged}:other.txt`]), "changed");
      assert.equal(r.git(["show", `${merged}:src/file.ts`]), "delivered");
      assert.deepEqual(
        rows(r, "sync-started").map((row) => row.data),
        [{ phase: "sync-started", from: start, to: moved, head: before }]
      );
      assert.deepEqual(
        rows(r, "synced").map((row) => row.data),
        [
          {
            phase: "synced",
            from: start,
            to: moved,
            head: before,
            merge: merged,
          },
        ]
      );
      assert.equal(rows(r, "deliver-started").length, 0);
      assert.equal(rows(r, "delivered").length, 0);

      await checked(r);

      const landed = await deliver(r);

      assert.equal(landed.exit, 0, JSON.stringify(landed));

      const val = narrow(landed.value, deliveredGuard);

      assert.equal(val.committed, true);
      assert.equal(val.from, moved);
      assert.equal(val.source, merged);
      assert.equal(r.git(["rev-parse", "HEAD^"]), moved);
      assert.equal(tree(r, "HEAD"), tree(r, merged, r.integration));
      assert.equal(
        fs.readFileSync(path.join(r.root, "keep.txt"), "utf-8"),
        "user edit\n"
      );
    } finally {
      r.cleanup();
    }
  });

  it("syncs again when the caller moves a second time before landing", async () => {
    const r = await prepared();

    try {
      const start = head(r);
      const first = callerCommit(r, { "other.txt": "one\n" });

      refused(await deliver(r), "checks-required");

      const second = callerCommit(r, { "second.txt": "two\n" });

      refused(await deliver(r), "checks-required");

      assert.deepEqual(
        rows(r, "synced").map((row) => [row.data["from"], row.data["to"]]),
        [
          [start, first],
          [first, second],
        ]
      );

      const merged = integrationHead(r);

      assert.deepEqual(parentsOf(r, merged).slice(2), [second]);

      await checked(r);

      const landed = await deliver(r);

      assert.equal(landed.exit, 0, JSON.stringify(landed));
      assert.equal(r.git(["rev-parse", "HEAD^"]), second);
      assert.equal(r.git(["show", "HEAD:other.txt"]), "one");
      assert.equal(r.git(["show", "HEAD:second.txt"]), "two");
    } finally {
      r.cleanup();
    }
  });

  it("refuses caller-moved and writes nothing when the caller is on another branch, detached or unrelated", async () => {
    await each(
      ["other-branch", "detached", "unrelated", "other-branch-with-write"],
      async (mode) => {
        const r = await prepared();
        const branch = r.git(["symbolic-ref", "--short", "HEAD"]);

        try {
          if (mode.endsWith("-with-write")) {
            const stopped = await deliver(r, stopAt("deliver:before-commit"));

            assert.equal(stopped.exit, 2, JSON.stringify(stopped));
          }

          if (mode.startsWith("other-branch")) {
            r.git(["switch", "-q", "-c", "other"]);
          }

          if (mode === "detached") {
            r.git(["switch", "-q", "--detach"]);
          }

          if (mode === "unrelated") {
            const orphan = r.git([
              "commit-tree",
              "HEAD^{tree}",
              "-m",
              "unrelated",
            ]);

            r.git(["update-ref", `refs/heads/${branch}`, orphan]);
          }

          const caller = callerState(r);
          const integration = integrationHead(r);
          const records = foldLedger(r.session).records.length;
          const result = await deliver(r);

          refused(result, "caller-moved");
          assert.ok(
            result.output.summary.endsWith(
              mode === "unrelated"
                ? "; ask the user how to continue"
                : `; ask the user to run git switch ${branch}, then rerun worktree deliver`
            ),
            result.output.summary
          );
          assert.deepEqual(callerState(r), caller);
          assert.equal(integrationHead(r), integration);
          assert.equal(rows(r, "sync-started").length, 0);
          assert.equal(rows(r, "withdrawn").length, 0);
          assert.equal(rows(r, "committed").length, 0);
          assert.equal(
            foldLedger(r.session).records.length,
            // The fixture verification record is the only addition.
            mode.endsWith("-with-write") ? records : records + 1
          );
        } finally {
          r.cleanup();
        }
      }
    );
  });

  it("merges a commit that the caller already holds and ends as a no-op without a second caller commit", async () => {
    await each(["hand-made", "dispatch-made", "hook-changed"], async (mode) => {
      const r = await prepared();

      try {
        const start = head(r);

        if (mode === "hook-changed") {
          hook(
            r,
            "post-commit",
            "[ -f .git/amended ] && exit 0\necho extra > extra.txt && git add extra.txt && : > .git/amended && git commit -q --amend --no-edit"
          );

          refused(await deliver(r), "commit-differs");
        } else if (mode === "dispatch-made") {
          const stopped = await deliver(r, stopAt("deliver:after-commit"));

          assert.equal(stopped.exit, 2, JSON.stringify(stopped));
        } else {
          const stopped = await deliver(r, stopAt("deliver:before-commit"));

          assert.equal(stopped.exit, 2, JSON.stringify(stopped));
          r.git(["add", "-A", "--", "src/file.ts"]);
          r.git(["commit", "-q", "-m", "committed by hand"]);
        }

        const made = head(r);

        assert.equal(r.git(["rev-parse", "HEAD^"]), start);

        refused(await deliver(r), "checks-required");
        assert.equal(head(r), made);

        const merged = integrationHead(r);

        assert.deepEqual(parentsOf(r, merged).slice(2), [made]);
        assert.equal(tree(r, merged, r.integration), tree(r, made));

        await checked(r);

        const landed = await deliver(r);

        assert.equal(landed.exit, 0, JSON.stringify(landed));

        const val = narrow(landed.value, deliveredGuard);

        assert.deepEqual(
          {
            committed: val.committed,
            noop: val.noop,
            commit: val.commit,
            source: val.source,
            paths: val.paths,
          },
          {
            committed: false,
            noop: true,
            commit: made,
            source: merged,
            paths: [],
          }
        );
        assert.equal(r.git(["rev-list", "--count", `${start}..HEAD`]), "1");
        assert.equal(head(r), made);
        assert.equal(
          defined(rows(r, "delivered").at(-1), "noop record").data["noop"],
          true
        );
      } finally {
        r.cleanup();
      }
    });
  });

  it("records the caller HEAD without a merge or a Git probe when integration already holds it", async () => {
    const r = await prepared();

    try {
      const start = head(r);
      const moved = callerCommit(r, { "other.txt": "changed\n" });

      r.git(["merge", "--no-edit", moved], r.integration);

      const held = integrationHead(r);
      const argvs: string[] = [];

      const result = await r.run(
        DELIVER,
        undefined,
        true,
        async (argv, options) => {
          argvs.push(argv.join(" "));

          return await r.deps.run(argv, options);
        }
      );

      refused(result, "checks-required");
      assert.equal(integrationHead(r), held);
      assert.equal(rows(r, "sync-started").length, 0);
      assert.deepEqual(
        rows(r, "synced").map((row) => row.data),
        [{ phase: "synced", from: start, to: moved, head: held, merge: held }]
      );
      assert.ok(
        !argvs.some((argv) => /--version|merge-tree|merge /u.test(argv)),
        argvs.join("\n")
      );

      await checked(r);

      const landed = await deliver(r);

      assert.equal(landed.exit, 0, JSON.stringify(landed));
      assert.equal(r.git(["rev-parse", "HEAD^"]), moved);
    } finally {
      r.cleanup();
    }
  });

  it("refuses before any record or merge for a Git older than 2.38 or without a version number and accepts 2.38 and a platform suffix", async () => {
    await each(
      [
        "too-old",
        "no-number",
        "exact",
        "platform-suffix",
        "version-command-fails",
      ],
      async (mode) => {
        const r = await prepared();

        try {
          callerCommit(r, { "other.txt": "changed\n" });

          const integration = integrationHead(r);

          const text = {
            "too-old": "git version 2.37.9",
            "no-number": "git version unknown",
            exact: "git version 2.38.0",
            "platform-suffix": "git version 2.55.0.windows.4",
            "version-command-fails": "",
          }[mode];

          const result = await r.run(
            DELIVER,
            undefined,
            true,
            versioned(
              r,
              defined(text),
              mode === "version-command-fails" ? 1 : 0
            )
          );

          if (mode === "exact" || mode === "platform-suffix") {
            refused(result, "checks-required");
            assert.equal(rows(r, "synced").length, 1);
            assert.notEqual(integrationHead(r), integration);

            return;
          }

          if (mode === "version-command-fails") {
            assert.equal(result.exit, 2, JSON.stringify(result));
            assert.equal(result.output.reason, "fault");
          } else {
            refused(result, "recovery-blocked");
            assert.match(JSON.stringify(result.output), /2\.38/u);
          }

          assert.equal(rows(r, "sync-started").length, 0);
          assert.equal(rows(r, "synced").length, 0);
          assert.equal(integrationHead(r), integration);

          // A rerun repeats the step.
          refused(await deliver(r), "checks-required");
          assert.equal(rows(r, "synced").length, 1);
        } finally {
          r.cleanup();
        }
      }
    );
  });

  it("lists the paths of a hand-resolved sync in resolved and leaves a clean merge without it", async () => {
    await each(["clean", "hook-changed"], async (mode) => {
      const r = await prepared();

      try {
        if (mode === "clean") {
          callerCommit(r, { "other.txt": "changed\n" });
          refused(await deliver(r), "checks-required");

          const synced = defined(rows(r, "synced")[0], "synced record");

          assert.equal("resolved" in synced.data, false);

          return;
        }

        // A hook that stages a file while Git commits the resolved merge changes the merge result.
        callerCommit(r, { "src/file.ts": "caller\n" });
        refused(await deliver(r), "sync-conflict");
        resolveInIntegration(r, { "src/file.ts": "resolved\n" });
        hook(r, "pre-commit", "echo hooked > hooked.txt\ngit add hooked.txt");
        refused(await deliver(r), "checks-required");

        assert.equal(
          r.git(["show", `${integrationHead(r)}:hooked.txt`]),
          "hooked"
        );
        assert.deepEqual(
          defined(rows(r, "synced")[0], "synced record").data["resolved"],
          ["hooked.txt", "src/file.ts"]
        );
      } finally {
        r.cleanup();
      }
    });
  });

  it("leaves a stale uncommitted write in the caller through a clean or conflicting sync and withdraws it only when landing", async () => {
    await each(["clean", "conflicting"], async (mode) => {
      const r = await prepared();

      try {
        const stopped = await deliver(r, stopAt("deliver:before-commit"));

        assert.equal(stopped.exit, 2, JSON.stringify(stopped));

        // The integration moves on with a path that the earlier write did not cover.
        fs.writeFileSync(path.join(r.integration, "keep.txt"), "integration\n");

        const fixed = await r.run(["worktree", "commit", "--reason", "fix"]);

        assert.equal(fixed.exit, 0, JSON.stringify(fixed));

        const moved =
          mode === "clean"
            ? callerCommit(r, { "other.txt": "changed\n" })
            : callerCommit(r, { "keep.txt": "caller\n" });

        const edited = () =>
          fs.readFileSync(path.join(r.root, "src/file.ts"), "utf-8");

        const result = await deliver(r);

        refused(result, mode === "clean" ? "checks-required" : "sync-conflict");
        assert.equal(edited(), "delivered\n");
        assert.equal(r.git(["diff", "--name-only"]), "src/file.ts");
        assert.equal(rows(r, "withdrawn").length, 0);
        assert.equal(rows(r, "deliver-started").length, 1);

        if (mode === "conflicting") {
          resolveInIntegration(r, { "keep.txt": "resolved\n" });
          refused(await deliver(r), "checks-required");
          assert.equal(edited(), "delivered\n");
          assert.equal(rows(r, "withdrawn").length, 0);
        }

        await checked(r);
        await ruleFixesUnaffected(r);

        if (mode === "conflicting") {
          await noteSyncReview(r, r.session, integrationHead(r));
        }

        const landed = await deliver(r);

        assert.equal(landed.exit, 0, JSON.stringify(landed));
        assert.equal(rows(r, "withdrawn").length, 1);
        assert.equal(r.git(["rev-parse", "HEAD^"]), moved);
        assert.equal(
          tree(r, "HEAD"),
          tree(r, integrationHead(r), r.integration)
        );
        assert.equal(
          r.git(["status", "--porcelain", "--untracked-files=no"]),
          ""
        );
      } finally {
        r.cleanup();
      }
    });
  });
});

const conflicted = async () => {
  const r = await prepared();
  const start = head(r);
  const to = callerCommit(r, { "src/file.ts": "caller\n" });

  return { r, to, start };
};

describe("sync conflict in integration", () => {
  it("records the conflict paths, leaves the caller unchanged, reports it through resume and completes after resolution", async () => {
    const { r, to, start } = await conflicted();

    try {
      const before = integrationHead(r);
      const caller = callerState(r);
      const result = await deliver(r);

      refused(result, "sync-conflict");
      assert.match(JSON.stringify(result.output), /src\/file\.ts/u);
      assert.deepEqual(callerState(r), caller);
      assert.deepEqual(unmerged(r), ["src/file.ts"]);
      assert.deepEqual(
        rows(r, "sync-conflict").map((row) => row.data),
        [{ phase: "sync-conflict", to, paths: ["src/file.ts"] }]
      );
      assert.deepEqual(await resumeOf(r), {
        next: "inspect",
        reason: "sync-conflict",
        action: "worktree deliver",
      });

      // Integration-writing actions wait for the sync.
      const integrated = await r.run(
        ["worktree", "land", "T1"],
        undefined,
        true,
        r.deps.run,
        { handler: integrate }
      );

      const committed = await r.run(["worktree", "commit", "--reason", "x"]);

      refused(integrated, "sync-pending");
      refused(committed, "sync-pending");
      assert.match(JSON.stringify(committed.output), /worktree deliver/u);

      // An unresolved path refuses again and adds no record.
      const records = foldLedger(r.session).records.length;

      refused(await deliver(r), "sync-conflict");
      assert.equal(foldLedger(r.session).records.length, records);
      assert.equal(rows(r, "sync-conflict").length, 1);

      // A caller commit after the conflict does not change the recorded target.
      const later = callerCommit(r, { "second.txt": "later\n" });

      resolveInIntegration(r, { "src/file.ts": "resolved\n" });
      refused(await deliver(r), "checks-required");

      const merged = integrationHead(r);

      assert.deepEqual(parentsOf(r, merged), [merged, before, to]);
      assert.deepEqual(
        rows(r, "synced").map((row) => row.data),
        [
          {
            phase: "synced",
            from: start,
            to,
            head: before,
            merge: merged,
            resolved: ["src/file.ts"],
          },
        ]
      );
      assert.equal(r.git(["show", `${merged}:src/file.ts`]), "resolved");

      // The next call syncs the later commit.
      refused(await deliver(r), "checks-required");
      assert.equal(rows(r, "synced").at(-1)?.data["to"], later);

      await checked(r);
      await noteSyncReview(r, r.session, merged);

      const landed = await deliver(r);

      assert.equal(landed.exit, 0, JSON.stringify(landed));
      assert.equal(r.git(["rev-parse", "HEAD^"]), later);
      assert.equal(r.git(["show", "HEAD:src/file.ts"]), "resolved");
    } finally {
      r.cleanup();
    }
  });

  it("lists every resolved path across reruns, edits outside the conflict beside them and kept sides", async () => {
    await each(
      ["two-reruns", "staged-edit", "unstaged-edit", "modify-delete"],
      async (mode) => {
        // Modify/delete needs a file that the caller holds before the writer edits it.
        const r = await prepared(
          mode === "modify-delete"
            ? { ...base, "src/file.ts": "original\n" }
            : base
        );

        try {
          if (mode === "two-reruns") {
            // A second integration change that the caller will conflict with.
            fs.writeFileSync(path.join(r.integration, "keep.txt"), "mine\n");

            const fixed = await r.run([
              "worktree",
              "commit",
              "--reason",
              "fix",
            ]);

            assert.equal(fixed.exit, 0, JSON.stringify(fixed));
          }

          if (mode === "modify-delete") {
            r.git(["rm", "-q", "src/file.ts"]);
            r.git(["commit", "-q", "-m", "drop the file"]);
          } else {
            callerCommit(
              r,
              mode === "two-reruns"
                ? { "src/file.ts": "caller\n", "keep.txt": "theirs\n" }
                : { "src/file.ts": "caller\n" }
            );
          }

          refused(await deliver(r), "sync-conflict");

          if (mode === "two-reruns") {
            assert.deepEqual(unmerged(r), ["keep.txt", "src/file.ts"]);
            resolveInIntegration(r, { "src/file.ts": "resolved\n" });
            refused(await deliver(r), "sync-conflict");
            assert.deepEqual(
              rows(r, "sync-conflict").map((row) => row.data["paths"]),
              [["keep.txt", "src/file.ts"], ["keep.txt"]]
            );
            resolveInIntegration(r, { "keep.txt": "resolved\n" });
          } else if (mode === "modify-delete") {
            // Keeping the modified side equals the automatic result, so only the conflict record names the path.
            r.git(["add", "src/file.ts"], r.integration);
          } else {
            resolveInIntegration(r, { "src/file.ts": "resolved\n" });
            fs.writeFileSync(path.join(r.integration, "other.txt"), "edited\n");

            if (mode === "staged-edit") {
              r.git(["add", "other.txt"], r.integration);
            }
          }

          refused(await deliver(r), "checks-required");

          const synced = defined(rows(r, "synced")[0], "synced record");

          const expected = {
            "two-reruns": ["keep.txt", "src/file.ts"],
            "staged-edit": ["other.txt", "src/file.ts"],
            "unstaged-edit": ["other.txt", "src/file.ts"],
            "modify-delete": ["src/file.ts"],
          }[mode];

          assert.deepEqual(synced.data["resolved"], expected);

          if (mode.endsWith("-edit")) {
            assert.equal(
              r.git(["show", `${integrationHead(r)}:other.txt`]),
              "edited"
            );
          }
        } finally {
          r.cleanup();
        }
      }
    );
  });

  it("completes or refuses recovery-blocked on a rerun from each interrupted state", async () => {
    await each(
      [
        "after-started",
        "after-merge",
        "commit-hook-fails",
        "merge-refused",
        "head-moved",
      ],
      async (mode) => {
        const r = await prepared();

        try {
          const start = head(r);
          const before = integrationHead(r);
          const moved = callerCommit(r, { "other.txt": "changed\n" });
          let caller = callerState(r);

          if (mode === "after-started") {
            const stopped = await deliver(r, stopAt("sync:after-started"));

            assert.equal(stopped.exit, 2, JSON.stringify(stopped));
            assert.equal(integrationHead(r), before);
            assert.equal(rows(r, "synced").length, 0);
          }

          if (mode === "after-merge") {
            const stopped = await deliver(r, stopAt("sync:after-merge"));

            assert.equal(stopped.exit, 2, JSON.stringify(stopped));

            const merged = integrationHead(r);

            assert.notEqual(merged, before);
            assert.equal(rows(r, "synced").length, 0);

            // The rerun records the merge that Git already made.
            refused(await deliver(r), "checks-required");
            assert.equal(integrationHead(r), merged);
            assert.equal(
              defined(rows(r, "synced")[0], "synced").data["merge"],
              merged
            );
          }

          if (mode === "commit-hook-fails") {
            // A conflict resolved by hand, then a commit that a hook refuses.
            callerCommit(r, { "src/file.ts": "caller\n" });
            caller = callerState(r);
            refused(await deliver(r), "sync-conflict");
            resolveInIntegration(r, { "src/file.ts": "resolved\n" });
            hook(r, "commit-msg", "echo refused >&2\nexit 1");

            const blocked = await deliver(r);

            refused(blocked, "recovery-blocked");
            assert.match(JSON.stringify(blocked.output), /refused/u);
            assert.equal(rows(r, "synced").length, 0);
            assert.equal(integrationHead(r), before);

            fs.rmSync(path.join(r.root, ".git/hooks/commit-msg"));
            refused(await deliver(r), "checks-required");
            assert.equal(rows(r, "synced").length, 1);
          }

          if (mode === "merge-refused") {
            const lock = path.resolve(
              r.integration,
              r.git(
                [
                  "rev-parse",
                  "--path-format=absolute",
                  "--git-path",
                  "index.lock",
                ],
                r.integration
              )
            );

            fs.writeFileSync(lock, "");

            const blocked = await deliver(r);

            refused(blocked, "recovery-blocked");
            assert.equal(rows(r, "sync-started").length, 1);
            assert.equal(rows(r, "synced").length, 0);
            assert.equal(integrationHead(r), before);

            fs.rmSync(lock);
            refused(await deliver(r), "checks-required");
            assert.equal(rows(r, "sync-started").length, 1);
            assert.equal(rows(r, "synced").length, 1);
          }

          if (mode === "head-moved") {
            const stopped = await deliver(r, stopAt("sync:after-started"));

            assert.equal(stopped.exit, 2, JSON.stringify(stopped));
            r.git(
              ["commit", "-q", "--allow-empty", "-m", "other"],
              r.integration
            );

            refused(await deliver(r), "recovery-blocked");
            assert.equal(rows(r, "synced").length, 0);

            return;
          }

          if (mode === "after-started") {
            refused(await deliver(r), "checks-required");
            assert.deepEqual(parentsOf(r, integrationHead(r)).slice(1), [
              before,
              moved,
            ]);
            assert.equal(rows(r, "sync-started").length, 1);
          }

          assert.deepEqual(callerState(r), caller);
          assert.equal(
            defined(rows(r, "synced").at(-1), "synced").data["from"],
            start
          );
        } finally {
          r.cleanup();
        }
      }
    );
  });
});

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

const reviewedSource = [
  "# Work",
  "",
  "## Task Map",
  "| ID | Title | Outcome | Prerequisites | Criteria |",
  "| --- | --- | --- | --- | --- |",
  "| T1 | File | Works | none | SC1, SC2, SC3 |",
  "",
  "## Proposed Changes",
  "### T1 — File",
  "#### [MODIFY] src/file.ts",
  "- Purpose: implements behavior.",
  "",
  "## Success Criteria",
  "- [SC1] File works",
  "  - Changes: src/file.ts",
  '  - Check: `node -e "process.exit(0)"`',
  "  - Evidence: check",
  "- [SC2] File is reviewed",
  "  - Changes: src/file.ts",
  "  - Evidence: review",
  "  - Review: artifact: src/file.ts; scenario: inspect; pass: ok",
  "- [SC3] File is documented",
  "  - Changes: src/file.ts",
  "  - Evidence: review",
  "  - Review: artifact: src/file.ts; scenario: inspect; pass: ok",
  "",
  "## Verification Plan",
  "### Automated Tests",
  "- `node -e \"process.stdout.write('contract')\"`",
  "",
].join("\n");

const userRecord = async (
  r: Pick<Repo, "deps" | "session">,
  kind: "manual-complete" | "waiver",
  criterion: string
) => {
  await appendRecord(
    r.session,
    {
      kind,
      by: "user",
      quote: "I decided this",
      key: `${kind}:${criterion}`,
      data:
        kind === "waiver"
          ? { criterion, reason: "accepted by the user" }
          : { criterion, evidence: "manual/review.md" },
    },
    r.deps
  );
};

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

// The stub round, with the fields that resume reads: the level, a numbered slot and the pins.
const resumableReview = (r: Repo) => {
  const dir = captureIntegrationReview(r);
  const file = path.join(dir, "round.json");

  const round: unknown = JSON.parse(fs.readFileSync(file, "utf-8"));

  assert.ok(isRecord(round));
  fs.writeFileSync(
    file,
    JSON.stringify({
      ...round,
      level: "low",
      pins: null,
      roster: [{ slot: "reviewer[1]" }],
    })
  );
  fs.renameSync(
    path.join(dir, "gen-1/slots/reviewer.json"),
    path.join(dir, "gen-1/slots/reviewer[1].json")
  );
  fs.writeFileSync(
    path.join(dir, "gen-1/slots/reviewer[1].json"),
    JSON.stringify({
      slot: "reviewer[1]",
      state: "done",
      text: '{"status":"CLEAN","findings":[]}',
    })
  );
};

describe("delivery after a sync", () => {
  it("sends resume back to review after a sync when the integration holds a commit that no record covers", async () => {
    const r = await prepared();

    try {
      resumableReview(r);
      callerCommit(r, { "other.txt": "changed\n" });
      refused(await deliver(r), "checks-required");
      fs.writeFileSync(path.join(r.integration, "keep.txt"), "unrecorded\n");
      r.git(["add", "--", "keep.txt"], r.integration);
      r.git(["commit", "-q", "-m", "unrecorded"], r.integration);

      const resumed = await resumeOf(r);

      assert.deepEqual(resumed, {
        next: "review",
        reason: "target-moved",
        action: "review run",
      });
    } finally {
      r.cleanup();
    }
  });

  it("refuses checks-required after a sync until check run covers the merged tree, and passes manual and waived criteria", async () => {
    const r = await prepared(base, reviewedSource);

    try {
      await userRecord(r, "manual-complete", "SC2");

      const moved = callerCommit(r, { "other.txt": "changed\n" });

      refused(await deliver(r), "checks-required");

      const caller = callerState(r);
      const missing = await deliver(r);

      refused(missing, "checks-required");
      assert.match(missing.output.summary, /SC1/u);
      assert.match(missing.output.summary, /SC3/u);
      assert.doesNotMatch(missing.output.summary, /SC2/u);
      assert.deepEqual(callerState(r), caller);
      assert.equal(rows(r, "delivered").length, 0);

      await checked(r);

      const unsettled = await deliver(r);

      refused(unsettled, "checks-required");
      assert.match(unsettled.output.summary, /SC3/u);
      assert.doesNotMatch(unsettled.output.summary, /SC1/u);

      await userRecord(r, "waiver", "SC3");

      const landed = await deliver(r);

      assert.equal(landed.exit, 0, JSON.stringify(landed));
      assert.equal(r.git(["rev-parse", "HEAD^"]), moved);
    } finally {
      r.cleanup();
    }
  });

  it("refuses sync-review-required after a sync for a hand-resolved path until its note exists, also after a later clean sync", async () => {
    const r = await prepared();

    try {
      callerCommit(r, { "src/file.ts": "caller\n" });
      refused(await deliver(r), "sync-conflict");
      resolveInIntegration(r, { "src/file.ts": "resolved\n" });
      refused(await deliver(r), "checks-required");

      const merged = integrationHead(r);

      callerCommit(r, { "second.txt": "later\n" });
      refused(await deliver(r), "checks-required");
      assert.equal(rows(r, "synced").length, 2);
      await checked(r);

      const caller = callerState(r);
      const owed = await deliver(r);

      refused(owed, "sync-review-required");
      assert.ok(owed.output.summary.startsWith(`Sync merge ${merged} `));
      assert.deepEqual(callerState(r), caller);
      assert.equal(rows(r, "delivered").length, 0);

      const skeleton = syncReviewSkeleton(owed);

      assert.deepEqual(skeleton, {
        kind: "note",
        by: "orchestrator",
        key: `sync-review:${merged}:1`,
        data: { text: "" },
      });

      const unedited = await appendThroughCli(r, skeleton);

      assert.equal(unedited.exit, 1, JSON.stringify(unedited.output));
      assert.equal(unedited.output.reason, "invalid-record");
      refused(await deliver(r), "sync-review-required");

      const noted = await appendThroughCli(r, {
        ...skeleton,
        data: { text: "raised 1; confirmed 0; rejected none; mode inline" },
      });

      assert.equal(noted.exit, 0, JSON.stringify(noted.output));

      const landed = await deliver(r);

      assert.equal(landed.exit, 0, JSON.stringify(landed));
    } finally {
      r.cleanup();
    }
  });

  it("owes the sync review after a sync only for paths that the plan does not mark GENERATED", async () => {
    await each(
      [
        "generated-only",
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

          resolveInIntegration(
            r,
            mode === "generated-only"
              ? { "gen.txt": "regenerated\n", "gen-two.txt": "regenerated\n" }
              : { "gen.txt": "regenerated\n" }
          );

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

          if (mode !== "generated-only") {
            refused(await deliver(r), "sync-review-required");
            await noteSyncReview(r, r.session, firstMerge(r));
          }

          const landed = await deliver(r);

          assert.equal(landed.exit, 0, JSON.stringify(landed));
        } finally {
          r.cleanup();
        }
      }
    );
  });

  it("refuses sync-review-required after a sync for a repair commit until its note exists", async () => {
    const r = await prepared();

    try {
      const moved = callerCommit(r, { "other.txt": "changed\n" });

      refused(await deliver(r), "checks-required");
      assert.equal(
        Object.hasOwn(defined(rows(r, "synced")[0]).data, "resolved"),
        false
      );
      await repairInIntegration(r, { "keep.txt": "repaired\n" });
      await checked(r);
      await ruleFixesUnaffected(r);

      const owed = await deliver(r);

      refused(owed, "sync-review-required");
      assert.match(owed.output.summary, /repair/u);

      await noteSyncReview(r, r.session, firstMerge(r));

      const landed = await deliver(r);

      assert.equal(landed.exit, 0, JSON.stringify(landed));
      assert.equal(r.git(["rev-parse", "HEAD^"]), moved);
      assert.equal(r.git(["show", "HEAD:keep.txt"]), "repaired");
    } finally {
      r.cleanup();
    }
  });

  it("keys the sync-review skeleton one above the earlier note of the same merge when a later repair owes the review again", async () => {
    const r = await prepared();

    try {
      callerCommit(r, { "src/file.ts": "caller\n" });
      refused(await deliver(r), "sync-conflict");
      resolveInIntegration(r, { "src/file.ts": "resolved\n" });
      refused(await deliver(r), "checks-required");
      await checked(r);

      const merged = firstMerge(r);

      await noteSyncReview(r, r.session, merged);
      await repairInIntegration(r, { "keep.txt": "repaired\n" });
      await checked(r);
      await ruleFixesUnaffected(r);

      const skeleton = syncReviewSkeleton(await deliver(r));

      assert.equal(skeleton["key"], `sync-review:${merged}:2`);

      const noted = await appendThroughCli(r, {
        ...skeleton,
        data: { text: "raised 0; confirmed 0; rejected none; mode inline" },
      });

      assert.equal(noted.exit, 0, JSON.stringify(noted.output));

      const landed = await deliver(r);

      assert.equal(landed.exit, 0, JSON.stringify(landed));
    } finally {
      r.cleanup();
    }
  });

  it("keeps the sync-review skeleton whole in the summary when the resolved path list overflows it", async () => {
    const r = await prepared();

    try {
      const names = Array.from(
        { length: 24 },
        (_, index) =>
          `hand-resolved-path-with-a-long-descriptive-name-${index}.txt`
      );

      await repairInIntegration(
        r,
        Object.fromEntries(names.map((name) => [name, "integration\n"]))
      );
      callerCommit(
        r,
        Object.fromEntries(names.map((name) => [name, "caller\n"]))
      );
      refused(await deliver(r), "sync-conflict");
      resolveInIntegration(
        r,
        Object.fromEntries(names.map((name) => [name, "resolved\n"]))
      );
      refused(await deliver(r), "checks-required");
      await checked(r);

      const owed = await deliver(r);
      const skeleton = syncReviewSkeleton(owed);
      const { message } = narrow(owed.value, objectWith({ message: isString }));

      assert.equal(skeleton["key"], `sync-review:${firstMerge(r)}:1`);
      assert.ok(Buffer.byteLength(owed.output.summary, "utf-8") <= 1024);
      assert.ok(owed.output.summary.startsWith(`Sync merge ${firstMerge(r)} `));
      assert.ok(owed.output.summary.includes("…; skeleton {"));

      for (const name of names) {
        assert.ok(message.includes(`resolved ${name}`), name);
      }
    } finally {
      r.cleanup();
    }
  });

  it("blocks landing after a sync while a verification re-check is open", async () => {
    const r = await prepared();

    try {
      callerCommit(r, { "other.txt": "changed\n" });
      refused(await deliver(r), "checks-required");
      await repairInIntegration(r, { "keep.txt": "repaired\n" });
      await checked(r);
      await ruleFixesUnaffected(r);
      await appendRecord(
        r.session,
        {
          kind: "integrate",
          by: "orchestrator",
          data: {
            phase: "verification-recheck",
            cycle: 2,
            head: integrationHead(r),
            reason: "repair changed proved behaviour",
          },
        },
        r.deps
      );

      await noteSyncReview(r, r.session, firstMerge(r));

      const caller = callerState(r);

      refused(await deliver(r), "verification-required");
      assert.deepEqual(callerState(r), caller);
      assert.equal(rows(r, "delivered").length, 0);
      assert.deepEqual(await resumeOf(r), {
        next: "continue",
        reason: "verification-pending",
        action: "brief verifier",
      });
    } finally {
      r.cleanup();
    }
  });

  it("refuses verification-required for an unaddressed sync repair before any caller write", async () => {
    const r = await prepared();

    try {
      callerCommit(r, { "other.txt": "changed\n" });
      refused(await deliver(r), "checks-required");
      await repairInIntegration(r, { "keep.txt": "repaired\n" });
      await checked(r);

      await noteSyncReview(r, r.session, firstMerge(r));

      const caller = callerState(r);
      const owed = await deliver(r);

      refused(owed, "verification-required");
      assert.match(owed.output.summary, /keep\.txt/u);
      assert.deepEqual(callerState(r), caller);
      assert.equal(rows(r, "delivered").length, 0);
    } finally {
      r.cleanup();
    }
  });

  it("keeps a completed code review applicable after a sync and routes resume from checks to delivery", async () => {
    await each(["clean", "equal-tree", "hand-resolved"], async (mode) => {
      const r = await prepared();

      try {
        resumableReview(r);

        if (mode === "hand-resolved") {
          callerCommit(r, { "src/file.ts": "caller\n" });
          refused(await deliver(r), "sync-conflict");
          resolveInIntegration(r, { "src/file.ts": "resolved\n" });
        } else {
          // An equal-tree sync leaves the integration tree as it was.
          callerCommit(
            r,
            mode === "clean"
              ? { "other.txt": "changed\n" }
              : { "src/file.ts": "delivered\n" }
          );
        }

        refused(await deliver(r), "checks-required");

        assert.deepEqual(await resumeOf(r), {
          next: "continue",
          reason: "checks-pending",
          action: "check run",
        });

        await checked(r);

        if (mode === "hand-resolved") {
          assert.deepEqual(await resumeOf(r), {
            next: "continue",
            reason: "sync-review-pending",
            action: "brief explorer",
          });
          await noteSyncReview(r, r.session, firstMerge(r));
        }

        assert.deepEqual(await resumeOf(r), {
          next: "continue",
          reason: "delivery-pending",
          action: "worktree deliver",
        });

        const landed = await deliver(r);

        assert.equal(landed.exit, 0, JSON.stringify(landed));
        assert.deepEqual(
          fs.readdirSync(
            path.join(r.session, ".state/reviews/code-integration")
          ),
          ["round-1"]
        );
      } finally {
        r.cleanup();
      }
    });
  });
});

const parallelPlan = planSource.replace(
  "- Purpose: implements behavior.\n",
  [
    "- Purpose: implements behavior.",
    "#### [MODIFY] src/other.ts",
    "- Purpose: second file.",
    "#### [MODIFY] src/multi.txt",
    "- Purpose: many lines.",
    "",
  ].join("\n")
);

const lines = (edit: Record<number, string> = {}) =>
  Array.from(
    { length: 12 },
    (_, index) => `${edit[index + 1] ?? `line ${index + 1}`}\n`
  ).join("");

const parallelFiles = {
  ...base,
  "src/other.ts": "other\n",
  "src/multi.txt": lines(),
};

type Session = Pick<Repo, "level" | "run" | "session" | "integration">;

// One integrated increment of a session: its writer changes the given files.
const incrementOf = async (s: Session, files: Record<string, string>) => {
  await s.level();

  const made = await s.run(["worktree", "create", "T1"]);
  const writer = path.join(s.session, narrow(made.value, createdGuard).path);

  for (const [name, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(writer, name)), { recursive: true });
    fs.writeFileSync(path.join(writer, name), content);
  }

  const landed = await s.run(["worktree", "land", "T1"]);

  assert.equal(landed.exit, 0, JSON.stringify(landed));
};

describe("parallel sessions delivering into one caller branch", () => {
  const cases = {
    "different paths": {
      a: { "src/file.ts": "a\n" },
      b: { "src/other.ts": "b\n" },
    },
    "different hunks of one file": {
      a: { "src/multi.txt": lines({ 1: "first" }) },
      b: { "src/multi.txt": lines({ 12: "last" }) },
    },
    "the same lines": {
      a: { "src/file.ts": "a\n" },
      b: { "src/file.ts": "b\n" },
    },
    "equal changes": {
      a: { "src/file.ts": "same\n" },
      b: { "src/file.ts": "same\n" },
    },
  } satisfies Record<
    string,
    { a: Record<string, string>; b: Record<string, string> }
  >;

  it("parallel sessions land in either order, with one caller commit each unless the changes are equal", async () => {
    const modes = Object.keys(cases).flatMap((name) => [
      `${name}/a-first`,
      `${name}/b-first`,
    ]);

    await each(modes, async (mode) => {
      const [name = "", order] = mode.split("/");

      const [, increments] = defined(
        Object.entries(cases).find(([key]) => key === name),
        "case"
      );

      const r = await toolkitRepo(parallelPlan, parallelFiles);

      try {
        const twin = await r.second("20261023T0002Z-twin");
        const start = head(r);

        await incrementOf(r, increments.a);
        await incrementOf(twin, increments.b);

        const [first, second] = order === "a-first" ? [r, twin] : [twin, r];
        const landedFirst = await deliver(first);

        assert.equal(landedFirst.exit, 0, JSON.stringify(landedFirst));

        const firstCommit = head(r);

        if (name === "the same lines") {
          refused(await deliver(second), "sync-conflict");
          resolveInIntegration(
            { ...r, integration: second.integration },
            {
              "src/file.ts": "resolved\n",
            }
          );
          refused(await deliver(second), "checks-required");
          await checked(second);
          refused(await deliver(second), "sync-review-required");
          await noteSyncReview(
            r,
            second.session,
            r.git(["rev-parse", "HEAD"], second.integration)
          );
        } else {
          refused(await deliver(second), "checks-required");
          await checked(second);
        }

        const landedSecond = await deliver(second);

        assert.equal(landedSecond.exit, 0, JSON.stringify(landedSecond));

        const val = narrow(landedSecond.value, deliveredGuard);

        if (name === "equal changes") {
          assert.deepEqual(
            { committed: val.committed, noop: val.noop, commit: val.commit },
            { committed: false, noop: true, commit: firstCommit }
          );
          assert.equal(r.git(["rev-list", "--count", `${start}..HEAD`]), "1");

          return;
        }

        assert.equal(val.committed, true);
        assert.equal(r.git(["rev-list", "--count", `${start}..HEAD`]), "2");
        assert.equal(r.git(["rev-parse", "HEAD^"]), firstCommit);
        assert.equal(
          tree(r, "HEAD"),
          r.git(["rev-parse", "HEAD^{tree}"], second.integration)
        );
      } finally {
        r.cleanup();
      }
    });
  });
});
