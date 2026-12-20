import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import type { JsonObject } from "../../../skills/dispatch/scripts/lib/json.ts";
import { main } from "../../../skills/dispatch/scripts/toolkit/cli.ts";
import { appendRecords } from "../../../skills/dispatch/scripts/toolkit/ledger.ts";
import {
  claimsName,
  cycleFiles,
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
  model: nullable(listOf(text)),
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
    constraints: "Verify the change.",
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

/** Appends one check-run `evidence` record for `command`; `over` overrides any field. */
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
      data: {
        command,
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

    const principle = brief.indexOf("Give the strongest proofs that the");

    assert.ok(principle !== -1 && principle < brief.indexOf("## Verify types"));
    assert.match(brief, /examples of proof, never steps/u);
    assert.match(brief, /at most \d+ at once/u);
  } finally {
    f.cleanup();
  }
});

// SECTION: utility launch, optional constraints, run level and context limit

const LEVELS = ["low", "medium", "high", "xhigh", "max"] as const;

/** Copies the skill's references into a test skill root that holds `config`, and points the fixture's deps at it and at the codex host. */
const configureSkill = (f: Fixture, config: JsonObject) => {
  const source = f.deps.skillRoot;
  const skill = path.join(f.root, "configured-skill");

  const copy = (from: string, to: string) => {
    fs.mkdirSync(to, { recursive: true });

    for (const entry of fs.readdirSync(from, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        copy(path.join(from, entry.name), path.join(to, entry.name));
      } else {
        fs.copyFileSync(path.join(from, entry.name), path.join(to, entry.name));
      }
    }
  };

  copy(path.join(source, "references"), path.join(skill, "references"));
  fs.copyFileSync(path.join(source, "SKILL.md"), path.join(skill, "SKILL.md"));
  fs.writeFileSync(path.join(skill, "config.jsonc"), JSON.stringify(config));
  f.deps.skillRoot = skill;
  f.deps.orchestrator = { platform: "codex", model: null };
};

const CODING_BY_LEVEL = Object.fromEntries(
  LEVELS.map((level) => [level, { model: `codex-${level}` }])
);

const CONFIG = {
  reasoning: { codex: { targets: [{ low: { model: "reader" } }] } },
  coding: { codex: CODING_BY_LEVEL },
};

const launchReply = withFields({ launchAs: nullable(text) });

test("the verifier lead launches on the utility tier at every run level, never on the coding tier", async () => {
  for (const level of LEVELS) {
    const f = sessionFixture({ memory: true });

    try {
      configureSkill(f, {
        ...CONFIG,
        utility: { codex: { model: "codex-exp", "context-limit": 300_000 } },
      });

      // oxlint-disable-next-line eslint/no-await-in-loop -- each level renders in its own fixture
      await appendRecords(
        f.session,
        recordInput({
          kind: "level",
          by: "user",
          key: `level:${level}`,
          quote: `Run it at ${level}.`,
          data: { level },
        }),
        f.deps
      );

      // oxlint-disable-next-line eslint/no-await-in-loop -- each level renders in its own fixture
      const { exit, out, brief } = await render(f, values(f));

      assert.equal(exit, 0, `${level}: ${out.summary}`);

      assert.equal(
        readJson(defined(out.path), launchReply).launchAs,
        "launch: model codex-exp, no effort set",
        level
      );

      assert.ok(brief.includes(`Run level: \`${level}\`.`), level);
    } finally {
      f.cleanup();
    }
  }
});

test("a brief without a recorded level names the default level and the configured utility context limit", async () => {
  const f = sessionFixture({ memory: true });

  try {
    configureSkill(f, {
      ...CONFIG,
      utility: { codex: { model: "codex-exp", "context-limit": 300_000 } },
    });

    const { exit, brief } = await render(f, values(f));

    assert.equal(exit, 0);
    assert.ok(brief.includes("Run level: `medium`."), brief);
    assert.match(
      brief,
      /context saved \(staying under 300,000 tokens\) exceeds/u
    );
  } finally {
    f.cleanup();
  }
});

test("a brief with no utility entry leaves the context-limit clause out whole", async () => {
  const f = sessionFixture({ memory: true });

  try {
    configureSkill(f, CONFIG);

    const { exit, brief } = await render(f, values(f));

    assert.equal(exit, 0);
    assert.match(brief, /context saved exceeds startup cost/u);
    assert.doesNotMatch(brief, /staying under|unconfigured|contextLimit/u);
  } finally {
    f.cleanup();
  }
});

test("constraints render as one clause and an omitted value renders none", async () => {
  const f = sessionFixture({ memory: true });

  try {
    const given = await render(
      f,
      values(f, { constraints: "Run no network calls" })
    );

    assert.equal(given.exit, 0);
    assert.ok(given.brief.includes("Constraints: Run no network calls. "));
    assert.match(given.brief, /\n## Principles\n/u);

    const omitted = await render(f, values(f, { constraints: undefined }));

    assert.equal(omitted.exit, 0);
    assert.doesNotMatch(omitted.brief, /Constraints:/u);
  } finally {
    f.cleanup();
  }
});

test("the brief carries the proof-gap, anti-bloat, concern, instruction-trial, narrow re-check and parallel launch rules and the verifier quality lenses", async () => {
  const f = sessionFixture({ memory: true });

  try {
    const { exit, brief } = await render(f, values(f));

    assert.equal(exit, 0);

    for (const term of [
      "Give the strongest proofs that the change",
      "reserve `observed` probes for the proof gap",
      "no speculative bulk fuzzing",
      "unless a governing REQ demands it",
      "concern only for a reachable defect",
      "real entry point with its real tools",
      "Launch parallel `utility` `verifier` subagents",
      "- **reliability** —",
      "- **security** —",
      "- **compatibility** —",
      "- **usability** —",
      "- Proportionality:",
      "- Skip what a tool already checks:",
    ]) {
      assert.ok(brief.includes(term), term);
    }

    // The writer-only testing rules never reach the verifier.
    assert.equal(brief.includes("**testing**"), false);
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

test("cycle files list in numeric run order and skip other names", () => {
  const f = sessionFixture({ memory: true });

  try {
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

test("a recorded pass on the exact clean tree is credited with its evidence path, newest per command, and a command the plan does not list earns no credit", async () => {
  const f = sessionFixture({ memory: true });

  try {
    await bindPlan(f, PLAN);
    await recordEvidence(f, TEST_COMMAND, ".state/evidence/one-old.json");
    await recordEvidence(f, TEST_COMMAND, ".state/evidence/one-new.json");
    await recordEvidence(f, "node unlisted.js", ".state/evidence/two.json");

    const { exit, brief } = await render(f, values(f));

    assert.equal(exit, 0);
    assert.equal(
      creditedOf(brief),
      `${TEST_COMMAND} .state/evidence/one-new.json`
    );
    assert.doesNotMatch(brief, /one-old|No check has a recorded pass/u);
  } finally {
    f.cleanup();
  }
});

test("the words checks passed in the constraints change nothing about the credit", async () => {
  const f = sessionFixture({ memory: true });

  try {
    await bindPlan(f, PLAN);
    await recordEvidence(f, TEST_COMMAND, ".state/evidence/one.json");

    const plain = await render(
      f,
      values(f, { constraints: "Verify the change." })
    );

    const said = await render(
      f,
      values(f, { constraints: "Verify it. checks passed." })
    );

    assert.equal(
      creditedOf(plain.brief),
      `${TEST_COMMAND} .state/evidence/one.json`
    );
    assert.equal(
      creditedOf(said.brief),
      `${TEST_COMMAND} .state/evidence/one.json`
    );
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

    try {
      // oxlint-disable-next-line eslint/no-await-in-loop -- each case owns its fixture
      await bindPlan(f, PLAN);
      // oxlint-disable-next-line eslint/no-await-in-loop -- each case owns its fixture
      await recordEvidence(f, TEST_COMMAND, ".state/evidence/one.json", over);
      stubGit(f, world);

      // oxlint-disable-next-line eslint/no-await-in-loop -- each case owns its fixture
      const { exit, brief, reply } = await render(f, values(f));

      assert.equal(exit, 0, name);
      assert.equal(creditedOf(brief), undefined, name);
      assert.match(brief, /recorded pass on this tree/u, name);

      // The plan holds two commands; the warning counts both, names the cause and the way out.
      assert.ok(
        (reply?.warnings ?? []).some(
          (warning) =>
            warning.startsWith(
              "no plan check earned credit for 2 command(s)"
            ) &&
            warning.endsWith(
              `(${why}); ${why === "dirty" ? "commit or discard the work, then run" : "run"} \`check run --reuse\``
            )
        ),
        name
      );
    } finally {
      f.cleanup();
    }
  }
});

test("a partly credited plan and a plan without commands give no credit warning", async () => {
  const partly = sessionFixture({ memory: true });

  try {
    await bindPlan(partly, PLAN);
    await recordEvidence(partly, TEST_COMMAND, ".state/evidence/one.json");

    const { exit, brief, out } = await render(partly, values(partly));

    assert.equal(exit, 0);
    assert.equal(creditedOf(brief), `${TEST_COMMAND} .state/evidence/one.json`);
    assert.equal("warnings" in out, false);
  } finally {
    partly.cleanup();
  }

  const bare = sessionFixture({ memory: true });

  try {
    await bindPlan(
      bare,
      PLAN.replace("- `node --test tests/work.test.ts`\n- `npm run lint`\n", "")
    );

    const { exit, out } = await render(bare, values(bare));

    assert.equal(exit, 0, out.summary);
    assert.equal("warnings" in out, false);
  } finally {
    bare.cleanup();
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
    await recordEvidence(failing, TEST_COMMAND, ".state/evidence/one.json");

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
    assert.match(brief, /Carried rows .*cover their REQs/u);
    assert.match(brief, /re-grade only the rows/u);
    assert.match(brief, /Grade a narrow fix[^.]*without re-probing/u);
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

/** A claims file with the row A1.3 that holds `claim`, then one row for each `extra` entry. */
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

  try {
    await recordFirstCycle(f, "carried first");

    // The recorded file changed on disk after its record; the record holds its rows.
    put(f, "verification/1/claims.json", thirdRow("changed on disk"));
    put(f, "verification/1/claims-2.json", thirdRow("early run"));

    // A row with a missing evidence file warns and is left out; the row beside it stays.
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

    const { exit, brief, reply } = await render(
      f,
      values(f, { cycle: "1", specPath: "work.spec.md" })
    );

    assert.equal(exit, 0);
    assert.ok(brief.includes("- A1.1 REQ-1 failed: carried first"), brief);
    assert.ok(brief.includes("- A1.3 REQ-2 inspected: late run"), brief);
    assert.doesNotMatch(brief, /changed on disk|early run|needs a file/u);

    const warned = JSON.stringify(reply?.warnings);

    assert.match(warned, /verification\/1\/claims-4\.json not carried: /u);
    assert.match(
      warned,
      /row 1 id A1\.4 field evidence: verification\/1\/absent\.txt/u
    );
    assert.doesNotMatch(warned, /the append refuses/u);

    // The files hold runs 1 to 4, so the new lead takes run 5.
    assert.ok(brief.includes(cycleDir(f, "1", "claims-5.json")), brief);
  } finally {
    f.cleanup();
  }
});

test("an unrecorded claims file that reuses a carried row ID warns that the append refuses it, and the brief still renders", async () => {
  const f = sessionFixture({ memory: true });

  try {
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

    const { exit, reply } = await render(
      f,
      values(f, { cycle: "1", specPath: "work.spec.md" })
    );

    assert.equal(exit, 0);
    assert.match(
      JSON.stringify(reply?.warnings),
      /row A1\.1 replaces a carried row of REQ-1: carried first; the append refuses this claims file until the claim gets a new row ID/u
    );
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
  "### Checks & Seams\n",
  "### Checks & Seams\n- Test paths: checks/declared.check.ts\n"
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

test("a re-check render lists the Test paths and conventional test files that its fix commits changed, not other files", async () => {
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
        "Re-check: the covered fix commits changed these test files; read them before you grade their claims: `checks/declared.check.ts`, `tests/unit/other.test.ts`."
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
        "Re-check: report as a limit that Git could not list the covered fix commits' test files."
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
