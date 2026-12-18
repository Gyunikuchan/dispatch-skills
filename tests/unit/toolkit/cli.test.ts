import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, test } from "node:test";

import {
  writeDb,
  writeManifestBody,
} from "../../../skills/dispatch/scripts/lib/session-db.ts";
import { readManifest } from "../../../skills/dispatch/scripts/lib/session.ts";
import { main } from "../../../skills/dispatch/scripts/toolkit/cli.ts";
import { actionContract } from "../../../skills/dispatch/scripts/toolkit/contracts.ts";
import type {
  CliDeps,
  HandlerContext,
} from "../../../skills/dispatch/scripts/toolkit/handler.ts";
import {
  appendRecords,
  foldLedger,
} from "../../../skills/dispatch/scripts/toolkit/ledger.ts";
import {
  stepPrefix,
  SUMMARY_MAX_BYTES,
  summaryWithItems,
  ToolError,
  STRUCTURED_SUMMARY_MAX_BYTES,
} from "../../../skills/dispatch/scripts/toolkit/output.ts";
import {
  checks as checkPlan,
  loadPlan,
} from "../../../skills/dispatch/scripts/toolkit/plan-view.ts";
import {
  reviewFixFromCommit,
  reviewFixTrailers,
} from "../../../skills/dispatch/scripts/toolkit/review-fix.ts";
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
import { CONTEXT_MAP, planSource } from "../../helpers/review-fixture.ts";
import { patchManifest, sessionFixture } from "./helpers/session.ts";

const inlineNote = (key: string) => ({
  kind: "note",
  key,
  by: "orchestrator",
  data: { text: key },
});

describe("toolkit CLI contract", () => {
  test("test cleanup trailer: clips a multiline reason and recovers the interrupted commit", async () => {
    const f = sessionFixture({ memory: true });

    try {
      const from = "a".repeat(40);
      const to = "b".repeat(40);
      const tree = "c".repeat(40);

      const why = `remove\n\t${"x".repeat(77)}😀${"y".repeat(120)}`;
      const criterion = "SC1";
      const cleanup = { removed: [criterion], deleted: 2, merged: 1 };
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
          `| T1 | Tests | Tests pass | none | ${criterion} |`,
          "## Proposed Changes",
          "### T1 — Tests",
          "#### [MODIFY] tests/step.ts",
          "- Purpose: Tests behavior.",
          "## Success Criteria",
          "",
          `- [${criterion}] Tests pass`,
          "",
          "<details>",
          "<summary>Verification fields (1)</summary>",
          "",
          `- [${criterion}]`,
          "  - Changes: tests/step.ts",
          "  - Tests: tests/step.ts",
          "  - Check: `node --version`",
          "  - Evidence: check",
          "",
          "</details>",
          "",
          "## Agent Details",
          "",
          "<details>",
          "<summary>Worker constraints, automated tests & design traceability</summary>",
          "",
          "### Automated Tests & Seams",
          "- `node --version`",
          "",
          "</details>",
          "",
        ].join("\n")
      );
      await appendRecords(
        f.session,
        {
          kind: "bind",
          key: "commit-inputs",
          by: "orchestrator",
          data: { spec: "mission.spec.md", plan: "work.plan.md" },
        },
        f.deps
      );
      await appendRecords(
        f.session,
        {
          kind: "integrate",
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
        ).find((row) => row.criterion === criterion)
      );

      await appendRecords(
        f.session,
        {
          kind: "evidence",
          by: "tool",
          data: {
            criterion,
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
      const file = path.join(f.root, "test-cleanup.json");
      fs.writeFileSync(file, JSON.stringify(cleanup));

      let head = from;
      let message = "";

      // oxlint-disable-next-line eslint/require-await -- type requires a Promise return; this mock has no awaitable work
      f.deps.run = async (argv) => {
        const args = argv.slice(1);
        let stdout = "";

        if (args[0] === "rev-parse") {
          if (args[1] === "HEAD") {
            stdout = head;
          } else if (args[1] === "HEAD^") {
            stdout = from;
          } else {
            stdout = tree;
          }
        } else if (args[0] === "diff") {
          if (head === from || args.includes(from)) {
            stdout = "tests/step.ts\0";
          }
        } else if (args[0] === "commit") {
          message = args
            .filter((_, index) => args[index - 1] === "-m")
            .join("\n\n");
          head = to;
        } else if (args[0] === "log") {
          stdout = message;
        } else if (args[0] !== "ls-files" && args[0] !== "add") {
          throw new Error(`Unexpected Git call: ${JSON.stringify(argv)}`);
        }

        return { exit: 0, stdout, stderr: "" };
      };

      const args = [
        "worktree",
        "commit",
        "--reason",
        why,
        "--test-cleanup",
        file,
        "--session",
        f.session,
      ];

      assert.equal(
        await main(args, {
          ...f.deps,
          hook: () => {
            throw new Error("interrupted");
          },
        }),
        2
      );
      assert.equal(
        message.split("\n\n")[0],
        `fix(dispatch): remove ${"x".repeat(77)}`
      );
      f.lines.length = 0;
      assert.equal(await main(args, f.deps), 0);
      assert.equal(
        // eslint-disable-next-line typescript/no-unsafe-member-access -- test reads the untyped JSON/fixture surface under assertion; narrowing would not change assertions
        JSON.parse(fs.readFileSync(defined(f.output().path), "utf-8")).reason,
        why
      );
    } finally {
      f.cleanup();
    }
  });
  test("commit retries distinguish corrupt correction metadata from completed retries", async () => {
    const f = sessionFixture({ memory: true });

    try {
      const head = "a".repeat(40);
      const reason = "repair bounded SHOULD";

      const directory = path.join(f.session, ".state/worktrees/integration");
      fs.mkdirSync(directory, { recursive: true });
      f.artifact("mission.spec.md", "# Mission\n");
      f.artifact("work.plan.md", "# Work\n");
      await appendRecords(
        f.session,
        {
          kind: "bind",
          key: "commit-inputs",
          by: "orchestrator",
          data: { spec: "mission.spec.md", plan: "work.plan.md" },
        },
        f.deps
      );
      await appendRecords(
        f.session,
        {
          kind: "integrate",
          by: "tool",
          data: {
            phase: "opened",
            path: ".state/worktrees/integration",
            branch: "dispatch/test/integration",
            base: "b".repeat(40),
            dest: { path: f.root, branch: "main" },
          },
        },
        f.deps
      );
      const prefix = `fix(dispatch): ${reason}\n\nDispatch-Fix: ${readManifest(f.session).safeSessionId}\n`;

      const [digestLine = "", ...dataLines] = reviewFixTrailers({
        review: "code-integration",
        round: 3,
        generation: 1,
        findings: ["R3-F001"],
        from: "b".repeat(40),
      }).split("\n");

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

      for (const trailers of [
        `${digestLine}\nDispatch-Review-Fix-Data: broken`,
        `Dispatch-Review-Fix: sha256:${"0".repeat(64)}\n${data}`,
        `${digestLine}\n${digestLine}\n${data}`,
      ]) {
        message = prefix + trailers;
        f.lines.length = 0;
        assert.equal(
          // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
          await main(
            ["worktree", "commit", "--reason", reason, "--session", f.session],
            f.deps
          ),
          1
        );
        assert.equal(f.output().reason, "invalid-review-fix");
        assert.equal(
          foldLedger(f.session).records.filter(
            (row) => row.data.phase === "fix"
          ).length,
          0
        );
      }

      message = `${prefix}${digestLine}\n${data}`;
      f.lines.length = 0;
      assert.equal(
        await main(
          ["worktree", "commit", "--reason", reason, "--session", f.session],
          f.deps
        ),
        0
      );
      f.lines.length = 0;
      assert.equal(
        await main(
          ["worktree", "commit", "--reason", reason, "--session", f.session],
          f.deps
        ),
        4
      );
      assert.equal(f.output().reason, "no-changes");
    } finally {
      f.cleanup();
    }
  });
  test("--review-fix is refused outside worktree commit as --review-fix-json is", async () => {
    const f = sessionFixture({ memory: true });

    const refuse = async (option: string, message: RegExp) => {
      f.lines.length = 0;
      assert.equal(
        await main(
          ["status", "show", option, "{}", "--session", f.session],
          f.deps
        ),
        1
      );
      assert.equal(f.output().reason, "invalid-input");
      assert.match(f.output().summary, message);
    };

    try {
      await refuse("--review-fix", /--review-fix is only for worktree commit/u);
      await refuse(
        "--review-fix-json",
        /--review-fix-json is only for worktree commit/u
      );
    } finally {
      f.cleanup();
    }
  });

  test("--test-cleanup and --helper-cleanup are refused outside worktree commit with invalid-input", async () => {
    const f = sessionFixture({ memory: true });

    try {
      for (const [args, message] of [
        [
          ["--test-cleanup", "{}"],
          /--test-cleanup is only for worktree commit/u,
        ],
        [
          ["--test-cleanup-json", "{}"],
          /--test-cleanup-json is only for worktree commit/u,
        ],
        [["--helper-cleanup"], /--helper-cleanup is only for worktree commit/u],
      ] as const) {
        f.lines.length = 0;

        // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits observe one output line at a time
        const exit = await main(
          ["status", "show", ...args, "--session", f.session],
          f.deps
        );

        assert.equal(exit, 1, args.join(" "));
        assert.equal(f.output().reason, "invalid-input", args.join(" "));
        assert.match(f.output().summary, message);
      }
    } finally {
      f.cleanup();
    }
  });

  test("--helper-cleanup refuses beside --test-cleanup or --review-fix before any write", async () => {
    const f = sessionFixture({ memory: true });

    try {
      const before = foldLedger(f.session).lastSeq;
      const removal = { removed: ["SC1"], deleted: 2, merged: 1 };
      const payload = f.artifact("cleanup.json", JSON.stringify(removal));

      for (const flags of [
        ["--test-cleanup", payload],
        ["--test-cleanup-json", JSON.stringify(removal)],
        ["--review-fix", payload],
        ["--review-fix-json", "{}"],
      ]) {
        f.lines.length = 0;

        // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits observe one output line at a time
        const exit = await main(
          [
            "worktree",
            "commit",
            "--reason",
            "drop helpers",
            "--helper-cleanup",
            ...flags,
            "--session",
            f.session,
          ],
          f.deps
        );

        assert.equal(exit, 1, flags.join(" "));
        assert.equal(f.output().reason, "invalid-input", flags.join(" "));
        assert.match(
          f.output().summary,
          /--helper-cleanup is mutually exclusive/u
        );
      }

      assert.equal(foldLedger(f.session).lastSeq, before);
    } finally {
      f.cleanup();
    }
  });

  test("--review-fix names --review-fix-json for an unreadable file and keeps malformed JSON unlabeled", async () => {
    const f = sessionFixture({ memory: true });

    try {
      const missing = path.join(f.root, "missing-review-fix.json");

      assert.equal(
        await main(
          [
            "worktree",
            "commit",
            "--reason",
            "fix",
            "--review-fix",
            missing,
            "--session",
            f.session,
          ],
          f.deps
        ),
        1
      );
      assert.equal(f.output().reason, "invalid-input");
      assert.match(f.output().summary, /Cannot read review-fix file/u);
      assert.match(f.output().summary, /--review-fix-json/u);

      const malformed = f.artifact("malformed-review-fix.json", "{");

      f.lines.length = 0;
      assert.equal(
        await main(
          [
            "worktree",
            "commit",
            "--reason",
            "fix",
            "--review-fix",
            malformed,
            "--session",
            f.session,
          ],
          f.deps
        ),
        1
      );
      assert.match(
        f.output().summary,
        /review-fix from .+ is not valid JSON: .+/u
      );
      assert.doesNotMatch(f.output().summary, /--review-fix-json/u);
    } finally {
      f.cleanup();
    }
  });

  test("review-fix commit splits correction metadata into trailer lines of at most 100 characters", async () => {
    const f = sessionFixture({ memory: true });

    try {
      const reason = "repair bounded SHOULD";
      fs.mkdirSync(path.join(f.session, ".state/worktrees/integration"), {
        recursive: true,
      });
      f.artifact("mission.spec.md", "# Mission\n");
      f.artifact("work.plan.md", "# Work\n");
      await appendRecords(
        f.session,
        {
          kind: "bind",
          key: "commit-inputs",
          by: "orchestrator",
          data: { spec: "mission.spec.md", plan: "work.plan.md" },
        },
        f.deps
      );
      await appendRecords(
        f.session,
        {
          kind: "integrate",
          by: "tool",
          data: {
            phase: "opened",
            path: ".state/worktrees/integration",
            branch: "dispatch/test/integration",
            base: "b".repeat(40),
            dest: { path: f.root, branch: "main" },
          },
        },
        f.deps
      );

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

      assert.equal(
        await main(
          [
            "worktree",
            "commit",
            "--reason",
            reason,
            "--review-fix",
            file,
            "--session",
            f.session,
          ],
          f.deps
        ),
        0
      );
      const lines = message.split("\n");
      assert.deepEqual(
        lines.filter((line) => line.length > 100),
        []
      );
      assert.ok(
        lines.filter((line) => line.startsWith("Dispatch-Review-Fix-Data: "))
          .length > 1
      );
      assert.deepEqual(reviewFixFromCommit(message), reviewFix);
      assert.deepEqual(
        foldLedger(f.session).records.find((row) => row.data.phase === "fix")
          ?.data["reviewFix"],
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
        f.lines.length = 0;
        // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
        assert.equal(await main(args, f.deps), 1);
        assert.equal(f.output().path, null);
        assert.ok(defined(f.lines[0]).endsWith("\n"));
      }

      writeDb(f.session, (tx) => {
        writeManifestBody(tx, {});
      });
      f.lines.length = 0;
      assert.equal(
        await main(["lint", "run", "--session", f.session], f.deps),
        1
      );
      assert.equal(f.output().path, null);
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
          ["ledger", "query", "--session", f.session, "--since"],
          "Option '--since",
        ],
      ];

      for (const [args, detail] of cases) {
        f.lines.length = 0;
        // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
        assert.equal(await main(args, f.deps), 1);

        const { summary, reason } = narrow(
          f.output(),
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
      ]) {
        f.lines.length = 0;
        // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
        assert.equal(await main(args, f.deps), 1);
        assert.doesNotMatch(f.output().summary, /Usage:/u);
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
        f.lines.length = 0;
        assert.equal(
          // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
          await main(["lint", "run", "--session", f.session], {
            ...f.deps,
            handler: () => {
              throw new ToolError(exit, reason, "input field rejected");
            },
          }),
          exit
        );
        const out = f.output();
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
        f.lines.length = 0;
        assert.equal(
          // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
          await main(["lint", "run", "--session", f.session], {
            ...f.deps,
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
          }),
          fail ? 2 : 0
        );
        assert.ok(fs.existsSync(defined(f.output().path)));
        assert.equal(f.output().ok, !fail);
      }
    } finally {
      f.cleanup();
    }
  });
  test("output write failure reports fault without a path", async () => {
    const f = sessionFixture({ memory: true });

    try {
      assert.equal(
        await main(["lint", "run", "--session", f.session], {
          ...f.deps,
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
        }),
        2
      );
      assert.equal(f.output().reason, "fault");
      assert.equal(f.output().path, null);
    } finally {
      f.cleanup();
    }
  });
  test("native-failed refuses malformed input and non-review tools", async () => {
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
        f.lines.length = 0;
        // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
        assert.equal(await main(args, f.deps), 1);
        assert.equal(f.output().reason, "invalid-input");
      }

      f.lines.length = 0;
      assert.equal(
        await main(
          [
            "status",
            "show",
            "--session",
            f.session,
            "--native-failed",
            "a#1=nope",
          ],
          f.deps
        ),
        1
      );
      assert.equal(f.output().reason, "invalid-input");
    } finally {
      f.cleanup();
    }
  });
  test("pins flag is accepted on delegate run and review run and rejected on other actions", async () => {
    const f = sessionFixture({ memory: true });

    try {
      const q = f.artifact("q.md", "why");

      for (const action of [
        ["delegate", "run", q],
        ["review", "run", "worktree"],
      ]) {
        f.lines.length = 0;
        let seenPins: unknown;

        // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
        const exit = await main(
          [
            ...action,
            "--session",
            f.session,
            "--host",
            "codex",
            "--pins",
            "(all)",
          ],
          {
            ...f.deps,
            // oxlint-disable-next-line eslint/require-await -- type requires a Promise return; this mock has no awaitable work
            handler: async (ctx) => {
              seenPins = ctx.values["pins"];

              return {
                ok: true,
                summary: "ok",
                value: {},
                exit: 0,
              };
            },
          }
        );

        assert.equal(exit, 0, action.join(" "));
        assert.equal(seenPins, "(all)", action.join(" "));
      }

      f.lines.length = 0;
      assert.equal(
        await main(
          [
            "doctor",
            "run",
            "--session",
            f.session,
            "--host",
            "codex",
            "--pins",
            "(all)",
          ],
          f.deps
        ),
        1
      );
      assert.equal(f.output().reason, "invalid-input");
    } finally {
      f.cleanup();
    }
  });
  test("model and effort overrides are refused outside delegate run and review run", async () => {
    const f = sessionFixture({ memory: true });

    try {
      for (const option of ["--model", "--effort"]) {
        f.lines.length = 0;
        assert.equal(
          // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
          await main(
            [
              "status",
              "show",
              "--session",
              f.session,
              "--host",
              "codex",
              option,
              "m",
            ],
            f.deps
          ),
          1,
          option
        );
        assert.deepEqual(
          { reason: f.output().reason, summary: f.output().summary },
          {
            reason: "invalid-input",
            summary: `${option} is only for delegate run and review run`,
          },
          option
        );
      }
    } finally {
      f.cleanup();
    }
  });
  test("ledger append accepts bom record", async () => {
    const f = sessionFixture({ memory: true });

    try {
      const file = f.artifact(
        "bom-record.json",
        `\uFEFF${JSON.stringify({ kind: "note", key: "bom-note", by: "orchestrator", data: { text: "bom record" } })}`
      );

      assert.equal(
        await main(["ledger", "append", "--session", f.session, file], f.deps),
        0
      );
      assert.equal(f.output().ok, true);
      assert.deepEqual(
        foldLedger(f.session)
          .records.filter((row) => row.key === "bom-note")
          .map((row) => row.kind),
        ["note"]
      );
    } finally {
      f.cleanup();
    }
  });

  test("ledger append takes an inline --json record like a file or stdin", async () => {
    const f = sessionFixture({ memory: true });

    try {
      assert.equal(
        await main(
          [
            "ledger",
            "append",
            "--session",
            f.session,
            "--json",
            `\uFEFF${JSON.stringify(inlineNote("inline-note"))}`,
          ],
          f.deps
        ),
        0
      );
      assert.match(f.output().summary, /^seq \d+ appended$/u);

      f.lines.length = 0;
      assert.equal(
        await main(
          [
            "ledger",
            "append",
            "--session",
            f.session,
            "--json",
            JSON.stringify([inlineNote("batch-a"), inlineNote("batch-b")]),
          ],
          f.deps
        ),
        0
      );
      assert.match(f.output().summary, /^2 records \(last seq \d+\)$/u);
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
          "--cleanup with --json",
          ["--json", json, "--cleanup", "skip"],
          /^--cleanup requires stdin$/u,
        ],
        [
          "--cleanup with a file",
          [file, "--cleanup", "skip"],
          /^--cleanup requires stdin$/u,
        ],
        [
          "malformed --json",
          ["--json", "{bad"],
          /from --json is not valid JSON: .+/u,
        ],
      ] as const) {
        f.lines.length = 0;
        assert.equal(
          // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits observe one output line at a time
          await main(["ledger", "append", "--session", f.session, ...argv], {
            ...f.deps,
            readStdin: () => json,
          }),
          1,
          label
        );
        assert.equal(f.output().reason, "invalid-input", label);
        assert.match(f.output().summary, summary, label);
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

    assert.equal(
      await main(["lint", "run", file, "--session", f.session], f.deps),
      4
    );
    assert.equal(f.output().reason, "lint-errors");
    assert.match(
      f.output().summary,
      /^plan: 4 errors, 2 warnings; sha256:[0-9a-f]{64}; first 5: L- proposed-changes: .*; L4 task-map: .*; L- verification-plan: .*; L5 success-criteria: .*; L- missing-section: .*; \+1 more in result$/u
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
      "# Mission\n\n> **Status:** draft\n\n## Intent & Problem\nKeep captured work recoverable.\n## Requirements\n### REQ-1 — Works\n- Acceptance: captured work is recoverable.\n### REQ-2 — Survives\n- Acceptance: work survives restarts.\n"
    );

    const plan = f.artifact("work.plan.md", planSource());
    f.artifact("work.plan.context.md", CONTEXT_MAP);

    const lint = async () => {
      f.lines.length = 0;

      return await main(["lint", "run", plan, "--session", f.session], f.deps);
    };

    assert.equal(await lint(), 0, "an unbound plan has no governing spec");

    await appendRecords(
      f.session,
      {
        kind: "bind",
        by: "orchestrator",
        key: "bind",
        data: { spec: "mission.spec.md", plan: "work.plan.md" },
      },
      f.deps
    );

    assert.equal(await lint(), 4);
    assert.equal(f.output().reason, "lint-errors");
    assert.match(
      f.output().summary,
      /unsatisfied-requirement: Requirement REQ-2 is not cited by a criterion/u
    );
  } finally {
    f.cleanup();
  }
});

test("a malformed or invalid config refuses config-invalid on every action but doctor run", async () => {
  const f = sessionFixture({ memory: true });

  try {
    const configRoot = path.join(f.root, "config-root");
    fs.mkdirSync(configRoot);

    const actions = [
      ["status", "show"],
      ["ledger", "query"],
      ["worktree", "deliver", "--message", "land the work"],
    ];

    for (const [body, fragment] of [
      ["{", "in JSON"],
      ['{"unknown-key": true}', "Unrecognized"],
    ] as const) {
      fs.writeFileSync(path.join(configRoot, "config.jsonc"), body);

      for (const args of actions) {
        f.lines.length = 0;
        const before = foldLedger(f.session).records.length;

        assert.equal(
          // oxlint-disable-next-line eslint/no-await-in-loop -- each refusal is observed alone
          await main([...args, "--session", f.session], {
            ...f.deps,
            configRoot,
          }),
          2,
          args.join(" ")
        );

        const refused = f.output();

        assert.equal(refused.reason, "config-invalid", args.join(" "));
        assert.ok(refused.summary.includes(fragment), refused.summary);
        assert.equal(foldLedger(f.session).records.length, before);
      }

      f.lines.length = 0;
      assert.equal(
        // oxlint-disable-next-line eslint/no-await-in-loop -- each config is observed alone
        await main(
          ["doctor", "run", "--host", "codex", "--session", f.session],
          {
            ...f.deps,
            configRoot,
            skillRoot: configRoot,
          }
        ),
        0
      );
      assert.equal(
        readJson(defined(f.output().path), withFields({ ok: flag })).ok,
        false
      );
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

    const cleanupValues = f.artifact(
      "cleanup.json",
      JSON.stringify({ base: "a".repeat(40), integrationPath: "integration" })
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
      ["brief", "test-cleanup", cleanupValues],
      ["brief", "verifier", values],
      ["brief", "orchestrator", orchestratorValues],
    ];

    for (const args of cases) {
      const before = readManifest(f.session);

      f.lines.length = 0;
      assert.equal(
        // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
        await main([...args, "--session", f.session], f.deps),
        1,
        args.join(" ")
      );
      assert.equal(f.output().reason, "usage", args.join(" "));
      assert.deepEqual(readManifest(f.session), before, args.join(" "));
      f.lines.length = 0;
      assert.equal(
        // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
        await main(
          [...args, "--session", f.session, "--host", "unknown-x"],
          f.deps
        ),
        1,
        args.join(" ")
      );
      assert.equal(f.output().reason, "usage", args.join(" "));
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
      f.lines.length = 0;
      assert.equal(
        // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
        await main(
          [...args, "--session", f.session, "--host", "claude"],
          f.deps
        ),
        1,
        args.join(" ")
      );
      assert.equal(f.output().reason, "usage", args.join(" "));
      assert.match(
        f.output().summary,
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
      orchestrator: { platform: string } | null | undefined;
    } | null = null;

    const deps = {
      ...f.deps,
      handler: (context: HandlerContext) => {
        seen = {
          manifestHost: context.manifest.host,
          orchestrator: context.deps.orchestrator,
        };

        return { ok: true, summary: "done", value: {}, exit: 0 };
      },
    };

    f.lines.length = 0;
    assert.equal(
      await main(
        ["doctor", "run", "--session", f.session, "--host", "opencode"],
        // SAFETY: deps spreads the live CliDeps fixture, so the unknown step preserves the CliDeps shape.
        //oxlint-disable-next-line anti-slop/no-chained-type-assertions, typescript/no-unsafe-type-assertion -- CliDeps is reachable only through unknown; the direct assertion lacks overlap; test restores the static fixture type the double was built with; the runtime shape is asserted below
        deps as unknown as CliDeps
      ),
      0
    );
    assert.equal(readManifest(f.session).host, "opencode");

    const captured = narrow(
      seen,
      withFields({
        manifestHost: optional(text),
        orchestrator: withFields({ platform: text }),
      })
    );

    assert.deepEqual(captured.manifestHost, "opencode");
    assert.equal(captured.orchestrator.platform, "opencode");
    f.lines.length = 0;
    assert.equal(
      await main(
        ["doctor", "run", "--session", f.session, "--host", "github-copilot"],
        // SAFETY: deps spreads the live CliDeps fixture, so the unknown step preserves the CliDeps shape.
        //oxlint-disable-next-line anti-slop/no-chained-type-assertions, typescript/no-unsafe-type-assertion -- CliDeps is reachable only through unknown; the direct assertion lacks overlap; test restores the static fixture type the double was built with; the runtime shape is asserted below
        deps as unknown as CliDeps
      ),
      0
    );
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

    assert.equal(
      await main(["ledger", "append", file, "--session", f.session], f.deps),
      0
    );
    assert.match(
      f.output().summary,
      /^seq 1 appended, outcome partial(?:;|$)/u
    );
    assert.equal(
      foldLedger(f.session).records.at(-1)?.data["outcome"],
      "partial"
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

    assert.equal(
      await main(["ledger", "append", file, "--session", f.session], f.deps),
      1
    );

    const { reason, summary } = f.output();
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
    const spec = f.artifact(
      "mission.spec.md",
      "# Mission\n\n> **Status:** draft\n\n## Intent & Problem\nKeep work recoverable.\n"
    );

    const plan = f.artifact(
      "work.plan.md",
      "# Work\n\n## Review Findings & Resolutions\nDriver note.\n"
    );

    const relative = (file: string) =>
      path.relative(f.root, file).split(path.sep).join("/");

    const append = async (name: string, record: unknown) => {
      const file = path.join(f.root, `${name}.json`);
      fs.writeFileSync(file, JSON.stringify(record));
      f.lines.length = 0;

      const exit = await main(
        ["ledger", "append", file, "--session", f.session],
        f.deps
      );

      const output = f.output();

      const value =
        exit === 0 ? readJson(defined(output.path), jsonObject) : null;

      return { exit, output, value };
    };

    await append("bind", {
      kind: "bind",
      by: "orchestrator",
      key: "bind",
      data: { spec: relative(spec), plan: relative(plan) },
    });

    const review = "plan-work.plan";

    const directory = path.join(
      f.session,
      ".state",
      "reviews",
      review,
      "round-1"
    );

    fs.mkdirSync(directory, { recursive: true });
    fs.writeFileSync(
      path.join(directory, "round.json"),
      JSON.stringify({ round: 1, generation: 1, cap: 2, roster: [] })
    );
    fs.writeFileSync(
      path.join(directory, "findings.json"),
      JSON.stringify({
        review,
        round: 1,
        findings: [
          { id: "R1-F001", severity: "SHOULD" },
          { id: "R1-F002", severity: "SHOULD" },
        ],
      })
    );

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
      data: {
        phase: "opened",
        path: ".state/worktrees/integration",
        branch: "dispatch/test/integration",
        base: "a".repeat(40),
        dest: { path: f.root, branch: "main" },
      },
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
test("retired worktree actions refuse with the worktree action list", async () => {
  const f = sessionFixture({ memory: true });

  const worktreeActions =
    "continue, commit, abort, deliver, close, cleanup, create, land, abandon";

  const briefActions =
    "render, explorer, fix-review-lite, orchestrator, test-cleanup, verifier";

  const retired = ["submit", "integrate"];

  const cases: [string[], string][] = [
    ...retired.map((action): [string[], string] => [
      ["worktree", action, "T1"],
      `Unknown action worktree ${action}; worktree actions: ${worktreeActions}`,
    ]),
    [
      ["brief", ["fix", "check"].join("-"), "work.plan.md"],
      `Unknown action brief fix-check; brief actions: ${briefActions}`,
    ],
    [["bogus", "action"], "Unknown tool or action"],
    [["worktree"], "Unknown tool or action"],
  ];

  let dispatched = false;

  const deps = {
    ...f.deps,
    // oxlint-disable-next-line eslint/require-await -- type requires a Promise return; this mock has no awaitable work
    handler: async () => {
      dispatched = true;

      return { ok: true, summary: "dispatched", value: {}, exit: 0 };
    },
  };

  try {
    for (const [argv, summary] of cases) {
      f.lines.length = 0;

      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits observe one output line at a time
      const exit = await main([...argv, "--session", f.session], deps);

      assert.equal(exit, 1, argv.join(" "));
      assert.equal(f.output().reason, "usage");
      assert.equal(f.output().summary, summary);
      assert.equal(
        narrow(f.output(), withFields({ help: optional(text) })).help,
        "call table"
      );
    }

    assert.equal(dispatched, false);
  } finally {
    f.cleanup();
  }
});

test("refusal names the section for a resolved action and the call table otherwise", async () => {
  const f = sessionFixture({ memory: true });

  const help = () =>
    narrow(f.output(), withFields({ help: optional(text) })).help;

  const run = async (
    args: string[],
    mutate: (deps: typeof f.deps) => void = () => {}
  ) => {
    f.lines.length = 0;
    const deps = { ...f.deps };
    mutate(deps);

    return await main(args, deps);
  };

  try {
    // Unresolved action and parse failure on a valid action.
    assert.equal(await run(["bogus", "action", "--session", f.session]), 1);
    assert.equal(help(), "call table");
    assert.equal(await run(["--session", f.session]), 1);
    assert.equal(help(), "call table");
    assert.equal(
      await run(["status", "show", "--unknown-flag", "--session", f.session]),
      1
    );
    assert.equal(help(), "status show");
    // Handler fault and result-write fault.
    assert.equal(
      await run(["status", "show", "--session", f.session], (deps) => {
        deps.handler = () => {
          throw new Error("boom");
        };
      }),
      2
    );
    assert.equal(help(), "status show");
    assert.equal(
      await run(["status", "show", "--session", f.session], (deps) => {
        deps.writeResult = () => {
          throw new Error("disk");
        };
      }),
      2
    );
    assert.equal(help(), "status show");
    // Gate refusal.
    const file = f.artifact("bad.plan.md", "# Work\n");
    assert.equal(await run(["lint", "run", file, "--session", f.session]), 4);
    assert.equal(f.output().reason, "lint-errors");
    assert.equal(help(), "lint run");
    // native-pending and ok:true carry no pointer.
    assert.equal(
      await run(["status", "show", "--session", f.session], (deps) => {
        // oxlint-disable-next-line eslint/require-await -- type requires a Promise return; this mock has no awaitable work
        deps.handler = async () => ({
          ok: false,
          value: {},
          summary: "pending",
          exit: 4,
          reason: "native-pending",
        });
      }),
      4
    );
    assert.equal("help" in f.output(), false);
    assert.equal(
      await run(["status", "show", "--session", f.session], (deps) => {
        // oxlint-disable-next-line eslint/require-await -- type requires a Promise return; this mock has no awaitable work
        deps.handler = async () => ({
          ok: true,
          value: {},
          summary: "fine",
          exit: 0,
        });
      }),
      0
    );
    assert.equal("help" in f.output(), false);
  } finally {
    f.cleanup();
  }
});

test("check run is registered, accepts --task, and verify run is unknown", async () => {
  const f = sessionFixture({ memory: true });

  try {
    let seenTask: unknown;

    const exit = await main(
      ["check", "run", "--session", f.session, "--task", "T1"],
      {
        ...f.deps,
        // oxlint-disable-next-line eslint/require-await -- type requires a Promise return; this mock has no awaitable work
        handler: async (ctx) => {
          seenTask = ctx.values["task"];

          return {
            ok: true,
            summary: "ok",
            value: {},
            exit: 0,
          };
        },
      }
    );

    assert.equal(exit, 0);
    assert.equal(seenTask, "T1");
    f.lines.length = 0;
    assert.equal(
      await main(
        ["status", "show", "--session", f.session, "--task", "T1"],
        f.deps
      ),
      1
    );
    assert.equal(f.output().reason, "invalid-input");
    f.lines.length = 0;
    assert.equal(
      await main(["verify", "run", "--session", f.session], f.deps),
      1
    );
    assert.equal(f.output().reason, "usage");
  } finally {
    f.cleanup();
  }
});

test("rejects --reuse and --fresh outside check run or combined", async () => {
  const f = sessionFixture({ memory: true });

  try {
    for (const option of ["--reuse", "--fresh"]) {
      for (const argv of [
        ["status", "show", option, "--session", f.session],
        ["doctor", "run", option, "--host", "opencode", "--session", f.session],
      ]) {
        f.lines.length = 0;
        // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
        assert.equal(await main(argv, f.deps), 1, argv.join(" "));
        assert.equal(f.output().reason, "invalid-input", argv.join(" "));
      }

      let seenFlag: unknown;
      f.lines.length = 0;

      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
      const exit = await main(
        ["check", "run", option, "--session", f.session],
        {
          ...f.deps,
          // oxlint-disable-next-line eslint/require-await -- type requires a Promise return; this mock has no awaitable work
          handler: async (ctx) => {
            seenFlag = ctx.values[option.slice(2)];

            return {
              ok: true,
              summary: "ok",
              value: {},
              exit: 0,
            };
          },
        }
      );

      assert.equal(exit, 0, option);
      assert.equal(seenFlag, true, option);
    }

    f.lines.length = 0;
    assert.equal(
      await main(
        ["check", "run", "--reuse", "--fresh", "--session", f.session],
        f.deps
      ),
      1
    );
    assert.equal(f.output().reason, "invalid-input");
  } finally {
    f.cleanup();
  }
});

test("rejects --probe outside doctor run and surfaces probe-failed on doctor run --probe", async () => {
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

    assert.equal(
      await main(
        ["status", "show", "--session", f.session, "--probe"],
        // SAFETY: deps spreads the live CliDeps fixture, so the unknown step preserves the CliDeps shape.
        //oxlint-disable-next-line anti-slop/no-chained-type-assertions, typescript/no-unsafe-type-assertion -- CliDeps is reachable only through unknown; the direct assertion lacks overlap; test restores the static fixture type the double was built with; the runtime shape is asserted below
        deps as unknown as CliDeps
      ),
      1
    );
    assert.equal(f.output().reason, "invalid-input");
    assert.match(f.output().summary, /--probe is only for doctor run/u);
    assert.deepEqual(calls, []);

    f.lines.length = 0;
    assert.equal(
      await main(
        [
          "doctor",
          "run",
          "--session",
          f.session,
          "--host",
          "codex",
          "--level",
          "low",
          "--probe",
        ],
        // SAFETY: deps spreads the live CliDeps fixture, so the unknown step preserves the CliDeps shape.
        //oxlint-disable-next-line anti-slop/no-chained-type-assertions, typescript/no-unsafe-type-assertion -- CliDeps is reachable only through unknown; the direct assertion lacks overlap; test restores the static fixture type the double was built with; the runtime shape is asserted below
        deps as unknown as CliDeps
      ),
      0
    );
    const output = f.output();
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

test("cleanup checkpoint flags are scoped to ledger append", async () => {
  const f = sessionFixture({ memory: true });

  try {
    assert.equal(
      await main(
        ["ledger", "append", "-", "--cleanup", "skip", "--session", f.session],
        {
          ...f.deps,
          readStdin: () =>
            '{"head":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"}',
        }
      ),
      4
    );
    assert.equal(
      await main(
        ["status", "show", "--cleanup", "skip", "--session", f.session],
        f.deps
      ),
      1
    );
    assert.equal(
      await main(
        ["ledger", "append", "-", "--resume", "--session", f.session],
        f.deps
      ),
      1
    );
    assert.equal(
      await main(
        [
          "ledger",
          "append",
          "receipt.json",
          "--cleanup",
          "skip",
          "--session",
          f.session,
        ],
        f.deps
      ),
      1
    );

    const note = {
      kind: "note",
      by: "tool",
      key: `test-cleanup:skip:1:${"a".repeat(40)}`,
      data: { text: "handwritten" },
    };

    const append = async (key: string) =>
      await main(["ledger", "append", "-", "--session", f.session], {
        ...f.deps,
        readStdin: () => JSON.stringify({ ...note, key }),
      });

    assert.equal(await append(note.key), 1);
    assert.equal(await append("test-cleanup:skip"), 0);
  } finally {
    f.cleanup();
  }
});

test("ledger append refuses the retired zero cleanup mode and appends nothing", async () => {
  const f = sessionFixture({ memory: true });

  try {
    const head = "a".repeat(40);
    const before = foldLedger(f.session).lastSeq;

    // The bare {head} payload is valid for skip, so only the mode refuses it.
    for (const value of [
      { head, report: { removed: [], deleted: 0, merged: 0 } },
      { head },
    ]) {
      f.lines.length = 0;
      assert.equal(
        // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits observe one output line at a time
        await main(
          [
            "ledger",
            "append",
            "-",
            "--cleanup",
            "zero",
            "--session",
            f.session,
          ],
          { ...f.deps, readStdin: () => JSON.stringify(value) }
        ),
        1
      );
      assert.equal(f.output().reason, "invalid-input");
      assert.equal(foldLedger(f.session).lastSeq, before);
    }
  } finally {
    f.cleanup();
  }
});

test("accepts optional correlation on review runs only", async () => {
  const f = sessionFixture({ memory: true });

  try {
    const ref = "01234567-89ab-4def-8123-0123456789ab";
    assert.equal(
      await main(
        ["status", "show", "--resume-ref", ref, "--session", f.session],
        f.deps
      ),
      1
    );
    assert.match(f.output().summary, /--resume-ref is only for review run/u);
    const seen: unknown[] = [];

    const deps = {
      ...f.deps,
      handler: (ctx: HandlerContext) => {
        seen.push(ctx.values["resume-ref"]);

        return { ok: true, exit: 0, summary: "ok", value: {} };
      },
    };

    const review = [
      "review",
      "run",
      "integration",
      "--host",
      "codex",
      "--session",
      f.session,
    ];

    // SAFETY: deps spreads the live CliDeps fixture, so the unknown step preserves the CliDeps shape.
    //oxlint-disable-next-line anti-slop/no-chained-type-assertions, typescript/no-unsafe-type-assertion -- CliDeps is reachable only through unknown; the direct assertion lacks overlap; test restores the static fixture type the double was built with; the runtime shape is asserted below
    assert.equal(await main(review, deps as unknown as CliDeps), 0);
    assert.equal(
      // SAFETY: deps spreads the live CliDeps fixture, so the unknown step preserves the CliDeps shape.
      //oxlint-disable-next-line anti-slop/no-chained-type-assertions, typescript/no-unsafe-type-assertion -- CliDeps is reachable only through unknown; the direct assertion lacks overlap; test restores the static fixture type the double was built with; the runtime shape is asserted below
      await main([...review, "--resume-ref", ref], deps as unknown as CliDeps),
      0
    );
    assert.deepEqual(seen, [undefined, ref]);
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
      ["worktree", "cleanup", "--commit", message("deliver\n")],
      ["worktree", "deliver"],
      ["worktree", "deliver", "--commit", message("")],
      ["worktree", "deliver", "--commit", message(" \n")],
      ["worktree", "deliver", "--message", " "],
      ["worktree", "deliver", "--commit", path.join(f.session, "absent.txt")],
    ]) {
      f.lines.length = 0;

      // oxlint-disable-next-line eslint/no-await-in-loop -- each refusal must leave the ledger as it was.
      const exit = await main([...args, "--session", f.session], f.deps);

      assert.equal(exit, 1, JSON.stringify(args));
      assert.equal(f.output().reason, "invalid-input", JSON.stringify(args));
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
  await appendRecords(
    f.session,
    {
      kind: "bind",
      by: "orchestrator",
      key: "bind",
      data: { spec: "mission.spec.md", plan: "work.plan.md" },
    },
    f.deps
  );

  return f;
};

describe("stepped outcomes", () => {
  const stepped = withFields({
    step: optional(text),
    help: optional(text),
    reason: optional(text),
    summary: text,
  });

  const run = async (
    f: ReturnType<typeof sessionFixture>,
    args: string[],
    handler: NonNullable<CliDeps["handler"]>
  ) => {
    f.lines.length = 0;

    const exit = await main([...args, "--session", f.session], {
      ...f.deps,
      handler,
    });

    return { exit, out: narrow(f.output(), stepped) };
  };

  test("worktree land is a registered action that takes --ack-stale", async () => {
    const f = sessionFixture({ memory: true });

    try {
      let called = false;

      const { exit, out } = await run(
        f,
        ["worktree", "land", "T1", "--ack-stale", "reviewed"],
        // oxlint-disable-next-line eslint/require-await -- type requires a Promise return; this mock has no awaitable work
        async (ctx) => {
          called = true;
          assert.deepEqual(ctx.args, ["T1"]);
          assert.equal(ctx.values["ack-stale"], "reviewed");

          return { ok: true, summary: "landed", value: {}, exit: 0 };
        }
      );

      assert.equal(exit, 0);
      assert.equal(out.summary, "landed");
      assert.equal(called, true);
      assert.equal("step" in out, false);
    } finally {
      f.cleanup();
    }
  });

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
        const { exit, out } = await run(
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

      const { out } = await run(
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
      const plain = await run(f, ["worktree", "land", "T1"], () => {
        throw new ToolError(4, "no-open-launch", "no-open-launch", "submit");
      });

      assert.equal(plain.exit, 4);
      assert.equal(plain.out.summary, "submit: no-open-launch");
      assert.equal(plain.out.step, "submit");
      assert.equal(plain.out.help, "worktree land");

      const detailed = await run(f, ["worktree", "land", "T1"], () => {
        throw new ToolError(4, "integration-pending", "T2", "integrate");
      });

      assert.equal(detailed.out.summary, "integrate: integration-pending: T2");
      assert.equal(detailed.out.help, "worktree land");

      const bare = await run(f, ["worktree", "land", "T1"], () => {
        throw new ToolError(4, "no-open-launch", "no-open-launch");
      });

      assert.equal(bare.out.summary, "no-open-launch");
      assert.equal(bare.out.step, undefined);
      assert.equal(bare.out.help, "worktree land");
    } finally {
      f.cleanup();
    }
  });

  const land = async (f: ReturnType<typeof sessionFixture>, args: string[]) => {
    f.lines.length = 0;

    const exit = await main(
      ["worktree", "land", ...args, "--session", f.session],
      f.deps
    );

    return { exit, out: narrow(f.output(), stepped) };
  };

  test("worktree land names the submit step of a submit refusal and no step for an unknown task", async () => {
    const f = await boundSession();

    try {
      const records = foldLedger(f.session).records.length;
      const noLaunch = await land(f, ["T1"]);

      assert.equal(noLaunch.exit, 4);
      assert.equal(noLaunch.out.reason, "no-open-launch");
      assert.equal(noLaunch.out.step, "submit");
      assert.equal(noLaunch.out.help, "worktree land");
      assert.ok(noLaunch.out.summary.startsWith("submit: no-open-launch"));

      const unknown = await land(f, ["T9"]);

      assert.equal(unknown.exit, 1);
      assert.equal(unknown.out.reason, "invalid-input");
      assert.equal(unknown.out.step, undefined);
      assert.match(unknown.out.summary, /Unknown task T9/u);
      assert.equal(foldLedger(f.session).records.length, records);
    } finally {
      f.cleanup();
    }
  });

  test("worktree land refuses --no-check with --reuse before any step", async () => {
    const f = await boundSession();

    try {
      const records = foldLedger(f.session).records.length;
      const both = await land(f, ["T1", "--no-check", "--reuse"]);

      assert.equal(both.exit, 1);
      assert.equal(both.out.reason, "invalid-input");
      assert.equal(both.out.step, undefined);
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
        const { exit, out } = await run(f, ["worktree", "land", "T1"], () => {
          throw new ToolError(
            4,
            "sync-review-required",
            message,
            step,
            skeleton
          );
        });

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
          defined(f.output().path),
          withFields({ reason: text, message: text, skeleton: jsonObject })
        );

        assert.equal(stored.reason, "sync-review-required", label);
        assert.equal(stored.message, message, label);
        assert.deepEqual(stored.skeleton, skeleton, label);
      }

      // Without a skeleton the value holds only reason and message.
      await run(f, ["worktree", "land", "T1"], () => {
        throw new ToolError(4, "checks-required", "run check run");
      });

      assert.deepEqual(readJson(defined(f.output().path), jsonObject), {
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

describe("bookkeeping flags", () => {
  const stepped = withFields({
    step: optional(text),
    help: optional(text),
    reason: optional(text),
    summary: text,
  });

  const noteKey = "fix-review-lite:plan-work.plan:1:1";

  const review = async (
    f: ReturnType<typeof sessionFixture>,
    args: string[],
    payload: string
  ) => {
    f.lines.length = 0;

    const exit = await main(
      [
        "review",
        "run",
        ...args,
        "--host",
        "codex",
        "--note",
        "-",
        "--session",
        f.session,
      ],
      { ...f.deps, readStdin: () => payload }
    );

    return { exit, out: narrow(f.output(), stepped) };
  };

  test("--fix-review-lite and --note are scoped to lint run and review run", async () => {
    const f = sessionFixture({ memory: true });

    try {
      assert.equal(
        await main(
          ["status", "show", "--fix-review-lite", "--session", f.session],
          f.deps
        ),
        1
      );
      assert.equal(f.output().reason, "invalid-input");
      assert.match(
        f.output().summary,
        /--fix-review-lite is only for lint run/u
      );

      f.lines.length = 0;
      assert.equal(
        await main(
          ["status", "show", "--note", "-", "--session", f.session],
          f.deps
        ),
        1
      );
      assert.match(f.output().summary, /--note is only for review run/u);
    } finally {
      f.cleanup();
    }
  });

  test("a bare --fix-review-lite parses as a boolean and leaves the next flag alone", async () => {
    const f = sessionFixture({ memory: true });

    try {
      const seen: unknown[] = [];

      const exit = await main(
        [
          "lint",
          "run",
          "work.plan.md",
          "--edit",
          "fields.json",
          "--fix-review-lite",
          "--session",
          f.session,
        ],
        {
          ...f.deps,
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

      assert.equal(exit, 0);
      assert.deepEqual(seen, [["work.plan.md"], "fields.json", true]);
    } finally {
      f.cleanup();
    }
  });

  test("lint run refuses --fix-review-lite without an edit payload", async () => {
    const f = sessionFixture({ memory: true });

    try {
      const before = foldLedger(f.session).lastSeq;

      assert.equal(
        await main(
          [
            "lint",
            "run",
            "work.plan.md",
            "--fix-review-lite",
            "--session",
            f.session,
          ],
          f.deps
        ),
        1
      );

      const out = narrow(f.output(), stepped);

      assert.equal(out.reason, "invalid-input");
      assert.equal(out.step, undefined);
      assert.match(
        out.summary,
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
        const { exit, out } = await review(f, args, payload);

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

const call = async (f: ReturnType<typeof sessionFixture>, args: string[]) => {
  f.lines.length = 0;

  const exit = await main([...args, "--session", f.session], f.deps);

  return { exit, output: f.output() };
};

const kinds = (f: ReturnType<typeof sessionFixture>) =>
  foldLedger(f.session).records.map((row) => row.kind);

describe("refusals before any Git write", () => {
  const TWO_TASK_PLAN = [
    "# Work",
    "",
    "## Task Map",
    "| ID | Title | Outcome | Prerequisites | Criteria |",
    "| --- | --- | --- | --- | --- |",
    "| T1 | First | First works | none | SC1 |",
    "| T2 | Second | Second works | none | SC2 |",
    "",
    "## Proposed Changes",
    "### T1 — First",
    "#### [MODIFY] src/file.ts",
    "- Purpose: updates first.",
    "### T2 — Second",
    "#### [NEW] src/other.ts",
    "- Purpose: adds second.",
    "",
    "## Success Criteria",
    "",
    "- [SC1] First works",
    "- [SC2] Second works",
    "",
    "<details>",
    "<summary>Verification fields (2)</summary>",
    "",
    "- [SC1]",
    "  - Changes: src/file.ts",
    '  - Check: `node -e "process.exit(0)"`',
    "  - Evidence: check",
    "- [SC2]",
    "  - Changes: src/other.ts",
    "  - Evidence: check",
    "",
    "</details>",
    "",
    "## Agent Details",
    "",
    "<details>",
    "<summary>Worker constraints, automated tests & design traceability</summary>",
    "",
    "### Automated Tests & Seams",
    "- `node -e \"process.stdout.write('contract')\"`",
    "",
    "</details>",
    "",
  ].join("\n");

  // A bound plan and no integration record: a check run that passes its refusals opens the integration worktree.
  const bound = async () => {
    const f = sessionFixture({ memory: true });

    f.artifact("work.spec.md", "# Spec\n");
    f.artifact("work.plan.md", TWO_TASK_PLAN);
    await appendRecords(
      f.session,
      {
        kind: "bind",
        key: "bind",
        by: "orchestrator",
        data: { spec: "work.spec.md", plan: "work.plan.md" },
      },
      f.deps
    );

    return f;
  };

  test("check run refuses invalid selectors and Check-less criteria before it opens the integration worktree", async () => {
    const f = await bound();

    try {
      for (const [args, exit, reason, summary] of [
        [
          ["--task", "T1", "--criteria", "SC1"],
          1,
          "invalid-input",
          "check run accepts --criteria or --task, not both",
        ],
        [
          ["--task", "T99"],
          1,
          "invalid-input",
          "Unknown task T99; valid: T1, T2",
        ],
        [
          ["--criteria", ""],
          1,
          "invalid-input",
          "check run --criteria requires at least one criterion ID",
        ],
        [
          ["--criteria", " , "],
          1,
          "invalid-input",
          "check run --criteria requires at least one criterion ID",
        ],
        [
          ["--criteria", "SC2"],
          1,
          "invalid-input",
          "Criteria have no Check commands: SC2",
        ],
        [
          ["--affected", "--criteria", "SC1"],
          1,
          "invalid-input",
          "check run --affected excludes --criteria and --task",
        ],
        [
          ["--affected", "--task", "T1"],
          1,
          "invalid-input",
          "check run --affected excludes --criteria and --task",
        ],
        [
          ["--affected"],
          4,
          "checks-required",
          "check run --affected needs an earlier all-criteria run; run check run first",
        ],
      ] as const) {
        const label = args.join(" ");
        // oxlint-disable-next-line eslint/no-await-in-loop -- each refusal is observed alone
        const refused = await call(f, ["check", "run", ...args]);

        assert.equal(refused.exit, exit, label);
        assert.equal(refused.output.reason, reason, label);
        assert.equal(refused.output.summary, summary, label);
      }

      // The fixture's Git throws, so every refusal came before Git; none left a record.
      assert.deepEqual(kinds(f), ["bind"]);
    } finally {
      f.cleanup();
    }
  });

  test("worktree commit --helper-cleanup refuses an unreadable bound plan before it commits", async () => {
    const f = await bound();

    try {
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
            branch: "dispatch/test/integration",
            base: "a".repeat(40),
            dest: { path: f.root, branch: "main" },
          },
        },
        f.deps
      );
      fs.rmSync(path.join(f.root, "work.plan.md"));

      const calls: string[][] = [];

      // oxlint-disable-next-line eslint/require-await -- type requires a Promise return; this mock has no awaitable work
      f.deps.run = async (argv) => {
        calls.push(argv);

        if (argv.slice(1).join(" ") === "rev-parse HEAD") {
          return { exit: 0, stdout: "a".repeat(40), stderr: "" };
        }

        if (argv[1] === "diff") {
          return { exit: 0, stdout: "tests/old.test.ts\0", stderr: "" };
        }

        if (argv[1] === "ls-files") {
          return { exit: 0, stdout: "", stderr: "" };
        }

        throw new Error(`Unexpected Git call: ${JSON.stringify(argv)}`);
      };

      const refused = await call(f, [
        "worktree",
        "commit",
        "--helper-cleanup",
        "--reason",
        "drop",
      ]);

      assert.equal(refused.exit, 1);
      assert.equal(refused.output.reason, "invalid-input");
      assert.match(
        refused.output.summary,
        /^--helper-cleanup needs a readable bound plan: /u
      );
      assert.ok(
        calls.every((argv) => argv[1] !== "add" && argv[1] !== "commit"),
        JSON.stringify(calls)
      );
      assert.deepEqual(kinds(f), ["bind", "integrate"]);
    } finally {
      f.cleanup();
    }
  });

  test("worktree create --brief needs --host and misplaced writer flags are refused without a record", async () => {
    const f = sessionFixture({ memory: true });

    try {
      const noHost = await call(f, ["worktree", "create", "T1", "--brief"]);

      assert.equal(noHost.exit, 1);
      assert.equal(noHost.output.reason, "invalid-input");
      assert.equal(noHost.output.summary, "--brief needs --host <platform>");

      const hostOnly = await call(f, [
        "worktree",
        "create",
        "T1",
        "--host",
        "codex",
      ]);

      assert.equal(hostOnly.exit, 1);
      assert.equal(hostOnly.output.reason, "usage");
      assert.match(hostOnly.output.summary, /worktree create --brief/u);

      for (const [args, message] of [
        [["check", "run", "--brief"], /^--brief is only for /u],
        [
          ["worktree", "create", "T1", "--no-check"],
          /^--no-check is only for /u,
        ],
        [["worktree", "land", "T1", "--brief"], /^--brief is only for /u],
        [
          ["worktree", "abandon", "T1", "--reason", "x", "--no-check"],
          /^--no-check is only for /u,
        ],
      ] as const) {
        const label = args.join(" ");
        // oxlint-disable-next-line eslint/no-await-in-loop -- each refusal is observed alone
        const refused = await call(f, [...args]);

        assert.equal(refused.exit, 1, label);
        assert.equal(refused.output.reason, "invalid-input", label);
        assert.match(refused.output.summary, message, label);
      }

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
  (value: unknown): NonNullable<CliDeps["handler"]> =>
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

const framed = async (
  f: ReturnType<typeof sessionFixture>,
  args: string[],
  handler: NonNullable<CliDeps["handler"]>,
  deps: Partial<CliDeps> = {}
) => {
  f.lines.length = 0;

  const exit = await main([...args, "--session", f.session], {
    ...f.deps,
    ...deps,
    handler,
  });

  return { exit, out: f.output() };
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
        const { exit, out } = await framed(f, args, respond(value));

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
        const { out } = await framed(f, args, respond(value));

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
        const { out } = await framed(f, [...args], handler);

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

      await framed(f, ["status", "show"], respond(value));

      const line: unknown = JSON.parse(defined(f.lines[0]));

      const printed = narrow(line, jsonObject);

      assert.deepEqual(
        [printed["briefPath"], printed["findingsCount"], printed["warning"]],
        ["briefs/T1.md", 3, "owed lite review"]
      );

      for (const key of ["hash", "rulingsFile", "extra"]) {
        assert.ok(!Object.hasOwn(narrow(line, jsonObject), key), key);
      }

      assert.deepEqual(readJson(defined(f.output().path), jsonObject), value);
    } finally {
      f.cleanup();
    }
  });

  test("with diagnostics on, the resume reference joins the value whatever the summary size", async () => {
    const f = sessionFixture({ memory: true });

    try {
      const skill = path.join(f.root, "skill");
      fs.mkdirSync(skill, { recursive: true });
      fs.writeFileSync(
        path.join(skill, "config.jsonc"),
        JSON.stringify({ diagnostics: true })
      );

      const small = await framed(f, resume, respond(valueOfBytes(100)), {
        skillRoot: skill,
      });

      const { resumeRef } = narrow(
        JSON.parse(small.out.summary),
        withFields({ resumeRef: text })
      );

      assert.deepEqual(readJson(defined(small.out.path), jsonObject), {
        ...valueOfBytes(100),
        resumeRef,
      });

      const large = await framed(
        f,
        resume,
        respond(valueOfBytes(STRUCTURED_SUMMARY_MAX_BYTES)),
        {
          skillRoot: skill,
        }
      );

      const stored = readJson(
        defined(large.out.path),
        withFields({ resumeRef: text })
      );

      assert.equal(
        large.out.summary,
        `{"truncated":true,"bytes":${Buffer.byteLength(JSON.stringify(stored))}}`
      );
      assert.ok(stored.resumeRef !== "");
    } finally {
      f.cleanup();
    }
  });
});
