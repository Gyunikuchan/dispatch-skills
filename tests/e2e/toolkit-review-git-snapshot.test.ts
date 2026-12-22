import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";

import { parseJson } from "../../skills/dispatch/scripts/lib/json.ts";
import type { JsonValue } from "../../skills/dispatch/scripts/lib/json.ts";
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

const pendingRun = (result: { value: JsonValue }) =>
  narrow(result.value, PendingRunGuard);

const reviewResult = (result: { value: JsonValue }) =>
  narrow(result.value, ReviewResultGuard);

const readJson = <T>(filePath: string, guard: Check<T>) => {
  const parsed = parseJson(fs.readFileSync(filePath, "utf-8"));

  return narrow(parsed, guard);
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

type Repo = Awaited<ReturnType<typeof toolkitRepo>>;

const codexRound = (f: Repo) => {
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
};

const runWorktreeReview = async (f: Repo, expected: number) => {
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

  return result;
};

// Round folders are named by the HEAD they review, so the test finds them by prefix instead of re-deriving the hash.
const worktreeRounds = (session: string) =>
  fs
    .readdirSync(path.join(session, ".state/reviews"))
    .filter((name) => name.startsWith("code-worktree-"))
    .toSorted();

interface SessionRow {
  name: string;
  // Stages the session state of one row, committed or not, before the review.
  prepare: (f: Repo, session: string) => void;
  // Edits the session after the commit, so the round sees a change in each row.
  edit: (session: string) => void;
  // The unignored row also checks that a second round after a commit reviews its own HEAD.
  secondRound: boolean;
}

const sessionRows: SessionRow[] = [
  {
    name: "unignored session",
    prepare: (f, session) => {
      fs.writeFileSync(path.join(f.root, ".gitignore"), "");
      fs.writeFileSync(
        path.join(session, "tracked.txt"),
        "committed session bytes\n"
      );
      f.git(["add", "."]);
      f.git(["commit", "-qm", "tracked session"]);
    },
    edit: (session) => {
      fs.writeFileSync(
        path.join(session, "untracked.txt"),
        "untracked session bytes\n"
      );
    },
    secondRound: true,
  },
  {
    name: "gitignored session",
    prepare: (f, session) => {
      const top = defined(
        path.relative(f.root, session).split(path.sep)[0],
        "top"
      );

      fs.writeFileSync(path.join(f.root, ".gitignore"), `${top}/\n`);
      fs.writeFileSync(
        path.join(session, "tracked.txt"),
        "committed session bytes\n"
      );
      fs.writeFileSync(
        path.join(session, "deleted.txt"),
        "deleted session bytes\n"
      );
      f.git(["add", ".gitignore"]);
      f.git(["add", "-f", "--", path.relative(f.root, session)]);
      f.git(["commit", "-qm", "ignore session"]);
    },
    edit: (session) => {
      fs.rmSync(path.join(session, "deleted.txt"));
    },
    secondRound: false,
  },
];

test("a worktree review excludes session state from the diff and keeps committed session blobs", async () => {
  await Promise.all(
    sessionRows.map(async (row) => {
      const f = await toolkitRepo();

      try {
        row.prepare(f, f.session);
        fs.writeFileSync(
          path.join(f.session, "tracked.txt"),
          "changed session bytes\n"
        );
        row.edit(f.session);
        fs.writeFileSync(path.join(f.root, "src/file.ts"), "changed code\n");
        codexRound(f);

        const pending = await runWorktreeReview(f, 4);

        assert.equal(pending.output.reason, "native-pending", row.name);
        assert.equal(pendingRun(pending).pending.length, 1, row.name);

        const rounds = worktreeRounds(f.session);

        assert.equal(
          rounds.length,
          1,
          `${row.name} round folders: ${rounds.join(", ")}`
        );

        const [slug] = rounds;

        const metadata = path.join(
          f.session,
          ".state/reviews",
          defined(slug, "round folder"),
          "round-1/round.json"
        );

        const before = readJson(metadata, RoundFileGuard);

        await Promise.all(
          pendingRun(pending).pending.map(async (slot) => {
            await fs.promises.writeFile(slot.replyPath, JSON.stringify(CLEAN));
          })
        );

        const clean = await runWorktreeReview(f, 0);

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
          [],
          row.name
        );

        const after = readJson(metadata, RoundFileGuard);

        assert.equal(after.target.head, before.target.head, row.name);

        const sessionRel = path
          .relative(f.root, f.session)
          .split(path.sep)
          .join("/");

        const changed = f
          .git([
            "diff",
            "--name-only",
            `${before.target.base}..${before.target.head}`,
          ])
          .split(/\r?\n/u);

        assert.ok(
          changed.includes("src/file.ts"),
          `${row.name}: ${changed.join(", ")}`
        );
        assert.deepEqual(
          changed.filter((file) => file.startsWith(`${sessionRel}/`)),
          [],
          `${row.name} session files reach the diff`
        );
        assert.equal(
          f.git(["show", `${before.target.head}:${sessionRel}/tracked.txt`]),
          "committed session bytes",
          `${row.name} committed session blob`
        );
        assert.equal(
          fs.readFileSync(path.join(f.session, "tracked.txt"), "utf-8"),
          "changed session bytes\n",
          `${row.name} working session bytes`
        );

        if (row.secondRound) {
          assert.equal(
            fs.readFileSync(path.join(f.session, "untracked.txt"), "utf-8"),
            "untracked session bytes\n",
            `${row.name} untracked session bytes`
          );
          f.git(["add", "src/file.ts"]);
          f.git(["commit", "-qm", "reviewed change"]);
          fs.writeFileSync(path.join(f.root, "src/file.ts"), "next change\n");

          const nextPending = await runWorktreeReview(f, 4);

          assert.equal(nextPending.output.reason, "native-pending", row.name);

          const next = worktreeRounds(f.session).find((name) => name !== slug);

          assert.equal(
            fs.existsSync(
              path.join(
                f.session,
                ".state/reviews",
                defined(next, "next round folder"),
                "round-1/round.json"
              )
            ),
            true,
            `${row.name} second round reviews the new HEAD`
          );
          assert.equal(
            fs.existsSync(
              path.join(f.session, ".state/reviews", slug ?? "", "round-2")
            ),
            false,
            `${row.name} first round stays at one round`
          );
        }
      } finally {
        f.cleanup();
      }
    })
  );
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

test("review prompts carry no sensitive content from real Git, a renamed sensitive file included", async () => {
  const f = await toolkitRepo();

  try {
    const lines = Array.from({ length: 20 }, (_, i) => `KEEP_${i}=value`);

    fs.writeFileSync(path.join(f.root, ".env"), "API=before\n");
    fs.writeFileSync(
      path.join(f.root, "src/.env.prod"),
      `${lines.join("\n")}\n`
    );
    f.git(["add", "."]);
    f.git(["commit", "-qm", "tracked env files"]);
    fs.writeFileSync(path.join(f.root, ".env"), "API=hunter2-changed\n");
    f.git(["mv", "src/.env.prod", "src/settings.txt"]);
    fs.appendFileSync(
      path.join(f.root, "src/settings.txt"),
      "EXTRA=hunter2-renamed\n"
    );
    fs.writeFileSync(path.join(f.root, "src/file.ts"), "changed code\n");
    f.deps.skillRoot = setupTestSkill(f.deps, f.session, "packet-skill", {
      reasoning: { agy: { targets: [{ low: { model: "cli-model" } }] } },
      phases: { "code-review": { targets: { low: 1 }, rounds: { low: 2 } } },
    });
    f.deps.liveness = { agy: true };
    const prompts: string[] = [];

    f.deps.delegate = async (_platform, request) => {
      await Promise.resolve();
      prompts.push(fs.readFileSync(request.promptPath, "utf-8"));

      return {
        outcome: {
          status: "ok",
          text: JSON.stringify(CLEAN),
          sessionId: null,
        },
        invocations: [],
      };
    };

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
    ]);

    assert.equal(result.exit, 0, JSON.stringify(result.output));

    const prompt = defined(prompts[0], "a launched prompt");
    const packet = prompt.slice(prompt.indexOf("- Diff packet ("));

    assert.match(packet, /^\+changed code$/mu);
    assert.match(packet, /^ {2}3 sensitive path\(s\) omitted$/mu);
    assert.doesNotMatch(packet, /\.env|settings\.txt|KEEP_/u);
    assert.doesNotMatch(prompts.join("\n"), /hunter2|KEEP_/u);
  } finally {
    f.cleanup();
  }
});
