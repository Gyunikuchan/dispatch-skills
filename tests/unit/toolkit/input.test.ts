import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, test } from "node:test";

import { readConfig } from "../../../skills/dispatch/scripts/lib/config.ts";
import { readManifest } from "../../../skills/dispatch/scripts/lib/session.ts";
import { ToolError } from "../../../skills/dispatch/scripts/lib/tool-error.ts";
import { renderVerifierBrief } from "../../../skills/dispatch/scripts/toolkit/brief-verifier.ts";
import { commit } from "../../../skills/dispatch/scripts/toolkit/commit.ts";
import type { HandlerContext } from "../../../skills/dispatch/scripts/toolkit/handler.ts";
import {
  readJsonPayload,
  readTextPayload,
} from "../../../skills/dispatch/scripts/toolkit/input.ts";
import { foldLedger } from "../../../skills/dispatch/scripts/toolkit/ledger.ts";
import { rowsOf } from "../../../skills/dispatch/scripts/toolkit/records.ts";
import { cleanSpec, planOf } from "../../helpers/artifacts.ts";
import { narrow, text, withFields } from "../../helpers/guards.ts";
import {
  recordOpened,
  recordPlanChecks,
  recordBound,
  integrationDir,
} from "../../helpers/ledger-setup.ts";
import { callTool } from "../../helpers/session-call.ts";
import { sessionFixture } from "../../helpers/session-world.ts";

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

const openCommitSession = async (f: ReturnType<typeof sessionFixture>) => {
  const from = "a".repeat(40);
  const to = "b".repeat(40);
  const tree = "c".repeat(40);

  fs.mkdirSync(integrationDir(f.session), {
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

const QUESTION = {
  positional: "question",
  inlineFlag: "text",
  label: "question",
} as const;

const COMMIT = {
  fileFlag: "commit",
  inlineFlag: "message",
  label: "commit message",
} as const;

const VALUES = {
  positional: "values",
  inlineFlag: "json",
  label: "values",
} as const;

const DIRECT = {
  ...VALUES,
  direct: [
    { flag: "objective", key: "objective" },
    { flag: "questions", key: "questions" },
    { flag: "output-path", key: "outputPath", optional: true },
  ],
} as const;

const BOTH = { objective: "Map", questions: "How?" };

describe("unified payload input reader and handlers", () => {
  test("readTextPayload reads a file, stdin - and an inline flag without the UTF-8 BOM", () => {
    const f = sessionFixture({ memory: true });

    const file = f.artifact("question.txt", "\uFEFFWhy does 日本語 work?");

    f.deps.readStdin = () => "\uFEFFCommit via stdin 日本語\n";

    assert.equal(
      readTextPayload(makeContext(f, [file]), QUESTION),
      "Why does 日本語 work?"
    );
    assert.equal(
      readTextPayload(makeContext(f, [], { commit: "-" }), COMMIT),
      "Commit via stdin 日本語\n"
    );
    assert.equal(
      readTextPayload(
        makeContext(f, [], { text: "Inline question" }),
        QUESTION
      ),
      "Inline question"
    );
  });

  test("readTextPayload refuses no input, two inputs, a blank text and an unreadable source", () => {
    const f = sessionFixture({ memory: true });

    const file = f.artifact("question.txt", "why");
    const blank = f.artifact("blank.txt", "\uFEFF  \n");

    const cases: [string[], HandlerContext["values"]][] = [
      [[], {}],
      [[file], { text: "dup" }],
      [["a", "b"], {}],
      [[blank], {}],
      [[path.join(f.root, "missing.txt")], {}],
    ];

    for (const [args, values] of cases) {
      assertInvalidInput(() =>
        readTextPayload(makeContext(f, args, values), QUESTION)
      );
    }

    assertInvalidInput(() =>
      readTextPayload(
        makeContext(f, [], { commit: file, message: "dup" }),
        COMMIT
      )
    );

    delete f.deps.readStdin;
    assertInvalidInput(() => readTextPayload(makeContext(f, ["-"]), QUESTION));
  });

  test("a bare - in an inline JSON flag reads stdin, and in an inline text flag stays text", () => {
    const f = sessionFixture({ memory: true });
    const inline = makeContext(f, [], { json: "-", text: "-" });

    f.deps.readStdin = () => '\uFEFF{"k":1}';

    assert.deepEqual(readJsonPayload(inline, VALUES), { k: 1 });
    assert.equal(readTextPayload(inline, QUESTION), "-");

    f.deps.readStdin = () => "{broken";
    assert.throws(() => readJsonPayload(inline, VALUES), {
      reason: "invalid-input",
      message: /values from stdin is not valid JSON/u,
    });

    f.deps.readStdin = () => {
      throw new Error("closed");
    };

    assertInvalidInput(() => readJsonPayload(inline, VALUES));
  });

  test("readJsonPayload reads each input form, and an optional payload may stay absent", () => {
    const f = sessionFixture({ memory: true });

    const file = f.artifact("values.json", '\uFEFF{"k":"file"}');

    f.deps.readStdin = () => '\uFEFF{"k":"stdin"}';

    const cases: [string[], HandlerContext["values"], unknown][] = [
      [[file], {}, { k: "file" }],
      [["-"], {}, { k: "stdin" }],
      [[], { json: '{"k":1}' }, { k: 1 }],
      [[], BOTH, BOTH],
      [
        [],
        { ...BOTH, "output-path": "map.md" },
        { ...BOTH, outputPath: "map.md" },
      ],
    ];

    for (const [args, values, expected] of cases) {
      assert.deepEqual(
        readJsonPayload(makeContext(f, args, values), DIRECT),
        expected
      );
    }

    assert.equal(
      readJsonPayload(makeContext(f, []), { ...VALUES, optional: true }),
      undefined
    );
  });

  test("readJsonPayload refuses mixed forms, an incomplete or blank direct flag and malformed JSON", () => {
    const f = sessionFixture({ memory: true });

    const file = f.artifact("values.json", "{}");

    const cases: [string[], HandlerContext["values"]][] = [
      [[file], { json: "{}" }],
      [[file], BOTH],
      [[], { ...BOTH, json: "{}" }],
      [[], { objective: "Map" }],
      [[], { "output-path": "map.md" }],
      [[], { ...BOTH, objective: "  " }],
      [[], { ...BOTH, "output-path": " " }],
      [[], { json: "{broken" }],
    ];

    for (const [args, values] of cases) {
      assertInvalidInput(() =>
        readJsonPayload(makeContext(f, args, values), DIRECT)
      );
    }
  });

  test("readJsonPayload splits a list flag at its commas", () => {
    const f = sessionFixture({ memory: true });

    assert.deepEqual(
      readJsonPayload(makeContext(f, [], { affects: "T1, T2" }), {
        direct: [{ flag: "affects", key: "affects", list: true }],
        label: "fields",
      }),
      { affects: ["T1", "T2"] }
    );
  });

  test("verifier cycle takes a digit string as the same number", async () => {
    const f = sessionFixture({ memory: true });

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
  });

  test("worktree commit refuses two payloads before it reads stdin and an incomplete review fix", async () => {
    const f = sessionFixture({ memory: true });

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
  });

  test("worktree commit refuses a commit without a non-blank reason", async () => {
    const f = sessionFixture({ memory: true });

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
      await assertInvalidInputAsync(
        async () => await commit(makeContext(f, [], values))
      );
    }
  });

  test("a mixed-form refusal names the forms given and the forms accepted", () => {
    const f = sessionFixture({ memory: true });

    assert.throws(
      () => readJsonPayload(makeContext(f, ["-"], { json: "{}" }), DIRECT),
      {
        reason: "invalid-input",
        message:
          /given: <values>, --json; accepted: .*values.*--json.*--objective.*--output-path/u,
      }
    );

    assert.throws(
      () =>
        readJsonPayload(makeContext(f, [], { ...BOTH, json: "{}" }), DIRECT),
      { message: /given: --json, --objective, --questions;/u }
    );
  });
});

const cli = async (
  f: ReturnType<typeof sessionFixture>,
  args: string[],
  stdin?: string
) => {
  f.deps.readStdin = () => {
    if (stdin === undefined) {
      throw new Error("unexpected stdin read");
    }

    return stdin;
  };

  const { exit, output, value } = await callTool(f, args);

  return { exit, output, value };
};

const briefOf = (value: unknown) =>
  fs.readFileSync(
    narrow(value, withFields({ briefPath: text })).briefPath,
    "utf-8"
  );

describe("CLI payload forms", () => {
  test("brief explorer and brief verifier take their values from stdin - and inline json", async () => {
    const f = sessionFixture({ memory: true });

    f.caller.host = "codex";
    f.artifact("verifier.spec.md", cleanSpec());

    for (const [action, payload] of [
      ["explorer", { objective: "Map inputs", questions: ["How?"] }],
      [
        "verifier",
        {
          checkoutPath: "chk",
          base: "abc",
          specPath: "verifier.spec.md",
          cycle: "1",
          constraints: "Map inputs",
        },
      ],
    ] as const) {
      const json = JSON.stringify(payload);

      for (const [args, stdin] of [
        [["-"], `\uFEFF${json}`],
        [["--json", json], undefined],
      ] as const) {
        const { exit, output, value } = await cli(
          f,
          ["brief", action, ...args, "--host", "codex"],
          stdin
        );

        assert.equal(exit, 0, `${action} ${args[0]}: ${output.summary}`);
        assert.match(briefOf(value), /Map inputs/u);
      }
    }
  });

  test("worktree commit takes --review-fix from stdin - and inline json", async () => {
    const f = sessionFixture({ memory: true });

    const { from } = await openCommitSession(f);

    const reviewFix = JSON.stringify({
      review: "code-integration",
      round: 1,
      generation: 1,
      findings: ["R1-F001"],
      from,
    });

    for (const [form, args, stdin] of [
      ["stdin", ["--review-fix", "-"], `\uFEFF${reviewFix}`],
      ["inline", ["--review-fix-json", reviewFix], undefined],
    ] as const) {
      const { exit, output } = await cli(
        f,
        ["worktree", "commit", "--reason", `fix ${form}`, ...args],
        stdin
      );

      assert.equal(exit, 0, `${form}: ${output.summary}`);
    }

    assert.deepEqual(
      rowsOf(foldLedger(f.session), "integrate", "fix").map(
        ({ data }) => data.reviewFix?.review
      ),
      ["code-integration", "code-integration"]
    );
  });
});
