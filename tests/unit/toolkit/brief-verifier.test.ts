import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import type { JsonObject } from "../../../skills/dispatch/scripts/lib/json.ts";
import { main } from "../../../skills/dispatch/scripts/toolkit/cli.ts";
import { parsePlan } from "../../../skills/dispatch/scripts/toolkit/domain/plan.ts";
import { appendRecords } from "../../../skills/dispatch/scripts/toolkit/ledger.ts";
import { checks } from "../../../skills/dispatch/scripts/toolkit/plan-view.ts";
import {
  claimsName,
  reportName,
  reportRel,
} from "../../../skills/dispatch/scripts/toolkit/verification-layout.ts";
import { withCriteria } from "../../e2e/helpers/toolkit-repo.ts";
import {
  defined,
  listOf,
  nullable,
  numeric,
  optional,
  readJson,
  text,
  withFields,
} from "../../helpers/guards.ts";
import { planSource } from "../../helpers/review-fixture.ts";
import { recordInput } from "./helpers/ledger-row.ts";
import { sessionFixture } from "./helpers/session.ts";

type Fixture = ReturnType<typeof sessionFixture>;

const HEAD = "a".repeat(40);
const TREE = "b".repeat(40);

const SPEC = [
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
  "### REQ-1 — Title 1",
  "- Acceptance: it works.",
  "### REQ-2 — Title 2",
  "- Acceptance: it works.",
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
  "<summary>Spec constraints</summary>",
  "",
  "- None.",
  "",
  "</details>",
  "",
  "## Discussion Record",
  "- None.",
  "",
].join("\n");

const slash = (value: string) => value.replaceAll("\\", "/");

const put = (f: Fixture, relative: string, body: string) => {
  const file = path.join(f.session, relative);

  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, body);

  return file;
};

/** What the Git stub answers: the checkout HEAD, its tree, the tree of HEAD plus the working files, and the files of a fix commit. */
interface GitWorld {
  /** A checkout HEAD, or `"fail"` to make the read fail. */
  head?: string;
  headTree?: string;
  workTree?: string;
  diff?: string[] | "fail";
}

const gitStubbed = new WeakSet<Fixture>();

const ok = (stdout: string) => ({ exit: 0, stdout, stderr: "" });

/** Installs a Git stub that answers each read the brief makes and records every call; a later call replaces the world. */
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
  model: nullable(text),
  effort: nullable(text),
  launchAs: nullable(text),
  warnings: optional(listOf(text)),
});

type VerifierValues = Record<string, string | boolean | undefined>;

/** Runs `brief verifier` on the given values; returns the exit code, the output line, the reply and the rendered brief text. A test that installed no Git stub gets one that answers a clean checkout. */
const render = async (f: Fixture, given: VerifierValues) => {
  if (!gitStubbed.has(f)) {
    stubGit(f);
  }

  const valuesFile = path.join(f.session, "values.json");

  fs.writeFileSync(valuesFile, JSON.stringify(given));
  f.lines.length = 0;

  const exit = await main(
    [
      "brief",
      "verifier",
      valuesFile,
      "--session",
      f.session,
      "--host",
      "codex",
    ],
    f.deps
  );

  const out = f.output();

  const reply =
    exit === 0 ? readJson(defined(out.path), briefReply) : undefined;

  return {
    exit,
    out,
    reply,
    brief: reply ? fs.readFileSync(reply.briefPath, "utf-8") : "",
  };
};

const values = (f: Fixture, extra: VerifierValues = {}) =>
  ({
    checkoutPath: "checkout",
    base: "base",
    specPath: f.artifact("work.spec.md", SPEC),
    cycle: "1",
    focus: "Verify the change.",
    ...extra,
  }) satisfies VerifierValues;

const cycleDir = (f: Fixture, cycle = "1", ...parts: string[]) =>
  slash(path.join(f.session, "verification", cycle, ...parts));

const part = (value: unknown) =>
  typeof value === "string" || typeof value === "number" ? String(value) : "";

/** Appends one record of `kind` with a key from its phase and cycle. */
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

/** Binds the fixture spec and `plan` (a plan source); a render then reads the plan from the ledger. */
const bindPlan = async (f: Fixture, plan: string) => {
  f.artifact("work.spec.md", SPEC);
  f.artifact("work.plan.md", plan);
  await add(f, "bind", "orchestrator", {
    spec: "work.spec.md",
    plan: "work.plan.md",
  });
};

/** A plan whose criteria are the `[title, Satisfies]` entries, SC1 first. */
const criteriaPlan = (criteria: readonly (readonly [string, string])[]) => {
  const labels = criteria.map((_, index) => `SC${index + 1}`);

  return withCriteria(
    planSource().replace("| none | SC1 |", `| none | ${labels.join(", ")} |`),
    criteria.map(([title, satisfies], index) => ({
      id: `SC${index + 1}`,
      title,
      fields: [
        `Satisfies: ${satisfies}`,
        "Changes: src/work.ts",
        "Check: `node --test tests/work.test.ts`",
        "Evidence: check",
      ],
    }))
  );
};

const PLAN = criteriaPlan([
  ["First works", "REQ-1"],
  ["Second works", "REQ-2"],
]);

/** The command digest of `criterion` in `plan`, which strict evidence must carry. */
const digestOf = (plan: string, criterion: string) => {
  const parsed = parsePlan(plan);

  assert.ok(parsed.ok, "the fixture plan parses");

  return defined(
    checks(parsed.plan).find((check) => check.criterion === criterion)
  ).commandDigest;
};

/** Appends one check-run `evidence` record for `criterion`; `over` overrides any field. */
const recordEvidence = async (
  f: Fixture,
  criterion: string,
  evidencePath: string,
  over: JsonObject = {}
) => {
  await appendRecords(
    f.session,
    {
      kind: "evidence",
      by: "tool",
      key: `evidence:${criterion}:${evidencePath}`,
      data: {
        criterion,
        commandDigest: digestOf(PLAN, criterion),
        tree: TREE,
        before: TREE,
        after: TREE,
        clean: true,
        exit: 0,
        path: evidencePath,
        ...over,
      },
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
  });

  await add(f, "integrate", "orchestrator", {
    phase: "verification-recheck",
    cycle: 2,
    head: HEAD,
    reason: "late fix",
  });
};

test("a first run renders one brief that names the spec, base, revision, report and claims files, numbers rows from A1.1 and states no carried claims; a repeat render repeats it", async () => {
  const f = sessionFixture({ memory: true });

  try {
    for (const attempt of [1, 2]) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- the second render observes the first one's directory
      const { exit, brief, reply } = await render(f, values(f));

      assert.equal(exit, 0, `attempt ${attempt}`);
      assert.ok(reply && "launchAs" in reply, "launch values");
      assert.match(brief, /^# Verifier lead brief/u);
      assert.ok(brief.includes("against base `base`"), brief);
      assert.ok(brief.includes(`Tested revision: \`${HEAD}\``), brief);
      assert.ok(brief.includes(`${cycleDir(f)}/report.txt`), brief);
      assert.ok(brief.includes(`${cycleDir(f)}/claims.json`), brief);
      assert.doesNotMatch(brief, /report-\d|claims-\d|## Re-check/u);
      assert.ok(brief.includes('"id":"A1.1"'), brief);
      assert.ok(brief.includes("`1:V<k>`"), brief);
      assert.doesNotMatch(brief, /Carried rows|Retired claims/u);
    }

    // The call scaffolds no claim file or assignment: only the brief and its directory exist.
    assert.deepEqual(fs.readdirSync(cycleDir(f)), []);
  } finally {
    f.cleanup();
  }
});

test("the brief states the principles first and shows verify types as examples", async () => {
  const f = sessionFixture({ memory: true });

  try {
    const { brief } = await render(f, values(f));

    const principle = brief.indexOf("Give the strongest proof that the");

    assert.ok(principle !== -1 && principle < brief.indexOf("## Verify types"));
    assert.match(brief, /examples of proof, never steps/u);
    assert.match(brief, /at most \d+ at once/u);
  } finally {
    f.cleanup();
  }
});

test("a re-check of cycle 2 names the next report and claims files and numbers rows from the run", async () => {
  const f = sessionFixture({ memory: true });

  try {
    await reopenedCycle(f);

    const first = await render(f, values(f, { cycle: "2" }));

    assert.equal(first.exit, 0, first.out.summary);
    assert.equal("warnings" in first.out, false);
    assert.ok(first.brief.includes(`${cycleDir(f, "2")}/report-2.txt`));
    assert.ok(first.brief.includes(`${cycleDir(f, "2")}/claims-2.json`));
    assert.equal(first.brief.includes(`${cycleDir(f, "2")}/report.txt`), false);
    assert.ok(first.brief.includes('"id":"A2.201"'), first.brief);

    // A second continuation takes the next free name; earlier files stay.
    put(f, "verification/2/report-2.txt", "# Continuation");
    put(f, "verification/2/claims-2.json", "{}");

    const second = await render(f, values(f, { cycle: "2" }));

    assert.ok(second.brief.includes(`${cycleDir(f, "2")}/claims-3.json`));
    assert.ok(second.brief.includes('"id":"A2.301"'), second.brief);
  } finally {
    f.cleanup();
  }
});

test("claims and report names follow the run, and a continuation claims file finds the report beside it", () => {
  assert.equal(claimsName(1), "claims.json");
  assert.equal(claimsName(3), "claims-3.json");
  assert.equal(reportName(1), "report.txt");
  assert.equal(reportName(12), "report-12.txt");

  const cases: [string, string][] = [
    ["verification/2/claims.json", "verification/2/report.txt"],
    ["verification/2/claims-2.json", "verification/2/report-2.txt"],
    ["verification/2/claims-12.json", "verification/2/report-12.txt"],
    ["verification/2/first.json", "verification/2/report.txt"],
    ["verification/2/claims-1.json", "verification/2/report.txt"],
    ["claims-3.json", "report-3.txt"],
  ];

  for (const [claims, report] of cases) {
    assert.equal(reportRel(claims), report, claims);
  }
});

test("values the call no longer takes refuse as unknown and write nothing", async () => {
  const f = sessionFixture({ memory: true });

  try {
    for (const unknown of ["assignmentPath", "testEdits"]) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- each refusal leaves the session unchanged for the next
      const { exit, out } = await render(
        f,
        values(f, { [unknown]: unknown === "testEdits" ? true : "x" })
      );

      assert.equal(exit, 1, unknown);
      assert.match(out.summary, new RegExp(unknown, "u"));
    }

    assert.equal(fs.existsSync(path.join(f.session, "verification")), false);
  } finally {
    f.cleanup();
  }
});

test("a standalone call without checkoutPath, base or cycle refuses and writes nothing", async () => {
  const f = sessionFixture({ memory: true });

  try {
    for (const missing of ["checkoutPath", "base", "cycle"]) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- each refusal leaves the session unchanged for the next
      const { exit, out } = await render(
        f,
        values(f, { [missing]: undefined })
      );

      assert.equal(exit, 1, missing);
      assert.match(out.summary, new RegExp(`Missing value ${missing}`, "u"));
      assert.match(out.summary, /an open integration supplies no default/u);
    }

    assert.equal(fs.existsSync(path.join(f.session, "verification")), false);
  } finally {
    f.cleanup();
  }
});

// SECTION: Revision and credited checks

test("the brief names the revision, and a checkout whose HEAD Git cannot read renders no revision and warns", async () => {
  const f = sessionFixture({ memory: true });

  try {
    stubGit(f, { head: "fail" });

    const { exit, brief, out } = await render(f, values(f));

    assert.equal(exit, 0, out.summary);
    assert.doesNotMatch(brief, /Tested revision/u);
    assert.match(brief, /Git could not read the revision/u);
    assert.match(
      JSON.stringify(readJson(defined(out.path), briefReply).warnings),
      /HEAD of checkout cannot be read; revision not named/u
    );
  } finally {
    f.cleanup();
  }
});

/** The checks that the brief lists as credited, or undefined when it holds the baseline paragraph. */
const creditedOf = (brief: string) =>
  /recorded pass on this exact tree[^:]*: (?<list>[^\n]+)\./u.exec(brief)
    ?.groups?.["list"];

test("a recorded pass on the exact clean tree is credited with its evidence path, newest per criterion", async () => {
  const f = sessionFixture({ memory: true });

  try {
    await bindPlan(f, PLAN);
    await recordEvidence(f, "SC1", ".state/evidence/one-old.json");
    await recordEvidence(f, "SC1", ".state/evidence/one-new.json");
    await recordEvidence(f, "SC2", ".state/evidence/two.json");

    const { exit, brief } = await render(f, values(f));

    assert.equal(exit, 0);
    assert.equal(
      creditedOf(brief),
      "SC1 .state/evidence/one-new.json; SC2 .state/evidence/two.json"
    );
    assert.doesNotMatch(brief, /one-old|No check has a recorded pass/u);
  } finally {
    f.cleanup();
  }
});

test("the words checks passed in the focus change nothing about the credit", async () => {
  const f = sessionFixture({ memory: true });

  try {
    await bindPlan(f, PLAN);
    await recordEvidence(f, "SC1", ".state/evidence/one.json");

    const plain = await render(f, values(f, { focus: "Verify the change." }));

    const said = await render(
      f,
      values(f, { focus: "Verify it. checks passed." })
    );

    assert.equal(creditedOf(plain.brief), "SC1 .state/evidence/one.json");
    assert.equal(creditedOf(said.brief), "SC1 .state/evidence/one.json");
  } finally {
    f.cleanup();
  }
});

test("with no credit the brief tells the lead to run the repository checks once and record a baseline row", async () => {
  const f = sessionFixture({ memory: true });

  try {
    await bindPlan(f, PLAN);

    const { exit, brief } = await render(f, values(f));

    assert.equal(exit, 0);
    assert.equal(creditedOf(brief), undefined);
    assert.match(
      brief,
      /recorded pass on this tree\. Run the repository's own checks once/u
    );
  } finally {
    f.cleanup();
  }
});

test("no credit for a failed run, another command digest, a dirty run, a moving tree or another tree", async () => {
  const cases: [string, JsonObject, GitWorld][] = [
    ["failed run", { exit: 1 }, {}],
    ["other command digest", { commandDigest: `sha256:${"c".repeat(64)}` }, {}],
    ["dirty run", { clean: false }, {}],
    ["moving tree", { after: "d".repeat(40) }, {}],
    ["evidence of another tree", { tree: "d".repeat(40) }, {}],
    ["checkout with uncommitted changes", {}, { workTree: "e".repeat(40) }],
  ];

  for (const [name, over, world] of cases) {
    const f = sessionFixture({ memory: true });

    try {
      // oxlint-disable-next-line eslint/no-await-in-loop -- each case owns its fixture
      await bindPlan(f, PLAN);
      // oxlint-disable-next-line eslint/no-await-in-loop -- each case owns its fixture
      await recordEvidence(f, "SC1", ".state/evidence/one.json", over);
      stubGit(f, world);

      // oxlint-disable-next-line eslint/no-await-in-loop -- each case owns its fixture
      const { exit, brief } = await render(f, values(f));

      assert.equal(exit, 0, name);
      assert.equal(creditedOf(brief), undefined, name);
      assert.match(brief, /recorded pass on this tree/u, name);
    } finally {
      f.cleanup();
    }
  }
});

test("no bound plan reads no tree from Git, credits nothing and warns of nothing", async () => {
  const f = sessionFixture({ memory: true });

  try {
    const calls = stubGit(f);
    const { exit, brief, out } = await render(f, values(f));

    assert.equal(exit, 0);
    assert.equal(creditedOf(brief), undefined);
    assert.equal("warnings" in out, false);

    // Only the revision read: no tree read and no temporary index.
    assert.deepEqual(
      calls.map((argv) =>
        argv.filter((arg) => arg === "rev-parse" || arg === "HEAD")
      ),
      [["rev-parse", "HEAD"]]
    );
  } finally {
    f.cleanup();
  }
});

test("a bound plan that cannot be read, or a failing tree read, credits nothing and warns without refusing", async () => {
  const unreadable = sessionFixture({ memory: true });

  try {
    await bindPlan(unreadable, "# Plan");

    const { exit, brief, out } = await render(unreadable, values(unreadable));

    assert.equal(exit, 0, out.summary);
    assert.equal(creditedOf(brief), undefined);
    assert.match(
      JSON.stringify(readJson(defined(out.path), briefReply).warnings),
      /checks not credited: /u
    );
  } finally {
    unreadable.cleanup();
  }

  const failing = sessionFixture({ memory: true });

  try {
    await bindPlan(failing, PLAN);
    await recordEvidence(failing, "SC1", ".state/evidence/one.json");

    failing.deps.run = async (argv) => {
      await Promise.resolve();

      return argv.includes("read-tree")
        ? { exit: 128, stdout: "", stderr: "fatal: no index" }
        : { exit: 0, stdout: HEAD, stderr: "" };
    };

    gitStubbed.add(failing);

    const { exit, brief, out } = await render(failing, values(failing));

    assert.equal(exit, 0, out.summary);
    assert.equal(creditedOf(brief), undefined);
    assert.match(
      JSON.stringify(readJson(defined(out.path), briefReply).warnings),
      /checks not credited: /u
    );
  } finally {
    failing.cleanup();
  }
});

// SECTION: Carried and retired claims

/** Records cycle 1 with a failed first row that holds `first` and a second row that a correction retires. */
const recordFirstCycle = async (f: Fixture, first: string) => {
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
      limits: [],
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

  try {
    await recordFirstCycle(f, "carried first");

    const { exit, brief, out } = await render(
      f,
      values(f, { cycle: "2", specPath: "work.spec.md" })
    );

    assert.equal(exit, 0, out.summary);
    assert.match(brief, /Carried rows already cover their REQs/u);
    assert.match(brief, /re-grade only the rows that/u);
    assert.ok(brief.includes("- A1.1 REQ-1 failed: carried first"), brief);
    assert.match(brief, /Retired claims `A1\.2` stay closed/u);
    assert.equal(brief.includes("- A1.2 "), false);
  } finally {
    f.cleanup();
  }
});

test("a carried claim with link syntax renders with a space in the link and a note, never a refusal", async () => {
  const f = sessionFixture({ memory: true });

  try {
    await recordFirstCycle(f, "see [plan](docs/plan.md)");

    const { exit, brief, out } = await render(
      f,
      values(f, { cycle: "2", specPath: "work.spec.md" })
    );

    assert.equal(exit, 0, out.summary);
    assert.ok(brief.includes("- A1.1 REQ-1 failed: see [plan] (docs/plan.md)"));
    assert.match(brief, /A space in `\] \(` stands for link syntax/u);
  } finally {
    f.cleanup();
  }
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

/** Runs `body` while the OS temporary directory holds a space, so every fixture path does. */
const withSpacedTemp = async (body: () => Promise<void>) => {
  const names = ["TMPDIR", "TMP", "TEMP"] as const;
  const saved = names.map((name) => process.env[name]);
  const spaced = path.join(path.parse(os.tmpdir()).root, "tmp with space");

  for (const name of names) {
    process.env[name] = spaced;
  }

  try {
    await body();
  } finally {
    for (const [index, name] of names.entries()) {
      const value = saved[index];

      if (value === undefined) {
        Reflect.deleteProperty(process.env, name);
      } else {
        process.env[name] = value;
      }
    }
  }
};

/** Renders the brief, checks its lint command, then runs that command's arguments through the in-process CLI on a valid claims file. */
const lintAsWritten = async (spaced: boolean) => {
  const f = sessionFixture({ memory: true });

  try {
    assert.equal(f.session.includes(" "), spaced);

    const { exit, brief } = await render(f, values(f));
    const { cli, claims, session } = LINT_COMMAND.exec(brief)?.groups ?? {};

    assert.equal(exit, 0);
    assert.doesNotMatch(brief, /<claims\.json>|<session>/u);

    assert.equal(
      cli,
      slash(path.resolve("skills/dispatch/scripts/dispatch.ts"))
    );

    assert.equal(claims, `${slash(f.session)}/verification/1/claims.json`);
    assert.equal(session, slash(f.session));

    put(f, "verification/1/claims.json", VALID_CLAIMS);
    put(f, "verification/1/report.txt", "# Report");
    f.lines.length = 0;

    const lintExit = await main(
      ["lint", "run", defined(claims), "--session", defined(session)],
      f.deps
    );

    assert.equal(lintExit, 0, f.output().summary);
  } finally {
    f.cleanup();
  }
};

test("the lint command has no placeholder, quotes its paths and passes as written, also when a path holds a space", async () => {
  await lintAsWritten(false);
  await withSpacedTemp(async () => {
    await lintAsWritten(true);
  });
});

test("the brief bans Git writes and the toolkit in the checkout and session", async () => {
  const f = sessionFixture({ memory: true });

  try {
    const { brief } = await render(f, values(f));

    // NOTE: anchor: the verifier brief ban that keeps checkouts and session records intact.
    assert.match(brief, /Run no Git write commands or Dispatch toolkit/u);
  } finally {
    f.cleanup();
  }
});

// SECTION: Re-check test files

const FIX = "f".repeat(40);

const RECHECK_PLAN = planSource().replace(
  "  - Changes: src/work.ts\n",
  "  - Changes: src/work.ts\n  - Tests: checks/declared.check.ts\n"
);

/** An open integration with a proof, one late fix and an open re-check of cycle 1, a bound plan, and a Git stub that answers `diff-tree` with `files` (or fails). */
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

  await add(f, "integrate", "tool", {
    phase: "opened",
    path: ".state/worktrees/integration",
    branch: "dispatch/test/integration",
    base: "a".repeat(40),
    dest: { path: f.root, branch: "main" },
  });

  await add(f, "integrate", "orchestrator", {
    phase: "verification",
    cycle: 1,
    outcome: "no-op",
    head: HEAD,
    reason: "nothing runnable",
    open: [],
  });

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

/** The `diff-tree` calls: the re-check read of a fix commit's files. */
const diffCalls = (calls: string[][]) =>
  calls.filter((argv) => argv.includes("diff-tree"));

test("a re-check render lists the declared and conventional test files that its fix commits changed, not other files", async () => {
  const f = sessionFixture({ memory: true });

  try {
    const calls = await recheckWorld(f, [
      "src/work.ts",
      "checks/declared.check.ts",
      "tests/unit/other.test.ts",
    ]);

    const { exit, brief } = await render(f, values(f));

    assert.equal(exit, 0);
    assert.ok(
      brief.includes(
        // NOTE: anchor: the re-check line that tells the verifier which test files to read.
        "Re-check: the covered fix commits changed these test files; read them before you grade the claims they cover: `checks/declared.check.ts`, `tests/unit/other.test.ts`."
      ),
      brief
    );
    assert.equal(brief.includes("src/work.ts"), false);
    assert.doesNotMatch(brief, /could not list/u);

    assert.ok(diffCalls(calls).length > 0);

    for (const argv of diffCalls(calls)) {
      assert.ok(
        argv.includes("diff-tree") && argv.includes(FIX),
        argv.join(" ")
      );
    }
  } finally {
    f.cleanup();
  }
});

test("a re-check whose fix commits changed no test file lists none", async () => {
  const f = sessionFixture({ memory: true });

  try {
    await recheckWorld(f, ["src/work.ts"]);

    const { exit, brief } = await render(f, values(f));

    assert.equal(exit, 0);
    assert.doesNotMatch(brief, /Re-check: /u);
  } finally {
    f.cleanup();
  }
});

test("a render that is no re-check runs no Git and lists no test file", async () => {
  const f = sessionFixture({ memory: true });

  try {
    const calls = await recheckWorld(f, ["checks/declared.check.ts"]);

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
    assert.deepEqual(diffCalls(calls), []);
  } finally {
    f.cleanup();
  }
});

test("a re-check whose Git read fails renders no list and a limit line without refusing", async () => {
  const f = sessionFixture({ memory: true });

  try {
    await recheckWorld(f, "fail");

    const { exit, brief } = await render(f, values(f));

    assert.equal(exit, 0);
    assert.ok(
      brief.includes(
        // NOTE: anchor: the re-check limit line that renders when Git cannot list the files.
        "Re-check: report as a limit that Git could not list the test files of the covered fix commits."
      ),
      brief
    );
    assert.doesNotMatch(brief, /read them before you grade/u);
  } finally {
    f.cleanup();
  }
});

test("a re-check with no bound plan renders no list, no limit line and no refusal", async () => {
  const f = sessionFixture({ memory: true });

  try {
    const calls = await recheckWorld(f, ["tests/unit/other.test.ts"], {
      bound: false,
    });

    const { exit, brief } = await render(f, values(f));

    assert.equal(exit, 0);
    assert.doesNotMatch(brief, /Re-check: /u);
    assert.deepEqual(diffCalls(calls), []);
  } finally {
    f.cleanup();
  }
});
