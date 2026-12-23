import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";

import { writeDb } from "../../../skills/dispatch/scripts/lib/session-db.ts";
import { readManifest } from "../../../skills/dispatch/scripts/lib/session.ts";
import { main } from "../../../skills/dispatch/scripts/toolkit/cli.ts";
import { loadRejections } from "../../../skills/dispatch/scripts/toolkit/confirmations.ts";
import { stableValue } from "../../../skills/dispatch/scripts/toolkit/domain/stable-value.ts";
import {
  currentHashes,
  foldLedger,
} from "../../../skills/dispatch/scripts/toolkit/ledger.ts";
import { loadPlan } from "../../../skills/dispatch/scripts/toolkit/plan-view.ts";
import { latest } from "../../../skills/dispatch/scripts/toolkit/records.ts";
import {
  defined,
  flag,
  jsonObject,
  nullable,
  optional,
  parseJson,
  readJson,
  text,
  withFields,
} from "../../helpers/guards.ts";
import type { JsonObject } from "../../helpers/guards.ts";
import { fakeGit } from "./helpers/fake-git.ts";
import type { FakeGitState } from "./helpers/fake-git.ts";
import { sessionFixture, skipLowApproval } from "./helpers/session.ts";
import { specSource } from "./helpers/spec.ts";

const HEAD_A = "a".repeat(40);
const TREE_A = "b".repeat(40);
const HEAD_B = "c".repeat(40);
const TREE_B = "d".repeat(40);
const DIRTY_TREE = "e".repeat(40);

const planSource = (count = 4, risk?: string) => {
  const ids = Array.from({ length: count }, (_, index) => `SC${index + 1}`);

  const lines = [
    "# Report fixture",
    "",
    ...(risk === undefined
      ? []
      : [
          `> **Parent:** \`brief.spec.md\` · sha256:${"a".repeat(64)}`,
          "> **Decide:** none",
          `> **Risk:** ${risk} — completion gate fixture`,
          "> **Scope:** report tests",
          "",
        ]),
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

let eventNumber = 0;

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
        reason: optional(text),
        summary: text,
        path: nullable(text),
      })
    ),
  };
};

async function append(
  f: ReturnType<typeof sessionFixture>,
  record: JsonObject
) {
  const file = f.artifact(
    `event-${(eventNumber += 1)}.json`,
    JSON.stringify(record)
  );

  const result = await invoke(f, "ledger", "append", file);
  assert.equal(result.exit, 0, result.output.summary);

  return result.output;
}

const fixture = async (
  count = 4,
  risk?: string,
  source = planSource(count, risk)
) => {
  const f = sessionFixture({ memory: true });
  const skillRoot = path.join(f.root, "isolated-skill");
  fs.mkdirSync(skillRoot);
  fs.writeFileSync(
    path.join(skillRoot, "config.local.jsonc"),
    '{"diagnostics": false}\n'
  );
  f.deps.skillRoot = skillRoot;
  f.artifact("brief.spec.md", specSource());
  f.artifact("report.plan.md", source);
  await append(f, {
    kind: "bind",
    by: "tool",
    key: `bind:${(eventNumber += 1)}`,
    data: { spec: "brief.spec.md", plan: "report.plan.md" },
  });

  return { ...f, skillRoot };
};

const integrate = async (
  f: ReturnType<typeof sessionFixture>,
  state: FakeGitState,
  dest?: { path: string; branch: string }
) => {
  const target = dest ?? { path: f.root, branch: "main" };
  const worktree = path.join(f.session, ".state", "worktrees", "integration");
  fs.mkdirSync(worktree, { recursive: true });
  state.session = f.session;
  f.deps.run = fakeGit(state);
  await append(f, {
    kind: "integrate",
    by: "tool",
    key: `integrate:opened:${(eventNumber += 1)}`,
    data: {
      phase: "opened",
      path: ".state/worktrees/integration",
      branch: "dispatch/test/integration",
      base: "f".repeat(40),
      dest: target,
    },
  });

  return worktree;
};

const evidence = async (
  f: ReturnType<typeof sessionFixture>,
  command: string,
  tree: string,
  exit = 0
) => {
  const data = {
    command,
    tree,
    clean: true,
    before: tree,
    after: tree,
    exit,
  };

  const digest = crypto
    .createHash("sha256")
    .update(stableValue(data))
    .digest("hex");

  const evidencePath = `.state/evidence/${digest}.json`;
  const evidenceFile = path.join(f.session, evidencePath);
  fs.mkdirSync(path.dirname(evidenceFile), { recursive: true });
  fs.writeFileSync(evidenceFile, JSON.stringify(data));
  await append(f, {
    kind: "evidence",
    by: "tool",
    key: `evidence:${digest}`,
    data: { ...data, path: evidencePath },
  });

  return evidencePath;
};

/** One run of the plan commands (all by default) on `tree`; `exits` gives a command its failing exit. */
const evidenceForPlan = async (
  f: ReturnType<typeof sessionFixture>,
  tree: string,
  commands?: string[],
  exits: Record<string, number> = {}
) => {
  const plan = loadPlan(foldLedger(f.session), readManifest(f.session));

  const paths = new Map<string, string>();

  for (const command of plan.checks) {
    if (commands && !commands.includes(command)) {
      continue;
    }

    paths.set(
      command,
      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
      await evidence(f, command, tree, exits[command] ?? 0)
    );
  }

  return paths;
};

const gitState = (
  session: string,
  head = HEAD_A,
  tree = TREE_A,
  testedTree = tree
): FakeGitState => ({
  session,
  head,
  tree,
  testedTree,
  changes: [],
  calls: [],
});

const deliver = async (
  f: ReturnType<typeof sessionFixture>,
  head: string,
  dest?: { path: string; branch: string }
) => {
  const target = dest ?? { path: f.root, branch: "main" };
  await append(f, {
    kind: "integrate",
    by: "tool",
    key: `integrate:delivered:${(eventNumber += 1)}`,
    data: {
      phase: "delivered",
      dest: target,
      from: head,
      source: head,
      noop: true,
    },
  });
};

test("review tool rows do not complete a report, while manual evidence does", async () => {
  const source = planSource(1).replace(
    "(REQ-1 · check)",
    "(REQ-1 · review)\n  - Review: artifact: src/task-1.ts; scenario: inspect the delivered source; pass: the user records review evidence"
  );

  const f = await fixture(1, undefined, source);

  try {
    await integrate(f, gitState(f.session));
    await evidenceForPlan(f, TREE_A);
    await deliver(f, HEAD_A);

    const rendered = await invoke(f, "report", "render");
    assert.match(
      rendered.output.summary,
      /SC verified 1, manual 0, waived 0, missing 1/u
    );
    const blocked = await invoke(f, "report", "complete");
    assert.equal(blocked.output.reason, "criteria-unmet");

    await append(f, {
      kind: "manual-complete",
      by: "user",
      quote: "I reviewed the delivered source against the scenario.",
      data: { criterion: "SC1", evidence: "manual/SC1-review.md" },
    });
    const invokeResult = await invoke(f, "report", "complete");

    assert.equal(invokeResult.exit, 0);
  } finally {
    f.cleanup();
  }
});

const inspectSource = () =>
  planSource(1).replace(
    "(REQ-1 · check)",
    [
      "(REQ-1 · inspect)",
      "  - Review: artifact: src/task-1.ts; scenario: read the delivered source; pass: the source matches the outcome",
    ].join("\n")
  );

const rulingRecord = (data: JsonObject): JsonObject => ({
  kind: "ruling",
  by: "orchestrator",
  key: `ruling:${(eventNumber += 1)}`,
  data,
});

test("an inspection ruling on the delivered tree completes the report while an orchestrator manual-complete is refused", async () => {
  const f = await fixture(1, undefined, inspectSource());

  try {
    await integrate(f, gitState(f.session));
    await evidenceForPlan(f, TREE_A);
    await deliver(f, HEAD_A);

    const blocked = await invoke(f, "report", "complete");
    assert.equal(blocked.output.reason, "criteria-unmet");

    f.lines.splice(0);

    const refused = await invoke(
      f,
      "ledger",
      "append",
      f.artifact(
        "manual.json",
        JSON.stringify({
          kind: "manual-complete",
          by: "orchestrator",
          key: "manual:orchestrator",
          data: { criterion: "SC1", evidence: "manual/SC1.md" },
        })
      )
    );

    assert.equal(refused.output.reason, "user-only");

    const stillBlocked = await invoke(f, "report", "complete");
    assert.equal(stillBlocked.output.reason, "criteria-unmet");

    await append(
      f,
      rulingRecord({
        subject: "inspection:SC1",
        ruling: "met",
        rationale: "read src/task-1.ts against the scenario",
      })
    );

    const rendered = await invoke(f, "report", "render");

    assert.match(
      rendered.output.summary,
      /SC verified 1, inspected 1, manual 0, waived 0, missing 0/u
    );

    const completed = await invoke(f, "report", "complete");
    assert.equal(completed.exit, 0);
  } finally {
    f.cleanup();
  }
});

test("an inspection ruling on an older tree leaves the report incomplete until re-inspected", async () => {
  const f = await fixture(1, undefined, inspectSource());

  try {
    const state = gitState(f.session);
    await integrate(f, state);
    await evidenceForPlan(f, TREE_A);
    await append(
      f,
      rulingRecord({
        subject: "inspection:SC1",
        ruling: "met",
        rationale: "read src/task-1.ts against the scenario",
      })
    );
    state.head = HEAD_B;
    state.tree = TREE_B;
    state.testedTree = TREE_B;
    await evidenceForPlan(f, TREE_B);
    await deliver(f, HEAD_B);

    const stale = await invoke(f, "report", "complete");
    assert.equal(stale.output.reason, "criteria-unmet");

    await append(
      f,
      rulingRecord({
        subject: "inspection:SC1",
        ruling: "met",
        rationale: "re-read src/task-1.ts on the new tree",
      })
    );

    const completed = await invoke(f, "report", "complete");
    assert.equal(completed.exit, 0);
  } finally {
    f.cleanup();
  }
});

test("pending MUST rejection prevents report completion until attributed agreement", async () => {
  const f = await fixture(1);

  try {
    await integrate(f, gitState(f.session));
    await evidenceForPlan(f, TREE_A);
    await deliver(f, HEAD_A);
    const dir = path.join(f.session, ".state/reviews/plan-report.plan/round-1");
    fs.mkdirSync(dir, { recursive: true });

    const metadata = {
      round: 1,
      generation: 1,
      mode: "full",
      cap: 1,
      startSeq: 0,
      target: "captured",
      spec: { path: path.join(f.root, "brief.spec.md"), hash: "original" },
      artifactPath: path.join(f.root, "report.plan.md"),
      roster: [
        {
          slot: "claude[0]",
          platform: "claude",
          index: 0,
          reserve: false,
          native: false,
        },
      ],
    };

    const finding = {
      id: "R1-F001",
      severity: "MUST",
      category: "correctness",
      locus: "§ Work",
      defect: "Unbounded writes",
      proposedFix: "Bound writes",
      sources: ["claude[0]"],
      scope: "in",
    };

    fs.writeFileSync(path.join(dir, "round.json"), JSON.stringify(metadata));
    fs.writeFileSync(
      path.join(dir, "findings.json"),
      JSON.stringify({
        review: "plan-report.plan",
        round: 1,
        findings: [finding],
        failed: [],
      })
    );
    await append(f, {
      kind: "ruling",
      by: "orchestrator",
      key: "rejection-test",
      data: {
        subject: "review:plan-report.plan:R1-F001",
        ruling: "rejected",
        rationale: "Writes have a bound",
      },
    });
    const invokeResult2 = await invoke(f, "report", "complete");

    assert.equal(invokeResult2.output.reason, "review-confirmation-required");
    fs.writeFileSync(path.join(dir, "round.json"), "{invalid");
    const rendered = await invoke(f, "report", "render");
    assert.equal(rendered.exit, 0, JSON.stringify(rendered));
    assert.match(rendered.output.summary, /confirmation unavailable/u);
    const invokeResult3 = await invoke(f, "report", "complete");

    assert.equal(invokeResult3.output.reason, "review-confirmation-required");
    fs.writeFileSync(path.join(dir, "round.json"), JSON.stringify(metadata));
    await append(f, {
      kind: "ruling",
      by: "orchestrator",
      key: "duplicate-original",
      data: {
        subject: "review:plan-report.plan:R1-F001",
        ruling: "duplicate",
        rationale: "Same issue as R1-F999",
      },
    });
    const invokeResult4 = await invoke(f, "report", "complete");

    assert.equal(
      invokeResult4.output.reason,
      "review-confirmation-required",
      "a duplicate ruling cannot discard the pending original rejection"
    );
    await append(f, {
      kind: "escalation",
      by: "tool",
      key: "open-rejection",
      data: {
        id: "rejection:plan-report.plan:R1-F001",
        state: "open",
        summary: "Reviewer disputes rejection",
      },
    });
    const invokeResult5 = await invoke(f, "report", "complete");

    assert.equal(invokeResult5.output.reason, "review-confirmation-required");
    await append(f, {
      kind: "escalation",
      by: "orchestrator",
      key: "resolved-rejection",
      data: {
        id: "rejection:plan-report.plan:R1-F001",
        state: "resolved",
        summary: "User asks to recheck bounded write evidence",
      },
    });

    const { request } = defined(
      loadRejections(f.session, foldLedger(f.session), ["plan-report.plan"])[0]
    );

    const second = path.join(
      f.session,
      ".state/reviews/plan-report.plan/round-2"
    );

    fs.mkdirSync(second);
    fs.writeFileSync(
      path.join(second, "round.json"),
      JSON.stringify({
        ...metadata,
        round: 2,
        startSeq: foldLedger(f.session).lastSeq,
        requests: [request],
      })
    );

    const save = (confirmation: {
      requestId: string;
      decision: string;
      replyRationale: string;
      responder?: unknown;
    }) => {
      fs.writeFileSync(
        path.join(second, "findings.json"),
        JSON.stringify({
          review: "plan-report.plan",
          round: 2,
          findings: [],
          failed: [],
          confirmations: [confirmation],
        })
      );
      const slots = path.join(second, "gen-1/slots");
      fs.mkdirSync(slots, { recursive: true });
      fs.writeFileSync(
        path.join(slots, "claude[0].json"),
        JSON.stringify({
          slot: "claude[0]",
          state: "done",
          responder: confirmation.responder,
          text: JSON.stringify({
            status: "CLEAN",
            findings: [],
            confirmations: [
              {
                requestId: confirmation.requestId,
                decision: confirmation.decision,
                rationale: confirmation.replyRationale,
              },
            ],
          }),
        })
      );
    };

    const reply = {
      ...request,
      sourceSlot: "claude[0]",
      decision: "agree",
      replyRationale: "The captured implementation has a bound",
    };

    save(reply);
    const invokeResult6 = await invoke(f, "report", "complete");

    assert.equal(invokeResult6.output.reason, "review-confirmation-required");
    save({
      ...reply,
      responder: {
        slot: "agy[0]",
        platform: "agy",
        model: null,
        native: false,
      },
    });
    const invokeResult7 = await invoke(f, "report", "complete");

    assert.equal(invokeResult7.output.reason, "review-confirmation-required");
    save({
      ...reply,
      replyRationale: " ",
      responder: {
        slot: "claude[0]",
        platform: "claude",
        model: null,
        native: false,
      },
    });
    const invokeResult8 = await invoke(f, "report", "complete");

    assert.equal(invokeResult8.output.reason, "review-confirmation-required");
    fs.writeFileSync(
      path.join(second, "findings.json"),
      JSON.stringify({
        review: "plan-report.plan",
        round: 2,
        findings: [],
        failed: [
          {
            slot: "claude[0]",
            state: "failed",
            cls: "auth",
            reason: "No reply",
          },
        ],
      })
    );
    const invokeResult9 = await invoke(f, "report", "complete");

    assert.equal(invokeResult9.output.reason, "review-confirmation-required");
    save({
      ...reply,
      responder: {
        slot: "claude[0]",
        platform: "claude",
        model: null,
        native: false,
      },
    });
    const invokeResult10 = await invoke(f, "report", "complete");

    assert.equal(invokeResult10.exit, 0);
  } finally {
    f.cleanup();
  }
});

test("report complete statuses enforces user records and counts unique integrated tasks", async () => {
  const f = await fixture(4);

  try {
    const state = gitState(f.session);
    await integrate(f, state);

    // Three commands pass, one fails and one never ran: every automated row lacks both of those.
    await evidenceForPlan(
      f,
      TREE_A,
      [
        "node verify-1.js",
        "node verify-2.js",
        "node verify-3.js",
        "node contract-check.js",
      ],
      { "node verify-3.js": 1 }
    );

    const malformedReview = path.join(
      f.session,
      ".state",
      "reviews",
      "malformed-review",
      "round-1",
      "round.json"
    );

    fs.mkdirSync(path.dirname(malformedReview), { recursive: true });
    fs.writeFileSync(malformedReview, "{invalid");

    let result = await invoke(f, "report", "complete");
    assert.equal(result.exit, 4);
    assert.equal(result.output.reason, "criteria-unmet");
    assert.match(result.output.summary, /SC2/u);
    assert.match(result.output.summary, /SC3/u);
    assert.equal(
      state.calls.some(({ argv }) => argv[1] === "diff"),
      false
    );
    assert.equal(
      fs.existsSync(path.join(f.session, "report.walkthrough.md")),
      false
    );
    fs.rmSync(path.dirname(malformedReview), { recursive: true, force: true });

    const bad = await invoke(
      f,
      "ledger",
      "append",
      f.artifact(
        `event-${(eventNumber += 1)}.json`,
        JSON.stringify({
          kind: "waiver",
          by: "orchestrator",
          data: { command: "node verify-3.js", reason: "not mine to waive" },
        })
      )
    );

    assert.equal(bad.exit, 1);
    assert.equal(bad.output.reason, "user-only");

    result = await invoke(f, "report", "complete");
    assert.equal(result.exit, 4);
    assert.equal(result.output.reason, "criteria-unmet");
    assert.match(
      result.output.summary,
      /Missing criteria: SC1, SC2, SC3, SC4, contract/u
    );

    // The user waives the failing command; the command that never ran still holds every row.
    await append(f, {
      kind: "waiver",
      by: "user",
      quote: "verify-3 approved",
      data: { command: "node verify-3.js", reason: "approved exception" },
    });
    result = await invoke(f, "report", "complete");
    assert.equal(result.exit, 4);
    assert.equal(result.output.reason, "criteria-unmet");
    // One waived command leaves the command that never ran: every row still lacks it.
    assert.match(
      result.output.summary,
      /Missing criteria: SC1, SC2, SC3, SC4, contract/u
    );

    await append(f, {
      kind: "waiver",
      by: "user",
      quote: "verify-4 approved",
      data: { command: "node verify-4.js", reason: "never ran here" },
    });
    result = await invoke(f, "report", "complete");
    assert.equal(result.exit, 4);
    assert.equal(result.output.reason, "undelivered");

    for (const task of ["T1", "T2", "T1", "T99"]) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
      await append(f, {
        kind: "integrate",
        by: "tool",
        key: `done:${task}:${(eventNumber += 1)}`,
        data: { phase: "done", task, commit: HEAD_A },
      });
    }

    await append(f, {
      kind: "integrate",
      by: "tool",
      key: `started:${(eventNumber += 1)}`,
      data: { phase: "started", task: "T3", candidate: HEAD_A },
    });
    await append(f, {
      kind: "integrate",
      by: "tool",
      key: `fix:${(eventNumber += 1)}`,
      data: { phase: "fix", commit: HEAD_A, reason: "fixture repair" },
    });
    await append(f, {
      kind: "integrate",
      by: "tool",
      key: `abandoned:${(eventNumber += 1)}`,
      data: {
        phase: "abandoned",
        task: "T4",
        candidate: HEAD_A,
        reason: "fixture abandoned",
      },
    });
    await deliver(f, HEAD_A);
    const recordCount = foldLedger(f.session).records.length;
    result = await invoke(f, "report", "complete");
    assert.equal(result.exit, 0, result.output.summary);

    const completed = foldLedger(f.session).records;
    assert.equal(completed.length, recordCount + 1);
    assert.equal(completed.at(-1)?.kind, "note");

    result = await invoke(f, "report", "complete");
    assert.equal(result.exit, 0, result.output.summary);
    assert.equal(foldLedger(f.session).records.length, recordCount + 1);

    const walkthrough = fs.readFileSync(
      path.join(f.session, "report.walkthrough.md"),
      "utf-8"
    );

    // Every row rests on the same commands, so each is waived and the contract row lists each waived command once.
    assert.match(
      walkthrough,
      /- \*\*Waived \(5\):\*\*\n[\s\S]*? {2}- SC1 · Waived commands; see contract\n/u
    );
    assert.match(
      walkthrough,
      / {2}- contract · node verify-3\.js · Reason: approved exception; quote: verify-3 approved\n {2}- contract · node verify-4\.js · Reason: never ran here; quote: verify-4 approved\n/u
    );
    assert.match(
      walkthrough,
      new RegExp(`Delivery:\\*\\* main · ${HEAD_A.slice(0, 12)}\\n`, "u")
    );

    // Only passed commands read as run; the waived ones are named as waived, never as run.
    assert.match(
      walkthrough,
      / {2}- Checks run \(3\): `node verify-1\.js` · `node verify-2\.js` · `node contract-check\.js`\n/u
    );
    assert.match(
      walkthrough,
      / {2}- Waived by the user, not passing \(2\): `node verify-3\.js` · `node verify-4\.js`\n/u
    );
    assert.doesNotMatch(
      walkthrough,
      /Orchestrator inspection, no command run/u
    );
  } finally {
    f.cleanup();
  }
});

const resumeView = async (f: ReturnType<typeof sessionFixture>) => {
  const result = await invoke(f, "status", "show", "--resume");
  assert.equal(result.exit, 0, result.output.summary);

  return readJson(defined(result.output.path), jsonObject);
};

const resumeReason = async (f: ReturnType<typeof sessionFixture>) => {
  const view = await resumeView(f);

  return view["reason"];
};

const landedFixture = async () => {
  const f = await fixture(1);
  await integrate(f, gitState(f.session));
  await evidenceForPlan(f, TREE_A);
  await deliver(f, HEAD_A);

  return f;
};

test("resume ends at complete after report complete and reopens on any later non-note record", async () => {
  const f = await landedFixture();

  try {
    assert.equal(await resumeReason(f), "delivered");

    const result = await invoke(f, "report", "complete");
    assert.equal(result.exit, 0, result.output.summary);

    const view = await resumeView(f);
    assert.equal(view["reason"], "complete");
    assert.equal(view["next"], "done");
    assert.equal(Object.hasOwn(view, "action"), false);

    await append(f, {
      kind: "level",
      by: "orchestrator",
      key: "level:late",
      data: { level: "low" },
    });
    assert.equal(await resumeReason(f), "delivered");

    const again = await invoke(f, "report", "complete");
    assert.equal(again.exit, 0, again.output.summary);
    assert.equal(await resumeReason(f), "complete");
  } finally {
    f.cleanup();
  }
});

test("a completion note write fault after publishing leaves resume at delivered and a rerun appends the note", async () => {
  const f = await landedFixture();

  try {
    const recordCount = foldLedger(f.session).records.length;

    // The trigger fails only the completion note's insert; the walkthrough write passes through.
    writeDb(f.session, (tx) => {
      tx.exec(
        "CREATE TRIGGER abort_note BEFORE INSERT ON ledger WHEN NEW.key LIKE 'report-complete:%' BEGIN SELECT RAISE(ABORT, 'note'); END"
      );
    });

    const faulted = await invoke(f, "report", "complete");

    writeDb(f.session, (tx) => {
      tx.exec("DROP TRIGGER abort_note");
    });

    assert.equal(faulted.output.reason, "state-unreadable");
    assert.equal(
      fs.existsSync(path.join(f.session, "report.walkthrough.md")),
      true
    );
    assert.equal(foldLedger(f.session).records.length, recordCount);
    assert.equal(await resumeReason(f), "delivered");

    const rerun = await invoke(f, "report", "complete");
    assert.equal(rerun.exit, 0, rerun.output.summary);
    assert.equal(foldLedger(f.session).records.length, recordCount + 1);
    assert.equal(await resumeReason(f), "complete");
  } finally {
    f.cleanup();
  }
});

const nextActionCases = [
  {
    evidence: "inspect",
    names: "inspection:SC1",
    excludes: ["manual-complete", "check run"],
  },
  {
    evidence: "review",
    names: "manual-complete",
    excludes: ["inspection:", "check run"],
  },
  {
    evidence: "check",
    names: "check run",
    excludes: ["manual-complete", "inspection:"],
  },
];

for (const item of nextActionCases) {
  test(`the criteria-unmet refusal for a ${item.evidence} criterion names ${item.names}`, async () => {
    const reviewLine =
      "  - Review: artifact: src/task-1.ts; scenario: read the delivered source; pass: the source matches the outcome";

    const source = planSource(1).replace(
      "(REQ-1 · check)",
      item.evidence === "check"
        ? "(REQ-1 · check)"
        : `(REQ-1 · ${item.evidence})
${reviewLine}`
    );

    const f = await fixture(1, undefined, source);

    try {
      await integrate(f, gitState(f.session));

      // Every plan command passes except for a check criterion, so only the class under test is missing.
      await (item.evidence === "check"
        ? Promise.resolve()
        : evidenceForPlan(f, TREE_A));
      await deliver(f, HEAD_A);

      const refused = await invoke(f, "report", "complete");
      assert.equal(refused.exit, 4);
      assert.equal(refused.output.reason, "criteria-unmet");
      assert.ok(refused.output.summary.includes(item.names));

      for (const other of item.excludes) {
        assert.ok(!refused.output.summary.includes(other), other);
      }
    } finally {
      f.cleanup();
    }
  });
}

test("report complete delivery binds evidence and delivery to the locked tree and HEAD", async () => {
  const f = await fixture(1);

  try {
    const state = gitState(f.session, HEAD_A, TREE_A);
    const worktree = await integrate(f, state);
    await evidenceForPlan(f, TREE_A);
    await deliver(f, HEAD_A);
    const invokeResult11 = await invoke(f, "report", "complete");

    assert.equal(invokeResult11.exit, 0);

    state.head = HEAD_B;
    state.tree = TREE_B;
    state.testedTree = TREE_B;
    await append(f, {
      kind: "integrate",
      by: "tool",
      key: `fix-tree:${(eventNumber += 1)}`,
      data: { phase: "fix", commit: HEAD_B, reason: "new integrated commit" },
    });
    let result = await invoke(f, "report", "complete");
    assert.equal(result.exit, 4);
    assert.equal(result.output.reason, "criteria-unmet");

    await evidenceForPlan(f, TREE_B);
    result = await invoke(f, "report", "complete");
    assert.equal(result.exit, 4);
    assert.equal(result.output.reason, "undelivered");
    await deliver(f, HEAD_B);
    const invokeResult12 = await invoke(f, "report", "complete");

    assert.equal(invokeResult12.exit, 0);

    state.testedTree = DIRTY_TREE;
    result = await invoke(f, "report", "complete");
    assert.equal(result.exit, 4);
    assert.equal(result.output.reason, "criteria-unmet");
    assert.match(result.output.summary, /dirty checkout/iu);

    const beforeMissingWorktree = state.calls.length;
    fs.rmSync(worktree, { recursive: true, force: true });
    result = await invoke(f, "report", "complete");
    assert.equal(result.exit, 4);
    assert.equal(result.output.reason, "no-integration");
    assert.equal(state.calls.length, beforeMissingWorktree);

    fs.mkdirSync(worktree, { recursive: true });
    const expanded = f.artifact("expanded.plan.md", planSource(2));
    await append(f, {
      kind: "bind",
      by: "tool",
      key: `rebind:${(eventNumber += 1)}`,
      data: { spec: "brief.spec.md", plan: path.relative(f.root, expanded) },
    });
    state.testedTree = TREE_B;
    result = await invoke(f, "report", "complete");
    assert.equal(result.exit, 4);
    assert.equal(result.output.reason, "criteria-unmet");
    assert.match(result.output.summary, /SC2/u);

    const { calls } = state;

    for (const call of calls.filter(
      ({ argv }) =>
        (argv[1] === "rev-parse" &&
          ["HEAD", "HEAD^{tree}"].includes(defined(argv[2]))) ||
        ["read-tree", "add", "write-tree"].includes(defined(argv[1]))
    )) {
      assert.equal(call.locked, true, JSON.stringify(call.argv));
    }

    for (const call of calls.filter(({ argv }) => argv[1] === "diff")) {
      assert.equal(call.locked, false, JSON.stringify(call.argv));
    }
  } finally {
    f.cleanup();
  }
});

test("report complete low session accepts bound evidence and a user contract waiver without approval", async () => {
  const f = await fixture(1);

  try {
    skipLowApproval(f);
    const state = gitState(f.session);
    await integrate(f, state);
    await append(f, {
      kind: "level",
      by: "tool",
      key: `level:${(eventNumber += 1)}`,
      data: { level: "low" },
    });

    const evidencePaths = await evidenceForPlan(f, TREE_A, [
      "node verify-1.js",
    ]);

    await append(f, {
      kind: "waiver",
      by: "user",
      quote: "contract waiver quote",
      data: {
        command: "node contract-check.js",
        reason: "manual contract acceptance",
      },
    });
    await append(f, {
      kind: "edit",
      by: "tool",
      key: `edit:${(eventNumber += 1)}`,
      data: {
        artifact: "plan",
        before: `sha256:${"1".repeat(64)}`,
        after: `sha256:${"2".repeat(64)}`,
        class: "intent",
        affects: ["SC1"],
        rationale: "clarified the acceptance boundary",
        diffRef: "plan-edit.diff",
      },
    });
    const hashes = currentHashes(f.root, latest(foldLedger(f.session), "bind"));
    await deliver(f, HEAD_A);

    const result = await invoke(f, "report", "complete");
    assert.equal(result.exit, 0, result.output.summary);

    const walkthrough = fs.readFileSync(
      path.join(f.session, "report.walkthrough.md"),
      "utf-8"
    );

    assert.ok(
      walkthrough.includes(
        `- Spec: [brief.spec.md](${path.relative(f.session, path.join(f.root, "brief.spec.md")).replaceAll("\\", "/")}) · sha256:${defined(hashes.spec).slice(7, 19)}`
      )
    );
    assert.ok(
      walkthrough.includes(
        `- Plan: [report.plan.md](${path.relative(f.session, path.join(f.root, "report.plan.md")).replaceAll("\\", "/")}) · sha256:${defined(hashes.plan).slice(7, 19)}`
      )
    );
    assert.ok(walkthrough.includes("Waived commands; see contract"));
    assert.ok(evidencePaths.has("node verify-1.js"));
    assert.match(
      walkthrough,
      /- contract · node contract-check\.js · Reason: manual contract acceptance; quote: contract waiver quote/u
    );
    assert.match(
      walkthrough,
      /- Deviation: plan edit \(intent\) seq \d+: clarified the acceptance boundary; diff plan-edit\.diff; affects SC1/u
    );
    assert.equal(
      foldLedger(f.session).records.some(
        (record) => record.kind === "approval"
      ),
      false
    );
  } finally {
    f.cleanup();
  }
});

test("report complete enforces review focus rules based on plan risk level", async () => {
  // Med/high risk requires review focus
  const fMed = await fixture(1, "med");

  try {
    const state = gitState(fMed.session);
    await integrate(fMed, state);
    let result = await invoke(fMed, "report", "complete");
    assert.equal(result.output.reason, "criteria-unmet");
    await evidenceForPlan(fMed, TREE_A);
    result = await invoke(fMed, "report", "complete");
    assert.equal(result.output.reason, "undelivered");
    await deliver(fMed, HEAD_A);
    result = await invoke(fMed, "report", "complete");
    assert.equal(result.exit, 4);
    assert.equal(result.output.reason, "focus-required");
    assert.equal(
      fs.existsSync(path.join(fMed.session, "report.walkthrough.md")),
      false
    );

    const focus = async (key: string, count: number) =>
      await append(fMed, {
        kind: "focus",
        by: "orchestrator",
        key,
        data: {
          bullets: Array.from({ length: count }, (_, index) => ({
            text: `Review point ${index + 1}`,
            evidence: `src/task-${index + 1}.ts`,
          })),
        },
      });

    await focus("focus:med:sufficient", 3);
    const invokeResult13 = await invoke(fMed, "report", "complete");

    assert.equal(invokeResult13.exit, 0);
    await focus("focus:med:superseding-short", 2);
    result = await invoke(fMed, "report", "complete");
    assert.equal(
      result.output.reason,
      "focus-required",
      "the latest short record must supersede earlier sufficient focus"
    );
    await focus("focus:med:latest-sufficient", 3);
    const invokeResult14 = await invoke(fMed, "report", "complete");

    assert.equal(invokeResult14.exit, 0);
  } finally {
    fMed.cleanup();
  }

  // Low/unspecified risk completes without review focus
  const fLow = await fixture(1, "low");

  try {
    skipLowApproval(fLow);
    await integrate(fLow, gitState(fLow.session));
    await evidenceForPlan(fLow, TREE_A);
    await deliver(fLow, HEAD_A);
    const result = await invoke(fLow, "report", "complete");
    assert.equal(result.exit, 0, result.output.summary);
    assert.equal(
      foldLedger(fLow.session).records.some(
        (record) => record.kind === "focus"
      ),
      false
    );
  } finally {
    fLow.cleanup();
  }
});

test("a landed delivery completes by source and ignores later caller history", async () => {
  const f = await fixture(1);

  try {
    const state = gitState(f.session);
    await integrate(f, state);
    await evidenceForPlan(f, TREE_A);
    await append(f, {
      kind: "integrate",
      by: "tool",
      data: {
        phase: "delivered",
        dest: { path: f.root, branch: "main" },
        from: "f".repeat(40),
        source: HEAD_A,
      },
    });
    await append(f, {
      kind: "integrate",
      by: "tool",
      data: { phase: "committed", commit: "e".repeat(40), source: HEAD_A },
    });
    const { run } = f.deps;
    f.deps.run = async (argv, options) =>
      options.cwd === f.root
        ? { exit: 0, stdout: "9".repeat(40), stderr: "" }
        : await run(argv, options);
    const invokeResult15 = await invoke(f, "report", "complete");

    assert.equal(invokeResult15.exit, 0);
    state.head = HEAD_B;
    const invokeResult16 = await invoke(f, "report", "complete");

    assert.equal(invokeResult16.output.reason, "undelivered");
  } finally {
    f.cleanup();
  }
});

test("report complete warns on missing host retro only when diagnostics are enabled", async () => {
  const f = await fixture(1);

  try {
    await integrate(f, gitState(f.session));
    await evidenceForPlan(f, TREE_A);
    await deliver(f, HEAD_A);
    const retroPath = path.join(f.session, ".state", "retro.json");

    let result = await invoke(f, "report", "complete");
    assert.equal(result.exit, 0, result.output.summary);

    let value = readJson(
      defined(result.output.path),
      withFields({ warning: optional(text) })
    );

    assert.equal(value.warning, undefined);
    assert.ok(!result.output.summary.includes("merge retro notes"));

    fs.writeFileSync(
      path.join(f.skillRoot, "config.local.jsonc"),
      '{"diagnostics": true}\n'
    );
    result = await invoke(f, "report", "complete");
    assert.equal(result.exit, 0, result.output.summary);
    value = readJson(
      defined(result.output.path),
      withFields({ warning: optional(text) })
    );
    assert.ok(value.warning?.includes(retroPath) === true);
    assert.ok(value.warning?.includes("merge retro notes"));
    assert.ok(result.output.summary.includes(retroPath));
    assert.ok(result.output.summary.includes("merge retro notes"));
  } finally {
    f.cleanup();
  }
});

// SECTION: standalone summary
const putSessionFile = (
  f: ReturnType<typeof sessionFixture>,
  relative: string,
  body: string
) => {
  const file = path.join(f.session, relative);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, body);
};

// A verification record of another tree with one inspected claim.
const appendOtherTree = async (f: ReturnType<typeof sessionFixture>) => {
  putSessionFile(f, "verification/report.txt", "# Report\n");
  putSessionFile(
    f,
    "verification/1/claims.json",
    JSON.stringify({
      rows: [
        {
          id: "B1",
          req: "REQ-2",
          claim: "named revision claim",
          grade: "inspected",
          source: ["docs/a.md"],
        },
      ],
    })
  );
  await append(f, {
    kind: "integrate",
    by: "orchestrator",
    data: {
      phase: "verification",
      cycle: 1,
      outcome: "partial",
      head: HEAD_A,
      reason: "named revision",
      open: [],
      report: "verification/report.txt",
      claims: ["verification/1/claims.json"],
      target: "other",
    },
  });
};

test("report complete standalone summary keeps its lint-errors refusal without a bound plan", async () => {
  const f = sessionFixture({ memory: true });

  try {
    const skillRoot = path.join(f.root, "isolated-skill");
    fs.mkdirSync(skillRoot);
    f.deps.skillRoot = skillRoot;
    await appendOtherTree(f);

    const result = await invoke(f, "report", "complete");
    assert.equal(result.exit, 4);
    assert.equal(result.output.reason, "lint-errors");
    assert.equal(
      fs.existsSync(path.join(f.session, "verification-summary.md")),
      false
    );
  } finally {
    f.cleanup();
  }
});

test("report complete standalone summary writes the summary and returns summaryPath only with an other-tree record", async () => {
  const f = await fixture(1);

  try {
    await integrate(f, gitState(f.session));
    await evidenceForPlan(f, TREE_A);
    await deliver(f, HEAD_A);

    const summaryFile = path.join(f.session, "verification-summary.md");

    const plain = await invoke(f, "report", "complete");
    assert.equal(plain.exit, 0, plain.output.summary);
    assert.equal(fs.existsSync(summaryFile), false);
    assert.equal(
      readJson(
        defined(plain.output.path),
        withFields({ summaryPath: optional(text) })
      ).summaryPath,
      undefined
    );

    await appendOtherTree(f);

    const result = await invoke(f, "report", "complete");
    assert.equal(result.exit, 0, result.output.summary);
    assert.equal(
      readJson(
        defined(result.output.path),
        withFields({ summaryPath: optional(text) })
      ).summaryPath,
      "verification-summary.md"
    );
    assert.ok(fs.readFileSync(summaryFile, "utf-8").includes("| B1 | REQ-2 |"));
  } finally {
    f.cleanup();
  }
});

test("report complete diffs the walkthrough against the current base after a sync", async () => {
  const f = await fixture(1);

  try {
    const state = gitState(f.session);
    const caller = "9".repeat(40);

    await integrate(f, state);
    await evidenceForPlan(f, TREE_A);
    await append(f, {
      kind: "integrate",
      by: "tool",
      data: {
        phase: "synced",
        from: "f".repeat(40),
        to: caller,
        head: HEAD_B,
        merge: HEAD_A,
      },
    });
    await append(f, {
      kind: "integrate",
      by: "tool",
      data: {
        phase: "delivered",
        dest: { path: f.root, branch: "main" },
        from: caller,
        source: HEAD_A,
      },
    });
    await append(f, {
      kind: "integrate",
      by: "tool",
      data: { phase: "committed", commit: "e".repeat(40), source: HEAD_A },
    });

    state.calls.length = 0;

    const completed = await invoke(f, "report", "complete");

    assert.equal(completed.exit, 0, completed.output.summary);

    const diffs = state.calls
      .map((call) => call.argv)
      .filter(
        (argv) => argv.includes("diff") && argv.includes("--name-status")
      );

    assert.ok(diffs.length > 0, "the walkthrough diffs the integration");
    assert.ok(diffs.every((argv) => argv.includes(caller)));
    assert.ok(diffs.every((argv) => !argv.includes("f".repeat(40))));
  } finally {
    f.cleanup();
  }
});
