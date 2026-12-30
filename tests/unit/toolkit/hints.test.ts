import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, test } from "node:test";

import { readConfig } from "../../../skills/dispatch/scripts/lib/config.ts";
import { isRecord } from "../../../skills/dispatch/scripts/lib/json.ts";
import type { JsonObject } from "../../../skills/dispatch/scripts/lib/json.ts";
import { writeDb } from "../../../skills/dispatch/scripts/lib/session-db.ts";
import { readManifest } from "../../../skills/dispatch/scripts/lib/session.ts";
import type { Manifest } from "../../../skills/dispatch/scripts/lib/session.ts";
import { artifactHash } from "../../../skills/dispatch/scripts/toolkit/artifacts.ts";
import { actionContract } from "../../../skills/dispatch/scripts/toolkit/contracts.ts";
import {
  HINT_MAX_BYTES,
  sessionInitHint,
  stepHint,
} from "../../../skills/dispatch/scripts/toolkit/hints.ts";
import type { HintView } from "../../../skills/dispatch/scripts/toolkit/hints.ts";
import { codingLaunchAt } from "../../../skills/dispatch/scripts/toolkit/host-config.ts";
import { completionNote } from "../../../skills/dispatch/scripts/toolkit/integration-state.ts";
import { appendRecords } from "../../../skills/dispatch/scripts/toolkit/ledger-append.ts";
import {
  currentHashes,
  foldLedger,
} from "../../../skills/dispatch/scripts/toolkit/ledger.ts";
import {
  taskSection,
  loadPlan,
} from "../../../skills/dispatch/scripts/toolkit/plan-view.ts";
import {
  binding,
  validateRecord,
} from "../../../skills/dispatch/scripts/toolkit/records.ts";
import type {
  Hashes,
  LedgerRecord,
} from "../../../skills/dispatch/scripts/toolkit/records.ts";
import {
  cleanPlan,
  cleanSpec,
  minimalSpec,
  planOf,
  traceability,
} from "../../helpers/artifacts.ts";
import { flagFaults } from "../../helpers/command-forms.ts";
import { defined } from "../../helpers/guards.ts";
import {
  INTEGRATION_PATH,
  openedIntegration,
  recordLevel,
  launchedWriter,
  finishedWriter,
} from "../../helpers/ledger-setup.ts";
import { designSource } from "../../helpers/review-fixture.ts";
import { saveRound } from "../../helpers/review-round.ts";
import { expectCall } from "../../helpers/session-call.ts";
import { sessionFixture } from "../../helpers/session-world.ts";
import { ledgerRow } from "./helpers/ledger-row.ts";
import { seededFinding } from "./helpers/review-seeds.ts";
import { patchManifest } from "./helpers/session.ts";

const SPEC_SOURCE = minimalSpec();

const PLAN_SOURCE = planOf(
  [
    {
      id: "T1",
      title: "Task one",
      criteria: ["SC1"],
      files: ["[MODIFY] src/a.ts"],
    },
    {
      id: "T2",
      title: "Task two",
      prerequisites: "T1",
      criteria: ["SC2"],
      files: ["[MODIFY] src/b.ts"],
    },
  ],
  { checks: ['node -e "process.exit(0)"'] }
);

const rec = (
  seq: number,
  kind: string,
  data: JsonObject,
  by = "orchestrator",
  quote?: string
) =>
  ledgerRow({
    seq,
    kind,
    key: `${kind}:${seq}`,
    at: "2026-01-01T00:00:00.000Z",
    by,
    ...(quote !== undefined && { quote }),
    data,
  });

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

const okResult = (value: unknown = {}) => ({
  ok: true,
  value,
});

const NO_MANIFEST: Manifest = {
  schemaVersion: 1,
  folderName: "S",
  sessionId: "S",
  safeSessionId: "S",
  repositoryRoot: path.resolve("no-repository"),
  sessionTitle: "S",
  objective: "S",
  createdAt: "2026-01-01T00:00:00.000Z",
};

/** An agent sends a hint's command as it stands, so the grammar must accept each flag. */
const assertAcceptedFlags = (hint = "") => {
  assert.deepEqual(flagFaults(hint), [], hint);
};

/** The hint text of a reply that may also carry a record. */
const textOf = (next: ReturnType<typeof stepHint>) =>
  typeof next === "object" ? next.hint : next;

/** A case with no candidate reads no manifest. */
const replyOf = ({
  action,
  result: { value, ...result },
  session = "S",
  manifest = NO_MANIFEST,
  codingLaunch = () => {},
  args = [],
  ...view
}: Pick<HintView, "fold" | "current" | "phases"> &
  Partial<HintView> & {
    action: string;
    result: { ok: boolean; value: unknown };
  }) => {
  const next = stepHint(
    defined(actionContract(action)).hint,
    result.ok,
    () => ({
      ...view,
      value,
      args,
      session,
      manifest,
      codingLaunch,
    })
  );

  assertAcceptedFlags(textOf(next));

  return next;
};

const hintOf = (input: Parameters<typeof replyOf>[0]) => textOf(replyOf(input));

const isBounded = (hint: string) =>
  Buffer.byteLength(hint, "utf-8") <= HINT_MAX_BYTES;

const reviewOf = (target: string) =>
  `Run review — review run ${target} --session <session> [--pins <pins>]`;

const bindHint = (
  records: LedgerRecord[],
  current: Hashes = designHashes,
  deduped = false
) => {
  const { session } = sessionFixture({ memory: true });

  return replyOf({
    session,
    manifest: readManifest(session),
    phases: {},
    fold: makeFold(...records),
    current,
    action: "ledger append",
    result: okResult({ seq: records.at(-1)?.seq, deduped }),
  });
};

const openedIntegrate = (seq: number) =>
  rec(seq, "integrate", openedIntegration("/repo", COMMIT_A), "tool");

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
      `Record step-back — fill every ruling (${FIX_VALUES}) and the step-back ruling, then ledger append ${RULINGS_FILE} --session <session>`
    );
    assert.equal(
      reviewHint(planBind, {
        findingsCount: 0,
        stepBackDue: true,
        rulingsFile: RULINGS_FILE,
      }),
      `Record step-back — fill every ruling (${FIX_VALUES}) and the step-back ruling, then ledger append ${RULINGS_FILE} --session <session>`
    );
    assert.equal(
      reviewHint(designBind, {
        findingsCount: 3,
        rulingsFile: RULINGS_FILE,
      }),
      `Adjudicate findings — fill every ruling (${FIX_VALUES}), then ledger append ${RULINGS_FILE} --session <session>`
    );
  });

  test("a clean round points a plan bind to status, and a design-only bind has no command", () => {
    assert.equal(
      reviewHint(planBind, {}),
      "Review clean — status show --resume --session <session>"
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
      "Review clean — status show --resume --session <session>"
    );

    assert.equal(reviewHint(designBind, {}, designHashes), undefined);
  });

  const OWED_NOTE = "; owed fix-review-lite note: ";

  test("an owed lite round replaces the clean hint, with its review name whole", () => {
    // The longest review name the hint must hold whole is 40 bytes.
    for (const review of ["plan-work.plan", "x".repeat(40)]) {
      const hint = reviewHint(planBind, { owedLite: { review, round: 12 } });

      assert.equal(
        hint,
        `Fix-review-lite owed — skip a text-only round: brief fix-review-lite --skip --reason "<reason>" --session <session>; owed ${review} round 12`
      );
      assert.ok(isBounded(hint));
    }
  });

  test("an owed lite round trails the adjudication hint on the same line", () => {
    for (const [review, shown] of [
      ["plan-work.plan", "plan-work.plan"],
      ["a\nb\r\nc", "a b c"],
    ] as const) {
      assert.equal(
        reviewHint(planBind, {
          owedLite: { review, round: 1 },
          findingsCount: 2,
          rulingsFile: "rulings.json",
        }),
        `Adjudicate findings — fill every ruling (${FIX_VALUES}), then ledger append rulings.json --session <session>${OWED_NOTE}${shown} round 1`
      );
    }
  });

  const LONG_RULINGS = `.state/reviews/${"x".repeat(60)}/round-1/rulings.json`;

  for (const [name, value, review, file] of [
    [
      "a long rulings path gives way before the owed round",
      { findingsCount: 2, rulingsFile: LONG_RULINGS },
      "plan-work.plan",
      "<rulingsFile>",
    ],
    [
      "a long review name is clipped after its first letters",
      { findingsCount: 2, rulingsFile: LONG_RULINGS },
      "plan-".padEnd(300, "x"),
      "<rulingsFile>",
    ],
    [
      "the longer step-back text clips the review name too",
      { stepBackDue: true, rulingsFile: LONG_RULINGS },
      "plan-".padEnd(300, "x"),
      "<rulingsFile>",
    ],
    [
      "a short rulings path stays and the review name is clipped",
      { findingsCount: 2, rulingsFile: "rulings.json" },
      "plan-".padEnd(80, "x"),
      "rulings.json",
    ],
  ] as const) {
    test(`owed lite round over the hint bound: ${name}`, () => {
      const hint =
        reviewHint(planBind, { ...value, owedLite: { review, round: 12 } }) ??
        "";

      assert.ok(isBounded(hint), hint);
      assert.ok(
        hint.includes(
          `ledger append ${file} --session <session>${OWED_NOTE}plan-`
        ),
        hint
      );
      assert.ok(
        hint.endsWith(review.length > 40 ? "… round 12" : `${review} round 12`),
        hint
      );
    });
  }

  test("skipped and failed review results get no hint", () => {
    const value = {
      findingsCount: 2,
      stepBackDue: true,
      rulingsFile: RULINGS_FILE,
    };

    const hint = (result: { ok?: boolean; value?: unknown }) =>
      hintOf({
        phases: {},
        fold: makeFold(planBind, confirm),
        current: baseHashes,
        action: "review run",
        result: { ...okResult(value), ...result },
      });

    assert.equal(hint({ value: { skipped: true } }), undefined);
    assert.equal(hint({ ok: false }), undefined);
    assert.notEqual(hint({}), undefined);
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
    const expected = `Adjudicate findings — fill every ruling (${FIX_VALUES}), then ledger append <rulingsFile> --session <session>`;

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
  `Land ${task} — worktree land ${task} --session <session>`;

type Row = readonly [kind: string, data: JsonObject, by?: string];

const finished = (task: string, commit: string): Row => [
  "writer",
  finishedWriter(task, commit),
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
    launchedWriter(task, {
      launch,
      commit: COMMIT_A,
      taskSection: taskSection(loadPlan(fold(), manifest), task),
      seq: fold().lastSeq,
    }),
  ];

  await append(
    ["bind", paths, "orchestrator"],
    ["confirm", { spec: hashes().spec ?? null }, "user"],
    ["approval", { ...hashes() }, "user"],
    ["level", { level: "low" }, "orchestrator"],
    ["integrate", openedIntegration(f.root, COMMIT_A)]
  );
  await append(launched("T1"), launched(second));
  await append(finished(second, COMMIT_C), finished("T1", COMMIT_B));

  return {
    append,
    artifact: f.artifact,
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
          path: ".state/evidence/ev.log",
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

    const report = ({
      changed = {},
      more = [],
      current = baseHashes,
    }: {
      changed?: Partial<Record<keyof typeof base, LedgerRecord | null>>;
      more?: LedgerRecord[];
      current?: Hashes;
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
        result: okResult(),
      });

    const cleanup = "Clean up worktrees — worktree cleanup --session <session>";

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
    })) {
      assert.equal(report(change)?.slice(0, cleanup.length), cleanup, name);
    }

    for (const [name, change] of Object.entries({
      "a plan that changed after its approval": {
        current: { spec: SPEC_HASH, plan: `sha256:${"8".repeat(64)}` },
      },
      "a closed session": {
        more: [step(6, { phase: "closed", reason: "done" })],
      },
      "a squash that stopped halfway": {
        more: [
          step(6, {
            phase: "move-started",
            action: "squash",
            from: COMMIT_A,
            to: COMMIT_C,
            end: {
              phase: "squashed",
              commit: COMMIT_C,
              replaced: [COMMIT_A],
              ref: "refs/dispatch/test/squashed/1",
            },
          }),
        ],
      },
      "a written delivery without its commit": {
        changed: { delivered: written },
      },
    })) {
      assert.equal(report(change), undefined, name);
    }
  });

  const level = rec(1, "level", { level: "medium" });
  const confirm = rec(2, "confirm", { spec: SPEC_HASH }, "user", "Confirmed");

  const designBind = rec(3, "bind", {
    spec: "s.spec.md",
    design: "d.design.md",
  });

  const planBind = rec(5, "bind", {
    spec: "s.spec.md",
    design: "d.design.md",
    plan: "p.plan.md",
  });

  test("a fresh bind asks for the review of its plan, else of its design", () => {
    assert.equal(
      bindHint([level, confirm, designBind]),
      reviewOf("d.design.md")
    );

    // The approval of the design does not stand for the plan that follows it.
    const approval = rec(
      4,
      "approval",
      { spec: SPEC_HASH, design: DESIGN_HASH },
      "user",
      "Design approved"
    );

    assert.equal(
      textOf(
        bindHint([level, confirm, designBind, approval, planBind], {
          ...designHashes,
          plan: PLAN_HASH,
        })
      ),
      `${reviewOf("p.plan.md")}; ${CONDITION}`
    );
  });

  for (const [name, hint] of [
    ["the spec is unconfirmed", () => bindHint([level, designBind])],
    [
      "the spec changed after its confirmation",
      () =>
        bindHint([level, confirm, designBind], {
          ...designHashes,
          spec: `sha256:${"9".repeat(64)}`,
        }),
    ],
    [
      "the append was deduped",
      () => bindHint([level, confirm, designBind], designHashes, true),
    ],
    [
      "the bind holds a spec only",
      () =>
        bindHint([level, confirm, rec(3, "bind", { spec: "s.spec.md" })], {
          spec: SPEC_HASH,
        }),
    ],
    [
      "a later record follows the bind",
      () =>
        bindHint([
          level,
          confirm,
          designBind,
          rec(4, "ruling", {
            subject: "review:design-d.design:R1-F001",
            ruling: "accepted",
            rationale: "Fixed",
          }),
        ]),
    ],
  ] as const) {
    test(`a bind asks for no review when ${name}`, () => {
      assert.equal(hint(), undefined);
    });
  }

  test("a bind with no level asks for one", () => {
    const next = bindHint([confirm, designBind]);

    assert.deepEqual(typeof next === "object" && next.record.data, {
      level: "",
    });
  });

  test("a bound path that a shell could read as code or an option, or that overflows the hint, becomes a placeholder", () => {
    for (const plan of [
      "-draft.plan.md",
      "plans/my plan.plan.md",
      "$(id).plan.md",
      "a\nb.plan.md",
      `plans/${"x".repeat(240)}.plan.md`,
    ]) {
      assert.equal(
        textOf(
          bindHint(
            [level, confirm, rec(3, "bind", { spec: "s.spec.md", plan })],
            baseHashes
          )
        ),
        `${reviewOf("<artifact>")}; ${CONDITION}`,
        plan
      );
    }
  });

  const deliveredHint = (
    selected: string,
    phases: Parameters<typeof hintOf>[0]["phases"]
  ) =>
    hintOf({
      phases,
      fold: makeFold(
        rec(1, "level", { level: selected }),
        confirm,
        rec(3, "bind", { spec: "s.spec.md", plan: "p.plan.md" }),
        openedIntegrate(4)
      ),
      current: baseHashes,
      action: "worktree deliver",
      result: okResult({ committed: true }),
      session: "S",
    });

  test("a zero plan-review target at the selected level needs no approval for a hint", () => {
    const lowZero = { "plan-review": { targets: { low: 0 } } };

    assert.equal(
      deliveredHint("low", lowZero),
      "Complete report — report complete --session <session>"
    );
    assert.equal(deliveredHint("medium", lowZero), undefined);
    assert.equal(deliveredHint("low", {}), undefined);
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
        l.artifact(
          "p.plan.md",
          PLAN_SOURCE.replace(
            "src/b.ts\n- Purpose: implements behavior.",
            "src/b.ts\n- Purpose: redoes B."
          )
        );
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
      name: "a plan edit that names no task makes no candidate stale",
      change: async (l) => {
        await l.append(edit("plan", l.hashes().plan, []));
      },
      hint: LAND("T2"),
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

      await change(l);
      assert.equal(l.hint(), hint);
    });
  }

  test("a read-only action gets no hint while a candidate waits", async () => {
    const l = await landing();

    assert.equal(l.hint(), LAND("T2"));
    assert.equal(l.hint("ledger query"), undefined);
  });

  test("after a landed task, the next candidate waits for a pass of the plan command on the live tree", async () => {
    const l = await landed();
    const other = "d".repeat(40);

    assert.equal(l.hint(), undefined, "no evidence");

    for (const extra of [{ exit: 1 }, { clean: false }, { after: COMMIT_C }]) {
      await l.evidence(extra);
      assert.equal(l.hint(), undefined, JSON.stringify(extra));
    }

    await l.evidence();
    assert.equal(l.hint(), LAND("T2"));

    // A newer record of another command shows that the live tree moved on.
    await l.evidence({
      command: "node --version",
      tree: other,
      before: other,
      after: other,
    });
    assert.equal(l.hint(), undefined);
  });

  test("a fix or a caller sync after the pass asks for a new pass on the same tree", async () => {
    const l = await landed();
    const check = () => l.hint();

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
      await l.append(["integrate", data]);
      assert.equal(check(), undefined, data.phase);
      await l.evidence();
      assert.equal(check(), LAND("T2"), data.phase);
    }
  });

  test("every plan command needs its pass, and a plan with no command needs none", async () => {
    const command = '- `node -e "process.exit(0)"`';

    const two = await landed(
      PLAN_SOURCE.replace(command, `${command}\n- \`node --version\``)
    );

    await two.evidence();
    assert.equal(two.hint(), undefined);

    await two.evidence({ command: "node --version" });
    assert.equal(two.hint(), LAND("T2"));

    const none = await landed(
      PLAN_SOURCE.replace(
        command,
        "- None: every criterion is reviewed."
      ).replaceAll("· check", "· review")
    );

    assert.equal(none.hint("worktree land"), LAND("T2"));
  });

  test("a landing hint for an overlong task ID stays one line within the byte bound", async () => {
    const longTask = `T${"1".repeat(220)}`;
    const l = await landing(PLAN_SOURCE.replaceAll("T2", longTask), longTask);

    const clipped = defined(l.hint());

    assert.ok(clipped.startsWith("Land T111"));
    assert.ok(Buffer.byteLength(clipped, "utf-8") <= HINT_MAX_BYTES);
    assert.ok(!/[\r\n]/u.test(clipped));
  });

  test("the router puts the step hint in its reply and still answers when the hint read fails", async () => {
    const f = sessionFixture({ memory: true });

    f.artifact("s.spec.md", SPEC_SOURCE);
    f.artifact("p.plan.md", PLAN_SOURCE);

    const specHash = defined(currentHashes(f.root, { spec: "s.spec.md" }).spec);

    await recordLevel(f, "medium");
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

    const { output: bound } = await expectCall(f, 0, [
      "ledger",
      "append",
      bindFile,
    ]);

    assert.equal(bound.hint, `${reviewOf("p.plan.md")}; ${CONDITION}`);

    const review = async () => {
      const { output } = await expectCall(
        f,
        0,
        ["review", "run", "p.plan.md", "--host", "codex"],
        {
          handler: () =>
            Promise.resolve({
              ok: true,
              summary: "clean",
              value: {
                review: "plan-p.plan",
                round: 1,
                findingsCount: 0,
                stepBackDue: false,
              },
              exit: 0,
            }),
        }
      );

      return output.hint;
    };

    assert.match((await review()) ?? "", /^Review clean/u);

    writeDb(f.session, (tx) => {
      tx.prepare(
        "INSERT INTO ledger(seq, kind, key, by, at, record) VALUES (99, 'note', 'bad', 'tool', 'x', 'not json')"
      ).run();
    });

    assert.equal(await review(), undefined);
  });
});

const reopenedHint = (othersTotal: number, reused = false) =>
  hintOf({
    phases: {},
    fold: makeFold(),
    current: baseHashes,
    action: "worktree reopen",
    result: okResult({
      path: ".state/worktrees/integration",
      othersTotal,
      reused,
    }),
  }) ?? "";

describe("stepHint intake, approval, worktree and delivery rows", () => {
  const SCOPE_ROUND =
    'Scope Round map — wait for it, update it if the reply changed the spec; launch only if none started — brief explorer --objective "<objective>" --questions "<questions>" --output-path <path> --session <session>';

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
      lintRun(makeFold(planBind, { ...confirm, seq: 3 }), {
        confirm: { seq: 3, deduped: false },
      }),
      undefined
    );
    // A plain lint run after a user confirm with no bind records no confirm of its own.
    assert.equal(lintRun(makeFold(confirm), { kind: "spec" }), undefined);
  });

  test("a confirm hint is absent for a deduped append, an older confirm or a bind", () => {
    assert.equal(
      append(makeFold(confirm), baseHashes, { deduped: true }),
      undefined
    );
    assert.equal(
      append(makeFold(confirm, rec(2, "note", { text: "later" }))),
      undefined
    );
    assert.equal(append(makeFold(planBind, { ...confirm, seq: 3 })), undefined);
  });

  test("an approval of a bound plan points to the writer worktree with a brief", () => {
    assert.equal(
      append(makeFold(confirm, planBind, planApproval)),
      "Start writer — worktree create <task> --brief --session <session>"
    );
  });

  test("an approval of a design with no plan points to the resume status", () => {
    assert.equal(
      append(makeFold(confirm, designBind, designApproval), designHashes),
      "Seed increments — status show --resume --session <session>"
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
      "Render brief — brief render T1 --session <session>"
    );
  });

  test("a worktree with a brief points to the session-relative brief path", () => {
    assert.equal(
      createHint({ task: "T1", briefPath: briefFile }, sessionPath),
      "Launch writer — launch the writer on .state/briefs/writer-T1.md under <session>"
    );
  });

  test("a task that is unsafe or a brief path outside the session renders its placeholder", () => {
    assert.equal(
      createHint({ task: "T 1; rm" }),
      "Render brief — brief render <task> --session <session>"
    );
    assert.equal(
      createHint(
        { task: "T1", briefPath: path.resolve("elsewhere", "writer.md") },
        sessionPath
      ),
      "Launch writer — launch the writer on <briefPath> under <session>"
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
    const expected = "Complete report — report complete --session <session>";

    assert.equal(deliverHint({ committed: true }), expected);
    assert.equal(deliverHint({ committed: false, noop: true }), expected);
  });

  test("a reopening points to the change in its checkout, and a drop to the step that the session had left", () => {
    assert.equal(
      hintOf({
        phases: {},
        fold: afterCreate,
        current: baseHashes,
        action: "worktree reopen",
        result: okResult({ path: ".state/worktrees/integration" }),
      }),
      'Change .state/worktrees/integration under <session> — worktree commit --reason "<reason>" --session <session>'
    );

    const delivered = [
      openedIntegrate(1),
      rec(2, "integrate", {
        phase: "delivered",
        dest: { path: "/repo", branch: "main" },
        from: COMMIT_B,
        source: COMMIT_B,
        noop: true,
      }),
    ];

    const { key, data } = completionNote(makeFold(...delivered));

    const drop = (...completed: LedgerRecord[]) =>
      hintOf({
        phases: {},
        fold: makeFold(...delivered, ...completed),
        current: baseHashes,
        action: "worktree drop",
        result: okResult({ dropped: 1 }),
      });

    assert.match(drop() ?? "", /report complete/u);
    assert.match(
      drop({ ...rec(3, "note", data), key }) ?? "",
      /worktree cleanup/u
    );
  });

  test("a completed report offers a squash only when its result does, and a squash leads back to the report", () => {
    const delivered = rec(5, "integrate", {
      phase: "delivered",
      dest: { path: "/repo", branch: "main" },
      from: COMMIT_B,
      source: COMMIT_B,
      noop: true,
    });

    const hint = (action: string, value: unknown) =>
      hintOf({
        phases: {},
        fold: makeFold(
          confirm,
          planBind,
          planApproval,
          openedIntegrate(4),
          delivered
        ),
        current: baseHashes,
        action,
        result: okResult(value),
      });

    const plain = hint("report complete", {}) ?? "";
    const offer = hint("report complete", { squash: { commits: 12 } }) ?? "";

    assert.match(plain, /worktree cleanup/u);
    assert.doesNotMatch(plain, /squash/u);
    assert.ok(offer.startsWith(plain));
    assert.match(offer, /12 commits \(help worktree squash\)$/u);
    assert.match(
      hint("worktree squash", { commit: COMMIT_B }) ?? "",
      /report complete/u
    );
  });

  test("a completed report and a steering note offer to finalise the walkthrough, and a design session does not", () => {
    const delivered = rec(5, "integrate", {
      phase: "delivered",
      dest: { path: "/repo", branch: "main" },
      from: COMMIT_B,
      source: COMMIT_B,
      noop: true,
    });

    const FINALISE = /"finalise the walkthrough"/u;

    const hint = (value: unknown, bind = planBind, manifest = NO_MANIFEST) =>
      hintOf({
        phases: {},
        manifest,
        fold: makeFold(
          confirm,
          bind,
          planApproval,
          openedIntegrate(4),
          delivered
        ),
        current: baseHashes,
        action: "report complete",
        result: okResult(value),
      }) ?? "";

    const plain = hint({ pendingSteering: 0 });
    const behind = hint({ pendingSteering: 99_999 });

    const squashed = hint({ squash: { commits: 99_999 } });

    for (const offer of [plain, behind, squashed]) {
      assert.match(offer, /^Clean up worktrees — worktree cleanup /u);
      assert.match(offer, FINALISE);
      assert.ok(isBounded(offer) && !offer.endsWith("…"), offer);
    }

    assert.match(behind, /99999 changes behind/u);
    assert.doesNotMatch(plain, /behind/u);
    assert.match(squashed, /worktree squash\)$/u);

    const designed = rec(2, "bind", {
      spec: "s.spec.md",
      design: "d.design.md",
      plan: "p.plan.md",
    });

    for (const none of [
      hint({}, designed),
      hint({}, planBind, { ...NO_MANIFEST, increment: "I01" }),
    ]) {
      assert.doesNotMatch(none, FINALISE);
    }

    const noted =
      append(makeFold(planBind), baseHashes, { pendingSteering: 99_999 }) ?? "";

    assert.match(noted, /99999 changes behind/u);
    assert.match(noted, FINALISE);
    assert.ok(isBounded(noted) && !noted.endsWith("…"), noted);
    assert.doesNotMatch(
      append(makeFold(planBind), baseHashes, { pendingSteering: 0 }) ?? "",
      FINALISE
    );
  });

  test("a new reopening that left commits out says how one joins", () => {
    const left = reopenedHint(2);

    assert.match(left, /worktree drop.*--include/u);
    assert.ok(isBounded(left) && !left.endsWith("…"), left);
    assert.doesNotMatch(reopenedHint(0), /--include/u);
    assert.doesNotMatch(reopenedHint(2, true), /--include/u);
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
      'Ground — brief explorer --objective "<objective>" --questions "<questions>" --output-path <path> --session <session>'
    );
    assert.equal(
      sessionInitHint(true),
      "Resume session — status show --resume --session <session>"
    );
  });
});

const CONDITION =
  "append record only after the user approves this version, with the user's own words in quote";

/** A session with a confirmed spec, and a plan and a design that pin it. */
const planRoute = async () => {
  const f = sessionFixture({ memory: true });
  f.artifact("work.spec.md", cleanSpec());
  const spec = defined(currentHashes(f.root, { spec: "work.spec.md" }).spec);

  const pinned = (source: string) =>
    source.replace(
      /^> \*\*Parent:\*\*.*$/mu,
      () => `> **Parent:** \`work.spec.md\` · ${spec}`
    );

  const plan = f.artifact("work.plan.md", pinned(cleanPlan()));
  const design = f.artifact("work.design.md", pinned(designSource()));

  const append = async (kind: string, data: JsonObject, by = "orchestrator") =>
    await appendRecords(
      f.session,
      {
        kind,
        by,
        key: `${kind}-${foldLedger(f.session).lastSeq + 1}`,
        ...(by === "user" && { quote: "Yes" }),
        data,
      },
      f.deps
    );

  const bound = () => binding(foldLedger(f.session));
  const hashes = () => currentHashes(f.root, bound());

  return {
    ...f,
    plan,
    design,
    spec,
    append,
    hashes,
    confirm: async () => await append("confirm", { spec }, "user"),
    /** The record that a clean lint of `file` shows. */
    lint: async (file: string) => {
      const { output } = await expectCall(f, 0, ["lint", "run", file]);

      return output.record;
    },
    send: async (record: unknown, exit = 0) => {
      const { output } = await expectCall(f, exit, [
        "ledger",
        "append",
        "--json",
        JSON.stringify(record),
      ]);

      return output;
    },
    /** The hint of `action` over the session as it stands. */
    offered: (
      action = "ledger append",
      value: unknown = {},
      phases: Parameters<typeof hintOf>[0]["phases"] = {}
    ) => {
      const hint = replyOf({
        phases,
        fold: foldLedger(f.session),
        current: hashes(),
        action,
        result: okResult(value),
        session: f.session,
        manifest: readManifest(f.session),
      });

      return typeof hint === "object" ? hint : undefined;
    },
    /** A finished round of the plan or design review, with one SHOULD finding per id. */
    round: (
      kind: "plan" | "design",
      number: number,
      ids: readonly string[] = [],
      { cap = 2 } = {}
    ) => {
      const file = kind === "plan" ? plan : design;

      saveRound(f.session, `${kind}-work.${kind}`, number, {
        metadata: {
          cap,
          level: "medium",
          spec: { path: path.join(f.root, "work.spec.md"), hash: spec },
          target: artifactHash(kind, fs.readFileSync(file, "utf-8")),
          artifactPath: file,
        },
        findings: ids.map((id) => seededFinding(id, "SHOULD")),
      });
    },
    rule: async (
      id: string,
      ruling: "accepted" | "rejected",
      kind: "plan" | "design" = "plan"
    ) =>
      await append("ruling", {
        subject: `review:${kind}-work.${kind}:${id}`,
        ruling,
        rationale: "Checked",
        ...(ruling === "accepted" && { fix: "proposed" }),
      }),
  };
};

type Route = Awaited<ReturnType<typeof planRoute>>;

const clean = { findingsCount: 0, stepBackDue: false };

const kindOf = (route: Route, action?: string, value?: unknown) =>
  route.offered(action, value)?.record.kind;

/** A route with the spec confirmed, `kind` bound and the level recorded. */
const reviewed = async (kind: "plan" | "design" = "plan") => {
  const route = await planRoute();
  await route.confirm();
  await route.append("bind", {
    spec: "work.spec.md",
    [kind]: `work.${kind}.md`,
  });
  await route.append("level", { level: "medium" });

  return route;
};

describe("records on the plan route", () => {
  test("each shown record is accepted once its empty places are filled, and the approval only with the user's quote", async () => {
    const route = await planRoute();
    await route.confirm();

    const bind = defined(await route.lint(route.plan));
    assert.deepEqual(bind, {
      kind: "bind",
      by: "orchestrator",
      key: "bind:2",
      data: { spec: "work.spec.md", plan: "work.plan.md" },
    });

    const appended = await route.send(bind);
    const level = defined(appended.record);
    assert.deepEqual(level.data, { level: "" });

    const asked = await route.send({ ...level, data: { level: "medium" } });
    const approval = defined(asked.record);
    assert.deepEqual(approval, {
      kind: "approval",
      by: "user",
      quote: "",
      key: "approval:4",
      data: route.hashes(),
    });
    assert.ok(defined(asked.hint).endsWith(CONDITION), asked.hint);
    assert.ok(isBounded(defined(asked.hint)), asked.hint);
    await route.send(approval, 1);

    // A recorded non-intent edit leaves the shown record valid.
    fs.appendFileSync(route.plan, "\nClarified.\n");
    await expectCall(route, 0, [
      "lint",
      "run",
      route.plan,
      "--class",
      "non-intent",
      "--rationale",
      "Clarify",
      "--affects",
      "T1",
      "--diff-ref",
      "d",
    ]);
    await route.send({ ...approval, quote: "Approved" });
  });

  test("a plan with warnings gets the bind record and is told to weigh them; one with errors gets none", async () => {
    const route = await planRoute();
    await route.confirm();

    const linted = (errors: string[], warnings: string[]) =>
      replyOf({
        phases: {},
        fold: foldLedger(route.session),
        current: route.hashes(),
        action: "lint run",
        args: [route.plan],
        session: route.session,
        manifest: readManifest(route.session),
        result: okResult({ kind: "plan", errors, warnings }),
      });

    const warned = linted([], ["L1 code: message"]);

    assert.ok(typeof warned === "object");
    assert.equal(warned.record.kind, "bind");
    assert.match(warned.hint, /weigh the warnings/u);
    assert.ok(isBounded(warned.hint), warned.hint);
    assert.doesNotMatch(textOf(linted([], [])) ?? "", /warnings/u);
    assert.equal(linted(["L1 code: message"], []), undefined);
  });

  test("a design gets a bind record; an unconfirmed spec and a bound plan get none", async () => {
    const route = await planRoute();
    assert.equal(await route.lint(route.plan), undefined);

    await route.confirm();
    const bind = defined(await route.lint(route.design));
    assert.deepEqual(bind.data, {
      spec: "work.spec.md",
      design: "work.design.md",
    });
    await route.send(bind);

    // A plan under a bound design traces one of its increments.
    fs.writeFileSync(
      route.plan,
      cleanPlan(
        traceability(
          "I01",
          fs.readFileSync(route.design, "utf-8"),
          "src/i01.ts"
        ).join("\n")
      )
        .replace(
          /^> \*\*Parent:\*\*.*$/mu,
          "> **Parent:** `work.design.md` · I01"
        )
        .replace("[NEW] src/work.ts", "[NEW] src/i01.ts")
    );
    const planned = defined(await route.lint(route.plan));
    assert.deepEqual(planned.data, {
      spec: "work.spec.md",
      design: "work.design.md",
      plan: "work.plan.md",
    });
    await route.send(planned);
    assert.equal(await route.lint(route.plan), undefined);
  });

  test("a design linted under a bound plan gets no record, which would unbind the plan", async () => {
    const route = await planRoute();
    await route.confirm();
    await route.send(defined(await route.lint(route.plan)));
    assert.equal(await route.lint(route.design), undefined);
  });

  test("a level above high is accepted with the user as author and a quote", async () => {
    const route = await planRoute();
    await route.confirm();
    const bind = defined(await route.lint(route.plan));
    const appended = await route.send(bind);
    const level = defined(appended.record);

    await route.send({
      ...level,
      by: "user",
      quote: "Use xhigh",
      data: { level: "xhigh" },
    });
  });

  test("a clean round of a plan or design review shows the approval record", async () => {
    for (const kind of ["plan", "design"] as const) {
      const route = await reviewed(kind);
      route.round(kind, 1);

      assert.deepEqual(
        route.offered("review run", clean)?.record.data,
        route.hashes(),
        kind
      );
    }
  });

  test("a partial ruling and an accepted finding on an unchanged artifact hold the approval record back", async () => {
    const partial = await reviewed();
    partial.round("plan", 1, ["R1-F001", "R1-F002"]);
    await partial.rule("R1-F001", "rejected");
    assert.equal(kindOf(partial), undefined);

    const unfixed = await reviewed();
    unfixed.round("plan", 1, ["R1-F001"]);
    await unfixed.rule("R1-F001", "accepted");
    assert.equal(kindOf(unfixed), undefined);
  });

  test("an owed light review and an admitted follow-up round hold the approval record back", async () => {
    for (const kind of ["plan", "design"] as const) {
      for (const cap of [1, 2]) {
        const route = await reviewed(kind);
        route.round(kind, 1, ["R1-F001"], { cap });
        await route.rule("R1-F001", "accepted", kind);

        const before = defined(route.hashes()[kind]);
        fs.appendFileSync(route[kind], "\nFixed.\n");
        await route.append("edit", {
          artifact: kind,
          before,
          after: defined(route.hashes()[kind]),
          class: "non-intent",
          affects: [],
          rationale: "Fix",
          diffRef: "d",
        });

        assert.equal(kindOf(route), undefined, `${kind} cap ${cap}`);
      }
    }
  });

  test("the last ruling of a round with only rejected findings shows the approval record", async () => {
    const route = await reviewed();
    route.round("plan", 1, ["R1-F001"]);
    assert.equal(kindOf(route), undefined);

    await route.rule("R1-F001", "rejected");
    assert.equal(kindOf(route), "approval");
  });

  test("a design waits for its review round before the approval record", async () => {
    const route = await reviewed("design");
    await route.append("note", { text: "Started" });

    assert.equal(kindOf(route), undefined);
  });

  test("a plan whose review has open findings gets no approval record with its first level", async () => {
    const route = await planRoute();
    await route.confirm();
    await route.append("bind", { spec: "work.spec.md", plan: "work.plan.md" });
    route.round("plan", 1, ["R1-F001"]);
    await route.append("level", { level: "medium" });

    assert.equal(kindOf(route), undefined);
  });

  test("an open gate, a level that needs no approval and an increment session get no approval record", async () => {
    const route = await reviewed();
    route.round("plan", 1);
    const phases = { "plan-review": { targets: { medium: 0 } } };

    assert.equal(route.offered("review run", clean, phases), undefined);
    patchManifest(route.session, { increment: "I01" });
    assert.equal(kindOf(route, "review run", clean), undefined);
    patchManifest(route.session, { increment: undefined });
    assert.equal(kindOf(route, "review run", clean), "approval");

    await route.append("approval", { ...route.hashes() }, "user");
    assert.equal(kindOf(route, "review run", clean), undefined);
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

  test("a level change append reads the coding entry of the session host", async () => {
    const f = sessionFixture();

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

    const config = readConfig(f.root);

    // A level with no entry of its own takes the entry of the level below it.
    assert.equal(
      codingLaunchAt(config, "claude", "medium"),
      "launch: model w1, no effort set"
    );
    assert.equal(codingLaunchAt(config, "codex", "high"), undefined);
    assert.equal(codingLaunchAt(config, null, "high"), undefined);

    f.deps.skillRoot = f.root;
    patchManifest(f.session, { host: "claude" });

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

      const { output } = await expectCall(f, 0, ["ledger", "append", file]);

      return output.hint;
    };

    await append("low");
    assert.equal(
      await append("high"),
      "Coding tier at high — launch: model w3, effort high, else w4"
    );
  });
});

/** A session with a spec, and the verifier brief of one checkout with the record that its reply hands over. */
const verifierRoute = () => {
  const f = sessionFixture({ memory: true });
  f.artifact("work.spec.md", cleanSpec());

  const write = (relative: string, text: string) => {
    const file = path.join(f.session, relative);

    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
  };

  const render = async (checkoutPath: string, ...flags: string[]) => {
    const { output } = await expectCall(f, 0, [
      "brief",
      "verifier",
      "--checkout-path",
      checkoutPath,
      "--base",
      COMMIT_A,
      "--spec-path",
      path.join(f.root, "work.spec.md"),
      "--host",
      "codex",
      ...flags,
    ]);

    const { value } = output;

    assert.ok(isRecord(value) && isRecord(value["record"]));

    const { record } = value;
    const { data } = record;
    const hint = defined(output.hint);

    assert.ok(isBounded(hint), hint);
    assertAcceptedFlags(hint);

    assert.ok(isRecord(data));

    return { ...record, data };
  };

  return { ...f, write, render };
};

const filled = <Data extends object>(data: Data) => ({
  ...data,
  head: COMMIT_A,
  reason: "Verified",
  open: [],
});

describe("the verification record of a verifier brief", () => {
  test("is refused as handed over, and accepted once its empty fields are filled", async () => {
    const route = verifierRoute();
    const record = await route.render(route.root, "--cycle", "1");

    assert.equal("key" in record, false);
    assert.deepEqual(record.data, {
      phase: "verification",
      cycle: 1,
      head: "",
      reason: "",
      open: [""],
      report: "verification/1/report.txt",
      claims: ["verification/1/claims.json"],
      spec: "work.spec.md",
      target: "other",
    });
    assert.throws(() => validateRecord(record), { reason: "invalid-record" });

    const data = filled(record.data);

    // The issues stay to be ruled although every other field is filled.
    assert.throws(
      () => validateRecord({ ...record, data: { ...data, open: [""] } }),
      {
        reason: "invalid-record",
      }
    );
    route.write("verification/1/report.txt", "Report");
    route.write("verification/1/claims.json", JSON.stringify({ rows: [] }));
    await expectCall(route, 0, [
      "ledger",
      "append",
      "--json",
      JSON.stringify({ ...record, data }),
    ]);
  });

  test("after a lost lead, names the earlier unrecorded claims file before the assigned one", async () => {
    const route = verifierRoute();
    await route.render(route.root, "--cycle", "1");
    route.write("verification/1/claims.json", JSON.stringify({ rows: [] }));

    const { data } = await route.render(route.root, "--cycle", "1");

    assert.deepEqual(data["claims"], [
      "verification/1/claims.json",
      "verification/1/claims-2.json",
    ]);
    assert.equal(data["report"], "verification/1/report-2.txt");
  });

  test("of a re-check gives the late fixes, and names another checkout than the open integration's as other", async () => {
    const route = verifierRoute();
    const checkout = path.join(route.session, INTEGRATION_PATH);

    fs.mkdirSync(checkout, { recursive: true });

    for (const [by, data] of [
      ["tool", openedIntegration(route.root, COMMIT_A)],
      [
        "orchestrator",
        {
          phase: "verification",
          cycle: 1,
          outcome: "no-op",
          head: COMMIT_A,
          reason: "Nothing to run",
          open: [],
        },
      ],
      ["tool", { phase: "fix", commit: COMMIT_B, reason: "Repair" }],
      [
        "orchestrator",
        {
          phase: "verification-recheck",
          cycle: 1,
          head: COMMIT_B,
          reason: "Late fix",
        },
      ],
    ] as const) {
      await appendRecords(
        route.session,
        { kind: "integrate", by, data },
        route.deps
      );
    }

    const { data: own } = await route.render(checkout);

    assert.deepEqual(own["covers"], [COMMIT_B]);
    assert.equal(own["target"], undefined);

    const { data: other } = await route.render(route.root);

    assert.equal(other["target"], "other");
  });
});
