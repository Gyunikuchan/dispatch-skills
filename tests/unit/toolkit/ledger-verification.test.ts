import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";

import { incrementDesignSource } from "../../../scripts/fixtures/brief-golden-inputs.ts";
import type { JsonObject } from "../../../skills/dispatch/scripts/lib/json.ts";
import { artifactHash } from "../../../skills/dispatch/scripts/toolkit/artifacts.ts";
import {
  assembleTable,
  deriveOutcome,
  storedTable,
} from "../../../skills/dispatch/scripts/toolkit/claim-table.ts";
import type {
  ClaimDocument,
  ClaimTable,
} from "../../../skills/dispatch/scripts/toolkit/claim-table.ts";
import type { ClaimRow } from "../../../skills/dispatch/scripts/toolkit/domain/types.ts";
import { appendRecords } from "../../../skills/dispatch/scripts/toolkit/ledger-append.ts";
import { foldLedger } from "../../../skills/dispatch/scripts/toolkit/ledger.ts";
import {
  isKind,
  rowsOf,
} from "../../../skills/dispatch/scripts/toolkit/records.ts";
import {
  currentRuntimeVerification,
  lateFixes,
} from "../../../skills/dispatch/scripts/toolkit/verification-state.ts";
import { appendOne } from "../../helpers/append-one.ts";
import { cleanSpec } from "../../helpers/artifacts.ts";
import { defined, narrow, refusal } from "../../helpers/guards.ts";
import { recordOpened, recordBound } from "../../helpers/ledger-setup.ts";
import { sessionFixture } from "../../helpers/session-world.ts";
import { patchManifest } from "./helpers/session.ts";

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

const HOST_ROW = {
  id: "C7",
  req: "AGENTS.md: verify that no changed rule contradicts another",
  claim: "changed rules agree",
  grade: "inspected",
  source: ["AGENTS.md:1"],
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
  await appendOne(f.session, verification(data), f.deps);

const verifications = (f: Fixture) =>
  rowsOf(foldLedger(f.session), "integrate", "verification");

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

  seed(f);
  await body(f);
};

const claims = (...rows: unknown[]) => ({ rows });

const NO_OP = { outcome: "no-op", claims: undefined, report: undefined };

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
    assert.deepEqual(data.limits, [{ cycle: 1, text: "no browser available" }]);
    assert.deepEqual(data.claims, ["verification/1/claims.json"]);
  });
});

test("row contract stores a block and loads a stored row without one", async () => {
  await withFixture(async (f) => {
    const blocked = { ...SAMPLE.notProved, block: "approval" };

    put(
      f,
      "verification/1/claims.json",
      claims(blocked, { ...SAMPLE.notProved, id: "C8" })
    );
    await append(f);

    const { rows } = storedTable(lastRecord(f).data);
    assert.deepEqual(
      rows.map(({ block }) => block),
      ["approval", undefined]
    );
  });
});

test("row contract refuses each broken row naming file, index, id and field", async () => {
  const cases: [unknown, string, string][] = [
    [omit(SAMPLE.observed, "action"), "C1", "action"],
    [omit(SAMPLE.observed, "observed"), "C1", "observed"],
    [omit(SAMPLE.observed, "evidence"), "C1", "evidence"],
    [
      { ...omit(SAMPLE.tested, "evidence"), source: ["src/a.ts:12"] },
      "C2",
      "evidence",
    ],
    [omit(SAMPLE.inspected, "source"), "C3", "source"],
    [omit(SAMPLE.notProved, "reason"), "C4", "reason"],
    [omit(SAMPLE.failed, "issue"), "C5", "issue"],
    // The issue belongs to another cycle.
    [{ ...SAMPLE.failed, issue: "2:V1" }, "C5", "issue"],
    [{ ...SAMPLE.notProved, grade: "proved" }, "C4", "grade"],
    [{ ...SAMPLE.notProved, extra: "x" }, "C4", "extra"],
    [omit(SAMPLE.notProved, "id"), "(no id)", "id"],
    [{ ...SAMPLE.notProved, id: "C 4" }, "C 4", "id"],
    [{ ...SAMPLE.notProved, claim: " " }, "C4", "claim"],
    [{ ...SAMPLE.inspected, source: ["../a.md:3"] }, "C3", "source"],
    [{ ...SAMPLE.inspected, source: ["docs/a.md:0"] }, "C3", "source"],
    [{ ...SAMPLE.inspected, source: ["docs/a.md:9-3"] }, "C3", "source"],
    [{ ...SAMPLE.inspected, source: "docs/a.md:9" }, "C3", "source"],
  ];

  await withFixture(async (f) => {
    for (const [row, id, field] of cases) {
      put(
        f,
        "verification/1/claims.json",
        claims({ ...SAMPLE.tested, id: "C0" }, row)
      );
      await refused(
        f,
        { outcome: "partial" },
        "verification-claims",
        "verification/1/claims.json",
        "row 1",
        `id ${id}`,
        `field ${field}`
      );
    }
  });
});

test("row contract stores captions by screenshot path, and no empty map", async () => {
  const captions = { "verification/1/login.png": "Phone width" };

  await withFixture(async (f) => {
    put(f, "verification/1/claims.json", {
      rows: [
        { ...SAMPLE.observed, captions },
        { ...SAMPLE.tested, captions: {} },
      ],
    });
    await append(f, { outcome: "proved" });

    const { rows } = storedTable(lastRecord(f).data);
    assert.deepEqual(rows[0]?.captions, captions);
    assert.ok(rows[1] && !("captions" in rows[1]));
  });
});

test("row contract refuses captions that name no screenshot of the row or are blank", async () => {
  const cases: unknown[] = [
    "Phone width",
    ["Phone width"],
    { "verification/1/login.png": " " },
    { "verification/1/logni.png": "Phone width" },
    { "verification/1/check.json": "Phone width" },
  ];

  await withFixture(async (f) => {
    for (const captions of cases) {
      put(
        f,
        "verification/1/claims.json",
        claims({
          ...SAMPLE.observed,
          evidence: ["verification/1/login.png", "verification/1/check.json"],
          captions,
        })
      );
      await refused(f, {}, "verification-claims", "id C1", "field captions");
    }
  });
});

test("row contract refuses repeated ids in one file but lets a later file of the record replace the row", async () => {
  await withFixture(async (f) => {
    put(
      f,
      "verification/1/claims.json",
      claims(SAMPLE.notProved, { ...SAMPLE.notProved })
    );
    await refused(f, {}, "verification-claims", "row 1", "id C4", "field id");
  });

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

test("row contract refuses a corrections row of any grade but not proved", async () => {
  await withFixture(async (f) => {
    put(f, "verification/1/claims.json", claims(SAMPLE.notProved));
    put(f, "verification/1/corrections.json", claims(SAMPLE.observed));
    await refused(
      f,
      { corrections: "verification/1/corrections.json" },
      "verification-claims",
      "verification/1/corrections.json",
      "row 0",
      "id C1",
      "field grade"
    );
  });
});

test("row contract refuses a corrections row whose evidence file is absent", async () => {
  await withFixture(async (f) => {
    put(f, "verification/1/claims.json", claims(SAMPLE.notProved));
    put(
      f,
      "verification/1/corrections.json",
      claims({ ...SAMPLE.notProved, evidence: ["verification/none.png"] })
    );
    await refused(
      f,
      { corrections: "verification/1/corrections.json" },
      "verification-claims",
      "verification/1/corrections.json",
      "row 0",
      "id C4",
      "field evidence",
      "verification/none.png"
    );
  });
});

test("row contract refuses a bad claims or corrections file and tool-stored fields with the field", async () => {
  await withFixture(async (f) => {
    // An explicit null is a wrong value, not an absent key.
    for (const [body, part] of [
      ["{not json", "claims.json"],
      [[], "claims.json"],
      [{ rows: [], extra: [] }, "extra"],
      [{ rows: {} }, "rows"],
      [{ limits: [1] }, "limits"],
      [{ limits: null }, "limits"],
    ] as const) {
      put(f, "verification/1/claims.json", body);
      await refused(f, {}, "verification-claims", "data.claims.0", part);
    }

    put(f, "verification/1/claims.json", claims(SAMPLE.notProved));

    for (const [body, part] of [
      [[], "corrections.json"],
      [{ retire: null }, "retire"],
      [{ retire: "C1" }, "retire"],
    ] as const) {
      put(f, "verification/1/corrections.json", body);
      await refused(
        f,
        { corrections: "verification/1/corrections.json" },
        "verification-claims",
        "data.corrections",
        part
      );
    }

    await refused(f, { rows: [] }, "invalid-record", "data.rows");
  });
});

test("session path refuses a missing, escaping or directory path naming the field and path", async () => {
  await withFixture(async (f) => {
    put(f, "verification/1/claims.json", claims(SAMPLE.notProved));
    fs.mkdirSync(path.join(f.session, "verification/dir"), {
      recursive: true,
    });

    const web = "https://example.test/claims.json";

    const cases: [
      JsonObject,
      string,
      string,
      "invalid-record" | "verification-claims",
    ][] = [
      [
        { report: "verification/none.md" },
        "data.report",
        "none.md",
        "invalid-record",
      ],
      [
        { report: "verification/dir" },
        "data.report",
        "verification/dir",
        "invalid-record",
      ],
      [
        { report: "../outside.md" },
        "data.report",
        "../outside.md",
        "invalid-record",
      ],
      [
        { reports: ["verification/1/report.txt", "../outside.md"] },
        "data.reports.1",
        "../outside.md",
        "invalid-record",
      ],
      [
        { artifacts: ["../outside.png"] },
        "data.artifacts.0",
        "outside.png",
        "invalid-record",
      ],
      [
        { claims: ["../outside.json"] },
        "data.claims.0",
        "../outside.json",
        "verification-claims",
      ],
      [
        { corrections: "../outside.json" },
        "data.corrections",
        "outside.json",
        "verification-claims",
      ],
      // The toolkit reads these files, so a link names none.
      [{ claims: [web] }, "data.claims.0", web, "verification-claims"],
      [{ corrections: web }, "data.corrections", web, "verification-claims"],
    ];

    for (const [data, field, value, reason] of cases) {
      await refused(f, data, reason, field, value);
    }

    put(f, "verification/1/claims.json", claims(SAMPLE.observed));
    fs.rmSync(path.join(f.session, "verification/1/login.png"));
    await refused(
      f,
      {},
      "verification-claims",
      /claims\.json row 0 id C1 field evidence: verification\/1\/login\.png/u
    );
  });
});

test("an append lists every report of its cycle folder in run order, then each explicit report not yet listed", async () => {
  await withFixture(async (f) => {
    put(f, "verification/1/claims.json", claims(SAMPLE.notProved));

    for (const name of ["report-10.txt", "report-2.txt", "notes.txt"]) {
      put(f, `verification/1/${name}`);
    }

    await append(f, {
      reports: [
        "https://example.test/r.txt",
        "verification/1/report.txt",
        "verification/2/report.txt",
      ],
    });

    const { data } = lastRecord(f);
    assert.equal(data.report, "verification/1/report.txt");
    assert.deepEqual(data.reports, [
      "verification/1/report.txt",
      "verification/1/report-2.txt",
      "verification/1/report-10.txt",
      "https://example.test/r.txt",
      "verification/2/report.txt",
    ]);
  });
});

test("a no-op record stores no reports although its cycle folder holds one", async () => {
  await withFixture(async (f) => {
    put(f, "verification/1/report.txt");
    await append(f, {
      claims: undefined,
      report: undefined,
      outcome: undefined,
    });

    const { data } = lastRecord(f);
    assert.equal(data.outcome, "no-op");
    assert.equal(Object.hasOwn(data, "reports"), false);
  });
});

test("session path refuses a link to a directory outside the session", async () => {
  await withFixture(async (f) => {
    const outside = sessionFixture();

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
    assert.equal(data.report, "https://example.test/report.txt");
    assert.deepEqual(data.artifacts, [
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

    const result = await append(f, {
      cycle: 2,
      claims: ["verification/2/claims.json"],
    });

    const { data } = lastRecord(f);
    const { rows } = storedTable(data);

    assert.deepEqual(
      rows.map(({ id, grade, cycle }) => `${id}:${grade}:${cycle}`),
      ["C1:tested:2", "C4:not proved:1", "C9:inspected:2"]
    );
    assert.deepEqual(data.limits, [
      { cycle: 2, text: "no browser available" },
      { cycle: 2, text: "no database" },
    ]);
    assert.doesNotMatch(result.warnings?.join("\n") ?? "", /limit dropped/u);
  });
});

test("the last claims file with a limits key replaces the recorded list, an absent key keeps it and an empty one clears it", async () => {
  await withFixture(async (f) => {
    const record = async (cycle: number, ...files: JsonObject[]) => {
      const paths = files.map((body, index) => {
        const relative = `verification/${cycle}/claims-${index + 2}.json`;

        put(f, relative, { ...claims(SAMPLE.observed), ...body });

        return relative;
      });

      const { warnings = [] } = await append(f, {
        cycle,
        claims: paths,
        outcome: undefined,
      });

      return {
        limits: lastRecord(f).data.limits,
        dropped: warnings.filter((warning) => warning.includes("limit")),
      };
    };

    await record(1, { limits: ["no browser", "no database"] });

    const kept = await record(2, {});

    assert.deepEqual(kept.limits, [
      { cycle: 1, text: "no browser" },
      { cycle: 1, text: "no database" },
    ]);

    assert.deepEqual(
      await record(
        3,
        { limits: ["no network", "no database"] },
        { limits: ["no database"] },
        {}
      ),
      {
        limits: [{ cycle: 3, text: "no database" }],
        dropped: ["limit dropped by a later claims file: no network"],
      }
    );

    assert.deepEqual(await record(4, { limits: [] }), {
      limits: [],
      dropped: [],
    });
  });
});

test("carried table applies a corrections file and warns on an unmatched retire", async () => {
  await withFixture(async (f) => {
    put(f, "verification/1/claims.json", {
      rows: [SAMPLE.observed, SAMPLE.tested, SAMPLE.notProved],
      limits: ["no browser available"],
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

    const result = await appendOne(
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
    assert.equal(data.outcome, "partial");
    assert.deepEqual(
      storedTable(data).rows.map(
        ({ id, grade, cycle }) => `${id}:${grade}:${cycle}`
      ),
      ["C1:not proved:2", "C4:not proved:1", "C10:not proved:2"]
    );
    assert.deepEqual(data.limits, [
      { cycle: 1, text: "no browser available" },
      { cycle: 2, text: "declined re-check" },
    ]);
  });
});

test("carried table skips a no-op record", async () => {
  await withFixture(async (f) => {
    put(f, "verification/1/claims.json", claims(SAMPLE.observed));
    await append(f, { outcome: "proved" });
    await append(f, { cycle: 2, ...NO_OP });
    assert.equal(lastRecord(f).data.rows, undefined);

    put(f, "verification/3/claims.json", claims(SAMPLE.tested));
    await append(f, {
      cycle: 3,
      outcome: "proved",
      claims: ["verification/3/claims.json"],
    });

    assert.deepEqual(
      storedTable(lastRecord(f).data).rows.map(({ id }) => id),
      ["C1", "C2"]
    );
  });
});

test("a full retirement stores empty rows and stays partial", async () => {
  await withFixture(async (f) => {
    put(f, "verification/1/claims.json", claims(SAMPLE.notProved));
    await append(f);

    put(f, "verification/2/corrections.json", { retire: ["C4"] });
    await append(f, {
      cycle: 2,
      claims: [],
      corrections: "verification/2/corrections.json",
    });
    assert.deepEqual(lastRecord(f).data.rows, []);
    assert.deepEqual(lastRecord(f).data.retired, ["C4"]);
    assert.equal(lastRecord(f).data.outcome, "partial");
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

test("a stated outcome other than the derived one is refused", async () => {
  await withFixture(async (f) => {
    put(f, "verification/1/claims.json", claims(SAMPLE.observed));

    await refused(
      f,
      { outcome: "no-op" },
      "verification-claims",
      "no claims file"
    );
    await refused(f, { outcome: "partial" }, "invalid-record", '"proved"');

    put(
      f,
      "verification/1/claims.json",
      claims(SAMPLE.observed, SAMPLE.inspected)
    );
    await refused(f, { outcome: "proved" }, "invalid-record", '"partial"');
    await append(f, { outcome: "partial" });
    assert.equal(lastRecord(f).data.outcome, "partial");

    fs.rmSync(path.join(f.session, "verification/1/claims.json"));
    await refused(
      f,
      { ...NO_OP, outcome: "proved" },
      "invalid-record",
      "data.outcome",
      "no-op"
    );
  });
});

test("a reading that names no REQ or scenario passes only with a source and no REQ gap", () => {
  const row: ClaimRow = {
    ...HOST_ROW,
    grade: "inspected",
    cycle: 1,
    evidence: [],
  };

  assert.equal(deriveOutcome([], true, [row], []), "proved");
  assert.equal(
    deriveOutcome([], true, [{ ...row, source: [] }], []),
    "partial"
  );
  assert.equal(
    deriveOutcome(
      [],
      true,
      [{ ...row, req: "AGENTS.md: keep REQ-4 documented" }],
      []
    ),
    "partial"
  );
  assert.equal(deriveOutcome([], true, [row], ["REQ-4"]), "partial");
  assert.equal(
    deriveOutcome([], true, [{ ...row, req: "Runtime scenario" }], []),
    "partial"
  );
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
      "verification-claims",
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
    const first = await appendOne(f.session, verification(), f.deps);
    assert.equal(first.warnings, undefined);

    put(f, "verification/2/claims.json", claims());

    const second = await appendOne(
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
  const result = await appendOne(f.session, verification(data), f.deps);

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
    spec: data.spec,
    specHash: data.specHash,
    gaps: data.gaps,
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

    putRoot(f, bound, cleanSpec(3));
    putRoot(f, authored, cleanSpec(2));
    put(f, "verification/1/claims.json", claims(claim("A1", "REQ-1")));
    put(
      f,
      "verification/2/claims.json",
      claims(claim("A1", "REQ-1"), claim("A2", "REQ-2"))
    );

    await append(f, { spec: bound });
    assert.deepEqual(specFields(f), {
      spec: bound,
      specHash: artifactHash("spec", cleanSpec(3)),
      gaps: ["REQ-2", "REQ-3"],
    });

    await append(f, {
      cycle: 2,
      spec: authored,
      claims: ["verification/2/claims.json"],
    });
    assert.deepEqual(specFields(f), {
      spec: authored,
      specHash: artifactHash("spec", cleanSpec(2)),
      gaps: [],
    });
  });
});

test("spec identity refuses a missing spec or a directory and names the bound spec", async () => {
  await withFixture(async (f) => {
    putRoot(f, SPEC_PATH, cleanSpec(1));
    putRoot(f, "docs/verified.plan.md", "# Plan\n");
    put(f, "verification/1/claims.json", claims(claim("A1", "REQ-1")));
    await recordBound(f, { spec: SPEC_PATH, plan: "docs/verified.plan.md" });

    for (const spec of ["docs/missing.spec.md", "docs"]) {
      for (const data of [{ spec }, { ...NO_OP, spec }]) {
        await refused(f, data, "invalid-record", spec, SPEC_PATH);
      }
    }
  });
});

test("spec identity refuses an unreadable spec path while no spec is bound", async () => {
  await withFixture(async (f) => {
    put(f, "verification/1/claims.json", claims(claim("A1", "REQ-1")));
    const spec = "docs/missing.spec.md";

    for (const data of [{ spec }, { ...NO_OP, spec }]) {
      await refused(f, data, "invalid-record", spec, "no spec is bound");
    }
  });
});

test("spec identity refuses a link that resolves outside the repository root", async () => {
  await withFixture(async (f) => {
    const outside = sessionFixture();

    fs.writeFileSync(path.join(outside.root, "out.spec.md"), cleanSpec(1));
    fs.symlinkSync(
      outside.root,
      path.join(f.root, "linked"),
      process.platform === "win32" ? "junction" : "dir"
    );
    put(f, "verification/1/claims.json", claims(claim("A1", "REQ-1")));

    await refused(
      f,
      { spec: "linked/out.spec.md" },
      "invalid-record",
      "linked/out.spec.md"
    );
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
    putRoot(f, SPEC_PATH, cleanSpec(3));

    assert.equal(
      await warned(f, {
        ...NO_OP,
        spec: SPEC_PATH,
      }),
      undefined
    );
    assert.deepEqual(specFields(f), {
      spec: SPEC_PATH,
      specHash: artifactHash("spec", cleanSpec(3)),
      gaps: undefined,
    });
    assert.equal(lastRecord(f).data.rows, undefined);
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
    putRoot(f, SPEC_PATH, cleanSpec(3));
    put(f, "verification/1/claims.json", {
      rows: [claim("A1", "REQ-1")],
      concerns: [CONCERN],
    });

    const first = await append(f, { spec: SPEC_PATH });
    const retry = await append(f, { spec: SPEC_PATH });

    assert.deepEqual(retry, { seq: first.seq, deduped: true });
    assert.deepEqual(lastRecord(f).data.gaps, ["REQ-2", "REQ-3"]);
    assert.equal(verifications(f).length, 1);
  });
});

// The matcher compares whole tokens: the filler row names every REQ but 1, 3 and 12.
const FILLER = "REQ-2 REQ-4 REQ-5 REQ-6 REQ-7 REQ-8 REQ-9 REQ-10 REQ-11";

const storedGaps = async (f: Fixture, reqs: string[]) => {
  putRoot(f, SPEC_PATH, cleanSpec(12));
  put(
    f,
    "verification/1/claims.json",
    claims(
      claim("F1", FILLER),
      ...reqs.map((req, index) => claim(`A${index + 1}`, req))
    )
  );
  await append(f, { spec: SPEC_PATH });

  return lastRecord(f).data.gaps;
};

test("REQ gaps match whole identifiers only", async () => {
  const all = ["REQ-1", "REQ-3", "REQ-12"];

  const cases: [string, string[], string[]][] = [
    ["a list in one row", ["REQ-1", "REQ-2, REQ-12"], ["REQ-3"]],
    ["REQ-10 does not cover REQ-1", ["REQ-10"], all],
    ["a prefix", ["XREQ-1", "PRE-REQ-1"], all],
    ["a suffix", ["REQ-1a"], all],
    ["lower case", ["req-1"], all],
    ["semicolon list", ["REQ-1;REQ-3"], ["REQ-12"]],
  ];

  for (const [label, reqs, gaps] of cases) {
    await withFixture(async (f) => {
      assert.deepEqual(await storedGaps(f, reqs), gaps, label);
    });
  }
});

test("REQ gaps close with a not proved corrections row", async () => {
  await withFixture(async (f) => {
    putRoot(f, SPEC_PATH, cleanSpec(12));
    put(
      f,
      "verification/1/claims.json",
      claims(claim("F1", FILLER), claim("A1", "REQ-1 REQ-12"))
    );
    put(f, "verification/1/corrections.json", {
      rows: [notProved("A9", "REQ-3", "browser flow arrives later")],
    });

    assert.equal(
      await warned(f, {
        spec: SPEC_PATH,
        corrections: "verification/1/corrections.json",
      }),
      undefined
    );
    assert.deepEqual(lastRecord(f).data.gaps, []);
  });
});

test("REQ gaps count a carried row of an earlier cycle and read the placeholder table", async () => {
  await withFixture(async (f) => {
    putRoot(f, SPEC_PATH, cleanSpec(3));
    put(
      f,
      "verification/1/claims.json",
      claims(claim("A1", "REQ-1"), claim("A2", "REQ-2"))
    );

    await append(f, { spec: SPEC_PATH });
    assert.deepEqual(lastRecord(f).data.gaps, ["REQ-3"]);

    // A placeholder: partial, one open issue, the spec and no file.
    await append(f, {
      cycle: 2,
      outcome: "partial",
      open: ["2:V1"],
      claims: undefined,
      spec: SPEC_PATH,
    });
    assert.deepEqual(lastRecord(f).data.gaps, ["REQ-3"]);
    assert.equal(storedTable(lastRecord(f).data).rows.length, 2);

    put(f, "verification/2/claims.json", claims(claim("A3", "REQ-3")));
    await append(f, {
      cycle: 2,
      spec: SPEC_PATH,
      claims: ["verification/2/claims.json"],
    });
    assert.deepEqual(lastRecord(f).data.gaps, []);
    assert.equal(storedTable(lastRecord(f).data).rows.length, 3);
  });
});

test("REQ gaps keep carried rows through the row ID lifecycle of later cycles", async () => {
  await withFixture(async (f) => {
    put(
      f,
      "verification/1/claims.json",
      claims(claim("A1", "REQ-1"), claim("A2", "REQ-2"), claim("A1.1", "REQ-1"))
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
        claim("A2.1", "REQ-2")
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

    put(f, "verification/2/recheck.json", claims(claim("A2.2", "REQ-2")));
    await append(f, { cycle: 2, claims: ["verification/2/recheck.json"] });
    assert.deepEqual(ids().slice(3), ["A3@2", "A2.1@2", "A2.2@2"]);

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

      await refused(
        f,
        data,
        "verification-claims",
        expected,
        "give the new claim"
      );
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
  // A same-claim re-grade first does not hide a later replacement.
  await second([claim("A1", "REQ-1")], replaced, [
    notProved("A1", "REQ-3", "re-check declined"),
  ]);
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
      "verification-claims",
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
      "verification-claims",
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
      "verification-claims",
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

      return assertRefusal(error, "verification-claims", ["field grade"]);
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
      "verification-claims",
      "id C1",
      "field evidence",
      "field action"
    );
  });
});

test("an omitted outcome is derived and an identical retry dedupes", async () => {
  await withFixture(async (f) => {
    put(f, "verification/1/claims.json", claims(SAMPLE.observed));

    const first = await append(f, { outcome: undefined });
    assert.equal(lastRecord(f).data.outcome, "proved");
    assert.deepEqual(await append(f, { outcome: undefined }), {
      seq: first.seq,
      deduped: true,
    });
    assert.equal(verifications(f).length, 1);
  });
});

test("concern contract stores concerns with the record cycle in file order", async () => {
  await withFixture(async (f) => {
    const second = {
      ...CONCERN,
      id: "C2",
      questions: "two probes share a port",
    };

    put(f, "verification/1/claims.json", {
      rows: [claim("A1", "REQ-1")],
      concerns: [CONCERN, second],
    });
    await append(f);

    assert.deepEqual(lastRecord(f).data.concerns, [
      { ...CONCERN, cycle: 1 },
      { ...second, cycle: 1 },
    ]);
  });

  await withFixture(async (f) => {
    put(f, "verification/1/claims.json", { concerns: [CONCERN] });
    await append(f);

    assert.deepEqual(lastRecord(f).data.rows, []);
    assert.deepEqual(lastRecord(f).data.concerns, [{ ...CONCERN, cycle: 1 }]);
  });
});

test("concern contract refuses a malformed concern naming the file, index and key", async () => {
  await withFixture(async (f) => {
    for (const [concerns, ...parts] of [
      [[omit(CONCERN, "alternative")], "concern 0", "alternative"],
      [[{ ...CONCERN, questions: " " }], "concern 0", "questions"],
      [[CONCERN, { ...CONCERN, id: "X1" }], "concern 1", "key id"],
      [[{ ...CONCERN, extra: "x" }], "concern 0", "unknown key extra"],
      [["C1"], "concern 0", "an object"],
      [null, "key concerns", "array"],
    ] as const) {
      put(f, "verification/1/claims.json", {
        rows: [claim("A1", "REQ-1")],
        concerns,
      });
      await refused(
        f,
        {},
        "verification-claims",
        "data.claims.0",
        "verification/1/claims.json",
        ...parts
      );
    }
  });
});

test("concern contract refuses concerns in a corrections file", async () => {
  await withFixture(async (f) => {
    put(f, "verification/1/claims.json", claims(claim("A1", "REQ-1")));
    put(f, "verification/1/corrections.json", { concerns: [CONCERN] });
    await refused(
      f,
      { corrections: "verification/1/corrections.json" },
      "verification-claims",
      "data.corrections",
      "verification/1/corrections.json",
      "unknown key concerns"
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
    assert.deepEqual(lastRecord(f).data.concerns, [
      { ...CONCERN, cycle: 1 },
      { ...CONCERN, cycle: 2, questions: "the cycle 2 question" },
    ]);

    put(f, "verification/3/claims.json", claims(claim("A3", "REQ-3")));
    await append(f, {
      cycle: 3,
      target: "other",
      claims: ["verification/3/claims.json"],
    });
    assert.equal(lastRecord(f).data.concerns, undefined);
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

    assert.deepEqual(
      await warned(f, {
        claims: ["verification/1/claims.json", "verification/1/second.json"],
      }),
      ["concern 1:C1 stored as 1:C2"]
    );
    assert.deepEqual(concernsOf(f), ["1:C1", "1:C2<C1"]);

    put(f, "verification/1/recheck.json", { concerns: [CONCERN, reworded] });
    assert.equal(
      await warned(f, { claims: ["verification/1/recheck.json"] }),
      undefined
    );
    assert.deepEqual(concernsOf(f), ["1:C1", "1:C2<C1"]);

    put(f, "verification/1/third.json", {
      concerns: [{ ...CONCERN, questions: "from the third file" }],
    });
    assert.deepEqual(
      await warned(f, { claims: ["verification/1/third.json"] }),
      ["concern 1:C1 stored as 1:C3"]
    );
    assert.deepEqual(concernsOf(f), ["1:C1", "1:C2<C1", "1:C3<C1"]);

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
      const result = await appendOne(f.session, ruling(subject, value), f.deps);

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

// SECTION: covers and late-fix warnings
const FIX_A = "1".repeat(40);
const FIX_B = "2".repeat(40);

const appendOpened = async (f: Fixture) => await recordOpened(f, HEAD);

const appendFix = async (f: Fixture, commit: string) =>
  await appendOne(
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

  return await appendOne(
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
  await appendOne(f.session, ruling(subject, value), f.deps);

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

    assert.deepEqual(lastRecord(f).data.covers, [FIX_A, long]);
    assert.deepEqual(result.warnings, [
      `covers ${FIX_A} in cycle 1 matches no late fix`,
      `covers ${long} in cycle 1 matches no late fix`,
    ]);
  });

  await withFixture(async (f) => {
    put(f, "verification/1/claims.json", { rows: [SAMPLE.tested] });
    const result = await append(f, { outcome: "proved", covers: [] });

    assert.deepEqual(lastRecord(f).data.covers, []);
    assert.equal(result.warnings, undefined);
  });
});

test("covers warns of nothing before an opening", async () => {
  await withFixture(async (f) => {
    put(f, "verification/1/claims.json", { rows: [SAMPLE.tested] });

    const result = await append(f, { outcome: "proved", covers: [FIX_A] });

    assert.equal(result.warnings, undefined);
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
    await withFixture(async (f) => {
      if (opening) {
        await appendOpened(f);
      }

      put(f, "verification/1/claims.json", { rows: [SAMPLE.tested] });

      const result = await append(f, {
        outcome: "proved",
        target: "other",
        covers: [FIX_A],
      });

      assert.deepEqual(result.warnings, [
        "covers in cycle 1 re-checks nothing (record of another tree)",
      ]);
    });
  }
});

test("covers names the stored ledger warning when the first proof record moves the window past its fix", async () => {
  await withFixture(async (f) => {
    await appendOpened(f);
    await appendCycle(f, 1, "no-op");
    await appendFix(f, FIX_A);

    const result = await appendCycle(f, 2, "proved", {
      head: FIX_A,
      covers: [FIX_A],
    });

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

    const moved = await appendCycle(f, 2, "proved", { head: FIX_A });

    assert.deepEqual(moved.warnings, [
      `late-fix subject late-fix:${FIX_A} matches no late fix`,
    ]);

    const later = await appendCycle(f, 3, "partial");

    assert.equal(later.warnings, undefined);
  });
});

test("late-fix ruling warns for an unknown commit, refuses a value other than unaffected and moves no proof", async () => {
  await withFixture(async (f) => {
    await appendOpened(f);
    await appendCycle(f, 1, "proved");
    await appendFix(f, FIX_A);

    const proof = () => currentRuntimeVerification(foldLedger(f.session))?.seq;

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
    await assert.rejects(appendRuling(f, `late-fix:${FIX_A}`, "rejected"), {
      reason: "invalid-record",
      message: /data\.ruling/u,
    });
    assert.equal(proof(), before);
  });
});

// SECTION: records read claims only
const storedRows = (f: Fixture) =>
  storedTable(lastRecord(f).data).rows.map(
    ({ id, req, grade, cycle, reason }) => ({ id, req, grade, cycle, reason })
  );

const tested = (id: string, req: string) =>
  claim(id, req, {
    grade: "tested",
    source: undefined,
    evidence: ["verification/1/check.json"],
  });

test("REQ gaps keep tested rows partial until a later cycle names the REQ", async () => {
  await withFixture(async (f) => {
    putRoot(f, SPEC_PATH, cleanSpec(3));

    put(
      f,
      "verification/1/claims.json",
      claims(tested("A1", "REQ-1"), tested("A2", "REQ-2"))
    );

    await refused(
      f,
      { spec: SPEC_PATH, outcome: "proved" },
      "invalid-record",
      'expected "partial"'
    );
    assert.deepEqual(await warned(f, { spec: SPEC_PATH }), ["REQ gaps: REQ-3"]);
    assert.equal(lastRecord(f).data.outcome, "partial");
    assert.deepEqual(lastRecord(f).data.gaps, ["REQ-3"]);

    put(f, "verification/2/claims.json", claims(tested("A3", "REQ-3")));
    assert.equal(
      await warned(f, {
        cycle: 2,
        spec: SPEC_PATH,
        outcome: undefined,
        claims: ["verification/2/claims.json"],
      }),
      undefined
    );
    assert.equal(lastRecord(f).data.outcome, "proved");
    assert.deepEqual(lastRecord(f).data.gaps, []);
  });
});

test("a retired claim stays retired across later cycles", async () => {
  await withFixture(async (f) => {
    const observed = (...ids: string[]) =>
      claims(...ids.map((id, index) => observedRow(id, `REQ-${index + 1}`)));

    const retiring = (cycle: number) => {
      put(f, `verification/${cycle}/corrections.json`, { retire: ["A3"] });

      return {
        cycle,
        claims: [],
        outcome: "proved",
        corrections: `verification/${cycle}/corrections.json`,
      };
    };

    const retired = () => lastRecord(f).data.retired;

    put(f, "verification/1/claims.json", observed("A1", "A2", "A3"));
    await append(f, { outcome: "proved" });
    assert.equal(retired(), undefined);

    assert.deepEqual(await warned(f, retiring(2)), [
      "cycle 2 holds no claim row of its own",
    ]);
    assert.deepEqual(retired(), ["A3"]);
    assert.deepEqual(
      storedRows(f).map(({ id }) => id),
      ["A1", "A2"]
    );

    assert.deepEqual(await warned(f, retiring(3)), [
      "cycle 3 holds no claim row of its own",
    ]);
    assert.deepEqual(retired(), ["A3"]);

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
    assert.equal(lastRecord(f).data.outcome, "proved");
    assert.deepEqual(retired(), ["A3"]);
  });
});

test("assembleTable unions retired IDs", () => {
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
});

// SECTION: increment verification scope
const DESIGN_PATH = "docs/verified.design.md";

// I01 owns REQ-3, I02 owns REQ-1 and REQ-2, and I03 owns no REQ.
const incrementDesign = () =>
  incrementDesignSource([
    ["I01", "none"],
    ["I02", "none"],
    ["I03", "none"],
  ]).replace(
    "REQ-1 strategy\nWhat.",
    "- REQ-3 → Persist rows in `I01`.\n- REQ-1, REQ-2 → Load rows in `I02`."
  );

const bindIncrement = async (f: Fixture, increment: string) => {
  putRoot(f, SPEC_PATH, cleanSpec(3));
  putRoot(f, DESIGN_PATH, incrementDesign());
  patchManifest(f.session, { increment });
  await recordBound(f, { spec: SPEC_PATH, design: DESIGN_PATH });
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
    assert.equal(lastRecord(f).data.outcome, "proved");
    assert.deepEqual(lastRecord(f).data.gaps, []);
    assert.deepEqual(
      storedRows(f).map(({ id, grade }) => `${id}:${grade}`),
      ["A1:observed", "A2:observed", "A3:not proved"]
    );
  });
});

test("increment scope: a not proved row whose text only resembles a REQ still derives partial", async () => {
  await withFixture(async (f) => {
    await bindIncrement(f, "I02");
    put(
      f,
      "verification/1/claims.json",
      passingAndOutside(notProved("A3", "XREQ-3", "no such requirement"))
    );

    assert.equal(await warned(f, { spec: SPEC_PATH }), undefined);
    assert.equal(lastRecord(f).data.outcome, "partial");
  });
});

test("increment scope: a standalone session derives partial from the same rows", async () => {
  await withFixture(async (f) => {
    putRoot(f, SPEC_PATH, cleanSpec(3));
    put(
      f,
      "verification/1/claims.json",
      passingAndOutside(notProved("A3", "REQ-3", "other increment"))
    );

    await refused(f, PROVED, "invalid-record", 'expected "partial"');
    assert.equal(await warned(f, { spec: SPEC_PATH }), undefined);
    assert.equal(lastRecord(f).data.outcome, "partial");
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
    assert.equal(lastRecord(f).data.outcome, "partial");
  });
});

test("increment scope: an out-of-increment REQ without a row raises no gap and adds no row", async () => {
  await withFixture(async (f) => {
    await bindIncrement(f, "I02");
    put(
      f,
      "verification/1/claims.json",
      claims(
        observedRow("A1", "REQ-1", { claim: "claim A1" }),
        observedRow("A2", "REQ-2")
      )
    );

    assert.equal(await warned(f, PROVED), undefined);
    assert.deepEqual(lastRecord(f).data.gaps, []);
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
    assert.equal(lastRecord(f).data.outcome, "proved");
    assert.deepEqual(lastRecord(f).data.open, []);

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
    assert.equal(lastRecord(f).data.outcome, "partial");
    assert.deepEqual(lastRecord(f).data.open, ["1:V2"]);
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
    assert.equal(lastRecord(f).data.outcome, "partial");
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
    assert.equal(lastRecord(f).data.outcome, "partial");
  });
});

// SECTION: re-check phase, proved derivation, precedence and carry
const phaseRecord = (data: JsonObject) => ({
  kind: "integrate",
  by: "orchestrator",
  data,
});

test("verification-recheck appends with its own fields and no report or claim warning", async () => {
  await withFixture(async (f) => {
    const recheck = await appendOne(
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

    assert.deepEqual(
      foldLedger(f.session).records.map((row) =>
        isKind(row, "integrate") ? row.data.phase : row.kind
      ),
      ["verification-recheck"]
    );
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
    deriveOutcome([], true, [gradedRow("tested", ["a/b.txt"])], []),
    "proved"
  );
  assert.equal(
    deriveOutcome(
      [],
      true,
      [gradedRow("observed", ["a/b.txt"]), gradedRow("tested", ["c.json"])],
      []
    ),
    "proved"
  );
  // a stored source-only tested row proves nothing
  assert.equal(
    deriveOutcome([], true, [gradedRow("tested", [])], []),
    "partial"
  );

  for (const grade of ["inspected", "not proved", "failed"] as const) {
    assert.equal(
      deriveOutcome(
        [],
        true,
        [gradedRow("observed", ["a/b.txt"]), gradedRow(grade, [])],
        []
      ),
      "partial",
      grade
    );
  }

  assert.equal(deriveOutcome([], true, [], []), "partial");
  assert.equal(
    deriveOutcome(["1:V1"], true, [gradedRow("observed", ["x"])], []),
    "partial"
  );
  assert.equal(deriveOutcome([], false, [], []), "no-op");

  assert.equal(
    deriveOutcome([], true, [gradedRow("tested", ["a/b.txt"])], ["REQ-3"]),
    "partial"
  );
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

  assert.deepEqual(
    gradeOf(
      [tableRow("A1", "observed", 1)],
      [fileOf(tableRow("A1", "tested", 2))],
      2
    ),
    { grades: ["A1:tested:2"], warnings: [] }
  );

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
    putRoot(f, SPEC_PATH, cleanSpec(1));
    putRoot(f, OTHER_SPEC, cleanSpec(1));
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

  await withFixture(async (f) => {
    putRoot(f, SPEC_PATH, cleanSpec(1));
    putRoot(f, OTHER_SPEC, cleanSpec(1));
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

test("unnamed valid claims*.json files fail closed on non-no-op appends, while no-op, carried, corrections-only, retired, and faulty files behave correctly", async () => {
  // Omitting claims, outcome, and open with a valid unnamed claims.json refuses instead of deriving no-op.
  await withFixture(async (f) => {
    put(f, "verification/1/claims.json", claims(SAMPLE.observed));
    await refused(
      f,
      { claims: undefined, outcome: undefined, open: [] },
      "verification-claims",
      "verification/1/claims.json"
    );

    // Explicit no-op still succeeds without naming cycle files.
    await append(f, NO_OP);
    assert.equal(lastRecord(f).data.outcome, "no-op");
  });

  // Gap-bearing and malformed unnamed claims*.json files do not refuse prepareVerification,
  // while carried/corrections-only records referencing already-recorded files succeed.
  await withFixture(async (f) => {
    put(f, "verification/1/claims.json", claims(SAMPLE.observed));
    await append(f, { outcome: "proved" });

    put(
      f,
      "verification/1/claims-2.json",
      claims(omit(SAMPLE.notProved, "reason"))
    );
    put(f, "verification/1/claims-3.json", "{not json");
    put(
      f,
      "verification/1/corrections.json",
      claims({
        id: SAMPLE.observed.id,
        req: SAMPLE.observed.req,
        claim: SAMPLE.observed.claim,
        grade: "not proved",
        reason: "downgraded",
      })
    );

    await append(f, {
      claims: [],
      outcome: undefined,
      corrections: "verification/1/corrections.json",
    });
    assert.equal(storedTable(lastRecord(f).data).rows.length, 1);
  });

  // Retiring a superseded valid claims file outside claims*.json unblocks replacement append.
  await withFixture(async (f) => {
    put(f, "verification/1/claims.json", claims(SAMPLE.observed));
    put(f, "verification/1/claims-2.json", claims(SAMPLE.tested));

    await refused(
      f,
      { claims: ["verification/1/claims-2.json"] },
      "verification-claims",
      "verification/1/claims.json"
    );

    fs.renameSync(
      path.join(f.session, "verification/1/claims.json"),
      path.join(f.session, "verification/1/superseded.json")
    );
    await append(f, {
      claims: ["verification/1/claims-2.json"],
      outcome: undefined,
    });
    assert.deepEqual(
      storedTable(lastRecord(f).data).rows.map(({ id }) => id),
      ["C2"]
    );
  });
});
