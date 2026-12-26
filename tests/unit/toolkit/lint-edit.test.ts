import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";

import {
  insertLedgerRows,
  writeDb,
} from "../../../skills/dispatch/scripts/lib/session-db.ts";
import { artifactHash } from "../../../skills/dispatch/scripts/toolkit/artifacts.ts";
import { gate } from "../../../skills/dispatch/scripts/toolkit/gates.ts";
import { appendRecords } from "../../../skills/dispatch/scripts/toolkit/ledger-append.ts";
import { foldLedger } from "../../../skills/dispatch/scripts/toolkit/ledger.ts";
import { minimalSpec, planOf, cleanDesign } from "../../helpers/artifacts.ts";
import {
  defined,
  flag,
  listOf,
  narrow,
  numeric,
  optional,
  text,
  withFields,
} from "../../helpers/guards.ts";
import type { JsonObject } from "../../helpers/guards.ts";
import { saveRound } from "../../helpers/review-round.ts";
import { callTool } from "../../helpers/session-call.ts";
import { sessionFixture } from "../../helpers/session-world.ts";

const PLAN = planOf(
  [
    {
      id: "T1",
      title: "Change a file",
      criteria: ["SC1"],
      files: ["[NEW] src/file.ts"],
    },
  ],
  { checks: ["node --test tests/file.test.ts", "npm run lint"] }
);

const SPEC = minimalSpec();

// A structurally valid design that no `bind` record names.
const DESIGN = cleanDesign();

const FIELDS = {
  class: "non-intent",
  affects: ["T1", "T2"],
  rationale: "Clarify the outcome",
  diffRef: "plan-edit.diff",
};

const PLAN_NAME = "p.plan.md";

const fixture = async () => {
  const f = sessionFixture({ memory: true });
  const file = f.artifact(PLAN_NAME, PLAN);
  f.artifact("s.spec.md", SPEC);

  const add = async (record: JsonObject) =>
    await appendRecords(f.session, record, f.deps);

  await add({
    kind: "bind",
    by: "orchestrator",
    key: "bind",
    data: { spec: "s.spec.md", plan: PLAN_NAME },
  });
  const spec = artifactHash("spec", SPEC);
  await add({
    kind: "confirm",
    by: "user",
    key: "confirm",
    quote: "I confirm the spec",
    data: { spec },
  });

  const edits = () =>
    foldLedger(f.session).records.filter((record) => record.kind === "edit");

  const run = async (
    fields: JsonObject,
    artifact = file,
    action = ["lint", "run", artifact]
  ) => {
    const fieldsFile = f.artifact("edit.json", JSON.stringify(fields));

    const {
      exit,
      output,
      value: raw,
    } = await callTool(f, [...action, "--edit", fieldsFile]);

    const value =
      (output.path ?? "") === ""
        ? undefined
        : narrow(
            raw,
            withFields({
              hash: optional(text),
              errors: optional(listOf(withFields({ code: text }))),
              edit: optional(
                withFields({
                  seq: numeric,
                  deduped: flag,
                  before: text,
                  after: text,
                })
              ),
            })
          );

    return { ...output, exit, value };
  };

  const write = (title: string, name = PLAN_NAME) => {
    const source = PLAN.replace("Change a file", title);
    f.artifact(name, source);

    return artifactHash("plan", source);
  };

  const approve = async (plan: string) =>
    await add({
      kind: "approval",
      by: "user",
      key: "approval",
      quote: "I approve the plan",
      data: { spec, plan },
    });

  const approvalGate = (plan: string) =>
    gate(foldLedger(f.session), { spec, plan }, undefined);

  // The round that a plan review of the bound plan saves.
  const review = (target: string, round = 1, complete = true) => {
    saveRound(f.session, "plan-p.plan", round, {
      metadata: { cap: 1, target, spec: { path: "s.spec.md", hash: spec } },
      ...(complete && { findings: [] }),
    });
  };

  return { f, add, edits, run, write, approve, approvalGate, review };
};

test("a lint edit records its explicit baseline and the next edit derives it", async () => {
  const { edits, run, write } = await fixture();
  const before = artifactHash("plan", PLAN);
  const after = write("First change");
  const first = await run({ ...FIELDS, before });
  assert.equal(first.exit, 0, first.summary);
  assert.ok(first.value);
  assert.equal(first.value.hash, after);
  const [stored] = edits();
  assert.equal(edits().length, 1);
  assert.equal(defined(stored).key, "lint-edit:plan:1");
  assert.equal(defined(stored).by, "orchestrator");
  assert.deepEqual(defined(stored).data, {
    ...FIELDS,
    artifact: "plan",
    before,
    after,
  });
  assert.deepEqual(first.value.edit, {
    seq: defined(stored).seq,
    deduped: false,
    before,
    after,
  });
  assert.match(
    first.summary,
    new RegExp(`; edit seq ${defined(stored).seq} appended`, "u")
  );

  const next = write("Second change");
  const second = await run(FIELDS);
  assert.equal(second.exit, 0, second.summary);
  assert.ok(second.value);
  assert.equal(edits().length, 2);
  assert.equal(defined(edits()[1]).key, "lint-edit:plan:2");
  assert.deepEqual(second.value.edit, {
    seq: defined(edits()[1]).seq,
    deduped: false,
    before: after,
    after: next,
  });
});

test("approval accepts a lint edit from an explicit new baseline and the derived edit after it", async () => {
  const { edits, run, write, approve, approvalGate } = await fixture();
  const before = artifactHash("plan", PLAN);
  write("Earlier edit");
  const earlier = await run({ ...FIELDS, before });
  assert.equal(earlier.exit, 0, earlier.summary);
  const approved = write("New baseline");
  await approve(approved);
  const after = write("Edit after approval");
  const explicit = await run({ ...FIELDS, before: approved });
  assert.equal(explicit.exit, 0, explicit.summary);
  const current = write("Another edit after approval");
  const derived = await run(FIELDS);
  assert.equal(derived.exit, 0, derived.summary);
  assert.deepEqual(
    edits()
      .slice(1)
      .map((row) => [row.data.before, row.data.after]),
    [
      [approved, after],
      [after, current],
    ]
  );
  assert.deepEqual(approvalGate(current), { allowed: true });
});

test("lint run takes the edit fields as stdin - or inline --json and refuses an --edit file beside --json", async () => {
  const { f, edits, write } = await fixture();
  const file = path.join(f.root, PLAN_NAME);

  const lint = async (args: string[], stdin?: string) => {
    f.deps.readStdin = () => defined(stdin, "stdin");

    const { exit, output } = await callTool(f, ["lint", "run", file, ...args]);

    return { ...output, exit };
  };

  const before = artifactHash("plan", PLAN);
  const viaStdin = write("Stdin change");

  const stdin = await lint(
    ["--edit", "-"],
    `\uFEFF${JSON.stringify({ ...FIELDS, rationale: "via stdin", before })}`
  );

  assert.equal(stdin.exit, 0, stdin.summary);

  const viaInline = write("Inline change");

  const inline = await lint([
    "--json",
    JSON.stringify({ ...FIELDS, rationale: "via inline" }),
  ]);

  assert.equal(inline.exit, 0, inline.summary);
  assert.deepEqual(
    edits().map((row) => [row.data.rationale, row.data.before, row.data.after]),
    [
      ["via stdin", before, viaStdin],
      ["via inline", viaStdin, viaInline],
    ]
  );

  write("Conflicting change");
  const fieldsFile = f.artifact("edit.json", JSON.stringify(FIELDS));

  const conflict = await lint([
    "--edit",
    fieldsFile,
    "--json",
    JSON.stringify(FIELDS),
  ]);

  assert.equal(conflict.exit, 1);
  assert.equal(conflict.reason, "invalid-input");
  assert.equal(edits().length, 2);
});

test("a lint edit retry returns the stored seq only for matching fields and baseline", async () => {
  const { edits, run, write } = await fixture();
  const before = artifactHash("plan", PLAN);
  const after = write("Changed plan");
  const first = await run({ ...FIELDS, before });
  assert.equal(first.exit, 0, first.summary);
  assert.ok(first.value?.edit);

  for (const fields of [FIELDS, { ...FIELDS, before }]) {
    const retry = await run(fields);
    assert.equal(retry.exit, 0, retry.summary);
    assert.ok(retry.value);
    assert.deepEqual(retry.value.edit, {
      ...first.value.edit,
      deduped: true,
    });
    assert.match(
      retry.summary,
      new RegExp(`; edit seq ${first.value.edit.seq} deduped`, "u")
    );
  }

  for (const change of [
    { rationale: "Another rationale" },
    { before: after },
  ]) {
    const { reason } = await run({ ...FIELDS, ...change });

    assert.equal(reason, "no-change");
  }

  assert.equal(edits().length, 1);
});

test("the first lint edit of a rebound plan derives from its approval", async () => {
  const { f, add, edits, run, write, approve, approvalGate } = await fixture();

  const oldAfter = write("Shared edited contents");
  const first = await run({ ...FIELDS, before: artifactHash("plan", PLAN) });
  assert.equal(first.exit, 0, first.summary);

  const name = "rebound.plan.md";
  const source = PLAN.replace("Change a file", "Approved rebound plan");
  const file = f.artifact(name, source);
  const baseline = artifactHash("plan", source);
  await add({
    kind: "bind",
    by: "orchestrator",
    key: "rebind",
    data: { spec: "s.spec.md", plan: name },
  });
  await approve(baseline);

  assert.equal(write("Shared edited contents", name), oldAfter);
  const approvalBased = await run(FIELDS, file);
  assert.equal(approvalBased.exit, 0, approvalBased.summary);
  assert.equal(edits().length, 2);
  assert.equal(defined(edits()[1]).data.before, baseline);
  assert.equal(defined(edits()[1]).data.after, oldAfter);
  assert.equal(defined(edits()[1]).key, "lint-edit:plan:2");
  const after = write("Rebound plan edited", name);

  const explicit = await run({ ...FIELDS, before: oldAfter }, file);
  assert.equal(explicit.exit, 0, explicit.summary);
  assert.ok(explicit.value);
  assert.deepEqual(explicit.value.edit, {
    seq: defined(edits()[2]).seq,
    deduped: false,
    before: oldAfter,
    after,
  });
  assert.equal(defined(edits()[2]).key, "lint-edit:plan:3");

  f.artifact("another.spec.md", SPEC);
  await add({
    kind: "bind",
    by: "orchestrator",
    key: "same-plan",
    data: { spec: "another.spec.md", plan: `./${name}` },
  });
  const current = write("Rebound plan edited again", name);
  const derived = await run(FIELDS, file);
  assert.equal(derived.exit, 0, derived.summary);
  assert.ok(derived.value);
  assert.deepEqual(derived.value.edit, {
    seq: defined(edits()[3]).seq,
    deduped: false,
    before: after,
    after: current,
  });
  assert.equal(defined(edits()[3]).key, "lint-edit:plan:4");
  assert.deepEqual(approvalGate(current), { allowed: true });
});

test("a lint edit retry after an earlier plan binding returns keeps its approval", async () => {
  const { f, add, edits, run, write, approve, approvalGate } = await fixture();

  const before = artifactHash("plan", PLAN);
  const after = write("First plan edited");
  const first = await run({ ...FIELDS, before });
  assert.equal(first.exit, 0, first.summary);
  assert.ok(first.value);

  const otherName = "other.plan.md";
  const otherFile = f.artifact(otherName, PLAN);
  await add({
    kind: "bind",
    by: "orchestrator",
    key: "other",
    data: { spec: "s.spec.md", plan: otherName },
  });
  const otherAfter = write("Other plan edited", otherName);
  const other = await run({ ...FIELDS, before }, otherFile);
  assert.equal(other.exit, 0, other.summary);
  assert.ok(other.value);
  assert.equal(other.value.hash, otherAfter);

  await add({
    kind: "bind",
    by: "orchestrator",
    key: "restore",
    data: { spec: "s.spec.md", plan: `./${PLAN_NAME}` },
  });
  await approve(after);
  const retry = await run({ ...FIELDS, before });
  assert.equal(retry.exit, 0, retry.summary);
  assert.ok(retry.value);
  assert.deepEqual(retry.value.edit, { ...first.value.edit, deduped: true });
  assert.equal(edits().length, 2);
  assert.deepEqual(approvalGate(after), { allowed: true });

  const current = write("First plan edited again");
  const derived = await run(FIELDS);
  assert.equal(derived.exit, 0, derived.summary);
  assert.ok(derived.value);
  assert.deepEqual(derived.value.edit, {
    seq: defined(edits()[2]).seq,
    deduped: false,
    before: after,
    after: current,
  });
  assert.equal(defined(edits()[2]).key, "lint-edit:plan:3");
  assert.deepEqual(approvalGate(current), { allowed: true });
});

test("lint edit refusals leave the ledger without edits", async () => {
  const { f, edits, run } = await fixture();
  const before = artifactHash("plan", PLAN);
  const fields = { ...FIELDS, before };
  const unchanged = await run(fields);

  assert.equal(unchanged.reason, "no-change");
  const bad = f.artifact(PLAN_NAME, PLAN.replace("[SC1]", "[SCx]"));
  const errors = await run(fields, bad);
  assert.equal(errors.exit, 4);
  assert.equal(errors.reason, "lint-errors");
  assert.ok(
    narrow(
      errors.value,
      withFields({ errors: listOf(withFields({ code: text })) })
    ).errors.length
  );
  f.artifact(PLAN_NAME, PLAN);

  const design = f.artifact("d.design.md", DESIGN);

  const unboundDesign = await run(fields, design);

  assert.match(unboundDesign.summary, /bound/u);
  const other = f.artifact("another.plan.md", PLAN);
  const unboundPlan = await run(fields, other);

  assert.match(unboundPlan.summary, /bound/u);

  const extraField = await run({ ...fields, extra: true });

  assert.equal(extraField.reason, "invalid-input");
  const otherAction = await run(fields, undefined, ["ledger", "query"]);

  assert.match(otherAction.summary, /--edit is only for lint run/u);
  assert.deepEqual(edits(), []);
});

test("lint run --edit refuses broken-citation and succeeds when repaired", async () => {
  const { f, edits, run } = await fixture();
  const before = artifactHash("plan", PLAN);

  const broken = f.artifact(
    PLAN_NAME,
    PLAN.replace(
      "- Purpose: implements behavior.",
      "- Purpose: see `src/missing.ts:1`."
    )
  );

  const refused = await run({ ...FIELDS, before }, broken);
  assert.equal(refused.exit, 4);
  assert.equal(refused.reason, "lint-errors");
  assert.ok(
    narrow(
      refused.value,
      withFields({ errors: listOf(withFields({ code: text })) })
    ).errors.some((d) => d.code === "broken-citation")
  );
  assert.deepEqual(edits(), []);

  fs.mkdirSync(`${f.root}/src`, { recursive: true });
  fs.writeFileSync(`${f.root}/src/file.ts`, "export const ok = true;\n");

  const repaired = f.artifact(
    PLAN_NAME,
    PLAN.replace(
      "- Purpose: implements behavior.",
      "- Purpose: see `src/file.ts:1`."
    )
  );

  const accepted = await run({ ...FIELDS, before }, repaired);
  assert.equal(accepted.exit, 0, accepted.summary);
  assert.equal(edits().length, 1);
  assert.equal(accepted.value?.edit?.deduped, false);
});

test("the first lint edit of a spec starts from the confirmed hash", async () => {
  const { f, edits, run } = await fixture();
  const confirmed = artifactHash("spec", SPEC);

  const spec = f.artifact(
    "s.spec.md",
    `${SPEC}- Acceptance: also works
`
  );

  const derived = await run(FIELDS, spec);
  assert.equal(derived.exit, 0, derived.summary);
  assert.equal(defined(edits()[0]).data.artifact, "spec");
  assert.equal(defined(edits()[0]).data.before, confirmed);
});

test("a re-approval after a lint edit becomes the head of the next edit", async () => {
  const { edits, run, write, approve } = await fixture();
  write("First change");
  const first = await run({ ...FIELDS, before: artifactHash("plan", PLAN) });
  assert.equal(first.exit, 0, first.summary);
  const reapproved = write("Re-approved text");
  await approve(reapproved);
  const current = write("Edit after re-approval");
  const derived = await run(FIELDS);
  assert.equal(derived.exit, 0, derived.summary);
  assert.equal(defined(edits()[1]).data.before, reapproved);
  assert.equal(defined(edits()[1]).data.after, current);
});

test("lint edit refuses an explicit before that differs from the chain head", async () => {
  const { edits, run, write, approve, approvalGate } = await fixture();
  const baseline = artifactHash("plan", PLAN);
  const afterFirst = write("First change");
  const first = await run({ ...FIELDS, before: baseline });
  assert.equal(first.exit, 0, first.summary);

  const current = write("Second change");
  const refused = await run({ ...FIELDS, before: baseline });
  assert.equal(refused.exit, 1, refused.summary);
  assert.equal(refused.reason, "invalid-input");
  assert.ok(refused.summary.includes(afterFirst), refused.summary);
  assert.equal(edits().length, 1);

  const derived = await run(FIELDS);
  assert.equal(derived.exit, 0, derived.summary);
  assert.equal(defined(edits()[1]).data.before, afterFirst);

  // an exact retry that repeats its original before still deduplicates once a newer head exists
  await approve(current);
  const retry = await run({ ...FIELDS, before: afterFirst });
  assert.equal(retry.exit, 0, retry.summary);
  assert.equal(retry.value?.edit?.deduped, true);
  assert.equal(edits().length, 2);
  assert.deepEqual(approvalGate(current), { allowed: true });
});

test("the first lint edit starts from the reviewed target of the latest completed round", async () => {
  const { edits, run, write, review } = await fixture();
  review(artifactHash("plan", PLAN), 1);
  const latest = write("Latest reviewed text");
  review(latest, 2);
  review(
    artifactHash("plan", PLAN.replace("Change a file", "Unfinished")),
    3,
    false
  );
  const after = write("Edit after review");
  const derived = await run(FIELDS);
  assert.equal(derived.exit, 0, derived.summary);
  assert.equal(defined(edits()[0]).data.before, latest);
  assert.equal(defined(edits()[0]).data.after, after);
});

test("the chain head wins over the reviewed target once a lint edit exists", async () => {
  const { edits, run, write, review } = await fixture();
  review(artifactHash("plan", PLAN));
  const afterFirst = write("First change");
  const first = await run(FIELDS);
  assert.equal(first.exit, 0, first.summary);
  review(
    artifactHash("plan", PLAN.replace("Change a file", "Another review")),
    2
  );
  const current = write("Second change");
  const second = await run(FIELDS);
  assert.equal(second.exit, 0, second.summary);
  assert.equal(defined(edits()[1]).data.before, afterFirst);
  assert.equal(defined(edits()[1]).data.after, current);
});

test("a lint edit takes an explicit before that equals the chain head after it moved past the reviewed target", async () => {
  const { edits, run, write, review } = await fixture();
  review(artifactHash("plan", PLAN));
  const afterFirst = write("First change");
  const first = await run(FIELDS);
  assert.equal(first.exit, 0, first.summary);
  write("Second change");
  const explicit = await run({ ...FIELDS, before: afterFirst });
  assert.equal(explicit.exit, 0, explicit.summary);
  assert.equal(defined(edits()[1]).data.before, afterFirst);
});

test("the first lint edit takes an explicit before that equals the reviewed target", async () => {
  const { edits, run, write, review } = await fixture();
  const reviewed = artifactHash("plan", PLAN);
  review(reviewed);
  write("First change");
  const explicit = await run({ ...FIELDS, before: reviewed });
  assert.equal(explicit.exit, 0, explicit.summary);
  assert.equal(defined(edits()[0]).data.before, reviewed);
});

test("the first lint edit refuses an explicit before that differs from the reviewed target and names both hashes", async () => {
  const { edits, run, write, review } = await fixture();
  const reviewed = artifactHash("plan", PLAN);
  review(reviewed);
  write("First change");

  const other = artifactHash(
    "plan",
    PLAN.replace("Change a file", "Elsewhere")
  );

  const refused = await run({ ...FIELDS, before: other });
  assert.equal(refused.exit, 1, refused.summary);
  assert.equal(refused.reason, "invalid-input");
  assert.ok(refused.summary.includes(other), refused.summary);
  assert.ok(refused.summary.includes(reviewed), refused.summary);
  assert.deepEqual(edits(), []);
});

test("the first lint edit with no baseline refuses and names the missing review round", async () => {
  const { f, edits, run, write, review } = await fixture();
  review(artifactHash("plan", PLAN), 1, false);
  const seq = foldLedger(f.session).lastSeq + 1;
  writeDb(f.session, (tx) => {
    insertLedgerRows(tx, [
      {
        seq,
        kind: "bind",
        key: "legacy-bind",
        by: "orchestrator",
        at: "now",
        data: { spec: "s.spec.md", plan: PLAN_NAME },
      },
    ]);
  });
  write("First change");
  const refused = await run(FIELDS);
  assert.equal(refused.exit, 1, refused.summary);
  assert.equal(refused.reason, "invalid-input");
  assert.match(refused.summary, /plan-p.plan/u);
  assert.match(refused.summary, /review round/u);
  assert.deepEqual(edits(), []);
});

test("the first lint edit starts from the bind hash while the review round is incomplete", async () => {
  const bound = artifactHash("plan", PLAN);
  const { edits, run, write, review } = await fixture();
  review(bound, 1, false);
  const after = write("First change");
  const derived = await run(FIELDS);
  assert.equal(derived.exit, 0, derived.summary);
  assert.deepEqual(derived.value?.edit, {
    seq: defined(edits()[0]).seq,
    deduped: false,
    before: bound,
    after,
  });
});

test("the first lint edit refuses an explicit before that differs from the bind hash and names both hashes", async () => {
  const bound = artifactHash("plan", PLAN);
  const { edits, run, write } = await fixture();
  write("First change");
  const other = artifactHash("plan", PLAN.replace("Change a file", "Other"));
  const refused = await run({ ...FIELDS, before: other });
  assert.equal(refused.exit, 1, refused.summary);
  assert.equal(refused.reason, "invalid-input");
  assert.ok(refused.summary.includes(other), refused.summary);
  assert.ok(refused.summary.includes(bound), refused.summary);
  assert.deepEqual(edits(), []);
});

test("lint run direct edit flags record the same edit as the JSON payload", async () => {
  const { f, edits, write } = await fixture();
  const bound = artifactHash("plan", PLAN);
  const after = write("First change");

  const direct = async (...flags: string[]) =>
    await callTool(f, ["lint", "run", path.join(f.root, PLAN_NAME), ...flags]);

  const all = [
    "--class",
    FIELDS.class,
    "--rationale",
    FIELDS.rationale,
    "--affects",
    " T1 , T2",
    "--diff-ref",
    FIELDS.diffRef,
  ];

  const partial = await direct(...all.slice(0, 6));
  assert.equal(partial.exit, 1);
  assert.equal(partial.output.reason, "invalid-input");
  assert.match(partial.output.summary, /missing --diff-ref/u);

  const both = await direct(...all, "--json", JSON.stringify(FIELDS));
  assert.equal(both.exit, 1);
  assert.equal(both.output.reason, "invalid-input");
  assert.match(both.output.summary, /only one input form/u);
  assert.deepEqual(edits(), []);

  const complete = await direct(...all);
  assert.equal(complete.exit, 0, complete.output.summary);
  assert.deepEqual(defined(edits()[0]).data, {
    ...FIELDS,
    artifact: "plan",
    before: bound,
    after,
  });
});

test("--edit beside the edit field flags records what the flags alone record", async () => {
  const { f, edits, run, write } = await fixture();
  const file = path.join(f.root, PLAN_NAME);

  // `--session` comes first, so a last `--edit` really ends the arguments.
  const lint = async (args: string[]) =>
    await callTool(f, ["lint", "run", file, "--session", f.session, ...args]);

  const flags = [
    ["--class", FIELDS.class],
    [`--rationale=${FIELDS.rationale}`],
    ["--affects", FIELDS.affects.join(",")],
    ["--diff-ref", FIELDS.diffRef],
  ];

  // The first edit of a session names its baseline, which the flags cannot.
  let before = write("Baseline");
  const baseline = await run({ ...FIELDS, before: artifactHash("plan", PLAN) });
  assert.equal(baseline.exit, 0, baseline.summary);

  // Position `null` is the call without `--edit`.
  for (const [index, position] of [null, 0, 2, 4].entries()) {
    const after = write(`Change ${index}`);

    const args =
      position === null ? flags : flags.toSpliced(position, 0, ["--edit"]);

    const { exit, output } = await lint(args.flat());
    assert.equal(exit, 0, output.summary);
    assert.deepEqual(defined(edits()[index + 1]).data, {
      ...FIELDS,
      artifact: "plan",
      before,
      after,
    });
    before = after;
  }

  write("Refused change");
  f.deps.readStdin = () => JSON.stringify(FIELDS);
  const twoForms = await lint(["--edit", "-", ...flags.flat()]);
  assert.equal(
    twoForms.output.reason,
    "invalid-input",
    twoForms.output.summary
  );
  const alone = await lint(["--edit"]);
  assert.equal(alone.output.reason, "usage", alone.output.summary);
  assert.equal(edits().length, 5);
});
