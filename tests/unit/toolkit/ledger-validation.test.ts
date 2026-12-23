import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";

import type { JsonObject } from "../../../skills/dispatch/scripts/lib/json.ts";
import {
  insertLedgerRows,
  writeDb,
} from "../../../skills/dispatch/scripts/lib/session-db.ts";
import { main } from "../../../skills/dispatch/scripts/toolkit/cli.ts";
import { parseRepositoryNoteKey } from "../../../skills/dispatch/scripts/toolkit/domain/ids.ts";
import {
  appendRecords,
  stampRecords,
} from "../../../skills/dispatch/scripts/toolkit/ledger-append.ts";
import { foldLedger } from "../../../skills/dispatch/scripts/toolkit/ledger.ts";
import { SUMMARY_MAX_BYTES } from "../../../skills/dispatch/scripts/toolkit/output.ts";
import {
  defaultKey,
  KINDS,
  latest,
  validateRecord,
} from "../../../skills/dispatch/scripts/toolkit/records.ts";
import type { RecordInput } from "../../../skills/dispatch/scripts/toolkit/records.ts";
import { addCriterion, planSource } from "../../e2e/helpers/toolkit-repo.ts";
import { appendOne } from "../../helpers/append-one.ts";
import { defined, isError, narrow, toolFailure } from "../../helpers/guards.ts";
import { recordInput } from "./helpers/ledger-row.ts";
import { sessionFixture } from "./helpers/session.ts";

const record = (kind: string, data: JsonObject) => ({
  kind,
  data,
  key: "binding",
  by: "user",
  quote: "Approved",
});

test("bindings and approvals both require a spec and a plan or design", () => {
  const hash = `sha256:${"a".repeat(64)}`;

  for (const data of [
    { spec: "s.spec.md", design: "d.design.md" },
    { spec: "s.spec.md", plan: "p.plan.md" },
  ]) {
    assert.doesNotThrow(() => validateRecord(record("bind", data)));
  }

  for (const data of [{ spec: "s.spec.md" }, { design: "d.design.md" }]) {
    assert.throws(() => validateRecord(record("bind", data)), {
      reason: "invalid-record",
    });
  }

  for (const data of [
    { spec: hash, design: hash },
    { spec: hash, plan: hash },
    { spec: hash, plan: hash, design: hash },
    { spec: hash, design: hash, allIncrements: true },
    { spec: hash, design: hash, allIncrements: false },
    { spec: hash, plan: hash, allIncrements: true },
  ]) {
    assert.doesNotThrow(() => validateRecord(record("approval", data)));
  }

  for (const data of [
    { spec: hash },
    { spec: hash, allIncrements: true },
    { plan: hash, design: hash },
    { spec: hash, design: hash, allIncrements: "yes" },
    { spec: hash, design: hash, extra: true },
  ]) {
    assert.throws(() => validateRecord(record("approval", data)), {
      reason: "invalid-record",
    });
  }
});

const SEEDED_DIR = ".scratch/dispatch-skills/20261207T1822Z-design-i01-x";
const INCREMENT_COMMIT = "c".repeat(40);

const keyPart = (value: unknown) => (typeof value === "string" ? value : "?");

// The tool seeds keyless; an orchestrator keys every other phase by its attempt.
const incrementRecord = (
  data: JsonObject,
  attempt = 1
): Parameters<typeof recordInput>[0] =>
  data["phase"] === "seeded"
    ? { kind: "increment", by: "tool", data }
    : {
        kind: "increment",
        by: "orchestrator",
        key: `increment:${keyPart(data["increment"])}:${keyPart(data["phase"])}:${attempt}`,
        data,
      };

const INCREMENT_PHASES = {
  seeded: { phase: "seeded", increment: "I01", sessionDir: SEEDED_DIR },
  launched: { phase: "launched", increment: "I02", sessionDir: SEEDED_DIR },
  completed: {
    phase: "completed",
    increment: "I10",
    sessionDir: SEEDED_DIR,
    commit: INCREMENT_COMMIT,
    walkthrough: `${SEEDED_DIR}/x.walkthrough.md`,
  },
  blocked: {
    phase: "blocked",
    increment: "I100",
    sessionDir: SEEDED_DIR,
    reason: "needs a user decision",
  },
};

type IncrementPhase = keyof typeof INCREMENT_PHASES;

type FieldValue =
  | string
  | number
  | boolean
  | FieldValue[]
  | { [field: string]: FieldValue };

interface Fields {
  [field: string]: FieldValue;
}

test("ledger authority is limited to approval, exceptions and user-selected levels", () => {
  const hash = `sha256:${"a".repeat(64)}`;
  const commit = "b".repeat(40);

  const dest = { branch: "main", path: "/repo" };

  const data = new Map<string, Fields[]>(
    Object.entries({
      bind: [{ spec: "spec.md", plan: "plan.md", design: "design.md" }],
      approval: [{ spec: hash, plan: hash, design: hash }],
      confirm: [{ spec: hash }],
      level: ["low", "medium", "high", "xhigh", "max"].map((level) => ({
        level,
      })),
      waiver: [{ criterion: "SC1", reason: "User accepted the limit" }],
      "manual-complete": [
        { criterion: "SC1", evidence: "User observed the result" },
      ],
      escalation: [
        { id: "decision", state: "open", summary: "Need an intent decision" },
      ],
      ruling: [
        {
          subject: "review:plan-work.plan:R1-F001",
          ruling: "accepted",
          fix: "proposed",
          rationale: "Verified defect",
        },
      ],
      note: [{ text: "Resume from status" }],
      edit: [
        {
          artifact: "plan",
          before: hash,
          after: hash,
          class: "non-intent",
          affects: [],
          rationale: "Clarify command",
          diffRef: "diff.md",
        },
      ],
      evidence: [
        {
          command: "npm test",
          tree: commit,
          clean: true,
          before: commit,
          after: commit,
          exit: 0,
          path: "result.json",
        },
      ],
      writer: [
        {
          phase: "launched",
          task: "task",
          path: "/writer",
          base: { commit, taskSection: hash, seq: 0 },
        },
        { phase: "finished", task: "task", launch: 1, candidate: commit },
        { phase: "abandoned", task: "task", launch: 1, reason: "Retry" },
      ],
      integrate: [
        {
          phase: "opened",
          path: "/integration",
          branch: "session",
          base: commit,
          dest,
        },
        {
          phase: "verification",
          cycle: 1,
          outcome: "no-op",
          head: commit,
          reason: "Nothing runnable",
          open: [],
        },
        {
          phase: "final-integration",
          head: commit,
          checks: ["npm test"],
          outcome: "passed",
        },
        { phase: "started", task: "task", candidate: commit },
        { phase: "conflict", task: "task", paths: ["source.ts"] },
        { phase: "done", task: "task", commit },
        {
          phase: "abandoned",
          task: "task",
          candidate: commit,
          reason: "Retry",
        },
        { phase: "fix", commit, reason: "Review repair" },
        {
          phase: "test-cleanup",
          from: commit,
          fromTree: commit,
          to: commit,
          deleted: 1,
          merged: 0,
        },
        {
          phase: "deliver-started",
          dest,
          from: commit,
          source: commit,
        },
        {
          phase: "delivered",
          dest,
          from: commit,
          source: commit,
        },
        { phase: "closed", reason: "Session complete" },
      ],
      focus: [
        {
          bullets: [
            { text: "Review the completion gate", evidence: "src/report.ts" },
          ],
        },
      ],
      increment: [
        { phase: "seeded", increment: "I01", sessionDir: "session" },
        { phase: "launched", increment: "I01", sessionDir: "session" },
        {
          phase: "completed",
          increment: "I01",
          sessionDir: "session",
          commit,
          walkthrough: "walkthrough.md",
        },
        {
          phase: "blocked",
          increment: "I01",
          sessionDir: "session",
          reason: "Needs a decision",
        },
      ],
    })
  );

  assert.deepEqual([...data.keys()].toSorted(), [...KINDS].toSorted());

  for (const kind of KINDS) {
    for (const value of defined(data.get(kind))) {
      // eslint-disable-next-line typescript/no-base-to-string -- fixture value is a validated string at runtime.
      const tag = String(value["phase"] ?? value["level"] ?? "record");

      const input = {
        kind,
        key: kind === "increment" ? `increment:I01:${tag}:1` : `${kind}:${tag}`,
        data: value,
      };

      const userOnly =
        ["approval", "confirm", "waiver", "manual-complete"].includes(kind) ||
        // eslint-disable-next-line typescript/no-base-to-string -- fixture value is a validated string at runtime.
        (kind === "level" && ["xhigh", "max"].includes(String(value["level"])));

      const label = input.key;
      assert.doesNotThrow(
        () =>
          validateRecord({
            ...input,
            by: "user",
            quote: "I approve this action.",
          }),
        label
      );

      if (userOnly) {
        for (const by of ["orchestrator", "tool"]) {
          assert.throws(
            () =>
              validateRecord({
                ...input,
                by,
                quote: "I approve this action.",
              }),
            { reason: "user-only" },
            `${label} rejects ${by}`
          );
        }

        for (const quote of [undefined, "", "   "]) {
          assert.throws(
            () =>
              validateRecord({
                ...input,
                by: "user",
                ...(!(quote === undefined) && { quote }),
              }),
            { reason: "user-only" },
            `${label} requires a user quote`
          );
        }
      } else {
        assert.doesNotThrow(
          () => validateRecord({ ...input, by: "orchestrator" }),
          label
        );
      }
    }
  }
});

test("each increment phase accepts exactly its fields and refuses a missing one", () => {
  for (const [phase, data] of Object.entries(INCREMENT_PHASES)) {
    assert.doesNotThrow(
      () => validateRecord(incrementRecord(data)),
      `${phase} accepts its fields`
    );

    for (const field of Object.keys(data).filter((name) => name !== "phase")) {
      const without = Object.fromEntries(
        Object.entries(data).filter(([name]) => name !== field)
      );

      assert.throws(
        () => validateRecord(incrementRecord(without)),
        { reason: "invalid-record" },
        `${phase} refuses a missing ${field}`
      );
    }

    assert.throws(
      () => validateRecord(incrementRecord({ ...data, extra: "x" })),
      { reason: "invalid-record" },
      `${phase} refuses an unknown field`
    );
  }

  assert.throws(
    () =>
      validateRecord(
        incrementRecord({
          ...INCREMENT_PHASES.launched,
          commit: INCREMENT_COMMIT,
        })
      ),
    { reason: "invalid-record" }
  );
  assert.throws(
    () =>
      validateRecord(incrementRecord({ phase: "retired", increment: "I01" })),
    { reason: "invalid-record" }
  );
});

const finalIntegration = (data: JsonObject) => ({
  kind: "integrate",
  by: "orchestrator",
  key: "final-integration",
  data: { phase: "final-integration", ...data },
});

test("a final-integration record needs a Git head, a non-empty list of commands and a passed outcome", () => {
  const valid = {
    head: INCREMENT_COMMIT,
    checks: ["npm test", "npm run typecheck"],
    outcome: "passed",
  };

  assert.doesNotThrow(() => validateRecord(finalIntegration(valid)));

  for (const [name, data] of Object.entries({
    "a non-hex head": { ...valid, head: "main" },
    "a short head": { ...valid, head: "c".repeat(7) },
    "an empty checks list": { ...valid, checks: [] },
    "a blank check": { ...valid, checks: ["npm test", "  "] },
    "a checks string": { ...valid, checks: "npm test" },
    "a failed outcome": { ...valid, outcome: "failed" },
    "a missing outcome": { head: valid.head, checks: valid.checks },
  })) {
    assert.throws(
      () => validateRecord(finalIntegration(data)),
      { reason: "invalid-record" },
      `${name} is refused`
    );
  }
});

test("an orchestrator or user increment record needs a key of its increment, phase and attempt", () => {
  const { launched } = INCREMENT_PHASES;
  const { key: _key, ...keyless } = incrementRecord(launched);

  assert.throws(() => validateRecord(keyless), { reason: "missing-key" });

  assert.throws(() => validateRecord({ ...keyless, by: "user", quote: "ok" }), {
    reason: "missing-key",
  });

  for (const key of [
    "binding",
    "increment:I02:launched",
    "increment:I02:launched:0",
    "increment:I02:launched:01",
    "increment:I2:launched:1",
    "increment:I02:retired:1",
    "increment:I02:launched:1:x",
    "x:increment:I02:launched:1",
    // Well-formed but naming another phase or increment than the record's own.
    "increment:I02:blocked:12",
    "increment:I03:launched:1",
    "increment:I02:seeded:1",
  ]) {
    assert.throws(
      () => validateRecord({ ...keyless, key }),
      { reason: "invalid-record" },
      key
    );
  }

  for (const key of ["increment:I02:launched:1", "increment:I02:launched:12"]) {
    assert.doesNotThrow(() => validateRecord({ ...keyless, key }), key);
  }

  // The tool-authored seeded append carries no key.
  assert.doesNotThrow(() =>
    validateRecord({
      kind: "increment",
      by: "tool",
      data: INCREMENT_PHASES.seeded,
    })
  );
});

test("a relaunch after blocked appends a new record under its next attempt", async () => {
  const f = sessionFixture({ memory: true });

  try {
    const { launched } = INCREMENT_PHASES;

    const blocked = {
      ...INCREMENT_PHASES.blocked,
      increment: launched.increment,
    };

    const first = await appendOne(
      f.session,
      incrementRecord(launched, 1),
      f.deps
    );

    await appendRecords(f.session, incrementRecord(blocked, 1), f.deps);

    const again = await appendOne(
      f.session,
      incrementRecord(launched, 2),
      f.deps
    );

    assert.equal(first.deduped, false);
    assert.equal(again.deduped, false);
    assert.equal(again.seq, 3);

    const repeat = await appendOne(
      f.session,
      incrementRecord(launched, 2),
      f.deps
    );

    assert.equal(repeat.deduped, true, "the same attempt is the same record");
    assert.deepEqual(
      foldLedger(f.session).records.map((row) => row.key),
      [
        "increment:I02:launched:1",
        "increment:I02:blocked:1",
        "increment:I02:launched:2",
      ]
    );
  } finally {
    f.cleanup();
  }
});

test("increment records refuse a malformed id, path, commit or reason", () => {
  const malformed: [string, IncrementPhase, JsonObject][] = [
    ["I1", "launched", { increment: "I1" }],
    ["i01", "launched", { increment: "i01" }],
    ["I01a", "launched", { increment: "I01a" }],
    ["a numeric id", "launched", { increment: 1 }],
    ["an empty session dir", "launched", { sessionDir: "" }],
    ["an absolute session dir", "launched", { sessionDir: "/tmp/session" }],
    ["a drive session dir", "launched", { sessionDir: "C:/tmp/session" }],
    [
      "a backslash session dir",
      "launched",
      { sessionDir: ".scratch\\session" },
    ],
    [
      "an escaping session dir",
      "launched",
      { sessionDir: ".scratch/../../session" },
    ],
    [
      "an unnormalized session dir",
      "launched",
      { sessionDir: ".scratch//session" },
    ],
    ["a short commit", "completed", { commit: "abc123" }],
    [
      "an absolute walkthrough",
      "completed",
      { walkthrough: "/tmp/x.walkthrough.md" },
    ],
    [
      "an escaping walkthrough",
      "completed",
      { walkthrough: "../x.walkthrough.md" },
    ],
    ["a blank reason", "blocked", { reason: "  " }],
  ];

  for (const [label, phase, override] of malformed) {
    assert.throws(
      () =>
        validateRecord(
          incrementRecord({ ...INCREMENT_PHASES[phase], ...override })
        ),
      { reason: "invalid-record" },
      label
    );
  }
});

test("stamped records carry consecutive seqs and fold back from the ledger", () => {
  const f = sessionFixture({ memory: true });

  try {
    const at = "2026-12-08T00:00:00.000Z";

    const inputs: RecordInput[] = [
      { kind: "note", by: "tool", key: "n1", data: { text: "one" } },
      { kind: "note", by: "tool", key: "n2", data: { text: "two" } },
      recordInput(incrementRecord(INCREMENT_PHASES.seeded)),
    ];

    const stamped = stampRecords(inputs, 1, at);

    assert.deepEqual(
      stamped.map(({ seq, at: stampedAt }) => ({ seq, stampedAt })),
      [1, 2, 3].map((seq) => ({ seq, stampedAt: at }))
    );
    assert.equal(stamped[0]?.key, "n1");
    assert.equal(stamped[1]?.key, "n2");
    assert.equal(stamped[2]?.key, defaultKey(defined(inputs[2])));
    assert.equal(stampRecords(inputs.slice(0, 1), 7, at)[0]?.seq, 7);

    writeDb(f.session, (tx) => {
      insertLedgerRows(tx, stamped);
    });

    const fold = foldLedger(f.session);

    assert.deepEqual(
      fold.records.map((row) => [row.seq, row.kind]),
      [
        [1, "note"],
        [2, "note"],
        [3, "increment"],
      ]
    );
    assert.equal(fold.lastSeq, 3);
  } finally {
    f.cleanup();
  }
});

test("stamping validates every record before it assigns a seq", () => {
  assert.throws(
    () =>
      stampRecords(
        [
          { kind: "note", by: "tool", key: "n1", data: { text: "ok" } },
          recordInput(incrementRecord({ phase: "seeded", increment: "I1" })),
        ],
        1,
        "2026-12-08T00:00:00.000Z"
      ),
    { reason: "invalid-record" }
  );
});

test("ledger records validate closed fields and user-only input", async () => {
  const f = sessionFixture({ memory: true });

  try {
    const input = f.artifact("record.json", "");
    let n = 0;

    // oxlint-disable-next-line eslint/no-shadow -- local fixture binding intentionally mirrors shared name
    const call = async (record: unknown) => {
      f.lines.length = 0;
      fs.writeFileSync(input, JSON.stringify(record));

      const exit = await main(
        ["ledger", "append", "--session", f.session, input],
        f.deps
      );

      const output = f.output();

      return {
        exit,
        output,
        // eslint-disable-next-line typescript/no-unsafe-assignment -- test binds the untyped JSON/fixture surface for assertions; narrowing would not change assertions
        value:
          (output.path ?? "").length > 0
            ? JSON.parse(fs.readFileSync(defined(output.path), "utf-8"))
            : null,
      };
    };

    const add = async (
      kind: string,
      data: JsonObject,
      extra: JsonObject = {}
    ) =>
      await call({
        kind,
        data,
        by: "orchestrator",
        key: `k${(n += 1) - 1}`,
        ...extra,
      });

    const hash = `sha256:${"a".repeat(64)}`;
    const git = "a".repeat(40);

    const invalid: [string, object, string][] = [
      ["bind", { plan: "p" }, "spec"],
      ["level", { level: "unknown" }, "level"],
      ["escalation", { id: "x", state: "bad", summary: "s" }, "state"],
      [
        "edit",
        {
          artifact: "oops",
          before: hash,
          after: hash,
          class: "non-intent",
          affects: [],
          rationale: "r",
          diffRef: "d",
        },
        "artifact",
      ],
      [
        "edit",
        {
          artifact: "plan",
          before: hash,
          after: hash,
          class: "bad",
          affects: [],
          rationale: "r",
          diffRef: "d",
        },
        "class",
      ],
      ["writer", { phase: "bad" }, "phase"],
      ["writer", { phase: "toString" }, "phase"],
      ["integrate", { phase: "__proto__" }, "phase"],
      [
        "writer",
        { phase: "finished", task: "t", launch: 1, candidate: "bad" },
        "candidate",
      ],
      [
        "writer",
        {
          phase: "launched",
          task: "t",
          path: "p",
          base: { commit: "bad", taskSection: hash, seq: 0 },
        },
        "commit",
      ],
      [
        "writer",
        {
          phase: "launched",
          task: "t",
          path: "p",
          base: { commit: git, taskSection: "bad", seq: 0 },
        },
        "taskSection",
      ],
      [
        "integrate",
        {
          phase: "deliver-started",
          dest: { branch: "b", path: "p" },
          source: git,
        },
        "from",
      ],
      ["integrate", { phase: "delivered", source: git }, "dest"],
      [
        "integrate",
        {
          phase: "opened",
          path: "p",
          branch: "b",
          base: git,
          dest: { branch: "b" },
        },
        "path",
      ],
      ["approval", { spec: "bad", plan: hash }, "spec"],
      ["note", { text: 2 }, "text"],
    ];

    const evidence = {
      command: "npm test",
      tree: git,
      clean: true,
      before: git,
      after: git,
      exit: 0,
      path: "p",
    };

    for (const field of ["tree", "before", "after"]) {
      invalid.push(["evidence", { ...evidence, [field]: "bad" }, field]);
    }

    for (const field of ["tree", "before", "after"]) {
      invalid.push([
        "evidence",
        {
          ...evidence,
          [field]: "A".repeat(40),
        },
        field,
      ]);
    }

    invalid.push([
      "approval",
      { spec: `sha256:${"A".repeat(64)}`, plan: hash },
      "spec",
    ]);

    for (const field of ["before", "after"]) {
      invalid.push([
        "edit",
        {
          artifact: "plan",
          before: hash,
          after: hash,
          class: "non-intent",
          affects: [],
          rationale: "r",
          diffRef: "d",
          [field]: `sha256:${"A".repeat(64)}`,
        },
        field,
      ]);
    }

    invalid.push([
      "writer",
      { phase: "finished", task: "t", launch: 1, candidate: "A".repeat(64) },
      "candidate",
    ]);

    for (const [kind, data, field] of invalid) {
      assert.throws(
        () =>
          validateRecord({ kind, data, key: "case", by: "user", quote: "yes" }),
        // oxlint-disable-next-line promise/prefer-await-to-callbacks -- assert.throws validator must stay synchronous; an async rewrite would change the assertion contract
        (error) => {
          assert.equal(narrow(error, toolFailure).reason, "invalid-record");
          assert.match(narrow(error, isError).message, new RegExp(field, "u"));

          return true;
        }
      );
    }

    const invalidCli = await add("note", { text: 2 });
    assert.equal(invalidCli.exit, 1);
    assert.equal(invalidCli.output.reason, "invalid-record");
    assert.match(invalidCli.output.summary, /text/u);

    for (const kind of [
      "approval",
      "level",
      "bind",
      "escalation",
      "edit",
      "ruling",
      "note",
    ] as const) {
      const data = {
        approval: { spec: hash, plan: hash },
        level: { level: "low" },
        bind: { spec: "s", plan: "p" },
        escalation: { id: "i", state: "open", summary: "s" },
        edit: {
          artifact: "plan",
          before: hash,
          after: hash,
          class: "non-intent",
          affects: [],
          rationale: "r",
          diffRef: "d",
        },
        ruling: { subject: "s", ruling: "r", rationale: "r" },
        note: { text: "n" },
      };

      assert.throws(
        () =>
          validateRecord({ kind, data: data[kind], by: "user", quote: "yes" }),
        {
          reason: "missing-key",
        }
      );
    }

    for (const level of ["xhigh", "max"]) {
      assert.throws(
        () =>
          validateRecord({
            kind: "level",
            data: { level },
            key: "level",
            by: "user",
            quote: " ",
          }),
        {
          reason: "user-only",
        }
      );
    }

    const missingKey = await call({
      kind: "note",
      data: { text: "n" },
      by: "orchestrator",
    });

    assert.equal(missingKey.exit, 1);
    assert.equal(missingKey.output.reason, "missing-key");

    const userOnly = await add(
      "level",
      { level: "max" },
      { by: "user", quote: " " }
    );

    assert.equal(userOnly.exit, 1);
    assert.equal(userOnly.output.reason, "user-only");
    const accepted = await add("note", { text: "persisted" });
    assert.equal(accepted.exit, 0);
    assert.equal(latest(foldLedger(f.session), "note")?.data.text, "persisted");
  } finally {
    f.cleanup();
  }
});

test("review focus records require link evidence on every bullet", async () => {
  const f = sessionFixture({ memory: true });

  try {
    let n = 0;

    // oxlint-disable-next-line eslint/no-shadow -- local fixture binding intentionally mirrors shared name
    const append = async (record: unknown) => {
      const file = f.artifact(`focus-${(n += 1)}.json`, JSON.stringify(record));
      f.lines.splice(0);

      const exit = await main(
        ["ledger", "append", "--session", f.session, file],
        f.deps
      );

      return { exit, output: f.output() };
    };

    const bullets = [
      {
        text: "Check report completion behavior",
        evidence: "skills/dispatch/scripts/toolkit/report.ts",
      },
      {
        text: "Check the acceptance contract",
        evidence: "https://example.test/review",
      },
    ];

    const accepted = await append({
      kind: "focus",
      by: "orchestrator",
      key: "focus:valid",
      data: { bullets, visual: "graph TD" },
    });

    assert.equal(accepted.exit, 0, accepted.output.summary);

    const stored = defined(foldLedger(f.session).records.at(-1));

    assert.equal(stored.kind, "focus");
    assert.deepEqual(stored.data.bullets, bullets);

    const emptyUser = await append({
      kind: "focus",
      by: "user",
      key: "focus:empty",
      data: { bullets: [] },
    });

    assert.equal(emptyUser.exit, 0, emptyUser.output.summary);
    assert.doesNotThrow(() =>
      validateRecord({
        kind: "focus",
        by: "orchestrator",
        key: "focus:five",
        data: {
          bullets: Array.from({ length: 5 }, (_, index) => ({
            text: `Point ${index}`,
            evidence: `notes/point-${index}.md`,
          })),
        },
      })
    );

    const invalid = await append({
      kind: "focus",
      by: "orchestrator",
      key: "focus:invalid-evidence",
      data: {
        bullets: [
          bullets[0],
          { text: "A claim without a link", evidence: "checked" },
        ],
      },
    });

    assert.equal(invalid.exit, 1);
    assert.equal(invalid.output.reason, "invalid-record");
    assert.match(invalid.output.summary, /data\.bullets\.1\.evidence/u);

    for (const evidence of [
      "checked",
      "http://example.test/review",
      "/absolute/report.txt",
      "C:/repo/report.txt",
      String.raw`\\server\share\report.txt`,
    ]) {
      assert.throws(
        () =>
          validateRecord({
            kind: "focus",
            by: "orchestrator",
            key: "focus:bad-link",
            data: { bullets: [{ text: "Review this", evidence }] },
          }),
        (error) => {
          assert.equal(narrow(error, toolFailure).reason, "invalid-record");
          assert.match(
            narrow(error, isError).message,
            /data\.bullets\.0\.evidence/u
          );

          return true;
        },
        evidence
      );
    }

    // oxlint-disable-next-line eslint/no-shadow -- local fixture binding intentionally mirrors shared name
    for (const [record, field] of [
      [
        {
          kind: "focus",
          by: "orchestrator",
          key: "focus:blank-text",
          data: { bullets: [{ text: " ", evidence: "notes/review.md" }] },
        },
        "data.bullets.0.text",
      ],
      [
        {
          kind: "focus",
          by: "orchestrator",
          key: "focus:unknown-bullet-field",
          data: {
            bullets: [
              {
                text: "Review this",
                evidence: "notes/review.md",
                url: "notes/other.md",
              },
            ],
          },
        },
        "data.bullets.0.url",
      ],
      [
        {
          kind: "focus",
          by: "orchestrator",
          key: "focus:too-many",
          data: {
            bullets: Array.from({ length: 6 }, (_, index) => ({
              text: `Point ${index}`,
              evidence: `notes/point-${index}.md`,
            })),
          },
        },
        "data.bullets",
      ],
      [
        {
          kind: "focus",
          by: "orchestrator",
          key: "focus:blank-visual",
          data: { bullets: [], visual: " " },
        },
        "data.visual",
      ],
      [
        {
          kind: "focus",
          by: "tool",
          key: "focus:wrong-author",
          data: { bullets: [] },
        },
        "record.by",
      ],
    ] as const) {
      assert.throws(
        () => validateRecord(record),
        // oxlint-disable-next-line promise/prefer-await-to-callbacks -- assert.throws validator must stay synchronous; an async rewrite would change the assertion contract
        (error) => {
          assert.equal(narrow(error, toolFailure).reason, "invalid-record");
          assert.match(narrow(error, isError).message, new RegExp(field, "u"));

          return true;
        }
      );
    }

    assert.throws(
      () =>
        validateRecord({
          kind: "focus",
          by: "orchestrator",
          data: { bullets: [] },
        }),
      {
        reason: "missing-key",
      }
    );
  } finally {
    f.cleanup();
  }
});

const integrateRecord = (data: JsonObject) =>
  validateRecord({ kind: "integrate", by: "tool", data });

test("delivery records accept exact identities and refuse missing or unknown fields", () => {
  const commit = "a".repeat(40);
  const dest = { path: "repo", branch: "main" };

  for (const phase of ["deliver-started", "delivered", "withdrawn"]) {
    const data = {
      phase,
      dest,
      from: commit,
      source: commit,
    };

    assert.doesNotThrow(() => integrateRecord(data));

    for (const field of ["from", "source", "dest"]) {
      const partial = Object.fromEntries(
        Object.entries(data).filter(([key]) => key !== field)
      );

      assert.throws(() => integrateRecord(partial), {
        reason: "invalid-record",
      });
    }

    for (const field of ["from", "source"]) {
      assert.throws(() => integrateRecord({ ...data, [field]: "bad" }), {
        reason: "invalid-record",
      });
    }

    assert.throws(() => integrateRecord({ ...data, to: commit }), {
      reason: "invalid-record",
    });
    assert.throws(() => integrateRecord({ ...data, extra: true }), {
      reason: "invalid-record",
    });

    if (phase === "delivered") {
      assert.doesNotThrow(() => integrateRecord({ ...data, noop: true }));
      assert.throws(() => integrateRecord({ ...data, noop: "yes" }), {
        reason: "invalid-record",
      });
    } else {
      assert.throws(() => integrateRecord({ ...data, noop: true }), {
        reason: "invalid-record",
      });
    }
  }

  for (const phase of ["deliver-started", "delivered", "withdrawn"]) {
    for (const mode of ["uncommitted", "squash"]) {
      assert.throws(
        () =>
          integrateRecord({ phase, mode, dest, from: commit, source: commit }),
        {
          reason: "invalid-record",
        }
      );
    }
  }
});

test("sync records accept exact identities and refuse missing or unknown fields", () => {
  const commit = "a".repeat(40);

  const shapes: [string, JsonObject, string[]][] = [
    [
      "sync-started",
      { from: commit, to: commit, head: commit },
      ["from", "to", "head"],
    ],
    ["sync-conflict", { to: commit, paths: ["a.txt"] }, ["to", "paths"]],
    [
      "synced",
      { from: commit, to: commit, head: commit, merge: commit },
      ["from", "to", "head", "merge"],
    ],
  ];

  for (const [phase, fields, required] of shapes) {
    const data = { phase, ...fields };

    assert.doesNotThrow(() => integrateRecord(data));

    for (const field of required) {
      const partial = Object.fromEntries(
        Object.entries(data).filter(([key]) => key !== field)
      );

      assert.throws(() => integrateRecord(partial), {
        reason: "invalid-record",
      });
    }

    assert.throws(() => integrateRecord({ ...data, extra: true }), {
      reason: "invalid-record",
    });
  }

  const synced = {
    phase: "synced",
    from: commit,
    to: commit,
    head: commit,
    merge: commit,
  };

  assert.doesNotThrow(() =>
    integrateRecord({ ...synced, resolved: ["a.txt"] })
  );
  assert.throws(() => integrateRecord({ ...synced, resolved: "a.txt" }), {
    reason: "invalid-record",
  });
  assert.throws(() => integrateRecord({ ...synced, merge: "bad" }), {
    reason: "invalid-record",
  });
});

test("cap-ending SHOULD fixes validate integration metadata", () => {
  const commit = "a".repeat(40);

  const reviewFix = {
    review: "code-integration",
    round: 3,
    generation: 2,
    findings: ["R3-F001"],
    from: commit,
  };

  // oxlint-disable-next-line eslint/no-shadow -- local fixture binding intentionally mirrors shared name
  const record = (metadata: unknown) =>
    validateRecord({
      kind: "integrate",
      by: "tool",
      data: {
        phase: "fix",
        commit,
        reason: "repair accepted SHOULD",
        ...(!(metadata === undefined) && { reviewFix: metadata }),
      },
    });

  assert.doesNotThrow(() => record(reviewFix));
  assert.doesNotThrow(() => record(undefined));

  for (const invalid of [
    { ...reviewFix, round: 0 },
    { ...reviewFix, generation: -1 },
    { ...reviewFix, findings: [] },
    { ...reviewFix, findings: ["R3-F001", " "] },
    { ...reviewFix, findings: ["R3-F001", "R3-F001"] },
    { ...reviewFix, from: "bad" },
    { ...reviewFix, extra: true },
  ]) {
    assert.throws(() => record(invalid), { reason: "invalid-record" });
  }

  assert.throws(
    () =>
      validateRecord({
        kind: "integrate",
        by: "tool",
        data: { phase: "done", task: "T1", commit, reviewFix },
      }),
    { reason: "invalid-record" }
  );
  assert.throws(
    () =>
      validateRecord({
        kind: "integrate",
        by: "tool",
        data: {
          phase: "opened",
          path: "p",
          branch: "b",
          base: commit,
          dest: { path: "repo", branch: "main" },
          reviewFix,
        },
      }),
    { reason: "invalid-record" }
  );
});

test("confirm records are user-only with a quote, a key and a spec hash", () => {
  const hash = `sha256:${"a".repeat(64)}`;

  const confirm = (overrides: JsonObject) => ({
    kind: "confirm",
    by: "user",
    quote: "Approved",
    key: "confirm",
    data: { spec: hash },
    ...overrides,
  });

  assert.doesNotThrow(() => validateRecord(confirm({})));
  assert.throws(() => validateRecord(confirm({ by: "orchestrator" })), {
    reason: "user-only",
  });
  assert.throws(() => validateRecord(confirm({ quote: " " })), {
    reason: "user-only",
  });
  assert.throws(() => validateRecord(confirm({ quote: undefined })), {
    reason: "invalid-record",
  });
  assert.throws(
    () =>
      validateRecord({
        kind: "confirm",
        by: "user",
        quote: "Approved",
        data: { spec: hash },
      }),
    {
      reason: "missing-key",
    }
  );
  assert.throws(
    () =>
      validateRecord(confirm({ data: { spec: `sha256:${"A".repeat(64)}` } })),
    {
      reason: "invalid-record",
    }
  );
  assert.throws(() => validateRecord(confirm({ data: {} })), {
    reason: "invalid-record",
  });
});

const recordWithTarget = (targetId: string, summary: string) => ({
  kind: "escalation",
  by: "user",
  quote: "User decision",
  key: `${targetId}:resolved`,
  data: { id: targetId, state: "resolved", summary },
});

test("ceiling resolution requires user quote", () => {
  const id = "ceiling:plan-work.plan:4";
  const key = `${id}:resolved`;

  // oxlint-disable-next-line eslint/no-shadow -- local fixture binding intentionally mirrors shared name
  const record = (overrides: JsonObject = {}) => ({
    kind: "escalation",
    by: "user",
    quote: "User decision",
    key,
    data: { id, state: "resolved", summary: "re-author: rewrite" },
    ...overrides,
  });

  assert.doesNotThrow(() => validateRecord(record()));
  assert.throws(() => validateRecord(record({ by: "orchestrator" })), {
    reason: "user-only",
  });
  assert.throws(() => validateRecord(record({ by: "tool" })), {
    reason: "user-only",
  });
  assert.throws(() => validateRecord(record({ quote: " " })), {
    reason: "user-only",
  });
  const { quote: _quote, ...missing } = record();
  assert.throws(() => validateRecord(missing), { reason: "user-only" });

  const recordWithSummary = (summary: string) => ({
    kind: "escalation",
    by: "user",
    quote: "User decision",
    key: `${id}:resolved`,
    data: { id, state: "resolved", summary },
  });

  for (const summary of [
    "raise the ceiling",
    " re-author: rewrite",
    "Re-author: rewrite",
    "defer",
    "model-effort: raise effort",
  ]) {
    assert.throws(
      () => validateRecord(recordWithSummary(summary)),
      (error) => {
        const failure = narrow(error, toolFailure);
        assert.equal(failure.reason, "invalid-record");
        assert.match(failure.message, /data\.summary/u);

        return true;
      },
      summary
    );
  }

  for (const summary of [
    "re-author: rewrite",
    "upgrade-review: raise effort",
    "extend: converging review needs rounds",
    "relax-split: narrow scope",
    "close: proceed with fixes",
    "defer: rule remaining MUST deferred",
  ]) {
    assert.doesNotThrow(() => validateRecord(recordWithSummary(summary)));
  }

  const code = "ceiling:code-integration:4";

  for (const summary of [
    "defer: accept as follow-up",
    "close: proceed with fixes",
  ]) {
    assert.throws(
      () => validateRecord(recordWithTarget(code, summary)),
      (error) => {
        const failure = narrow(error, toolFailure);
        assert.equal(failure.reason, "invalid-record");
        assert.match(failure.message, /data\.id/u);

        return true;
      },
      summary
    );
  }

  assert.doesNotThrow(() =>
    validateRecord(recordWithTarget(code, "re-author: rewrite the fix"))
  );

  for (const summary of [
    "defer: accept as follow-up",
    "close: proceed with fixes",
  ]) {
    assert.doesNotThrow(() =>
      validateRecord(
        recordWithTarget("ceiling:design-strategy.design:6", summary)
      )
    );
  }
});

const refused = (value: JsonObject, field: RegExp) => {
  assert.throws(
    () => validateRecord(value),
    // oxlint-disable-next-line promise/prefer-await-to-callbacks -- assert.throws validator must stay synchronous; an async rewrite would change the assertion contract
    (error) => {
      const failure = narrow(error, toolFailure);
      assert.equal(failure.reason, "invalid-record");
      assert.match(failure.message, field);

      return true;
    }
  );
};

test("coverage override records require a quoted user decision in the exact summary grammar", () => {
  const id = "coverage:code-integration:1";

  // oxlint-disable-next-line eslint/no-shadow -- local fixture binding intentionally mirrors shared name
  const record = (overrides: JsonObject = {}, data: JsonObject = {}) => ({
    kind: "escalation",
    by: "user",
    quote: "User decision",
    key: id,
    data: {
      id,
      state: "resolved",
      summary: "accept: codex[0], opencode[1]",
      ...data,
    },
    ...overrides,
  });

  assert.doesNotThrow(() => validateRecord(record()));
  assert.doesNotThrow(() =>
    validateRecord(record({}, { summary: "accept: codex[0]" }))
  );
  assert.doesNotThrow(() =>
    validateRecord(record({}, { summary: "grant: provider restored" }))
  );

  for (const by of ["orchestrator", "tool"]) {
    assert.throws(
      () => validateRecord(record({ by })),
      { reason: "user-only" },
      by
    );
  }

  for (const quote of [" ", ""]) {
    assert.throws(() => validateRecord(record({ quote })), {
      reason: "user-only",
    });
  }

  const { quote: _quote, ...unquoted } = record();
  assert.throws(() => validateRecord(unquoted), { reason: "user-only" });

  refused(record({}, { state: "open" }), /data\.state/u);

  for (const summary of [
    "accept:",
    "accept: codex",
    "accept: codex[0],opencode[1]",
    "accept: codex[0], codex[0]",
    "accept: codex[0], ",
    "Accept: codex[0]",
    "accept codex[0]",
    " accept: codex[0]",
    "grant:",
    "grant: ",
    "grant:reason",
    "defer: later",
    "re-author: split",
  ]) {
    refused(record({}, { summary }), /data\.summary/u);
  }

  for (const bad of [
    "coverage:code-integration",
    "coverage::1",
    "coverage:code-integration:",
  ]) {
    refused(record({}, { id: bad }), /data\.id/u);
  }
});

// Only an accepted ruling carries a fix.
const correction = (data: JsonObject, extra: JsonObject = {}) => ({
  kind: "ruling",
  by: "orchestrator",
  key: "correction",
  data: {
    subject: "review:plan-work.plan:R1-F001",
    ruling: "accepted",
    rationale: "the gate surfaces it",
    ...((data["ruling"] ?? "accepted") === "accepted" && { fix: "proposed" }),
    ...data,
  },
  ...extra,
});

test("severity correction accepted: a lone dimension or a pair on accepted, rejected and deferred rulings", () => {
  const ratings = [
    { impact: "degrades" },
    { trigger: "contrived" },
    { impact: "degrades", trigger: "realistic" },
  ];

  for (const ruling of ["accepted", "rejected", "deferred"]) {
    for (const rating of ratings) {
      assert.doesNotThrow(
        () => validateRecord(correction({ ...rating, ruling })),
        `${ruling} ${JSON.stringify(rating)}`
      );
    }
  }
});

test("severity correction refused: an invalid value or a severity key", () => {
  assert.throws(
    () =>
      validateRecord(correction({ impact: "severe", trigger: "realistic" })),
    // oxlint-disable-next-line promise/prefer-await-to-callbacks -- assert.throws validator must stay synchronous; an async rewrite would change the assertion contract
    (error) => {
      assert.equal(narrow(error, toolFailure).reason, "invalid-record");
      assert.match(narrow(error, isError).message, /data\.impact/u);

      return true;
    }
  );
  assert.throws(
    () =>
      validateRecord(correction({ impact: "blocks", trigger: "sometimes" })),
    /data\.trigger/u
  );
  assert.throws(
    () =>
      validateRecord(
        correction({ impact: "blocks", trigger: "realistic", severity: "MUST" })
      ),
    // oxlint-disable-next-line promise/prefer-await-to-callbacks -- assert.throws validator must stay synchronous; an async rewrite would change the assertion contract
    (error) => {
      assert.equal(narrow(error, toolFailure).reason, "invalid-record");
      assert.match(narrow(error, isError).message, /data\.severity/u);

      return true;
    }
  );

  for (const rating of [{ impact: "blocks" }, { trigger: "realistic" }]) {
    assert.throws(
      () => validateRecord(correction({ ...rating, ruling: "duplicate" })),
      /data\.(?:impact|trigger)/u
    );

    assert.throws(
      () => validateRecord(correction({ ...rating, subject: "plan:T1" })),
      /data\.(?:impact|trigger)/u
    );
  }
});

test("severity correction names the allowed finding when the target is absent", async () => {
  const f = sessionFixture({ memory: true });

  try {
    const file = f.artifact(
      "correction.json",
      JSON.stringify(correction({ impact: "degrades", trigger: "realistic" }))
    );

    assert.equal(
      await main(["ledger", "append", "--session", f.session, file], f.deps),
      1
    );
    const output = f.output();
    assert.equal(output.reason, "invalid-record");
    assert.match(
      output.summary,
      /R1-F001 is absent or unreadable.*Use a finding listed in that round's findings\.json/u
    );
  } finally {
    f.cleanup();
  }
});

const rerunNote = (overrides: JsonObject = {}) => ({
  kind: "note",
  by: "user",
  quote: "Rerun the affected voices",
  key: "repository-rerun:code-worktree-abc:1:12",
  data: { text: "rerun" },
  ...overrides,
});

test("checkout rerun notes require a quoted user decision while keep notes accept any author", () => {
  assert.doesNotThrow(() => validateRecord(rerunNote()));
  assert.throws(() => validateRecord(rerunNote({ by: "orchestrator" })), {
    reason: "user-only",
  });
  assert.throws(() => validateRecord(rerunNote({ by: "tool" })), {
    reason: "user-only",
  });
  assert.throws(() => validateRecord(rerunNote({ quote: " " })), {
    reason: "user-only",
  });
  assert.throws(() => validateRecord(rerunNote({ quote: "" })), {
    reason: "user-only",
  });

  const keep = {
    kind: "note",
    by: "orchestrator",
    key: "repository-changes:code-worktree-abc:1:99",
    data: { text: "explained" },
  };

  assert.doesNotThrow(() => validateRecord(keep));
});

const rerunWithKey = (key: string) => ({
  kind: "note",
  by: "user",
  quote: "Rerun the affected voices",
  key,
  data: { text: "rerun" },
});

const change = (key: string) => ({
  kind: "note",
  by: "orchestrator",
  key,
  data: { text: "explained" },
});

// SECTION: Repository rerun and change note keys.

test("repository note keys require a report suffix", () => {
  assert.doesNotThrow(() =>
    validateRecord(rerunWithKey("repository-rerun:code-worktree-abc:1:12"))
  );

  for (const key of [
    "repository-rerun:code-worktree-abc:1",
    "repository-rerun:code-worktree-abc",
    "repository-rerun:code-worktree-abc:1:x",
  ]) {
    assert.throws(() => validateRecord(rerunWithKey(key)), {
      reason: "invalid-record",
    });
  }

  assert.doesNotThrow(() =>
    validateRecord({
      kind: "note",
      by: "user",
      quote: "q",
      key: "repository-changes:code-worktree-abc:1:99",
      data: { text: "explained" },
    })
  );
  assert.doesNotThrow(() =>
    validateRecord(change("repository-changes:code-worktree-abc:1:99"))
  );

  for (const key of [
    "repository-changes:code-worktree-abc:1",
    "repository-changes:code-worktree-abc",
    "repository-changes:code-worktree-abc:1:x",
  ]) {
    assert.throws(() => validateRecord(change(key)), {
      reason: "invalid-record",
    });
  }

  assert.equal(
    parseRepositoryNoteKey("repository-changes:code-worktree-abc:1"),
    null
  );
  assert.equal(
    parseRepositoryNoteKey("repository-rerun:code-worktree-abc:1"),
    null
  );
  assert.deepEqual(
    parseRepositoryNoteKey("repository-changes:code-worktree-abc:1:99"),
    {
      kind: "changes",
      review: "code-worktree-abc",
      round: 1,
      reportSeq: 99,
    }
  );
  assert.deepEqual(
    parseRepositoryNoteKey("repository-rerun:code-worktree-abc:1:12"),
    {
      kind: "rerun",
      review: "code-worktree-abc",
      round: 1,
      reportSeq: 12,
    }
  );
});

test("malformed data errors include the kind allowed field withFields within the summary cap", () => {
  const git = "a".repeat(40);

  const cases: [JsonObject, RegExp][] = [
    [
      { kind: "note", by: "orchestrator", key: "k", data: { text: 2 } },
      /^data\.text is invalid; expected a non-blank string; allowed for note: an object with text$/u,
    ],
    [
      {
        kind: "bind",
        by: "user",
        quote: "yes",
        key: "k",
        data: { spec: "s.spec.md" },
      },
      // NOTE: parity: records.ts emits this allowed-field list that toolkit.md documents.
      /^data is invalid; expected a spec and at least one plan or design; allowed for bind: an object with spec, plan\?, design\?, hashes\?$/u,
    ],
    [
      {
        kind: "evidence",
        by: "tool",
        data: {
          command: "npm test",
          tree: "bad",
          clean: true,
          before: git,
          after: git,
          exit: 0,
          path: "p",
        },
      },
      // NOTE: parity: records.ts emits this allowed-field list that toolkit.md documents.
      /; allowed for evidence: an object with command, tree, clean, before, after, exit, path, artifacts\?$/u,
    ],
    [
      {
        kind: "writer",
        by: "tool",
        data: { phase: "finished", task: "T1", launch: 1, candidate: "bad" },
      },
      // NOTE: parity: records.ts emits this allowed-field list that toolkit.md documents.
      /; allowed for writer: an object with phase, task, launch, candidate$/u,
    ],
    [
      {
        kind: "integrate",
        by: "tool",
        data: {
          phase: "verification",
          cycle: 1,
          outcome: "partial",
          head: git,
          reason: "open",
          open: ["2:V1"],
        },
      },
      // NOTE: parity: records.ts emits this allowed-field list that toolkit.md documents.
      /; allowed for integrate: an object with phase, cycle, outcome\?, head, reason, open, report\?, reports\?, artifacts\?, dirty\?, target\?, spec\?, claims\?, corrections\?, covers\?$/u,
    ],
  ];

  // oxlint-disable-next-line eslint/no-shadow -- local fixture binding intentionally mirrors shared name
  for (const [record, pattern] of cases) {
    assert.throws(
      () => validateRecord(record),
      // oxlint-disable-next-line promise/prefer-await-to-callbacks -- assert.throws validator must stay synchronous; an async rewrite would change the assertion contract
      (error) => {
        const failure = narrow(error, toolFailure);
        assert.equal(failure.reason, "invalid-record");
        assert.match(failure.message, pattern);
        assert.ok(
          Buffer.byteLength(failure.message, "utf-8") <= SUMMARY_MAX_BYTES,
          failure.message
        );

        return true;
      }
    );
  }

  assert.throws(
    () =>
      validateRecord({ kind: "note", by: "orchestrator", key: "k", data: [] }),
    // oxlint-disable-next-line promise/prefer-await-to-callbacks -- assert.throws validator must stay synchronous; an async rewrite would change the assertion contract
    (error) => {
      const failure = narrow(error, toolFailure);
      assert.equal(failure.reason, "invalid-record");
      assert.equal(
        failure.message,
        "data is invalid; expected an object with text"
      );

      return true;
    }
  );

  for (const [kind, phaseSummary] of [
    [
      "writer",
      "launched(task,path,base,tier?), finished(task,launch,candidate), abandoned(task,launch,reason)",
    ],
    [
      "integrate",
      "opened(path,branch,base,dest), verification(cycle,outcome?,head,reason,open,report?,reports?,artifacts?,dirty?,target?,spec?,claims?,corrections?,covers?), verification-brief(cycle,briefs), verification-recheck(cycle,head,reason), final-integration(head,checks,outcome), helper-cleanup(commit,reason), test-cleanup(from,fromTree,to,deleted,merged,reason?), started(task,candidate), conflict(task,paths), done(task,commit), abandoned(task,candidate,reason), fix(commit,reason,reviewFix?), sync-started(from,to,head), sync-conflict(to,paths), synced(from,to,head,merge,resolved?), deliver-started(dest,from,source), delivered(dest,from,source,noop?), withdrawn(dest,from,source), committed(commit,source,differing?), closed(reason)",
    ],
  ] as const) {
    const expectedSuffix = `; allowed for ${kind}: an object with phase: ${phaseSummary}`;

    for (const [data, prefix] of [
      [null, /^data is invalid; expected an object/u],
      [[], /^data is invalid; expected an object/u],
      [{}, /^data\.phase is invalid; expected one of /u],
      [{ phase: "unknown" }, /^data\.phase is invalid; expected one of /u],
    ] as const) {
      assert.throws(
        () => validateRecord({ kind, by: "tool", data }),
        // oxlint-disable-next-line promise/prefer-await-to-callbacks -- assert.throws validator must stay synchronous; an async rewrite would change the assertion contract
        (error) => {
          const failure = narrow(error, toolFailure);
          assert.equal(failure.reason, "invalid-record");
          assert.match(failure.message, prefix);
          assert.ok(failure.message.endsWith(expectedSuffix), failure.message);
          assert.ok(
            Buffer.byteLength(failure.message, "utf-8") <= SUMMARY_MAX_BYTES,
            failure.message
          );

          return true;
        }
      );
    }
  }

  for (const [kind, key, expectedSuffix] of [
    ["note", "k".repeat(1100), "; allowed for note: an object with text"],
    [
      "evidence",
      "é".repeat(600),
      // NOTE: parity: records.ts emits this allowed-field list that toolkit.md documents.
      "; allowed for evidence: an object with command, tree, clean, before, after, exit, path, artifacts?",
    ],
  ] as const) {
    assert.throws(
      () =>
        validateRecord({
          kind,
          by: "orchestrator",
          key: "k",
          data: { [key]: 1 },
        }),
      // oxlint-disable-next-line promise/prefer-await-to-callbacks -- assert.throws validator must stay synchronous; an async rewrite would change the assertion contract
      (error) => {
        const failure = narrow(error, toolFailure);
        assert.equal(failure.reason, "invalid-record");
        assert.ok(failure.message.endsWith(expectedSuffix), failure.message);
        assert.ok(
          Buffer.byteLength(failure.message, "utf-8") <= SUMMARY_MAX_BYTES,
          String(Buffer.byteLength(failure.message, "utf-8"))
        );

        return true;
      }
    );
  }
});

test("test-cleanup records hold their two counts and refuse any other field", () => {
  const git = "a".repeat(40);

  const base = {
    phase: "test-cleanup",
    from: git,
    fromTree: git,
    to: git,
    deleted: 1,
    merged: 0,
  };

  for (const extra of [{}, { reason: "test cleanup: deleted 1, merged 0" }]) {
    assert.doesNotThrow(() =>
      validateRecord({
        kind: "integrate",
        by: "tool",
        data: { ...base, ...extra },
      })
    );
  }

  for (const [patch, field] of [
    [{ extra: ["SC1"] }, /extra/u],
    [{ deleted: undefined }, /deleted/u],
    [{ merged: -1 }, /merged/u],
    [{ merged: "0" }, /merged/u],
  ] as const) {
    assert.throws(
      () =>
        validateRecord({
          kind: "integrate",
          by: "tool",
          data: { ...base, ...patch },
        }),
      // oxlint-disable-next-line promise/prefer-await-to-callbacks -- assert.throws validator must stay synchronous; an async rewrite would change the assertion contract
      (error) => {
        const failure = narrow(error, toolFailure);
        assert.equal(failure.reason, "invalid-record");
        assert.match(failure.message, field);

        return true;
      }
    );
  }
});

const fixChoice = (data: JsonObject = {}) => ({
  kind: "ruling",
  by: "orchestrator",
  key: "ruling:plan-work.plan:1:R1-F001",
  data: {
    subject: "review:plan-work.plan:R1-F001",
    ruling: "accepted",
    rationale: "Verified the defect",
    ...data,
  },
});

test("an accepted review ruling needs a fix choice: proposed or alternative with a reason", () => {
  for (const fix of ["proposed", "alternative: the cause is upstream"]) {
    assert.doesNotThrow(() => validateRecord(fixChoice({ fix })), fix);
  }

  for (const data of [
    {},
    { fix: "" },
    { fix: "  " },
    { fix: "Proposed" },
    { fix: "alternative" },
    { fix: "alternative:" },
    { fix: "alternative: " },
    { fix: "alternative:reason" },
    { fix: "proposed: yes" },
    { fix: "own" },
  ]) {
    assert.throws(
      () => validateRecord(fixChoice(data)),
      // oxlint-disable-next-line promise/prefer-await-to-callbacks -- assert.throws validator must stay synchronous; an async rewrite would change the assertion contract
      (error) => {
        const failure = narrow(error, toolFailure);
        assert.equal(failure.reason, "invalid-record");
        assert.match(
          failure.message,
          /data\.fix.*proposed.*alternative: <reason>/u
        );

        return true;
      },
      JSON.stringify(data)
    );
  }

  assert.throws(() => validateRecord(fixChoice({ fix: 1 })), {
    reason: "invalid-record",
  });
});

test("a fix choice on any other ruling is refused unless it is empty", () => {
  for (const data of [
    { ruling: "rejected" },
    { ruling: "duplicate" },
    { ruling: "deferred" },
    { subject: "verification:1:V1" },
    { subject: "plan:T1" },
  ]) {
    assert.doesNotThrow(() => validateRecord(fixChoice(data)));
    assert.doesNotThrow(() => validateRecord(fixChoice({ ...data, fix: "" })));

    for (const fix of ["proposed", "alternative: reason"]) {
      assert.throws(
        () => validateRecord(fixChoice({ ...data, fix })),
        // oxlint-disable-next-line promise/prefer-await-to-callbacks -- assert.throws validator must stay synchronous; an async rewrite would change the assertion contract
        (error) => {
          const failure = narrow(error, toolFailure);
          assert.equal(failure.reason, "invalid-record");
          assert.match(failure.message, /data\.fix/u);

          return true;
        },
        JSON.stringify({ ...data, fix })
      );
    }
  }
});

test("a stored accepted review ruling without a fix choice is invalid", () => {
  const stored = {
    ...fixChoice(),
    seq: 1,
    at: "2026-01-01T00:00:00.000Z",
  };

  assert.throws(() => validateRecord(stored, true), /data\.fix/u);
  assert.doesNotThrow(() =>
    validateRecord(
      { ...stored, data: { ...stored.data, fix: "proposed" } },
      true
    )
  );
});

test("a review ruling subject that the grammar cannot parse refuses on append and validates when stored", () => {
  for (const subject of ["review:finding", "review:", "review:plan:F001"]) {
    const data = { subject, fix: "proposed" };

    assert.throws(
      () => validateRecord(fixChoice(data)),
      // oxlint-disable-next-line promise/prefer-await-to-callbacks -- assert.throws validator must stay synchronous; an async rewrite would change the assertion contract
      (error) => {
        const failure = narrow(error, toolFailure);
        assert.equal(failure.reason, "invalid-record");
        assert.match(
          failure.message,
          /data\.subject.*review:<review>:R<n>-F<nnn>/u
        );

        return true;
      },
      subject
    );
    assert.doesNotThrow(
      () =>
        validateRecord(
          { ...fixChoice(data), seq: 1, at: "2026-01-01T00:00:00.000Z" },
          true
        ),
      subject
    );
  }
});

const concern = (ruling: string) => ({
  kind: "ruling",
  by: "orchestrator",
  key: `ruling:concern:1:C1:${ruling}`,
  data: { subject: "concern:1:C1", ruling, rationale: "checked" },
});

test("a concern ruling takes a ruling value on append and names the allowed values; a stored row keeps any value", () => {
  for (const ruling of ["rejected", "duplicate", "deferred"]) {
    assert.doesNotThrow(() => validateRecord(concern(ruling)), ruling);
  }

  assert.throws(
    () => validateRecord(concern("accept")),
    // oxlint-disable-next-line promise/prefer-await-to-callbacks -- assert.throws validator must stay synchronous; an async rewrite would change the assertion contract
    (error) => {
      const failure = narrow(error, toolFailure);
      assert.equal(failure.reason, "invalid-record");
      assert.match(
        failure.message,
        /data\.ruling is invalid; expected one of accepted, rejected, duplicate, deferred/u
      );

      return true;
    }
  );

  assert.doesNotThrow(() =>
    validateRecord(
      { ...concern("accept"), seq: 1, at: "2026-01-01T00:00:00.000Z" },
      true
    )
  );
});

test("one accepted ruling without a fix choice refuses the whole batch and appends nothing", async () => {
  const f = sessionFixture({ memory: true });

  try {
    const batch = f.artifact(
      "batch.json",
      JSON.stringify([
        fixChoice({ fix: "proposed" }),
        {
          ...fixChoice({ subject: "review:plan-work.plan:R1-F002" }),
          key: "ruling:plan-work.plan:1:R1-F002",
        },
      ])
    );

    assert.equal(
      await main(["ledger", "append", "--session", f.session, batch], f.deps),
      1
    );
    const output = f.output();
    assert.equal(output.reason, "invalid-record");
    assert.match(output.summary, /data\.fix/u);
    assert.deepEqual(ledgerRows(f), []);
  } finally {
    f.cleanup();
  }
});

// SECTION: Step-back outcome

const REVIEW = "plan-work.plan";

const outcome = (data: JsonObject = {}, key = `step-back:${REVIEW}:2`) => ({
  kind: "ruling",
  by: "orchestrator",
  key,
  data: {
    subject: `step-back:${REVIEW}:2`,
    ruling: "patch",
    rationale: "The cause is local to one criterion",
    ...data,
  },
});

const accepted = (round: number, finding = 1) => ({
  kind: "ruling",
  by: "orchestrator",
  key: `ruling:${REVIEW}:${round}:R${round}-F00${finding}`,
  data: {
    subject: `review:${REVIEW}:R${round}-F00${finding}`,
    ruling: "accepted",
    rationale: "Verified the defect",
    fix: "proposed",
  },
});

test("a step-back outcome takes one of four values, a reason and a review round subject", () => {
  for (const ruling of ["patch", "rewrite", "re-author", "user"]) {
    assert.doesNotThrow(() => validateRecord(outcome({ ruling })), ruling);
  }

  for (const data of [
    { ruling: "" },
    { ruling: "continue" },
    { ruling: "Patch" },
    { rationale: "" },
    { rationale: "  " },
    { subject: "step-back:plan-work.plan" },
    { subject: "step-back::2" },
    { subject: "step-back:plan-work.plan:" },
    { subject: "step-back:plan-work.plan:0" },
    { subject: "step-back:plan-work.plan:two" },
    { subject: "step-back:plan-work.plan:2:2" },
    { fix: "proposed" },
  ]) {
    assert.throws(
      () => validateRecord(outcome(data)),
      { reason: "invalid-record" },
      JSON.stringify(data)
    );
  }

  assert.doesNotThrow(() =>
    validateRecord(
      outcome({ subject: "stale-candidate T1 abc", ruling: "accept" })
    )
  );
});

const markedRound = (
  f: ReturnType<typeof sessionFixture>,
  round: number,
  findings: string
) => {
  const dir = path.join(f.session, ".state/reviews", REVIEW, `round-${round}`);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "findings.json"), findings);
};

const marker = JSON.stringify({ findings: [], stepBack: { units: ["T1"] } });

const ledgerRows = (f: ReturnType<typeof sessionFixture>) =>
  foldLedger(f.session).records.map((row) => row.key);

test("a batch with an accepted ruling of a marked round needs its step-back outcome", async () => {
  const f = sessionFixture({ memory: true });

  try {
    markedRound(f, 2, marker);

    await assert.rejects(
      appendRecords(f.session, [accepted(1), accepted(2)], f.deps),
      // oxlint-disable-next-line promise/prefer-await-to-callbacks -- assert.rejects validator must stay synchronous
      (error) => {
        const failure = narrow(error, toolFailure);
        assert.equal(failure.reason, "invalid-record");
        assert.match(failure.message, /step-back:plan-work\.plan:2/u);

        return true;
      }
    );
    assert.deepEqual(ledgerRows(f), []);

    await assert.rejects(appendRecords(f.session, accepted(2), f.deps), {
      reason: "invalid-record",
    });
    assert.deepEqual(ledgerRows(f), []);
  } finally {
    f.cleanup();
  }
});

test("the step-back outcome satisfies its round from any batch position or from the ledger", async () => {
  const batches = {
    "outcome last": [accepted(2), outcome()],
    "outcome first": [outcome(), accepted(2)],
  };

  for (const [name, batch] of Object.entries(batches)) {
    const f = sessionFixture({ memory: true });

    try {
      markedRound(f, 2, marker);
      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
      await appendRecords(f.session, batch, f.deps);
      assert.equal(ledgerRows(f).length, 2, name);
    } finally {
      f.cleanup();
    }
  }

  const g = sessionFixture({ memory: true });

  try {
    markedRound(g, 2, marker);
    await appendRecords(g.session, outcome({ ruling: "rewrite" }), g.deps);
    await appendRecords(g.session, accepted(2), g.deps);
    assert.deepEqual(ledgerRows(g), [
      `step-back:${REVIEW}:2`,
      `ruling:${REVIEW}:2:R2-F001`,
    ]);
  } finally {
    g.cleanup();
  }
});

test("no step-back outcome is needed without an accepted ruling of a marked round", async () => {
  const f = sessionFixture({ memory: true });

  try {
    markedRound(f, 2, marker);
    markedRound(f, 3, JSON.stringify({ findings: [] }));
    markedRound(f, 4, "{not json");

    await appendRecords(
      f.session,
      [
        {
          ...accepted(2),
          key: "r",
          data: {
            subject: `review:${REVIEW}:R2-F001`,
            ruling: "rejected",
            rationale: "The contract holds",
          },
        },
        accepted(3),
        accepted(4),
        accepted(5),
      ],
      f.deps
    );
    assert.equal(ledgerRows(f).length, 4);

    await appendRecords(f.session, outcome({ ruling: "user" }), f.deps);
    await appendRecords(
      f.session,
      outcome(
        { subject: `step-back:${REVIEW}:3`, ruling: "patch" },
        `step-back:${REVIEW}:3`
      ),
      f.deps
    );
    assert.equal(ledgerRows(f).length, 6);
  } finally {
    f.cleanup();
  }
});

test("a repeated step-back outcome for one round is recorded under a suffixed key", async () => {
  const f = sessionFixture({ memory: true });

  try {
    await appendRecords(f.session, outcome(), f.deps);

    await appendRecords(
      f.session,
      outcome(
        { ruling: "rewrite", rationale: "Rewrite T1" },
        `step-back:${REVIEW}:2:2`
      ),
      f.deps
    );
    assert.deepEqual(ledgerRows(f), [
      `step-back:${REVIEW}:2`,
      `step-back:${REVIEW}:2:2`,
    ]);
  } finally {
    f.cleanup();
  }
});

const openVerification = (data: JsonObject) => ({
  kind: "integrate",
  by: "orchestrator",
  key: "verification",
  data: {
    phase: "verification",
    cycle: 1,
    outcome: "partial",
    head: "a".repeat(40),
    reason: "open",
    open: ["1:V1"],
    report: "reports/a.md",
    ...data,
  },
});

test("a verification record input refuses the fields that only the append stores", () => {
  const stored: JsonObject = {
    specHash: `sha256:${"a".repeat(64)}`,
    gaps: ["REQ-1"],
    concerns: [
      {
        id: "C1",
        cycle: 1,
        questions: "q",
        evidence: "e",
        alternative: "a",
        reported: "C1",
      },
    ],
  };

  assert.doesNotThrow(() =>
    validateRecord(openVerification({ spec: "docs/a.spec.md" }))
  );

  for (const [field, value] of Object.entries(stored)) {
    assert.throws(
      () => validateRecord(openVerification({ [field]: value })),
      // oxlint-disable-next-line promise/prefer-await-to-callbacks -- assert.throws validator must stay synchronous; an async rewrite would change the assertion contract
      (error) => {
        const failure = narrow(error, toolFailure);
        assert.equal(failure.reason, "invalid-record");
        assert.ok(failure.message.startsWith(`data.${field} `), field);

        return true;
      }
    );
  }

  assert.doesNotThrow(() =>
    validateRecord(
      {
        ...openVerification({ ...stored, spec: "docs/a.spec.md" }),
        seq: 1,
        at: "2026-01-01T00:00:00.000Z",
      },
      true
    )
  );
});

const refusalMessage = (input: unknown) => {
  try {
    validateRecord(input);
  } catch (error) {
    return narrow(error, toolFailure).message;
  }

  return assert.fail("record was accepted");
};

test("refusal lists every missing field with its shape after the first", () => {
  // The first missing field keeps the one-field wording; the rest follow it.
  assert.equal(
    refusalMessage({
      kind: "ruling",
      by: "orchestrator",
      data: { subject: "x" },
    }),
    // NOTE: parity: records.ts emits this allowed-field list that toolkit.md documents.
    "data.ruling is invalid; expected required a non-blank string; also missing: data.rationale (a non-blank string); allowed for ruling: an object with subject, ruling, rationale, impact?, trigger?, fix?, tree?"
  );

  const several = refusalMessage({
    kind: "integrate",
    by: "orchestrator",
    data: { phase: "verification" },
  });

  assert.ok(
    several.startsWith(
      "data.cycle is invalid; expected required a positive integer; also missing: data.head (a full 40- or 64-hex Git object id), data.reason (a non-blank string), data.open (an array of non-blank strings);"
    ),
    several
  );

  // One missing field keeps today's bytes.
  assert.equal(
    refusalMessage({
      kind: "ruling",
      by: "orchestrator",
      data: { subject: "x", ruling: "y" },
    }),
    // NOTE: parity: records.ts emits this allowed-field list that toolkit.md documents.
    "data.rationale is invalid; expected required a non-blank string; allowed for ruling: an object with subject, ruling, rationale, impact?, trigger?, fix?, tree?"
  );

  // An invalid earlier field refuses before any missing field is named.
  assert.match(
    refusalMessage({
      kind: "ruling",
      by: "orchestrator",
      data: { subject: 1 },
    }),
    /^data\.subject is invalid; expected a non-blank string;/u
  );
});

test("a nested object refusal lists every missing field under its prefix", () => {
  const git = "a".repeat(40);

  assert.ok(
    refusalMessage({
      kind: "integrate",
      by: "orchestrator",
      data: { phase: "withdrawn", dest: {}, from: git, source: git },
    }).startsWith(
      "data.dest.branch is invalid; expected required a non-blank string; also missing: data.dest.path (a non-blank string);"
    )
  );
});

// SECTION: manual-complete tree stamp

const HEAD_TREE = "c".repeat(40);

/** A session with an open integration checkout whose scripted Git reports `scripted.tree` as the head tree and a different tested tree while `scripted.dirty` holds. */
const manualCompleteSession = async () => {
  const f = sessionFixture({ memory: true });
  const calls: string[][] = [];
  const scripted = { tree: HEAD_TREE, dirty: false, calls };

  f.deps.run = async (argv) => {
    await Promise.resolve();
    scripted.calls.push(argv.slice(1));

    return {
      exit: 0,
      stdout: `${argv[1] === "write-tree" && scripted.dirty ? "dirty" : scripted.tree}\n`,
      stderr: "",
    };
  };

  fs.mkdirSync(path.join(f.session, ".state", "worktrees", "integration"), {
    recursive: true,
  });

  await appendRecords(
    f.session,
    {
      kind: "integrate",
      by: "tool",
      data: {
        phase: "opened",
        path: ".state/worktrees/integration",
        branch: "dispatch/test/integration",
        base: "a".repeat(40),
        dest: { path: f.root, branch: "main" },
      },
    },
    f.deps
  );

  scripted.calls.length = 0;

  const decide = async (criterion: string, key?: string, extra = {}) =>
    await appendOne(
      f.session,
      {
        kind: "manual-complete",
        by: "user",
        quote: "judged",
        ...(key !== undefined && { key }),
        data: { criterion, evidence: "read it", ...extra },
      },
      f.deps
    );

  const deduped = async (criterion: string, key?: string) => {
    const result = await decide(criterion, key);

    return result.deduped;
  };

  const stored = () =>
    foldLedger(f.session).records.filter(
      (row) => row.kind === "manual-complete"
    );

  return { f, scripted, decide, deduped, stored };
};

test("a manual-complete stores the head tree of the clean integration checkout, ignores an input tree and dedupes on one tree", async () => {
  const { f, scripted, decide, deduped, stored } =
    await manualCompleteSession();

  try {
    const first = await decide("SC1", "decision", { tree: "d".repeat(40) });

    assert.equal(first.deduped, false);
    assert.deepEqual(
      stored().map((row) => [row.key, row.data.tree]),
      [[`decision@${HEAD_TREE}`, HEAD_TREE]]
    );

    // An exact retry on the same tree, with or without a key, is the same record.
    assert.equal(await deduped("SC1", "decision"), true);

    const keyless = await decide("SC2");
    assert.equal(await deduped("SC2"), true);
    assert.equal(keyless.deduped, false);

    // A moved tree is a new record of the same input.
    scripted.tree = "e".repeat(40);
    assert.equal(await deduped("SC1", "decision"), false);
    assert.equal(await deduped("SC2"), false);
    assert.deepEqual(
      stored().map((row) => row.data.tree),
      [HEAD_TREE, HEAD_TREE, scripted.tree, scripted.tree]
    );
  } finally {
    f.cleanup();
  }
});

test("one batch of manual-complete records reads the integration tree once", async () => {
  const { f, scripted, deduped, stored } = await manualCompleteSession();

  try {
    await appendRecords(
      f.session,
      ["SC1", "SC2"].map((criterion) => ({
        kind: "manual-complete",
        by: "user",
        quote: "judged",
        data: { criterion, evidence: "read it" },
      })),
      f.deps
    );

    assert.deepEqual(scripted.calls, [
      ["rev-parse", "HEAD^{tree}"],
      ["read-tree", "HEAD"],
      ["add", "-A"],
      ["write-tree"],
    ]);
    assert.equal(stored().length, 2);
    assert.equal(
      await deduped("SC1"),
      true,
      "the stamp keys the batch rows like a single append"
    );
  } finally {
    f.cleanup();
  }
});

test("a manual-complete refuses a checkout that holds uncommitted work and stores nothing", async () => {
  const { f, scripted, decide, deduped, stored } =
    await manualCompleteSession();

  try {
    scripted.dirty = true;

    await assert.rejects(decide("SC1", "decision"), {
      reason: "integration-dirty",
    });
    assert.equal(stored().length, 0);

    // The same decision stands once the checkout is clean again.
    scripted.dirty = false;
    assert.equal(await deduped("SC1", "decision"), false);
  } finally {
    f.cleanup();
  }
});

test("an inspection ruling refuses a checkout that holds uncommitted work and stores nothing, then appends on a clean one", async () => {
  const { f, scripted } = await manualCompleteSession();

  try {
    f.artifact("work.spec.md", "mission");
    f.artifact("work.plan.md", WAIVER_PLAN);
    await appendRecords(
      f.session,
      {
        kind: "bind",
        by: "orchestrator",
        key: "bind",
        data: { spec: "work.spec.md", plan: "work.plan.md" },
      },
      f.deps
    );

    const inspect = async () =>
      await appendOne(
        f.session,
        {
          kind: "ruling",
          by: "orchestrator",
          key: "inspect-sc2",
          data: {
            subject: "inspection:SC2",
            ruling: "met",
            rationale: "read it",
          },
        },
        f.deps
      );

    const rulings = () =>
      foldLedger(f.session).records.filter((row) => row.kind === "ruling");

    scripted.dirty = true;

    await assert.rejects(inspect(), {
      reason: "integration-dirty",
      message: /^inspection ruling refused/u,
    });
    assert.equal(rulings().length, 0);

    scripted.dirty = false;

    const appended = await inspect();

    assert.equal(appended.deduped, false);
    assert.deepEqual(
      rulings().map((row) => row.data.tree),
      [HEAD_TREE]
    );
  } finally {
    f.cleanup();
  }
});

test("a manual-complete stores no tree and warns when no integration checkout is readable", async () => {
  const { f, decide, stored } = await manualCompleteSession();

  try {
    f.deps.run = async () => {
      await Promise.resolve();

      return { exit: 128, stdout: "", stderr: "fatal: not a git repository" };
    };

    const unreadable = await decide("SC1", "decision", {
      tree: "d".repeat(40),
    });

    assert.match(
      unreadable.warnings?.join("\n") ?? "",
      /no readable integration checkout/u
    );

    fs.rmSync(path.join(f.session, ".state", "worktrees", "integration"), {
      recursive: true,
    });

    const removed = await decide("SC2");

    assert.match(
      removed.warnings?.join("\n") ?? "",
      /no readable integration checkout/u
    );
    assert.deepEqual(
      stored().map((row) => "tree" in row.data),
      [false, false]
    );
  } finally {
    f.cleanup();
  }
});

// SECTION: waiver and manual-complete subjects

const WAIVER_PLAN = addCriterion(
  addCriterion(
    planSource.replace(
      "| T1 | File | Works | none | SC1 |",
      "| T1 | File | Works | none | SC1, SC2, SC3 |"
    ),
    {
      id: "SC2",
      title: "Docs inspected",
      evidence: "inspect",
      reviews: ["artifact: src/file.ts; scenario: read it; pass: it matches"],
    }
  ),
  {
    id: "SC3",
    title: "Docs reviewed",
    evidence: "review",
  }
);

const PLAN_COMMAND = 'node -e "process.exit(0)"';

/** A session bound to `WAIVER_PLAN`, whose commands are `PLAN_COMMAND` and the contract one; `bind` false leaves it unbound. */
const waiverSession = async (bind = true) => {
  const f = sessionFixture({ memory: true });
  f.artifact("work.spec.md", "mission");
  f.artifact("work.plan.md", WAIVER_PLAN);

  if (bind) {
    await appendRecords(
      f.session,
      {
        kind: "bind",
        by: "orchestrator",
        key: "bind",
        data: { spec: "work.spec.md", plan: "work.plan.md" },
      },
      f.deps
    );
  }

  const append = async (kind: string, data: JsonObject) =>
    await appendOne(
      f.session,
      { kind, by: "user", quote: "skip it", data },
      f.deps
    );

  const stored = (kind: string) =>
    foldLedger(f.session).records.filter((row) => row.kind === kind);

  return { f, append, stored };
};

test("a waiver of a listed command or of an inspect or review criterion is stored", async () => {
  const { f, append, stored } = await waiverSession();

  try {
    for (const subject of [
      { command: PLAN_COMMAND },
      { criterion: "SC2" },
      { criterion: "SC3" },
    ]) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
      const result = await append("waiver", { ...subject, reason: "flaky" });

      assert.deepEqual(result.warnings ?? [], []);
    }

    assert.equal(stored("waiver").length, 3);
  } finally {
    f.cleanup();
  }
});

test("a waiver refuses a command that the bound plan does not list", async () => {
  const { f, append, stored } = await waiverSession();

  try {
    await assert.rejects(
      append("waiver", { command: "npm run unlisted", reason: "flaky" }),
      { reason: "invalid-record", message: /the bound plan lists no command/u }
    );
    assert.equal(stored("waiver").length, 0);
  } finally {
    f.cleanup();
  }
});

test("a waiver refuses a check criterion, which rests on plan commands", async () => {
  const { f, append, stored } = await waiverSession();

  try {
    await assert.rejects(append("waiver", { criterion: "SC1", reason: "x" }), {
      reason: "invalid-record",
      message: /SC1 rests on plan commands; name the failing command/u,
    });
    assert.equal(stored("waiver").length, 0);
  } finally {
    f.cleanup();
  }
});

test("a waiver refuses an unknown criterion", async () => {
  const { f, append, stored } = await waiverSession();

  try {
    await assert.rejects(append("waiver", { criterion: "SC9", reason: "x" }), {
      reason: "invalid-record",
      message: /the bound plan has no criterion SC9/u,
    });
    assert.equal(stored("waiver").length, 0);
  } finally {
    f.cleanup();
  }
});

test("a waiver refuses the contract row and names the command to waive", async () => {
  const { f, append, stored } = await waiverSession();

  try {
    await assert.rejects(
      append("waiver", { criterion: "contract", reason: "x" }),
      /name its exact text in data\.command/u
    );
    assert.equal(stored("waiver").length, 0);
  } finally {
    f.cleanup();
  }
});

test("a waiver refuses a record that names both subjects or neither", async () => {
  const { f, append, stored } = await waiverSession();

  try {
    for (const subject of [{ command: PLAN_COMMAND, criterion: "SC2" }, {}]) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
      await assert.rejects(
        append("waiver", { ...subject, reason: "x" }),
        /exactly one of command/u
      );
    }

    assert.equal(stored("waiver").length, 0);
  } finally {
    f.cleanup();
  }
});

test("a waiver stores with a warning when no bound plan can be read", async () => {
  const { f, append, stored } = await waiverSession(false);

  try {
    const result = await append("waiver", {
      command: "npm run anything",
      reason: "flaky",
    });

    assert.match(
      result.warnings?.join("\n") ?? "",
      /not verified: the bound plan is unbound/u
    );
    assert.equal(stored("waiver").length, 1);
  } finally {
    f.cleanup();
  }
});

test("a manual-complete on contract is refused and says to waive the command, while a stored one still reads", async () => {
  const { f, append, stored } = await waiverSession();

  try {
    await assert.rejects(
      append("manual-complete", { criterion: "contract", evidence: "read" }),
      /record a waiver that names its exact text in data\.command/u
    );
    assert.equal(stored("manual-complete").length, 0);

    const row = {
      kind: "manual-complete",
      by: "user",
      quote: "skip it",
      key: "decision",
      seq: 1,
      at: "2026-10-23T00:00:00.000Z",
      data: { criterion: "contract", evidence: "read", tree: "c".repeat(40) },
    };

    assert.equal(validateRecord(row, true).kind, "manual-complete");
    assert.equal(
      validateRecord(
        {
          ...row,
          kind: "waiver",
          data: { criterion: "contract", reason: "old" },
        },
        true
      ).kind,
      "waiver"
    );
  } finally {
    f.cleanup();
  }
});

const launched = (extra: JsonObject) => ({
  kind: "writer",
  by: "tool",
  data: {
    phase: "launched",
    task: "T1",
    path: "p",
    base: {
      commit: "a".repeat(40),
      taskSection: `sha256:${"a".repeat(64)}`,
      seq: 1,
    },
    ...extra,
  },
});

test("a writer launch record stores an optional utility or coding tier", () => {
  for (const extra of [{}, { tier: "utility" }, { tier: "coding" }]) {
    assert.doesNotThrow(() => validateRecord(launched(extra)));
  }

  assert.throws(() => validateRecord(launched({ tier: "reasoning" })), {
    reason: "invalid-record",
  });
});
