import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import type { JsonObject } from "../../../skills/dispatch/scripts/lib/json.ts";
import { main } from "../../../skills/dispatch/scripts/toolkit/cli.ts";
import { appendRecords } from "../../../skills/dispatch/scripts/toolkit/ledger.ts";
import { withCriteria } from "../../e2e/helpers/toolkit-repo.ts";
import {
  defined,
  flag,
  listOf,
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

const SPEC = [
  "# Spec",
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

const ASSIGNMENT = {
  claims: [
    { id: "A1", req: "REQ-1", claim: "first works" },
    { id: "A2", req: "REQ-2", claim: "second works" },
  ],
};

const slash = (value: string) => value.replaceAll("\\", "/");

const put = (f: Fixture, relative: string, body: string) => {
  const file = path.join(f.session, relative);

  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, body);

  return file;
};

const briefValueCheck = withFields({
  briefPath: text,
  lanes: optional(listOf(withFields({ briefPath: text }))),
});

type VerifierValues = Record<string, string | boolean | undefined>;

/** Runs `brief verifier` on the given values and flags; returns the exit code, the output line and the rendered brief texts (one per lane brief, else one). */
const render = async (
  f: Fixture,
  given: VerifierValues,
  flags: readonly string[] = []
) => {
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
      ...flags,
    ],
    f.deps
  );

  const out = f.output();

  const reply =
    exit === 0
      ? readJson(defined(out.path), briefValueCheck)
      : { briefPath: "", lanes: undefined };

  const briefs = (reply.lanes ?? [reply])
    .filter(({ briefPath }) => briefPath !== "")
    .map(({ briefPath }) => fs.readFileSync(briefPath, "utf-8"));

  return { exit, out, briefs };
};

const values = (f: Fixture, extra: VerifierValues = {}) =>
  ({
    checkoutPath: "checkout",
    base: "base",
    specPath: f.artifact("work.spec.md", SPEC),
    cycle: "2",
    focus: "Re-check the proof. checks passed.",
    assignmentPath: "verification/2/assignment.json",
    ...extra,
  }) satisfies VerifierValues;

/** A cycle 2 that a verifier already answered, with its re-check open. */
const reopenedCycle = async (f: Fixture, assignment: unknown = ASSIGNMENT) => {
  put(f, "verification/2/assignment.json", JSON.stringify(assignment));
  put(f, "verification/2/report.txt", "# Report");
  put(f, "verification/2/claims.json", "{}");

  await appendRecords(
    f.session,
    {
      kind: "integrate",
      by: "orchestrator",
      key: "seed:2",
      data: {
        phase: "verification",
        cycle: 2,
        outcome: "partial",
        head: HEAD,
        reason: "seed",
        open: ["2:V1"],
        report: "verification/2/report.txt",
      },
    },
    f.deps
  );

  await appendRecords(
    f.session,
    {
      kind: "integrate",
      by: "orchestrator",
      key: "recheck:2",
      data: {
        phase: "verification-recheck",
        cycle: 2,
        head: HEAD,
        reason: "late fix",
      },
    },
    f.deps
  );
};

const cycleDir = (f: Fixture, ...parts: string[]) =>
  slash(path.join(f.session, "verification", "2", ...parts));

test("a first run names report.txt and claims.json, and a render that no verifier answered repeats them", async () => {
  const f = sessionFixture({ memory: true });

  try {
    put(f, "verification/2/assignment.json", JSON.stringify(ASSIGNMENT));

    for (const attempt of [1, 2]) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- the second render observes the first one's directory
      const { exit, briefs } = await render(f, values(f));
      const [brief = ""] = briefs;

      assert.equal(exit, 0, `attempt ${attempt}`);
      assert.ok(brief.includes(`${cycleDir(f)}/report.txt`), brief);
      assert.ok(brief.includes(`${cycleDir(f)}/claims.json`), brief);
      assert.doesNotMatch(brief, /report-\d|claims-\d|## Re-check/u);
    }
  } finally {
    f.cleanup();
  }
});

test("a re-check of cycle h reuses assignment.json and names the next report and claims files", async () => {
  const f = sessionFixture({ memory: true });

  try {
    await reopenedCycle(f);

    const assignment = path.join(
      f.session,
      "verification",
      "2",
      "assignment.json"
    );

    const before = fs.readFileSync(assignment, "utf-8");

    const first = await render(f, values(f));
    const [brief = ""] = first.briefs;

    assert.equal(first.exit, 0, first.out.summary);
    assert.equal("warnings" in first.out, false);
    assert.ok(
      brief.includes(`\`${slash(fs.realpathSync(assignment))}\``),
      brief
    );
    assert.ok(brief.includes(`${cycleDir(f)}/report-2.txt`), brief);
    assert.ok(brief.includes(`${cycleDir(f)}/claims-2.json`), brief);
    assert.equal(brief.includes(`${cycleDir(f)}/report.txt`), false);
    assert.equal(brief.includes(`${cycleDir(f)}/claims.json`), false);
    assert.doesNotMatch(brief, /## Re-check/u);
    assert.equal(fs.readFileSync(assignment, "utf-8"), before);

    // A second continuation takes the next free name; earlier files stay.
    put(f, "verification/2/report-2.txt", "# Continuation");
    put(f, "verification/2/claims-2.json", "{}");

    const second = await render(f, values(f));

    assert.ok(
      (second.briefs[0] ?? "").includes(`${cycleDir(f)}/claims-3.json`),
      second.briefs[0]
    );
    assert.equal(fs.readFileSync(assignment, "utf-8"), before);
  } finally {
    f.cleanup();
  }
});

const SCAFFOLD_VALUE = withFields({
  assignmentPath: text,
  scaffolded: flag,
  warnings: optional(listOf(text)),
});

const assignmentRows = withFields({
  claims: listOf(withFields({ id: text, req: text, claim: text })),
  uncovered: optional(listOf(withFields({ req: text, reason: text }))),
});

const cycleAssignment = (f: Fixture, cycle = "1") =>
  readJson(
    path.join(f.session, "verification", cycle, "assignment.json"),
    assignmentRows
  );

/** Binds the fixture spec and `plan` (a plan source) for the verifier; a render then reads the plan from the ledger. */
const bindPlan = async (f: Fixture, plan: string) => {
  f.artifact("work.spec.md", SPEC);
  f.artifact("work.plan.md", plan);

  await appendRecords(
    f.session,
    recordInput({
      kind: "bind",
      by: "orchestrator",
      key: "bind",
      data: { spec: "work.spec.md", plan: "work.plan.md" },
    }),
    f.deps
  );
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

/** The reply value that the output line points at. */
const scaffoldReply = (out: { path: string | null }) =>
  readJson(defined(out.path), SCAFFOLD_VALUE);

/** The scaffold fields of the reply, without its other warnings. */
const scaffoldOf = (out: { path: string | null }) => {
  const { assignmentPath, scaffolded } = scaffoldReply(out);

  return { assignmentPath, scaffolded };
};

test("a re-check reuses the cycle's assignment.json for a given or an omitted assignmentPath", async () => {
  const f = sessionFixture({ memory: true });

  try {
    await reopenedCycle(f);

    const file = path.join(f.session, "verification", "2", "assignment.json");
    const before = fs.readFileSync(file, "utf-8");

    for (const assignmentPath of [
      undefined,
      "verification/2/assignment.json",
    ]) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- each render observes the unchanged file
      const { exit, out, briefs } = await render(
        f,
        values(f, { assignmentPath })
      );

      assert.equal(exit, 0, out.summary);
      assert.deepEqual(scaffoldOf(out), {
        assignmentPath: "verification/2/assignment.json",
        scaffolded: false,
      });
      assert.ok(
        briefs[0]?.includes(slash(fs.realpathSync(file))) === true,
        briefs[0]
      );
      assert.equal(fs.readFileSync(file, "utf-8"), before);
    }
  } finally {
    f.cleanup();
  }
});

test("a first call scaffolds the cycle's assignment, also when it names the bound path before it exists, and a second call reuses it", async () => {
  const f = sessionFixture({ memory: true });

  try {
    for (const assignmentPath of [
      "verification/1/assignment.json",
      undefined,
    ]) {
      const fresh = sessionFixture({ memory: true });

      try {
        // oxlint-disable-next-line eslint/no-await-in-loop -- each path starts from its own session
        const { exit, out, briefs } = await render(
          fresh,
          values(fresh, { assignmentPath, cycle: "1" })
        );

        assert.equal(exit, 0, out.summary);
        assert.deepEqual(scaffoldOf(out), {
          assignmentPath: "verification/1/assignment.json",
          scaffolded: true,
        });

        assert.deepEqual(cycleAssignment(fresh).claims, [
          {
            id: "A1",
            req: "REQ-1",
            claim: "REQ-1 holds as the bound spec states",
          },
          {
            id: "A2",
            req: "REQ-2",
            claim: "REQ-2 holds as the bound spec states",
          },
        ]);

        assert.ok(
          briefs[0]?.includes(
            slash(
              fs.realpathSync(
                path.join(fresh.session, "verification", "1", "assignment.json")
              )
            )
          ) === true,
          briefs[0]
        );
      } finally {
        fresh.cleanup();
      }
    }

    const first = await render(
      f,
      values(f, { assignmentPath: undefined, cycle: "1" })
    );

    const file = path.join(f.session, "verification", "1", "assignment.json");
    const written = fs.readFileSync(file, "utf-8");

    const second = await render(
      f,
      values(f, { assignmentPath: undefined, cycle: "1" })
    );

    assert.equal(first.exit, 0);
    assert.equal(second.exit, 0);
    assert.equal(scaffoldOf(second.out).scaffolded, false);
    assert.equal(fs.readFileSync(file, "utf-8"), written);
  } finally {
    f.cleanup();
  }
});

test("--init-assignment refuses as an unknown flag and writes nothing", async () => {
  const f = sessionFixture({ memory: true });

  try {
    const { exit, out } = await render(
      f,
      values(f, { assignmentPath: undefined, cycle: "1" }),
      ["--init-assignment"]
    );

    assert.equal(exit, 1);
    assert.match(out.summary, /init-assignment/u);
    assert.equal(fs.existsSync(path.join(f.session, "verification")), false);
  } finally {
    f.cleanup();
  }
});

test("a bound plan seeds one claim per criterion, a multi-REQ Satisfies as one row, and one generic claim per scoped REQ no criterion names", async () => {
  const f = sessionFixture({ memory: true });

  try {
    await bindPlan(
      f,
      criteriaPlan([
        ["First works", "REQ-1"],
        ["Both work", "REQ-1, REQ-2"],
      ])
    );

    const { exit, out } = await render(
      f,
      values(f, { assignmentPath: undefined, cycle: "1" })
    );

    assert.equal(exit, 0, out.summary);
    assert.deepEqual(
      (scaffoldReply(out).warnings ?? []).filter((warning) =>
        warning.startsWith("bound plan")
      ),
      []
    );
    assert.deepEqual(cycleAssignment(f).claims, [
      { id: "A1", req: "REQ-1", claim: "SC1 First works" },
      { id: "A2", req: "REQ-1, REQ-2", claim: "SC2 Both work" },
    ]);

    const other = sessionFixture({ memory: true });

    try {
      await bindPlan(other, criteriaPlan([["First works", "REQ-1"]]));
      await render(
        other,
        values(other, { assignmentPath: undefined, cycle: "1" })
      );

      assert.deepEqual(cycleAssignment(other).claims, [
        { id: "A1", req: "REQ-1", claim: "SC1 First works" },
        {
          id: "A2",
          req: "REQ-2",
          claim: "REQ-2 holds as the bound spec states",
        },
      ]);
    } finally {
      other.cleanup();
    }
  } finally {
    f.cleanup();
  }
});

test("a carried row keeps its ID and claim and covers a seed that its REQ names, so only the other seeds are numbered above it", async () => {
  const f = sessionFixture({ memory: true });

  try {
    await bindPlan(
      f,
      criteriaPlan([
        ["First works", "REQ-1"],
        ["Second works", "REQ-2"],
      ])
    );

    put(f, "verification/1/report.txt", "# Report");

    put(
      f,
      "verification/1/claims.json",
      JSON.stringify({
        rows: [
          {
            id: "A7",
            req: "REQ-2",
            claim: "carried second",
            grade: "failed",
            issue: "1:V1",
          },
        ],
      })
    );

    await appendRecords(
      f.session,
      recordInput({
        kind: "integrate",
        by: "orchestrator",
        key: "seed:carry",
        data: {
          phase: "verification",
          cycle: 1,
          outcome: "partial",
          head: HEAD,
          reason: "seed",
          open: ["1:V1"],
          report: "verification/1/report.txt",
          claims: ["verification/1/claims.json"],
          spec: "work.spec.md",
          target: "other",
        },
      }),
      f.deps
    );

    const { exit, out } = await render(
      f,
      values(f, {
        assignmentPath: undefined,
        cycle: "2",
        specPath: "work.spec.md",
      })
    );

    assert.equal(exit, 0, out.summary);
    assert.deepEqual(cycleAssignment(f, "2").claims, [
      { id: "A7", req: "REQ-2", claim: "carried second" },
      { id: "A8", req: "REQ-1", claim: "SC1 First works" },
    ]);
  } finally {
    f.cleanup();
  }
});

test("carried rows that name a multi-REQ seed's REQs separately keep their IDs and leave the combined seed to a fresh ID", async () => {
  const f = sessionFixture({ memory: true });

  try {
    await bindPlan(f, criteriaPlan([["Both work", "REQ-1, REQ-2"]]));
    put(f, "verification/1/report.txt", "# Report");

    put(
      f,
      "verification/1/claims.json",
      JSON.stringify({
        rows: [
          {
            id: "A7",
            req: "REQ-1",
            claim: "carried first",
            grade: "not proved",
            reason: "seed",
          },
          {
            id: "A8",
            req: "REQ-2",
            claim: "carried second",
            grade: "not proved",
            reason: "seed",
          },
        ],
      })
    );

    await appendRecords(
      f.session,
      recordInput({
        kind: "integrate",
        by: "orchestrator",
        key: "seed:carry",
        data: {
          phase: "verification",
          cycle: 1,
          head: HEAD,
          reason: "seed",
          open: [],
          report: "verification/1/report.txt",
          claims: ["verification/1/claims.json"],
          spec: "work.spec.md",
          target: "other",
        },
      }),
      f.deps
    );

    const { exit, out } = await render(
      f,
      values(f, {
        assignmentPath: undefined,
        cycle: "2",
        specPath: "work.spec.md",
      })
    );

    assert.equal(exit, 0, out.summary);
    assert.deepEqual(cycleAssignment(f, "2").claims, [
      { id: "A7", req: "REQ-1", claim: "carried first" },
      { id: "A8", req: "REQ-2", claim: "carried second" },
      { id: "A9", req: "REQ-1, REQ-2", claim: "SC1 Both work" },
    ]);
  } finally {
    f.cleanup();
  }
});

test("a bound plan with defects falls back to spec seeds and warns with its reason", async () => {
  const f = sessionFixture({ memory: true });

  try {
    await bindPlan(f, "# Plan");

    const { exit, out } = await render(
      f,
      values(f, { assignmentPath: undefined, cycle: "1" })
    );

    const warning = (scaffoldReply(out).warnings ?? []).find((item) =>
      item.startsWith("bound plan")
    );

    assert.equal(exit, 0, out.summary);
    assert.match(
      warning ?? "",
      /^bound plan cannot seed claims: .+; spec seeds used$/u
    );
    assert.deepEqual(
      cycleAssignment(f).claims.map(({ req }) => req),
      ["REQ-1", "REQ-2"]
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

    const { exit, briefs } = await render(
      f,
      values(f, { assignmentPath: undefined, cycle: "1" })
    );

    const [brief = ""] = briefs;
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

test("the brief permits candidate code against disposable repositories and keeps the real-session ban", async () => {
  const f = sessionFixture({ memory: true });

  try {
    const { briefs } = await render(
      f,
      values(f, { assignmentPath: undefined, cycle: "1" })
    );

    const [brief = ""] = briefs;

    assert.match(
      brief,
      // NOTE: anchor: the verifier brief exception that lets candidate code run against disposable repositories only.
      /Disposable repositories you create and remove are excepted for records of any authority: run candidate checkout code against them, never the real session\./u
    );
    // NOTE: anchor: the verifier brief ban that the exception above narrows.
    assert.match(brief, /Run no Git write commands or Dispatch toolkit/u);
  } finally {
    f.cleanup();
  }
});

const FIX = "f".repeat(40);

const RECHECK_PLAN = planSource().replace(
  "  - Changes: src/work.ts\n",
  "  - Changes: src/work.ts\n  - Tests: checks/declared.check.ts\n"
);

const keyPart = (value: unknown) =>
  typeof value === "string" || typeof value === "number" ? String(value) : "";

/** An open integration with a proof, one late fix and an open re-check of cycle 1, a bound plan, and a Git stub that answers `diff-tree` with `files` (or fails). */
const recheckWorld = async (
  f: Fixture,
  git: string[] | "fail",
  { bound = true }: { bound?: boolean } = {}
) => {
  const add = async (kind: string, by: string, data: JsonObject) => {
    await appendRecords(
      f.session,
      recordInput({
        kind,
        by,
        key: `${kind}:${keyPart(data["phase"])}:${keyPart(data["cycle"])}`,
        data,
      }),
      f.deps
    );
  };

  if (bound) {
    f.artifact("work.spec.md", SPEC);
    f.artifact("work.plan.md", RECHECK_PLAN);
    await add("bind", "orchestrator", {
      spec: "work.spec.md",
      plan: "work.plan.md",
    });
  }

  await add("integrate", "tool", {
    phase: "opened",
    path: ".state/worktrees/integration",
    branch: "dispatch/test/integration",
    base: "a".repeat(40),
    dest: { path: f.root, branch: "main" },
  });

  await add("integrate", "orchestrator", {
    phase: "verification",
    cycle: 1,
    outcome: "no-op",
    head: HEAD,
    reason: "nothing runnable",
    open: [],
  });

  await add("integrate", "tool", {
    phase: "fix",
    commit: FIX,
    reason: "late fix",
  });

  await add("integrate", "orchestrator", {
    phase: "verification-recheck",
    cycle: 1,
    head: FIX,
    reason: "late fix",
  });

  const calls: string[][] = [];

  f.deps.run = async (argv) => {
    await Promise.resolve();
    calls.push(argv);

    return git === "fail"
      ? { exit: 128, stdout: "", stderr: "fatal: bad object" }
      : {
          exit: 0,
          stdout: git.map((file) => `${file}\0`).join(""),
          stderr: "",
        };
  };

  return calls;
};

const recheckValues = (f: Fixture) =>
  values(f, { assignmentPath: undefined, cycle: "1" });

test("a re-check render lists the declared and conventional test files that its fix commits changed, not other files", async () => {
  const f = sessionFixture({ memory: true });

  try {
    const calls = await recheckWorld(f, [
      "src/work.ts",
      "checks/declared.check.ts",
      "tests/unit/other.test.ts",
    ]);

    const { exit, briefs } = await render(f, recheckValues(f));
    const [brief = ""] = briefs;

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

    for (const argv of calls) {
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

    const { exit, briefs } = await render(f, recheckValues(f));

    assert.equal(exit, 0);
    assert.doesNotMatch(briefs[0] ?? "", /Re-check: /u);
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

    const { exit, briefs } = await render(f, recheckValues(f));

    assert.equal(exit, 0);
    assert.doesNotMatch(briefs[0] ?? "", /Re-check: /u);
    assert.equal(calls.length, 0);
  } finally {
    f.cleanup();
  }
});

test("a re-check whose Git read fails renders no list and a limit line without refusing", async () => {
  const f = sessionFixture({ memory: true });

  try {
    await recheckWorld(f, "fail");

    const { exit, briefs } = await render(f, recheckValues(f));
    const [brief = ""] = briefs;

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

    const { exit, briefs } = await render(f, recheckValues(f));

    assert.equal(exit, 0);
    assert.doesNotMatch(briefs[0] ?? "", /Re-check: /u);
    assert.equal(calls.length, 0);
  } finally {
    f.cleanup();
  }
});

/** Appends one check-run `evidence` record for `criterion` with the given exit and session-relative path. */
const recordEvidence = async (
  f: Fixture,
  criterion: string,
  evidencePath: string,
  exit = 0,
  over: { clean?: boolean; after?: string } = {}
) => {
  const tree = "b".repeat(40);

  await appendRecords(
    f.session,
    {
      kind: "evidence",
      by: "tool",
      key: `evidence:${criterion}:${evidencePath}`,
      data: {
        criterion,
        commandDigest: `sha256:${"c".repeat(64)}`,
        tree,
        before: tree,
        after: tree,
        clean: true,
        exit,
        path: evidencePath,
        ...over,
      },
    },
    f.deps
  );
};

const CHECKS_PASSED_SENTENCE = "cite their evidence in `.state/evidence`";

test("checks passed lists the latest evidence path of each criterion from the ledger", async () => {
  const f = sessionFixture({ memory: true });

  try {
    await recordEvidence(f, "SC1", ".state/evidence/one-old.json");
    await recordEvidence(f, "SC1", ".state/evidence/one-new.json");
    await recordEvidence(f, "contract", ".state/evidence/contract.json");

    const { exit, briefs } = await render(
      f,
      values(f, { assignmentPath: undefined, cycle: "1" })
    );

    assert.equal(exit, 0);

    assert.ok(
      (briefs[0] ?? "").includes(
        `${CHECKS_PASSED_SENTENCE}: SC1 .state/evidence/one-new.json; contract .state/evidence/contract.json. For a claim`
      ),
      briefs[0]
    );
    assert.equal((briefs[0] ?? "").includes("one-old"), false);
  } finally {
    f.cleanup();
  }
});

// NOTE: parity: the `no-checks-passed` block of verifier-brief.md opens with this clause.
const DISCOVERY_CLAUSE = "Find the test command in host rule files";

test("a brief without checks passed holds no evidence clause and names no evidence file", async () => {
  const f = sessionFixture({ memory: true });

  try {
    await recordEvidence(f, "SC1", ".state/evidence/one.json");

    const { exit, briefs } = await render(
      f,
      values(f, {
        assignmentPath: undefined,
        cycle: "1",
        focus: "Re-check the proof. Run the baseline.",
      })
    );

    const brief = briefs[0] ?? "";

    assert.equal(exit, 0);
    assert.equal(brief.includes("cite their evidence in"), false);
    assert.equal(brief.includes("one.json"), false);
    assert.ok(brief.includes(DISCOVERY_CLAUSE));
  } finally {
    f.cleanup();
  }
});

test("a brief with checks passed and no recorded evidence keeps the evidence clause without a file", async () => {
  const f = sessionFixture({ memory: true });

  try {
    const { exit, briefs } = await render(
      f,
      values(f, { assignmentPath: undefined, cycle: "1" })
    );

    const brief = briefs[0] ?? "";

    assert.equal(exit, 0);
    assert.ok(brief.includes(`${CHECKS_PASSED_SENTENCE}. For a claim`));
    assert.equal(brief.includes(DISCOVERY_CLAUSE), false);
  } finally {
    f.cleanup();
  }
});

test("a brief renders the clause of its mode only and never the none clause", async () => {
  const f = sessionFixture({ memory: true });

  try {
    const bare = values(f, { assignmentPath: undefined, cycle: "1" });
    const withChecks = await render(f, bare);
    const without = await render(f, { ...bare, focus: "Re-check the proof." });
    const passed = withChecks.briefs[0] ?? "";
    const plain = without.briefs[0] ?? "";

    assert.ok(passed.includes("do not rerun them"));
    assert.equal(passed.includes(DISCOVERY_CLAUSE), false);
    assert.ok(plain.includes(DISCOVERY_CLAUSE));
    assert.equal(plain.includes("do not rerun them"), false);

    for (const brief of [passed, plain]) {
      assert.equal(brief.includes("choose claims that cover"), false);
      assert.equal(brief.includes("<!--"), false);
    }
  } finally {
    f.cleanup();
  }
});

test("a stale evidence index file never reaches the brief", async () => {
  const f = sessionFixture({ memory: true });

  try {
    put(
      f,
      ".state/evidence/index.json",
      JSON.stringify({ SC1: ".state/evidence/stale.json" })
    );

    await recordEvidence(f, "SC2", ".state/evidence/two.json");

    const { exit, briefs } = await render(
      f,
      values(f, { assignmentPath: undefined, cycle: "1" })
    );

    assert.equal(exit, 0);
    assert.ok(
      (briefs[0] ?? "").includes(
        `${CHECKS_PASSED_SENTENCE}: SC2 .state/evidence/two.json. For a claim`
      ),
      briefs[0]
    );
    assert.equal((briefs[0] ?? "").includes("stale"), false);
  } finally {
    f.cleanup();
  }
});

test("a criterion whose latest run is dirty or mutated the tree has no path in the brief", async () => {
  const f = sessionFixture({ memory: true });

  try {
    await recordEvidence(f, "SC1", ".state/evidence/one-pass.json");
    await recordEvidence(f, "SC1", ".state/evidence/one-dirty.json", 0, {
      clean: false,
    });
    await recordEvidence(f, "SC2", ".state/evidence/two-pass.json");
    await recordEvidence(f, "SC2", ".state/evidence/two-mutated.json", 0, {
      after: "d".repeat(40),
    });
    await recordEvidence(f, "SC3", ".state/evidence/three.json");

    const { exit, briefs } = await render(
      f,
      values(f, { assignmentPath: undefined, cycle: "1" })
    );

    assert.equal(exit, 0);
    assert.ok(
      (briefs[0] ?? "").includes(
        `${CHECKS_PASSED_SENTENCE}: SC3 .state/evidence/three.json. For a claim`
      ),
      briefs[0]
    );
    assert.equal((briefs[0] ?? "").includes("SC1"), false);
    assert.equal((briefs[0] ?? "").includes("SC2"), false);
  } finally {
    f.cleanup();
  }
});

test("a criterion whose latest run failed has no path in the brief", async () => {
  const f = sessionFixture({ memory: true });

  try {
    await recordEvidence(f, "SC1", ".state/evidence/one-pass.json");
    await recordEvidence(f, "SC1", ".state/evidence/one-fail.json", 1);
    await recordEvidence(f, "SC2", ".state/evidence/two.json");

    const { exit, briefs } = await render(
      f,
      values(f, { assignmentPath: undefined, cycle: "1" })
    );

    assert.equal(exit, 0);
    assert.ok(
      (briefs[0] ?? "").includes(
        `${CHECKS_PASSED_SENTENCE}: SC2 .state/evidence/two.json. For a claim`
      ),
      briefs[0]
    );
    assert.equal((briefs[0] ?? "").includes("SC1"), false);
    assert.equal((briefs[0] ?? "").includes("one-pass"), false);
  } finally {
    f.cleanup();
  }
});

test("a lane continuation takes the next names in its own lane directory only", async () => {
  const f = sessionFixture({ memory: true });

  try {
    await reopenedCycle(f, {
      ...ASSIGNMENT,
      lanes: [
        { claims: ["A1"], resources: [] },
        { claims: ["A2"], resources: [] },
      ],
    });

    put(f, "verification/2/lane-1/report.txt", "# Lane 1");
    put(f, "verification/2/lane-1/claims.json", "{}");

    const { exit, out, briefs } = await render(f, values(f));

    assert.equal(exit, 0, out.summary);
    assert.equal(briefs.length, 2);

    const lane = (number: number) => cycleDir(f, `lane-${number}`);

    assert.ok((briefs[0] ?? "").includes(`${lane(1)}/report-2.txt`), briefs[0]);
    assert.ok(
      (briefs[0] ?? "").includes(`${lane(1)}/claims-2.json`),
      briefs[0]
    );
    assert.ok((briefs[1] ?? "").includes(`${lane(2)}/report.txt`), briefs[1]);
    assert.ok((briefs[1] ?? "").includes(`${lane(2)}/claims.json`), briefs[1]);
  } finally {
    f.cleanup();
  }
});

test("a standalone call without an integration passes checkoutPath, base and cycle, and testEdits defaults to false", async () => {
  const f = sessionFixture({ memory: true });

  try {
    for (const missing of ["checkoutPath", "base", "cycle"]) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- each refusal leaves the session unchanged for the next
      const { exit, out } = await render(
        f,
        values(f, { assignmentPath: undefined, [missing]: undefined })
      );

      assert.equal(exit, 1, missing);
      assert.match(out.summary, new RegExp(`Missing value ${missing}`, "u"));
      assert.match(out.summary, /an open integration supplies no default/u);
    }

    assert.equal(fs.existsSync(path.join(f.session, "verification")), false);

    const plain = await render(f, values(f, { assignmentPath: undefined }));

    assert.match(plain.briefs[0] ?? "", /Edit no tests and add no checks/u);

    const edits = await render(
      f,
      values(f, { assignmentPath: undefined, testEdits: true })
    );

    assert.doesNotMatch(
      edits.briefs[0] ?? "",
      /Edit no tests and add no checks/u
    );
    assert.match(edits.briefs[0] ?? "", /gap-filling tests/u);
  } finally {
    f.cleanup();
  }
});
