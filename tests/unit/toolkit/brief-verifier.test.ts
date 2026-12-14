import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import type { JsonObject } from "../../../skills/dispatch/scripts/lib/json.ts";
import { main } from "../../../skills/dispatch/scripts/toolkit/cli.ts";
import { appendRecords } from "../../../skills/dispatch/scripts/toolkit/ledger.ts";
import {
  defined,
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
  "- None.",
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

test("a re-check refuses --init-assignment because the cycle already holds its assignment", async () => {
  const f = sessionFixture({ memory: true });

  try {
    await reopenedCycle(f);

    const { exit, out } = await render(
      f,
      values(f, { assignmentPath: undefined }),
      ["--init-assignment"]
    );

    assert.equal(exit, 1);
    assert.match(out.summary, /assignment\.json already exists/u);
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
      claim: "first works",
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

test("a brief without checks passed or without evidence names no evidence file", async () => {
  const f = sessionFixture({ memory: true });

  try {
    const bare = values(f, { assignmentPath: undefined, cycle: "1" });
    const none = await render(f, bare);

    assert.equal(none.exit, 0);
    assert.ok(
      (none.briefs[0] ?? "").includes(`${CHECKS_PASSED_SENTENCE}. For a claim`)
    );

    await recordEvidence(f, "SC1", ".state/evidence/one.json");

    const other = await render(f, {
      ...bare,
      focus: "Re-check the proof. Run the baseline.",
    });

    assert.equal(other.exit, 0);
    assert.ok(
      (other.briefs[0] ?? "").includes(`${CHECKS_PASSED_SENTENCE}. For a claim`)
    );
    assert.equal((other.briefs[0] ?? "").includes("one.json"), false);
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
