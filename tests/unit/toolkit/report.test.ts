import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";

import { readManifest } from "../../../skills/dispatch/scripts/lib/session.ts";
import { parseDiagnostics } from "../../../skills/dispatch/scripts/toolkit/domain/diagnostics-json.ts";
import { liteNoteKey } from "../../../skills/dispatch/scripts/toolkit/domain/ids.ts";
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
import { FILE_DIFF_BYTES } from "../../../skills/dispatch/scripts/toolkit/walkthrough-page.ts";
import { cleanSpec, withHeader } from "../../helpers/artifacts.ts";
import { writeJson } from "../../helpers/files.ts";
import { gitId } from "../../helpers/git-id.ts";
import {
  defined,
  jsonObject,
  listOf,
  narrow,
  numeric,
  optional,
  readJson,
  text as jsonText,
  withFields,
} from "../../helpers/guards.ts";
import type { JsonObject } from "../../helpers/guards.ts";
import {
  checkEvidence,
  recordPlanChecks,
  recordBound,
  integrationDir,
} from "../../helpers/ledger-setup.ts";
import {
  saveRound,
  saveSlot,
  saveAttempts,
  doneSlot,
  failedSlot,
  failedAttempt,
} from "../../helpers/review-round.ts";
import { sessionFixture } from "../../helpers/session-world.ts";
import { minimalConfig } from "../../helpers/skill-copy.ts";
import { writeStory } from "../../helpers/story.ts";
import { rosterSlot } from "./helpers/diagnosed-round.ts";
import { attempt, finding, roundSubject } from "./helpers/diagnosed-session.ts";
import { openIntegration } from "./helpers/integration-git.ts";
import type { IntegrationGit } from "./helpers/integration-git.ts";
import {
  reportPlan,
  append,
  reportFixture,
  invoke,
  openFollowUpWork,
  recordDelivered,
} from "./helpers/report-fixture.ts";
import {
  captureBody,
  captureRuns,
  writeCapture,
  failRename,
  listCaptures,
  clearCaptures,
  patchManifest,
} from "./helpers/session.ts";

// Record data only: no test reads it from Git.
const HEAD = "a".repeat(40);

const fixture = async (count = 4, source = reportPlan(count)) =>
  await reportFixture(source);

const completeFixture = async (
  f: Awaited<ReturnType<typeof fixture>>,
  files: Record<string, string> = {}
) => {
  const repo = await openIntegration(f);
  const { head } = await repo.commit(files);
  const plan = loadPlan(foldLedger(f.session), readManifest(f.session));

  const waived = [
    ...plan.checks.map((command) => ({ command })),
    ...checks(plan)
      .filter((check) => check.commands.length === 0)
      .map(({ criterion }) => ({ criterion })),
  ];

  for (const subject of waived) {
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

  await recordDelivered(f, head);

  return repo;
};

const pageOf = (f: { session: string }, stem = "report") =>
  fs.readFileSync(path.join(f.session, `${stem}.walkthrough.html`), "utf-8");

const statusOf = ({ value }: { value: unknown }, criterion: string) =>
  narrow(
    value,
    withFields({
      statuses: listOf(withFields({ criterion: jsonText, state: jsonText })),
    })
  ).statuses.find((row) => row.criterion === criterion)?.state;

test("report render writes every missing criterion without Git and rewrites the same walkthrough", async () => {
  const f = await fixture();

  const first = await invoke(f, "report", "render");
  assert.equal(first.exit, 0, first.output.summary);
  const initial = pageOf(f);

  assert.ok(initial.startsWith("<!doctype html><html"), initial);
  assert.match(initial, /This change is not delivered yet\./u);
  assert.match(initial, /The written explanation of this change is missing\./u);
  assert.match(initial, /Needs your decision \(5\)/u);
  assert.match(initial, /0 of 4 acceptance checks done/u);

  fs.writeFileSync(path.join(f.session, "report.walkthrough.html"), "stale");
  const second = await invoke(f, "report", "render");
  assert.equal(second.exit, 0);
  assert.equal(pageOf(f), initial);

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
  const waived = pageOf(f);
  assert.match(
    waived,
    /node verify-1\.js: waived by the user\. Reason: known flake/u
  );
  assert.doesNotMatch(waived, /skip that one/u);
});

test("report render prepares a cold read only for an undelivered med or high risk story", async () => {
  for (const tier of ["low", "med", "high"] as const) {
    const f = await fixture(1, withHeader(reportPlan(1), { risk: tier }));
    const repo = await openIntegration(f);
    await recordPlanChecks(f, repo.tree);

    const value = async () => {
      const result = await invoke(f, "report", "render");
      assert.equal(result.exit, 0, result.output.summary);

      return narrow(
        result.value,
        withFields({
          story: withFields({ path: jsonText, state: jsonText }),
          coldRead: optional(jsonText),
        })
      );
    };

    const unwritten = await value();
    assert.equal(unwritten.story.state, "missing");
    assert.equal(unwritten.coldRead, undefined);

    const file = await writeStory(f);
    const written = await value();
    assert.deepEqual(written.story, {
      path: file,
      state: "valid",
      problems: [],
    });

    if (tier === "low") {
      assert.equal(written.coldRead, undefined);
      continue;
    }

    const brief = path.join(f.session, ".state", "briefs", "cold-read.md");
    assert.equal(written.coldRead, brief);
    assert.ok(pageOf(f).includes("Cost and time"));
    assert.ok(!fs.readFileSync(brief, "utf-8").includes("Cost and time"));
    assert.match(
      fs.readFileSync(brief, "utf-8"),
      /The file now holds the new work/u
    );

    // The first delivery ends it for good, also while a follow-up is open.
    const work = await openFollowUpWork(f, repo);
    await recordPlanChecks(f, work.tree);
    await writeStory(f);
    const reopened = await value();
    assert.equal(reopened.story.state, "valid");
    assert.equal(reopened.coldRead, undefined);

    await work.land();
    const delivered = await value();
    assert.equal(delivered.coldRead, undefined);
  }
});

test("report render writes the same page of a delivered session before and after its checkout is gone", async () => {
  const f = await fixture(1);
  const repo = await openIntegration(f);
  const work = await openFollowUpWork(f, repo);
  await recordPlanChecks(f, work.tree);

  const render = async () => {
    const result = await invoke(f, "report", "render");
    assert.equal(result.exit, 0, result.output.summary);

    return pageOf(f);
  };

  const unwritten = await render();
  assert.match(unwritten, /The latest update is not delivered yet\./u);
  assert.match(unwritten, /No description yet/u);

  await work.land();
  const before = await render();
  const named = work.named.slice(0, 12);
  assert.match(before, /Update 1 corrects the text\./u);
  assert.match(before, new RegExp(`git revert \\w{12} ${named} \\w{12}<`, "u"));
  assert.ok(!before.includes(work.foreign.slice(0, 12)));
  assert.ok(!before.includes("not delivered yet"));
  assert.match(before, /All 3 changed files/u);
  assert.match(before, /Other commits also changed this file/u);
  assert.match(before, /No open blockers/u);

  fs.rmSync(repo.checkout, { recursive: true });
  assert.equal(await render(), before);
});

test("the command for a diff that is too long for the page ends at the open follow-up, then at the caller commit that landed it", async () => {
  const f = await fixture(1);
  const repo = await openIntegration(f);
  await openFollowUpWork(f, repo);

  const long = { "src/task-1.ts": "long line\n".repeat(FILE_DIFF_BYTES / 8) };
  const { head } = await repo.commit(long);

  const command = async () => {
    const result = await invoke(f, "report", "render");
    assert.equal(result.exit, 0, result.output.summary);

    return /git diff (?<range>\w+ \w+) --/u.exec(pageOf(f))?.groups?.["range"];
  };

  assert.equal(await command(), `${repo.base} ${head}`);

  for (const [name, body] of Object.entries(long)) {
    fs.writeFileSync(path.join(f.root, name), body);
  }

  const landed = repo.git.commit(f.root);
  await recordDelivered(f, head, landed);
  assert.equal(await command(), `${repo.base} ${landed}`);
});

test("report render refuses content that it cannot read and leaves the page as it is", async () => {
  const f = await fixture(1);
  const repo = await openIntegration(f);
  const rendered = await invoke(f, "report", "render");
  assert.equal(rendered.exit, 0, rendered.output.summary);
  const page = pageOf(f);

  const refuses = async (reason: string) => {
    const result = await invoke(f, "report", "render");
    assert.equal(result.output.reason, reason, result.output.summary);
    assert.equal(pageOf(f), page);
  };

  fs.rmSync(repo.checkout, { recursive: true });
  await refuses("no-integration");

  await append(f, {
    kind: "integrate",
    by: "tool",
    data: {
      phase: "delivered",
      dest: { path: f.root, branch: "main" },
      from: repo.base,
      source: "f".repeat(40),
      noop: true,
    },
  });
  await refuses("recovery-blocked");
});

const captured = (f: { session: string }) =>
  listCaptures(f.session).map(({ body }) => narrow(body, jsonObject));

const walkthroughs = (f: { session: string }) =>
  captured(f).flatMap((body) =>
    "walkthrough" in body ? [body["walkthrough"]] : []
  );

test("report render stores its time and the story time only with a bound plan, also with diagnostics off", async () => {
  const render = async (f: Awaited<ReturnType<typeof fixture>>) => {
    clearCaptures(f.session);
    const { exit, output } = await invoke(f, "report", "render");
    assert.equal(exit, 0, output.summary);

    return walkthroughs(f);
  };

  const on = await fixture(1);
  const repo = await openIntegration(on);
  await recordPlanChecks(on, repo.tree);

  enableDiagnostics(on);
  assert.deepEqual(await render(on), [{}]);

  fs.utimesSync(await writeStory(on), 5, 5.0005);
  assert.deepEqual(await render(on), [{ storyAt: 5000 }]);

  const off = await fixture(1);

  fs.writeFileSync(
    path.join(off.skillRoot, "config.local.jsonc"),
    JSON.stringify(minimalConfig({ diagnostics: false }))
  );
  const recorded = await render(off);

  assert.equal(recorded.length, 1);

  const unbound = sessionFixture({ memory: true });

  enableDiagnostics(on);
  unbound.deps.skillRoot = on.skillRoot;
  await invoke(unbound, "report", "render");
  assert.deepEqual(walkthroughs(unbound), []);
});

test("report render marks an invalid story on the page with its problems", async () => {
  const f = await fixture(1);

  const { tree } = await openIntegration(f);
  await recordPlanChecks(f, tree);
  await writeStory(f, { title: "" });

  const result = await invoke(f, "report", "render");
  assert.equal(result.exit, 0, result.output.summary);
  assert.match(
    pageOf(f),
    /left out because it has problems:<\/p><ul><li>title/u
  );

  const { story } = narrow(
    result.value,
    withFields({
      story: withFields({
        state: jsonText,
        problems: listOf(withFields({ part: jsonText })),
      }),
    })
  );

  assert.equal(story.state, "invalid");
  assert.ok(story.problems.some(({ part }) => part === "title"));
});

test("report render shows a story above the word limit and names the excess", async () => {
  // Enough criteria for a result above the reply limit, so the summary prints.
  const f = await fixture(20);

  const { tree } = await openIntegration(f);
  await recordPlanChecks(f, tree);
  await writeStory(f, { outcome: "word ".repeat(600) });

  const result = await invoke(f, "report", "render");
  assert.equal(result.exit, 0, result.output.summary);
  assert.doesNotMatch(pageOf(f), /left out because it has problems/u);
  assert.ok(pageOf(f).includes("word word"));

  const { story } = readJson(
    defined(result.output.path),
    withFields({
      story: withFields({ state: jsonText, notice: jsonText }),
    })
  );

  assert.equal(story.state, "valid");
  assert.match(story.notice, /\b500\b/u);

  const summary = defined(result.output.summary);
  assert.ok(summary.includes(`story valid; ${story.notice}`), summary);
  assert.ok(!pageOf(f).includes(story.notice));
});

test("report deferral renders only the latest ceiling deferrals as follow-ups", async () => {
  const f = await fixture();

  const deferId = "ceiling:plan-report.plan:1";
  const settledId = "ceiling:plan-report.plan:2";

  for (const [id, step, summary] of [
    [deferId, "initial", "re-author: separate the change"],
    [deferId, "final", "defer: revisit next release"],
    [settledId, "initial", "defer: revisit the split"],
    [settledId, "final", "re-author: split the change"],
    ["ceiling:plan-report.plan:3", "final", "close: proceed with fixes"],
  ]) {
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

  assert.match(
    pageOf(f),
    /1 problem put off<\/summary><div class="nest"><ul><li>defer: revisit next release<\/li><\/ul><\/div>/u
  );
});

test("report deferral renders no follow-up for a deferred escalation outside the ceilings", async () => {
  const f = await fixture();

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

  assert.doesNotMatch(pageOf(f), /put off/u);
});

test("report edit scope: reports the bound plan and spec edits when plans share a hash", async () => {
  const f = await fixture();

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

  const editedPlan = reportPlan().replace(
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
  await recordBound(f, { spec: "./brief.spec.md", plan: "next.plan.md" });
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

  const page = pageOf(f, "next");

  assert.match(page, /Changed the spec \(intent\): updated the shared spec/u);
  assert.match(page, /Changed the plan \(intent\): updated the second plan/u);
  assert.doesNotMatch(page, /updated the first plan/u);
});

test("report render shows a rejected finding with an open escalation once, in place of the escalation", async () => {
  const f = await fixture();

  saveRound(f.session, "review-alpha", 1, {
    findings: [{ id: "R1-F001", severity: "MUST", defect: "Lost write" }],
  });

  await append(f, {
    kind: "ruling",
    by: "orchestrator",
    data: {
      subject: "review:review-alpha:R1-F001",
      ruling: "rejected",
      rationale: "Writes are atomic",
    },
  });

  for (const id of ["rejection:review-alpha:R1-F001", "other:question"]) {
    await appendRecords(
      f.session,
      {
        kind: "escalation",
        by: "orchestrator",
        key: id,
        data: { id, state: "open", summary: `Decide ${id}` },
      },
      f.deps
    );
  }

  const result = await invoke(f, "report", "render");
  assert.equal(result.exit, 0, result.output.summary);

  const page = pageOf(f);

  assert.doesNotMatch(page, /Decide rejection/u);
  assert.match(page, /Lost write/u);
  assert.match(page, /Decide other:question/u);
  // The finding, the other escalation and five missing proofs of the fixture.
  assert.match(page, /Needs your decision \(7\)/u);
});

test("report render lists the open findings of every completed review round", async () => {
  const f = await fixture();

  for (const [round, id] of [
    [1, "F001"],
    [2, "F002"],
  ] as const) {
    saveRound(f.session, "review-alpha", round, {
      findings: [{ id, severity: "SHOULD", defect: `Fault ${id}` }],
    });
  }

  const result = await invoke(f, "report", "render");
  assert.equal(result.exit, 0, result.output.summary);

  const page = pageOf(f);

  assert.deepEqual(page.match(/Open review finding: <\/b>[^<]*/gu), [
    "Open review finding: </b>Fault F001",
    "Open review finding: </b>Fault F002",
  ]);
  assert.match(page, /2 findings in 2 review rounds/u);
  assert.doesNotMatch(page, /\.state/u);
});

test("report render files each finding under its own round, plan rounds before code rounds", async () => {
  const f = await fixture();

  for (const [review, defect] of [
    ["code-integration", "Code fault"],
    ["plan-work", "Plan fault"],
  ] as const) {
    saveRound(f.session, review, 1, {
      findings: [
        {
          ...finding("R1-F001"),
          defect,
          category: "testing",
          locus: "src/task-1.ts:L4",
        },
      ],
    });
  }

  saveRound(f.session, "code-integration", 2, { findings: [] });

  const result = await invoke(f, "report", "render");
  assert.equal(result.exit, 0, result.output.summary);

  assert.match(
    pageOf(f),
    /Plan review, round 1 [^<]*<\/summary>.*?Testing.*?<p>Plan fault<\/p>.*?<dt>Where<\/dt><dd>src\/task-1\.ts, line 4<\/dd>.*?Code review, round 1 [^<]*<\/summary>.*?<p>Code fault<\/p>.*?Code review, round 2 \u2014 no findings/su
  );
});

test("report render names a finding's reviewer as the chart does when the platform reports another model name", async () => {
  const f = await fixture();

  saveRound(f.session, "review-alpha", 1, {
    metadata: { roster: [rosterSlot("codex[0]", "codex")] },
    slots: [
      {
        slot: "codex[0]",
        state: "done",
        text: "ok",
        responder: {
          slot: "codex[0]",
          platform: "codex",
          model: "model-a-20260101",
          native: false,
        },
      },
    ],
    findings: [finding("R1-F001", { sources: ["codex[0]"] })],
  });
  captureRuns(f.session, [
    {
      ...attempt(roundSubject(f.session, "review-alpha", 1), {
        slot: "codex[0]",
        platform: "codex",
        model: "model-a",
      }),
      reviewRound: 1,
      slotState: "done",
    },
  ]);

  const result = await invoke(f, "report", "render");
  assert.equal(result.exit, 0, result.output.summary);

  assert.match(reviewsOf(f), /<th scope="row">model-a</u);
  assert.match(pageOf(f), /Found by model-a</u);
});

test("report render groups the files by plan task, only when there are several", async () => {
  for (const [count, grouped] of [
    [1, false],
    [2, true],
  ] as const) {
    const f = await fixture(count);
    await completeFixture(f);

    const result = await invoke(f, "report", "render");
    assert.equal(result.exit, 0, result.output.summary);

    assert.equal(
      /<summary>Task 1 <small>1 file<\/small>/u.test(pageOf(f)),
      grouped
    );
  }
});

test("report render counts a fix that got a light review as reviewed, and a later ruling settles a put-off finding", async () => {
  const f = await fixture(1);
  const repo = await completeFixture(f);
  const { head } = await commitReviewFix(f, repo, 1, "repair");

  saveRound(f.session, "code-integration", 1, {
    metadata: {
      cap: 3,
      startSeq: 0,
      scope: "Full review",
      target: { base: repo.base, head: repo.head },
      spec: { path: "/work.spec.md", hash: `sha256:${"a".repeat(64)}` },
      roster: [{ slot: "reviewer", reserve: false }],
    },
    slots: [doneSlot("reviewer")],
    findings: [{ id: "R1-F001", severity: "SHOULD", defect: "Slow path" }],
  });

  const rule = async (ruling: string) => {
    await append(f, {
      kind: "ruling",
      by: "orchestrator",
      data: {
        subject: "review:code-integration:R1-F001",
        ruling,
        ...(ruling === "accepted" && { fix: "proposed" }),
        rationale: "because",
      },
    });

    const result = await invoke(f, "report", "render");
    assert.equal(result.exit, 0, result.output.summary);

    return pageOf(f);
  };

  const before = await rule("deferred");
  assert.match(before, /1 problem put off/u);
  assert.match(before, /1 unreviewed fix/u);

  await append(f, {
    kind: "note",
    by: "orchestrator",
    key: liteNoteKey("code-integration", 1, 1),
    data: { text: `kind code; commits=${head}` },
  });

  const after = await rule("accepted");
  assert.doesNotMatch(after, /put off|unreviewed fix/u);
  assert.match(
    after,
    /<b><a href="#all-findings">1 code finding, none open<\/a><\/b> <span>1 round by AI agents\.<\/span>/u
  );
});

test("report refuses to complete without an integration and to render with a positional argument", async () => {
  const f = await fixture();

  const complete = await invoke(f, "report", "complete");
  assert.equal(complete.exit, 4);
  assert.equal(complete.output.reason, "no-integration");
  assert.equal(
    fs.existsSync(path.join(f.session, "report.walkthrough.html")),
    false
  );

  const positional = await invoke(f, "report", "render", "unexpected");
  assert.equal(positional.exit, 1);
  assert.equal(positional.output.reason, "usage");
});

const warningOf = ({ value }: { value: unknown }) =>
  narrow(value, withFields({ warning: optional(jsonText) })).warning;

const diagnosticsJsonPath = (f: { session: string }) =>
  path.join(f.session, "diagnostics.json");

const enableDiagnostics = (f: { skillRoot: string }) => {
  fs.writeFileSync(
    path.join(f.skillRoot, "config.local.jsonc"),
    JSON.stringify(minimalConfig({ diagnostics: true }))
  );
};

test("report render diagnostics toggle honors config setting for render and complete", async () => {
  const fEnabled = await fixture(1);

  enableDiagnostics(fEnabled);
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

  const fDisabled = await fixture();

  fs.writeFileSync(
    path.join(fDisabled.skillRoot, "config.local.jsonc"),
    JSON.stringify(minimalConfig({ diagnostics: false }))
  );
  fs.writeFileSync(diagnosticsJsonPath(fDisabled), "keep\n");
  const result = await invoke(fDisabled, "report", "render");
  assert.equal(result.exit, 0);
  assert.equal(
    fs.existsSync(path.join(fDisabled.session, "diagnostics.md")),
    false
  );
  await completeFixture(fDisabled);
  const complete = await invoke(fDisabled, "report", "complete");
  assert.equal(complete.exit, 0, complete.output.summary);
  assert.equal(warningOf(complete), undefined);
  assert.equal(
    fs.existsSync(path.join(fDisabled.session, "diagnostics.md")),
    false
  );
  assert.equal(
    fs.readFileSync(diagnosticsJsonPath(fDisabled), "utf-8"),
    "keep\n"
  );
});

const sizeOf = (f: { session: string }) => {
  const { files, added, removed } = readJson(
    diagnosticsJsonPath(f),
    withFields({
      summary: withFields({
        delivered: withFields({
          files: jsonObject,
          added: jsonObject,
          removed: jsonObject,
        }),
      }),
    })
  ).summary.delivered;

  return { files, added, removed };
};

test("the delivered size is that of the walkthrough's files, and unmeasured without a delivery or after a failed read", async () => {
  const f = await fixture(1);
  enableDiagnostics(f);
  const unmeasured = { state: "unavailable" };
  const none = { files: unmeasured, added: unmeasured, removed: unmeasured };

  await invoke(f, "report", "render");
  assert.deepEqual(sizeOf(f), none);

  // A binary file counts as a file without lines.
  const repo = await completeFixture(f, { "logo.bin": "\0\u0001\0" });
  const completed = await invoke(f, "report", "complete");
  assert.equal(completed.exit, 0, completed.output.summary);

  const size = {
    files: { state: "exact", value: 2 },
    added: { state: "exact", value: 1 },
    removed: { state: "exact", value: 0 },
  };

  assert.deepEqual(sizeOf(f), size);
  assert.match(pageOf(f), /2 files changed<\/a>, 1 line added, 0 removed/u);

  fs.rmSync(diagnosticsJsonPath(f));
  await invoke(f, "diagnostics", "render");
  assert.deepEqual(sizeOf(f), size);

  repo.git.fail((args) => args.includes("--numstat"), {
    stderr: "fatal: unreadable",
  });
  const rendered = await invoke(f, "diagnostics", "render");
  assert.equal(rendered.exit, 0, rendered.output.summary);
  assert.deepEqual(sizeOf(f), none);

  fs.writeFileSync(
    path.join(f.skillRoot, "config.local.jsonc"),
    JSON.stringify(minimalConfig({ diagnostics: false }))
  );
  f.deps.run = () => {
    throw new Error("diagnostics off starts no Git");
  };

  const off = await invoke(f, "diagnostics", "render");
  assert.equal(off.exit, 0);
});

const sectionOf = (f: { session: string }) =>
  defined(/<section class="spend">.*?<\/section>/su.exec(pageOf(f))?.[0]);

const reviewsOf = (f: { session: string }) =>
  defined(
    /<section class="spend reviews">.*?<\/section>/su.exec(pageOf(f))?.[0]
  );

test("the cost section is the same with diagnostics on and off", async () => {
  const f = await fixture(1);

  writeCapture(
    f.session,
    "work.json",
    captureBody("check-run", { start: 1000, end: 6000 })
  );
  const first = await invoke(f, "report", "render");
  assert.equal(first.exit, 0);
  const off = sectionOf(f);
  assert.match(off, /Total time<\/dt><dd>5s</u);
  const offReviews = reviewsOf(f);

  enableDiagnostics(f);
  const second = await invoke(f, "report", "render");
  assert.equal(second.exit, 0);
  assert.equal(sectionOf(f), off);
  assert.equal(reviewsOf(f), offReviews);
});

test("a measurement that fails leaves a complete page and, with diagnostics off, no warning", async () => {
  const f = await fixture(1);

  patchManifest(f.session, { createdAt: new Date(100).toISOString() });

  // Only the measurement asks for the home folder, which holds the host's session store.
  for (const name of ["HOME", "USERPROFILE"]) {
    Object.defineProperty(f.deps.env, name, {
      get: () => {
        throw new Error("host store");
      },
    });
  }

  const result = await invoke(f, "report", "render", "--host", "claude");

  assert.equal(result.exit, 0, result.output.summary);
  assert.equal(warningOf(result), undefined);
  assert.match(sectionOf(f), /not measured: the calculation failed/u);
  assert.match(reviewsOf(f), /not measured: the calculation failed/u);
  assert.ok(pageOf(f).includes("Full detail"));
});

// The seam fails only the rename to one file, so the other writes and the gate run as in production.
test("json write: report complete keeps its gate result and puts the JSON warning before the retro warning", async (t) => {
  const f = await fixture(1);

  try {
    enableDiagnostics(f);
    writeJson(diagnosticsJsonPath(f), { schemaVersion: 2, stale: true });
    await completeFixture(f);
    failRename(t, diagnosticsJsonPath(f), "EACCES");
    const completed = await invoke(f, "report", "complete");

    assert.equal(completed.exit, 0, completed.output.summary);
    assert.equal(completed.output.ok, true);
    assert.equal(fs.existsSync(diagnosticsJsonPath(f)), false);
    assert.equal(
      fs.existsSync(path.join(f.session, "report.walkthrough.html")),
      true
    );
    assert.match(
      defined(warningOf(completed)),
      /^diagnostics\.json not written \(EACCES\); Host retro missing: /u
    );
  } finally {
    t.mock.restoreAll();
  }
});

test("report complete names the error code of a failed diagnostics render", async (t) => {
  const f = await fixture(1);

  try {
    enableDiagnostics(f);
    await completeFixture(f);
    failRename(t, path.join(f.session, "diagnostics.md"), "EACCES");
    const completed = await invoke(f, "report", "complete");

    assert.equal(completed.exit, 0, completed.output.summary);
    assert.match(
      defined(warningOf(completed)),
      /^diagnostics render failed \(EACCES\); Host retro missing: /u
    );
  } finally {
    t.mock.restoreAll();
  }
});

const ruledNote = (id: string, rule: string) => ({
  id,
  component: "SKILL.md",
  rule,
  category: "speed",
  evidence: "e",
  impact: "i",
  proposedFix: "p",
});

test("report complete returns the note warnings of the render, checked against the shipped headings", async () => {
  const f = await fixture(1);

  enableDiagnostics(f);
  await completeFixture(f);
  fs.mkdirSync(path.join(f.skillRoot, "references"), { recursive: true });
  fs.writeFileSync(
    path.join(f.skillRoot, "references", "review-rules.md"),
    "# Rules\n\n## Adjudicate\n"
  );

  writeJson(path.join(f.session, ".state", "retro.json"), [
    { id: "readme", component: "README.md" },
    ruledNote("kept", "references/review-rules.md#adjudicate"),
    ruledNote("stale", "references/review-rules.md#private-heading"),
  ]);
  const completed = await invoke(f, "report", "complete");
  assert.equal(completed.exit, 0, completed.output.summary);
  const warning = defined(warningOf(completed));

  const rendered = await invoke(f, "diagnostics", "render");
  assert.equal(rendered.exit, 0, rendered.output.summary);
  assert.equal(warning, warningOf(rendered));
  assert.ok(warning.includes("readme (unknown component)"), warning);
  assert.match(warning, /Retro notes without a valid rule: stale\. /u);
  assert.doesNotMatch(warning, /private/u);
});

test("report render leaves the retro warning to report complete", async () => {
  const f = await fixture(1);

  enableDiagnostics(f);
  await completeFixture(f);
  const rendered = await invoke(f, "report", "render");
  assert.equal(rendered.exit, 0, rendered.output.summary);
  assert.equal(warningOf(rendered), undefined);
  assert.doesNotMatch(rendered.output.summary, /retro/iu);

  const completed = await invoke(f, "report", "complete");
  assert.match(defined(warningOf(completed)), /^Host retro missing: /u);
});

test("report render names each integration change as a new, edited or deleted file", async () => {
  const f = await fixture(1);

  f.artifact("edited.txt", "before\n");
  f.artifact("removed.txt", "before\n");
  const repo = await openIntegration(f);
  fs.rmSync(path.join(repo.checkout, "removed.txt"));
  await repo.commit({ "edited.txt": "after\n" });

  const rendered = await invoke(f, "report", "render");
  assert.equal(rendered.exit, 0, rendered.output.summary);

  assert.deepEqual(
    new Set(
      [
        ...pageOf(f).matchAll(
          /<span class="path"><span class="name">(?<entry>.*?)<\/span><\/span>/gu
        ),
      ].map(({ groups }) => groups?.["entry"]?.replaceAll(/<[^>]*>/gu, ""))
    ),
    new Set(["edited.txt", "removed.txt (deleted)", "src/task-1.ts (added)"])
  );
});

test("report render maps invalid or unreadable config to config-invalid", async () => {
  const f = await fixture();

  for (const config of ['{"diagnostics":"yes"}\n', "{broken"]) {
    fs.writeFileSync(path.join(f.skillRoot, "config.local.jsonc"), config);
    const result = await invoke(f, "report", "render");
    assert.equal(result.exit, 2);
    assert.equal(result.output.reason, "config-invalid");
    assert.equal(
      fs.existsSync(path.join(f.session, "report.walkthrough.html")),
      false
    );
  }

  // A directory in place of the local file makes its read fail; the read must not fall through to `config.jsonc`.
  fs.rmSync(path.join(f.skillRoot, "config.local.jsonc"));
  fs.mkdirSync(path.join(f.skillRoot, "config.local.jsonc"));
  fs.writeFileSync(
    path.join(f.skillRoot, "config.jsonc"),
    JSON.stringify(minimalConfig({ diagnostics: true }))
  );
  const result = await invoke(f, "report", "render");
  assert.equal(result.exit, 2);
  assert.equal(result.output.reason, "config-invalid");
  assert.equal(fs.existsSync(path.join(f.session, "diagnostics.md")), false);
});

test("diagnostics damage cannot suppress successful report completion", async () => {
  const f = await fixture(1);

  enableDiagnostics(f);
  await completeFixture(f);
  fs.writeFileSync(path.join(f.session, ".state", "retro.json"), "{bad");
  writeCapture(f.session, "broken.json", { notACapture: true });
  const rendered = await invoke(f, "report", "render");
  assert.equal(rendered.exit, 0);

  const stored = parseDiagnostics(
    fs.readFileSync(path.join(f.session, "diagnostics.json"), "utf-8")
  );

  assert.ok("report" in stored);
  assert.equal(stored.report.provenance?.collection?.state, "partial");
  fs.rmSync(path.join(f.session, "diagnostics.md"));
  fs.mkdirSync(path.join(f.session, "diagnostics.md"));
  const result = await invoke(f, "report", "complete");
  assert.equal(result.exit, 0, result.output.summary);
  assert.equal(result.output.ok, true);

  assert.equal("diagnostics" in narrow(result.value, withFields({})), false);
  assert.ok(fs.existsSync(path.join(f.session, "report.walkthrough.html")));
});

test("a landed delivery renders its caller commit from source with its retained ref", async () => {
  const f = await fixture(1);

  const { base, head } = await completeFixture(f);

  await appendRecords(
    f.session,
    {
      kind: "integrate",
      by: "tool",
      data: {
        phase: "delivered",
        dest: { path: f.root, branch: "main" },
        from: base,
        source: head,
      },
    },
    f.deps
  );
  await appendRecords(
    f.session,
    {
      kind: "integrate",
      by: "tool",
      data: { phase: "committed", commit: "d".repeat(40), source: head },
    },
    f.deps
  );
  const result = await invoke(f, "report", "render");
  assert.equal(result.exit, 0);

  assert.match(pageOf(f), /Commit dddddddddddd on main/u);

  const { delivered } = narrow(
    result.value,
    withFields({
      delivered: withFields({
        source: jsonText,
        commit: jsonText,
        branch: jsonText,
        ref: jsonText,
      }),
    })
  );

  assert.equal(delivered.source, head);
  assert.equal(delivered.commit, "d".repeat(40));
  assert.equal(delivered.branch, "main");
  assert.match(delivered.ref, /^refs\/dispatch\/[^\s/]+\/delivered-source$/u);
});

const commitReviewFix = async (
  f: Awaited<ReturnType<typeof fixture>>,
  repo: IntegrationGit,
  round: number,
  reason: string
) => {
  const reviewFix = {
    review: "code-integration",
    round,
    generation: 1,
    findings: [`R${round}-F001`],
    from: repo.head,
  };

  const fixed = await repo.commit(
    { "src/shared.ts": "shared\n", "src/task-1.ts": "fixed\n" },
    formatFixCommit({
      session: readManifest(f.session).safeSessionId,
      why: reason,
      reviewFix,
    }).join("\n\n")
  );

  await appendRecords(
    f.session,
    {
      kind: "integrate",
      by: "tool",
      data: { phase: "fix", commit: fixed.head, reason, reviewFix },
    },
    f.deps
  );

  return fixed;
};

test("review fix status: no current verification leaves the fix not verified", async () => {
  const f = await fixture(1);

  const repo = await completeFixture(f);

  const { head } = await commitReviewFix(f, repo, 3, "repair accepted SHOULD");

  const result = await invoke(f, "report", "render");
  assert.equal(result.exit, 0);

  const value = narrow(
    result.value,
    withFields({
      reviewFixes: listOf(
        withFields({
          commit: jsonText,
          status: jsonText,
        })
      ),
    })
  );

  assert.equal(value.reviewFixes.length, 1);
  const fix = defined(value.reviewFixes[0]);
  assert.equal(fix.commit, head);
  assert.equal(fix.status, "not verified");

  assert.match(pageOf(f), /<li>repair accepted SHOULD \(not verified\)<\/li>/u);
});

test("report render states the plan risk tier alone when its Risk field has no em-dash reason", async () => {
  for (const [risk, expected] of [
    ["high", /<b>High risk: <\/b>No reason recorded\.<\/p>/u],
    [
      "low — keeps old layout — and more",
      /<b>Low risk: <\/b>keeps old layout — and more<\/p>/u,
    ],
  ] as const) {
    const f = await fixture(1);

    fs.writeFileSync(
      path.join(f.root, "report.plan.md"),
      withHeader(reportPlan(1), { risk })
    );

    const result = await invoke(f, "report", "render");
    assert.equal(result.exit, 0, result.output.summary);

    assert.match(pageOf(f), expected);
  }
});

const reviewedFixOf = ({ value }: { value: unknown }) =>
  defined(
    narrow(
      value,
      withFields({
        reviewFixes: listOf(withFields({ status: jsonText })),
      })
    ).reviewFixes[0]
  );

test("review fix status: completed re-review retains earlier fixes", async () => {
  const f = await fixture(1);

  fs.writeFileSync(
    path.join(f.root, "report.plan.md"),
    withHeader(reportPlan(1), { risk: "med — inspect the delivered behavior" })
  );

  saveRound(f.session, "review-alpha", 1, {
    metadata: {
      cap: 3,
      spec: { path: "/work.spec.md", hash: "x" },
      target: { base: "c".repeat(40), head: "d".repeat(40) },
    },
    findings: [
      { id: "R1-F001", severity: "SHOULD", defect: "First fault" },
      { id: "R1-F002", severity: "SHOULD", defect: "Second fault" },
    ],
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

  const repo = await completeFixture(f);
  const { base, head: baseline } = repo;

  const { head: commit, tree } = await commitReviewFix(
    f,
    repo,
    3,
    "repair accepted SHOULD"
  );

  const fold = foldLedger(f.session);
  const artifacts = currentHashes(f.root, binding(fold));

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

  const integrationRound = (head: string) => ({
    cap: 3,
    startSeq: foldLedger(f.session).lastSeq,
    target: { base, head },
    artifacts,
    spec: { path: "/work.spec.md", hash: artifacts.spec },
    roster: [{ slot: "reviewer", reserve: false }],
  });

  saveRound(f.session, "code-integration", 3, {
    metadata: { ...integrationRound(baseline), scope: "Full review" },
    slots: [
      doneSlot("reviewer", {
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
      }),
    ],
    findings: [finding],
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
  await recordPlanChecks(f, tree);
  await recordDelivered(f, commit);

  const result = await invoke(f, "report", "render");
  assert.equal(result.exit, 0);

  const value = narrow(
    result.value,
    withFields({
      reviewFixes: listOf(
        withFields({
          status: jsonText,
        })
      ),
    })
  );

  assert.equal(
    defined(defined(value.reviewFixes[0])).status,
    "verified but not re-reviewed"
  );

  const page = pageOf(f);

  assert.match(
    page,
    /<p>First fault<\/p>.*?<dt>Reason<\/dt><dd>The change is not needed/su
  );
  assert.match(
    page,
    /1 problem put off<\/summary><div class="nest"><ul><li>Second fault<\/li><\/ul><\/div>/u
  );
  assert.match(page, /1 unreviewed fix/u);
  assert.match(
    page,
    /<li>repair accepted SHOULD \(verified but not re-reviewed\)<\/li>/u
  );

  saveRound(f.session, "code-integration", 4, {
    metadata: {
      ...integrationRound(commit),
      mode: "rereview",
      scope: "Re-review round 4 (full)",
    },
    slots: [doneSlot("reviewer")],
    findings: [],
  });
  const reviewed = await invoke(f, "report", "render");
  assert.equal(reviewed.exit, 0);

  assert.equal(
    reviewedFixOf(reviewed).status,
    "re-reviewed",
    "Retain the fix after the integration review starts after it"
  );
  saveRound(f.session, "code-integration", 5, {
    metadata: {
      generation: 2,
      target: { base, head: commit },
      mode: "rereview",
      scope: "Re-review round 5 (full)",
    },
  });

  for (const removed of [false, true]) {
    if (removed) {
      fs.rmSync(integrationDir(f.session), {
        recursive: true,
      });
    }

    const rendered = await invoke(f, "report", "render");
    assert.equal(rendered.exit, 0, rendered.output.summary);

    assert.equal(reviewedFixOf(rendered).status, "re-reviewed");

    const retained = pageOf(f);

    assert.doesNotMatch(retained, /unreviewed fix/u);
    assert.match(retained, /<li>repair accepted SHOULD \(re-reviewed\)<\/li>/u);
  }
});

for (const roundKind of [
  "unfinished",
  "all-failed",
  "confirmation-only",
] as const) {
  test(`review fix status: ${roundKind} rounds do not count as re-review`, async () => {
    const f = await fixture(1);

    const repo = await completeFixture(f);
    const { head, tree } = await commitReviewFix(f, repo, 1, "repair");

    await recordPlanChecks(f, tree);
    await recordDelivered(f, head);

    const round = {
      generation: 2,
      target: { base: gitId("base"), head },
      scope:
        roundKind === "confirmation-only"
          ? "Re-review round 2 (confirmation-only)"
          : "Re-review round 2 (full)",
      mode: roundKind === "confirmation-only" ? "confirmation" : "rereview",
      roster: [
        { slot: "codex[0]", reserve: false },
        { slot: "codex[1]", reserve: true },
      ],
    };

    const dir = saveRound(f.session, "code-integration", 2, {
      metadata: round,
      slots: [
        roundKind === "all-failed"
          ? failedSlot("codex[0]")
          : doneSlot("codex[0]"),
      ],
      ...(roundKind !== "unfinished" && { findings: [] }),
    });

    saveSlot(dir, doneSlot("codex[0]"));

    const status = async () => {
      const result = await invoke(f, "report", "render");
      assert.equal(result.exit, 0, result.output.summary);

      return narrow(
        result.value,
        withFields({ reviewFixes: listOf(withFields({ status: jsonText })) })
      ).reviewFixes[0]?.status;
    };

    assert.equal(await status(), "verified but not re-reviewed");

    if (roundKind === "all-failed") {
      saveSlot(
        dir,
        doneSlot("codex[0]", { responder: { slot: "codex[1]" } }),
        2
      );
      assert.equal(await status(), "re-reviewed");

      // A reviewed commit that Git pruned proves no review, and the report still renders.
      saveRound(f.session, "code-integration", 2, {
        metadata: {
          ...round,
          target: { base: gitId("base"), head: gitId("pruned") },
        },
      });

      assert.equal(await status(), "verified but not re-reviewed");
    }
  });
}

test("walkthrough reports coverage unreadable state and open slots beside review-fix records", async () => {
  const f = await fixture(1);

  const repo = await completeFixture(f);
  await commitReviewFix(f, repo, 1, "repair accepted SHOULD");

  const dir = saveRound(f.session, "code-integration", 1, {
    metadata: {
      cap: 3,
      startSeq: 0,
      scope: "Full review",
      target: { base: repo.base, head: repo.head },
      spec: {
        path: path.join(f.root, "brief.spec.md"),
        hash: `sha256:${"a".repeat(64)}`,
      },
      roster: [
        { slot: "codex[0]", reserve: false },
        { slot: "opencode[1]", reserve: false },
      ],
    },
    slots: [doneSlot("opencode[1]"), failedSlot("codex[0]")],
    findings: [],
  });

  const render = async () => {
    const result = await invoke(f, "report", "render");
    assert.equal(result.exit, 0, result.output.summary);

    return pageOf(f);
  };

  // A failed slot file with no failure entry cannot be trusted, yet the report still renders.
  const unreadable = await render();
  assert.match(unreadable, /The review records cannot be read/u);
  saveAttempts(dir, [failedAttempt("codex[0]", 1)]);
  assert.match(
    await render(),
    /Reviewer codex\[0\] did not complete a review of the whole change\./u
  );
});

test("report render reports missing after a later failure on the same tree", async () => {
  const f = await fixture(1);

  const { tree } = await openIntegration(f);
  await recordPlanChecks(f, tree);

  const [command] = loadPlan(
    foldLedger(f.session),
    readManifest(f.session)
  ).checks;

  const passed = await invoke(f, "report", "render");
  assert.equal(passed.exit, 0);

  await append(f, {
    kind: "evidence",
    by: "tool",
    data: checkEvidence(defined(command), tree, { exit: 1 }),
  });

  const failed = await invoke(f, "report", "render");
  assert.equal(failed.exit, 0);

  assert.equal(statusOf(failed, "SC1"), "missing");
});

const putRoot = (f: { root: string }, relative: string, body: string) => {
  const file = path.join(f.root, relative);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, body);
};

const summaryAfterCleanSync = async (changed: boolean) => {
  const f = await fixture(
    1,
    reportPlan(1).replace(
      "(REQ-1 · check)",
      "(REQ-1 · inspect)\n  - Review: artifact: src/task-1.ts; scenario: read it; pass: it matches"
    )
  );

  const repo = await openIntegration(f);

  await append(f, {
    kind: "ruling",
    by: "orchestrator",
    data: {
      subject: "inspection:SC1",
      ruling: "met",
      rationale: "read src/task-1.ts",
    },
  });

  const callerFile = {
    [changed ? "src/task-1.ts" : "src/caller.ts"]: "caller\n",
  };

  for (const [name, body] of Object.entries(callerFile)) {
    putRoot(f, name, body);
  }

  const caller = repo.git.commit(f.root);
  const merge = await repo.commit(callerFile);

  await append(f, {
    kind: "integrate",
    by: "tool",
    data: {
      phase: "synced",
      from: repo.base,
      to: caller,
      head: repo.head,
      merge: merge.head,
    },
  });

  const rendered = await invoke(f, "report", "render");

  assert.equal(rendered.exit, 0);

  return {
    states: narrow(
      rendered.value,
      withFields({ statuses: listOf(withFields({ state: jsonText })) })
    )
      .statuses.map((row) => row.state)
      .toSorted(),
    page: pageOf(f),
  };
};

test("report render counts an inspection that a clean sync preserved and asks again after a changed path", async () => {
  const preserved = await summaryAfterCleanSync(false);

  assert.deepEqual(preserved.states, ["inspected", "missing"]);

  assert.match(preserved.page, /<span class="chip r">Read, not run<\/span>/u);

  const changed = await summaryAfterCleanSync(true);

  assert.deepEqual(changed.states, ["missing", "missing"]);
  assert.doesNotMatch(
    changed.page,
    /<span class="chip r">Read, not run<\/span>/u
  );
});

// SECTION: proof section
type ProofFixture = Awaited<ReturnType<typeof fixture>>;

type Fixture = ReturnType<typeof sessionFixture>;

const SPEC = "docs/verified.spec.md";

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

const withProof = async (body: (f: ProofFixture) => Promise<void>) => {
  const f = await fixture();

  await completeFixture(f);
  putSession(f, "verification/report.txt", "# Report\n");
  putSession(f, "verification/proof.png", "png");
  await body(f);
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
    page: readOutput(f, "report.walkthrough.html"),
    summary: readOutput(f, "verification-summary.md"),
  };
};

const warningLines = (rendered: string) =>
  rendered
    .split("\n")
    .filter((entry) => entry.startsWith("- Warning: "))
    .map((entry) => entry.slice("- Warning: ".length));

test("report render shows a claim's recorded image beside the claim in the idea that cites it", async () => {
  await withProof(async (f) => {
    await addVerification(
      f,
      1,
      { rows: [observedRow("A1", "REQ-1")] },
      { outcome: "proved" }
    );
    await writeStory(f, {
      ideas: [
        {
          title: "New content",
          before: "Old",
          after: "New",
          code: [{ path: "src/task-1.ts", lines: "1" }],
          proof: [{ refs: ["A1"] }],
        },
      ],
    });

    const { page } = await renderReport(f);

    assert.match(
      defined(page),
      /<span>it worked<\/span><\/p><p class="how"><b>How:<\/b> ran the flow<\/p><div class="shots"><figure><div class="shot"><div class="viewer" id="shot-1" popover><img alt="claim an internal reference" src="data:image\/png;base64,cG5n">/u
    );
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

test("the page names an uncovered late fix and an open re-check until a ruling covers the fix", async () => {
  await withProof(async (f) => {
    const fix = "5".repeat(40);

    await addVerification(f, 1, { rows: [inspectedRow("A1", "REQ-1")] });
    await addFix(f, fix, "tidy the parser");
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

    const { page: open } = await renderReport(f);

    assert.match(
      defined(open),
      /not covered by any verification: <\/b>tidy the parser/u
    );
    assert.match(
      defined(open),
      /repeat verification is still owed: <\/b>repair touched proved behaviour/u
    );

    await addRuling(f, `late-fix:${fix}`, "unaffected", "docs only");

    const { page: closed } = await renderReport(f);

    assert.doesNotMatch(
      defined(closed),
      /not covered by any verification|still owed/u
    );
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

test("the summary of records of another tree lists only its own cycles and no fix of the integration", async () => {
  await withProof(async (f) => {
    await addBrief(f, 1, 0);
    atSecond(f, 20);
    await addVerification(f, 1, { rows: [inspectedRow("A1", "REQ-1")] });
    await addBrief(f, 2, 30);
    atSecond(f, 90);
    await addOther(f, 2, [inspectedRow("C1", "REQ-1")]);
    await addFix(f, "5".repeat(40), "tidy the parser");

    const { summary } = await renderReport(f);

    assert.deepEqual(cycleLines(defined(summary)), [
      "cycle 2: 1m 0s · reports returned 1 · briefs rendered 1",
    ]);
    assert.doesNotMatch(defined(summary), /tidy the parser/u);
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

    await recordBound(f, bind);
  }

  return f;
};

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

  await addOther(f, 1, [observedRow("A1", "REQ-1")], {
    outcome: "proved",
    artifacts: ["verification/proof.png"],
    dirty: true,
  });

  const result = await invoke(f, "report", "render");
  assert.equal(result.exit, 0, result.output.summary);
  assert.deepEqual(
    narrow(
      result.value,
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
  assert.ok(
    summary.includes(`- **HEAD:** \`${HEAD}\` plus uncommitted changes`),
    summary
  );
  assert.match(
    summary,
    /<summary>Artifacts \(1\)<\/summary>\n\n- \[verification\/proof\.png\]/u
  );
  assertLinksResolve(f, summary);
  assert.deepEqual(
    fs.readdirSync(f.session).filter((name) => name.includes(".walkthrough.")),
    []
  );
});

test("report render standalone summary lists later no-op records and shows a lone no-op without rows", async () => {
  const f = await unboundFixture();

  await addOther(f, 1, undefined, { reason: "no launch" });
  await invoke(f, "report", "render");

  const only = defined(readOutput(f, "verification-summary.md"));
  assert.ok(only.includes("- **Outcome:** no-op (cycle 1)"), only);
  assert.ok(only.includes("  - Runtime claims: none recorded\n"), only);
  assert.ok(!only.includes("No-op, cycle"), only);

  await addVerification(
    f,
    2,
    { rows: [inspectedRow("A1", "REQ-1")], limits: ["no browser"] },
    { target: "other" }
  );
  await addOther(f, 3, undefined, { reason: "skipped again" });
  await invoke(f, "report", "render");

  const later = defined(readOutput(f, "verification-summary.md"));
  assert.ok(later.includes("- **Outcome:** partial (cycle 2)"), later);
  assert.ok(later.includes("| A1 | REQ-1 | claim A1 |"), later);
  assert.ok(later.includes("- Limit, cycle 2: no browser"), later);
  assert.ok(later.includes("- No-op, cycle 3: skipped again"), later);
});

test("report render standalone summary lists every other report of its records once and the proof report only on its Report line", async () => {
  const f = await unboundFixture();

  for (const name of [
    "1/report.txt",
    "1/report-2.txt",
    "2/report.txt",
    "2/notes.txt",
  ]) {
    putSession(f, `verification/${name}`, "# Report\n");
  }

  for (const cycle of [1, 2]) {
    await addOther(f, cycle, [notProvedRow(`C${cycle}`, "REQ-1")], {
      report: `verification/${cycle}/report.txt`,
      ...(cycle === 2 && {
        reports: ["verification/1/report.txt", "verification/2/report.txt"],
      }),
    });
  }

  await invoke(f, "report", "render");

  const text = defined(readOutput(f, "verification-summary.md"));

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
});

test("report render standalone summary warns of its gaps and concerns and gives each concern its latest ruling", async () => {
  const f = await unboundFixture();
  putRoot(f, SPEC, cleanSpec(2));

  // A ruling on a concern of the integration tree is not unmatched here.
  await addVerification(f, 1, {
    rows: [inspectedRow("A1", "REQ-1")],
    concerns: [CONCERN],
  });
  await addRuling(f, "concern:1:C1", "accepted");

  await addVerification(
    f,
    3,
    {
      rows: [inspectedRow("B1", "REQ-1")],
      concerns: [CONCERN, SECOND_CONCERN],
    },
    { target: "other", spec: SPEC }
  );
  await addRuling(f, "concern:3:C1", "deferred", "later");
  await addRuling(f, "concern:3:C1", "accepted", "agreed");
  await addRuling(f, "concern:8:C1", "accepted");
  await addVerification(f, 4, undefined, {
    target: "other",
    spec: SPEC,
    open: ["4:V1"],
  });
  await invoke(f, "report", "render");

  const summary = defined(readOutput(f, "verification-summary.md"));

  assert.ok(
    summary.includes("- **Spec:** `docs/verified.spec.md` · sha256:"),
    summary
  );
  assert.deepEqual(warningLines(summary), [
    "REQ-2 has no row (gap)",
    "cycle 4 holds no claim row of its own",
    "concern 3:C2 reported as C1",
    "concern subject concern:8:C1 matches no stored concern",
  ]);

  const disposition = (id: string) =>
    new RegExp(`- ${id} \\(cycle 3\\): .* Disposition: (?<text>.*)`, "u").exec(
      summary
    )?.groups?.["text"];

  assert.equal(disposition("C1"), "accepted — agreed");
  assert.equal(disposition("C2"), "none");
});

test("report render standalone summary says why it computed no REQ gaps, except for a no-op record that names a spec", async () => {
  const warningsOf = async (data: JsonObject, noOp = false) => {
    const f = await unboundFixture();
    putRoot(f, SPEC, cleanSpec(1));
    putRoot(f, "brief.spec.md", "# Brief\n");
    await addOther(
      f,
      1,
      noOp ? undefined : [inspectedRow("A1", "REQ-1")],
      data
    );
    await invoke(f, "report", "render");

    return warningLines(defined(readOutput(f, "verification-summary.md")));
  };

  const unnamed = ["no spec named; REQ gaps not computed"];

  assert.deepEqual(await warningsOf({}), unnamed);
  assert.deepEqual(await warningsOf({}, true), unnamed);
  assert.deepEqual(await warningsOf({ spec: SPEC }), []);
  assert.deepEqual(await warningsOf({ spec: "brief.spec.md" }), [
    "spec brief.spec.md has no readable REQ list; REQ gaps not computed",
  ]);
  assert.deepEqual(await warningsOf({ spec: "brief.spec.md" }, true), []);
});

test("report render standalone summary refuses without a bound plan and without a record of another tree", async () => {
  for (const withRecord of [false, true]) {
    const f = await unboundFixture();

    if (withRecord) {
      // A record without a target reads as an integration record and gives no summary.
      await addVerification(f, 1, { rows: [inspectedRow("A1", "REQ-1")] });
    }

    const result = await invoke(f, "report", "render");
    assert.equal(result.exit, 4);
    assert.equal(result.output.reason, "lint-errors");
    assert.match(
      result.output.summary,
      // `toolkit.md` documents this refusal summary.
      /No bound plan and no verification record of another tree/u
    );
    assert.equal(readOutput(f, "verification-summary.md"), undefined);
  }
});

test("report render standalone summary treats a bind record without a plan as unbound", async () => {
  const f = await unboundFixture({
    spec: "brief.spec.md",
    design: "brief.design.md",
  });

  await addOther(f, 1, [inspectedRow("A1", "REQ-1")]);

  const result = await invoke(f, "report", "render");
  assert.equal(result.exit, 0, result.output.summary);
  assert.ok(
    defined(readOutput(f, "verification-summary.md")).includes("| A1 |")
  );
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
      "summaryPath" in narrow(without.result.value, withFields({})),
      false
    );

    await addOther(f, 2, [inspectedRow("B1", "REQ-2")], { reason: "named" });

    const { result, page, summary } = await renderReport(f);
    assert.ok(defined(page).includes("All 1 claim and"));
    assert.ok(defined(page).includes("ran the flow \u2192 it worked"));
    assert.ok(defined(summary).includes("| B1 | REQ-2 |"));
    assert.ok(!defined(summary).includes("| A1 |"));
    assert.doesNotMatch(defined(summary), /Checks run|Declared but not run/u);
    assert.equal(
      narrow(result.value, withFields({ summaryPath: jsonText })).summaryPath,
      "verification-summary.md"
    );
  });
});

test("report render standalone summary returns its write fault after the page and rewrites both on the next run", async () => {
  await withProof(async (f) => {
    await addOther(f, 1, [inspectedRow("B1", "REQ-2")]);

    const target = path.join(f.session, "verification-summary.md");
    fs.mkdirSync(target);

    const failed = await invoke(f, "report", "render");
    assert.notEqual(failed.exit, 0);
    assert.ok(defined(readOutput(f, "report.walkthrough.html")));

    fs.rmSync(target, { recursive: true });
    fs.rmSync(path.join(f.session, "report.walkthrough.html"));

    const { page, summary } = await renderReport(f);
    assert.ok(defined(page));
    assert.ok(defined(summary).includes("| B1 | REQ-2 |"));
  });
});

test("report render shows the fix made on each accepted finding that a fix commit names", async () => {
  const f = await fixture(1);
  const repo = await completeFixture(f);

  saveRound(f.session, "code-integration", 3, {
    findings: ["R3-F001", "R3-F002"].map((id, index) => ({
      id,
      severity: "SHOULD",
      defect: `Fault ${id}`,
      proposedFix: `Repair ${["one", "two"][index]}`,
    })),
  });

  for (const id of ["R3-F001", "R3-F002"]) {
    await appendRecords(
      f.session,
      {
        kind: "ruling",
        by: "orchestrator",
        key: `accept-${id}`,
        data: {
          subject: `review:code-integration:${id}`,
          ruling: "accepted",
          fix: "proposed",
          rationale: "The harm is real",
        },
      },
      f.deps
    );
  }

  await commitReviewFix(f, repo, 3, "cap the rounds");

  const result = await invoke(f, "report", "render");
  assert.equal(result.exit, 0, result.output.summary);

  assert.deepEqual(
    [
      ...pageOf(f).matchAll(
        /<dd>(?<chosen>Repair [^<]*)<\/dd>(?<after>.*?)<\/dl>/gu
      ),
    ].map(({ groups }) => [groups?.["chosen"], groups?.["after"]]),
    [
      ["Repair one", "<dt>Fix made</dt><dd>cap the rounds</dd>"],
      ["Repair two", ""],
    ]
  );
});

test("report render shows the fix that each recorded ruling chose", async () => {
  const f = await fixture();

  saveRound(f.session, "review-alpha", 1, {
    findings: ["R1-F001", "R1-F002"].map((id) => ({
      id,
      severity: "SHOULD",
      defect: `Fault ${id}`,
      proposedFix: "Cap the rounds",
    })),
  });

  for (const [id, fix] of [
    ["R1-F001", "proposed"],
    ["R1-F002", "alternative: Another way"],
  ]) {
    await appendRecords(
      f.session,
      {
        kind: "ruling",
        by: "orchestrator",
        key: `accept-${id}`,
        data: {
          subject: `review:review-alpha:${id}`,
          ruling: "accepted",
          fix,
          rationale: "The harm is real",
        },
      },
      f.deps
    );
  }

  const result = await invoke(f, "report", "render");
  assert.equal(result.exit, 0, result.output.summary);

  assert.deepEqual(
    [...pageOf(f).matchAll(/<dt>Chosen fix [^<]*<\/dt><dd>[^<]*<\/dd>/gu)].map(
      ([entry]) => entry
    ),
    [
      "<dt>Chosen fix (the reviewer's proposal)</dt><dd>Cap the rounds</dd>",
      "<dt>Chosen fix (different from the reviewer's proposal)</dt><dd>Another way</dd>",
    ]
  );
});
