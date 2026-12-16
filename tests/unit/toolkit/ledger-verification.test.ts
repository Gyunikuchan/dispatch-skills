import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";

import type {
  JsonObject,
  JsonValue,
} from "../../../skills/dispatch/scripts/lib/json.ts";
import {
  insertLedgerRows,
  writeDb,
} from "../../../skills/dispatch/scripts/lib/session-db.ts";
import { artifactHash } from "../../../skills/dispatch/scripts/toolkit/artifacts.ts";
import {
  assembleTable,
  deriveOutcome,
  storedTable,
} from "../../../skills/dispatch/scripts/toolkit/claim-table.ts";
import type {
  ClaimDocument,
  ClaimRow,
  ClaimTable,
} from "../../../skills/dispatch/scripts/toolkit/claim-table.ts";
import {
  currentRuntimeVerification,
  lateFixes,
} from "../../../skills/dispatch/scripts/toolkit/integration-state.ts";
import {
  appendRecords,
  foldLedger,
} from "../../../skills/dispatch/scripts/toolkit/ledger.ts";
import { defined, narrow, refusal } from "../../helpers/guards.ts";
import { patchManifest, sessionFixture } from "./helpers/session.ts";

type Fixture = ReturnType<typeof sessionFixture>;

const HEAD = "a".repeat(40);

const put = (f: Fixture, relative: string, body: unknown = "x") => {
  const file = path.join(f.session, relative);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(
    file,
    typeof body === "string" ? body : JSON.stringify(body)
  );
};

// The files that the sample rows cite as evidence, plus the report.
const seed = (f: Fixture) => {
  for (const cycle of [1, 2, 3, 4, 5, 6]) {
    put(f, `verification/${cycle}/report.txt`, "# Report\n");
  }

  put(f, "verification/1/login.png");
  put(f, "verification/1/check.json");
  put(f, "verification/2/dashboard.png");
};

const SAMPLE = {
  observed: {
    id: "C1",
    req: "REQ-1",
    claim: "login reaches dashboard",
    grade: "observed",
    action: "POST /login",
    observed: "302 to /dashboard",
    evidence: ["verification/1/login.png"],
  },
  tested: {
    id: "C2",
    req: "REQ-2",
    claim: "parser rejects empty input",
    grade: "tested",
    evidence: ["verification/1/check.json"],
  },
  inspected: {
    id: "C3",
    req: "REQ-4",
    claim: "flag is documented",
    grade: "inspected",
    source: ["docs/cli.md:40-52"],
  },
  notProved: {
    id: "C4",
    req: "REQ-5",
    claim: "browser flow",
    grade: "not proved",
    reason: "no browser",
  },
  failed: {
    id: "C5",
    req: "REQ-6",
    claim: "missing file refused",
    grade: "failed",
    issue: "1:V1",
  },
};

const omit = (row: JsonObject, key: string) => {
  const { [key]: _gone, ...rest } = row;

  return rest;
};

// An override of undefined removes the default field.
const verification = (data: JsonObject = {}) => ({
  kind: "integrate",
  by: "orchestrator",
  data: Object.fromEntries(
    Object.entries({
      phase: "verification",
      cycle: 1,
      outcome: "partial",
      head: HEAD,
      reason: "verified",
      open: [],
      report: `verification/${Number(data["cycle"] ?? 1)}/report.txt`,
      claims: ["verification/1/claims.json"],
      ...data,
    }).filter(([, value]) => value !== undefined)
  ),
});

const append = async (f: Fixture, data: JsonObject = {}) =>
  await appendRecords(f.session, verification(data), f.deps);

const verifications = (f: Fixture) =>
  foldLedger(f.session).records.filter(
    (row) => row.kind === "integrate" && row.data.phase === "verification"
  );

const lastRecord = (f: Fixture) => defined(verifications(f).at(-1));

type Part = RegExp | string;

const assertRefusal = (error: unknown, reason: string, parts: Part[]) => {
  const failure = narrow(error, refusal);
  assert.equal(failure.reason, reason);

  for (const part of parts) {
    if (typeof part === "string") {
      assert.ok(failure.message?.includes(part) === true, failure.message);
    } else {
      assert.match(failure.message ?? "", part);
    }
  }

  return true;
};

// A refused append writes no record.
const refused = async (
  f: Fixture,
  data: JsonObject,
  reason: string,
  ...parts: Part[]
) => {
  const before = foldLedger(f.session).lastSeq;

  await assert.rejects(append(f, data), (error) =>
    assertRefusal(error, reason, parts)
  );
  assert.equal(foldLedger(f.session).lastSeq, before);
};

const withFixture = async (
  body: (f: Fixture) => Promise<void>,
  memory = true
) => {
  const f = sessionFixture({ memory });

  try {
    seed(f);
    await body(f);
  } finally {
    f.cleanup();
  }
};

const claims = (...rows: unknown[]) => ({ rows });

test("row contract accepts each grade and stores the record cycle", async () => {
  await withFixture(async (f) => {
    put(f, "verification/1/claims.json", {
      rows: [
        SAMPLE.observed,
        SAMPLE.tested,
        SAMPLE.inspected,
        SAMPLE.notProved,
        SAMPLE.failed,
        {
          ...SAMPLE.notProved,
          id: "C6",
          cycle: 9,
          source: ["docs/a.md"],
        },
      ],
      limits: ["no browser available"],
    });
    await append(f);

    const { data } = lastRecord(f);
    const { rows } = storedTable(data);
    assert.equal(rows.length, 6);
    assert.deepEqual(rows[0], { ...SAMPLE.observed, cycle: 1, source: [] });
    assert.deepEqual(rows[2], { ...SAMPLE.inspected, cycle: 1, evidence: [] });
    assert.deepEqual(rows[5], {
      ...SAMPLE.notProved,
      id: "C6",
      cycle: 1,
      evidence: [],
      source: ["docs/a.md"],
    });
    assert.deepEqual(data["limits"], [
      { cycle: 1, text: "no browser available" },
    ]);
    assert.deepEqual(data["claims"], ["verification/1/claims.json"]);
  });
});

test("row contract refuses each broken row naming file, index, id and field", async () => {
  const cases: [string, unknown, string, string][] = [
    [
      "observed without action",
      omit(SAMPLE.observed, "action"),
      "C1",
      "action",
    ],
    [
      "observed without observed",
      omit(SAMPLE.observed, "observed"),
      "C1",
      "observed",
    ],
    [
      "observed without evidence",
      omit(SAMPLE.observed, "evidence"),
      "C1",
      "evidence",
    ],
    [
      "tested without evidence or source",
      omit(SAMPLE.tested, "evidence"),
      "C2",
      "evidence",
    ],
    [
      "tested with source and no evidence",
      { ...omit(SAMPLE.tested, "evidence"), source: ["src/a.ts:12"] },
      "C2",
      "evidence",
    ],
    [
      "inspected without source",
      omit(SAMPLE.inspected, "source"),
      "C3",
      "source",
    ],
    [
      "not proved without reason",
      omit(SAMPLE.notProved, "reason"),
      "C4",
      "reason",
    ],
    ["failed without issue", omit(SAMPLE.failed, "issue"), "C5", "issue"],
    [
      "failed with an issue of another cycle",
      { ...SAMPLE.failed, issue: "2:V1" },
      "C5",
      "issue",
    ],
    [
      "failed with issue number zero",
      { ...SAMPLE.failed, issue: "1:V0" },
      "C5",
      "issue",
    ],
    [
      "failed with a leading-zero issue number",
      { ...SAMPLE.failed, issue: "1:V01" },
      "C5",
      "issue",
    ],
    ["unknown grade", { ...SAMPLE.notProved, grade: "proved" }, "C4", "grade"],
    ["unknown row key", { ...SAMPLE.notProved, extra: "x" }, "C4", "extra"],
    ["row without id", omit(SAMPLE.notProved, "id"), "(no id)", "id"],
    ["id with whitespace", { ...SAMPLE.notProved, id: "C 4" }, "C 4", "id"],
    ["blank claim", { ...SAMPLE.notProved, claim: " " }, "C4", "claim"],
    [
      "absolute source",
      { ...SAMPLE.inspected, source: ["/etc/passwd"] },
      "C3",
      "source",
    ],
    [
      "backslash source",
      { ...SAMPLE.inspected, source: ["docs\\a.md"] },
      "C3",
      "source",
    ],
    [
      "dot-dot source",
      { ...SAMPLE.inspected, source: ["../a.md:3"] },
      "C3",
      "source",
    ],
    [
      "scheme source",
      { ...SAMPLE.inspected, source: ["https://example.test/a.md"] },
      "C3",
      "source",
    ],
    [
      "zero line source",
      { ...SAMPLE.inspected, source: ["docs/a.md:0"] },
      "C3",
      "source",
    ],
    [
      "reversed range source",
      { ...SAMPLE.inspected, source: ["docs/a.md:9-3"] },
      "C3",
      "source",
    ],
  ];

  for (const [label, row, id, field] of cases) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
    await withFixture(async (f) => {
      put(
        f,
        "verification/1/claims.json",
        claims({ ...SAMPLE.tested, id: "C0" }, row)
      );
      await refused(
        f,
        { outcome: "partial" },
        "invalid-record",
        "verification/1/claims.json",
        "row 1",
        `id ${id}`,
        `field ${field}`
      ).catch((error: unknown) => {
        throw new Error(`${label}: ${String(error)}`, { cause: error });
      });
    });
  }
});

test("row contract refuses repeated ids in one file and across lane groups but not inside one group", async () => {
  await withFixture(async (f) => {
    put(
      f,
      "verification/1/claims.json",
      claims(SAMPLE.notProved, { ...SAMPLE.notProved })
    );
    await refused(f, {}, "invalid-record", "row 1", "id C4", "field id");
  });

  // two lanes never share a row id
  await withFixture(async (f) => {
    put(f, "verification/1/lane-1/claims.json", claims(SAMPLE.notProved));
    put(f, "verification/1/lane-2/claims.json", claims(SAMPLE.notProved));
    await refused(
      f,
      {
        claims: [
          "verification/1/lane-1/claims.json",
          "verification/1/lane-2/claims.json",
        ],
      },
      "invalid-record",
      "verification/1/lane-2/claims.json",
      "row 0",
      "id C4",
      "field id",
      "verification/1/lane-1/claims.json"
    );
  });

  // a lane file and a file of the single brief group are different groups
  await withFixture(async (f) => {
    put(f, "verification/1/claims.json", claims(SAMPLE.notProved));
    put(f, "verification/1/lane-1/claims.json", claims(SAMPLE.notProved));
    await refused(
      f,
      {
        claims: [
          "verification/1/claims.json",
          "verification/1/lane-1/claims.json",
        ],
      },
      "invalid-record",
      "id C4",
      "field id"
    );
  });

  // sequential files of one group re-report a row; the later report holds
  await withFixture(async (f) => {
    put(f, "verification/1/claims.json", claims(SAMPLE.notProved));

    put(
      f,
      "verification/1/other.json",
      claims({ ...SAMPLE.notProved, reason: "still no browser" })
    );
    await append(f, {
      claims: ["verification/1/claims.json", "verification/1/other.json"],
    });
    assert.deepEqual(
      storedTable(lastRecord(f).data).rows.map(({ id, reason }) => [
        id,
        reason,
      ]),
      [["C4", "still no browser"]]
    );
  });
});

test("lane continuation: sequential files of one lane keep observed over tested, let a non-passing re-report win and retain omitted rows", async () => {
  await withFixture(async (f) => {
    const observed = (id: string) => ({
      ...SAMPLE.observed,
      id,
      evidence: ["verification/1/login.png"],
    });

    const tested = (id: string) => ({ ...SAMPLE.tested, id });

    put(
      f,
      "verification/2/lane-1/first.json",
      claims(observed("A1"), observed("A2"), observed("A3"))
    );
    put(
      f,
      "verification/2/lane-1/second.json",
      claims(
        tested("A1"),
        { ...SAMPLE.inspected, id: "A2" },
        { ...SAMPLE.failed, id: "A4", issue: "2:V1" }
      )
    );

    const result = await appendRecords(
      f.session,
      verification({
        cycle: 2,
        claims: [
          "verification/2/lane-1/first.json",
          "verification/2/lane-1/second.json",
        ],
      }),
      f.deps
    );

    // Regressions stay visible: A2 is inspected, A4 failed; A1 stays observed and A3 is retained.
    assert.deepEqual(
      storedTable(lastRecord(f).data).rows.map(
        ({ id, grade }) => `${id}:${grade}`
      ),
      ["A1:observed", "A2:inspected", "A3:observed", "A4:failed"]
    );
    assert.equal(lastRecord(f).data["outcome"], "partial");
    assert.deepEqual(result.warnings, [
      "row A1 keeps its observed grade over a later tested report",
    ]);
  });
});

test("row contract refuses a corrections row of any grade but not proved", async () => {
  await withFixture(async (f) => {
    put(f, "verification/1/claims.json", claims(SAMPLE.notProved));
    put(f, "verification/1/corrections.json", claims(SAMPLE.observed));
    await refused(
      f,
      { corrections: "verification/1/corrections.json" },
      "invalid-record",
      "verification/1/corrections.json",
      "row 0",
      "id C1",
      "field grade"
    );
  });
});

test("row contract refuses a bad file, key, target or input rows with the field and value", async () => {
  await withFixture(async (f) => {
    put(f, "verification/1/claims.json", { rows: [], extra: [] });
    await refused(
      f,
      {},
      "invalid-input",
      "data.claims.0",
      "verification/1/claims.json",
      "extra"
    );

    put(f, "verification/1/claims.json", "{not json");
    await refused(
      f,
      {},
      "invalid-input",
      "data.claims.0",
      "verification/1/claims.json"
    );

    put(f, "verification/1/claims.json", []);
    await refused(
      f,
      {},
      "invalid-input",
      "data.claims.0",
      "verification/1/claims.json"
    );

    put(f, "verification/1/claims.json", { rows: {} });
    await refused(f, {}, "invalid-input", "data.claims.0", "rows");

    put(f, "verification/1/claims.json", { limits: [1] });
    await refused(f, {}, "invalid-input", "data.claims.0", "limits");

    // An explicit null is a wrong value, not an absent key.
    put(f, "verification/1/claims.json", { limits: null });
    await refused(
      f,
      {},
      "invalid-input",
      "data.claims.0",
      "key limits must be an array of non-blank strings"
    );
    await refused(f, {}, "invalid-input", "data.claims.0", "claims.json");

    put(f, "verification/1/claims.json", claims(SAMPLE.notProved));
    put(f, "verification/1/corrections.json", { limits: null });
    await refused(
      f,
      { corrections: "verification/1/corrections.json" },
      "invalid-input",
      "data.corrections",
      "key limits must be an array of non-blank strings"
    );

    put(f, "verification/1/corrections.json", { retire: null });
    await refused(
      f,
      { corrections: "verification/1/corrections.json" },
      "invalid-input",
      "data.corrections",
      "key retire must be an array of non-blank strings"
    );
    await refused(
      f,
      { corrections: "verification/1/corrections.json" },
      "invalid-input",
      "data.corrections",
      "corrections.json"
    );

    put(f, "verification/1/claims.json", claims(SAMPLE.notProved));
    put(f, "verification/1/corrections.json", []);
    await refused(
      f,
      { corrections: "verification/1/corrections.json" },
      "invalid-input",
      "data.corrections",
      "verification/1/corrections.json"
    );

    put(f, "verification/1/corrections.json", { retire: "C1" });
    await refused(
      f,
      { corrections: "verification/1/corrections.json" },
      "invalid-input",
      "data.corrections",
      "retire"
    );

    await refused(f, { target: "branch" }, "invalid-record", "data.target");
    await refused(f, { rows: [] }, "invalid-record", "data.rows");
    await refused(f, { limits: [] }, "invalid-record", "data.limits");
  });
});

test("session path refuses a missing, escaping or directory path naming the field and path", async () => {
  await withFixture(async (f) => {
    put(f, "verification/1/claims.json", claims(SAMPLE.notProved));
    put(f, "verification/1/corrections.json", claims());
    fs.mkdirSync(path.join(f.session, "verification/dir"), {
      recursive: true,
    });

    const cases: [JsonObject, string, string][] = [
      [{ report: "verification/none.md" }, "data.report", "none.md"],
      [{ report: "verification/dir" }, "data.report", "verification/dir"],
      [
        { artifacts: ["verification/none.png"] },
        "data.artifacts.0",
        "none.png",
      ],
      [
        { claims: ["verification/1/none.json"] },
        "data.claims.0",
        "verification/1/none.json",
      ],
      [
        { corrections: "verification/1/none.json" },
        "data.corrections",
        "verification/1/none.json",
      ],
      [{ claims: ["verification/dir"] }, "data.claims.0", "verification/dir"],
      [{ report: "../outside.md" }, "data.report", "../outside.md"],
      [{ claims: ["../outside.json"] }, "data.claims.0", "../outside.json"],
      [
        { claims: ["https://example.test/claims.json"] },
        "data.claims.0",
        "https://example.test/claims.json",
      ],
      [
        { corrections: "https://example.test/corrections.json" },
        "data.corrections",
        "https://example.test/corrections.json",
      ],
    ];

    for (const [data, field, value] of cases) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
      await refused(f, data, "invalid-record", field, value);
    }

    put(f, "verification/1/claims.json", claims(SAMPLE.observed));
    fs.rmSync(path.join(f.session, "verification/1/login.png"));
    await refused(
      f,
      {},
      "invalid-record",
      "evidence",
      "verification/1/login.png"
    );
  });
});

test("session path refuses a link to a directory outside the session", async () => {
  await withFixture(async (f) => {
    const outside = sessionFixture();

    try {
      put(outside, "report.txt", "# outside\n");
      fs.symlinkSync(
        outside.session,
        path.join(f.session, "linked"),
        process.platform === "win32" ? "junction" : "dir"
      );
      put(f, "verification/1/claims.json", claims(SAMPLE.notProved));
      await refused(
        f,
        { report: "linked/report.txt" },
        "invalid-record",
        "data.report",
        "linked/report.txt"
      );
    } finally {
      outside.cleanup();
    }
  }, false);
});

test("session path accepts HTTPS links and source citations without a file read", async () => {
  await withFixture(async (f) => {
    put(f, "verification/1/claims.json", {
      rows: [
        {
          ...SAMPLE.observed,
          evidence: ["https://example.test/shot.png"],
        },
        { ...SAMPLE.inspected, id: "C3", source: ["docs/missing.md"] },
        { ...SAMPLE.inspected, id: "C7", source: ["docs/a.md:12"] },
        { ...SAMPLE.inspected, id: "C8", source: ["docs/a.md:3-9"] },
      ],
    });
    await append(f, {
      report: "https://example.test/report.txt",
      artifacts: ["https://example.test/a.png", "verification/1/login.png"],
    });

    const { data } = lastRecord(f);
    assert.equal(data["report"], "https://example.test/report.txt");
    assert.deepEqual(data["artifacts"], [
      "https://example.test/a.png",
      "verification/1/login.png",
    ]);
    assert.deepEqual(
      storedTable(data).rows.map(
        ({ id, source }) => `${id}:${source.join(",")}`
      ),
      ["C1:", "C3:docs/missing.md", "C7:docs/a.md:12", "C8:docs/a.md:3-9"]
    );
  });
});

test("lane cycle stores the rows of three lane claims files in one table", async () => {
  await withFixture(async (f) => {
    const lanes = [1, 2, 3].map((lane) => `verification/3/lane-${lane}`);

    for (const [index, id] of ["A1", "A2", "A3.201"].entries()) {
      const dir = `verification/3/lane-${index + 1}`;
      const row = { ...SAMPLE.observed, id, evidence: [`${dir}/shot.png`] };

      put(f, `${dir}/claims.json`, claims(row));
      put(f, `${dir}/report.txt`, "# Lane report\n");
      put(f, `${dir}/shot.png`);
    }

    await append(f, {
      cycle: 3,
      outcome: "proved",
      report: "verification/3/lane-1/report.txt",
      claims: lanes.map((dir) => `${dir}/claims.json`),
      artifacts: [
        "verification/3/lane-2/report.txt",
        "verification/3/lane-3/report.txt",
      ],
    });

    const { data } = lastRecord(f);
    assert.equal(data["outcome"], "proved");
    assert.equal(data["report"], "verification/3/lane-1/report.txt");
    assert.deepEqual(data["artifacts"], [
      "verification/3/lane-2/report.txt",
      "verification/3/lane-3/report.txt",
    ]);
    assert.deepEqual(
      storedTable(data).rows.map(({ id, cycle }) => `${id}:${cycle}`),
      ["A1:3", "A2:3", "A3.201:3"]
    );
  });
});

test("carried table keeps earlier rows with their cycle and replaces by id", async () => {
  await withFixture(async (f) => {
    put(f, "verification/1/claims.json", {
      rows: [SAMPLE.observed, SAMPLE.notProved],
      limits: ["no browser available", "no browser available"],
    });
    await append(f);
    put(f, "verification/2/claims.json", {
      rows: [
        {
          ...SAMPLE.tested,
          id: "C1",
          req: SAMPLE.observed.req,
          claim: SAMPLE.observed.claim,
          cycle: 7,
        },
        { ...SAMPLE.inspected, id: "C9" },
      ],
      limits: ["no browser available", "no database"],
    });
    await append(f, {
      cycle: 2,
      claims: ["verification/2/claims.json"],
    });

    const { data } = lastRecord(f);
    const { rows } = storedTable(data);

    assert.deepEqual(
      rows.map(({ id, grade, cycle }) => `${id}:${grade}:${cycle}`),
      ["C1:tested:2", "C4:not proved:1", "C9:inspected:2"]
    );
    assert.deepEqual(data["limits"], [
      { cycle: 1, text: "no browser available" },
      { cycle: 2, text: "no browser available" },
      { cycle: 2, text: "no database" },
    ]);
  });
});

test("carried table applies a corrections file and warns on an unmatched retire", async () => {
  await withFixture(async (f) => {
    put(f, "verification/1/claims.json", {
      rows: [SAMPLE.observed, SAMPLE.tested, SAMPLE.notProved],
    });
    await append(f);

    put(f, "verification/2/corrections.json", {
      rows: [
        {
          ...SAMPLE.notProved,
          id: "C1",
          req: SAMPLE.observed.req,
          claim: SAMPLE.observed.claim,
          reason: "fix commit not re-checked",
        },
        { ...SAMPLE.notProved, id: "C10" },
      ],
      retire: ["C2", "C99"],
      limits: ["declined re-check"],
    });

    const result = await appendRecords(
      f.session,
      verification({
        cycle: 2,
        claims: [],
        corrections: "verification/2/corrections.json",
        report: "verification/2/corrections.json",
      }),
      f.deps
    );

    assert.deepEqual(result.warnings, ["retire id C99 matches no row"]);

    const { data } = lastRecord(f);
    assert.equal(data["outcome"], "partial");
    assert.deepEqual(
      storedTable(data).rows.map(
        ({ id, grade, cycle }) => `${id}:${grade}:${cycle}`
      ),
      ["C1:not proved:2", "C4:not proved:1", "C10:not proved:2"]
    );
    assert.deepEqual(data["limits"], [{ cycle: 2, text: "declined re-check" }]);
  });
});

test("carried table skips no-op records and records of another target", async () => {
  await withFixture(async (f) => {
    put(f, "verification/1/claims.json", claims(SAMPLE.observed));
    await append(f, { outcome: "proved" });

    await append(f, {
      cycle: 2,
      outcome: "no-op",
      claims: undefined,
      report: undefined,
    });
    assert.equal(lastRecord(f).data["rows"], undefined);
    assert.equal(lastRecord(f).data["limits"], undefined);

    put(f, "verification/3/claims.json", claims(SAMPLE.notProved));
    await append(f, {
      cycle: 3,
      target: "other",
      claims: ["verification/3/claims.json"],
    });

    assert.equal(storedTable(lastRecord(f).data).rows.length, 1);

    put(f, "verification/4/claims.json", claims(SAMPLE.tested));
    await append(f, {
      cycle: 4,
      outcome: "proved",
      claims: ["verification/4/claims.json"],
    });

    assert.deepEqual(
      storedTable(lastRecord(f).data).rows.map(({ id }) => id),
      ["C1", "C2"]
    );

    // A record of another target without a file carries and stores nothing.
    await append(f, {
      cycle: 5,
      target: "other",
      outcome: "no-op",
      claims: [],
      report: undefined,
    });
    assert.equal(lastRecord(f).data["rows"], undefined);
  });
});

test("carried table keeps rows through a placeholder and closes with a corrections file", async () => {
  await withFixture(async (f) => {
    put(f, "verification/1/claims.json", claims(SAMPLE.observed));
    await append(f, { outcome: "proved" });

    await append(f, {
      cycle: 2,
      outcome: "partial",
      open: ["2:V1"],
      claims: undefined,
    });

    assert.equal(storedTable(lastRecord(f).data).rows.length, 1);

    put(f, "verification/2/corrections.json", {
      rows: [
        {
          ...SAMPLE.notProved,
          id: "C1",
          req: SAMPLE.observed.req,
          claim: SAMPLE.observed.claim,
          reason: "re-check declined after fix",
        },
      ],
    });
    await append(f, {
      cycle: 2,
      outcome: "partial",
      claims: undefined,
      corrections: "verification/2/corrections.json",
      report: "verification/2/corrections.json",
    });

    const [closing] = storedTable(lastRecord(f).data).rows;
    assert.equal(closing?.grade, "not proved");
    assert.equal(closing?.cycle, 2);
  });
});

test("carried table stores empty rows for an empty file or full retirement", async () => {
  await withFixture(async (f) => {
    put(f, "verification/1/claims.json", claims());
    await append(f);
    assert.deepEqual(lastRecord(f).data["rows"], []);

    put(f, "verification/2/claims.json", claims(SAMPLE.notProved));
    await append(f, { cycle: 2, claims: ["verification/2/claims.json"] });

    put(f, "verification/3/corrections.json", { retire: ["C4"] });
    await append(f, {
      cycle: 3,
      claims: [],
      corrections: "verification/3/corrections.json",
      report: "verification/3/corrections.json",
    });
    assert.deepEqual(lastRecord(f).data["rows"], []);
    assert.deepEqual(lastRecord(f).data["retired"], ["C4"]);
    assert.equal(lastRecord(f).data["outcome"], "partial");
  });
});

test("carried table carries in order inside one batch", async () => {
  await withFixture(async (f) => {
    put(f, "verification/1/claims.json", claims(SAMPLE.observed));
    put(f, "verification/2/claims.json", claims(SAMPLE.tested));
    await appendRecords(
      f.session,
      [
        verification({ outcome: "proved" }),
        verification({
          cycle: 2,
          outcome: "proved",
          claims: ["verification/2/claims.json"],
        }),
      ],
      f.deps
    );

    assert.deepEqual(
      storedTable(lastRecord(f).data).rows.map(({ id }) => id),
      ["C1", "C2"]
    );
  });
});

test("carried table refuses a carried row whose evidence file is gone unless a correction retires it", async () => {
  await withFixture(async (f) => {
    put(f, "verification/1/claims.json", claims(SAMPLE.observed));
    await append(f, { outcome: "proved" });

    fs.rmSync(path.join(f.session, "verification/1/login.png"));
    put(f, "verification/2/claims.json", claims(SAMPLE.notProved));
    await refused(
      f,
      { cycle: 2, claims: ["verification/2/claims.json"] },
      "invalid-record",
      "evidence",
      "verification/1/login.png"
    );

    put(f, "verification/2/corrections.json", { retire: ["C1"] });
    await append(f, {
      cycle: 2,
      claims: ["verification/2/claims.json"],
      corrections: "verification/2/corrections.json",
    });

    assert.deepEqual(
      storedTable(lastRecord(f).data).rows.map(({ id }) => id),
      ["C4"]
    );
  });
});

test("carried table dedupes an exact retry although the stored record holds rows", async () => {
  await withFixture(async (f) => {
    put(f, "verification/1/claims.json", claims(SAMPLE.notProved));

    const first = await append(f);
    const retry = await append(f);

    assert.equal(first.deduped, false);
    assert.deepEqual(retry, { seq: first.seq, deduped: true });
    assert.equal(verifications(f).length, 1);
  });
});

test("derived outcome accepts the derived value and refuses the others", async () => {
  const proved = claims(SAMPLE.observed);
  const partialRows = claims(SAMPLE.observed, SAMPLE.inspected);

  const cases: {
    label: string;
    file: unknown;
    data: JsonObject;
    derived: string;
  }[] = [
    {
      label: "open issue",
      file: proved,
      data: { open: ["1:V1"] },
      derived: "partial",
    },
    {
      label: "no file",
      file: undefined,
      data: { claims: undefined, report: undefined },
      derived: "no-op",
    },
    {
      label: "empty claims entry",
      file: undefined,
      data: { claims: [], report: undefined },
      derived: "no-op",
    },
    { label: "empty file", file: claims(), data: {}, derived: "partial" },
    { label: "all observed", file: proved, data: {}, derived: "proved" },
    {
      label: "observed and evidence-backed tested",
      file: claims(SAMPLE.observed, SAMPLE.tested),
      data: {},
      derived: "proved",
    },
    {
      label: "tested only",
      file: claims(SAMPLE.tested),
      data: {},
      derived: "proved",
    },
    { label: "mixed grades", file: partialRows, data: {}, derived: "partial" },
  ];

  for (const { label, file, data, derived } of cases) {
    for (const outcome of ["proved", "partial", "no-op"]) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
      await withFixture(async (f) => {
        if (file !== undefined) {
          put(f, "verification/1/claims.json", file);
        }

        const input = { ...data, outcome };

        if (outcome === derived) {
          await append(f, input);
          assert.equal(lastRecord(f).data["outcome"], derived, label);
        } else if (outcome === "no-op" && file !== undefined) {
          await refused(
            f,
            input,
            "invalid-record",
            "no-op names no claims file and holds no rows"
          );
        } else {
          await refused(f, input, "invalid-record", "data.outcome", derived);
        }
      });
    }
  }
});

test("derived outcome refuses a no-op record that names a corrections file", async () => {
  await withFixture(async (f) => {
    put(f, "verification/1/corrections.json", claims());
    await refused(
      f,
      {
        outcome: "no-op",
        claims: [],
        corrections: "verification/1/corrections.json",
      },
      "invalid-record",
      "no-op names no claims file and holds no rows"
    );
  });
});

test("derived outcome still requires a report for proved and partial", async () => {
  await withFixture(async (f) => {
    put(f, "verification/1/claims.json", claims(SAMPLE.observed));
    await refused(
      f,
      { outcome: "proved", report: undefined },
      "invalid-record",
      "data.report"
    );
  });
});

test("derived outcome warns when a record holds no row of its own cycle", async () => {
  await withFixture(async (f) => {
    put(f, "verification/1/claims.json", claims(SAMPLE.notProved));
    const first = await appendRecords(f.session, verification(), f.deps);
    assert.equal(first.warnings, undefined);

    put(f, "verification/2/claims.json", claims());

    const second = await appendRecords(
      f.session,
      verification({ cycle: 2, claims: ["verification/2/claims.json"] }),
      f.deps
    );

    assert.equal(second.warnings?.length, 1);
    assert.match(second.warnings?.[0] ?? "", /cycle 2/u);
  });
});

// SECTION: spec identity, REQ gaps, concerns and dispositions
const SPEC_PATH = "docs/verified.spec.md";

// A spec needs REQ identifiers in sequence, so REQ-12 means twelve requirements.
const specSource = (count: number) =>
  [
    "# Spec",
    "## At a Glance",
    "- What: it works.",
    "## Intent & Problem",
    "- Users need it.",
    "## Background",
    "- Notes.",
    "## Requirements",
    ...Array.from({ length: count }, (_unused, index) => [
      `### REQ-${index + 1} — Title ${index + 1}`,
      "- Acceptance: it works.",
    ]).flat(),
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

const putRoot = (f: Fixture, relative: string, body: string) => {
  const file = path.join(f.root, relative);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, body);
};

const claim = (id: string, req: string, extra: JsonObject = {}) =>
  Object.fromEntries(
    Object.entries({
      id,
      req,
      claim: `claim ${id}`,
      grade: "inspected",
      source: ["docs/a.md"],
      ...extra,
    }).filter(([, value]) => value !== undefined)
  );

const notProved = (
  id: string,
  req: string,
  reason: string,
  extra: JsonObject = {}
) =>
  claim(id, req, { grade: "not proved", source: undefined, reason, ...extra });

const warned = async (f: Fixture, data: JsonObject = {}) => {
  const result = await appendRecords(f.session, verification(data), f.deps);

  return result.warnings;
};

const observedRow = (id: string, req: string, extra: JsonObject = {}) => ({
  ...SAMPLE.observed,
  id,
  req,
  ...extra,
});

const specFields = (f: Fixture) => {
  const { data } = lastRecord(f);

  return {
    spec: data["spec"],
    specHash: data["specHash"],
    gaps: data["gaps"],
  };
};

const CONCERN = {
  id: "C1",
  questions: "claim A2 cannot fail",
  evidence: "verification/1/check.json shows it passes on the base revision",
  alternative: "grade A2 against the CLI exit code",
};

test("spec identity stores the governed hash of a bound spec and of a session-authored spec", async () => {
  await withFixture(async (f) => {
    const bound = ".scratch/dispatch-skills/20261023T0000Z-other/bound.spec.md";

    const authored = `${path
      .relative(f.root, f.session)
      .split(path.sep)
      .join("/")}/authored.spec.md`;

    putRoot(f, bound, specSource(3));
    putRoot(f, authored, specSource(2));
    put(f, "verification/1/claims.json", claims(claim("A1", "REQ-1")));
    put(
      f,
      "verification/2/claims.json",
      claims(claim("A1", "REQ-1"), claim("A2", "REQ-2"))
    );

    await append(f, { spec: bound });
    assert.deepEqual(specFields(f), {
      spec: bound,
      specHash: artifactHash("spec", specSource(3)),
      gaps: ["REQ-2", "REQ-3"],
    });

    await append(f, {
      cycle: 2,
      spec: authored,
      claims: ["verification/2/claims.json"],
    });
    assert.deepEqual(specFields(f), {
      spec: authored,
      specHash: artifactHash("spec", specSource(2)),
      gaps: [],
    });
  });
});

test("spec identity warns and stores only the path for a missing spec and for a directory", async () => {
  for (const spec of ["docs/missing.spec.md", "docs"]) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
    await withFixture(async (f) => {
      fs.mkdirSync(path.join(f.root, "docs"), { recursive: true });
      put(f, "verification/1/claims.json", claims(claim("A1", "REQ-1")));

      assert.deepEqual(await warned(f, { spec }), [
        `spec ${spec} cannot be read; REQ gaps not computed`,
      ]);
      assert.deepEqual(specFields(f), {
        spec,
        specHash: undefined,
        gaps: undefined,
      });
    });
  }
});

test("spec identity warns for a link that resolves outside the repository root", async () => {
  await withFixture(async (f) => {
    const outside = sessionFixture();

    try {
      fs.writeFileSync(path.join(outside.root, "out.spec.md"), specSource(1));
      fs.symlinkSync(
        outside.root,
        path.join(f.root, "linked"),
        process.platform === "win32" ? "junction" : "dir"
      );
      put(f, "verification/1/claims.json", claims(claim("A1", "REQ-1")));

      assert.deepEqual(await warned(f, { spec: "linked/out.spec.md" }), [
        "spec linked/out.spec.md cannot be read; REQ gaps not computed",
      ]);
      assert.equal(specFields(f).specHash, undefined);
    } finally {
      outside.cleanup();
    }
  }, false);
});

test("spec identity stores the hash and no gaps for a spec without a readable REQ list", async () => {
  await withFixture(async (f) => {
    putRoot(f, SPEC_PATH, "# Not a spec\n");
    put(f, "verification/1/claims.json", claims(claim("A1", "REQ-1")));

    assert.deepEqual(await warned(f, { spec: SPEC_PATH }), [
      `spec ${SPEC_PATH} has no readable REQ list; REQ gaps not computed`,
    ]);
    assert.deepEqual(specFields(f), {
      spec: SPEC_PATH,
      specHash: artifactHash("spec", "# Not a spec\n"),
      gaps: undefined,
    });
  });
});

test("spec identity stores the hash and no gaps or table for a no-op record", async () => {
  await withFixture(async (f) => {
    putRoot(f, SPEC_PATH, specSource(3));

    assert.equal(
      await warned(f, {
        outcome: "no-op",
        claims: undefined,
        report: undefined,
        spec: SPEC_PATH,
      }),
      undefined
    );
    assert.deepEqual(specFields(f), {
      spec: SPEC_PATH,
      specHash: artifactHash("spec", specSource(3)),
      gaps: undefined,
    });
    assert.equal(lastRecord(f).data["rows"], undefined);
  });
});

test("spec identity refuses an unsafe spec path naming data.spec", async () => {
  const unsafe = [
    "",
    "/etc/x.spec.md",
    "C:/x.spec.md",
    "../x.spec.md",
    "docs/../x.spec.md",
    "docs\\x.spec.md",
    "https://spec.md",
    "spec:foo",
  ];

  await withFixture(async (f) => {
    put(f, "verification/1/claims.json", claims(claim("A1", "REQ-1")));

    for (const spec of unsafe) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
      await refused(
        f,
        { spec },
        "invalid-record",
        "data.spec",
        "repository-relative path"
      ).catch((error: unknown) => {
        throw new Error(`${spec}: ${String(error)}`, { cause: error });
      });
    }
  });
});

test("an explicit-key retry with a different explicit outcome is a key conflict", async () => {
  await withFixture(async (f) => {
    put(f, "verification/1/claims.json", claims(SAMPLE.notProved));

    const key = "verification:1";

    await appendRecords(f.session, { ...verification(), key }, f.deps);
    await assert.rejects(
      appendRecords(
        f.session,
        { ...verification({ outcome: "proved" }), key },
        f.deps
      ),
      (error) => assertRefusal(error, "key-conflict", [])
    );
    assert.equal(verifications(f).length, 1);
  });
});

test("spec identity dedupes an exact retry although the stored record holds the spec fields and concerns", async () => {
  await withFixture(async (f) => {
    putRoot(f, SPEC_PATH, specSource(3));
    put(f, "verification/1/claims.json", {
      rows: [claim("A1", "REQ-1")],
      concerns: [CONCERN],
    });

    const first = await append(f, { spec: SPEC_PATH });
    const retry = await append(f, { spec: SPEC_PATH });

    assert.deepEqual(retry, { seq: first.seq, deduped: true });
    assert.deepEqual(lastRecord(f).data["gaps"], ["REQ-2", "REQ-3"]);
    assert.equal(verifications(f).length, 1);
  });
});

// The matcher compares whole tokens: the filler row names every REQ but 1, 3 and 12.
const FILLER = "REQ-2 REQ-4 REQ-5 REQ-6 REQ-7 REQ-8 REQ-9 REQ-10 REQ-11";

const storedGaps = async (f: Fixture, reqs: string[]) => {
  putRoot(f, SPEC_PATH, specSource(12));
  put(
    f,
    "verification/1/claims.json",
    claims(
      claim("F1", FILLER),
      ...reqs.map((req, index) => claim(`A${index + 1}`, req))
    )
  );
  await append(f, { spec: SPEC_PATH });

  return lastRecord(f).data["gaps"];
};

test("REQ gaps match whole identifiers only", async () => {
  const all = ["REQ-1", "REQ-3", "REQ-12"];

  const cases: [string, string[], string[]][] = [
    ["a list in one row", ["REQ-1", "REQ-2, REQ-12"], ["REQ-3"]],
    ["REQ-12 alone", ["REQ-12"], ["REQ-1", "REQ-3"]],
    ["REQ-10 does not cover REQ-1", ["REQ-10"], all],
    ["a prefix", ["XREQ-1"], all],
    ["a suffix", ["REQ-1a"], all],
    ["lower case", ["req-1"], all],
    ["semicolon list", ["REQ-1;REQ-3"], ["REQ-12"]],
    ["slash list", ["REQ-1 / REQ-3 / REQ-12"], []],
  ];

  for (const [label, reqs, gaps] of cases) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
    await withFixture(async (f) => {
      assert.deepEqual(await storedGaps(f, reqs), gaps, label);
    });
  }
});

test("REQ gaps are warned with the derived outcome and never refuse the append", async () => {
  await withFixture(async (f) => {
    putRoot(f, SPEC_PATH, specSource(12));
    put(
      f,
      "verification/1/claims.json",
      claims(
        claim("F1", "REQ-4 REQ-5 REQ-6 REQ-7 REQ-8 REQ-9 REQ-10 REQ-11"),
        claim("A1", "REQ-1"),
        claim("A2", "REQ-2, REQ-12")
      )
    );

    assert.deepEqual(await warned(f, { spec: SPEC_PATH }), ["REQ gaps: REQ-3"]);
    assert.equal(lastRecord(f).data["outcome"], "partial");
    assert.deepEqual(lastRecord(f).data["gaps"], ["REQ-3"]);
  });
});

test("REQ gaps close with a not proved corrections row", async () => {
  await withFixture(async (f) => {
    putRoot(f, SPEC_PATH, specSource(12));
    put(
      f,
      "verification/1/claims.json",
      claims(claim("F1", FILLER), claim("A1", "REQ-1 REQ-12"))
    );
    put(f, "verification/1/corrections.json", {
      rows: [notProved("A9", "REQ-3", "lanes arrive later")],
    });

    assert.equal(
      await warned(f, {
        spec: SPEC_PATH,
        corrections: "verification/1/corrections.json",
      }),
      undefined
    );
    assert.deepEqual(lastRecord(f).data["gaps"], []);
  });
});

test("REQ gaps close with a verifier-added observed row and keep the proved outcome", async () => {
  await withFixture(async (f) => {
    putRoot(f, SPEC_PATH, specSource(12));

    put(
      f,
      "verification/1/claims.json",
      claims(
        observedRow("A1", "REQ-1 REQ-2 REQ-4 REQ-5 REQ-6 REQ-7 REQ-8 REQ-9"),
        observedRow("A1.1", "REQ-10 REQ-11 REQ-12", { added: true }),
        observedRow("A1.2", "REQ-3", { added: true })
      )
    );
    await append(f, { spec: SPEC_PATH, outcome: "proved" });
    assert.deepEqual(lastRecord(f).data["gaps"], []);
    assert.equal(lastRecord(f).data["outcome"], "proved");
  });
});

test("REQ gaps count a carried row of an earlier cycle and read the placeholder table", async () => {
  await withFixture(async (f) => {
    putRoot(f, SPEC_PATH, specSource(3));
    put(
      f,
      "verification/1/claims.json",
      claims(claim("A1", "REQ-1"), claim("A2", "REQ-2"))
    );
    put(f, "verification/2/claims.json", claims(claim("A3", "REQ-3")));

    await append(f, { spec: SPEC_PATH });
    assert.deepEqual(lastRecord(f).data["gaps"], ["REQ-3"]);

    // A placeholder: partial, one open issue, the spec and no file.
    await append(f, {
      cycle: 2,
      outcome: "partial",
      open: ["2:V1"],
      claims: undefined,
      spec: SPEC_PATH,
    });
    assert.deepEqual(lastRecord(f).data["gaps"], ["REQ-3"]);
    assert.equal(storedTable(lastRecord(f).data).rows.length, 2);

    await append(f, {
      cycle: 2,
      spec: SPEC_PATH,
      claims: ["verification/2/claims.json"],
    });
    assert.deepEqual(lastRecord(f).data["gaps"], []);
    assert.equal(storedTable(lastRecord(f).data).rows.length, 3);
  });
});

test("REQ gaps keep carried rows through the row ID lifecycle of later cycles", async () => {
  await withFixture(async (f) => {
    put(
      f,
      "verification/1/claims.json",
      claims(
        claim("A1", "REQ-1"),
        claim("A2", "REQ-2"),
        claim("A1.1", "REQ-1", { added: true })
      )
    );
    await append(f);

    put(
      f,
      "verification/2/claims.json",
      claims(
        claim("A1", "REQ-1", {
          grade: "tested",
          source: undefined,
          evidence: ["verification/1/check.json"],
        }),
        claim("A3", "REQ-3"),
        claim("A2.1", "REQ-2", { added: true })
      )
    );
    assert.equal(
      await warned(f, { cycle: 2, claims: ["verification/2/claims.json"] }),
      undefined
    );

    const ids = () =>
      storedTable(lastRecord(f).data).rows.map(
        ({ id, cycle }) => `${id}@${cycle}`
      );

    assert.deepEqual(ids(), ["A1@2", "A2@1", "A1.1@1", "A3@2", "A2.1@2"]);

    // A re-check in the same cycle continues the added-row numbering.
    put(
      f,
      "verification/2/recheck.json",
      claims(claim("A2.2", "REQ-2", { added: true }))
    );
    await append(f, { cycle: 2, claims: ["verification/2/recheck.json"] });
    assert.deepEqual(ids().slice(3), ["A3@2", "A2.1@2", "A2.2@2"]);

    // Without an assignment every verifier row takes the cycle form and no flag.
    put(
      f,
      "verification/3/claims.json",
      claims(claim("A3.1", "REQ-3"), claim("A3.2", "REQ-1"))
    );
    await append(f, { cycle: 3, claims: ["verification/3/claims.json"] });
    assert.equal(ids().length, 8);
    assert.deepEqual(ids().slice(6), ["A3.1@3", "A3.2@3"]);
  });
});

test("a reused row ID that changes a carried REQ or claim refuses and names the ID", async () => {
  const replaced = "row A1 replaces a carried row of REQ-1: claim A1";

  const second = async (
    rows: unknown[],
    expected: string | undefined,
    corrections?: unknown[]
  ) => {
    await withFixture(async (f) => {
      put(f, "verification/1/claims.json", claims(claim("A1", "REQ-1")));
      await append(f);
      put(f, "verification/2/claims.json", claims(...rows));

      if (corrections) {
        put(f, "verification/2/corrections.json", { rows: corrections });
      }

      const data = {
        cycle: 2,
        outcome: undefined,
        claims: ["verification/2/claims.json"],
        ...(corrections && { corrections: "verification/2/corrections.json" }),
      };

      if (expected === undefined) {
        assert.equal(await warned(f, data), undefined);

        return;
      }

      await refused(f, data, "invalid-record", expected, "give the new claim");
      assert.equal(verifications(f).length, 1);
    });
  };

  await second([claim("A1", "REQ-2", { claim: "claim A1" })], replaced);
  await second([claim("A1", "REQ-1", { claim: "another claim" })], replaced);
  await second(
    [
      claim("A1", "REQ-1", {
        grade: "tested",
        source: undefined,
        evidence: ["verification/1/check.json"],
      }),
    ],
    undefined
  );
  await second([claim("A2", "REQ-2")], replaced, [
    notProved("A1", "REQ-3", "re-check declined"),
  ]);
  // A same-claim re-grade first does not hide a later replacement; each ID names once.
  await second([claim("A1", "REQ-1")], replaced, [
    notProved("A1", "REQ-3", "re-check declined"),
  ]);
  await second([claim("A1", "REQ-2")], replaced, [
    notProved("A1", "REQ-3", "re-check declined"),
  ]);
});

test("row contract names the grade of a row that lacks a field", async () => {
  await withFixture(async (f) => {
    put(
      f,
      "verification/1/claims.json",
      claims(omit(SAMPLE.observed, "action"))
    );
    await refused(
      f,
      {},
      "invalid-record",
      "field action",
      "for grade observed"
    );
  });
});

test("row contract names every gap of every row in one refusal", async () => {
  await withFixture(async (f) => {
    put(
      f,
      "verification/1/claims.json",
      claims(
        omit(SAMPLE.observed, "action"),
        SAMPLE.tested,
        omit(SAMPLE.inspected, "source")
      )
    );
    await refused(
      f,
      {},
      "invalid-record",
      "row 0",
      "id C1",
      "field action",
      "row 2",
      "id C3",
      "field source"
    );
  });

  await withFixture(async (f) => {
    put(
      f,
      "verification/1/claims.json",
      claims(omit(omit(SAMPLE.observed, "action"), "observed"))
    );
    await refused(
      f,
      {},
      "invalid-record",
      "id C1",
      "field action",
      "field observed",
      "for grade observed"
    );
  });
});

test("row contract names a bad row of the claims file and of the corrections file together", async () => {
  await withFixture(async (f) => {
    put(
      f,
      "verification/1/claims.json",
      claims(omit(SAMPLE.notProved, "reason"))
    );
    put(
      f,
      "verification/1/corrections.json",
      claims({ ...SAMPLE.notProved, id: "C9", grade: "observed" })
    );
    await refused(
      f,
      { corrections: "verification/1/corrections.json" },
      "invalid-record",
      "verification/1/claims.json",
      "id C4",
      "field reason",
      "verification/1/corrections.json",
      "id C9",
      "field grade"
    );
  });
});

test("row contract gives a row with an unknown grade no grade-specific gap", async () => {
  await withFixture(async (f) => {
    put(
      f,
      "verification/1/claims.json",
      claims({ ...omit(SAMPLE.notProved, "reason"), grade: "proved" })
    );

    let message = "";

    await assert.rejects(append(f), (error) => {
      message = narrow(error, refusal).message ?? "";

      return assertRefusal(error, "invalid-record", ["field grade"]);
    });
    assert.doesNotMatch(message, /field (?:issue|reason)/u);
  });
});

test("row contract refuses a row with a null list and another gap as an invalid record", async () => {
  await withFixture(async (f) => {
    put(
      f,
      "verification/1/claims.json",
      claims({ ...omit(SAMPLE.observed, "action"), evidence: null })
    );
    await refused(
      f,
      {},
      "invalid-record",
      "id C1",
      "field evidence",
      "field action"
    );
  });
});

test("row contract lets a corrections row replace a claims row of the same record by id", async () => {
  await withFixture(async (f) => {
    put(f, "verification/1/claims.json", claims(SAMPLE.notProved));
    put(
      f,
      "verification/1/corrections.json",
      claims({ ...SAMPLE.notProved, reason: "declined re-check" })
    );
    await append(f, { corrections: "verification/1/corrections.json" });

    const { rows } = storedTable(lastRecord(f).data);
    assert.deepEqual(
      rows.map(({ id, reason }) => `${id}:${reason}`),
      ["C4:declined re-check"]
    );
  });
});

test("derived outcome is stored when the record omits it and an identical retry dedupes", async () => {
  const cases: {
    label: string;
    file: unknown;
    data: JsonObject;
    derived: string;
  }[] = [
    {
      label: "all observed",
      file: claims(SAMPLE.observed),
      data: {},
      derived: "proved",
    },
    {
      label: "open issue",
      file: claims(SAMPLE.observed),
      data: { open: ["1:V1"] },
      derived: "partial",
    },
    {
      label: "mixed grades",
      file: claims(SAMPLE.observed, SAMPLE.inspected),
      data: {},
      derived: "partial",
    },
    {
      label: "no file",
      file: undefined,
      data: { claims: undefined, report: undefined },
      derived: "no-op",
    },
  ];

  for (const { label, file, data, derived } of cases) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
    await withFixture(async (f) => {
      if (file !== undefined) {
        put(f, "verification/1/claims.json", file);
      }

      const input = { ...data, outcome: undefined };
      const first = await append(f, input);
      assert.equal(lastRecord(f).data["outcome"], derived, label);

      const retry = await append(f, input);
      assert.deepEqual(retry, { seq: first.seq, deduped: true }, label);
      assert.equal(verifications(f).length, 1, label);
    });
  }
});

test("derived outcome refuses a stated outcome after an append that omitted it", async () => {
  await withFixture(async (f) => {
    put(
      f,
      "verification/1/claims.json",
      claims(SAMPLE.observed, SAMPLE.inspected)
    );
    await append(f, { outcome: undefined });
    await refused(f, { outcome: "proved" }, "invalid-record", "data.outcome");
  });
});

test("concern contract stores concerns with the record cycle in file order", async () => {
  await withFixture(async (f) => {
    const second = { ...CONCERN, id: "C2", questions: "lane shares a port" };

    put(f, "verification/1/claims.json", {
      rows: [claim("A1", "REQ-1")],
      concerns: [CONCERN, second],
    });
    await append(f);

    assert.deepEqual(lastRecord(f).data["concerns"], [
      { ...CONCERN, cycle: 1 },
      { ...second, cycle: 1 },
    ]);
  });

  await withFixture(async (f) => {
    put(f, "verification/1/claims.json", { concerns: [CONCERN] });
    await append(f);

    assert.deepEqual(lastRecord(f).data["rows"], []);
    assert.deepEqual(lastRecord(f).data["concerns"], [
      { ...CONCERN, cycle: 1 },
    ]);
  });
});

test("concern contract refuses a malformed concern naming the file, index and key", async () => {
  const cases: [string, unknown, string[]][] = [
    [
      "no alternative",
      [omit(CONCERN, "alternative")],
      ["concern 0", "alternative"],
    ],
    [
      "blank questions",
      [{ ...CONCERN, questions: " " }],
      ["concern 0", "questions"],
    ],
    ["no evidence", [omit(CONCERN, "evidence")], ["concern 0", "evidence"]],
    ["id X1", [CONCERN, { ...CONCERN, id: "X1" }], ["concern 1", "key id"]],
    ["id C0", [{ ...CONCERN, id: "C0" }], ["concern 0", "key id"]],
    ["id C01", [{ ...CONCERN, id: "C01" }], ["concern 0", "key id"]],
    [
      "unknown key",
      [{ ...CONCERN, extra: "x" }],
      ["concern 0", "unknown key extra"],
    ],
    ["not an object", ["C1"], ["concern 0", "an object"]],
    ["not an array", { id: "C1" }, ["key concerns", "array"]],
    ["null", null, ["key concerns", "array"]],
  ];

  for (const [label, concerns, parts] of cases) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
    await withFixture(async (f) => {
      put(f, "verification/1/claims.json", {
        rows: [claim("A1", "REQ-1")],
        concerns,
      });
      await refused(
        f,
        {},
        "invalid-input",
        "data.claims.0",
        "verification/1/claims.json",
        ...parts
      ).catch((error: unknown) => {
        throw new Error(`${label}: ${String(error)}`, { cause: error });
      });
    });
  }
});

test("concern contract refuses concerns and added rows in a corrections file", async () => {
  await withFixture(async (f) => {
    put(f, "verification/1/claims.json", claims(claim("A1", "REQ-1")));
    put(f, "verification/1/corrections.json", { concerns: [CONCERN] });
    await refused(
      f,
      { corrections: "verification/1/corrections.json" },
      "invalid-input",
      "data.corrections",
      "verification/1/corrections.json",
      "unknown key concerns"
    );

    put(f, "verification/1/corrections.json", {
      rows: [{ ...SAMPLE.notProved, id: "A9", added: true }],
    });
    await refused(
      f,
      { corrections: "verification/1/corrections.json" },
      "invalid-record",
      "verification/1/corrections.json",
      "id A9",
      "field added",
      "no such field"
    );
  });
});

test("concern contract stores an added row and carries it, and refuses a non-boolean flag", async () => {
  await withFixture(async (f) => {
    put(
      f,
      "verification/1/claims.json",
      claims(claim("A1.1", "REQ-1", { added: true }), claim("A1.2", "REQ-2"))
    );
    await append(f);

    const rowsOf = () => storedTable(lastRecord(f).data).rows;
    assert.equal(rowsOf()[0]?.added, true);
    assert.equal(rowsOf()[1]?.added, undefined);

    put(f, "verification/2/claims.json", claims(claim("A3", "REQ-3")));
    await append(f, { cycle: 2, claims: ["verification/2/claims.json"] });
    assert.deepEqual(
      rowsOf().map(({ id, added }) => `${id}:${String(added)}`),
      ["A1.1:true", "A1.2:undefined", "A3:undefined"]
    );

    put(
      f,
      "verification/3/claims.json",
      claims(claim("A3.1", "REQ-3", { added: "yes" }))
    );
    await refused(
      f,
      { cycle: 3, claims: ["verification/3/claims.json"] },
      "invalid-record",
      "id A3.1",
      "field added",
      "a boolean"
    );
  });
});

const concernsOf = (f: Fixture) =>
  storedTable(lastRecord(f).data).concerns.map(
    ({ id, reported, cycle }) =>
      `${cycle}:${id}${reported === undefined ? "" : `<${reported}`}`
  );

test("concern carry keeps earlier concerns unchanged before the record's own", async () => {
  await withFixture(async (f) => {
    put(f, "verification/1/claims.json", {
      rows: [claim("A1", "REQ-1")],
      concerns: [CONCERN],
    });
    await append(f);

    put(f, "verification/2/claims.json", {
      rows: [claim("A2", "REQ-2")],
      concerns: [{ ...CONCERN, questions: "the cycle 2 question" }],
    });
    assert.equal(
      await warned(f, { cycle: 2, claims: ["verification/2/claims.json"] }),
      undefined
    );
    assert.deepEqual(lastRecord(f).data["concerns"], [
      { ...CONCERN, cycle: 1 },
      { ...CONCERN, cycle: 2, questions: "the cycle 2 question" },
    ]);

    // A record of another target carries no concern.
    put(f, "verification/3/claims.json", claims(claim("A3", "REQ-3")));
    await append(f, {
      cycle: 3,
      target: "other",
      claims: ["verification/3/claims.json"],
    });
    assert.equal(lastRecord(f).data["concerns"], undefined);
  });
});

test("concern carry stores an exact repeat once and renumbers a repeated ID with other text", async () => {
  await withFixture(async (f) => {
    const reworded = { ...CONCERN, questions: "from the second file" };

    put(f, "verification/1/claims.json", {
      rows: [claim("A1", "REQ-1")],
      concerns: [CONCERN, CONCERN],
    });
    put(f, "verification/1/second.json", { concerns: [reworded] });

    // An identical repeat in one file and in a later file stores nothing; other text takes the next number.
    assert.deepEqual(
      await warned(f, {
        claims: ["verification/1/claims.json", "verification/1/second.json"],
      }),
      ["concern 1:C1 stored as 1:C2"]
    );
    assert.deepEqual(concernsOf(f), ["1:C1", "1:C2<C1"]);

    // A re-check record of the same cycle reports C1 again: the original and the renumbered text both match.
    put(f, "verification/1/recheck.json", { concerns: [CONCERN, reworded] });
    assert.equal(
      await warned(f, { claims: ["verification/1/recheck.json"] }),
      undefined
    );
    assert.deepEqual(concernsOf(f), ["1:C1", "1:C2<C1"]);

    // A third text under C1 is a new concern.
    put(f, "verification/1/third.json", {
      concerns: [{ ...CONCERN, questions: "from the third file" }],
    });
    assert.deepEqual(
      await warned(f, { claims: ["verification/1/third.json"] }),
      ["concern 1:C1 stored as 1:C3"]
    );
    assert.deepEqual(concernsOf(f), ["1:C1", "1:C2<C1", "1:C3<C1"]);

    // The same text in another cycle is a concern of that cycle.
    put(f, "verification/2/claims.json", {
      rows: [claim("A2", "REQ-2")],
      concerns: [CONCERN],
    });
    assert.equal(
      await warned(f, { cycle: 2, claims: ["verification/2/claims.json"] }),
      undefined
    );
    assert.deepEqual(concernsOf(f), ["1:C1", "1:C2<C1", "1:C3<C1", "2:C1"]);

    // An ID above the safe integer range still renumbers exactly and an identical repeat of it is dropped.
    const big = { ...CONCERN, id: "C9007199254740993" };
    put(f, "verification/1/big.json", {
      concerns: [big, big, { ...big, questions: "the big repeat" }],
    });
    assert.deepEqual(await warned(f, { claims: ["verification/1/big.json"] }), [
      "concern 1:C9007199254740993 stored as 1:C9007199254740994",
    ]);
    assert.deepEqual(concernsOf(f).slice(4), [
      "1:C9007199254740993",
      "1:C9007199254740994<C9007199254740993",
    ]);
  });
});

const ruling = (subject: string, value: string) => ({
  kind: "ruling",
  by: "orchestrator",
  key: `ruling:${subject}:${value}`,
  data: { subject, ruling: value, rationale: "checked against the evidence" },
});

test("concern ruling appends silently for a stored ID and warns for an unmatched subject", async () => {
  await withFixture(async (f) => {
    put(f, "verification/1/claims.json", {
      rows: [claim("A1", "REQ-1")],
      concerns: [CONCERN, { ...CONCERN, questions: "a second question" }],
    });
    await append(f);

    const rule = async (subject: string, value: string) => {
      const result = await appendRecords(
        f.session,
        ruling(subject, value),
        f.deps
      );

      assert.equal(result.deduped, false);

      return result.warnings;
    };

    assert.equal(await rule("concern:1:C2", "accepted"), undefined);
    assert.equal(await rule("concern:1:C1", "deferred"), undefined);
    assert.deepEqual(await rule("concern:1:C3", "accepted"), [
      "concern subject concern:1:C3 matches no stored concern",
    ]);
    assert.deepEqual(await rule("concern:2:C1", "rejected"), [
      "concern subject concern:2:C1 matches no stored concern",
    ]);
    assert.deepEqual(await rule("concern:C1", "accepted"), [
      "concern subject concern:C1 matches no stored concern",
    ]);
    assert.equal(
      foldLedger(f.session).records.filter((row) => row.kind === "ruling")
        .length,
      5
    );
  });
});

test("concern ruling with a value outside the rulings refuses at append; a stored row still folds", async () => {
  await withFixture(async (f) => {
    put(f, "verification/1/claims.json", {
      rows: [claim("A1", "REQ-1")],
      concerns: [CONCERN],
    });
    await append(f);

    const before = foldLedger(f.session).lastSeq;

    await assert.rejects(
      appendRecords(f.session, ruling("concern:1:C1", "accept"), f.deps),
      (error) =>
        assertRefusal(error, "invalid-record", [
          "data.ruling",
          "accepted, rejected, duplicate, deferred",
        ])
    );
    assert.equal(foldLedger(f.session).lastSeq, before);

    // A row stored before the refusal bypasses the append contract and must still fold.
    writeDb(f.session, (tx) => {
      insertLedgerRows(tx, [
        {
          seq: before + 1,
          at: "2026-01-01T00:00:00.000Z",
          ...ruling("concern:1:C1", "accept"),
        },
      ]);
    });

    const fold = foldLedger(f.session);
    assert.equal(fold.lastSeq, before + 1);
    assert.equal(fold.records.at(-1)?.data["ruling"], "accept");
  });
});

test("concern ruling leaves rulings of other subjects without a concern warning", async () => {
  await withFixture(async (f) => {
    const result = await appendRecords(
      f.session,
      ruling("verification:1:V1", "accepted"),
      f.deps
    );

    assert.equal(result.warnings, undefined);
  });
});

// SECTION: covers and late-fix warnings
const FIX_A = "1".repeat(40);
const FIX_B = "2".repeat(40);

const appendOpened = async (f: Fixture) =>
  await appendRecords(
    f.session,
    {
      kind: "integrate",
      by: "tool",
      data: {
        phase: "opened",
        path: ".state/worktrees/integration",
        branch: "dispatch/test/integration",
        base: HEAD,
        dest: { path: f.root, branch: "main" },
      },
    },
    f.deps
  );

const appendFix = async (f: Fixture, commit: string) =>
  await appendRecords(
    f.session,
    {
      kind: "integrate",
      by: "tool",
      data: { phase: "fix", commit, reason: "repair" },
    },
    f.deps
  );

// Observed rows prove, inspected rows give partial, and no claims file gives no-op.
const appendCycle = async (
  f: Fixture,
  cycle: number,
  outcome: "proved" | "partial" | "no-op",
  data: JsonObject = {}
) => {
  if (outcome !== "no-op") {
    put(f, `verification/${cycle}/claims.json`, {
      rows: [outcome === "proved" ? SAMPLE.observed : SAMPLE.inspected],
    });
  }

  return await appendRecords(
    f.session,
    verification({
      cycle,
      outcome,
      claims:
        outcome === "no-op" ? undefined : [`verification/${cycle}/claims.json`],
      ...data,
    }),
    f.deps
  );
};

const appendRuling = async (f: Fixture, subject: string, value: string) =>
  await appendRecords(f.session, ruling(subject, value), f.deps);

const rulingWarnings = async (f: Fixture, subject: string, value: string) => {
  const result = await appendRuling(f, subject, value);

  return result.warnings;
};

test("covers validation stores full object IDs as given and reads an empty list as absent", async () => {
  await withFixture(async (f) => {
    await appendOpened(f);
    put(f, "verification/1/claims.json", { rows: [SAMPLE.tested] });
    const long = "f".repeat(64);

    const result = await append(f, {
      outcome: "proved",
      covers: [FIX_A, long],
    });

    assert.deepEqual(lastRecord(f).data["covers"], [FIX_A, long]);
    assert.deepEqual(result.warnings, [
      `covers ${FIX_A} in cycle 1 matches no late fix`,
      `covers ${long} in cycle 1 matches no late fix`,
    ]);
  });

  await withFixture(async (f) => {
    put(f, "verification/1/claims.json", { rows: [SAMPLE.tested] });
    const result = await append(f, { outcome: "proved", covers: [] });

    assert.deepEqual(lastRecord(f).data["covers"], []);
    assert.equal(result.warnings, undefined);
  });
});

test("covers validation refuses a malformed list naming the field and the entry", async () => {
  await withFixture(async (f) => {
    const cases: [JsonValue, string][] = [
      [[FIX_A, "abc123"], "data.covers.1"],
      [["A".repeat(40)], "data.covers.0"],
      [[5], "data.covers.0"],
      [FIX_A, "data.covers"],
      [{ commit: FIX_A }, "data.covers"],
    ];

    for (const [covers, field] of cases) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
      await refused(f, { covers }, "invalid-record", field);
    }
  });
});

test("covers warns once for an unknown commit and warns of nothing before an opening", async () => {
  await withFixture(async (f) => {
    put(f, "verification/1/claims.json", { rows: [SAMPLE.tested] });

    const result = await append(f, { outcome: "proved", covers: [FIX_A] });

    assert.equal(result.warnings, undefined);
  });

  await withFixture(async (f) => {
    await appendOpened(f);
    put(f, "verification/1/claims.json", { rows: [SAMPLE.tested] });
    const result = await append(f, { outcome: "proved", covers: [FIX_A] });

    assert.deepEqual(result.warnings, [
      `covers ${FIX_A} in cycle 1 matches no late fix`,
    ]);
    assert.deepEqual(
      lateFixes(foldLedger(f.session)).warnings.integration,
      result.warnings
    );
  });
});

test("covers gives a silent re-check for a late fix and the stored ledger reads it re-checked", async () => {
  await withFixture(async (f) => {
    await appendOpened(f);
    await appendCycle(f, 1, "proved");
    await appendFix(f, FIX_A);
    const result = await appendCycle(f, 2, "partial", { covers: [FIX_A] });

    assert.equal(result.warnings, undefined);
    assert.deepEqual(
      lateFixes(foldLedger(f.session)).fixes.map((row) => [
        row.commit,
        row.state,
        row.cycle,
      ]),
      [[FIX_A, "re-checked", 2]]
    );
  });
});

test("covers on a no-op record warns that it re-checks nothing, with the outcome stated or derived", async () => {
  for (const outcome of ["no-op", undefined]) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
    await withFixture(async (f) => {
      await appendOpened(f);

      const result = await append(f, {
        outcome,
        claims: undefined,
        covers: [FIX_A],
      });

      assert.deepEqual(result.warnings, [
        "covers in cycle 1 re-checks nothing (no-op record)",
      ]);
    });
  }
});

test("covers on a record of another tree warns only about the other tree with and without an opening", async () => {
  for (const opening of [false, true]) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
    await withFixture(async (f) => {
      if (opening) {
        await appendOpened(f);
      }

      const noop = await append(f, {
        target: "other",
        outcome: "no-op",
        claims: undefined,
        covers: [FIX_A],
      });

      assert.deepEqual(noop.warnings, [
        "covers in cycle 1 re-checks nothing (record of another tree)",
      ]);

      put(f, "verification/2/claims.json", { rows: [SAMPLE.tested] });

      const partial = await append(f, {
        cycle: 2,
        outcome: "proved",
        target: "other",
        claims: ["verification/2/claims.json"],
        covers: [FIX_A],
      });

      assert.deepEqual(partial.warnings, [
        "covers in cycle 2 re-checks nothing (record of another tree)",
      ]);
    });
  }
});

test("covers names the stored ledger warning when the first proof record moves the window past its fix", async () => {
  await withFixture(async (f) => {
    await appendOpened(f);
    await appendCycle(f, 1, "no-op");
    await appendFix(f, FIX_A);
    const result = await appendCycle(f, 2, "proved", { covers: [FIX_A] });

    assert.deepEqual(result.warnings, [
      `covers ${FIX_A} in cycle 2 matches no late fix`,
    ]);
    assert.deepEqual(
      lateFixes(foldLedger(f.session)).warnings.integration,
      result.warnings
    );
  });
});

test("covers moves an earlier late-fix ruling to unmatched and a later append repeats nothing", async () => {
  await withFixture(async (f) => {
    await appendOpened(f);
    await appendCycle(f, 1, "no-op");
    await appendFix(f, FIX_A);
    assert.equal(
      await rulingWarnings(f, `late-fix:${FIX_A}`, "unaffected"),
      undefined
    );

    const moved = await appendCycle(f, 2, "proved");

    assert.deepEqual(moved.warnings, [
      `late-fix subject late-fix:${FIX_A} matches no late fix`,
    ]);

    const later = await appendCycle(f, 3, "partial");

    assert.equal(later.warnings, undefined);
  });
});

test("late-fix ruling warns for an unknown commit or a value other than unaffected and moves no proof", async () => {
  await withFixture(async (f) => {
    const opened = await appendOpened(f);
    await appendCycle(f, 1, "proved");
    await appendFix(f, FIX_A);

    const proof = () =>
      currentRuntimeVerification(foldLedger(f.session), opened.seq)?.seq;

    const before = proof();
    assert.notEqual(before, undefined);

    assert.equal(
      await rulingWarnings(f, `late-fix:${FIX_A}`, "unaffected"),
      undefined
    );
    assert.deepEqual(
      await rulingWarnings(f, `late-fix:${FIX_B}`, "unaffected"),
      [`late-fix subject late-fix:${FIX_B} matches no late fix`]
    );
    assert.deepEqual(await rulingWarnings(f, `late-fix:${FIX_A}`, "rejected"), [
      `late-fix ruling rejected on late-fix:${FIX_A} is not unaffected`,
    ]);
    assert.equal(proof(), before);
  });
});

// SECTION: owed not proved rows assembled from the assignment
const putAssignment = (f: Fixture, cycle: number, body: unknown) => {
  put(f, `verification/${cycle}/assignment.json`, body);
};

const assigned = (id: string, req: string) => ({
  id,
  req,
  claim: `claim ${id}`,
});

// Text of `observedRow`, so a carried observed row still matches its assignment.
const assignedRow = (id: string, req: string) => ({
  ...assigned(id, req),
  claim: SAMPLE.observed.claim,
});

const storedRows = (f: Fixture) =>
  storedTable(lastRecord(f).data).rows.map(
    ({ id, req, grade, cycle, reason }) => ({ id, req, grade, cycle, reason })
  );

test("owed rows: a missing claim and an uncovered REQ are stored in the record with one warning", async () => {
  await withFixture(async (f) => {
    putRoot(f, SPEC_PATH, specSource(3));
    putAssignment(f, 1, {
      claims: [assigned("A1", "REQ-1"), assigned("A2", "REQ-2")],
      uncovered: [{ req: "REQ-3", reason: "needs a browser" }],
    });
    put(f, "verification/1/claims.json", claims(claim("A1", "REQ-1")));

    // The derived outcome reads the full table, so the owed rows refuse `proved`.
    await refused(
      f,
      { outcome: "proved", spec: SPEC_PATH },
      "invalid-record",
      'expected "partial"'
    );

    assert.deepEqual(await warned(f, { spec: SPEC_PATH }), [
      "assembled not proved rows A2, A3; stored in the record",
    ]);
    assert.deepEqual(storedRows(f), [
      {
        id: "A1",
        req: "REQ-1",
        grade: "inspected",
        cycle: 1,
        reason: undefined,
      },
      {
        id: "A2",
        req: "REQ-2",
        grade: "not proved",
        cycle: 1,
        reason: "no claims or corrections row grades this assigned claim",
      },
      {
        id: "A3",
        req: "REQ-3",
        grade: "not proved",
        cycle: 1,
        reason: "needs a browser",
      },
    ]);
    assert.deepEqual(lastRecord(f).data["gaps"], []);
    assert.equal(lastRecord(f).data["corrections"], undefined);
    assert.equal(
      fs.existsSync(path.join(f.session, "verification/1/corrections.json")),
      false
    );

    // An exact retry dedupes instead of conflicting on the stored rows.
    const before = foldLedger(f.session).lastSeq;
    await append(f, { spec: SPEC_PATH });
    assert.equal(foldLedger(f.session).lastSeq, before);
  });
});

test("owed rows: a named corrections file stays byte-identical and the additions live in the record", async () => {
  await withFixture(async (f) => {
    putAssignment(f, 1, {
      claims: [assigned("A1", "REQ-1"), assigned("A2", "REQ-2")],
      uncovered: [{ req: "REQ-3", reason: "needs a browser" }],
    });
    put(f, "verification/1/claims.json", claims(claim("A1", "REQ-1")));
    put(f, "verification/1/corrections.json", {
      rows: [notProved("A2", "REQ-2", "own reason")],
    });

    const read = () =>
      fs.readFileSync(
        path.join(f.session, "verification/1/corrections.json"),
        "utf-8"
      );

    const before = read();

    assert.deepEqual(
      await warned(f, { corrections: "verification/1/corrections.json" }),
      ["assembled not proved rows A3; stored in the record"]
    );
    assert.deepEqual(
      storedRows(f).map(({ id, reason }) => [id, reason]),
      [
        ["A1", undefined],
        ["A3", "needs a browser"],
        ["A2", "own reason"],
      ]
    );
    assert.equal(read(), before);
  });
});

test("owed rows: nothing missing, no assignment or a no-op record adds no row", async () => {
  await withFixture(async (f) => {
    putAssignment(f, 1, {
      claims: [assigned("A1", "REQ-1")],
      uncovered: [{ req: "REQ-2", reason: "later" }],
    });
    put(
      f,
      "verification/1/claims.json",
      claims(
        claim("A1", "REQ-1"),
        notProved("A2", "REQ-2", "later", { added: true })
      )
    );

    assert.equal(await warned(f), undefined);
    assert.equal(storedRows(f).length, 2);
  });

  await withFixture(async (f) => {
    put(f, "verification/1/claims.json", claims(claim("A1", "REQ-1")));

    assert.equal(await warned(f), undefined);
    assert.equal(storedRows(f).length, 1);
  });

  // No file is named: the record stays a no-op and the assignment owes nothing.
  await withFixture(async (f) => {
    putAssignment(f, 1, { claims: [assigned("A1", "REQ-1")] });

    const warnings = await warned(f, {
      outcome: "no-op",
      claims: undefined,
      report: undefined,
    });

    assert.equal(warnings, undefined);
    assert.equal(lastRecord(f).data["rows"], undefined);
  });
});

test("owed rows: an unparsable assignment refuses a claims file and warns on a corrections-only record", async () => {
  await withFixture(async (f) => {
    put(f, "verification/1/assignment.json", "{broken");
    put(f, "verification/1/claims.json", claims(claim("A1", "REQ-1")));

    await refused(
      f,
      {},
      "invalid-record",
      "verification/1/claims.json assignment-mismatch: verification/1/assignment.json is not UTF-8 JSON"
    );
  });

  await withFixture(async (f) => {
    put(f, "verification/1/assignment.json", "{broken");
    put(f, "verification/1/corrections.json", { retire: [] });

    assert.deepEqual(
      await warned(f, {
        claims: [],
        corrections: "verification/1/corrections.json",
      }),
      [
        "verification/1/assignment.json cannot be parsed: is not UTF-8 JSON; owed not proved rows not assembled",
        "cycle 1 holds no claim row of its own",
      ]
    );
  });
});

test("claims checks run inline: one refusal joins an assignment mismatch and a missing evidence file", async () => {
  await withFixture(async (f) => {
    putAssignment(f, 1, { claims: [assigned("A1", "REQ-1")] });
    put(
      f,
      "verification/1/claims.json",
      claims(
        observedRow("A1", "REQ-1", { evidence: ["verification/1/gone.png"] })
      )
    );

    await refused(
      f,
      {},
      "invalid-record",
      /claims\.json row 0 id A1 field evidence: verification\/1\/gone\.png/u,
      "verification/1/claims.json id A1 assignment-mismatch: req and claim must match the assignment (REQ-1: claim A1)"
    );
  });
});

test("claims checks run inline: a lane claims file is compared to the cycle assignment and an added row passes", async () => {
  await withFixture(async (f) => {
    putAssignment(f, 1, {
      claims: [assigned("A1", "REQ-1"), assigned("A2", "REQ-2")],
      lanes: [
        { claims: ["A1"], resources: [] },
        { claims: ["A2"], resources: [] },
      ],
    });
    put(f, "verification/1/lane-1/claims.json", claims(claim("A1", "REQ-9")));

    await refused(
      f,
      { claims: ["verification/1/lane-1/claims.json"] },
      "invalid-record",
      "verification/1/lane-1/claims.json id A1 assignment-mismatch: req and claim must match the assignment (REQ-1: claim A1)"
    );

    put(
      f,
      "verification/1/lane-1/claims.json",
      claims(claim("A1", "REQ-1"), claim("A3", "REQ-3", { added: true }))
    );
    await append(f, { claims: ["verification/1/lane-1/claims.json"] });
    assert.deepEqual(
      storedRows(f).map(({ id }) => id),
      ["A1", "A3", "A2"]
    );
  });
});

test("owed rows: an empty claims file leaves every assigned claim to the owed rows", async () => {
  await withFixture(async (f) => {
    putAssignment(f, 1, { claims: [assigned("A1", "REQ-1")], uncovered: [] });
    put(f, "verification/1/claims.json", claims());

    assert.deepEqual(await warned(f), [
      "assembled not proved rows A1; stored in the record",
    ]);
    assert.deepEqual(
      storedRows(f).map(({ id, grade }) => [id, grade]),
      [["A1", "not proved"]]
    );
  });
});

test("owed rows: the next A<n> skips assigned, carried and added IDs and a repeat REQ is added once", async () => {
  await withFixture(async (f) => {
    putAssignment(f, 1, {
      claims: [assigned("A1", "REQ-1"), assigned("A4", "REQ-4")],
      uncovered: [
        { req: "REQ-5", reason: "r5" },
        { req: "REQ-5", reason: "r5 again" },
        { req: "REQ-6", reason: "r6" },
      ],
    });
    put(
      f,
      "verification/1/claims.json",
      claims(claim("A1", "REQ-1"), claim("A7", "REQ-4", { added: true }))
    );

    await append(f);
    assert.deepEqual(
      storedRows(f).map(({ id, req }) => `${id}:${req}`),
      ["A1:REQ-1", "A7:REQ-4", "A4:REQ-4", "A8:REQ-5", "A9:REQ-6"]
    );
  });
});

test("owed rows: a carried row grades an omitted claim of a single brief", async () => {
  await withFixture(async (f) => {
    put(f, "verification/1/claims.json", claims(claim("A2", "REQ-2")));
    await append(f);

    putAssignment(f, 2, {
      claims: [assigned("A1", "REQ-1"), assigned("A2", "REQ-2")],
    });
    put(f, "verification/2/claims.json", claims(claim("A1", "REQ-1")));
    put(f, "verification/2/report.txt", "# Report\n");

    assert.equal(
      await warned(f, {
        cycle: 2,
        claims: ["verification/2/claims.json"],
        report: "verification/2/report.txt",
      }),
      undefined
    );
    assert.deepEqual(
      storedRows(f).map(({ id, cycle }) => `${id}:${cycle}`),
      ["A2:1", "A1:2"]
    );
  });
});

test("owed rows: a launched lane without a claims file demotes its carried rows and an unlaunched lane does not", async () => {
  await withFixture(async (f) => {
    put(
      f,
      "verification/1/claims.json",
      claims(claim("A2", "REQ-2"), claim("A3", "REQ-3"))
    );
    await append(f);

    putAssignment(f, 2, {
      claims: [
        assigned("A1", "REQ-1"),
        assigned("A2", "REQ-2"),
        assigned("A3", "REQ-3"),
      ],
      lanes: [
        { claims: ["A1"], resources: [] },
        { claims: ["A2"], resources: [] },
        { claims: ["A3"], resources: [] },
      ],
    });
    // Lane 1 returned, lane 2 started and returned nothing, lane 3 never started.
    put(f, "verification/2/lane-1/claims.json", claims(claim("A1", "REQ-1")));
    put(f, "verification/2/lane-1/report.txt", "# Lane report\n");
    put(f, "verification/2/lane-2/report.txt", "# Lane report\n");

    const warnings = await warned(f, {
      cycle: 2,
      claims: ["verification/2/lane-1/claims.json"],
      report: "verification/2/lane-1/report.txt",
    });

    assert.deepEqual(warnings, [
      "assembled not proved rows A2; stored in the record",
    ]);
    // The replaced carried row keeps its place in the table.
    assert.deepEqual(
      storedRows(f).map(({ id, grade, cycle, reason }) => [
        id,
        grade,
        cycle,
        reason,
      ]),
      [
        ["A2", "not proved", 2, "lane 2 returned no claims file"],
        ["A3", "inspected", 1, undefined],
        ["A1", "inspected", 2, undefined],
      ]
    );
  });
});

test("owed rows: a row that reuses a carried ID with another REQ refuses and writes nothing", async () => {
  await withFixture(async (f) => {
    put(f, "verification/1/claims.json", claims(claim("A2", "REQ-2")));
    await append(f);

    // Lane 2 started and returned nothing, so its carried row is owed again under the assignment's REQ.
    putAssignment(f, 2, {
      claims: [assigned("A1", "REQ-1"), assigned("A2", "REQ-3")],
      lanes: [
        { claims: ["A1"], resources: [] },
        { claims: ["A2"], resources: [] },
      ],
    });
    put(f, "verification/2/lane-1/claims.json", claims(claim("A1", "REQ-1")));
    put(f, "verification/2/lane-1/report.txt", "# Lane report\n");
    put(f, "verification/2/lane-2/report.txt", "# Lane report\n");

    await refused(
      f,
      {
        cycle: 2,
        claims: ["verification/2/lane-1/claims.json"],
        report: "verification/2/lane-1/report.txt",
      },
      "invalid-record",
      "row A2 replaces a carried row of REQ-2: claim A2"
    );
  });
});

test("owed rows: no returned lane with an empty corrections file owes every assigned claim", async () => {
  await withFixture(async (f) => {
    putAssignment(f, 1, {
      claims: [assigned("A1", "REQ-1"), assigned("A2", "REQ-2")],
      lanes: [
        { claims: ["A1"], resources: [] },
        { claims: ["A2"], resources: [] },
      ],
    });
    put(f, "verification/1/lane-1/report.txt", "# Lane report\n");
    put(f, "verification/1/lane-2/notes.txt", "started\n");
    put(f, "verification/1/corrections.json", {});

    const warnings = await warned(f, {
      claims: undefined,
      corrections: "verification/1/corrections.json",
      report: "verification/1/corrections.json",
    });

    assert.equal(lastRecord(f).data["outcome"], "partial");
    assert.deepEqual(
      storedRows(f).map(({ id, reason }) => [id, reason]),
      [
        ["A1", "lane 1 returned no claims file"],
        ["A2", "lane 2 returned no claims file"],
      ]
    );
    assert.deepEqual(warnings, [
      "assembled not proved rows A1, A2; stored in the record",
    ]);
  });
});

test("owed rows: a corrections retire of an assigned claim wins over the owed row", async () => {
  await withFixture(async (f) => {
    putAssignment(f, 1, {
      claims: [assigned("A1", "REQ-1"), assigned("A2", "REQ-2")],
    });
    put(f, "verification/1/claims.json", claims(claim("A1", "REQ-1")));
    put(f, "verification/1/corrections.json", { retire: ["A2"] });

    const warnings = await warned(f, {
      corrections: "verification/1/corrections.json",
    });

    assert.deepEqual(
      storedRows(f).map(({ id }) => id),
      ["A1"]
    );
    assert.ok(
      !(warnings ?? []).some((warning) => warning.startsWith("assembled")),
      String(warnings)
    );
  });
});

test("owed rows: an uncovered REQ never takes an ID that a corrections retire removes", async () => {
  await withFixture(async (f) => {
    put(
      f,
      "verification/1/claims.json",
      claims(claim("A1", "REQ-1"), claim("A2", "REQ-2"))
    );
    await append(f);

    putAssignment(f, 2, {
      claims: [assigned("A1", "REQ-1")],
      uncovered: [{ req: "REQ-3", reason: "needs a browser" }],
    });
    put(f, "verification/2/claims.json", claims(claim("A1", "REQ-1")));
    put(f, "verification/2/corrections.json", { retire: ["A2"] });
    put(f, "verification/2/report.txt", "# Report\n");

    const warnings = await warned(f, {
      cycle: 2,
      claims: ["verification/2/claims.json"],
      corrections: "verification/2/corrections.json",
      report: "verification/2/report.txt",
    });

    assert.deepEqual(warnings, [
      "assembled not proved rows A3; stored in the record",
    ]);
    assert.deepEqual(
      storedRows(f).map(({ id, req }) => `${id}:${req}`),
      ["A1:REQ-1", "A3:REQ-3"]
    );
  });
});

test("a retired claim stays retired across later cycles", async () => {
  await withFixture(async (f) => {
    const observed = (...ids: string[]) =>
      claims(...ids.map((id, index) => observedRow(id, `REQ-${index + 1}`)));

    const assignAll = (cycle: number, ids: string[]) => {
      putAssignment(f, cycle, {
        claims: ids.map((id, index) => assignedRow(id, `REQ-${index + 1}`)),
      });
    };

    const retiring = (cycle: number) => {
      put(f, `verification/${cycle}/corrections.json`, { retire: ["A3"] });

      return {
        cycle,
        claims: [],
        outcome: "proved",
        corrections: `verification/${cycle}/corrections.json`,
      };
    };

    const retired = () => lastRecord(f).data["retired"];

    put(f, "verification/1/claims.json", observed("A1", "A2", "A3"));
    await append(f, { outcome: "proved" });
    assert.equal(retired(), undefined);

    // cycle 2 retires A3: its row leaves the table and the record keeps its ID
    assert.deepEqual(await warned(f, retiring(2)), [
      "cycle 2 holds no claim row of its own",
    ]);
    assert.deepEqual(retired(), ["A3"]);
    assert.deepEqual(
      storedRows(f).map(({ id }) => id),
      ["A1", "A2"]
    );

    // a repeated retire adds no unmatched-retire warning and keeps the ID
    assert.deepEqual(await warned(f, retiring(3)), [
      "cycle 3 holds no claim row of its own",
    ]);
    assert.deepEqual(retired(), ["A3"]);

    // a re-submitted not proved row is dropped with a warning and demotes nothing
    put(
      f,
      "verification/4/claims.json",
      claims(
        observedRow("A1", "REQ-1"),
        observedRow("A2", "REQ-2"),
        notProved("A3", "REQ-3", "stale re-check")
      )
    );

    assert.deepEqual(
      await warned(f, {
        cycle: 4,
        outcome: "proved",
        claims: ["verification/4/claims.json"],
      }),
      ["row A3 is retired; its row is dropped"]
    );
    assert.equal(lastRecord(f).data["outcome"], "proved");
    assert.deepEqual(retired(), ["A3"]);

    // an assignment that still lists A3 owes no row for it
    assignAll(5, ["A1", "A2", "A3"]);
    put(f, "verification/5/claims.json", observed("A1", "A2"));
    assert.equal(
      await warned(f, {
        cycle: 5,
        outcome: "proved",
        claims: ["verification/5/claims.json"],
      }),
      undefined
    );

    // a fresh uncovered REQ numbers above the retired ID
    putAssignment(f, 6, {
      claims: [assignedRow("A1", "REQ-1"), assignedRow("A2", "REQ-2")],
      uncovered: [{ req: "REQ-9", reason: "needs a browser" }],
    });
    put(f, "verification/6/claims.json", observed("A1", "A2"));
    await append(f, { cycle: 6, claims: ["verification/6/claims.json"] });
    assert.deepEqual(
      storedRows(f).map(({ id }) => id),
      ["A1", "A2", "A4"]
    );
    assert.deepEqual(retired(), ["A3"]);
  });
});

test("assembleTable unions retired IDs and treats a legacy table as retiring none", () => {
  const corrections: ClaimDocument = {
    rows: [],
    limits: [],
    retire: ["A9", "A3", "A1"],
    concerns: [],
  };

  const { table, warnings } = assembleTable(
    {
      ...NO_ROWS,
      rows: [tableRow("A1", "observed", 1), tableRow("A2", "observed", 1)],
      retired: ["A3"],
    },
    [fileOf(tableRow("A3", "observed", 2))],
    corrections,
    2
  );

  assert.deepEqual(table.retired, ["A1", "A3", "A9"]);
  assert.deepEqual(
    table.rows.map(({ id }) => id),
    ["A2"]
  );
  assert.deepEqual(warnings, [
    "row A3 is retired; its row is dropped",
    "retire id A9 matches no row",
  ]);

  assert.deepEqual(storedTable({ rows: [] }).retired, []);
});

// SECTION: increment verification scope
const DESIGN_PATH = "docs/verified.design.md";

// I01 owns REQ-3, I02 owns REQ-1 and REQ-2, and I03 owns no REQ.
const incrementDesign = () =>
  [
    "# Importer design",
    "",
    `> **Parent:** \`verified.spec.md\` · sha256:${"a".repeat(64)}`,
    "> **Decide:** none",
    "> **Risk:** med — touches ingestion",
    "> **Increments:** 3",
    "",
    "## At a Glance",
    "- Stage the importer.",
    "",
    "## Approach",
    "- REQ-3 → Persist rows in `I01`.",
    "- REQ-1, REQ-2 → Load rows in `I02`.",
    "",
    "## Architecture & Boundaries",
    "How.",
    "",
    "## Alternatives & Decisions",
    "Chosen.",
    "",
    "## Risks, Security & Operations",
    "Risks.",
    "",
    "## Increment Dependency Graph",
    "| ID | Summary | Prerequisites | Paths |",
    "| --- | --- | --- | --- |",
    ...["I01", "I02", "I03"].map(
      (id) => `| ${id} | Step ${id} | none | src/${id.toLowerCase()}.ts |`
    ),
    "",
    "## Increment Details",
    ...["I01", "I02", "I03"].flatMap((id) => [
      `### ${id} Step`,
      `- ${id} behaviour is implemented.`,
      "<details>",
      "<summary>Increment contract</summary>",
      "",
      `- Scope: src/${id.toLowerCase()}.ts`,
      "- Non-scope: other modules",
      `- Affected contracts: \`${id} contract\``,
      `- Validation: node --test ${id}`,
      `- Rollback boundary: revert \`${id} contract\``,
      "- Parallel with: all",
      "- Conflicts with: none",
      "</details>",
      "",
    ]),
    "## Final Integration",
    "Run everything.",
    "",
    "## Review Findings & Resolutions",
    "*No reviews conducted yet.*",
    "",
  ].join("\n");

// Turns the fixture session into the session of one increment of a bound design.
const bindIncrement = async (f: Fixture, increment: string) => {
  putRoot(f, SPEC_PATH, specSource(3));
  putRoot(f, DESIGN_PATH, incrementDesign());
  patchManifest(f.session, { increment });
  await appendRecords(
    f.session,
    {
      kind: "bind",
      key: "bind-increment",
      by: "orchestrator",
      data: { spec: SPEC_PATH, design: DESIGN_PATH },
    },
    f.deps
  );
};

const failedRow = (id: string, req: string, issue: string) =>
  claim(id, req, { grade: "failed", source: undefined, issue });

const passingAndOutside = (outside: unknown) =>
  claims(observedRow("A1", "REQ-1"), observedRow("A2", "REQ-2"), outside);

const PROVED = { spec: SPEC_PATH, outcome: "proved" };

test("increment scope: an out-of-increment not proved row keeps the verification proved and stays stored", async () => {
  await withFixture(async (f) => {
    await bindIncrement(f, "I02");
    put(
      f,
      "verification/1/claims.json",
      passingAndOutside(notProved("A3", "REQ-3", "other increment"))
    );

    assert.equal(await warned(f, PROVED), undefined);
    assert.equal(lastRecord(f).data["outcome"], "proved");
    assert.deepEqual(lastRecord(f).data["gaps"], []);
    assert.deepEqual(
      storedRows(f).map(({ id, grade }) => `${id}:${grade}`),
      ["A1:observed", "A2:observed", "A3:not proved"]
    );
  });
});

test("increment scope: a standalone session derives partial from the same rows", async () => {
  await withFixture(async (f) => {
    putRoot(f, SPEC_PATH, specSource(3));
    put(
      f,
      "verification/1/claims.json",
      passingAndOutside(notProved("A3", "REQ-3", "other increment"))
    );

    await refused(f, PROVED, "invalid-record", 'expected "partial"');
    assert.equal(await warned(f, { spec: SPEC_PATH }), undefined);
    assert.equal(lastRecord(f).data["outcome"], "partial");
  });
});

test("increment scope: an inspected in-scope row still derives partial", async () => {
  await withFixture(async (f) => {
    await bindIncrement(f, "I02");
    put(
      f,
      "verification/1/claims.json",
      claims(observedRow("A1", "REQ-1"), claim("A2", "REQ-2"))
    );

    assert.equal(await warned(f, { spec: SPEC_PATH }), undefined);
    assert.equal(lastRecord(f).data["outcome"], "partial");
  });
});

test("increment scope: an out-of-increment REQ without a row or an owed row raises no gap and adds no row", async () => {
  await withFixture(async (f) => {
    await bindIncrement(f, "I02");
    putAssignment(f, 1, {
      claims: [assigned("A1", "REQ-1"), assigned("A3", "REQ-3")],
      uncovered: [],
    });
    put(
      f,
      "verification/1/claims.json",
      claims(
        observedRow("A1", "REQ-1", { claim: "claim A1" }),
        observedRow("A2", "REQ-2", { added: true })
      )
    );

    assert.equal(await warned(f, PROVED), undefined);
    assert.deepEqual(lastRecord(f).data["gaps"], []);
    assert.deepEqual(
      storedRows(f).map(({ id }) => id),
      ["A1", "A2"]
    );
  });
});

test("increment scope: an issue that only out-of-increment rows name leaves the stored open list and the outcome", async () => {
  await withFixture(async (f) => {
    await bindIncrement(f, "I02");
    put(
      f,
      "verification/1/claims.json",
      passingAndOutside(failedRow("A3", "REQ-3", "1:V1"))
    );

    const warnings = await warned(f, { ...PROVED, open: ["1:V1"] });
    assert.equal(warnings?.length, 1);
    assert.match(warnings?.[0] ?? "", /1:V1/u);
    assert.equal(lastRecord(f).data["outcome"], "proved");
    assert.deepEqual(lastRecord(f).data["open"], []);

    // An exact retry dedupes against the scoped stored copy.
    const before = foldLedger(f.session).lastSeq;
    await append(f, { ...PROVED, open: ["1:V1"] });
    assert.equal(foldLedger(f.session).lastSeq, before);
  });
});

test("increment scope: an issue that no row names or an in-scope row names stays open and keeps the outcome partial", async () => {
  await withFixture(async (f) => {
    await bindIncrement(f, "I02");
    put(
      f,
      "verification/1/claims.json",
      passingAndOutside(failedRow("A3", "REQ-3", "1:V1"))
    );

    await refused(
      f,
      { ...PROVED, open: ["1:V1", "1:V2"] },
      "invalid-record",
      'expected "partial"'
    );
    await warned(f, { spec: SPEC_PATH, open: ["1:V1", "1:V2"] });
    assert.equal(lastRecord(f).data["outcome"], "partial");
    assert.deepEqual(lastRecord(f).data["open"], ["1:V2"]);
  });
});

test("increment scope: an unreadable bound design falls back to every spec REQ with a warning", async () => {
  await withFixture(async (f) => {
    await bindIncrement(f, "I02");
    fs.rmSync(path.join(f.root, DESIGN_PATH));
    put(
      f,
      "verification/1/claims.json",
      passingAndOutside(notProved("A3", "REQ-3", "other increment"))
    );

    assert.deepEqual(await warned(f, { spec: SPEC_PATH }), [
      `increment I02 REQ scope not applied: bound design ${DESIGN_PATH} is missing or unreadable`,
    ]);
    assert.equal(lastRecord(f).data["outcome"], "partial");
  });
});

test("increment scope: an increment that resolves no REQ falls back to every spec REQ with a warning", async () => {
  await withFixture(async (f) => {
    await bindIncrement(f, "I03");
    put(
      f,
      "verification/1/claims.json",
      passingAndOutside(notProved("A3", "REQ-3", "other increment"))
    );

    assert.deepEqual(await warned(f, { spec: SPEC_PATH }), [
      `increment I03 REQ scope not applied: ${DESIGN_PATH} has no REQ in its Approach or Scope line`,
    ]);
    assert.equal(lastRecord(f).data["outcome"], "partial");
  });
});

test("source refusal shows an example for a string or object source", async () => {
  for (const source of ["src/a.ts:12", { path: "src/a.ts", line: 12 }]) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
    await withFixture(async (f) => {
      put(
        f,
        "verification/1/claims.json",
        claims({ ...SAMPLE.inspected, source })
      );
      await refused(
        f,
        {},
        "invalid-record",
        "field source",
        'expected an array of path, path:<n> or path:<n>-<m> citations, for example ["src/a.ts:12"]'
      );
    });
  }
});

// SECTION: re-check and helper-cleanup phases, proved derivation, precedence and carry
const phaseRecord = (data: JsonObject) => ({
  kind: "integrate",
  by: "orchestrator",
  data,
});

test("verification-recheck and helper-cleanup append with their own fields and no report or claim warning", async () => {
  await withFixture(async (f) => {
    const recheck = await appendRecords(
      f.session,
      phaseRecord({
        phase: "verification-recheck",
        cycle: 2,
        head: HEAD,
        reason: "fix commits need a re-check",
      }),
      f.deps
    );

    assert.equal(recheck.warnings, undefined);

    const cleanup = await appendRecords(
      f.session,
      phaseRecord({
        phase: "helper-cleanup",
        commit: "b".repeat(40),
        reason: "removed a test helper",
      }),
      f.deps
    );

    assert.equal(cleanup.warnings, undefined);

    assert.deepEqual(
      foldLedger(f.session).records.map(({ data }) => data.phase),
      ["verification-recheck", "helper-cleanup"]
    );
  });
});

test("verification-recheck and helper-cleanup refuse a report, a missing field and a bad value", async () => {
  await withFixture(async (f) => {
    const recheck = {
      phase: "verification-recheck",
      cycle: 2,
      head: HEAD,
      reason: "re-check",
    };

    const cleanup = {
      phase: "helper-cleanup",
      commit: HEAD,
      reason: "helper removed",
    };

    for (const data of [
      { ...recheck, report: "verification/2/report.txt" },
      { ...recheck, cycle: 0 },
      { ...recheck, head: "abc" },
      omit(recheck, "reason"),
      omit(recheck, "head"),
      { ...cleanup, commit: "abc" },
      omit(cleanup, "reason"),
      { ...cleanup, cycle: 2 },
    ]) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
      await assert.rejects(
        appendRecords(f.session, phaseRecord(data), f.deps),
        (error) => assertRefusal(error, "invalid-record", [/data\./u])
      );
    }

    assert.equal(foldLedger(f.session).lastSeq, 0);
  });
});

const gradedRow = (grade: ClaimRow["grade"], evidence: string[]): ClaimRow => ({
  id: "A1",
  req: "REQ-1",
  claim: "claim",
  grade,
  cycle: 1,
  evidence,
  source: [],
});

test("derived outcome proves tested rows only with evidence and leaves other grades partial", () => {
  assert.equal(
    deriveOutcome([], true, [gradedRow("tested", ["a/b.txt"])]),
    "proved"
  );
  assert.equal(
    deriveOutcome([], true, [
      gradedRow("observed", ["a/b.txt"]),
      gradedRow("tested", ["c.json"]),
    ]),
    "proved"
  );
  // a stored source-only tested row proves nothing
  assert.equal(deriveOutcome([], true, [gradedRow("tested", [])]), "partial");

  for (const grade of ["inspected", "not proved", "failed"] as const) {
    assert.equal(
      deriveOutcome([], true, [
        gradedRow("observed", ["a/b.txt"]),
        gradedRow(grade, []),
      ]),
      "partial",
      grade
    );
  }

  assert.equal(deriveOutcome([], true, []), "partial");
  assert.equal(
    deriveOutcome(["1:V1"], true, [gradedRow("observed", ["x"])]),
    "partial"
  );
  assert.equal(deriveOutcome([], false, []), "no-op");
});

const tableRow = (
  id: string,
  grade: ClaimRow["grade"],
  cycle: number,
  extra: Partial<ClaimRow> = {}
): ClaimRow => ({
  id,
  req: "REQ-1",
  claim: `claim ${id}`,
  grade,
  cycle,
  evidence: ["e/x.txt"],
  source: [],
  ...extra,
});

const fileOf = (...rows: ClaimRow[]): ClaimDocument => ({
  rows,
  limits: [],
  retire: [],
  concerns: [],
});

const NO_ROWS: ClaimTable = {
  rows: [],
  limits: [],
  concerns: [],
  retired: [],
};

test("assembleTable keeps same-cycle observed over a later tested report and lets every other change win", () => {
  const gradeOf = (
    carried: ClaimRow[],
    documents: ClaimDocument[],
    cycle: number
  ) => {
    const { table, warnings } = assembleTable(
      { ...NO_ROWS, rows: carried },
      documents,
      undefined,
      cycle
    );

    return {
      grades: table.rows.map((row) => `${row.id}:${row.grade}:${row.cycle}`),
      warnings,
    };
  };

  const kept = ["row A1 keeps its observed grade over a later tested report"];

  // the same cycle: the later tested report is ignored
  assert.deepEqual(
    gradeOf(
      [],
      [
        fileOf(tableRow("A1", "observed", 2)),
        fileOf(tableRow("A1", "tested", 2)),
      ],
      2
    ),
    { grades: ["A1:observed:2"], warnings: kept }
  );

  // a row that an earlier record of the same cycle stored is held the same way
  assert.deepEqual(
    gradeOf(
      [tableRow("A1", "observed", 2)],
      [fileOf(tableRow("A1", "tested", 2))],
      2
    ),
    { grades: ["A1:observed:2"], warnings: kept }
  );

  // a new cycle replaces a carried row, whatever its grade
  assert.deepEqual(
    gradeOf(
      [tableRow("A1", "observed", 1)],
      [fileOf(tableRow("A1", "tested", 2))],
      2
    ),
    { grades: ["A1:tested:2"], warnings: [] }
  );

  // a non-passing re-report always wins
  for (const grade of ["inspected", "not proved", "failed"] as const) {
    assert.deepEqual(
      gradeOf(
        [],
        [
          fileOf(tableRow("A1", "observed", 2)),
          fileOf(tableRow("A1", grade, 2)),
        ],
        2
      ),
      { grades: [`A1:${grade}:2`], warnings: [] },
      grade
    );
  }

  // an earlier tested row yields to a later observed report
  assert.deepEqual(
    gradeOf(
      [],
      [
        fileOf(tableRow("A1", "tested", 2)),
        fileOf(tableRow("A1", "observed", 2)),
      ],
      2
    ),
    { grades: ["A1:observed:2"], warnings: [] }
  );

  // the corrections file still replaces by id
  const { table } = assembleTable(
    NO_ROWS,
    [fileOf(tableRow("A1", "observed", 2))],
    fileOf(
      tableRow("A1", "not proved", 2, { evidence: [], reason: "declined" })
    ),
    2
  );

  assert.deepEqual(
    table.rows.map((row) => row.grade),
    ["not proved"]
  );
});

test("carry reads the latest prior non-no-op record of the same target and spec", async () => {
  const OTHER_SPEC = "docs/other.spec.md";

  await withFixture(async (f) => {
    // two records of another tree on one spec carry across cycles
    put(f, "verification/1/claims.json", claims(SAMPLE.notProved));
    await append(f, { target: "other", spec: SPEC_PATH });
    put(f, "verification/2/claims.json", claims(SAMPLE.inspected));
    await append(f, {
      cycle: 2,
      target: "other",
      spec: SPEC_PATH,
      claims: ["verification/2/claims.json"],
    });

    assert.deepEqual(
      storedTable(lastRecord(f).data).rows.map(
        ({ id, cycle }) => `${id}:${cycle}`
      ),
      ["C4:1", "C3:2"]
    );

    // another spec starts a table of its own
    put(
      f,
      "verification/3/claims.json",
      claims({ ...SAMPLE.inspected, id: "C9" })
    );
    await append(f, {
      cycle: 3,
      target: "other",
      spec: OTHER_SPEC,
      claims: ["verification/3/claims.json"],
    });

    assert.deepEqual(
      storedTable(lastRecord(f).data).rows.map(({ id }) => id),
      ["C9"]
    );

    // an integration record never carries a record of another tree, and the other tree keeps its own rows
    put(f, "verification/4/claims.json", claims(SAMPLE.observed));
    await append(f, {
      cycle: 4,
      outcome: "proved",
      spec: SPEC_PATH,
      claims: ["verification/4/claims.json"],
    });

    assert.deepEqual(
      storedTable(lastRecord(f).data).rows.map(({ id }) => id),
      ["C1"]
    );

    put(
      f,
      "verification/5/claims.json",
      claims({ ...SAMPLE.inspected, id: "C10" })
    );
    await append(f, {
      cycle: 5,
      target: "other",
      spec: OTHER_SPEC,
      claims: ["verification/5/claims.json"],
    });

    assert.deepEqual(
      storedTable(lastRecord(f).data).rows.map(({ id }) => id),
      ["C9", "C10"]
    );
  });

  // an integration record with another spec carries nothing
  await withFixture(async (f) => {
    put(f, "verification/1/claims.json", claims(SAMPLE.observed));
    await append(f, { outcome: "proved", spec: SPEC_PATH });
    put(
      f,
      "verification/2/claims.json",
      claims({ ...SAMPLE.inspected, id: "C9" })
    );
    await append(f, {
      cycle: 2,
      spec: OTHER_SPEC,
      claims: ["verification/2/claims.json"],
    });

    assert.deepEqual(
      storedTable(lastRecord(f).data).rows.map(({ id }) => id),
      ["C9"]
    );
  });
});
