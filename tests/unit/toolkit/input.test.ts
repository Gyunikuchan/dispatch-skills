import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, test } from "node:test";

import { readConfig } from "../../../skills/dispatch/scripts/lib/config.ts";
import { readManifest } from "../../../skills/dispatch/scripts/lib/session.ts";
import { renderVerifierBrief } from "../../../skills/dispatch/scripts/toolkit/brief-verifier.ts";
import { main } from "../../../skills/dispatch/scripts/toolkit/cli.ts";
import { commit } from "../../../skills/dispatch/scripts/toolkit/commit.ts";
import type { HandlerContext } from "../../../skills/dispatch/scripts/toolkit/handler.ts";
import {
  readJsonPayload,
  readTextPayload,
} from "../../../skills/dispatch/scripts/toolkit/input.ts";
import { foldLedger } from "../../../skills/dispatch/scripts/toolkit/ledger.ts";
import { ToolError } from "../../../skills/dispatch/scripts/toolkit/output.ts";
import { rowsOf } from "../../../skills/dispatch/scripts/toolkit/records.ts";
import { cleanSpec, planOf, FILE_PLAN } from "../../helpers/artifacts.ts";
import {
  defined,
  jsonObject,
  listOf,
  narrow,
  optional,
  readJson,
  text,
  withFields,
} from "../../helpers/guards.ts";
import {
  recordOpened,
  recordPlanChecks,
  recordBound,
} from "../../helpers/ledger-setup.ts";
import { sessionFixture } from "../../helpers/session-world.ts";
import { copySkill } from "../../helpers/skill-copy.ts";

const makeContext = (
  f: ReturnType<typeof sessionFixture>,
  args: string[],
  values: HandlerContext["values"] = {}
) => ({
  session: f.session,
  manifest: readManifest(f.session),
  args,
  values,
  host: f.caller.host,
  config: readConfig(f.deps.skillRoot),
  deps: f.deps,
  phases: {},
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

const openBriefSession = async (f: ReturnType<typeof sessionFixture>) => {
  f.artifact("mission.spec.md", "# Mission\n");
  f.artifact("work.plan.md", FILE_PLAN);
  await recordBound(f, { spec: "mission.spec.md", plan: "work.plan.md" });
  f.caller.host = "codex";

  fs.mkdirSync(path.join(f.session, ".state/worktrees/integration"), {
    recursive: true,
  });

  await recordOpened(f, "a".repeat(40));

  f.deps.run = async (argv) => {
    await Promise.resolve();

    const clean =
      argv.includes("ls-files") ||
      (argv.includes("diff") && argv.includes("HEAD"));

    if (argv.includes("rev-parse")) {
      return { exit: 0, stdout: `${"b".repeat(40)}\n`, stderr: "" };
    }

    return { exit: 0, stdout: clean ? "" : "src/file.test.ts\0", stderr: "" };
  };
};

const openCommitSession = async (f: ReturnType<typeof sessionFixture>) => {
  const from = "a".repeat(40);
  const to = "b".repeat(40);
  const tree = "c".repeat(40);

  fs.mkdirSync(path.join(f.session, ".state/worktrees/integration"), {
    recursive: true,
  });
  f.artifact("mission.spec.md", "# Mission\n");
  f.artifact(
    "work.plan.md",
    planOf(
      [
        {
          id: "T1",
          title: "Tests",
          criteria: ["SC1"],
          files: ["[MODIFY] tests/step.ts"],
        },
      ],
      { checks: ["node --version"] }
    )
  );
  await recordBound(f, { spec: "mission.spec.md", plan: "work.plan.md" });
  await recordOpened(f, from);

  await recordPlanChecks(f, tree);

  let head = from;
  // eslint-disable-next-line typescript/promise-function-async -- mock returns a Promise; async would require a no-op await
  f.deps.run = (argv) => {
    const args = argv.slice(1);

    if (args[0] === "rev-parse") {
      return Promise.resolve({
        exit: 0,
        stdout: args[1] === "HEAD" ? head : tree,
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

  return { from };
};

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

  test("readJsonPayload reads stdin for a bare - in every inline JSON flag but readTextPayload keeps - as text", () => {
    const f = sessionFixture({ memory: true });

    try {
      f.deps.readStdin = () => '\uFEFF{"k":1}';

      for (const flag of ["json", "review-fix-json"]) {
        assert.deepEqual(
          readJsonPayload(makeContext(f, [], { [flag]: "-" }), {
            inlineFlag: flag,
            label: "values",
          }),
          { k: 1 },
          flag
        );
      }

      f.deps.readStdin = () => "{broken";
      assert.throws(
        () =>
          readJsonPayload(makeContext(f, [], { json: "-" }), {
            inlineFlag: "json",
            label: "values",
          }),
        {
          reason: "invalid-input",
          message: /values from stdin is not valid JSON/u,
        }
      );

      delete f.deps.readStdin;
      assertInvalidInput(() =>
        readJsonPayload(makeContext(f, [], { json: "-" }), {
          inlineFlag: "json",
          label: "values",
        })
      );

      f.deps.readStdin = () => {
        throw new Error("closed");
      };

      assertInvalidInput(() =>
        readJsonPayload(makeContext(f, [], { json: "-" }), {
          inlineFlag: "json",
          label: "values",
        })
      );

      f.deps.readStdin = () => "ignored";
      assert.equal(
        readTextPayload(makeContext(f, [], { text: "-" }), {
          positional: "question",
          inlineFlag: "text",
          label: "question",
        }),
        "-"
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
        label: "diff values",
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

  test("readJsonPayload splits a list flag at its commas", () => {
    const f = sessionFixture({ memory: true });

    try {
      assert.deepEqual(
        readJsonPayload(makeContext(f, [], { affects: "T1, T2" }), {
          direct: [{ flag: "affects", key: "affects", list: true }],
          label: "fields",
        }),
        { affects: ["T1", "T2"] }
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

  test("verifier cycle takes a digit string as the same number", async () => {
    const f = sessionFixture({ memory: true });

    try {
      f.artifact("verifier.spec.md", cleanSpec());
      f.caller.host = "codex";

      const render = async (cycle: string) =>
        await renderVerifierBrief(
          makeContext(f, [], {
            json: `{"checkoutPath":"chk","base":"abc","specPath":"verifier.spec.md","cycle":${cycle},"constraints":"Check SC1"}`,
          })
        );

      const numeric = renderedBriefText(await render("2"));
      assert.equal(renderedBriefText(await render('"2"')), numeric);
      assert.match(numeric, /verification\/2/u);
    } finally {
      f.cleanup();
    }
  });

  test("worktree commit refuses two payloads before it reads stdin and an incomplete review fix", async () => {
    const f = sessionFixture({ memory: true });

    try {
      await openCommitSession(f);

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
              "review-fix-json": "{}",
            })
          )
      );
      assert.equal(stdinReads, 0, "two forms fail before reading stdin");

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

  test("worktree commit refuses a commit without a non-blank reason", async () => {
    const f = sessionFixture({ memory: true });

    try {
      await openCommitSession(f);

      const reviewFix = JSON.stringify({
        review: "code-integration",
        round: 1,
        generation: 1,
        findings: ["R1-F001"],
        from: "a".repeat(40),
      });

      for (const values of [
        {},
        { reason: " " },
        { "review-fix-json": reviewFix },
      ]) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- each refusal is observed against the same fixture
        await assertInvalidInputAsync(
          async () => await commit(makeContext(f, [], values))
        );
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
        label: "diff values",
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
        /^diff values accepts only one input form/u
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

// Runs one CLI call; stdin is readable only when the call passes it.
const cli = async (
  f: ReturnType<typeof sessionFixture>,
  args: string[],
  stdin?: string
) => {
  f.lines.length = 0;
  f.deps.readStdin = () => {
    if (stdin === undefined) {
      throw new Error("unexpected stdin read");
    }

    return stdin;
  };

  const exit = await main([...args, "--session", f.session], f.deps);
  const output = f.output();

  return {
    exit,
    output,
    value: output.path === null ? null : readJson(output.path, jsonObject),
  };
};

const briefOf = (value: unknown) =>
  fs.readFileSync(
    narrow(value, withFields({ briefPath: text })).briefPath,
    "utf-8"
  );

const warningsOf = (value: unknown) =>
  narrow(value, withFields({ warnings: optional(listOf(text)) })).warnings;

// The file, stdin and inline forms of one worktree commit payload.
const payloadForms = (flag: string, json: string, file: string) =>
  [
    ["file", [`--${flag}`, file], undefined],
    ["stdin", [`--${flag}`, "-"], `\uFEFF${json}`],
    ["inline", [`--${flag}-json`, json], undefined],
  ] as const;

describe("CLI payload forms", () => {
  test("brief explorer and brief verifier take a file, stdin - and inline json, and refuse mixed forms", async () => {
    const f = sessionFixture({ memory: true });

    try {
      await openBriefSession(f);
      f.artifact("verifier.spec.md", cleanSpec());

      const host = ["--host", "codex"];

      const cases = [
        {
          action: ["brief", "explorer"],
          payload: {
            objective: "Map inputs",
            questions: ["How do inputs parse?"],
          },
          marker: "How do inputs parse?",
          warnings: undefined,
        },
        {
          action: ["brief", "verifier"],
          payload: {
            checkoutPath: "chk",
            base: "abc",
            specPath: "verifier.spec.md",
            cycle: "1",
            constraints: "Check CLI inputs",
          },
          marker: "Check CLI inputs",
          // The bound plan holds commands, and the session has no credited check.
          warnings: [
            "no plan check earned credit for 2 command(s): the checkout has uncommitted changes (dirty); commit or discard the work, then run `check run`",
          ],
        },
      ];

      // Briefs route through the config's tables, so they render against a skill with its own config.
      f.deps.skillRoot = copySkill(path.join(f.root, "configured-skill"), {
        reasoning: { codex: { targets: [{ low: { model: "reader" } }] } },
        utility: { codex: { model: "stub", "context-limit": 300_000 } },
      });

      for (const { action, payload, marker, warnings } of cases) {
        const json = JSON.stringify(payload);
        const file = f.artifact(`${defined(action[1])}.json`, json);

        for (const [form, args, stdin] of [
          ["file", [file], undefined],
          ["stdin", ["-"], `\uFEFF${json}`],
          ["inline", ["--json", json], undefined],
        ] as const) {
          // oxlint-disable-next-line eslint/no-await-in-loop -- each form renders against the same session
          const rendered = await cli(f, [...action, ...args, ...host], stdin);
          const label = `${action.join(" ")} ${form}`;

          assert.equal(
            rendered.exit,
            0,
            `${label}: ${rendered.output.summary}`
          );
          assert.ok(briefOf(rendered.value).includes(marker), label);
          assert.deepEqual(warningsOf(rendered.value), warnings, label);
        }

        // oxlint-disable-next-line eslint/no-await-in-loop -- each refusal is observed against the same session
        const mixed = await cli(f, [...action, file, "--json", json, ...host]);

        assert.equal(mixed.exit, 1, action.join(" "));
        assert.equal(mixed.output.reason, "invalid-input", action.join(" "));
      }

      // Explorer refuses inline json beside stdin -, a non-object payload and an unknown key.
      const explorer = JSON.stringify({
        objective: "Explore",
        questions: ["- How?"],
      });

      for (const [args, stdin] of [
        [["-", "--json", "{}"], explorer],
        [["--json", "[]"], undefined],
        [
          [
            "--json",
            JSON.stringify({
              objective: "Explore",
              questions: "- How?",
              extra: "x",
            }),
          ],
          undefined,
        ],
      ] as const) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- each refusal is observed against the same session
        const refused = await cli(
          f,
          ["brief", "explorer", ...args, ...host],
          stdin
        );

        assert.equal(refused.exit, 1, args.join(" "));
        assert.equal(refused.output.reason, "invalid-input", args.join(" "));
      }
    } finally {
      f.cleanup();
    }
  });

  test("brief explorer direct flags render a research or map brief, and mixed forms write no brief", async () => {
    const f = sessionFixture({ memory: true });

    try {
      f.caller.host = "codex";

      const direct = ["--objective", "Map inputs", "--questions", "How?"];
      const host = ["--host", "codex"];

      const research = await cli(f, ["brief", "explorer", ...direct, ...host]);

      assert.equal(research.exit, 0, research.output.summary);
      assert.match(briefOf(research.value), /Map inputs[\s\S]*How\?/u);
      assert.equal(kindOf(research).kind, "research");

      const map = await cli(f, [
        "brief",
        "explorer",
        ...direct,
        "--output-path",
        "inputs.context.md",
        ...host,
      ]);

      assert.equal(map.exit, 0, map.output.summary);
      assert.equal(kindOf(map).kind, "map");
      assert.match(briefOf(map.value), /inputs\.context\.md/u);

      const briefs = path.join(f.session, ".state", "briefs");
      const written = fs.readdirSync(briefs);

      const file = f.artifact(
        "explorer.json",
        JSON.stringify({ objective: "o", questions: "q" })
      );

      for (const mixed of [
        [...direct, "--json", '{"objective":"o","questions":"q"}'],
        [file, ...direct],
        ["-", ...direct],
        ["--output-path", "inputs.context.md"],
        ["--objective", "Map inputs"],
      ]) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- each refusal is observed against the same session
        const refused = await cli(
          f,
          ["brief", "explorer", ...mixed, ...host],
          "{}"
        );

        assert.equal(refused.exit, 1, mixed.join(" "));
        assert.equal(refused.output.reason, "invalid-input", mixed.join(" "));
        assert.deepEqual(fs.readdirSync(briefs), written, mixed.join(" "));
      }
    } finally {
      f.cleanup();
    }
  });

  test("worktree commit takes --review-fix as a file, stdin - or inline json, and refuses both forms", async () => {
    const f = sessionFixture({ memory: true });

    try {
      const { from } = await openCommitSession(f);

      const reviewFix = JSON.stringify({
        review: "code-integration",
        round: 1,
        generation: 1,
        findings: ["R1-F001"],
        from,
      });

      const fixFile = f.artifact("fix.json", reviewFix);

      const fixes = () => rowsOf(foldLedger(f.session), "integrate", "fix");

      for (const [form, args, stdin] of payloadForms(
        "review-fix",
        reviewFix,
        fixFile
      )) {
        const before = fixes().length;

        // oxlint-disable-next-line eslint/no-await-in-loop -- each commit appends to the same ledger in order
        const committed = await cli(
          f,
          ["worktree", "commit", "--reason", `fix ${form}`, ...args],
          stdin
        );

        assert.equal(committed.exit, 0, `${form}: ${committed.output.summary}`);
        assert.equal(fixes().length, before + 1, form);
        assert.equal(
          fixes().at(-1)?.data.reviewFix?.review,
          "code-integration",
          form
        );
      }

      const fixConflict = await cli(f, [
        "worktree",
        "commit",
        "--reason",
        "fix both",
        "--review-fix",
        fixFile,
        "--review-fix-json",
        reviewFix,
      ]);

      assert.equal(fixConflict.exit, 1);
      assert.equal(fixConflict.output.reason, "invalid-input");
    } finally {
      f.cleanup();
    }
  });
});
