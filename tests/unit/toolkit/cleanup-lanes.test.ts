import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";

import type { JsonObject } from "../../../skills/dispatch/scripts/lib/json.ts";
import {
  cleanupObject,
  currentReports,
  launchWave,
  nonCleanupPaths,
  openLaneState,
  planLanes,
  readLaneState,
  readLanes,
  resolveCleanup,
  writeLaneManifest,
} from "../../../skills/dispatch/scripts/toolkit/cleanup-lanes.ts";
import type {
  CleanupLane,
  LaneLaunch,
  LaneStateRead,
} from "../../../skills/dispatch/scripts/toolkit/cleanup-lanes.ts";
import {
  cleanupScope,
  isCleanupOwned,
} from "../../../skills/dispatch/scripts/toolkit/evidence.ts";
import type { NativeFailure } from "../../../skills/dispatch/scripts/toolkit/handler.ts";
import { cleanupReason } from "../../../skills/dispatch/scripts/toolkit/integrate.ts";
import { present } from "../../../skills/dispatch/scripts/toolkit/narrow.ts";
import { ToolError } from "../../../skills/dispatch/scripts/toolkit/output.ts";
import type {
  Fold,
  LedgerRecord,
} from "../../../skills/dispatch/scripts/toolkit/records.ts";
import { memoryFs } from "../../helpers/memory-fs.ts";
import { ledgerRow } from "./helpers/ledger-row.ts";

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

const record = (seq: number, data: JsonObject) =>
  ledgerRow({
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

test("one test path stays single even when its lines pass the threshold", async () => {
  const { lanes } = await plan(
    ["tests/a.test.ts"],
    [["5000", "5000", "tests/a.test.ts"]]
  );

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

const scopeOf = (...testPaths: string[]) =>
  cleanupScope({ criteria: [], tasks: [], testPaths });

test("a path is cleanup-owned when it looks like a test or sits under a declared Test paths entry", () => {
  const scope = scopeOf("checks/suite", "./docs/spec.md");

  assert.deepEqual(
    [
      "tests/unit/a.test.ts",
      "checks/suite/case.ts",
      "docs/spec.md",
      "src/app.ts",
      "checks/other.ts",
    ].map((file) => isCleanupOwned(file, scope)),
    [true, true, true, false, false]
  );
});

test("the dirty guard names tracked and untracked paths that are not cleanup-owned", () => {
  assert.deepEqual(
    nonCleanupPaths(
      ["tests/a.test.ts", "src/app.ts", "scripts/new.ts", "checks/suite/x.ts"],
      scopeOf("checks/suite")
    ),
    ["src/app.ts", "scripts/new.ts"]
  );
});

// SECTION: Lane reports and waves

const SAMPLE_COUNTS = { deleted: 1, merged: 2 };
const NOW = "2026-01-01T00:00:00.000Z";

const reportText = (counts: unknown = SAMPLE_COUNTS, status = "Status: DONE") =>
  `${status}\n\nNotes.\n\n\`\`\`json\n${JSON.stringify(counts)}\n\`\`\`\n`;

const writeReport = (session: string, relative: string, text: string) => {
  const file = path.join(session, relative);

  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
};

const diffLanes = (): CleanupLane[] =>
  ["L1", "L2", "L3"].map((id) => ({
    id,
    kind: "diff",
    paths: [`tests/${id}.test.ts`],
    attempts: [],
  }));

const openState = (session: string) =>
  openLaneState(
    session,
    { openingSeq: 4, base: BASE, head: HEAD },
    diffLanes()
  );

const noHead = async (): Promise<never> => {
  await Promise.resolve();

  throw new Error("HEAD did not move");
};

const stored = async (session: string) => {
  const read = await readLaneState(session, foldOf(opened(4)), HEAD, noHead);

  assert.ok("manifest" in read);

  return read.manifest;
};

const failure = (attempt: string, reason = "stopped"): NativeFailure => ({
  attempt,
  reason,
  reasonHash: "hash",
});

const keys = (entries: readonly { id: string; attempt: number }[]) =>
  entries.map(({ id, attempt }) => `${id}@${attempt}`);

/** One brief call over the stored state: the report rule, `--lane-failed`, the wave and the manifest write. */
const call = async (
  session: string,
  width = 5,
  failures: NativeFailure[] = []
) => {
  const read = readLanes(session, await stored(session), failures);
  const wave = launchWave(session, read.manifest, width, NOW);

  writeLaneManifest(session, wave.manifest);

  return { ...wave, open: read.open, warnings: read.warnings };
};

const at = (lanes: readonly LaneLaunch[], index: number) =>
  present(lanes[index], "lane");

const refusal = (run: () => unknown, reason = "invalid-input") => {
  try {
    run();
  } catch (error) {
    assert.ok(error instanceof ToolError);
    assert.equal(error.reason, reason);

    return error.message;
  }

  return assert.fail("expected a refusal");
};

/** Writes the report of a launched lane. */
const answer = (
  session: string,
  lane: LaneLaunch,
  text = reportText(SAMPLE_COUNTS)
) => {
  fs.writeFileSync(lane.reportPath, text);

  return lane;
};

const attemptsOf = async (session: string, id: string) => {
  const manifest = await stored(session);

  return present(
    manifest.lanes.find((lane) => lane.id === id),
    "lane"
  ).attempts;
};

const statesOf = async (session: string, id: string) => {
  const attempts = await attemptsOf(session, id);

  return attempts.map(({ state }) => state);
};

const relativeReport = (session: string, absolute: string) =>
  path.relative(session, absolute).replaceAll("\\", "/");

test("a wave holds the unfinished diff lanes up to the write limit, waits while an attempt is open and ends with the sweep alone", async () => {
  const session = newSession();

  openState(session);

  const first = await call(session, 2);

  assert.deepEqual(keys(first.lanes), ["L1@1", "L2@2"]);
  assert.deepEqual(
    first.lanes.map(({ kind, paths }) => [kind, paths]),
    [
      ["diff", ["tests/L1.test.ts"]],
      ["diff", ["tests/L2.test.ts"]],
    ]
  );

  assert.ok(path.isAbsolute(at(first.lanes, 0).reportPath));
  assert.equal(
    relativeReport(session, at(first.lanes, 0).reportPath),
    ".state/cleanup/L1-1.report.md"
  );

  answer(session, at(first.lanes, 0));

  const waiting = await call(session, 2);

  assert.deepEqual([waiting.lanes, keys(waiting.open)], [[], ["L2@2"]]);

  answer(session, at(first.lanes, 1));

  const second = await call(session, 2);

  assert.deepEqual(keys(second.lanes), ["L3@3"]);
  answer(session, at(second.lanes, 0));

  const sweep = await call(session, 2);

  assert.deepEqual(keys(sweep.lanes), ["sweep@4"]);
  assert.equal(at(sweep.lanes, 0).kind, "sweep");
  answer(session, at(sweep.lanes, 0));

  const done = await call(session, 2);

  assert.deepEqual([done.lanes, done.open, done.warnings], [[], [], []]);
  assert.deepEqual(currentReports(await stored(session)), [
    ".state/cleanup/L1-1.report.md",
    ".state/cleanup/L2-2.report.md",
    ".state/cleanup/L3-3.report.md",
    ".state/cleanup/sweep-4.report.md",
  ]);
});

test("a limit above the lane count launches every diff lane in one wave and the sweep still waits for the last report", async () => {
  const session = newSession();

  openState(session);

  const wave = await call(session, 5);

  assert.deepEqual(keys(wave.lanes), ["L1@1", "L2@2", "L3@3"]);

  for (const lane of wave.lanes.slice(0, 2)) {
    answer(session, lane);
  }

  const next = await call(session, 5);

  assert.deepEqual([next.lanes, keys(next.open)], [[], ["L3@3"]]);
});

test("an open attempt launches nothing on any call or age, and a repeated call changes nothing", async () => {
  const session = newSession();

  openState(session);
  await call(session);

  const file = path.join(session, ".state/cleanup/manifest.json");
  const before = fs.readFileSync(file, "utf-8");

  assert.deepEqual(
    launchWave(session, await stored(session), 5, "2099-01-01T00:00:00.000Z")
      .lanes,
    []
  );

  const again = await call(session);

  assert.deepEqual(
    [again.lanes, keys(again.open)],
    [[], ["L1@1", "L2@2", "L3@3"]]
  );
  assert.equal(fs.readFileSync(file, "utf-8"), before);
});

test("a valid report settles its attempt for good, even after the report goes missing", async () => {
  const session = newSession();

  openState(session);

  const { lanes } = await call(session);

  for (const lane of lanes) {
    answer(session, lane);
  }

  const swept = await call(session);

  assert.deepEqual(keys(swept.lanes), ["sweep@4"]);

  for (const lane of lanes) {
    fs.rmSync(lane.reportPath);
  }

  const again = await call(session);

  assert.deepEqual([again.lanes, keys(again.open)], [[], ["sweep@4"]]);
  assert.deepEqual(await statesOf(session, "L1"), ["settled"]);
});

for (const status of ["BLOCKED", "NEEDS_CONTEXT"]) {
  test(`a Status: ${status} report fails its attempt, and the lane launches again with the next attempt number`, async () => {
    const session = newSession();

    openState(session);

    const { lanes } = await call(session);

    answer(session, at(lanes, 0), reportText(undefined, `Status: ${status}`));
    answer(session, at(lanes, 1));
    answer(session, at(lanes, 2));

    const next = await call(session);

    assert.deepEqual(keys(next.lanes), ["L1@4"]);

    const [failed] = await attemptsOf(session, "L1");

    assert.equal(failed?.state, "failed");
    assert.match(
      failed?.state === "failed" ? failed.reason : "",
      new RegExp(`has Status: ${status}$`, "u")
    );
  });
}

test("--lane-failed closes the open attempt it names with its reason, and the lane launches once none is open", async () => {
  const session = newSession();

  openState(session);

  const { lanes } = await call(session);

  const closed = await call(session, 5, [failure("L2@2", "worker stopped")]);

  assert.deepEqual([closed.lanes, keys(closed.open)], [[], ["L1@1", "L3@3"]]);
  assert.deepEqual(await statesOf(session, "L2"), ["failed"]);

  answer(session, at(lanes, 0));
  answer(session, at(lanes, 2));

  const retried = await call(session);

  assert.deepEqual(keys(retried.lanes), ["L2@4"]);
});

test("--lane-failed refuses a key that names no open attempt and leaves the live attempt launched", async () => {
  const session = newSession();

  openState(session);

  const { lanes } = await call(session);

  answer(session, at(lanes, 0));
  await call(session, 5, [failure("L2@2")]);

  // L1@1 is settled, L2@2 failed, L3@3 is the only open attempt.
  const manifest = await stored(session);

  for (const key of ["L1@1", "L2@2", "L9@1", "L3@9"]) {
    assert.match(
      refusal(() => readLanes(session, manifest, [failure(key)])),
      new RegExp(`names no open attempt: ${key}; open attempts: L3@3$`, "u")
    );
  }

  assert.deepEqual(await statesOf(session, "L3"), ["launched"]);

  const accepted = readLanes(session, manifest, [failure("L3@3")]);

  assert.deepEqual(keys(accepted.open), []);
});

test("a lane whose second attempt also fails is capped: it adds no counts, warns and lets the sweep start", async () => {
  const session = newSession();

  openState(session);

  const { lanes } = await call(session);

  answer(session, at(lanes, 1));
  answer(session, at(lanes, 2));

  const second = await call(session, 5, [failure("L1@1", "first stop")]);

  assert.deepEqual(keys(second.lanes), ["L1@4"]);

  const capped = await call(session, 5, [failure("L1@4", "second stop")]);

  assert.deepEqual(keys(capped.lanes), ["sweep@5"]);
  assert.deepEqual(capped.warnings, [
    "L1: capped after 2 attempts: second stop",
  ]);
});

const DIAGNOSTICS: [string, string, string][] = [
  [
    "no first status line",
    "Notes.\n",
    'lacks a first line "Status: DONE", "Status: BLOCKED" or "Status: NEEDS_CONTEXT"',
  ],
  ["no JSON block", "Status: DONE\nNotes.\n", "has no cleanup JSON block"],
  [
    "an unclosed block",
    'Status: DONE\n```json\n{"deleted":0,"merged":0}\n',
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
    reportText({ deleted: 1 }),
    "cleanup JSON is unparsable",
  ],
  [
    "an unsafe count",
    reportText({ deleted: 2 ** 53, merged: 0 }),
    "cleanup JSON is unparsable",
  ],
  [
    "an extra key",
    reportText({ deleted: 0, merged: 0, extra: 1 }),
    "cleanup JSON is unparsable",
  ],
];

for (const [name, text, problem] of DIAGNOSTICS) {
  test(`${name} keeps its attempt open with a diagnostic, in open and in warnings`, async () => {
    const session = newSession();

    openState(session);

    const { lanes } = await call(session);

    answer(session, at(lanes, 0), text);

    const again = await call(session);
    const diagnostic = `report .state/cleanup/L1-1.report.md ${problem}`;

    assert.deepEqual(again.lanes, []);
    assert.equal(again.open[0]?.diagnostic, diagnostic);
    assert.deepEqual(again.warnings, [`L1: ${diagnostic}`]);
    assert.equal(again.open.length, 3);
  });
}

const VALID_REPORTS: [string, string][] = [
  [
    "CRLF line ends and leading blank lines",
    '\r\n\r\nStatus: DONE\r\n\r\n```json\r\n{"deleted":1,"merged":2}\r\n```\r\n',
  ],
  [
    "a padded opening fence",
    'Status: DONE\n\n  ```json  \n{"deleted":1,"merged":2}\n```\n',
  ],
  [
    "a padded closing fence",
    'Status: DONE\n\n```json\n{"deleted":1,"merged":2}\n \t```  \n',
  ],
  [
    "trailing blank lines and spaces",
    'Status: DONE\n```json\n{"deleted":1,"merged":2}\n```\n \n\t\n',
  ],
  [
    "a padded status line",
    'Status: DONE  \n```json\n{"deleted":1,"merged":2}\n```',
  ],
];

for (const [name, text] of VALID_REPORTS) {
  test(`a report with ${name} settles its attempt`, async () => {
    const session = newSession();

    openState(session);

    const { lanes } = await call(session);

    answer(session, at(lanes, 0), text);

    const again = await call(session);

    assert.deepEqual(keys(again.open), ["L2@2", "L3@3"]);
    const [settled] = await attemptsOf(session, "L1");

    assert.deepEqual(settled, {
      n: 1,
      report: ".state/cleanup/L1-1.report.md",
      launchedAt: NOW,
      state: "settled",
      cleanup: SAMPLE_COUNTS,
    });
  });
}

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

  assert.deepEqual([plain.kind, grandchild.kind], ["moved", "moved"]);
  assert.ok(fs.existsSync(path.join(session, ".state/cleanup/manifest.json")));
});

const staleCases: [string, LedgerRecord[]][] = [
  [
    "a cleanup record that consumed the manifest head",
    [opened(4), record(5, { phase: "test-cleanup", from: HEAD })],
  ],
  ["a closed opening", [opened(4), record(6, { phase: "closed" })]],
  ["a delivered opening", [opened(4), record(6, { phase: "delivered" })]],
  ["another opening", [opened(4), opened(9)]],
  ["no opening", []],
];

for (const [name, records] of staleCases) {
  test(`${name} makes the state stale and leaves it on disk for the planning caller`, async () => {
    const session = newSession();

    openState(session);

    const read = await readLaneState(session, foldOf(...records), HEAD, noHead);

    assert.deepEqual(read, { kind: "stale" });
    assert.ok(fs.existsSync(path.join(session, ".state/cleanup")));
  });
}

test("an unreadable manifest stays a fault after an earlier cleanup record of the opening and a missing manifest file stays stale", async () => {
  const session = newSession();

  const records = foldOf(
    opened(4),
    record(5, { phase: "test-cleanup", from: sha("c") })
  );

  openState(session);

  fs.writeFileSync(path.join(session, ".state/cleanup/manifest.json"), "{");

  assert.deepEqual(await readLaneState(session, records, HEAD, noHead), {
    kind: "fault",
  });

  fs.rmSync(path.join(session, ".state/cleanup/manifest.json"));

  assert.deepEqual(await readLaneState(session, records, HEAD, noHead), {
    kind: "stale",
  });
});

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
  assert.ok(fs.existsSync(path.join(session, ".state/cleanup")));
});

interface RawLane {
  id: string;
  kind: string;
  paths: string[];
  attempts: {
    n: number;
    report: string;
    state?: string;
    launchedAt?: string;
    reason?: string;
    cleanup?: { deleted: number; merged: number };
  }[];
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

const ATTEMPT = {
  n: 1,
  report: ".state/cleanup/L1-1.report.md",
  launchedAt: NOW,
};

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
      laneAt(value, 0).attempts = [
        { ...ATTEMPT, state: "launched", report: "../outside.md" },
      ];
    }),
  ],
  [
    "a report path of another lane",
    manifestOf((value) => {
      laneAt(value, 0).attempts = [
        {
          ...ATTEMPT,
          state: "launched",
          report: ".state/cleanup/L2-1.report.md",
        },
      ];
    }),
  ],
  [
    "an attempt of an earlier version without a state",
    manifestOf((value) => {
      laneAt(value, 0).attempts = [
        { n: 1, report: ".state/cleanup/L1-1.report.md" },
      ];
    }),
  ],
  [
    "an attempt without a launch time",
    manifestOf((value) => {
      laneAt(value, 0).attempts = [
        { n: 1, report: ".state/cleanup/L1-1.report.md", state: "launched" },
      ];
    }),
  ],
  [
    "a settled attempt without counts",
    manifestOf((value) => {
      laneAt(value, 0).attempts = [
        { ...ATTEMPT, state: "settled", cleanup: { deleted: -1, merged: 0 } },
      ];
    }),
  ],
  [
    "a failed attempt without a reason",
    manifestOf((value) => {
      laneAt(value, 0).attempts = [{ ...ATTEMPT, state: "failed" }];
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

test("a moved HEAD that no cleanup commit explains keeps the manifest for the caller", async () => {
  const session = newSession();
  const manifest = openState(session);

  const read = await readLaneState(
    session,
    foldOf(opened(4)),
    sha("c"),
    movedHead(sha("d"), false)
  );

  assert.deepEqual(read, { kind: "moved", manifest });
  assert.ok(fs.existsSync(path.join(session, ".state/cleanup/manifest.json")));
});

test("a folder without a manifest is stale and left for the planning caller", async () => {
  const session = newSession();

  fs.mkdirSync(path.join(session, ".state/cleanup"), { recursive: true });
  fs.writeFileSync(path.join(session, ".state/cleanup/L1-1.report.md"), "x");

  assert.deepEqual(
    await readLaneState(session, foldOf(opened(4)), HEAD, noHead),
    { kind: "stale" }
  );
  assert.ok(fs.existsSync(path.join(session, ".state/cleanup")));
});

// SECTION: Commit payload

/** Launches every lane and answers each with its counts, leaving the attempts `launched` in the stored manifest, as a commit straight after the last report meets them. */
interface FinishedCounts {
  diff: [number, number][];
  sweep: { deleted: number; merged: number };
}

const finishedState = async (counts: FinishedCounts) => {
  const session = newSession();

  openState(session);

  const { lanes } = await call(session);

  for (const [index, lane] of lanes.entries()) {
    answer(
      session,
      lane,
      reportText({
        deleted: counts.diff[index]?.[0],
        merged: counts.diff[index]?.[1],
      })
    );
  }

  const sweep = await call(session);

  answer(session, at(sweep.lanes, 0), reportText(counts.sweep));

  const manifest = await stored(session);
  const state: LaneStateRead = { kind: "active", manifest };

  return { session, manifest, state, reports: currentReports(manifest) };
};

const COUNTS: FinishedCounts = {
  diff: [
    [1, 2],
    [3, 4],
    [5, 6],
  ],
  sweep: { deleted: 7, merged: 8 },
};

test("lane reports fold to summed counts, in any order, before and after the brief call stored them", async () => {
  const { session, state, reports } = await finishedState(COUNTS);

  const expected = { deleted: 16, merged: 20 };

  for (const order of [
    reports,
    reports.toReversed(),
    [reports[1], reports[3], reports[0], reports[2]],
  ]) {
    const { counts, warnings } = resolveCleanup(session, state, order, HEAD);

    assert.deepEqual(counts, expected);
    assert.deepEqual(warnings, []);
    assert.equal(cleanupReason(counts), "test cleanup: deleted 16, merged 20");
  }

  await call(session);
  assert.deepEqual(
    resolveCleanup(
      session,
      { kind: "active", manifest: await stored(session) },
      reports,
      HEAD
    ).counts,
    expected
  );
});

test("a committed state accepts the same reports for its recorded from", async () => {
  const { session, reports, manifest } = await finishedState(COUNTS);

  const committed: LaneStateRead = { kind: "committed", manifest };

  assert.deepEqual(resolveCleanup(session, committed, reports, HEAD).counts, {
    deleted: 16,
    merged: 20,
  });
});

test("lane mode refuses a single object, a wrong report set, a moved or unreadable state and another from", async () => {
  const { session, manifest, state, reports } = await finishedState(COUNTS);

  const wrongSet =
    /takes the array of every lane's current report path; rerun `brief test-cleanup`/u;

  for (const payload of [
    { deleted: 0, merged: 0 },
    reports.slice(1),
    [".state/cleanup/L1-9.report.md", ...reports.slice(1)],
    [...reports, ".state/cleanup/L1-9.report.md"],
    [...reports, reports[0]],
  ]) {
    assert.match(
      refusal(() => resolveCleanup(session, state, payload, HEAD)),
      wrongSet
    );
  }

  const elsewhere = /does not match this checkout; rerun `brief test-cleanup`/u;

  assert.match(
    refusal(() => resolveCleanup(session, state, reports, sha("c"))),
    elsewhere
  );
  assert.match(
    refusal(() =>
      resolveCleanup(session, { kind: "moved", manifest }, reports, sha("c"))
    ),
    elsewhere
  );

  const unreadable = refusal(
    () => resolveCleanup(session, { kind: "fault" }, reports, HEAD),
    "invalid-record"
  );

  assert.ok(unreadable.includes(path.join(session, ".state/cleanup")));
  assert.match(unreadable, /delete that folder/u);
});

test("lane mode refuses while a lane is open or not yet launched, and accepts once every lane settled", async () => {
  const { session, state, reports } = await finishedState(COUNTS);
  const sweep = reports[3] ?? "";

  writeReport(session, sweep, reportText({ deleted: 0, merged: 0, extra: 1 }));

  assert.match(
    refusal(() => resolveCleanup(session, state, reports, HEAD)),
    /Lane sweep is unfinished: report .*cleanup JSON is unparsable; rerun `brief test-cleanup`/u
  );

  fs.rmSync(path.join(session, sweep));

  assert.match(
    refusal(() => resolveCleanup(session, state, reports, HEAD)),
    /^Lane sweep is unfinished; rerun `brief test-cleanup`$/u
  );

  writeReport(session, sweep, reportText({ deleted: 7, merged: 8 }));

  assert.deepEqual(resolveCleanup(session, state, reports, HEAD).counts, {
    deleted: 16,
    merged: 20,
  });

  const first = newSession();

  openState(first);

  const wave = await call(first);

  for (const lane of wave.lanes) {
    answer(first, lane);
  }

  const manifest = await stored(first);

  assert.match(
    refusal(() =>
      resolveCleanup(
        first,
        { kind: "active", manifest },
        wave.lanes.map(({ reportPath }) => relativeReport(first, reportPath)),
        HEAD
      )
    ),
    /takes the array of every lane's current report path/u
  );
});

test("a capped diff lane adds no counts and resolves with its warning", async () => {
  const session = newSession();

  openState(session);

  const { lanes } = await call(session);

  answer(session, at(lanes, 1), reportText({ deleted: 4, merged: 5 }));
  answer(session, at(lanes, 2), reportText({ deleted: 6, merged: 7 }));
  await call(session, 5, [failure("L1@1", "first stop")]);

  const sweep = await call(session, 5, [failure("L1@4", "second stop")]);

  answer(session, at(sweep.lanes, 0), reportText({ deleted: 1, merged: 1 }));

  const manifest = await stored(session);

  assert.deepEqual(
    resolveCleanup(
      session,
      { kind: "active", manifest },
      currentReports(manifest),
      HEAD
    ),
    {
      counts: { deleted: 11, merged: 13 },
      warnings: ["L1: capped after 2 attempts: second stop"],
    }
  );
});

test("a capped sweep adds no counts and the settled diff lanes' counts stay", async () => {
  const session = newSession();

  openState(session);

  const { lanes } = await call(session);

  for (const lane of lanes) {
    answer(session, lane, reportText({ deleted: 1, merged: 2 }));
  }

  await call(session);
  await call(session, 5, [failure("sweep@4", "first stop")]);
  await call(session, 5, [failure("sweep@5", "second stop")]);

  const manifest = await stored(session);

  assert.deepEqual(
    resolveCleanup(
      session,
      { kind: "active", manifest },
      currentReports(manifest),
      HEAD
    ),
    {
      counts: { deleted: 3, merged: 6 },
      warnings: ["sweep: capped after 2 attempts: second stop"],
    }
  );
});

test("outside lane mode only the single object is accepted", () => {
  const session = newSession();
  const object = { deleted: 1, merged: 2 };

  assert.deepEqual(resolveCleanup(session, { kind: "none" }, object, HEAD), {
    counts: object,
    warnings: [],
  });
  assert.match(
    refusal(() =>
      resolveCleanup(
        session,
        { kind: "none" },
        [".state/cleanup/L1-1.report.md"],
        HEAD
      )
    ),
    /\{"deleted": <count>, "merged": <count>\}/u
  );
});

test("the single cleanup object needs exactly its two well-formed counts", () => {
  const valid = { deleted: 0, merged: 0 };

  assert.deepEqual(cleanupObject(valid), valid);

  for (const bad of [
    null,
    [],
    { ...valid, extra: 1 },
    { deleted: 0 },
    { merged: 0 },
    { ...valid, deleted: -1 },
    { ...valid, merged: 1.5 },
    { ...valid, deleted: 2 ** 53 },
    { ...valid, merged: "1" },
  ]) {
    assert.equal(cleanupObject(bad), undefined);
  }
});
