import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, test } from "node:test";

import {
  writeDb,
  writeManifestBody,
} from "../../../skills/dispatch/scripts/lib/session-db.ts";
import { statePath } from "../../../skills/dispatch/scripts/lib/session-paths.ts";
import { readManifest } from "../../../skills/dispatch/scripts/lib/session.ts";
import { ToolError } from "../../../skills/dispatch/scripts/lib/tool-error.ts";
import { USAGE } from "../../../skills/dispatch/scripts/toolkit/domain/tool-actions.ts";
import {
  formatFixCommit,
  parseFixCommit,
} from "../../../skills/dispatch/scripts/toolkit/fix-commit.ts";
import type {
  Handler,
  HandlerContext,
} from "../../../skills/dispatch/scripts/toolkit/handler.ts";
import { foldLedger } from "../../../skills/dispatch/scripts/toolkit/ledger.ts";
import {
  stepPrefix,
  steppedSummary,
  SUMMARY_MAX_BYTES,
  summaryWithItems,
  VALUE_MAX_BYTES,
} from "../../../skills/dispatch/scripts/toolkit/output.ts";
import { rowsOf } from "../../../skills/dispatch/scripts/toolkit/records.ts";
import { expectEntry } from "../../helpers/entry-call.ts";
import {
  defined,
  flag,
  jsonObject,
  listOf,
  narrow,
  numeric,
  readJson,
  text,
  withFields,
} from "../../helpers/guards.ts";
import {
  recordOpened,
  recordBound,
  integrationDir,
} from "../../helpers/ledger-setup.ts";
import {
  CONTEXT_MAP,
  planSource,
  MISSION_SPEC,
} from "../../helpers/review-fixture.ts";
import {
  callBare,
  callTool,
  expectCall,
  resultFiles,
} from "../../helpers/session-call.ts";
import type { CallPorts, CallScope } from "../../helpers/session-call.ts";
import { sessionFixture } from "../../helpers/session-world.ts";
import { copySkill, minimalConfig } from "../../helpers/skill-copy.ts";
import { listCaptures, patchManifest } from "./helpers/session.ts";

const valueOfBytes = (size: number) => ({
  pad: "x".repeat(size - Buffer.byteLength(JSON.stringify({ pad: "" }))),
});

/** A file where the folder of the result files belongs makes every write of one fail. */
const blockResults = (session: string) => {
  const folder = statePath(session, "results");
  fs.mkdirSync(path.dirname(folder), { recursive: true });
  fs.writeFileSync(folder, "");
};

const note = (key: string) => ({
  kind: "note",
  key,
  by: "orchestrator",
  data: { text: key },
});

const doctorRun = ["doctor", "run"];
const statusShow = ["status", "show"];

describe("toolkit CLI contract", () => {
  test("commit retries distinguish corrupt correction metadata from completed retries", async () => {
    const f = sessionFixture({ memory: true });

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
    f.deps.run = async (argv) => {
      const args = argv.slice(1);

      if (args.join(" ") === "rev-parse HEAD") {
        return { exit: 0, stdout: head, stderr: "" };
      }

      if (["diff", "ls-files", "status"].includes(args[0] ?? "")) {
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

      const { output } = await expectCall(f, 1, [
        "worktree",
        "commit",
        "--reason",
        reason,
      ]);

      assert.equal(output.reason, "invalid-review-fix");
      assert.equal(rowsOf(foldLedger(f.session), "integrate", "fix").length, 0);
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
  });

  test("an option is refused outside its actions", async () => {
    const f = sessionFixture({ memory: true });

    for (const [argv, option, scope] of [
      [["status", "show", "--model", "m"], "--model", "delegate run"],
      [["worktree", "land", "T1", "--brief"], "--brief", "worktree create"],
    ] as const) {
      const { exit, output } = await callTool(f, argv);
      const { reason, summary } = output;

      const label = argv.join(" ");

      assert.equal(exit, 1, label);
      assert.equal(reason, "usage", label);
      assert.ok(
        summary.startsWith(`${option} is only for `) && summary.includes(scope),
        `${label}: ${summary}`
      );
    }

    assert.deepEqual(foldLedger(f.session).records, []);
  });

  test("--review-fix names --review-fix-json for an unreadable file", async () => {
    const f = sessionFixture({ memory: true });

    const { output } = await expectCall(f, 1, [
      "worktree",
      "commit",
      "--reason",
      "fix",
      "--review-fix",
      path.join(f.root, "missing-review-fix.json"),
    ]);

    assert.equal(output.reason, "invalid-input");
    assert.match(output.summary, /--review-fix-json/u);
  });

  test("review-fix commit splits correction metadata into trailer lines of at most 100 characters", async () => {
    const f = sessionFixture({ memory: true });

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
  });
  test("a usage refusal has no result path and names the synopsis of a known action", async () => {
    const f = sessionFixture({ memory: true });
    const query = ["ledger", "query", "--session", f.session];

    for (const [args, action, detail] of [
      [["unknown", "run"], undefined, "Unknown action unknown run; tools:"],
      [
        ["worktree", "submit"],
        undefined,
        "Unknown action worktree submit; worktree actions:",
      ],
      [
        ["ledger", "apend", "--session", f.session],
        undefined,
        "did you mean ledger append?",
      ],
      [[], undefined, "Missing action; tools:"],
      [["lint", "run"], "lint run", "--session is required"],
      [
        ["lint", "run", "--session", f.root],
        "lint run",
        "<artifact> is required",
      ],
      [[...query, "--bogus"], "ledger query", "Unknown option --bogus"],
      [[...query, "--since"], "ledger query", "--since requires a value"],
    ] as const) {
      const { exit, output } = await callBare(f.deps, args);
      const { path: result, reason, summary } = output;
      const label = `${args.join(" ")}: ${summary}`;

      assert.deepEqual([exit, reason, result], [1, "usage", null], label);
      assert.ok(summary.includes(detail), label);

      if (action === undefined) {
        assert.doesNotMatch(summary, /Usage:/u);
      } else {
        assert.ok(summary.endsWith(`\nUsage: ${USAGE[action]}`), label);
      }
    }
  });

  test("one refusal names every argument fault with one usage line and writes nothing", async () => {
    const f = sessionFixture({ memory: true });
    const before = fs.readdirSync(f.session, { recursive: true });

    const { output } = await callBare(f.deps, [
      "ledger",
      "query",
      "--knd",
      "bind",
      "--brief",
    ]);

    assert.deepEqual(
      [output.reason, output.summary],
      [
        "usage",
        `Unknown option --knd, did you mean --kind; --brief is only for worktree create; --session is required\nUsage: ${USAGE["ledger query"]}`,
      ]
    );
    assert.deepEqual(fs.readdirSync(f.session, { recursive: true }), before);
    assert.deepEqual(foldLedger(f.session).records, []);
  });

  test("an option keeps a value that starts with one dash, the = form and its last value", async () => {
    const f = sessionFixture({ memory: true });

    const { output } = await expectCall(f, 1, [
      "ledger",
      "query",
      "--since",
      "-5",
    ]);

    // The handler, not the reader, refuses the number.
    assert.equal(output.reason, "invalid-input");

    for (const args of [
      ["--since=0"],
      ["--kind", "bogus", "--kind", "bind", "--host", "codex"],
    ]) {
      await expectCall(f, 0, ["ledger", "query", ...args]);
    }
  });

  test("a session with a corrupt manifest refuses without a result path", async () => {
    const f = sessionFixture({ memory: true });

    writeDb(f.session, (tx) => {
      writeManifestBody(tx, {});
    });

    const { output } = await expectCall(f, 1, ["lint", "run", "spec.md"]);

    assert.equal(output.path, null);
  });
  test("a refusal keeps its reason and an unexpected error is a fault, each with its message in the line", async () => {
    const f = sessionFixture({ memory: true });

    for (const [error, reason, exit] of [
      [new ToolError("lint-errors", "input field rejected"), "lint-errors", 4],
      [new Error("input field broke"), "fault", 2],
    ] as const) {
      const { output } = await expectCall(f, exit, ["status", "show"], {
        handler: () => {
          throw error;
        },
      });

      assert.deepEqual(
        [output.reason, output.summary, output.path],
        [reason, error.message, null]
      );
    }
  });
  test("output write failure reports fault without a path", async () => {
    const f = sessionFixture({ memory: true });
    blockResults(f.session);

    const { output } = await expectCall(f, 2, ["lint", "run", "spec.md"], {
      handler: async () => ({
        ok: true,
        summary: "done",
        value: valueOfBytes(VALUE_MAX_BYTES + 1),
        exit: 0,
      }),
    });

    assert.equal(output.reason, "fault");
    assert.equal(output.path, null);
  });
  test("--native-failed refuses a pair without a lane or a reason", async () => {
    const f = sessionFixture({ memory: true });

    for (const pair of ["no-equals", "=reason", "a#1="]) {
      const { output } = await expectCall(f, 1, [
        "review",
        "run",
        "worktree",
        "--host",
        "codex",
        "--native-failed",
        pair,
      ]);

      assert.equal(output.reason, "invalid-input", pair);
      assert.match(output.summary, /--native-failed must be/u, pair);
    }
  });
});

test("lint run summary lists first defects with remaining count", async () => {
  const f = sessionFixture({ memory: true });

  f.artifact("work.plan.context.md", "# Context map: work\n");

  const file = f.artifact(
    "work.plan.md",
    // Enough broken criteria to push the result past the printed limit, so the summary prints.
    `# Work\n## Task Map\n| ID | Title | Outcome | Prerequisites | Criteria |\n| --- | --- | --- | --- | --- |\n## Success Criteria\n${"- [SC1] repeated\n".repeat(30)}`
  );

  const { output } = await expectCall(f, 4, ["lint", "run", file]);
  assert.equal(output.reason, "lint-errors");
  assert.match(
    output.summary,
    /^plan: \d+ errors, \d+ warnings; sha256:[0-9a-f]{64}; first 5: L- proposed-changes: .*; L4 task-map: .*; \+\d+ more in result$/u
  );
});

test("lint run on a bound plan checks the governing spec's requirements", async () => {
  const f = sessionFixture({ memory: true });

  f.artifact(
    "mission.spec.md",
    `${MISSION_SPEC}### REQ-2 — Survives\n- Acceptance: work survives restarts.\n`
  );

  const plan = f.artifact("work.plan.md", planSource());
  f.artifact("work.plan.context.md", CONTEXT_MAP);

  const unbound = await callTool(f, ["lint", "run", plan]);

  assert.equal(unbound.exit, 0, "an unbound plan has no governing spec");

  await recordBound(f, { spec: "mission.spec.md", plan: "work.plan.md" });

  const { output, value } = await expectCall(f, 4, ["lint", "run", plan]);

  assert.equal(output.reason, "lint-errors");
  assert.match(
    JSON.stringify(value),
    /"code":"unsatisfied-requirement"[^}]*Requirement REQ-2 is not cited by a criterion/u
  );
});

test("a malformed or invalid config refuses every action but doctor run, and nothing is written", async () => {
  const f = sessionFixture({ memory: true });

  const skillRoot = path.join(f.root, "skill");
  fs.mkdirSync(skillRoot);

  for (const [body, fragment] of [
    ["{", "in JSON"],
    ['{"unknown-key": true}', "Unrecognized"],
  ] as const) {
    fs.writeFileSync(path.join(skillRoot, "config.jsonc"), body);

    const { output: refused } = await expectCall(
      f,
      2,
      ["ledger", "append", "--json", JSON.stringify(note("refused"))],
      { skillRoot }
    );

    assert.equal(refused.reason, "config-invalid");
    assert.ok(refused.summary.includes(fragment), refused.summary);
    assert.deepEqual(foldLedger(f.session).records, []);

    const { value } = await expectCall(
      f,
      0,
      ["doctor", "run", "--host", "codex"],
      { skillRoot }
    );

    assert.equal(narrow(value, withFields({ ok: flag })).ok, false);
  }
});

const HOST_VARIABLES = {
  claude: "CLAUDE_CODE_SESSION_ID",
  codex: "CODEX_THREAD_ID",
  agy: "ANTIGRAVITY_CONVERSATION_ID",
  copilot: "COPILOT_CLI_SESSION_ID",
};

const hostEnv = (...platforms: (keyof typeof HOST_VARIABLES)[]) =>
  Object.fromEntries(platforms.map((id) => [HOST_VARIABLES[id], "s1"]));

/** `ranOn` stays undefined when no handler ran. */
const runUnder = async (
  f: ReturnType<typeof sessionFixture>,
  env: ReturnType<typeof hostEnv>,
  args: readonly string[]
) => {
  let ranOn: string | null | undefined;

  const { exit, output } = await callBare(
    {
      ...f.deps,
      env,
      handler: async (context: HandlerContext) => {
        ranOn = context.host;

        return { ok: true as const, summary: "done", value: {} };
      },
    },
    [...args, "--session", f.session]
  );

  return { exit, output, ranOn };
};

test("each action that starts agents needs a recorded host and the others run without one", async () => {
  const f = sessionFixture({ memory: true });

  for (const [args, needed] of [
    [["delegate", "run", "--text", "why"], true],
    [["review", "run", "integration"], true],
    [["brief", "render", "T1"], true],
    [["brief", "explorer"], true],
    [["brief", "fix-review-lite"], true],
    [["brief", "verifier"], true],
    [doctorRun, true],
    [["worktree", "create", "T1", "--brief"], true],
    [["worktree", "create", "T1"], false],
    [["lint", "run", "work.plan.md", "--fix-review-lite"], true],
    [["lint", "run", "work.plan.md"], false],
    [statusShow, false],
  ] as const) {
    const { ranOn } = await runUnder(f, {}, args);

    assert.equal(ranOn, needed ? undefined : null, args.join(" "));
  }
});

test("tool actions run on the recorded host and refuse another platform without any write", async () => {
  const rows: {
    recorded?: string;
    given?: string;
    env: ReturnType<typeof hostEnv>;
    dependent: boolean;
    independent: boolean;
    names?: string[];
  }[] = [
    { recorded: "copilot", env: {}, dependent: true, independent: true },
    {
      recorded: "copilot",
      env: hostEnv("claude", "copilot"),
      dependent: true,
      independent: true,
    },
    {
      recorded: "codex",
      env: hostEnv("claude"),
      dependent: false,
      independent: true,
      names: [
        "is codex, not claude;",
        "--host claude, or pass --host codex if",
      ],
    },
    {
      recorded: "codex",
      env: hostEnv("claude", "agy"),
      dependent: false,
      independent: true,
      names: ["not claude or agy;", "--host claude or --host agy,"],
    },
    {
      recorded: "copilot",
      given: "github-copilot",
      env: hostEnv("claude"),
      dependent: true,
      independent: true,
    },
    {
      recorded: "codex",
      given: "claude",
      env: hostEnv("codex"),
      dependent: false,
      independent: false,
      names: ["is codex, not claude;", "--host claude"],
    },
    {
      env: {},
      dependent: false,
      independent: true,
      names: ["is not recorded;", "--host <platform>"],
    },
    {
      env: hostEnv("claude"),
      dependent: false,
      independent: true,
      names: ["is not recorded, not claude;", "--host claude"],
    },
    {
      given: "claude",
      env: hostEnv("claude"),
      dependent: false,
      independent: false,
      names: ["is not recorded, not claude;", "--host claude"],
    },
  ];

  for (const { recorded, given, env, names = [], ...runs } of rows) {
    const f = sessionFixture({ memory: true });

    if (recorded !== undefined) {
      patchManifest(f.session, { host: recorded });
    }

    for (const [action, allowed] of [
      [doctorRun, runs.dependent],
      [statusShow, runs.independent],
    ] as const) {
      const args = [
        ...action,
        ...(given === undefined ? [] : ["--host", given]),
      ];

      const label = `${recorded ?? "none"} ${JSON.stringify(env)} ${args.join(" ")}`;
      const manifest = readManifest(f.session);
      const { exit, output, ranOn } = await runUnder(f, env, args);

      assert.deepEqual(readManifest(f.session), manifest, label);
      assert.deepEqual(foldLedger(f.session).records, [], label);

      if (allowed) {
        assert.equal(exit, 0, `${label}: ${output.summary}`);
        assert.equal(ranOn, recorded ?? null, label);
        continue;
      }

      assert.equal(exit, 1, label);
      assert.equal(ranOn, undefined, label);
      assert.equal(output.reason, "invalid-input", label);
      assert.equal(output.help, "session reactivate", label);

      for (const part of [
        ...names,
        `session reactivate --session-dir "${f.session}"`,
      ]) {
        assert.ok(output.summary.includes(part), `${label}: ${output.summary}`);
      }
    }
  }
});

test("an unknown platform in --host refuses as usage without a manifest change", async () => {
  const f = sessionFixture({ memory: true });

  const before = readManifest(f.session);

  const { output } = await expectCall(f, 1, [
    "doctor",
    "run",
    "--host",
    "unknown-x",
  ]);

  assert.equal(output.reason, "usage");
  assert.deepEqual(readManifest(f.session), before);
});

test("after session reactivate on another platform the session keeps its ledger and runs without --host", async () => {
  const f = sessionFixture({ memory: true });
  fs.mkdirSync(path.join(f.root, ".git"));
  patchManifest(f.session, { host: "codex" });
  await recordOpened(f, "b".repeat(40));
  const { records } = foldLedger(f.session);
  const env = hostEnv("claude");
  const stale = await runUnder(f, env, doctorRun);
  assert.equal(stale.exit, 1);

  await expectEntry(
    {
      ...f.deps,
      cwd: () => f.root,
      skillRoot: copySkill(path.join(f.root, "skill")),
    },
    0,
    ["session", "reactivate", "--session-dir", f.session, "--host", "claude"]
  );

  const moved = await runUnder(f, env, doctorRun);
  assert.equal(moved.ranOn, "claude");
  assert.deepEqual(foldLedger(f.session).records, records);
});

test("cli ledger append names the derived outcome of a verification record that omits it", async () => {
  const f = sessionFixture({ memory: true });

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

  const { output, value } = await expectCall(f, 0, ["ledger", "append", file]);
  assert.equal(output.ok, true);
  assert.equal(narrow(value, withFields({ outcome: text })).outcome, "partial");
  assert.deepEqual(
    rowsOf(foldLedger(f.session), "integrate", "verification").map(
      (row) => row.data.outcome
    ),
    ["partial"]
  );
});

test("cli ledger append summarises a refusal that names every row gap", async () => {
  const f = sessionFixture({ memory: true });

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
    output: { reason, summary, help },
  } = await expectCall(f, 1, ["ledger", "append", file]);

  assert.equal(reason, "verification-claims");
  assert.equal(help, "verification claims recovery");
  assert.match(summary, /id C1 field source/u);
  assert.match(summary, /id C2 field reason/u);
});

test("cli ledger append routes unnamed valid and malformed claims to verification claims recovery, not other refusals", async () => {
  const f = sessionFixture({ memory: true });

  fs.mkdirSync(path.join(f.session, "verification", "1"), {
    recursive: true,
  });
  fs.writeFileSync(
    path.join(f.session, "verification", "1", "report.txt"),
    "# Report"
  );
  fs.writeFileSync(
    path.join(f.session, "verification", "1", "claims.json"),
    JSON.stringify({
      rows: [
        {
          id: "C1",
          req: "REQ-1",
          claim: "a",
          grade: "inspected",
          source: ["src/a.ts:1"],
        },
      ],
    })
  );

  // Omitting valid claims.json refuses with verification-claims and scoped help.
  const omitted = await expectCall(f, 1, [
    "ledger",
    "append",
    "--json",
    JSON.stringify({
      kind: "integrate",
      by: "orchestrator",
      data: {
        phase: "verification",
        cycle: 1,
        head: "a".repeat(40),
        reason: "done",
        open: [],
        report: "verification/1/report.txt",
        claims: [],
      },
    }),
  ]);

  assert.equal(omitted.output.reason, "verification-claims");
  assert.equal(omitted.output.help, "verification claims recovery");
  assert.match(omitted.output.summary, /verification\/1\/claims\.json/u);

  // Malformed JSON refuses with verification-claims and scoped help.
  fs.writeFileSync(
    path.join(f.session, "verification", "1", "claims-bad.json"),
    "{not json"
  );

  const malformed = await expectCall(f, 1, [
    "ledger",
    "append",
    "--json",
    JSON.stringify({
      kind: "integrate",
      by: "orchestrator",
      data: {
        phase: "verification",
        cycle: 1,
        head: "a".repeat(40),
        reason: "done",
        open: [],
        report: "verification/1/report.txt",
        claims: ["verification/1/claims-bad.json"],
      },
    }),
  ]);

  assert.equal(malformed.output.reason, "verification-claims");
  assert.equal(malformed.output.help, "verification claims recovery");

  // Non-verification refusals and outcome refusals never route to claims recovery.
  const badNote = await expectCall(f, 1, [
    "ledger",
    "append",
    "--json",
    JSON.stringify({ kind: "note", by: "orchestrator", key: "k", data: {} }),
  ]);

  assert.equal(badNote.output.reason, "invalid-record");
  assert.notEqual(badNote.output.help, "verification claims recovery");

  const badOutcome = await expectCall(f, 1, [
    "ledger",
    "append",
    "--json",
    JSON.stringify({
      kind: "integrate",
      by: "orchestrator",
      data: {
        phase: "verification",
        cycle: 1,
        head: "a".repeat(40),
        reason: "done",
        open: [],
        outcome: "proved",
        report: "verification/1/report.txt",
        claims: ["verification/1/claims.json"],
      },
    }),
  ]);

  assert.equal(badOutcome.output.reason, "invalid-record");
  assert.notEqual(badOutcome.output.help, "verification claims recovery");
});

test("ledger append gives each seq and what it deduplicated", async () => {
  const f = sessionFixture({ memory: true });

  const appended = async (records: unknown) => {
    const { value } = await expectCall(f, 0, [
      "ledger",
      "append",
      "--json",
      JSON.stringify(records),
    ]);

    return value;
  };

  for (const [records, expected] of [
    [
      [note("a"), note("b")],
      [
        [1, false],
        [2, false],
      ],
    ],
    [
      [note("a"), note("b")],
      [
        [1, true],
        [2, true],
      ],
    ],
    [
      [note("a"), note("c")],
      [
        [1, true],
        [3, false],
      ],
    ],
  ] as const) {
    const { results } = narrow(
      await appended(records),
      withFields({
        results: listOf(withFields({ seq: numeric, deduped: flag })),
      })
    );

    assert.deepEqual(
      results.map(({ seq, deduped }) => [seq, deduped]),
      expected
    );
  }

  for (const deduped of [false, true]) {
    const single = narrow(
      await appended(note("d")),
      withFields({ seq: numeric, deduped: flag })
    );

    assert.deepEqual([single.seq, single.deduped], [4, deduped]);
  }

  assert.deepEqual(
    foldLedger(f.session).records.map((row) => row.key),
    ["a", "b", "c", "d"]
  );
});

test("ledger append gives the warnings of a verification record in its value", async () => {
  const f = sessionFixture({ memory: true });

  for (const [name, body] of [
    ["report.txt", "# Report"],
    ["claims.json", "{}"],
    ["corrections.json", JSON.stringify({ retire: ["C9"] })],
  ] as const) {
    f.artifact(
      path.join(path.relative(f.root, f.session), "verification", name),
      body
    );
  }

  const { value } = await expectCall(f, 0, [
    "ledger",
    "append",
    "--json",
    JSON.stringify({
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
    }),
  ]);

  assert.deepEqual(narrow(value, jsonObject)["warnings"], [
    "retire id C9 matches no row",
    "cycle 1 holds no claim row of its own",
  ]);
});

// SECTION: refusal pointer

const answers =
  (result: Awaited<ReturnType<Handler>>): Handler =>
  async () =>
    result;

const boom = () => {
  throw new Error("boom");
};

test("a refusal names the section to read, and an answer or a pending native run names none", async () => {
  const f = sessionFixture({ memory: true });
  blockResults(f.session);

  const pending = answers({
    ok: false,
    value: {},
    summary: "pending",
    reason: "native-pending",
  });

  const cases: [string, number, string[], CallPorts, string | undefined][] = [
    ["unknown action", 1, ["worktree", "submit", "T1"], {}, "worktree"],
    ["no action", 1, ["--session", f.session], {}, "call table"],
    ["unknown flag", 1, [...statusShow, "--bogus"], {}, "status show"],
    ["handler fault", 2, statusShow, { handler: boom }, "status show"],
    [
      "write fault",
      2,
      statusShow,
      {
        handler: answers({
          ok: true,
          value: valueOfBytes(VALUE_MAX_BYTES + 1),
        }),
      },
      "status show",
    ],
    ["pending", 4, statusShow, { handler: pending }, undefined],
    [
      "success",
      0,
      statusShow,
      { handler: answers({ ok: true, value: {}, summary: "fine" }) },
      undefined,
    ],
  ];

  for (const [label, exit, args, ports, help] of cases) {
    const { output } = await expectCall(f, exit, args, ports);

    assert.equal(output.help, help, label);
  }

  const { output } = await expectCall(f, 1, ["worktree", "submit", "T1"]);

  assert.match(output.summary, /; worktree actions: .*\bland\b/u);
});

test("worktree deliver refuses a missing, blank or unreadable commit message before any record", async () => {
  const f = sessionFixture({ memory: true });

  const records = foldLedger(f.session).records.length;

  for (const args of [
    ["worktree", "deliver"],
    ["worktree", "deliver", "--commit", f.artifact("message.txt", " \n")],
    ["worktree", "deliver", "--commit", path.join(f.session, "absent.txt")],
  ]) {
    const { output } = await expectCall(f, 1, args);

    assert.equal(output.reason, "invalid-input", JSON.stringify(args));
  }

  assert.equal(foldLedger(f.session).records.length, records);

  let file = 0;

  for (const command of [
    ["worktree", "deliver"],
    ["worktree", "squash"],
  ]) {
    for (const lineEnd of ["\n", "\r\n"]) {
      const message = `Title${lineEnd}Body`;

      for (const source of [
        ["--message", message],
        ["--commit", f.artifact(`message-${(file += 1)}.txt`, message)],
      ]) {
        const { output } = await expectCall(f, 1, [...command, ...source]);

        assert.equal(output.reason, "invalid-input", JSON.stringify(source));
        assert.match(
          output.summary,
          /blank line between the title and the body/u
        );
      }
    }
  }

  assert.equal(foldLedger(f.session).records.length, records);

  for (const message of [
    "Title",
    "Title\n\nBody",
    "Title\r\n\r\nBody",
    "\n\nTitle\n\nBody",
    "Title\n   \nBody",
  ]) {
    const { output } = await callTool(f, [
      "worktree",
      "squash",
      "--message",
      message,
    ]);

    assert.notEqual(output.reason, "invalid-input", JSON.stringify(message));
  }
});

const boundSession = async () => {
  const f = sessionFixture({ memory: true });

  f.artifact("mission.spec.md", "# Mission\n");
  f.artifact("work.plan.md", planSource());
  await recordBound(f, { spec: "mission.spec.md", plan: "work.plan.md" });

  return f;
};

const handled = async (
  f: CallScope,
  args: string[],
  handler: Handler,
  ports: CallPorts = {}
) => await callTool(f, args, { ...ports, handler });

const land = async (f: CallScope, args: string[]) =>
  await callTool(f, ["worktree", "land", ...args]);

describe("stepped outcomes", () => {
  test("a step leads the summary, and the help names the section of that step or of its recovery", async () => {
    const f = sessionFixture({ memory: true });

    for (const [step, reason, expectedExit, help] of [
      ["submit", "no-changes", 4, "worktree land"],
      ["check", "mutated", 4, "check run"],
      ["review", "escalation-open", 4, "review run recovery"],
    ] as const) {
      const { exit, output } = await handled(
        f,
        ["worktree", "land", "T1"],
        answers({
          ok: false,
          summary: `${reason}; 2 paths`,
          value: valueOfBytes(VALUE_MAX_BYTES + 1),
          reason,
          step,
        })
      );

      assert.deepEqual(
        [exit, output.summary, output.step, output.reason, output.help],
        [expectedExit, `${step}: ${reason}; 2 paths`, step, reason, help]
      );
    }

    const { output } = await handled(
      f,
      ["worktree", "deliver"],
      answers({
        ok: false,
        summary: "",
        value: {},
        reason: "verification-required",
      })
    );

    assert.equal(output.help, "verification re-check");
  });

  test("a stepped summary that lists items keeps its overflow tail under the cap", async () => {
    const f = sessionFixture({ memory: true });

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
      Buffer.byteLength(`${stepPrefix(step)}${summaryWithItems(head, paths)}`) >
        SUMMARY_MAX_BYTES
    );

    const { output: out } = await handled(
      f,
      ["worktree", "land", "T1"],
      async () => ({
        ok: false,
        reason: "conflict",
        step,
        value: { task: "T1", paths },
        summary: steppedSummary(step, head, paths),
      })
    );

    assert.ok(Buffer.byteLength(out.summary) <= SUMMARY_MAX_BYTES);
    assert.match(
      out.summary,
      /^integrate: conflict; 30 paths\.+; first [1-4]: /u
    );
    assert.match(out.summary, /; \+\d+ more in result$/u);
  });

  test("a stepped refusal puts its reason before its message and names a bare reason once", async () => {
    const f = sessionFixture({ memory: true });

    for (const [error, summary] of [
      [
        new ToolError("no-open-launch", "no-open-launch", "submit"),
        "submit: no-open-launch",
      ],
      [
        new ToolError("integration-pending", "T2", "integrate"),
        "integrate: integration-pending: T2",
      ],
      [new ToolError("no-open-launch", "no-open-launch"), "no-open-launch"],
    ] as const) {
      const { output } = await handled(f, ["worktree", "land", "T1"], () => {
        throw error;
      });

      assert.equal(output.summary, summary);
      assert.equal(output.step, error.step);
    }
  });

  test("worktree land names the submit step of a submit refusal and no step for an unknown task", async () => {
    const f = await boundSession();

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
  });

  test("worktree land refuses --no-check with --no-reuse before any step", async () => {
    const f = await boundSession();

    const records = foldLedger(f.session).records.length;
    const both = await land(f, ["T1", "--no-check", "--no-reuse"]);

    assert.equal(both.exit, 1);
    assert.equal(both.output.reason, "invalid-input");
    assert.equal(both.output.step, undefined);
    assert.equal(foldLedger(f.session).records.length, records);
  });

  test("a refusal with a record skeleton ends its summary with the whole skeleton and stores it beside its reason", async () => {
    const f = sessionFixture({ memory: true });

    // Skeleton keys named like the envelope keys must not overwrite them.
    const skeleton = {
      kind: "note",
      reason: "skeleton-reason",
      message: "skeleton-message",
    };

    const tail = `; skeleton ${JSON.stringify(skeleton)}`;

    for (const [message, end] of [
      ["note seq 3 appended", tail],
      ["resolved src/file.ts, ".repeat(120), `…${tail}`],
    ] as const) {
      const { exit, output } = await handled(
        f,
        ["worktree", "land", "T1"],
        () => {
          throw new ToolError(
            "sync-review-required",
            message,
            "review",
            skeleton
          );
        }
      );

      assert.equal(exit, 4);
      assert.ok(
        output.summary.startsWith(
          `review: sync-review-required: ${message.slice(0, 19)}`
        ),
        output.summary
      );
      assert.ok(output.summary.endsWith(end), output.summary);

      // Only a clipped message needs the value, which the file then holds.
      if (end === tail) {
        assert.equal(output.path, null);
      } else {
        assert.deepEqual(readJson(defined(output.path), jsonObject), {
          reason: "sync-review-required",
          message,
          skeleton,
        });
      }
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

  test("lint run refuses --fix-review-lite without an edit payload", async () => {
    const f = sessionFixture({ memory: true });
    patchManifest(f.session, { host: "codex" });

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
  });

  test("review run refuses a --note payload that does not match this review before any append", async () => {
    const f = sessionFixture({ memory: true });

    const before = foldLedger(f.session).lastSeq;

    const cases: [string, string[], string][] = [
      ["invalid JSON", ["work.plan.md", "--kind", "plan"], "not json"],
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
      ["a code review target", ["integration"], noteRecord(noteKey)],
    ];

    for (const [label, args, payload] of cases) {
      const { exit, output: out } = await reviewWithNote(f, args, payload);

      assert.equal(exit, 1, label);
      assert.equal(out.reason, "invalid-input", label);
      assert.equal(out.step, "note", label);
      assert.equal(out.help, "ledger append", label);
      assert.ok(out.summary.startsWith("note: "), label);
      assert.equal(foldLedger(f.session).lastSeq, before, label);
    }
  });
});

// A value whose compact JSON is exactly `size` bytes.
const respond =
  (value: unknown): Handler =>
  async () => ({
    ok: true,
    summary: JSON.stringify(value),
    value,
    // A recovery selection lets an enabled capture offer a resume reference.
    recoverySelection: {
      review: "code-integration",
      targetHash: "a".repeat(64),
      round: 1,
      generation: 1,
    },
  });

/** A skill root of its own, because a maintainer's local config decides `diagnostics` for the shipped one. */
const skillWithDiagnostics = (
  f: ReturnType<typeof sessionFixture>,
  diagnostics: boolean
) => {
  const skill = path.join(f.root, "skill");
  fs.mkdirSync(skill, { recursive: true });
  fs.writeFileSync(
    path.join(skill, "config.jsonc"),
    JSON.stringify(minimalConfig({ diagnostics }))
  );

  return skill;
};

describe("reply framing", () => {
  const resume = ["status", "show", "--resume"];

  test("a result of exactly the limit is printed and one byte more is written and named with its summary", async () => {
    const f = sessionFixture({ memory: true });
    const results = resultFiles(f.session);
    const fits = valueOfBytes(VALUE_MAX_BYTES);

    const inline = await handled(f, ["status", "show"], respond(fits));

    assert.deepEqual(inline.value, fits);
    assert.deepEqual([inline.output.summary, inline.output.path], ["", null]);
    assert.deepEqual(resultFiles(f.session), results);

    const over = valueOfBytes(VALUE_MAX_BYTES + 1);

    const filed = await handled(f, ["status", "show"], respond(over));

    assert.notEqual(filed.output.summary, "");
    assert.deepEqual(readJson(defined(filed.output.path), jsonObject), over);
    assert.equal(resultFiles(f.session).length, results.length + 1);
  });

  test("string and number key fields print beside the path of a large result; other values stay in the file", async () => {
    const f = sessionFixture({ memory: true });

    const value = {
      briefPath: "briefs/T1.md",
      findingsCount: 3,
      warning: "owed lite review",
      hash: ["sha256:x"],
      rulingsFile: { path: "rulings.json" },
      extra: "x".repeat(VALUE_MAX_BYTES),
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
  });

  test("diagnostics capture an action but not the ones that read the captures", async () => {
    const f = sessionFixture({ memory: true });

    const skillRoot = skillWithDiagnostics(f, true);
    const captures = () => listCaptures(f.session).length;

    for (const args of [
      ["report", "complete"],
      ["diagnostics", "render"],
    ]) {
      await handled(f, args, respond({}), { skillRoot });
      assert.equal(captures(), 0, args.join(" "));
    }

    await handled(f, resume, respond({}), { skillRoot });
    assert.equal(captures(), 1);
  });

  test("with diagnostics on, the resume reference joins the value whatever its size", async () => {
    const f = sessionFixture({ memory: true });

    const skillRoot = skillWithDiagnostics(f, true);

    for (const size of [100, VALUE_MAX_BYTES]) {
      const { value } = await handled(f, resume, respond(valueOfBytes(size)), {
        skillRoot,
      });

      const { resumeRef } = narrow(value, withFields({ resumeRef: text }));

      assert.deepEqual(value, { ...valueOfBytes(size), resumeRef });
    }
  });
});
