import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";

import type { JsonObject } from "../../../skills/dispatch/scripts/lib/json.ts";
import { canonicalRepositoryRoot } from "../../../skills/dispatch/scripts/lib/session.ts";
import { storedTable } from "../../../skills/dispatch/scripts/toolkit/claim-table.ts";
import { appendRecords } from "../../../skills/dispatch/scripts/toolkit/ledger-append.ts";
import { foldLedger } from "../../../skills/dispatch/scripts/toolkit/ledger.ts";
import { rowsOf } from "../../../skills/dispatch/scripts/toolkit/records.ts";
import {
  cycleFiles,
  reportRel,
} from "../../../skills/dispatch/scripts/toolkit/verification-layout.ts";
import { appendOne } from "../../helpers/append-one.ts";
import { cleanSpec, withCriteria } from "../../helpers/artifacts.ts";
import {
  defined,
  listOf,
  nullable,
  numeric,
  optional,
  text,
  withFields,
  narrow,
} from "../../helpers/guards.ts";
import {
  recordOpened,
  checkEvidence,
  noOpVerification,
} from "../../helpers/ledger-setup.ts";
import { planSource } from "../../helpers/review-fixture.ts";
import { callTool, expectCall } from "../../helpers/session-call.ts";
import { sessionFixture } from "../../helpers/session-world.ts";
import { copySkill } from "../../helpers/skill-copy.ts";
import { recordInput } from "./helpers/ledger-row.ts";

type Fixture = ReturnType<typeof sessionFixture>;

const HEAD = "a".repeat(40);
const TREE = "b".repeat(40);

const SPEC = cleanSpec(2);

const slash = (value: string) => value.replaceAll("\\", "/");

const put = (f: Fixture, relative: string, body: string) => {
  const file = path.join(f.session, relative);

  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, body);

  return file;
};

/** The Git stub's answers: `workTree` is the tree of HEAD plus the working files, `diff` the files of a fix commit. */
interface GitWorld {
  /** A checkout HEAD, or `"fail"` to make the read fail. */
  head?: string;
  headTree?: string;
  workTree?: string;
  diff?: string[] | "fail";
}

const gitStubbed = new WeakSet<Fixture>();

const ok = (stdout: string) => ({ exit: 0, stdout, stderr: "" });

/** A later call replaces the world. */
const stubGit = (f: Fixture, world: GitWorld = {}) => {
  const calls: string[][] = [];
  gitStubbed.add(f);

  f.deps.run = async (argv) => {
    await Promise.resolve();
    calls.push(argv);

    const fail = { exit: 128, stdout: "", stderr: "fatal: bad object" };

    if (argv.includes("diff-tree")) {
      const { diff = [] } = world;

      return diff === "fail"
        ? fail
        : ok(diff.map((file) => `${file}\0`).join(""));
    }

    if (argv.includes("HEAD^{tree}")) {
      return ok(world.headTree ?? TREE);
    }

    if (argv.includes("write-tree")) {
      return ok(world.workTree ?? TREE);
    }

    if (argv.includes("read-tree") || argv.includes("add")) {
      return ok("");
    }

    if (argv.includes("rev-parse")) {
      return world.head === "fail" ? fail : ok(world.head ?? HEAD);
    }

    return fail;
  };

  return calls;
};

const briefReply = withFields({
  briefPath: text,
  bytes: numeric,
  evidenceDir: text,
  model: nullable(listOf(text)),
  effort: nullable(text),
  launchAs: nullable(text),
  warnings: optional(listOf(text)),
});

type VerifierValues = Record<string, string | boolean | undefined>;

/** A test that installed no Git stub gets one that answers a clean checkout. */
const render = async (f: Fixture, given: VerifierValues) => {
  if (!gitStubbed.has(f)) {
    stubGit(f);
  }

  const valuesFile = path.join(f.session, "values.json");

  fs.writeFileSync(valuesFile, JSON.stringify(given));

  const {
    exit,
    output: out,
    value,
  } = await callTool(f, ["brief", "verifier", valuesFile, "--host", "codex"]);

  const reply = exit === 0 ? narrow(value, briefReply) : undefined;

  return {
    exit,
    out,
    value,
    reply,
    warned: (reply?.warnings ?? []).join("\n"),
    brief: reply ? fs.readFileSync(reply.briefPath, "utf-8") : "",
  };
};

const values = (f: Fixture, extra: VerifierValues = {}) =>
  ({
    checkoutPath: "checkout",
    base: "base",
    specPath: f.artifact("work.spec.md", SPEC),
    cycle: "1",
    constraints: "Verify the change.",
    ...extra,
  }) satisfies VerifierValues;

const cycleDir = (f: Fixture, cycle = "1", ...parts: string[]) =>
  slash(path.join(f.session, "verification", cycle, ...parts));

const part = (value: unknown) =>
  typeof value === "string" || typeof value === "number" ? String(value) : "";

const add = async (f: Fixture, kind: string, by: string, data: JsonObject) => {
  await appendRecords(
    f.session,
    recordInput({
      kind,
      by,
      key: `${kind}:${part(data["phase"])}:${part(data["cycle"])}`,
      data,
    }),
    f.deps
  );
};

const bindPlan = async (f: Fixture, plan: string) => {
  f.artifact("work.spec.md", SPEC);
  f.artifact("work.plan.md", plan);
  await add(f, "bind", "orchestrator", {
    spec: "work.spec.md",
    plan: "work.plan.md",
  });
};

/** Each entry is `[title, Satisfies]`, SC1 first. */
const criteriaPlan = (criteria: readonly (readonly [string, string])[]) => {
  const labels = criteria.map((_, index) => `SC${index + 1}`);

  return withCriteria(
    planSource().replace("| none | SC1 |", `| none | ${labels.join(", ")} |`),
    criteria.map(([title, satisfies], index) => ({
      id: `SC${index + 1}`,
      title,
      satisfies,
      evidence: "check",
    }))
  );
};

const PLAN = criteriaPlan([
  ["First works", "REQ-1"],
  ["Second works", "REQ-2"],
]);

/** The one plan command of `PLAN`. */
const TEST_COMMAND = "node --test tests/work.test.ts";

const recordEvidence = async (
  f: Fixture,
  command: string,
  evidencePath: string,
  over: JsonObject = {}
) => {
  await appendRecords(
    f.session,
    {
      kind: "evidence",
      by: "tool",
      key: `evidence:${command}:${evidencePath}`,
      data: checkEvidence(command, TREE, { path: evidencePath, ...over }),
    },
    f.deps
  );
};

/** A cycle 2 that a verifier already answered, with its re-check open. */
const reopenedCycle = async (f: Fixture) => {
  put(f, "verification/2/report.txt", "# Report");
  put(f, "verification/2/claims.json", "{}");

  await add(f, "integrate", "orchestrator", {
    phase: "verification",
    cycle: 2,
    outcome: "partial",
    head: HEAD,
    reason: "seed",
    open: ["2:V1"],
    report: "verification/2/report.txt",
    claims: ["verification/2/claims.json"],
  });

  await add(f, "integrate", "orchestrator", {
    phase: "verification-recheck",
    cycle: 2,
    head: HEAD,
    reason: "late fix",
  });
};

test("a repeat render before the lead replies repeats the brief, and neither scaffolds a claims or report file", async () => {
  const f = sessionFixture({ memory: true });

  const first = await render(f, values(f));
  const repeat = await render(f, values(f));

  assert.equal(first.exit, 0, first.out.summary);
  assert.ok(first.brief.includes(`${cycleDir(f)}/claims.json`), first.brief);
  assert.equal(repeat.brief, first.brief);
  assert.deepEqual(fs.readdirSync(cycleDir(f)), []);
});

test("a cycle folder that links out of the session refuses the brief and writes nothing there", async () => {
  const f = sessionFixture();
  const outside = path.join(f.root, "outside");

  fs.mkdirSync(outside);
  fs.mkdirSync(path.join(f.session, "verification"));
  fs.symlinkSync(
    outside,
    path.join(f.session, "verification", "1"),
    "junction"
  );

  const { exit, out } = await render(f, values(f));

  assert.equal(exit, 1);
  assert.match(out.summary, /verification\/1 resolves outside the session/u);
  assert.deepEqual(fs.readdirSync(outside), []);
});

// SECTION: utility launch, run level and context limit

const CONFIG = {
  reasoning: { codex: { targets: [{ low: { model: "reader" } }] } },
  coding: { codex: { max: { model: "codex-max" } } },
};

test("the verifier lead launches on the utility entry, not the coding entry of the run level, and reads under its context limit", async () => {
  const f = sessionFixture({ memory: true });

  f.deps.skillRoot = copySkill(path.join(f.root, "configured-skill"), {
    ...CONFIG,
    utility: { codex: { model: "codex-exp", "context-limit": 300_000 } },
  });

  await appendRecords(
    f.session,
    recordInput({
      kind: "level",
      by: "user",
      key: "level:max",
      quote: "Run it at max.",
      data: { level: "max" },
    }),
    f.deps
  );

  const { exit, out, brief, reply } = await render(f, values(f));

  assert.equal(exit, 0, out.summary);
  assert.equal(reply?.launchAs, "launch: model codex-exp, no effort set");
  assert.ok(brief.includes("Run level: `max`."), brief);
  assert.match(
    brief,
    /two or more independent groups that need live runs, or work that takes you past 300 KB read; else work alone/u
  );
});

test("a brief with no utility entry leaves the context-limit clause out whole", async () => {
  const f = sessionFixture({ memory: true });

  f.deps.skillRoot = copySkill(path.join(f.root, "configured-skill"), CONFIG);

  const { exit, brief } = await render(f, values(f));

  assert.equal(exit, 0);
  assert.match(
    brief,
    /two or more independent groups that need live runs; else work alone/u
  );
  assert.doesNotMatch(brief, /takes you past/u);
});

// SECTION: Named rows

/** The claims that a lead left before any record: one weak row per case and one proved row. */
const leadClaims = async (f: Fixture) => {
  f.deps.skillRoot = copySkill(path.join(f.root, "configured-skill"), {
    ...CONFIG,
    utility: { codex: { model: "codex-exp", "context-limit": 300_000 } },
  });
  await bindPlan(f, `${PLAN}\n## Runtime Scenarios\n\n- Old saved data.\n`);
  await appendRecords(
    f.session,
    recordInput({
      kind: "level",
      by: "user",
      key: "level:max",
      quote: "Run it at max.",
      data: { level: "max" },
    }),
    f.deps
  );
  put(f, "verification/1/report.txt", "# Report");
  put(
    f,
    "verification/1/claims.json",
    JSON.stringify({
      rows: [
        {
          id: "A1.1",
          req: "REQ-1",
          claim: "first works",
          grade: "inspected",
          source: ["src/work.ts:1"],
        },
        {
          id: "A1.2",
          req: "REQ-2",
          claim: "second works",
          grade: "tested",
          evidence: ["verification/1/report.txt"],
        },
        {
          id: "A1.3",
          req: "Runtime scenario",
          claim: "old data loads",
          grade: "not proved",
          reason: "no sample",
        },
      ],
    })
  );
};

test("a rows brief proves only the named rows on the coding model and its claims join the cycle", async () => {
  const f = sessionFixture({ memory: true });

  await leadClaims(f);

  const { exit, out, brief, reply, value } = await render(
    f,
    values(f, { specPath: "work.spec.md", rows: "A1.3, A1.1,A1.3" })
  );

  assert.equal(exit, 0, out.summary);
  assert.equal(reply?.launchAs, "launch: model codex-max, no effort set");
  assert.ok(
    brief.includes(
      "- A1.3 Runtime scenario not proved: old data loads (no sample)\n- A1.1 REQ-1 inspected: first works\n"
    ),
    brief
  );
  assert.doesNotMatch(brief, /second works/u);
  assert.match(brief, /- Old saved data\./u);
  assert.doesNotMatch(
    brief,
    /## (?:Proof list|Verifiers|Host verifications)|Launch parallel|No check has a recorded pass/u
  );
  assert.ok(brief.includes(`${cycleDir(f)}/claims-2.json`), brief);
  assert.ok(brief.includes("`A1.<k>`, issues"), brief);
  assert.ok(brief.includes("from 201"), brief);

  put(f, "verification/1/report-2.txt", "# Report");
  put(
    f,
    "verification/1/claims-2.json",
    JSON.stringify({
      rows: [
        {
          id: "A1.1",
          req: "REQ-1",
          claim: "first works",
          grade: "tested",
          evidence: ["verification/1/report-2.txt"],
        },
      ],
    })
  );

  const { record } = narrow(
    value,
    withFields({
      record: withFields({
        kind: text,
        by: text,
        data: withFields({ claims: listOf(text) }),
      }),
    })
  );

  await appendOne(
    f.session,
    {
      ...record,
      data: { ...record.data, head: HEAD, reason: "weak rows", open: [] },
    },
    f.deps
  );

  const stored = defined(
    rowsOf(foldLedger(f.session), "integrate", "verification").at(-1)
  );

  assert.deepEqual(
    storedTable(stored.data).rows.map(({ id, grade }) => `${id} ${grade}`),
    ["A1.1 tested", "A1.2 tested", "A1.3 not proved"]
  );
});

test("a rows value with an empty entry or an ID that no carried row holds refuses and writes nothing", async () => {
  const f = sessionFixture({ memory: true });

  await leadClaims(f);

  const before = foldLedger(f.session).records.length;

  for (const [rows, named] of [
    ["A1.1,A9.9", /A9\.9/u],
    ["A1.1,", /empty entry/u],
  ] as const) {
    const { exit, out } = await render(
      f,
      values(f, { specPath: "work.spec.md", rows })
    );

    assert.equal(exit, 1, rows);
    assert.match(out.summary, named);
  }

  assert.equal(foldLedger(f.session).records.length, before);
  assert.ok(!fs.existsSync(path.join(f.session, ".state", "briefs")));
});

test("a re-check of cycle 2 names the next report and claims files and numbers rows from the run", async () => {
  const f = sessionFixture({ memory: true });

  await reopenedCycle(f);

  const first = await render(f, values(f, { cycle: "2" }));

  assert.equal(first.exit, 0, first.out.summary);
  assert.doesNotMatch(first.warned, /not the next cycle/u);
  assert.ok(first.brief.includes(`${cycleDir(f, "2")}/report-2.txt`));
  assert.ok(first.brief.includes(`${cycleDir(f, "2")}/claims-2.json`));
  assert.equal(first.brief.includes(`${cycleDir(f, "2")}/report.txt`), false);
  assert.ok(first.brief.includes('"id":"A2.201"'), first.brief);
  assert.ok(first.brief.includes("`2:V<k>`"), first.brief);

  const closed = await render(f, values(f, { cycle: "1" }));

  assert.match(closed.warned, /cycle 1 is not the next cycle 3/u);

  put(f, "verification/2/report-2.txt", "# Continuation");
  put(f, "verification/2/claims-2.json", "{}");

  const second = await render(f, values(f, { cycle: "2" }));

  assert.ok(second.brief.includes(`${cycleDir(f, "2")}/claims-3.json`));
  assert.ok(second.brief.includes('"id":"A2.301"'), second.brief);
});

test("cycle files list in numeric run order and skip other names", () => {
  const f = sessionFixture({ memory: true });

  for (const name of [
    "claims-10.json",
    "claims-2.json",
    "claims.json",
    "claims-1.json",
    "claims-02.json",
    "claimsx.json",
    "report-3.txt",
    "report.txt",
  ]) {
    put(f, `verification/1/${name}`, "");
  }

  const dir = path.join(f.session, "verification", "1");

  assert.deepEqual(cycleFiles(dir, "claims"), [
    "claims.json",
    "claims-2.json",
    "claims-10.json",
  ]);
  assert.deepEqual(cycleFiles(dir, "report"), ["report.txt", "report-3.txt"]);
  assert.deepEqual(cycleFiles(path.join(dir, "none"), "claims"), []);
});

test("a claims file finds the report of its own run beside it, and any other name the report of the first run", () => {
  const cases: [string, string][] = [
    ["verification/2/claims.json", "verification/2/report.txt"],
    ["verification/2/claims-2.json", "verification/2/report-2.txt"],
    ["verification/2/claims-12.json", "verification/2/report-12.txt"],
    ["verification/2/claims-1.json", "verification/2/report.txt"],
    ["claims-3.json", "report-3.txt"],
  ];

  for (const [claims, report] of cases) {
    assert.equal(reportRel(claims), report, claims);
  }
});

// SECTION: Revision and credited checks

test("a checkout whose HEAD Git cannot read renders no revision and warns", async () => {
  const f = sessionFixture({ memory: true });

  stubGit(f, { head: "fail" });

  const { exit, brief, out, warned } = await render(f, values(f));

  assert.equal(exit, 0, out.summary);
  assert.doesNotMatch(brief, /Tested revision/u);
  assert.match(brief, /Git could not read the revision/u);
  assert.match(warned, /HEAD of checkout cannot be read; revision not named/u);
});

/** Undefined when the brief holds the baseline paragraph. */
const creditedOf = (brief: string) =>
  /recorded pass on this exact tree[^:]*: (?<list>[^\n]+)\./u.exec(brief)
    ?.groups?.["list"];

test("a recorded pass on the exact clean tree is credited with its log path, newest per command, and a command the plan does not list earns no credit", async () => {
  const f = sessionFixture({ memory: true });

  await bindPlan(f, PLAN);
  await recordEvidence(f, TEST_COMMAND, ".state/evidence/one-old.log");
  await recordEvidence(f, TEST_COMMAND, ".state/evidence/one-new.log");
  await recordEvidence(f, "node unlisted.js", ".state/evidence/two.log");

  const { exit, brief } = await render(f, values(f));

  assert.equal(exit, 0);
  assert.equal(
    creditedOf(brief),
    `${TEST_COMMAND} .state/evidence/one-new.log`
  );
  assert.doesNotMatch(brief, /one-old|No check has a recorded pass/u);
});

test("no credit for a failed run, another command, a dirty run, a moving tree or another tree, and the warning names why", async () => {
  const cases: [string, JsonObject, GitWorld, string][] = [
    ["failed run", { exit: 1 }, {}, "missing"],
    ["other command", { command: "node other.js" }, {}, "missing"],
    ["dirty run", { clean: false }, {}, "missing"],
    ["moving tree", { after: "d".repeat(40) }, {}, "missing"],
    ["evidence of another tree", { tree: "d".repeat(40) }, {}, "stale"],
    [
      "checkout with uncommitted changes",
      {},
      { workTree: "e".repeat(40) },
      "dirty",
    ],
  ];

  for (const [name, over, world, why] of cases) {
    const f = sessionFixture({ memory: true });

    await bindPlan(f, PLAN);
    await recordEvidence(f, TEST_COMMAND, ".state/evidence/one.log", over);
    stubGit(f, world);

    const { exit, brief, reply } = await render(f, values(f));

    assert.equal(exit, 0, name);
    assert.equal(creditedOf(brief), undefined, name);
    assert.ok(
      (reply?.warnings ?? []).some((warning) => warning.includes(`(${why})`)),
      name
    );
  }
});

test("a partly credited plan gives no credit warning", async () => {
  const f = sessionFixture({ memory: true });

  await bindPlan(f, PLAN);
  await recordEvidence(f, TEST_COMMAND, ".state/evidence/one.log");

  const run = await render(f, values(f));

  assert.equal(run.exit, 0, run.out.summary);
  assert.doesNotMatch(run.warned, /credit/u);
});

test("a plan without commands gives no credit warning", async () => {
  const f = sessionFixture({ memory: true });

  await bindPlan(
    f,
    PLAN.replace(
      "- `node --test tests/work.test.ts`\n- `npm run lint`",
      "- None: manual review only."
    ).replaceAll("· check)", "· inspect)")
  );

  const run = await render(f, values(f));

  assert.equal(run.exit, 0, run.out.summary);
  assert.doesNotMatch(run.warned, /credit/u);
});

test("a bound plan that cannot be read credits nothing and warns without refusing", async () => {
  const unreadable = sessionFixture({ memory: true });

  await bindPlan(unreadable, "# Plan");

  const { exit, brief, out, warned } = await render(
    unreadable,
    values(unreadable)
  );

  assert.equal(exit, 0, out.summary);
  assert.equal(creditedOf(brief), undefined);
  assert.match(warned, /checks not credited: /u);
});

test("a failing tree read credits nothing and warns without refusing", async () => {
  const failing = sessionFixture({ memory: true });

  await bindPlan(failing, PLAN);
  await recordEvidence(failing, TEST_COMMAND, ".state/evidence/one.log");

  failing.deps.run = async (argv) => {
    await Promise.resolve();

    return argv.includes("read-tree")
      ? { exit: 128, stdout: "", stderr: "fatal: no index" }
      : { exit: 0, stdout: HEAD, stderr: "" };
  };

  gitStubbed.add(failing);

  const { exit, brief, out, warned } = await render(failing, values(failing));

  assert.equal(exit, 0, out.summary);
  assert.equal(creditedOf(brief), undefined);
  assert.match(warned, /checks not credited: /u);
});

// SECTION: Bound plan path

test("the brief names a bound plan's absolute path, also one that cannot be parsed, and only the spec without a plan", async () => {
  for (const plan of [PLAN, "# Plan"]) {
    const f = sessionFixture({ memory: true });

    await bindPlan(f, plan);

    const { exit, brief, out } = await render(f, values(f));

    assert.equal(exit, 0, out.summary);
    const file = path.join(canonicalRepositoryRoot(f.root), "work.plan.md");

    assert.ok(brief.includes(`or plan (\`${slash(file)}\`)`));
  }

  const unbound = sessionFixture({ memory: true });
  const { exit, brief, out } = await render(unbound, values(unbound));

  assert.equal(exit, 0, out.summary);
  assert.match(brief, /check how the spec defines it/u);
});

// SECTION: Runtime scenarios

const SCENARIOS = [
  "- Open a plan saved before the change, then a",
  "  share link made from it.",
  "  - Repeat offline.",
].join("\n");

const FENCED_SCENARIO = ["```sh", "node app.js --state old.json", "```"].join(
  "\n"
);

const scenarioPlan = (body: string) =>
  PLAN.replace(
    "## Agent Details",
    `## Runtime Scenarios\n\n${body}\n\n## Agent Details`
  );

test("the brief holds the bound plan's runtime scenarios as written, on a first brief and on a continuation", async () => {
  for (const scenarios of [SCENARIOS, FENCED_SCENARIO]) {
    const f = sessionFixture({ memory: true });

    await bindPlan(f, scenarioPlan(scenarios));

    const first = await render(f, values(f));

    put(f, "verification/1/report.txt", "# Report");

    const next = await render(f, values(f));

    for (const { brief } of [first, next]) {
      assert.ok(brief.includes(`\n\n${scenarios}\n`), brief);
    }

    assert.doesNotMatch(first.brief, /still answers its scenario/u);
    assert.match(next.brief, /still answers its scenario/u);
  }
});

test("a bound plan without visible scenarios adds nothing about them", async () => {
  for (const plan of [PLAN, scenarioPlan("<!-- none -->")]) {
    const f = sessionFixture({ memory: true });

    await bindPlan(f, plan);

    const { brief, warned } = await render(f, values(f));

    assert.doesNotMatch(brief, /scenario/iu);
    assert.doesNotMatch(warned, /scenario/iu);
  }
});

test("a bound plan that is missing or cannot be parsed warns that its runtime scenarios are missing", async () => {
  for (const missing of [true, false]) {
    const f = sessionFixture({ memory: true });

    await bindPlan(f, scenarioPlan(SCENARIOS));

    const plan = f.artifact("work.plan.md", "# Plan");

    if (missing) {
      fs.rmSync(plan);
    }

    const { exit, brief, warned } = await render(f, values(f));

    assert.equal(exit, 0);
    assert.doesNotMatch(brief, /## Runtime scenarios/u);
    assert.match(warned, /runtime scenarios missing: /u);
  }
});

// SECTION: Carried and retired claims

/** Records cycle 1 with a failed first row that holds `first` and a second row that a correction retires. */
const recordFirstCycle = async (
  f: Fixture,
  first: string,
  limits: string[] = []
) => {
  await bindPlan(f, PLAN);
  put(f, "verification/1/report.txt", "# Report");
  put(
    f,
    "verification/1/claims.json",
    JSON.stringify({
      rows: [
        {
          id: "A1.1",
          req: "REQ-1",
          claim: first,
          grade: "failed",
          issue: "1:V1",
        },
        {
          id: "A1.2",
          req: "REQ-2",
          claim: "second works",
          grade: "inspected",
          source: ["src/work.ts:1"],
        },
      ],
      limits,
    })
  );
  put(
    f,
    "verification/1/corrections.json",
    JSON.stringify({ rows: [], limits: [], retire: ["A1.2"] })
  );
  await add(f, "integrate", "orchestrator", {
    phase: "verification",
    cycle: 1,
    head: HEAD,
    reason: "first pass",
    open: ["1:V1"],
    report: "verification/1/report.txt",
    claims: ["verification/1/claims.json"],
    corrections: "verification/1/corrections.json",
    spec: "work.spec.md",
    target: "other",
  });
};

test("carried rows keep their IDs, claims and grades in the brief, and retired claims stay closed", async () => {
  const f = sessionFixture({ memory: true });

  await recordFirstCycle(f, "carried first");

  const { exit, brief, out } = await render(
    f,
    values(f, { cycle: "2", specPath: "work.spec.md" })
  );

  assert.equal(exit, 0, out.summary);
  assert.match(brief, /Carried rows/u);
  assert.ok(brief.includes("- A1.1 REQ-1 failed: carried first"), brief);
  assert.match(brief, /Retired claims `A1\.2` stay closed/u);
  assert.equal(brief.includes("- A1.2 "), false);
});

test("a brief lists the recorded limits, also when no row is carried", async () => {
  const f = sessionFixture({ memory: true });

  await recordFirstCycle(f, "carried first", ["no browser"]);
  put(
    f,
    "verification/1/corrections.json",
    JSON.stringify({ retire: ["A1.1", "A1.2"] })
  );
  await add(f, "integrate", "orchestrator", {
    phase: "verification",
    cycle: 2,
    head: HEAD,
    reason: "retired",
    open: [],
    report: "verification/1/report.txt",
    corrections: "verification/1/corrections.json",
    spec: "work.spec.md",
    target: "other",
  });

  const { exit, brief, out } = await render(
    f,
    values(f, { cycle: "3", specPath: "work.spec.md" })
  );

  assert.equal(exit, 0, out.summary);
  assert.match(brief, /Limits so far:\n- no browser\n/u);
  assert.doesNotMatch(brief, /Carried rows/u);
});

test("a carried claim with link syntax renders as recorded, never a refusal", async () => {
  const f = sessionFixture({ memory: true });

  await recordFirstCycle(f, "see [plan](docs/plan.md)");

  const { exit, brief, out } = await render(
    f,
    values(f, { cycle: "2", specPath: "work.spec.md" })
  );

  assert.equal(exit, 0, out.summary);
  assert.ok(brief.includes("- A1.1 REQ-1 failed: see [plan](docs/plan.md)"));
});

const thirdRow = (claim: string, extra: object[] = []) =>
  JSON.stringify({
    rows: [
      {
        id: "A1.3",
        req: "REQ-2",
        claim,
        grade: "inspected",
        source: ["src/work.ts:1"],
      },
      ...extra,
    ],
  });

test("claims files of the cycle that no record names are carried in run order beside the recorded rows, and a broken file warns and is left out", async () => {
  const f = sessionFixture({ memory: true });

  await recordFirstCycle(f, "carried first");

  // The recorded file changed on disk after its record; the record holds its rows.
  put(f, "verification/1/claims.json", thirdRow("changed on disk"));
  put(f, "verification/1/claims-2.json", thirdRow("early run"));

  put(
    f,
    "verification/1/claims-3.json",
    thirdRow("late run", [
      {
        id: "A1.4",
        req: "REQ-2",
        claim: "needs a file",
        grade: "inspected",
        source: ["src/work.ts:2"],
        evidence: ["verification/1/absent.txt"],
      },
    ])
  );
  put(f, "verification/1/claims-4.json", "{ not json");

  const { exit, brief, warned } = await render(
    f,
    values(f, { cycle: "1", specPath: "work.spec.md" })
  );

  assert.equal(exit, 0);
  assert.ok(brief.includes("- A1.1 REQ-1 failed: carried first"), brief);
  assert.ok(brief.includes("- A1.3 REQ-2 inspected: late run"), brief);
  assert.doesNotMatch(brief, /changed on disk|early run|needs a file/u);

  assert.match(warned, /verification\/1\/claims-4\.json not carried: /u);
  assert.match(
    warned,
    /row 1 id A1\.4 field evidence: verification\/1\/absent\.txt/u
  );
  assert.doesNotMatch(warned, /the append refuses/u);

  // The files hold runs 1 to 4, so the new lead takes run 5.
  assert.ok(brief.includes(cycleDir(f, "1", "claims-5.json")), brief);
});

test("brief verifier record.data.claims still names a partly faulty file whose valid rows were carried", async () => {
  const f = sessionFixture({ memory: true });

  await recordFirstCycle(f, "carried first");
  put(
    f,
    "verification/1/claims-2.json",
    thirdRow("good carried row", [
      {
        id: "A1.4",
        req: "REQ-2",
        claim: "needs a file",
        grade: "inspected",
        source: ["src/work.ts:2"],
        evidence: ["verification/1/absent.txt"],
      },
    ])
  );

  const { exit, brief, value } = await render(
    f,
    values(f, { cycle: "1", specPath: "work.spec.md" })
  );

  const { record } = narrow(
    value,
    withFields({
      record: withFields({
        data: withFields({ claims: listOf(text) }),
      }),
    })
  );

  assert.equal(exit, 0);
  assert.ok(brief.includes("- A1.3 REQ-2 inspected: good carried row"), brief);
  assert.deepEqual(record.data.claims, [
    "verification/1/claims-2.json",
    "verification/1/claims-3.json",
  ]);
});

test("an unrecorded claims file that reuses a carried row ID warns that the append refuses it, and the brief still renders", async () => {
  const f = sessionFixture({ memory: true });

  await recordFirstCycle(f, "carried first");
  put(
    f,
    "verification/1/claims-2.json",
    JSON.stringify({
      rows: [
        {
          id: "A1.1",
          req: "REQ-1",
          claim: "another claim",
          grade: "inspected",
          source: ["src/work.ts:1"],
        },
      ],
    })
  );

  const { exit, warned } = await render(
    f,
    values(f, { cycle: "1", specPath: "work.spec.md" })
  );

  assert.equal(exit, 0);
  assert.match(
    warned,
    /row A1\.1 replaces a carried row of REQ-1[^"]*the append refuses/u
  );
});

const LINT_COMMAND =
  /`node "(?<cli>[^"]+)" lint run "(?<claims>[^"]+)" --session "(?<session>[^"]+)"`/u;

const VALID_CLAIMS = JSON.stringify({
  rows: [
    {
      id: "A1",
      req: "REQ-1",
      claim: "REQ-1 holds as the bound spec states",
      grade: "inspected",
      source: ["src/file.ts:1"],
    },
  ],
  limits: [],
  concerns: [],
});

test("the lint command of the brief passes as written on a valid claims file, also when a path holds a space", async () => {
  const f = sessionFixture({ memory: true, prefix: "path with space-" });

  const { exit, brief } = await render(f, values(f));
  const { cli, claims, session } = LINT_COMMAND.exec(brief)?.groups ?? {};

  assert.equal(exit, 0);
  assert.equal(cli, slash(path.resolve("skills/dispatch/scripts/dispatch.ts")));

  assert.equal(claims, `${slash(f.session)}/verification/1/claims.json`);
  assert.equal(session, slash(f.session));

  put(f, "verification/1/claims.json", VALID_CLAIMS);
  put(f, "verification/1/report.txt", "# Report");

  await expectCall(f, 0, [
    "lint",
    "run",
    defined(claims),
    "--session",
    defined(session),
  ]);
});

// SECTION: Re-check test files

const FIX = "f".repeat(40);

const RECHECK_PLAN = planSource().replace(
  "### Checks & Seams\n",
  "### Checks & Seams\n- Test paths: checks/declared.check.ts\n"
);

/** `git` is what `diff-tree` answers for the late fix. */
const recheckWorld = async (
  f: Fixture,
  git: string[] | "fail",
  { bound = true }: { bound?: boolean } = {}
) => {
  if (bound) {
    f.artifact("work.spec.md", SPEC);
    f.artifact("work.plan.md", RECHECK_PLAN);
    await add(f, "bind", "orchestrator", {
      spec: "work.spec.md",
      plan: "work.plan.md",
    });
  }

  await recordOpened(f, "a".repeat(40));

  await add(f, "integrate", "orchestrator", noOpVerification(HEAD));

  await add(f, "integrate", "tool", {
    phase: "fix",
    commit: FIX,
    reason: "late fix",
  });

  await add(f, "integrate", "orchestrator", {
    phase: "verification-recheck",
    cycle: 1,
    head: FIX,
    reason: "late fix",
  });

  return stubGit(f, { diff: git });
};

test("a re-check render lists the Test paths and conventional test files that its fix commits changed, not other files", async () => {
  const f = sessionFixture({ memory: true });

  const calls = await recheckWorld(f, [
    "src/work.ts",
    "checks/declared.check.ts",
    "tests/unit/other.test.ts",
  ]);

  const { exit, brief } = await render(f, values(f));

  assert.equal(exit, 0);
  assert.match(
    brief,
    /^Re-check: .*`checks\/declared\.check\.ts`, `tests\/unit\/other\.test\.ts`/mu
  );
  assert.equal(brief.includes("src/work.ts"), false);
  assert.doesNotMatch(brief, /could not list/u);

  // The stub answers for any commit, so the call proves that the fix was asked for.
  assert.ok(
    calls.some((argv) => argv.includes("diff-tree") && argv.includes(FIX))
  );
});

test("a re-check names each unaddressed included commit, which the diff from the base does not hold", async () => {
  const f = sessionFixture({ memory: true });
  const [named, ruled] = ["6".repeat(40), "7".repeat(40)];

  await recheckWorld(f, ["src/work.ts"]);
  await add(f, "integrate", "tool", {
    phase: "reopened",
    from: "a".repeat(40),
    to: HEAD,
    head: FIX,
    merge: "8".repeat(40),
    included: [named, ruled].map((commit) => ({ commit, reason: "asked" })),
  });
  await add(f, "ruling", "orchestrator", {
    subject: `late-fix:${ruled}`,
    ruling: "unaffected",
    rationale: "touches no proved behaviour",
  });

  const { exit, brief } = await render(f, values(f));

  assert.equal(exit, 0);

  const line = brief.split("\n").find((row) => row.includes("git show")) ?? "";

  assert.ok(line.includes(`\`${named}\``), brief);
  assert.equal(line.includes(ruled) || line.includes(FIX), false);
});

test("a re-check whose fix commits changed no test file lists none", async () => {
  const f = sessionFixture({ memory: true });

  await recheckWorld(f, ["src/work.ts"]);

  const { exit, brief } = await render(f, values(f));

  assert.equal(exit, 0);
  assert.doesNotMatch(brief, /Re-check: /u);
});

test("a render after a verification covered the fix lists no test file", async () => {
  const f = sessionFixture({ memory: true });

  await recheckWorld(f, ["checks/declared.check.ts"]);

  // A verification that covers the fix closes the re-check.
  await appendRecords(
    f.session,
    recordInput({
      kind: "integrate",
      by: "orchestrator",
      key: "closing",
      data: {
        phase: "verification",
        cycle: 1,
        outcome: "no-op",
        head: FIX,
        reason: "re-checked",
        open: [],
        covers: [FIX],
      },
    }),
    f.deps
  );

  const { exit, brief } = await render(f, values(f));

  assert.equal(exit, 0);
  assert.doesNotMatch(brief, /Re-check: /u);
});

test("a re-check whose Git read fails renders no list and a limit line without refusing", async () => {
  const f = sessionFixture({ memory: true });

  await recheckWorld(f, "fail");

  const { exit, brief } = await render(f, values(f));

  assert.equal(exit, 0);
  assert.match(brief, /^Re-check: report as a limit .*could not list/mu);
  assert.doesNotMatch(brief, /read them before you grade/u);
});

test("a re-check with no bound plan renders no list, no limit line and no refusal", async () => {
  const f = sessionFixture({ memory: true });

  await recheckWorld(f, ["tests/unit/other.test.ts"], {
    bound: false,
  });

  const { exit, brief } = await render(f, values(f));

  assert.equal(exit, 0);
  assert.doesNotMatch(brief, /Re-check: /u);
});

test("fresh cycle 1 verifier briefs omit continuation-only prose, while continuation and carried runs include it", async () => {
  const continuationMarkers = [
    /On a continuation, leave earlier files unchanged/u,
    /Answer a batch of rejected issues once/u,
    /a re-graded claim keeps its ID/u,
    /`limits` replaces the earlier list/u,
    /concerns that no earlier claims file raised/u,
  ];

  const fresh = sessionFixture({ memory: true });
  const first = await render(fresh, values(fresh));

  assert.equal(first.exit, 0, first.out.summary);
  assert.doesNotMatch(first.brief, /<!--/u);

  for (const pattern of continuationMarkers) {
    assert.doesNotMatch(first.brief, pattern, `fresh: ${pattern.source}`);
  }

  const carried = sessionFixture({ memory: true });
  await recordFirstCycle(carried, "carried first");

  const cycle2 = await render(
    carried,
    values(carried, { cycle: "2", specPath: "work.spec.md" })
  );

  assert.equal(cycle2.exit, 0, cycle2.out.summary);
  assert.doesNotMatch(cycle2.brief, /<!--/u);

  for (const pattern of continuationMarkers) {
    assert.match(cycle2.brief, pattern, `cycle 2 carried: ${pattern.source}`);
  }

  const rerun = sessionFixture({ memory: true });
  await reopenedCycle(rerun);
  const run2 = await render(rerun, values(rerun, { cycle: "2" }));

  assert.equal(run2.exit, 0, run2.out.summary);

  for (const pattern of continuationMarkers) {
    assert.match(run2.brief, pattern, `run 2: ${pattern.source}`);
  }
});
