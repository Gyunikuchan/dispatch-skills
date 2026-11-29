import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";

import type { JsonObject } from "../../../skills/dispatch/scripts/lib/config.ts";
import {
  appendRecord,
  appendRecords,
  foldLedger,
} from "../../../skills/dispatch/scripts/toolkit/ledger.ts";
import { storedTable } from "../../../skills/dispatch/scripts/toolkit/records.ts";
import { defined } from "../../helpers/guards.ts";
import { narrow, refusal } from "./helpers/json.ts";
import { sessionFixture } from "./helpers/session.ts";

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
  put(f, "verification/report.md", "# Report\n");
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
      report: "verification/report.md",
      claims: ["verification/1/claims.json"],
      ...data,
    }).filter(([, value]) => value !== undefined)
  ),
});

const append = async (f: Fixture, data: JsonObject = {}) =>
  await appendRecord(f.session, verification(data), f.deps);

const verifications = (f: Fixture) =>
  foldLedger(f.session).records.filter(
    (row) => row.kind === "integrate" && row.data["phase"] === "verification"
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

test("row contract refuses repeated ids in one file and across two files", async () => {
  await withFixture(async (f) => {
    put(
      f,
      "verification/1/claims.json",
      claims(SAMPLE.notProved, { ...SAMPLE.notProved })
    );
    await refused(f, {}, "invalid-record", "row 1", "id C4", "field id");
  });

  await withFixture(async (f) => {
    put(f, "verification/1/claims.json", claims(SAMPLE.notProved));
    put(f, "verification/1/other.json", claims(SAMPLE.notProved));
    await refused(
      f,
      { claims: ["verification/1/claims.json", "verification/1/other.json"] },
      "invalid-record",
      "verification/1/other.json",
      "row 0",
      "id C4",
      "field id"
    );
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
      put(outside, "report.md", "# outside\n");
      fs.symlinkSync(
        outside.session,
        path.join(f.session, "linked"),
        process.platform === "win32" ? "junction" : "dir"
      );
      put(f, "verification/1/claims.json", claims(SAMPLE.notProved));
      await refused(
        f,
        { report: "linked/report.md" },
        "invalid-record",
        "data.report",
        "linked/report.md"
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
      report: "https://example.test/report.md",
      artifacts: ["https://example.test/a.png", "verification/1/login.png"],
    });

    const { data } = lastRecord(f);
    assert.equal(data["report"], "https://example.test/report.md");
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

test("carried table keeps earlier rows with their cycle and replaces by id", async () => {
  await withFixture(async (f) => {
    put(f, "verification/1/claims.json", {
      rows: [SAMPLE.observed, SAMPLE.notProved],
      limits: ["no browser available", "no browser available"],
    });
    await append(f);
    put(f, "verification/2/claims.json", {
      rows: [
        { ...SAMPLE.tested, id: "C1", cycle: 7 },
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
      open: ["2:V0"],
      claims: undefined,
    });

    assert.equal(storedTable(lastRecord(f).data).rows.length, 1);

    put(f, "verification/2/corrections.json", {
      rows: [
        {
          ...SAMPLE.notProved,
          id: "C1",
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
  const partialRows = claims(SAMPLE.observed, SAMPLE.tested);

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
