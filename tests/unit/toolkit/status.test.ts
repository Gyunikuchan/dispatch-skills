import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";

import { incrementDesignSource } from "../../../scripts/fixtures/brief-golden-inputs.ts";
import type { IncrementRow } from "../../../scripts/fixtures/brief-golden-inputs.ts";
import { toPosixPath } from "../../../skills/dispatch/scripts/lib/fs-ext.ts";
import {
  writeDb,
  writeManifestBody,
} from "../../../skills/dispatch/scripts/lib/session-db.ts";
import { readManifest } from "../../../skills/dispatch/scripts/lib/session.ts";
import { artifactHash } from "../../../skills/dispatch/scripts/toolkit/artifacts.ts";
import { completionNote } from "../../../skills/dispatch/scripts/toolkit/integration-state.ts";
import { appendRecords } from "../../../skills/dispatch/scripts/toolkit/ledger-append.ts";
import {
  currentHashes,
  foldLedger,
} from "../../../skills/dispatch/scripts/toolkit/ledger.ts";
import { textValue } from "../../../skills/dispatch/scripts/toolkit/narrow.ts";
import { VALUE_MAX_BYTES } from "../../../skills/dispatch/scripts/toolkit/output.ts";
import { loadPlan } from "../../../skills/dispatch/scripts/toolkit/plan-view.ts";
import { binding } from "../../../skills/dispatch/scripts/toolkit/records.ts";
import { appendOne } from "../../helpers/append-one.ts";
import { cleanSpec, planOf } from "../../helpers/artifacts.ts";
import { writeJson } from "../../helpers/files.ts";
import { gitId } from "../../helpers/git-id.ts";
import {
  defined,
  jsonObject,
  listOf,
  narrow,
  nullable,
  optional,
  text,
  withFields,
} from "../../helpers/guards.ts";
import type { JsonObject } from "../../helpers/guards.ts";
import {
  recordLanded,
  recordOpened,
  recordBound,
  recordLevel,
  recordConfirmed,
  recordApproved,
  openedIntegration,
  launchedWriter,
  finishedWriter,
  integrationDir,
} from "../../helpers/ledger-setup.ts";
import {
  saveRound,
  saveSlot,
  doneSlot,
  failedSlot,
  failedAttempt,
} from "../../helpers/review-round.ts";
import { callTool, expectCall } from "../../helpers/session-call.ts";
import { sessionFixture } from "../../helpers/session-world.ts";
import { minimalConfig } from "../../helpers/skill-copy.ts";
import { writeStory } from "../../helpers/story.ts";
import { gitModel } from "./helpers/git-model.ts";
import { integrationGit, openIntegration } from "./helpers/integration-git.ts";
import {
  confirmRejection,
  escalateRejection,
  REJECTED_FINDING,
  REJECTED_REVIEW,
  rejectMust,
} from "./helpers/rejection.ts";
import { resumeStep } from "./helpers/resume-session.ts";
import {
  patchManifest,
  skipLowApproval,
  writePhasesConfig,
} from "./helpers/session.ts";

const appenderOf =
  (f: ReturnType<typeof sessionFixture>) =>
  async (kind: string, key: string, data: JsonObject, by = "tool") =>
    await appendOne(
      f.session,
      { kind, key, by, data, ...(by === "user" && { quote: "confirmed" }) },
      f.deps
    );

test("status show lists the bound paths, the open escalations and whether the approval still covers the files", async () => {
  const f = sessionFixture({ memory: true });

  f.artifact("mission.spec.md", "mission");
  const plan = f.artifact("work.plan.md", "plan");

  await recordBound(f, { spec: "mission.spec.md", plan: "work.plan.md" });
  await recordConfirmed(f);
  await recordApproved(f);
  await recordLevel(f, "high");

  const append = appenderOf(f);

  for (const [key, id, state] of [
    ["open-a", "a", "open"],
    ["close-a", "a", "resolved"],
    ["open-b", "b", "open"],
  ] as const) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- each row follows the one before it.
    await append("escalation", key, { id, state, summary: key });
  }

  const show = async () => {
    const { value } = await expectCall(f, 0, ["status", "show"]);

    return narrow(value, jsonObject);
  };

  const report = await show();

  assert.deepEqual(report["bound"], {
    spec: "mission.spec.md",
    plan: "work.plan.md",
  });
  assert.deepEqual(report["escalations"], [
    { id: "b", state: "open", summary: "open-b" },
  ]);
  assert.deepEqual(report["gate"], { allowed: true });

  fs.writeFileSync(plan, "changed");

  const changed = await show();

  assert.deepEqual(changed["gate"], {
    allowed: false,
    reason: "unrecorded-change",
    artifact: "plan",
  });
});

const PLAN = planOf(
  [
    {
      id: "T1",
      title: "File",
      criteria: ["SC1", "SC2"],
      files: ["[NEW] src/file.ts"],
    },
  ],
  {
    checks: ["node check", "node check2", "node contract"],
    criteria: [
      { id: "SC1", title: "Works", evidence: "check" },
      { id: "SC2", title: "Also works", evidence: "check" },
    ],
  }
);

const bindPlan = async (
  f: ReturnType<typeof sessionFixture>,
  plan: string = PLAN
) => {
  f.artifact("mission.spec.md", "mission");
  const file = f.artifact("work.plan.md", plan);
  await recordBound(f, { spec: "mission.spec.md", plan: "work.plan.md" });

  return file;
};

/** The saved fields of a full code review round of `target`, whose one voice is native to `platform`. */
const codeRound = (
  f: ReturnType<typeof sessionFixture>,
  platform: string,
  target: { base: string; head: string }
) => {
  const hashes = currentHashes(f.root, binding(foldLedger(f.session)));

  return {
    cap: 3,
    level: "low",
    pins: null,
    startSeq: 0,
    rulingSnapshot: "[]",
    mode: "full",
    scope: "Full review",
    spec: {
      path: fs.realpathSync.native(path.join(f.root, "mission.spec.md")),
      hash: hashes.spec,
    },
    artifacts: hashes,
    target,
    roster: [
      {
        slot: `${platform}[0]`,
        platform,
        native: true,
        reserve: false,
      },
    ],
  };
};

const Criteria = withFields({
  criteria: listOf(text),
  criterionStatuses: listOf(withFields({ criterion: text, state: text })),
});

/** Opens a native slot of a saved round, so the round awaits its reply. */
const openNativeSlot = (dir: string, platform = "claude") => {
  const slot = `${platform}[0]`;
  const replyPath = path.join(dir, "gen-1", "replies", `${slot}.abcdef.md`);

  fs.mkdirSync(path.dirname(replyPath), { recursive: true });
  saveSlot(dir, {
    slot,
    state: "native",
    platform,
    attempt: `${slot}#abcdef`,
    replyPath,
  });
};

test("status still lists a criterion that a manual completion or a waiver settles without a pass", async () => {
  const f = sessionFixture({ memory: true });

  await bindPlan(f);
  await openIntegration(f);

  const append = appenderOf(f);

  const show = async () => {
    const { value } = await expectCall(f, 0, ["status", "show"]);

    const { criteria, criterionStatuses } = narrow(value, Criteria);

    return { criteria, states: criterionStatuses.map((row) => row.state) };
  };

  await append(
    "manual-complete",
    "manual-complete",
    { criterion: "SC1", evidence: "reviewed" },
    "user"
  );

  const criteria = ["SC1", "SC2", "contract"];

  assert.deepEqual(await show(), {
    criteria,
    states: ["manual", "missing", "missing"],
  });

  for (const command of ["node check", "node check2", "node contract"]) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- each row follows the one before it.
    await append(
      "waiver",
      `waiver:${command}`,
      { command, reason: "accepted risk" },
      "user"
    );
  }

  assert.deepEqual(await show(), {
    criteria,
    states: ["waived", "waived", "waived"],
  });
});

test("status opens every criterion when the Git tree reads fail", async () => {
  const f = sessionFixture({ memory: true });
  await bindPlan(f);
  const { git, base } = await integrationGit(f);

  f.deps.run = async (argv, options) => {
    if (argv.includes("write-tree")) {
      throw new Error("git write-tree failed");
    }

    return await git.run(argv, options);
  };

  await recordOpened(f, base);

  const { value } = await callTool(f, ["status", "show"]);

  const fallback = narrow(
    value,
    withFields({
      criteria: listOf(text),
      criterionStatuses: listOf(jsonObject),
    })
  );

  assert.deepEqual(fallback.criteria, ["SC1", "SC2", "contract"]);
  assert.deepEqual(fallback.criterionStatuses, []);
});

test("status retains recovery status with broken and missing plan", async () => {
  const f = sessionFixture({ memory: true });

  const plan = await bindPlan(f);
  await recordLevel(f, "low");
  const { base } = await openIntegration(f);
  await appendRecords(
    f.session,
    {
      kind: "writer",
      key: "writer",
      by: "tool",
      data: launchedWriter("T1", { commit: base }),
    },
    f.deps
  );
  await appendRecords(
    f.session,
    {
      kind: "escalation",
      key: "blocked",
      by: "orchestrator",
      data: { id: "E1", state: "open", summary: "Recovery needed" },
    },
    f.deps
  );

  const show = async () => {
    const { value } = await expectCall(f, 0, ["status", "show"]);

    return narrow(value, jsonObject);
  };

  const before = await show();

  for (const [breakPlan, reason, readable] of [
    [
      () => {
        fs.writeFileSync(plan, "# Broken plan\n");
      },
      /missing-success-criteria/u,
      true,
    ],
    [
      () => {
        fs.rmSync(plan);
      },
      /unreadable/u,
      false,
    ],
  ] as const) {
    breakPlan();
    const report = await show();

    for (const field of ["level", "bound", "escalations"]) {
      assert.deepEqual(report[field], before[field], field);
    }

    const { writers, criteria, current } = narrow(
      report,
      withFields({
        writers: withFields({ state: text, reason: text }),
        criteria: withFields({ state: text, reason: text }),
        current: withFields({ plan: nullable(text) }),
      })
    );

    assert.equal(writers.state, "unavailable");
    assert.equal(criteria.state, "unavailable");
    assert.match(writers.reason, reason);
    assert.match(criteria.reason, reason);
    assert.equal(current.plan !== null, readable);
  }
});

test("status show still answers with the review budget when a round's coverage is unreadable", async () => {
  const f = sessionFixture({ memory: true });

  // The failed slot has no attempt record, so nothing orders its failure.
  saveRound(f.session, "code-integration", 1, {
    metadata: {
      cap: 1,
      scope: "Full review",
      startSeq: 0,
      rulingSnapshot: "[]",
      spec: { path: "/spec.md", hash: `sha256:${"a".repeat(64)}` },
      target: { base: gitId("base"), head: gitId("head") },
      roster: [{ slot: "codex[0]", platform: "codex", reserve: false }],
    },
    slots: [failedSlot("codex[0]")],
    findings: [],
  });

  const { value } = await expectCall(f, 0, ["status", "show"]);

  assert.partialDeepStrictEqual(value, {
    reviews: {
      "code-integration": {
        nextRound: 2,
        state: "optional",
        coverage: { state: "unreadable" },
      },
    },
  });
});

const resumeShown = async (f: ReturnType<typeof sessionFixture>) => {
  const { value } = await expectCall(f, 0, ["status", "show", "--resume"]);

  assert.ok(
    Buffer.byteLength(JSON.stringify(value)) <= VALUE_MAX_BYTES,
    "the --resume result prints in the reply"
  );

  return narrow(value, jsonObject);
};

const resumeCompact = async (f: ReturnType<typeof sessionFixture>) =>
  resumeStep(await resumeShown(f));

/** The next step with its guide; other tests own `governing` and `documents`. */
const resumeRoute = async (f: ReturnType<typeof sessionFixture>) => {
  const {
    governing: _governing,
    documents: _documents,
    ...route
  } = await resumeShown(f);

  return route;
};

const UNREADABLE = {
  next: "inspect",
  reason: "state-unreadable",
  action: "status show",
};

const unboundView = (reason: string, action?: string) => ({
  next: "continue",
  reason,
  ...(action !== undefined && { action }),
  guide: "references/verbs/implement.md",
});

test("an unbound session resumes by the state of the specs in its folder", async () => {
  const f = sessionFixture({ memory: true });
  const spec = path.join(f.session, "mission.spec.md");

  const resume = async () => await resumeRoute(f);

  fs.writeFileSync(spec, cleanSpec());
  assert.deepEqual(await resume(), unboundView("spec-unconfirmed"));

  await appendOne(
    f.session,
    {
      kind: "confirm",
      key: "confirm",
      by: "user",
      quote: "confirmed",
      data: { spec: artifactHash("spec", cleanSpec()) },
    },
    f.deps
  );
  // One confirmed candidate is enough beside an unconfirmed one.
  fs.writeFileSync(path.join(f.session, "other.spec.md"), cleanSpec(2));
  assert.deepEqual(await resume(), unboundView("plan-pending", "plan"));

  fs.writeFileSync(spec, cleanSpec().replace("** draft", "** approved"));
  assert.deepEqual(await resume(), unboundView("plan-pending", "plan"));

  fs.writeFileSync(spec, cleanSpec().replace("it works", "it changed"));
  assert.deepEqual(await resume(), unboundView("spec-unconfirmed"));

  // A confirmed spec can lie outside the session folder before the first bind.
  fs.rmSync(spec);
  fs.rmSync(path.join(f.session, "other.spec.md"));
  assert.deepEqual(await resume(), unboundView("plan-pending", "plan"));
});

type Fixture = ReturnType<typeof sessionFixture>;

const inFolder = (f: Fixture, name: string, source = cleanSpec()) => {
  fs.writeFileSync(path.join(f.session, name), source);

  return toPosixPath(path.relative(f.root, path.join(f.session, name)));
};

const confirmSpec = async (f: Fixture, source: string) =>
  await appendOne(
    f.session,
    {
      kind: "confirm",
      key: "confirm",
      by: "user",
      quote: "confirmed",
      data: { spec: artifactHash("spec", source) },
    },
    f.deps
  );

const corruptLedger = (f: Fixture) => {
  writeDb(f.session, (tx) => {
    tx.prepare(
      "INSERT INTO ledger(seq, kind, key, by, at, record) VALUES (99, 'note', 'bad', 'tool', 'x', 'not json')"
    ).run();
  });
};

const OBJECTIVE = { objective: "Add CSV export" };

const GOVERNING: readonly {
  name: string;
  arrange: (f: Fixture) => Promise<object> | object;
}[] = [
  {
    name: "a bound spec and plan, over another spec in the folder",
    arrange: async (f) => {
      await bindPlan(f);
      inFolder(f, "other.spec.md");

      return { spec: "mission.spec.md", plan: "work.plan.md" };
    },
  },
  {
    name: "the confirmed spec among several in the folder",
    arrange: async (f) => {
      inFolder(f, "a.spec.md", cleanSpec(2));
      const spec = inFolder(f, "b.spec.md");
      await confirmSpec(f, cleanSpec());

      return { spec };
    },
  },
  {
    name: "the only spec in the folder, confirmed or not",
    arrange: async (f) => {
      const spec = inFolder(f, "a.spec.md");
      await confirmSpec(f, cleanSpec(2));

      return { spec };
    },
  },
  {
    name: "no spec in the folder, one confirmed elsewhere",
    arrange: async (f) => {
      await confirmSpec(f, cleanSpec());

      return OBJECTIVE;
    },
  },
  {
    name: "several specs and no match",
    arrange: (f) => {
      inFolder(f, "a.spec.md");
      inFolder(f, "b.spec.md", cleanSpec(2));

      return OBJECTIVE;
    },
  },
  {
    name: "an unreadable ledger and one spec",
    arrange: (f) => {
      const spec = inFolder(f, "a.spec.md");
      corruptLedger(f);

      return { spec };
    },
  },
  {
    name: "an unreadable ledger and several specs",
    arrange: (f) => {
      inFolder(f, "a.spec.md");
      inFolder(f, "b.spec.md", cleanSpec(2));
      corruptLedger(f);

      return OBJECTIVE;
    },
  },
];

for (const { name, arrange } of GOVERNING) {
  test(`resume names the governing documents: ${name}`, async () => {
    const f = sessionFixture({ memory: true });
    patchManifest(f.session, OBJECTIVE);
    const expected = await arrange(f);

    const { governing } = await resumeShown(f);

    assert.deepEqual(governing, expected);
  });
}

test("resume lists the session documents until a plan is bound", async () => {
  const f = sessionFixture({ memory: true });

  const documents = async () => {
    const value = await resumeShown(f);

    return value["documents"];
  };

  assert.equal(await documents(), undefined);

  const names = ["c.plan.md", "a.spec.md", "b.design.md", "a.spec.context.md"];

  for (const name of [...names, "notes.md"]) {
    inFolder(f, name);
  }

  fs.mkdirSync(path.join(f.session, "folder.spec.md"));

  assert.deepEqual(await documents(), names.toSorted());

  await bindPlan(f);

  assert.equal(await documents(), undefined);
});

test("resume of a design session lists the documents beside its bound design", async () => {
  const d = await designFixture([["I01", "none", "all", "none"]]);
  inFolder(d.f, "draft.plan.md");

  const { documents } = await resumeShown(d.f);

  assert.ok(Array.isArray(documents));
  assert.ok(documents.includes("draft.plan.md"));
});

test("resume names the bound design of a design session", async () => {
  const d = await designFixture([["I01", "none", "all", "none"]]);

  const { governing } = await resumeShown(d.f);

  assert.deepEqual(governing, {
    spec: "mission.spec.md",
    design: "work.design.md",
  });
});

test("resume cuts a long objective and prints the route in the reply", async () => {
  const f = sessionFixture({ memory: true });
  patchManifest(f.session, { objective: "é".repeat(3000) });

  const value = await resumeShown(f);
  const { governing } = narrow(value, withFields({ governing: jsonObject }));
  const objective = textValue(governing["objective"]);

  assert.ok(Buffer.byteLength(objective, "utf-8") <= 300);
  assert.match(objective, /^é+…$/u);

  assert.partialDeepStrictEqual(value, {
    next: "continue",
    reason: "spec-missing",
  });
});

test("a session without a spec resumes as spec-missing, on an empty ledger too", async () => {
  const f = sessionFixture({ memory: true });

  assert.deepEqual(await resumeRoute(f), unboundView("spec-missing"));

  await appenderOf(f)("note", "retained", { text: "Session retained" });

  assert.deepEqual(await resumeRoute(f), unboundView("spec-missing"));
});

test("a corrupt ledger record resumes as state-unreadable with its sequence as evidence", async () => {
  const f = sessionFixture({ memory: true });

  writeDb(f.session, (tx) => {
    tx.prepare(
      "INSERT INTO ledger(seq, kind, key, by, at, record) VALUES (99, 'note', 'bad', 'tool', 'x', 'not json')"
    ).run();
  });

  const { evidence, ...view } = await resumeCompact(f);

  assert.deepEqual(view, UNREADABLE);
  // The cause that follows the sequence is the JSON parser's own text.
  assert.match(textValue(evidence), /^invalid record at seq 99: ./u);
});

// The plan phase ends at the first writer launch; from then on an open integration routes by review and task state.
const recordLaunched = async (f: ReturnType<typeof sessionFixture>) =>
  await appendRecords(
    f.session,
    {
      kind: "writer",
      by: "tool",
      data: launchedWriter("T1"),
    },
    f.deps
  );

const linkTo = (link: string, target: string) => {
  fs.mkdirSync(target, { recursive: true });
  fs.mkdirSync(path.dirname(link), { recursive: true });
  fs.symlinkSync(target, link, "junction");
};

// SECTION: the active code round

const ACTIVE_DIR = ".state/reviews/code-integration/round-2";
const ACTIVE_ROUND = `${ACTIVE_DIR}/round.json`;
const ACTIVE_SLOT = `${ACTIVE_DIR}/gen-1/slots/codex[0].json`;

/** An open integration at a low level whose code review holds a finished round 1 and the unfinished round 2. */
const activeRound = async (f: ReturnType<typeof sessionFixture>) => {
  skipLowApproval(f);

  const base = "a".repeat(40);
  const head = "b".repeat(40);

  await bindPlan(f);
  await recordLevel(f, "low");
  await recordConfirmed(f);
  fs.mkdirSync(integrationDir(f.session), { recursive: true });
  await recordOpened(f, base);
  await recordLaunched(f);
  await recordLanded(f, "T1", head);

  f.deps.run = ([, ...args]) => {
    let stdout = "";

    if (args[0] === "diff" && args[1] === "--name-only") {
      stdout = "src/file.ts\0";
    } else if (args[0] === "rev-parse") {
      stdout = head;
    }

    return Promise.resolve({ exit: 0, stdout, stderr: "" });
  };

  const reviewed = codeRound(f, "codex", { base, head });

  const metadata = {
    ...reviewed,
    roster: [
      ...reviewed.roster,
      { slot: "agy[0]", platform: "agy", native: false, reserve: false },
      { slot: "claude[0]", platform: "claude", native: true, reserve: true },
    ],
  };

  const save = (
    round: 1 | 2,
    { metadata: over, ...rest }: Parameters<typeof saveRound>[3] = {}
  ) =>
    saveRound(f.session, "code-integration", round, {
      metadata: { ...metadata, ...over },
      ...rest,
    });

  save(1, { findings: [] });

  const dir = save(2);

  // The slot `codex[0]` waits for a reply that `platform` owes.
  const saveNative = (
    platform = "codex",
    replyDir = `${dir}/gen-1/replies`
  ) => {
    fs.mkdirSync(`${dir}/gen-1/replies`, { recursive: true });
    saveSlot(dir, {
      slot: "codex[0]",
      state: "native",
      platform,
      attempt: `${platform}[0]#abcdef`,
      replyPath: path.join(replyDir, "codex[0].abcdef.md"),
    });
  };

  return { f, dir, save, saveNative };
};

type ActiveRound = Awaited<ReturnType<typeof activeRound>>;

const NATIVE_PENDING = {
  next: "inspect",
  reason: "native-pending",
  action: "review run",
  round: ACTIVE_ROUND,
  evidence: ACTIVE_SLOT,
};

const ACTIVE_ROUND_CASES: readonly [
  name: string,
  seed: (active: ActiveRound) => void | Promise<void>,
  expected: JsonObject,
][] = [
  [
    "without an answer is round-pending",
    () => {},
    {
      next: "review",
      reason: "round-pending",
      action: "review run",
      round: ACTIVE_ROUND,
      guide: "references/verbs/implement-finish.md",
    },
  ],
  [
    "with an open native slot is native-pending",
    ({ saveNative }) => {
      saveNative();
    },
    NATIVE_PENDING,
  ],
  [
    "whose slot names the platform of another voice is state-unreadable",
    ({ saveNative }) => {
      saveNative("agy");
    },
    UNREADABLE,
  ],
  [
    "whose slot runs on a reserve that no claim gave it is state-unreadable",
    ({ saveNative }) => {
      saveNative("claude");
    },
    UNREADABLE,
  ],
  [
    "whose slot claimed the reserve is native-pending",
    ({ dir, saveNative }) => {
      saveNative("claude");
      writeJson(path.join(dir, "gen-1/fanout.json"), {
        reserve: { owner: "codex[0]", state: "claimed" },
      });
    },
    NATIVE_PENDING,
  ],
  [
    "whose reply path lies outside the round is state-unreadable",
    ({ f, saveNative }) => {
      saveNative("codex", f.root);
    },
    UNREADABLE,
  ],
  [
    "after a round with an unruled finding is findings-pending there",
    ({ save }) => {
      save(1, { findings: [{ id: "R1-F001", severity: "SHOULD" }] });
    },
    {
      next: "adjudicate",
      reason: "findings-pending",
      action: "adjudicate",
      evidence: ".state/reviews/code-integration/round-1/findings.json",
    },
  ],
  [
    "at a level that the user did not select is gate-blocked",
    ({ save }) => {
      save(2, { metadata: { level: "xhigh" } });
    },
    {
      next: "inspect",
      reason: "gate-blocked",
      action: "status show",
      evidence: "level-unapproved",
    },
  ],
  [
    "whose confirmed spec is gone is gate-blocked",
    ({ f }) => {
      fs.rmSync(path.join(f.root, "mission.spec.md"));
    },
    {
      next: "inspect",
      reason: "gate-blocked",
      action: "status show",
      evidence: "missing-confirmation",
    },
  ],
  [
    "whose integrated commits change nothing is gate-blocked",
    ({ f }) => {
      f.deps.run = ([, ...args]) =>
        Promise.resolve({
          exit: 0,
          stdout: args[0] === "rev-parse" ? "b".repeat(40) : "",
          stderr: "",
        });
    },
    {
      next: "inspect",
      reason: "gate-blocked",
      action: "status show",
      evidence:
        "nothing-to-review: No changes between aaaaaaaaaaaa..bbbbbbbbbbbb",
    },
  ],
  [
    "beside a pick that stopped before its `done` record names the task of that pick",
    async ({ f }) => {
      await appendRecords(
        f.session,
        [
          {
            kind: "integrate",
            by: "tool",
            data: {
              phase: "started",
              task: "T1",
              candidate: "c".repeat(40),
            },
          },
        ],
        f.deps
      );
    },
    {
      next: "continue",
      reason: "candidate-ready",
      action: "worktree land T1",
    },
  ],
  [
    "that ends clean at the cap owes no further review",
    ({ save }) => {
      save(1, { metadata: { cap: 1 }, findings: [] });
      save(2, {
        slots: [doneSlot("codex[0]"), doneSlot("agy[0]")],
        findings: [],
      });
    },
    { next: "continue", reason: "checks-pending", action: "check run" },
  ],
  [
    "that ends with a failed voice is review-required",
    ({ save }) => {
      save(2, {
        slots: [doneSlot("codex[0]"), failedSlot("agy[0]")],
        attempts: [failedAttempt("agy[0]", 5)],
        findings: [],
      });
    },
    {
      next: "review",
      reason: "review-required",
      action: "review run",
      round: ACTIVE_ROUND,
    },
  ],
  [
    "with malformed pins is state-unreadable",
    ({ save }) => {
      save(2, { metadata: { pins: ["codex"] } });
    },
    UNREADABLE,
  ],
  [
    "whose file is no JSON is state-unreadable",
    ({ dir }) => {
      fs.writeFileSync(path.join(dir, "round.json"), "{invalid");
    },
    UNREADABLE,
  ],
];

for (const [name, seed, expected] of ACTIVE_ROUND_CASES) {
  test(`resume: an active code round ${name}`, async () => {
    const active = await activeRound(sessionFixture({ memory: true }));

    await seed(active);
    assert.partialDeepStrictEqual(await resumeShown(active.f), expected);
  });
}

// Links need the disk: the memory file system holds none.
test("resume reads no slots or round directory that links outside its round", async () => {
  const f = sessionFixture();
  const { dir } = await activeRound(f);

  const slots = path.join(dir, "gen-1/slots");
  const outsideSlots = path.join(f.root, "outside-slots");

  linkTo(slots, outsideSlots);
  fs.rmSync(outsideSlots, { recursive: true });
  assert.partialDeepStrictEqual(await resumeShown(f), UNREADABLE);

  fs.unlinkSync(slots);

  const outsideRound = path.join(f.root, "outside-round");

  fs.cpSync(dir, outsideRound, { recursive: true });
  fs.rmSync(dir, { recursive: true });
  linkTo(dir, outsideRound);
  assert.partialDeepStrictEqual(await resumeShown(f), UNREADABLE);
});

const setupLowOpened = async (f: ReturnType<typeof sessionFixture>) => {
  const planFile = await bindPlan(f);
  await recordLevel(f, "low");
  await recordConfirmed(f);
  const { checkout: checkoutDir } = await openIntegration(f);

  return { planFile, checkoutDir };
};

// SECTION: the last integration record

const DELIVER = {
  next: "continue",
  reason: "delivery-pending",
  action: "worktree deliver",
};

const SYNC_CONFLICT = {
  next: "inspect",
  reason: "sync-conflict",
  action: "worktree deliver",
};

const DELIVERED = {
  next: "continue",
  reason: "delivered",
  action: "report complete",
};

const CLOSED = {
  next: "inspect",
  reason: "closed",
  action: "worktree cleanup",
};

const [LAST_BASE, LAST_SOURCE, LAST_COMMIT] = ["a", "b", "c"].map((id) =>
  id.repeat(40)
);

const DELIVERY = { from: LAST_BASE, source: LAST_SOURCE };

const LAST_RECORDS = {
  syncStarted: {
    phase: "sync-started",
    from: LAST_BASE,
    to: LAST_COMMIT,
    head: LAST_SOURCE,
  },
  syncConflict: { phase: "sync-conflict", to: LAST_COMMIT, paths: ["a.txt"] },
  deliverStarted: { phase: "deliver-started", ...DELIVERY },
  written: { phase: "delivered", ...DELIVERY },
  noop: {
    phase: "delivered",
    from: LAST_SOURCE,
    source: LAST_SOURCE,
    noop: true,
  },
  committed: { phase: "committed", commit: LAST_COMMIT, source: LAST_SOURCE },
  closed: { phase: "closed", reason: "Session complete" },
};

/** A session whose integration ends with `records`; it has no checkout, and a read of Git fails the test. */
const endedSession = async (
  records: readonly (keyof typeof LAST_RECORDS)[]
) => {
  const f = sessionFixture({ memory: true });

  await bindPlan(f);
  await recordConfirmed(f);
  await recordApproved(f);
  await recordOpened(f, defined(LAST_BASE));

  f.deps.run = () => assert.fail("the ledger alone must tell the step");

  const append = appenderOf(f);

  for (const [index, name] of records.entries()) {
    const data = LAST_RECORDS[name];

    // oxlint-disable-next-line eslint/no-await-in-loop -- each row follows the one before it.
    await append("integrate", `${name}-${index}`, {
      ...data,
      ...("source" in data &&
        "from" in data && { dest: { path: f.root, branch: "main" } }),
    });
  }

  return f;
};

const ENDINGS: readonly [
  name: string,
  records: (keyof typeof LAST_RECORDS)[],
  expected: JsonObject,
][] = [
  ["a recorded sync conflict", ["syncStarted", "syncConflict"], SYNC_CONFLICT],
  ["a started delivery", ["deliverStarted"], DELIVER],
  [
    "a written delivery without its commit",
    ["deliverStarted", "written"],
    DELIVER,
  ],
  ["a delivery with nothing to write", ["noop"], DELIVERED],
  ["a committed delivery", ["written", "committed"], DELIVERED],
  ["a close after a delivery", ["written", "committed", "closed"], CLOSED],
  [
    "deliveries recorded after a close",
    ["closed", "written", "committed", "written", "committed"],
    CLOSED,
  ],
];

for (const [name, records, expected] of ENDINGS) {
  test(`resume after ${name} is ${textValue(expected["reason"])}`, async () => {
    assert.deepEqual(
      await resumeCompact(await endedSession(records)),
      expected
    );
  });
}

for (const [name, unmerged, expected] of [
  ["with unmerged paths", "a.txt\n", SYNC_CONFLICT],
  ["without unmerged paths", "", DELIVER],
] as const) {
  test(`resume after an interrupted sync ${name} is ${expected.reason}`, async () => {
    const f = await endedSession(["syncStarted"]);

    fs.mkdirSync(integrationDir(f.session), { recursive: true });
    f.deps.run = () =>
      Promise.resolve({ exit: 0, stdout: unmerged, stderr: "" });

    assert.deepEqual(await resumeCompact(f), expected);
  });
}

test("a delivered session is complete once its completion is recorded, and a later record asks for a new one", async () => {
  const f = await endedSession(["noop"]);
  const complete = { next: "done", reason: "complete" };

  const recordCompletion = async () => {
    await appendRecords(
      f.session,
      completionNote(foldLedger(f.session)),
      f.deps
    );
  };

  await recordCompletion();
  assert.deepEqual(await resumeCompact(f), complete);

  await recordLevel(f, "low");
  assert.deepEqual(await resumeCompact(f), DELIVERED);

  await recordCompletion();
  assert.deepEqual(await resumeCompact(f), complete);
});

test("compact status asks for the confirmation, then for the approval, then for the baseline", async () => {
  const f = sessionFixture({ memory: true });

  await bindPlan(f);
  await recordLevel(f, "medium");

  assert.deepEqual(await resumeCompact(f), {
    next: "inspect",
    reason: "gate-blocked",
    action: "status show",
    evidence: "missing-confirmation",
  });

  await recordConfirmed(f);
  assert.deepEqual(await resumeCompact(f), {
    next: "inspect",
    reason: "approval-pending",
    action: "approval",
    evidence: "missing-approval",
  });

  await recordApproved(f);
  assert.deepEqual(await resumeCompact(f), {
    next: "continue",
    reason: "baseline-pending",
    action: "check run",
  });
});

test("compact status rejects missing integration worktree and missing or unparsable bound plan after opening at low level", async () => {
  {
    const f = sessionFixture({ memory: true });

    const { planFile } = await setupLowOpened(f);
    fs.writeFileSync(planFile, "# Broken plan\n");
    assert.deepEqual(await resumeCompact(f), {
      next: "inspect",
      reason: "state-unreadable",
      action: "status show",
    });
    fs.rmSync(planFile);
    assert.deepEqual(await resumeCompact(f), {
      next: "inspect",
      reason: "state-unreadable",
      action: "status show",
    });
  }

  {
    const f = sessionFixture({ memory: true });

    const { checkoutDir } = await setupLowOpened(f);
    fs.rmSync(checkoutDir, { recursive: true, force: true });
    assert.deepEqual(await resumeCompact(f), {
      next: "inspect",
      reason: "state-unreadable",
      action: "status show",
    });
  }
});

// SECTION: stored paths that leave the session

const outsideLink = (f: ReturnType<typeof sessionFixture>) => {
  const relative = ".state/worktrees/link";

  linkTo(path.join(f.session, relative), path.join(f.root, "link-target"));

  return relative;
};

for (const kind of ["traversing path", "link"] as const) {
  test(`status runs no Git in a writer worktree whose ${kind} leaves the session, and hides only the writers`, async () => {
    // Links need the disk: the memory file system holds none.
    const f = sessionFixture({ memory: kind !== "link" });
    const stored = kind === "link" ? outsideLink(f) : "../../outside";

    await bindPlan(f);
    await recordConfirmed(f);
    await recordApproved(f);

    const checkout = integrationDir(f.session);
    const base = "a".repeat(40);

    fs.mkdirSync(checkout, { recursive: true });
    await recordOpened(f, base);

    const cwds = new Set<string>();

    f.deps.run = (_argv, options) => {
      cwds.add(options.cwd);

      return Promise.resolve({ exit: 0, stdout: `${base}\n`, stderr: "" });
    };

    await appenderOf(f)(
      "writer",
      "launched",
      launchedWriter("T1", { path: stored, commit: base })
    );

    assert.deepEqual(await resumeCompact(f), UNREADABLE);

    const { value } = await expectCall(f, 0, ["status", "show"]);

    const { writers } = narrow(
      value,
      withFields({ writers: withFields({ state: text, reason: text }) })
    );

    assert.equal(writers.state, "unavailable");
    assert.ok(writers.reason.includes(stored), writers.reason);
    assert.partialDeepStrictEqual(value, {
      integration: { state: "present" },
      criteria: ["SC1", "SC2", "contract"],
    });
    assert.deepEqual([...cwds], [checkout]);
  });
}

test("status runs no Git for an integration path that leaves the session, and hides the integration and its criteria", async () => {
  const f = sessionFixture({ memory: true });
  const stored = "../../outside";

  await bindPlan(f);
  await recordConfirmed(f);
  await recordApproved(f);

  f.deps.run = () => assert.fail("no Git run outside the session");

  await appenderOf(f)("integrate", "opened", {
    ...openedIntegration(f.root, "a".repeat(40)),
    path: stored,
  });

  assert.deepEqual(await resumeCompact(f), UNREADABLE);

  const { value } = await expectCall(f, 0, ["status", "show"]);
  const Unavailable = withFields({ state: text, reason: text });

  const { integration, criteria } = narrow(
    value,
    withFields({ integration: Unavailable, criteria: Unavailable })
  );

  for (const section of [integration, criteria]) {
    assert.equal(section.state, "unavailable");
    assert.ok(section.reason.includes(stored), section.reason);
  }

  assert.partialDeepStrictEqual(value, {
    writers: [{ task: "T1", state: "unlaunched" }],
  });
});

test("compact status prints a resumeRef only with diagnostics on, keeping its result small enough to print", async () => {
  const f = sessionFixture({ memory: true });

  const skill = path.join(f.root, "skill");
  fs.mkdirSync(skill, { recursive: true });

  const configure = (diagnostics: boolean) => {
    fs.writeFileSync(
      path.join(skill, "config.jsonc"),
      JSON.stringify(
        minimalConfig({
          diagnostics,
          phases: {
            "plan-review": { targets: { low: 0 }, rounds: { low: 1 } },
          },
        })
      )
    );
  };

  configure(true);
  f.deps.skillRoot = skill;

  const base = "a".repeat(40);
  const head = "b".repeat(40);
  await bindPlan(f);

  await recordLevel(f, "low");
  await recordConfirmed(f);
  fs.mkdirSync(integrationDir(f.session), {
    recursive: true,
  });
  await recordOpened(f, base);
  await recordLaunched(f);
  await appendRecords(
    f.session,
    {
      kind: "integrate",
      key: "done",
      by: "tool",
      data: {
        phase: "done",
        task: "T1",
        commit: head,
      },
    },
    f.deps
  );

  f.deps.run = ([, ...args]) =>
    Promise.resolve({
      exit: 0,
      stdout:
        args[0] === "diff" && args[1] === "--name-only"
          ? "src/file.ts\0"
          : head,
      stderr: "",
    });

  const roundDir = saveRound(f.session, "code-integration", 1, {
    metadata: { ...codeRound(f, "opencode", { base, head }), cap: 40 },
  });

  openNativeSlot(roundDir, "opencode");

  const { output: out, value } = await expectCall(f, 0, [
    "status",
    "show",
    "--resume",
  ]);

  assert.equal(out.path, null);

  const resumed = narrow(
    value,
    withFields({
      next: text,
      reason: text,
      action: text,
      round: text,
      evidence: text,
      resumeRef: text,
    })
  );

  assert.equal(resumed.next, "inspect");
  assert.equal(resumed.reason, "native-pending");
  assert.equal(resumed.action, "review run");

  configure(false);
  const off = await expectCall(f, 0, ["status", "show", "--resume"]);
  const { resumeRef, ...unreferenced } = resumed;

  assert.ok(resumeRef);
  assert.deepEqual(off.value, unreferenced);
});

test("compact status reports gate-blocked in open integration before review round 1 when the gate fails", async () => {
  const f = sessionFixture({ memory: true });

  const { planFile } = await setupLowOpened(f);
  await recordLaunched(f);
  await recordLevel(f, "medium");
  await recordApproved(f);

  // Unrecorded parsable plan drift blocks the gate before taskPhaseReason runs.
  fs.writeFileSync(planFile, `${PLAN}\n<!-- unrecorded edit -->\n`);
  assert.deepEqual(await resumeCompact(f), {
    next: "inspect",
    reason: "gate-blocked",
    action: "status show",
    evidence: "unrecorded-change: plan",
  });
});

// SECTION: late fixes
const LATE_HEAD = "a".repeat(40);
const LATE_FIX = "1".repeat(40);
const LATE_DECISION = "re-check or record late-fix:<commit> unaffected";

type LateStep =
  | { fix: string }
  | { verify: number; data?: JsonObject }
  | { ruling: string; value: string };

const lateFixStatus = async (steps: LateStep[]) => {
  const f = sessionFixture({ memory: true });

  await setupLowOpened(f);
  fs.mkdirSync(path.join(f.session, "verification"), { recursive: true });
  fs.writeFileSync(path.join(f.session, "verification/report.txt"), "# R\n");
  const baseline = await resumeCompact(f);

  for (const [index, step] of steps.entries()) {
    let kind = "integrate";
    let data: JsonObject;
    let key = `step-${index}`;

    if ("fix" in step) {
      data = { phase: "fix", commit: step.fix, reason: "repair" };
    } else if ("ruling" in step) {
      kind = "ruling";
      key = `ruling:${step.ruling}:${step.value}`;
      data = {
        subject: step.ruling,
        ruling: step.value,
        rationale: "checked against the evidence",
      };
    } else {
      const file = `verification/claims-${index}.json`;

      fs.writeFileSync(
        path.join(f.session, file),
        JSON.stringify({
          rows: [
            {
              id: `C${step.verify}`,
              req: "REQ-1",
              claim: "it works",
              grade: "observed",
              action: "ran it",
              observed: "it worked",
              evidence: ["verification/report.txt"],
            },
          ],
        })
      );
      data = {
        phase: "verification",
        cycle: step.verify,
        head: LATE_HEAD,
        reason: "verified",
        open: [],
        report: "verification/report.txt",
        claims: [file],
        ...step.data,
      };
    }

    await appendRecords(
      f.session,
      { kind, key, by: "orchestrator", data },
      f.deps
    );
  }

  const compact = await resumeCompact(f);

  const { value } = await expectCall(f, 0, ["status", "show"]);

  const detailed = narrow(
    value,
    withFields({
      lateFixes: optional(jsonObject),
      verificationWarnings: optional(jsonObject),
    })
  );

  return { baseline, compact, detailed };
};

const lateFixCases: {
  name: string;
  steps: LateStep[];
  afterProof: number | null;
  unaddressed: number;
  state: string;
}[] = [
  {
    name: "an unaffected ruling settles it but the fix stays after proof",
    steps: [
      { verify: 1 },
      { fix: LATE_FIX },
      { ruling: `late-fix:${LATE_FIX}`, value: "unaffected" },
    ],
    afterProof: 1,
    unaddressed: 0,
    state: "unaffected",
  },
  {
    name: "a later proof record that does not list the fix leaves it unaddressed",
    steps: [
      { verify: 1 },
      { fix: LATE_FIX },
      { verify: 2, data: { head: LATE_FIX } },
    ],
    afterProof: 0,
    unaddressed: 1,
    state: "unaddressed",
  },
  {
    name: "a fix recorded before a proof that did not test it counts after that proof",
    steps: [{ fix: LATE_FIX }, { verify: 1 }],
    afterProof: 1,
    unaddressed: 1,
    state: "unaddressed",
  },
  {
    name: "a later record with an open issue leaves no current proof",
    steps: [
      { verify: 1 },
      { fix: LATE_FIX },
      { verify: 2, data: { outcome: "partial", open: ["2:V1"] } },
    ],
    afterProof: null,
    unaddressed: 1,
    state: "unaddressed",
  },
];

for (const item of lateFixCases) {
  test(`status show late fix counts: ${item.name}`, async () => {
    const { baseline, compact, detailed } = await lateFixStatus(item.steps);

    const counts = {
      afterProof: item.afterProof,
      unaddressed: item.unaddressed,
      ...(item.unaddressed > 0 && { decision: LATE_DECISION }),
    };

    assert.deepEqual(detailed.lateFixes, {
      ...counts,
      fixes: [{ commit: LATE_FIX, state: item.state }],
    });
    assert.deepEqual(compact, { ...baseline, lateFixes: counts });
  });
}

test("status show late fix counts are absent from the compact view without a late fix", async () => {
  const { baseline, compact, detailed } = await lateFixStatus([{ verify: 1 }]);

  assert.deepEqual(compact, baseline);
  assert.deepEqual(detailed.lateFixes, {
    afterProof: 0,
    unaddressed: 0,
    fixes: [],
  });
});

test("status show lists the proof warnings of the integration apart from those of another tree", async () => {
  const { baseline, compact, detailed } = await lateFixStatus([
    { ruling: `late-fix:${LATE_FIX}`, value: "unaffected" },
    { verify: 1, data: { target: "other" } },
  ]);

  assert.deepEqual(detailed.verificationWarnings, {
    integration: [`late-fix subject late-fix:${LATE_FIX} matches no late fix`],
    other: ["no spec named; REQ gaps not computed"],
  });
  assert.deepEqual(compact, baseline);
});

// SECTION: resume after a caller sync

const SYNC = {
  base: "a".repeat(40),
  reviewed: "b".repeat(40),
  caller: "c".repeat(40),
  merge: "e".repeat(40),
  repair: "9".repeat(40),
  loose: "8".repeat(40),
  laterCaller: "7".repeat(40),
  laterMerge: "6".repeat(40),
};

// A distinct 40-hex tree for each commit unless a test sets one.
const defaultTree = (commit: string) => commit.split("").toReversed().join("");

interface GitScript {
  head: string;
  commitTrees: Record<string, string>;
  chain: string[][];
  /** Changed paths per commit for `git diff-tree`; a commit without an entry changed `src/file.ts`. */
  changed?: Record<string, string[]>;
  /** The `git ls-tree` bytes of `<tree>:<path>`; an unset path lists identically in every tree. */
  listings?: Record<string, string>;
}

const out = (stdout = "") => ({ exit: 0, stdout, stderr: "" });

// Scripts only the Git reads that resume makes of an integration after a sync.
const syncGit = (script: GitScript) => {
  const treeOf = (name: string) => {
    const commit = name === "HEAD" ? script.head : name;

    return script.commitTrees[commit] ?? defaultTree(commit);
  };

  return async (argv: string[]) => {
    const [, command, ...args] = argv;

    if (command === "rev-parse" && args.length === 1 && args[0] === "HEAD") {
      return out(`${script.head}\n`);
    }

    if (command === "rev-parse") {
      return out(
        args.map((arg) => `${treeOf(arg.replace("^{tree}", ""))}\n`).join("")
      );
    }

    if (command === "write-tree") {
      return out(`${treeOf(script.head)}\n`);
    }

    if (command === "diff" && args.includes("--name-only")) {
      return out("src/file.ts\0");
    }

    if (command === "ls-tree") {
      const file = args[4] ?? "";

      return out(
        script.listings?.[`${args[2]}:${file}`] ??
          `100644 blob ${"1".repeat(40)}\t${file}\0`
      );
    }

    if (command === "rev-list") {
      const parents = args.includes("--parents");

      return out(
        `${script.chain
          .map((row) => (parents ? row.join(" ") : row[0]))
          .join("\n")}\n`
      );
    }

    if (command === "diff-tree") {
      const commit = args.at(-1) ?? "";

      return out(
        (script.changed?.[commit] ?? ["src/file.ts"])
          .map((file) => `${file}\0`)
          .join("")
      );
    }

    return out();
  };
};

const syncFixture = async (plan = PLAN) => {
  const f = sessionFixture({ memory: true });
  skipLowApproval(f);

  const script: GitScript = {
    head: SYNC.reviewed,
    commitTrees: {},
    chain: [],
  };

  f.deps.run = syncGit(script);

  await bindPlan(f, plan);

  const append = appenderOf(f);

  await recordLevel(f, "low");
  await recordConfirmed(f);
  fs.mkdirSync(integrationDir(f.session), {
    recursive: true,
  });
  await recordOpened(f, SYNC.base);
  await append(
    "writer",
    "launched",
    launchedWriter("T1", { commit: SYNC.base })
  );
  await append("writer", "finished", finishedWriter("T1", SYNC.reviewed));
  await append("integrate", "done", {
    phase: "done",
    task: "T1",
    commit: SYNC.reviewed,
  });

  const series = ".state/reviews/code-integration";

  const put = (relative: string, value: unknown) => {
    writeJson(path.join(f.session, relative), value);
  };

  const metadata = codeRound(f, "codex", {
    base: SYNC.base,
    head: SYNC.reviewed,
  });

  const slot = "codex[0]";
  const round = `${series}/round-1`;

  // A completed round with the given findings, reviewed at the head before any sync.
  const completeRound = (findings: JsonObject[] = []) => {
    saveRound(f.session, "code-integration", 1, {
      metadata: { ...metadata, startSeq: foldLedger(f.session).lastSeq },
      slots: [doneSlot(slot)],
      findings,
    });
  };

  // A round at the current head: clean, or with its only slot failed and no findings file.
  const laterRound = (n: number, failed = false) => {
    saveRound(f.session, "code-integration", n, {
      metadata: {
        ...metadata,
        startSeq: foldLedger(f.session).lastSeq,
        target: { base: SYNC.base, head: script.head },
      },
      ...(failed
        ? { slots: [failedSlot(slot)], attempts: [failedAttempt(slot, 2)] }
        : { slots: [doneSlot(slot)], findings: [] }),
    });
  };

  const incompleteRound = () => {
    openNativeSlot(
      saveRound(f.session, "code-integration", 1, { metadata }),
      "codex"
    );
    put(`${round}/gen-1/checkout-report.json`, {
      asOfSeq: 5,
      repositoryChanges: [],
    });
  };

  let counter = 0;

  const unique = (name: string) => `${name}-${(counter += 1)}`;

  const sync = async (
    to: string,
    merge: string,
    resolved?: string[],
    tree?: string
  ) => {
    const from = script.head;

    await append("integrate", unique("synced"), {
      phase: "synced",
      from: SYNC.base,
      to,
      head: from,
      merge,
      ...(resolved && { resolved }),
    });
    script.chain.push([merge, from, to]);
    script.head = merge;

    if (tree !== undefined) {
      script.commitTrees[to] = tree;
      script.commitTrees[merge] = tree;
    }
  };

  const repairs: string[] = [];

  // With `reviewFix` the repair also records the round-1 review finding it fixes.
  const repair = async (commit: string, reviewFix = false) => {
    repairs.push(commit);
    await append("integrate", unique("fix"), {
      phase: "fix",
      commit,
      reason: "repair the merge",
      ...(reviewFix && {
        reviewFix: {
          review: "code-integration",
          round: 1,
          generation: 1,
          findings: ["R1-F001"],
          from: script.head,
        },
      }),
    });
    script.chain.push([commit, script.head]);
    script.head = commit;
  };

  const evidence = async () => {
    const tree = script.commitTrees[script.head] ?? defaultTree(script.head);

    const { checks } = loadPlan(foldLedger(f.session), readManifest(f.session));

    for (const [index, command] of checks.entries()) {
      await append("evidence", unique(`ev-${index}`), {
        command,
        tree,
        clean: true,
        before: tree,
        after: tree,
        exit: 0,
        path: `.state/evidence/${index}.log`,
      });
    }
  };

  let cycle = 0;

  const verification = async (partial = false) => {
    cycle += 1;

    const open = partial ? [`${cycle}:V1`] : [];
    const claims = `verification/claims-${cycle}.json`;

    put("verification/report.txt", "# Report");
    put(claims, {
      rows: [
        {
          id: "C1",
          req: "REQ-1",
          claim: "it works",
          grade: "observed",
          action: "ran it",
          observed: "it worked",
          evidence: ["verification/report.txt"],
        },
      ],
    });
    await append(
      "integrate",
      unique("verification"),
      {
        phase: "verification",
        cycle,
        outcome: partial ? "partial" : "proved",
        head: script.head,
        reason: "verified",
        open,
        report: "verification/report.txt",
        claims: [claims],
      },
      "orchestrator"
    );
  };

  const recheck = async () => {
    await append(
      "integrate",
      unique("recheck"),
      {
        phase: "verification-recheck",
        cycle: cycle + 1,
        head: script.head,
        reason: "re-check after the repair",
      },
      "orchestrator"
    );
  };

  const note = async (merge: string) => {
    await append(
      "note",
      `sync-review:${merge}:1`,
      { text: `kind sync; commits=${[merge, ...repairs].join(",")}` },
      "orchestrator"
    );
  };

  const ruling = async (id: string, kind = "accepted") => {
    await append(
      "ruling",
      unique("ruling"),
      {
        subject: `review:code-integration:${id}`,
        ruling: kind,
        ...(kind === "accepted" && { fix: "proposed" }),
        rationale: "Judged against the spec",
      },
      "orchestrator"
    );
  };

  const resume = async () => {
    const view = await resumeCompact(f);

    return { reason: view["reason"], action: view["action"] };
  };

  // The story gate is last, so a settled session needs a story.
  await writeStory(f);

  return {
    f,
    script,
    append,
    completeRound,
    laterRound,
    incompleteRound,
    sync,
    repair,
    evidence,
    verification,
    recheck,
    note,
    ruling,
    resume,
    fold: () => foldLedger(f.session),
  };
};

const SHOULD_FINDING = {
  id: "R1-F001",
  severity: "SHOULD",
  locus: "src/file.ts:L1",
  defect: "The source is incorrect",
  proposedFix: "Correct the source",
};

test("resume after a clean sync with a completed review asks for checks, then delivery", async () => {
  const s = await syncFixture();

  s.completeRound();
  await s.verification();
  await s.sync(SYNC.caller, SYNC.merge);

  assert.deepEqual(await s.resume(), {
    reason: "checks-pending",
    action: "check run",
  });

  await s.evidence();

  assert.deepEqual(await s.resume(), {
    reason: "delivery-pending",
    action: "worktree deliver",
  });
});

const SETTLED_DELIVERY = {
  reason: "delivery-pending",
  action: "worktree deliver",
};

test("resume routes fix-review-lite-pending once the predicate passes with a review fix no round reviews, and its note restores delivery", async () => {
  const s = await syncFixture();

  s.completeRound([SHOULD_FINDING]);
  await s.ruling("R1-F001");
  await s.repair(SYNC.repair, true);
  await s.evidence();
  await s.verification();

  assert.deepEqual(await s.resume(), {
    reason: "fix-review-lite-pending",
    action: "brief fix-review-lite",
  });

  await s.append(
    "note",
    "fix-review-lite:code-integration:1:1",
    { text: `kind code; commits=${SYNC.repair}` },
    "orchestrator"
  );

  assert.deepEqual(await s.resume(), SETTLED_DELIVERY);
});

/** Checks pass and no code round ran; only `level` staffs no code review, and the session runs at `low`. */
const unstaffedAt = async (level: "low" | "medium") => {
  const s = await syncFixture();

  writePhasesConfig(s.f, {
    "plan-review": { targets: { low: 0 }, rounds: { low: 1 } },
    "code-review": { targets: { [level]: 0 }, rounds: { low: 1, medium: 1 } },
  });
  await s.evidence();

  return s;
};

test("resume without a code round asks for a review unless the selected level staffs none", async () => {
  const verifierOut = {
    phase: "verification-brief",
    cycle: 1,
    briefs: [".state/briefs/verifier.md"],
  };

  const staffed = await unstaffedAt("medium");

  await staffed.verification();
  assert.deepEqual(await staffed.resume(), {
    reason: "review-pending",
    action: "review run",
  });

  // With no review to run beside it, the next step waits for the verifier's proof.
  const unstaffed = await unstaffedAt("low");

  await unstaffed.append("integrate", "brief", verifierOut);
  assert.deepEqual(await unstaffed.resume(), {
    reason: "verification-pending",
    action: "brief verifier",
  });

  await unstaffed.verification();
  assert.deepEqual(await unstaffed.resume(), SETTLED_DELIVERY);
});

const reopenedFollowUp = {
  phase: "reopened",
  from: SYNC.base,
  to: SYNC.caller,
  head: SYNC.reviewed,
  merge: SYNC.merge,
  included: [{ commit: SYNC.loose, reason: "asked for" }],
};

test("an open follow-up names the step and the follow-up guide at each point, and a pending move comes before all but a close", async () => {
  const s = await syncFixture();
  const guide = "references/follow-up.md";

  const shows = async (reason: string, action: string) => {
    const view = await resumeShown(s.f);

    assert.deepEqual(
      { reason: view["reason"], action: view["action"], guide: view["guide"] },
      { reason, action, guide }
    );
  };

  s.completeRound();
  await s.verification();
  await s.append("integrate", "delivered", {
    phase: "delivered",
    dest: { path: s.f.root, branch: "main" },
    from: SYNC.reviewed,
    source: SYNC.reviewed,
    noop: true,
  });

  assert.deepEqual(await s.resume(), {
    reason: "delivered",
    action: "report complete",
  });

  const reopened = { ...reopenedFollowUp, included: [] };

  await s.append("integrate", "reopening", {
    phase: "move-started",
    action: "reopen",
    from: SYNC.reviewed,
    to: SYNC.merge,
    end: reopened,
  });
  await shows("move-pending", "worktree reopen");
  await s.append("integrate", "reopened", reopened);
  s.script.chain.push([SYNC.merge, SYNC.reviewed, SYNC.caller]);
  s.script.head = SYNC.merge;
  await shows("follow-up-empty", "worktree commit");

  await s.repair(SYNC.repair);
  await shows("checks-pending", "check run");
  await s.evidence();
  await shows("fix-review-lite-pending", "brief fix-review-lite");
  await s.append(
    "note",
    "fix-review-lite:code-integration:1:1",
    { text: `kind code; commits=${SYNC.repair}` },
    "orchestrator"
  );
  await shows("review-settled", "re-check");
  await s.append(
    "ruling",
    "late-fix",
    {
      subject: `late-fix:${SYNC.repair}`,
      ruling: "unaffected",
      rationale: "The proof still holds",
    },
    "orchestrator"
  );
  await shows("story-required", "report render");
  await writeStory(s.f);
  await shows("delivery-pending", "worktree deliver");

  await s.append("integrate", "dropping", {
    phase: "move-started",
    action: "drop",
    from: SYNC.repair,
    to: SYNC.reviewed,
    end: {
      phase: "dropped",
      reason: "not wanted",
      head: SYNC.repair,
      ref: "refs/dispatch/test/dropped/1",
    },
  });
  await shows("move-pending", "worktree drop");
  await s.append("integrate", "closed", { phase: "closed", reason: "stop" });
  await shows("closed", "worktree cleanup");
});

test("an accepted ruling below MUST on a put-off finding opens no review step once a commit moved the reviewed target", async () => {
  const s = await syncFixture();

  s.completeRound([SHOULD_FINDING]);
  await s.ruling("R1-F001", "deferred");
  await s.verification();
  await s.evidence();

  // Before any commit the same ruling owes the fix.
  const unmoved = await syncFixture();

  unmoved.completeRound([SHOULD_FINDING]);
  await unmoved.ruling("R1-F001");
  const owed = await unmoved.resume();

  assert.equal(owed.reason, "findings-pending");

  await s.append("integrate", "delivered", {
    phase: "delivered",
    dest: { path: s.f.root, branch: "main" },
    from: SYNC.reviewed,
    source: SYNC.reviewed,
    noop: true,
  });
  await s.append("integrate", "reopened", {
    ...reopenedFollowUp,
    included: [],
  });
  s.script.chain.push([SYNC.merge, SYNC.reviewed, SYNC.caller]);
  s.script.head = SYNC.merge;
  await s.repair(SYNC.repair);
  await s.evidence();
  await s.append(
    "note",
    "fix-review-lite:code-integration:1:1",
    { text: `kind code; commits=${SYNC.repair}` },
    "orchestrator"
  );
  await s.append(
    "ruling",
    "late-fix",
    {
      subject: `late-fix:${SYNC.repair}`,
      ruling: "unaffected",
      rationale: "The proof still holds",
    },
    "orchestrator"
  );
  await writeStory(s.f);

  const settled = await s.resume();

  await s.ruling("R1-F001");
  assert.deepEqual(await s.resume(), settled);
  assert.equal(settled.reason, "delivery-pending");
});

test("a design session and its increments take no follow-up", async () => {
  const { f } = await designFixture([["I01", "none", "all", "none"]]);

  for (const args of [["reopen"], ["drop", "--reason", "stop"]]) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- one session.
    const { output } = await expectCall(f, 1, ["worktree", ...args]);

    assert.equal(output.reason, "invalid-input");
    assert.match(output.summary, /new plan/u);
  }
});

test("resume names each unaddressed late fix that changes a required path and returns delivery-pending once a ruling addresses it", async () => {
  const s = await syncFixture();

  s.completeRound();
  await s.verification();
  await s.sync(SYNC.caller, SYNC.merge);
  await s.repair(SYNC.repair);
  await s.evidence();
  await s.note(SYNC.merge);

  const view = await resumeCompact(s.f);

  assert.deepEqual(
    {
      reason: view["reason"],
      action: view["action"],
      evidence: view["evidence"],
    },
    { reason: "review-settled", action: "re-check", evidence: SYNC.repair }
  );

  await s.append(
    "ruling",
    "late-fix-ruling",
    {
      subject: `late-fix:${SYNC.repair}`,
      ruling: "unaffected",
      rationale: "The repair touches no proven behaviour",
    },
    "orchestrator"
  );

  assert.deepEqual(await s.resume(), SETTLED_DELIVERY);
});

test("resume after a sync that leaves the base tree unchanged settles a ruled finding without a new capture", async () => {
  const s = await syncFixture();

  s.completeRound([SHOULD_FINDING]);
  await s.ruling("R1-F001");
  await s.verification();
  await s.sync(SYNC.caller, SYNC.merge, undefined, "d".repeat(40));
  await s.evidence();

  assert.deepEqual(await s.resume(), {
    reason: "delivery-pending",
    action: "worktree deliver",
  });
});

test("resume after a sync keeps an unruled finding pending", async () => {
  const s = await syncFixture();

  s.completeRound([SHOULD_FINDING]);
  await s.sync(SYNC.caller, SYNC.merge);

  assert.deepEqual(await s.resume(), {
    reason: "findings-pending",
    action: "adjudicate",
  });
});

test("resume sends a commit that no record covers back to review after a sync", async () => {
  const s = await syncFixture();

  s.completeRound();
  await s.verification();
  await s.sync(SYNC.caller, SYNC.merge);
  s.script.chain.push([SYNC.loose, SYNC.merge]);
  s.script.head = SYNC.loose;

  assert.deepEqual(await s.resume(), {
    reason: "target-moved",
    action: "review run",
  });
});

test("resume after a sync reports target-moved, not native-pending, for an incomplete round", async () => {
  const s = await syncFixture();

  s.incompleteRound();

  const waiting = await s.resume();

  assert.equal(waiting.reason, "native-pending");

  await s.sync(SYNC.caller, SYNC.merge);

  assert.deepEqual(await s.resume(), {
    reason: "target-moved",
    action: "review run",
  });
});

test("resume after a sync asks for the review of a hand-resolved path until its note exists", async () => {
  const s = await syncFixture();

  s.completeRound();
  await s.verification();
  await s.sync(SYNC.caller, SYNC.merge, ["src/file.ts"]);
  await s.evidence();

  assert.deepEqual(await s.resume(), {
    reason: "sync-review-pending",
    action: "brief fix-review-lite",
  });

  await s.note(SYNC.merge);
  assert.deepEqual(await s.resume(), SETTLED_DELIVERY);
});

test("resume points a finished review back to the verifier that left no record", async () => {
  const s = await syncFixture();

  s.completeRound();
  await s.evidence();
  await s.append("integrate", "brief", {
    phase: "verification-brief",
    cycle: 1,
    briefs: [".state/briefs/verifier.md"],
  });

  assert.deepEqual(await s.resume(), {
    reason: "verification-pending",
    action: "brief verifier",
  });
});

const SOURCE_FIX_ONE = "133e1c4a".padEnd(40, "0");
const SOURCE_FIX_TWO = "fa702b16".padEnd(40, "0");

test("resume returns delivery-pending after recorded fix commits and all-failed rounds that follow the last completed review", async () => {
  const s = await syncFixture();

  s.completeRound();
  await s.repair(SOURCE_FIX_ONE);
  s.laterRound(2);
  await s.verification();
  await s.repair(SOURCE_FIX_TWO);
  await s.append(
    "ruling",
    "late-fix-ruling",
    {
      subject: `late-fix:${SOURCE_FIX_TWO}`,
      ruling: "unaffected",
      rationale: "The repair touches no proven behaviour",
    },
    "orchestrator"
  );
  s.laterRound(3, true);
  s.laterRound(4, true);
  // The user accepted the reduced coverage of the failed rounds.
  await s.append(
    "escalation",
    "coverage-accept",
    {
      id: `coverage:code-integration:${s.fold().lastSeq}`,
      state: "resolved",
      summary: "accept: codex[0]",
    },
    "user"
  );
  await s.evidence();

  assert.deepEqual(await s.resume(), SETTLED_DELIVERY);
});

test("resume returns delivery-blocked with the gate when the review budget needs a user decision", async () => {
  const s = await syncFixture();

  // Three completed rounds reach the cap; an unrecorded commit then needs a round that the budget does not allow.
  s.completeRound();
  s.laterRound(2);
  s.laterRound(3);
  await s.verification();
  s.script.chain.push([SYNC.loose, SYNC.reviewed]);
  s.script.head = SYNC.loose;

  const view = await resumeCompact(s.f);

  assert.deepEqual(
    { reason: view["reason"], action: view["action"] },
    { reason: "delivery-blocked", action: "status show" }
  );
  assert.match(textValue(view["evidence"]), /^review-required: .*8{40}/u);
});

test("resume names the open-escalation gate when a ceiling escalation blocks review routing", async () => {
  const s = await syncFixture();

  s.completeRound();
  await s.append(
    "escalation",
    "ceiling:code-integration:5:open",
    {
      id: "ceiling:code-integration:5",
      state: "open",
      summary: "the round ceiling is reached",
    },
    "tool"
  );

  const view = await resumeCompact(s.f);

  assert.deepEqual(
    { reason: view["reason"], evidence: view["evidence"] },
    { reason: "gate-blocked", evidence: "escalation-open" }
  );
});

test("status show lists pending MUST rejections and stays silent once they are confirmed", async () => {
  const f = sessionFixture({ memory: true });

  f.artifact("s.spec.md", "Spec");
  f.artifact("p.plan.md", "A");
  await recordBound(f, { spec: "s.spec.md", plan: "p.plan.md" });

  const warnings = async () => {
    const { value } = await expectCall(f, 0, ["status", "show"]);

    return narrow(
      value,
      withFields({ rejectionWarnings: optional(listOf(text)) })
    ).rejectionWarnings;
  };

  assert.equal(await warnings(), undefined);
  await rejectMust(f);
  assert.deepEqual(await warnings(), [
    `pending MUST rejection ${REJECTED_REVIEW}/${REJECTED_FINDING}: confirm through a confirmation-only round before delivery`,
  ]);

  await escalateRejection(f);
  assert.deepEqual(await warnings(), [
    `escalated MUST rejection ${REJECTED_REVIEW}/${REJECTED_FINDING}: record the user's decision on the open escalation, then confirm through a confirmation-only round before delivery`,
  ]);

  fs.rmSync(path.join(f.session, ".state", "reviews"), { recursive: true });
  await rejectMust(f);
  confirmRejection(f);
  assert.equal(await warnings(), undefined);
});

const INSPECT_PLAN = PLAN.replace(
  "- [SC1] Works (REQ-1 · check)",
  [
    "- [SC1] Works (REQ-1 · inspect)",
    "  - Review: artifact: src/file.ts; scenario: read the source; pass: it matches the outcome",
  ].join("\n")
);

const INSPECTION = {
  subject: "inspection:SC1",
  ruling: "met",
  rationale: "read src/file.ts against the scenario",
};

// The merged tree lists the inspected file with another blob than the ruled tree does.
const MERGED_FILE_CHANGED = {
  [`${defaultTree(SYNC.merge)}:src/file.ts`]: `100644 blob ${"2".repeat(40)}\tsrc/file.ts\0`,
};

test("a dropped follow-up with every kind of row leaves the live rows, status and next step as before, and frees its keys", async () => {
  const s = await syncFixture(INSPECT_PLAN);

  s.completeRound();
  await s.verification();
  await s.evidence();
  await s.append("integrate", "delivered", {
    phase: "delivered",
    dest: { path: s.f.root, branch: "main" },
    from: SYNC.base,
    source: SYNC.reviewed,
  });
  await s.append("integrate", "committed", {
    phase: "committed",
    commit: SYNC.caller,
    source: SYNC.reviewed,
  });

  const { key, data } = completionNote(s.fold());

  await s.append("note", key, data, "orchestrator");

  const view = async () => {
    const { value } = await expectCall(s.f, 0, ["status", "show"]);

    return {
      records: s.fold().records,
      // `asOfSeq` counts the dropped rows too.
      status: JSON.stringify(value, (field, held: unknown) =>
        field === "asOfSeq" ? undefined : held
      ),
      resume: await resumeShown(s.f),
    };
  };

  const before = await view();

  const reviewed = path.join(
    s.f.session,
    ".state/reviews/code-integration/round-"
  );

  // The rows that a follow-up appends under counted or repeated keys.
  const keyed = async () => {
    await s.append("ruling", "inspection", INSPECTION, "orchestrator");
    await s.append(
      "edit",
      "lint-edit:spec:1",
      {
        artifact: "spec",
        before: `sha256:${"1".repeat(64)}`,
        after: `sha256:${"2".repeat(64)}`,
        class: "non-intent",
        affects: [],
        rationale: "says what the follow-up does",
        diffRef: "spec diff",
      },
      "orchestrator"
    );
    await s.append(
      "note",
      "fix-review-lite:code-integration:1:1",
      { text: `kind code; commits=${SYNC.loose}` },
      "orchestrator"
    );
  };

  await s.append("integrate", "reopened", reopenedFollowUp);
  s.script.head = SYNC.merge;

  const reopened = await s.resume();

  assert.notEqual(reopened.reason, "complete");

  await s.repair(SYNC.repair, true);
  await keyed();
  await s.evidence();

  for (const [subject, value] of [
    ["concern:1:C1", "accepted"],
    ["deviation:REQ-1", "accepted"],
    ["verification:1:V1", "accepted"],
    [`late-fix:${SYNC.loose}`, "unaffected"],
  ] as const) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- each row follows the one before it.
    await s.append(
      "ruling",
      subject,
      { subject, ruling: value, rationale: "judged in the follow-up" },
      "orchestrator"
    );
  }

  await s.recheck();
  s.laterRound(2);
  s.laterRound(3, true);
  await s.ruling("R2-F001");

  await s.append("integrate", "dropped", {
    phase: "dropped",
    reason: "not wanted",
    head: SYNC.repair,
    ref: "refs/dispatch/test/1",
  });
  s.script.head = SYNC.reviewed;

  // The drop moves the rounds of the follow-up out of the review folder.
  for (const round of [2, 3]) {
    fs.rmSync(`${reviewed}${round}`, { recursive: true });
  }

  assert.deepEqual(await view(), before);

  // The same tree gives the inspection the key that the dropped one had.
  s.script.head = SYNC.repair;
  await keyed();

  assert.deepEqual(
    s
      .fold()
      .records.slice(before.records.length)
      .map((row) => row.key),
    [
      `inspection@${defaultTree(SYNC.repair)}`,
      "lint-edit:spec:1",
      "fix-review-lite:code-integration:1:1",
    ]
  );
});

// The inspected file after a clean sync: byte-identical, or listed with another blob.
const afterCleanSync = async (changed: boolean) => {
  const s = await syncFixture(INSPECT_PLAN);

  s.completeRound();
  await s.verification();
  await s.append("ruling", "inspection-1", INSPECTION, "orchestrator");
  await s.sync(SYNC.caller, SYNC.merge);
  s.script.listings = changed ? MERGED_FILE_CHANGED : {};
  await s.evidence();

  return s;
};

test("a clean sync keeps an inspection whose path is unchanged and asks again when it changed, in resume and in the status rows", async () => {
  for (const [changed, resume, state, criteria] of [
    [false, { reason: "delivery-pending" }, "inspected", []],
    [
      true,
      { reason: "inspection-pending", evidence: "inspection:SC1" },
      "missing",
      ["SC1"],
    ],
  ] as const) {
    const s = await afterCleanSync(changed);

    assert.partialDeepStrictEqual(await resumeCompact(s.f), resume);

    const { value } = await expectCall(s.f, 0, ["status", "show"]);

    const shown = narrow(value, Criteria);

    assert.deepEqual(shown.criteria, criteria);
    assert.equal(
      shown.criterionStatuses.find((row) => row.criterion === "SC1")?.state,
      state
    );
  }
});

const reviewFields = (id: string, title: string) =>
  [
    `- [${id}] ${title} (REQ-1 · review)`,
    "  - Review: artifact: src/file.ts; scenario: read the source; pass: it matches the outcome",
  ].join("\n");

const REVIEW_PLAN = PLAN.replace(
  "- [SC1] Works (REQ-1 · check)",
  reviewFields("SC1", "Works")
);

const JUDGED_CRITERIA = [
  {
    evidence: "inspect",
    plan: INSPECT_PLAN,
    step: {
      next: "continue",
      reason: "inspection-pending",
      action: "ledger append",
      evidence: "inspection:SC1",
    },
    record: ["ruling", INSPECTION, "orchestrator"],
  },
  {
    evidence: "review",
    plan: REVIEW_PLAN,
    step: {
      next: "inspect",
      reason: "manual-complete-pending",
      action: "user manual-complete",
      evidence: "SC1",
    },
    record: [
      "manual-complete",
      { criterion: "SC1", evidence: "read src/file.ts against the scenario" },
      "user",
    ],
  },
] as const;

for (const { evidence, plan, step, record } of JUDGED_CRITERIA) {
  test(`resume asks for the ${step.reason.replace("-pending", "")} of a criterion with ${evidence} evidence only after checks, verification and review`, async () => {
    const s = await syncFixture(plan);

    await s.evidence();
    // The missing row is no automated check, so it holds back neither proof nor review.
    assert.deepEqual(await s.resume(), {
      reason: "verification-pending",
      action: "brief verifier",
    });

    s.completeRound();
    await s.verification();
    assert.deepEqual(await resumeCompact(s.f), step);

    const [kind, data, by] = record;

    await s.append(kind, "judged", data, by);
    assert.deepEqual(await s.resume(), SETTLED_DELIVERY);
  });
}

// SECTION: design-session resume

const designSource = (
  rows: readonly IncrementRow[],
  strategy = "REQ-1 strategy"
) => incrementDesignSource(rows).replace("REQ-1 strategy", strategy);

const COMMIT = "c".repeat(40);

const incrementDir = (id: string) =>
  `.scratch/dispatch-skills/20261023T0000Z-${id.toLowerCase()}`;

interface DesignOptions {
  confirm?: boolean;
  approve?: boolean;
}

const DESIGN_HEAD = "d".repeat(40);

const designFixture = async (
  rows: readonly IncrementRow[],
  { confirm = true, approve = true }: DesignOptions = {}
) => {
  const f = sessionFixture({ memory: true });
  // An isolated skill root keeps a maintainer's local diagnostics config from changing the completion reply.
  f.deps.skillRoot = path.join(f.root, "isolated-skill");
  f.artifact("mission.spec.md", "mission");
  f.artifact("work.design.md", designSource(rows));

  const append = async (record: {
    kind: string;
    key?: string;
    by: string;
    quote?: string;
    data: JsonObject;
  }) => await appendOne(f.session, record, f.deps);

  await append({
    kind: "bind",
    key: "bind",
    by: "tool",
    data: { spec: "mission.spec.md", design: "work.design.md" },
  });
  await append({
    kind: "level",
    key: "level",
    by: "orchestrator",
    data: { level: "medium" },
  });

  const hashes = () => currentHashes(f.root, binding(foldLedger(f.session)));

  const user = async (kind: "confirm" | "approval") => {
    const current = hashes();
    await append({
      kind,
      key: `${kind}:${foldLedger(f.session).lastSeq}`,
      by: "user",
      quote: kind,
      data:
        kind === "confirm"
          ? { spec: current.spec }
          : { spec: current.spec, design: current.design },
    });
  };

  if (confirm) {
    await user("confirm");
  }

  if (approve) {
    await user("approval");
  }

  const mark = async (
    id: string,
    phase: "seeded" | "launched" | "completed" | "blocked",
    { dir = true }: { dir?: boolean } = {}
  ) => {
    if (dir) {
      fs.mkdirSync(path.join(f.root, incrementDir(id)), { recursive: true });
    }

    await append({
      kind: "increment",
      key: `increment:${id}:${phase}:1`,
      by: phase === "seeded" ? "tool" : "orchestrator",
      data: {
        phase,
        increment: id,
        sessionDir: incrementDir(id),
        ...(phase === "completed" && {
          commit: COMMIT,
          plan: `docs/${id.toLowerCase()}.plan.md`,
        }),
        ...(phase === "blocked" && { reason: "needs a user decision" }),
      },
    });
  };

  // The repository HEAD that completion compares with the `final-integration` record.
  const atHead = (head: string, exit = 0) => {
    f.deps.run = () =>
      Promise.resolve({
        exit,
        stdout: exit === 0 ? `${head}\n` : "",
        stderr: exit === 0 ? "" : "fatal: not a git repository",
      });
  };

  const integrate = async (head: string) => {
    await append({
      kind: "integrate",
      key: `final-integration:${head}`,
      by: "orchestrator",
      data: {
        phase: "final-integration",
        head,
        checks: ["npm test"],
        outcome: "passed",
      },
    });
  };

  atHead(DESIGN_HEAD);

  return { f, append, hashes, user, mark, atHead, integrate };
};

type DesignFixture = Awaited<ReturnType<typeof designFixture>>;

const designResume = async ({ f }: DesignFixture) => await resumeCompact(f);

const SEED = (id: string) =>
  `session seed-increment --design-session <session> --increment ${id} --host <platform> --brief`;

const seedEntry = (id: string, state = "ready") => ({
  id,
  state,
  action: SEED(id),
});

const waitEntry = (id: string, blockedBy: string[], state = "ready") => ({
  id,
  state,
  action: "wait",
  blockedBy,
});

const READY = {
  next: "continue",
  reason: "increment-ready",
  action: "session seed-increment",
};

type Mark = readonly [
  id: string,
  phase: "seeded" | "launched" | "completed" | "blocked",
  dir?: boolean,
];

interface Scenario {
  name: string;
  rows: readonly IncrementRow[];
  marks?: readonly Mark[];
  expected: JsonObject;
}

const SCENARIOS: readonly Scenario[] = [
  {
    name: "all-admitting fields admit every ready increment and a dependent waits",
    rows: [
      ["I01", "none", "all", "none"],
      ["I02", "none", "all", "none"],
      ["I03", "I01", "all", "none"],
    ],
    expected: { ...READY, increments: [seedEntry("I01"), seedEntry("I02")] },
  },
  {
    name: "a listed conflict makes the named increment wait",
    rows: [
      ["I01", "none", "all", "none"],
      ["I02", "none", "I01", "I03"],
      ["I03", "none", "I01", "I02"],
    ],
    expected: {
      ...READY,
      increments: [
        seedEntry("I01"),
        seedEntry("I02"),
        waitEntry("I03", ["I02"]),
      ],
    },
  },
  {
    name: "a Parallel with that omits a ready increment makes it wait",
    rows: [
      ["I01", "none", "I02", "none"],
      ["I02", "none", "I01, I03", "none"],
      ["I03", "none", "I02", "none"],
    ],
    expected: {
      ...READY,
      increments: [
        seedEntry("I01"),
        seedEntry("I02"),
        waitEntry("I03", ["I01"]),
      ],
    },
  },
  {
    name: "a blocked increment never suppresses a ready one",
    rows: [
      ["I01", "none", "all", "none"],
      ["I02", "none", "all", "none"],
    ],
    marks: [["I01", "blocked"]],
    expected: {
      ...READY,
      increments: [
        {
          id: "I01",
          state: "blocked",
          action: "increment",
          reason: "needs a user decision",
        },
        seedEntry("I02"),
      ],
    },
  },
  {
    name: "an active increment and a compatible ready one are listed together",
    rows: [
      ["I01", "none", "all", "none"],
      ["I02", "none", "all", "none"],
    ],
    marks: [["I01", "launched"]],
    expected: {
      ...READY,
      increments: [
        { id: "I01", state: "launched", action: "increment" },
        seedEntry("I02"),
      ],
    },
  },
  {
    name: "a ready increment in conflict with the active one leaves the design active",
    rows: [
      ["I01", "none", "I03", "I02"],
      ["I02", "none", "I03", "I01"],
      ["I03", "I01", "all", "none"],
    ],
    marks: [["I01", "launched"]],
    expected: {
      next: "inspect",
      reason: "increment-active",
      action: "increment",
      increments: [
        { id: "I01", state: "launched", action: "increment" },
        waitEntry("I02", ["I01"]),
      ],
    },
  },
  {
    name: "a seeded increment routes to its orchestrator brief beside a launched one",
    rows: [
      ["I01", "none", "none", "I02"],
      ["I02", "none", "none", "I01"],
    ],
    marks: [
      ["I01", "seeded"],
      ["I02", "launched"],
    ],
    expected: {
      next: "inspect",
      reason: "increment-active",
      action: "session seed-increment",
      increments: [
        {
          id: "I01",
          state: "seeded",
          action: SEED("I01"),
        },
        { id: "I02", state: "launched", action: "increment" },
      ],
    },
  },
  {
    name: "two missing increments that exclude each other admit the first",
    rows: [
      ["I01", "none", "none", "I02"],
      ["I02", "none", "none", "I01"],
    ],
    marks: [
      ["I01", "seeded", false],
      ["I02", "seeded", false],
    ],
    expected: {
      next: "continue",
      reason: "increment-missing",
      action: "session seed-increment",
      increments: [
        seedEntry("I01", "missing"),
        waitEntry("I02", ["I01"], "missing"),
      ],
    },
  },
  {
    name: "a seeded increment outranks a ready one",
    rows: [
      ["I01", "none", "all", "none"],
      ["I02", "none", "all", "none"],
    ],
    marks: [["I01", "seeded"]],
    expected: {
      next: "inspect",
      reason: "increment-active",
      action: "session seed-increment",
      increments: [
        {
          id: "I01",
          state: "seeded",
          action: SEED("I01"),
        },
        seedEntry("I02"),
      ],
    },
  },
  {
    name: "a completed takeover releases the incompatible increment",
    rows: [
      ["I01", "none", "none", "I02"],
      ["I02", "none", "none", "I01"],
    ],
    marks: [
      ["I01", "blocked"],
      ["I01", "launched"],
      ["I01", "completed"],
    ],
    expected: { ...READY, increments: [seedEntry("I02")] },
  },
  {
    name: "a blocked increment alone needs a user decision",
    rows: [
      ["I01", "none", "all", "none"],
      ["I02", "I01", "all", "none"],
    ],
    marks: [["I01", "blocked"]],
    expected: {
      next: "inspect",
      reason: "increment-blocked",
      action: "increment",
      increments: [
        {
          id: "I01",
          state: "blocked",
          action: "increment",
          reason: "needs a user decision",
        },
      ],
    },
  },
  {
    name: "a completed prerequisite readies its dependent",
    rows: [
      ["I01", "none", "all", "none"],
      ["I02", "I01", "all", "none"],
    ],
    marks: [["I01", "completed"]],
    expected: { ...READY, increments: [seedEntry("I02")] },
  },
  {
    name: "a design with every increment completed is complete",
    rows: [
      ["I01", "none", "all", "none"],
      ["I02", "I01", "all", "none"],
    ],
    marks: [
      ["I01", "completed"],
      ["I02", "completed"],
    ],
    expected: {
      next: "continue",
      reason: "final-integration-pending",
      action: "ledger append",
      increments: [],
    },
  },
];

for (const scenario of SCENARIOS) {
  test(`a design session resumes with its own action: ${scenario.name}`, async () => {
    const d = await designFixture(scenario.rows);

    for (const [id, phase, dir] of scenario.marks ?? []) {
      await d.mark(id, phase, { dir: dir ?? true });
    }

    assert.deepEqual(await designResume(d), scenario.expected);
  });
}

for (const [host, suffix] of [
  ["codex", " --parent-model-effort <text>"],
  ["claude", ""],
] as const) {
  test(`a design session on ${host} lists the seed action ${suffix === "" ? "without" : "with"} the effort flag`, async () => {
    const d = await designFixture([["I01", "none", "all", "none"]]);

    patchManifest(d.f.session, { host });

    assert.deepEqual(await designResume(d), {
      ...READY,
      increments: [
        { id: "I01", state: "ready", action: `${SEED("I01")}${suffix}` },
      ],
    });
  });
}

const completedDesign = async () => {
  const d = await designFixture([["I01", "none", "all", "none"]]);
  await d.mark("I01", "completed");

  return d;
};

test("a completed design is complete only while a final-integration record names the current HEAD", async () => {
  const d = await completedDesign();

  await d.integrate(DESIGN_HEAD);

  assert.deepEqual(await resumeRoute(d.f), {
    next: "done",
    reason: "design-complete",
    guide: "references/verbs/design-implement.md",
    increments: [],
  });

  d.atHead("f".repeat(40));

  assert.deepEqual(await designResume(d), {
    next: "continue",
    reason: "final-integration-pending",
    action: "ledger append",
    increments: [],
  });
});

test("an unreadable HEAD makes a completed design state-unreadable with the Git fault as evidence", async () => {
  const d = await completedDesign();

  d.atHead(DESIGN_HEAD, 128);
  const reply = await designResume(d);

  assert.equal(reply["next"], "inspect");
  assert.equal(reply["reason"], "state-unreadable");
  const { evidence } = reply;
  assert.ok(typeof evidence === "string");
  assert.match(evidence, /not a git repository/u);
});

test("design completion names diagnostics render with diagnostics on", async () => {
  const d = await completedDesign();

  await d.integrate(DESIGN_HEAD);

  const skill = path.join(d.f.root, "diagnostics-skill");
  fs.mkdirSync(skill, { recursive: true });
  fs.writeFileSync(
    path.join(skill, "config.jsonc"),
    JSON.stringify(minimalConfig({ diagnostics: true }))
  );
  d.f.deps.skillRoot = skill;

  assert.deepEqual(await designResume(d), {
    next: "done",
    reason: "design-complete",
    action: "diagnostics render",
    increments: [],
  });
});

const gate = (reason: string, action: string) => ({
  next: "inspect",
  reason,
  action,
  increments: [],
});

test("a design session resumes through its gates before any increment", async () => {
  const rows: readonly IncrementRow[] = [["I01", "none", "all", "none"]];

  const unconfirmed = await designFixture(rows, {
    confirm: false,
    approve: false,
  });

  assert.deepEqual(
    await designResume(unconfirmed),
    gate("spec-confirm-pending", "confirm")
  );

  const unapproved = await designFixture(rows, { approve: false });

  assert.deepEqual(
    await designResume(unapproved),
    gate("design-approval-pending", "approval")
  );
});

test("a design session names the authoring guide before approval and the increment guide after it", async () => {
  const unapproved = await designFixture(DESIGN_ROWS, { approve: false });
  const ready = await designFixture(DESIGN_ROWS);
  const landed = await completedDesign();

  for (const [d, reason, guide] of [
    [unapproved, "design-approval-pending", "design"],
    [ready, "increment-ready", "design-implement"],
    [landed, "final-integration-pending", "design-implement"],
  ] as const) {
    assert.partialDeepStrictEqual(await resumeRoute(d.f), {
      reason,
      guide: `references/verbs/${guide}.md`,
    });
  }
});

test("a design session needs no approval at a level that staffs no plan review", async () => {
  const d = await designFixture([["I01", "none", "all", "none"]], {
    approve: false,
  });

  writePhasesConfig(d.f, {
    "plan-review": { targets: { medium: 0 }, rounds: { medium: 1 } },
  });

  assert.deepEqual(await designResume(d), {
    ...READY,
    increments: [seedEntry("I01")],
  });
});

// SECTION: design review resume

const DESIGN_ROWS: readonly IncrementRow[] = [["I01", "none", "all", "none"]];
const DESIGN_REVIEW = "design-work.design";
const REVIEW_ROOT = `.state/reviews/${DESIGN_REVIEW}`;
const OLD_TARGET = "sha256:old";

const REVIEW_STEPS = {
  "state-unreadable": ["inspect", "status show"],
  "gate-blocked": ["inspect", "status show"],
  "target-moved": ["review", "review run"],
  "native-pending": ["inspect", "review run"],
  "round-pending": ["review", "review run"],
  "findings-pending": ["adjudicate", "adjudicate"],
  "review-required": ["review", "review run"],
  "design-approval-pending": ["inspect", "approval"],
} as const;

const reviewStep = (
  reason: keyof typeof REVIEW_STEPS,
  fields: JsonObject = {}
) => {
  const [next, action] = REVIEW_STEPS[reason];

  return { next, reason, action, increments: [], ...fields };
};

const mustFinding = (fields: JsonObject = {}) => ({
  id: "R1-F001",
  severity: "MUST",
  category: "correctness",
  locus: "§ Work",
  defect: "Defect",
  proposedFix: "Fix",
  sources: ["claude[0]"],
  scope: "in",
  ...fields,
});

interface RoundSeed {
  review: string;
  artifact: string;
  target: string | null | undefined;
  specHash?: string | null | undefined;
  findings?: JsonObject[] | undefined;
}

/** Saves round `number` of `review`; `findings` marks it finished. */
const seedRound = (
  f: ReturnType<typeof sessionFixture>,
  number: number,
  { review, artifact, target, specHash, findings }: RoundSeed
) =>
  saveRound(f.session, review, number, {
    metadata: {
      cap: 3,
      startSeq: 0,
      rulingSnapshot: "[]",
      target,
      roster: [
        {
          slot: "claude[0]",
          platform: "claude",
          native: true,
          reserve: false,
        },
      ],
      spec: {
        path: fs.realpathSync.native(path.join(f.root, "mission.spec.md")),
        hash: specHash,
      },
      artifactPath: fs.realpathSync.native(path.join(f.root, artifact)),
    },
    findings,
  });

const seedDesignRound = (
  d: DesignFixture,
  number: number,
  {
    target = d.hashes().design,
    findings,
  }: {
    target?: string | null | undefined;
    findings?: JsonObject[];
  } = {}
) =>
  seedRound(d.f, number, {
    review: DESIGN_REVIEW,
    artifact: "work.design.md",
    target,
    specHash: d.hashes().spec,
    findings,
  });

const ruleFinding = async (
  d: DesignFixture,
  ruling: "accepted" | "rejected"
) => {
  await d.append({
    kind: "ruling",
    key: `ruling:${ruling}`,
    by: "orchestrator",
    data: {
      subject: `review:${DESIGN_REVIEW}:R1-F001`,
      ruling,
      rationale: "Reason",
      ...(ruling === "accepted" && { fix: "proposed" }),
    },
  });
};

const openEscalation = async (d: DesignFixture, id: string) => {
  await d.append({
    kind: "escalation",
    key: `escalation:${id}`,
    by: "tool",
    data: { id, state: "open", summary: "Needs the user" },
  });
};

const rejectMustFinding = async (d: DesignFixture) => {
  seedDesignRound(d, 1, { findings: [mustFinding()] });
  await ruleFinding(d, "rejected");
};

const ROUND_FILE = `${REVIEW_ROOT}/round-1/round.json`;

const DESIGN_REVIEW_CASES: readonly {
  name: string;
  seed: (d: DesignFixture) => Promise<void> | void;
  expected: JsonObject;
}[] = [
  {
    name: "a rejection state that cannot be read, beside an earlier round, is state-unreadable",
    seed: async (d) => {
      seedDesignRound(d, 1, {
        findings: [{ id: "R1-F001", severity: "MUST" }],
      });
      seedDesignRound(d, 2, { findings: [] });
      await ruleFinding(d, "rejected");
    },
    expected: reviewStep("state-unreadable", {
      evidence: `Cannot establish rejection confirmation for ${DESIGN_REVIEW}/round-1`,
    }),
  },
  {
    name: "an escalated rejection is a blocked gate",
    seed: async (d) => {
      await rejectMustFinding(d);
      await openEscalation(d, `rejection:${DESIGN_REVIEW}:R1-F001`);
    },
    expected: reviewStep("gate-blocked", { evidence: "escalated-rejection" }),
  },
  {
    name: "an open ceiling escalation is a blocked gate",
    seed: async (d) => {
      seedDesignRound(d, 1, { findings: [] });
      await openEscalation(d, `ceiling:${DESIGN_REVIEW}:5`);
    },
    expected: reviewStep("gate-blocked", { evidence: "escalation-open" }),
  },
  {
    name: "an unfinished round of an older design is target-moved",
    seed: (d) => {
      seedDesignRound(d, 1, { target: OLD_TARGET });
    },
    expected: reviewStep("target-moved", { round: ROUND_FILE }),
  },
  {
    name: "an unfinished round with an open native slot is native-pending",
    seed: (d) => {
      openNativeSlot(seedDesignRound(d, 1));
    },
    expected: reviewStep("native-pending", {
      round: ROUND_FILE,
      evidence: `${REVIEW_ROOT}/round-1/gen-1/slots/claude[0].json`,
    }),
  },
  {
    name: "an unfinished round without a native slot is round-pending",
    seed: (d) => {
      seedDesignRound(d, 1);
    },
    expected: reviewStep("round-pending", { round: ROUND_FILE }),
  },
  {
    name: "an unruled finding of an earlier round is findings-pending",
    seed: (d) => {
      seedDesignRound(d, 1, { findings: [mustFinding()] });
      seedDesignRound(d, 2, { findings: [] });
    },
    expected: reviewStep("findings-pending", {
      evidence: `${REVIEW_ROOT}/round-1/findings.json`,
    }),
  },
  {
    name: "an accepted SHOULD finding of the unmoved round is findings-pending once its fix review is noted",
    seed: async (d) => {
      seedDesignRound(d, 1, {
        findings: [mustFinding({ severity: "SHOULD" })],
      });
      await ruleFinding(d, "accepted");
      await noteLite(d.f, DESIGN_REVIEW, "work.design.md");
    },
    expected: reviewStep("findings-pending", {
      evidence: `${REVIEW_ROOT}/round-1/findings.json`,
    }),
  },
  {
    name: "a rejected MUST that awaits confirmation is review-required",
    seed: rejectMustFinding,
    expected: reviewStep("review-required"),
  },
  {
    name: "a settled round of an older design with no recorded edit is target-moved",
    seed: (d) => {
      seedDesignRound(d, 1, { target: OLD_TARGET, findings: [] });
    },
    expected: reviewStep("target-moved", { round: ROUND_FILE }),
  },
  {
    name: "a settled round at the current design keeps design-approval-pending",
    seed: async (d) => {
      seedDesignRound(d, 1, {
        findings: [mustFinding({ severity: "SHOULD" })],
      });
      await ruleFinding(d, "rejected");
    },
    expected: reviewStep("design-approval-pending"),
  },
  {
    name: "a recorded non-intent edit after a settled round keeps design-approval-pending",
    seed: async (d) => {
      seedDesignRound(d, 1, { findings: [] });

      const before = d.hashes().design;
      const source = designSource(DESIGN_ROWS, "REQ-1 revised strategy");

      d.f.artifact("work.design.md", source);
      await d.append({
        kind: "edit",
        key: "design-revision",
        by: "orchestrator",
        data: {
          artifact: "design",
          before,
          after: artifactHash("design", source),
          class: "non-intent",
          affects: [],
          rationale: "Clarify strategy",
          diffRef: "design diff",
        },
      });
    },
    expected: reviewStep("design-approval-pending"),
  },
];

for (const { name, seed, expected } of DESIGN_REVIEW_CASES) {
  test(`an unapproved design resumes at its open review step: ${name}`, async () => {
    const d = await designFixture(DESIGN_ROWS, { approve: false });

    await seed(d);
    assert.deepEqual(await designResume(d), expected);
  });
}

test("a malformed design review round is state-unreadable with its file as evidence", async () => {
  const d = await designFixture(DESIGN_ROWS, { approve: false });

  const dir = seedDesignRound(d, 1);

  fs.writeFileSync(path.join(dir, "round.json"), "{");

  const view = await designResume(d);

  assert.equal(view["reason"], "state-unreadable");
  assert.match(textValue(view["evidence"]), /Malformed review JSON/u);
});

test("an approved design ignores an open review round of an older design", async () => {
  const d = await designFixture(DESIGN_ROWS);

  seedDesignRound(d, 1, { target: OLD_TARGET });

  assert.deepEqual(await designResume(d), {
    ...READY,
    increments: [seedEntry("I01")],
  });
});

test("an increment session bound to a design without a plan still routes to plan-pending", async () => {
  const d = await designFixture([["I01", "none", "all", "none"]]);

  const manifest = { ...readManifest(d.f.session), increment: "I01" };

  writeDb(d.f.session, (tx) => {
    writeManifestBody(tx, manifest);
  });

  assert.deepEqual(await resumeRoute(d.f), unboundView("plan-pending", "plan"));
});

test("an unreadable graph header resumes as state-unreadable with the graph-header defect as evidence", async () => {
  const d = await designFixture([["I01", "none", "all", "none"]]);

  const legacy = designSource([["I01", "none", "all", "none"]])
    .replace("| ID | Summary |", "| ID | Priority | Summary |")
    .replace("| --- | --- |", "| --- | --- | --- |")
    .replace("| I01 | Step I01 |", "| I01 | 1 | Step I01 |");

  d.f.artifact("work.design.md", legacy);

  const { evidence, ...view } = await resumeCompact(d.f);

  assert.deepEqual(view, { ...UNREADABLE, increments: [] });
  assert.match(textValue(evidence), /graph-header: /u);

  // A design review round that a readable design would route never hides the defect.
  await seedLiteRound(d.f, "design-work.design", "work.design.md", {
    severity: "MUST",
  });

  const reviewed = await designResume(d);
  assert.equal(reviewed["reason"], "state-unreadable");
});

// SECTION: fix-review-lite routing

const LITE_ROUTE = {
  next: "continue",
  reason: "fix-review-lite-pending",
  action: "brief fix-review-lite",
};

const seedLiteRound = async (
  f: ReturnType<typeof sessionFixture>,
  review: string,
  artifact: string,
  { accepted = true, spec = "mission.spec.md", severity = "SHOULD" } = {}
) => {
  saveRound(f.session, review, 1, {
    metadata: {
      // Round 2 stays below the cap.
      cap: 3,
      artifactPath: fs.realpathSync.native(path.join(f.root, artifact)),
      spec: {
        path: path.join(fs.realpathSync.native(f.root), spec),
        hash: artifactHash("spec", "mission"),
      },
    },
    findings: [
      {
        id: "R1-F001",
        severity,
        locus: "§ Work",
        defect: "Defect",
        proposedFix: "Fix",
      },
    ],
  });

  if (accepted) {
    await appendRecords(
      f.session,
      {
        kind: "ruling",
        key: "ruling:R1-F001",
        by: "orchestrator",
        data: {
          subject: `review:${review}:R1-F001`,
          ruling: "accepted",
          fix: "proposed",
          rationale: "Fix it",
        },
      },
      f.deps
    );
  }
};

/** A reviewed lite note that names the current governed hash of `artifact`, so it clears the owed round. */
const noteLite = async (
  f: ReturnType<typeof sessionFixture>,
  review: string,
  artifact: string
) => {
  const kind = review.startsWith("design-") ? "design" : "plan";

  const hash = artifactHash(
    kind,
    fs.readFileSync(path.join(f.root, artifact), "utf-8")
  );

  await appendRecords(
    f.session,
    {
      kind: "note",
      key: `fix-review-lite:${review}:1:1`,
      by: "orchestrator",
      data: {
        text: `mode=reviewed; hash=${hash}; kind ${kind}; raised 1; confirmed 1; unhandled mechanism 0/0; rejected none`,
      },
    },
    f.deps
  );
};

test("an owed plan round routes fix-review-lite-pending ahead of approval and baseline, and its note restores them", async () => {
  const f = sessionFixture({ memory: true });

  await bindPlan(f);
  await seedLiteRound(f, "plan-work.plan", "work.plan.md");

  const owed = {
    ...LITE_ROUTE,
    owedLite: { review: "plan-work.plan", round: 1 },
  };

  assert.deepEqual(await resumeCompact(f), owed);

  const hashes = currentHashes(f.root, binding(foldLedger(f.session)));

  for (const [kind, data] of [
    ["confirm", { spec: hashes.spec }],
    ["approval", hashes],
  ] as const) {
    await appendRecords(
      f.session,
      { kind, key: kind, by: "user", quote: kind, data },
      f.deps
    );
  }

  // An approved plan with an owed round still routes to the check, ahead of the baseline.
  assert.deepEqual(await resumeCompact(f), owed);

  await noteLite(f, "plan-work.plan", "work.plan.md");
  assert.deepEqual(await resumeCompact(f), {
    next: "continue",
    reason: "baseline-pending",
    action: "check run",
  });
});

test("a plan round the brief cannot render routes approval-pending and the status warnings name it", async () => {
  const f = sessionFixture({ memory: true });

  await bindPlan(f);
  await recordConfirmed(f);
  await seedLiteRound(f, "plan-work.plan", "work.plan.md", {
    spec: "removed.spec.md",
  });

  assert.deepEqual(await resumeCompact(f), {
    next: "inspect",
    reason: "approval-pending",
    action: "approval",
    evidence: "missing-approval",
  });

  const { value } = await expectCall(f, 0, ["status", "show"]);

  const report = narrow(
    value,
    withFields({ owedLite: optional(jsonObject), warnings: listOf(text) })
  );

  assert.equal(report.owedLite, undefined);
  assert.equal(
    report.warnings.filter((warning) =>
      /round 1 of plan-work\.plan.*Cannot read spec .*removed\.spec\.md/u.test(
        warning
      )
    ).length,
    1
  );
});

// SECTION: plan review resume

const PLAN_REVIEW = "plan-work.plan";
const PLAN_ROUND_FILE = `.state/reviews/${PLAN_REVIEW}/round-1/round.json`;

const seedPlanRound = (
  f: ReturnType<typeof sessionFixture>,
  number: number,
  {
    target = artifactHash("plan", PLAN),
    findings,
  }: { target?: string; findings?: JsonObject[] } = {}
) =>
  seedRound(f, number, {
    review: PLAN_REVIEW,
    artifact: "work.plan.md",
    target,
    specHash: artifactHash("spec", "mission"),
    findings,
  });

test("an unapproved plan resumes at the unruled finding of an earlier round", async () => {
  const f = sessionFixture({ memory: true });

  await bindPlan(f);
  seedPlanRound(f, 1, { findings: [mustFinding()] });
  seedPlanRound(f, 2, { findings: [] });

  assert.deepEqual(await resumeCompact(f), {
    next: "adjudicate",
    reason: "findings-pending",
    action: "adjudicate",
    evidence: `.state/reviews/${PLAN_REVIEW}/round-1/findings.json`,
  });
});

// SECTION: approval during plan review

const approvePlan = async (f: ReturnType<typeof sessionFixture>) => {
  await recordLevel(f, "medium");
  await recordConfirmed(f);
  await recordApproved(f);
};

const openCheckout = async (f: ReturnType<typeof sessionFixture>) => {
  const git = gitModel([".scratch"]);
  f.deps.run = git.run;
  const base = git.commit(f.root);
  git.worktree(integrationDir(f.session), base);
  await recordOpened(f, base);
};

const BASELINE_ROUTE = {
  next: "continue",
  reason: "baseline-pending",
  action: "check run",
};

for (const checkout of [false, true]) {
  test(`an approved plan ${checkout ? "with" : "without"} a checkout routes to its open review round, then to the baseline`, async () => {
    const f = sessionFixture({ memory: true });

    await bindPlan(f);
    seedPlanRound(f, 1);
    await approvePlan(f);

    if (checkout) {
      await openCheckout(f);
    }

    assert.partialDeepStrictEqual(await resumeCompact(f), {
      reason: "round-pending",
      round: PLAN_ROUND_FILE,
    });

    seedPlanRound(f, 1, { findings: [] });
    assert.deepEqual(await resumeCompact(f), BASELINE_ROUTE);
  });
}

test("an intent edit of an approved plan returns the review step and, once that settles, approval-pending", async () => {
  const f = sessionFixture({ memory: true });

  await bindPlan(f);
  seedPlanRound(f, 1, { findings: [] });
  await approvePlan(f);

  const edited = `${PLAN}\nA new intent.\n`;
  f.artifact("work.plan.md", edited);

  assert.deepEqual(await resumeCompact(f), {
    next: "review",
    reason: "target-moved",
    action: "review run",
    round: PLAN_ROUND_FILE,
  });

  seedPlanRound(f, 2, {
    target: artifactHash("plan", edited),
    findings: [],
  });
  assert.deepEqual(await resumeCompact(f), {
    next: "inspect",
    reason: "approval-pending",
    action: "approval",
    evidence: "unrecorded-change: plan",
  });
});

test("a ceiling resolved with close: ends the plan review once its fixes are applied and checked", async () => {
  const f = sessionFixture({ memory: true });

  await bindPlan(f);
  seedPlanRound(f, 1, { findings: [mustFinding()] });
  await appendRecords(
    f.session,
    {
      kind: "ruling",
      key: "ruling:accepted",
      by: "orchestrator",
      data: {
        subject: `review:${PLAN_REVIEW}:R1-F001`,
        ruling: "accepted",
        rationale: "Reason",
        fix: "proposed",
      },
    },
    f.deps
  );

  for (const [key, by, state, summary] of [
    ["ceiling:open", "tool", "open", "the round ceiling is reached"],
    ["ceiling:close", "user", "resolved", "close: apply and close"],
  ] as const) {
    await appendRecords(
      f.session,
      {
        kind: "escalation",
        key,
        by,
        ...(by === "user" && { quote: "close it" }),
        data: { id: `ceiling:${PLAN_REVIEW}:3`, state, summary },
      },
      f.deps
    );
  }

  f.artifact("work.plan.md", `${PLAN}\nThe applied fix.\n`);
  await approvePlan(f);
  await noteLite(f, PLAN_REVIEW, "work.plan.md");

  assert.deepEqual(await resumeCompact(f), BASELINE_ROUTE);
});

test("status show reports the owed lite round", async () => {
  const f = sessionFixture({ memory: true });

  await bindPlan(f);
  await seedLiteRound(f, "plan-work.plan", "work.plan.md");

  const run = async () => {
    const { value } = await expectCall(f, 0, ["status", "show"]);

    return narrow(
      value,
      withFields({
        owedLite: optional(jsonObject),
        warnings: optional(listOf(text)),
      })
    );
  };

  const report = await run();
  assert.deepEqual(report.owedLite, {
    kind: "plan",
    review: "plan-work.plan",
    round: 1,
  });
  assert.equal(report.warnings, undefined);

  await noteLite(f, "plan-work.plan", "work.plan.md");

  const noted = await run();
  assert.equal(noted.owedLite, undefined);
});

test("status show warns spec-status-pending only while the confirmed spec lacks its stamped quote", async () => {
  const f = sessionFixture({ memory: true });

  const quote = "I confirm the spec";
  const draft = "# Spec\n\n> **Status:** draft\n\n## Requirements\n";
  const file = f.artifact("work.spec.md", draft);
  f.artifact("work.plan.md", PLAN);

  await recordBound(f, { spec: "work.spec.md", plan: "work.plan.md" });

  const warnings = async () => {
    const { value } = await expectCall(f, 0, ["status", "show"]);

    return narrow(value, withFields({ warnings: optional(listOf(text)) }))
      .warnings;
  };

  // No confirm record: nothing to reconcile.
  assert.equal(await warnings(), undefined);

  await appendRecords(
    f.session,
    {
      kind: "confirm",
      key: "confirm",
      by: "user",
      quote,
      data: { spec: artifactHash("spec", draft) },
    },
    f.deps
  );

  assert.deepEqual(await warnings(), [
    `spec-status-pending: work.spec.md Status line lacks the confirmed quote; rerun lint run work.spec.md --confirm "${quote}"`,
  ]);

  fs.writeFileSync(
    file,
    draft.replace("draft", `approved by user — "${quote}" (2026-12-15)`)
  );
  assert.equal(await warnings(), undefined);

  // A spec with no Status line lacks the quote too, and its hash equals the confirmed one (the Status line is outside the hash).
  fs.writeFileSync(file, draft.replace("> **Status:** draft\n", ""));
  assert.deepEqual(await warnings(), [
    `spec-status-pending: work.spec.md Status line lacks the confirmed quote; rerun lint run work.spec.md --confirm "${quote}"`,
  ]);

  // A spec edited past the confirmed hash is the approval chain's concern, not a lost stamp.
  fs.writeFileSync(file, `${draft}- More.\n`);
  assert.equal(await warnings(), undefined);
});

const REVIEW_ROUTE = {
  next: "review",
  reason: "review-required",
  action: "review run",
};

test("an accepted MUST plan batch that round 2 re-reviews routes review-required ahead of approval and reports no owed lite round", async () => {
  const f = sessionFixture({ memory: true });

  await bindPlan(f);
  await seedLiteRound(f, "plan-work.plan", "work.plan.md", {
    severity: "MUST",
  });
  assert.deepEqual(await resumeRoute(f), {
    ...REVIEW_ROUTE,
    guide: "references/verbs/implement.md",
  });

  // The round never owed a lite review, so the status report names none.

  const { value } = await expectCall(f, 0, ["status", "show"]);
  assert.equal(
    narrow(value, withFields({ owedLite: optional(jsonObject) })).owedLite,
    undefined
  );
});

test("an accepted design batch routes to its lite round or, with a MUST, to a full review after spec confirmation and ahead of design approval", async () => {
  const rows: readonly IncrementRow[] = [["I01", "none", "all", "none"]];

  for (const [severity, route] of [
    [
      "SHOULD",
      {
        ...LITE_ROUTE,
        owedLite: { review: "design-work.design", round: 1 },
      },
    ],
    ["MUST", REVIEW_ROUTE],
  ] as const) {
    for (const [gates, expected] of [
      [
        { confirm: false, approve: false },
        gate("spec-confirm-pending", "confirm"),
      ],
      [{ approve: false }, route],
      [{}, route],
    ] as const) {
      const d = await designFixture(rows, gates);

      await seedLiteRound(d.f, "design-work.design", "work.design.md", {
        severity,
      });

      assert.deepEqual(
        await resumeRoute(d.f),
        { ...expected, guide: "references/verbs/design.md" },
        `${severity} ${JSON.stringify(gates)}`
      );
    }
  }
});

test("the user's close hands an accepted design MUST to its lite round", async () => {
  const d = await designFixture([["I01", "none", "all", "none"]], {
    approve: false,
  });

  await seedLiteRound(d.f, "design-work.design", "work.design.md", {
    severity: "MUST",
  });
  await appendRecords(
    d.f.session,
    {
      kind: "escalation",
      key: "ceiling:close",
      by: "user",
      quote: "skip it",
      data: {
        id: "ceiling:design-work.design:4",
        state: "resolved",
        summary: "close: go on",
      },
    },
    d.f.deps
  );
  assert.partialDeepStrictEqual(await designResume(d), {
    reason: "fix-review-lite-pending",
  });

  await noteLite(d.f, "design-work.design", "work.design.md");
  assert.deepEqual(
    await designResume(d),
    gate("design-approval-pending", "approval")
  );
});

test("a recorded design lite round gives way to the design approval", async () => {
  const d = await designFixture([["I01", "none", "all", "none"]], {
    approve: false,
  });

  await seedLiteRound(d.f, "design-work.design", "work.design.md");
  await noteLite(d.f, "design-work.design", "work.design.md");
  assert.deepEqual(
    await designResume(d),
    gate("design-approval-pending", "approval")
  );
});
