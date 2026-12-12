import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";

import { integrate } from "../../skills/dispatch/scripts/toolkit/integrate.ts";
import {
  appendRecords,
  foldLedger,
} from "../../skills/dispatch/scripts/toolkit/ledger.ts";
import { textValue } from "../../skills/dispatch/scripts/toolkit/narrow.ts";
import {
  defined,
  flag,
  listOf,
  narrow,
  optional,
  text,
  withFields,
} from "../helpers/guards.ts";
import {
  DELIVER,
  planSource,
  ruleFixesUnaffected,
  toolkitRepo,
} from "./helpers/toolkit-repo.ts";

type Repo = Awaited<ReturnType<typeof toolkitRepo>>;

const rows = (r: Pick<Repo, "session">, phase: string) =>
  foldLedger(r.session).records.filter(
    (record) => record.kind === "integrate" && record.data.phase === phase
  );

const base = {
  "keep.txt": "keep\n",
  "other.txt": "other\n",
  "second.txt": "second\n",
};

const createdGuard = withFields({ path: text });

const deliveredGuard = withFields({
  committed: flag,
  commit: text,
  source: text,
  from: text,
  noop: optional(flag),
  paths: listOf(text),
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

const resumeOf = async (r: Repo) => {
  const status = await r.run(["status", "show", "--resume"]);

  assert.equal(status.exit, 0, JSON.stringify(status.output));

  const { next, reason, action } = narrow(
    status.value,
    withFields({ next: text, reason: text, action: text })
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
  await appendRecords(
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

describe("delivery after a sync", () => {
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
