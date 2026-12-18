import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { describe, test } from "node:test";

import { generateSkillHashes } from "../../../skills/dispatch/scripts/lib/integrity.ts";
import type { JsonObject } from "../../../skills/dispatch/scripts/lib/json.ts";
import {
  insertLedgerRows,
  writeDb,
} from "../../../skills/dispatch/scripts/lib/session-db.ts";
import { readManifest } from "../../../skills/dispatch/scripts/lib/session.ts";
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
import { codingLaunchAt } from "../../../skills/dispatch/scripts/toolkit/host-config.ts";
import {
  appendRecords,
  currentHashes,
  foldLedger,
} from "../../../skills/dispatch/scripts/toolkit/ledger.ts";
import {
  checks,
  taskSection,
  loadPlan,
} from "../../../skills/dispatch/scripts/toolkit/plan-view.ts";
import type {
  Hashes,
  LedgerRecord,
} from "../../../skills/dispatch/scripts/toolkit/records.ts";
import { defined } from "../../helpers/guards.ts";
import { seedRows } from "./helpers/ledger-row.ts";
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
  "- [SC1] A works",
  "- [SC2] B works",
  "",
  "<details>",
  "<summary>Verification fields (2)</summary>",
  "",
  "- [SC1]",
  "  - Changes: src/a.ts",
  '  - Check: `node -e "process.exit(0)"`',
  "  - Evidence: check",
  "- [SC2]",
  "  - Changes: src/b.ts",
  '  - Check: `node -e "process.exit(0)"`',
  "  - Evidence: check",
  "",
  "</details>",
  "",
  "## Agent Details",
  "",
  "<details>",
  "<summary>Worker constraints, automated tests & design traceability</summary>",
  "",
  "### Automated Tests & Seams",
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
const TASK_HASH = `sha256:${"4".repeat(64)}`;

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
    stepHint({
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

  test("a clean round with neither plan nor design bound gets no hint", () => {
    assert.equal(
      reviewHint(rec(1, "bind", { spec: "s.spec.md" }), {}),
      undefined
    );
    assert.equal(
      reviewHint(rec(1, "bind", { spec: "s.spec.md", plan: "" }), {}),
      undefined
    );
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
        stepHint({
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

describe("stepHint state machine and router hint envelope", () => {
  test("rows 1-6 omit hints on failure, native-pending, excluded actions, open escalations, level gate, missing bind, and unconfirmed spec", () => {
    const validBind = rec(1, "bind", { spec: "s.spec.md", plan: "p.plan.md" });

    const confirmed = rec(
      2,
      "confirm",
      { spec: SPEC_HASH },
      "user",
      "Confirmed"
    );

    const approved = rec(
      3,
      "approval",
      { spec: SPEC_HASH, plan: PLAN_HASH },
      "user",
      "Approved"
    );

    const opened = openedIntegrate(4);

    const delivered = rec(
      5,
      "integrate",
      {
        phase: "delivered",
        dest: { path: "/repo", branch: "main" },
        from: COMMIT_B,
        source: COMMIT_B,
        noop: true,
      },
      "tool"
    );

    // Row 1: !result.ok and native-pending
    assert.equal(
      stepHint({
        phases: {},
        fold: makeFold(validBind, confirmed, approved, opened, delivered),
        current: baseHashes,
        action: "worktree deliver",
        result: { ok: false, reason: "checks-failed", value: {} },
      }),
      undefined
    );
    assert.equal(
      stepHint({
        phases: {},
        fold: makeFold(validBind, confirmed, approved, opened, delivered),
        current: baseHashes,
        action: "worktree deliver",
        result: { ok: true, reason: "native-pending", value: {} },
      }),
      undefined
    );

    // Row 3: open escalation blocks; resolved escalation allows downstream hint
    const openEsc = rec(6, "escalation", {
      id: "E1",
      state: "open",
      summary: "Need decision",
    });

    assert.equal(
      stepHint({
        phases: {},
        fold: makeFold(
          validBind,
          confirmed,
          approved,
          opened,
          delivered,
          openEsc
        ),
        current: baseHashes,
        action: "worktree deliver",
        result: okResult(),
      }),
      undefined
    );

    const resolvedEsc = rec(7, "escalation", {
      id: "E1",
      state: "resolved",
      summary: "Resolved",
    });

    assert.equal(
      stepHint({
        phases: {},
        fold: makeFold(
          validBind,
          confirmed,
          approved,
          opened,
          delivered,
          openEsc,
          resolvedEsc
        ),
        current: baseHashes,
        action: "report complete",
        result: okResult(),
      }),
      "Clean up worktrees — help worktree cleanup — worktree cleanup --session <session>"
    );

    // Row 4: !levelGate
    const xhighOrch = rec(5, "level", { level: "xhigh" }, "orchestrator");
    assert.equal(
      stepHint({
        phases: {},
        fold: makeFold(validBind, confirmed, approved, opened, xhighOrch),
        current: baseHashes,
        action: "status show",
        result: okResult(),
      }),
      undefined
    );

    // Row 5: !bind
    assert.equal(
      stepHint({
        phases: {},
        fold: makeFold(confirmed),
        current: baseHashes,
        action: "status show",
        result: okResult(),
      }),
      undefined
    );

    // Row 6: !confirmGate (newly confirmed spec missing or mismatched)
    assert.equal(
      stepHint({
        phases: {},
        fold: makeFold(validBind),
        current: baseHashes,
        action: "ledger append",
        result: okResult({ deduped: false }),
      }),
      undefined
    );
    assert.equal(
      stepHint({
        phases: {},
        fold: makeFold(validBind, confirmed),
        current: { spec: `sha256:${"9".repeat(64)}`, plan: PLAN_HASH },
        action: "ledger append",
        result: okResult({ deduped: false }),
      }),
      undefined
    );
  });

  test("row 7 emits review run only on fresh non-deduped bind after level and confirmation with no subsequent approval or ruling", () => {
    const level = rec(0, "level", { level: "medium" });
    const confirm = rec(1, "confirm", { spec: SPEC_HASH }, "user", "Confirmed");

    const designBind = rec(2, "bind", {
      spec: "s.spec.md",
      design: "d.design.md",
    });

    // Missing level record yields undefined
    assert.equal(
      stepHint({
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
      stepHint({
        phases: {},
        fold: makeFold(level, confirm, designBind),
        current: designHashes,
        action: "ledger append",
        result: okResult({ seq: 2, deduped: false }),
      }),
      "Run review — help review run — review run d.design.md --session <session> --host <platform> [--pins <pins>]"
    );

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
      const hint = stepHint({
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
      stepHint({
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
      stepHint({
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
      stepHint({
        phases: {},
        fold: makeFold(level, confirm, designBind),
        current: designHashes,
        action: "status show",
        result: okResult(),
      }),
      undefined
    );

    // Design approved, then plan bound -> Row 7 fires for the plan!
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
      stepHint({
        phases: {},
        fold: makeFold(level, confirm, designBind, designApproval, planBind),
        current: { ...designHashes, plan: PLAN_HASH },
        action: "ledger append",
        result: okResult({ seq: 4, deduped: false }),
      }),
      "Run review — help review run — review run p.plan.md --session <session> --host <platform> [--pins <pins>]"
    );

    // Re-bind after ruling -> Row 7 fires for the newly bound artifact!
    const ruling = rec(3, "ruling", {
      subject: "review:plan-p.plan:R1-F001",
      ruling: "accepted",
      rationale: "Fixed",
    });

    const rebind = rec(4, "bind", { spec: "s.spec.md", plan: "p.plan.md" });
    assert.equal(
      stepHint({
        phases: {},
        fold: makeFold(level, confirm, designBind, ruling, rebind),
        current: baseHashes,
        action: "ledger append",
        result: okResult({ seq: 4, deduped: false }),
      }),
      "Run review — help review run — review run p.plan.md --session <session> --host <platform> [--pins <pins>]"
    );

    // Approval or ruling with seq > at(-1).seq blocks Row 7
    const laterRuling = rec(5, "ruling", {
      subject: "review:plan-p.plan:R1-F001",
      ruling: "accepted",
      rationale: "Fixed",
    });

    assert.equal(
      stepHint({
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
      stepHint({
        phases: {},
        fold: makeFold(seededBind, seededLevel, seededConfirm),
        current: designHashes,
        action: "ledger append",
        result: okResult({ seq: 3, deduped: false }),
      }),
      undefined
    );
    assert.equal(
      stepHint({
        phases: {},
        fold: makeFold(seededBind, seededLevel, seededConfirm),
        current: designHashes,
        action: "status show",
        result: okResult(),
      }),
      undefined
    );
  });

  test("row 8 reads the plan-review config: an exact zero at the selected level passes the gate with no approval record", () => {
    const planBind = rec(1, "bind", { spec: "s.spec.md", plan: "p.plan.md" });
    const confirm = rec(2, "confirm", { spec: SPEC_HASH }, "user", "Confirmed");

    const hint = (
      level: string,
      phases: Parameters<typeof stepHint>[0]["phases"]
    ) =>
      stepHint({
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

  test("rows 8-13 handle gate, baseline check, closed, pending, and a landed delivery -> report complete -> cleanup", () => {
    const planBind = rec(1, "bind", { spec: "s.spec.md", plan: "p.plan.md" });

    const designBind = rec(1, "bind", {
      spec: "s.spec.md",
      design: "d.design.md",
    });

    const confirm = rec(2, "confirm", { spec: SPEC_HASH }, "user", "Confirmed");

    const approval = rec(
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

    // Row 8: unapproved or unrecorded change
    assert.equal(
      stepHint({
        phases: {},
        fold: makeFold(planBind, confirm),
        current: baseHashes,
        action: "status show",
        result: okResult(),
      }),
      undefined
    );
    assert.equal(
      stepHint({
        phases: {},
        fold: makeFold(planBind, confirm, approval),
        current: { spec: SPEC_HASH, plan: `sha256:${"8".repeat(64)}` },
        action: "status show",
        result: okResult(),
      }),
      undefined
    );

    // Row 9: design-only approved -> undefined; approved plan before baseline check -> undefined
    assert.equal(
      stepHint({
        phases: {},
        fold: makeFold(designBind, confirm, designApproval),
        current: designHashes,
        action: "status show",
        result: okResult(),
      }),
      undefined
    );
    assert.equal(
      stepHint({
        phases: {},
        fold: makeFold(planBind, confirm, approval),
        current: baseHashes,
        action: "status show",
        result: okResult(),
      }),
      undefined
    );

    const opened = openedIntegrate(4);

    // Row 10: closed integration -> undefined
    const closed = rec(
      5,
      "integrate",
      { phase: "closed", reason: "done" },
      "tool"
    );

    assert.equal(
      stepHint({
        phases: {},
        fold: makeFold(planBind, confirm, approval, opened, closed),
        current: baseHashes,
        action: "report complete",
        result: okResult(),
      }),
      undefined
    );

    // Row 11: pending conflict beats finished candidate
    const launched = rec(
      5,
      "writer",
      {
        phase: "launched",
        task: "T1",
        path: ".state/worktrees/T1-1",
        base: { commit: COMMIT_A, taskSection: TASK_HASH, seq: 4 },
      },
      "tool"
    );

    const finished = rec(
      6,
      "writer",
      { phase: "finished", task: "T1", launch: 1, candidate: COMMIT_B },
      "tool"
    );

    const startedT2 = rec(
      7,
      "integrate",
      { phase: "started", task: "T2", candidate: COMMIT_C },
      "tool"
    );

    const conflictT2 = rec(
      8,
      "integrate",
      { phase: "conflict", task: "T2", paths: ["src/b.ts"] },
      "tool"
    );

    assert.equal(
      stepHint({
        phases: {},
        fold: makeFold(
          planBind,
          confirm,
          approval,
          opened,
          launched,
          finished,
          startedT2,
          conflictT2
        ),
        current: baseHashes,
        action: "worktree land",
        result: okResult(),
      }),
      undefined
    );

    // Row 11: a pending caller sync gives no hint, and a completed sync gives hints again
    const syncStarted = rec(
      5,
      "integrate",
      { phase: "sync-started", from: COMMIT_A, to: COMMIT_B, head: COMMIT_C },
      "tool"
    );

    const synced = rec(
      6,
      "integrate",
      {
        phase: "synced",
        from: COMMIT_A,
        to: COMMIT_B,
        head: COMMIT_C,
        merge: COMMIT_C,
      },
      "tool"
    );

    const syncHint = (action: string, ...records: LedgerRecord[]) =>
      stepHint({
        phases: {},
        fold: makeFold(planBind, confirm, approval, opened, ...records),
        current: baseHashes,
        action,
        result: okResult(),
      });

    assert.equal(syncHint("report complete", syncStarted), undefined);
    assert.equal(syncHint("worktree deliver", syncStarted), undefined);

    const landedAfterSync = rec(
      7,
      "integrate",
      {
        phase: "delivered",
        dest: { path: "/repo", branch: "main" },
        from: COMMIT_B,
        source: COMMIT_B,
        noop: true,
      },
      "tool"
    );

    assert.equal(
      syncHint("report complete", syncStarted, synced, landedAfterSync),
      "Clean up worktrees — help worktree cleanup — worktree cleanup --session <session>"
    );

    // Row 13: only a landed delivery points report complete to cleanup
    const delivered = rec(
      5,
      "integrate",
      {
        phase: "delivered",
        dest: { path: "/repo", branch: "main" },
        from: COMMIT_A,
        source: COMMIT_B,
      },
      "tool"
    );

    const hintAfter = (action: string, ...records: LedgerRecord[]) =>
      stepHint({
        phases: {},
        fold: makeFold(planBind, confirm, approval, opened, ...records),
        current: baseHashes,
        action,
        result: okResult(),
      });

    const cleanupHint =
      "Clean up worktrees — help worktree cleanup — worktree cleanup --session <session>";

    // A written delivery without its commit is not landed: no hint after delivery or report complete.
    assert.equal(hintAfter("worktree deliver", delivered), undefined);
    assert.equal(hintAfter("report complete", delivered), undefined);
    assert.equal(hintAfter("status show", delivered), undefined);

    const committed = rec(
      6,
      "integrate",
      { phase: "committed", commit: COMMIT_C, source: COMMIT_B },
      "tool"
    );

    assert.equal(
      hintAfter("worktree deliver", delivered, committed),
      undefined
    );
    assert.equal(
      hintAfter("report complete", delivered, committed),
      cleanupHint
    );

    const noop = rec(
      5,
      "integrate",
      {
        phase: "delivered",
        dest: { path: "/repo", branch: "main" },
        from: COMMIT_B,
        source: COMMIT_B,
        noop: true,
      },
      "tool"
    );

    assert.equal(hintAfter("report complete", noop), cleanupHint);
  });

  test("row 14 covers candidates, tie-breaking, unchecked done, staleness with or without edit, shared-context plan edits, superseded/abandoned launches, and default omissions", async () => {
    const f = sessionFixture({ memory: true });

    try {
      f.artifact("s.spec.md", SPEC_SOURCE);
      f.artifact("p.plan.md", PLAN_SOURCE);
      const manifest = readManifest(f.session);
      await appendRecords(
        f.session,
        {
          kind: "bind",
          by: "orchestrator",
          key: "bind",
          data: { spec: "s.spec.md", plan: "p.plan.md" },
        },
        f.deps
      );

      const hashes = currentHashes(f.root, {
        spec: "s.spec.md",
        plan: "p.plan.md",
      });

      await appendRecords(
        f.session,
        {
          kind: "confirm",
          by: "user",
          key: "confirm",
          quote: "Confirmed",
          data: { spec: hashes.spec },
        },
        f.deps
      );
      await appendRecords(
        f.session,
        {
          kind: "approval",
          by: "user",
          key: "approval",
          quote: "Approved",
          data: hashes,
        },
        f.deps
      );
      await appendRecords(
        f.session,
        {
          kind: "level",
          by: "orchestrator",
          key: "level",
          data: { level: "low" },
        },
        f.deps
      );
      await appendRecords(
        f.session,
        {
          kind: "integrate",
          by: "tool",
          key: "opened",
          data: {
            phase: "opened",
            path: ".state/worktrees/integration",
            branch: "dispatch/test/integration",
            base: COMMIT_A,
            dest: { path: f.root, branch: "main" },
          },
        },
        f.deps
      );

      // Failed baseline check and opened integration without candidates omit hints (Row 15 default)
      assert.equal(
        stepHint({
          phases: {},
          fold: foldLedger(f.session),
          current: currentHashes(f.root, {
            spec: "s.spec.md",
            plan: "p.plan.md",
          }),
          action: "check run",
          result: { ok: false, reason: "checks-failed", value: {} },
          session: f.session,
          manifest,
        }),
        undefined
      );
      assert.equal(
        stepHint({
          phases: {},
          fold: foldLedger(f.session),
          current: currentHashes(f.root, {
            spec: "s.spec.md",
            plan: "p.plan.md",
          }),
          action: "check run",
          result: okResult(),
          session: f.session,
          manifest,
        }),
        undefined
      );

      // Active launch -> undefined
      const loadedPlan = loadPlan(foldLedger(f.session), manifest);
      const planChecks = checks(loadedPlan);

      const digestFor = (criterion: string) =>
        defined(planChecks.find((row) => row.criterion === criterion))
          .commandDigest;

      const t1Section = taskSection(loadedPlan, "T1");
      const t2Section = taskSection(loadedPlan, "T2");
      await appendRecords(
        f.session,
        {
          kind: "writer",
          by: "tool",
          key: "w-t1-launch-1",
          data: {
            phase: "launched",
            task: "T1",
            path: ".state/worktrees/T1-1",
            base: {
              commit: COMMIT_A,
              taskSection: t1Section,
              seq: foldLedger(f.session).lastSeq,
            },
          },
        },
        f.deps
      );
      assert.equal(
        stepHint({
          phases: {},
          fold: foldLedger(f.session),
          current: currentHashes(f.root, {
            spec: "s.spec.md",
            plan: "p.plan.md",
          }),
          action: "brief render",
          result: okResult(),
          session: f.session,
          manifest,
        }),
        undefined
      );

      // Superseded launch followed by active launch -> undefined
      await appendRecords(
        f.session,
        {
          kind: "writer",
          by: "tool",
          key: "w-t1-launch-2",
          data: {
            phase: "launched",
            task: "T1",
            path: ".state/worktrees/T1-2",
            base: {
              commit: COMMIT_A,
              taskSection: t1Section,
              seq: foldLedger(f.session).lastSeq,
            },
          },
        },
        f.deps
      );
      assert.equal(
        stepHint({
          phases: {},
          fold: foldLedger(f.session),
          current: currentHashes(f.root, {
            spec: "s.spec.md",
            plan: "p.plan.md",
          }),
          action: "status show",
          result: okResult(),
          session: f.session,
          manifest,
        }),
        undefined
      );

      // Two non-stale candidates -> picks lowest finished.seq (T2 finished before T1)
      await appendRecords(
        f.session,
        {
          kind: "writer",
          by: "tool",
          key: "w-t2-launch-1",
          data: {
            phase: "launched",
            task: "T2",
            path: ".state/worktrees/T2-1",
            base: {
              commit: COMMIT_A,
              taskSection: t2Section,
              seq: foldLedger(f.session).lastSeq,
            },
          },
        },
        f.deps
      );
      await appendRecords(
        f.session,
        {
          kind: "writer",
          by: "tool",
          key: "w-t2-fin-1",
          data: {
            phase: "finished",
            task: "T2",
            launch: 1,
            candidate: COMMIT_C,
          },
        },
        f.deps
      );
      await appendRecords(
        f.session,
        {
          kind: "writer",
          by: "tool",
          key: "w-t1-fin-2",
          data: {
            phase: "finished",
            task: "T1",
            launch: 2,
            candidate: COMMIT_B,
          },
        },
        f.deps
      );
      assert.equal(
        stepHint({
          phases: {},
          fold: foldLedger(f.session),
          current: currentHashes(f.root, {
            spec: "s.spec.md",
            plan: "p.plan.md",
          }),
          action: "worktree land",
          result: okResult(),
          session: f.session,
          manifest,
        }),
        "Land T2 — help worktree land — worktree land T2 --session <session>"
      );

      // Integrate T2 without later passing clean evidence for T2's SC2 omits the T1 land hint
      await appendRecords(
        f.session,
        {
          kind: "integrate",
          by: "tool",
          key: "int-t2-done",
          data: { phase: "done", task: "T2", commit: COMMIT_C },
        },
        f.deps
      );
      assert.equal(
        stepHint({
          phases: {},
          fold: foldLedger(f.session),
          current: currentHashes(f.root, {
            spec: "s.spec.md",
            plan: "p.plan.md",
          }),
          action: "worktree continue",
          result: okResult(),
          session: f.session,
          manifest,
        }),
        undefined
      );

      // Once passing clean non-mutating evidence for SC2 is recorded after T2 integration, check run on COMMIT_C emits T1 candidate hint
      await appendRecords(
        f.session,
        {
          kind: "evidence",
          by: "tool",
          key: "ev-t2",
          data: {
            criterion: "SC2",
            commandDigest: digestFor("SC2"),
            tree: COMMIT_C,
            clean: true,
            before: COMMIT_C,
            after: COMMIT_C,
            exit: 0,
            path: ".state/evidence/sc2.json",
          },
        },
        f.deps
      );
      assert.equal(
        stepHint({
          phases: {},
          fold: foldLedger(f.session),
          current: currentHashes(f.root, {
            spec: "s.spec.md",
            plan: "p.plan.md",
          }),
          action: "check run",
          result: checkResult(COMMIT_C),
          session: f.session,
          manifest,
        }),
        "Land T1 — help worktree land — worktree land T1 --session <session>"
      );

      // Verify done T1 requires action === 'check run' and passing clean non-mutating evidence on the live check tree before suggesting Land T2
      const fDone = sessionFixture({ memory: true });

      try {
        fDone.artifact("s.spec.md", SPEC_SOURCE);
        fDone.artifact("p.plan.md", PLAN_SOURCE);
        const mDone = readManifest(fDone.session);
        await appendRecords(
          fDone.session,
          {
            kind: "bind",
            by: "orchestrator",
            key: "bind",
            data: { spec: "s.spec.md", plan: "p.plan.md" },
          },
          fDone.deps
        );

        const hDone = currentHashes(fDone.root, {
          spec: "s.spec.md",
          plan: "p.plan.md",
        });

        await appendRecords(
          fDone.session,
          {
            kind: "confirm",
            by: "user",
            key: "confirm",
            quote: "Confirmed",
            data: { spec: hDone.spec },
          },
          fDone.deps
        );
        await appendRecords(
          fDone.session,
          {
            kind: "approval",
            by: "user",
            key: "approval",
            quote: "Approved",
            data: hDone,
          },
          fDone.deps
        );
        await appendRecords(
          fDone.session,
          {
            kind: "integrate",
            by: "tool",
            key: "opened",
            data: {
              phase: "opened",
              path: ".state/worktrees/integration",
              branch: "dispatch/test/integration",
              base: COMMIT_A,
              dest: { path: fDone.root, branch: "main" },
            },
          },
          fDone.deps
        );
        await appendRecords(
          fDone.session,
          {
            kind: "writer",
            by: "tool",
            key: "w-t1-l",
            data: {
              phase: "launched",
              task: "T1",
              path: ".state/worktrees/T1-1",
              base: { commit: COMMIT_A, taskSection: t1Section, seq: 4 },
            },
          },
          fDone.deps
        );
        await appendRecords(
          fDone.session,
          {
            kind: "writer",
            by: "tool",
            key: "w-t1-f",
            data: {
              phase: "finished",
              task: "T1",
              launch: 1,
              candidate: COMMIT_B,
            },
          },
          fDone.deps
        );
        await appendRecords(
          fDone.session,
          {
            kind: "writer",
            by: "tool",
            key: "w-t2-l",
            data: {
              phase: "launched",
              task: "T2",
              path: ".state/worktrees/T2-1",
              base: { commit: COMMIT_A, taskSection: t2Section, seq: 4 },
            },
          },
          fDone.deps
        );
        await appendRecords(
          fDone.session,
          {
            kind: "writer",
            by: "tool",
            key: "w-t2-f",
            data: {
              phase: "finished",
              task: "T2",
              launch: 1,
              candidate: COMMIT_C,
            },
          },
          fDone.deps
        );
        await appendRecords(
          fDone.session,
          {
            kind: "integrate",
            by: "tool",
            key: "done-t1",
            data: { phase: "done", task: "T1", commit: COMMIT_B },
          },
          fDone.deps
        );

        const baseFold = foldLedger(fDone.session);

        const withEvidence = (criterion: string, extra: JsonObject) => ({
          ...baseFold,
          lastSeq: baseFold.lastSeq + 1,
          records: [
            ...baseFold.records,
            rec(
              baseFold.lastSeq + 1,
              "evidence",
              {
                criterion,
                commandDigest: digestFor(criterion),
                tree: COMMIT_B,
                clean: true,
                before: COMMIT_B,
                after: COMMIT_B,
                exit: 0,
                path: ".state/evidence/ev.json",
                ...extra,
              },
              "tool"
            ),
          ],
        });

        assert.equal(
          stepHint({
            phases: {},
            fold: withEvidence("SC1", { exit: 1 }),
            current: hDone,
            action: "check run",
            result: checkResult(COMMIT_B),
            session: fDone.session,
            manifest: mDone,
          }),
          undefined
        );
        assert.equal(
          stepHint({
            phases: {},
            fold: withEvidence("SC1", { clean: false }),
            current: hDone,
            action: "check run",
            result: checkResult(COMMIT_B),
            session: fDone.session,
            manifest: mDone,
          }),
          undefined
        );
        assert.equal(
          stepHint({
            phases: {},
            fold: withEvidence("SC1", { after: COMMIT_C }),
            current: hDone,
            action: "check run",
            result: checkResult(COMMIT_B),
            session: fDone.session,
            manifest: mDone,
          }),
          undefined
        );
        assert.equal(
          stepHint({
            phases: {},
            fold: withEvidence("SC2", {}),
            current: hDone,
            action: "check run",
            result: checkResult(COMMIT_B),
            session: fDone.session,
            manifest: mDone,
          }),
          undefined
        );
        // Non-check-run action omits even when evidence is on COMMIT_B
        assert.equal(
          stepHint({
            phases: {},
            fold: withEvidence("SC1", {}),
            current: hDone,
            action: "status show",
            result: okResult(),
            session: fDone.session,
            manifest: mDone,
          }),
          undefined
        );
        // Newer live check tree COMMIT_C omits when SC1 evidence is still on COMMIT_B
        assert.equal(
          stepHint({
            phases: {},
            fold: withEvidence("SC1", {}),
            current: hDone,
            action: "check run",
            result: checkResult(COMMIT_C),
            session: fDone.session,
            manifest: mDone,
          }),
          undefined
        );
        // Unclean live check result omits
        assert.equal(
          stepHint({
            phases: {},
            fold: withEvidence("SC1", {}),
            current: hDone,
            action: "check run",
            result: checkResult(COMMIT_B, { clean: false }),
            session: fDone.session,
            manifest: mDone,
          }),
          undefined
        );
        // Matching live check run on COMMIT_B emits Land T2
        assert.equal(
          stepHint({
            phases: {},
            fold: withEvidence("SC1", {}),
            current: hDone,
            action: "check run",
            result: checkResult(COMMIT_B),
            session: fDone.session,
            manifest: mDone,
          }),
          "Land T2 — help worktree land — worktree land T2 --session <session>"
        );
      } finally {
        fDone.cleanup();
      }

      // Changed task section on disk with no later edit record -> stale -> undefined
      f.artifact(
        "p.plan.md",
        PLAN_SOURCE.replace(
          "- Purpose: implement A.",
          "- Purpose: implement updated A."
        )
      );
      assert.equal(
        stepHint({
          phases: {},
          fold: foldLedger(f.session),
          current: currentHashes(f.root, {
            spec: "s.spec.md",
            plan: "p.plan.md",
          }),
          action: "status show",
          result: okResult(),
          session: f.session,
          manifest,
        }),
        undefined
      );

      // Shared-context plan edit not naming the candidate task still suppresses Row 14
      f.artifact("p.plan.md", PLAN_SOURCE);
      await appendRecords(
        f.session,
        {
          kind: "edit",
          by: "orchestrator",
          key: "edit-shared",
          data: {
            artifact: "plan",
            before: hashes.plan,
            after: hashes.plan,
            class: "non-intent",
            affects: [],
            rationale: "Clarify shared context",
            diffRef: "d0",
          },
        },
        f.deps
      );
      assert.equal(
        stepHint({
          phases: {},
          fold: foldLedger(f.session),
          current: currentHashes(f.root, {
            spec: "s.spec.md",
            plan: "p.plan.md",
          }),
          action: "status show",
          result: okResult(),
          session: f.session,
          manifest,
        }),
        undefined
      );

      // Restore plan, then record plan edit affecting T1 -> stale -> undefined!
      await appendRecords(
        f.session,
        {
          kind: "edit",
          by: "orchestrator",
          key: "edit-t1",
          data: {
            artifact: "plan",
            before: hashes.plan,
            after: hashes.plan,
            class: "non-intent",
            affects: ["T1"],
            rationale: "Update T1",
            diffRef: "d",
          },
        },
        f.deps
      );
      assert.equal(
        stepHint({
          phases: {},
          fold: foldLedger(f.session),
          current: currentHashes(f.root, {
            spec: "s.spec.md",
            plan: "p.plan.md",
          }),
          action: "status show",
          result: okResult(),
          session: f.session,
          manifest,
        }),
        undefined
      );

      // Unreadable plan when checking staleness -> fail-open omits (undefined)
      fs.rmSync(path.join(f.root, "p.plan.md"));
      assert.equal(
        stepHint({
          phases: {},
          fold: foldLedger(f.session),
          current: { spec: defined(hashes.spec), plan: null },
          action: "status show",
          result: okResult(),
          session: f.session,
          manifest,
        }),
        undefined
      );

      // Passing checks after all tasks integrated -> undefined
      f.artifact("p.plan.md", PLAN_SOURCE);
      await appendRecords(
        f.session,
        {
          kind: "integrate",
          by: "tool",
          key: "int-t1-done",
          data: { phase: "done", task: "T1", commit: COMMIT_B },
        },
        f.deps
      );
      assert.equal(
        stepHint({
          phases: {},
          fold: foldLedger(f.session),
          current: currentHashes(f.root, {
            spec: "s.spec.md",
            plan: "p.plan.md",
          }),
          action: "check run",
          result: okResult(),
          session: f.session,
          manifest,
        }),
        undefined
      );

      // Abandoned writer -> undefined
      const f2 = sessionFixture({ memory: true });

      try {
        f2.artifact("s.spec.md", SPEC_SOURCE);
        f2.artifact("p.plan.md", PLAN_SOURCE);
        await appendRecords(
          f2.session,
          {
            kind: "bind",
            by: "orchestrator",
            key: "bind",
            data: { spec: "s.spec.md", plan: "p.plan.md" },
          },
          f2.deps
        );

        const h2 = currentHashes(f2.root, {
          spec: "s.spec.md",
          plan: "p.plan.md",
        });

        await appendRecords(
          f2.session,
          {
            kind: "confirm",
            by: "user",
            key: "confirm",
            quote: "Confirmed",
            data: { spec: h2.spec },
          },
          f2.deps
        );
        await appendRecords(
          f2.session,
          {
            kind: "approval",
            by: "user",
            key: "approval",
            quote: "Approved",
            data: h2,
          },
          f2.deps
        );
        await appendRecords(
          f2.session,
          {
            kind: "integrate",
            by: "tool",
            key: "opened",
            data: {
              phase: "opened",
              path: ".state/worktrees/integration",
              branch: "dispatch/test/integration",
              base: COMMIT_A,
              dest: { path: f2.root, branch: "main" },
            },
          },
          f2.deps
        );
        await appendRecords(
          f2.session,
          {
            kind: "writer",
            by: "tool",
            key: "w1",
            data: {
              phase: "launched",
              task: "T1",
              path: ".state/worktrees/T1-1",
              base: { commit: COMMIT_A, taskSection: t1Section, seq: 4 },
            },
          },
          f2.deps
        );
        await appendRecords(
          f2.session,
          {
            kind: "writer",
            by: "tool",
            key: "w2",
            data: {
              phase: "abandoned",
              task: "T1",
              launch: 1,
              reason: "stuck",
            },
          },
          f2.deps
        );
        assert.equal(
          stepHint({
            phases: {},
            fold: foldLedger(f2.session),
            current: h2,
            action: "worktree abandon",
            result: okResult(),
            session: f2.session,
            manifest: readManifest(f2.session),
          }),
          undefined
        );
      } finally {
        f2.cleanup();
      }
    } finally {
      f.cleanup();
    }
  });

  test("requires matching post-fix single-tree evidence for all automated criteria of a done task and allows review-only done tasks", async () => {
    const multiPlan = [
      "# Plan",
      "",
      "## Task Map",
      "| ID | Title | Outcome | Prerequisites | Criteria |",
      "| --- | --- | --- | --- | --- |",
      "| T1 | Task one | Works | none | SC1, SC2 |",
      "| T2 | Task two | Works | T1 | SC3 |",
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
      "- [SC1] A check one",
      "- [SC2] A check two",
      "- [SC3] B check",
      "",
      "<details>",
      "<summary>Verification fields (3)</summary>",
      "",
      "- [SC1]",
      "  - Changes: src/a.ts",
      '  - Check: `node -e "process.exit(0)"`',
      "  - Evidence: check",
      "- [SC2]",
      "  - Changes: src/a.ts",
      '  - Check: `node -e "process.exit(0)"`',
      "  - Evidence: check",
      "- [SC3]",
      "  - Changes: src/b.ts",
      '  - Check: `node -e "process.exit(0)"`',
      "  - Evidence: check",
      "",
      "</details>",
      "",
      "## Agent Details",
      "",
      "<details>",
      "<summary>Worker constraints, automated tests & design traceability</summary>",
      "",
      "### Automated Tests & Seams",
      '- `node -e "process.exit(0)"`',
      "",
      "</details>",
      "",
    ].join("\n");

    const f = sessionFixture({ memory: true });

    try {
      f.artifact("s.spec.md", SPEC_SOURCE);
      f.artifact("p.plan.md", multiPlan);
      const manifest = readManifest(f.session);
      await appendRecords(
        f.session,
        {
          kind: "bind",
          by: "orchestrator",
          key: "bind",
          data: { spec: "s.spec.md", plan: "p.plan.md" },
        },
        f.deps
      );

      const hashes = currentHashes(f.root, {
        spec: "s.spec.md",
        plan: "p.plan.md",
      });

      await appendRecords(
        f.session,
        {
          kind: "confirm",
          by: "user",
          key: "confirm",
          quote: "Confirmed",
          data: { spec: hashes.spec },
        },
        f.deps
      );
      await appendRecords(
        f.session,
        {
          kind: "approval",
          by: "user",
          key: "approval",
          quote: "Approved",
          data: hashes,
        },
        f.deps
      );
      await appendRecords(
        f.session,
        {
          kind: "level",
          by: "orchestrator",
          key: "level",
          data: { level: "low" },
        },
        f.deps
      );
      await appendRecords(
        f.session,
        {
          kind: "integrate",
          by: "tool",
          key: "opened",
          data: {
            phase: "opened",
            path: ".state/worktrees/integration",
            branch: "dispatch/test/integration",
            base: COMMIT_A,
            dest: { path: f.root, branch: "main" },
          },
        },
        f.deps
      );

      const loaded = loadPlan(foldLedger(f.session), manifest);
      const planChecks = checks(loaded);

      const digest = (id: string) =>
        defined(planChecks.find((row) => row.criterion === id)).commandDigest;

      const t1Sec = taskSection(loaded, "T1");
      const t2Sec = taskSection(loaded, "T2");
      await appendRecords(
        f.session,
        {
          kind: "writer",
          by: "tool",
          key: "w-t1-l",
          data: {
            phase: "launched",
            task: "T1",
            path: ".state/worktrees/T1-1",
            base: { commit: COMMIT_A, taskSection: t1Sec, seq: 5 },
          },
        },
        f.deps
      );
      await appendRecords(
        f.session,
        {
          kind: "writer",
          by: "tool",
          key: "w-t1-f",
          data: {
            phase: "finished",
            task: "T1",
            launch: 1,
            candidate: COMMIT_B,
          },
        },
        f.deps
      );
      await appendRecords(
        f.session,
        {
          kind: "writer",
          by: "tool",
          key: "w-t2-l",
          data: {
            phase: "launched",
            task: "T2",
            path: ".state/worktrees/T2-1",
            base: { commit: COMMIT_A, taskSection: t2Sec, seq: 5 },
          },
        },
        f.deps
      );
      await appendRecords(
        f.session,
        {
          kind: "writer",
          by: "tool",
          key: "w-t2-f",
          data: {
            phase: "finished",
            task: "T2",
            launch: 1,
            candidate: COMMIT_C,
          },
        },
        f.deps
      );
      await appendRecords(
        f.session,
        {
          kind: "integrate",
          by: "tool",
          key: "done-t1",
          data: { phase: "done", task: "T1", commit: COMMIT_B },
        },
        f.deps
      );

      // Multi-criterion done task with one criterion passing and the other missing -> undefined
      await appendRecords(
        f.session,
        {
          kind: "evidence",
          by: "tool",
          key: "ev-sc1-only",
          data: {
            criterion: "SC1",
            commandDigest: digest("SC1"),
            tree: COMMIT_B,
            clean: true,
            before: COMMIT_B,
            after: COMMIT_B,
            exit: 0,
            path: ".state/evidence/sc1.json",
          },
        },
        f.deps
      );
      assert.equal(
        stepHint({
          phases: {},
          fold: foldLedger(f.session),
          current: hashes,
          action: "check run",
          result: checkResult(COMMIT_B),
          session: f.session,
          manifest,
        }),
        undefined
      );

      // Partial failure followed by repair fix record and subset rerun -> undefined (stale pre-fix SC1 and mismatched live tree)
      await appendRecords(
        f.session,
        {
          kind: "evidence",
          by: "tool",
          key: "ev-sc2-fail",
          data: {
            criterion: "SC2",
            commandDigest: digest("SC2"),
            tree: COMMIT_B,
            clean: true,
            before: COMMIT_B,
            after: COMMIT_B,
            exit: 1,
            path: ".state/evidence/sc2-fail.json",
          },
        },
        f.deps
      );
      await appendRecords(
        f.session,
        {
          kind: "integrate",
          by: "tool",
          key: "fix-t1",
          data: {
            phase: "fix",
            commit: COMMIT_C,
            reason: "Repair check failure",
          },
        },
        f.deps
      );
      await appendRecords(
        f.session,
        {
          kind: "evidence",
          by: "tool",
          key: "ev-sc2-subset",
          data: {
            criterion: "SC2",
            commandDigest: digest("SC2"),
            tree: COMMIT_C,
            clean: true,
            before: COMMIT_C,
            after: COMMIT_C,
            exit: 0,
            path: ".state/evidence/sc2-pass.json",
          },
        },
        f.deps
      );
      assert.equal(
        stepHint({
          phases: {},
          fold: foldLedger(f.session),
          current: hashes,
          action: "check run",
          result: checkResult(COMMIT_C),
          session: f.session,
          manifest,
        }),
        undefined
      );

      // Rerun SC1 on a different tree than SC2 -> undefined
      const treeD = "d".repeat(40);
      await appendRecords(
        f.session,
        {
          kind: "evidence",
          by: "tool",
          key: "ev-sc1-diff-tree",
          data: {
            criterion: "SC1",
            commandDigest: digest("SC1"),
            tree: treeD,
            clean: true,
            before: treeD,
            after: treeD,
            exit: 0,
            path: ".state/evidence/sc1-d.json",
          },
        },
        f.deps
      );
      assert.equal(
        stepHint({
          phases: {},
          fold: foldLedger(f.session),
          current: hashes,
          action: "check run",
          result: checkResult(treeD),
          session: f.session,
          manifest,
        }),
        undefined
      );

      // Rerun SC1 on the same post-fix tree as SC2 -> emits Land T2
      await appendRecords(
        f.session,
        {
          kind: "evidence",
          by: "tool",
          key: "ev-sc1-same-tree",
          data: {
            criterion: "SC1",
            commandDigest: digest("SC1"),
            tree: COMMIT_C,
            clean: true,
            before: COMMIT_C,
            after: COMMIT_C,
            exit: 0,
            path: ".state/evidence/sc1-c.json",
          },
        },
        f.deps
      );
      assert.equal(
        stepHint({
          phases: {},
          fold: foldLedger(f.session),
          current: hashes,
          action: "check run",
          result: checkResult(COMMIT_C),
          session: f.session,
          manifest,
        }),
        "Land T2 — help worktree land — worktree land T2 --session <session>"
      );

      // worktree land carries the check run value under `check`, so it earns the same next-task hint
      assert.equal(
        stepHint({
          phases: {},
          fold: foldLedger(f.session),
          current: hashes,
          action: "worktree land",
          result: okResult({
            task: "T1",
            checks: { passed: 2 },
            check: checkResult(COMMIT_C).value,
          }),
          session: f.session,
          manifest,
        }),
        "Land T2 — help worktree land — worktree land T2 --session <session>"
      );
      assert.equal(
        stepHint({
          phases: {},
          fold: foldLedger(f.session),
          current: hashes,
          action: "worktree land",
          result: okResult({
            task: "T1",
            check: checkResult(treeD).value,
          }),
          session: f.session,
          manifest,
        }),
        undefined
      );
      assert.equal(
        stepHint({
          phases: {},
          fold: foldLedger(f.session),
          current: hashes,
          action: "worktree land",
          result: okResult({ task: "T1", checks: { passed: 2 } }),
          session: f.session,
          manifest,
        }),
        undefined
      );

      // Discriminating post-fix seq test: both pass on COMMIT_B before fix, then check run on COMMIT_B without post-fix evidence yields undefined until both rerun after fix
      const fPostFix = sessionFixture({ memory: true });

      try {
        fPostFix.artifact("s.spec.md", SPEC_SOURCE);
        fPostFix.artifact("p.plan.md", multiPlan);
        const mPF = readManifest(fPostFix.session);
        await appendRecords(
          fPostFix.session,
          {
            kind: "bind",
            by: "orchestrator",
            key: "bind",
            data: { spec: "s.spec.md", plan: "p.plan.md" },
          },
          fPostFix.deps
        );

        const hPF = currentHashes(fPostFix.root, {
          spec: "s.spec.md",
          plan: "p.plan.md",
        });

        await appendRecords(
          fPostFix.session,
          {
            kind: "confirm",
            by: "user",
            key: "confirm",
            quote: "Confirmed",
            data: { spec: hPF.spec },
          },
          fPostFix.deps
        );
        await appendRecords(
          fPostFix.session,
          {
            kind: "approval",
            by: "user",
            key: "approval",
            quote: "Approved",
            data: hPF,
          },
          fPostFix.deps
        );
        await appendRecords(
          fPostFix.session,
          {
            kind: "integrate",
            by: "tool",
            key: "opened",
            data: {
              phase: "opened",
              path: ".state/worktrees/integration",
              branch: "dispatch/test/integration",
              base: COMMIT_A,
              dest: { path: fPostFix.root, branch: "main" },
            },
          },
          fPostFix.deps
        );
        await appendRecords(
          fPostFix.session,
          {
            kind: "writer",
            by: "tool",
            key: "w1l",
            data: {
              phase: "launched",
              task: "T1",
              path: ".state/worktrees/T1-1",
              base: { commit: COMMIT_A, taskSection: t1Sec, seq: 4 },
            },
          },
          fPostFix.deps
        );
        await appendRecords(
          fPostFix.session,
          {
            kind: "writer",
            by: "tool",
            key: "w1f",
            data: {
              phase: "finished",
              task: "T1",
              launch: 1,
              candidate: COMMIT_B,
            },
          },
          fPostFix.deps
        );
        await appendRecords(
          fPostFix.session,
          {
            kind: "writer",
            by: "tool",
            key: "w2l",
            data: {
              phase: "launched",
              task: "T2",
              path: ".state/worktrees/T2-1",
              base: { commit: COMMIT_A, taskSection: t2Sec, seq: 4 },
            },
          },
          fPostFix.deps
        );
        await appendRecords(
          fPostFix.session,
          {
            kind: "writer",
            by: "tool",
            key: "w2f",
            data: {
              phase: "finished",
              task: "T2",
              launch: 1,
              candidate: COMMIT_C,
            },
          },
          fPostFix.deps
        );
        await appendRecords(
          fPostFix.session,
          {
            kind: "integrate",
            by: "tool",
            key: "done-t1",
            data: { phase: "done", task: "T1", commit: COMMIT_B },
          },
          fPostFix.deps
        );
        await appendRecords(
          fPostFix.session,
          {
            kind: "evidence",
            by: "tool",
            key: "pre-sc1",
            data: {
              criterion: "SC1",
              commandDigest: digest("SC1"),
              tree: COMMIT_B,
              clean: true,
              before: COMMIT_B,
              after: COMMIT_B,
              exit: 0,
              path: ".state/evidence/pre1.json",
            },
          },
          fPostFix.deps
        );
        await appendRecords(
          fPostFix.session,
          {
            kind: "evidence",
            by: "tool",
            key: "pre-sc2",
            data: {
              criterion: "SC2",
              commandDigest: digest("SC2"),
              tree: COMMIT_B,
              clean: true,
              before: COMMIT_B,
              after: COMMIT_B,
              exit: 0,
              path: ".state/evidence/pre2.json",
            },
          },
          fPostFix.deps
        );
        await appendRecords(
          fPostFix.session,
          {
            kind: "integrate",
            by: "tool",
            key: "fix-after-pass",
            data: { phase: "fix", commit: COMMIT_B, reason: "Post-pass fix" },
          },
          fPostFix.deps
        );

        // Pre-fix evidence on COMMIT_B is rejected purely by ev.seq > minSeq
        assert.equal(
          stepHint({
            phases: {},
            fold: foldLedger(fPostFix.session),
            current: hPF,
            action: "check run",
            result: checkResult(COMMIT_B),
            session: fPostFix.session,
            manifest: mPF,
          }),
          undefined
        );

        await appendRecords(
          fPostFix.session,
          {
            kind: "evidence",
            by: "tool",
            key: "post-sc1",
            data: {
              criterion: "SC1",
              commandDigest: digest("SC1"),
              tree: COMMIT_B,
              clean: true,
              before: COMMIT_B,
              after: COMMIT_B,
              exit: 0,
              path: ".state/evidence/post1.json",
            },
          },
          fPostFix.deps
        );
        await appendRecords(
          fPostFix.session,
          {
            kind: "evidence",
            by: "tool",
            key: "post-sc2",
            data: {
              criterion: "SC2",
              commandDigest: digest("SC2"),
              tree: COMMIT_B,
              clean: true,
              before: COMMIT_B,
              after: COMMIT_B,
              exit: 0,
              path: ".state/evidence/post2.json",
            },
          },
          fPostFix.deps
        );
        assert.equal(
          stepHint({
            phases: {},
            fold: foldLedger(fPostFix.session),
            current: hPF,
            action: "check run",
            result: checkResult(COMMIT_B),
            session: fPostFix.session,
            manifest: mPF,
          }),
          "Land T2 — help worktree land — worktree land T2 --session <session>"
        );
      } finally {
        fPostFix.cleanup();
      }

      // Stale commandDigest after Check command edit on disk (plan re-approved so Row 8 gate passes and only commandDigest causes omission) -> undefined
      f.artifact(
        "p.plan.md",
        multiPlan.replace(
          '- [SC1]\n  - Changes: src/a.ts\n  - Check: `node -e "process.exit(0)"`',
          '- [SC1]\n  - Changes: src/a.ts\n  - Check: `node -e "process.exit(0)" -- --updated`'
        )
      );

      const updatedHashes = currentHashes(f.root, {
        spec: "s.spec.md",
        plan: "p.plan.md",
      });

      await appendRecords(
        f.session,
        {
          kind: "approval",
          by: "user",
          key: "reapprove-check",
          quote: "Approved updated check",
          data: updatedHashes,
        },
        f.deps
      );
      assert.equal(
        stepHint({
          phases: {},
          fold: foldLedger(f.session),
          current: updatedHashes,
          action: "check run",
          result: checkResult(COMMIT_C),
          session: f.session,
          manifest,
        }),
        undefined
      );
    } finally {
      f.cleanup();
    }

    // Review-only done task (zero automated criteria) vacuously passes verification check and emits Land T2
    const reviewOnlyPlan = [
      "# Plan",
      "",
      "## Task Map",
      "| ID | Title | Outcome | Prerequisites | Criteria |",
      "| --- | --- | --- | --- | --- |",
      "| T1 | Docs | Reviewed | none | SC1 |",
      "| T2 | Code | Works | T1 | SC2 |",
      "",
      "## Proposed Changes",
      "### T1 — Docs",
      "#### [MODIFY] src/a.ts",
      "- Purpose: update docs.",
      "",
      "### T2 — Code",
      "#### [MODIFY] src/b.ts",
      "- Purpose: implement B.",
      "",
      "## Success Criteria",
      "",
      "- [SC1] Docs reviewed",
      "- [SC2] B works",
      "",
      "<details>",
      "<summary>Verification fields (2)</summary>",
      "",
      "- [SC1]",
      "  - Changes: src/a.ts",
      "  - Evidence: review",
      "- [SC2]",
      "  - Changes: src/b.ts",
      '  - Check: `node -e "process.exit(0)"`',
      "  - Evidence: check",
      "",
      "</details>",
      "",
      "## Agent Details",
      "",
      "<details>",
      "<summary>Worker constraints, automated tests & design traceability</summary>",
      "",
      "### Automated Tests & Seams",
      '- `node -e "process.exit(0)"`',
      "",
      "</details>",
      "",
    ].join("\n");

    const fRev = sessionFixture({ memory: true });

    try {
      fRev.artifact("s.spec.md", SPEC_SOURCE);
      fRev.artifact("p.plan.md", reviewOnlyPlan);
      const mRev = readManifest(fRev.session);
      await appendRecords(
        fRev.session,
        {
          kind: "bind",
          by: "orchestrator",
          key: "bind",
          data: { spec: "s.spec.md", plan: "p.plan.md" },
        },
        fRev.deps
      );

      const hRev = currentHashes(fRev.root, {
        spec: "s.spec.md",
        plan: "p.plan.md",
      });

      await appendRecords(
        fRev.session,
        {
          kind: "confirm",
          by: "user",
          key: "confirm",
          quote: "Confirmed",
          data: { spec: hRev.spec },
        },
        fRev.deps
      );
      await appendRecords(
        fRev.session,
        {
          kind: "approval",
          by: "user",
          key: "approval",
          quote: "Approved",
          data: hRev,
        },
        fRev.deps
      );
      await appendRecords(
        fRev.session,
        {
          kind: "integrate",
          by: "tool",
          key: "opened",
          data: {
            phase: "opened",
            path: ".state/worktrees/integration",
            branch: "dispatch/test/integration",
            base: COMMIT_A,
            dest: { path: fRev.root, branch: "main" },
          },
        },
        fRev.deps
      );
      const pRev = loadPlan(foldLedger(fRev.session), mRev);
      await appendRecords(
        fRev.session,
        {
          kind: "writer",
          by: "tool",
          key: "w-t1-l",
          data: {
            phase: "launched",
            task: "T1",
            path: ".state/worktrees/T1-1",
            base: {
              commit: COMMIT_A,
              taskSection: taskSection(pRev, "T1"),
              seq: 4,
            },
          },
        },
        fRev.deps
      );
      await appendRecords(
        fRev.session,
        {
          kind: "writer",
          by: "tool",
          key: "w-t1-f",
          data: {
            phase: "finished",
            task: "T1",
            launch: 1,
            candidate: COMMIT_B,
          },
        },
        fRev.deps
      );
      await appendRecords(
        fRev.session,
        {
          kind: "writer",
          by: "tool",
          key: "w-t2-l",
          data: {
            phase: "launched",
            task: "T2",
            path: ".state/worktrees/T2-1",
            base: {
              commit: COMMIT_A,
              taskSection: taskSection(pRev, "T2"),
              seq: 4,
            },
          },
        },
        fRev.deps
      );
      await appendRecords(
        fRev.session,
        {
          kind: "writer",
          by: "tool",
          key: "w-t2-f",
          data: {
            phase: "finished",
            task: "T2",
            launch: 1,
            candidate: COMMIT_C,
          },
        },
        fRev.deps
      );
      await appendRecords(
        fRev.session,
        {
          kind: "integrate",
          by: "tool",
          key: "done-t1",
          data: { phase: "done", task: "T1", commit: COMMIT_B },
        },
        fRev.deps
      );
      assert.equal(
        stepHint({
          phases: {},
          fold: foldLedger(fRev.session),
          current: hRev,
          action: "worktree land",
          result: okResult(),
          session: fRev.session,
          manifest: mRev,
        }),
        "Land T2 — help worktree land — worktree land T2 --session <session>"
      );
    } finally {
      fRev.cleanup();
    }
  });

  test("caps hints at 240 UTF-8 single-line bytes, isolates router errors, preserves lazy doctor --level on corrupt ledger, and measures 500-record latency", async (t) => {
    const longTask = `T${"1".repeat(220)}`;
    const fCap = sessionFixture({ memory: true });

    try {
      fCap.artifact("s.spec.md", SPEC_SOURCE);
      const longPlan = PLAN_SOURCE.replaceAll("T1", longTask);
      fCap.artifact("p.plan.md", longPlan);
      const capManifest = readManifest(fCap.session);
      await appendRecords(
        fCap.session,
        {
          kind: "bind",
          by: "orchestrator",
          key: "bind",
          data: { spec: "s.spec.md", plan: "p.plan.md" },
        },
        fCap.deps
      );

      const capHashes = currentHashes(fCap.root, {
        spec: "s.spec.md",
        plan: "p.plan.md",
      });

      await appendRecords(
        fCap.session,
        {
          kind: "confirm",
          by: "user",
          key: "confirm",
          quote: "Confirmed",
          data: { spec: capHashes.spec },
        },
        fCap.deps
      );
      await appendRecords(
        fCap.session,
        {
          kind: "approval",
          by: "user",
          key: "approval",
          quote: "Approved",
          data: capHashes,
        },
        fCap.deps
      );
      await appendRecords(
        fCap.session,
        {
          kind: "integrate",
          by: "tool",
          key: "opened",
          data: {
            phase: "opened",
            path: ".state/worktrees/integration",
            branch: "dispatch/test/integration",
            base: COMMIT_A,
            dest: { path: fCap.root, branch: "main" },
          },
        },
        fCap.deps
      );

      const longSection = taskSection(
        loadPlan(foldLedger(fCap.session), capManifest),
        longTask
      );

      await appendRecords(
        fCap.session,
        {
          kind: "writer",
          by: "tool",
          key: "w-long-1",
          data: {
            phase: "launched",
            task: longTask,
            path: ".state/worktrees/long-1",
            base: {
              commit: COMMIT_A,
              taskSection: longSection,
              seq: foldLedger(fCap.session).lastSeq,
            },
          },
        },
        fCap.deps
      );
      await appendRecords(
        fCap.session,
        {
          kind: "writer",
          by: "tool",
          key: "w-long-fin",
          data: {
            phase: "finished",
            task: longTask,
            launch: 1,
            candidate: COMMIT_B,
          },
        },
        fCap.deps
      );

      const clipped = stepHint({
        phases: {},
        fold: foldLedger(fCap.session),
        current: capHashes,
        action: "worktree land",
        result: okResult(),
        session: fCap.session,
        manifest: capManifest,
      });

      assert.ok((clipped ?? "").length > 0);
      assert.ok(Buffer.byteLength(defined(clipped), "utf-8") <= HINT_MAX_BYTES);
      assert.ok(!/[\r\n]/u.test(defined(clipped)));
    } finally {
      fCap.cleanup();
    }

    // Router envelope: ok:true excluded actions skip folding and omit hint; explicit --level doctor run succeeds on corrupt ledger; post-bind ledger append includes hint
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
      assert.equal(actionContract("review run")?.hint, undefined);
      assert.equal(actionContract("status show")?.hint, undefined);
      f.lines.length = 0;
      assert.equal(
        await main(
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
        await main(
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
          await main([...argv, "--session", f.session], {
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
        await main(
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

      // Measure and report 500-record fold + currentHashes + stepHint latency
      const f500 = sessionFixture({ memory: true });

      try {
        f500.artifact("s.spec.md", SPEC_SOURCE);
        f500.artifact("p.plan.md", PLAN_SOURCE);

        const h500 = currentHashes(f500.root, {
          spec: "s.spec.md",
          plan: "p.plan.md",
        });

        const rows = [
          rec(1, "bind", { spec: "s.spec.md", plan: "p.plan.md" }),
          rec(2, "confirm", { spec: h500.spec }, "user", "Confirmed"),
          rec(3, "approval", h500, "user", "Approved"),
          openedIntegrate(4),
          ...Array.from({ length: 496 }, (_, index) =>
            rec(index + 5, "note", { text: `note ${index}` })
          ),
        ];

        writeDb(f500.session, (tx) => {
          insertLedgerRows(tx, seedRows(rows));
        });
        const manifest500 = readManifest(f500.session);
        const start = performance.now();
        const folded = foldLedger(f500.session);

        const current = currentHashes(
          f500.root,
          folded.records.find((row) => row.kind === "bind")
        );

        const derived = stepHint({
          phases: {},
          fold: folded,
          current,
          action: "status show",
          result: okResult(),
          session: f500.session,
          manifest: manifest500,
        });

        const elapsedMs = performance.now() - start;
        assert.equal(folded.records.length, 500);
        assert.equal(derived, undefined);
        t.diagnostic(
          `500-record fold + currentHashes + stepHint latency: ${elapsedMs.toFixed(2)} ms`
        );
      } finally {
        f500.cleanup();
      }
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
    stepHint({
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
    stepHint({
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
    stepHint({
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
      stepHint({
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
    stepHint({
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
  stepHint({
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
      f.deps.orchestrator = { platform: "claude", model: null };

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
