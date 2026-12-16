import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, test } from "node:test";

import { storedTable } from "../../../skills/dispatch/scripts/toolkit/claim-table.ts";
import { main } from "../../../skills/dispatch/scripts/toolkit/cli.ts";
import {
  appendRecords,
  foldLedger,
} from "../../../skills/dispatch/scripts/toolkit/ledger.ts";
import { proofView } from "../../../skills/dispatch/scripts/toolkit/proof-view.ts";
import {
  laneFocus,
  laneWarnings,
  laneWaves,
  parseLanes,
  reportRel,
  sharedResource,
} from "../../../skills/dispatch/scripts/toolkit/verifier-lanes.ts";
import type { Lane } from "../../../skills/dispatch/scripts/toolkit/verifier-lanes.ts";
import { sessionFixture } from "./helpers/session.ts";

const lane = (overrides: Partial<Lane> = {}): Lane => ({
  claims: [],
  resources: [],
  testEdits: false,
  ...overrides,
});

const unknownLane = lane({ resources: "unknown" });
const editLane = lane({ testEdits: true });

describe("verifier lanes: parseLanes", () => {
  test("absent and empty lists give no lanes", () => {
    assert.deepEqual(parseLanes(undefined), { lanes: [] });
    assert.deepEqual(parseLanes([]), { lanes: [] });
  });

  test("absent resources read as unknown and absent testEdits as false", () => {
    assert.deepEqual(parseLanes([{ claims: ["A1"] }]), {
      lanes: [{ claims: ["A1"], resources: "unknown", testEdits: false }],
    });

    assert.deepEqual(
      parseLanes([{ claims: [], resources: [" db "], testEdits: true }]),
      { lanes: [{ claims: [], resources: [" db "], testEdits: true }] }
    );
  });

  test("names the problem for each malformed form", () => {
    const cases: [string, unknown][] = [
      ["lanes is not an array", {}],
      ["lane 1 is not an object", ["A1"]],
      [
        "lane 2 has unknown key extra",
        [{ claims: [] }, { claims: [], extra: 1 }],
      ],
      ["lane 1 claims is not an array of nonblank strings", [{}]],
      ["lane 1 claims is not an array of nonblank strings", [{ claims: [1] }]],
      [
        "lane 1 claims is not an array of nonblank strings",
        [{ claims: [" "] }],
      ],
      [
        'lane 1 resources is not "unknown" or an array of nonblank strings',
        [{ claims: [], resources: "none" }],
      ],
      [
        'lane 1 resources is not "unknown" or an array of nonblank strings',
        [{ claims: [], resources: ["db", " "] }],
      ],
      ["lane 1 testEdits is not a boolean", [{ claims: [], testEdits: "yes" }]],
    ];

    for (const [problem, value] of cases) {
      assert.deepEqual(parseLanes(value), { problem }, problem);
    }
  });
});

describe("verifier lanes: laneWaves", () => {
  test("groups lanes by the write-concurrency limit, the test-edit lane limit and the unknown lane rule", () => {
    const plain = lane();

    const plainLanes = (count: number) =>
      Array.from({ length: count }, () => plain);

    const cases: [string, number, readonly Lane[], number[][]][] = [
      ["three plain lanes", 4, plainLanes(3), [[1, 2, 3]]],
      [
        "six plain lanes at limit 4",
        4,
        plainLanes(6),
        [
          [1, 2, 3, 4],
          [5, 6],
        ],
      ],
      ["five plain lanes at limit 2", 2, plainLanes(5), [[1, 2], [3, 4], [5]]],
      ["six plain lanes at limit 5", 5, plainLanes(6), [[1, 2, 3, 4, 5], [6]]],
      [
        "an unknown lane in the middle",
        4,
        [plain, unknownLane, plain],
        [[1], [2], [3]],
      ],
      ["two test-edit lanes", 4, [editLane, editLane], [[1], [2]]],
      [
        "a test-edit lane after a plain lane",
        4,
        [editLane, plain, editLane],
        [[1, 2], [3]],
      ],
      ["no lanes", 4, [], []],
    ];

    for (const [label, limit, lanes, waves] of cases) {
      assert.deepEqual(laneWaves(lanes, limit), waves, label);
    }
  });
});

describe("verifier lanes: sharedResource", () => {
  test("finds the first pair that names one resource after trim and lowercase", () => {
    assert.deepEqual(
      sharedResource([
        lane({ resources: ["Port 80", "DB"] }),
        lane({ resources: ["cache"] }),
        lane({ resources: ["  db "] }),
        lane({ resources: ["PORT 80"] }),
      ]),
      { first: 1, second: 3, name: "DB" }
    );
  });

  test("ignores unknown lanes, empty lists and a resource repeated inside one lane", () => {
    assert.equal(
      sharedResource([
        unknownLane,
        unknownLane,
        lane(),
        lane({ resources: ["db", "DB"] }),
      ]),
      null
    );
  });
});

describe("verifier lanes: laneWarnings", () => {
  test("reports claims in no lane, claims in several lanes and lanes without an assigned claim", () => {
    assert.deepEqual(
      laneWarnings(
        ["A1", "A2"],
        [
          lane({ claims: ["A1"] }),
          lane({ claims: ["A1", "A9"] }),
          lane({ claims: [] }),
        ]
      ),
      [
        "claim A2 is in no lane",
        "claim A1 is in lanes 1, 2",
        "lane 3 names no assigned claim",
      ]
    );
  });

  test("gives no warning for a clean partition", () => {
    assert.deepEqual(
      laneWarnings(
        ["A1", "A2"],
        [lane({ claims: ["A1"] }), lane({ claims: ["A2"] })]
      ),
      []
    );
  });
});

const SCOPE = (n: number) =>
  `Lane ${n} of 3: grade only the claims of entry ${n} of lanes in the assignment.`;

const STOP = (n: number) =>
  `Before a claim binds or changes a mutable resource that entry ${n} does not list in resources, stop that claim, grade it not proved and report a concern.`;

describe("verifier lanes: laneFocus", () => {
  test("keeps the call focus verbatim and appends the lane scope and resource rule", () => {
    for (const focus of [
      "Cycle 7, checks passed, test edits permitted.",
      "Cycle 1. Re-check the proof. No test edits.",
      "Test edits permitted; checks passed.",
    ]) {
      assert.equal(
        laneFocus(focus, 2, 3, lane()),
        `${focus} ${SCOPE(2)} ${STOP(2)}`
      );
    }
  });

  test("a focus without closing punctuation gains a full stop before the lane scope", () => {
    assert.equal(
      laneFocus("Cycle 7, checks passed", 1, 3, lane()),
      `Cycle 7, checks passed. ${SCOPE(1)} ${STOP(1)}`
    );
  });

  test("the lane's testEdits flag leaves the focus alone; the brief slot carries the test scope", () => {
    for (const focus of ["Cycle 3.", "No test edits; test edits permitted"]) {
      assert.equal(
        laneFocus(focus, 1, 3, editLane),
        laneFocus(focus, 1, 3, lane())
      );
    }

    for (const grant of ["test edits", "static check"]) {
      assert.equal(
        laneFocus("Cycle 3.", 1, 3, editLane).includes(grant),
        false
      );
    }
  });

  test("an unknown lane asks for a concern per resource instead of the stop rule", () => {
    const focus = laneFocus("Cycle 3.", 2, 3, unknownLane);

    assert.equal(
      focus,
      // NOTE: parity: verifier-lanes.ts emits this unknown-resource rule that verifier-lanes.md states.
      `Cycle 3. ${SCOPE(2)} This lane runs alone and owns every resource while it runs; name each mutable resource that a claim binds or changes in a concern.`
    );
    assert.equal(focus.includes("stop that claim"), false);
    assert.equal(focus.includes("`"), false);
  });
});

// SECTION: lane continuations in the claim table
const HEAD = "a".repeat(40);
const CLAIM_IDS = ["A1", "A2", "A3"];

const put = (
  f: ReturnType<typeof sessionFixture>,
  relative: string,
  body: unknown
) => {
  const file = path.join(f.session, relative);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(
    file,
    typeof body === "string" ? body : JSON.stringify(body)
  );
};

const observed = (id: string) => ({
  id,
  req: "REQ-1",
  claim: `claim ${id}`,
  grade: "observed",
  action: "ran it",
  observed: "it passed",
  evidence: ["verification/shot.png"],
});

const inspected = (id: string) => ({
  id,
  req: "REQ-1",
  claim: `claim ${id}`,
  grade: "inspected",
  source: ["docs/a.md:1"],
});

const record = (cycle: number, claims: string[]) => ({
  kind: "integrate",
  by: "orchestrator",
  data: {
    phase: "verification",
    cycle,
    head: HEAD,
    reason: "verified",
    open: [],
    report: `verification/${cycle}/report.txt`,
    claims,
  },
});

const withLaneCycle = async (
  body: (f: ReturnType<typeof sessionFixture>) => Promise<void>
) => {
  const f = sessionFixture({ memory: true });

  try {
    put(f, "verification/shot.png", "x");
    put(f, "verification/1/report.txt", "# Report");
    put(f, "verification/2/report.txt", "# Report");
    put(f, "verification/1/claims.json", { rows: CLAIM_IDS.map(observed) });
    await appendRecords(
      f.session,
      record(1, ["verification/1/claims.json"]),
      f.deps
    );
    put(f, "verification/2/assignment.json", {
      claims: CLAIM_IDS.map((id) => ({
        id,
        req: "REQ-1",
        claim: `claim ${id}`,
      })),
      lanes: [
        { claims: ["A1", "A3"], resources: [] },
        { claims: ["A2"], resources: [] },
      ],
    });
    await body(f);
  } finally {
    f.cleanup();
  }
};

const gradesOf = (f: ReturnType<typeof sessionFixture>) =>
  storedTable(foldLedger(f.session).records.at(-1)?.data ?? {}).rows.map(
    ({ id, grade, cycle }) => `${id}:${grade}:${cycle}`
  );

describe("verifier lanes: continuation merge in the claim table", () => {
  test("a returning lane that re-reports one row keeps its omitted passes and a silent lane is demoted", async () => {
    await withLaneCycle(async (f) => {
      // Lane 1 returns two files: the second re-reports A1 only. Lane 2 started and returned nothing.
      put(f, "verification/2/lane-1/first.json", {
        rows: [observed("A1"), observed("A3")],
      });
      put(f, "verification/2/lane-1/second.json", { rows: [inspected("A1")] });
      put(f, "verification/2/lane-2/report.txt", "# Lane report");

      const result = await appendRecords(
        f.session,
        record(2, [
          "verification/2/lane-1/first.json",
          "verification/2/lane-1/second.json",
        ]),
        f.deps
      );

      assert.deepEqual(gradesOf(f), [
        "A1:inspected:2",
        "A2:not proved:2",
        "A3:observed:2",
      ]);
      assert.deepEqual(result.warnings, [
        "assembled not proved rows A2; stored in the record",
      ]);
    });
  });

  test("a continuation file that omits a row of an earlier cycle keeps that row while its lane returns", async () => {
    await withLaneCycle(async (f) => {
      put(f, "verification/2/lane-1/continued.json", {
        rows: [observed("A1")],
      });
      put(f, "verification/2/lane-2/claims.json", { rows: [observed("A2")] });

      const result = await appendRecords(
        f.session,
        record(2, [
          "verification/2/lane-1/continued.json",
          "verification/2/lane-2/claims.json",
        ]),
        f.deps
      );

      assert.equal(result.warnings, undefined);
      assert.deepEqual(gradesOf(f), [
        "A1:observed:2",
        "A2:observed:2",
        "A3:observed:1",
      ]);
    });
  });

  test("a row id repeated by two lanes is refused", async () => {
    await withLaneCycle(async (f) => {
      put(f, "verification/2/lane-1/claims.json", { rows: [observed("A1")] });
      put(f, "verification/2/lane-2/claims.json", { rows: [observed("A1")] });

      await assert.rejects(
        appendRecords(
          f.session,
          record(2, [
            "verification/2/lane-1/claims.json",
            "verification/2/lane-2/claims.json",
          ]),
          f.deps
        ),
        { reason: "invalid-record", message: /id A1/u }
      );
    });
  });
});

describe("verifier lanes: report beside each claims file", () => {
  test("claims-<k>.json gives report-<k>.txt and any other name gives report.txt", () => {
    const cases: [string, string][] = [
      ["verification/2/lane-1/claims.json", "verification/2/lane-1/report.txt"],
      [
        "verification/2/lane-1/claims-2.json",
        "verification/2/lane-1/report-2.txt",
      ],
      [
        "verification/2/lane-1/claims-12.json",
        "verification/2/lane-1/report-12.txt",
      ],
      ["verification/2/lane-1/first.json", "verification/2/lane-1/report.txt"],
      [
        "verification/2/lane-1/claims-1.json",
        "verification/2/lane-1/report.txt",
      ],
      ["claims-3.json", "report-3.txt"],
    ];

    for (const [claims, report] of cases) {
      assert.equal(reportRel(claims), report, claims);
    }
  });
});

describe("verifier lanes: several claims files of one lane", () => {
  test("a lane that returns claims.json and claims-2.json merges both in one record and the proof view lists each lane report", async () => {
    await withLaneCycle(async (f) => {
      put(f, "verification/2/lane-1/claims.json", {
        rows: [observed("A1"), observed("A3")],
      });
      put(f, "verification/2/lane-1/claims-2.json", {
        rows: [inspected("A1")],
      });
      put(f, "verification/2/lane-2/claims.json", { rows: [observed("A2")] });

      const claims = [
        "verification/2/lane-1/claims.json",
        "verification/2/lane-1/claims-2.json",
        "verification/2/lane-2/claims.json",
      ];

      const result = await appendRecords(f.session, record(2, claims), f.deps);

      assert.equal(result.warnings, undefined);
      assert.deepEqual(gradesOf(f), [
        "A1:inspected:2",
        "A2:observed:2",
        "A3:observed:2",
      ]);
      assert.deepEqual(
        proofView(foldLedger(f.session), "integration", 0)?.reports,
        [
          "verification/1/report.txt",
          "verification/2/lane-1/report.txt",
          "verification/2/lane-1/report-2.txt",
          "verification/2/lane-2/report.txt",
        ]
      );
    });
  });

  test("a cycle directory continuation claims-2.json repeats row ids without refusal", async () => {
    await withLaneCycle(async (f) => {
      put(f, "verification/2/claims.json", { rows: [observed("A1")] });
      put(f, "verification/2/claims-2.json", { rows: [inspected("A1")] });

      await appendRecords(
        f.session,
        record(2, [
          "verification/2/claims.json",
          "verification/2/claims-2.json",
        ]),
        f.deps
      );

      assert.deepEqual(gradesOf(f), [
        "A1:inspected:2",
        "A2:observed:1",
        "A3:observed:1",
      ]);
    });
  });

  test("a row id shared by a lane file and a cycle file is refused", async () => {
    await withLaneCycle(async (f) => {
      put(f, "verification/2/claims.json", { rows: [observed("A1")] });
      put(f, "verification/2/lane-1/claims.json", { rows: [observed("A1")] });

      await assert.rejects(
        appendRecords(
          f.session,
          record(2, [
            "verification/2/claims.json",
            "verification/2/lane-1/claims.json",
          ]),
          f.deps
        ),
        { reason: "invalid-record", message: /id A1/u }
      );
    });
  });
});

// SECTION: refused brief renders leave no lane directory

describe("verifier lanes: a refused brief verifier writes nothing", () => {
  const claims = [
    { id: "A1", req: "REQ-1", claim: "first works" },
    { id: "A2", req: "REQ-1", claim: "second works" },
  ];

  const cases = [
    {
      label: "lanes that share a resource",
      specPath: "mission.spec.md",
      resources: ["db", "db"],
    },
    {
      label: "a spec that cannot be read",
      specPath: "missing.spec.md",
      resources: ["one", "two"],
    },
  ];

  for (const { label, specPath, resources } of cases) {
    test(`${label} leaves no lane directory, brief or record`, async () => {
      const f = sessionFixture({ memory: true });

      try {
        f.artifact(
          "mission.spec.md",
          [
            "# Spec",
            "## At a Glance",
            "- What: it works.",
            "## Intent & Problem",
            "- Users need it.",
            "## Background",
            "- Notes.",
            "## Requirements",
            "### REQ-1 — One",
            "- Acceptance: it works.",
            "## Non-goals",
            "- None.",
            "## Constraints",
            "",
            "<details>",
            "<summary>Spec constraints</summary>",
            "",
            "- None.",
            "",
            "</details>",
            "",
            "## Decisions",
            "### DEC-1 — Choice",
            "- Choice: yes.",
            "## Discussion Record",
            "- None.",
            "## Open Questions",
            "- None.",
            "",
          ].join("\n")
        );

        const assigned = [{ claims: ["A1"] }, { claims: ["A2"] }].map(
          (entry, index) => ({ ...entry, resources: [resources[index]] })
        );

        put(f, "verification/1/assignment.json", { claims, lanes: assigned });
        f.deps.orchestrator = { platform: "codex", model: null };

        const exit = await main(
          [
            "brief",
            "verifier",
            "--json",
            JSON.stringify({
              checkoutPath: "checkout",
              base: "base",
              specPath,
              cycle: "1",
              focus: "Re-check the proof. No test edits.",
              assignmentPath: "verification/1/assignment.json",
            }),
            "--session",
            f.session,
            "--host",
            "codex",
          ],
          f.deps
        );

        assert.equal(exit, 1);

        assert.deepEqual(
          fs.readdirSync(path.join(f.session, "verification", "1")),
          ["assignment.json"]
        );
        assert.equal(
          fs.existsSync(path.join(f.session, ".state", "briefs")),
          false
        );
        assert.equal(foldLedger(f.session).records.length, 0);
      } finally {
        f.cleanup();
      }
    });
  }
});
