import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";

import {
  cleanupObject,
  isCleanupOwned,
  launchNextLane,
  nonCleanupPaths,
  openLaneState,
  planLanes,
  readLaneState,
  resolveCleanup,
} from "../../../skills/dispatch/scripts/toolkit/cleanup-lanes.ts";
import type {
  CleanupLane,
  LaneManifest,
  LaneStateRead,
} from "../../../skills/dispatch/scripts/toolkit/cleanup-lanes.ts";
import { cleanupReason } from "../../../skills/dispatch/scripts/toolkit/integrate.ts";
import { present } from "../../../skills/dispatch/scripts/toolkit/narrow.ts";
import { ToolError } from "../../../skills/dispatch/scripts/toolkit/output.ts";
import type {
  Fold,
  LedgerRecord,
} from "../../../skills/dispatch/scripts/toolkit/records.ts";
import { memoryFs } from "../../helpers/memory-fs.ts";

const root = path.join(
  path.parse(os.tmpdir()).root,
  `cleanup-lanes-${crypto.randomUUID()}`
);

const restoreFs = memoryFs(root);

after(restoreFs);

let sessions = 0;

const newSession = () => {
  sessions += 1;

  const session = path.join(root, `session-${sessions}`);

  fs.mkdirSync(session, { recursive: true });

  return session;
};

const sha = (digit: string) => digit.repeat(40);
const BASE = sha("a");
const HEAD = sha("b");
const PLAN_IDS = ["SC1", "SC2", "SC3"];

const record = (
  seq: number,
  data: LedgerRecord<"integrate">["data"]
): LedgerRecord<"integrate"> => ({
  seq,
  key: `k${seq}`,
  at: "t",
  by: "tool",
  kind: "integrate",
  data,
});

const opened = (seq: number, base = BASE) =>
  record(seq, { phase: "opened", base, path: "w" });

const foldOf = (...records: LedgerRecord[]): Fold => ({
  records,
  lastSeq: records.at(-1)?.seq ?? 0,
});

const numstat = (...entries: [string, string, string][]) =>
  entries
    .map(([added, deleted, file]) => `${added}\t${deleted}\t${file}\0`)
    .join("");

const plan = async (paths: string[], entries: [string, string, string][]) => ({
  lanes: await planLanes(paths, async () => {
    await Promise.resolve();

    return numstat(...entries);
  }),
});

const idsOf = (lanes: CleanupLane[] | null) =>
  lanes?.map(({ id, paths }) => ({ id, paths }));

// SECTION: Lane plan

test("a diff at or below 800 changed test lines stays single and above it splits", async () => {
  const paths = ["tests/a.test.ts", "tests/b.test.ts"];

  const at = await plan(paths, [
    ["300", "100", "tests/a.test.ts"],
    ["300", "100", "tests/b.test.ts"],
  ]);

  const above = await plan(paths, [
    ["300", "100", "tests/a.test.ts"],
    ["300", "101", "tests/b.test.ts"],
  ]);

  assert.equal(at.lanes, null);
  assert.deepEqual(idsOf(above.lanes), [
    { id: "L1", paths: ["tests/b.test.ts"] },
    { id: "L2", paths: ["tests/a.test.ts"] },
  ]);
});

test("production lines never count toward the test threshold", async () => {
  const { lanes } = await plan(
    ["tests/a.test.ts", "tests/b.test.ts"],
    [
      ["5000", "5000", "src/big.ts"],
      ["10", "0", "tests/a.test.ts"],
      ["10", "0", "tests/b.test.ts"],
    ]
  );

  assert.equal(lanes, null);
});

test("one test path stays single without reading numstat", async () => {
  const lanes = await planLanes(["tests/a.test.ts"], async () => {
    await Promise.resolve();

    throw new Error("numstat must not be read");
  });

  assert.equal(lanes, null);
});

test("numstat reads non-ASCII, glob, tab and binary entries as raw paths", async () => {
  const odd = "tests/é[a]*\tz.test.ts";

  const { lanes } = await plan(
    [odd, "tests/image.bin", "tests/c.test.ts"],
    [
      ["400", "0", odd],
      ["-", "-", "tests/image.bin"],
      ["400", "0", "tests/c.test.ts"],
    ]
  );

  // The text paths total the threshold, so only the one line of the binary entry makes the diff split.
  assert.deepEqual(idsOf(lanes), [
    { id: "L1", paths: ["tests/c.test.ts", "tests/image.bin"] },
    { id: "L2", paths: [odd] },
  ]);
});

test("paths go to the lightest lane in size then path order, with sorted lane lists", async () => {
  const { lanes } = await plan(
    [
      "tests/a.test.ts",
      "tests/b.test.ts",
      "tests/c.test.ts",
      "tests/d.test.ts",
      "tests/e.test.ts",
    ],
    [
      ["500", "0", "tests/a.test.ts"],
      ["400", "0", "tests/b.test.ts"],
      ["300", "0", "tests/c.test.ts"],
      ["200", "0", "tests/d.test.ts"],
      ["100", "0", "tests/e.test.ts"],
    ]
  );

  assert.deepEqual(idsOf(lanes), [
    {
      id: "L1",
      paths: ["tests/a.test.ts", "tests/d.test.ts", "tests/e.test.ts"],
    },
    { id: "L2", paths: ["tests/b.test.ts", "tests/c.test.ts"] },
  ]);
});

test("equal sizes order by path code unit, not locale", async () => {
  const { lanes } = await plan(
    ["tests/Z.test.ts", "tests/a.test.ts"],
    [
      ["500", "0", "tests/Z.test.ts"],
      ["500", "0", "tests/a.test.ts"],
    ]
  );

  assert.deepEqual(idsOf(lanes), [
    { id: "L1", paths: ["tests/Z.test.ts"] },
    { id: "L2", paths: ["tests/a.test.ts"] },
  ]);
});

test("the lane count grows with size and stops at five", async () => {
  const files = Array.from(
    { length: 7 },
    (_, index) => `tests/f${index}.test.ts`
  );

  const laneCount = async (each: string) => {
    const planned = await plan(
      files,
      files.map((file) => [each, "0", file])
    );

    return planned.lanes?.length;
  };

  assert.equal(await laneCount("200"), 2);
  assert.equal(await laneCount("300"), 3);
  assert.equal(await laneCount("1000"), 5);
});

test("a zero-line path never leaves a lane empty", async () => {
  const files = [
    "tests/a.test.ts",
    "tests/b.test.ts",
    "tests/c.test.ts",
    "tests/d.test.ts",
  ];

  const { lanes } = await plan(files, [
    ["2000", "0", "tests/a.test.ts"],
    ["0", "0", "tests/b.test.ts"],
    ["0", "0", "tests/c.test.ts"],
    ["0", "0", "tests/d.test.ts"],
  ]);

  assert.equal(lanes?.length, 3);
  assert.ok(lanes?.every(({ paths }) => paths.length > 0));
});

// SECTION: Cleanup-owned paths

test("a path is cleanup-owned when it looks like a test or sits under a declared Tests path", () => {
  const criteria = [{ tests: ["checks/suite", "./docs/spec.md"] }];

  assert.deepEqual(
    [
      "tests/unit/a.test.ts",
      "checks/suite/case.ts",
      "docs/spec.md",
      "src/app.ts",
      "checks/other.ts",
    ].map((file) => isCleanupOwned(file, criteria)),
    [true, true, true, false, false]
  );
});

test("the dirty guard names tracked and untracked paths that are not cleanup-owned", () => {
  assert.deepEqual(
    nonCleanupPaths(
      ["tests/a.test.ts", "src/app.ts", "scripts/new.ts", "checks/suite/x.ts"],
      [{ tests: ["checks/suite"] }]
    ),
    ["src/app.ts", "scripts/new.ts"]
  );
});

// SECTION: Lane reports and launches

const SAMPLE_COUNTS = { removed: [], deleted: 1, merged: 2 };

const reportText = (counts: unknown = SAMPLE_COUNTS, status = "Status: DONE") =>
  `${status}\n\nNotes.\n\n\`\`\`json\n${JSON.stringify(counts)}\n\`\`\`\n`;

const writeReport = (session: string, relative: string, text: string) => {
  const file = path.join(session, relative);

  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
};

const diffLanes = (): CleanupLane[] => [
  { id: "L1", kind: "diff", paths: ["tests/a.test.ts"], attempts: [] },
  { id: "L2", kind: "diff", paths: ["tests/b.test.ts"], attempts: [] },
];

const openState = (session: string) =>
  openLaneState(
    session,
    { openingSeq: 4, base: BASE, head: HEAD },
    diffLanes()
  );

/** Launches the next lane from the stored state, writes its valid report, and returns the launch. */
const finishNext = (
  session: string,
  manifest: LaneManifest,
  counts: unknown = SAMPLE_COUNTS
) => {
  const launch = launchNextLane(session, manifest, PLAN_IDS);

  assert.ok(launch.lane);
  fs.writeFileSync(launch.lane.reportPath, reportText(counts));

  return launch.lane;
};

const noHead = async (): Promise<never> => {
  await Promise.resolve();

  throw new Error("HEAD did not move");
};

const stored = async (session: string) => {
  const read = await readLaneState(session, foldOf(opened(4)), HEAD, noHead);

  assert.ok("manifest" in read);

  return read.manifest;
};

test("each call launches one lane in order, then the sweep, then reports every current report", async () => {
  const session = newSession();
  const manifest = openState(session);

  const first = finishNext(session, manifest);
  const second = finishNext(session, await stored(session));

  const sweep = finishNext(session, await stored(session), {
    removed: ["SC2"],
    deleted: 0,
    merged: 3,
  });

  assert.deepEqual(
    [first, second, sweep].map(({ id, kind, attempt }) => [id, kind, attempt]),
    [
      ["L1", "diff", 1],
      ["L2", "diff", 2],
      ["sweep", "sweep", 3],
    ]
  );
  assert.deepEqual(first.paths, ["tests/a.test.ts"]);
  assert.ok(path.isAbsolute(first.reportPath));
  assert.equal(
    path.relative(session, first.reportPath).replaceAll("\\", "/"),
    ".state/cleanup/L1-1.report.md"
  );

  const done = launchNextLane(session, await stored(session), PLAN_IDS);

  assert.deepEqual(done, {
    lane: null,
    reports: [
      ".state/cleanup/L1-1.report.md",
      ".state/cleanup/L2-2.report.md",
      ".state/cleanup/sweep-3.report.md",
    ],
    warnings: [],
  });
});

test("a lane with 2 unfinished attempts is capped, and the next lane launches in the same call", async () => {
  const session = newSession();

  launchNextLane(session, openState(session), PLAN_IDS);
  launchNextLane(session, await stored(session), PLAN_IDS);

  const next = launchNextLane(session, await stored(session), PLAN_IDS);

  assert.deepEqual([next.lane?.id, next.lane?.attempt], ["L2", 3]);
  assert.deepEqual(next.warnings, [
    "L1: capped after 2 attempts: report .state/cleanup/L1-2.report.md is unreadable",
  ]);

  const { lanes } = await stored(session);

  assert.deepEqual(
    lanes.map(({ attempts }) => attempts.length),
    [2, 1, 0]
  );
});

test("a lane that finishes on its second attempt is not capped", async () => {
  const session = newSession();

  launchNextLane(session, openState(session), PLAN_IDS);

  const second = finishNext(session, await stored(session));
  const next = launchNextLane(session, await stored(session), PLAN_IDS);

  assert.deepEqual([second.id, second.attempt], ["L1", 2]);
  assert.deepEqual([next.lane?.id, next.warnings], ["L2", []]);
});

test("an unfinished lane relaunches with a fresh report path and a warning", async () => {
  const session = newSession();
  const first = launchNextLane(session, openState(session), PLAN_IDS);
  const again = launchNextLane(session, await stored(session), PLAN_IDS);

  assert.equal(first.lane?.id, "L1");
  assert.equal(again.lane?.id, "L1");
  assert.deepEqual([first.lane?.attempt, again.lane?.attempt], [1, 2]);
  assert.notEqual(first.lane?.reportPath, again.lane?.reportPath);
  assert.deepEqual(again.warnings, [
    "L1: report .state/cleanup/L1-1.report.md is unreadable",
  ]);
});

const REPORT_CASES: [string, string][] = [
  ["Status: BLOCKED", reportText(undefined, "Status: BLOCKED")],
  ["no JSON block", "Status: DONE\nNotes.\n"],
  ["text after the JSON block", `${reportText()}Trailing notes.\n`],
  ["an unsafe count", reportText({ removed: [], deleted: 2 ** 53, merged: 0 })],
  [
    "an unknown removed ID",
    reportText({ removed: ["SC9"], deleted: 0, merged: 0 }),
  ],
];

for (const [name, text] of REPORT_CASES) {
  test(`${name} leaves only its lane unfinished and relaunches it`, async () => {
    const session = newSession();

    finishNext(session, openState(session));

    const second = launchNextLane(session, await stored(session), PLAN_IDS);

    assert.equal(second.lane?.id, "L2");
    fs.writeFileSync(second.lane?.reportPath ?? "", text);

    const next = launchNextLane(session, await stored(session), PLAN_IDS);

    assert.deepEqual([next.lane?.id, next.lane?.attempt], ["L2", 3]);
    assert.equal(next.warnings.length, 1);
  });
}

test("reports with CRLF line ends and leading blank lines are valid", async () => {
  const session = newSession();
  const launch = launchNextLane(session, openState(session), PLAN_IDS);

  fs.writeFileSync(
    launch.lane?.reportPath ?? "",
    '\r\n\r\nStatus: DONE\r\n\r\n```json\r\n{"removed":[],"deleted":0,"merged":0}\r\n```\r\n'
  );

  assert.equal(
    launchNextLane(session, await stored(session), PLAN_IDS).lane?.id,
    "L2"
  );
});

const DRIFT_REPORTS: [string, string][] = [
  ["a padded opening fence", "Status: DONE\n\n  ```json  \n{}\n```\n"],
  ["a padded closing fence", "Status: DONE\n\n```json\n{}\n \t```  \n"],
  [
    "trailing blank lines and spaces",
    "Status: DONE\n```json\n{}\n```\n \n\t\n",
  ],
  ["a padded status line", "Status: DONE  \n```json\n{}\n```"],
];

for (const [name, template] of DRIFT_REPORTS) {
  test(`a report with ${name} finishes its lane`, async () => {
    const session = newSession();
    const launch = launchNextLane(session, openState(session), PLAN_IDS);

    fs.writeFileSync(
      launch.lane?.reportPath ?? "",
      template.replace("{}", JSON.stringify(SAMPLE_COUNTS))
    );

    assert.equal(
      launchNextLane(session, await stored(session), PLAN_IDS).lane?.id,
      "L2"
    );
  });
}

const BLOCK_PROBLEMS: [string, string, string][] = [
  ["no block", "Status: DONE\nNotes.\n", "has no cleanup JSON block"],
  [
    "an unclosed block",
    'Status: DONE\n```json\n{"removed":[],"deleted":0,"merged":0}\n',
    "has no cleanup JSON block",
  ],
  [
    "text after the block",
    `${reportText()}Trailing notes.\n`,
    "has no cleanup JSON block",
  ],
  [
    "a body that is no JSON",
    "Status: DONE\n```json\n{\n```\n",
    "cleanup JSON is unparsable",
  ],
  [
    "a body of the wrong shape",
    reportText({ removed: [], deleted: 1 }),
    "cleanup JSON is unparsable",
  ],
];

for (const [name, text, problem] of BLOCK_PROBLEMS) {
  test(`${name} reports "${problem}" for its lane`, async () => {
    const session = newSession();
    const launch = launchNextLane(session, openState(session), PLAN_IDS);

    fs.writeFileSync(launch.lane?.reportPath ?? "", text);

    const again = launchNextLane(session, await stored(session), PLAN_IDS);

    assert.deepEqual(again.warnings, [
      `L1: report .state/cleanup/L1-1.report.md ${problem}`,
    ]);
  });
}

test("a sweep is stale after an unfinished diff lane or a later diff-lane attempt", async () => {
  const session = newSession();

  finishNext(session, openState(session));
  finishNext(session, await stored(session));
  finishNext(session, await stored(session));

  const everyReport = launchNextLane(session, await stored(session), PLAN_IDS);

  assert.equal(everyReport.lane, null);

  fs.rmSync(path.join(session, everyReport.reports[0] ?? ""));

  const relaunched = launchNextLane(session, await stored(session), PLAN_IDS);

  assert.deepEqual([relaunched.lane?.id, relaunched.lane?.attempt], ["L1", 4]);
  fs.writeFileSync(relaunched.lane?.reportPath ?? "", reportText());

  const sweepAgain = launchNextLane(session, await stored(session), PLAN_IDS);

  assert.deepEqual(
    [sweepAgain.lane?.id, sweepAgain.lane?.attempt],
    ["sweep", 5]
  );
});

// SECTION: Lane state classes

const movedHead = (parent: string | null, trailer: boolean) => async () => {
  await Promise.resolve();

  return { parent, trailer };
};

test("a session without a cleanup folder has no lane state", async () => {
  const read = await readLaneState(
    newSession(),
    foldOf(opened(4)),
    HEAD,
    noHead
  );

  assert.deepEqual(read, { kind: "none" });
});

test("state bound to the opening, base and HEAD is active", async () => {
  const session = newSession();

  openState(session);

  const read = await readLaneState(session, foldOf(opened(4)), HEAD, noHead);

  assert.equal(read.kind, "active");
});

test("state follows a cleanup commit until its record is written", async () => {
  const session = newSession();
  const manifest = openState(session);

  const committed = await readLaneState(
    session,
    foldOf(opened(4)),
    sha("c"),
    movedHead(HEAD, true)
  );

  assert.deepEqual(committed, { kind: "committed", manifest });
  assert.ok(fs.existsSync(path.join(session, ".state/cleanup/manifest.json")));

  const plain = await readLaneState(
    session,
    foldOf(opened(4)),
    sha("c"),
    movedHead(HEAD, false)
  );

  const grandchild = await readLaneState(
    session,
    foldOf(opened(4)),
    sha("c"),
    movedHead(sha("d"), true)
  );

  assert.deepEqual([plain.kind, grandchild.kind], ["fault", "fault"]);
});

const staleCases: [string, LedgerRecord<"integrate">[], boolean][] = [
  [
    "a cleanup record that consumed the manifest head",
    [opened(4), record(5, { phase: "test-cleanup", from: HEAD })],
    false,
  ],
  [
    "a cleanup record after the opening with an unreadable manifest",
    [opened(4), record(5, { phase: "test-cleanup", from: sha("c") })],
    true,
  ],
  ["a closed opening", [opened(4), record(6, { phase: "closed" })], false],
  [
    "a delivered opening",
    [opened(4), record(6, { phase: "delivered" })],
    false,
  ],
  ["another opening", [opened(4), opened(9)], false],
  ["no opening", [], false],
];

for (const [name, records, unreadable] of staleCases) {
  test(`${name} makes the state stale and deletes it`, async () => {
    const session = newSession();

    openState(session);

    if (unreadable) {
      fs.writeFileSync(path.join(session, ".state/cleanup/manifest.json"), "{");
    }

    const read = await readLaneState(session, foldOf(...records), HEAD, noHead);

    assert.deepEqual(read, { kind: "stale" });
    assert.equal(fs.existsSync(path.join(session, ".state/cleanup")), false);
  });
}

test("a cleanup record before the current opening does not make the state stale", async () => {
  const session = newSession();

  openState(session);

  const read = await readLaneState(
    session,
    foldOf(record(2, { phase: "test-cleanup", from: HEAD }), opened(4)),
    HEAD,
    noHead
  );

  assert.equal(read.kind, "active");
});

test("a manifest planned after a recorded cleanup stays active until a cleanup consumes its head", async () => {
  const session = newSession();
  const earlier = record(5, { phase: "test-cleanup", from: sha("c") });

  openState(session);

  const twice = [
    await readLaneState(session, foldOf(opened(4), earlier), HEAD, noHead),
    await readLaneState(session, foldOf(opened(4), earlier), HEAD, noHead),
  ];

  assert.deepEqual(
    twice.map(({ kind }) => kind),
    ["active", "active"]
  );

  const consumed = record(6, { phase: "test-cleanup", from: HEAD });

  assert.deepEqual(
    await readLaneState(
      session,
      foldOf(opened(4), earlier, consumed),
      HEAD,
      noHead
    ),
    { kind: "stale" }
  );
  assert.equal(fs.existsSync(path.join(session, ".state/cleanup")), false);
});

interface RawLane {
  id: string;
  kind: string;
  paths: string[];
  attempts: { n: number; report: string }[];
}

interface RawManifest {
  openingSeq: number;
  base: string;
  head: string;
  next: number;
  lanes: RawLane[];
}

const manifestOf = (change: (value: RawManifest) => void) => {
  const value: RawManifest = {
    openingSeq: 4,
    base: BASE,
    head: HEAD,
    next: 1,
    lanes: [
      { id: "L1", kind: "diff", paths: ["tests/a.test.ts"], attempts: [] },
      { id: "L2", kind: "diff", paths: ["tests/b.test.ts"], attempts: [] },
      { id: "sweep", kind: "sweep", paths: [], attempts: [] },
    ],
  };

  change(value);

  return JSON.stringify(value);
};

const laneAt = (value: RawManifest, index: number) =>
  present(value.lanes[index], "fixture lane");

const FAULT_CASES: [string, string][] = [
  ["unparsable JSON", "{"],
  ["an array", "[]"],
  [
    "another base",
    manifestOf((value) => {
      value.base = sha("e");
    }),
  ],
  [
    "a non-hash head",
    manifestOf((value) => {
      value.head = "HEAD";
    }),
  ],
  [
    "a missing sweep",
    manifestOf((value) => {
      value.lanes = value.lanes.slice(0, 2);
    }),
  ],
  [
    "a misnumbered lane",
    manifestOf((value) => {
      laneAt(value, 1).id = "L3";
    }),
  ],
  [
    "a sweep that is not last",
    manifestOf((value) => {
      value.lanes = value.lanes.toReversed();
    }),
  ],
  [
    "too many lanes",
    manifestOf((value) => {
      value.lanes = [...value.lanes, ...value.lanes, ...value.lanes];
    }),
  ],
  [
    "a report path that escapes the folder",
    manifestOf((value) => {
      laneAt(value, 0).attempts = [{ n: 1, report: "../outside.md" }];
    }),
  ],
  [
    "a report path of another lane",
    manifestOf((value) => {
      laneAt(value, 0).attempts = [
        { n: 1, report: ".state/cleanup/L2-1.report.md" },
      ];
    }),
  ],
  [
    "a negative opening",
    manifestOf((value) => {
      value.openingSeq = -1;
    }),
  ],
];

for (const [name, text] of FAULT_CASES) {
  test(`state with ${name} is a fault and stays for the caller`, async () => {
    const session = newSession();

    fs.mkdirSync(path.join(session, ".state/cleanup"), { recursive: true });
    fs.writeFileSync(path.join(session, ".state/cleanup/manifest.json"), text);

    const read = await readLaneState(
      session,
      foldOf(opened(4)),
      HEAD,
      movedHead(null, false)
    );

    assert.deepEqual(read, { kind: "fault" });
    assert.ok(fs.existsSync(path.join(session, ".state/cleanup")));
  });
}

// SECTION: Commit payload

/** Finishes both diff lanes and the sweep, returning the state and the reports as `launchNextLane` lists them. */
const finishedState = async (counts: {
  diff: [number, number][];
  sweep: { removed: string[]; deleted: number; merged: number };
}) => {
  const session = newSession();

  finishNext(session, openState(session), {
    removed: ["SC1"],
    deleted: counts.diff[0]?.[0],
    merged: counts.diff[0]?.[1],
  });
  finishNext(session, await stored(session), {
    removed: ["SC3"],
    deleted: counts.diff[1]?.[0],
    merged: counts.diff[1]?.[1],
  });
  finishNext(session, await stored(session), counts.sweep);

  const { reports } = launchNextLane(session, await stored(session), PLAN_IDS);
  const manifest = await stored(session);

  const state: LaneStateRead = { kind: "active", manifest };

  return { session, manifest, state, reports };
};

const refusal = (run: () => unknown) => {
  try {
    run();
  } catch (error) {
    assert.ok(error instanceof ToolError);
    assert.equal(error.reason, "invalid-input");

    return error.message;
  }

  return assert.fail("expected a refusal");
};

test("lane reports fold to summed counts and the sweep's removed IDs, in any order", async () => {
  const { session, state, reports } = await finishedState({
    diff: [
      [1, 2],
      [3, 4],
    ],
    sweep: { removed: ["SC3", "SC2"], deleted: 5, merged: 6 },
  });

  const expected = { removed: ["SC2", "SC3"], deleted: 9, merged: 12 };

  for (const order of [
    reports,
    reports.toReversed(),
    [reports[1], reports[2], reports[0]],
  ]) {
    const { counts, warnings } = resolveCleanup(
      session,
      state,
      order,
      HEAD,
      PLAN_IDS
    );

    assert.deepEqual(counts, expected);
    assert.deepEqual(warnings, []);
    assert.equal(
      cleanupReason(counts),
      "test cleanup: deleted 9, merged 12, removed SC2, SC3"
    );
  }
});

test("a committed state accepts the same reports for its recorded from", async () => {
  const { session, reports, manifest } = await finishedState({
    diff: [
      [1, 2],
      [3, 4],
    ],
    sweep: { removed: ["SC3", "SC2"], deleted: 5, merged: 6 },
  });

  const committed: LaneStateRead = {
    kind: "committed",
    manifest,
  };

  assert.deepEqual(
    resolveCleanup(session, committed, reports, HEAD, PLAN_IDS).counts,
    { removed: ["SC2", "SC3"], deleted: 9, merged: 12 }
  );
});

test("lane mode refuses a single object, a wrong report set and another from", async () => {
  const { session, state, reports } = await finishedState({
    diff: [
      [0, 0],
      [0, 0],
    ],
    sweep: { removed: [], deleted: 0, merged: 0 },
  });

  const single = { removed: [], deleted: 0, merged: 0 };

  const wrongSet =
    /takes the array of every lane's current report path; rerun `brief test-cleanup`/u;

  assert.match(
    refusal(() => resolveCleanup(session, state, single, HEAD, PLAN_IDS)),
    wrongSet
  );
  assert.match(
    refusal(() =>
      resolveCleanup(session, state, reports.slice(1), HEAD, PLAN_IDS)
    ),
    wrongSet
  );
  assert.match(
    refusal(() =>
      resolveCleanup(
        session,
        state,
        [".state/cleanup/L1-9.report.md", ...reports.slice(1)],
        HEAD,
        PLAN_IDS
      )
    ),
    wrongSet
  );
  assert.match(
    refusal(() =>
      resolveCleanup(
        session,
        state,
        [...reports, ".state/cleanup/L1-9.report.md"],
        HEAD,
        PLAN_IDS
      )
    ),
    wrongSet
  );
  assert.match(
    refusal(() =>
      resolveCleanup(session, state, [...reports, reports[0]], HEAD, PLAN_IDS)
    ),
    wrongSet
  );
  assert.match(
    refusal(() => resolveCleanup(session, state, reports, sha("c"), PLAN_IDS)),
    /does not match this checkout; rerun `brief test-cleanup`/u
  );
});

test("lane mode refuses a set whose lane has no valid current report", async () => {
  const { session, state, reports } = await finishedState({
    diff: [
      [0, 0],
      [0, 0],
    ],
    sweep: { removed: [], deleted: 0, merged: 0 },
  });

  writeReport(
    session,
    reports[1] ?? "",
    reportText({ removed: ["SC9"], deleted: 0, merged: 0 })
  );

  assert.match(
    refusal(() => resolveCleanup(session, state, reports, HEAD, PLAN_IDS)),
    /L2 is unfinished: .*unknown criterion SC9; rerun `brief test-cleanup`/u
  );

  fs.rmSync(path.join(session, reports[1] ?? ""));

  assert.match(
    refusal(() => resolveCleanup(session, state, reports, HEAD, PLAN_IDS)),
    /L2 is unfinished: .*unreadable; rerun `brief test-cleanup`/u
  );
});

test("lane mode refuses a sweep older than a later diff-lane attempt", async () => {
  const session = newSession();

  finishNext(session, openState(session));
  finishNext(session, await stored(session));

  const sweep = finishNext(session, await stored(session));

  // The relaunch of L1 makes the sweep attempt older than a later diff-lane attempt.
  fs.rmSync(path.join(session, ".state/cleanup/L1-1.report.md"));
  launchNextLane(session, await stored(session), PLAN_IDS);

  const state: LaneStateRead = {
    kind: "active",
    manifest: await stored(session),
  };

  const reports = [
    ".state/cleanup/L1-4.report.md",
    ".state/cleanup/L2-2.report.md",
    `.state/cleanup/sweep-${sweep.attempt}.report.md`,
  ];

  writeReport(session, reports[0] ?? "", reportText());

  assert.match(
    refusal(() => resolveCleanup(session, state, reports, HEAD, PLAN_IDS)),
    /sweep is unfinished.*; rerun `brief test-cleanup`/u
  );
});

/** Launches the next lane without writing its report, so the lane stays unfinished. */
const launchUnreported = async (session: string) => {
  const launch = launchNextLane(session, await stored(session), PLAN_IDS);

  assert.ok(launch.lane);

  return launch.lane;
};

const activeState = async (session: string): Promise<LaneStateRead> => ({
  kind: "active",
  manifest: await stored(session),
});

test("a capped diff lane adds no counts and resolves with its warning", async () => {
  const session = newSession();

  openState(session);
  await launchUnreported(session);
  await launchUnreported(session);
  finishNext(session, await stored(session), {
    removed: ["SC3"],
    deleted: 4,
    merged: 5,
  });
  finishNext(session, await stored(session), {
    removed: ["SC2"],
    deleted: 6,
    merged: 7,
  });

  const { reports } = launchNextLane(session, await stored(session), PLAN_IDS);

  assert.deepEqual(reports, [
    ".state/cleanup/L1-2.report.md",
    ".state/cleanup/L2-3.report.md",
    ".state/cleanup/sweep-4.report.md",
  ]);
  assert.deepEqual(
    resolveCleanup(
      session,
      await activeState(session),
      reports,
      HEAD,
      PLAN_IDS
    ),
    {
      counts: { removed: ["SC2"], deleted: 10, merged: 12 },
      warnings: [
        "L1: capped after 2 attempts: report .state/cleanup/L1-2.report.md is unreadable",
      ],
    }
  );
});

test("a capped sweep adds no counts and yields the finished diff lanes' removed union", async () => {
  const session = newSession();

  finishNext(session, openState(session), {
    removed: ["SC3", "SC1"],
    deleted: 1,
    merged: 2,
  });
  finishNext(session, await stored(session), {
    removed: ["SC1", "SC2"],
    deleted: 3,
    merged: 4,
  });
  await launchUnreported(session);
  await launchUnreported(session);

  const done = launchNextLane(session, await stored(session), PLAN_IDS);

  assert.equal(done.lane, null);
  assert.deepEqual(done.reports, [
    ".state/cleanup/L1-1.report.md",
    ".state/cleanup/L2-2.report.md",
    ".state/cleanup/sweep-4.report.md",
  ]);
  assert.deepEqual(
    resolveCleanup(
      session,
      await activeState(session),
      done.reports,
      HEAD,
      PLAN_IDS
    ),
    {
      counts: { removed: ["SC1", "SC2", "SC3"], deleted: 4, merged: 6 },
      warnings: [
        "sweep: capped after 2 attempts: report .state/cleanup/sweep-4.report.md is unreadable",
      ],
    }
  );
});

test("a fault state refuses both payload kinds", () => {
  const fault: LaneStateRead = { kind: "fault" };
  const object = { removed: [], deleted: 0, merged: 0 };

  for (const payload of [object, [".state/cleanup/L1-1.report.md"]]) {
    assert.match(
      refusal(() =>
        resolveCleanup(newSession(), fault, payload, HEAD, PLAN_IDS)
      ),
      /does not match this checkout; rerun `brief test-cleanup`/u
    );
  }
});

test("outside lane mode only the single object is accepted", () => {
  const session = newSession();
  const object = { removed: ["SC2", "SC1"], deleted: 1, merged: 2 };

  assert.deepEqual(
    resolveCleanup(session, { kind: "none" }, object, HEAD, PLAN_IDS),
    { counts: { removed: ["SC1", "SC2"], deleted: 1, merged: 2 }, warnings: [] }
  );
  assert.match(
    refusal(() =>
      resolveCleanup(
        session,
        { kind: "none" },
        [".state/cleanup/L1-1.report.md"],
        HEAD,
        PLAN_IDS
      )
    ),
    /test-cleanup JSON object/u
  );
});

test("the single cleanup object needs exactly its three well-formed fields", () => {
  const valid = { removed: ["SC1"], deleted: 0, merged: 0 };

  assert.deepEqual(cleanupObject(valid), valid);

  for (const bad of [
    null,
    [],
    { ...valid, extra: 1 },
    { removed: ["SC1"], deleted: 0 },
    { ...valid, removed: "SC1" },
    { ...valid, removed: ["SC1", "SC1"] },
    { ...valid, removed: [""] },
    { ...valid, deleted: -1 },
    { ...valid, merged: 1.5 },
    { ...valid, deleted: 2 ** 53 },
    { ...valid, merged: "1" },
  ]) {
    assert.equal(cleanupObject(bad), undefined);
  }
});

const resolveSingle = (removed: string[]) =>
  resolveCleanup(
    newSession(),
    { kind: "none" },
    { removed, deleted: 2, merged: 1 },
    HEAD,
    PLAN_IDS
  ).counts;

test("a single cleanup object resolves to the same counts whatever order it lists the removed criteria", () => {
  const sorted = { removed: ["SC1", "SC2"], deleted: 2, merged: 1 };

  assert.deepEqual(resolveSingle(["SC1", "SC2"]), sorted);
  assert.deepEqual(resolveSingle(["SC2", "SC1"]), sorted);
  assert.equal(
    cleanupReason(resolveSingle(["SC2", "SC1"])),
    cleanupReason(resolveSingle(["SC1", "SC2"]))
  );
});

test("the synthesized cleanup reason names the counts and the removed criteria, or none", () => {
  assert.equal(
    cleanupReason({ removed: ["SC1", "SC2"], deleted: 4, merged: 1 }),
    "test cleanup: deleted 4, merged 1, removed SC1, SC2"
  );
  assert.equal(
    cleanupReason({ removed: [], deleted: 0, merged: 0 }),
    "test cleanup: deleted 0, merged 0, removed none"
  );
});
