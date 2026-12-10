import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";

import { isRecord } from "../../../skills/dispatch/scripts/lib/json.ts";
import { readManifest } from "../../../skills/dispatch/scripts/lib/session.ts";
import { rejectionRequest } from "../../../skills/dispatch/scripts/toolkit/confirmations.ts";
import { deliveryReadiness } from "../../../skills/dispatch/scripts/toolkit/delivery-gates.ts";
import type { Finding } from "../../../skills/dispatch/scripts/toolkit/domain/types.ts";
import {
  appendRecords,
  currentHashes,
  foldLedger,
} from "../../../skills/dispatch/scripts/toolkit/ledger.ts";
import { present } from "../../../skills/dispatch/scripts/toolkit/narrow.ts";
import {
  checks as planChecks,
  loadPlan,
} from "../../../skills/dispatch/scripts/toolkit/plan-view.ts";
import { latest } from "../../../skills/dispatch/scripts/toolkit/records.ts";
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
  "- [SC1] Works",
  "  - Changes: src/file.ts",
  "  - Check: `node check`",
  "  - Evidence: check",
  "- [SC2] Also works",
  "  - Changes: src/file.ts",
  "  - Check: `node check2`",
  "  - Evidence: check",
  "## Verification Plan",
  "### Automated Tests",
  "- `node contract`",
].join("\n");

const INSPECT_PLAN = PLAN.replace(
  "  - Evidence: check",
  [
    "  - Evidence: inspect",
    "  - Review: artifact: src/file.ts; scenario: read the source; pass: it matches the outcome",
  ].join("\n")
);

const out = (stdout = "", exit = 0) => ({ exit, stdout, stderr: "" });

const treeOf = (commit: string) => commit.split("").toReversed().join("");

interface GitScript {
  head: string;
  /** The first-parent commits between the reviewed head and HEAD, oldest first. */
  chain: string[];
  ancestor: boolean;
  changed: Record<string, string[]>;
  headFault: boolean;
  calls: { argv: string[]; env: NodeJS.ProcessEnv | undefined }[];
}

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

    if (command === "rev-parse") {
      return out(`${treeOf(script.head)}\n`);
    }

    if (command === "write-tree") {
      return out(`${treeOf(script.head)}\n`);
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

  const sync = async (resolved?: string[]) => {
    await append("integrate", unique("synced"), {
      phase: "synced",
      from: BASE,
      to: CALLER,
      head: script.head,
      merge: MERGE,
      ...(resolved && { resolved }),
    });
    script.head = MERGE;
    script.chain.push(MERGE);
  };

  // A verification of the current head: the proof that the runtime gate reads.
  const verify = async (open: string[] = []) =>
    await append(
      "integrate",
      unique("verification"),
      {
        phase: "verification",
        cycle: 1,
        outcome: open.length ? "partial" : "no-op",
        head: script.head,
        reason: "fixture",
        open,
      },
      "orchestrator"
    );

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
    const tree = treeOf(script.head);

    const rows = planChecks(
      loadPlan(foldLedger(f.session), readManifest(f.session))
    ).filter(
      (c) => c.evidenceClass !== "review" && c.evidenceClass !== "inspect"
    );

    for (const check of rows) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential ledger appends keep one order
      await append("evidence", unique(`ev-${check.criterion}`), {
        criterion: check.criterion,
        commandDigest: check.commandDigest,
        tree,
        clean: true,
        before: tree,
        after: tree,
        exit: 0,
        path: `.state/evidence/${check.criterion}.json`,
      });
    }
  };

  const readiness = async (caller: "deliver" | "status" = "deliver") =>
    await deliveryReadiness(
      {
        session: f.session,
        manifest: readManifest(f.session),
        deps: f.deps,
      },
      foldLedger(f.session),
      path.join(f.session, ".state/worktrees/integration"),
      opened.seq,
      { caller }
    );

  return {
    f,
    script,
    append,
    round,
    roundDir,
    put,
    ruling,
    fix,
    sync,
    verify,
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
};

const REVIEW_BLOCK = { reason: "review-required", route: "review" };

const asBlock = (block: Awaited<ReturnType<Gates["readiness"]>>) => ({
  reason: block?.reason,
  route: block?.route,
});

// SECTION: gate order and outcomes

test("a reviewed, proved and verified session passes every gate for both callers", async () => {
  await withGates(async (s) => {
    await reviewedAndProved(s);

    assert.equal(await s.readiness("deliver"), null);

    await s.evidence();

    const before = s.fold().lastSeq;

    assert.equal(await s.readiness("status"), null);
    assert.equal(await s.readiness("deliver"), null);
    assert.equal(s.fold().lastSeq, before, "the predicate appends nothing");
  });
});

test("the predicate reads Git only through read-only commands", async () => {
  await withGates(async (s) => {
    s.round({ n: 1, head: REVIEWED });
    s.script.head = FIX;
    s.script.chain = [FIX];
    await s.fix(FIX);
    await s.verify();

    assert.equal(await s.readiness(), null);

    assert.ok(s.script.calls.length >= 3);

    // Every call is a lock-free read, or writes only a temp index (the tested tree).
    for (const { argv, env } of s.script.calls) {
      const tempIndex = env?.["GIT_INDEX_FILE"] !== undefined;

      assert.ok(
        tempIndex
          ? ["read-tree", "add", "write-tree"].includes(argv[1] ?? "")
          : ["rev-parse", "merge-base", "rev-list"].includes(argv[1] ?? "") &&
              env?.["GIT_OPTIONAL_LOCKS"] === "0",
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

    assert.deepEqual(asBlock(await s.readiness()), {
      reason: "verification-required",
      route: "review-settled",
    });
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
    await s.verify();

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

test("an open failed slot or an incomplete round blocks coverage-required", async () => {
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

    const missing = await s.readiness();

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
    assert.deepEqual(owed?.skeleton, {
      kind: "note",
      by: "orchestrator",
      key: `sync-review:${MERGE}:1`,
      data: { text: "" },
    });

    await s.append(
      "note",
      `sync-review:${MERGE}:1`,
      { text: "raised 0; confirmed 0; rejected none; mode inline" },
      "orchestrator"
    );

    assert.equal(await s.readiness(), null);
  });
});

test("a synced opening splits missing inspections from missing checks", async () => {
  await withGates(async (s) => {
    await reviewedAndProved(s);
    await s.sync();

    const unsynced = await s.readiness();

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

test("status alone routes an unsynced opening with missing criterion evidence to review-settled", async () => {
  await withGates(async (s) => {
    await reviewedAndProved(s);

    assert.equal(await s.readiness("deliver"), null);
    assert.deepEqual(await s.readiness("status"), {
      route: "review-settled",
    });

    await s.evidence();

    assert.equal(await s.readiness("status"), null);
  });
});

test("a missing proof routes to verification-pending when a re-check is open and to review-settled otherwise", async () => {
  await withGates(async (s) => {
    s.round({ n: 1, head: REVIEWED });

    assert.deepEqual(asBlock(await s.readiness()), {
      reason: "verification-required",
      route: "review-settled",
    });

    await s.verify();
    await s.recheck();

    assert.deepEqual(asBlock(await s.readiness()), {
      reason: "verification-required",
      route: "verification-pending",
    });
  });
});

test("an unaddressed late fix on a required path blocks until a ruling addresses it", async () => {
  await withGates(async (s) => {
    s.round({ n: 1, head: REVIEWED });
    await s.verify();
    await s.fix(FIX);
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
