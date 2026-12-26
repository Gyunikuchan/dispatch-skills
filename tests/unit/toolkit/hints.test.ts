import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, test } from "node:test";

import { readConfig } from "../../../skills/dispatch/scripts/lib/config.ts";
import type { JsonObject } from "../../../skills/dispatch/scripts/lib/json.ts";
import { writeDb } from "../../../skills/dispatch/scripts/lib/session-db.ts";
import { readManifest } from "../../../skills/dispatch/scripts/lib/session.ts";
import type { Manifest } from "../../../skills/dispatch/scripts/lib/session.ts";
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
import type {
  Hashes,
  LedgerRecord,
} from "../../../skills/dispatch/scripts/toolkit/records.ts";
import { minimalSpec, planOf } from "../../helpers/artifacts.ts";
import { defined } from "../../helpers/guards.ts";
import {
  openedIntegration,
  recordLevel,
  launchedWriter,
  finishedWriter,
} from "../../helpers/ledger-setup.ts";
import { expectCall } from "../../helpers/session-call.ts";
import { sessionFixture } from "../../helpers/session-world.ts";
import { ledgerRow } from "./helpers/ledger-row.ts";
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
  objective: "S",
  createdAt: "2026-01-01T00:00:00.000Z",
};

/** A case with no candidate reads no manifest. */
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
    result: { ok: boolean; value: unknown };
  }) =>
  stepHint(defined(actionContract(action)).hint, result.ok, () => ({
    ...view,
    value,
    session,
    manifest,
    codingLaunch,
  }));

const isBounded = (hint: string) =>
  Buffer.byteLength(hint, "utf-8") <= HINT_MAX_BYTES;

const reviewOf = (target: string) =>
  `Run review — help review run — review run ${target} --session <session> [--pins <pins>]`;

const bindHint = (
  records: LedgerRecord[],
  current: Hashes = designHashes,
  deduped = false
) =>
  hintOf({
    phases: {},
    fold: makeFold(...records),
    current,
    action: "ledger append",
    result: okResult({ seq: records.at(-1)?.seq, deduped }),
  });

const openedIntegrate = (seq: number) =>
  rec(seq, "integrate", openedIntegration("/repo", COMMIT_A), "tool");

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

  const OWED_NOTE = "; owed fix-review-lite note: ";

  test("an owed lite round replaces the clean hint, with its review name whole", () => {
    // The longest review name the hint must hold whole is 40 bytes.
    for (const review of ["plan-work.plan", "x".repeat(40)]) {
      const hint = reviewHint(planBind, { owedLite: { review, round: 12 } });

      assert.equal(
        hint,
        `Fix-review-lite owed — help brief fix-review-lite — skip a text-only round: brief fix-review-lite --skip --reason "<reason>" --session <session>; owed ${review} round 12`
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
        `Adjudicate findings — help ruling — fill every ruling (${FIX_VALUES}), then ledger append rulings.json --session <session>${OWED_NOTE}${shown} round 1`
      );
    }
  });

  for (const [name, value, review, file] of [
    [
      "a long rulings path gives way before the owed round",
      { findingsCount: 2, rulingsFile: RULINGS_FILE },
      "plan-work.plan",
      "<rulingsFile>",
    ],
    [
      "a long review name is clipped after its first letters",
      { findingsCount: 2, rulingsFile: RULINGS_FILE },
      "plan-".padEnd(300, "x"),
      "<rulingsFile>",
    ],
    [
      "the longer step-back text clips the review name too",
      { stepBackDue: true, rulingsFile: RULINGS_FILE },
      "plan-".padEnd(300, "x"),
      "<rulingsFile>",
    ],
    [
      "a short rulings path stays and the review name is clipped",
      { findingsCount: 2, rulingsFile: "rulings.json" },
      "plan-".padEnd(41, "x"),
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
    })) {
      assert.equal(report(change), cleanup, name);
    }

    for (const [name, change] of Object.entries({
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
      bindHint([level, confirm, designBind, approval, planBind], {
        ...designHashes,
        plan: PLAN_HASH,
      }),
      reviewOf("p.plan.md")
    );
  });

  for (const [name, hint] of [
    ["no level is selected", () => bindHint([confirm, designBind])],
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

  test("a bound path that a shell could read as code or an option, or that overflows the hint, becomes a placeholder", () => {
    for (const plan of [
      "-draft.plan.md",
      "plans/my plan.plan.md",
      "$(id).plan.md",
      "a\nb.plan.md",
      `plans/${"x".repeat(240)}.plan.md`,
    ]) {
      assert.equal(
        bindHint(
          [level, confirm, rec(3, "bind", { spec: "s.spec.md", plan })],
          baseHashes
        ),
        reviewOf("<artifact>"),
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
      "Complete report — help report complete — report complete --session <session>"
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

    const check = (...args: Parameters<typeof checkResult>) =>
      l.hint("check run", checkResult(...args));

    assert.equal(check(COMMIT_B), undefined, "no evidence");

    for (const extra of [
      { exit: 1 },
      { clean: false },
      { after: COMMIT_C },
      { tree: other, before: other, after: other },
    ]) {
      await l.evidence(extra);
      assert.equal(check(COMMIT_B), undefined, JSON.stringify(extra));
    }

    await l.evidence();
    assert.equal(check(COMMIT_B), LAND("T2"));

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
  });

  test("a fix or a caller sync after the pass asks for a new pass on the same tree", async () => {
    const l = await landed();
    const check = () => l.hint("check run", checkResult(COMMIT_B));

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
    assert.equal(two.hint("check run", checkResult(COMMIT_B)), undefined);

    await two.evidence({ command: "node --version" });
    assert.equal(two.hint("check run", checkResult(COMMIT_B)), LAND("T2"));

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

    assert.equal(bound.hint, reviewOf("p.plan.md"));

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

describe("stepHint intake, approval, worktree and delivery rows", () => {
  const SCOPE_ROUND =
    'Scope Round — help brief explorer — brief explorer --objective "<objective>" --questions "<questions>" --output-path <path> --session <session>';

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
      "Start writer — help worktree create — worktree create <task> --brief --session <session>"
    );
  });

  test("an approval of a design with no plan points to the resume status", () => {
    assert.equal(
      append(makeFold(confirm, designBind, designApproval), designHashes),
      "Seed increments — help increment — status show --resume --session <session>"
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
      "Render brief — help brief render — brief render T1 --session <session>"
    );
  });

  test("a worktree with a brief points to the session-relative brief path", () => {
    assert.equal(
      createHint({ task: "T1", briefPath: briefFile }, sessionPath),
      "Launch writer — help worktree create — launch the writer on .state/briefs/writer-T1.md under <session>"
    );
  });

  test("a task that is unsafe or a brief path outside the session renders its placeholder", () => {
    assert.equal(
      createHint({ task: "T 1; rm" }),
      "Render brief — help brief render — brief render <task> --session <session>"
    );
    assert.equal(
      createHint(
        { task: "T1", briefPath: path.resolve("elsewhere", "writer.md") },
        sessionPath
      ),
      "Launch writer — help worktree create — launch the writer on <briefPath> under <session>"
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

  test("a reopening points to the change in its checkout, and a drop to the step that the session had left", () => {
    assert.equal(
      hintOf({
        phases: {},
        fold: afterCreate,
        current: baseHashes,
        action: "worktree reopen",
        result: okResult({ path: ".state/worktrees/integration" }),
      }),
      'Change .state/worktrees/integration under <session> — help worktree commit — worktree commit --reason "<reason>" --session <session>'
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

    assert.match(drop() ?? "", /help report complete/u);
    assert.match(
      drop({ ...rec(3, "note", data), key }) ?? "",
      /help worktree cleanup/u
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

    assert.match(plain, /help worktree cleanup/u);
    assert.doesNotMatch(plain, /squash/u);
    assert.ok(offer.startsWith(plain));
    assert.match(offer, /12 commits \(help worktree squash\)$/u);
    assert.match(
      hint("worktree squash", { commit: COMMIT_B }) ?? "",
      /help report complete/u
    );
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
      'Ground — help brief explorer — brief explorer --objective "<objective>" --questions "<questions>" --output-path <path> --session <session>'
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
