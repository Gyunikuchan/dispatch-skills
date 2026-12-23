import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";

import {
  insertLedgerRows,
  writeDb,
} from "../../../skills/dispatch/scripts/lib/session-db.ts";
import { readManifest } from "../../../skills/dispatch/scripts/lib/session.ts";
import { main } from "../../../skills/dispatch/scripts/toolkit/cli.ts";
import { formatFixCommit } from "../../../skills/dispatch/scripts/toolkit/fix-commit.ts";
import { appendRecords } from "../../../skills/dispatch/scripts/toolkit/ledger-append.ts";
import {
  currentHashes,
  foldLedger,
} from "../../../skills/dispatch/scripts/toolkit/ledger.ts";
import {
  checks,
  loadPlan,
} from "../../../skills/dispatch/scripts/toolkit/plan-view.ts";
import { binding } from "../../../skills/dispatch/scripts/toolkit/records.ts";
import {
  anything,
  defined,
  flag,
  jsonObject,
  listOf,
  nullable,
  numeric,
  optional,
  parseJson,
  readJson,
  text as jsonText,
  withFields,
} from "../../helpers/guards.ts";
import type { JsonObject } from "../../helpers/guards.ts";
import { fakeGit } from "./helpers/fake-git.ts";
import { seedRows } from "./helpers/ledger-row.ts";
import { sessionFixture, writeCapture } from "./helpers/session.ts";

const gitOutput = (stdout = "") => ({ exit: 0, stdout, stderr: "" });

const HEAD = "a".repeat(40);
const TREE = "b".repeat(40);

const writeJson = (file: string, value: unknown) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(value)}\n`);
};

const planSource = (count = 4) => {
  const ids = Array.from({ length: count }, (_, index) => `SC${index + 1}`);

  const lines = [
    "# Report fixture",
    "",
    "## Task Map",
    "| ID | Title | Outcome | Prerequisites | Criteria |",
    "| --- | --- | --- | --- | --- |",
    ...ids.map(
      (id, index) =>
        `| T${index + 1} | Task ${index + 1} | Works | none | ${id} |`
    ),
    "",
    "## Proposed Changes",
  ];

  for (const index of ids.keys()) {
    lines.push(
      `### T${index + 1} - Task ${index + 1}`,
      `#### [NEW] src/task-${index + 1}.ts`,
      "- Purpose: implements the fixture behavior.",
      ""
    );
  }

  lines.push(
    "## Success Criteria",
    "",
    ...ids.map(
      (id, index) => `- [${id}] Criterion ${index + 1} works (REQ-1 · check)`
    ),
    "",
    "## Agent Details",
    "",
    "<details>",
    "<summary>Worker constraints, automated tests & design traceability</summary>",
    "",
    "### Checks & Seams",
    ...ids.map((_id, index) => `- \`node verify-${index + 1}.js\``),
    "- `node contract-check.js`",
    "",
    "</details>",
    ""
  );

  return lines.join("\n");
};

const fixture = async (count = 4, source = planSource(count)) => {
  const f = sessionFixture({ memory: true });
  const skillRoot = path.join(f.root, "isolated-skill");
  fs.mkdirSync(skillRoot);
  f.deps.skillRoot = skillRoot;
  f.artifact("brief.spec.md", "# Brief\n");
  f.artifact("report.plan.md", source);
  await appendRecords(
    f.session,
    {
      kind: "bind",
      by: "tool",
      key: "bind:report",
      data: { spec: "brief.spec.md", plan: "report.plan.md" },
    },
    f.deps
  );

  return { ...f, skillRoot };
};

const invoke = async (
  f: ReturnType<typeof sessionFixture>,
  tool: string,
  action: string,
  ...args: string[]
) => {
  f.lines.splice(0);

  const exit = await main(
    [tool, action, ...args, "--session", f.session],
    f.deps
  );

  assert.equal(f.lines.length, 1);

  return {
    exit,
    output: parseJson(
      defined(f.lines[0]),
      withFields({
        ok: flag,
        reason: optional(jsonText),
        summary: jsonText,
        path: nullable(jsonText),
      })
    ),
  };
};

// Records one clean passing run per plan command on a tree.
const passPlanChecks = async (
  f: Awaited<ReturnType<typeof fixture>>,
  tree: string
) => {
  const plan = loadPlan(foldLedger(f.session), readManifest(f.session));

  for (const [index, command] of plan.checks.entries()) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
    await appendRecords(
      f.session,
      {
        kind: "evidence",
        by: "tool",
        data: {
          command,
          tree,
          clean: true,
          before: tree,
          after: tree,
          exit: 0,
          path: `.state/evidence/check-${index}.json`,
        },
      },
      f.deps
    );
  }
};

const completeFixture = async (
  f: Awaited<ReturnType<typeof fixture>>,
  head = HEAD,
  tree = TREE
) => {
  const worktree = path.join(f.session, ".state", "worktrees", "integration");
  fs.mkdirSync(worktree, { recursive: true });
  const dest = { path: f.root, branch: "main" };

  const state = {
    session: f.session,
    head,
    tree,
    testedTree: tree,
    // oxlint-disable-next-line anti-slop/require-safety-comment-for-type-assertion -- test fixture establishes this shape before the assertion
    changes: [] as { status: string; path: string }[],
    // oxlint-disable-next-line anti-slop/require-safety-comment-for-type-assertion -- test fixture establishes this shape before the assertion
    calls: [] as { argv: string[]; locked: boolean }[],
  };

  f.deps.run = fakeGit(state);
  await appendRecords(
    f.session,
    {
      kind: "integrate",
      by: "tool",
      key: "integrate:opened",
      data: {
        phase: "opened",
        path: ".state/worktrees/integration",
        branch: "dispatch/test/integration",
        base: "c".repeat(40),
        dest,
      },
    },
    f.deps
  );
  const plan = loadPlan(foldLedger(f.session), readManifest(f.session));

  const waived = [
    ...plan.checks.map((command) => ({ command })),
    ...checks(plan)
      .filter((check) => check.commands.length === 0)
      .map(({ criterion }) => ({ criterion })),
  ];

  for (const subject of waived) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
    await appendRecords(
      f.session,
      {
        kind: "waiver",
        by: "user",
        quote: `approved ${"command" in subject ? subject.command : subject.criterion}`,
        data: { ...subject, reason: "fixture completion" },
      },
      f.deps
    );
  }

  await appendRecords(
    f.session,
    {
      kind: "integrate",
      by: "tool",
      key: "integrate:delivered",
      data: {
        phase: "delivered",
        dest,
        from: head,
        source: head,
        noop: true,
      },
    },
    f.deps
  );

  return state;
};

test("report render writes every missing criterion without Git and rewrites the same walkthrough", async () => {
  const f = await fixture();

  try {
    const first = await invoke(f, "report", "render");
    assert.equal(first.exit, 0);
    const walkthrough = path.join(f.session, "report.walkthrough.md");
    const initial = fs.readFileSync(walkthrough, "utf-8");
    assert.match(initial, /- \*\*Runtime proof:\*\* Not recorded\./u);

    const verification = initial.slice(
      initial.indexOf("## Verification"),
      initial.indexOf("## Deviations & Follow-ups")
    );

    for (const id of ["SC1", "SC2", "SC3", "SC4", "contract"]) {
      assert.match(
        verification,
        new RegExp(`- ${id} · No pass or waiver`, "u")
      );
    }

    assert.match(initial, /- \*\*Missing \(5\):\*\*/u);

    // Nothing ran: every plan check is declared but unrun, and none reads as executed.
    assert.match(initial, / {2}- Checks run \(0\): none\n/u);
    assert.match(
      initial,
      / {2}- Declared but not run \(5\): `node verify-1\.js` · .*`node contract-check\.js`\n/u
    );
    assert.match(
      initial,
      /## Behaviour Changes\n\n\| Task \| Outcome \| Files \|\n\| --- \| --- \| --- \|\n\| \[T1 — Task 1\]\(.+#t1--task-1\) \| Works \| 0 \|/u
    );
    assert.doesNotMatch(initial, /Changed files/u);
    assert.doesNotMatch(initial, /## Visuals|\*\*What:\*\*/u);
    assert.match(initial, /- \*\*Delivery:\*\* not delivered\n/u);
    assert.equal(f.lines.length, 1);
    fs.writeFileSync(walkthrough, "stale");
    const second = await invoke(f, "report", "render");
    assert.equal(second.exit, 0);
    assert.equal(fs.readFileSync(walkthrough, "utf-8"), initial);

    // A waived command reads as waived, never as run, while other commands are still missing.
    await appendRecords(
      f.session,
      {
        kind: "waiver",
        by: "user",
        quote: "skip that one",
        data: { command: "node verify-1.js", reason: "known flake" },
      },
      f.deps
    );
    await invoke(f, "report", "render");
    const waived = fs.readFileSync(walkthrough, "utf-8");
    assert.match(waived, / {2}- Checks run \(0\): none\n/u);
    assert.match(
      waived,
      /Waived by the user, not passing \(1\): `node verify-1\.js`\n/u
    );
    assert.match(
      waived,
      /- contract · node verify-1\.js · Reason: known flake; quote: skip that one/u
    );
  } finally {
    f.cleanup();
  }
});

test("report deferral renders only the latest ceiling deferrals as follow-ups", async () => {
  // report deferral: renders only the latest deferred escalations as follow-ups
  {
    const f = await fixture();

    try {
      const deferId = "ceiling:plan-report.plan:1";
      const settledId = "ceiling:plan-report.plan:2";

      for (const [id, step, summary] of [
        [deferId, "initial", "re-author: separate the change"],
        [deferId, "final", "defer: revisit next release"],
        [settledId, "initial", "defer: revisit the split"],
        [settledId, "final", "re-author: split the change"],
        ["ceiling:plan-report.plan:3", "final", "close: proceed with fixes"],
      ]) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
        await appendRecords(
          f.session,
          {
            kind: "escalation",
            by: "user",
            quote: summary,
            key: `${id}:${step}`,
            data: { id, state: "resolved", summary },
          },
          f.deps
        );
      }

      const result = await invoke(f, "report", "render");
      assert.equal(result.exit, 0, result.output.summary);

      const walkthrough = fs.readFileSync(
        path.join(f.session, "report.walkthrough.md"),
        "utf-8"
      );

      assert.match(walkthrough, /; 1 deferred escalation;/u);
      assert.deepEqual(
        walkthrough.match(/^- Follow-up: deferred escalation .*$/gmu),
        [
          `- Follow-up: deferred escalation ${deferId}: defer: revisit next release`,
        ]
      );
    } finally {
      f.cleanup();
    }
  }

  // report deferral: excludes non-ceiling defer escalations
  {
    const f = await fixture();

    try {
      const id = "review-readiness";
      await appendRecords(
        f.session,
        {
          kind: "escalation",
          by: "user",
          quote: "Revisit later",
          key: `${id}:resolved`,
          data: { id, state: "resolved", summary: "defer: revisit later" },
        },
        f.deps
      );
      const result = await invoke(f, "report", "render");
      assert.equal(result.exit, 0, result.output.summary);

      const walkthrough = fs.readFileSync(
        path.join(f.session, "report.walkthrough.md"),
        "utf-8"
      );

      assert.doesNotMatch(walkthrough, /^- Follow-up: deferred escalation /mu);
    } finally {
      f.cleanup();
    }
  }
});

test("report edit scope: reports the bound plan and spec edits when plans share a hash", async () => {
  const f = await fixture();

  try {
    const hashes = () => currentHashes(f.root, binding(foldLedger(f.session)));

    const edit = async (
      artifact: "spec" | "plan",
      before: string,
      after: string,
      rationale: string
    ) =>
      await appendRecords(
        f.session,
        {
          kind: "edit",
          by: "tool",
          key: `edit:${rationale}`,
          data: {
            artifact,
            before,
            after,
            class: "intent",
            rationale,
            diffRef: "edit.diff",
            affects: [],
          },
        },
        f.deps
      );

    const initial = hashes();

    const editedPlan = planSource().replace(
      "# Report fixture",
      "# First plan edited"
    );

    f.artifact("report.plan.md", editedPlan);
    f.artifact("brief.spec.md", "# Brief updated\n");
    const updated = hashes();
    await edit(
      "plan",
      defined(initial.plan),
      defined(updated.plan),
      "updated the first plan"
    );
    await edit(
      "spec",
      defined(initial.spec),
      defined(updated.spec),
      "updated the shared spec"
    );

    f.artifact("next.plan.md", editedPlan);
    await appendRecords(
      f.session,
      {
        kind: "bind",
        by: "tool",
        key: "bind:next",
        data: { spec: "./brief.spec.md", plan: "next.plan.md" },
      },
      f.deps
    );
    assert.equal(hashes().plan, updated.plan);
    f.artifact(
      "next.plan.md",
      editedPlan.replace("# First plan edited", "# Next plan edited")
    );
    await edit(
      "plan",
      defined(updated.plan),
      defined(hashes().plan),
      "updated the second plan"
    );

    const result = await invoke(f, "report", "render");
    assert.equal(result.exit, 0, result.output.summary);

    const walkthrough = fs.readFileSync(
      path.join(f.session, "next.walkthrough.md"),
      "utf-8"
    );

    assert.match(
      walkthrough,
      /Deviation: spec edit .*updated the shared spec/u
    );
    assert.match(
      walkthrough,
      /Deviation: plan edit .*updated the second plan/u
    );
    assert.doesNotMatch(
      walkthrough,
      /Deviation: plan edit .*updated the first plan/u
    );
    assert.match(walkthrough, /; 2 recorded edits;/u);
  } finally {
    f.cleanup();
  }
});

test("report render keeps tool evidence for review criteria in the missing section", async () => {
  const source = planSource(1).replace(
    "(REQ-1 · check)",
    "(REQ-1 · review)\n  - Review: artifact: src/task-1.ts; scenario: inspect the change; pass: the user records review evidence"
  );

  const f = await fixture(1, source);

  try {
    fs.mkdirSync(path.join(f.session, ".state", "worktrees", "integration"), {
      recursive: true,
    });

    const state = {
      session: f.session,
      head: HEAD,
      tree: TREE,
      testedTree: TREE,
      changes: [],
      calls: [],
    };

    f.deps.run = fakeGit(state);
    await appendRecords(
      f.session,
      {
        kind: "integrate",
        by: "tool",
        key: "integrate:opened:review-report",
        data: {
          phase: "opened",
          path: ".state/worktrees/integration",
          branch: "dispatch/test/integration",
          base: "c".repeat(40),
          dest: { path: f.root, branch: "main" },
        },
      },
      f.deps
    );

    await passPlanChecks(f, TREE);

    const result = await invoke(f, "report", "render");
    assert.match(
      result.output.summary,
      /SC verified 1, manual 0, waived 0, missing 1/u
    );

    const walkthrough = fs.readFileSync(
      path.join(f.session, "report.walkthrough.md"),
      "utf-8"
    );

    assert.match(walkthrough, /- SC1 · no eligible evidence/u);
  } finally {
    f.cleanup();
  }
});

test("report render shows each completed review round link", async () => {
  const f = await fixture();

  try {
    for (const [round, id] of [
      [1, "F001"],
      [2, "F002"],
    ] as const) {
      const roundDir = path.join(
        f.session,
        ".state",
        "reviews",
        "review-alpha",
        `round-${round}`
      );

      writeJson(path.join(roundDir, "round.json"), {
        round,
        generation: 1,
        mode: "full",
        cap: 4,
        roster: [],
      });
      writeJson(path.join(roundDir, "findings.json"), {
        findings: [{ id, severity: "SHOULD" }],
      });
    }

    const result = await invoke(f, "report", "render");
    assert.equal(result.exit, 0, result.output.summary);

    const walkthrough = fs.readFileSync(
      path.join(f.session, "report.walkthrough.md"),
      "utf-8"
    );

    assert.match(
      walkthrough,
      /^ {2}\| F001 \| SHOULD \| — \| Open \| {2}\|$/mu
    );
    assert.match(
      walkthrough,
      /^ {2}\| F002 \| SHOULD \| — \| Open \| {2}\|$/mu
    );

    // One review: no review label on the round lines; each open round opens its fold.
    assert.deepEqual(walkthrough.match(/^- \*\*Round \d+\*\*.*$/gmu), [
      "- **Round 1**: 1 finding (1 SHOULD · 1 open) — [full findings](.state/reviews/review-alpha/round-1/findings.json)",
      "- **Round 2**: 1 finding (1 SHOULD · 1 open) — [full findings](.state/reviews/review-alpha/round-2/findings.json)",
    ]);
    assert.equal(walkthrough.match(/^ {2}<details open>$/gmu)?.length, 2);
    assert.doesNotMatch(walkthrough, /^Findings:/mu);
  } finally {
    f.cleanup();
  }
});

test("report render rejects early complete, unbound and positional input cases", async () => {
  const f = await fixture();

  try {
    const complete = await invoke(f, "report", "complete");
    assert.equal(complete.exit, 4);
    assert.equal(complete.output.reason, "no-integration");
    assert.equal(
      fs.existsSync(path.join(f.session, "report.walkthrough.md")),
      false
    );

    const unbound = sessionFixture({ memory: true });

    try {
      unbound.deps.skillRoot = f.skillRoot;
      const result = await invoke(unbound, "report", "render");
      assert.equal(result.exit, 4);
      assert.equal(result.output.reason, "lint-errors");
    } finally {
      unbound.cleanup();
    }

    const positional = await invoke(f, "report", "render", "unexpected");
    assert.equal(positional.exit, 1);
    assert.equal(positional.output.reason, "invalid-input");
  } finally {
    f.cleanup();
  }
});

test("report render diagnostics toggle honors config setting for render and complete", async () => {
  // Diagnostics enabled
  const fEnabled = await fixture(1);

  try {
    fs.writeFileSync(
      path.join(fEnabled.skillRoot, "config.local.jsonc"),
      '{"diagnostics": true}\n'
    );
    const rendered = await invoke(fEnabled, "report", "render");
    assert.equal(rendered.exit, 0);
    assert.equal(
      fs.existsSync(path.join(fEnabled.session, "diagnostics.md")),
      true
    );

    fs.rmSync(path.join(fEnabled.session, "diagnostics.md"));
    await completeFixture(fEnabled);
    const completed = await invoke(fEnabled, "report", "complete");
    assert.equal(completed.exit, 0);
    assert.equal(
      fs.existsSync(path.join(fEnabled.session, "diagnostics.md")),
      true
    );
  } finally {
    fEnabled.cleanup();
  }

  // Diagnostics disabled or absent
  const fDisabled = await fixture();

  try {
    fs.writeFileSync(
      path.join(fDisabled.skillRoot, "config.local.jsonc"),
      '{"diagnostics": false}\n'
    );
    const result = await invoke(fDisabled, "report", "render");
    assert.equal(result.exit, 0);
    assert.equal(
      fs.existsSync(path.join(fDisabled.session, "diagnostics.md")),
      false
    );
    assert.equal(
      "diagnostics" in
        JSON.parse(fs.readFileSync(defined(result.output.path), "utf-8")),
      false
    );
    await completeFixture(fDisabled);
    const complete = await invoke(fDisabled, "report", "complete");
    assert.equal(complete.exit, 0, complete.output.summary);
    assert.equal(
      fs.existsSync(path.join(fDisabled.session, "diagnostics.md")),
      false
    );
  } finally {
    fDisabled.cleanup();
  }
});

const enableDiagnostics = (f: { skillRoot: string }) => {
  fs.writeFileSync(
    path.join(f.skillRoot, "config.local.jsonc"),
    '{"diagnostics": true}\n'
  );
};

const diagnosticsJsonPath = (f: { session: string }) =>
  path.join(f.session, "diagnostics.json");

// The seam fails only the JSON rename, so the report write and the gate run as in production.
const failJsonRename = (t: TestContext, session: string) => {
  const rename = fs.renameSync;
  const json = path.join(session, "diagnostics.json");

  // oxlint-disable-next-line anti-slop/require-safety-comment-for-type-assertion -- test fixture establishes this shape before the assertion
  t.mock.method(fs, "renameSync", ((from: fs.PathLike, to: fs.PathLike) => {
    if (String(to) === json) {
      throw Object.assign(new Error("rename failure"), { code: "EACCES" });
    }

    rename(from, to);
  }) as typeof fs.renameSync);
  // NOTE: Windows retries EACCES renames with real ~5 s of waits; skip the waits, keep the retries.
  t.mock.method(Atomics, "wait", () => "timed-out");
};

// The warning lives in the result file that the output names, not in the summary line.
const warningOf = (output: { path: string | null }) =>
  readJson(defined(output.path), withFields({ warning: optional(jsonText) }))
    .warning;

test("json write: report render writes diagnostics.json beside diagnostics.md", async () => {
  const f = await fixture(1);

  try {
    enableDiagnostics(f);
    const rendered = await invoke(f, "report", "render");

    assert.equal(rendered.exit, 0);
    assert.equal(fs.existsSync(path.join(f.session, "diagnostics.md")), true);
    assert.equal(
      readJson(diagnosticsJsonPath(f), withFields({ schemaVersion: numeric }))
        .schemaVersion,
      5
    );
  } finally {
    f.cleanup();
  }
});

test("json write: report render exits 0 and names the failure when diagnostics.json cannot be written", async (t) => {
  const f = await fixture(1);

  try {
    enableDiagnostics(f);
    failJsonRename(t, f.session);
    const rendered = await invoke(f, "report", "render");

    assert.equal(rendered.exit, 0);
    assert.equal(fs.existsSync(diagnosticsJsonPath(f)), false);
    assert.equal(fs.existsSync(path.join(f.session, "diagnostics.md")), true);
    assert.equal(
      warningOf(rendered.output),
      "diagnostics.json not written (EACCES)"
    );
  } finally {
    t.mock.restoreAll();
    f.cleanup();
  }
});

test("json write: report render removes an earlier diagnostics.json when the new one cannot be written", async (t) => {
  const f = await fixture(1);

  try {
    enableDiagnostics(f);
    writeJson(diagnosticsJsonPath(f), { schemaVersion: 2, stale: true });
    failJsonRename(t, f.session);
    const rendered = await invoke(f, "report", "render");

    assert.equal(rendered.exit, 0);
    assert.equal(fs.existsSync(diagnosticsJsonPath(f)), false);
  } finally {
    t.mock.restoreAll();
    f.cleanup();
  }
});

test("json write: report complete keeps its gate result and puts the JSON warning before the retro warning", async (t) => {
  const f = await fixture(1);

  try {
    enableDiagnostics(f);
    await completeFixture(f);
    failJsonRename(t, f.session);
    const completed = await invoke(f, "report", "complete");

    assert.equal(completed.exit, 0, completed.output.summary);
    assert.equal(completed.output.ok, true);
    assert.equal(fs.existsSync(diagnosticsJsonPath(f)), false);
    assert.equal(
      fs.existsSync(path.join(f.session, "report.walkthrough.md")),
      true
    );
    assert.match(
      defined(warningOf(completed.output)),
      /^diagnostics\.json not written \(EACCES\); Host retro missing: /u
    );
  } finally {
    t.mock.restoreAll();
    f.cleanup();
  }
});

test("report complete returns the refused-note warning of the render", async () => {
  const f = await fixture(1);

  try {
    enableDiagnostics(f);
    await completeFixture(f);
    fs.writeFileSync(
      path.join(f.session, ".state", "retro.json"),
      '[{"id":"readme","component":"README.md"}]\n'
    );
    const completed = await invoke(f, "report", "complete");
    assert.equal(completed.exit, 0, completed.output.summary);
    const warning = defined(warningOf(completed.output));

    const rendered = await invoke(f, "diagnostics", "render");
    assert.equal(rendered.exit, 0, rendered.output.summary);
    assert.equal(warning, warningOf(rendered.output));
    assert.ok(warning.includes("readme (unknown component)"), warning);
  } finally {
    f.cleanup();
  }
});

/** `report complete` returns no diagnostics rules; the host and child-orchestrator briefs carry them. */
const checkCompleteCarriesNoRules = async (diagnostics: boolean) => {
  const f = await fixture(1);

  try {
    if (diagnostics) {
      enableDiagnostics(f);
    } else {
      fs.writeFileSync(
        path.join(f.skillRoot, "config.local.jsonc"),
        '{"diagnostics": false}\n'
      );
    }

    await completeFixture(f);
    const completed = await invoke(f, "report", "complete");
    const value = readJson(defined(completed.output.path), jsonObject);

    assert.equal(completed.exit, 0, completed.output.summary);
    assert.ok(!("diagnosticsRules" in value), JSON.stringify(value));
    assert.doesNotMatch(completed.output.summary, /diagnosticsRules/u);
  } finally {
    f.cleanup();
  }
};

test("report complete carries no diagnostics rules with diagnostics enabled", async () => {
  await checkCompleteCarriesNoRules(true);
});

test("report complete carries no diagnostics rules with diagnostics disabled", async () => {
  await checkCompleteCarriesNoRules(false);
});

test("json write: diagnostics disabled leaves an existing diagnostics.json untouched", async () => {
  const f = await fixture(1);

  try {
    fs.writeFileSync(
      path.join(f.skillRoot, "config.local.jsonc"),
      '{"diagnostics": false}\n'
    );
    fs.writeFileSync(diagnosticsJsonPath(f), "keep\n");

    const rendered = await invoke(f, "report", "render");
    assert.equal(rendered.exit, 0);
    await completeFixture(f);
    const completed = await invoke(f, "report", "complete");
    assert.equal(completed.exit, 0, completed.output.summary);
    assert.equal(fs.readFileSync(diagnosticsJsonPath(f), "utf-8"), "keep\n");
  } finally {
    f.cleanup();
  }
});

test("report render maps invalid or unreadable config to config-invalid", async () => {
  const f = await fixture();
  f.deps.configRoot = f.skillRoot;

  try {
    // Malformed JSON and type errors
    for (const config of ['{"diagnostics":"yes"}\n', "{broken"]) {
      fs.writeFileSync(path.join(f.skillRoot, "config.local.jsonc"), config);
      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
      const result = await invoke(f, "report", "render");
      assert.equal(result.exit, 2);
      assert.equal(result.output.reason, "config-invalid");
      assert.equal(
        fs.existsSync(path.join(f.session, "report.walkthrough.md")),
        false
      );
    }

    // Higher-precedence config read error does not fall through
    fs.rmSync(path.join(f.skillRoot, "config.local.jsonc"));
    fs.mkdirSync(path.join(f.skillRoot, "config.local.jsonc"));
    fs.writeFileSync(
      path.join(f.skillRoot, "config.jsonc"),
      '{"diagnostics": true}\n'
    );
    const result = await invoke(f, "report", "render");
    assert.equal(result.exit, 2);
    assert.equal(result.output.reason, "config-invalid");
    assert.equal(fs.existsSync(path.join(f.session, "diagnostics.md")), false);
  } finally {
    f.cleanup();
  }
});

test("diagnostics damage cannot suppress successful report completion", async () => {
  const f = await fixture(1);

  try {
    fs.writeFileSync(
      path.join(f.skillRoot, "config.local.jsonc"),
      '{"diagnostics":true}'
    );
    await completeFixture(f);
    fs.writeFileSync(path.join(f.session, ".state", "retro.json"), "{bad");
    writeCapture(f.session, "broken.json", { notACapture: true });
    const rendered = await invoke(f, "report", "render");
    assert.equal(rendered.exit, 0);
    assert.match(
      fs.readFileSync(path.join(f.session, "diagnostics.md"), "utf-8"),
      /Collection health: partial/u
    );
    fs.rmSync(path.join(f.session, "diagnostics.md"));
    fs.mkdirSync(path.join(f.session, "diagnostics.md"));
    const result = await invoke(f, "report", "complete");
    assert.equal(result.exit, 0, result.output.summary);
    assert.equal(result.output.ok, true);

    // eslint-disable-next-line typescript/no-unsafe-assignment -- test binds the untyped JSON/fixture surface for assertions; narrowing would not change assertions
    const value = JSON.parse(
      fs.readFileSync(defined(result.output.path), "utf-8")
    );

    assert.equal("diagnostics" in value, false);
    assert.ok(fs.existsSync(path.join(f.session, "report.walkthrough.md")));
  } finally {
    f.cleanup();
  }
});

test("a landed delivery renders its caller commit from source with its retained ref", async () => {
  const f = await fixture(1);

  try {
    await completeFixture(f);

    await appendRecords(
      f.session,
      {
        kind: "integrate",
        by: "tool",
        data: {
          phase: "delivered",
          dest: { path: f.root, branch: "main" },
          from: "c".repeat(40),
          source: HEAD,
        },
      },
      f.deps
    );
    await appendRecords(
      f.session,
      {
        kind: "integrate",
        by: "tool",
        data: { phase: "committed", commit: "d".repeat(40), source: HEAD },
      },
      f.deps
    );
    const result = await invoke(f, "report", "render");
    assert.equal(result.exit, 0);

    const text = fs.readFileSync(
      path.join(f.session, "report.walkthrough.md"),
      "utf-8"
    );

    assert.match(text, /\n- \*\*Delivery:\*\* main · dddddddddddd\n/u);
    assert.match(
      text,
      /- Integration: source a{40} · commit d{40} · branch main · ref refs\/dispatch\/[^\s/]+\/delivered-source/u
    );
    assert.doesNotMatch(text, /delivered [0-9a-f]{12} to main/u);
  } finally {
    f.cleanup();
  }
});

function stubReviewFixGit(
  f: Awaited<ReturnType<typeof fixture>>,
  ancestor = false
) {
  const git = f.deps.run;
  f.deps.run = async (argv, options) => {
    if (argv[1] === "diff-tree" || argv[1] === "merge-base") {
      assert.equal(options?.cwd, readManifest(f.session).repositoryRoot);

      if (argv[1] === "diff-tree") {
        assert.deepEqual(argv.slice(2, 7), [
          "--no-commit-id",
          "--name-only",
          "--no-renames",
          "-r",
          "-z",
        ]);

        return { exit: 0, stdout: "src/task-1.ts\0", stderr: "" };
      }

      return {
        exit: ancestor && argv[4] === HEAD ? 0 : 1,
        stdout: "",
        stderr: "",
      };
    }

    return await git(argv, options);
  };
}

test("review fix status: no current verification leaves the fix not verified", async () => {
  const f = await fixture(1);

  try {
    await completeFixture(f);
    stubReviewFixGit(f);

    const reviewFix = {
      review: "code-integration",
      round: 3,
      generation: 1,
      findings: ["R3-F001"],
      from: "c".repeat(40),
    };

    await appendRecords(
      f.session,
      {
        kind: "integrate",
        by: "tool",
        data: {
          phase: "fix",
          commit: "d".repeat(40),
          reason: "repair accepted SHOULD",
          reviewFix,
        },
      },
      f.deps
    );
    const result = await invoke(f, "report", "render");
    assert.equal(result.exit, 0);

    const value = readJson(
      defined(result.output.path),
      withFields({
        reviewFixes: listOf(
          withFields({
            commit: jsonText,
            metadata: anything,
            status: jsonText,
          })
        ),
      })
    );

    assert.equal(defined(value.reviewFixes.length), 1);
    assert.equal(defined(defined(value.reviewFixes[0])).commit, "d".repeat(40));
    assert.deepEqual(
      defined(defined(value.reviewFixes[0])).metadata,
      reviewFix
    );
    assert.equal(defined(defined(value.reviewFixes[0])).status, "not verified");

    const text = fs.readFileSync(
      path.join(f.session, "report.walkthrough.md"),
      "utf-8"
    );

    assert.match(text, /R3-F001/u);
    assert.match(text, /not verified/iu);
    assert.doesNotMatch(text, /verified but not re-reviewed/iu);

    // Without its paths the fix would look empty, so a failed read stops the render.
    const git = f.deps.run;
    f.deps.run = async (argv, options) =>
      argv[1] === "diff-tree"
        ? { exit: 128, stdout: "", stderr: "fatal: unreadable commit" }
        : await git(argv, options);
    const failed = await invoke(f, "report", "render");
    assert.equal(failed.exit, 2);
    assert.match(failed.output.summary, /fatal: unreadable commit/u);
  } finally {
    f.cleanup();
  }
});

test("report render states the plan risk tier alone when its Risk field has no em-dash reason", async () => {
  for (const [risk, expected] of [
    ["high", /^- \*\*Merge risk:\*\* high$/mu],
    [
      "low — keeps old layout — and more",
      /^- \*\*Merge risk:\*\* low — keeps old layout — and more$/mu,
    ],
  ] as const) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
    const f = await fixture(1);

    try {
      fs.writeFileSync(
        path.join(f.root, "report.plan.md"),
        planSource(1).replace(
          "# Report fixture",
          [
            "# Report fixture",
            "",
            `> **Parent:** \`brief.spec.md\` · sha256:${"a".repeat(64)}`,
            "> **Decide:** none",
            `> **Risk:** ${risk}`,
            "> **Scope:** src",
          ].join("\n")
        )
      );

      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
      const result = await invoke(f, "report", "render");
      assert.equal(result.exit, 0, result.output.summary);

      assert.match(
        fs.readFileSync(path.join(f.session, "report.walkthrough.md"), "utf-8"),
        expected
      );
    } finally {
      f.cleanup();
    }
  }
});

test("review fix status: completed re-review retains earlier fixes and their paths after cleanup", async () => {
  const f = await fixture(1);

  try {
    const source = planSource(1).replace(
      "# Report fixture",
      [
        "# Report fixture",
        "",
        `> **Parent:** \`brief.spec.md\` · sha256:${"a".repeat(64)}`,
        "> **Decide:** none",
        "> **Risk:** med — inspect the delivered behavior",
        "> **Scope:** src",
        "",
        "## At a Glance",
        "- **What:** Plan output is delivered without a legacy summary.",
        "- **How it works:** The renderer joins the bound plan with ledger facts.",
        "",
      ].join("\n")
    );

    fs.writeFileSync(path.join(f.root, "report.plan.md"), source);
    f.artifact(
      "parent.design.md",
      [
        "# Parent design",
        "",
        "## At a Glance",
        "- **What:** Requests pass through the gateway to storage.",
        "- **How it works:** The gateway validates requests before storage.",
        "",
        "- Text summary: The map shows the request boundary.",
        "",
        "| Component | Boundary |",
        "| --- | --- |",
        "| Gateway | Validates requests |",
        "| Store | Persists responses |",
        "",
        "```mermaid",
        "flowchart LR",
        "  Gateway --> Store",
        "```",
        "",
      ].join("\n")
    );
    await appendRecords(
      f.session,
      {
        kind: "bind",
        by: "tool",
        key: "bind:report:design",
        data: {
          spec: "brief.spec.md",
          plan: "report.plan.md",
          design: "parent.design.md",
        },
      },
      f.deps
    );
    await appendRecords(
      f.session,
      {
        kind: "focus",
        by: "orchestrator",
        key: "focus:report",
        data: {
          bullets: [
            {
              text: "Inspect the delivered retry boundary.",
              evidence: "evidence/retry-boundary.md",
            },
          ],
        },
      },
      f.deps
    );

    const priorReview = path.join(
      f.session,
      ".state/reviews/review-alpha/round-1"
    );

    writeJson(path.join(priorReview, "round.json"), {
      round: 1,
      generation: 1,
      mode: "full",
      cap: 3,
      spec: { path: "/work.spec.md", hash: "x" },
      target: { base: "c".repeat(40), head: "d".repeat(40) },
      roster: [],
    });
    writeJson(path.join(priorReview, "findings.json"), {
      review: "review-alpha",
      round: 1,
      findings: [
        { id: "R1-F001", severity: "SHOULD" },
        { id: "R1-F002", severity: "SHOULD" },
      ],
      failed: [],
    });
    await appendRecords(
      f.session,
      {
        kind: "ruling",
        by: "orchestrator",
        key: "reject-prior-should",
        data: {
          subject: "review:review-alpha:R1-F001",
          ruling: "rejected",
          rationale: "The change is not needed",
        },
      },
      f.deps
    );
    await appendRecords(
      f.session,
      {
        kind: "ruling",
        by: "orchestrator",
        key: "defer-prior-should",
        data: {
          subject: "review:review-alpha:R1-F002",
          ruling: "deferred",
          rationale: "More evidence is needed",
        },
      },
      f.deps
    );

    const state = await completeFixture(f);
    const baseline = state.head;
    const commit = "d".repeat(40);
    const tree = "e".repeat(40);
    const reason = "repair accepted SHOULD";

    state.head = commit;
    state.tree = tree;
    state.testedTree = tree;
    state.changes = [
      { status: "M", path: "src/task-1.ts" },
      { status: "A", path: "src/shared.ts" },
    ];

    const fold = foldLedger(f.session);
    const artifacts = currentHashes(f.root, binding(fold));

    const reviewFix = {
      review: "code-integration",
      round: 3,
      generation: 1,
      findings: ["R3-F001"],
      from: baseline,
    };

    const reviewDir = path.join(
      f.session,
      ".state/reviews/code-integration/round-3"
    );

    const finding = {
      id: "R3-F001",
      severity: "SHOULD",
      category: "correctness",
      locus: "src/task-1.ts:L1",
      defect: "The assertion is wrong",
      proposedFix: "Correct the assertion",
      sources: ["reviewer"],
      scope: "in",
    };

    writeJson(path.join(reviewDir, "round.json"), {
      round: 3,
      generation: 1,
      cap: 3,
      startSeq: fold.lastSeq,
      target: { base: "c".repeat(40), head: baseline },
      mode: "full",
      scope: "Full review",
      artifacts,
      spec: { path: "/work.spec.md", hash: artifacts.spec },
      roster: [{ slot: "reviewer", reserve: false }],
    });
    writeJson(path.join(reviewDir, "findings.json"), {
      review: "code-integration",
      round: 3,
      findings: [finding],
      failed: [],
    });
    writeJson(path.join(reviewDir, "gen-1/slots/reviewer.json"), {
      slot: "reviewer",
      state: "done",
      text: JSON.stringify({
        status: "FINDINGS",
        findings: [
          {
            impact: "degrades",
            trigger: "realistic",
            locus: "src/task-1.ts:L1",
            tag: "correctness",
            defect: finding.defect,
            proposedFix: finding.proposedFix,
          },
        ],
      }),
    });
    await appendRecords(
      f.session,
      {
        kind: "ruling",
        by: "orchestrator",
        key: "accept-bounded-should",
        data: {
          subject: "review:code-integration:R3-F001",
          ruling: "accepted",
          fix: "proposed",
          rationale: "The bounded correction is needed",
        },
      },
      f.deps
    );
    await appendRecords(
      f.session,
      {
        kind: "integrate",
        by: "tool",
        data: { phase: "fix", commit, reason, reviewFix },
      },
      f.deps
    );

    await passPlanChecks(f, tree);

    const message = formatFixCommit({
      session: readManifest(f.session).safeSessionId,
      why: reason,
      reviewFix,
    }).join("\n\n");

    const git = fakeGit(state);
    // eslint-disable-next-line typescript/promise-function-async -- mock returns a Promise; async would require a no-op await
    f.deps.run = (argv, options) => {
      const args = argv.slice(1);

      if (args[0] === "merge-base" && args[1] === "--is-ancestor") {
        assert.equal(options?.cwd, readManifest(f.session).repositoryRoot);

        return Promise.resolve({
          exit: args[2] === args[3] ? 0 : 1,
          stdout: "",
          stderr: "",
        });
      }

      if (
        args[0] === "rev-list" &&
        args[1] === "--reverse" &&
        args[2] === "--parents"
      ) {
        return Promise.resolve(gitOutput(`${commit} ${baseline}\n`));
      }

      if (args[0] === "diff-tree" && args.includes(commit)) {
        return Promise.resolve(gitOutput("src/task-1.ts\0src/shared.ts\0"));
      }

      if (
        args[0] === "log" &&
        args[1] === "-1" &&
        args[2] === "--format=%B" &&
        args[3] === commit
      ) {
        return Promise.resolve(gitOutput(message));
      }

      return Promise.resolve(git(argv));
    };

    const result = await invoke(f, "report", "render");
    assert.equal(result.exit, 0);

    const value = readJson(
      defined(result.output.path),
      withFields({
        reviewFixes: listOf(
          withFields({
            status: jsonText,
            verification: optional(
              withFields({
                criteria: listOf(jsonText),
                contract: listOf(jsonText),
                tree: jsonText,
              })
            ),
          })
        ),
      })
    );

    assert.equal(
      defined(defined(value.reviewFixes[0])).status,
      "verified but not re-reviewed"
    );
    assert.deepEqual(
      defined(defined(value.reviewFixes[0])).verification?.criteria,
      ["SC1"]
    );
    assert.deepEqual(
      defined(defined(value.reviewFixes[0])).verification?.contract,
      ["contract"]
    );
    assert.equal(
      defined(defined(value.reviewFixes[0])).verification?.tree,
      tree
    );

    const text = fs.readFileSync(
      path.join(f.session, "report.walkthrough.md"),
      "utf-8"
    );

    assert.match(
      text,
      /- \*\*What:\*\* Plan output is delivered without a legacy summary\./u
    );

    const focus = text.slice(
      text.indexOf("## Review Focus"),
      text.indexOf("## Behaviour Changes")
    );

    assert.match(
      focus,
      /- \*\*Merge risk:\*\* med — inspect the delivered behavior/u
    );
    assert.match(focus, /Rejected SHOULD finding review-alpha:R1-F001/u);
    assert.match(
      focus,
      /Deferred finding review-alpha:R1-F002 — see Deviations & Follow-ups/u
    );
    assert.doesNotMatch(focus, /More evidence is needed/iu);
    assert.match(
      focus,
      /Inspect the delivered retry boundary\. — Evidence: \[evidence\/retry-boundary\.md\]\(evidence\/retry-boundary\.md\)/u
    );

    const deviations = text.slice(
      text.indexOf("## Deviations & Follow-ups"),
      text.indexOf("## Review Findings & Resolutions")
    );

    assert.match(deviations, /- Follow-up: deferred review-alpha:R1-F002/u);

    const visuals = text.slice(
      text.indexOf("## Visuals"),
      text.indexOf("## Behaviour Changes")
    );

    assert.match(visuals, /\[design visuals\]\(/u);
    assert.doesNotMatch(visuals, /\| Component \| Boundary \|/u);
    const bind = defined(binding(foldLedger(f.session)));

    const hashes = currentHashes(f.root, bind);
    const appendix = text.slice(text.indexOf("## Appendix"));

    assert.ok(
      appendix.includes(
        `Spec: [brief.spec.md](${path.relative(f.session, path.join(f.root, "brief.spec.md")).replaceAll("\\", "/")}) · sha256:${defined(hashes.spec).slice(7, 19)}`
      )
    );
    assert.ok(
      appendix.includes(
        `Plan: [report.plan.md](${path.relative(f.session, path.join(f.root, "report.plan.md")).replaceAll("\\", "/")}) · sha256:${defined(hashes.plan).slice(7, 19)}`
      )
    );
    assert.doesNotMatch(appendix, /Review Fixes/u);

    const nextDir = path.join(
      f.session,
      ".state/reviews/code-integration/round-4"
    );

    writeJson(path.join(nextDir, "round.json"), {
      round: 4,
      generation: 1,
      cap: 3,
      startSeq: foldLedger(f.session).lastSeq,
      target: { base: "c".repeat(40), head: commit },
      mode: "rereview",
      scope: "Re-review round 4 (full)",
      artifacts,
      spec: { path: "/work.spec.md", hash: artifacts.spec },
      roster: [{ slot: "reviewer", reserve: false }],
    });
    writeJson(path.join(nextDir, "findings.json"), {
      review: "code-integration",
      round: 4,
      findings: [],
      failed: [],
    });
    writeJson(path.join(nextDir, "gen-1/slots/reviewer.json"), {
      slot: "reviewer",
      state: "done",
      text: JSON.stringify({ status: "CLEAN", findings: [] }),
    });
    const reviewed = await invoke(f, "report", "render");
    assert.equal(reviewed.exit, 0);

    // eslint-disable-next-line typescript/no-unsafe-assignment -- test binds the untyped JSON/fixture surface for assertions; narrowing would not change assertions
    const reviewedValue = JSON.parse(
      fs.readFileSync(defined(reviewed.output.path), "utf-8")
    );

    assert.equal(
      // eslint-disable-next-line typescript/no-unsafe-member-access -- test reads the untyped JSON/fixture surface under assertion; narrowing would not change assertions
      reviewedValue.reviewFixes[0]?.status,
      "re-reviewed",
      "Retain the fix after the integration review starts after it"
    );
    assert.match(
      focus,
      /Review fix R3-F001: verified but not re-reviewed — see Deviations & Follow-ups/u
    );
    assert.match(
      deviations,
      /- Deviation: review fix R3-F001: verified but not re-reviewed; commit dddddddddddd; paths src\/task-1\.ts, src\/shared\.ts/u
    );

    const unfinished = path.join(
      f.session,
      ".state/reviews/code-integration/round-5"
    );

    writeJson(path.join(unfinished, "round.json"), {
      round: 5,
      generation: 2,
      target: { head: commit },
      mode: "rereview",
      scope: "Re-review round 5 (full)",
    });

    for (const removed of [false, true]) {
      if (removed) {
        fs.rmSync(path.join(f.session, ".state/worktrees/integration"), {
          recursive: true,
        });
      }

      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
      const rendered = await invoke(f, "report", "render");
      assert.equal(rendered.exit, 0, rendered.output.summary);

      //oxlint-disable-next-line eslint/no-shadow, typescript/no-unsafe-assignment -- local fixture binding intentionally mirrors shared name; test binds the untyped JSON/fixture surface for assertions; narrowing would not change assertions
      const value = JSON.parse(
        fs.readFileSync(defined(rendered.output.path), "utf-8")
      );

      // eslint-disable-next-line typescript/no-unsafe-assignment, typescript/no-unsafe-member-access -- test binds the untyped JSON/fixture surface for assertions; narrowing would not change assertions; test reads the untyped JSON/fixture surface under assertion; narrowing would not change assertions
      const [fix] = value.reviewFixes;
      // eslint-disable-next-line typescript/no-unsafe-member-access -- test reads the untyped JSON/fixture surface under assertion; narrowing would not change assertions
      assert.equal(fix?.status, "re-reviewed");
      // eslint-disable-next-line typescript/no-unsafe-member-access -- test reads the untyped JSON/fixture surface under assertion; narrowing would not change assertions
      assert.deepEqual(fix?.paths, ["src/task-1.ts", "src/shared.ts"]);

      // oxlint-disable-next-line eslint/no-shadow -- local fixture binding intentionally mirrors shared name
      const text = fs.readFileSync(
        path.join(f.session, "report.walkthrough.md"),
        "utf-8"
      );

      assert.doesNotMatch(
        text.slice(
          text.indexOf("## Review Focus"),
          text.indexOf("## Behaviour Changes")
        ),
        /Review fix R3-F001/u
      );
      assert.match(
        text,
        /- Deviation: review fix R3-F001: re-reviewed; commit dddddddddddd; paths src\/task-1\.ts, src\/shared\.ts/u
      );
    }

    assert.doesNotMatch(
      fs.readFileSync(path.join(f.session, "report.walkthrough.md"), "utf-8"),
      /Code Review Corrections/u
    );
  } finally {
    f.cleanup();
  }
});

for (const roundKind of [
  "unfinished",
  "all-failed",
  "confirmation-only",
] as const) {
  test(`review fix status: ${roundKind} rounds do not count as re-review`, async () => {
    const f = await fixture(1);

    try {
      await completeFixture(f);
      stubReviewFixGit(f, true);

      const commit = "d".repeat(40);

      const reviewFix = {
        review: "code-integration",
        round: 1,
        generation: 1,
        findings: ["R1-F001"],
        from: "c".repeat(40),
      };

      await appendRecords(
        f.session,
        {
          kind: "integrate",
          by: "tool",
          data: { phase: "fix", commit, reason: "repair", reviewFix },
        },
        f.deps
      );

      await passPlanChecks(f, TREE);

      const dir = path.join(
        f.session,
        ".state/reviews/code-integration/round-2"
      );

      const roster = [
        { slot: "codex[0]", reserve: false },
        { slot: "codex[1]", reserve: true },
      ];

      writeJson(path.join(dir, "round.json"), {
        round: 2,
        generation: 2,
        cap: 2,
        target: { head: HEAD },
        scope:
          roundKind === "confirmation-only"
            ? "Re-review round 2 (confirmation-only)"
            : "Re-review round 2 (full)",
        mode: roundKind === "confirmation-only" ? "confirmation" : "rereview",
        roster,
      });

      if (roundKind !== "unfinished") {
        writeJson(path.join(dir, "findings.json"), {
          findings: [],
          failed: [],
        });
      }

      for (const generation of [1, 2]) {
        const outcome =
          generation === 2 && roundKind === "all-failed"
            ? {
                slot: "codex[0]",
                state: "failed",
                cls: "timeout",
                reason: "timeout",
              }
            : { slot: "codex[0]", state: "done", text: "{}" };

        writeJson(
          path.join(dir, `gen-${generation}`, "slots/codex[0].json"),
          outcome
        );
      }

      const status = async () => {
        const result = await invoke(f, "report", "render");
        assert.equal(result.exit, 0, result.output.summary);

        return readJson(
          defined(result.output.path),
          withFields({ reviewFixes: listOf(withFields({ status: jsonText })) })
        ).reviewFixes[0]?.status;
      };

      assert.equal(await status(), "verified but not re-reviewed");

      if (roundKind === "unfinished") {
        fs.rmSync(path.join(f.session, ".state/worktrees/integration"), {
          recursive: true,
        });
        assert.equal(await status(), "not verified");
      }

      if (roundKind === "all-failed") {
        writeJson(path.join(dir, "gen-2/slots/codex[0].json"), {
          slot: "codex[0]",
          state: "done",
          text: "{}",
          responder: { slot: "codex[1]" },
        });
        assert.equal(await status(), "re-reviewed");

        // A reviewed commit that Git pruned proves no review, and the report still renders.
        const git = f.deps.run;
        f.deps.run = async (argv, options) => {
          if (argv[1] === "merge-base") {
            return {
              exit: 128,
              stdout: "",
              stderr: "fatal: Not a valid commit",
            };
          }

          return argv[1] === "rev-parse" && argv.includes("--verify")
            ? { exit: 1, stdout: "", stderr: "" }
            : await git(argv, options);
        };

        assert.equal(await status(), "not verified");
      }
    } finally {
      f.cleanup();
    }
  });
}

test("walkthrough reports coverage unreadable state and open slots beside review-fix records", async () => {
  const f = await fixture(1);

  try {
    await completeFixture(f);
    stubReviewFixGit(f);

    const reviewFix = {
      review: "code-integration",
      round: 1,
      generation: 1,
      findings: ["R1-F001"],
      from: "c".repeat(40),
    };

    await appendRecords(
      f.session,
      {
        kind: "integrate",
        by: "tool",
        data: {
          phase: "fix",
          commit: "d".repeat(40),
          reason: "repair accepted SHOULD",
          reviewFix,
        },
      },
      f.deps
    );

    const dir = path.join(f.session, ".state/reviews/code-integration/round-1");
    const slots = path.join(dir, "gen-1/slots");

    writeJson(path.join(dir, "round.json"), {
      round: 1,
      generation: 1,
      cap: 3,
      startSeq: 0,
      mode: "full",
      scope: "Full review",
      target: { base: "c".repeat(40), head: HEAD },
      spec: {
        path: path.join(f.root, "brief.spec.md"),
        hash: `sha256:${"a".repeat(64)}`,
      },
      roster: [
        { slot: "codex[0]", reserve: false },
        { slot: "opencode[1]", reserve: false },
      ],
    });
    writeJson(path.join(dir, "findings.json"), {
      review: "code-integration",
      round: 1,
      findings: [],
      failed: [],
    });
    writeJson(path.join(slots, "opencode[1].json"), {
      slot: "opencode[1]",
      state: "done",
      text: "{}",
    });
    writeJson(path.join(slots, "codex[0].json"), {
      slot: "codex[0]",
      state: "failed",
      cls: "timeout",
      reason: "slow",
    });

    const render = async () => {
      const result = await invoke(f, "report", "render");
      assert.equal(result.exit, 0, result.output.summary);

      return fs.readFileSync(
        path.join(f.session, "report.walkthrough.md"),
        "utf-8"
      );
    };

    // A failed slot file with no failure entry cannot be trusted, yet the report still renders.
    const unreadable = await render();
    assert.match(unreadable, /^- Coverage state unreadable$/mu);
    assert.match(unreadable, /R1-F001/u);
    writeJson(path.join(dir, "gen-1/attempts.json"), [
      { slot: "codex[0]", seq: 1, wholeTarget: true, outcome: "timeout" },
    ]);
    assert.match(await render(), /^- Open coverage slots: codex\[0\]$/mu);
  } finally {
    f.cleanup();
  }
});

test("report render shows runtime proof", async () => {
  const f = await fixture();

  try {
    await completeFixture(f);

    const add = async (data: JsonObject) =>
      await appendRecords(
        f.session,
        { kind: "integrate", by: "orchestrator", data },
        f.deps
      );

    const put = (relative: string, body: unknown) => {
      fs.mkdirSync(path.join(f.session, path.dirname(relative)), {
        recursive: true,
      });
      fs.writeFileSync(
        path.join(f.session, relative),
        typeof body === "string" ? body : JSON.stringify(body)
      );
    };

    put("verification/report.txt", "# Report\n");
    put("verification/proof.png", "png");
    put("verification/1/claims.json", {
      rows: [
        {
          id: "C1",
          req: "REQ-1",
          claim: "flow works",
          grade: "observed",
          action: "ran the flow",
          observed: "it worked",
          evidence: ["verification/proof.png"],
        },
      ],
    });
    put("verification/2/claims.json", {
      rows: [
        {
          id: "C2",
          req: "REQ-2",
          claim: "limited proof",
          grade: "not proved",
          reason: "no browser",
        },
      ],
    });

    await add({
      phase: "verification",
      cycle: 1,
      outcome: "proved",
      head: HEAD,
      reason: "exercised",
      open: [],
      report: "verification/report.txt",
      artifacts: ["verification/proof.png"],
      claims: ["verification/1/claims.json"],
      dirty: true,
    });
    const invokeResult = await invoke(f, "report", "render");

    assert.equal(invokeResult.exit, 0);

    const first = fs.readFileSync(
      path.join(f.session, "report.walkthrough.md"),
      "utf-8"
    );

    assert.ok(!first.includes("Not recorded."));
    // A record whose report lies outside its cycle folder stores no `reports`, so the view reads as before.
    assert.ok(!first.includes("- **Reports:**"));
    assert.ok(first.includes("- **Outcome:** proved"));
    assert.ok(
      first.includes(`- **HEAD:** \`${HEAD}\` plus uncommitted changes`)
    );
    assert.ok(first.includes("- **Reason:** exercised"));
    assert.ok(
      first.includes(
        "- **Report:** [verification/report.txt](verification/report.txt)"
      )
    );
    assert.ok(
      first.includes("- [verification/proof.png](verification/proof.png)")
    );
    assert.ok(
      first.includes(
        "| C1 | REQ-1 | flow works | observed | ran the flow → it worked | 1 | [proof.png](verification/proof.png) |  |"
      )
    );
    assert.ok(first.includes("- C1: ![proof.png](verification/proof.png)"));
    const cleanupCommit = "f".repeat(40);
    await add({
      phase: "test-cleanup",
      from: HEAD,
      fromTree: TREE,
      to: cleanupCommit,
      deleted: 1,
      merged: 0,
    });
    await add({ phase: "fix", commit: TREE, reason: "repair" });
    await add({
      phase: "verification",
      cycle: 2,
      outcome: "partial",
      head: TREE,
      reason: "limited",
      open: [],
      report: "verification/report.txt",
      claims: ["verification/2/claims.json"],
    });
    const invokeResult2 = await invoke(f, "report", "render");

    assert.equal(invokeResult2.exit, 0);

    const text = fs.readFileSync(
      path.join(f.session, "report.walkthrough.md"),
      "utf-8"
    );

    assert.ok(text.includes("- **Outcome:** partial"));
    assert.ok(!text.includes("- **Outcome:** proved"));
    assert.ok(text.includes(`- **HEAD:** \`${TREE}\``));
    assert.ok(text.includes("- **Reason:** limited"));
    assert.ok(
      text.includes(
        "- **Report:** [verification/report.txt](verification/report.txt)"
      )
    );
    assert.ok(
      text.indexOf(`- Fix \`${TREE}\`: repair — unaddressed`) >
        text.indexOf("<summary>Fixes & no-ops</summary>")
    );
    assert.ok(!text.includes("Unproved claims"));
    assert.ok(!text.includes(cleanupCommit));
  } finally {
    f.cleanup();
  }
});

test("report render lists every other report of the verification records once and the proof report only on its Report line", async () => {
  const f = await fixture();

  try {
    await completeFixture(f);

    for (const name of [
      "1/report.txt",
      "1/report-2.txt",
      "2/report.txt",
      "2/notes.txt",
    ]) {
      fs.mkdirSync(path.join(f.session, "verification", path.dirname(name)), {
        recursive: true,
      });
      fs.writeFileSync(
        path.join(f.session, "verification", name),
        "# Report\n"
      );
    }

    for (const cycle of [1, 2]) {
      fs.writeFileSync(
        path.join(f.session, "verification", String(cycle), "claims.json"),
        JSON.stringify({
          rows: [
            {
              id: `C${cycle}`,
              req: "REQ-1",
              claim: "limited proof",
              grade: "not proved",
              reason: "no browser",
            },
          ],
        })
      );

      // oxlint-disable-next-line eslint/no-await-in-loop -- records append in cycle order
      await appendRecords(
        f.session,
        {
          kind: "integrate",
          by: "orchestrator",
          data: {
            phase: "verification",
            cycle,
            head: HEAD,
            reason: `cycle ${cycle}`,
            open: [],
            report: `verification/${cycle}/report.txt`,
            claims: [`verification/${cycle}/claims.json`],
            ...(cycle === 2 && {
              reports: [
                "verification/1/report.txt",
                "verification/2/report.txt",
              ],
            }),
          },
        },
        f.deps
      );
    }

    const rendered = await invoke(f, "report", "render");
    assert.equal(rendered.exit, 0);

    const text = fs.readFileSync(
      path.join(f.session, "report.walkthrough.md"),
      "utf-8"
    );

    assert.ok(
      text.includes(
        [
          "- **Report:** [verification/2/report.txt](verification/2/report.txt)",
          "- **Reports:**",
          "  - [verification/1/report.txt](verification/1/report.txt)",
          "  - [verification/1/report-2.txt](verification/1/report-2.txt)",
        ].join("\n")
      ),
      text
    );
    assert.equal(text.split("[verification/2/report.txt]").length, 2);
    assert.equal(text.split("[verification/1/report.txt]").length, 2);
    assert.ok(!text.includes("notes.txt"));
  } finally {
    f.cleanup();
  }
});

test("report render reads integration proof past an other-target record", async () => {
  const f = await fixture();

  try {
    await completeFixture(f);

    const add = async (data: JsonObject) =>
      await appendRecords(
        f.session,
        { kind: "integrate", by: "orchestrator", data },
        f.deps
      );

    const put = (relative: string, body: string) => {
      fs.mkdirSync(path.join(f.session, path.dirname(relative)), {
        recursive: true,
      });
      fs.writeFileSync(path.join(f.session, relative), body);
    };

    put("verification/report.txt", "# Report\n");
    put("verification/proof.png", "png");
    put("verification/other.md", "# Named revision\n");
    put(
      "verification/1/claims.json",
      JSON.stringify({
        rows: [
          {
            id: "C1",
            req: "REQ-1",
            claim: "flow works",
            grade: "observed",
            action: "ran the flow",
            observed: "it worked",
            evidence: ["verification/proof.png"],
          },
        ],
      })
    );
    await add({
      phase: "verification",
      cycle: 1,
      outcome: "proved",
      head: HEAD,
      reason: "exercised",
      open: [],
      report: "verification/report.txt",
      artifacts: ["verification/proof.png"],
      claims: ["verification/1/claims.json"],
    });
    await add({ phase: "fix", commit: TREE, reason: "repair" });
    await add({
      phase: "verification",
      cycle: 2,
      outcome: "partial",
      head: TREE,
      reason: "named revision",
      open: ["2:V1"],
      report: "verification/other.md",
      target: "other",
    });
    const rendered = await invoke(f, "report", "render");

    assert.equal(rendered.exit, 0);

    const text = fs.readFileSync(
      path.join(f.session, "report.walkthrough.md"),
      "utf-8"
    );

    assert.ok(text.includes("- **Outcome:** proved"));
    assert.ok(text.includes(`- **HEAD:** \`${HEAD}\``));
    assert.ok(text.includes("- **Reason:** exercised"));
    assert.ok(
      text.includes(
        "- **Report:** [verification/report.txt](verification/report.txt)"
      )
    );
    assert.ok(
      text.includes("- [verification/proof.png](verification/proof.png)")
    );
    assert.ok(!text.includes("verification/other.md"));
    assert.ok(text.includes(`- Fix \`${TREE}\`: repair`));
  } finally {
    f.cleanup();
  }
});

test("report carries the cleanup counts into the walkthrough view", async () => {
  const f = await fixture();

  try {
    await completeFixture(f);

    const cleanupFrom = "d".repeat(40);
    const cleanupCommit = "f".repeat(40);

    await appendRecords(
      f.session,
      {
        kind: "integrate",
        by: "tool",
        data: {
          phase: "test-cleanup",
          from: cleanupFrom,
          fromTree: TREE,
          to: cleanupCommit,
          deleted: 1,
          merged: 0,
        },
      },
      f.deps
    );

    const invokeResult3 = await invoke(f, "report", "render");

    assert.equal(invokeResult3.exit, 0);

    const text = fs.readFileSync(
      path.join(f.session, "report.walkthrough.md"),
      "utf-8"
    );

    assert.ok(text.includes("- **Test cleanup:** deleted 1 · merged 0 tests"));
    assert.ok(!text.includes(cleanupFrom.slice(0, 12)));
  } finally {
    f.cleanup();
  }
});

test("reportFacts reports missing after a later failure on the same tree", async () => {
  const f = await fixture(1);

  try {
    fs.mkdirSync(path.join(f.session, ".state", "worktrees", "integration"), {
      recursive: true,
    });

    const state = {
      session: f.session,
      head: HEAD,
      tree: TREE,
      testedTree: TREE,
      // oxlint-disable-next-line anti-slop/require-safety-comment-for-type-assertion -- test fixture establishes this shape before the assertion
      changes: [] as { status: string; path: string }[],
      // oxlint-disable-next-line anti-slop/require-safety-comment-for-type-assertion -- test fixture establishes this shape before the assertion
      calls: [] as { argv: string[]; locked: boolean }[],
    };

    f.deps.run = fakeGit(state);
    await appendRecords(
      f.session,
      {
        kind: "integrate",
        by: "tool",
        key: "integrate:opened:report-strict",
        data: {
          phase: "opened",
          path: ".state/worktrees/integration",
          branch: "dispatch/test/integration",
          base: "c".repeat(40),
          dest: { path: f.root, branch: "main" },
        },
      },
      f.deps
    );

    await passPlanChecks(f, TREE);

    const [command] = loadPlan(
      foldLedger(f.session),
      readManifest(f.session)
    ).checks;

    const passed = await invoke(f, "report", "render");
    assert.equal(passed.exit, 0);
    assert.match(
      passed.output.summary,
      /SC verified 2, manual 0, waived 0, missing 0/u
    );

    await appendRecords(
      f.session,
      {
        kind: "evidence",
        by: "tool",
        key: "ev-sc1-fail",
        data: {
          command: defined(command),
          tree: TREE,
          clean: true,
          before: TREE,
          after: TREE,
          exit: 1,
          path: ".state/evidence/sc1-fail.json",
        },
      },
      f.deps
    );

    const failed = await invoke(f, "report", "render");
    assert.equal(failed.exit, 0);
    assert.match(
      failed.output.summary,
      /SC verified 0, manual 0, waived 0, missing 2/u
    );

    const walkthrough = fs.readFileSync(
      path.join(f.session, "report.walkthrough.md"),
      "utf-8"
    );

    assert.match(walkthrough, /- SC1 · No pass or waiver; see contract/u);
  } finally {
    f.cleanup();
  }
});

// The summary of a report rendered after one clean caller sync past a ruled inspection.
const summaryAfterCleanSync = async (changed: boolean) => {
  const merge = "d".repeat(40);
  const mergedTree = "e".repeat(40);

  const f = await fixture(
    1,
    planSource(1).replace(
      "(REQ-1 · check)",
      "(REQ-1 · inspect)\n  - Review: artifact: src/task-1.ts; scenario: read it; pass: it matches"
    )
  );

  try {
    fs.mkdirSync(path.join(f.session, ".state", "worktrees", "integration"), {
      recursive: true,
    });

    const state = {
      session: f.session,
      head: HEAD,
      tree: TREE,
      testedTree: TREE,
      // oxlint-disable-next-line anti-slop/require-safety-comment-for-type-assertion -- test fixture establishes this shape before the assertion
      changes: [] as { status: string; path: string }[],
      // oxlint-disable-next-line anti-slop/require-safety-comment-for-type-assertion -- test fixture establishes this shape before the assertion
      calls: [] as { argv: string[]; locked: boolean }[],
    };

    const base = fakeGit(state);

    const treeOfCommit = new Map([
      [HEAD, TREE],
      [merge, mergedTree],
    ]);

    // The preservation walk reads commit trees and the listing of the inspected file.
    f.deps.run = async (argv: string[]) => {
      const peeled = /^(?<cap1>[0-9a-f]{40})\^\{tree\}$/u.exec(argv[2] ?? "");

      if (argv[1] === "rev-parse" && peeled?.[1] !== undefined) {
        return gitOutput(`${treeOfCommit.get(peeled[1])}\n`);
      }

      if (argv[1] === "ls-tree") {
        const blob = changed && argv[4] === mergedTree ? "2" : "1";

        return gitOutput(`100644 blob ${blob.repeat(40)}\tsrc/task-1.ts\0`);
      }

      return await base(argv);
    };

    const append = async (
      kind: string,
      key: string,
      data: JsonObject,
      by = "tool"
    ) => await appendRecords(f.session, { kind, by, key, data }, f.deps);

    await append("integrate", "integrate:opened", {
      phase: "opened",
      path: ".state/worktrees/integration",
      branch: "dispatch/test/integration",
      base: "c".repeat(40),
      dest: { path: f.root, branch: "main" },
    });
    await append(
      "ruling",
      "inspection-1",
      {
        subject: "inspection:SC1",
        ruling: "met",
        rationale: "read src/task-1.ts",
      },
      "orchestrator"
    );
    await append("integrate", "integrate:synced", {
      phase: "synced",
      from: "c".repeat(40),
      to: "f".repeat(40),
      head: HEAD,
      merge,
    });
    state.head = merge;
    state.tree = mergedTree;
    state.testedTree = mergedTree;

    const rendered = await invoke(f, "report", "render");

    assert.equal(rendered.exit, 0);

    return {
      summary: rendered.output.summary,
      walkthrough: fs.readFileSync(
        path.join(f.session, "report.walkthrough.md"),
        "utf-8"
      ),
    };
  } finally {
    f.cleanup();
  }
};

test("report render counts an inspection that a clean sync preserved and asks again after a changed path", async () => {
  const preserved = await summaryAfterCleanSync(false);

  assert.match(
    preserved.summary,
    /SC verified 0, inspected 1, manual 0, waived 0, missing 1;/u
  );

  // The preserved inspection reads as inspected, never as a run command.
  assert.match(
    preserved.walkthrough,
    /^ {2}- Orchestrator inspection, no command run \(1\): `SC1`$/mu
  );
  assert.match(preserved.walkthrough, /^ {2}- Checks run \(0\): none$/mu);
  assert.doesNotMatch(preserved.walkthrough, /SC1 \(missing\)/u);

  const changed = await summaryAfterCleanSync(true);

  assert.match(
    changed.summary,
    /SC verified 0, manual 0, waived 0, missing 2;/u
  );
  assert.match(changed.walkthrough, /`SC1 \(missing\)`/u);
  assert.doesNotMatch(
    changed.walkthrough,
    /Orchestrator inspection, no command run/u
  );
});

// SECTION: proof section
type ProofFixture = Awaited<ReturnType<typeof fixture>>;

type Fixture = ReturnType<typeof sessionFixture>;

const SPEC = "docs/verified.spec.md";

// A spec needs REQ identifiers in sequence, so REQ-3 means three requirements.
const specSource = (count: number) =>
  [
    "# Spec",
    "",
    "> **Status:** draft",
    "",
    "## At a Glance",
    "- What: it works.",
    "## Intent & Problem",
    "- Users need it.",
    "## Background",
    "- Notes.",
    "## Requirements",
    ...Array.from({ length: count }, (_unused, index) => [
      `### REQ-${index + 1} — Title ${index + 1}`,
      "- Acceptance: it works.",
    ]).flat(),
    "## Non-goals",
    "- None.",
    "## Open Questions",
    "- None.",
    "## Decisions",
    "### DEC-1 — Choice",
    "- Choice: yes.",
    "## Constraints",
    "",
    "<details>",
    "<summary>Constraints</summary>",
    "",
    "- None.",
    "",
    "</details>",
    "",
    "## Discussion Record",
    "- None.",
    "",
  ].join("\n");

const putRoot = (f: Fixture, relative: string, body: string) => {
  const file = path.join(f.root, relative);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, body);
};

const putSession = (f: Fixture, relative: string, body: unknown = "x") => {
  const file = path.join(f.session, relative);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(
    file,
    typeof body === "string" ? body : JSON.stringify(body)
  );
};

const inspectedRow = (id: string, req: string, extra: JsonObject = {}) => ({
  id,
  req,
  claim: `claim ${id}`,
  grade: "inspected",
  source: ["docs/a.md"],
  ...extra,
});

const notProvedRow = (id: string, req: string, extra: JsonObject = {}) => ({
  id,
  req,
  claim: `claim ${id}`,
  grade: "not proved",
  reason: "declined by user",
  ...extra,
});

const observedRow = (id: string, req: string) => ({
  id,
  req,
  claim: `claim ${id}`,
  grade: "observed",
  action: "ran the flow",
  observed: "it worked",
  evidence: ["verification/proof.png"],
});

const CONCERN = {
  id: "C1",
  questions: "claim A2 cannot fail",
  evidence: "check.json shows it passes",
  alternative: "grade A2 against the exit code",
};

// The same ID with other text is a second concern; an identical repeat would be stored once.
const SECOND_CONCERN = { ...CONCERN, questions: "claim A3 cannot fail" };

// The record names the claims document of its cycle when one is given.
const addVerification = async (
  f: Fixture,
  cycle: number,
  document: JsonObject | undefined,
  data: JsonObject = {}
) => {
  if (document !== undefined) {
    putSession(f, `verification/${cycle}/claims.json`, document);
  }

  return await appendRecords(
    f.session,
    {
      kind: "integrate",
      by: "orchestrator",
      data: {
        phase: "verification",
        cycle,
        outcome: "partial",
        head: HEAD,
        reason: `cycle ${cycle} reason`,
        open: [],
        report: "verification/report.txt",
        ...(document !== undefined && {
          claims: [`verification/${cycle}/claims.json`],
        }),
        ...data,
      },
    },
    f.deps
  );
};

const addNoOp = async (f: Fixture, cycle: number, data: JsonObject = {}) =>
  await appendRecords(
    f.session,
    {
      kind: "integrate",
      by: "orchestrator",
      data: {
        phase: "verification",
        cycle,
        outcome: "no-op",
        head: HEAD,
        reason: `no verifier at cycle ${cycle}`,
        open: [],
        ...data,
      },
    },
    f.deps
  );

const addOther = async (
  f: Fixture,
  cycle: number,
  rows: JsonObject[] | undefined,
  data: JsonObject = {}
) =>
  rows === undefined
    ? await addNoOp(f, cycle, { target: "other", ...data })
    : await addVerification(f, cycle, { rows }, { target: "other", ...data });

const addRuling = async (
  f: Fixture,
  subject: string,
  value: string,
  rationale = "checked against the evidence"
) =>
  await appendRecords(
    f.session,
    {
      kind: "ruling",
      by: "orchestrator",
      key: `ruling:${subject}:${value}`,
      data: { subject, ruling: value, rationale },
    },
    f.deps
  );

// An append refuses these rows, so they are stored as an older toolkit stored them.
const seedRecord = (
  f: Fixture,
  row: { kind: string; key: string; data: JsonObject }
) => {
  const seq = foldLedger(f.session).lastSeq + 1;

  writeDb(f.session, (tx) => {
    insertLedgerRows(
      tx,
      seedRows([
        { ...row, seq, by: "orchestrator", at: "2026-01-01T00:00:00.000Z" },
      ])
    );
  });
};

// A value outside the ruling set cannot append.
const seedRuling = (f: Fixture, subject: string, value: string) => {
  seedRecord(f, {
    kind: "ruling",
    key: `ruling:${subject}:${value}`,
    data: {
      subject,
      ruling: value,
      rationale: "checked against the evidence",
    },
  });
};

// A spec path that is no readable file cannot append.
const seedMissingSpec = (f: Fixture, noOp: boolean) => {
  seedRecord(f, {
    kind: "integrate",
    key: "verification:missing-spec",
    data: {
      phase: "verification",
      cycle: 1,
      outcome: noOp ? "no-op" : "partial",
      head: HEAD,
      reason: "cycle 1 reason",
      open: [],
      spec: "missing.spec.md",
      ...(!noOp && {
        report: "verification/report.txt",
        rows: [inspectedRow("A1", "REQ-1", { cycle: 1, evidence: [] })],
      }),
    },
  });
};

const withProof = async (body: (f: ProofFixture) => Promise<void>) => {
  const f = await fixture();

  try {
    await completeFixture(f);
    putSession(f, "verification/report.txt", "# Report\n");
    putSession(f, "verification/proof.png", "png");
    await body(f);
  } finally {
    f.cleanup();
  }
};

const readOutput = (f: Fixture, name: string) => {
  const file = path.join(f.session, name);

  return fs.existsSync(file) ? fs.readFileSync(file, "utf-8") : undefined;
};

const renderReport = async (f: Fixture) => {
  const result = await invoke(f, "report", "render");
  assert.equal(result.exit, 0, result.output.summary);

  return {
    result,
    walkthrough: readOutput(f, "report.walkthrough.md"),
    summary: readOutput(f, "verification-summary.md"),
  };
};

const runtimeProofOf = (walkthrough: string | undefined) => {
  const text = defined(walkthrough);

  return text.slice(
    text.indexOf("## Verification & Runtime Proof"),
    text.indexOf("## Deviations & Follow-ups")
  );
};

const renderedProof = async (f: Fixture) => {
  const { walkthrough } = await renderReport(f);

  return runtimeProofOf(walkthrough);
};

const warningLines = (rendered: string) =>
  rendered
    .split("\n")
    .filter((entry) => entry.startsWith("- Warning: "))
    .map((entry) => entry.slice("- Warning: ".length));

test("report render proof section shows the latest table past a later no-op record and an other-tree record", async () => {
  await withProof(async (f) => {
    await addVerification(f, 1, {
      rows: [observedRow("A1", "REQ-1"), inspectedRow("A2", "REQ-3")],
      limits: ["no browser"],
    });
    await addVerification(f, 2, {
      rows: [notProvedRow("A2.1", "REQ-4")],
    });
    await addNoOp(f, 3);

    const proof = await renderedProof(f);

    assert.ok(proof.includes("- **Outcome:** partial (cycle 2)"), proof);
    assert.ok(!proof.includes("no-op (cycle"), proof);
    assert.ok(
      proof.includes(
        "| A1 | REQ-1 | claim A1 | observed | ran the flow → it worked | 1 | [proof.png](verification/proof.png) |  |"
      ),
      proof
    );
    assert.ok(
      proof.includes(
        "| A2 | REQ-3 | claim A2 | inspected |  | 1 |  | `docs/a.md` |"
      ),
      proof
    );
    assert.ok(
      proof.includes(
        "| A2.1 | REQ-4 | claim A2.1 | not proved | declined by user | 2 |  |  |"
      ),
      proof
    );
    assert.ok(proof.includes("- Limit, cycle 1: no browser"), proof);
    assert.ok(
      proof.includes("- No-op, cycle 3: no verifier at cycle 3"),
      proof
    );

    await addVerification(
      f,
      4,
      { rows: [observedRow("B1", "REQ-9")] },
      { target: "other", outcome: "proved", reason: "named revision" }
    );

    assert.equal(await renderedProof(f), proof);
  });
});

test("report render proof section marks no-op only and rowless records", async () => {
  await withProof(async (f) => {
    await addNoOp(f, 1);

    const noOp = await renderedProof(f);
    assert.ok(noOp.includes("- **Outcome:** no-op (cycle 1)"), noOp);
    assert.ok(noOp.includes("  - Runtime claims: none recorded\n"), noOp);
    assert.ok(!noOp.includes("No-op, cycle"), noOp);

    await addVerification(f, 2, undefined, { open: ["2:V1"] });

    const rowless = await renderedProof(f);
    assert.ok(rowless.includes("- **Outcome:** partial (cycle 2)"), rowless);
    assert.ok(rowless.includes("  - Runtime claims: none recorded\n"), rowless);
    assert.ok(
      warningLines(rowless).includes("cycle 2 holds no claim row of its own"),
      rowless
    );
  });
});

test("report render proof section keeps the report link and fix lines and groups artifact links in one details block", async () => {
  await withProof(async (f) => {
    putSession(f, "verification/2/a.json", "{}");
    await addVerification(
      f,
      1,
      { rows: [observedRow("A1", "REQ-1")] },
      { outcome: "proved", artifacts: ["verification/2/a.json"] }
    );
    await appendRecords(
      f.session,
      {
        kind: "integrate",
        by: "orchestrator",
        data: { phase: "fix", commit: TREE, reason: "repair" },
      },
      f.deps
    );

    const proof = await renderedProof(f);

    assert.ok(
      proof.includes(
        "- **Report:** [verification/report.txt](verification/report.txt)"
      ),
      proof
    );
    assert.ok(
      proof.includes(
        "<details>\n<summary>Artifacts (1)</summary>\n\n- [verification/2/a.json](verification/2/a.json)\n\n</details>"
      ),
      proof
    );
    assert.ok(proof.includes(`- Fix \`${TREE}\`: repair`), proof);
  });
});

// SECTION: proof warnings
test("report render proof warnings list gaps, a reported concern and concern rulings with dispositions", async () => {
  await withProof(async (f) => {
    putRoot(f, SPEC, specSource(3));
    await addVerification(
      f,
      1,
      {
        rows: [inspectedRow("A1", "REQ-1")],
        concerns: [CONCERN, SECOND_CONCERN],
      },
      { spec: SPEC }
    );
    await addRuling(f, "concern:1:C1", "deferred", "later");
    await addRuling(f, "concern:1:C1", "accepted", "agreed");
    seedRuling(f, "concern:1:C2", "unaffected");
    await addRuling(f, "concern:9:C1", "accepted");

    const proof = await renderedProof(f);

    assert.ok(
      proof.includes("- **Spec:** `docs/verified.spec.md` · sha256:"),
      proof
    );
    assert.deepEqual(warningLines(proof), [
      "REQ-2 has no row (gap)",
      "REQ-3 has no row (gap)",
      "concern 1:C2 reported as C1",
      "concern ruling unaffected on concern:1:C2 is not accepted, rejected, duplicate or deferred",
      "concern subject concern:9:C1 matches no stored concern",
    ]);

    const text =
      "claim A2 cannot fail. Evidence: check.json shows it passes. Alternative: grade A2 against the exit code.";

    assert.ok(
      proof.includes(`- C1 (cycle 1): ${text} Disposition: accepted — agreed`),
      proof
    );

    const second =
      "claim A3 cannot fail. Evidence: check.json shows it passes. Alternative: grade A2 against the exit code.";

    assert.ok(
      proof.includes(`  - C2 (cycle 1): ${second} Disposition: none`),
      proof
    );
  });
});

test("report render proof warnings keep an accepted disposition after a later unlisted ruling", async () => {
  await withProof(async (f) => {
    await addVerification(f, 1, {
      rows: [inspectedRow("A1", "REQ-1")],
      concerns: [CONCERN],
    });
    await addRuling(f, "concern:1:C1", "accepted", "agreed");
    seedRuling(f, "concern:1:C1", "unaffected");

    const proof = await renderedProof(f);

    assert.ok(proof.includes("Disposition: accepted — agreed"), proof);
    assert.deepEqual(warningLines(proof), [
      "no spec named; REQ gaps not computed",
      "concern ruling unaffected on concern:1:C1 is not accepted, rejected, duplicate or deferred",
    ]);
  });
});

test("report render proof warnings name each spec form and stay silent for a no-op record that stores a spec hash only", async () => {
  const warningsOf = async (data: JsonObject, noOp = false) => {
    let warnings: string[] = [];

    await withProof(async (f) => {
      putRoot(f, SPEC, specSource(1));

      await (noOp
        ? addNoOp(f, 1, data)
        : addVerification(f, 1, { rows: [inspectedRow("A1", "REQ-1")] }, data));

      warnings = warningLines(await renderedProof(f));
    });

    return warnings;
  };

  assert.deepEqual(await warningsOf({}), [
    "no spec named; REQ gaps not computed",
  ]);
  assert.deepEqual(await warningsOf({ spec: SPEC }), []);
  assert.deepEqual(await warningsOf({ spec: "brief.spec.md" }), [
    "spec brief.spec.md has no readable REQ list; REQ gaps not computed",
  ]);
  assert.deepEqual(await warningsOf({ spec: "brief.spec.md" }, true), []);
  assert.deepEqual(await warningsOf({}, true), [
    "no spec named; REQ gaps not computed",
  ]);

  for (const noOp of [false, true]) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
    await withProof(async (f) => {
      seedMissingSpec(f, noOp);

      assert.deepEqual(warningLines(await renderedProof(f)), [
        "spec missing.spec.md cannot be read; REQ gaps not computed",
      ]);
    });
  }
});

test("report render proof warnings judge concern rulings per output and join concerns of either target", async () => {
  await withProof(async (f) => {
    await addVerification(f, 1, {
      rows: [inspectedRow("A1", "REQ-1")],
      concerns: [CONCERN],
    });
    await addVerification(
      f,
      3,
      {
        rows: [inspectedRow("B2", "REQ-1")],
        concerns: [CONCERN, SECOND_CONCERN],
      },
      { target: "other" }
    );
    await addOther(f, 4, [inspectedRow("B3", "REQ-1")]);
    seedRuling(f, "concern:1:C1", "unaffected");
    seedRuling(f, "concern:3:C1", "unaffected");
    await addRuling(f, "concern:3:C2", "accepted", "agreed");
    await addRuling(f, "concern:8:C1", "accepted");

    const { walkthrough, summary } = await renderReport(f);

    // A concern of either target is not unmatched in any output; an unlisted value warns only in the output of the kind that stores the concern.
    assert.deepEqual(warningLines(runtimeProofOf(walkthrough)), [
      "no spec named; REQ gaps not computed",
      "concern ruling unaffected on concern:1:C1 is not accepted, rejected, duplicate or deferred",
      "concern subject concern:8:C1 matches no stored concern",
    ]);
    // The concerns sit in an older record of the kind that the latest record does not show.
    assert.deepEqual(warningLines(defined(summary)), [
      "no spec named; REQ gaps not computed",
      "concern 3:C2 reported as C1",
      "concern ruling unaffected on concern:3:C1 is not accepted, rejected, duplicate or deferred",
      "concern subject concern:8:C1 matches no stored concern",
    ]);
  });
});

// SECTION: late fixes
const addFix = async (f: Fixture, commit: string, reason: string) =>
  await appendRecords(
    f.session,
    {
      kind: "integrate",
      by: "orchestrator",
      data: { phase: "fix", commit, reason },
    },
    f.deps
  );

const fixLines = (proof: string) =>
  proof.split("\n").filter((entry) => entry.startsWith("- Fix "));

const LATE = {
  before: "1",
  rechecked: "2",
  unaffected: "3",
  open: "4",
  repair: "5",
};

const lateCommit = (name: keyof typeof LATE) => LATE[name].repeat(40);

test("report render late fix lines show re-checked, unaffected and unaddressed states", async () => {
  await withProof(async (f) => {
    await addFix(f, lateCommit("before"), "before the first proof");
    await addVerification(
      f,
      1,
      { rows: [inspectedRow("A1", "REQ-1")] },
      { head: lateCommit("before") }
    );
    await addFix(f, lateCommit("rechecked"), "repair a");
    await addFix(f, lateCommit("unaffected"), "repair b");
    await addFix(f, lateCommit("open"), "repair c");
    await addRuling(
      f,
      `late-fix:${lateCommit("unaffected")}`,
      "unaffected",
      "docs only [x](https://example.com) | cell"
    );
    await addVerification(
      f,
      2,
      { rows: [inspectedRow("B1", "REQ-1")] },
      { covers: [lateCommit("rechecked")] }
    );

    const proof = await renderedProof(f);

    // An unaddressed fix leads the Fixes & no-ops fold, ahead of the settled ones.
    assert.deepEqual(fixLines(proof), [
      `- Fix \`${lateCommit("open")}\`: repair c — unaddressed`,
      `- Fix \`${lateCommit("rechecked")}\`: repair a — re-checked in cycle 2`,
      `- Fix \`${lateCommit("unaffected")}\`: repair b — unaffected: docs only ${String.raw`\[x\]`}(https://example.com) | cell`,
    ]);
    assert.ok(!proof.includes(lateCommit("before")), proof);
  });
});

test("report render proof links the report that each record names", async () => {
  await withProof(async (f) => {
    putSession(f, "verification/1/report.txt", "# Cycle 1\n");
    putSession(f, "verification/2/report.txt", "# Cycle 2\n");

    await addVerification(
      f,
      1,
      { rows: [inspectedRow("A1", "REQ-1")] },
      { report: "verification/1/report.txt" }
    );
    await addVerification(
      f,
      2,
      { rows: [inspectedRow("A2", "REQ-1")] },
      { report: "verification/2/report.txt" }
    );

    const proof = await renderedProof(f);

    for (const entry of [
      "- **Report:** [verification/2/report.txt](verification/2/report.txt)",
      "  - [verification/1/report.txt](verification/1/report.txt)",
    ]) {
      assert.ok(proof.includes(entry), `${entry}\n${proof}`);
    }
  });
});

test("report render proof names an open re-check until a ruling on every late fix closes it", async () => {
  await withProof(async (f) => {
    await addVerification(f, 1, { rows: [inspectedRow("A1", "REQ-1")] });
    await addFix(f, lateCommit("repair"), "repair");
    await appendRecords(
      f.session,
      {
        kind: "integrate",
        by: "orchestrator",
        data: {
          phase: "verification-recheck",
          cycle: 2,
          head: HEAD,
          reason: "repair touched proved behaviour",
        },
      },
      f.deps
    );

    const open = await renderedProof(f);

    assert.ok(
      open.includes(
        `- **Re-check open:**\n  - cycle 2 at \`${HEAD}\`: repair touched proved behaviour`
      ),
      open
    );

    await addRuling(
      f,
      `late-fix:${lateCommit("repair")}`,
      "unaffected",
      "docs only"
    );

    const closed = await renderedProof(f);

    assert.ok(!closed.includes("Re-check open"), closed);
  });
});

test("report render late fix lines start at the proof record, not at a no-op record", async () => {
  await withProof(async (f) => {
    await addNoOp(f, 1);
    await addFix(f, lateCommit("before"), "between the no-op and the proof");
    await addVerification(
      f,
      2,
      { rows: [inspectedRow("A1", "REQ-1")] },
      { head: lateCommit("before") }
    );

    assert.deepEqual(fixLines(await renderedProof(f)), []);
  });

  await withProof(async (f) => {
    await addNoOp(f, 1);
    await addFix(f, lateCommit("open"), "after a history of no-op records");

    assert.deepEqual(fixLines(await renderedProof(f)), [
      `- Fix \`${lateCommit("open")}\`: after a history of no-op records — unaddressed`,
    ]);
  });
});

test("report render late fix warnings join the proof section of their kind", async () => {
  await withProof(async (f) => {
    await addVerification(f, 1, { rows: [inspectedRow("A1", "REQ-1")] });
    await addFix(f, lateCommit("rechecked"), "repair a");
    await addVerification(
      f,
      2,
      { rows: [inspectedRow("B1", "REQ-1")] },
      { covers: [lateCommit("open")] }
    );
    await addRuling(f, `late-fix:${lateCommit("before")}`, "unaffected");
    await addRuling(f, `late-fix:${lateCommit("rechecked")}`, "accepted");
    await addOther(f, 3, [inspectedRow("C1", "REQ-1")], {
      covers: [lateCommit("rechecked")],
    });

    const { walkthrough, summary } = await renderReport(f);
    const proof = runtimeProofOf(walkthrough);

    assert.deepEqual(warningLines(proof), [
      "no spec named; REQ gaps not computed",
      `covers ${lateCommit("open")} in cycle 2 matches no late fix`,
      `late-fix subject late-fix:${lateCommit("before")} matches no late fix`,
      `late-fix ruling accepted on late-fix:${lateCommit("rechecked")} is not unaffected`,
    ]);
    assert.deepEqual(warningLines(defined(summary)), [
      "no spec named; REQ gaps not computed",
      "covers in cycle 3 re-checks nothing (record of another tree)",
    ]);
    assert.deepEqual(fixLines(defined(summary)), []);
  });
});

// SECTION: cycle metrics
const CLOCK_ORIGIN = Date.UTC(2026, 0, 1);

let briefCount = 0;

// Ledger records take their time from the fixture clock.
const atSecond = (f: Fixture, seconds: number) => {
  f.deps.clock = () => CLOCK_ORIGIN + seconds * 1000;
};

// One record lists every brief rendered by one call (`count` briefs).
const addBrief = async (
  f: Fixture,
  cycle: number,
  seconds: number,
  count = 1
) => {
  atSecond(f, seconds);

  const briefs = Array.from({ length: count }, () => {
    briefCount += 1;

    return `.state/briefs/verifier-${briefCount}.md`;
  });

  return await appendRecords(
    f.session,
    {
      kind: "integrate",
      by: "tool",
      key: `verification-brief:${cycle}:${path.basename(defined(briefs[0]))}`,
      data: { phase: "verification-brief", cycle, briefs },
    },
    f.deps
  );
};

const cycleLines = (rendered: string) => {
  const lines = rendered.split("\n");
  const start = lines.indexOf("- **Cycles:**");

  if (start === -1) {
    return [];
  }

  const rest = lines.slice(start + 1);
  const end = rest.findIndex((entry) => !entry.startsWith("  - "));

  return rest
    .slice(0, end === -1 ? undefined : end)
    .map((entry) => entry.slice(4));
};

test("cycle metrics: report render lists each cycle's wall clock, verifiers and briefs, a relaunch adding briefs", async () => {
  await withProof(async (f) => {
    await addBrief(f, 1, 0);
    atSecond(f, 65);
    await addVerification(f, 1, { rows: [inspectedRow("A1", "REQ-1")] });
    await addBrief(f, 2, 100);
    await addBrief(f, 2, 200);
    atSecond(f, 100 + 724);
    await addVerification(f, 2, { rows: [inspectedRow("A2", "REQ-1")] });

    const proof = await renderedProof(f);

    assert.deepEqual(cycleLines(proof), [
      "cycle 1: 1m 5s · reports returned 1 · briefs rendered 1",
      "cycle 2: 12m 4s · reports returned 1 · briefs rendered 2",
    ]);
    assert.ok(
      proof.indexOf("<summary>Run metadata</summary>") <
        proof.indexOf("- **Cycles:**"),
      proof
    );
  });
});

test("cycle metrics: a cycle counts one report per returned claims file and one brief per rendered brief", async () => {
  await withProof(async (f) => {
    await addBrief(f, 1, 0, 3);
    atSecond(f, 90);

    const files = ["claims.json", "claims-2.json", "claims-3.json"].map(
      (name) => `verification/1/${name}`
    );

    for (const [index, file] of files.entries()) {
      putSession(f, file, {
        rows: [inspectedRow(`A${index + 1}`, "REQ-1")],
      });
    }

    await addVerification(f, 1, undefined, { claims: files });

    const proof = await renderedProof(f);

    assert.deepEqual(cycleLines(proof), [
      "cycle 1: 1m 30s · reports returned 3 · briefs rendered 3",
    ]);
  });
});

test("cycle metrics: report render names a no-op cycle, a claims file without a brief record and a pending re-check", async () => {
  await withProof(async (f) => {
    atSecond(f, 10);
    await addNoOp(f, 1);
    atSecond(f, 20);
    await addVerification(f, 2, { rows: [inspectedRow("A1", "REQ-1")] });
    atSecond(f, 30);
    await addVerification(f, 3, undefined, { open: ["3:V1"] });
    await appendRecords(
      f.session,
      {
        kind: "integrate",
        by: "orchestrator",
        data: {
          phase: "verification-recheck",
          cycle: 3,
          head: HEAD,
          reason: "repair touched proved behaviour",
        },
      },
      f.deps
    );
    await addBrief(f, 3, 40);

    const proof = await renderedProof(f);

    assert.deepEqual(cycleLines(proof), [
      "cycle 1: no verifier launched · reports returned 0 · briefs rendered 0",
      "cycle 2: start not recorded · reports returned 1 · briefs rendered 0",
      "cycle 3: pending · reports returned 0 · briefs rendered 1",
    ]);
    assert.ok(
      !warningLines(proof).some((entry) => entry.includes("brief cycle")),
      proof
    );
  });
});

test("cycle metrics: a brief cycle with no verification record warns without a Cycles line", async () => {
  await withProof(async (f) => {
    await addBrief(f, 1, 0);
    atSecond(f, 30);
    await addVerification(f, 1, { rows: [inspectedRow("A1", "REQ-1")] });
    await addBrief(f, 2, 60);

    const proof = await renderedProof(f);

    assert.deepEqual(cycleLines(proof), [
      "cycle 1: 30s · reports returned 1 · briefs rendered 1",
    ]);
    assert.ok(
      warningLines(proof).includes("brief cycle 2 has no verification record"),
      proof
    );
  });
});

test("cycle metrics: the only cycle pending renders Not recorded", async () => {
  await withProof(async (f) => {
    await addBrief(f, 1, 0);

    const { walkthrough } = await renderReport(f);

    assert.match(
      defined(walkthrough),
      /- \*\*Runtime proof:\*\* Not recorded\./u
    );
  });
});

test("cycle metrics: the summary of records of another tree lists only its own cycles", async () => {
  await withProof(async (f) => {
    await addBrief(f, 1, 0);
    atSecond(f, 20);
    await addVerification(f, 1, { rows: [inspectedRow("A1", "REQ-1")] });
    await addBrief(f, 2, 30);
    atSecond(f, 90);
    await addOther(f, 2, [inspectedRow("C1", "REQ-1")]);

    const { summary, walkthrough } = await renderReport(f);

    assert.deepEqual(cycleLines(defined(summary)), [
      "cycle 2: 1m 0s · reports returned 1 · briefs rendered 1",
    ]);
    assert.deepEqual(cycleLines(runtimeProofOf(walkthrough)), [
      "cycle 1: 20s · reports returned 1 · briefs rendered 1",
    ]);
  });
});

// SECTION: standalone summary
const unboundFixture = async (bind?: JsonObject) => {
  const f = sessionFixture({ memory: true });
  const skillRoot = path.join(f.root, "isolated-skill");
  fs.mkdirSync(skillRoot);
  f.deps.skillRoot = skillRoot;
  putSession(f, "verification/report.txt", "# Report\n");
  putSession(f, "verification/proof.png", "png");

  if (bind !== undefined) {
    // A bind record names contained existing files.
    for (const named of Object.values(bind)) {
      if (typeof named === "string") {
        putRoot(f, named, "# Named\n");
      }
    }

    await appendRecords(
      f.session,
      { kind: "bind", by: "tool", key: "bind:unbound", data: bind },
      f.deps
    );
  }

  return f;
};

// Every relative destination in the file must resolve to an existing file from the session root.
const assertLinksResolve = (f: Fixture, text: string) => {
  const destinations = [
    ...text.matchAll(/\]\((?<destination>[^)\s]+)\)/gu),
  ].map((match) => defined(match.groups?.["destination"]));

  assert.ok(destinations.length > 0);

  for (const destination of destinations) {
    if (!destination.startsWith("https://")) {
      const relative = destination.split("/").map(decodeURIComponent);

      assert.ok(
        fs.existsSync(path.join(f.session, ...relative)),
        `dangling ${destination}`
      );
    }
  }
};

test("report render standalone summary writes only the summary without a bound plan", async () => {
  const f = await unboundFixture();

  try {
    await addOther(f, 1, [observedRow("A1", "REQ-1")], {
      outcome: "proved",
      artifacts: ["verification/proof.png"],
    });

    const result = await invoke(f, "report", "render");
    assert.equal(result.exit, 0, result.output.summary);
    assert.deepEqual(
      readJson(
        defined(result.output.path),
        withFields({
          path: jsonText,
          target: jsonText,
          cycle: numeric,
          outcome: jsonText,
        })
      ),
      {
        path: "verification-summary.md",
        target: "other",
        cycle: 1,
        outcome: "proved",
      }
    );

    const summary = defined(readOutput(f, "verification-summary.md"));

    assert.ok(
      summary.startsWith(
        "# Verification summary\n\n- **Target:** other tree (working tree or named revision)\n"
      ),
      summary
    );
    assert.ok(
      summary.includes(
        "| A1 | REQ-1 | claim A1 | observed | ran the flow → it worked | 1 | [proof.png](verification/proof.png) |  |"
      ),
      summary
    );
    assert.ok(
      summary.includes("- A1: ![proof.png](verification/proof.png)"),
      summary
    );
    // Another tree's record carries no plan checks, so the summary names no automated check.
    assert.doesNotMatch(summary, /Checks run|Declared but not run/u);
    assert.ok(
      summary.includes(
        "- **Report:** [verification/report.txt](verification/report.txt)"
      ),
      summary
    );
    assertLinksResolve(f, summary);
    assert.deepEqual(
      fs
        .readdirSync(f.session)
        .filter((name) => name.endsWith(".walkthrough.md")),
      []
    );
  } finally {
    f.cleanup();
  }
});

test("report render standalone summary lists later no-op records and shows a lone no-op without rows", async () => {
  const f = await unboundFixture();

  try {
    await addOther(f, 1, undefined, { reason: "no launch" });
    await invoke(f, "report", "render");

    const only = defined(readOutput(f, "verification-summary.md"));
    assert.ok(only.includes("- **Outcome:** no-op (cycle 1)"), only);
    assert.ok(only.includes("  - Runtime claims: none recorded\n"), only);
    assert.ok(!only.includes("No-op, cycle"), only);

    await addOther(f, 2, [inspectedRow("A1", "REQ-1")]);
    await addOther(f, 3, undefined, { reason: "skipped again" });
    await invoke(f, "report", "render");

    const later = defined(readOutput(f, "verification-summary.md"));
    assert.ok(later.includes("- **Outcome:** partial (cycle 2)"), later);
    assert.ok(later.includes("| A1 | REQ-1 | claim A1 |"), later);
    assert.ok(later.includes("- No-op, cycle 3: skipped again"), later);
  } finally {
    f.cleanup();
  }
});

test("report render standalone summary refuses without a bound plan and without a record of another tree", async () => {
  for (const withRecord of [false, true]) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
    const f = await unboundFixture();

    try {
      if (withRecord) {
        // A record without a target reads as an integration record and gives no summary.
        // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
        await addVerification(f, 1, { rows: [inspectedRow("A1", "REQ-1")] });
      }

      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
      const result = await invoke(f, "report", "render");
      assert.equal(result.exit, 4);
      assert.equal(result.output.reason, "lint-errors");
      assert.match(
        result.output.summary,
        // NOTE: parity: report.ts emits this refusal summary that toolkit.md documents.
        /No bound plan and no verification record of another tree/u
      );
      assert.equal(readOutput(f, "verification-summary.md"), undefined);
    } finally {
      f.cleanup();
    }
  }
});

test("report render standalone summary treats a bind record without a plan as unbound", async () => {
  const f = await unboundFixture({
    spec: "brief.spec.md",
    design: "brief.design.md",
  });

  try {
    await addOther(f, 1, [inspectedRow("A1", "REQ-1")]);

    const result = await invoke(f, "report", "render");
    assert.equal(result.exit, 0, result.output.summary);
    assert.ok(
      defined(readOutput(f, "verification-summary.md")).includes("| A1 |")
    );
  } finally {
    f.cleanup();
  }
});

test("report render standalone summary writes both outputs in a bound session and returns summaryPath only with an other-tree record", async () => {
  await withProof(async (f) => {
    await addVerification(
      f,
      1,
      { rows: [observedRow("A1", "REQ-1")] },
      { outcome: "proved" }
    );

    const without = await renderReport(f);
    assert.equal(without.summary, undefined);
    assert.equal(
      "summaryPath" in
        readJson(defined(without.result.output.path), withFields({})),
      false
    );

    await addOther(f, 2, [inspectedRow("B1", "REQ-2")], { reason: "named" });

    const { result, walkthrough, summary } = await renderReport(f);
    assert.ok(defined(walkthrough).includes("| A1 | REQ-1 |"));
    assert.ok(!defined(walkthrough).includes("| B1 |"));
    assert.ok(defined(summary).includes("| B1 | REQ-2 |"));
    assert.ok(!defined(summary).includes("| A1 |"));
    // The plan's checks never leak into another tree's summary.
    assert.doesNotMatch(defined(summary), /Checks run|Declared but not run/u);
    assert.match(defined(walkthrough), /^ {2}- Checks run \(\d+\)/mu);
    assert.equal(
      readJson(
        defined(result.output.path),
        withFields({ summaryPath: jsonText })
      ).summaryPath,
      "verification-summary.md"
    );
  });
});

test("report render standalone summary returns its write fault after the walkthrough and rewrites both on the next run", async () => {
  await withProof(async (f) => {
    await addOther(f, 1, [inspectedRow("B1", "REQ-2")]);

    const target = path.join(f.session, "verification-summary.md");
    fs.mkdirSync(target);

    const failed = await invoke(f, "report", "render");
    assert.notEqual(failed.exit, 0);
    assert.ok(
      defined(readOutput(f, "report.walkthrough.md")).includes(
        "## Verification & Runtime Proof"
      )
    );

    fs.rmSync(target, { recursive: true });
    fs.rmSync(path.join(f.session, "report.walkthrough.md"));

    const { walkthrough, summary } = await renderReport(f);
    assert.ok(defined(walkthrough).includes("## Verification & Runtime Proof"));
    assert.ok(defined(summary).includes("| B1 | REQ-2 |"));
  });
});
