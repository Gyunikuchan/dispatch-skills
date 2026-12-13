import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";

import { parseJson } from "../../skills/dispatch/scripts/lib/json.ts";
import type { JsonValue } from "../../skills/dispatch/scripts/lib/json.ts";
import { submit } from "../../skills/dispatch/scripts/toolkit/writers.ts";
import {
  defined,
  flag,
  listOf,
  narrow,
  nullable,
  numeric,
  optional,
  text,
  withFields,
} from "../helpers/guards.ts";
import type { Check } from "../helpers/guards.ts";
import { CLEAN } from "./helpers/e2e.ts";
import {
  setupTestSkill,
  toolkitRepo as createToolkitRepo,
} from "./helpers/toolkit-repo.ts";

const RepoChangeEntryGuard = withFields({
  cwd: text,
  paths: listOf(text),
});

const SlotRosterGuard = withFields({
  slot: text,
  reserve: optional(flag),
});

const RoundFileGuard = withFields({
  scope: text,
  roster: listOf(SlotRosterGuard),
  target: withFields({ base: text, head: text }),
  coverage: optional(text),
  coverageUse: optional(text),
  generation: optional(numeric),
  pins: optional(nullable(text)),
  level: optional(text),
});

const CreatedGuard = withFields({ path: text });

const PendingSlotDetailGuard = withFields({
  slot: text,
  replyPath: text,
  promptPath: optional(text),
  attempt: optional(text),
});

const PendingRunGuard = withFields({
  cliWave: optional(text),
  review: optional(text),
  pending: listOf(PendingSlotDetailGuard),
});

const RepositoryCheckGuard = withFields({
  state: text,
  reason: optional(text),
});

const ReviewResultGuard = withFields({
  path: optional(text),
  review: optional(text),
  round: optional(numeric),
  repositoryChanges: optional(listOf(RepoChangeEntryGuard)),
  repositoryCheck: optional(RepositoryCheckGuard),
});

const createdPath = (result: { value: JsonValue }) =>
  narrow(result.value, CreatedGuard).path;

const pendingRun = (result: { value: JsonValue }) =>
  narrow(result.value, PendingRunGuard);

const reviewResult = (result: { value: JsonValue }) =>
  narrow(result.value, ReviewResultGuard);

const readJson = <T>(filePath: string, guard: Check<T>) => {
  const parsed = parseJson(fs.readFileSync(filePath, "utf-8"));

  return narrow(parsed, guard);
};

const denied = () => {
  throw Object.assign(new Error("denied"), { code: "EACCES" });
};

const repositoryPaths = (value: JsonValue) =>
  narrow(value, listOf(RepoChangeEntryGuard)).flatMap((entry) => entry.paths);

const toolkitRepo = async (...args: Parameters<typeof createToolkitRepo>) => {
  const fixture = await createToolkitRepo(...args);

  const { deps } = fixture;

  // Mock review platforms expose one CLI mode when the test marks them live.
  deps.liveness = {};

  deps.modes = (platform) => (deps.liveness[platform] === true ? ["cli"] : []);

  return fixture;
};

// Runs only the submit step of `worktree land`, so the task candidate stays unintegrated for a task review.
const submitOnly = async (
  f: Pick<Awaited<ReturnType<typeof toolkitRepo>>, "run">,
  task = "T1"
) =>
  await f.run(["worktree", "land", task], undefined, true, undefined, {
    handler: submit,
  });

test("toolkit worktree review excludes unignored session state and preserves committed session blobs", async () => {
  const f = await toolkitRepo();

  try {
    fs.writeFileSync(path.join(f.root, ".gitignore"), "");
    fs.writeFileSync(
      path.join(f.session, "tracked.txt"),
      "committed session bytes\n"
    );
    f.git(["add", "."]);
    f.git(["commit", "-qm", "tracked session"]);
    fs.writeFileSync(
      path.join(f.session, "tracked.txt"),
      "changed session bytes\n"
    );
    fs.writeFileSync(
      path.join(f.session, "untracked.txt"),
      "untracked session bytes\n"
    );
    fs.writeFileSync(path.join(f.root, "src/file.ts"), "changed code\n");
    f.deps.skillRoot = setupTestSkill(f.deps, f.session, "native-skill", {
      reasoning: {
        codex: {
          nativeSubagentsOnly: true,
          targets: [{ low: { model: "native", effort: "high" } }],
        },
      },
      phases: { "code-review": { targets: { low: 1 }, rounds: { low: 2 } } },
    });
    f.deps.orchestrator = { platform: "codex", model: "native" };
    f.deps.liveness = {};

    const run = async (expected: number) => {
      const result = await f.run([
        "review",
        "run",
        "worktree",
        "--kind",
        "code",
        "--spec",
        "work.spec.md",
        "--level",
        "low",
        "--host",
        "codex",
      ]);

      assert.equal(result.exit, expected, JSON.stringify(result.output));

      for (const key of ["v", "run", "reply", "await", "at"]) {
        assert.equal(Object.hasOwn(result.output, key), false, key);
      }

      return result;
    };

    const pending = await run(4);

    assert.equal(pending.output.reason, "native-pending");
    assert.equal(pendingRun(pending).pending.length, 1);

    const slug = `code-worktree-${crypto
      .createHash("sha256")
      .update(`worktree@${f.git(["rev-parse", "HEAD"]).trim()}`)
      .digest("hex")}`;

    const metadata = path.join(
      f.session,
      ".state/reviews",
      slug,
      "round-1/round.json"
    );

    const before = readJson(metadata, RoundFileGuard);

    await Promise.all(
      pendingRun(pending).pending.map(async (slot) => {
        await fs.promises.writeFile(slot.replyPath, JSON.stringify(CLEAN));
      })
    );

    const clean = await run(0);

    assert.deepEqual(
      narrow(
        parseJson(
          fs.readFileSync(
            narrow(defined(reviewResult(clean).path, "path"), text),
            "utf-8"
          )
        ),
        withFields({ findings: listOf(text) })
      ).findings,
      []
    );

    const after = readJson(metadata, RoundFileGuard);

    assert.equal(after.target.head, before.target.head);

    const changed = f
      .git([
        "diff",
        "--name-only",
        `${before.target.base}..${before.target.head}`,
      ])
      .split(/\r?\n/u);

    assert.ok(changed.includes("src/file.ts"));
    assert.equal(
      changed.some((file) => file.startsWith(`${path.basename(f.session)}/`)),
      false
    );
    assert.equal(
      f.git([
        "diff",
        "--name-only",
        `${before.target.base}..${before.target.head}`,
        "--",
        path.basename(f.session),
      ]),
      ""
    );
    assert.equal(
      f.git([
        "show",
        `${before.target.head}:${path.basename(f.session)}/tracked.txt`,
      ]),
      "committed session bytes"
    );
    assert.equal(
      fs.readFileSync(path.join(f.session, "tracked.txt"), "utf-8"),
      "changed session bytes\n"
    );
    assert.equal(
      fs.readFileSync(path.join(f.session, "untracked.txt"), "utf-8"),
      "untracked session bytes\n"
    );
    f.git(["add", "src/file.ts"]);
    f.git(["commit", "-qm", "reviewed change"]);
    fs.writeFileSync(path.join(f.root, "src/file.ts"), "next change\n");

    const nextPending = await run(4);

    assert.equal(nextPending.output.reason, "native-pending");

    const next = `code-worktree-${crypto
      .createHash("sha256")
      .update(`worktree@${f.git(["rev-parse", "HEAD"]).trim()}`)
      .digest("hex")}`;

    assert.equal(
      fs.existsSync(
        path.join(f.session, ".state/reviews", next, "round-1/round.json")
      ),
      true
    );
    assert.equal(
      fs.existsSync(path.join(f.session, ".state/reviews", slug, "round-2")),
      false
    );
  } finally {
    f.cleanup();
  }
});

test("toolkit worktree review snapshots a gitignored session without failing on its exclusion", async () => {
  const f = await toolkitRepo();

  try {
    const top = defined(
      path.relative(f.root, f.session).split(path.sep)[0],
      "top"
    );

    fs.writeFileSync(path.join(f.root, ".gitignore"), `${top}/\n`);
    fs.writeFileSync(
      path.join(f.session, "tracked.txt"),
      "committed session bytes\n"
    );
    fs.writeFileSync(
      path.join(f.session, "deleted.txt"),
      "deleted session bytes\n"
    );
    f.git(["add", ".gitignore"]);
    f.git(["add", "-f", "--", path.relative(f.root, f.session)]);
    f.git(["commit", "-qm", "ignore session"]);
    fs.writeFileSync(
      path.join(f.session, "tracked.txt"),
      "changed session bytes\n"
    );
    fs.rmSync(path.join(f.session, "deleted.txt"));
    fs.writeFileSync(path.join(f.root, "src/file.ts"), "changed code\n");
    f.deps.skillRoot = setupTestSkill(f.deps, f.session, "native-skill", {
      reasoning: {
        codex: {
          nativeSubagentsOnly: true,
          targets: [{ low: { model: "native", effort: "high" } }],
        },
      },
      phases: { "code-review": { targets: { low: 1 }, rounds: { low: 2 } } },
    });
    f.deps.orchestrator = { platform: "codex", model: "native" };
    f.deps.liveness = {};

    const result = await f.run([
      "review",
      "run",
      "worktree",
      "--kind",
      "code",
      "--spec",
      "work.spec.md",
      "--level",
      "low",
      "--host",
      "codex",
    ]);

    assert.equal(
      result.output.reason,
      "native-pending",
      JSON.stringify(result.output)
    );

    const slug = `code-worktree-${crypto
      .createHash("sha256")
      .update(`worktree@${f.git(["rev-parse", "HEAD"]).trim()}`)
      .digest("hex")}`;

    const { target } = readJson(
      path.join(f.session, ".state/reviews", slug, "round-1/round.json"),
      RoundFileGuard
    );

    assert.deepEqual(
      f
        .git(["diff", "--name-only", `${target.base}..${target.head}`])
        .split(/\r?\n/u),
      ["src/file.ts"]
    );
    assert.equal(
      f.git([
        "show",
        `${target.head}:${path.relative(f.root, f.session).split(path.sep).join("/")}/tracked.txt`,
      ]),
      "committed session bytes"
    );
  } finally {
    f.cleanup();
  }
});

test("repository changes list a moved HEAD diff in a plan review including both rename sides", async () => {
  const f = await toolkitRepo();

  try {
    f.deps.skillRoot = setupTestSkill(f.deps, f.session, "checkout-skill", {
      reasoning: {
        claude: { targets: [{ low: { model: "native-model" } }] },
      },
      phases: { "plan-review": { targets: { low: 1 }, rounds: { low: 2 } } },
    });
    f.deps.orchestrator = { platform: "claude", model: null };
    f.deps.liveness = { claude: true };
    f.deps.delegate = async () => {
      await Promise.resolve();

      return {
        outcome: {
          status: "ok",
          text: JSON.stringify(CLEAN),
          sessionId: null,
        },
        invocations: [],
      };
    };

    await f.level("low");
    await f.approve();

    const run = async () =>
      await f.run([
        "review",
        "run",
        "work.plan.md",
        "--kind",
        "plan",
        "--spec",
        "work.spec.md",
        "--level",
        "low",
      ]);

    const launched = await run();

    assert.equal(launched.output.reason, "native-pending");

    const waved = await run();

    assert.equal(waved.output.reason, "native-pending");
    f.git(["mv", "src/file.ts", "src/renamed.ts"]);
    f.git(["commit", "-qm", "rename"]);

    for (const slot of pendingRun(waved).pending) {
      fs.writeFileSync(slot.replyPath, JSON.stringify(CLEAN));
    }

    const done = await run();

    assert.equal(done.exit, 0, JSON.stringify(done.output));

    const listed = new Set(
      repositoryPaths(defined(reviewResult(done).repositoryChanges, "changes"))
    );

    assert.ok(
      listed.has("src/file.ts"),
      JSON.stringify(reviewResult(done).repositoryChanges)
    );
    assert.ok(
      listed.has("src/renamed.ts"),
      JSON.stringify(reviewResult(done).repositoryChanges)
    );
  } finally {
    f.cleanup();
  }
});

test("repository changes report unavailable when checkout reads fail", async (t) => {
  const patches = [
    {
      name: "stat",
      patch: (target: string) => {
        const orig = fs.lstatSync;

        const stat = t.mock.method(
          fs,
          "lstatSync",
          (...args: Parameters<typeof orig>) => {
            const [targetPath] = args;

            if (text(targetPath) && path.resolve(targetPath) === target) {
              denied();
            }

            return orig(...args);
          }
        );

        return () => {
          stat.mock.restore();
        };
      },
    },
    {
      name: "read",
      patch: (target: string) => {
        const orig = fs.readFileSync;

        const origOpen = fs.openSync;

        const read = t.mock.method(
          fs,
          "readFileSync",
          (...args: Parameters<typeof orig>) => {
            const [targetPath] = args;

            if (text(targetPath) && path.resolve(targetPath) === target) {
              denied();
            }

            return orig(...args);
          }
        );

        // Content fingerprints stream through openSync: fail the open too, so a
        // read failure still surfaces as an unavailable check.
        const open = t.mock.method(
          fs,
          "openSync",
          (...args: Parameters<typeof origOpen>) => {
            const [targetPath] = args;

            if (text(targetPath) && path.resolve(targetPath) === target) {
              denied();
            }

            return origOpen(...args);
          }
        );

        return () => {
          open.mock.restore();
          read.mock.restore();
        };
      },
    },
    {
      name: "readlink",
      patch: (target: string) => {
        const origLstat = fs.lstatSync;

        const origLink = fs.readlinkSync;

        const stat = t.mock.method(
          fs,
          "lstatSync",
          (...args: Parameters<typeof origLstat>) => {
            const [targetPath] = args;

            if (text(targetPath) && path.resolve(targetPath) === target) {
              return {
                isSymbolicLink: () => true,
                isDirectory: () => false,
                mode: 0,
              } satisfies {
                isSymbolicLink: () => boolean;
                isDirectory: () => boolean;
                mode: number;
              };
            }

            return origLstat(...args);
          }
        );

        const link = t.mock.method(
          fs,
          "readlinkSync",
          (...args: Parameters<typeof origLink>) => {
            const [targetPath] = args;

            if (text(targetPath) && path.resolve(targetPath) === target) {
              denied();
            }

            return origLink(...args);
          }
        );

        return () => {
          link.mock.restore();
          stat.mock.restore();
        };
      },
    },
  ];

  const runMode = async (mode: (typeof patches)[number]) => {
    const f = await toolkitRepo();

    try {
      f.deps.skillRoot = setupTestSkill(f.deps, f.session, "checkout-skill", {
        reasoning: {
          claude: { targets: [{ low: { model: "native-model" } }] },
        },
        phases: {
          "code-review": { targets: { low: 1 }, rounds: { low: 2 } },
        },
      });
      f.deps.orchestrator = { platform: "claude", model: null };
      f.deps.liveness = { claude: true };
      f.deps.delegate = async () => {
        await Promise.resolve();

        return {
          outcome: {
            status: "ok",
            text: JSON.stringify(CLEAN),
            sessionId: null,
          },
          invocations: [],
        };
      };

      await f.level("low");
      await f.approve();

      const made = await f.run(["worktree", "create", "T1"]);

      assert.equal(made.exit, 0);
      fs.writeFileSync(
        path.resolve(f.session, createdPath(made), "src/file.ts"),
        "candidate\n"
      );

      const submitted = await submitOnly(f);

      assert.equal(submitted.exit, 0);

      const run = async () =>
        await f.run([
          "review",
          "run",
          "T1",
          "--kind",
          "code",
          "--spec",
          "work.spec.md",
          "--level",
          "low",
        ]);

      const launched = await run();

      assert.equal(launched.output.reason, "native-pending");

      const waved = await run();

      assert.equal(waved.output.reason, "native-pending");

      const target = path.join(f.root, "src/file.ts");

      fs.writeFileSync(target, `edit for ${mode.name}\n`);

      for (const slot of pendingRun(waved).pending) {
        fs.writeFileSync(slot.replyPath, JSON.stringify(CLEAN));
      }

      const restore = mode.patch(target);

      const done = await (async () => {
        try {
          return await run();
        } finally {
          restore();
        }
      })();

      assert.equal(done.exit, 0, `${JSON.stringify(done.output)} ${mode.name}`);
      assert.ok(
        reviewResult(done).repositoryCheck?.state === "unavailable",
        `${JSON.stringify(done.value)} ${mode.name}`
      );
    } finally {
      f.cleanup();
    }
  };

  // Modes share the global fs mocks, so a parallel restore would drop another mode's lstatSync patch.
  for (const mode of patches) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- sequential modes keep each fs patch isolated
    await runMode(mode);
  }
});

test("inter-round diff holds governed text from real Git", async () => {
  const f = await toolkitRepo();

  try {
    f.deps.skillRoot = setupTestSkill(f.deps, f.session, "inter-round-skill", {
      reasoning: { agy: { targets: [{ low: { model: "cli-model" } }] } },
      phases: { "plan-review": { targets: { low: 1 }, rounds: { low: 2 } } },
    });
    f.deps.liveness = { agy: true };
    f.deps.delegate = async () => {
      await Promise.resolve();

      return {
        outcome: {
          status: "ok",
          text: JSON.stringify(CLEAN),
          sessionId: null,
        },
        invocations: [],
      };
    };

    await f.level("low");
    await f.approve();

    const run = async () =>
      await f.run([
        "review",
        "run",
        "work.plan.md",
        "--kind",
        "plan",
        "--spec",
        "work.spec.md",
        "--level",
        "low",
      ]);

    const first = await run();

    assert.equal(first.exit, 0, JSON.stringify(first.output));

    const plan = path.join(f.root, "work.plan.md");

    fs.writeFileSync(
      plan,
      fs
        .readFileSync(plan, "utf-8")
        .replace(
          "- Purpose: implements behavior.",
          "- Purpose: implements behavior with a guard."
        )
    );

    const second = await run();

    assert.equal(second.exit, 0, JSON.stringify(second.output));

    const roundDir = path.join(
      path.dirname(
        path.dirname(narrow(defined(reviewResult(second).path, "path"), text))
      ),
      "round-2"
    );

    const diff = fs.readFileSync(
      path.join(roundDir, "inter-round.diff"),
      "utf-8"
    );

    assert.match(diff, /^\+- Purpose: implements behavior with a guard\.$/mu);
    assert.doesNotMatch(diff, /Review Findings & Resolutions|Budget \(/u);

    const roundJson = narrow(
      parseJson(fs.readFileSync(path.join(roundDir, "round.json"), "utf-8")),
      withFields({ interRound: withFields({ diff: text }) })
    );

    assert.equal(
      roundJson.interRound.diff,
      `\`${path.join(roundDir, "inter-round.diff")}\` (unified diff of the governed text)`
    );
  } finally {
    f.cleanup();
  }
});
