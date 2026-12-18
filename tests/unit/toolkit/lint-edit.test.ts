import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";

import {
  insertLedgerRows,
  writeDb,
} from "../../../skills/dispatch/scripts/lib/session-db.ts";
import { artifactHash } from "../../../skills/dispatch/scripts/toolkit/artifacts.ts";
import { main } from "../../../skills/dispatch/scripts/toolkit/cli.ts";
import {
  appendRecords,
  foldLedger,
  gate,
} from "../../../skills/dispatch/scripts/toolkit/ledger.ts";
import {
  defined,
  flag,
  listOf,
  narrow,
  numeric,
  optional,
  readJson,
  text,
  withFields,
} from "../../helpers/guards.ts";
import type { JsonObject } from "../../helpers/guards.ts";
import { sessionFixture } from "./helpers/session.ts";

const PLAN = [
  "# Change a file",
  "",
  "## Task Map",
  "| ID | Title | Outcome | Prerequisites | Criteria |",
  "| --- | --- | --- | --- | --- |",
  "| T1 | Change a file | The file has the requested behavior. | none | SC1 |",
  "",
  "## Proposed Changes",
  "### T1 — Change a file",
  "#### [NEW] src/file.ts",
  "- Purpose: implements behavior.",
  "",
  "## Success Criteria",
  "",
  "- [SC1] File works",
  "",
  "<details>",
  "<summary>Verification fields (1)</summary>",
  "",
  "- [SC1]",
  "  - Satisfies: REQ-1",
  "  - Changes: src/file.ts",
  "  - Check: `node --test tests/file.test.ts`",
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
  "- `npm run lint`",
  "",
  "</details>",
  "",
].join("\n");

const SPEC =
  "# Spec\n\n> **Status:** draft\n\n## Requirements\n### REQ-1 — Works\n- Acceptance: works\n";

// A structurally valid design that no `bind` record names.
const DESIGN = [
  "# Change a file design",
  "",
  `> **Parent:** \`s.spec.md\` · sha256:${"a".repeat(64)}`,
  "> **Decide:** none",
  "> **Risk:** med — gates",
  "> **Increments:** 1",
  "",
  "## At a Glance",
  "- The file changes.",
  "",
  "## Approach",
  "- REQ-1 → The file works in `I01`.",
  "",
  "## Architecture & Boundaries",
  "- How.",
  "",
  "## Alternatives & Decisions",
  "- Chosen.",
  "",
  "## Risks, Security & Operations",
  "- Risks.",
  "",
  "## Increment Dependency Graph",
  "| ID | Summary | Prerequisites | Paths |",
  "| --- | --- | --- | --- |",
  "| I01 | Step | none | `src/file.ts` |",
  "",
  "## Increment Details",
  "### I01",
  "- I01 behaviour is enforced.",
  "<details>",
  "<summary>Increment contract</summary>",
  "",
  "- Scope: none",
  "- Non-scope: other modules",
  "- Affected contracts: `file output`",
  "- Validation: node --test",
  "- Rollback boundary: Revert the `landed commit`",
  "- Parallel with: none",
  "- Conflicts with: none",
  "</details>",
  "",
  "## Final Integration",
  "- Run everything.",
  "",
].join("\n");

const FIELDS = {
  class: "non-intent",
  affects: ["T1", "T2"],
  rationale: "Clarify the outcome",
  diffRef: "plan-edit.diff",
};

const PLAN_NAME = "p.plan.md";

const fixture = async (t: { after: (fn: () => void) => void }) => {
  const f = sessionFixture({ memory: true });
  t.after(f.cleanup);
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
    f.lines.length = 0;
    const fieldsFile = f.artifact("edit.json", JSON.stringify(fields));

    const exit = await main(
      [...action, "--edit", fieldsFile, "--session", f.session],
      f.deps
    );

    const output = f.output();

    const value =
      (output.path ?? "") === ""
        ? undefined
        : readJson(
            defined(output.path),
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

  // The round directory that a plan review of the bound plan writes; only a round with findings.json is complete.
  const review = (target: string, round = 1, complete = true) => {
    const directory = path.join(
      f.session,
      ".state",
      "reviews",
      "plan-p.plan",
      `round-${round}`
    );

    fs.mkdirSync(directory, { recursive: true });
    fs.writeFileSync(
      path.join(directory, "round.json"),
      JSON.stringify({
        round,
        generation: 1,
        cap: 1,
        roster: [],
        target,
        spec: { path: "s.spec.md", hash: spec },
      })
    );

    if (complete) {
      fs.writeFileSync(
        path.join(directory, "findings.json"),
        JSON.stringify({ findings: [] })
      );
    }
  };

  return { f, add, edits, run, write, approve, approvalGate, review };
};

test("lint edits record the explicit baseline and derive the next edit", async (t) => {
  // one lint call records the explicit baseline and the next edit derives it
  {
    const { edits, run, write } = await fixture(t);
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
  }

  // approval accepts an explicit new baseline and the following derived edit
  {
    const { edits, run, write, approve, approvalGate } = await fixture(t);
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
        .map((row) => [row.data["before"], row.data["after"]]),
      [
        [approved, after],
        [after, current],
      ]
    );
    assert.deepEqual(approvalGate(current), { allowed: true });
  }
});

test("lint run takes the edit fields as stdin - or inline --json and refuses an --edit file beside --json", async (t) => {
  const { f, edits, write } = await fixture(t);
  const file = path.join(f.root, PLAN_NAME);

  const lint = async (args: string[], stdin?: string) => {
    f.lines.length = 0;
    f.deps.readStdin = () => defined(stdin, "stdin");

    const exit = await main(
      ["lint", "run", file, ...args, "--session", f.session],
      f.deps
    );

    return { ...f.output(), exit };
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
    edits().map((row) => [
      row.data["rationale"],
      row.data["before"],
      row.data["after"],
    ]),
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

test("retry and rebound edits preserve seq, baseline and approval", async (t) => {
  // retry returns the stored seq only for matching fields and baseline
  {
    const { edits, run, write } = await fixture(t);
    const before = artifactHash("plan", PLAN);
    const after = write("Changed plan");
    const first = await run({ ...FIELDS, before });
    assert.equal(first.exit, 0, first.summary);
    assert.ok(first.value?.edit);

    let runResult: Awaited<ReturnType<typeof run>> | undefined;

    for (const fields of [FIELDS, { ...FIELDS, before }]) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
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

      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
      runResult = await run({
        ...FIELDS,
        rationale: "Another rationale",
      });
    }

    if (runResult === undefined) {
      throw new Error("Expected runResult");
    }

    assert.equal(runResult.reason, "no-change");
    const runResult2 = await run({ ...FIELDS, before: after });

    assert.equal(runResult2.reason, "no-change");
    assert.equal(edits().length, 1);
  }

  // the first edit of a rebound plan derives from its approval
  {
    const { f, add, edits, run, write, approve, approvalGate } =
      await fixture(t);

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
    assert.equal(defined(edits()[1]).data["before"], baseline);
    assert.equal(defined(edits()[1]).data["after"], oldAfter);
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
  }

  // retry after restoring an earlier plan binding preserves its approval
  {
    const { f, add, edits, run, write, approve, approvalGate } =
      await fixture(t);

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
  }
});

test("lint edit refusals leave the ledger without edits", async (t) => {
  const { f, edits, run } = await fixture(t);
  const before = artifactHash("plan", PLAN);
  const fields = { ...FIELDS, before };
  const runResult3 = await run(fields);

  assert.equal(runResult3.reason, "no-change");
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

  const runResult4 = await run(fields, design);

  assert.match(runResult4.summary, /bound/u);
  const other = f.artifact("another.plan.md", PLAN);
  const runResult5 = await run(fields, other);

  assert.match(runResult5.summary, /bound/u);

  const context = f.artifact(
    "p.context.md",
    [
      "# Context map: file",
      "",
      "> **Commit:** abcdef0",
      ">",
      "> **Tool:** text",
      "",
      "## Map",
      "- File — `p.plan.md:1`",
      "",
      "## Flows",
      "- file: `p.plan.md:1`",
      "",
      "## Invariants",
      '- File exists — `p.plan.md:1` — "Change a file"',
      "",
      "## Coverage",
      "- entry-points: `p.plan.md:1`",
      "",
      "## Precedent",
      "- File: `p.plan.md`",
      "",
      "## Surprises",
      "- none — `p.plan.md:1`",
      "",
      "## Not covered",
      "- Dynamic dispatch",
      "",
    ].join("\n")
  );

  const contextRefusal = await run(fields, context);
  assert.equal(contextRefusal.reason, "invalid-input");
  assert.match(contextRefusal.summary, /--edit cannot record a context map/u);
  const runResult6 = await run({ ...fields, extra: true });

  assert.equal(runResult6.reason, "invalid-input");
  const runResult7 = await run(fields, undefined, ["ledger", "query"]);

  assert.match(runResult7.summary, /--edit is only for lint run/u);
  assert.deepEqual(edits(), []);
});

test("lint run --edit refuses broken-citation and succeeds when repaired", async (t) => {
  const { f, edits, run } = await fixture(t);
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

test("lint edits derive before from the latest of edit, approval and confirmation", async (t) => {
  // the first spec edit starts from the confirmed hash
  {
    const { f, edits, run } = await fixture(t);
    const confirmed = artifactHash("spec", SPEC);

    const spec = f.artifact(
      "s.spec.md",
      `${SPEC}- Acceptance: also works
`
    );

    const derived = await run(FIELDS, spec);
    assert.equal(derived.exit, 0, derived.summary);
    assert.equal(defined(edits()[0]).data["artifact"], "spec");
    assert.equal(defined(edits()[0]).data["before"], confirmed);
  }

  // a re-approval after an edit becomes the head of the next edit
  {
    const { edits, run, write, approve } = await fixture(t);
    write("First change");
    const first = await run({ ...FIELDS, before: artifactHash("plan", PLAN) });
    assert.equal(first.exit, 0, first.summary);
    const reapproved = write("Re-approved text");
    await approve(reapproved);
    const current = write("Edit after re-approval");
    const derived = await run(FIELDS);
    assert.equal(derived.exit, 0, derived.summary);
    assert.equal(defined(edits()[1]).data["before"], reapproved);
    assert.equal(defined(edits()[1]).data["after"], current);
  }
});

test("lint edit refuses an explicit before that differs from the chain head", async (t) => {
  const { edits, run, write, approve, approvalGate } = await fixture(t);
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
  assert.equal(defined(edits()[1]).data["before"], afterFirst);

  // an exact retry that repeats its original before still deduplicates once a newer head exists
  await approve(current);
  const retry = await run({ ...FIELDS, before: afterFirst });
  assert.equal(retry.exit, 0, retry.summary);
  assert.equal(retry.value?.edit?.deduped, true);
  assert.equal(edits().length, 2);
  assert.deepEqual(approvalGate(current), { allowed: true });
});

test("lint edit derives before from the latest completed review round", async (t) => {
  // the first edit starts from the reviewed target of the latest completed round
  {
    const { edits, run, write, review } = await fixture(t);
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
    assert.equal(defined(edits()[0]).data["before"], latest);
    assert.equal(defined(edits()[0]).data["after"], after);
  }

  // the chain head wins over the reviewed target once an edit exists
  {
    const { edits, run, write, review } = await fixture(t);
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
    assert.equal(defined(edits()[1]).data["before"], afterFirst);
    assert.equal(defined(edits()[1]).data["after"], current);
  }

  // an explicit before that equals the chain head passes after the head moved past the snapshot
  {
    const { edits, run, write, review } = await fixture(t);
    review(artifactHash("plan", PLAN));
    const afterFirst = write("First change");
    const first = await run(FIELDS);
    assert.equal(first.exit, 0, first.summary);
    write("Second change");
    const explicit = await run({ ...FIELDS, before: afterFirst });
    assert.equal(explicit.exit, 0, explicit.summary);
    assert.equal(defined(edits()[1]).data["before"], afterFirst);
  }

  // an explicit before that equals the reviewed target passes when no edit exists
  {
    const { edits, run, write, review } = await fixture(t);
    const reviewed = artifactHash("plan", PLAN);
    review(reviewed);
    write("First change");
    const explicit = await run({ ...FIELDS, before: reviewed });
    assert.equal(explicit.exit, 0, explicit.summary);
    assert.equal(defined(edits()[0]).data["before"], reviewed);
  }
});

test("lint edit refuses an explicit before that differs from the reviewed target and a first edit with no baseline", async (t) => {
  // with no head, an explicit before that differs from the snapshot names both hashes
  {
    const { edits, run, write, review } = await fixture(t);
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
  }

  // a bind that stored no hash, no head, no completed round and no explicit before names the missing review round
  {
    const { f, edits, run, write, review } = await fixture(t);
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
  }
});

test("lint edit derives the first before from the bind hashes", async (t) => {
  const bound = artifactHash("plan", PLAN);

  // an incomplete review round leaves the bind hash as the first source
  {
    const { edits, run, write, review } = await fixture(t);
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
  }

  // an explicit before that differs from the bind hash refuses and names both hashes
  {
    const { edits, run, write } = await fixture(t);
    write("First change");
    const other = artifactHash("plan", PLAN.replace("Change a file", "Other"));
    const refused = await run({ ...FIELDS, before: other });
    assert.equal(refused.exit, 1, refused.summary);
    assert.equal(refused.reason, "invalid-input");
    assert.ok(refused.summary.includes(other), refused.summary);
    assert.ok(refused.summary.includes(bound), refused.summary);
    assert.deepEqual(edits(), []);
  }

  // an explicit before that equals the bind hash appends
  {
    const { edits, run, write } = await fixture(t);
    write("First change");
    const explicit = await run({ ...FIELDS, before: bound });
    assert.equal(explicit.exit, 0, explicit.summary);
    assert.equal(defined(edits()[0]).data["before"], bound);
  }
});

test("lint run direct edit flags record the same edit as the JSON payload", async (t) => {
  const { f, edits, write } = await fixture(t);
  const bound = artifactHash("plan", PLAN);
  const after = write("First change");

  const direct = async (...flags: string[]) =>
    await main(
      [
        "lint",
        "run",
        path.join(f.root, PLAN_NAME),
        ...flags,
        "--session",
        f.session,
      ],
      f.deps
    );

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

  f.lines.length = 0;
  assert.equal(await direct(...all.slice(0, 6)), 1);
  assert.equal(f.output().reason, "invalid-input");
  assert.match(f.output().summary, /missing --diff-ref/u);

  f.lines.length = 0;
  assert.equal(await direct(...all, "--json", JSON.stringify(FIELDS)), 1);
  assert.equal(f.output().reason, "invalid-input");
  assert.match(f.output().summary, /only one input form/u);
  assert.deepEqual(edits(), []);

  f.lines.length = 0;
  assert.equal(await direct(...all), 0, f.output().summary);
  assert.deepEqual(defined(edits()[0]).data, {
    ...FIELDS,
    artifact: "plan",
    before: bound,
    after,
  });
});
