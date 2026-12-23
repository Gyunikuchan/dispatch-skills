import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, test } from "node:test";

import { generateSkillHashes } from "../../../skills/dispatch/scripts/lib/integrity.ts";
import type { JsonObject } from "../../../skills/dispatch/scripts/lib/json.ts";
import { writeDb } from "../../../skills/dispatch/scripts/lib/session-db.ts";
import { readManifest } from "../../../skills/dispatch/scripts/lib/session.ts";
import type { Manifest } from "../../../skills/dispatch/scripts/lib/session.ts";
import { main } from "../../../skills/dispatch/scripts/toolkit/cli.ts";
import {
  actionContract,
  FLAG_GRAMMAR,
} from "../../../skills/dispatch/scripts/toolkit/contracts.ts";
import {
  HINT_MAX_BYTES,
  sessionInitHint,
  stepHint,
} from "../../../skills/dispatch/scripts/toolkit/hints.ts";
import type { HintView } from "../../../skills/dispatch/scripts/toolkit/hints.ts";
import { codingLaunchAt } from "../../../skills/dispatch/scripts/toolkit/host-config.ts";
import { appendRecords } from "../../../skills/dispatch/scripts/toolkit/ledger-append.ts";
import {
  currentHashes,
  foldLedger,
} from "../../../skills/dispatch/scripts/toolkit/ledger.ts";
import {
  taskSection,
  loadPlan,
} from "../../../skills/dispatch/scripts/toolkit/plan-view.ts";
import type {
  Hashes,
  LedgerRecord,
} from "../../../skills/dispatch/scripts/toolkit/records.ts";
import { defined } from "../../helpers/guards.ts";
import { mainWith } from "../../helpers/main-with.ts";
import { sessionFixture } from "./helpers/session.ts";

const SPEC_SOURCE =
  "# Spec\n\n> **Status:** draft\n\n## Requirements\n### REQ-1 — Behavior\n- Acceptance: works\n";

const PLAN_SOURCE = [
  "# Plan",
  "",
  "## Task Map",
  "| ID | Title | Outcome | Prerequisites | Criteria |",
  "| --- | --- | --- | --- | --- |",
  "| T1 | Task one | Works | none | SC1 |",
  "| T2 | Task two | Works | T1 | SC2 |",
  "",
  "## Proposed Changes",
  "### T1 — Task one",
  "#### [MODIFY] src/a.ts",
  "- Purpose: implement A.",
  "",
  "### T2 — Task two",
  "#### [MODIFY] src/b.ts",
  "- Purpose: implement B.",
  "",
  "## Success Criteria",
  "",
  "- [SC1] A works (REQ-1 · check)",
  "- [SC2] B works (REQ-1 · check)",
  "",
  "## Agent Details",
  "",
  "<details>",
  "<summary>Worker constraints, automated tests & design traceability</summary>",
  "",
  "### Checks & Seams",
  '- `node -e "process.exit(0)"`',
  "",
  "</details>",
  "",
].join("\n");

// SAFETY: quote is only present when non-empty; all other fields are required.
const rec = (
  seq: number,
  kind: string,
  data: JsonObject,
  by = "orchestrator",
  quote?: string
) =>
  // eslint-disable-next-line typescript/no-unsafe-type-assertion -- test restores the static fixture type the double was built with; the runtime shape is asserted below
  ({
    seq,
    kind,
    key: `${kind}:${seq}`,
    at: "2026-01-01T00:00:00.000Z",
    by,
    ...((quote ?? "").length > 0 && { quote }),
    data,
    // SAFETY: quote is only present when non-empty; all other fields are required.
  }) as LedgerRecord;

const makeFold = (...records: LedgerRecord[]) => ({
  records,
  lastSeq: records.at(-1)?.seq ?? 0,
});

const SPEC_HASH = `sha256:${"1".repeat(64)}`;
const DESIGN_HASH = `sha256:${"2".repeat(64)}`;
const PLAN_HASH = `sha256:${"3".repeat(64)}`;
const COMMIT_A = "a".repeat(40);
const COMMIT_B = "b".repeat(40);
const COMMIT_C = "c".repeat(40);

const baseHashes: Hashes = { spec: SPEC_HASH, plan: PLAN_HASH };
const designHashes: Hashes = { spec: SPEC_HASH, design: DESIGN_HASH };

const okResult = (value: unknown = {}, reason?: string) => ({
  ok: true,
  value,
  ...((reason ?? "").length > 0 && { reason }),
});

const checkResult = (tree: string, extra: JsonObject = {}) =>
  okResult({
    checks: [
      { tree, clean: true, before: tree, after: tree, exit: 0, ...extra },
    ],
  });

const NO_MANIFEST: Manifest = {
  schemaVersion: 1,
  folderName: "S",
  sessionId: "S",
  safeSessionId: "S",
  repositoryRoot: path.resolve("no-repository"),
  sessionTitle: "S",
  createdAt: "2026-01-01T00:00:00.000Z",
};

/** The hint of `action` under its contract's rule; a case with no candidate reads no manifest. */
const hintOf = ({
  action,
  result: { value, ...result },
  session = "S",
  manifest = NO_MANIFEST,
  codingLaunch = () => {},
  ...view
}: Pick<HintView, "fold" | "current" | "phases"> &
  Partial<HintView> & {
    action: string;
    result: { ok: boolean; reason?: string | undefined; value: unknown };
  }) =>
  stepHint(defined(actionContract(action)).hint, result, () => ({
    ...view,
    value,
    session,
    manifest,
    codingLaunch,
  }));

const openedIntegrate = (seq: number) =>
  rec(
    seq,
    "integrate",
    {
      phase: "opened",
      path: ".state/worktrees/integration",
      branch: "dispatch/test/integration",
      base: COMMIT_A,
      dest: { path: "/repo", branch: "main" },
    },
    "tool"
  );

test("every hint command names flags its action's grammar accepts", () => {
  const source = fs.readFileSync(
    path.join(
      import.meta.dirname,
      "../../../skills/dispatch/scripts/toolkit/hints.ts"
    ),
    "utf-8"
  );

  const commands = [
    ...source.matchAll(
      /— help [^—`'"]+ — (?<command>[a-z]+ [a-z]+ [^`'"\n]*)/gu
    ),
  ].flatMap((match) => {
    const command = String(match.groups?.["command"]);
    const action = command.split(" ").slice(0, 2).join(" ");

    return actionContract(action) === undefined ? [] : [{ action, command }];
  });

  assert.ok(commands.length >= 8, `found ${commands.length} hint commands`);

  for (const { action, command } of commands) {
    for (const match of command.matchAll(/--(?<flag>[a-z][a-z-]*)/gu)) {
      const flag = String(match.groups?.["flag"]);

      assert.ok(
        FLAG_GRAMMAR.get(flag)?.actions.includes(action) === true,
        `${action} does not accept --${flag}: ${command}`
      );
    }
  }
});

describe("stepHint review run rows", () => {
  const ROUND_DIRECTORY = ".state/reviews/plan-work.plan/round-1";
  const RULINGS_FILE = `${ROUND_DIRECTORY}/rulings.json`;
  const confirm = rec(2, "confirm", { spec: SPEC_HASH }, "user", "Confirmed");
  const planBind = rec(1, "bind", { spec: "s.spec.md", plan: "p.plan.md" });

  const designBind = rec(1, "bind", {
    spec: "s.spec.md",
    design: "d.design.md",
  });

  const reviewHint = (
    bind: LedgerRecord,
    value: JsonObject,
    current: Hashes = baseHashes,
    ...more: LedgerRecord[]
  ) =>
    hintOf({
      phases: {},
      fold: makeFold(bind, confirm, ...more),
      current,
      action: "review run",
      result: okResult({
        review: "plan-work.plan",
        round: 1,
        findingsCount: 0,
        stepBackDue: false,
        ...value,
      }),
    });

  const FIX_VALUES = "fix: proposed | alternative: <reason> if accepted";

  test("a step-back or findings round names the rulings file and the step-back row wins", () => {
    assert.equal(
      reviewHint(planBind, {
        findingsCount: 2,
        stepBackDue: true,
        rulingsFile: RULINGS_FILE,
      }),
      `Record step-back — help ruling — fill every ruling (${FIX_VALUES}) and the step-back ruling, then ledger append ${RULINGS_FILE} --session <session>`
    );
    assert.equal(
      reviewHint(planBind, {
        findingsCount: 0,
        stepBackDue: true,
        rulingsFile: RULINGS_FILE,
      }),
      `Record step-back — help ruling — fill every ruling (${FIX_VALUES}) and the step-back ruling, then ledger append ${RULINGS_FILE} --session <session>`
    );
    assert.equal(
      reviewHint(designBind, {
        findingsCount: 3,
        rulingsFile: RULINGS_FILE,
      }),
      `Adjudicate findings — help ruling — fill every ruling (${FIX_VALUES}), then ledger append ${RULINGS_FILE} --session <session>`
    );
  });

  test("a clean round points a plan bind to status and a design-only bind to user approval", () => {
    assert.equal(
      reviewHint(planBind, {}),
      "Review clean — help status show — status show --resume --session <session>"
    );

    // Before integration, with the plan's automated checks and a done task present, the review row still wins over the generic task rows.
    const approved = rec(
      3,
      "approval",
      { spec: SPEC_HASH, plan: PLAN_HASH },
      "user",
      "Approved"
    );

    const done = rec(
      5,
      "integrate",
      { phase: "done", task: "T1", commit: COMMIT_B },
      "tool"
    );

    assert.equal(
      reviewHint(planBind, {}, baseHashes, approved, openedIntegrate(4), done),
      "Review clean — help status show — status show --resume --session <session>"
    );

    assert.equal(
      reviewHint(designBind, {}, designHashes),
      "Review clean — help approval — present the design for user approval"
    );
  });

  test("an owed lite round replaces the clean hint and trails the findings and step-back hints", () => {
    const owedLite = { review: "plan-work.plan", round: 1 };

    const skipped =
      'Fix-review-lite owed — help brief fix-review-lite — skip a text-only round: brief fix-review-lite --skip --reason "<reason>" --session <session> --host <platform>; owed plan-work.plan round 1';

    for (const bind of [planBind, designBind]) {
      const hint = reviewHint(bind, { owedLite });
      assert.equal(hint, skipped);
      assert.ok(Buffer.byteLength(hint ?? "", "utf-8") <= HINT_MAX_BYTES);
    }

    // The longest review name the hint must hold whole is 40 bytes.
    const longest = reviewHint(planBind, {
      owedLite: { review: "x".repeat(40), round: 12 },
    });

    assert.ok(Buffer.byteLength(longest ?? "", "utf-8") <= HINT_MAX_BYTES);
    assert.ok(
      (longest ?? "").endsWith(`owed ${"x".repeat(40)} round 12`),
      longest
    );

    const owedNote = "; owed fix-review-lite note: plan-work.plan round 1";

    // A short rulings path stays and the owed round trails the adjudication text.
    assert.equal(
      reviewHint(planBind, {
        owedLite,
        findingsCount: 2,
        rulingsFile: "rulings.json",
      }),
      `Adjudicate findings — help ruling — fill every ruling (${FIX_VALUES}), then ledger append rulings.json --session <session>${owedNote}`
    );

    // A path that overflows the bound falls back to the placeholder and still names the owed round.
    for (const value of [
      { findingsCount: 2 },
      { findingsCount: 0, stepBackDue: true },
    ]) {
      const hint = reviewHint(planBind, {
        owedLite,
        ...value,
        rulingsFile: RULINGS_FILE,
      });

      assert.ok(Buffer.byteLength(hint ?? "", "utf-8") <= HINT_MAX_BYTES);
      assert.ok(
        (hint ?? "").endsWith(
          `ledger append <rulingsFile> --session <session>${owedNote}`
        )
      );
    }

    // A long review name is clipped, never the owed round, on both branches.
    for (const review of [
      "plan-diagnostics-triage-fixes.plan",
      "x".repeat(300),
    ]) {
      for (const value of [
        { findingsCount: 2 },
        { findingsCount: 0, stepBackDue: true },
      ]) {
        const hint =
          reviewHint(planBind, {
            owedLite: { review, round: 12 },
            ...value,
            rulingsFile: RULINGS_FILE,
          }) ?? "";

        assert.ok(Buffer.byteLength(hint, "utf-8") <= HINT_MAX_BYTES);
        // The name keeps its prefix; only a name that overflows ends in an ellipsis.
        assert.ok(
          hint.includes(
            `ledger append <rulingsFile> --session <session>; owed fix-review-lite note: ${review.slice(0, 5)}`
          )
        );
        assert.ok(
          hint.endsWith(
            review.length > 40 || value.stepBackDue === true
              ? "… round 12"
              : `${review} round 12`
          )
        );
      }
    }

    // A short rulings path stays and only a long review name is clipped.
    const kept =
      reviewHint(planBind, {
        owedLite: { review: "y".repeat(41), round: 12 },
        findingsCount: 2,
        rulingsFile: "rulings.json",
      }) ?? "";

    assert.ok(Buffer.byteLength(kept, "utf-8") <= HINT_MAX_BYTES);
    assert.ok(
      kept.includes(
        "ledger append rulings.json --session <session>; owed fix-review-lite note: yyyy"
      )
    );
    assert.ok(kept.endsWith("… round 12"));

    // Newlines in the review name never break the one-line hint.
    assert.ok(
      reviewHint(planBind, {
        owedLite: { review: "a\nb\r\nc", round: 1 },
        findingsCount: 2,
        rulingsFile: "rulings.json",
      })?.endsWith("; owed fix-review-lite note: a b c round 1") === true
    );

    assert.equal(
      reviewHint(planBind, {
        findingsCount: 0,
        stepBackDue: true,
        rulingsFile: RULINGS_FILE,
      }),
      `Record step-back — help ruling — fill every ruling (${FIX_VALUES}) and the step-back ruling, then ledger append ${RULINGS_FILE} --session <session>`
    );

    // A malformed owed value never replaces the review hint.
    assert.equal(
      reviewHint(planBind, { owedLite: "round 1" }),
      "Review clean — help status show — status show --resume --session <session>"
    );
    assert.equal(reviewHint(planBind, { owedLite, skipped: true }), undefined);
  });

  test("skipped, failed and native-pending review results get no hint", () => {
    const value = {
      findingsCount: 2,
      stepBackDue: true,
      rulingsFile: RULINGS_FILE,
    };

    assert.equal(reviewHint(planBind, { ...value, skipped: true }), undefined);

    for (const result of [
      { ok: false, reason: "review-failed", value },
      { ok: true, reason: "native-pending", value },
    ]) {
      assert.equal(
        hintOf({
          phases: {},
          fold: makeFold(planBind, confirm),
          current: baseHashes,
          action: "review run",
          result,
        }),
        undefined,
        result.reason
      );
    }
  });

  test("an open escalation or an unapproved level suppresses the review row", () => {
    const value = { findingsCount: 1, rulingsFile: RULINGS_FILE };

    assert.equal(
      reviewHint(
        planBind,
        value,
        baseHashes,
        rec(3, "escalation", { id: "E1", state: "open", summary: "Decide" })
      ),
      undefined
    );
    assert.equal(
      reviewHint(
        planBind,
        value,
        baseHashes,
        rec(3, "level", { level: "xhigh" }, "orchestrator")
      ),
      undefined
    );
  });

  test("a rulings path that overflows the hint bound or holds unsafe characters falls back to the placeholder", () => {
    const expected = `Adjudicate findings — help ruling — fill every ruling (${FIX_VALUES}), then ledger append <rulingsFile> --session <session>`;

    for (const rulingsFile of [
      `.state/reviews/${"x".repeat(240)}/round-1/rulings.json`,
      ".state/reviews/plan work/round-1/rulings.json",
    ]) {
      const hint = reviewHint(planBind, { findingsCount: 1, rulingsFile });
      assert.equal(hint, expected);
      assert.ok(Buffer.byteLength(hint ?? "", "utf-8") <= HINT_MAX_BYTES);
    }
  });
});

const LAND = (task: string) =>
  `Land ${task} — help worktree land — worktree land ${task} --session <session>`;

type Row = readonly [kind: string, data: JsonObject, by?: string];

const finished = (task: string, commit: string): Row => [
  "writer",
  { phase: "finished", task, launch: 1, candidate: commit },
];

const edit = (
  artifact: "spec" | "plan",
  hash: string | null | undefined,
  affects: string[]
): Row => [
  "edit",
  {
    artifact,
    before: hash ?? null,
    after: hash ?? null,
    class: "non-intent",
    affects,
    rationale: "Clarify",
    diffRef: "d",
  },
  "orchestrator",
];

/** An approved session whose integration is open and whose tasks each have a finished candidate, `second` before `T1`. */
const landing = async (plan = PLAN_SOURCE, second = "T2") => {
  const f = sessionFixture({ memory: true });
  const paths = { spec: "s.spec.md", plan: "p.plan.md" };
  f.artifact(paths.spec, SPEC_SOURCE);
  f.artifact(paths.plan, plan);

  const manifest = readManifest(f.session);
  const hashes = () => currentHashes(f.root, paths);
  const fold = () => foldLedger(f.session);

  const append = async (...rows: Row[]) => {
    const { lastSeq } = fold();

    await appendRecords(
      f.session,
      rows.map(([kind, data, by = "tool"], index) => ({
        kind,
        by,
        key: `${kind}-${lastSeq + index + 1}`,
        ...(by === "user" && { quote: "Yes" }),
        data,
      })),
      f.deps
    );
  };

  const launched = (task: string, launch = 1): Row => [
    "writer",
    {
      phase: "launched",
      task,
      path: `.state/worktrees/${task}-${launch}`,
      base: {
        commit: COMMIT_A,
        taskSection: taskSection(loadPlan(fold(), manifest), task),
        seq: fold().lastSeq,
      },
    },
  ];

  await append(
    ["bind", paths, "orchestrator"],
    ["confirm", { spec: hashes().spec ?? null }, "user"],
    ["approval", { ...hashes() }, "user"],
    ["level", { level: "low" }, "orchestrator"],
    [
      "integrate",
      {
        phase: "opened",
        path: ".state/worktrees/integration",
        branch: "dispatch/test/integration",
        base: COMMIT_A,
        dest: { path: f.root, branch: "main" },
      },
    ]
  );
  await append(launched("T1"), launched(second));
  await append(finished(second, COMMIT_C), finished("T1", COMMIT_B));

  return {
    append,
    artifact: f.artifact,
    cleanup: f.cleanup,
    hashes,
    launched,
    command: loadPlan(fold(), manifest).checks[0],
    hint: (action = "status show", result = okResult()) =>
      hintOf({
        phases: {},
        fold: fold(),
        current: hashes(),
        action,
        result,
        session: f.session,
        manifest,
      }),
  };
};

/** `landing` with `T1` landed at `COMMIT_B`, so only a proven tree offers `T2`. */
const landed = async (plan?: string) => {
  const l = await landing(plan);
  await l.append([
    "integrate",
    { phase: "done", task: "T1", commit: COMMIT_B },
  ]);

  return {
    ...l,
    evidence: async (extra: JsonObject = {}) => {
      await l.append([
        "evidence",
        {
          command: defined(l.command),
          tree: COMMIT_B,
          clean: true,
          before: COMMIT_B,
          after: COMMIT_B,
          exit: 0,
          path: ".state/evidence/ev.json",
          ...extra,
        },
      ]);
    },
  };
};

describe("stepHint state machine and router hint envelope", () => {
  test("a report on a landed delivery points to cleanup until one fact holds the session up", () => {
    const step = (seq: number, data: JsonObject) =>
      rec(seq, "integrate", data, "tool");

    const noopAt = (seq: number) =>
      step(seq, {
        phase: "delivered",
        dest: { path: "/repo", branch: "main" },
        from: COMMIT_B,
        source: COMMIT_B,
        noop: true,
      });

    const base = {
      bind: rec(1, "bind", { spec: "s.spec.md", plan: "p.plan.md" }),
      confirm: rec(2, "confirm", { spec: SPEC_HASH }, "user", "Confirmed"),
      approval: rec(
        3,
        "approval",
        { spec: SPEC_HASH, plan: PLAN_HASH },
        "user",
        "Approved"
      ),
      opened: openedIntegrate(4),
      delivered: noopAt(5),
    };

    const written = step(5, {
      phase: "delivered",
      dest: { path: "/repo", branch: "main" },
      from: COMMIT_A,
      source: COMMIT_B,
    });

    const committed = step(6, {
      phase: "committed",
      commit: COMMIT_C,
      source: COMMIT_B,
    });

    const syncing = (seq: number) =>
      step(seq, {
        phase: "sync-started",
        from: COMMIT_A,
        to: COMMIT_B,
        head: COMMIT_C,
      });

    const synced = step(6, {
      phase: "synced",
      from: COMMIT_A,
      to: COMMIT_B,
      head: COMMIT_C,
      merge: COMMIT_C,
    });

    const escalation = (seq: number, state: string) =>
      rec(seq, "escalation", { id: "E1", state, summary: "Need decision" });

    const report = ({
      changed = {},
      more = [],
      current = baseHashes,
      result = okResult(),
    }: {
      changed?: Partial<Record<keyof typeof base, LedgerRecord | null>>;
      more?: LedgerRecord[];
      current?: Hashes;
      result?: ReturnType<typeof okResult>;
    }) =>
      hintOf({
        phases: {},
        fold: makeFold(
          ...Object.values({ ...base, ...changed })
            .filter((row) => row !== null)
            .concat(more)
        ),
        current,
        action: "report complete",
        result,
      });

    const cleanup =
      "Clean up worktrees — help worktree cleanup — worktree cleanup --session <session>";

    for (const [name, change] of Object.entries({
      "a no-op delivery": {},
      "a delivery with its commit": {
        changed: { delivered: written },
        more: [committed],
      },
      "a delivery after a completed caller sync": {
        changed: { delivered: null },
        more: [syncing(5), synced, noopAt(7)],
      },
      "a resolved escalation": {
        more: [escalation(6, "open"), escalation(7, "resolved")],
      },
    })) {
      assert.equal(report(change), cleanup, name);
    }

    for (const [name, change] of Object.entries({
      "a failed call": { result: { ...okResult(), ok: false } },
      "a wait for a native slot": { result: okResult({}, "native-pending") },
      "an open escalation": { more: [escalation(6, "open")] },
      "an extreme level that no user chose": {
        more: [rec(6, "level", { level: "xhigh" })],
      },
      "no bind": { changed: { bind: null } },
      "no approval": { changed: { approval: null } },
      "a plan that changed after its approval": {
        current: { spec: SPEC_HASH, plan: `sha256:${"8".repeat(64)}` },
      },
      "a closed session": {
        more: [step(6, { phase: "closed", reason: "done" })],
      },
      "a pick that stopped on a conflict": {
        more: [
          step(6, { phase: "started", task: "T2", candidate: COMMIT_C }),
          step(7, { phase: "conflict", task: "T2", paths: ["src/b.ts"] }),
        ],
      },
      "a caller sync that has not finished": { more: [syncing(6)] },
      "a written delivery without its commit": {
        changed: { delivered: written },
      },
    })) {
      assert.equal(report(change), undefined, name);
    }
  });

  test("a fresh bind asks for a review once a level and the confirmed spec exist, until an approval or a ruling follows", () => {
    const level = rec(0, "level", { level: "medium" });
    const confirm = rec(1, "confirm", { spec: SPEC_HASH }, "user", "Confirmed");

    const designBind = rec(2, "bind", {
      spec: "s.spec.md",
      design: "d.design.md",
    });

    // Missing level record yields undefined
    assert.equal(
      hintOf({
        phases: {},
        fold: makeFold(confirm, designBind),
        current: designHashes,
        action: "ledger append",
        result: okResult({ seq: 2, deduped: false }),
      }),
      undefined
    );

    // Design bind after level fires review run with --session, --host, and [--pins <pins>]
    assert.equal(
      hintOf({
        phases: {},
        fold: makeFold(level, confirm, designBind),
        current: designHashes,
        action: "ledger append",
        result: okResult({ seq: 2, deduped: false }),
      }),
      "Run review — help review run — review run d.design.md --session <session> --host <platform> [--pins <pins>]"
    );

    // An unconfirmed spec, or one that changed after its confirmation, asks for no review.
    for (const [rows, current] of [
      [[level, designBind], designHashes],
      [
        [level, confirm, designBind],
        { ...designHashes, spec: `sha256:${"9".repeat(64)}` },
      ],
    ] as const) {
      assert.equal(
        hintOf({
          phases: {},
          fold: makeFold(...rows),
          current,
          action: "ledger append",
          result: okResult({ seq: 2, deduped: false }),
        }),
        undefined
      );
    }

    // Unsafe characters or >240-byte path substitute <artifact> keeping required flags intact
    const longTarget = `plans/${"x".repeat(240)}.plan.md`;

    for (const unsafeTarget of [
      "-draft.plan.md",
      "plans/my plan.plan.md",
      "$HOME/p.plan.md",
      "$(id).plan.md",
      "a;b.plan.md",
      'a"b.plan.md',
      "a\nb.plan.md",
      longTarget,
    ]) {
      const hint = hintOf({
        phases: {},
        fold: makeFold(
          level,
          confirm,
          rec(2, "bind", { spec: "s.spec.md", plan: unsafeTarget })
        ),
        current: baseHashes,
        action: "ledger append",
        result: okResult({ seq: 2, deduped: false }),
      });

      assert.equal(
        hint,
        "Run review — help review run — review run <artifact> --session <session> --host <platform> [--pins <pins>]"
      );
      assert.ok(Buffer.byteLength(hint, "utf-8") <= HINT_MAX_BYTES);
      assert.ok(
        hint.includes("--session <session> --host <platform> [--pins <pins>]")
      );
    }

    // Deduplicated bind yields undefined
    assert.equal(
      hintOf({
        phases: {},
        fold: makeFold(level, confirm, designBind),
        current: designHashes,
        action: "ledger append",
        result: okResult({ seq: 2, deduped: true }),
      }),
      undefined
    );

    // Spec-only bind yields undefined
    const specBind = rec(2, "bind", { spec: "s.spec.md" });
    assert.equal(
      hintOf({
        phases: {},
        fold: makeFold(level, confirm, specBind),
        current: { spec: SPEC_HASH },
        action: "ledger append",
        result: okResult({ seq: 2, deduped: false }),
      }),
      undefined
    );

    // Non-ledger-append action on bind yields undefined
    assert.equal(
      hintOf({
        phases: {},
        fold: makeFold(level, confirm, designBind),
        current: designHashes,
        action: "status show",
        result: okResult(),
      }),
      undefined
    );

    // Design approved, then plan bound asks for a review of the plan
    const designApproval = rec(
      3,
      "approval",
      { spec: SPEC_HASH, design: DESIGN_HASH },
      "user",
      "Design approved"
    );

    const planBind = rec(4, "bind", {
      spec: "s.spec.md",
      design: "d.design.md",
      plan: "p.plan.md",
    });

    assert.equal(
      hintOf({
        phases: {},
        fold: makeFold(level, confirm, designBind, designApproval, planBind),
        current: { ...designHashes, plan: PLAN_HASH },
        action: "ledger append",
        result: okResult({ seq: 4, deduped: false }),
      }),
      "Run review — help review run — review run p.plan.md --session <session> --host <platform> [--pins <pins>]"
    );

    // Re-bind after ruling asks for a review of the newly bound artifact
    const ruling = rec(3, "ruling", {
      subject: "review:plan-p.plan:R1-F001",
      ruling: "accepted",
      rationale: "Fixed",
    });

    const rebind = rec(4, "bind", { spec: "s.spec.md", plan: "p.plan.md" });
    assert.equal(
      hintOf({
        phases: {},
        fold: makeFold(level, confirm, designBind, ruling, rebind),
        current: baseHashes,
        action: "ledger append",
        result: okResult({ seq: 4, deduped: false }),
      }),
      "Run review — help review run — review run p.plan.md --session <session> --host <platform> [--pins <pins>]"
    );

    // Approval or ruling with seq > at(-1).seq blocks the review hint
    const laterRuling = rec(5, "ruling", {
      subject: "review:plan-p.plan:R1-F001",
      ruling: "accepted",
      rationale: "Fixed",
    });

    assert.equal(
      hintOf({
        phases: {},
        fold: makeFold(level, confirm, rebind, laterRuling),
        current: baseHashes,
        action: "ledger append",
        result: okResult({ seq: 4, deduped: false }),
      }),
      undefined
    );

    // Seeded increment session: bind + level + confirm (or status show) yields undefined
    const seededBind = rec(1, "bind", {
      spec: "s.spec.md",
      design: "d.design.md",
    });

    const seededLevel = rec(2, "level", { level: "medium" });

    const seededConfirm = rec(
      3,
      "confirm",
      { spec: SPEC_HASH },
      "user",
      "Confirmed"
    );

    assert.equal(
      hintOf({
        phases: {},
        fold: makeFold(seededBind, seededLevel, seededConfirm),
        current: designHashes,
        action: "ledger append",
        result: okResult({ seq: 3, deduped: false }),
      }),
      undefined
    );
    assert.equal(
      hintOf({
        phases: {},
        fold: makeFold(seededBind, seededLevel, seededConfirm),
        current: designHashes,
        action: "status show",
        result: okResult(),
      }),
      undefined
    );
  });

  test("a zero plan-review target at the selected level needs no approval for a hint", () => {
    const planBind = rec(1, "bind", { spec: "s.spec.md", plan: "p.plan.md" });
    const confirm = rec(2, "confirm", { spec: SPEC_HASH }, "user", "Confirmed");

    const hint = (
      level: string,
      phases: Parameters<typeof hintOf>[0]["phases"]
    ) =>
      hintOf({
        phases,
        fold: makeFold(
          planBind,
          confirm,
          rec(3, "level", { level }),
          openedIntegrate(4)
        ),
        current: baseHashes,
        action: "worktree deliver",
        result: okResult({ committed: true }),
        session: "S",
      });

    const lowZero = { "plan-review": { targets: { low: 0 } } };

    assert.equal(
      hint("low", lowZero),
      "Complete report — help report complete — report complete --session <session>"
    );
    assert.equal(hint("medium", lowZero), undefined);
    assert.equal(hint("low", {}), undefined);
  });

  type Landing = Awaited<ReturnType<typeof landing>>;

  const candidates: {
    name: string;
    change: (l: Landing) => Promise<void> | void;
    hint: string | undefined;
  }[] = [
    {
      name: "two finished candidates land in finish order",
      change: () => {},
      hint: LAND("T2"),
    },
    {
      name: "an abandoned integration leaves the other candidate",
      change: async (l) => {
        await l.append([
          "integrate",
          {
            phase: "abandoned",
            task: "T2",
            candidate: COMMIT_C,
            reason: "wrong approach",
          },
        ]);
      },
      hint: LAND("T1"),
    },
    {
      name: "a relaunch that still runs replaces the finished candidate of its task",
      change: async (l) => {
        await l.append(l.launched("T2", 2));
      },
      hint: LAND("T1"),
    },
    {
      name: "a re-approved plan that changed one task makes its candidate stale",
      change: async (l) => {
        l.artifact("p.plan.md", PLAN_SOURCE.replace("implement B", "redo B"));
        await l.append(["approval", { ...l.hashes() }, "user"]);
      },
      hint: LAND("T1"),
    },
    {
      name: "a spec edit makes the candidates of the tasks it affects stale",
      change: async (l) => {
        await l.append(edit("spec", l.hashes().spec, ["T2"]));
      },
      hint: LAND("T1"),
    },
    {
      name: "a plan edit that names no task makes every candidate stale",
      change: async (l) => {
        await l.append(edit("plan", l.hashes().plan, []));
      },
      hint: undefined,
    },
    {
      name: "a plan that changed after its approval names no candidate",
      change: (l) => {
        l.artifact("p.plan.md", `${PLAN_SOURCE}\nMore.\n`);
      },
      hint: undefined,
    },
  ];

  for (const { name, change, hint } of candidates) {
    test(`land hint: ${name}`, async () => {
      const l = await landing();

      try {
        await change(l);
        assert.equal(l.hint(), hint);
      } finally {
        l.cleanup();
      }
    });
  }

  test("after a landed task, the next candidate waits for a pass of the plan command on the live tree", async () => {
    const l = await landed();
    const other = "d".repeat(40);

    const check = (...args: Parameters<typeof checkResult>) =>
      l.hint("check run", checkResult(...args));

    try {
      assert.equal(check(COMMIT_B), undefined, "no evidence");

      for (const extra of [
        { exit: 1 },
        { clean: false },
        { after: COMMIT_C },
        { tree: other, before: other, after: other },
      ]) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- each record is judged before the next one
        await l.evidence(extra);
        assert.equal(check(COMMIT_B), undefined, JSON.stringify(extra));
      }

      await l.evidence();
      assert.equal(check(COMMIT_B), LAND("T2"));

      // The same pass proves nothing about another tree, an unclean run or a call that ran no check.
      assert.equal(check(COMMIT_C), undefined);
      assert.equal(check(COMMIT_B, { clean: false }), undefined);
      assert.equal(check(COMMIT_B, { after: COMMIT_C }), undefined);
      assert.equal(l.hint(), undefined);

      // `worktree land` carries its check run under `check`.
      const land = (tree: string) =>
        l.hint(
          "worktree land",
          okResult({ task: "T1", check: checkResult(tree).value })
        );

      assert.equal(land(COMMIT_B), LAND("T2"));
      assert.equal(land(other), undefined);
      assert.equal(l.hint("worktree land"), undefined);
    } finally {
      l.cleanup();
    }
  });

  test("a fix or a caller sync after the pass asks for a new pass on the same tree", async () => {
    const l = await landed();
    const check = () => l.hint("check run", checkResult(COMMIT_B));

    try {
      await l.evidence();
      assert.equal(check(), LAND("T2"));

      for (const data of [
        { phase: "fix", commit: COMMIT_B, reason: "Repair" },
        {
          phase: "synced",
          from: COMMIT_A,
          to: COMMIT_C,
          head: COMMIT_B,
          merge: COMMIT_B,
        },
      ]) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- each commit follows the pass before it
        await l.append(["integrate", data]);
        assert.equal(check(), undefined, data.phase);
        // oxlint-disable-next-line eslint/no-await-in-loop -- the new pass follows that commit
        await l.evidence();
        assert.equal(check(), LAND("T2"), data.phase);
      }
    } finally {
      l.cleanup();
    }
  });

  test("every plan command needs its pass, and a plan with no command needs none", async () => {
    const command = '- `node -e "process.exit(0)"`';

    const two = await landed(
      PLAN_SOURCE.replace(command, `${command}\n- \`node --version\``)
    );

    try {
      await two.evidence();
      assert.equal(two.hint("check run", checkResult(COMMIT_B)), undefined);

      await two.evidence({ command: "node --version" });
      assert.equal(two.hint("check run", checkResult(COMMIT_B)), LAND("T2"));
    } finally {
      two.cleanup();
    }

    const none = await landed(
      PLAN_SOURCE.replace(
        command,
        "- None: every criterion is reviewed."
      ).replaceAll("· check", "· review")
    );

    try {
      assert.equal(none.hint("worktree land"), LAND("T2"));
    } finally {
      none.cleanup();
    }
  });

  test("a landing hint for an overlong task ID stays one line within the byte bound", async () => {
    const longTask = `T${"1".repeat(220)}`;
    const l = await landing(PLAN_SOURCE.replaceAll("T2", longTask), longTask);

    try {
      const clipped = defined(l.hint());

      assert.ok(clipped.startsWith("Land T111"));
      assert.ok(Buffer.byteLength(clipped, "utf-8") <= HINT_MAX_BYTES);
      assert.ok(!/[\r\n]/u.test(clipped));
    } finally {
      l.cleanup();
    }
  });

  test("the router omits the hint of a no-hint action and of a session whose ledger is corrupt", async () => {
    const f = sessionFixture({ memory: true });

    try {
      const skill = path.join(f.root, "skill");
      fs.mkdirSync(skill);
      fs.writeFileSync(path.join(skill, "SKILL.md"), "test");
      fs.writeFileSync(
        path.join(skill, "skill-hashes.json"),
        JSON.stringify(generateSkillHashes(skill))
      );
      fs.writeFileSync(
        path.join(skill, "config.jsonc"),
        JSON.stringify({
          reasoning: {
            codex: { targets: [{ low: { model: "reader" } }] },
          },
          coding: { codex: { medium: { model: "writer" } } },
          utility: {
            codex: { model: "explorer", "context-limit": 300_000 },
          },
        })
      );

      // Successful review run via router (no handler-supplied reason -> router sets complete) omits hint
      assert.equal(actionContract("status show")?.hint, undefined);
      f.lines.length = 0;
      assert.equal(
        await mainWith(
          [
            "review",
            "run",
            "worktree",
            "--session",
            f.session,
            "--host",
            "codex",
          ],
          {
            ...f.deps,
            // eslint-disable-next-line typescript/promise-function-async -- mock returns a Promise; async would require a no-op await
            handler: () =>
              Promise.resolve({
                ok: true,
                summary: "clean",
                value: { skipped: true },
                exit: 0,
              }),
          }
        ),
        0
      );
      assert.equal(f.output().reason, "complete");
      assert.equal("hint" in f.output(), false);

      // Post-bind ledger append after level selection emits hint
      f.artifact("s.spec.md", SPEC_SOURCE);
      f.artifact("p.plan.md", PLAN_SOURCE);

      const specHash = defined(
        currentHashes(f.root, { spec: "s.spec.md" }).spec
      );

      await appendRecords(
        f.session,
        {
          kind: "level",
          by: "orchestrator",
          key: "level",
          data: { level: "medium" },
        },
        f.deps
      );
      await appendRecords(
        f.session,
        {
          kind: "confirm",
          by: "user",
          key: "confirm",
          quote: "Confirmed",
          data: { spec: specHash },
        },
        f.deps
      );

      const bindFile = f.artifact(
        "bind.json",
        JSON.stringify({
          kind: "bind",
          by: "orchestrator",
          key: "bind-plan",
          data: { spec: "s.spec.md", plan: "p.plan.md" },
        })
      );

      f.lines.length = 0;
      assert.equal(
        await mainWith(
          ["ledger", "append", bindFile, "--session", f.session],
          f.deps
        ),
        0
      );
      assert.equal(
        // oxlint-disable-next-line anti-slop/require-safety-comment-for-type-assertion -- test fixture establishes this shape before the assertion
        (f.output() as { hint?: string }).hint,
        "Run review — help review run — review run p.plan.md --session <session> --host <platform> [--pins <pins>]"
      );

      // The same post-bind state gives the read-only actions no hint: `hint: false` skips the fold and `currentHashes` before they run.
      for (const argv of [
        ["ledger", "query"],
        ["brief", "explorer", "--host", "codex"],
        ["doctor", "run", "--host", "codex"],
      ]) {
        f.lines.length = 0;
        assert.equal(
          // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits observe one output line at a time
          await mainWith([...argv, "--session", f.session], {
            ...f.deps,
            // eslint-disable-next-line typescript/promise-function-async -- mock returns a Promise; async would require a no-op await
            handler: () =>
              Promise.resolve({
                ok: true,
                summary: "done",
                value: {},
                exit: 0,
              }),
          }),
          0,
          argv.join(" ")
        );
        assert.equal(f.output().ok, true, argv.join(" "));
        assert.equal("hint" in f.output(), false, argv.join(" "));
      }

      // Corrupt ledger + explicit --level on doctor run still succeeds (fail-open hint omission); excluded actions also omit without folding
      writeDb(f.session, (tx) => {
        tx.prepare(
          "INSERT INTO ledger(seq, kind, key, by, at, record) VALUES (99, 'note', 'bad', 'tool', 'x', 'not json')"
        ).run();
      });
      f.lines.length = 0;
      assert.equal(
        await mainWith(
          [
            "doctor",
            "run",
            "--session",
            f.session,
            "--host",
            "codex",
            "--level",
            "medium",
          ],
          {
            ...f.deps,
            skillRoot: skill,
          }
        ),
        0
      );
      assert.equal(f.output().ok, true);
      assert.equal("hint" in f.output(), false);
    } finally {
      f.cleanup();
    }
  });
});

describe("stepHint intake, approval, worktree and delivery rows", () => {
  const SCOPE_ROUND =
    'Scope Round — help brief explorer — brief explorer --objective "<objective>" --questions "<questions>" --output-path <path> --session <session> --host <platform>';

  const confirm = rec(
    1,
    "confirm",
    { spec: SPEC_HASH },
    "user",
    "Confirmed the spec"
  );

  const planBind = rec(2, "bind", { spec: "s.spec.md", plan: "p.plan.md" });

  const designBind = rec(2, "bind", {
    spec: "s.spec.md",
    design: "d.design.md",
  });

  const planApproval = rec(
    3,
    "approval",
    { spec: SPEC_HASH, plan: PLAN_HASH },
    "user",
    "Approved"
  );

  const designApproval = rec(
    3,
    "approval",
    { spec: SPEC_HASH, design: DESIGN_HASH },
    "user",
    "Approved"
  );

  const sessionPath = path.resolve("hint-session");
  const briefFile = path.join(sessionPath, ".state", "briefs", "writer-T1.md");

  const append = (
    fold: ReturnType<typeof makeFold>,
    current: Hashes = baseHashes,
    value: unknown = {}
  ) =>
    hintOf({
      phases: {},
      fold,
      current,
      action: "ledger append",
      result: okResult(value),
    });

  test("a new confirm with no bind points to the Scope Round", () => {
    assert.equal(append(makeFold(confirm)), SCOPE_ROUND);
    assert.equal(append(makeFold(confirm), { spec: null }), SCOPE_ROUND);
  });

  const lintRun = (
    fold: ReturnType<typeof makeFold>,
    value: unknown,
    current: Hashes = baseHashes
  ) =>
    hintOf({
      phases: {},
      fold,
      current,
      action: "lint run",
      result: okResult(value),
    });

  test("a new lint run --confirm with no bind points to the Scope Round", () => {
    assert.equal(
      lintRun(makeFold(confirm), { confirm: { seq: 1, deduped: false } }),
      SCOPE_ROUND
    );
  });

  test("a lint run hint is absent for a deduped confirm, a bind or a run without a confirm step", () => {
    assert.equal(
      lintRun(makeFold(confirm), { confirm: { seq: 1, deduped: true } }),
      undefined
    );
    assert.equal(
      lintRun(makeFold(confirm, planBind), {
        confirm: { seq: 1, deduped: false },
      }),
      undefined
    );
    // A plain lint run after a user confirm with no bind records no confirm of its own.
    assert.equal(lintRun(makeFold(confirm), { kind: "spec" }), undefined);
  });

  test("a confirm hint is absent for a deduped append, an older confirm, a bind, an open escalation or an unapproved extreme level", () => {
    assert.equal(
      append(makeFold(confirm), baseHashes, { deduped: true }),
      undefined
    );
    assert.equal(
      append(makeFold(confirm, rec(2, "note", { text: "later" }))),
      undefined
    );
    assert.equal(append(makeFold(confirm, planBind)), undefined);
    assert.equal(
      append(
        makeFold(
          confirm,
          rec(2, "escalation", { id: "E1", state: "open", summary: "Ask" })
        )
      ),
      undefined
    );
    assert.equal(
      append(makeFold(rec(1, "level", { level: "xhigh" }), confirm)),
      undefined
    );
  });

  test("an approval of a bound plan points to the writer worktree with a brief", () => {
    assert.equal(
      append(makeFold(confirm, planBind, planApproval)),
      "Start writer — help worktree create — worktree create <task> --brief --host <platform> --session <session>"
    );
  });

  test("an approval of a design with no plan points to the resume status", () => {
    assert.equal(
      append(makeFold(confirm, designBind, designApproval), designHashes),
      "Seed increments — help status show — status show --resume --session <session>"
    );
  });

  test("an approval hint is absent without a bind, with a stale approval or with a later non-approval record", () => {
    assert.equal(append(makeFold(confirm, planApproval)), undefined);
    assert.equal(
      append(makeFold(confirm, planBind, planApproval), {
        spec: SPEC_HASH,
        plan: `sha256:${"9".repeat(64)}`,
      }),
      undefined
    );
    assert.equal(
      append(
        makeFold(confirm, planBind, planApproval, rec(4, "note", { text: "x" }))
      ),
      undefined
    );
    assert.equal(
      append(
        makeFold(
          confirm,
          planBind,
          planApproval,
          rec(4, "escalation", { id: "E1", state: "open", summary: "Ask" })
        )
      ),
      undefined
    );
  });

  const afterCreate = makeFold(
    confirm,
    planBind,
    planApproval,
    openedIntegrate(4)
  );

  const createHint = (value: unknown, session?: string) =>
    hintOf({
      phases: {},
      fold: afterCreate,
      current: baseHashes,
      action: "worktree create",
      result: okResult(value),
      ...(session !== undefined && { session }),
    });

  test("a worktree without a brief points to brief render for its task", () => {
    assert.equal(
      createHint({ task: "T1", launch: 1, path: ".state/worktrees/T1-1" }),
      "Render brief — help brief render — brief render T1 --session <session> --host <platform>"
    );
  });

  test("a worktree with a brief points to the session-relative brief path", () => {
    assert.equal(
      createHint({ task: "T1", briefPath: briefFile }, sessionPath),
      "Launch writer — help worktree create — launch the writer on .state/briefs/writer-T1.md under <session>"
    );
  });

  test("a brief under a session directory named ..x is inside the session", () => {
    assert.equal(
      createHint(
        { task: "T1", briefPath: path.join(sessionPath, "..x", "writer.md") },
        sessionPath
      ),
      "Launch writer — help worktree create — launch the writer on ..x/writer.md under <session>"
    );
  });

  test("a task or brief path that is unsafe or outside the session renders its placeholder within the byte bound", () => {
    assert.equal(
      createHint({ task: "T 1; rm" }),
      "Render brief — help brief render — brief render <task> --session <session> --host <platform>"
    );
    assert.equal(
      createHint({ task: "T1", briefPath: briefFile }),
      "Launch writer — help worktree create — launch the writer on <briefPath> under <session>"
    );
    assert.equal(
      createHint(
        { task: "T1", briefPath: path.resolve("elsewhere", "writer.md") },
        sessionPath
      ),
      "Launch writer — help worktree create — launch the writer on <briefPath> under <session>"
    );

    // A path on another Windows drive is outside the session, not a drive-qualified relative path.
    if (process.platform === "win32") {
      assert.equal(
        createHint(
          {
            task: "T1",
            briefPath: `${sessionPath.startsWith("Z") ? "Y" : "Z"}:\\writer.md`,
          },
          sessionPath
        ),
        "Launch writer — help worktree create — launch the writer on <briefPath> under <session>"
      );
    }

    for (const hint of [
      createHint({ task: "T".repeat(400) }),
      createHint(
        { task: "T1", briefPath: path.join(sessionPath, "a".repeat(400)) },
        sessionPath
      ),
    ]) {
      assert.ok(Buffer.byteLength(defined(hint), "utf-8") <= HINT_MAX_BYTES);
    }
  });

  test("a worktree hint is absent for a result with no task or an open escalation", () => {
    assert.equal(createHint({ launch: 1 }), undefined);
    assert.equal(
      hintOf({
        phases: {},
        fold: makeFold(
          confirm,
          planBind,
          planApproval,
          openedIntegrate(4),
          rec(5, "escalation", { id: "E1", state: "open", summary: "Ask" })
        ),
        current: baseHashes,
        action: "worktree create",
        result: okResult({ task: "T1" }),
      }),
      undefined
    );
  });

  const deliverHint = (value: unknown) =>
    hintOf({
      phases: {},
      fold: afterCreate,
      current: baseHashes,
      action: "worktree deliver",
      result: okResult(value),
    });

  test("a committed or no-op delivery points to report complete", () => {
    const expected =
      "Complete report — help report complete — report complete --session <session>";

    assert.equal(deliverHint({ committed: true }), expected);
    assert.equal(deliverHint({ committed: false, noop: true }), expected);
  });

  test("a retried delivery that made no commit has no hint", () => {
    assert.equal(deliverHint({ committed: false }), undefined);
    assert.equal(deliverHint({}), undefined);
  });
});

describe("sessionInitHint", () => {
  test("a new session hints at grounding and a reused one at resume", () => {
    assert.equal(
      sessionInitHint(false),
      'Ground — help brief explorer — brief explorer --objective "<objective>" --questions "<questions>" --output-path <path> --session <session> --host <platform>'
    );
    assert.equal(
      sessionInitHint(true),
      "Resume session — help status show — status show --resume --session <session>"
    );
  });
});

const highLaunch = (level: unknown) =>
  level === "high" ? "launch: model w3, effort high" : undefined;

const levelHint = (records: LedgerRecord[], deduped = false) =>
  hintOf({
    phases: {},
    fold: makeFold(...records),
    current: baseHashes,
    action: "ledger append",
    result: okResult({ seq: records.at(-1)?.seq, deduped }),
    codingLaunch: highLaunch,
  });

describe("level-change coding hint", () => {
  test("a fresh level change names the coding launch line at the new level", () => {
    assert.equal(
      levelHint([
        rec(1, "level", { level: "medium" }),
        rec(2, "level", { level: "high" }),
      ]),
      "Coding tier at high — launch: model w3, effort high"
    );
  });

  test("a repeated level, a deduped append or an unresolved launch line gives no level hint", () => {
    assert.equal(
      levelHint([
        rec(1, "level", { level: "high" }),
        rec(2, "level", { level: "high" }),
      ]),
      undefined
    );
    assert.equal(
      levelHint([rec(1, "level", { level: "high" })], true),
      undefined
    );
    assert.equal(levelHint([rec(1, "level", { level: "low" })]), undefined);
  });

  test("codingLaunchAt resolves the host coding entry at the level, gives undefined for an unknown host or level, and a level change append returns it as the hint", async () => {
    const f = sessionFixture();

    try {
      fs.writeFileSync(
        path.join(f.root, "config.jsonc"),
        JSON.stringify({
          utility: { claude: { model: "u", "context-limit": 200_000 } },
          coding: {
            claude: {
              low: { model: "w1" },
              high: { model: ["w3", "w4"], effort: "high" },
            },
          },
          reasoning: { claude: { targets: [{ low: { model: "r" } }] } },
        })
      );

      assert.equal(
        codingLaunchAt(f.root, "claude", "high"),
        "launch: model w3, effort high, else w4"
      );
      assert.equal(
        codingLaunchAt(f.root, "claude", "medium"),
        "launch: model w1, no effort set"
      );
      assert.equal(codingLaunchAt(f.root, "codex", "high"), undefined);
      assert.equal(codingLaunchAt(f.root, "claude", "huge"), undefined);

      f.deps.configRoot = f.root;
      f.deps.orchestrator = { platform: "claude" };

      const append = async (level: string) => {
        const file = f.artifact(
          `level-${level}.json`,
          JSON.stringify({
            kind: "level",
            by: "orchestrator",
            key: `level-${level}`,
            data: { level },
          })
        );

        f.lines.length = 0;
        assert.equal(
          await main(
            ["ledger", "append", file, "--session", f.session],
            f.deps
          ),
          0
        );

        return f.output().hint;
      };

      await append("low");
      assert.equal(
        await append("high"),
        "Coding tier at high — launch: model w3, effort high, else w4"
      );
    } finally {
      f.cleanup();
    }
  });
});
