import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { incrementDesignSource } from "../../../scripts/fixtures/brief-golden-inputs.ts";
import type { IncrementRow } from "../../../scripts/fixtures/brief-golden-inputs.ts";
import { writeDb } from "../../../skills/dispatch/scripts/lib/session-db.ts";
import {
  canonicalRepositoryRoot,
  initSession,
  readManifest,
} from "../../../skills/dispatch/scripts/lib/session.ts";
import { main } from "../../../skills/dispatch/scripts/toolkit/cli.ts";
import { parseSessionCommand } from "../../../skills/dispatch/scripts/toolkit/contracts.ts";
import { confirmGate } from "../../../skills/dispatch/scripts/toolkit/gates.ts";
import { appendRecords } from "../../../skills/dispatch/scripts/toolkit/ledger-append.ts";
import {
  currentHashes,
  foldLedger,
} from "../../../skills/dispatch/scripts/toolkit/ledger.ts";
import { ToolError } from "../../../skills/dispatch/scripts/toolkit/output.ts";
import {
  binding,
  bindPaths,
  latest,
  rowsOf,
} from "../../../skills/dispatch/scripts/toolkit/records.ts";
import {
  listCommand,
  listSessions,
  seedCommand,
  seedIncrement,
} from "../../../skills/dispatch/scripts/toolkit/session-commands.ts";
import {
  defined,
  listOf,
  narrow,
  optional,
  text,
  toolFailure,
  withFields,
} from "../../helpers/guards.ts";
import type { JsonObject } from "../../helpers/guards.ts";
import {
  sessionFixture,
  sessionManifest,
} from "../../helpers/session-world.ts";
import { usageFs } from "../../helpers/usage-fs.ts";
import { listCaptures } from "./helpers/session.ts";

const NOW = new Date("2026-12-08T10:00:00.000Z");
const LATER = new Date("2026-12-08T10:07:00.000Z");
const HOST = "claude";
const COMMIT = "c".repeat(40);

const SAFE_ROWS: readonly IncrementRow[] = [
  ["I01", "none", "all", "none"],
  ["I02", "I01", "all", "none"],
  ["I03", "none", "all", "none"],
];

const tree = (dir: string): string[] =>
  fs
    .readdirSync(dir, { withFileTypes: true })
    .flatMap((entry) =>
      entry.isDirectory()
        ? [
            entry.name,
            ...tree(path.join(dir, entry.name)).map(
              (name) => `${entry.name}/${name}`
            ),
          ]
        : [entry.name]
    )
    .toSorted();

const records = (session: string) =>
  foldLedger(session).records.map(({ kind, by, quote, data }) => ({
    kind,
    by,
    quote,
    data,
  }));

interface RepoOptions {
  approve?: boolean;
  level?: string;
  /** Keeps the design document in the design session folder, where the increment report looks for the launches. */
  designInSession?: boolean;
}

/** A temporary repository with a bound, confirmed and approved design session. */
const seedRepo = async (
  rows: readonly IncrementRow[] = SAFE_ROWS,
  { approve = true, level = "medium", designInSession }: RepoOptions = {}
) => {
  const f = sessionFixture({ memory: true });

  // Its own folder, so the fixture's session is not one of the repository's.
  const root = path.join(f.root, "repo");

  fs.mkdirSync(path.join(root, ".git"), { recursive: true });
  fs.writeFileSync(path.join(root, "mission.spec.md"), "mission");

  const design = initSession({
    repositoryRoot: root,
    sessionId: "design-1",
    sessionTitle: "Importer design",
    now: NOW,
  }).path;

  const designFile = path
    .relative(
      root,
      path.join(designInSession === true ? design : root, "work.design.md")
    )
    .split(path.sep)
    .join("/");

  fs.writeFileSync(path.join(root, designFile), incrementDesignSource(rows));

  const append = async (record: {
    kind: string;
    key: string;
    by: string;
    quote?: string;
    data: JsonObject;
  }) => await appendRecords(design, record, f.deps);

  await append({
    kind: "bind",
    key: "bind",
    by: "tool",
    data: { spec: "mission.spec.md", design: designFile },
  });
  await append({
    kind: "level",
    key: "level",
    by: "orchestrator",
    data: { level },
  });

  const hashes = currentHashes(root, binding(foldLedger(design)));

  await append({
    kind: "confirm",
    key: "confirm",
    by: "user",
    quote: "confirmed",
    data: { spec: defined(hashes.spec) },
  });

  if (approve) {
    await append({
      kind: "approval",
      key: "approval",
      by: "user",
      quote: "approved",
      data: { spec: defined(hashes.spec), design: defined(hashes.design) },
    });
  }

  const sessionRoot = path.join(root, ".scratch", "dispatch-skills");

  const seed = async (
    increment: string,
    now = NOW,
    designSession = design,
    phases: Parameters<typeof seedIncrement>[0]["phases"] = {}
  ) =>
    await seedIncrement({
      repositoryRoot: root,
      designSession,
      increment,
      host: HOST,
      now,
      deps: f.deps,
      phases,
    });

  const mark = async (
    id: string,
    phase: "seeded" | "launched" | "completed" | "blocked",
    sessionDir = `.scratch/dispatch-skills/missing-${id.toLowerCase()}`
  ) => {
    if (phase !== "seeded") {
      fs.mkdirSync(path.join(root, sessionDir), { recursive: true });
    }

    await appendRecords(
      design,
      {
        kind: "increment",
        by: phase === "seeded" ? "tool" : "orchestrator",
        ...(phase !== "seeded" && { key: `increment:${id}:${phase}:1` }),
        data: {
          phase,
          increment: id,
          sessionDir,
          ...(phase === "completed" && {
            commit: COMMIT,
            walkthrough: `docs/${id.toLowerCase()}.walkthrough.md`,
          }),
          ...(phase === "blocked" && { reason: "stuck" }),
        },
      },
      f.deps
    );
  };

  return {
    f,
    root,
    design,
    sessionRoot,
    seed,
    mark,
    records,
    append,
    cleanup: f.cleanup,
  };
};

type SeedRepo = Awaited<ReturnType<typeof seedRepo>>;

/** What a refused seed must leave untouched: the session folders and the design ledger rows. */
const snapshot = (r: SeedRepo) => ({
  folders: tree(r.sessionRoot),
  ledger: foldLedger(r.design),
});

const seededRecords = (r: SeedRepo) =>
  rowsOf(foldLedger(r.design), "increment", "seeded");

const refusal = (reason: string) => (error: unknown) =>
  toolFailure(error) && error.reason === reason;

test("seeding creates the increment session with verbatim bind, level and confirm and records it once", async () => {
  const r = await seedRepo();

  try {
    const seeded = await r.seed("I01");
    const folder = "20261208T1000Z-i01-work";
    assert.equal(seeded.reused, false);
    assert.equal(seeded.increment, "I01");
    assert.equal(path.basename(seeded.path), folder);

    assert.deepEqual(readManifest(seeded.path), {
      ...readManifest(seeded.path),
      folderName: folder,
      sessionId: "design-1-I01",
      repositoryRoot: canonicalRepositoryRoot(r.root),
      host: HOST,
      increment: "I01",
      objective: "Design increment I01 of work.design.md",
    });

    const [, level, confirm, ...rest] = r.records(seeded.path);
    const design = r.records(r.design);
    assert.deepEqual(rest, []);
    const sourcePaths = bindPaths(defined(binding(foldLedger(r.design))));

    assert.deepEqual(
      bindPaths(defined(binding(foldLedger(seeded.path)))),
      sourcePaths
    );

    // The child bind records the file hashes of the seed time.
    const bound = currentHashes(r.root, sourcePaths);
    assert.deepEqual(
      defined(latest(foldLedger(seeded.path), "bind")).data.hashes,
      {
        spec: bound.spec,
        design: bound.design,
      }
    );
    assert.deepEqual(level, design[1]);
    assert.deepEqual(confirm, design[2]);

    assert.deepEqual(
      seededRecords(r).map((record) => record.data),
      [
        {
          phase: "seeded",
          increment: "I01",
          sessionDir: `.scratch/dispatch-skills/${folder}`,
        },
      ]
    );

    const again = await r.seed("I01");
    assert.equal(again.reused, true);
    assert.equal(again.path, seeded.path);
    assert.equal(seededRecords(r).length, 1);
    assert.deepEqual(
      fs.readdirSync(r.sessionRoot).filter((name) => name.startsWith(".")),
      []
    );
  } finally {
    r.cleanup();
  }
});

test("reusing a seeded session after a recorded design edit refuses nothing", async () => {
  const r = await seedRepo();

  try {
    const seeded = await r.seed("I01");
    const designFile = path.join(r.root, "work.design.md");

    const designHash = () =>
      defined(currentHashes(r.root, binding(foldLedger(r.design))).design);

    const before = designHash();
    const source = fs.readFileSync(designFile, "utf-8");

    fs.writeFileSync(designFile, source.replace("Run everything.", "Run all."));

    const after = designHash();

    assert.notEqual(after, before);

    await r.append({
      kind: "edit",
      key: "edit-1",
      by: "orchestrator",
      data: {
        artifact: "design",
        before,
        after,
        class: "non-intent",
        affects: [],
        rationale: "Reword",
        diffRef: "design.diff",
      },
    });

    const again = await r.seed("I01");
    assert.equal(again.reused, true);
    assert.equal(again.path, seeded.path);
  } finally {
    r.cleanup();
  }
});

/** Rewrites the spec file and, unless `record` is false, records the edit that leads to it; returns the edit's key. */
const editSpec = async (
  r: SeedRepo,
  content: string,
  { cls = "non-intent", record = true } = {}
) => {
  const specHash = () =>
    defined(currentHashes(r.root, binding(foldLedger(r.design))).spec);

  const before = specHash();
  fs.writeFileSync(path.join(r.root, "mission.spec.md"), content);
  const key = `spec-edit-${content}`;

  if (record) {
    await r.append({
      kind: "edit",
      key,
      by: "orchestrator",
      data: {
        artifact: "spec",
        before,
        after: specHash(),
        class: cls,
        affects: [],
        rationale: "Reword",
        diffRef: "spec.diff",
      },
    });
  }

  return key;
};

const editKeys = (session: string) =>
  foldLedger(session)
    .records.filter((row) => row.kind === "edit")
    .map((row) => row.key);

const specGate = (r: SeedRepo, session: string) =>
  confirmGate(
    foldLedger(session),
    currentHashes(r.root, binding(foldLedger(r.design))).spec
  ).allowed;

test("a new increment takes the recorded spec edits and passes the confirmation gate", async () => {
  const r = await seedRepo();

  try {
    const first = await editSpec(r, "mission v2");
    const second = await editSpec(r, "mission v3");
    const seeded = await r.seed("I01");

    assert.deepEqual(editKeys(seeded.path), [first, second]);
    assert.equal(specGate(r, seeded.path), true);

    const stored = (session: string) =>
      r.records(session).find((x) => x.kind === "edit");

    assert.deepEqual(stored(seeded.path), stored(r.design));
  } finally {
    r.cleanup();
  }
});

test("a reused increment takes a later spec edit once and a second rerun adds nothing", async () => {
  const r = await seedRepo();

  try {
    const seeded = await r.seed("I01");
    assert.equal(specGate(r, seeded.path), true);

    const key = await editSpec(r, "mission v2");
    assert.equal(specGate(r, seeded.path), false);

    const again = await r.seed("I01");
    assert.equal(again.reused, true);
    assert.deepEqual(editKeys(seeded.path), [key]);
    assert.equal(specGate(r, seeded.path), true);

    const { lastSeq } = foldLedger(seeded.path);
    await r.seed("I01");
    assert.equal(foldLedger(seeded.path).lastSeq, lastSeq);
  } finally {
    r.cleanup();
  }
});

test("a reused increment whose gate already passes keeps hand-added edit copies", async () => {
  const r = await seedRepo();

  try {
    const seeded = await r.seed("I01");
    await editSpec(r, "mission v2");

    const edit = defined(
      foldLedger(r.design).records.find((row) => row.kind === "edit")
    );

    await appendRecords(
      seeded.path,
      { kind: "edit", key: "hand-copy", by: "orchestrator", data: edit.data },
      r.f.deps
    );
    assert.equal(specGate(r, seeded.path), true);

    await r.seed("I01");
    assert.deepEqual(editKeys(seeded.path), ["hand-copy"]);
  } finally {
    r.cleanup();
  }
});

test("an unrecorded spec change or an intent edit refuses the seed and writes nothing", async () => {
  const unrecorded = await seedRepo();
  const intent = await seedRepo();

  try {
    const seeded = await unrecorded.seed("I01");
    const kept = foldLedger(seeded.path).lastSeq;
    await editSpec(unrecorded, "mission v2", { record: false });
    await assert.rejects(unrecorded.seed("I01"), refusal("usage"));
    await assert.rejects(unrecorded.seed("I03"), refusal("usage"));
    assert.equal(foldLedger(seeded.path).lastSeq, kept);

    await editSpec(intent, "mission v2", { cls: "intent" });
    const before = snapshot(intent);
    await assert.rejects(intent.seed("I01"), refusal("usage"));
    assert.deepEqual(snapshot(intent), before);
  } finally {
    intent.cleanup();
    unrecorded.cleanup();
  }
});

test("seeding takes a numeric suffix when the folder name is already taken", async () => {
  const r = await seedRepo();

  try {
    fs.mkdirSync(path.join(r.sessionRoot, "20261208T1000Z-i01-work"));
    const seeded = await r.seed("I01");

    assert.equal(path.basename(seeded.path), "20261208T1000Z-i01-work-1");
    assert.equal(
      readManifest(seeded.path).folderName,
      "20261208T1000Z-i01-work-1"
    );
  } finally {
    r.cleanup();
  }
});

test("each refused seed writes nothing", async () => {
  const unapproved = await seedRepo(SAFE_ROWS, { approve: false });
  const gated = await seedRepo(SAFE_ROWS);

  const unsafe = await seedRepo([
    ["I01", "none", "none", "I02"],
    ["I02", "none", "none", "I01"],
  ]);

  const foreign = await seedRepo();

  try {
    await gated.mark("I03", "launched");
    await unsafe.mark("I01", "launched");

    const cases: readonly [SeedRepo, string, (error: unknown) => boolean][] = [
      [unapproved, "I01", refusal("design-approval-pending")],
      [gated, "I02", refusal("increment-not-ready")],
      [
        unsafe,
        "I02",
        (error) =>
          refusal("increment-unsafe")(error) &&
          error instanceof Error &&
          /^I02 is unsafe beside I01; rerun status show --resume after they complete or block$/u.test(
            error.message
          ),
      ],
      [
        gated,
        "I09",
        (error) => error instanceof ToolError && error.reason === "usage",
      ],
    ];

    for (const [r, increment, matches] of cases) {
      const before = snapshot(r);
      // oxlint-disable-next-line eslint/no-await-in-loop -- each refusal must leave its repository as it was
      await assert.rejects(r.seed(increment), matches, increment);
      assert.deepEqual(snapshot(r), before, increment);
    }

    // A design session of another repository is refused before anything is written.
    const before = snapshot(gated);
    await assert.rejects(
      seedIncrement({
        repositoryRoot: foreign.root,
        designSession: gated.design,
        increment: "I01",
        host: HOST,
        now: NOW,
        deps: foreign.f.deps,
        phases: {},
      }),
      /different repository/u
    );
    assert.deepEqual(snapshot(gated), before);
    assert.deepEqual(fs.readdirSync(foreign.sessionRoot), [
      path.basename(foreign.design),
    ]);
  } finally {
    for (const r of [unapproved, gated, unsafe, foreign]) {
      r.cleanup();
    }
  }
});

test("seeding follows the plan-review config: zero low targets skip design approval at low and keep it at medium", async () => {
  const phases = { "plan-review": { targets: { low: 0 } } };
  const medium = await seedRepo(SAFE_ROWS, { approve: false });
  const low = await seedRepo(SAFE_ROWS, { approve: false, level: "low" });

  const unconfigured = await seedRepo(SAFE_ROWS, {
    approve: false,
    level: "low",
  });

  try {
    await assert.rejects(
      medium.seed("I01", NOW, medium.design, phases),
      refusal("design-approval-pending")
    );
    await assert.rejects(
      unconfigured.seed("I01"),
      refusal("design-approval-pending")
    );

    const seeded = await low.seed("I01", NOW, low.design, phases);

    assert.equal(seeded.reused, false);
    assert.equal(seededRecords(low).length, 1);
  } finally {
    for (const r of [medium, low, unconfigured]) {
      r.cleanup();
    }
  }
});

/** Runs `session seed-increment` for `I01` with extra flags, as the entry does after parsing. */
const seedWith = async (r: SeedRepo, host: string, ...flags: string[]) =>
  await seedCommand({
    command: parseSessionCommand([
      "session",
      "seed-increment",
      "--design-session",
      r.design,
      "--increment",
      "I01",
      "--host",
      host,
      ...flags,
    ]),
    repo: r.root,
    deps: r.f.deps,
  });

const designBriefs = (r: SeedRepo) => path.join(r.design, ".state", "briefs");

test("seeding with --brief returns the orchestrator brief and a rerun reuses the session for a fresh brief", async () => {
  const r = await seedRepo();

  try {
    const first = await seedWith(r, "claude", "--brief");

    assert.equal(first.ok, true);
    assert.equal(first.reused, false);
    assert.equal(first.increment, "I01");
    assert.equal(
      first.briefPath,
      path.join(designBriefs(r), "orchestrator-1.md")
    );
    assert.equal(fs.statSync(defined(first.briefPath)).size, first.bytes);
    assert.equal(first.briefRefusal, undefined);

    const again = await seedWith(r, "claude", "--brief");

    assert.equal(again.ok, true);
    assert.equal(again.reused, true);
    assert.equal(again.path, first.path);
    assert.equal(
      again.briefPath,
      path.join(designBriefs(r), "orchestrator-2.md")
    );
    assert.equal(seededRecords(r).length, 1);

    const plain = await seedWith(r, "claude");

    assert.equal(plain.reused, true);
    assert.equal(plain.briefPath, undefined);
    assert.equal(fs.readdirSync(designBriefs(r)).length, 2);
  } finally {
    r.cleanup();
  }
});

test("a refused brief render keeps the seeded session and a rerun with the missing flag reuses it", async () => {
  const r = await seedRepo();

  try {
    const refused = await seedWith(r, "codex", "--brief");

    assert.equal(refused.ok, true);
    assert.equal(refused.reused, false);
    assert.equal(refused.briefPath, undefined);
    assert.equal(refused.briefRefusal?.reason, "invalid-input");
    assert.match(defined(refused.briefRefusal).message, /parent-model-effort/u);
    assert.equal(fs.existsSync(designBriefs(r)), false);
    assert.equal(seededRecords(r).length, 1);
    assert.equal(readManifest(defined(refused.path)).increment, "I01");

    const fixed = await seedWith(
      r,
      "codex",
      "--brief",
      "--parent-model-effort",
      "gpt-5, high"
    );

    assert.equal(fixed.reused, true);
    assert.equal(fixed.path, refused.path);
    assert.equal(fixed.briefRefusal, undefined);
    assert.ok(
      fs
        .readFileSync(defined(fixed.briefPath), "utf-8")
        .includes("- Parent model and effort: gpt-5, high\n")
    );
  } finally {
    r.cleanup();
  }
});

test("--parent-model-effort without --brief refuses usage before it seeds", async () => {
  const r = await seedRepo();

  try {
    const before = snapshot(r);

    await assert.rejects(
      seedWith(r, "claude", "--parent-model-effort", "high"),
      refusal("usage")
    );
    assert.deepEqual(snapshot(r), before);
  } finally {
    r.cleanup();
  }
});

test("a rerun on a seeded increment reuses it although its own field excludes every other increment", async () => {
  const blanket = await seedRepo([
    ["I01", "none", "none", "I02"],
    ["I02", "none", "none", "I01"],
  ]);

  const covering = await seedRepo([
    ["I01", "none", "all", "none"],
    ["I02", "none", "I01, I04", "I03"],
    ["I03", "none", "I01", "I02, I04"],
    ["I04", "none", "I01, I02", "I03"],
  ]);

  try {
    const first = await blanket.seed("I01");
    const rerun = await blanket.seed("I01");
    assert.equal(rerun.reused, true);
    assert.equal(rerun.path, first.path);

    const covered = await covering.seed("I03");
    const recovered = await covering.seed("I03");
    assert.equal(recovered.reused, true);
    assert.equal(covered.reused, false);
    assert.equal(seededRecords(covering).length, 1);
  } finally {
    covering.cleanup();
    blanket.cleanup();
  }
});

test("a missing increment is reseeded into a new folder and the new directory is recorded", async () => {
  const r = await seedRepo([
    ["I01", "none", "none", "I02"],
    ["I02", "none", "none", "I01"],
  ]);

  try {
    await r.mark("I01", "seeded");
    const reseeded = await r.seed("I01", LATER);

    assert.equal(reseeded.reused, false);
    assert.equal(path.basename(reseeded.path), "20261208T1007Z-i01-work");
    assert.deepEqual(
      seededRecords(r).map((record) => record.data.sessionDir),
      [
        ".scratch/dispatch-skills/missing-i01",
        ".scratch/dispatch-skills/20261208T1007Z-i01-work",
      ]
    );
  } finally {
    r.cleanup();
  }
});

test("a rerun after a crash between creating the session and recording it appends the seeded record once", async () => {
  const r = await seedRepo();

  try {
    const { lastSeq } = foldLedger(r.design);
    const seeded = await r.seed("I01");

    // The crash left the created session without its record in the design ledger.
    writeDb(r.design, (tx) => {
      tx.prepare("DELETE FROM ledger WHERE seq > ?").run(lastSeq);
    });
    assert.equal(seededRecords(r).length, 0);

    const recovered = await r.seed("I01");
    assert.equal(recovered.reused, true);
    assert.equal(recovered.path, seeded.path);
    assert.equal(seededRecords(r).length, 1);
    await r.seed("I01");
    assert.equal(seededRecords(r).length, 1);
  } finally {
    r.cleanup();
  }
});

test("an existing session that differs from the design refuses with session-mismatch", async () => {
  const r = await seedRepo();

  try {
    const seeded = await r.seed("I01");

    writeDb(seeded.path, (tx) => {
      tx.exec(
        "UPDATE ledger SET record = replace(record, 'confirmed', 'other quote')"
      );
    });
    await assert.rejects(
      r.seed("I01"),
      (error) =>
        toolFailure(error) &&
        error.reason === "fault" &&
        /session-mismatch/u.test(error.message)
    );

    writeDb(seeded.path, (tx) => {
      tx.exec("UPDATE ledger SET record = 'not json'");
    });
    await assert.rejects(
      r.seed("I01"),
      (error) => toolFailure(error) && /session-mismatch/u.test(error.message)
    );
    assert.equal(seededRecords(r).length, 1);
  } finally {
    r.cleanup();
  }
});

// SECTION: session list

const listRepo = () => {
  const f = sessionFixture({ memory: true });

  // Its own folder, so the fixture's session is not one of the repository's.
  const root = path.join(f.root, "repo");

  fs.mkdirSync(path.join(root, ".git"), { recursive: true });
  const sessionRoot = path.join(root, ".scratch", "dispatch-skills");

  const create = async (id: string, now: Date, ledgerAt?: number) => {
    const { path: dir } = initSession({
      repositoryRoot: root,
      sessionId: id,
      sessionTitle: id,
      now,
    });

    if (ledgerAt !== undefined) {
      await appendRecords(
        dir,
        { kind: "note", key: "n", by: "tool", data: { text: id } },
        { ...f.deps, clock: () => ledgerAt }
      );
    }

    return dir;
  };

  const list = async (limit = 20) =>
    await listSessions({
      repositoryRoot: root,
      limit,
      deps: f.deps,
      phases: {},
    });

  return { f, root, sessionRoot, create, list };
};

test("session list orders by the last ledger time then the manifest time and applies the limit", async () => {
  const l = listRepo();

  try {
    assert.deepEqual(await l.list(), []);

    const early = await l.create("early", new Date("2026-12-08T09:00:00Z"));

    const noted = await l.create(
      "noted",
      new Date("2026-12-08T08:00:00Z"),
      Date.parse("2026-12-08T11:00:00Z")
    );

    await l.create("late", new Date("2026-12-08T10:00:00Z"));

    const rows = await l.list();
    assert.deepEqual(
      rows.map((row) => row.folderName),
      [path.basename(noted), "20261208T1000Z-late", path.basename(early)]
    );
    assert.deepEqual(rows[0], {
      folderName: path.basename(noted),
      objective: "noted",
      lastUsedAt: "2026-12-08T11:00:00.000Z",
      status: { next: "continue", reason: "plan-pending", action: "plan" },
    });
    const newest = await l.list(2);
    assert.deepEqual(
      newest.map((row) => row.folderName),
      [path.basename(noted), "20261208T1000Z-late"]
    );
  } finally {
    l.f.cleanup();
  }
});

test("session list reports an unreadable ledger or manifest as a row and keeps listing", async () => {
  const l = listRepo();

  try {
    const good = await l.create("good", new Date("2026-12-08T10:00:00Z"));

    const badLedger = await l.create(
      "bad-ledger",
      new Date("2026-12-08T09:00:00Z")
    );

    const badManifest = await l.create(
      "bad-manifest",
      new Date("2026-12-08T08:00:00Z")
    );

    writeDb(badLedger, (tx) => {
      tx.exec(
        "INSERT INTO ledger(seq, kind, key, by, at, record) VALUES (1, 'note', 'bad', 'tool', 'now', 'not json')"
      );
    });
    writeDb(badManifest, (tx) => {
      tx.exec("UPDATE manifest SET body = '{'");
    });

    const rows = await l.list();
    assert.deepEqual(
      rows.map((row) => [row.folderName, row.unreadable ?? false]),
      [
        [path.basename(good), false],
        [path.basename(badLedger), true],
        [path.basename(badManifest), true],
      ]
    );
    assert.deepEqual(rows[1], {
      ...defined(rows[1]),
      objective: "bad-ledger",
      lastUsedAt: "2026-12-08T09:00:00.000Z",
      status: null,
      unreadable: true,
    });
    assert.equal(typeof rows[1]?.error, "string");
    assert.deepEqual(rows[2], {
      folderName: path.basename(badManifest),
      objective: null,
      lastUsedAt: null,
      status: null,
      unreadable: true,
      error: defined(rows[2]?.error),
    });
  } finally {
    l.f.cleanup();
  }
});

test("session list with an invalid config keeps its rows and adds a top-level warning", async () => {
  const l = listRepo();

  try {
    const good = await l.create("good", new Date("2026-12-08T10:00:00Z"));
    const configRoot = path.join(l.root, "config-root");

    fs.mkdirSync(configRoot);
    fs.writeFileSync(path.join(configRoot, "config.jsonc"), "{");

    const command = parseSessionCommand(["session", "list"]);

    const valid = await listCommand({ command, repo: l.root, deps: l.f.deps });

    const reply = await listCommand({
      command,
      repo: l.root,
      deps: { ...l.f.deps, configRoot },
    });

    const shape = withFields({
      sessions: listOf(withFields({ folderName: text })),
      warnings: optional(listOf(text)),
    });

    assert.equal(narrow(valid, shape).warnings, undefined);

    const invalid = narrow(reply, shape);

    assert.equal(invalid.warnings?.length, 1);
    assert.deepEqual(
      invalid.sessions.map((row) => row.folderName),
      [path.basename(good)]
    );
  } finally {
    l.f.cleanup();
  }
});

test("session list marks legacy folders without opening them and keeps listing the rest", async () => {
  const l = listRepo();

  try {
    const current = await l.create("current", new Date("2026-12-08T10:00:00Z"));
    const dir = (name: string) => path.join(l.sessionRoot, name);
    const manifestOnly = "20261208T0900Z-old-manifest";
    const ledgerOnly = "20261208T0800Z-old-ledger";
    const both = "20261208T0700Z-old-both";

    const manifestText = (name: string) =>
      JSON.stringify(
        sessionManifest(l.root, name, {
          sessionId: "old",
          sessionTitle: "old title",
          objective: "Retired objective",
          createdAt: "2026-12-08T06:30:00.000Z",
        })
      );

    for (const [name, files] of [
      [manifestOnly, ["manifest.json"]],
      [ledgerOnly, ["ledger.jsonl"]],
      [both, ["manifest.json", "ledger.jsonl"]],
    ] as const) {
      fs.mkdirSync(dir(name));

      for (const file of files) {
        fs.writeFileSync(
          path.join(dir(name), file),
          file === "manifest.json" ? manifestText(name) : ""
        );
      }
    }

    const rows = await l.list();
    const row = (name: string) => rows.find((item) => item.folderName === name);

    assert.deepEqual(
      rows.map((item) => item.folderName).toSorted(),
      [path.basename(current), manifestOnly, ledgerOnly, both].toSorted()
    );
    assert.equal(row(path.basename(current))?.legacy, undefined);
    assert.deepEqual(row(both), {
      folderName: both,
      objective: "Retired objective",
      lastUsedAt: "2026-12-08T06:30:00.000Z",
      status: null,
      legacy: true,
    });
    assert.deepEqual(row(ledgerOnly), {
      folderName: ledgerOnly,
      objective: null,
      lastUsedAt: null,
      status: null,
      legacy: true,
    });
    assert.equal(row(manifestOnly)?.legacy, true);
    assert.deepEqual(fs.readdirSync(dir(ledgerOnly)), ["ledger.jsonl"]);
  } finally {
    l.f.cleanup();
  }
});

/** Points the fixture at a copy of the shipped skill whose diagnostics switch is `on`. */
const useDiagnostics = (r: SeedRepo, on: boolean) => {
  const skill = path.join(r.root, "skill");

  if (!fs.existsSync(skill)) {
    const shipped = path.resolve("skills/dispatch");

    const references = fs
      .readdirSync(path.join(shipped, "references"), {
        recursive: true,
        encoding: "utf-8",
      })
      .map((name) => path.join("references", name))
      .filter((name) => path.extname(name) !== "");

    // The renders read the config and references only; copying the scripts too slows every run.
    for (const name of ["SKILL.md", ...references]) {
      fs.mkdirSync(path.dirname(path.join(skill, name)), { recursive: true });
      fs.copyFileSync(path.join(shipped, name), path.join(skill, name));
    }
  }

  fs.writeFileSync(
    path.join(skill, "config.local.jsonc"),
    JSON.stringify({
      diagnostics: on,
      reasoning: { claude: { targets: [{ low: { model: "fake" } }] } },
    })
  );
  r.f.deps.skillRoot = skill;
};

test("a seeded increment's report shows its orchestrator as a child orchestrator", async () => {
  const r = await seedRepo(SAFE_ROWS, { designInSession: true });

  try {
    useDiagnostics(r, true);
    let now = 1000;
    r.f.deps.clock = () => now;
    r.f.deps.env = { CLAUDE_CODE_SESSION_ID: "shared-host" };

    const seeded = await seedWith(r, "claude", "--brief");
    const session = defined(seeded.path);

    // The increment's own commands open and close the window that its report reads.
    for (const at of [3000, 4000]) {
      now = at;
      // oxlint-disable-next-line eslint/no-await-in-loop -- captures are ordered by the clock
      await main(
        ["status", "show", "--session", session, "--host", "claude"],
        r.f.deps
      );
    }

    const project = path.join(os.homedir(), ".claude", "projects", "p");

    r.f.deps.hostUsageFs = usageFs({
      [path.join(project, "shared-host.jsonl")]: "",
      [path.join(project, "shared-host", "subagents", "agent-child.jsonl")]: [
        JSON.stringify({
          type: "user",
          timestamp: new Date(0).toISOString(),
          message: {
            role: "user",
            content: `Read ${path.basename(r.design)}/.state/briefs/${path.basename(defined(seeded.briefPath))}`,
          },
        }),
        JSON.stringify({
          type: "assistant",
          timestamp: new Date(3500).toISOString(),
          message: {
            id: "o1",
            model: "m",
            usage: { input_tokens: 60, output_tokens: 6 },
          },
        }),
      ].join("\n"),
    });
    r.f.lines.length = 0;

    assert.equal(
      await main(["diagnostics", "render", "--session", session], r.f.deps),
      0
    );

    const report = fs.readFileSync(
      path.join(session, "diagnostics.md"),
      "utf-8"
    );

    assert.match(report, /\| subagent \| subagent-1 \| child-orchestrator \|/u);
    assert.match(report, /\| Orchestrator \|[^\n]*child-orchestrator/u);
  } finally {
    r.cleanup();
  }
});

test("with diagnostics off the seed stores no capture and its reply matches the reply with diagnostics on, bar brief size", async () => {
  const r = await seedRepo();

  try {
    const { path: session } = await r.seed("I01");

    useDiagnostics(r, false);
    const off = await seedWith(r, "claude", "--brief");

    assert.deepEqual(listCaptures(r.design), []);
    assert.deepEqual(listCaptures(session), []);

    fs.rmSync(designBriefs(r), { recursive: true });
    useDiagnostics(r, true);
    const on = await seedWith(r, "claude", "--brief");

    // NOTE: the diagnostics rules lengthen the brief, so only its size differs.
    const unsized = (reply: typeof on) => ({
      ...reply,
      bytes: 0,
      summary: reply.summary.replace(/\d+ bytes/u, "bytes"),
    });

    assert.deepEqual(unsized(on), unsized(off));
    assert.equal(listCaptures(r.design).length, 1);
    assert.deepEqual(listCaptures(session), []);
  } finally {
    r.cleanup();
  }
});
