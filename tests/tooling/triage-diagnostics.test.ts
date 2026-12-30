import assert from "node:assert/strict";
import { test } from "node:test";

import type {
  ChangedSince,
  Ports,
} from "../../.agents/skills/triage-diagnostics/scripts/session-files.ts";
import type { Session } from "../../.agents/skills/triage-diagnostics/scripts/triage.ts";
import {
  aggregate,
  loadSessions,
  main,
  renderMarkdown,
} from "../../.agents/skills/triage-diagnostics/scripts/triage.ts";
import type { JsonObject } from "../../skills/dispatch/scripts/lib/json.ts";
import { resolvePricing } from "../../skills/dispatch/scripts/lib/pricing.ts";
import { serializeDiagnostics } from "../../skills/dispatch/scripts/toolkit/domain/diagnostics-json.ts";
import { renderDiagnostics } from "../../skills/dispatch/scripts/toolkit/domain/diagnostics-render.ts";
import { EMPTY_RUN, facts, invocation } from "../helpers/run-facts.ts";

const { schemaVersion } = serializeDiagnostics(
  renderDiagnostics([EMPTY_RUN]).model
);

const unchanged: ChangedSince = () => ({ state: "no" });

const finding = (
  code: string,
  component: string,
  evidence = `${code} evidence`,
  run = 1
) => ({ code, component, evidence, run });

const ok = (
  folder: string,
  findings: ReturnType<typeof finding>[],
  spanMs: number | null = null
): Session => ({ folder, findings, spanMs, startMs: null, endMs: null });

const diagnosticsJson = (findings: ReturnType<typeof finding>[]) =>
  JSON.stringify({
    schemaVersion,
    truncated: false,
    summary: { captureSpanMs: { state: "exact", value: 60_000 } },
    findings,
  });

const dollars = (amount: number) => ({ low: amount, high: amount });

interface JsonTriage {
  groups: { code: string; changedSince: { state: string } }[];
}

interface FakeTree {
  files: Record<string, string>;
  git?: (args: string[]) => string | null;
}

const fakePorts = (tree: FakeTree) => {
  const out: string[] = [];
  const err: string[] = [];

  const ports: Ports = {
    listDirs: (dir) => {
      const prefix = `${dir}/`;
      const names = new Set<string>();

      for (const file of Object.keys(tree.files)) {
        if (file.startsWith(prefix)) {
          names.add(file.slice(prefix.length).split("/")[0] ?? "");
        }
      }

      return [...names].toSorted();
    },
    readText: (file) => tree.files[file] ?? null,
    gitLog: tree.git ?? (() => null),
    stdout: (text) => {
      out.push(text);
    },
    stderr: (text) => {
      err.push(text);
    },
  };

  return { ports, out, err };
};

test("triage groups findings by code and component", () => {
  const sessions = [
    ok("20261201T1134Z-first", [
      finding("H8", "scripts/toolkit/brief.ts", "refused once"),
      finding("H8", "scripts/toolkit/brief.ts", "refused twice"),
      finding("H1", "references/platforms.md"),
    ]),
    ok("20261202T0528Z-second", [
      finding("H8", "scripts/toolkit/brief.ts", "refused once"),
      finding("retro-id", "scripts/toolkit/brief.ts"),
    ]),
  ];

  const { groups, sessions: counted } = aggregate(sessions, unchanged);

  const brief = groups.find(
    (group) =>
      group.code === "H8" && group.component === "scripts/toolkit/brief.ts"
  );

  assert.equal(counted, 2);
  assert.equal(groups.length, 3);
  assert.deepEqual(
    brief && {
      runs: brief.runs,
      findings: brief.findings,
      sessions: brief.sessions,
      evidence: brief.evidence,
    },
    {
      runs: 2,
      findings: 3,
      sessions: ["20261201T1134Z-first", "20261202T0528Z-second"],
      evidence: ["refused once", "refused twice"],
    }
  );
});

test("triage caps each group at three distinct evidence strings", () => {
  const findings = ["a", "b", "b", "c", "d"].map((evidence) =>
    finding("H8", "scripts/toolkit/brief.ts", evidence)
  );

  const [group] = aggregate(
    [ok("20261201T1134Z-only", findings)],
    unchanged
  ).groups;

  assert.deepEqual(group?.evidence, ["a", "b", "c"]);
});

const firstRow = (sessions: Session[]) => {
  const [group] = aggregate(sessions, unchanged).groups;

  return (
    group && {
      runs: group.runs,
      findings: group.findings,
      sessions: group.sessions,
    }
  );
};

test("triage counts a design report's copy of an increment finding once", () => {
  const component = "scripts/toolkit/brief.ts";
  const original = finding("H8", component, "refused once", 1);
  const copy = finding("H8", component, "refused once", 2);

  assert.deepEqual(
    firstRow([
      ok("20261201T0000Z-increment", [original]),
      ok("20261201T0100Z-design", [copy]),
    ]),
    { runs: 1, findings: 1, sessions: ["20261201T0000Z-increment"] }
  );

  assert.deepEqual(
    firstRow([
      ok("20261201T0000Z-first", [original]),
      ok("20261201T0100Z-second", [original]),
    ]),
    {
      runs: 2,
      findings: 2,
      sessions: ["20261201T0000Z-first", "20261201T0100Z-second"],
    }
  );

  assert.deepEqual(
    firstRow([
      { folder: "20261201T0000Z-increment", skipped: "truncated" },
      ok("20261201T0100Z-design", [copy]),
    ]),
    { runs: 1, findings: 1, sessions: ["20261201T0100Z-design"] }
  );
});

test("triage reads a finding without a run number as run 1", () => {
  const report = { schemaVersion, truncated: false };
  const base = { code: "H8", component: "a.ts", evidence: "refused once" };

  const { ports } = fakePorts({
    files: {
      "root/20261201T0000Z-increment/diagnostics.json": JSON.stringify({
        ...report,
        findings: [base],
      }),
      "root/20261201T0100Z-design/diagnostics.json": JSON.stringify({
        ...report,
        findings: [{ ...base, run: 2 }],
      }),
    },
  });

  // Only a missing run read as run 1 makes the original hold the copy back.
  assert.deepEqual(firstRow(loadSessions(ports, "root")), {
    runs: 1,
    findings: 1,
    sessions: ["20261201T0000Z-increment"],
  });
});

test("triage ranks groups by runs then findings", () => {
  const sessions = [
    ok("20261201T0000Z-a", [
      finding("H1", "scripts/a.ts"),
      finding("H1", "scripts/a.ts"),
      finding("H1", "scripts/a.ts"),
      finding("H2", "scripts/b.ts"),
      finding("H3", "scripts/c.ts"),
    ]),
    ok("20261201T0100Z-b", [finding("H2", "scripts/b.ts")]),
    ok("20261201T0200Z-c", [
      finding("H3", "scripts/c.ts"),
      finding("H3", "scripts/c.ts"),
    ]),
  ];

  const ranked = aggregate(sessions, unchanged).groups.map(
    (group) => group.code
  );

  // H3 and H2 each span two runs and H3 holds more findings; H1 spans one run despite most findings.
  assert.deepEqual(ranked, ["H3", "H2", "H1"]);
});

test("triage reads the run start from provenance and falls back to the folder time", () => {
  const withProvenance = (startedAt: unknown) =>
    JSON.stringify({
      schemaVersion,
      truncated: false,
      provenance: { startedAt },
      summary: { captureSpanMs: { state: "exact", value: 60_000 } },
      findings: [finding("H8", "scripts/a.ts")],
    });

  const { ports } = fakePorts({
    files: {
      "root/20261201T0000Z-stored/diagnostics.json": withProvenance({
        state: "value",
        value: "2026-12-01T13:07:30.000Z",
      }),
      "root/20261201T0100Z-unavailable/diagnostics.json": withProvenance({
        state: "unavailable",
      }),
      "root/20261201T0200Z-invalid/diagnostics.json": withProvenance({
        state: "value",
        value: "not a date",
      }),
    },
  });

  const [stored, unavailable, invalid] = loadSessions(ports, "root");

  // Same-day precision: the stored start, not the folder minute, plus the span.
  assert.deepEqual(stored, {
    folder: "20261201T0000Z-stored",
    findings: [finding("H8", "scripts/a.ts")],
    spanMs: 60_000,
    startMs: Date.UTC(2026, 11, 1, 13, 7, 30),
    endMs: null,
  });
  assert.equal(
    unavailable && "startMs" in unavailable ? unavailable.startMs : "skipped",
    null
  );
  assert.match(
    invalid && "skipped" in invalid ? invalid.skipped : "",
    /^malformed: /u
  );
});

test("triage reads a report stored in the old form and one in the new form", () => {
  const component = "scripts/toolkit/records.ts";

  const { model } = renderDiagnostics([
    facts({
      observations: [
        {
          id: "o1",
          component,
          category: "instruction-clarity",
          evidence: "a reply template omits a value",
          impact: "a second turn",
          proposedFix: "list the values",
        },
      ],
    }),
  ]);

  const { ports } = fakePorts({
    files: {
      // The old form counts the rows that its caps left out.
      "root/20261201T0000Z-old/diagnostics.json": JSON.stringify({
        schemaVersion,
        truncated: false,
        findings: [finding("o1", component)],
        omitted: { costDrivers: 0, followUpRows: 2 },
      }),
      "root/20261201T0100Z-new/diagnostics.json": JSON.stringify(
        serializeDiagnostics(model)
      ),
    },
  });

  assert.deepEqual(firstRow(loadSessions(ports, "root"))?.sessions, [
    "20261201T0000Z-old",
    "20261201T0100Z-new",
  ]);
});

test("triage lists skipped sessions with reasons", () => {
  const { ports, out } = fakePorts({
    files: {
      "root/20261201T0000Z-good/diagnostics.json": diagnosticsJson([
        finding("H8", "scripts/toolkit/brief.ts"),
      ]),
      "root/20261201T0100Z-cut/diagnostics.json": JSON.stringify({
        schemaVersion,
        truncated: true,
      }),
      "root/20261201T0200Z-missing/notes.md": "no diagnostics here",
      "root/20261201T0300Z-broken/diagnostics.json": "{not json",
      "root/20261201T0400Z-shape/diagnostics.json": JSON.stringify({
        schemaVersion,
        truncated: false,
        findings: [{ code: "H8" }],
      }),
      "root/20261201T0500Z-old-cut/diagnostics.json": JSON.stringify({
        schemaVersion: 4,
        truncated: true,
      }),
    },
  });

  const skipped = loadSessions(ports, "root").flatMap((session) =>
    "skipped" in session ? [[session.folder, session.skipped]] : []
  );

  assert.deepEqual(
    skipped.map(([folder]) => folder),
    [
      "20261201T0100Z-cut",
      "20261201T0200Z-missing",
      "20261201T0300Z-broken",
      "20261201T0400Z-shape",
      "20261201T0500Z-old-cut",
    ]
  );
  assert.equal(skipped[0]?.[1], "truncated");
  assert.equal(skipped[1]?.[1], "no diagnostics.json");
  assert.match(skipped[2]?.[1] ?? "", /^malformed: /u);
  assert.match(skipped[3]?.[1] ?? "", /^malformed: /u);
  assert.equal(
    skipped[4]?.[1],
    `schema version 4, not ${schemaVersion}; render it again to read it`
  );

  assert.equal(main(["--dir", "root"], ports), 0);

  const text = out.join("");

  assert.match(text, /^# Diagnostics triage: 1 sessions, 5 skipped$/mu);
  assert.match(text, /^## Skipped$/mu);
  assert.match(text, /^- 20261201T0100Z-cut: truncated$/mu);
  assert.match(text, /^- 20261201T0200Z-missing: no diagnostics\.json$/mu);
});

test("triage flags a group changed since its newest run", () => {
  const calls: [string, string][] = [];

  const changedSince: ChangedSince = (component, runEnd) => {
    calls.push([component, runEnd.toISOString()]);

    return component === "scripts/changed.ts"
      ? { state: "yes", sha: "abc1234" }
      : { state: "no" };
  };

  const triage = aggregate(
    [
      ok("20261201T1134Z-early", [
        finding("H8", "scripts/changed.ts"),
        finding("H8", "scripts/stable.ts"),
        finding("H8", "scripts/bare.ts"),
      ]),
      // Newest run: folder time plus the captured span.
      ok("20261202T0528Z-late", [finding("H8", "scripts/changed.ts")], 90_000),
      // A folder without a timestamp prefix leaves its groups without a run end.
      ok("no-timestamp-folder", [finding("H8", "scripts/bare.ts")]),
    ],
    changedSince
  );

  const flags = Object.fromEntries(
    triage.groups.map((group) => [group.component, group.changedSince])
  );

  assert.deepEqual(flags, {
    "scripts/changed.ts": { state: "yes", sha: "abc1234" },
    "scripts/stable.ts": { state: "no" },
    "scripts/bare.ts": { state: "n/a" },
  });
  assert.equal(
    calls.some(([component]) => component === "scripts/bare.ts"),
    false
  );
  assert.deepEqual(
    calls.find(([component]) => component === "scripts/changed.ts"),
    ["scripts/changed.ts", "2026-12-02T05:29:30.000Z"]
  );

  const text = renderMarkdown(triage);

  assert.match(
    text,
    /\| H8 \| scripts\/changed\.ts \| 2 \| 2 \| yes \(abc1234\) \|/u
  );
  assert.match(text, /\| H8 \| scripts\/stable\.ts \| 1 \| 1 \| no \|/u);
});

test("triage reports changed-since n/a without a run end or without Git", () => {
  const { ports, out } = fakePorts({
    files: {
      "root/20261201T0000Z-a/diagnostics.json": diagnosticsJson([
        finding("H8", "scripts/toolkit/brief.ts"),
      ]),
      "root/loose-folder/diagnostics.json": diagnosticsJson([
        finding("H1", "scripts/other.ts"),
      ]),
    },
    git: () => null,
  });

  assert.equal(main(["--dir", "root", "--json"], ports), 0);

  // eslint-disable-next-line typescript/no-unsafe-assignment -- fixture boundary: the asserts below pin the shape.
  const parsed: JsonTriage = JSON.parse(out.join(""));

  assert.deepEqual(
    parsed.groups.map((group) => [group.code, group.changedSince.state]),
    [
      ["H1", "n/a"],
      ["H8", "n/a"],
    ]
  );
});

test("triage asks Git for the short sha of a commit after the run end", () => {
  const seen: string[][] = [];

  const { ports, out } = fakePorts({
    files: {
      "root/20261201T1134Z-a/diagnostics.json": diagnosticsJson([
        finding("H8", "scripts/toolkit/brief.ts"),
        finding("H8", "../escape.ts"),
      ]),
    },
    git: (args) => {
      seen.push(args);

      return "abc1234\n";
    },
  });

  assert.equal(main(["--dir", "root"], ports), 0);
  assert.deepEqual(seen, [
    [
      "log",
      "-1",
      "--format=%h",
      "--since=2026-12-01T11:35:00.000Z",
      "--",
      "skills/dispatch/scripts/toolkit/brief.ts",
    ],
  ]);

  const text = out.join("");

  assert.match(
    text,
    /\| H8 \| scripts\/toolkit\/brief\.ts \| 1 \| 1 \| yes \(abc1234\) \|/u
  );
  assert.match(text, /\| H8 \| \.\.\/escape\.ts \| 1 \| 1 \| n\/a \|/u);
});

const sectionReport = (reconcile: unknown[], total: number) =>
  JSON.stringify({
    schemaVersion,
    truncated: false,
    findings: [],
    reviewHealth: {
      yields: [{ platform: "codex", model: "m", unique: total }],
      yieldTotal: { unique: total },
      other: "kept out",
    },
    costDrivers: [{ cost: 1 }],
    reconcile,
  });

test("triage --section yield prints only that session's yield rows and Total", () => {
  const { ports, out, err } = fakePorts({
    files: {
      "root/20261201T0000Z-a/diagnostics.json": sectionReport([], 2),
      "root/20261201T0100Z-b/diagnostics.json": sectionReport([], 7),
    },
  });

  assert.equal(
    main(
      [
        "--dir",
        "root",
        "--section",
        "yield",
        "--session",
        "root/20261201T0000Z-a",
      ],
      ports
    ),
    0
  );

  const text = out.join("");

  assert.match(text, /^## 20261201T0000Z-a\n/u);
  assert.deepEqual(JSON.parse(text.slice(text.indexOf("{"))), {
    yields: [{ platform: "codex", model: "m", unique: 2 }],
    yieldTotal: { unique: 2 },
  });
  assert.doesNotMatch(text, /20261201T0100Z-b|kept out/u);
  assert.equal(err.join(""), "");
});

test("triage --section reads every session and a top-level key by name", () => {
  const { ports, out } = fakePorts({
    files: {
      "root/20261201T0000Z-a/diagnostics.json": sectionReport([], 2),
      "root/20261201T0100Z-b/diagnostics.json": JSON.stringify({
        schemaVersion: schemaVersion - 1,
        truncated: false,
        findings: [],
      }),
    },
  });

  assert.equal(
    main(["--dir", "root", "--section", "costDrivers", "--json"], ports),
    0
  );
  assert.deepEqual(JSON.parse(out.join("")), [
    { folder: "20261201T0000Z-a", section: [{ cost: 1 }] },
    {
      folder: "20261201T0100Z-b",
      skipped: `schema version ${schemaVersion - 1}, not ${schemaVersion}; render it again to read it`,
    },
  ]);
});

const hostRow = (role: "host" | "subagent", input: number) => ({
  stage: "code review" as const,
  role,
  model: "m",
  effort: null,
  input,
  output: 0,
});

test("triage --section reads the context sources and the stage split of a rendered report", () => {
  const pricer = resolvePricing(
    {
      asOf: "2026-11-14",
      source: ["https://example.test/pricing"],
      models: { m: { rates: { input: 1, output: 1 } } },
    },
    undefined
  );

  const run = facts({
    invocations: [
      invocation({ model: "m", usage: { input: 3_000_000, output: 0 } }),
    ],
    hostUsages: [
      {
        platform: "claude",
        rows: [hostRow("host", 1_000_000), hostRow("subagent", 2_000_000)],
      },
    ],
    stageTimes: { "code review": 60_000 },
  });

  const { model } = renderDiagnostics([run], pricer);

  const section = (key: string) => {
    const { ports, out } = fakePorts({
      files: {
        "root/a/diagnostics.json": JSON.stringify(serializeDiagnostics(model)),
      },
    });

    assert.equal(main(["--dir", "root", "--section", key, "--json"], ports), 0);

    // eslint-disable-next-line typescript/no-unsafe-assignment -- fixture boundary: the asserts below pin the shape.
    const parsed: { section: unknown }[] = JSON.parse(out.join(""));

    return parsed[0]?.section;
  };

  assert.deepEqual(section("contextSources"), { state: "notMeasured" });
  assert.deepEqual(section("stage-split"), [
    {
      stage: "code review",
      cost: dollars(6),
      hostCost: dollars(1),
      subagentCost: dollars(2),
      delegateCost: dollars(3),
      timeMs: { state: "exact", value: 60_000 },
    },
  ]);
});

test("triage --section exits non-zero for an unknown key and lists the keys", () => {
  const { ports, err } = fakePorts({
    files: { "root/20261201T0000Z-a/diagnostics.json": sectionReport([], 2) },
  });

  assert.equal(main(["--dir", "root", "--section", "nope"], ports), 2);
  assert.match(
    err.join(""),
    /section keys: yield, stage-split; top-level keys: .*costDrivers.*reconcile/u
  );
});

test("triage --view reconcile lists failed checks per session", () => {
  const { ports, out } = fakePorts({
    files: {
      "root/20261201T0000Z-a/diagnostics.json": sectionReport(
        [
          { check: "usage-counted-once", passed: true, values: [0, 0] },
          { check: "yield-total", passed: false, values: [4, 5] },
        ],
        2
      ),
      "root/20261201T0100Z-b/diagnostics.json": sectionReport(
        [{ check: "drivers-sum", passed: true, values: [1, 1] }],
        2
      ),
    },
  });

  assert.equal(main(["--dir", "root", "--view", "reconcile"], ports), 0);
  assert.equal(
    out.join(""),
    "20261201T0000Z-a: reconcile yield-total: 4 != 5\n"
  );
});

const value = (text: string) => ({ state: "value", value: text });

const runReport = (
  startedAt: string,
  summary: JsonObject,
  rest: JsonObject = {}
) =>
  JSON.stringify({
    schemaVersion,
    truncated: false,
    provenance: { startedAt: value(startedAt) },
    summary,
    findings: [],
    ...rest,
  });

const measuredRun = runReport(
  "2026-12-02T10:00:00.000Z",
  {
    runs: 2,
    verb: value("implement"),
    level: value("high"),
    cost: dollars(24.3),
    captureSpanMs: { state: "lowerBound", value: 90_000, unmeasured: 1 },
    cacheRebuilds: {
      cost: dollars(6.45),
      count: { state: "exact", value: 6 },
      partial: true,
    },
    gaps: ["host usage unavailable"],
  },
  {
    tiers: [
      { tier: "host", cost: dollars(9) },
      { tier: "orchestrator", cost: { low: 1, high: 2 } },
    ],
    reviewHealth: { rounds: 3, yieldTotal: { accepted: 4 } },
  }
);

const unmeasuredRun = runReport(
  "2026-12-01T10:00:00.000Z",
  {
    runs: 1,
    verb: { state: "unavailable" },
    cost: { state: "unavailable" },
    captureSpanMs: { state: "unavailable" },
    cacheRebuilds: {
      cost: { state: "unavailable" },
      count: { state: "unavailable" },
    },
  },
  { warnings: ["- Coverage warning: reconcile drivers-sum: 1 != 2"] }
);

test("triage --view runs prints one row per session, newest first, and names another schema version", () => {
  const { ports, out } = fakePorts({
    files: {
      "root/a-older/diagnostics.json": unmeasuredRun,
      "root/b-newer/diagnostics.json": measuredRun,
      "root/c-old-schema/diagnostics.json": JSON.stringify({
        schemaVersion: 4,
        truncated: false,
      }),
    },
  });

  assert.equal(main(["--dir", "root", "--view", "runs"], ports), 0);

  const lines = out.join("").split("\n");

  assert.deepEqual(
    lines.filter((line) => line.startsWith("| 2026")),
    [
      "| 2026-12-02 | b-newer | 2 | implement | high | ~$24.30 | ~$9.00 | — | — | — | ~$1.00–$2.00 | — | ~$6.45 (partial) | ≥1m 30s | 3 | 4 | partial |",
      "| 2026-12-01 | a-older | 1 | — | — | — | — | — | — | — | — | — | — | — | — | — | complete |",
    ]
  );
  assert.ok(lines.some((line) => line.includes("overlap")));
  assert.ok(
    lines.includes(
      `- c-old-schema: schema version 4, not ${schemaVersion}; render it again to read it`
    )
  );
});

test("triage --view runs reads the coverage gap of a rendered report", () => {
  const { model } = renderDiagnostics([{ ...EMPTY_RUN, rejectedTools: [] }]);

  const { ports, out } = fakePorts({
    files: {
      "root/a/diagnostics.json": JSON.stringify(serializeDiagnostics(model)),
    },
  });

  assert.equal(main(["--dir", "root", "--view", "runs"], ports), 0);
  assert.match(out.join(""), /\| partial \|$/mu);
});

test("triage --view runs --session --json keeps unmeasured values null and a measured zero rebuild at 0", () => {
  const { ports, out } = fakePorts({
    files: {
      "root/a/diagnostics.json": runReport("2026-12-01T10:00:00.000Z", {
        runs: 1,
        cacheRebuilds: {
          cost: { state: "unavailable" },
          count: { state: "exact", value: 0 },
        },
      }),
      "root/b/diagnostics.json": measuredRun,
    },
  });

  assert.equal(
    main(["--view", "runs", "--session", "root/a", "--json"], ports),
    0
  );

  // eslint-disable-next-line typescript/no-unsafe-assignment -- fixture boundary: the asserts below pin the shape.
  const parsed: {
    sessions: { session: string; cost: unknown; cacheRebuilds: unknown }[];
  } = JSON.parse(out.join(""));

  assert.deepEqual(
    parsed.sessions.map((run) => [run.session, run.cost, run.cacheRebuilds]),
    [["a", null, { low: 0, high: 0 }]]
  );
});

const retroNote = (
  id: string,
  component: string,
  extra: {
    component?: number;
    category?: string;
    impact?: number;
    evidence?: string;
    rule?: string;
  } = {}
) => ({
  id,
  component,
  category: "speed",
  evidence: `${id} evidence`,
  impact: `${id} impact`,
  proposedFix: `${id} fix`,
  ...extra,
});

const storedRun = (schemaVersion: number, startedAt: string) =>
  JSON.stringify({
    schemaVersion,
    provenance: { startedAt: { state: "value", value: startedAt } },
    summary: { captureSpanMs: { state: "exact", value: 60_000 } },
  });

interface JsonRetro {
  sessions: number;
  notes: number;
  refused: number;
  groups: {
    component: string;
    sessions: number;
    changedSince: { state: string };
    notes: object[];
  }[];
  rounds: {
    phase: string;
    session: string;
    changed: number | null;
    missed: number | null;
    host: string | null;
    explorer: string | null;
    refused: string | null;
  }[];
  skipped: { folder: string; reason: string }[];
}

const retroJson = (files: Record<string, string>) => {
  const since: string[] = [];

  const { ports, out } = fakePorts({
    files,
    git: (args) => {
      since.push(`${args.at(-1)} ${args[3]}`);

      return args.at(-1) === "skills/dispatch/SKILL.md" ? "abc1234\n" : "";
    },
  });

  assert.equal(main(["--dir", "root", "--view", "retro", "--json"], ports), 0);

  // eslint-disable-next-line typescript/no-unsafe-assignment -- fixture boundary: the asserts below pin the shape.
  const parsed: JsonRetro = JSON.parse(out.join(""));

  return { parsed, since };
};

test("triage --view retro ranks component groups and reports a change after the newest stored end", () => {
  const { parsed, since } = retroJson({
    "root/a/.state/retro.json": JSON.stringify([
      retroNote("first", "SKILL.md"),
      retroNote("plain", "references/toolkit.md"),
      retroNote("twice", "references/glossary.md"),
      retroNote("again", "references/glossary.md"),
      retroNote("unstored", "references/platforms.md"),
      retroNote("foreign", "tests/x.ts"),
      retroNote("blank", "SKILL.md", { component: 7 }),
    ]),
    "root/a/diagnostics.json": storedRun(3, "2026-12-01T10:00:00.000Z"),
    "root/b/.state/retro.json": JSON.stringify([
      retroNote("second", "skills/dispatch/SKILL.md"),
      retroNote("foreign-too", "tests/x.ts"),
    ]),
    "root/b/diagnostics.json": storedRun(5, "2026-12-02T10:00:00.000Z"),
    "root/c/.state/retro.json": JSON.stringify([
      retroNote("third", "references/platforms.md"),
    ]),
  });

  assert.deepEqual(
    parsed.groups.map((group) => [
      group.component,
      group.sessions,
      group.notes.length,
      group.changedSince.state,
    ]),
    [
      ["references/platforms.md", 2, 2, "n/a"],
      ["SKILL.md", 2, 2, "yes"],
      ["tests/x.ts", 2, 2, "n/a"],
      ["references/glossary.md", 1, 2, "no"],
      ["—", 1, 1, "n/a"],
      ["references/toolkit.md", 1, 1, "no"],
    ]
  );
  assert.ok(
    since.includes("skills/dispatch/SKILL.md --since=2026-12-02T10:01:00.000Z")
  );
});

test("triage looks for changes after the stored end, which start plus span misses by the idle time", () => {
  const report = JSON.stringify({
    schemaVersion,
    truncated: false,
    provenance: {
      startedAt: { state: "value", value: "2026-12-01T10:00:00.000Z" },
      endedAt: { state: "value", value: "2026-12-01T18:00:00.000Z" },
    },
    summary: { captureSpanMs: { state: "exact", value: 60_000 } },
    findings: [finding("H8", "SKILL.md")],
  });

  for (const view of [["--view", "retro"], []]) {
    const since: string[] = [];

    const { ports } = fakePorts({
      files: {
        "root/a/.state/retro.json": JSON.stringify([
          retroNote("first", "SKILL.md"),
        ]),
        "root/a/diagnostics.json": report,
      },
      git: (args) => {
        since.push(String(args[3]));

        return "";
      },
    });

    assert.equal(main(["--dir", "root", ...view], ports), 0);
    assert.deepEqual(since, ["--since=2026-12-01T18:00:00.000Z"]);
  }
});

test("triage --view retro prints refused notes, grounding rounds by phase and skipped sessions", () => {
  const files = {
    "root/20261201T0000Z-old/.state/retro.json": JSON.stringify([
      retroNote("grounding-plan", "SKILL.md", { evidence: "map 1, nested 0" }),
      retroNote("bad", "SKILL.md", { category: "other", impact: 4 }),
      retroNote("No Id", "SKILL.md"),
    ]),
    "root/20261202T0000Z-new/.state/retro.json": JSON.stringify([
      retroNote("grounding-plan", "nowhere", {
        evidence: "changed 2, missed 1, host a/b-1, explorer c-2; a REQ moved",
      }),
    ]),
    "root/20261203T0000Z-empty/.state/retro.json": "[]",
    "root/20261204T0000Z-broken/.state/retro.json": "{",
    "root/20261205T0000Z-object/.state/retro.json": "{}",
    "root/20261206T0000Z-none/diagnostics.json": "{}",
  };

  const { parsed } = retroJson(files);

  assert.deepEqual([parsed.sessions, parsed.notes, parsed.refused], [3, 4, 3]);
  assert.deepEqual(
    parsed.groups.map((group) => group.notes),
    [
      [
        {
          session: "20261201T0000Z-old",
          id: "bad",
          category: "other",
          evidence: "bad evidence",
          impact: "—",
          proposedFix: "bad fix",
          rule: null,
          refused: "unknown category",
        },
        {
          session: "20261201T0000Z-old",
          id: "note 3",
          category: "speed",
          evidence: "No Id evidence",
          impact: "No Id impact",
          proposedFix: "No Id fix",
          rule: null,
          refused: "invalid id",
        },
      ],
    ]
  );
  assert.deepEqual(
    parsed.rounds.map((round) => [
      round.phase,
      round.session,
      round.changed,
      round.missed,
      round.host,
      round.explorer,
      round.refused,
    ]),
    [
      ["plan", "20261201T0000Z-old", null, null, null, null, null],
      ["plan", "20261202T0000Z-new", 2, 1, "a/b-1", "c-2", "unknown component"],
    ]
  );
  assert.deepEqual(
    parsed.skipped.map((entry) => entry.folder),
    ["20261204T0000Z-broken", "20261205T0000Z-object", "20261206T0000Z-none"]
  );

  const { ports, out } = fakePorts({ files });

  assert.equal(main(["--dir", "root", "--view", "retro"], ports), 0);

  const lines = out.join("").trimEnd().split("\n");

  assert.deepEqual(
    lines.filter((line) => line.startsWith("| 2026")),
    [
      "| 20261201T0000Z-old | — | — | — | — | map 1, nested 0 | grounding-plan impact | grounding-plan fix |  |",
      "| 20261202T0000Z-new | 2 | 1 | a/b-1 | c-2 | changed 2, missed 1, host a/b-1, explorer c-2; a REQ moved | grounding-plan impact | grounding-plan fix | refused: unknown component |",
    ]
  );
  assert.ok(lines.includes("  - refused: invalid id"));
  assert.match(lines.at(-1) ?? "", /private/u);
});

test("triage --view retro prints a note's rule only when a shipped heading answers it", () => {
  const known = "references/review-rules.md#adjudicate";

  const files = {
    "skills/dispatch/references/review-rules.md": "# Rules\n\n## Adjudicate\n",
    "root/a/.state/retro.json": JSON.stringify([
      retroNote("cited", "SKILL.md", { rule: known }),
      retroNote("none", "SKILL.md", { rule: "none" }),
      retroNote("stale", "SKILL.md", {
        rule: "references/review-rules.md#private-stale",
      }),
      retroNote("refused", "SKILL.md", { category: "other", rule: known }),
      retroNote("old", "SKILL.md"),
    ]),
  };

  const { parsed } = retroJson(files);

  assert.deepEqual([parsed.notes, parsed.refused], [5, 1]);

  const { ports, out } = fakePorts({ files });

  assert.equal(main(["--dir", "root", "--view", "retro"], ports), 0);

  assert.deepEqual(
    out
      .join("")
      .split("\n")
      .filter((line) => line.startsWith("  - rule: ")),
    [`  - rule: ${known}`, "  - rule: none"]
  );
  assert.doesNotMatch(out.join(""), /private-stale/u);
});
