import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";

import type { JsonObject } from "../../../skills/dispatch/scripts/lib/json.ts";
import {
  insertLedgerRows,
  writeDb,
} from "../../../skills/dispatch/scripts/lib/session-db.ts";
import {
  appendRecords,
  seedRows,
} from "../../../skills/dispatch/scripts/toolkit/ledger-append.ts";
import { foldLedger } from "../../../skills/dispatch/scripts/toolkit/ledger.ts";
import { SUMMARY_MAX_BYTES } from "../../../skills/dispatch/scripts/toolkit/output.ts";
import { validateRecord } from "../../../skills/dispatch/scripts/toolkit/records.ts";
import type { RecordInput } from "../../../skills/dispatch/scripts/toolkit/records.ts";
import { appendOne } from "../../helpers/append-one.ts";
import { addCriterion, FILE_PLAN } from "../../helpers/artifacts.ts";
import { narrow, toolFailure } from "../../helpers/guards.ts";
import { recordOpened, recordBound } from "../../helpers/ledger-setup.ts";
import { sessionFixture } from "../../helpers/session-world.ts";
import { recordInput } from "./helpers/ledger-row.ts";

const HASH = `sha256:${"a".repeat(64)}`;

const record = (kind: string, data: JsonObject) => ({
  kind,
  data,
  key: "binding",
  by: "user",
  quote: "Approved",
});

const refusalMessage = (input: unknown) => {
  try {
    validateRecord(input);
  } catch (error) {
    const failure = narrow(error, toolFailure);
    assert.equal(failure.reason, "invalid-record");

    return failure.message;
  }

  return assert.fail("record was accepted");
};

const refused = (value: JsonObject, field: RegExp) => {
  assert.match(refusalMessage(value), field);
};

test("bindings and approvals both require a spec and a plan or design", () => {
  for (const kind of ["bind", "approval"]) {
    for (const other of ["plan", "design"]) {
      assert.doesNotThrow(() =>
        validateRecord(record(kind, { spec: HASH, [other]: HASH }))
      );
    }

    for (const data of [{ spec: HASH }, { plan: HASH, design: HASH }]) {
      assert.throws(() => validateRecord(record(kind, data)), {
        reason: "invalid-record",
      });
    }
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
    plan: `${SEEDED_DIR}/x.plan.md`,
  },
  blocked: {
    phase: "blocked",
    increment: "I100",
    sessionDir: SEEDED_DIR,
    reason: "needs a user decision",
  },
};

// Each decision that only the user takes, with data that is valid in every other respect.
const USER_DECISIONS = {
  approval: { kind: "approval", data: { spec: HASH, plan: HASH } },
  confirm: { kind: "confirm", data: { spec: HASH } },
  "level xhigh": { kind: "level", data: { level: "xhigh" } },
  "level max": { kind: "level", data: { level: "max" } },
  waiver: { kind: "waiver", data: { criterion: "SC1", reason: "accepted" } },
  "manual-complete": {
    kind: "manual-complete",
    data: { criterion: "SC1", evidence: "read it" },
  },
  "ceiling resolution": {
    kind: "escalation",
    data: {
      id: "ceiling:plan-work.plan:4",
      state: "resolved",
      summary: "re-author: rewrite",
    },
  },
  "coverage decision": {
    kind: "escalation",
    data: {
      id: "coverage:code-integration:1",
      state: "resolved",
      summary: "accept: codex[0]",
    },
  },
  "repository rerun": {
    kind: "note",
    key: "repository-rerun:code-worktree-abc:1:12",
    data: { text: "rerun" },
  },
};

test("a user decision needs the user and a non-blank quote", () => {
  for (const [name, decision] of Object.entries(USER_DECISIONS)) {
    const input = { key: "decision", quote: "Approved", ...decision };

    assert.doesNotThrow(() => validateRecord({ ...input, by: "user" }), name);

    for (const refused of [
      { by: "orchestrator" },
      { by: "tool" },
      { by: "user", quote: "   " },
    ]) {
      assert.throws(
        () => validateRecord({ ...input, ...refused }),
        { reason: "user-only" },
        `${name} ${JSON.stringify(refused)}`
      );
    }

    const { quote: _quote, ...unquoted } = input;

    assert.throws(
      () => validateRecord({ ...unquoted, by: "user" }),
      { reason: "user-only" },
      `${name} without a quote`
    );
  }
});

test("the orchestrator records a level up to high and opens a ceiling escalation", () => {
  for (const decision of [
    { kind: "level", data: { level: "high" } },
    {
      kind: "escalation",
      data: { id: "ceiling:plan-work.plan:4", state: "open", summary: "stuck" },
    },
  ]) {
    assert.doesNotThrow(() =>
      validateRecord({ ...decision, by: "orchestrator", key: "decision" })
    );
  }
});

const finalIntegration = (data: JsonObject) => ({
  kind: "integrate",
  by: "orchestrator",
  key: "final-integration",
  data: { phase: "final-integration", ...data },
});

test("a final-integration record needs a non-empty list of commands and a passed outcome", () => {
  const valid = {
    head: INCREMENT_COMMIT,
    checks: ["npm test", "npm run typecheck"],
    outcome: "passed",
  };

  assert.doesNotThrow(() => validateRecord(finalIntegration(valid)));

  for (const patch of [
    { checks: [] },
    { checks: ["npm test", "  "] },
    { outcome: "failed" },
  ]) {
    assert.throws(
      () => validateRecord(finalIntegration({ ...valid, ...patch })),
      { reason: "invalid-record" },
      JSON.stringify(patch)
    );
  }
});

test("an orchestrator or user increment record needs a key of its increment, phase and attempt", () => {
  const { launched } = INCREMENT_PHASES;
  const { key: _key, ...keyless } = incrementRecord(launched);

  for (const author of [{}, { by: "user", quote: "ok" }]) {
    assert.throws(() => validateRecord({ ...keyless, ...author }), {
      reason: "missing-key",
    });
  }

  for (const key of [
    "increment:I02:launched",
    "increment:I02:launched:0",
    "increment:I02:launched:1:x",
    // Well-formed but naming another phase or increment than the record's own.
    "increment:I02:blocked:12",
    "increment:I03:launched:1",
  ]) {
    assert.throws(
      () => validateRecord({ ...keyless, key }),
      { reason: "invalid-record" },
      key
    );
  }

  assert.doesNotThrow(() =>
    validateRecord({ ...keyless, key: "increment:I02:launched:12" })
  );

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
});

test("an increment record refuses a malformed id and a session dir that is not a normalized repository path", () => {
  for (const patch of [
    { increment: "I1" },
    { sessionDir: "" },
    { sessionDir: "/tmp/session" },
    { sessionDir: "C:/tmp/session" },
    { sessionDir: ".scratch\\session" },
    { sessionDir: ".scratch/../../session" },
    { sessionDir: ".scratch//session" },
  ]) {
    assert.throws(
      () =>
        validateRecord(
          incrementRecord({ ...INCREMENT_PHASES.launched, ...patch })
        ),
      { reason: "invalid-record" },
      JSON.stringify(patch)
    );
  }
});

test("seed rows carry consecutive seqs, fold back from the ledger and share their keys with later appends", async () => {
  const f = sessionFixture({ memory: true });

  const at = "2026-12-08T00:00:00.000Z";

  const inputs: RecordInput[] = [
    { kind: "note", by: "tool", key: "n1", data: { text: "one" } },
    { kind: "note", by: "tool", key: "n2", data: { text: "two" } },
    recordInput(incrementRecord(INCREMENT_PHASES.seeded)),
  ];

  const stamped = seedRows(inputs, at, {});

  assert.deepEqual(
    stamped.map(({ seq, at: stampedAt }) => ({ seq, stampedAt })),
    [1, 2, 3].map((seq) => ({ seq, stampedAt: at }))
  );
  assert.equal(stamped[0]?.key, "n1");
  assert.equal(stamped[1]?.key, "n2");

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

  assert.deepEqual(await appendOne(f.session, inputs[2], f.deps), {
    seq: 3,
    deduped: true,
  });
});

test("seeding validates every record before it assigns a seq", () => {
  assert.throws(
    () =>
      seedRows(
        [
          { kind: "note", by: "tool", key: "n1", data: { text: "ok" } },
          recordInput(incrementRecord({ phase: "seeded", increment: "I1" })),
        ],
        "2026-12-08T00:00:00.000Z",
        {}
      ),
    { reason: "invalid-record" }
  );
});

test("a record refuses a value outside its field rule and names the field", () => {
  const git = "a".repeat(40);

  const reviewFix = {
    review: "code-integration",
    round: 3,
    generation: 2,
    findings: ["R3-F001"],
    from: git,
  };

  const fix = { phase: "fix", commit: git, reason: "repair" };

  const refused: [string, JsonObject, string][] = [
    ["note", { text: "  " }, "data.text"],
    ["level", { level: "unknown" }, "data.level"],
    ["approval", { spec: `sha256:${"A".repeat(64)}`, plan: HASH }, "data.spec"],
    ["integrate", { ...fix, commit: "A".repeat(40) }, "data.commit"],
    ["integrate", { ...fix, commit: "a".repeat(7) }, "data.commit"],
    ["integrate", { phase: "fix", reason: "repair" }, "data.commit"],
    ["integrate", { ...fix, extra: true }, "data.extra"],
    [
      "integrate",
      { ...fix, reviewFix: { ...reviewFix, findings: [] } },
      "data.reviewFix.findings",
    ],
    // An inherited property name is no phase.
    ["writer", { phase: "toString" }, "data.phase"],
    ["integrate", { phase: "__proto__" }, "data.phase"],
    ...Object.entries({
      round: 0,
      findings: ["R3-F001", "R3-F001"],
      extra: true,
    }).map(([field, value]): [string, JsonObject, string] => [
      "integrate",
      { ...fix, reviewFix: { ...reviewFix, [field]: value } },
      `data.reviewFix.${field}`,
    ]),
  ];

  for (const [kind, data, field] of refused) {
    const message = refusalMessage(record(kind, data));

    assert.ok(message.startsWith(`${field} is invalid;`), message);
  }

  assert.doesNotThrow(() =>
    validateRecord(record("integrate", { ...fix, reviewFix }))
  );
});

test("an append of a kind that no default key identifies needs a key", () => {
  const data = {
    approval: { spec: HASH, plan: HASH },
    confirm: { spec: HASH },
    level: { level: "low" },
    bind: { spec: "s", plan: "p" },
    escalation: { id: "i", state: "open", summary: "s" },
    edit: {
      artifact: "plan",
      before: HASH,
      after: HASH,
      class: "non-intent",
      affects: [],
      rationale: "r",
      diffRef: "d",
    },
    ruling: { subject: "s", ruling: "r", rationale: "r" },
    note: { text: "n" },
  };

  for (const [kind, value] of Object.entries(data)) {
    const { key: _key, ...keyless } = record(kind, value);

    assert.throws(
      () => validateRecord(keyless),
      { reason: "missing-key" },
      kind
    );
  }
});

const resolveCeiling = (id: string, summary: string) => ({
  kind: "escalation",
  by: "user",
  quote: "User decision",
  key: `${id}:resolved`,
  data: { id, state: "resolved", summary },
});

test("a ceiling resolution names a listed decision, and only a plan or design review closes or defers", () => {
  const plan = "ceiling:plan-work.plan:4";
  const design = "ceiling:design-strategy.design:6";
  const code = "ceiling:code-integration:4";

  for (const summary of [
    "raise the ceiling",
    "Re-author: rewrite",
    "defer",
    "model-effort: raise effort",
  ]) {
    refused(resolveCeiling(plan, summary), /data\.summary/u);
  }

  for (const summary of [
    "re-author: rewrite",
    "upgrade-review: raise effort",
    "extend: converging review needs rounds",
    "relax-split: narrow scope",
  ]) {
    for (const id of [plan, code]) {
      assert.doesNotThrow(
        () => validateRecord(resolveCeiling(id, summary)),
        summary
      );
    }
  }

  for (const summary of ["close: proceed with fixes", "defer: follow-up"]) {
    for (const id of [plan, design]) {
      assert.doesNotThrow(
        () => validateRecord(resolveCeiling(id, summary)),
        id
      );
    }

    refused(resolveCeiling(code, summary), /data\.id/u);
  }
});

const decideCoverage = (data: JsonObject) => ({
  kind: "escalation",
  by: "user",
  quote: "User decision",
  key: "coverage",
  data: { id: "coverage:code-integration:1", state: "resolved", ...data },
});

test("a coverage decision takes only the exact summary grammar in the resolved state", () => {
  for (const summary of [
    "accept: codex[0]",
    "accept: codex[0], opencode[1]",
    "grant: provider restored",
  ]) {
    assert.doesNotThrow(
      () => validateRecord(decideCoverage({ summary })),
      summary
    );
  }

  for (const summary of [
    "accept:",
    "accept: codex",
    "accept: codex[0],opencode[1]",
    "accept: codex[0], codex[0]",
    "accept: codex[0], ",
    " accept: codex[0]",
    "grant: ",
    "defer: later",
  ]) {
    refused(decideCoverage({ summary }), /data\.summary/u);
  }

  const summary = "accept: codex[0]";

  refused(decideCoverage({ summary, state: "open" }), /data\.state/u);
  refused(
    decideCoverage({ summary, id: "coverage:code-integration" }),
    /data\.id/u
  );
});

// Only an accepted ruling carries a fix.
const correction = (data: JsonObject) => ({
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
});

test("a severity correction belongs to an accepted, rejected or deferred ruling of a review finding", () => {
  for (const rating of [{ impact: "degrades" }, { trigger: "contrived" }]) {
    for (const ruling of ["accepted", "rejected", "deferred"]) {
      assert.doesNotThrow(
        () => validateRecord(correction({ ...rating, ruling })),
        `${ruling} ${JSON.stringify(rating)}`
      );
    }

    const field = new RegExp(`data\\.${Object.keys(rating)[0]}`, "u");

    refused(correction({ ...rating, ruling: "duplicate" }), field);
    refused(correction({ ...rating, fix: "", subject: "plan:T1" }), field);
  }
});

const repositoryNote = (key: string) => ({
  kind: "note",
  by: "user",
  quote: "Rerun the affected voices",
  key,
  data: { text: "explained" },
});

test("repository note keys require a report suffix", () => {
  for (const kind of ["rerun", "changes"]) {
    const round = `repository-${kind}:code-worktree-abc:1`;

    assert.doesNotThrow(() => validateRecord(repositoryNote(`${round}:99`)));
    refused(repositoryNote(round), /record\.key/u);
    refused(repositoryNote(`${round}:x`), /record\.key/u);
  }
});

const boundedRefusal = (input: JsonObject) => {
  const message = refusalMessage({ by: "orchestrator", key: "k", ...input });

  assert.ok(Buffer.byteLength(message, "utf-8") <= SUMMARY_MAX_BYTES);

  return message;
};

test("a malformed data error names the allowed fields and phases of the kind within the summary cap", () => {
  assert.match(
    boundedRefusal({ kind: "bind", data: { spec: "s.spec.md" } }),
    /; allowed for bind: an object with spec, plan\?/u
  );
  assert.match(
    boundedRefusal({ kind: "writer", data: { phase: "finished", task: "T1" } }),
    /; allowed for writer: an object with phase, task, launch, candidate$/u
  );

  // The list names every phase from the first to the last, so no cap cuts it.
  for (const data of [null, {}, { phase: "unknown" }]) {
    assert.match(
      boundedRefusal({ kind: "integrate", data }),
      /; allowed for integrate: .*opened\(path,.*closed\(reason\)$/u
    );
  }

  // The cap cuts the fault, never the allowed fields, and never splits a character.
  for (const key of ["k", "é"]) {
    const message = boundedRefusal({
      kind: "note",
      data: { [key.repeat(SUMMARY_MAX_BYTES)]: 1 },
    });

    assert.ok(message.endsWith("; allowed for note: an object with text"));
    assert.ok(!message.includes("\uFFFD"));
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
    { fix: "  " },
    { fix: "alternative: " },
    { fix: "alternative:reason" },
    { fix: "proposed: yes" },
    { fix: "own" },
  ]) {
    refused(
      fixChoice(data),
      /data\.fix.*`proposed` or `alternative: <reason>`/u
    );
  }
});

test("a fix choice on any other ruling is refused unless it is empty", () => {
  for (const data of [
    { ruling: "rejected" },
    { subject: "verification:1:V1" },
    { subject: "plan:T1" },
  ]) {
    assert.doesNotThrow(() => validateRecord(fixChoice(data)));
    assert.doesNotThrow(() => validateRecord(fixChoice({ ...data, fix: "" })));
    refused(fixChoice({ ...data, fix: "proposed" }), /data\.fix/u);
  }
});

const storedRow = (input: JsonObject) => () =>
  validateRecord({ ...input, seq: 1, at: "2026-01-01T00:00:00.000Z" }, true);

test("a stored row passes the same rules as its input", () => {
  assert.throws(storedRow(fixChoice()), /data\.fix/u);

  for (const [name, decision] of Object.entries(USER_DECISIONS)) {
    const row = { key: "decision", quote: "Approved", ...decision };

    assert.doesNotThrow(storedRow({ ...row, by: "user" }), name);
    assert.throws(
      storedRow({ ...row, by: "orchestrator" }),
      { reason: "user-only" },
      name
    );
  }
});

test("a ruling subject that its grammar cannot parse is refused", () => {
  refused(
    fixChoice({ subject: "review:plan:F001", fix: "proposed" }),
    /data\.subject.*review:<review>:R<n>-F<nnn>/u
  );

  for (const subject of [
    "verification:0:V1",
    "verification:1:V0",
    "verification:1:V1:extra",
  ]) {
    refused(fixChoice({ subject }), /data\.subject/u);
  }
});

test("a concern or verification ruling takes a listed ruling value", () => {
  for (const subject of ["concern:1:C1", "verification:1:V1"]) {
    assert.doesNotThrow(() =>
      validateRecord(fixChoice({ subject, ruling: "rejected" }))
    );
    refused(
      fixChoice({ subject, ruling: "accept" }),
      /data\.ruling is invalid; expected one of accepted, rejected, duplicate, deferred/u
    );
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
    { ruling: "continue" },
    { rationale: "  " },
    { subject: "step-back:plan-work.plan" },
    { fix: "proposed" },
  ]) {
    assert.throws(
      () => validateRecord(outcome(data)),
      { reason: "invalid-record" },
      JSON.stringify(data)
    );
  }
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

  markedRound(f, 2, marker);

  await assert.rejects(
    appendRecords(f.session, [accepted(1), accepted(2)], f.deps),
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
});

test("the step-back outcome satisfies its round from any batch position or from the ledger", async () => {
  const batches = {
    "outcome last": [accepted(2), outcome()],
    "outcome first": [outcome(), accepted(2)],
  };

  for (const [name, batch] of Object.entries(batches)) {
    const f = sessionFixture({ memory: true });

    markedRound(f, 2, marker);
    await appendRecords(f.session, batch, f.deps);
    assert.equal(ledgerRows(f).length, 2, name);
  }

  const g = sessionFixture({ memory: true });

  markedRound(g, 2, marker);
  await appendRecords(g.session, outcome({ ruling: "rewrite" }), g.deps);
  await appendRecords(g.session, accepted(2), g.deps);
  assert.deepEqual(ledgerRows(g), [
    `step-back:${REVIEW}:2`,
    `ruling:${REVIEW}:2:R2-F001`,
  ]);
});

test("no step-back outcome is needed without an accepted ruling of a marked round", async () => {
  const f = sessionFixture({ memory: true });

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

test("a verification record takes only an HTTPS URL or a relative path as evidence", () => {
  assert.doesNotThrow(() =>
    validateRecord(
      openVerification({
        report: "https://example.test/review",
        reports: ["reports/a.md"],
      })
    )
  );

  for (const evidence of [
    "two words",
    "http://example.test/review",
    "/absolute/report.txt",
    "C:/repo/report.txt",
    String.raw`\\server\share\report.txt`,
  ]) {
    assert.throws(
      () => validateRecord(openVerification({ report: evidence })),
      { reason: "invalid-record", message: /^data\.report /u },
      evidence
    );
    assert.throws(
      () => validateRecord(openVerification({ reports: [evidence] })),
      { reason: "invalid-record", message: /^data\.reports/u },
      evidence
    );
  }
});

test("the open issues of a verification record belong to its cycle", () => {
  for (const open of [["2:V1"], ["bad"]]) {
    refused(openVerification({ open }), /data\.open/u);
  }
});

test("a stored verification record refuses an outcome that its open issues or its report contradict", () => {
  assert.doesNotThrow(storedRow(openVerification({})));
  assert.throws(
    storedRow(openVerification({ outcome: "proved" })),
    /data\.open/u
  );
  assert.throws(
    storedRow(openVerification({ report: undefined })),
    /data\.report/u
  );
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

test("a refusal lists every missing field of its object with its shape", () => {
  const git = "a".repeat(40);

  assert.match(
    refusalMessage(
      record("integrate", { phase: "verification", reason: "open" })
    ),
    /^data\.cycle is invalid; expected required a positive integer; also missing: data\.head \([^)]+\), data\.open \([^)]+\);/u
  );
  assert.match(
    refusalMessage(
      record("integrate", {
        phase: "withdrawn",
        dest: {},
        from: git,
        source: git,
      })
    ),
    /^data\.dest\.branch is invalid; .*also missing: data\.dest\.path \([^)]+\);/u
  );
});

// SECTION: manual-complete tree stamp

const HEAD_TREE = "c".repeat(40);

/** A session with an open integration checkout whose scripted Git reports `scripted.tree` as the head tree and an untracked file while `scripted.dirty` holds. */
const manualCompleteSession = async () => {
  const f = sessionFixture({ memory: true });
  const calls: string[][] = [];
  const scripted = { tree: HEAD_TREE, dirty: false, calls };

  f.deps.run = async (argv) => {
    await Promise.resolve();
    scripted.calls.push(argv.slice(1));

    if (argv[1] === "status") {
      return {
        exit: 0,
        stdout: scripted.dirty ? "?? new.ts\n" : "",
        stderr: "",
      };
    }

    return { exit: 0, stdout: `${scripted.tree}\n`, stderr: "" };
  };

  fs.mkdirSync(path.join(f.session, ".state", "worktrees", "integration"), {
    recursive: true,
  });

  await recordOpened(f, "a".repeat(40));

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
  const { scripted, decide, deduped, stored } = await manualCompleteSession();

  const first = await decide("SC1", "decision", { tree: "d".repeat(40) });

  assert.equal(first.deduped, false);
  assert.deepEqual(
    stored().map((row) => [row.key, row.data.tree]),
    [[`decision@${HEAD_TREE}`, HEAD_TREE]]
  );

  assert.equal(await deduped("SC1", "decision"), true);

  const keyless = await decide("SC2");
  assert.equal(await deduped("SC2"), true);
  assert.equal(keyless.deduped, false);

  scripted.tree = "e".repeat(40);
  assert.equal(await deduped("SC1", "decision"), false);
  assert.equal(await deduped("SC2"), false);
  assert.deepEqual(
    stored().map((row) => row.data.tree),
    [HEAD_TREE, HEAD_TREE, scripted.tree, scripted.tree]
  );
});

test("one batch of manual-complete records binds one tree although the checkout moves", async () => {
  const { f, stored } = await manualCompleteSession();
  const { run } = f.deps;
  let reads = 0;

  f.deps.run = async (argv, options) => {
    if (argv[1] !== "rev-parse") {
      return await run(argv, options);
    }

    reads += 1;

    return { exit: 0, stdout: `${String(reads).repeat(40)}\n`, stderr: "" };
  };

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

  const [first, second] = stored().map((row) => row.data.tree);

  assert.ok(first !== undefined);
  assert.equal(second, first);
});

test("a manual-complete refuses a checkout that holds uncommitted work and stores nothing", async () => {
  const { scripted, decide, deduped, stored } = await manualCompleteSession();

  scripted.dirty = true;

  await assert.rejects(decide("SC1", "decision"), {
    reason: "integration-dirty",
  });
  assert.equal(stored().length, 0);

  scripted.dirty = false;
  assert.equal(await deduped("SC1", "decision"), false);
});

test("a manual-complete stores no tree and warns when no integration checkout is readable", async () => {
  const { f, decide, stored } = await manualCompleteSession();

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
});

// SECTION: waiver and manual-complete subjects

const WAIVER_PLAN = addCriterion(
  addCriterion(
    FILE_PLAN.replace(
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

const waiverSession = async (bind = true) => {
  const f = sessionFixture({ memory: true });
  f.artifact("work.spec.md", "mission");
  f.artifact("work.plan.md", WAIVER_PLAN);

  if (bind) {
    await recordBound(f, { spec: "work.spec.md", plan: "work.plan.md" });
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
  const { append, stored } = await waiverSession();

  for (const subject of [
    { command: PLAN_COMMAND },
    { criterion: "SC2" },
    { criterion: "SC3" },
  ]) {
    const result = await append("waiver", { ...subject, reason: "flaky" });

    assert.deepEqual(result.warnings ?? [], []);
  }

  assert.equal(stored("waiver").length, 3);
});

test("a waiver refuses a subject the bound plan cannot waive and stores nothing", async () => {
  const { append, stored } = await waiverSession();

  for (const [subject, message] of [
    [{ command: "npm run unlisted" }, /the bound plan lists no command/u],
    [
      { criterion: "SC1" },
      /SC1 rests on plan commands; name the failing command/u,
    ],
    [{ criterion: "SC9" }, /the bound plan has no criterion SC9/u],
    [{ criterion: "contract" }, /name its exact text in data\.command/u],
    [{ command: PLAN_COMMAND, criterion: "SC2" }, /exactly one of command/u],
    [{}, /exactly one of command/u],
  ] as const) {
    await assert.rejects(append("waiver", { ...subject, reason: "x" }), {
      reason: "invalid-record",
      message,
    });
  }

  assert.equal(stored("waiver").length, 0);
});

test("a waiver stores with a warning when no bound plan can be read", async () => {
  const { append, stored } = await waiverSession(false);

  const result = await append("waiver", {
    command: "npm run anything",
    reason: "flaky",
  });

  assert.match(
    result.warnings?.join("\n") ?? "",
    /not verified: the bound plan is unbound/u
  );
  assert.equal(stored("waiver").length, 1);
});

test("a manual-complete on contract is refused and says to waive the command", async () => {
  const { append, stored } = await waiverSession();

  await assert.rejects(
    append("manual-complete", { criterion: "contract", evidence: "read" }),
    /record a waiver that names its exact text in data\.command/u
  );
  assert.equal(stored("manual-complete").length, 0);
});
