import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, test } from "node:test";

import { readManifest } from "../../../skills/dispatch/scripts/lib/session.ts";
import {
  renderExplorerBrief,
  renderTestCleanupBrief,
} from "../../../skills/dispatch/scripts/toolkit/brief-utility.ts";
import { renderVerifierBrief } from "../../../skills/dispatch/scripts/toolkit/brief-verifier.ts";
import { main } from "../../../skills/dispatch/scripts/toolkit/cli.ts";
import { delegateRun } from "../../../skills/dispatch/scripts/toolkit/delegate.ts";
import { deliver } from "../../../skills/dispatch/scripts/toolkit/deliver.ts";
import type { HandlerContext } from "../../../skills/dispatch/scripts/toolkit/handler.ts";
import {
  readJsonPayload,
  readTextPayload,
} from "../../../skills/dispatch/scripts/toolkit/input.ts";
import { commit } from "../../../skills/dispatch/scripts/toolkit/integrate.ts";
import {
  appendRecords,
  foldLedger,
} from "../../../skills/dispatch/scripts/toolkit/ledger.ts";
import { ToolError } from "../../../skills/dispatch/scripts/toolkit/output.ts";
import {
  checks as checkPlan,
  loadPlan,
} from "../../../skills/dispatch/scripts/toolkit/plan-view.ts";
import { defined, narrow, text, withFields } from "../../helpers/guards.ts";
import { sessionFixture } from "./helpers/session.ts";

const MINIMAL_PLAN = [
  "# Work",
  "",
  "## Task Map",
  "| ID | Title | Outcome | Prerequisites | Criteria |",
  "| --- | --- | --- | --- | --- |",
  "| T1 | File | Works | none | SC1 |",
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
  "",
  "## Verification Plan",
  "### Automated Tests",
  "- `node -e \"process.stdout.write('contract')\"`",
  "",
].join("\n");

const makeContext = (
  f: ReturnType<typeof sessionFixture>,
  args: string[],
  values: HandlerContext["values"] = {}
) => ({
  session: f.session,
  manifest: readManifest(f.session),
  args,
  values,
  deps: f.deps,
});

const assertInvalidInput = (fn: () => unknown) => {
  // oxlint-disable-next-line promise/prefer-await-to-callbacks -- assert.throws validator must stay synchronous; an async rewrite would change the assertion contract
  assert.throws(fn, (error: unknown) => {
    assert.ok(error instanceof ToolError);
    assert.equal(error.exit, 1);
    assert.equal(error.reason, "invalid-input");

    return true;
  });
};

const assertInvalidInputAsync = async <T>(fn: () => Promise<T>) => {
  await assert.rejects(fn, (error: unknown) => {
    assert.ok(error instanceof ToolError);
    assert.equal(error.exit, 1);
    assert.equal(error.reason, "invalid-input");

    return true;
  });
};

const renderedBriefText = (rendered: { value?: unknown }) =>
  fs.readFileSync(
    narrow(rendered.value, withFields({ briefPath: text })).briefPath,
    "utf-8"
  );

const kindOf = (rendered: { value?: unknown }) =>
  narrow(rendered.value, withFields({ briefPath: text, kind: text }));

describe("unified payload input reader and handlers", () => {
  test("readTextPayload reads file, stdin -, and inline flags with UTF-8 BOM stripping and fail-closed conflicts", () => {
    const f = sessionFixture({ memory: true });

    try {
      const file = f.artifact("question.txt", "\uFEFFWhy does 日本語 work?");
      assert.equal(
        readTextPayload(makeContext(f, [file]), {
          positional: "question",
          inlineFlag: "text",
          label: "question",
        }),
        "Why does 日本語 work?"
      );

      f.deps.readStdin = () => "\uFEFFCommit via stdin 日本語\n";
      assert.equal(
        readTextPayload(makeContext(f, [], { commit: "-" }), {
          fileFlag: "commit",
          inlineFlag: "message",
          label: "commit message",
        }),
        "Commit via stdin 日本語\n"
      );

      assert.equal(
        readTextPayload(makeContext(f, [], { text: "Inline question" }), {
          positional: "question",
          inlineFlag: "text",
          label: "question",
        }),
        "Inline question"
      );

      assertInvalidInput(() =>
        readTextPayload(makeContext(f, []), {
          positional: "question",
          inlineFlag: "text",
          label: "question",
        })
      );
      assertInvalidInput(() =>
        readTextPayload(makeContext(f, [file], { text: "dup" }), {
          positional: "question",
          inlineFlag: "text",
          label: "question",
        })
      );
      assertInvalidInput(() =>
        readTextPayload(makeContext(f, ["a", "b"]), {
          positional: "question",
          inlineFlag: "text",
          label: "question",
        })
      );
      assertInvalidInput(() =>
        readTextPayload(makeContext(f, [], { commit: file, message: "dup" }), {
          fileFlag: "commit",
          inlineFlag: "message",
          label: "commit message",
        })
      );
      assertInvalidInput(() =>
        readTextPayload(makeContext(f, [], { text: "   \n" }), {
          positional: "question",
          inlineFlag: "text",
          label: "question",
        })
      );

      const blankFile = f.artifact("blank.txt", "\uFEFF  \n");
      assertInvalidInput(() =>
        readTextPayload(makeContext(f, [blankFile]), {
          positional: "question",
          inlineFlag: "text",
          label: "question",
        })
      );
      f.deps.readStdin = () => "\uFEFF  ";
      assertInvalidInput(() =>
        readTextPayload(makeContext(f, ["-"]), {
          positional: "question",
          inlineFlag: "text",
          label: "question",
        })
      );
      delete f.deps.readStdin;
      assertInvalidInput(() =>
        readTextPayload(makeContext(f, ["-"]), {
          positional: "question",
          inlineFlag: "text",
          label: "question",
        })
      );
      assertInvalidInput(() =>
        readTextPayload(makeContext(f, [path.join(f.root, "missing.txt")]), {
          positional: "question",
          inlineFlag: "text",
          label: "question",
        })
      );
    } finally {
      f.cleanup();
    }
  });

  test("readJsonPayload supports file, stdin -, inline json, co-required direct flags, optionality, and conflicts", () => {
    const f = sessionFixture({ memory: true });

    try {
      const file = f.artifact(
        "values.json",
        '\uFEFF{"base":"abc","integrationPath":"int"}'
      );

      assert.deepEqual(
        readJsonPayload(makeContext(f, [file]), {
          positional: "values",
          inlineFlag: "json",
          label: "values",
        }),
        { base: "abc", integrationPath: "int" }
      );

      f.deps.readStdin = () => '\uFEFF{"objective":"Map","questions":["- Q?"]}';
      assert.deepEqual(
        readJsonPayload(makeContext(f, ["-"]), {
          positional: "values",
          inlineFlag: "json",
          label: "values",
        }),
        { objective: "Map", questions: ["- Q?"] }
      );

      assert.deepEqual(
        readJsonPayload(makeContext(f, [], { json: '{"k":1}' }), {
          positional: "values",
          inlineFlag: "json",
          label: "values",
        }),
        { k: 1 }
      );

      const directSpec = {
        positional: "values",
        inlineFlag: "json",
        direct: [
          { flag: "base", key: "base" },
          { flag: "integration-path", key: "integrationPath" },
        ] as const,
        label: "test-cleanup values",
      };

      assert.deepEqual(
        readJsonPayload(
          makeContext(f, [], {
            base: "deadbeef",
            "integration-path": ".state/int",
          }),
          directSpec
        ),
        { base: "deadbeef", integrationPath: ".state/int" }
      );

      assert.equal(
        readJsonPayload(makeContext(f, []), {
          fileFlag: "review-fix",
          inlineFlag: "review-fix-json",
          optional: true,
          label: "review-fix",
        }),
        undefined
      );

      // Conflicts and partial direct flags fail closed with invalid-input.
      assertInvalidInput(() =>
        readJsonPayload(makeContext(f, [file], { json: "{}" }), directSpec)
      );
      assertInvalidInput(() =>
        readJsonPayload(
          makeContext(f, [file], { base: "a", "integration-path": "b" }),
          directSpec
        )
      );
      assertInvalidInput(() =>
        readJsonPayload(
          makeContext(f, [], {
            json: "{}",
            base: "a",
            "integration-path": "b",
          }),
          directSpec
        )
      );
      assertInvalidInput(() =>
        readJsonPayload(makeContext(f, [], { base: "a" }), directSpec)
      );
      assertInvalidInput(() =>
        readJsonPayload(
          makeContext(f, [], { "integration-path": "b" }),
          directSpec
        )
      );
      assertInvalidInput(() =>
        readJsonPayload(
          makeContext(f, [], { base: "  ", "integration-path": "b" }),
          directSpec
        )
      );
      assertInvalidInput(() =>
        readJsonPayload(
          makeContext(f, [], { base: true, "integration-path": "b" }),
          directSpec
        )
      );
      assertInvalidInput(() =>
        readJsonPayload(
          makeContext(f, [], { "review-fix": file, "review-fix-json": "{}" }),
          {
            fileFlag: "review-fix",
            inlineFlag: "review-fix-json",
            optional: true,
            label: "review-fix",
          }
        )
      );
      assertInvalidInput(() =>
        readJsonPayload(makeContext(f, [], { json: "{broken" }), directSpec)
      );
    } finally {
      f.cleanup();
    }
  });

  test("readJsonPayload leaves an optional direct field absent, reads it when given, and still requires the others", () => {
    const f = sessionFixture({ memory: true });

    try {
      const spec = {
        positional: "values",
        inlineFlag: "json",
        direct: [
          { flag: "objective", key: "objective" },
          { flag: "questions", key: "questions" },
          { flag: "output-path", key: "outputPath", optional: true },
        ] as const,
        label: "explorer values",
      };

      assert.deepEqual(
        readJsonPayload(
          makeContext(f, [], { objective: "Map", questions: "How?" }),
          spec
        ),
        { objective: "Map", questions: "How?" }
      );

      assert.deepEqual(
        readJsonPayload(
          makeContext(f, [], {
            objective: "Map",
            questions: "How?",
            "output-path": "map.context.md",
          }),
          spec
        ),
        { objective: "Map", questions: "How?", outputPath: "map.context.md" }
      );

      // An optional flag alone, or a required flag without its partner, fails closed.
      assertInvalidInput(() =>
        readJsonPayload(
          makeContext(f, [], { "output-path": "map.context.md" }),
          spec
        )
      );
      assertInvalidInput(() =>
        readJsonPayload(makeContext(f, [], { objective: "Map" }), spec)
      );
      assertInvalidInput(() =>
        readJsonPayload(
          makeContext(f, [], {
            objective: "Map",
            questions: "How?",
            "output-path": " ",
          }),
          spec
        )
      );

      // A direct flag never mixes with another input form.
      assertInvalidInput(() =>
        readJsonPayload(
          makeContext(f, [], {
            objective: "Map",
            questions: "How?",
            json: "{}",
          }),
          spec
        )
      );
    } finally {
      f.cleanup();
    }
  });

  test("brief explorer renders a research brief from direct flags, a map brief with an output path, and writes nothing when the forms mix", async () => {
    const f = sessionFixture({ memory: true });

    try {
      f.deps.orchestrator = { platform: "codex", model: null };

      const research = await renderExplorerBrief(
        makeContext(f, [], { objective: "Explore inputs", questions: "How?" })
      );

      assert.equal(research.ok, true);
      assert.equal(kindOf(research).kind, "research");

      assert.match(
        fs.readFileSync(kindOf(research).briefPath, "utf-8"),
        /Explore inputs[\s\S]*How\?/u
      );

      const map = await renderExplorerBrief(
        makeContext(f, [], {
          objective: "Explore inputs",
          questions: "How?",
          "output-path": "inputs.context.md",
        })
      );

      assert.equal(kindOf(map).kind, "map");
      assert.match(
        fs.readFileSync(kindOf(map).briefPath, "utf-8"),
        /inputs\.context\.md/u
      );

      const briefs = path.join(f.session, ".state", "briefs");
      const before = fs.readdirSync(briefs);
      f.deps.readStdin = () => "{}";

      for (const mixed of [
        makeContext(f, [], {
          objective: "Explore",
          questions: "How?",
          json: "{}",
        }),
        makeContext(f, ["-"], { objective: "Explore", questions: "How?" }),
        makeContext(f, [], { "output-path": "inputs.context.md" }),
        makeContext(f, [], { objective: "Explore" }),
      ]) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
        await assertInvalidInputAsync(
          async () => await renderExplorerBrief(mixed)
        );
        assert.deepEqual(fs.readdirSync(briefs), before);
      }
    } finally {
      f.cleanup();
    }
  });

  test("delegateRun accepts stdin - with BOM and inline --text while rejecting conflicts and blanks", async () => {
    const f = sessionFixture({ memory: true });

    try {
      const skill = path.join(f.root, "skill");
      fs.mkdirSync(skill);
      fs.writeFileSync(
        path.join(skill, "config.jsonc"),
        JSON.stringify({
          reasoning: {
            codex: { targets: [{ medium: { model: "answer" } }] },
          },
        })
      );
      f.deps.skillRoot = skill;
      f.deps.orchestrator = { platform: "opencode", model: null };
      f.script("codex", "answer", "Answer from delegate");

      f.deps.readStdin = () => "\uFEFFQuestion from stdin?";
      const stdinResult = await delegateRun(makeContext(f, ["-"]));
      assert.equal(stdinResult.ok, true);
      assert.match(
        fs.readFileSync(defined(f.launches[0]).request.promptPath, "utf-8"),
        /Question from stdin\?/u
      );

      const inlineResult = await delegateRun(
        makeContext(f, [], { text: "Inline delegate question?" })
      );

      assert.equal(inlineResult.ok, true);
      assert.match(
        fs.readFileSync(defined(f.launches[1]).request.promptPath, "utf-8"),
        /Inline delegate question\?/u
      );

      const qFile = f.artifact("q.md", "File question?");
      await assertInvalidInputAsync(
        async () =>
          await delegateRun(makeContext(f, [qFile], { text: "Conflict" }))
      );
      await assertInvalidInputAsync(
        async () => await delegateRun(makeContext(f, [], { text: "   " }))
      );
    } finally {
      f.cleanup();
    }
  });

  test("brief handlers accept stdin -, inline --json, and test-cleanup co-required direct flags", async () => {
    const f = sessionFixture({ memory: true });

    try {
      f.artifact("mission.spec.md", "# Mission\n");
      f.artifact("work.plan.md", MINIMAL_PLAN);
      await appendRecords(
        f.session,
        {
          kind: "bind",
          key: "bind-brief",
          by: "orchestrator",
          data: { spec: "mission.spec.md", plan: "work.plan.md" },
        },
        f.deps
      );
      f.deps.orchestrator = { platform: "codex", model: null };

      // test-cleanup classifies the open integration's diff through Git; this stub reports one code path.
      fs.mkdirSync(path.join(f.session, ".state/worktrees/integration"), {
        recursive: true,
      });

      await appendRecords(
        f.session,
        {
          kind: "integrate",
          by: "tool",
          data: {
            phase: "opened",
            path: ".state/worktrees/integration",
            branch: "integration",
            base: "a".repeat(40),
            dest: { path: f.root, branch: "main" },
          },
        },
        f.deps
      );

      f.deps.run = async (argv) => {
        await Promise.resolve();

        return {
          exit: 0,
          stdout: argv.includes("rev-parse")
            ? `${"b".repeat(40)}\n`
            : "src/file.ts\0",
          stderr: "",
        };
      };

      // explorer via stdin - (BOM) and --json
      f.deps.readStdin = () =>
        '\uFEFF{"objective":"Explore","questions":["- How?"]}';
      const expStdin = await renderExplorerBrief(makeContext(f, ["-"]));
      assert.equal(expStdin.ok, true);

      const expInline = await renderExplorerBrief(
        makeContext(f, [], {
          json: '{"objective":"Explore","questions":["- How?"]}',
        })
      );

      assert.equal(expInline.ok, true);
      assert.equal(
        fs.readFileSync(
          narrow(expStdin.value, withFields({ briefPath: text })).briefPath,
          "utf-8"
        ),
        fs.readFileSync(
          narrow(expInline.value, withFields({ briefPath: text })).briefPath,
          "utf-8"
        )
      );
      await assertInvalidInputAsync(
        async () =>
          await renderExplorerBrief(makeContext(f, ["-"], { json: "{}" }))
      );
      await assertInvalidInputAsync(
        async () =>
          await renderExplorerBrief(makeContext(f, [], { json: "[]" }))
      );
      await assertInvalidInputAsync(
        async () =>
          await renderExplorerBrief(
            makeContext(f, [], {
              json: '{"objective":"Explore","questions":"- How?","extra":"x"}',
            })
          )
      );

      // verifier via stdin - and --json
      f.deps.readStdin = () =>
        '\uFEFF{"checkoutPath":"chk","base":"abc","specPath":"mission.spec.md","cycle":"1","focus":"Check SC1"}';
      const verStdin = await renderVerifierBrief(makeContext(f, ["-"]));
      assert.equal(verStdin.ok, true);

      const verInline = await renderVerifierBrief(
        makeContext(f, [], {
          json: '{"checkoutPath":"chk","base":"abc","specPath":"mission.spec.md","cycle":"1","focus":"Check SC1"}',
        })
      );

      assert.equal(verInline.ok, true);
      assert.equal(
        fs.readFileSync(
          narrow(verStdin.value, withFields({ briefPath: text })).briefPath,
          "utf-8"
        ),
        fs.readFileSync(
          narrow(verInline.value, withFields({ briefPath: text })).briefPath,
          "utf-8"
        )
      );

      // test-cleanup via --json, stdin -, and co-required --base + --integration-path
      const base = "a".repeat(40);
      const integrationPath = ".state/worktrees/integration";

      const cleanJson = await renderTestCleanupBrief(
        makeContext(f, [], { json: JSON.stringify({ base, integrationPath }) })
      );

      const cleanDirect = await renderTestCleanupBrief(
        makeContext(f, [], { base, "integration-path": integrationPath })
      );

      assert.equal(cleanJson.ok, true);
      assert.equal(cleanDirect.ok, true);
      assert.equal(
        fs.readFileSync(
          narrow(cleanJson.value, withFields({ briefPath: text })).briefPath,
          "utf-8"
        ),
        fs.readFileSync(
          narrow(cleanDirect.value, withFields({ briefPath: text })).briefPath,
          "utf-8"
        )
      );
      await assertInvalidInputAsync(
        async () => await renderTestCleanupBrief(makeContext(f, [], { base }))
      );
      await assertInvalidInputAsync(
        async () =>
          await renderTestCleanupBrief(
            makeContext(f, [], { "integration-path": integrationPath })
          )
      );
      await assertInvalidInputAsync(
        async () =>
          await renderTestCleanupBrief(
            makeContext(f, ["-"], { base, "integration-path": integrationPath })
          )
      );
      await assertInvalidInputAsync(
        async () =>
          await renderTestCleanupBrief(
            makeContext(f, [], {
              json: "{}",
              base,
              "integration-path": integrationPath,
            })
          )
      );
    } finally {
      f.cleanup();
    }
  });

  test("verifier cycle accepts a positive integer or a digit string and refuses every other form naming the expected form", async () => {
    const f = sessionFixture({ memory: true });

    try {
      f.artifact("mission.spec.md", "# Mission\n");
      f.deps.orchestrator = { platform: "codex", model: null };

      const render = async (cycle: string) =>
        await renderVerifierBrief(
          makeContext(f, [], {
            json: `{"checkoutPath":"chk","base":"abc","specPath":"mission.spec.md","cycle":${cycle},"focus":"Check SC1"}`,
          })
        );

      const numeric = renderedBriefText(await render("2"));
      assert.equal(renderedBriefText(await render('"2"')), numeric);
      assert.match(numeric, /verification\/2/u);

      for (const cycle of ["0", "-1", "1.5", "9007199254740993", '"01"']) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- each refusal is observed against the same fixture
        await assert.rejects(
          async () => await render(cycle),
          (error: unknown) => {
            assert.ok(error instanceof ToolError, cycle);
            assert.equal(error.exit, 1, cycle);
            assert.equal(error.reason, "invalid-input", cycle);
            assert.match(error.message, /positive/u, cycle);

            return true;
          },
          cycle
        );
      }
    } finally {
      f.cleanup();
    }
  });

  test("integrate commit supports stdin - and inline json flags while rejecting conflicts before stdin read", async () => {
    const f = sessionFixture({ memory: true });

    try {
      const from = "a".repeat(40);
      const to = "b".repeat(40);
      const tree = "c".repeat(40);

      fs.mkdirSync(path.join(f.session, ".state/worktrees/integration"), {
        recursive: true,
      });
      f.artifact("mission.spec.md", "# Mission\n");
      f.artifact(
        "work.plan.md",
        [
          "# Work",
          "## Task Map",
          "| ID | Title | Outcome | Prerequisites | Criteria |",
          "| --- | --- | --- | --- | --- |",
          "| T1 | Tests | Tests pass | none | SC1 |",
          "## Proposed Changes",
          "### T1 — Tests",
          "#### [MODIFY] tests/step.ts",
          "- Purpose: Tests behavior.",
          "## Success Criteria",
          "- [SC1] Tests pass",
          "  - Changes: tests/step.ts",
          "  - Tests: tests/step.ts",
          "  - Check: `node --version`",
          "  - Evidence: check",
          "## Verification Plan",
          "### Automated Tests",
          "- `node --version`",
        ].join("\n")
      );
      await appendRecords(
        f.session,
        {
          kind: "bind",
          key: "bind-brief",
          by: "orchestrator",
          data: { spec: "mission.spec.md", plan: "work.plan.md" },
        },
        f.deps
      );
      await appendRecords(
        f.session,
        {
          kind: "integrate",
          key: "opened-1",
          by: "tool",
          data: {
            phase: "opened",
            path: ".state/worktrees/integration",
            branch: "dispatch/test/integration",
            base: from,
            dest: { path: f.root, branch: "main" },
          },
        },
        f.deps
      );

      const check = defined(
        checkPlan(
          loadPlan(foldLedger(f.session), readManifest(f.session))
        ).find((row) => row.criterion === "SC1")
      );

      await appendRecords(
        f.session,
        {
          kind: "evidence",
          key: "ev-1",
          by: "tool",
          data: {
            criterion: "SC1",
            commandDigest: check.commandDigest,
            tree,
            before: tree,
            after: tree,
            clean: true,
            exit: 0,
            path: ".state/evidence/test.json",
          },
        },
        f.deps
      );

      let head = from;
      // eslint-disable-next-line typescript/promise-function-async -- mock returns a Promise; async would require a no-op await
      f.deps.run = (argv) => {
        const args = argv.slice(1);

        if (args[0] === "rev-parse") {
          let stdout: string;

          if (args[1] === "HEAD") {
            stdout = head;
          } else if (args[1] === "HEAD^") {
            stdout = from;
          } else {
            stdout = tree;
          }

          return Promise.resolve({
            exit: 0,
            stdout,
            stderr: "",
          });
        }

        if (args[0] === "diff") {
          return Promise.resolve({
            exit: 0,
            stdout: "tests/step.ts\0",
            stderr: "",
          });
        }

        if (args[0] === "commit") {
          head = to;

          return Promise.resolve({ exit: 0, stdout: "", stderr: "" });
        }

        if (args[0] === "ls-files" || args[0] === "add" || args[0] === "log") {
          return Promise.resolve({ exit: 0, stdout: "", stderr: "" });
        }

        throw new Error(`Unexpected Git call: ${JSON.stringify(argv)}`);
      };

      const reviewFix = {
        review: "code-integration",
        round: 1,
        generation: 1,
        findings: ["R1-F001"],
        from,
      };

      const inlineFix = await commit(
        makeContext(f, [], {
          reason: "apply review fix",
          "review-fix-json": JSON.stringify(reviewFix),
        })
      );

      assert.equal(inlineFix.ok, true);
      assert.equal(
        narrow(
          foldLedger(f.session).records.findLast((r) => r.data.phase === "fix")
            ?.data["reviewFix"],
          withFields({ review: text })
        ).review,
        "code-integration"
      );

      f.deps.readStdin = () =>
        `\uFEFF${JSON.stringify({ removed: ["SC1"], deleted: 1, merged: 0 })}`;

      const stdinCleanup = await commit(
        makeContext(f, [], { reason: "cleanup", "test-cleanup": "-" })
      );

      assert.equal(stdinCleanup.ok, true);
      assert.equal(
        foldLedger(f.session).records.findLast(
          (r) => r.data.phase === "test-cleanup"
        )?.data["deleted"],
        1
      );

      let stdinReads = 0;
      f.deps.readStdin = () => {
        stdinReads += 1;

        return "{}";
      };

      await assertInvalidInputAsync(
        async () =>
          await commit(
            makeContext(f, [], {
              reason: "x",
              "review-fix": "-",
              "test-cleanup-json": '{"removed":["SC1"],"deleted":1,"merged":0}',
            })
          )
      );
      assert.equal(
        stdinReads,
        0,
        "cross-group conflict fails before reading stdin"
      );
      await assertInvalidInputAsync(
        async () =>
          await commit(
            makeContext(f, [], {
              reason: "x",
              "review-fix": "-",
              "review-fix-json": JSON.stringify(reviewFix),
            })
          )
      );
      await assertInvalidInputAsync(
        async () =>
          await commit(
            makeContext(f, [], {
              reason: "x",
              "test-cleanup": "-",
              "test-cleanup-json": '{"removed":["SC1"],"deleted":1,"merged":0}',
            })
          )
      );

      // Zero counts parse and reach the recorded-cleanup gate (exit 4); invalid-record comes from validateReviewFix.
      await assert.rejects(
        async () =>
          await commit(
            makeContext(f, [], {
              reason: "x",
              "test-cleanup-json": '{"removed":[],"deleted":0,"merged":0}',
            })
          ),
        (error: unknown) =>
          error instanceof ToolError &&
          error.exit === 4 &&
          error.reason === "test-cleanup-recorded"
      );
      await assert.rejects(
        async () =>
          await commit(
            makeContext(f, [], {
              reason: "x",
              "review-fix-json": '{"review":"code-integration"}',
            })
          ),
        (error: unknown) =>
          error instanceof ToolError &&
          error.exit === 1 &&
          error.reason === "invalid-record"
      );
    } finally {
      f.cleanup();
    }
  });

  test("deliver requires one non-blank commit message and reads nothing before it", async () => {
    const f = sessionFixture({ memory: true });

    try {
      const refusals: [string, Parameters<typeof makeContext>[2], string?][] = [
        ["no flag", {}],
        ["both flags", { commit: "-", message: "conflict" }],
        ["blank message", { message: "   \n" }],
        ["blank stdin after the BOM", { commit: "-" }, "﻿  "],
      ];

      for (const [, values, stdin] of refusals) {
        f.deps.readStdin = () => stdin ?? "";
        // oxlint-disable-next-line eslint/no-await-in-loop -- each refusal is checked on its own.
        await assertInvalidInputAsync(
          async () => await deliver(makeContext(f, [], values))
        );
      }

      assert.equal(foldLedger(f.session).records.length, 0);
    } finally {
      f.cleanup();
    }
  });

  test("cli action-scoping rejects payload flags on unrelated actions", async () => {
    const f = sessionFixture({ memory: true });

    try {
      for (const scopedArgs of [
        ["status", "show", "--json", "{}", "--session", f.session],
        ["status", "show", "--text", "hi", "--session", f.session],
        ["status", "show", "--message", "hi", "--session", f.session],
        ["status", "show", "--base", "a".repeat(40), "--session", f.session],
        [
          "status",
          "show",
          "--integration-path",
          ".state/worktrees/integration",
          "--session",
          f.session,
        ],
        ["status", "show", "--review-fix-json", "{}", "--session", f.session],
        ["status", "show", "--test-cleanup-json", "{}", "--session", f.session],
      ]) {
        f.lines.length = 0;
        // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
        assert.equal(await main(scopedArgs, f.deps), 1, scopedArgs.join(" "));
        assert.equal(f.output().reason, "invalid-input", scopedArgs.join(" "));
      }
    } finally {
      f.cleanup();
    }
  });

  test("multi-form input refusal names the accepted form and the forms given", () => {
    const f = sessionFixture({ memory: true });

    try {
      const file = f.artifact("values.json", "{}");

      const spec = {
        positional: "values",
        inlineFlag: "json",
        direct: [
          { flag: "base", key: "base" },
          { flag: "integration-path", key: "integrationPath" },
        ] as const,
        label: "test-cleanup values",
      };

      const refusalOf = (
        args: string[],
        values: HandlerContext["values"]
      ): string => {
        try {
          readJsonPayload(makeContext(f, args, values), spec);
        } catch (error) {
          assert.ok(error instanceof ToolError);
          assert.equal(error.exit, 1);
          assert.equal(error.reason, "invalid-input");

          return error.message;
        }

        return assert.fail("expected a refusal");
      };

      const positionalAndInline = refusalOf([file], { json: "{}" });

      assert.match(
        positionalAndInline,
        /^test-cleanup values accepts only one input form/u
      );
      assert.match(positionalAndInline, /given: <values>, --json;/u);
      assert.match(
        positionalAndInline,
        /accepted: .*values.*--json.*--base.*--integration-path/u
      );

      const inlineAndDirect = refusalOf([], {
        json: "{}",
        base: "a",
        "integration-path": "b",
      });

      assert.match(
        inlineAndDirect,
        /given: --json, --base, --integration-path;/u
      );
    } finally {
      f.cleanup();
    }
  });
});
