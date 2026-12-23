import assert from "node:assert/strict";
import { describe, test } from "node:test";

import type { JsonObject } from "../../../skills/dispatch/scripts/lib/json.ts";
import {
  cleanupRequiredPaths,
  cleanupScope,
  isCleanupOwned,
  testTouchedPaths,
} from "../../../skills/dispatch/scripts/toolkit/cleanup-scope.ts";
import {
  criterionStatusCounts,
  criterionStatuses,
  verifiedStage,
} from "../../../skills/dispatch/scripts/toolkit/evidence.ts";
import {
  gitPaths,
  gitOk,
  gitRaw,
} from "../../../skills/dispatch/scripts/toolkit/git.ts";
import type { GitDeps } from "../../../skills/dispatch/scripts/toolkit/git.ts";
import type { Check } from "../../../skills/dispatch/scripts/toolkit/plan-view.ts";
import {
  isKind,
  movesTree,
} from "../../../skills/dispatch/scripts/toolkit/records.ts";
import { unaddressedRequiredFixes } from "../../../skills/dispatch/scripts/toolkit/verification-state.ts";
import { defined } from "../../helpers/guards.ts";
import { ledgerRow } from "./helpers/ledger-row.ts";

const toolFold = (data: JsonObject[]) => ({
  records: data.map((entry, index) =>
    ledgerRow({
      seq: index + 1,
      key: `ev-${index}`,
      at: "",
      kind: "evidence",
      by: "tool",
      data: entry,
    })
  ),
  lastSeq: data.length,
});

const manual = (criterion: string, quote: string, file: string) => ({
  kind: "manual-complete" as const,
  by: "user",
  quote,
  data: { criterion, evidence: file, tree: "head-tree" },
});

const evidence = (command: string, patch: JsonObject = {}) => ({
  command,
  tree: "head-tree",
  clean: true,
  before: "head-tree",
  after: "head-tree",
  exit: 0,
  path: `evidence/${command}.md`,
  ...patch,
});

const ledgerFold = (
  input: {
    kind: "evidence" | "manual-complete" | "waiver" | "ruling";
    data: JsonObject;
    by?: string;
    quote?: string;
  }[]
) => ({
  records: input.map((record, index) =>
    ledgerRow({
      seq: index + 1,
      key: `key-${index}`,
      at: "",
      by: record.by ?? "tool",
      kind: record.kind,
      data: record.data,
      ...(record.quote !== undefined && { quote: record.quote }),
    })
  ),
  lastSeq: input.length,
});

const waiver = (data: JsonObject, quote = "waiver quote") => ({
  kind: "waiver" as const,
  by: "user",
  quote,
  data,
});

const HEAD = { headTree: "head-tree", testedTree: "head-tree" };

describe("command evidence states", () => {
  test("a command passes only when its latest run is a clean, unmutated pass on the current tree", () => {
    const checks: Check[] = [
      { criterion: "SC1", commands: ["node a"], evidenceClass: "check" },
    ];

    const good = {
      command: "node a",
      tree: "tree",
      clean: true,
      before: "tree",
      after: "tree",
      exit: 0,
      path: "sc1.json",
    };

    const fail = { ...good, exit: 1, path: "sc1-fail.json" };
    const trees = { headTree: "tree", testedTree: "tree" };

    const observe = (records: JsonObject[], current = trees) => {
      const f = toolFold(records);

      return {
        status: defined(criterionStatuses(f, checks, current)[0]),
        verified: verifiedStage(f, checks, current),
      };
    };

    assert.equal(observe([good]).status.state, "verified");

    for (const patch of [
      { tree: "old" },
      { clean: false },
      { after: "other" },
      { exit: 1 },
      { command: "node other" },
    ]) {
      assert.equal(
        observe([{ ...good, ...patch }]).status.state,
        "missing",
        JSON.stringify(patch)
      );
    }

    assert.equal(
      observe([good], { ...trees, testedTree: "dirty" }).status.state,
      "missing"
    );
    assert.equal(observe([fail, good]).status.state, "verified");
    assert.deepEqual(observe([good, fail]), {
      status: { criterion: "SC1", state: "missing", commands: ["node a"] },
      verified: false,
    });
    assert.deepEqual(observe([good, fail, good]), {
      status: { criterion: "SC1", state: "verified", evidence: "sc1.json" },
      verified: true,
    });
    assert.equal(observe([fail, good, fail]).status.state, "missing");
    assert.equal(
      observe([good, { ...good, clean: false }]).status.state,
      "missing"
    );
    assert.equal(
      observe([good, { ...good, after: "other" }]).status.state,
      "missing"
    );
  });

  test("a row is verified when every command passed, and a pass of one command excuses no other", () => {
    const contract: Check = {
      criterion: "contract",
      commands: ["node a", "node b"],
      evidenceClass: "contract",
    };

    const state = (records: JsonObject[]) =>
      defined(criterionStatuses(toolFold(records), [contract], HEAD)[0]);

    assert.deepEqual(state([evidence("node a"), evidence("node b")]), {
      criterion: "contract",
      state: "verified",
      evidence: "evidence/node a.md, evidence/node b.md",
    });
    assert.deepEqual(state([evidence("node a")]), {
      criterion: "contract",
      state: "missing",
      commands: ["node b"],
    });
    assert.deepEqual(state([evidence("node a", { tree: "old-tree" })]), {
      criterion: "contract",
      state: "missing",
      commands: ["node a", "node b"],
    });
    assert.deepEqual(
      state([evidence("node a"), evidence("node b", { exit: 2 })]),
      { criterion: "contract", state: "missing", commands: ["node b"] }
    );
  });

  test("a waiver names one command, passes the row beside a pass, and excuses no other command", () => {
    const contract: Check = {
      criterion: "contract",
      commands: ["node a", "node b"],
      evidenceClass: "contract",
    };

    const rows = (records: Parameters<typeof ledgerFold>[0]) =>
      defined(criterionStatuses(ledgerFold(records), [contract], HEAD)[0]);

    const waivedB = waiver({ command: "node b", reason: "known flake" });

    // A waived failing command passes the row, which reads waived with the command's decision.
    assert.deepEqual(
      rows([
        { kind: "evidence", data: evidence("node a") },
        { kind: "evidence", data: evidence("node b", { exit: 1 }) },
        waivedB,
      ]),
      {
        criterion: "contract",
        state: "waived",
        waived: [
          {
            command: "node b",
            seq: 3,
            quote: "waiver quote",
            reason: "known flake",
          },
        ],
      }
    );

    // The waiver excuses the command, but the stage reads verified only on passes.
    assert.equal(
      verifiedStage(
        ledgerFold([{ kind: "evidence", data: evidence("node a") }, waivedB]),
        [contract],
        HEAD
      ),
      false
    );

    // A second command that fails after the waiver stays unexcused.
    const blocked = rows([
      { kind: "evidence", data: evidence("node a", { exit: 1 }) },
      { kind: "evidence", data: evidence("node b", { exit: 1 }) },
      waivedB,
    ]);

    assert.equal(blocked.state, "missing");
    assert.deepEqual(blocked.commands, ["node a"]);
    // The blocked row still names the waived command, so no report reads it as run.
    assert.deepEqual(
      blocked.waived?.map(({ command }) => command),
      ["node b"]
    );

    // A pass outranks a waiver of the same command.
    assert.equal(
      rows([
        { kind: "evidence", data: evidence("node a") },
        { kind: "evidence", data: evidence("node b") },
        waivedB,
      ]).state,
      "verified"
    );

    // A waiver binds no tree, so it holds on a moved tree and with no checkout.
    assert.equal(
      defined(
        criterionStatuses(
          ledgerFold([{ kind: "evidence", data: evidence("node a") }, waivedB]),
          [contract],
          { headTree: "later-tree", testedTree: "later-tree" }
        )[0]
      ).commands?.join(","),
      "node a"
    );

    // A changed command text is another command, and a waiver of a criterion ID excuses no command.
    assert.equal(
      rows([
        { kind: "evidence", data: evidence("node a") },
        waiver({ command: "node b --verbose", reason: "x" }),
        waiver({ criterion: "contract", reason: "stored by an older toolkit" }),
      ]).state,
      "missing"
    );
  });

  test("criterion statuses resolve manual, waiver and contract precedence over stale evidence", () => {
    const checks: Check[] = [
      {
        criterion: "verified",
        commands: ["node verify.ts"],
        evidenceClass: "check",
      },
      { criterion: "manual", commands: [], evidenceClass: "review" },
      { criterion: "manual-only", commands: [], evidenceClass: "review" },
      { criterion: "waived", commands: [], evidenceClass: "review" },
      { criterion: "review-tool", commands: [], evidenceClass: "review" },
      {
        criterion: "failed",
        commands: ["node fail.ts"],
        evidenceClass: "check",
      },
      {
        criterion: "mutated",
        commands: ["node mutate.ts"],
        evidenceClass: "check",
      },
      {
        criterion: "older-tree",
        commands: ["node old.ts"],
        evidenceClass: "check",
      },
      {
        criterion: "dirty-checkout",
        commands: ["node dirty.ts"],
        evidenceClass: "check",
      },
      {
        criterion: "check-manual",
        commands: ["node unrun.ts"],
        evidenceClass: "check",
      },
      {
        criterion: "contract",
        commands: ["node verify.ts", "node fail.ts"],
        evidenceClass: "contract",
      },
    ];

    const rows = criterionStatuses(
      ledgerFold([
        { kind: "evidence", data: evidence("node verify.ts") },
        manual("verified", "manual quote", "manual/proof.md"),
        manual("manual", "manual quote", "manual/path.md"),
        waiver({ criterion: "manual", reason: "waiver reason" }),
        manual("manual-only", "manual only quote", "manual/only.md"),
        waiver(
          { criterion: "waived", reason: "approved exception" },
          "waived quote"
        ),
        { kind: "evidence", data: evidence("node fail.ts", { exit: 1 }) },
        {
          kind: "evidence",
          data: evidence("node mutate.ts", { after: "other-tree" }),
        },
        {
          kind: "evidence",
          data: evidence("node old.ts", { tree: "old-tree" }),
        },
        { kind: "evidence", data: evidence("node dirty.ts") },
        manual("check-manual", "check manual quote", "manual/check.md"),
      ]),
      checks,
      HEAD
    );

    const byCriterion = new Map(rows.map((row) => [row.criterion, row]));

    assert.deepEqual(
      [...byCriterion].map(([criterion, row]) => [criterion, row.state]),
      [
        ["verified", "verified"],
        ["manual", "manual"],
        ["manual-only", "manual"],
        ["waived", "waived"],
        ["review-tool", "missing"],
        ["failed", "missing"],
        ["mutated", "missing"],
        ["older-tree", "missing"],
        ["dirty-checkout", "verified"],
        ["check-manual", "manual"],
        ["contract", "missing"],
      ]
    );
    assert.equal(
      byCriterion.get("verified")?.evidence,
      "evidence/node verify.ts.md"
    );
    assert.deepEqual(
      {
        seq: byCriterion.get("check-manual")?.seq,
        quote: byCriterion.get("check-manual")?.quote,
        evidence: byCriterion.get("check-manual")?.evidence,
      },
      { seq: 11, quote: "check manual quote", evidence: "manual/check.md" }
    );
    assert.deepEqual(
      {
        seq: byCriterion.get("waived")?.seq,
        quote: byCriterion.get("waived")?.quote,
        reason: byCriterion.get("waived")?.reason,
      },
      { seq: 6, quote: "waived quote", reason: "approved exception" }
    );
    assert.deepEqual(byCriterion.get("contract")?.commands, ["node fail.ts"]);

    // Without a readable checkout no command passes, but a criterion waiver and a stored manual-complete still read.
    const withoutIntegration = criterionStatuses(
      ledgerFold([
        { kind: "evidence", data: evidence("node verify.ts") },
        waiver({ criterion: "waived", reason: "approved exception" }),
        waiver({ command: "node verify.ts", reason: "known" }),
      ]),
      checks,
      null
    );

    assert.deepEqual(
      withoutIntegration.map(({ criterion, state }) => [criterion, state]),
      [
        ["verified", "waived"],
        ["manual", "missing"],
        ["manual-only", "missing"],
        ["waived", "waived"],
        ["review-tool", "missing"],
        ["failed", "missing"],
        ["mutated", "missing"],
        ["older-tree", "missing"],
        ["dirty-checkout", "missing"],
        ["check-manual", "missing"],
        ["contract", "missing"],
      ]
    );

    const dirtyCheckout = criterionStatuses(
      ledgerFold([{ kind: "evidence", data: evidence("node dirty.ts") }]),
      [defined(checks[8])],
      { headTree: "head-tree", testedTree: "dirty-tree" }
    );

    assert.equal(dirtyCheckout[0]?.state, "missing");
  });

  test("a stored manual-complete on contract no longer completes the row", () => {
    const contract: Check = {
      criterion: "contract",
      commands: ["node a"],
      evidenceClass: "contract",
    };

    const status = defined(
      criterionStatuses(
        ledgerFold([
          {
            kind: "manual-complete",
            by: "user",
            quote: "contract manual quote",
            data: {
              criterion: "contract",
              evidence: "manual/contract.md",
              tree: "head-tree",
            },
          },
        ]),
        [contract],
        HEAD
      )[0]
    );

    assert.deepEqual(status, {
      criterion: "contract",
      state: "missing",
      commands: ["node a"],
    });
  });
});

// SECTION: manual-complete tree binding

const REVIEW_CHECK: Check = {
  criterion: "SC1",
  commands: [],
  evidenceClass: "review",
};

const manualRow = (seq: number, tree?: string) =>
  ledgerRow({
    seq,
    key: `manual-${seq}`,
    at: "",
    by: "user",
    quote: "judged",
    kind: "manual-complete",
    data: {
      criterion: "SC1",
      evidence: "read it",
      ...(tree !== undefined && { tree }),
    },
  });

const integrateRow = (seq: number, phase: string) => {
  const row = ledgerRow({
    seq,
    key: `integrate-${seq}`,
    at: "",
    by: "tool",
    kind: "integrate",
    data: { phase },
  });

  assert.ok(isKind(row, "integrate"));

  return row;
};

const reviewStatus = (
  records: ReturnType<typeof ledgerRow>[],
  current: { headTree: string; testedTree: string } | null
) =>
  defined(
    criterionStatuses(
      { records, lastSeq: records.length },
      [REVIEW_CHECK],
      current
    )[0]
  );

const missing = (
  records: ReturnType<typeof ledgerRow>[],
  current: { headTree: string; testedTree: string }
) => reviewStatus(records, current).state;

describe("manual-complete tree binding", () => {
  test("a manual-complete is credited on the clean head tree it names", () => {
    const status = reviewStatus([manualRow(1, "T1")], {
      headTree: "T1",
      testedTree: "T1",
    });

    assert.deepEqual(
      { state: status.state, seq: status.seq, quote: status.quote },
      { state: "manual", seq: 1, quote: "judged" }
    );
  });

  test("a manual-complete is not credited on a dirty checkout, a moved head tree or without a stored tree", () => {
    // Uncommitted work changes the tested tree only.
    assert.equal(
      missing([manualRow(1, "T1")], { headTree: "T1", testedTree: "dirty" }),
      "missing"
    );

    // A later commit or a sync moves the head tree.
    assert.equal(
      missing([manualRow(1, "T1")], { headTree: "T2", testedTree: "T2" }),
      "missing"
    );

    // A record without a tree never counts while a checkout is readable.
    assert.equal(
      missing([manualRow(1)], { headTree: "T1", testedTree: "T1" }),
      "missing"
    );
  });

  test("a manual-complete on another tree does not hide the one that binds", () => {
    const records = [manualRow(1, "T1"), manualRow(2, "T2")];

    assert.equal(
      reviewStatus(records, { headTree: "T1", testedTree: "T1" }).seq,
      1
    );
    assert.equal(
      reviewStatus(records, { headTree: "T2", testedTree: "T2" }).seq,
      2
    );
  });

  test("without a checkout a manual-complete keeps its credit through steps that leave the tree and after an earlier tree-moving one", () => {
    const records = [
      integrateRow(1, "done"),
      manualRow(2),
      integrateRow(3, "verification-recheck"),
      integrateRow(4, "final-integration"),
      integrateRow(5, "closed"),
    ];

    assert.equal(reviewStatus(records, null).state, "manual");
  });

  test("without a checkout a manual-complete loses its credit after a tree-moving step", () => {
    for (const phase of [
      "started",
      "conflict",
      "committed",
      "synced",
      "test-cleanup",
    ]) {
      assert.equal(
        reviewStatus([manualRow(1), integrateRow(2, phase)], null).state,
        "missing",
        phase
      );
    }

    assert.equal(movesTree(integrateRow(1, "verification")), false);
  });
});

test("gitPaths preserves leading whitespace on NUL-delimited filenames", async () => {
  const calls: { stdin?: string }[] = [];

  const deps: Parameters<typeof gitPaths>[0] = {
    // eslint-disable-next-line typescript/promise-function-async -- mock returns a Promise; async would require a no-op await
    run: (_argv, opts) => {
      calls.push(opts);

      return Promise.resolve({
        exit: 0,
        stdout: " foo.ts\0src/two.ts\0",
        stderr: "",
      });
    },
  };

  const paths = await gitPaths(deps, ".", [
    "diff",
    "--name-only",
    "--no-renames",
    "-z",
  ]);

  assert.deepEqual(paths, [" foo.ts", "src/two.ts"]);
  assert.equal("stdin" in defined(calls[0]), false);
  assert.equal(
    await gitRaw(
      deps,
      ".",
      ["update-index", "-z", "--index-info"],
      undefined,
      "payload\0"
    ),
    " foo.ts\0src/two.ts\0"
  );
  assert.equal(defined(calls[1]).stdin, "payload\0");
  assert.equal(
    await gitOk(deps, ".", ["diff", "--name-only", "-z"]),
    "foo.ts\0src/two.ts\0"
  );

  const scope = cleanupScope({
    criteria: [],
    tasks: [],
    testPaths: ["foo.ts", "checks/"],
  });

  assert.equal(isCleanupOwned(" foo.ts", scope), false);
  assert.equal(isCleanupOwned("checks/sub/step.ts", scope), true);
});

/** One plan with a `check` task, an `inspect` task, a `review` task and declared `Test paths:`. */
const scopePlan = {
  criteria: [
    { id: "SC1", evidence: "check" as const },
    { id: "SC2", evidence: "inspect" as const },
    { id: "SC3", evidence: "review" as const },
  ],
  tasks: [
    {
      criteria: ["SC1"],
      paths: ["src/one.ts", "docs/pinned.md", "docs/spec/"],
    },
    { criteria: ["SC2"], paths: ["docs/inspected.md"] },
    { criteria: ["SC3"], paths: ["docs/manual.md"] },
  ],
  testPaths: ["tests/one.test.ts", "docs/proof.md", "checks/declared"],
};

const scope = cleanupScope(scopePlan);

describe("cleanup path classification", () => {
  test("an empty diff needs no cleanup", () => {
    assert.deepEqual(cleanupRequiredPaths([], scope), []);
  });

  test("docs that no test path or check task pins are skipped", () => {
    assert.deepEqual(
      cleanupRequiredPaths(
        [
          "README.md",
          "docs/guide.MD",
          "notes.txt",
          "docs/inspected.md",
          "docs/manual.md",
          "a.rst",
        ],
        scope
      ),
      []
    );
  });

  test("code, contract and extensionless paths need cleanup", () => {
    assert.deepEqual(
      cleanupRequiredPaths(
        ["src/other.ts", "schema.json", "LICENSE", "docs/guide.md"],
        scope
      ),
      ["src/other.ts", "schema.json", "LICENSE"]
    );
  });

  test("a doc of a task that owns a check criterion is contract", () => {
    assert.deepEqual(
      cleanupRequiredPaths(["docs/pinned.md", "docs/spec/deep/page.md"], scope),
      ["docs/pinned.md", "docs/spec/deep/page.md"]
    );
  });

  test("Windows separators classify like forward slashes", () => {
    assert.deepEqual(
      cleanupRequiredPaths(
        [
          String.raw`docs\spec\page.md`,
          String.raw`tests\notes.md`,
          String.raw`docs\guide.md`,
        ],
        scope
      ),
      [String.raw`docs\spec\page.md`, String.raw`tests\notes.md`]
    );
  });
});

describe("test-touched paths", () => {
  test("test, support and declared Test paths are touched; code and docs are not", () => {
    assert.deepEqual(
      testTouchedPaths(
        [
          "src/one.ts",
          "src/one.test.ts",
          "tests/fixtures/input.md",
          "helpers/notes.md",
          "docs/proof.md",
          "checks/declared/case.json",
          "docs/guide.md",
          String.raw`tests\notes.md`,
        ],
        scope
      ),
      [
        "src/one.test.ts",
        "tests/fixtures/input.md",
        "helpers/notes.md",
        "docs/proof.md",
        "checks/declared/case.json",
        String.raw`tests\notes.md`,
      ]
    );
  });

  test("a code-only or empty diff touches no test path while cleanupRequiredPaths keeps the code path", () => {
    assert.deepEqual(testTouchedPaths(["src/other.ts"], scope), []);
    assert.deepEqual(testTouchedPaths([], scope), []);
    assert.deepEqual(cleanupRequiredPaths(["src/other.ts"], scope), [
      "src/other.ts",
    ]);
  });
});

describe("late fix required paths", () => {
  const lateScope = cleanupScope({
    criteria: [
      { id: "SC1", evidence: "check" as const },
      { id: "SC2", evidence: "inspect" as const },
      { id: "SC3", evidence: "review" as const },
    ],
    tasks: [
      { criteria: ["SC1"], paths: ["src/one.ts", "docs/pinned.md"] },
      { criteria: ["SC2"], paths: ["docs/inspected.md"] },
      { criteria: ["SC3"], paths: ["docs/manual.md"] },
    ],
    testPaths: ["tests/one.test.ts"],
  });

  const FIX = "f".repeat(40);

  // One unaddressed late fix whose commit changes `files`.
  const requiredFor = async (files: readonly string[]) => {
    const fold = {
      records: [
        { phase: "opened" },
        { phase: "verification", cycle: 1, outcome: "proved", open: [] },
        { phase: "fix", commit: FIX, reason: "late fix" },
      ].map((data, index) =>
        ledgerRow({
          seq: index + 1,
          key: `k${index + 1}`,
          at: "2026-11-29T00:00:00.000Z",
          kind: "integrate",
          by: "orchestrator",
          data,
        })
      ),
      lastSeq: 3,
    };

    const git: GitDeps = {
      // oxlint-disable-next-line eslint/require-await -- GitDeps requires a Promise return; the fake answers diff-tree alone
      run: async (argv) => {
        assert.ok(argv.includes("diff-tree") && argv.includes(FIX));

        return {
          exit: 0,
          stdout: files.map((file) => `${file}\0`).join(""),
          stderr: "",
        };
      },
    };

    const fixes = await unaddressedRequiredFixes(git, "/repo", fold, lateScope);

    return fixes.flatMap((fix) => fix.paths);
  };

  test("an empty commit needs no re-check", async () => {
    assert.deepEqual(await requiredFor([]), []);
  });

  test("declared code, declared test paths and the docs of a check task are required", async () => {
    assert.deepEqual(
      await requiredFor(["src/one.ts", "tests/one.test.ts", "docs/pinned.md"]),
      ["src/one.ts", "tests/one.test.ts", "docs/pinned.md"]
    );
  });

  test("a declared doc that only an inspect or review task owns is exempt", async () => {
    assert.deepEqual(
      await requiredFor(["docs/manual.md", "docs/inspected.md"]),
      []
    );
  });

  test("an undeclared doc is required, so behaviour-bearing markdown never slips through", async () => {
    assert.deepEqual(
      await requiredFor([
        "docs/manual.md",
        "docs/inspected.md",
        "docs/undeclared.md",
        "skills/new/SKILL.md",
      ]),
      ["docs/undeclared.md", "skills/new/SKILL.md"]
    );
  });

  test("an undeclared code path is required once", async () => {
    assert.deepEqual(await requiredFor(["src/other.ts"]), ["src/other.ts"]);
  });
});

const ruling = (patch: JsonObject = {}) => ({
  kind: "ruling" as const,
  by: "orchestrator",
  data: {
    subject: "inspection:SC1",
    ruling: "met",
    rationale: "read evidence/sc1.md",
    tree: "head-tree",
    ...patch,
  },
});

describe("inspection evidence", () => {
  const inspectCheck: Check = {
    criterion: "SC1",
    commands: [],
    evidenceClass: "inspect",
  };

  const reviewCheck: Check = { ...inspectCheck, evidenceClass: "review" };
  const head = { headTree: "head-tree", testedTree: "head-tree" };

  const statusOf = (
    rows: Parameters<typeof ledgerFold>[0],
    check: Check = inspectCheck,
    current: typeof head | null = head
  ) => defined(criterionStatuses(ledgerFold(rows), [check], current)[0]);

  test("a ruling on the current tree reads as inspected with its rationale", () => {
    assert.deepEqual(statusOf([ruling()]), {
      criterion: "SC1",
      state: "inspected",
      seq: 1,
      evidence: "read evidence/sc1.md",
    });
  });

  test("an inspect criterion without a ruling reads as missing", () => {
    assert.deepEqual(statusOf([]), { criterion: "SC1", state: "missing" });
  });

  test("a ruling on an older tree reads as missing and asks for re-inspection", () => {
    assert.deepEqual(statusOf([ruling({ tree: "old-tree" })]), {
      criterion: "SC1",
      state: "missing",
      reason: "re-inspect",
    });
  });

  test("a ruling without a stored tree, or on a dirty checkout, reads as missing and asks for re-inspection", () => {
    const { tree: _tree, ...noTree } = ruling().data;

    assert.equal(
      statusOf([{ ...ruling(), data: noTree }]).reason,
      "re-inspect"
    );
    assert.equal(
      statusOf([ruling()], inspectCheck, {
        headTree: "head-tree",
        testedTree: "dirty-tree",
      }).reason,
      "re-inspect"
    );
    assert.equal(statusOf([ruling()], inspectCheck, null).state, "missing");
  });

  test("the ruling on the current tree binds even after a later ruling on another tree", () => {
    assert.equal(
      statusOf([ruling({ tree: "old-tree" }), ruling()]).state,
      "inspected"
    );

    // Inspect one tree, inspect another, return to the first: the first ruling binds again.
    const returned = statusOf([ruling(), ruling({ tree: "old-tree" })]);

    assert.deepEqual(
      { state: returned.state, seq: returned.seq },
      { state: "inspected", seq: 1 }
    );
    assert.equal(
      statusOf([ruling({ tree: "a-tree" }), ruling({ tree: "old-tree" })])
        .reason,
      "re-inspect"
    );
  });

  test("a ruling for another subject or with another outcome never inspects", () => {
    assert.equal(
      statusOf([ruling({ subject: "inspection:SC2" })]).state,
      "missing"
    );
    assert.equal(statusOf([ruling({ ruling: "accepted" })]).state, "missing");
  });

  test("a preserved criterion reads as inspected on its ruling from an older tree", () => {
    const rows = ledgerFold([ruling({ tree: "old-tree" })]);

    const statusWith = (
      preserved?: ReadonlySet<string>,
      check: Check = inspectCheck
    ) => defined(criterionStatuses(rows, [check], head, preserved)[0]);

    assert.deepEqual(statusWith(new Set(["SC1"])), {
      criterion: "SC1",
      state: "inspected",
      seq: 1,
      evidence: "read evidence/sc1.md",
    });
    assert.equal(statusWith().reason, "re-inspect");
    assert.equal(statusWith(new Set(["SC2"])).reason, "re-inspect");

    // Preservation carries a ruling; it never creates one or widens the class.
    assert.equal(
      defined(
        criterionStatuses(
          ledgerFold([]),
          [inspectCheck],
          head,
          new Set(["SC1"])
        )[0]
      ).state,
      "missing"
    );
    assert.equal(statusWith(new Set(["SC1"]), reviewCheck).state, "missing");
  });

  test("a review criterion ignores an inspection ruling", () => {
    assert.equal(statusOf([ruling()], reviewCheck).state, "missing");
  });

  test("an inspect criterion takes no tool evidence and stays out of the verified stage", () => {
    const folded = ledgerFold([{ kind: "evidence", data: evidence("SC1") }]);

    assert.equal(
      defined(criterionStatuses(folded, [inspectCheck], head)[0]).state,
      "missing"
    );
    assert.equal(verifiedStage(folded, [inspectCheck], head), true);
  });

  test("status counts report inspected rows", () => {
    const counts = criterionStatusCounts([
      { criterion: "SC1", state: "inspected" },
      { criterion: "SC2", state: "missing" },
    ]);

    assert.deepEqual(counts, {
      verified: 0,
      inspected: 1,
      manual: 0,
      waived: 0,
      missing: 1,
    });
  });
});
