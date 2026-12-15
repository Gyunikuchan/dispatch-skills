import assert from "node:assert/strict";
import { describe, test } from "node:test";

import type { JsonObject } from "../../../skills/dispatch/scripts/lib/json.ts";
import {
  criterionStatuses,
  criterionStatusCounts,
  eligibility,
  verifiedStage,
  cleanupEvidence,
  matchesDeclared,
  cleanupRequiredPaths,
  isDocPath,
  testTouchedPaths,
  unaddressedRequiredFixes,
  affectedCriteria,
} from "../../../skills/dispatch/scripts/toolkit/evidence.ts";
import {
  gitPaths,
  gitOk,
  gitRaw,
} from "../../../skills/dispatch/scripts/toolkit/git.ts";
import type { GitDeps } from "../../../skills/dispatch/scripts/toolkit/git.ts";
import type { Check } from "../../../skills/dispatch/scripts/toolkit/plan-view.ts";
import { defined } from "../../helpers/guards.ts";
import { ledgerRow } from "./helpers/ledger-row.ts";

const toolFold = (data: JsonObject[]) => ({
  records: data.map((entry, index) => ({
    seq: index + 1,
    key: `ev-${index}`,
    at: "",
    kind: "evidence" as const,
    by: "tool",
    data: entry,
  })),
  lastSeq: data.length,
});

const evidence = (criterion: string, patch: JsonObject = {}) => ({
  criterion,
  commandDigest: `digest-${criterion}`,
  tree: "head-tree",
  clean: true,
  before: "head-tree",
  after: "head-tree",
  exit: 0,
  path: `evidence/${criterion}.md`,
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
  records: input.map((record, index) => ({
    seq: index + 1,
    key: `key-${index}`,
    at: "",
    by: record.by ?? "tool",
    kind: record.kind,
    data: record.data,
    ...(record.quote !== undefined && { quote: record.quote }),
  })),
  lastSeq: input.length,
});

describe("evidence eligibility", () => {
  test("criterionStatuses enforces latest-record strict ordering for pass-fail-pass and fail-pass-fail", () => {
    const checks: Check[] = [
      {
        criterion: "SC1",
        commands: ["node a"],
        commandDigest: "digest",
        evidenceClass: "check",
      },
    ];

    const good = {
      criterion: "SC1",
      commandDigest: "digest",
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
        eligible: defined(eligibility(f, checks, current)[0]).state,
        verified: verifiedStage(f, checks, current),
      };
    };

    assert.equal(observe([good]).status.state, "verified");

    for (const patch of [
      { tree: "old" },
      { clean: false },
      { after: "other" },
      { exit: 1 },
      { commandDigest: "old" },
    ]) {
      assert.equal(observe([{ ...good, ...patch }]).eligible, "missing");
    }

    assert.equal(
      observe([good], { ...trees, testedTree: "dirty" }).eligible,
      "missing"
    );
    assert.equal(observe([fail, good]).eligible, "verified");
    assert.deepEqual(observe([good, fail]), {
      status: { criterion: "SC1", state: "missing" },
      eligible: "missing",
      verified: false,
    });
    assert.deepEqual(observe([good, fail, good]), {
      status: { criterion: "SC1", state: "verified", evidence: "sc1.json" },
      eligible: "verified",
      verified: true,
    });
    assert.deepEqual(observe([fail, good, fail]), {
      status: { criterion: "SC1", state: "missing" },
      eligible: "missing",
      verified: false,
    });
    assert.deepEqual(observe([good, { ...good, clean: false }]).status, {
      criterion: "SC1",
      state: "missing",
    });
    assert.deepEqual(observe([good, { ...good, after: "other" }]).status, {
      criterion: "SC1",
      state: "missing",
    });
  });

  test("criterion statuses resolve manual, waiver and contract precedence over stale evidence", () => {
    const checks: Check[] = [
      {
        criterion: "verified",
        commands: ["node verify.ts"],
        commandDigest: "digest-verified",
        evidenceClass: "check",
      },
      {
        criterion: "manual",
        commands: [],
        commandDigest: "digest-manual",
        evidenceClass: "review",
      },
      {
        criterion: "manual-only",
        commands: [],
        commandDigest: "digest-manual-only",
        evidenceClass: "review",
      },
      {
        criterion: "waived",
        commands: [],
        commandDigest: "digest-waived",
        evidenceClass: "review",
      },
      {
        criterion: "review-tool",
        commands: ["node review.ts"],
        commandDigest: "digest-review-tool",
        evidenceClass: "review",
      },
      {
        criterion: "failed",
        commands: ["node fail.ts"],
        commandDigest: "digest-failed",
        evidenceClass: "check",
      },
      {
        criterion: "mutated",
        commands: ["node mutate.ts"],
        commandDigest: "digest-mutated",
        evidenceClass: "check",
      },
      {
        criterion: "older-tree",
        commands: ["node old.ts"],
        commandDigest: "digest-older",
        evidenceClass: "check",
      },
      {
        criterion: "stale-command",
        commands: ["node stale.ts"],
        commandDigest: "digest-stale",
        evidenceClass: "check",
      },
      {
        criterion: "dirty-checkout",
        commands: ["node dirty.ts"],
        commandDigest: "digest-dirty",
        evidenceClass: "check",
      },
      {
        criterion: "contract",
        commands: [],
        commandDigest: "digest-contract",
        evidenceClass: "contract",
      },
    ];

    const rows = criterionStatuses(
      ledgerFold([
        { kind: "evidence", data: evidence("verified") },
        {
          kind: "manual-complete",
          by: "user",
          quote: "manual quote",
          data: { criterion: "verified", evidence: "manual/proof.md" },
        },
        {
          kind: "waiver",
          by: "user",
          quote: "waiver quote",
          data: { criterion: "verified", reason: "waived if needed" },
        },
        {
          kind: "manual-complete",
          by: "user",
          quote: "manual quote",
          data: { criterion: "manual", evidence: "manual/path.md" },
        },
        {
          kind: "waiver",
          by: "user",
          quote: "waiver quote",
          data: { criterion: "manual", reason: "waiver reason" },
        },
        {
          kind: "manual-complete",
          by: "user",
          quote: "manual only quote",
          data: { criterion: "manual-only", evidence: "manual/only.md" },
        },
        {
          kind: "waiver",
          by: "user",
          quote: "waived quote",
          data: { criterion: "waived", reason: "approved exception" },
        },
        { kind: "evidence", data: evidence("review-tool") },
        { kind: "evidence", data: evidence("failed", { exit: 1 }) },
        {
          kind: "evidence",
          data: evidence("mutated", { after: "other-tree" }),
        },
        {
          kind: "evidence",
          data: evidence("older-tree", { tree: "old-tree" }),
        },
        {
          kind: "evidence",
          data: evidence("stale-command", { commandDigest: "old-digest" }),
        },
        { kind: "evidence", data: evidence("dirty-checkout") },
        { kind: "evidence", data: evidence("contract") },
        {
          kind: "waiver",
          by: "user",
          quote: "contract exception",
          data: { criterion: "contract", reason: "no contract test" },
        },
      ]),
      checks,
      { headTree: "head-tree", testedTree: "head-tree" }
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
        ["stale-command", "missing"],
        ["dirty-checkout", "missing"],
        ["contract", "verified"],
      ]
    );
    assert.equal(byCriterion.get("verified")?.evidence, "evidence/verified.md");
    assert.deepEqual(
      {
        seq: byCriterion.get("manual")?.seq,
        quote: byCriterion.get("manual")?.quote,
        evidence: byCriterion.get("manual")?.evidence,
      },
      { seq: 4, quote: "manual quote", evidence: "manual/path.md" }
    );
    assert.deepEqual(
      {
        seq: byCriterion.get("manual-only")?.seq,
        quote: byCriterion.get("manual-only")?.quote,
        evidence: byCriterion.get("manual-only")?.evidence,
      },
      { seq: 6, quote: "manual only quote", evidence: "manual/only.md" }
    );
    assert.deepEqual(
      {
        seq: byCriterion.get("waived")?.seq,
        quote: byCriterion.get("waived")?.quote,
        reason: byCriterion.get("waived")?.reason,
      },
      { seq: 7, quote: "waived quote", reason: "approved exception" }
    );
    assert.equal(byCriterion.get("contract")?.evidence, "evidence/contract.md");

    const manualContract = criterionStatuses(
      ledgerFold([
        {
          kind: "manual-complete",
          by: "user",
          quote: "contract manual quote",
          data: { criterion: "contract", evidence: "manual/contract.md" },
        },
      ]),
      [defined(checks[10])],
      { headTree: "head-tree", testedTree: "head-tree" }
    );

    assert.deepEqual(
      {
        state: manualContract[0]?.state,
        quote: manualContract[0]?.quote,
        evidence: manualContract[0]?.evidence,
      },
      {
        state: "manual",
        quote: "contract manual quote",
        evidence: "manual/contract.md",
      }
    );
    assert.equal(
      criterionStatuses(ledgerFold([]), [defined(checks[10])], {
        headTree: "head-tree",
        testedTree: "head-tree",
      })[0]?.state,
      "missing"
    );

    const withoutIntegration = criterionStatuses(
      ledgerFold([
        { kind: "evidence", data: evidence("verified") },
        {
          kind: "manual-complete",
          by: "user",
          quote: "manual quote",
          data: { criterion: "manual", evidence: "manual/path.md" },
        },
        {
          kind: "waiver",
          by: "user",
          quote: "waived quote",
          data: { criterion: "waived", reason: "approved exception" },
        },
        {
          kind: "waiver",
          by: "user",
          quote: "contract exception",
          data: { criterion: "contract", reason: "no contract test" },
        },
      ]),
      checks,
      null
    );

    assert.deepEqual(
      withoutIntegration.map(({ criterion, state }) => [criterion, state]),
      [
        ["verified", "missing"],
        ["manual", "manual"],
        ["manual-only", "missing"],
        ["waived", "waived"],
        ["review-tool", "missing"],
        ["failed", "missing"],
        ["mutated", "missing"],
        ["older-tree", "missing"],
        ["stale-command", "missing"],
        ["dirty-checkout", "missing"],
        ["contract", "waived"],
      ]
    );

    const dirtyCheckout = criterionStatuses(
      ledgerFold([{ kind: "evidence", data: evidence("dirty-checkout") }]),
      [defined(checks[9])],
      { headTree: "head-tree", testedTree: "dirty-tree" }
    );

    assert.equal(dirtyCheckout[0]?.state, "missing");
  });
});

const patchedRow = (
  criterion: string,
  commandDigest: string,
  tree: string,
  patch = {}
) => ({
  criterion,
  commandDigest,
  tree,
  before: tree,
  after: tree,
  clean: true,
  exit: 0,
  path: `${criterion}.json`,
  ...patch,
});

const rowFold = (data: JsonObject[]) => ({
  lastSeq: data.length,
  // oxlint-disable-next-line eslint/no-shadow -- local fixture binding intentionally mirrors shared name
  records: data.map((data, i) => ({
    seq: i + 1,
    key: String(i),
    at: "",
    kind: "evidence" as const,
    by: "tool",
    data,
  })),
});

test("cleanup keeps pre-cleanup evidence only for removed criteria", () => {
  const checks: Check[] = [
    {
      criterion: "SC1",
      commands: ["step"],
      commandDigest: "one",
      evidenceClass: "check",
    },
    {
      criterion: "SC2",
      commands: ["kept"],
      commandDigest: "two",
      evidenceClass: "check",
    },
  ];

  const cleanup = {
    from: "source-commit",
    fromTree: "source",
    removed: ["SC1"],
    trees: { SC1: "source" },
  };

  const current = { headTree: "target", testedTree: "target" };

  const state = (
    rows: JsonObject[],
    binding: typeof cleanup | null = cleanup,
    tree = current
  ) =>
    criterionStatuses(rowFold(rows), checks, tree, binding)
      .map((s) => s.state)
      .join(",");

  const rows = [
    patchedRow("SC1", "one", "source"),
    patchedRow("SC2", "two", "target"),
  ];

  const [removed, kept] = criterionStatuses(
    rowFold(rows),
    checks,
    current,
    cleanup
  );

  assert.equal(defined(removed).state, "verified");
  assert.equal(defined(removed).evidence, "SC1.json");
  assert.match(
    defined(defined(removed).reason),
    /verified at source; tests removed in cleanup/u
  );
  assert.equal(defined(kept).state, "verified");
  assert.equal(defined(kept).reason, undefined);
  assert.equal(state(rows, null), "missing,verified");
  assert.equal(
    state([
      patchedRow("SC1", "one", "source"),
      patchedRow("SC2", "two", "source"),
    ]),
    "verified,missing"
  );

  for (const patch of [
    { exit: 1 },
    { after: "mutated" },
    { clean: false },
    { commandDigest: "stale" },
    { tree: "other" },
  ]) {
    assert.equal(
      state([patchedRow("SC1", "one", "source", patch), defined(rows[1])]),
      "missing,verified"
    );
  }

  assert.equal(
    state(rows, cleanup, { ...current, testedTree: "dirty" }),
    "verified,missing"
  );
});

const evidenceRow = (
  criterion: string,
  commandDigest: string,
  tree: string
) => ({
  criterion,
  commandDigest,
  tree,
  before: tree,
  after: tree,
  clean: true,
  exit: 0,
  path: `${criterion}.json`,
});

test("review evidence never qualifies on the current or cleanup tree", () => {
  const checks: Check[] = [
    {
      criterion: "SC1",
      commands: ["step"],
      commandDigest: "one",
      evidenceClass: "check",
    },
    {
      criterion: "SC2",
      commands: ["review"],
      commandDigest: "two",
      evidenceClass: "review",
    },
    {
      criterion: "contract",
      commands: [],
      commandDigest: "contract-digest",
      evidenceClass: "contract",
    },
  ];

  const records = [
    evidenceRow("SC1", "one", "source"),
    evidenceRow("SC2", "two", "source"),
    evidenceRow("contract", "contract-digest", "target"),
  ];

  const fold = {
    lastSeq: records.length,
    records: records.map((data, index) => ({
      seq: index + 1,
      key: String(index),
      at: "",
      kind: "evidence" as const,
      by: "tool",
      data,
    })),
  };

  const cleanup = {
    from: "source-commit",
    fromTree: "source",
    removed: ["SC1", "SC2"],
    trees: { SC1: "source", SC2: "source" },
  };

  const current = { headTree: "target", testedTree: "target" };

  assert.deepEqual(eligibility(fold, [defined(checks[1])], current), [
    { criterion: "SC2", state: "missing" },
  ]);
  assert.deepEqual(
    criterionStatuses(fold, checks, current, cleanup).map(
      ({ criterion, state }) => [criterion, state]
    ),
    [
      ["SC1", "verified"],
      ["SC2", "missing"],
      ["contract", "verified"],
    ]
  );
  assert.equal(verifiedStage(fold, checks, current, cleanup), true);
  assert.equal(
    eligibility(fold, [defined(checks[2])], {
      headTree: "target",
      testedTree: "dirty",
    })[0]?.state,
    "missing"
  );
});

const mkCheck = (criterion: string, commandDigest = `digest-${criterion}`) => ({
  criterion,
  commands: ["node test.ts"],
  commandDigest,
  evidenceClass: "check" as const,
});

const mkRow = (criterion: string, tree: string, patch: JsonObject = {}) => ({
  criterion,
  commandDigest: `digest-${criterion}`,
  tree,
  before: tree,
  after: tree,
  clean: true,
  exit: 0,
  path: `${criterion}.json`,
  ...patch,
});

const mkFold = (records: JsonObject[]) => ({
  lastSeq: records.length,
  records: records.map((data, index) => ({
    seq: index + 1,
    key: `k-${index}`,
    at: "",
    kind: "evidence" as const,
    by: "tool",
    data,
  })),
});

describe("cleanup evidence rule", () => {
  const criteria = [
    { id: "SC1", changes: ["src/one.ts"], tests: ["tests/one.test.ts"] },
    { id: "SC2", changes: ["src/two.ts"], tests: ["tests/two.test.ts"] },
  ];

  const checkRows = [mkCheck("SC1"), mkCheck("SC2")];

  test("cleanup evidence accepts an earlier tree when declared paths are unchanged", () => {
    const fold = mkFold([mkRow("SC1", "early-tree")]);

    const diffs = new Map([
      ["early-tree", ["src/two.ts", "tests/two.test.ts"]],
    ]);

    assert.deepEqual(
      cleanupEvidence(
        fold,
        checkRows,
        criteria,
        ["SC1"],
        "pre-cleanup-tree",
        diffs
      ),
      {
        ok: true,
        trees: { SC1: "early-tree" },
      }
    );
  });

  test("cleanup evidence is stale when a changes path changed", () => {
    const fold = mkFold([mkRow("SC1", "early-tree")]);
    const diffs = new Map([["early-tree", ["src/one.ts"]]]);
    assert.deepEqual(
      cleanupEvidence(
        fold,
        checkRows,
        criteria,
        ["SC1"],
        "pre-cleanup-tree",
        diffs
      ),
      {
        ok: false,
        stale: ["SC1"],
      }
    );
  });

  test("cleanup evidence is stale when a path under a declared directory changed", () => {
    const dirCriteria = [
      {
        id: "SC1",
        changes: ["skills/dispatch/references/"],
        tests: ["tests/one.test.ts"],
      },
      { id: "SC2", changes: ["skills/dispatch/references-other/"], tests: [] },
    ];

    const fold = mkFold([mkRow("SC1", "early-tree")]);

    const siblingOnly = new Map([
      ["early-tree", ["skills/dispatch/references-other/note.md"]],
    ]);

    assert.deepEqual(
      cleanupEvidence(
        fold,
        checkRows,
        dirCriteria,
        ["SC1"],
        "pre-cleanup-tree",
        siblingOnly
      ),
      {
        ok: true,
        trees: { SC1: "early-tree" },
      }
    );

    const underDir = new Map([
      ["early-tree", ["skills/dispatch/references/toolkit.md"]],
    ]);

    assert.deepEqual(
      cleanupEvidence(
        fold,
        checkRows,
        dirCriteria,
        ["SC1"],
        "pre-cleanup-tree",
        underDir
      ),
      {
        ok: false,
        stale: ["SC1"],
      }
    );
  });

  test("cleanup evidence is stale when an undeclared path changed", () => {
    const fold = mkFold([mkRow("SC1", "early-tree")]);
    const diffs = new Map([["early-tree", ["tests/helpers/shared.ts"]]]);
    assert.deepEqual(
      cleanupEvidence(
        fold,
        checkRows,
        criteria,
        ["SC1"],
        "pre-cleanup-tree",
        diffs
      ),
      {
        ok: false,
        stale: ["SC1"],
      }
    );
  });

  test("cleanup evidence is stale when later evidence failed", () => {
    const fold = mkFold([
      mkRow("SC1", "early-tree"),
      mkRow("SC1", "mid-tree", { exit: 1 }),
    ]);

    const diffs = new Map<string, string[]>([["early-tree", []]]);
    assert.deepEqual(
      cleanupEvidence(
        fold,
        checkRows,
        criteria,
        ["SC1"],
        "pre-cleanup-tree",
        diffs
      ),
      {
        ok: false,
        stale: ["SC1"],
      }
    );
  });

  test("cleanup evidence status names the evidence tree", () => {
    const fold = mkFold([
      mkRow("SC1", "early-tree"),
      mkRow("SC2", "target-tree"),
    ]);

    const binding = {
      from: "cleanup-base-commit",
      fromTree: "pre-cleanup-tree",
      removed: ["SC1"],
      trees: { SC1: "early-tree" },
    };

    const current = { headTree: "target-tree", testedTree: "target-tree" };
    const statuses = criterionStatuses(fold, checkRows, current, binding);
    assert.equal(defined(statuses[0]).state, "verified");
    assert.equal(
      defined(statuses[0]).reason,
      "verified at early-tree; tests removed in cleanup"
    );
    assert.equal(verifiedStage(fold, checkRows, current, binding), true);

    const missingTree = {
      from: "cleanup-base-commit",
      fromTree: "early-tree",
      removed: ["SC1"],
      trees: {},
    };

    assert.equal(
      defined(criterionStatuses(fold, checkRows, current, missingTree)[0])
        .state,
      "missing"
    );
    assert.equal(verifiedStage(fold, checkRows, current, missingTree), false);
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

    const spaceCriteria = [
      { id: "SC1", changes: ["src/one.ts"], tests: ["tests/one.test.ts"] },
      { id: "SC2", changes: ["foo.ts", "src/two.ts"], tests: [] },
    ];

    assert.equal(matchesDeclared(" foo.ts", ["foo.ts"]), false);
    assert.equal(matchesDeclared("tests/sub/step.test.ts", ["tests/"]), true);
    assert.deepEqual(
      cleanupEvidence(
        mkFold([mkRow("SC1", "early-tree")]),
        checkRows,
        spaceCriteria,
        ["SC1"],
        "pre-cleanup-tree",
        new Map([["early-tree", paths]])
      ),
      {
        ok: false,
        stale: ["SC1"],
      }
    );
  });
});

describe("cleanup path classification", () => {
  const criteria = [
    {
      id: "SC1",
      changes: ["src/one.ts", "docs/pinned.md", "docs/spec/"],
      tests: ["tests/one.test.ts", "docs/proof.md"],
      evidence: "check" as const,
    },
    {
      id: "SC2",
      changes: ["docs/manual.md"],
      tests: [],
      evidence: "review" as const,
    },
    {
      id: "SC3",
      changes: ["docs/untyped.md"],
      tests: [],
      evidence: null,
    },
  ];

  test("an empty diff needs no cleanup", () => {
    assert.deepEqual(cleanupRequiredPaths([], criteria), []);
  });

  test("doc paths no test or automated criterion pins are skipped", () => {
    assert.deepEqual(
      cleanupRequiredPaths(
        ["README.md", "docs/guide.MD", "notes.txt", "docs/manual.md", "a.rst"],
        criteria
      ),
      []
    );
  });

  test("code, contract and extensionless paths need cleanup", () => {
    assert.deepEqual(
      cleanupRequiredPaths(
        ["src/other.ts", "schema.json", "LICENSE", "docs/guide.md"],
        criteria
      ),
      ["src/other.ts", "schema.json", "LICENSE"]
    );
  });

  test("a doc that is a test path, a support path or a declared test is cleanup", () => {
    assert.deepEqual(
      cleanupRequiredPaths(
        ["tests/fixtures/input.md", "helpers/notes.md", "docs/proof.md"],
        criteria
      ),
      ["tests/fixtures/input.md", "helpers/notes.md", "docs/proof.md"]
    );
  });

  test("a doc pinned by an automated criterion is contract, even untyped", () => {
    assert.deepEqual(
      cleanupRequiredPaths(
        ["docs/pinned.md", "docs/spec/deep/page.md", "docs/untyped.md"],
        criteria
      ),
      ["docs/pinned.md", "docs/spec/deep/page.md", "docs/untyped.md"]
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
        criteria
      ),
      [String.raw`docs\spec\page.md`, String.raw`tests\notes.md`]
    );
  });
});

describe("test-touched paths", () => {
  const criteria = [
    {
      tests: ["tests/one.test.ts", "docs/proof.md", "checks/declared"],
    },
  ];

  test("test, support and declared Tests paths are touched; code and docs are not", () => {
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
        criteria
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
    assert.deepEqual(testTouchedPaths(["src/other.ts"], criteria), []);
    assert.deepEqual(testTouchedPaths([], criteria), []);
    assert.deepEqual(
      cleanupRequiredPaths(
        ["src/other.ts"],
        [{ changes: [], tests: [], evidence: "check" as const }]
      ),
      ["src/other.ts"]
    );
  });

  test("isDocPath matches documentation extensions case-insensitively", () => {
    assert.equal(isDocPath("docs/guide.MD"), true);
    assert.equal(isDocPath(String.raw`docs\a.rst`), true);
    assert.equal(isDocPath("src/one.ts"), false);
  });
});

describe("late fix required paths", () => {
  const plan = {
    criteria: [
      {
        id: "SC1",
        changes: ["src/one.ts", "docs/pinned.md"],
        tests: ["tests/one.test.ts"],
        evidence: "check" as const,
      },
      {
        id: "SC2",
        changes: ["docs/manual.md"],
        tests: [],
        evidence: "review" as const,
      },
    ],
  };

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

    const fixes = await unaddressedRequiredFixes(git, "/repo", fold, plan);

    return fixes.flatMap((fix) => fix.paths);
  };

  test("an empty commit needs no re-check", async () => {
    assert.deepEqual(await requiredFor([]), []);
  });

  test("declared code, test and pinned doc paths are required", async () => {
    assert.deepEqual(
      await requiredFor(["src/one.ts", "tests/one.test.ts", "docs/pinned.md"]),
      ["src/one.ts", "tests/one.test.ts", "docs/pinned.md"]
    );
  });

  test("a declared doc that only a review criterion owns is exempt", async () => {
    assert.deepEqual(await requiredFor(["docs/manual.md"]), []);
  });

  test("an undeclared doc is required, so behaviour-bearing markdown never slips through", async () => {
    assert.deepEqual(
      await requiredFor([
        "docs/manual.md",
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

describe("affected criteria selection", () => {
  const criteria = [
    { id: "SC1", changes: ["src/one.ts"], tests: ["tests/one.test.ts"] },
    { id: "SC2", changes: ["src/two/", "src/shared.ts"], tests: [] },
    { id: "SC3", changes: ["src/shared.ts"], tests: [] },
  ];

  test("no changed path selects nothing and flags nothing", () => {
    assert.deepEqual(affectedCriteria([], criteria), {
      unmatched: [],
      ids: [],
    });
  });

  test("matched paths select only their criteria, by file or directory", () => {
    assert.deepEqual(
      affectedCriteria(["tests/one.test.ts", "src/two/deep/file.ts"], criteria),
      { unmatched: [], ids: ["SC1", "SC2"] }
    );
  });

  test("a path two criteria declare selects both", () => {
    assert.deepEqual(affectedCriteria(["src/shared.ts"], criteria), {
      unmatched: [],
      ids: ["SC2", "SC3"],
    });
  });

  test("an undeclared path is unmatched even beside matched ones", () => {
    assert.deepEqual(
      affectedCriteria(
        ["src/one.ts", "package.json", "src/twofold.ts"],
        criteria
      ),
      { unmatched: ["package.json", "src/twofold.ts"], ids: ["SC1"] }
    );
  });

  test("Windows separators match declared directories", () => {
    assert.deepEqual(
      affectedCriteria([String.raw`src\two\file.ts`], criteria),
      {
        unmatched: [],
        ids: ["SC2"],
      }
    );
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
    commandDigest: "digest-inspect",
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
    ) =>
      defined(criterionStatuses(rows, [check], head, undefined, preserved)[0]);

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
          undefined,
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
    const folded = ledgerFold([
      {
        kind: "evidence",
        data: evidence("SC1", { commandDigest: "digest-inspect" }),
      },
    ]);

    assert.equal(
      defined(criterionStatuses(folded, [inspectCheck], head)[0]).state,
      "missing"
    );
    assert.equal(verifiedStage(folded, [inspectCheck], head), true);
    assert.equal(
      defined(eligibility(folded, [inspectCheck], head)[0]).state,
      "missing"
    );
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
