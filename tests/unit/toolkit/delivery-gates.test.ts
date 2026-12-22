import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";

import { isRecord } from "../../../skills/dispatch/scripts/lib/json.ts";
import { readManifest } from "../../../skills/dispatch/scripts/lib/session.ts";
import type { LevelMap } from "../../../skills/dispatch/scripts/policy/roster.ts";
import { rejectionRequest } from "../../../skills/dispatch/scripts/toolkit/confirmations.ts";
import {
  deliveryGates,
  deliveryReadiness,
} from "../../../skills/dispatch/scripts/toolkit/delivery-gates.ts";
import type { Finding } from "../../../skills/dispatch/scripts/toolkit/domain/types.ts";
import type { Phases } from "../../../skills/dispatch/scripts/toolkit/handler.ts";
import {
  appendRecords,
  currentHashes,
  foldLedger,
} from "../../../skills/dispatch/scripts/toolkit/ledger.ts";
import {
  present,
  textValue,
} from "../../../skills/dispatch/scripts/toolkit/narrow.ts";
import { loadPlan } from "../../../skills/dispatch/scripts/toolkit/plan-view.ts";
import { latest } from "../../../skills/dispatch/scripts/toolkit/records.ts";
import { addCriterion } from "../../e2e/helpers/toolkit-repo.ts";
import type { JsonObject } from "../../helpers/guards.ts";
import { confirmRejection, rejectMust } from "./helpers/rejection.ts";
import { sessionFixture } from "./helpers/session.ts";

const BASE = "a".repeat(40);
const REVIEWED = "b".repeat(40);
const FIX = "c".repeat(40);
const LATER_FIX = "d".repeat(40);
const CALLER = "e".repeat(40);
const MERGE = "f".repeat(40);
const STRAY = "9".repeat(40);

const PLAN = [
  "# Work",
  "## Task Map",
  "| ID | Title | Outcome | Prerequisites | Criteria |",
  "| --- | --- | --- | --- | --- |",
  "| T1 | File | Works | none | SC1, SC2 |",
  "## Proposed Changes",
  "### T1 \u2014 File",
  "#### [NEW] src/file.ts",
  "- Purpose: behavior.",
  "## Success Criteria",
  "",
  "- [SC1] Works (REQ-1 · check)",
  "- [SC2] Also works (REQ-1 · check)",
  "",
  "## Agent Details",
  "",
  "<details>",
  "<summary>Worker constraints, automated tests & design traceability</summary>",
  "",
  "### Checks & Seams",
  "- `node check`",
  "- `node check2`",
  "- `node contract`",
  "",
  "</details>",
  "",
].join("\n");

const INSPECT_PLAN = PLAN.replace(
  "- [SC1] Works (REQ-1 · check)",
  [
    "- [SC1] Works (REQ-1 · inspect)",
    "  - Review: artifact: src/file.ts; scenario: read the source; pass: it matches the outcome",
  ].join("\n")
);

// The inspect task also owns a file to add and a file to delete beyond the one its Review line names.
const OWNED_PLAN = INSPECT_PLAN.replace(
  "#### [NEW] src/file.ts\n- Purpose: behavior.",
  [
    "#### [NEW] src/file.ts",
    "- Purpose: behavior.",
    "#### [NEW] src/extra.ts",
    "- Purpose: added.",
    "#### [DELETE] src/old.ts",
    "- Purpose: retired.",
  ].join("\n")
);

const out = (stdout = "", exit = 0) => ({ exit, stdout, stderr: "" });

const treeOf = (commit: string) => commit.split("").toReversed().join("");

interface GitScript {
  head: string;
  /** Commits whose tree is not the reversed id, so a sync can leave the tree unchanged. */
  commitTrees: Record<string, string>;
  /** The `ls-tree` bytes of `<tree>:<path>`; an empty string is a path the tree lacks and null is a Git fault. Unset paths list identically in every tree. */
  listings: Record<string, string | null>;
  /** The worktree holds changes that HEAD lacks. */
  dirty: boolean;
  /** The first-parent commits between the reviewed head and HEAD, oldest first. */
  chain: string[];
  ancestor: boolean;
  changed: Record<string, string[]>;
  headFault: boolean;
  calls: { argv: string[]; env: NodeJS.ProcessEnv | undefined }[];
}

const treeAt = (script: GitScript, commit: string) =>
  script.commitTrees[commit] ?? treeOf(commit);

// The reads of commit trees, the written tree and path listings; undefined for any other command.
const scriptedTreeRead = (
  script: GitScript,
  command: string | undefined,
  args: string[]
) => {
  const peeled = /^(?<cap1>[0-9a-f]{40})\^\{tree\}$/u.exec(args[0] ?? "");

  if (command === "rev-parse") {
    return out(`${treeAt(script, peeled?.[1] ?? script.head)}\n`);
  }

  if (command === "write-tree") {
    return out(script.dirty ? "dirty\n" : `${treeAt(script, script.head)}\n`);
  }

  if (command === "ls-tree") {
    const file = args[4] ?? "";
    const listing = script.listings[`${args[2]}:${file}`];

    return listing === null
      ? { exit: 128, stdout: "", stderr: "fatal: not a tree object" }
      : out(listing ?? `100644 blob ${"1".repeat(40)}\t${file}\0`);
  }

  // oxlint-disable-next-line unicorn/no-useless-undefined -- explicit undefined keeps consistent-return satisfied across the read and no-read branches.
  return undefined;
};

// Scripts only the Git reads that the delivery predicate makes.
const scriptedGit =
  (script: GitScript) =>
  // oxlint-disable-next-line eslint/require-await -- GitDeps requires a Promise return from synchronous logic
  async (argv: string[], options: { env?: NodeJS.ProcessEnv }) => {
    const [, command, ...args] = argv;
    script.calls.push({ argv, env: options.env });

    if (command === "rev-parse" && args[0] === "HEAD") {
      return script.headFault
        ? { exit: 128, stdout: "", stderr: "fatal: bad revision" }
        : out(`${script.head}\n`);
    }

    const treeRead = scriptedTreeRead(script, command, args);

    if (treeRead) {
      return treeRead;
    }

    if (command === "read-tree" || command === "add") {
      return out();
    }

    if (command === "merge-base") {
      return out("", script.ancestor ? 0 : 1);
    }

    if (command === "rev-list") {
      return out(script.chain.map((commit) => `${commit}\n`).join(""));
    }

    if (command === "diff-tree") {
      const commit = args.at(-1) ?? "";

      return out(
        (script.changed[commit] ?? ["src/file.ts"])
          .map((file) => `${file}\0`)
          .join("")
      );
    }

    throw new Error(`Unscripted Git argv: ${JSON.stringify(argv)}`);
  };

const must = (
  id: string,
  extra: Partial<Finding> & {
    recurrence?: { of: string };
    unresolved?: { of: string };
  } = {}
): Finding => ({
  id,
  severity: "MUST",
  impact: "blocks",
  trigger: "realistic",
  category: "correctness",
  locus: "src/file.ts:L1",
  defect: "Writes are unbounded",
  proposedFix: "Bound the writes",
  sources: ["reviewer"],
  scope: "in",
  ...extra,
});

const should = (id: string, extra: Parameters<typeof must>[1] = {}) =>
  must(id, { severity: "SHOULD", impact: "degrades", ...extra });

const SLOT = "reviewer";

const ROSTER = [
  {
    slot: SLOT,
    platform: "codex",
    model: null,
    index: 0,
    reserve: false,
    native: false,
  },
];

interface RoundSeed {
  n: number;
  head: string;
  findings?: object[];
  /** `done` keeps one done slot; `failed` fails every slot and writes no findings. */
  outcome?: "done" | "failed";
  /** A round that reached no findings file: a reviewer still owes its reply. */
  unfinalized?: true;
  confirmationOnly?: true;
  base?: string;
  requests?: object[];
  confirmations?: object[];
  slotText?: string;
  responder?: object;
}

const CLEAN_TEXT = '{"status":"CLEAN","findings":[]}';

const put = (file: string, value: unknown) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(
    file,
    typeof value === "string" ? value : JSON.stringify(value)
  );
};

const readJson = (file: string) => {
  const value: unknown = JSON.parse(fs.readFileSync(file, "utf-8"));

  return isRecord(value) ? value : {};
};

const build = async (plan = PLAN) => {
  const f = sessionFixture({ memory: true });
  const specPath = f.artifact("s.spec.md", "mission");
  f.artifact("p.plan.md", plan);

  const script: GitScript = {
    head: REVIEWED,
    commitTrees: {},
    listings: {},
    dirty: false,
    chain: [],
    ancestor: true,
    changed: {},
    headFault: false,
    calls: [],
  };

  f.deps.run = scriptedGit(script);

  let counter = 0;

  const append = async (
    kind: string,
    key: string,
    data: JsonObject,
    by = "tool"
  ) =>
    await appendRecords(
      f.session,
      { kind, key, by, data, ...(by === "user" && { quote: "confirmed" }) },
      f.deps
    );

  const unique = (name: string) => `${name}-${(counter += 1)}`;

  await append("bind", "bind", { spec: "s.spec.md", plan: "p.plan.md" });

  const hashes = currentHashes(f.root, latest(foldLedger(f.session), "bind"));
  await append("level", "level", { level: "low" });
  await append("confirm", "confirm", { spec: hashes.spec }, "user");
  fs.mkdirSync(path.join(f.session, ".state/worktrees/integration"), {
    recursive: true,
  });

  const opened = await append("integrate", "opened", {
    phase: "opened",
    path: ".state/worktrees/integration",
    branch: "integration",
    base: BASE,
    dest: { path: f.root, branch: "main" },
  });

  const spec = {
    path: fs.realpathSync.native(specPath),
    hash: present(hashes.spec, "spec hash"),
  };

  const series = path.join(f.session, ".state/reviews/code-integration");
  const roundDir = (n: number) => path.join(series, `round-${n}`);

  // Saves a round that started after every record so far.
  const round = (seed: RoundSeed) => {
    const dir = roundDir(seed.n);

    put(path.join(dir, "round.json"), {
      round: seed.n,
      generation: 1,
      cap: 3,
      level: "low",
      startSeq: foldLedger(f.session).lastSeq,
      scope: seed.confirmationOnly
        ? `Re-review round ${seed.n} (confirmation-only)`
        : "Full review",
      spec,
      artifacts: hashes,
      target: { base: seed.base ?? BASE, head: seed.head },
      roster: ROSTER,
      ...(seed.confirmationOnly && { confirmationOnly: true }),
      ...(seed.requests && { requests: seed.requests }),
    });

    const failed = seed.outcome === "failed";

    if (seed.confirmationOnly !== true) {
      put(
        path.join(dir, "gen-1/slots", `${SLOT}.json`),
        failed
          ? { slot: SLOT, state: "failed", cls: "timeout", reason: "slow" }
          : {
              slot: SLOT,
              state: "done",
              text: seed.slotText ?? CLEAN_TEXT,
              ...(seed.responder && { responder: seed.responder }),
            }
      );
    } else if (seed.slotText !== undefined) {
      put(path.join(dir, "gen-1/slots", `${SLOT}.json`), {
        slot: SLOT,
        state: "done",
        text: seed.slotText,
        ...(seed.responder && { responder: seed.responder }),
      });
    }

    if (failed) {
      put(path.join(dir, "gen-1/attempts.json"), [
        { slot: SLOT, seq: 2, wholeTarget: true, outcome: "timeout" },
      ]);
    }

    if (!failed && seed.unfinalized !== true) {
      put(path.join(dir, "findings.json"), {
        review: "code-integration",
        round: seed.n,
        findings: seed.findings ?? [],
        failed: [],
        ...(seed.confirmations && { confirmations: seed.confirmations }),
      });
    }
  };

  const ruling = async (
    id: string,
    kind: string,
    extra: JsonObject = {},
    rationale = "Judged against the spec"
  ) =>
    await append(
      "ruling",
      unique("ruling"),
      {
        subject: `review:code-integration:${id}`,
        ruling: kind,
        ...(kind === "accepted" && { fix: "proposed" }),
        rationale,
        ...extra,
      },
      "orchestrator"
    );

  const fix = async (
    commit: string,
    findings: string[] = [],
    review = "code-integration"
  ) =>
    await append("integrate", unique("fix"), {
      phase: "fix",
      commit,
      reason: "repair",
      ...(findings.length > 0 && {
        reviewFix: {
          review,
          round: 1,
          generation: 1,
          findings,
          from: REVIEWED,
        },
      }),
    });

  // A lite note that names every recorded fix and sync merge, so neither route owes a review.
  const coverFixes = async () => {
    const commits = foldLedger(f.session).records.flatMap((row) => {
      if (row.kind !== "integrate") {
        return [];
      }

      if (row.data.phase === "fix") {
        return [textValue(row.data["commit"])];
      }

      return row.data.phase === "synced" ? [textValue(row.data["merge"])] : [];
    });

    await append(
      "note",
      `sync-review:${MERGE}:${(counter += 1)}`,
      { text: `kind sync; commits=${commits.join(",")}` },
      "orchestrator"
    );
  };

  const sync = async (resolved?: string[], merge = MERGE) => {
    await append("integrate", unique("synced"), {
      phase: "synced",
      from: BASE,
      to: CALLER,
      head: script.head,
      merge,
      ...(resolved && { resolved }),
    });
    script.head = merge;
    script.chain.push(merge);
  };

  // An orchestrator ruling that the inspect criterion is met on the current tree.
  const inspected = async () =>
    await append(
      "ruling",
      unique("inspection"),
      {
        subject: "inspection:SC1",
        ruling: "met",
        rationale: "read src/file.ts",
        tree: treeAt(script, script.head),
      },
      "orchestrator"
    );

  // A verification of the current head: the proof that the runtime gate reads.
  const verify = async (open: string[] = [], head = script.head) =>
    await append(
      "integrate",
      unique("verification"),
      {
        phase: "verification",
        cycle: 1,
        outcome: open.length ? "partial" : "no-op",
        head,
        reason: "fixture",
        open,
      },
      "orchestrator"
    );

  const brief = async () =>
    await append("integrate", unique("brief"), {
      phase: "verification-brief",
      cycle: 1,
      briefs: [".state/briefs/verifier.md"],
    });

  const recheck = async () =>
    await append(
      "integrate",
      unique("recheck"),
      {
        phase: "verification-recheck",
        cycle: 2,
        head: script.head,
        reason: "re-check after the repair",
      },
      "orchestrator"
    );

  // Current check evidence for the head tree.
  const evidence = async () => {
    const tree = treeAt(script, script.head);

    const { checks } = loadPlan(foldLedger(f.session), readManifest(f.session));

    for (const [index, command] of checks.entries()) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential ledger appends keep one order
      await append("evidence", `ev-${index}-${tree}`, {
        command,
        tree,
        clean: true,
        before: tree,
        after: tree,
        exit: 0,
        path: `.state/evidence/${index}.json`,
      });
    }
  };

  // The predicate reads the criteria rows, so a session has current evidence unless the case withholds it.
  const readiness = async (phases: Phases = {}, withEvidence = true) => {
    if (withEvidence) {
      await evidence();
    }

    return await deliveryReadiness(
      {
        session: f.session,
        manifest: readManifest(f.session),
        deps: f.deps,
        phases,
      },
      foldLedger(f.session),
      path.join(f.session, ".state/worktrees/integration"),
      opened.seq
    );
  };

  return {
    f,
    script,
    append,
    round,
    roundDir,
    put,
    ruling,
    fix,
    coverFixes,
    sync,
    inspected,
    verify,
    brief,
    recheck,
    evidence,
    readiness,
    spec,
    fold: () => foldLedger(f.session),
  };
};

type Gates = Awaited<ReturnType<typeof build>>;

const withGates = async (body: (s: Gates) => Promise<void>, plan = PLAN) => {
  const s = await build(plan);

  try {
    await body(s);
  } finally {
    s.f.cleanup();
  }
};

// A session whose only round reviewed HEAD cleanly and whose proof is current.
const reviewedAndProved = async (s: Gates) => {
  s.round({ n: 1, head: REVIEWED });
  await s.verify();
  await s.evidence();
};

const REVIEW_BLOCK = { reason: "review-required", route: "review" };

// No verification record yet, so the verifier brief is the next step.
const UNVERIFIED_BLOCK = {
  reason: "verification-required",
  route: "verification-pending",
};

const asBlock = (block: Awaited<ReturnType<Gates["readiness"]>>) => ({
  reason: block?.reason,
  route: block?.route,
});

// SECTION: gate order and outcomes

test("a reviewed, proved and verified session passes every gate", async () => {
  await withGates(async (s) => {
    await reviewedAndProved(s);

    assert.equal(await s.readiness(), null);
    // HEAD at the reviewed head is its own ancestor, so the gate asks Git nothing about ancestry.
    assert.ok(!s.script.calls.some(({ argv }) => argv[1] === "merge-base"));

    await s.evidence();

    const before = s.fold().lastSeq;

    assert.equal(await s.readiness(), null);
    assert.equal(s.fold().lastSeq, before, "the predicate appends nothing");
  });
});

test("the predicate reads Git only through read-only commands", async () => {
  await withGates(async (s) => {
    s.round({ n: 1, head: REVIEWED });
    s.script.head = FIX;
    s.script.chain = [FIX];
    await s.fix(FIX);
    await s.coverFixes();
    await s.verify();

    assert.equal(await s.readiness(), null);

    assert.ok(s.script.calls.length >= 3);

    // Every call is a lock-free read, or writes only a temp index (the tested tree).
    for (const { argv, env } of s.script.calls) {
      const tempIndex = env?.["GIT_INDEX_FILE"] !== undefined;

      assert.ok(
        tempIndex
          ? ["read-tree", "add", "write-tree"].includes(argv[1] ?? "")
          : (["rev-parse", "merge-base", "rev-list"].includes(argv[1] ?? "") &&
              env?.["GIT_OPTIONAL_LOCKS"] === "0") ||
              argv.join(" ").endsWith("rev-parse HEAD^{tree}"),
        argv.join(" ")
      );
    }
  });
});

test("a Git fault throws instead of returning a block", async () => {
  await withGates(async (s) => {
    await reviewedAndProved(s);
    s.script.headFault = true;

    await assert.rejects(s.readiness(), { reason: "fault" });
  });
});

test("the first failing gate in table order is the block", async () => {
  await withGates(async (s) => {
    // Gate 1 outranks gate 2: a pending MUST rejection and no reviewed round.
    await rejectMust(s.f);

    const blocked = await s.readiness();

    assert.equal(blocked?.reason, "review-confirmation-required");
  });

  await withGates(async (s) => {
    // Gate 2 outranks gate 3: an unrecorded commit and an open coverage slot.
    s.round({ n: 1, head: REVIEWED, outcome: "failed" });
    s.round({ n: 2, head: REVIEWED });
    s.script.head = STRAY;
    s.script.chain = [STRAY];

    assert.deepEqual(asBlock(await s.readiness()), REVIEW_BLOCK);
  });

  await withGates(async (s) => {
    // Gate 3 outranks the evidence gates: the verification is also missing.
    s.round({ n: 1, head: REVIEWED });
    s.round({ n: 2, head: REVIEWED, outcome: "failed" });

    assert.deepEqual(asBlock(await s.readiness()), {
      reason: "coverage-required",
      route: "review",
    });
  });

  await withGates(async (s) => {
    // Evidence gates outrank focus-free pass: no proof at all.
    s.round({ n: 1, head: REVIEWED });

    assert.deepEqual(asBlock(await s.readiness()), UNVERIFIED_BLOCK);
  });
});

// SECTION: review convergence

test("a session with no completed round blocks review-required", async () => {
  await withGates(async (s) => {
    await s.verify();

    const block = await s.readiness();

    assert.deepEqual(asBlock(block), REVIEW_BLOCK);
    assert.match(block?.message ?? "", /no review round/u);
  });
});

const zeroReview = (
  targets: LevelMap<number | "all">,
  rounds: LevelMap<number>
): Phases => ({
  "code-review": { targets, rounds },
});

test("code review is satisfied without a round only when the selected level's code-review config is zero", async () => {
  for (const [level, phases, satisfied] of [
    ["low", zeroReview({ low: 0 }, { low: 1 }), true],
    ["low", zeroReview({ low: 1 }, { low: 0 }), true],
    ["medium", zeroReview({ low: 0 }, { low: 1 }), false],
    ["low", zeroReview({ low: 1 }, { low: 1 }), false],
    ["low", { "code-review": { targets: { low: 1 } } }, false],
    ["low", { "code-review": { rounds: { low: 1 } } }, false],
    ["low", {}, false],
  ] as const) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- one session per config
    await withGates(async (s) => {
      // The fixture session starts at low; a later level record replaces it.
      await s.append("level", `level-${level}`, { level }, "orchestrator");
      await s.verify();
      await s.evidence();

      const block = await s.readiness(phases);

      assert.deepEqual(
        asBlock(block),
        satisfied ? { reason: undefined, route: undefined } : REVIEW_BLOCK,
        `${level} ${JSON.stringify(phases)}`
      );
    });
  }
});

test("a round in which every slot failed neither satisfies nor moves the reviewed head", async () => {
  await withGates(async (s) => {
    s.round({ n: 1, head: REVIEWED });
    s.round({ n: 2, head: STRAY, outcome: "failed" });
    // A later full round that finishes the slot closes the failure.
    s.round({ n: 3, head: REVIEWED });
    await s.verify();

    // The failed round named another head, but the reviewed head is still round 1's.
    assert.equal(await s.readiness(), null);

    s.script.head = STRAY;
    s.script.chain = [STRAY];

    const block = await s.readiness();

    assert.deepEqual(asBlock(block), REVIEW_BLOCK);
    assert.match(block?.message ?? "", new RegExp(STRAY, "u"));
  });

  await withGates(async (s) => {
    s.round({ n: 1, head: REVIEWED, outcome: "failed" });
    await s.verify();

    assert.deepEqual(asBlock(await s.readiness()), REVIEW_BLOCK);
  });
});

test("a reviewed head that is not an ancestor of HEAD blocks", async () => {
  await withGates(async (s) => {
    await reviewedAndProved(s);
    s.script.head = STRAY;
    s.script.chain = [STRAY];
    s.script.ancestor = false;

    const block = await s.readiness();

    assert.deepEqual(asBlock(block), REVIEW_BLOCK);
    assert.match(block?.message ?? "", /ancestor/u);
  });
});

test("an empty chain passes and a commit without a fix or sync record blocks naming it", async () => {
  await withGates(async (s) => {
    await reviewedAndProved(s);

    assert.equal(await s.readiness(), null);

    s.script.head = STRAY;
    s.script.chain = [STRAY];

    const block = await s.readiness();

    assert.deepEqual(asBlock(block), REVIEW_BLOCK);
    assert.match(block?.message ?? "", new RegExp(STRAY, "u"));
  });
});

test("a chain of recorded fix and sync commits passes", async () => {
  await withGates(async (s) => {
    s.round({ n: 1, head: REVIEWED });
    await s.fix(FIX);
    await s.coverFixes();
    s.script.head = FIX;
    s.script.chain = [FIX];
    await s.sync();
    await s.verify();

    assert.deepEqual(s.script.chain, [FIX, MERGE]);
    // A synced opening needs current check evidence and no owed review.
    await s.evidence();

    assert.equal(await s.readiness(), null);

    s.script.chain.push(STRAY);

    assert.deepEqual(asBlock(await s.readiness()), REVIEW_BLOCK);
  });
});

test("an accepted MUST fixed after the latest reviewed round blocks until a later round re-reviews it", async () => {
  await withGates(async (s) => {
    s.round({ n: 1, head: REVIEWED, findings: [must("R1-F001")] });
    await s.ruling("R1-F001", "accepted");
    await s.fix(FIX, ["R1-F001"]);
    s.script.head = FIX;
    s.script.chain = [FIX];
    await s.verify();

    const block = await s.readiness();

    assert.deepEqual(asBlock(block), REVIEW_BLOCK);
    assert.match(block?.message ?? "", /R1-F001/u);

    // Round 2 reads the fixed head after the ruling and the fix record.
    s.round({ n: 2, head: FIX });
    s.script.chain = [];

    assert.equal(await s.readiness(), null);
  });
});

test("an accepted MUST is unsettled when the reviewed round reports it at the same head", async () => {
  await withGates(async (s) => {
    s.round({ n: 1, head: REVIEWED, findings: [must("R1-F001")] });
    await s.ruling("R1-F001", "accepted");
    s.round({ n: 2, head: REVIEWED });
    await s.verify();

    assert.deepEqual(asBlock(await s.readiness()), REVIEW_BLOCK);
  });
});

test("an accepted MUST that a later round re-reports by link blocks, and a later round that clears it settles it", async () => {
  for (const link of ["recurrence", "unresolved"] as const) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- each case owns its fixture and cleanup
    await withGates(async (s) => {
      s.round({ n: 1, head: REVIEWED, findings: [must("R1-F001")] });
      await s.ruling("R1-F001", "accepted");
      await s.fix(FIX, ["R1-F001"]);
      s.script.head = FIX;
      s.round({
        n: 2,
        head: FIX,
        findings: [should("R2-F001", { [link]: { of: "R1-F001" } })],
      });
      await s.ruling("R2-F001", "accepted");
      await s.verify();

      const block = await s.readiness();

      assert.deepEqual(asBlock(block), REVIEW_BLOCK, link);
      assert.match(block?.message ?? "", /R1-F001/u);

      s.round({ n: 3, head: FIX });

      assert.equal(await s.readiness(), null, link);
    });
  }
});

test("an accepted MUST that a confirmation-only round re-reports blocks", async () => {
  await withGates(async (s) => {
    s.round({ n: 1, head: REVIEWED, findings: [must("R1-F001")] });
    await s.ruling("R1-F001", "accepted");
    await s.fix(FIX, ["R1-F001"]);
    s.script.head = FIX;
    s.round({ n: 2, head: FIX });
    s.round({
      n: 3,
      head: FIX,
      confirmationOnly: true,
      findings: [should("R3-F001", { recurrence: { of: "R1-F001" } })],
    });
    await s.verify();

    const block = await s.readiness();

    assert.deepEqual(asBlock(block), REVIEW_BLOCK);
    assert.match(block?.message ?? "", /R1-F001/u);
  });
});

test("an accepted MUST lowered to SHOULD by a correction still needs the round that re-reviews its fix", async () => {
  await withGates(async (s) => {
    s.round({ n: 1, head: REVIEWED, findings: [must("R1-F001")] });
    await s.ruling("R1-F001", "accepted", {
      impact: "degrades",
      trigger: "realistic",
    });
    await s.fix(FIX, ["R1-F001"]);
    s.script.head = FIX;
    s.script.chain = [FIX];
    await s.verify();

    assert.deepEqual(asBlock(await s.readiness()), REVIEW_BLOCK);

    s.round({ n: 2, head: FIX });
    s.script.chain = [];

    assert.equal(await s.readiness(), null);
  });
});

test("a SHOULD finding never blocks, and a SHOULD raised to MUST does", async () => {
  await withGates(async (s) => {
    s.round({ n: 1, head: REVIEWED, findings: [should("R1-F001")] });
    await s.ruling("R1-F001", "accepted");
    await s.verify();

    assert.equal(await s.readiness(), null);

    await s.ruling("R1-F001", "accepted", {
      impact: "blocks",
      trigger: "realistic",
    });

    assert.deepEqual(asBlock(await s.readiness()), REVIEW_BLOCK);
  });
});

test("a fix record of another review does not unsettle an accepted MUST", async () => {
  await withGates(async (s) => {
    s.round({ n: 1, head: REVIEWED, findings: [must("R1-F001")] });
    await s.ruling("R1-F001", "accepted");
    s.round({ n: 2, head: FIX });
    s.script.head = FIX;
    await s.fix(STRAY, ["R1-F001"], "plan-p.plan");
    await s.coverFixes();
    // The proof tested the other review's fix.
    await s.verify([], STRAY);

    assert.equal(await s.readiness(), null);

    await s.fix(LATER_FIX, ["R1-F001"]);

    assert.deepEqual(asBlock(await s.readiness()), REVIEW_BLOCK);
  });
});

test("a duplicate settles only when its original is settled", async () => {
  const findings = [
    must("R1-F001"),
    must("R1-F002", { defect: "The same writes" }),
  ];

  await withGates(async (s) => {
    s.round({ n: 1, head: REVIEWED, findings });
    await s.ruling("R1-F001", "accepted");
    await s.ruling("R1-F002", "duplicate", {}, "Duplicate of R1-F001");
    await s.fix(FIX, ["R1-F001"]);
    s.script.head = FIX;
    s.script.chain = [FIX];
    await s.verify();

    assert.deepEqual(asBlock(await s.readiness()), REVIEW_BLOCK);

    s.round({ n: 2, head: FIX });
    s.script.chain = [];

    assert.equal(await s.readiness(), null);
  });

  await withGates(async (s) => {
    s.round({ n: 1, head: REVIEWED, findings });
    await s.ruling("R1-F002", "duplicate", {}, "Duplicate of R1-F001");
    await s.verify();

    assert.deepEqual(asBlock(await s.readiness()), REVIEW_BLOCK);
  });
});

test("an unruled MUST and a MUST ruled deferred stay unsettled", async () => {
  await withGates(async (s) => {
    s.round({ n: 1, head: REVIEWED, findings: [must("R1-F001")] });
    await s.verify();

    assert.deepEqual(asBlock(await s.readiness()), REVIEW_BLOCK);

    await s.ruling("R1-F001", "deferred");

    assert.deepEqual(asBlock(await s.readiness()), REVIEW_BLOCK);
  });
});

test("a MUST rejection blocks until the reviewer confirms it, and a confirmed one settles", async () => {
  await withGates(async (s) => {
    const claim = must("R1-F001");
    s.round({ n: 1, head: REVIEWED, findings: [claim] });

    const rejected = await s.ruling("R1-F001", "rejected", {}, "Bound holds");

    await s.verify();

    const blocked = await s.readiness();

    assert.equal(blocked?.reason, "review-confirmation-required");

    const request = rejectionRequest({
      review: "code-integration",
      finding: "R1-F001",
      rulingSeq: rejected.seq,
      claim,
      rationale: "Bound holds",
      target: { base: BASE, head: REVIEWED },
      spec: s.spec,
      sourceSlots: [SLOT],
    });

    const responder = {
      slot: SLOT,
      platform: "codex",
      model: null,
      native: false,
    };

    s.round({
      n: 2,
      head: REVIEWED,
      confirmationOnly: true,
      requests: [request],
      confirmations: [
        {
          ...request,
          sourceSlot: SLOT,
          responder,
          decision: "agree",
          replyRationale: "Bound holds",
        },
      ],
      slotText: JSON.stringify({
        status: "CLEAN",
        findings: [],
        confirmations: [
          {
            requestId: request.finding,
            decision: "agree",
            rationale: "Bound holds",
          },
        ],
      }),
      responder,
    });

    assert.equal(await s.readiness(), null);
  });
});

test("a confirmed plan-review rejection does not block, and an open escalation does", async () => {
  await withGates(async (s) => {
    await reviewedAndProved(s);
    await s.append(
      "escalation",
      "recurrence:code-integration:F1:g1:open",
      {
        id: "recurrence:code-integration:F1:g1",
        state: "open",
        summary: "recurrence",
      },
      "tool"
    );

    const block = await s.readiness();

    assert.deepEqual(asBlock(block), REVIEW_BLOCK);
    assert.match(block?.message ?? "", /recurrence:code-integration:F1:g1/u);
  });

  await withGates(async (s) => {
    await reviewedAndProved(s);
    await rejectMust(s.f);
    confirmRejection(s.f);

    assert.equal(await s.readiness(), null);
  });
});

// SECTION: stored review reads

const corrupt = { reason: "review-corrupt" };

const editRound = (s: Gates, change: JsonObject) => {
  const file = path.join(s.roundDir(1), "round.json");

  s.put(file, { ...readJson(file), ...change });
};

test("a finalized round with an unreadable stored file throws review-corrupt, one case per condition", async () => {
  const cases: [string, (s: Gates) => void][] = [
    [
      "a malformed round file",
      (s) => {
        s.put(path.join(s.roundDir(1), "round.json"), "{");
      },
    ],
    [
      "a missing round file",
      (s) => {
        fs.rmSync(path.join(s.roundDir(1), "round.json"));
      },
    ],
    [
      "a round file without a head",
      (s) => {
        editRound(s, { target: { base: BASE } });
      },
    ],
    [
      "a round file without a start sequence",
      (s) => {
        editRound(s, { startSeq: null });
      },
    ],
    [
      "a round file without a generation",
      (s) => {
        editRound(s, { generation: null });
      },
    ],
    [
      "a malformed findings file",
      (s) => {
        s.put(path.join(s.roundDir(1), "findings.json"), "{");
      },
    ],
    [
      "a findings file that is not a findings list",
      (s) => {
        s.put(path.join(s.roundDir(1), "findings.json"), {
          findings: "unreadable",
        });
      },
    ],
    [
      "a malformed slot file",
      (s) => {
        s.put(path.join(s.roundDir(1), `gen-1/slots/${SLOT}.json`), "{");
      },
    ],
  ];

  for (const [name, damage] of cases) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- each case owns its fixture and cleanup
    await withGates(async (s) => {
      await reviewedAndProved(s);
      damage(s);

      await assert.rejects(s.readiness(), corrupt, name);
    });
  }
});

test("an unfinalized round never throws review-corrupt", async () => {
  await withGates(async (s) => {
    s.round({ n: 1, head: REVIEWED });
    s.round({ n: 2, head: REVIEWED, unfinalized: true });
    s.put(path.join(s.roundDir(2), "round.json"), "{");
    await s.verify();

    const block = await s.readiness();

    // The convergence gate skips the round; the coverage gate reports the unreadable state.
    assert.deepEqual(asBlock(block), {
      reason: "coverage-required",
      route: "review",
    });
  });

  await withGates(async (s) => {
    s.round({ n: 1, head: REVIEWED, unfinalized: true });
    await s.verify();

    assert.deepEqual(asBlock(await s.readiness()), REVIEW_BLOCK);
  });
});

test("an I/O-unreadable round file throws before an unfinalized round is skipped", async (t) => {
  await withGates(async (s) => {
    s.round({ n: 1, head: REVIEWED });
    s.round({ n: 2, head: REVIEWED, unfinalized: true });
    await s.verify();

    const file = path.join(s.roundDir(2), "round.json");
    const read = fs.readFileSync;

    const mocked = t.mock.method(
      fs,
      "readFileSync",
      (...args: Parameters<typeof read>) => {
        if (String(args[0]) === file) {
          throw Object.assign(new Error("storage unavailable"), {
            code: "EACCES",
          });
        }

        return read(...args);
      }
    );

    try {
      await assert.rejects(s.readiness(), { code: "EACCES" });
    } finally {
      mocked.mock.restore();
    }
  });
});

// SECTION: coverage

const [SLOT_A, SLOT_B, SLOT_C, SLOT_D] = [
  "codex[0]",
  "opencode[1]",
  "claude[2]",
  "agy[3]",
];

// Saves a round of several slots as review run leaves it; failed slots carry whole-target failure entries.
const slotsRound = (
  s: Gates,
  n: number,
  slots: {
    roster: string[];
    done?: string[];
    failed?: string[];
    coverage?: "open";
  }
) => {
  s.round({ n, head: REVIEWED });

  const dir = s.roundDir(n);
  const failed = slots.failed ?? [];

  fs.rmSync(path.join(dir, "gen-1"), { recursive: true });
  s.put(path.join(dir, "round.json"), {
    ...readJson(path.join(dir, "round.json")),
    roster: slots.roster.map((slot) => ({
      slot,
      platform: "codex",
      model: null,
      index: 0,
      reserve: false,
      native: false,
    })),
    ...(slots.coverage && { coverage: slots.coverage }),
  });
  s.put(path.join(dir, "findings.json"), {
    ...readJson(path.join(dir, "findings.json")),
    failed,
  });

  for (const slot of slots.done ?? []) {
    s.put(path.join(dir, "gen-1/slots", `${slot}.json`), {
      slot,
      state: "done",
      text: CLEAN_TEXT,
    });
  }

  for (const slot of failed) {
    s.put(path.join(dir, "gen-1/slots", `${slot}.json`), {
      slot,
      state: "failed",
      cls: "timeout",
      reason: "slow",
    });
  }

  if (failed.length) {
    s.put(
      path.join(dir, "gen-1/attempts.json"),
      failed.map((slot) => ({
        slot,
        seq: s.fold().lastSeq,
        wholeTarget: true,
        outcome: "timeout",
      }))
    );
  }
};

test("an open failed slot, a user decision, unreadable coverage state or an incomplete round blocks coverage-required, and a majority after the rerun passes", async () => {
  await withGates(async (s) => {
    s.round({ n: 1, head: REVIEWED });
    s.round({ n: 2, head: REVIEWED, outcome: "failed" });
    await s.verify();

    const block = await s.readiness();

    assert.deepEqual(asBlock(block), {
      reason: "coverage-required",
      route: "review",
    });
    assert.match(block?.message ?? "", /open slots reviewer/u);
  });

  await withGates(async (s) => {
    // The rerun failed again with half of the targets completed: only the user can proceed.
    slotsRound(s, 1, {
      roster: [SLOT_A, SLOT_B, SLOT_C, SLOT_D],
      done: [SLOT_C, SLOT_D],
      failed: [SLOT_A, SLOT_B],
    });
    slotsRound(s, 2, {
      roster: [SLOT_A, SLOT_B],
      failed: [SLOT_A, SLOT_B],
      coverage: "open",
    });
    await s.verify();

    const block = await s.readiness();

    assert.equal(block?.reason, "coverage-required");
    assert.match(
      block?.message ?? "",
      /codex\[0\].*opencode\[1\].*accept reduced coverage.*one more coverage round/u
    );

    // A failed slot file without a failure entry cannot be trusted.
    fs.rmSync(path.join(s.roundDir(2), "gen-1/attempts.json"));

    const unreadable = await s.readiness();

    assert.equal(unreadable?.reason, "coverage-required");
    assert.match(
      unreadable?.message ?? "",
      /Cannot establish coverage.*round-2/u
    );
  });

  await withGates(async (s) => {
    // More than half of the targets completed after the rerun failed again.
    slotsRound(s, 1, {
      roster: [SLOT_A, SLOT_B, SLOT_C],
      done: [SLOT_B, SLOT_C],
      failed: [SLOT_A],
    });
    slotsRound(s, 2, {
      roster: [SLOT_A],
      failed: [SLOT_A],
      coverage: "open",
    });
    await s.verify();

    assert.equal(await s.readiness(), null);
  });

  await withGates(async (s) => {
    s.round({ n: 1, head: REVIEWED });
    s.round({ n: 2, head: REVIEWED, unfinalized: true });
    await s.verify();

    const block = await s.readiness();

    assert.equal(block?.reason, "coverage-required");
    assert.match(block?.message ?? "", /round 2 is incomplete/u);
  });
});

// SECTION: evidence gates

test("a synced opening without evidence blocks checks-required, then an owed review blocks with its skeleton", async () => {
  await withGates(async (s) => {
    await reviewedAndProved(s);
    await s.sync(["src/file.ts"]);

    const missing = await s.readiness({}, false);

    assert.deepEqual(asBlock(missing), {
      reason: "checks-required",
      route: "checks-pending",
    });
    assert.match(missing?.message ?? "", /run check run/u);

    await s.evidence();

    const owed = await s.readiness();

    assert.deepEqual(asBlock(owed), {
      reason: "sync-review-required",
      route: "sync-review-pending",
    });
    assert.ok((owed?.message ?? "").startsWith(`Sync merge ${MERGE} `));
    assert.ok(
      (owed?.message ?? "").endsWith("; owed for resolved src/file.ts")
    );
    assert.match(owed?.message ?? "", /brief fix-review-lite/u);
    assert.doesNotMatch(owed?.message ?? "", /brief explorer|raised <n>/u);

    // A blank note and a note with a placeholder are no review.
    for (const text of ["", "kind sync; raised <n>"]) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- each refusal runs against the one session
      await assert.rejects(
        s.append("note", `sync-review:${MERGE}:1`, { text }, "orchestrator"),
        { reason: "invalid-record" },
        text
      );
    }

    const unfilled = await s.readiness();

    assert.equal(unfilled?.reason, "sync-review-required");

    await s.append(
      "note",
      `sync-review:${MERGE}:1`,
      { text: `kind sync; commits=${MERGE}` },
      "orchestrator"
    );

    assert.equal(await s.readiness(), null);
  });
});

test("a repair after a clean sync is owed once: a note that names it clears it, and a later repair is owed alone", async () => {
  await withGates(async (s) => {
    await reviewedAndProved(s);
    await s.sync();
    await s.evidence();

    assert.equal(await s.readiness(), null);

    const repair = async (commit: string) => {
      await s.fix(commit);
      s.script.head = commit;
      s.script.chain.push(commit);
      await s.append(
        "ruling",
        `late-fix-ruling-${commit}`,
        {
          subject: `late-fix:${commit}`,
          ruling: "unaffected",
          rationale: "The repair touches no proven behaviour",
        },
        "orchestrator"
      );
      await s.evidence();

      return await s.readiness();
    };

    const first = await repair(FIX);

    assert.deepEqual(asBlock(first), {
      reason: "sync-review-required",
      route: "sync-review-pending",
    });
    assert.ok((first?.message ?? "").endsWith(`; owed for repair ${FIX}`));

    await s.append(
      "note",
      `sync-review:${MERGE}:1`,
      { text: `kind sync; commits=${FIX}` },
      "orchestrator"
    );

    assert.equal(await s.readiness(), null);

    const second = await repair(LATER_FIX);

    assert.deepEqual(asBlock(second), {
      reason: "sync-review-required",
      route: "sync-review-pending",
    });
    assert.ok(
      (second?.message ?? "").endsWith(`; owed for repair ${LATER_FIX}`)
    );

    // A later full round whose head holds the repair reads it, so no note is owed for it.
    s.round({ n: 2, head: LATER_FIX });

    assert.equal(await s.readiness(), null);
  });
});

test("a synced opening splits missing inspections from missing checks", async () => {
  await withGates(async (s) => {
    await reviewedAndProved(s);
    await s.sync();

    const unsynced = await s.readiness({}, false);

    assert.equal(unsynced?.route, "checks-pending");

    await s.evidence();

    const block = await s.readiness();

    assert.deepEqual(asBlock(block), {
      reason: "checks-required",
      route: "inspection-pending",
    });
    assert.equal(block?.evidence, "inspection:SC1");
    assert.match(block?.message ?? "", /append an inspection ruling/u);
    assert.doesNotMatch(block?.message ?? "", /run check run/u);
  }, INSPECT_PLAN);
});

const INSPECTION_BLOCK = {
  reason: "checks-required",
  route: "inspection-pending",
};

// Rules the inspect criterion on the reviewed head, runs `steps`, then proves the head with current evidence.
const text = (value: unknown) => (typeof value === "string" ? value : "");

const afterInspection = async (
  steps: (s: Gates) => Promise<void>,
  plan = INSPECT_PLAN
) => {
  let block: Awaited<ReturnType<Gates["readiness"]>> | undefined;

  await withGates(async (s) => {
    await reviewedAndProved(s);
    await s.inspected();
    await steps(s);

    // Verification and sync review precede the inspection rows, so the case settles both to reach them.
    for (const row of s.fold().records) {
      if (row.kind === "integrate" && row.data.phase === "fix") {
        const commit = text(row.data["commit"]);

        // oxlint-disable-next-line eslint/no-await-in-loop -- sequential ledger appends keep one order
        await s.append(
          "ruling",
          `late-fix-ruling-${commit}`,
          {
            subject: `late-fix:${commit}`,
            ruling: "unaffected",
            rationale: "The repair touches no proven behaviour",
          },
          "orchestrator"
        );
      }
    }

    await s.coverFixes();
    await s.evidence();
    block = await s.readiness();
  }, plan);

  return block;
};

const repairTo = async (s: Gates, commit: string) => {
  await s.fix(commit);
  s.script.head = commit;
  s.script.chain.push(commit);
};

test("a ruling survives clean syncs that leave every inspected path byte-identical", async () => {
  assert.equal(
    await afterInspection(async (s) => {
      await s.sync();
    }),
    null
  );
  assert.equal(
    await afterInspection(async (s) => {
      await s.sync();
      await s.sync(undefined, LATER_FIX);
    }),
    null
  );

  // A sync that leaves the tree alone adds no step to the walk.
  assert.equal(
    await afterInspection(async (s) => {
      await s.sync();
      s.script.commitTrees[LATER_FIX] = treeOf(MERGE);
      await s.sync(undefined, LATER_FIX);
    }),
    null
  );
  await withGates(async (s) => {
    await reviewedAndProved(s);
    await s.inspected();
    await s.sync();
    await s.evidence();

    assert.equal(await s.readiness(), null);
  }, INSPECT_PLAN);
});

test("a ruling needs a new inspection when anything beyond a clean sync may have changed an inspected path", async () => {
  const ruledFile = `${treeOf(REVIEWED)}:src/file.ts`;
  const mergedFile = `${treeOf(MERGE)}:src/file.ts`;

  const cases: [string, (s: Gates) => Promise<void>, string?][] = [
    [
      "a changed path",
      async (s) => {
        s.script.listings[mergedFile] =
          `100644 blob ${"2".repeat(40)}\tsrc/file.ts\0`;
        await s.sync();
      },
    ],
    [
      "a path the merged tree lacks",
      async (s) => {
        s.script.listings[mergedFile] = "";
        await s.sync();
      },
    ],
    [
      "a path the ruled tree lacks",
      async (s) => {
        s.script.listings[ruledFile] = "";
        await s.sync();
      },
    ],
    [
      "an unresolvable path",
      async (s) => {
        s.script.listings[ruledFile] = null;
        await s.sync();
      },
    ],
    [
      "a conflict sync",
      async (s) => {
        await s.sync(["src/other.ts"]);
      },
    ],
    [
      "a repair before the sync",
      async (s) => {
        await repairTo(s, FIX);
        await s.sync();
      },
    ],
    [
      "a fix after the last sync",
      async (s) => {
        await s.sync();
        await repairTo(s, FIX);
      },
    ],
    [
      "a dirty tree",
      async (s) => {
        await s.sync();
        s.script.dirty = true;

        // A dirty tree also voids each command's pass; waivers leave only the inspection row to block.
        for (const command of loadPlan(s.fold(), readManifest(s.f.session))
          .checks) {
          // oxlint-disable-next-line eslint/no-await-in-loop -- sequential ledger appends keep one order
          await s.append(
            "waiver",
            `waiver-${command}`,
            { command, reason: "known failure" },
            "user"
          );
        }
      },
    ],
    [
      "a prose review",
      async (s) => {
        await s.sync();
      },
      INSPECT_PLAN.replace("Review: artifact:", "Review: read the artifact:"),
    ],
    [
      "another file of the owning task that the merged tree changes",
      async (s) => {
        s.script.listings[`${treeOf(MERGE)}:src/extra.ts`] =
          `100644 blob ${"2".repeat(40)}\tsrc/extra.ts\0`;
        await s.sync();
      },
      OWNED_PLAN,
    ],
    [
      "another file of the owning task that the merged tree adds",
      async (s) => {
        s.script.listings[`${treeOf(REVIEWED)}:src/extra.ts`] = "";
        await s.sync();
      },
      OWNED_PLAN,
    ],
    [
      "another file of the owning task that the merged tree deletes",
      async (s) => {
        s.script.listings[`${treeOf(MERGE)}:src/extra.ts`] = "";
        await s.sync();
      },
      OWNED_PLAN,
    ],
    [
      "an owning-task file that Git cannot read",
      async (s) => {
        s.script.listings[`${treeOf(REVIEWED)}:src/extra.ts`] = null;
        await s.sync();
      },
      OWNED_PLAN,
    ],
  ];

  for (const [name, steps, plan] of cases) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- each case owns its session.
    const block = await afterInspection(steps, plan);

    assert.match(block?.message ?? "", /SC1/u, name);
    assert.deepEqual(asBlock(block ?? null), INSPECTION_BLOCK, name);
  }
});

test("a ruling survives a clean sync that leaves the owning task's other files alone, including a deleted path absent from both trees", async () => {
  assert.equal(
    await afterInspection(async (s) => {
      s.script.listings[`${treeOf(REVIEWED)}:src/old.ts`] = "";
      s.script.listings[`${treeOf(MERGE)}:src/old.ts`] = "";
      await s.sync();
    }, OWNED_PLAN),
    null
  );
});

// A review fix of the reviewed round with no later round and no lite note: the lite review is owed.
const withOwedCodeRound = async (s: Gates) => {
  s.round({ n: 1, head: REVIEWED, findings: [should("R1-F001")] });
  await s.ruling("R1-F001", "accepted");
  await s.fix(FIX, ["R1-F001"]);
  s.script.head = FIX;
  s.script.chain = [FIX];
};

const liteNote = async (s: Gates) =>
  await s.append(
    "note",
    "fix-review-lite:code-integration:1:1",
    { text: `kind code; commits=${FIX}` },
    "orchestrator"
  );

const OWED_CODE_BLOCK = {
  reason: "fix-review-lite-required",
  route: "fix-review-lite-pending",
};

test("an unsynced opening refuses missing criterion evidence", async () => {
  await withGates(async (s) => {
    await reviewedAndProved(s);
    s.script.head = FIX;
    s.script.chain = [FIX];
    await s.fix(FIX);
    await s.coverFixes();
    await s.append(
      "ruling",
      "late-fix-ruling",
      {
        subject: `late-fix:${FIX}`,
        ruling: "unaffected",
        rationale: "The repair touches no proven behaviour",
      },
      "orchestrator"
    );

    assert.deepEqual(asBlock(await s.readiness({}, false)), {
      reason: "checks-required",
      route: "checks-pending",
    });

    await s.evidence();
    assert.equal(await s.readiness(), null);
  });
});

test("gates refuse in one order: missing check, owed code round, verification, then inspection rows", async () => {
  await withGates(async (s) => {
    await withOwedCodeRound(s);

    // Nothing is proved yet: the missing automated row outranks the missing verification.
    assert.deepEqual(asBlock(await s.readiness({}, false)), {
      reason: "checks-required",
      route: "checks-pending",
    });

    await s.evidence();

    const owed = await s.readiness();

    assert.deepEqual(asBlock(owed), OWED_CODE_BLOCK);
    assert.deepEqual(owed?.owedLite, {
      kind: "code",
      review: "code-integration",
      round: 1,
      commits: [FIX],
    });
    assert.match(owed?.message ?? "", /brief fix-review-lite/u);
    assert.ok((owed?.message ?? "").endsWith(`; owed for ${FIX}`));

    await liteNote(s);
    assert.deepEqual(asBlock(await s.readiness()), UNVERIFIED_BLOCK);

    await s.verify();

    // The owed round is settled; the waiting inspection rows come last.
    assert.deepEqual(asBlock(await s.readiness()), INSPECTION_BLOCK);

    await s.inspected();
    assert.equal(await s.readiness(), null);
  }, INSPECT_PLAN);
});

test("an owed code round refuses an unsynced delivery before its inspection rows", async () => {
  await withGates(async (s) => {
    await withOwedCodeRound(s);
    await s.verify();
    await s.evidence();

    await assert.rejects(gates(s), { reason: "fix-review-lite-required" });

    await liteNote(s);
    await assert.rejects(gates(s), { reason: "checks-required" });
  }, INSPECT_PLAN);
});

test("a missing proof routes to verification-pending before any record, while a verifier is out and while a re-check is open, else to review-settled", async () => {
  await withGates(async (s) => {
    s.round({ n: 1, head: REVIEWED });

    assert.deepEqual(asBlock(await s.readiness()), UNVERIFIED_BLOCK);

    await proof(s, 1, "partial", ["1:V1"]);
    assert.deepEqual(asBlock(await s.readiness()), VERIFICATION_BLOCK);

    await s.brief();
    assert.deepEqual(asBlock(await s.readiness()), UNVERIFIED_BLOCK);

    await s.verify();
    await s.recheck();
    assert.deepEqual(asBlock(await s.readiness()), UNVERIFIED_BLOCK);
  });
});

test("an unaddressed late fix on a required path blocks until a ruling addresses it", async () => {
  await withGates(async (s) => {
    s.round({ n: 1, head: REVIEWED });
    await s.verify();
    await s.fix(FIX);
    await s.coverFixes();
    s.script.head = FIX;
    s.script.chain = [FIX];

    const block = await s.readiness();

    assert.deepEqual(asBlock(block), {
      reason: "verification-required",
      route: "review-settled",
    });
    assert.equal(block?.evidence, FIX);
    assert.match(
      block?.message ?? "",
      new RegExp(`${FIX} \\(src/file.ts\\)`, "u")
    );

    await s.append(
      "ruling",
      "late-fix-ruling",
      {
        subject: `late-fix:${FIX}`,
        ruling: "unaffected",
        rationale: "The repair touches no proven behaviour",
      },
      "orchestrator"
    );

    assert.equal(await s.readiness(), null);
  });
});

// SECTION: verification proof

const VERIFICATION_BLOCK = {
  reason: "verification-required",
  route: "review-settled",
};

// Appends a verification record of the current head; a record without open issues names a claims file whose row implies its outcome.
const proof = async (
  s: Gates,
  cycle: number,
  outcome: "proved" | "partial" | "no-op",
  open: string[] = [],
  extra: JsonObject = {}
) => {
  const key = `proof-${s.fold().lastSeq}`;

  const data: JsonObject = {
    phase: "verification",
    cycle,
    outcome,
    head: s.script.head,
    reason: "test",
    open,
    ...extra,
  };

  if (outcome === "no-op") {
    return await s.append("integrate", key, data, "orchestrator");
  }

  const claims = `verification/claims-${key}.json`;

  s.put(path.join(s.f.session, "verification/report.txt"), "# Report");
  s.put(path.join(s.f.session, claims), {
    rows: [
      outcome === "proved"
        ? {
            id: `C${cycle}`,
            req: "REQ-1",
            claim: "behaviour works",
            grade: "observed",
            action: "ran it",
            observed: "it worked",
            evidence: ["verification/report.txt"],
          }
        : {
            id: `C${cycle}`,
            req: "REQ-1",
            claim: "behaviour works",
            grade: "not proved",
            reason: "no browser",
          },
    ],
  });

  const reported = { ...data, report: "verification/report.txt" };

  return await s.append(
    "integrate",
    key,
    open.length === 0 ? { ...reported, claims: [claims] } : reported,
    "orchestrator"
  );
};

const rule = async (s: Gates, subject: string, ruling = "accepted") =>
  await s.append(
    "ruling",
    `ruling-${s.fold().lastSeq}`,
    { subject, ruling, rationale: "valid" },
    "orchestrator"
  );

test("the verification gate follows the latest integration record and later rulings", async () => {
  await withGates(async (s) => {
    s.round({ n: 1, head: REVIEWED });
    await proof(s, 1, "proved");

    assert.equal(await s.readiness(), null);

    await proof(s, 2, "partial", ["2:V1"]);

    assert.deepEqual(asBlock(await s.readiness()), VERIFICATION_BLOCK);

    await proof(s, 2, "partial");
    await rule(s, "verification:2:V1");

    assert.deepEqual(asBlock(await s.readiness()), VERIFICATION_BLOCK);

    await proof(s, 3, "partial", ["3:V1"]);

    assert.deepEqual(asBlock(await s.readiness()), VERIFICATION_BLOCK);

    await proof(s, 3, "partial");

    assert.equal(await s.readiness(), null);
  });

  await withGates(async (s) => {
    s.round({ n: 1, head: REVIEWED });
    await proof(s, 1, "proved");
    await proof(s, 2, "partial", [], { target: "other" });
    await proof(s, 3, "partial", ["3:V1"], { target: "other" });
    // Cycle 3 holds only an other-target record, so its ruling leaves integration proof alone.
    await rule(s, "verification:3:V1");

    assert.equal(await s.readiness(), null);

    // A no-op record verified nothing, so the earlier proof stands.
    await proof(s, 4, "no-op");

    assert.equal(await s.readiness(), null);
  });
});

test("a no-op record or a cross-target ruling does not restore withdrawn proof", async () => {
  await withGates(async (s) => {
    s.round({ n: 1, head: REVIEWED });
    await proof(s, 1, "proved");
    await proof(s, 2, "partial", ["2:V1"]);
    await proof(s, 3, "no-op");

    assert.deepEqual(asBlock(await s.readiness()), VERIFICATION_BLOCK);

    // A ruling that invalidated proof stays withdrawn when a no-op record follows.
    await proof(s, 4, "proved");
    await rule(s, "verification:4:V1");
    await proof(s, 5, "no-op");

    assert.deepEqual(asBlock(await s.readiness()), VERIFICATION_BLOCK);

    // A ruling about a cycle without a record yet invalidates proof.
    await proof(s, 6, "proved");
    await rule(s, "verification:7:V1");

    assert.deepEqual(asBlock(await s.readiness()), VERIFICATION_BLOCK);

    // A ruling about a cycle with records of both targets invalidates proof.
    await proof(s, 8, "proved");
    await proof(s, 8, "partial", [], { target: "other" });
    await rule(s, "verification:8:V1");

    assert.deepEqual(asBlock(await s.readiness()), VERIFICATION_BLOCK);

    await proof(s, 9, "proved");

    assert.equal(await s.readiness(), null);
  });
});

test("a covering verification record clears a late fix, and a later verification record closes an open re-check", async () => {
  await withGates(async (s) => {
    s.round({ n: 1, head: REVIEWED });
    await proof(s, 1, "proved");
    await s.fix(FIX);
    await s.coverFixes();
    s.script.head = FIX;
    s.script.chain = [FIX];

    const late = await s.readiness();

    assert.equal(late?.evidence, FIX);

    await proof(s, 2, "proved", [], { covers: [FIX] });

    assert.equal(await s.readiness(), null);

    await s.recheck();

    assert.deepEqual(asBlock(await s.readiness()), {
      reason: "verification-required",
      route: "verification-pending",
    });

    await proof(s, 3, "proved");

    assert.equal(await s.readiness(), null);
  });
});

// A review criterion owns the guide, so a late fix of that doc alone needs no re-check.
const DOC_PLAN = addCriterion(
  PLAN.replace(
    "| T1 | File | Works | none | SC1, SC2 |",
    "| T1 | File | Works | none | SC1, SC2 |\n| T2 | Guide | Documented | none | SC3 |"
  ).replace(
    "## Success Criteria",
    "### T2 \u2014 Guide\n#### [NEW] docs/guide.md\n- Purpose: documents the behavior.\n## Success Criteria"
  ),
  {
    id: "SC3",
    title: "Guide documents it",
    evidence: "review",
    reviews: [
      "artifact: docs/guide.md; scenario: read it; pass: it is accurate",
    ],
  }
);

// The user's decision on the review criterion, stamped with the tree of the current head.
const judged = async (s: Gates, criterion = "SC3") =>
  await s.append(
    "manual-complete",
    `manual-${criterion}`,
    { criterion, evidence: "read docs/guide.md" },
    "user"
  );

test("a late fix that changes only a declared doc passes, while an undeclared doc blocks until a ruling addresses it", async () => {
  await withGates(async (s) => {
    s.round({ n: 1, head: REVIEWED });
    await proof(s, 1, "proved");
    s.script.changed[FIX] = ["docs/guide.md"];
    s.script.changed[LATER_FIX] = ["docs/stray.md"];
    await s.fix(FIX);
    await s.coverFixes();
    s.script.head = FIX;
    s.script.chain = [FIX];
    await judged(s);

    assert.equal(await s.readiness(), null);

    await s.fix(LATER_FIX);
    await s.coverFixes();
    s.script.head = LATER_FIX;
    s.script.chain = [FIX, LATER_FIX];

    const block = await s.readiness();

    assert.deepEqual(asBlock(block), VERIFICATION_BLOCK);
    assert.equal(block?.evidence, LATER_FIX);
    assert.match(
      block?.message ?? "",
      new RegExp(`${LATER_FIX} \\(docs/stray.md\\)`, "u")
    );
    assert.doesNotMatch(block?.message ?? "", /docs\/guide\.md/u);

    await rule(s, `late-fix:${LATER_FIX}`, "unaffected");
    await judged(s);

    assert.equal(await s.readiness(), null);
  }, DOC_PLAN);
});

// SECTION: review rows wait for the user's manual-complete

const MANUAL_BLOCK = {
  reason: "checks-required",
  route: "manual-complete-pending",
};

// SC1 is an inspect criterion and SC3 a review criterion.
const INSPECT_DOC_PLAN = DOC_PLAN.replace(
  "- [SC1] Works (REQ-1 · check)",
  [
    "- [SC1] Works (REQ-1 · inspect)",
    "  - Review: artifact: src/file.ts; scenario: read the source; pass: it matches the outcome",
  ].join("\n")
);

test("a missing review row routes to the user's manual-complete, names the criteria and never check run", async () => {
  await withGates(async (s) => {
    await reviewedAndProved(s);

    const block = await s.readiness();

    assert.deepEqual(asBlock(block), MANUAL_BLOCK);
    assert.equal(block?.evidence, "SC3");
    assert.match(block?.message ?? "", /SC3/u);
    assert.match(block?.message ?? "", /manual-complete/u);
    assert.doesNotMatch(block?.message ?? "", /check run/u);

    await assert.rejects(gates(s), { reason: "checks-required" });
  }, DOC_PLAN);
});

test("a missing check row routes to check run first and asks for no user decision yet", async () => {
  await withGates(async (s) => {
    s.round({ n: 1, head: REVIEWED });
    await s.verify();

    const block = await s.readiness({}, false);

    assert.deepEqual(asBlock(block), {
      reason: "checks-required",
      route: "checks-pending",
    });
    assert.match(block?.message ?? "", /run check run, then rerun/u);
    assert.doesNotMatch(block?.message ?? "", /manual-complete/u);
  }, DOC_PLAN);
});

test("a waived failing command passes the checks gate, and a second failing command that no waiver names blocks it again", async () => {
  await withGates(async (s) => {
    s.round({ n: 1, head: REVIEWED });
    await s.verify();

    const tree = treeAt(s.script, s.script.head);

    // One check run: every plan command records a result on the head tree.
    const run = async (label: string, failing: string[]) => {
      const { checks } = loadPlan(s.fold(), readManifest(s.f.session));

      for (const [index, command] of checks.entries()) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- sequential ledger appends keep one order
        await s.append("evidence", `ev-${label}-${index}`, {
          command,
          tree,
          clean: true,
          before: tree,
          after: tree,
          exit: failing.includes(command) ? 1 : 0,
          path: `.state/evidence/${label}-${index}.json`,
        });
      }
    };

    await run("first", ["node check"]);

    const failed = await s.readiness({}, false);

    assert.deepEqual(asBlock(failed), {
      reason: "checks-required",
      route: "checks-pending",
    });
    assert.match(failed?.message ?? "", /`node check`/u);

    await s.append(
      "waiver",
      "waiver-check",
      { command: "node check", reason: "known failure" },
      "user"
    );

    // The waiver excuses the one command: the gate passes with the failure still on the tree.
    assert.equal(await s.readiness({}, false), null);

    await run("second", ["node check", "node check2"]);

    const blocked = await s.readiness({}, false);

    assert.deepEqual(asBlock(blocked), {
      reason: "checks-required",
      route: "checks-pending",
    });
    assert.match(blocked?.message ?? "", /`node check2`/u);
    assert.doesNotMatch(blocked?.message ?? "", /`node check`/u);
  });
});

test("a review row waits behind the sync review, verification and lite-review gates", async () => {
  await withGates(async (s) => {
    s.round({ n: 1, head: REVIEWED });
    await s.evidence();

    // No verification yet.
    assert.deepEqual(asBlock(await s.readiness()), UNVERIFIED_BLOCK);

    await s.verify();
    await s.sync(["src/file.ts"]);

    // The sync owes its lite review.
    const owed = await s.readiness();

    assert.equal(owed?.reason, "sync-review-required");

    await s.append(
      "note",
      `sync-review:${MERGE}:1`,
      { text: `kind sync; commits=${MERGE}` },
      "orchestrator"
    );

    assert.deepEqual(asBlock(await s.readiness()), MANUAL_BLOCK);
  }, DOC_PLAN);

  await withGates(async (s) => {
    await withOwedCodeRound(s);
    await s.verify();
    await s.evidence();

    assert.deepEqual(asBlock(await s.readiness()), OWED_CODE_BLOCK);

    await liteNote(s);

    assert.deepEqual(asBlock(await s.readiness()), MANUAL_BLOCK);
  }, DOC_PLAN);
});

test("with inspect and review rows both missing the ruling comes first, then the user's manual-complete, then delivery passes", async () => {
  await withGates(async (s) => {
    await reviewedAndProved(s);

    const both = await s.readiness();

    assert.deepEqual(asBlock(both), INSPECTION_BLOCK);
    assert.equal(both?.evidence, "inspection:SC1");
    assert.match(both?.message ?? "", /inspection ruling for inspection:SC1/u);
    assert.match(both?.message ?? "", /manual-complete on SC3/u);
    assert.doesNotMatch(both?.message ?? "", /check run/u);

    await s.inspected();

    const review = await s.readiness();

    assert.deepEqual(asBlock(review), MANUAL_BLOCK);
    assert.equal(review?.evidence, "SC3");

    await judged(s);

    assert.equal(await s.readiness(), null);
    await gates(s);
  }, INSPECT_DOC_PLAN);
});

test("delivery passes on a manual-complete of the current tree and asks again after the tree moves", async () => {
  await withGates(async (s) => {
    await reviewedAndProved(s);
    await judged(s);

    assert.equal(await s.readiness(), null);
    await gates(s);

    // A clean sync moves the head tree, so the earlier decision no longer counts.
    await s.sync();

    const moved = await s.readiness();

    assert.deepEqual(asBlock(moved), MANUAL_BLOCK);
    await assert.rejects(gates(s), { reason: "checks-required" });

    await judged(s);

    assert.equal(await s.readiness(), null);
    await gates(s);
  }, DOC_PLAN);
});

// SECTION: focus

const riskPlan = (risk: string) =>
  PLAN.replace(
    "# Work\n",
    [
      "# Work",
      "",
      `> **Parent:** \`s.spec.md\` \u00B7 sha256:${"a".repeat(64)}`,
      "> **Decide:** none",
      `> **Risk:** ${risk} \u2014 gate fixture`,
      "> **Scope:** src/file.ts",
      "",
    ].join("\n")
  );

const openedSeq = (s: Gates) =>
  s.fold().records.find((record) => record.data.phase === "opened")?.seq;

// The deliver gates: the readiness predicate, then the focus rule.
const gates = async (s: Gates) => {
  await deliveryGates(
    {
      session: s.f.session,
      manifest: readManifest(s.f.session),
      deps: s.f.deps,
      args: [],
      values: {},
      phases: {},
    },
    {
      fold: s.fold(),
      append: async () =>
        await Promise.reject(new Error("the gates append nothing")),
    },
    path.join(s.f.session, ".state/worktrees/integration"),
    present(openedSeq(s), "the opened record")
  );
};

const focus = async (s: Gates, key: string, count: number) =>
  await s.append(
    "focus",
    key,
    {
      bullets: Array.from({ length: count }, (_, index) => ({
        text: `Review point ${index + 1}`,
        evidence: "src/file.ts",
      })),
    },
    "orchestrator"
  );

test("delivery gates refuse focus-required for a med-risk plan until three focus bullets exist, and a low-risk plan needs none", async () => {
  await withGates(async (s) => {
    await reviewedAndProved(s);

    await assert.rejects(gates(s), { reason: "focus-required" });

    await focus(s, "focus-short", 2);

    await assert.rejects(gates(s), { reason: "focus-required" });

    await focus(s, "focus-enough", 3);
    await gates(s);
  }, riskPlan("med"));

  await withGates(async (s) => {
    await reviewedAndProved(s);
    await gates(s);
  }, riskPlan("low"));
});

test("missing inspection rows refuse checks-required before a missing focus is reached", async () => {
  await withGates(
    async (s) => {
      await reviewedAndProved(s);

      await assert.rejects(gates(s), { reason: "checks-required" });

      await s.inspected();

      await assert.rejects(gates(s), { reason: "focus-required" });
    },
    riskPlan("med").replace(
      "- [SC1] Works (REQ-1 · check)",
      [
        "- [SC1] Works (REQ-1 · inspect)",
        "  - Review: artifact: src/file.ts; scenario: read the source; pass: it matches the outcome",
      ].join("\n")
    )
  );
});
