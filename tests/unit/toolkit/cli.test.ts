import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, test } from "node:test";

import {
  writeDb,
  writeManifestBody,
} from "../../../skills/dispatch/scripts/lib/session-db.ts";
import { readManifest } from "../../../skills/dispatch/scripts/lib/session.ts";
import { ToolError } from "../../../skills/dispatch/scripts/lib/tool-error.ts";
import { actionContract } from "../../../skills/dispatch/scripts/toolkit/contracts.ts";
import {
  formatFixCommit,
  parseFixCommit,
} from "../../../skills/dispatch/scripts/toolkit/fix-commit.ts";
import type {
  Handler,
  CliDeps,
  HandlerContext,
} from "../../../skills/dispatch/scripts/toolkit/handler.ts";
import { foldLedger } from "../../../skills/dispatch/scripts/toolkit/ledger.ts";
import {
  stepPrefix,
  SUMMARY_MAX_BYTES,
  summaryWithItems,
  STRUCTURED_SUMMARY_MAX_BYTES,
} from "../../../skills/dispatch/scripts/toolkit/output.ts";
import { rowsOf } from "../../../skills/dispatch/scripts/toolkit/records.ts";
import { cleanPlan, cleanSpec } from "../../helpers/artifacts.ts";
import {
  defined,
  flag,
  jsonObject,
  narrow,
  optional,
  readJson,
  text,
  withFields,
} from "../../helpers/guards.ts";
import {
  openedIntegration,
  recordOpened,
  recordBound,
  integrationDir,
} from "../../helpers/ledger-setup.ts";
import {
  CONTEXT_MAP,
  planSource,
  MISSION_SPEC,
} from "../../helpers/review-fixture.ts";
import { saveRound } from "../../helpers/review-round.ts";
import { callBare, callTool, expectCall } from "../../helpers/session-call.ts";
import type { CallPorts, CallScope } from "../../helpers/session-call.ts";
import { sessionFixture } from "../../helpers/session-world.ts";
import { minimalConfig } from "../../helpers/skill-copy.ts";
import { listCaptures, patchManifest } from "./helpers/session.ts";

const inlineNote = (key: string) => ({
  kind: "note",
  key,
  by: "orchestrator",
  data: { text: key },
});

describe("toolkit CLI contract", () => {
  test("commit retries distinguish corrupt correction metadata from completed retries", async () => {
    const f = sessionFixture({ memory: true });

    try {
      const head = "a".repeat(40);
      const reason = "repair bounded SHOULD";

      const directory = integrationDir(f.session);
      fs.mkdirSync(directory, { recursive: true });
      f.artifact("mission.spec.md", "# Mission\n");
      f.artifact("work.plan.md", "# Work\n");
      await recordBound(f, { spec: "mission.spec.md", plan: "work.plan.md" });
      await recordOpened(f, "b".repeat(40));
      const prefix = `fix(dispatch): ${reason}\n\nDispatch-Fix: ${readManifest(f.session).safeSessionId}\n`;

      const trailers = formatFixCommit({
        session: readManifest(f.session).safeSessionId,
        why: reason,
        reviewFix: {
          review: "code-integration",
          round: 3,
          generation: 1,
          findings: ["R3-F001"],
          from: "b".repeat(40),
        },
      }).at(-1);

      const [digestLine = "", ...dataLines] = (trailers ?? "").split("\n");

      const data = dataLines.join("\n");

      let message = "";
      // oxlint-disable-next-line eslint/require-await -- type requires a Promise return; this mock has no awaitable work
      f.deps.run = async (argv) => {
        const args = argv.slice(1);

        if (args.join(" ") === "rev-parse HEAD") {
          return { exit: 0, stdout: head, stderr: "" };
        }

        if (args[0] === "diff" || args[0] === "ls-files") {
          return { exit: 0, stdout: "", stderr: "" };
        }

        if (args[0] === "log") {
          return { exit: 0, stdout: message, stderr: "" };
        }

        throw new Error(`Unexpected Git call: ${JSON.stringify(argv)}`);
      };

      for (const damaged of [
        `${digestLine}\nDispatch-Review-Fix-Data: broken`,
        `Dispatch-Review-Fix: sha256:${"0".repeat(64)}\n${data}`,
        `${digestLine}\n${digestLine}\n${data}`,
      ]) {
        message = prefix + damaged;

        // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
        const { output } = await expectCall(f, 1, [
          "worktree",
          "commit",
          "--reason",
          reason,
        ]);

        assert.equal(output.reason, "invalid-review-fix");
        assert.equal(
          rowsOf(foldLedger(f.session), "integrate", "fix").length,
          0
        );
      }

      message = `${prefix}${digestLine}\n${data}`;

      await expectCall(f, 0, ["worktree", "commit", "--reason", reason]);

      const { output: repeated } = await expectCall(f, 4, [
        "worktree",
        "commit",
        "--reason",
        reason,
      ]);

      assert.equal(repeated.reason, "no-changes");
    } finally {
      f.cleanup();
    }
  });

  test("an option is refused outside its actions", async () => {
    const f = sessionFixture({ memory: true });
    const show = ["status", "show"];
    const commit = "worktree commit";
    const review = "review run";

    try {
      for (const [action, option, value, scope] of [
        [show, "--review-fix", "{}", commit],
        [show, "--review-fix-json", "{}", commit],
        [show, "--native-failed", "a#1=lost", "delegate run"],
        [show, "--pins", "(all)", "delegate run"],
        [show, "--model", "m", "delegate run"],
        [show, "--effort", "high", "delegate run"],
        [show, "--resume-ref", "ref", review],
        [show, "--note", "-", review],
        [show, "--fix-review-lite", undefined, "lint run"],
        [show, "--no-reuse", undefined, "check run"],
        [show, "--probe", undefined, "doctor run"],
        [show, "--json", "{}", "ledger append"],
        [show, "--message", "deliver", "worktree deliver"],
        [["ledger", "append", "-"], "--resume", undefined, "status show"],
        [["worktree", "cleanup"], "--commit", "m.txt", "worktree deliver"],
        [["check", "run"], "--brief", undefined, "worktree create"],
        [["worktree", "land", "T1"], "--brief", undefined, "worktree create"],
        [
          ["worktree", "create", "T1"],
          "--no-check",
          undefined,
          "worktree land",
        ],
      ] as const) {
        const argv = value === undefined ? [option] : [option, value];

        // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits observe one output line at a time
        const { exit, output } = await callTool(f, [...action, ...argv]);
        const { reason, summary } = output;

        const label = [...action, option].join(" ");

        assert.equal(exit, 1, label);
        assert.equal(reason, "invalid-input", label);
        assert.ok(
          summary.startsWith(`${option} is only for `) &&
            summary.includes(scope),
          `${label}: ${summary}`
        );
      }

      assert.deepEqual(foldLedger(f.session).records, []);
    } finally {
      f.cleanup();
    }
  });

  test("--review-fix names --review-fix-json for an unreadable file and keeps malformed JSON unlabeled", async () => {
    const f = sessionFixture({ memory: true });

    try {
      const missing = path.join(f.root, "missing-review-fix.json");

      const { output } = await expectCall(f, 1, [
        "worktree",
        "commit",
        "--reason",
        "fix",
        "--review-fix",
        missing,
      ]);

      assert.equal(output.reason, "invalid-input");
      assert.match(output.summary, /Cannot read review-fix file/u);
      assert.match(output.summary, /--review-fix-json/u);

      const malformed = f.artifact("malformed-review-fix.json", "{");

      const { output: malformedReply } = await expectCall(f, 1, [
        "worktree",
        "commit",
        "--reason",
        "fix",
        "--review-fix",
        malformed,
      ]);

      assert.match(
        malformedReply.summary,
        /review-fix from .+ is not valid JSON: .+/u
      );
      assert.doesNotMatch(malformedReply.summary, /--review-fix-json/u);
    } finally {
      f.cleanup();
    }
  });

  test("review-fix commit splits correction metadata into trailer lines of at most 100 characters", async () => {
    const f = sessionFixture({ memory: true });

    try {
      const reason = "repair bounded SHOULD";
      fs.mkdirSync(integrationDir(f.session), {
        recursive: true,
      });
      f.artifact("mission.spec.md", "# Mission\n");
      f.artifact("work.plan.md", "# Work\n");
      await recordBound(f, { spec: "mission.spec.md", plan: "work.plan.md" });
      await recordOpened(f, "b".repeat(40));

      const reviewFix = {
        review: "code-integration",
        round: 3,
        generation: 1,
        findings: [
          "R3-F001",
          "R3-F002",
          "R3-F003",
          "R3-F004",
          "R3-F005",
          "R3-F006",
        ],
        from: "b".repeat(40),
      };

      const file = path.join(f.root, "review-fix.json");
      fs.writeFileSync(file, JSON.stringify(reviewFix));

      let head = "a".repeat(40);
      let message = "";

      // oxlint-disable-next-line eslint/require-await -- type requires a Promise return; this mock has no awaitable work
      f.deps.run = async (argv) => {
        const args = argv.slice(1);

        if (args.join(" ") === "rev-parse HEAD") {
          return { exit: 0, stdout: head, stderr: "" };
        }

        if (args[0] === "diff") {
          return { exit: 0, stdout: "src/a.ts\0", stderr: "" };
        }

        if (args[0] === "ls-files" || args[0] === "add") {
          return { exit: 0, stdout: "", stderr: "" };
        }

        if (args[0] === "commit") {
          message = args
            .filter((_, index) => args[index - 1] === "-m")
            .join("\n\n");
          head = "c".repeat(40);

          return { exit: 0, stdout: "", stderr: "" };
        }

        throw new Error(`Unexpected Git call: ${JSON.stringify(argv)}`);
      };

      await expectCall(f, 0, [
        "worktree",
        "commit",
        "--reason",
        reason,
        "--review-fix",
        file,
      ]);
      const lines = message.split("\n");
      assert.deepEqual(
        lines.filter((line) => line.length > 100),
        []
      );
      assert.ok(
        lines.filter((line) => line.startsWith("Dispatch-Review-Fix-Data: "))
          .length > 1
      );
      assert.deepEqual(parseFixCommit(message)?.reviewFix, reviewFix);
      assert.deepEqual(
        rowsOf(foldLedger(f.session), "integrate", "fix")[0]?.data.reviewFix,
        reviewFix
      );
    } finally {
      f.cleanup();
    }
  });
  test("usage errors print one line without a result path", async () => {
    const f = sessionFixture({ memory: true });

    try {
      for (const args of [
        ["unknown", "run"],
        ["lint", "unknown"],
        ["lint", "run"],
        ["lint", "run", "--session", f.root],
      ]) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
        const { exit, output } = await callBare(f.deps, args);
        assert.equal(exit, 1);
        assert.equal(output.path, null);
      }

      writeDb(f.session, (tx) => {
        writeManifestBody(tx, {});
      });

      const { output: specReply } = await expectCall(f, 1, [
        "lint",
        "run",
        "spec.md",
      ]);

      assert.equal(specReply.path, null);
    } finally {
      f.cleanup();
    }
  });
  test("usage refusal names the action synopsis", async () => {
    const f = sessionFixture({ memory: true });

    try {
      const cases: [string[], string][] = [
        [
          ["review", "run", "worktree", "--bogus", "--session", f.session],
          "Unknown option '--bogus'",
        ],
        [["ledger", "append", "-"], "Missing --session"],
        [
          ["ledger", "append", "-", "--cleanup", "--session", f.session],
          "Unknown option '--cleanup'",
        ],
        [
          ["worktree", "commit", "--helper-cleanup", "--session", f.session],
          "Unknown option '--helper-cleanup'",
        ],
        [
          ["worktree", "commit", "--test-cleanup", "--session", f.session],
          "Unknown option '--test-cleanup'",
        ],
        [
          ["worktree", "commit", "--test-cleanup-json", "--session", f.session],
          "Unknown option '--test-cleanup-json'",
        ],
        [
          ["ledger", "query", "--session", f.session, "--since"],
          "Option '--since",
        ],
      ];

      for (const [args, detail] of cases) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
        const { exit, output } = await callBare(f.deps, args);
        assert.equal(exit, 1);

        const { summary, reason } = narrow(
          output,
          withFields({ summary: text, reason: text })
        );

        const action = `${defined(args[0])} ${defined(args[1])}`;

        assert.equal(reason, "usage");
        assert.ok(summary.includes(detail), summary);
        assert.ok(
          summary.endsWith(
            `\nUsage: ${defined(actionContract(action)).arguments}`
          ),
          summary
        );
      }

      // An unknown tool or action has no grammar to name.
      for (const args of [
        ["unknown", "run"],
        ["lint", "unknown"],
        ["brief", "test-cleanup"],
      ]) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
        const { exit, output } = await callBare(f.deps, args);
        assert.equal(exit, 1);
        assert.doesNotMatch(output.summary, /Usage:/u);
      }
    } finally {
      f.cleanup();
    }
  });
  test("handlers persist success refusals and unexpected faults", async () => {
    const f = sessionFixture({ memory: true });

    try {
      for (const [reason, exit] of [
        ["invalid-input", 1],
        ["fault", 2],
        ["lock-held", 3],
        ["lint-errors", 4],
      ] as const) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
        const { output: out } = await expectCall(
          f,
          exit,
          ["lint", "run", "spec.md"],
          {
            handler: () => {
              throw new ToolError(reason, "input field rejected");
            },
          }
        );

        assert.equal(out.reason, reason);
        assert.ok(
          out.path?.startsWith(path.join(f.session, ".state", "results")) ===
            true
        );
        assert.match(
          fs.readFileSync(defined(out.path), "utf-8"),
          /input field/u
        );
      }

      for (const fail of [false, true]) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
        const { output } = await expectCall(
          f,
          fail ? 2 : 0,
          ["lint", "run", "spec.md"],
          {
            // oxlint-disable-next-line eslint/require-await -- type requires a Promise return; this mock has no awaitable work
            handler: async () => {
              if (fail) {
                throw new Error("broken handler");
              }

              return {
                ok: true,
                summary: "done",
                value: { answer: 42 },
                exit: 0,
              };
            },
          }
        );

        assert.ok(fs.existsSync(defined(output.path)));
        assert.equal(output.ok, !fail);
      }
    } finally {
      f.cleanup();
    }
  });
  test("output write failure reports fault without a path", async () => {
    const f = sessionFixture({ memory: true });

    try {
      const { output } = await expectCall(f, 2, ["lint", "run", "spec.md"], {
        // oxlint-disable-next-line eslint/require-await -- type requires a Promise return; this mock has no awaitable work
        handler: async () => ({
          ok: true,
          summary: "done",
          value: {},
          exit: 0,
        }),
        writeResult: () => {
          throw new Error("disk full");
        },
      });

      assert.equal(output.reason, "fault");
      assert.equal(output.path, null);
    } finally {
      f.cleanup();
    }
  });
  test("native-failed refuses a pair without a lane or a reason", async () => {
    const f = sessionFixture({ memory: true });

    try {
      const q = f.artifact("q.md", "why");

      for (const args of [
        [
          "delegate",
          "run",
          q,
          "--session",
          f.session,
          "--host",
          "codex",
          "--native-failed",
          "no-equals",
        ],
        [
          "review",
          "run",
          "worktree",
          "--session",
          f.session,
          "--host",
          "codex",
          "--native-failed",
          "=reason",
        ],
        [
          "review",
          "run",
          "worktree",
          "--session",
          f.session,
          "--host",
          "codex",
          "--native-failed",
          "a#1=",
        ],
      ]) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
        const { output } = await expectCall(f, 1, args);
        assert.equal(output.reason, "invalid-input");
      }
    } finally {
      f.cleanup();
    }
  });
  test("ledger append takes an inline --json record like a file or stdin", async () => {
    const f = sessionFixture({ memory: true });

    try {
      const { output } = await expectCall(f, 0, [
        "ledger",
        "append",
        "--json",
        `\uFEFF${JSON.stringify(inlineNote("inline-note"))}`,
      ]);

      assert.match(output.summary, /^seq \d+ appended$/u);

      const { output: batch } = await expectCall(f, 0, [
        "ledger",
        "append",
        "--json",
        JSON.stringify([inlineNote("batch-a"), inlineNote("batch-b")]),
      ]);

      assert.match(batch.summary, /^2 records \(last seq \d+\)$/u);
      assert.deepEqual(
        foldLedger(f.session).records.map((row) => row.key),
        ["inline-note", "batch-a", "batch-b"]
      );
    } finally {
      f.cleanup();
    }
  });

  test("ledger append refuses a conflicting or missing source and appends nothing", async () => {
    const f = sessionFixture({ memory: true });

    try {
      const json = JSON.stringify({
        kind: "note",
        key: "refused-note",
        by: "orchestrator",
        data: { text: "refused" },
      });

      const file = f.artifact("refused-record.json", json);

      for (const [label, argv, summary] of [
        [
          "positional with --json",
          [file, "--json", json],
          /accepts only one input form; given: <record\.json\|->, --json/u,
        ],
        [
          "stdin marker with --json",
          ["-", "--json", json],
          /accepts only one input form/u,
        ],
        ["no source", [], /ledger append record requires input/u],
        [
          "malformed --json",
          ["--json", "{bad"],
          /from --json is not valid JSON: .+/u,
        ],
      ] as const) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits observe one output line at a time
        const { output } = await expectCall(
          f,
          1,
          ["ledger", "append", ...argv],
          {
            readStdin: () => json,
          }
        );

        assert.equal(output.reason, "invalid-input", label);
        assert.match(output.summary, summary, label);
        assert.deepEqual(foldLedger(f.session).records, [], label);
      }
    } finally {
      f.cleanup();
    }
  });
});

test("lint run summary lists first defects with remaining count", async () => {
  const f = sessionFixture({ memory: true });

  try {
    f.artifact("work.plan.context.md", "# Context map: work\n");

    const file = f.artifact(
      "work.plan.md",
      "# Work\n## Task Map\n| ID | Title | Outcome | Prerequisites | Criteria |\n| --- | --- | --- | --- | --- |\n## Success Criteria\n"
    );

    const { output } = await expectCall(f, 4, ["lint", "run", file]);
    assert.equal(output.reason, "lint-errors");
    assert.match(
      output.summary,
      /^plan: 4 errors, 2 warnings; sha256:[0-9a-f]{64}; first 5: L- proposed-changes: .*; L4 task-map: .*; L- agent-details: .*; L5 success-criteria: .*; L- missing-section: .*; \+1 more in result$/u
    );
  } finally {
    f.cleanup();
  }
});

test("lint run on a bound plan checks the governing spec's requirements", async () => {
  const f = sessionFixture({ memory: true });

  try {
    f.artifact(
      "mission.spec.md",
      `${MISSION_SPEC}### REQ-2 — Survives\n- Acceptance: work survives restarts.\n`
    );

    const plan = f.artifact("work.plan.md", planSource());
    f.artifact("work.plan.context.md", CONTEXT_MAP);

    const unbound = await callTool(f, ["lint", "run", plan]);

    assert.equal(unbound.exit, 0, "an unbound plan has no governing spec");

    await recordBound(f, { spec: "mission.spec.md", plan: "work.plan.md" });

    const { output } = await expectCall(f, 4, ["lint", "run", plan]);

    assert.equal(output.reason, "lint-errors");
    assert.match(
      output.summary,
      /unsatisfied-requirement: Requirement REQ-2 is not cited by a criterion/u
    );
  } finally {
    f.cleanup();
  }
});

test("a malformed or invalid config refuses config-invalid on every action but doctor run", async () => {
  const f = sessionFixture({ memory: true });

  try {
    const skillRoot = path.join(f.root, "skill");
    fs.mkdirSync(skillRoot);

    const actions = [
      ["status", "show"],
      ["ledger", "query"],
      ["worktree", "deliver", "--message", "land the work"],
    ];

    for (const [body, fragment] of [
      ["{", "in JSON"],
      ['{"unknown-key": true}', "Unrecognized"],
    ] as const) {
      fs.writeFileSync(path.join(skillRoot, "config.jsonc"), body);

      for (const args of actions) {
        const before = foldLedger(f.session).records.length;

        // oxlint-disable-next-line eslint/no-await-in-loop -- each refusal is observed alone
        const { output: refused } = await expectCall(f, 2, args, {
          skillRoot,
        });

        assert.equal(refused.reason, "config-invalid", args.join(" "));
        assert.ok(refused.summary.includes(fragment), refused.summary);
        assert.equal(foldLedger(f.session).records.length, before);
      }

      // oxlint-disable-next-line eslint/no-await-in-loop -- each config is observed alone
      const { value } = await expectCall(
        f,
        0,
        ["doctor", "run", "--host", "codex"],
        {
          skillRoot,
        }
      );

      assert.equal(narrow(value, withFields({ ok: flag })).ok, false);
    }
  } finally {
    f.cleanup();
  }
});

test("host-sensitive actions refuse missing or unknown host without manifest change", async () => {
  const f = sessionFixture({ memory: true });

  try {
    const q = f.artifact("q.md", "why");

    const values = f.artifact(
      "explorer.json",
      JSON.stringify({
        objective: "Map.",
        questions: "- Q?",
        outputPath: "out.md",
      })
    );

    const orchestratorValues = f.artifact(
      "orchestrator.json",
      JSON.stringify({
        controllerPaths: "`skills/dispatch`",
        designSession: "`docs/design-session`",
        specPath: "`docs/design-session/spec.md`",
        incrementSession: "`docs/increment-session`",
        level: "medium",
        parentModelEffort: "claude-sonnet, high",
        priorWalkthroughs: "none",
        launchAuthority: "native subagents, inherited from the parent",
      })
    );

    const cases: string[][] = [
      ["doctor", "run"],
      ["review", "run", q, "--kind", "plan"],
      ["delegate", "run", q],
      ["brief", "render", "T1"],
      ["brief", "explorer", values],
      ["brief", "verifier", values],
      ["brief", "orchestrator", orchestratorValues],
    ];

    for (const args of cases) {
      const before = readManifest(f.session);

      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
      const { output } = await expectCall(f, 1, args);
      assert.equal(output.reason, "usage", args.join(" "));
      assert.deepEqual(readManifest(f.session), before, args.join(" "));

      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
      const { output: unknownHost } = await expectCall(f, 1, [
        ...args,
        "--host",
        "unknown-x",
      ]);

      assert.equal(unknownHost.reason, "usage", args.join(" "));
      assert.deepEqual(readManifest(f.session), before, args.join(" "));
    }
  } finally {
    f.cleanup();
  }
});

test("host flag refused on other actions", async () => {
  const f = sessionFixture({ memory: true });

  try {
    const before = readManifest(f.session);

    for (const args of [
      ["status", "show"],
      ["ledger", "query"],
      ["check", "run"],
      ["report", "render"],
      ["diagnostics", "render"],
      ["worktree", "create", "T1"],
    ]) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
      const { output } = await expectCall(f, 1, [...args, "--host", "claude"]);
      assert.equal(output.reason, "usage", args.join(" "));
      assert.match(
        output.summary,
        /--host is only for .*brief orchestrator/u,
        args.join(" ")
      );
      assert.deepEqual(readManifest(f.session), before, args.join(" "));
    }
  } finally {
    f.cleanup();
  }
});

test("host flag replaces recorded host and reroutes voices", async () => {
  const f = sessionFixture({ memory: true });

  try {
    patchManifest(f.session, { host: "claude" });

    let seen: {
      manifestHost: string | undefined;
      host: string | null;
    } | null = null;

    const deps = {
      ...f.deps,
      // oxlint-disable-next-line eslint/require-await -- type requires a Promise return; this mock has no awaitable work
      handler: async (context: HandlerContext) => {
        seen = {
          manifestHost: context.manifest.host,
          host: context.host,
        };

        return { ok: true, summary: "done", value: {}, exit: 0 };
      },
    };

    await expectCall(f, 0, ["doctor", "run", "--host", "opencode"], deps);
    assert.equal(readManifest(f.session).host, "opencode");

    const captured = narrow(
      seen,
      withFields({
        manifestHost: optional(text),
        host: text,
      })
    );

    assert.deepEqual(captured.manifestHost, "opencode");
    assert.equal(captured.host, "opencode");
    await expectCall(f, 0, ["doctor", "run", "--host", "github-copilot"], deps);
    assert.equal(readManifest(f.session).host, "copilot");
  } finally {
    f.cleanup();
  }
});

test("cli ledger append names the derived outcome of a verification record that omits it", async () => {
  const f = sessionFixture({ memory: true });

  try {
    fs.mkdirSync(path.join(f.session, "verification"), { recursive: true });
    fs.writeFileSync(
      path.join(f.session, "verification", "report.txt"),
      "# Report"
    );

    const file = f.artifact(
      "verification-record.json",
      JSON.stringify({
        kind: "integrate",
        by: "orchestrator",
        data: {
          phase: "verification",
          cycle: 1,
          head: "a".repeat(40),
          reason: "limited",
          open: ["1:V1"],
          report: "verification/report.txt",
        },
      })
    );

    const { output } = await expectCall(f, 0, ["ledger", "append", file]);
    assert.match(output.summary, /^seq 1 appended, outcome partial(?:;|$)/u);
    assert.deepEqual(
      rowsOf(foldLedger(f.session), "integrate", "verification").map(
        (row) => row.data.outcome
      ),
      ["partial"]
    );
  } finally {
    f.cleanup();
  }
});

test("cli ledger append summarises a refusal that names every row gap", async () => {
  const f = sessionFixture({ memory: true });

  try {
    fs.mkdirSync(path.join(f.session, "verification"), { recursive: true });
    fs.writeFileSync(
      path.join(f.session, "verification", "report.txt"),
      "# Report"
    );
    fs.writeFileSync(
      path.join(f.session, "verification", "claims.json"),
      JSON.stringify({
        rows: [
          { id: "C1", req: "REQ-1", claim: "a", grade: "inspected" },
          { id: "C2", req: "REQ-2", claim: "b", grade: "not proved" },
        ],
      })
    );

    const file = f.artifact(
      "verification-record.json",
      JSON.stringify({
        kind: "integrate",
        by: "orchestrator",
        data: {
          phase: "verification",
          cycle: 1,
          head: "a".repeat(40),
          reason: "limited",
          open: [],
          report: "verification/report.txt",
          claims: ["verification/claims.json"],
        },
      })
    );

    const {
      output: { reason, summary },
    } = await expectCall(f, 1, ["ledger", "append", file]);

    assert.equal(reason, "invalid-record");
    assert.match(summary, /id C1 field source/u);
    assert.match(summary, /id C2 field reason/u);
  } finally {
    f.cleanup();
  }
});

test("cli ledger append formats array summary and refreshes findings for new and deduplicated ruling batches", async () => {
  const f = sessionFixture({ memory: true });

  try {
    const spec = f.artifact("mission.spec.md", cleanSpec());

    const plan = f.artifact(
      "work.plan.md",
      cleanPlan("## Review Findings & Resolutions\nDriver note.\n")
    );

    const relative = (file: string) =>
      path.relative(f.root, file).split(path.sep).join("/");

    const append = async (name: string, record: unknown) => {
      const file = path.join(f.root, `${name}.json`);
      fs.writeFileSync(file, JSON.stringify(record));

      const {
        exit,
        output,
        value: raw,
      } = await callTool(f, ["ledger", "append", file]);

      const value = exit === 0 ? narrow(raw, jsonObject) : null;

      return { exit, output, value };
    };

    await append("bind", {
      kind: "bind",
      by: "orchestrator",
      key: "bind",
      data: { spec: relative(spec), plan: relative(plan) },
    });

    const review = "plan-work.plan";

    saveRound(f.session, review, 1, {
      findings: [
        { id: "R1-F001", severity: "SHOULD" },
        { id: "R1-F002", severity: "SHOULD" },
      ],
    });

    const rulings = [
      {
        kind: "ruling",
        by: "orchestrator",
        key: "ruling-F001",
        data: {
          subject: `review:${review}:R1-F001`,
          ruling: "accepted",
          fix: "proposed",
          rationale: "Fixed",
        },
      },
      {
        kind: "ruling",
        by: "orchestrator",
        key: "ruling-F002",
        data: {
          subject: `review:${review}:R1-F002`,
          ruling: "deferred",
          rationale: "Later",
        },
      },
    ];

    const first = await append("rulings", rulings);
    assert.equal(first.exit, 0);
    assert.equal(first.output.summary, "2 records (last seq 3)");
    assert.deepEqual(
      {
        seq: defined(first.value)["seq"],
        deduped: defined(first.value)["deduped"],
        count: defined(first.value)["count"],
        results: defined(first.value)["results"],
        findingsSection: defined(first.value)["findingsSection"],
      },
      {
        seq: 3,
        deduped: false,
        count: 2,
        results: [
          { seq: 2, deduped: false },
          { seq: 3, deduped: false },
        ],
        findingsSection: "updated",
      }
    );
    assert.match(
      fs.readFileSync(plan, "utf-8"),
      /- \*\*Round 1\*\*: 2 findings/u
    );

    const retried = await append("rulings", rulings);
    assert.equal(retried.output.summary, "2 records (last seq 3, all deduped)");
    assert.deepEqual(
      {
        seq: defined(retried.value)["seq"],
        deduped: defined(retried.value)["deduped"],
        count: defined(retried.value)["count"],
        results: defined(retried.value)["results"],
        findingsSection: defined(retried.value)["findingsSection"],
      },
      {
        seq: 3,
        deduped: true,
        count: 2,
        results: [
          { seq: 2, deduped: true },
          { seq: 3, deduped: true },
        ],
        findingsSection: "unchanged",
      }
    );

    const acceptedF002 = {
      kind: "ruling",
      by: "orchestrator",
      key: "ruling-F002-accepted",
      data: {
        subject: `review:${review}:R1-F002`,
        ruling: "accepted",
        fix: "proposed",
        rationale: "Now fixed",
      },
    };

    const mixed = await append("mixed", [rulings[0], acceptedF002]);
    assert.equal(mixed.output.summary, "2 records (last seq 4)");
    assert.deepEqual(
      {
        seq: defined(mixed.value)["seq"],
        deduped: defined(mixed.value)["deduped"],
        count: defined(mixed.value)["count"],
        results: defined(mixed.value)["results"],
        findingsSection: defined(mixed.value)["findingsSection"],
      },
      {
        seq: 4,
        deduped: false,
        count: 2,
        results: [
          { seq: 2, deduped: true },
          { seq: 4, deduped: false },
        ],
        findingsSection: "updated",
      },
      JSON.stringify(mixed.value)
    );
    assert.match(
      fs.readFileSync(plan, "utf-8"),
      /R1-F002 \| SHOULD \|[^|]*\| Accepted \|/u
    );

    const single = await append("single", {
      kind: "note",
      by: "orchestrator",
      key: "single-note",
      data: { text: "single" },
    });

    assert.equal(single.output.summary, "seq 5 appended");
    assert.deepEqual(
      {
        seq: defined(single.value)["seq"],
        deduped: defined(single.value)["deduped"],
      },
      { seq: 5, deduped: false }
    );
    assert.equal("findingsSection" in defined(single.value), false);

    const singleRetry = await append("single", {
      kind: "note",
      by: "orchestrator",
      key: "single-note",
      data: { text: "single" },
    });

    assert.equal(singleRetry.output.summary, "seq 5 deduped");
    assert.deepEqual(
      {
        seq: defined(singleRetry.value)["seq"],
        deduped: defined(singleRetry.value)["deduped"],
      },
      { seq: 5, deduped: true }
    );

    // A verification record without a row of its own cycle and with an unmatched retire ID warns.
    fs.mkdirSync(path.join(f.session, "verification"));

    for (const [name, body] of [
      ["report.txt", "# Report"],
      ["claims.json", "{}"],
      ["corrections.json", JSON.stringify({ retire: ["C9"] })],
    ] as const) {
      fs.writeFileSync(path.join(f.session, "verification", name), body);
    }

    const warned = await append("warned", {
      kind: "integrate",
      by: "orchestrator",
      data: {
        phase: "verification",
        cycle: 1,
        outcome: "partial",
        head: "a".repeat(40),
        reason: "limited",
        open: [],
        report: "verification/report.txt",
        claims: ["verification/claims.json"],
        corrections: "verification/corrections.json",
      },
    });

    assert.equal(
      warned.output.summary,
      "seq 6 appended, outcome partial; 2 warnings; first 2: retire id C9 matches no row; cycle 1 holds no claim row of its own"
    );
    assert.deepEqual(defined(warned.value)["warnings"], [
      "retire id C9 matches no row",
      "cycle 1 holds no claim row of its own",
    ]);

    // A covers entry that names no late fix adds its warning to the summary.
    const covers = "c".repeat(40);

    await append("opened", {
      kind: "integrate",
      by: "tool",
      data: openedIntegration(f.root, "a".repeat(40)),
    });

    const lateFix = await append("late-fix", {
      kind: "integrate",
      by: "orchestrator",
      data: {
        phase: "verification",
        cycle: 2,
        outcome: "partial",
        head: "a".repeat(40),
        reason: "limited",
        open: [],
        report: "verification/report.txt",
        claims: ["verification/claims.json"],
        covers: [covers],
      },
    });

    assert.equal(
      lateFix.output.summary,
      `seq 8 appended, outcome partial; 2 warnings; first 2: cycle 2 holds no claim row of its own; covers ${covers} in cycle 2 matches no late fix`
    );
  } finally {
    f.cleanup();
  }
});

// SECTION: refusal pointer

const answers =
  (result: Awaited<ReturnType<Handler>>): Handler =>
  // oxlint-disable-next-line eslint/require-await -- type requires a Promise return; this mock has no awaitable work
  async () =>
    result;

test("refusal names the section for a resolved action and the call table otherwise", async () => {
  const f = sessionFixture({ memory: true });

  const refused = async (
    exit: number,
    args: string[],
    ports: CallPorts = {}
  ) => {
    const { output } = await expectCall(f, exit, args, ports);

    return output;
  };

  const show = ["status", "show"];

  try {
    // Unresolved action and parse failure on a valid action.
    const unknown = await refused(1, ["bogus", "action"]);
    assert.equal(unknown.help, "call table");
    assert.equal(unknown.summary, "Unknown tool or action");

    const wrongAction = await refused(1, ["worktree", "submit", "T1"]);
    assert.equal(wrongAction.help, "call table");
    assert.match(
      wrongAction.summary,
      /^Unknown action worktree submit; worktree actions: .*\bland\b/u
    );

    const bare = await refused(1, ["--session", f.session]);
    assert.equal(bare.help, "call table");

    const unknownFlag = await refused(1, [...show, "--unknown-flag"]);
    assert.equal(unknownFlag.help, "status show");

    // Handler fault and result-write fault.
    const handlerFault = await refused(2, show, {
      handler: () => {
        throw new Error("boom");
      },
    });

    assert.equal(handlerFault.help, "status show");

    const writeFault = await refused(2, show, {
      writeResult: () => {
        throw new Error("disk");
      },
    });

    assert.equal(writeFault.help, "status show");

    // Gate refusal.
    const file = f.artifact("bad.plan.md", "# Work\n");
    const gated = await refused(4, ["lint", "run", file]);
    assert.equal(gated.reason, "lint-errors");
    assert.equal(gated.help, "lint run");

    // native-pending and ok:true carry no pointer.
    const pending = await refused(4, show, {
      handler: answers({
        ok: false,
        value: {},
        summary: "pending",
        exit: 4,
        reason: "native-pending",
      }),
    });

    assert.equal("help" in pending, false);

    const fine = await refused(0, show, {
      handler: answers({ ok: true, value: {}, summary: "fine", exit: 0 }),
    });

    assert.equal("help" in fine, false);
  } finally {
    f.cleanup();
  }
});

test("doctor run --probe reports probe-failed without the subprocess text", async () => {
  const f = sessionFixture({ memory: true });

  try {
    const skillRoot = path.join(f.root, "probe-skill");
    fs.mkdirSync(skillRoot);
    fs.writeFileSync(
      path.join(skillRoot, "config.jsonc"),
      JSON.stringify({
        reasoning: {
          codex: { targets: [{ low: { model: "reader" } }] },
        },
        coding: { codex: { low: { model: "writer" } } },
        utility: {
          codex: { model: "reader", "context-limit": 300_000 },
        },
      })
    );
    const calls: string[] = [];

    const deps = {
      ...f.deps,
      skillRoot,
      probe: {
        discovery: {
          resolve: () => ({ status: "path" as const, path: "codex" }),
          doctor: () => [],
          probes: 0,
        },
        spawn: (binary: string) => {
          calls.push(binary);

          return { exit: 1, stdout: "untrusted subprocess text", stderr: "" };
        },
      },
    };

    const { output } = await expectCall(
      f,
      0,
      ["doctor", "run", "--host", "codex", "--level", "low", "--probe"],
      // SAFETY: deps spreads the live CliDeps fixture, so the unknown step preserves the CliDeps shape.
      //oxlint-disable-next-line anti-slop/no-chained-type-assertions, typescript/no-unsafe-type-assertion -- CliDeps is reachable only through unknown; the direct assertion lacks overlap; test restores the static fixture type the double was built with; the runtime shape is asserted below
      deps as unknown as CliDeps
    );

    assert.deepEqual(
      [output.ok, output.reason, calls],
      [false, "probe-failed", ["codex"]]
    );
    const reportText = fs.readFileSync(defined(output.path), "utf-8");
    // eslint-disable-next-line typescript/no-unsafe-assignment -- test binds the untyped JSON/fixture surface for assertions; narrowing would not change assertions
    const report = JSON.parse(reportText);
    assert.deepEqual(
      // eslint-disable-next-line typescript/no-unsafe-member-access -- test reads the untyped JSON/fixture surface under assertion; narrowing would not change assertions
      [report.level, report.reason, report.probes[0].failureCategory],
      ["low", "probe-failed", "probe-error"]
    );
    assert.equal(reportText.includes("untrusted subprocess text"), false);
  } finally {
    f.cleanup();
  }
});

test("worktree deliver refuses a missing, blank or unreadable commit message before any record", async () => {
  const f = sessionFixture({ memory: true });

  try {
    const message = (content: string) => f.artifact("message.txt", content);
    const records = foldLedger(f.session).records.length;

    for (const args of [
      ["worktree", "deliver"],
      ["worktree", "deliver", "--commit", "m.txt", "--message", "deliver"],
      ["worktree", "deliver", "--commit", "-"],
      ["worktree", "deliver", "--commit", message("")],
      ["worktree", "deliver", "--commit", message(" \n")],
      ["worktree", "deliver", "--message", " "],
      ["worktree", "deliver", "--commit", path.join(f.session, "absent.txt")],
    ]) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- each refusal must leave the ledger as it was.
      const { output } = await expectCall(f, 1, args, {
        readStdin: () => " \n",
      });

      assert.equal(output.reason, "invalid-input", JSON.stringify(args));
    }

    assert.equal(foldLedger(f.session).records.length, records);
  } finally {
    f.cleanup();
  }
});

const boundSession = async () => {
  const f = sessionFixture({ memory: true });

  f.artifact("mission.spec.md", "# Mission\n");
  f.artifact("work.plan.md", planSource());
  await recordBound(f, { spec: "mission.spec.md", plan: "work.plan.md" });

  return f;
};

/** Runs `args` with `handler` in place of the action's own. */
const handled = async (
  f: CallScope,
  args: string[],
  handler: Handler,
  ports: CallPorts = {}
) => await callTool(f, args, { ...ports, handler });

const land = async (f: CallScope, args: string[]) =>
  await callTool(f, ["worktree", "land", ...args]);

describe("stepped outcomes", () => {
  test("a step prefixes the summary and sets the help heading of that step", async () => {
    const f = sessionFixture({ memory: true });

    try {
      for (const [step, reason, help] of [
        ["submit", "no-changes", "worktree land"],
        ["integrate", "stale-candidate", "worktree land"],
        ["integrate", "integration-abandoned", "worktree create"],
        ["check", "mutated", "check run"],
        ["edit", "lint-errors", "lint run"],
        ["fix-review-lite", "no-completed-round", "brief fix-review-lite"],
        ["note", "invalid-input", "ledger append"],
        ["review", "level-pending", "review run"],
      ] as const) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits observe one output line at a time
        const { exit, output: out } = await handled(
          f,
          ["worktree", "land", "T1"],
          // oxlint-disable-next-line eslint/require-await -- type requires a Promise return; this mock has no awaitable work
          async () => ({
            ok: false,
            summary: `${reason}; 2 paths`,
            value: {},
            exit: 0,
            reason,
            step,
          })
        );

        assert.equal(exit, 0);
        assert.equal(out.summary, `${step}: ${reason}; 2 paths`);
        assert.equal(out.step, step);
        assert.equal(out.reason, reason);
        assert.equal(out.help, help);
      }
    } finally {
      f.cleanup();
    }
  });

  test("a stepped summary that lists items keeps its overflow tail under the cap", async () => {
    const f = sessionFixture({ memory: true });

    try {
      const step = "integrate";

      // Five 193-byte paths fit the cap on their own but not after the step prefix, so only the reserve keeps the tail.
      const paths = Array.from(
        { length: 30 },
        (_, index) => `src/${String(index).padStart(2, "0")}/${"p".repeat(186)}`
      );

      // Pad the head until all five items still fit alone, so the step prefix is what overflows.
      let head = `conflict; ${paths.length} paths`;

      while (
        Buffer.byteLength(summaryWithItems(`${head}.`, paths)) <=
          SUMMARY_MAX_BYTES &&
        summaryWithItems(`${head}.`, paths).includes("first 5:")
      ) {
        head += ".";
      }

      assert.ok(
        Buffer.byteLength(
          `${stepPrefix(step)}${summaryWithItems(head, paths)}`
        ) > SUMMARY_MAX_BYTES
      );

      const { output: out } = await handled(
        f,
        ["worktree", "land", "T1"],
        // oxlint-disable-next-line eslint/require-await -- type requires a Promise return; this mock has no awaitable work
        async () => ({
          ok: false,
          exit: 0,
          reason: "conflict",
          step,
          value: { task: "T1", paths },
          summary: summaryWithItems(
            head,
            paths,
            Buffer.byteLength(stepPrefix(step))
          ),
        })
      );

      assert.ok(Buffer.byteLength(out.summary) <= SUMMARY_MAX_BYTES);
      assert.match(
        out.summary,
        /^integrate: conflict; 30 paths\.+; first [1-4]: /u
      );
      assert.match(out.summary, /; \+\d+ more in result$/u);
    } finally {
      f.cleanup();
    }
  });

  test("a refusal that carries a step keeps its reason first in the summary", async () => {
    const f = sessionFixture({ memory: true });

    try {
      const plain = await handled(f, ["worktree", "land", "T1"], () => {
        throw new ToolError("no-open-launch", "no-open-launch", "submit");
      });

      assert.equal(plain.exit, 4);
      assert.equal(plain.output.summary, "submit: no-open-launch");
      assert.equal(plain.output.step, "submit");
      assert.equal(plain.output.help, "worktree land");

      const detailed = await handled(f, ["worktree", "land", "T1"], () => {
        throw new ToolError("integration-pending", "T2", "integrate");
      });

      assert.equal(
        detailed.output.summary,
        "integrate: integration-pending: T2"
      );
      assert.equal(detailed.output.help, "worktree land");

      const bare = await handled(f, ["worktree", "land", "T1"], () => {
        throw new ToolError("no-open-launch", "no-open-launch");
      });

      assert.equal(bare.output.summary, "no-open-launch");
      assert.equal(bare.output.step, undefined);
      assert.equal(bare.output.help, "worktree land");
    } finally {
      f.cleanup();
    }
  });

  test("worktree land names the submit step of a submit refusal and no step for an unknown task", async () => {
    const f = await boundSession();

    try {
      const records = foldLedger(f.session).records.length;
      const noLaunch = await land(f, ["T1"]);

      assert.equal(noLaunch.exit, 4);
      assert.equal(noLaunch.output.reason, "no-open-launch");
      assert.equal(noLaunch.output.step, "submit");
      assert.equal(noLaunch.output.help, "worktree land");
      assert.ok(noLaunch.output.summary.startsWith("submit: no-open-launch"));

      const unknown = await land(f, ["T9"]);

      assert.equal(unknown.exit, 1);
      assert.equal(unknown.output.reason, "invalid-input");
      assert.equal(unknown.output.step, undefined);
      assert.match(unknown.output.summary, /Unknown task T9; valid: T1/u);
      assert.equal(foldLedger(f.session).records.length, records);
    } finally {
      f.cleanup();
    }
  });

  test("worktree land refuses --no-check with --no-reuse before any step", async () => {
    const f = await boundSession();

    try {
      const records = foldLedger(f.session).records.length;
      const both = await land(f, ["T1", "--no-check", "--no-reuse"]);

      assert.equal(both.exit, 1);
      assert.equal(both.output.reason, "invalid-input");
      assert.equal(both.output.step, undefined);
      assert.equal(foldLedger(f.session).records.length, records);
    } finally {
      f.cleanup();
    }
  });

  test("a refusal with a record skeleton keeps it as its own value key and ends the summary with it", async () => {
    const f = sessionFixture({ memory: true });

    try {
      // Skeleton keys named like the envelope keys must not overwrite them.
      const skeleton = {
        kind: "note",
        by: "orchestrator",
        key: "sync-review:abc123:1",
        data: { text: "" },
        reason: "skeleton-reason",
        message: "skeleton-message",
      };

      const tail = `; skeleton ${JSON.stringify(skeleton)}`;
      const long = `Sync merge abc123; ${"resolved src/file.ts, ".repeat(120)}`;

      for (const [label, step, message, expected] of [
        ["fits", undefined, "Sync merge abc123", `Sync merge abc123${tail}`],
        [
          "stepped",
          "review",
          "note seq 3 appended; Review reached ceiling 4",
          `review: sync-review-required: note seq 3 appended; Review reached ceiling 4${tail}`,
        ],
        ["clipped", undefined, long, undefined],
        ["clipped stepped", "review", long, undefined],
      ] as const) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits observe one output line at a time
        const { exit, output: out } = await handled(
          f,
          ["worktree", "land", "T1"],
          () => {
            throw new ToolError(
              "sync-review-required",
              message,
              step,
              skeleton
            );
          }
        );

        assert.equal(exit, 4, label);
        assert.ok(
          Buffer.byteLength(out.summary, "utf-8") <= SUMMARY_MAX_BYTES,
          label
        );
        assert.ok(out.summary.endsWith(tail), label);

        if (expected === undefined) {
          assert.ok(out.summary.endsWith(`…${tail}`), label);
          assert.ok(
            out.summary.startsWith(
              step === undefined
                ? "Sync merge abc123; "
                : `${step}: sync-review-required: Sync merge abc123; `
            ),
            label
          );
        } else {
          assert.equal(out.summary, expected, label);
        }

        const stored = readJson(
          defined(out.path),
          withFields({ reason: text, message: text, skeleton: jsonObject })
        );

        assert.equal(stored.reason, "sync-review-required", label);
        assert.equal(stored.message, message, label);
        assert.deepEqual(stored.skeleton, skeleton, label);
      }

      // Without a skeleton the value holds only reason and message.
      const { output: out } = await handled(
        f,
        ["worktree", "land", "T1"],
        () => {
          throw new ToolError("checks-required", "run check run");
        }
      );

      assert.deepEqual(readJson(defined(out.path), jsonObject), {
        reason: "checks-required",
        message: "run check run",
      });
    } finally {
      f.cleanup();
    }
  });
});

const noteRecord = (
  key: string,
  overrides: { kind?: string; by?: string } = {}
) =>
  JSON.stringify({
    kind: "note",
    by: "orchestrator",
    key,
    data: { text: "kind plan; raised 1" },
    ...overrides,
  });

const reviewWithNote = async (f: CallScope, args: string[], payload: string) =>
  await callTool(
    f,
    ["review", "run", ...args, "--host", "codex", "--note", "-"],
    { readStdin: () => payload }
  );

describe("bookkeeping flags", () => {
  const noteKey = "fix-review-lite:plan-work.plan:1:1";

  test("a bare --fix-review-lite parses as a boolean and leaves the next flag alone", async () => {
    const f = sessionFixture({ memory: true });

    try {
      const seen: unknown[] = [];

      await expectCall(
        f,
        0,
        [
          "lint",
          "run",
          "work.plan.md",
          "--edit",
          "fields.json",
          "--fix-review-lite",
        ],
        {
          // oxlint-disable-next-line eslint/require-await -- type requires a Promise return; this mock has no awaitable work
          handler: async (ctx: HandlerContext) => {
            seen.push(
              ctx.args,
              ctx.values["edit"],
              ctx.values["fix-review-lite"]
            );

            return { ok: true, exit: 0, summary: "ok", value: {} };
          },
        }
      );

      assert.deepEqual(seen, [["work.plan.md"], "fields.json", true]);
    } finally {
      f.cleanup();
    }
  });

  test("lint run refuses --fix-review-lite without an edit payload", async () => {
    const f = sessionFixture({ memory: true });

    try {
      const before = foldLedger(f.session).lastSeq;

      const { output } = await expectCall(f, 1, [
        "lint",
        "run",
        "work.plan.md",
        "--fix-review-lite",
      ]);

      assert.equal(output.reason, "invalid-input");
      assert.equal(output.step, undefined);
      assert.match(
        output.summary,
        /--fix-review-lite needs --edit, --json or --class/u
      );
      assert.equal(foldLedger(f.session).lastSeq, before);
    } finally {
      f.cleanup();
    }
  });

  test("review run refuses a --note payload that does not match this review before any append", async () => {
    const f = sessionFixture({ memory: true });

    try {
      const before = foldLedger(f.session).lastSeq;

      const cases: [string, string[], string][] = [
        ["invalid JSON", ["work.plan.md", "--kind", "plan"], "not json"],
        ["a non-object payload", ["work.plan.md", "--kind", "plan"], "[]"],
        [
          "a record kind other than note",
          ["work.plan.md", "--kind", "plan"],
          noteRecord(noteKey, { kind: "level" }),
        ],
        [
          "a record author other than the orchestrator",
          ["work.plan.md", "--kind", "plan"],
          noteRecord(noteKey, { by: "user" }),
        ],
        [
          "a key outside the fix-review-lite namespace",
          ["work.plan.md", "--kind", "plan"],
          noteRecord("other:plan-work.plan:1:1"),
        ],
        [
          "another review's key",
          ["work.plan.md", "--kind", "plan"],
          noteRecord("fix-review-lite:plan-other.plan:1:1"),
        ],
        [
          "a zero ordinal",
          ["work.plan.md", "--kind", "plan"],
          noteRecord("fix-review-lite:plan-work.plan:1:0"),
        ],
        [
          "a round with no completed round on record",
          ["work.plan.md", "--kind", "plan"],
          noteRecord(noteKey),
        ],
        ["a code review target", ["integration"], noteRecord(noteKey)],
      ];

      for (const [label, args, payload] of cases) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits observe one output line at a time
        const { exit, output: out } = await reviewWithNote(f, args, payload);

        assert.equal(exit, 1, label);
        assert.equal(out.reason, "invalid-input", label);
        assert.equal(out.step, "note", label);
        assert.equal(out.help, "ledger append", label);
        assert.ok(out.summary.startsWith("note: "), label);
        assert.equal(foldLedger(f.session).lastSeq, before, label);
      }
    } finally {
      f.cleanup();
    }
  });
});

const kinds = (f: ReturnType<typeof sessionFixture>) =>
  foldLedger(f.session).records.map((row) => row.kind);

describe("refusals before any Git write", () => {
  test("worktree create needs --host with --brief and refuses it without", async () => {
    const f = sessionFixture({ memory: true });

    try {
      const noHost = await callTool(f, ["worktree", "create", "T1", "--brief"]);

      assert.equal(noHost.exit, 1);
      assert.equal(noHost.output.reason, "invalid-input");
      assert.equal(noHost.output.summary, "--brief needs --host <platform>");

      const hostOnly = await callTool(f, [
        "worktree",
        "create",
        "T1",
        "--host",
        "codex",
      ]);

      assert.equal(hostOnly.exit, 1);
      assert.equal(hostOnly.output.reason, "usage");
      assert.match(hostOnly.output.summary, /worktree create --brief/u);

      assert.deepEqual(kinds(f), []);
    } finally {
      f.cleanup();
    }
  });
});

// A value whose compact JSON is exactly `size` bytes.
const valueOfBytes = (size: number) => ({
  pad: "x".repeat(size - Buffer.byteLength(JSON.stringify({ pad: "" }))),
});

const respond =
  (value: unknown): Handler =>
  // oxlint-disable-next-line eslint/require-await -- type requires a Promise return; this mock has no awaitable work
  async () => ({
    ok: true,
    summary: JSON.stringify(value),
    value,
    exit: 0,
    // A recovery selection lets an enabled capture offer a resume reference.
    recoverySelection: {
      review: "code-integration",
      targetHash: "a".repeat(64),
      round: 1,
      generation: 1,
    },
  });

/** A skill root whose config turns diagnostics on. */
const diagnosticsSkill = (f: ReturnType<typeof sessionFixture>) => {
  const skill = path.join(f.root, "skill");
  fs.mkdirSync(skill, { recursive: true });
  fs.writeFileSync(
    path.join(skill, "config.jsonc"),
    JSON.stringify(minimalConfig({ diagnostics: true }))
  );

  return skill;
};

describe("structured summary framing", () => {
  const resume = ["status", "show", "--resume"];
  const doctor = ["doctor", "run", "--host", "codex"];

  test("a JSON summary of at most the structured bound prints intact and parses", async () => {
    const f = sessionFixture({ memory: true });

    try {
      for (const args of [resume, doctor]) {
        const value = valueOfBytes(STRUCTURED_SUMMARY_MAX_BYTES);

        // oxlint-disable-next-line eslint/no-await-in-loop -- each reply is observed alone
        const { exit, output: out } = await handled(f, args, respond(value));

        assert.equal(exit, 0, args.join(" "));
        assert.equal(
          Buffer.byteLength(out.summary),
          STRUCTURED_SUMMARY_MAX_BYTES
        );
        assert.deepEqual(JSON.parse(out.summary), value);
        assert.deepEqual(readJson(defined(out.path), jsonObject), value);
      }
    } finally {
      f.cleanup();
    }
  });

  test("a larger JSON summary prints a valid pointer whose path holds the full value", async () => {
    const f = sessionFixture({ memory: true });

    try {
      for (const args of [resume, doctor]) {
        const value = valueOfBytes(STRUCTURED_SUMMARY_MAX_BYTES + 1);

        // oxlint-disable-next-line eslint/no-await-in-loop -- each reply is observed alone
        const { output: out } = await handled(f, args, respond(value));

        assert.equal(
          out.summary,
          `{"truncated":true,"bytes":${STRUCTURED_SUMMARY_MAX_BYTES + 1}}`,
          args.join(" ")
        );
        assert.deepEqual(readJson(defined(out.path), jsonObject), value);
      }
    } finally {
      f.cleanup();
    }
  });

  test("a refusal and every other action keep the plain summary clip", async () => {
    const f = sessionFixture({ memory: true });

    try {
      const prose = {
        ok: false,
        summary: "x".repeat(SUMMARY_MAX_BYTES + 1000),
        value: {},
        exit: 0,
        reason: "invalid-input",
      };

      for (const [args, handler] of [
        // A prose summary fails the JSON parse, so a structured action clips it.
        [resume, async () => await Promise.resolve(prose)],
        [doctor, async () => await Promise.resolve(prose)],
        // A JSON summary of an action outside the structured set is clipped.
        [["status", "show"], respond(valueOfBytes(SUMMARY_MAX_BYTES + 500))],
        [["ledger", "query"], respond(valueOfBytes(SUMMARY_MAX_BYTES + 500))],
      ] as const) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- each reply is observed alone
        const { output: out } = await handled(f, [...args], handler);

        assert.equal(Buffer.byteLength(out.summary), SUMMARY_MAX_BYTES);
        assert.ok(out.summary.endsWith("…"));
      }
    } finally {
      f.cleanup();
    }
  });

  test("string and number key fields of the handler value print top level; other values stay in the result file", async () => {
    const f = sessionFixture({ memory: true });

    try {
      const value = {
        briefPath: "briefs/T1.md",
        findingsCount: 3,
        warning: "owed lite review",
        hash: ["sha256:x"],
        rulingsFile: { path: "rulings.json" },
        extra: "stays in the file",
      };

      const { output: out } = await handled(
        f,
        ["status", "show"],
        respond(value)
      );

      const printed = narrow(out, jsonObject);

      assert.deepEqual(
        [printed["briefPath"], printed["findingsCount"], printed["warning"]],
        ["briefs/T1.md", 3, "owed lite review"]
      );

      for (const key of ["hash", "rulingsFile", "extra"]) {
        assert.ok(!Object.hasOwn(printed, key), key);
      }

      assert.deepEqual(readJson(defined(out.path), jsonObject), value);
    } finally {
      f.cleanup();
    }
  });

  test("diagnostics capture an action but not the ones that read the captures", async () => {
    const f = sessionFixture({ memory: true });

    try {
      const skillRoot = diagnosticsSkill(f);
      const captures = () => listCaptures(f.session).length;

      for (const args of [
        ["report", "render"],
        ["report", "complete"],
        ["diagnostics", "render"],
      ]) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- each action is captured on its own
        await handled(f, args, respond({}), { skillRoot });
        assert.equal(captures(), 0, args.join(" "));
      }

      await handled(f, resume, respond({}), { skillRoot });
      assert.equal(captures(), 1);
    } finally {
      f.cleanup();
    }
  });

  test("review run hands --resume-ref to its handler", async () => {
    const f = sessionFixture({ memory: true });
    const ref = "01234567-89ab-4def-8123-0123456789ab";
    const seen: unknown[] = [];

    try {
      const { exit } = await handled(
        f,
        [
          "review",
          "run",
          "integration",
          "--host",
          "codex",
          "--resume-ref",
          ref,
        ],
        async (ctx) => {
          seen.push(ctx.values["resume-ref"]);

          return await respond({})(ctx);
        }
      );

      assert.equal(exit, 0);
      assert.deepEqual(seen, [ref]);
    } finally {
      f.cleanup();
    }
  });

  test("with diagnostics on, the resume reference joins the value whatever the summary size", async () => {
    const f = sessionFixture({ memory: true });

    try {
      const skill = diagnosticsSkill(f);

      const small = await handled(f, resume, respond(valueOfBytes(100)), {
        skillRoot: skill,
      });

      const { resumeRef } = narrow(
        JSON.parse(small.output.summary),
        withFields({ resumeRef: text })
      );

      assert.deepEqual(readJson(defined(small.output.path), jsonObject), {
        ...valueOfBytes(100),
        resumeRef,
      });

      const large = await handled(
        f,
        resume,
        respond(valueOfBytes(STRUCTURED_SUMMARY_MAX_BYTES)),
        {
          skillRoot: skill,
        }
      );

      const stored = readJson(
        defined(large.output.path),
        withFields({ resumeRef: text })
      );

      assert.equal(
        large.output.summary,
        `{"truncated":true,"bytes":${Buffer.byteLength(JSON.stringify(stored))}}`
      );
      assert.ok(stored.resumeRef !== "");
    } finally {
      f.cleanup();
    }
  });
});
