import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";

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
