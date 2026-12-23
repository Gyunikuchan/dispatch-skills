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
import { appendRecords } from "../../../skills/dispatch/scripts/toolkit/ledger-append.ts";
import { foldLedger } from "../../../skills/dispatch/scripts/toolkit/ledger.ts";
import { appendOne } from "../../helpers/append-one.ts";
import {
  defined,
  flag,
  listOf,
  numeric,
  optional,
  readJson,
  text,
  withFields,
} from "../../helpers/guards.ts";
import { sessionFixture } from "./helpers/session.ts";

const SPEC = [
  "# Spec",
  "",
  "> **Status:** draft",
  "",
  "## Requirements",
  "### REQ-1 — Works",
  "- Acceptance: works",
  "",
].join("\n");

const QUOTE = "I confirm the spec";
const STAMP = `> **Status:** approved by user — "${QUOTE}" (1970-01-01)`;
const SPEC_HASH = artifactHash("spec", SPEC);

const fixture = async (
  t: { after: (fn: () => void) => void },
  source = SPEC
) => {
  const f = sessionFixture({ memory: true });
  t.after(f.cleanup);
  const file = f.artifact("s.spec.md", source);
  f.artifact("other.spec.md", source);
  f.artifact("p.plan.md", "# Plan\n");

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

  const confirms = () =>
    foldLedger(f.session).records.filter((row) => row.kind === "confirm");

  const run = async (args: string[], target = file) => {
    f.lines.length = 0;

    const exit = await main(
      ["lint", "run", target, ...args, "--session", f.session],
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
              stamped: optional(flag),
              confirm: optional(withFields({ seq: numeric, deduped: flag })),
            })
          );

    return { ...output, exit, value };
  };

  const confirm = async (quote = QUOTE) => await run(["--confirm", quote]);

  return { f, file, confirms, run, confirm };
};

test("lint run --confirm appends confirm first, stamps Status, and keeps the spec hash", async (t) => {
  const { f, file, confirms, confirm } = await fixture(t);
  const first = await confirm();
  assert.equal(first.exit, 0, first.summary);
  const [row] = confirms();
  assert.equal(confirms().length, 1);
  assert.equal(defined(row).by, "user");
  assert.equal(defined(row).quote, QUOTE);
  assert.equal(defined(row).key, `confirm:${SPEC_HASH}`);
  assert.deepEqual(defined(row).data, { spec: SPEC_HASH });
  assert.equal(first.value?.hash, SPEC_HASH);
  assert.equal(first.value?.stamped, true);
  assert.deepEqual(first.value?.confirm, {
    seq: defined(row).seq,
    deduped: false,
  });
  assert.match(first.summary, /; confirm seq \d+ appended; stamped/u);

  const stamped = fs.readFileSync(file, "utf-8");
  assert.equal(stamped, SPEC.replace("> **Status:** draft", STAMP));
  assert.equal(artifactHash("spec", stamped), SPEC_HASH);

  // A rerun with the same quote dedupes and leaves the file alone.
  const again = await confirm();
  assert.equal(again.exit, 0, again.summary);
  assert.deepEqual(again.value?.confirm, {
    seq: defined(row).seq,
    deduped: true,
  });
  assert.equal(again.value?.stamped, false);
  assert.match(again.summary, /; confirm seq \d+ deduped(?!; stamped)/u);
  assert.equal(fs.readFileSync(file, "utf-8"), stamped);
  assert.equal(confirms().length, 1);

  // The stamped spec reports no pending stamp.
  f.lines.length = 0;
  assert.equal(
    await main(["status", "show", "--session", f.session], f.deps),
    0
  );
  assert.equal(
    readJson(
      defined(f.output().path),
      withFields({ warnings: optional(listOf(text)) })
    ).warnings,
    undefined
  );
});

test("a rerun after a crash between the append and the stamp dedupes the record and stamps", async (t) => {
  const { f, file, confirms, confirm } = await fixture(t);

  await appendRecords(
    f.session,
    {
      kind: "confirm",
      by: "user",
      key: `confirm:${SPEC_HASH}`,
      quote: QUOTE,
      data: { spec: SPEC_HASH },
    },
    f.deps
  );
  assert.equal(fs.readFileSync(file, "utf-8"), SPEC);

  const rerun = await confirm();
  assert.equal(rerun.exit, 0, rerun.summary);
  assert.equal(rerun.value?.confirm?.deduped, true);
  assert.equal(rerun.value?.stamped, true);
  assert.equal(confirms().length, 1);
  assert.equal(
    fs.readFileSync(file, "utf-8"),
    SPEC.replace("> **Status:** draft", STAMP)
  );
});

test("a spec change refuses confirm until an edit records it, then restamps with the new date", async (t) => {
  const { f, file, confirms, run, confirm } = await fixture(t);
  const first = await confirm();
  assert.equal(first.exit, 0, first.summary);

  const changed = `${fs.readFileSync(file, "utf-8")}- Another: bullet.\n`;
  fs.writeFileSync(file, changed);
  f.deps.clock = () => Date.UTC(2026, 11, 15);

  const unrecorded = await confirm();
  assert.equal(unrecorded.exit, 1, unrecorded.summary);
  assert.equal(unrecorded.reason, "invalid-input");
  assert.match(
    unrecorded.summary,
    /needs recorded text; run lint run --edit, or rebind with a fresh key/u
  );
  assert.equal(confirms().length, 1);
  assert.equal(fs.readFileSync(file, "utf-8"), changed);

  f.artifact("x.diff", "+ - Another: bullet.\n");

  const edit = await run([
    "--class",
    "non-intent",
    "--rationale",
    "adds a bullet",
    "--affects",
    "REQ-1",
    "--diff-ref",
    "x.diff",
  ]);

  assert.equal(edit.exit, 0, edit.summary);

  const again = await confirm();
  assert.equal(again.exit, 0, again.summary);
  assert.equal(again.value?.stamped, true);
  assert.equal(confirms().length, 2);
  assert.match(
    fs.readFileSync(file, "utf-8"),
    /> \*\*Status:\*\* approved by user — "I confirm the spec" \(2026-12-15\)/u
  );
});

test("another quote for a confirmed spec refuses key-conflict and leaves the file", async (t) => {
  const { file, confirms, confirm } = await fixture(t);
  const first = await confirm();
  assert.equal(first.exit, 0, first.summary);
  const stamped = fs.readFileSync(file, "utf-8");

  const other = await confirm("A different quote");
  assert.equal(other.exit, 2);
  assert.equal(other.reason, "key-conflict");
  assert.equal(confirms().length, 1);
  assert.equal(fs.readFileSync(file, "utf-8"), stamped);
});

test("lint run --confirm refuses with no record and no write", async (t) => {
  const { f, file, confirms, run } = await fixture(t);
  const otherFile = path.join(f.root, "other.spec.md");
  const planFile = path.join(f.root, "p.plan.md");

  const refuse = async (
    args: string[],
    target: string,
    pattern: RegExp,
    reason = "invalid-input"
  ) => {
    const before = fs.readFileSync(target, "utf-8");
    const result = await run(args, target);
    assert.notEqual(result.exit, 0, result.summary);
    assert.equal(result.reason, reason, result.summary);
    assert.match(result.summary, pattern);
    assert.equal(confirms().length, 0);
    assert.equal(fs.readFileSync(target, "utf-8"), before);
  };

  await refuse(["--confirm", "   "], file, /nonblank line/u);
  await refuse(["--confirm", "one\ntwo"], file, /nonblank line/u);
  await refuse(["--confirm", "one\rtwo"], file, /nonblank line/u);
  await refuse(
    ["--confirm", `one${String.fromCodePoint(0x20_28)}two`],
    file,
    /change the spec hash/u
  );
  await refuse(
    ["--confirm", QUOTE],
    otherFile,
    /applies only to the bound spec/u
  );
  await refuse(
    ["--confirm", QUOTE],
    planFile,
    /applies only to the bound spec/u
  );

  for (const barred of [
    ["--edit", file],
    ["--json", "{}"],
    ["--class", "non-intent"],
    ["--rationale", "why"],
    ["--affects", "T1"],
    ["--diff-ref", "x.diff"],
    ["--fix"],
    ["--fix-review-lite"],
    ["--cycle", "1"],
  ]) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- each refusal reads the shared single-line output
    await refuse(
      ["--confirm", QUOTE, ...barred],
      file,
      /cannot combine with --confirm/u
    );
  }
});

test("lint run --confirm refuses lint errors, including a spec with no header Status line", async (t) => {
  const broken = await fixture(t, "# Spec\n\n> **Status:** draft\n");
  const result = await broken.confirm();
  assert.equal(result.exit, 4);
  assert.equal(result.reason, "lint-errors");
  assert.equal(broken.confirms().length, 0);
  assert.equal(
    fs.readFileSync(broken.file, "utf-8"),
    "# Spec\n\n> **Status:** draft\n"
  );

  const bare = SPEC.replace("> **Status:** draft\n\n", "");
  const noStatus = await fixture(t, bare);
  const refused = await noStatus.confirm();
  assert.equal(refused.exit, 4);
  assert.equal(refused.reason, "lint-errors");

  assert.deepEqual(
    readJson(
      defined(refused.path),
      withFields({ errors: listOf(withFields({ code: text })) })
    ).errors.map((item) => item.code),
    ["missing-status"]
  );
  assert.equal(noStatus.confirms().length, 0);
  assert.equal(fs.readFileSync(noStatus.file, "utf-8"), bare);
});

test("before any bind --confirm takes a spec and refuses another kind; a bind with no spec hash refuses it", async (t) => {
  const f = sessionFixture({ memory: true });
  t.after(f.cleanup);
  const file = f.artifact("s.spec.md", SPEC);
  const plan = f.artifact("p.plan.md", "# Plan\n");

  const confirm = async (target: string) => {
    f.lines.length = 0;

    const exit = await main(
      ["lint", "run", target, "--confirm", QUOTE, "--session", f.session],
      f.deps
    );

    return { ...f.output(), exit };
  };

  const confirms = () =>
    foldLedger(f.session).records.filter((row) => row.kind === "confirm");

  const wrongKind = await confirm(plan);
  assert.equal(wrongKind.reason, "invalid-input", wrongKind.summary);
  assert.match(wrongKind.summary, /or a spec before any bind/u);
  assert.equal(confirms().length, 0);

  const unbound = await confirm(file);
  assert.equal(unbound.exit, 0, unbound.summary);
  assert.deepEqual(defined(confirms()[0]).data, { spec: SPEC_HASH });
  assert.equal(
    fs.readFileSync(file, "utf-8"),
    SPEC.replace("> **Status:** draft", STAMP)
  );

  // A bind stored without a spec hash records no text, so the user gate refuses.
  const seq = foldLedger(f.session).lastSeq + 1;

  writeDb(f.session, (tx) => {
    insertLedgerRows(tx, [
      {
        kind: "bind",
        by: "orchestrator",
        key: "bind",
        data: { spec: "s.spec.md", plan: "p.plan.md" },
        seq,
        at: "now",
      },
    ]);
  });

  const unrecorded = await confirm(file);
  assert.equal(unrecorded.reason, "invalid-input", unrecorded.summary);
  assert.match(unrecorded.summary, /needs recorded text/u);
  assert.equal(confirms().length, 1);

  // A same-key bind replay dedupes and still refuses; a fresh key stores the spec hash.
  const bind = {
    kind: "bind",
    by: "orchestrator",
    key: "bind",
    data: { spec: "s.spec.md", plan: "p.plan.md" },
  };

  const replay = await appendOne(f.session, bind, f.deps);
  assert.equal(replay.deduped, true);
  const replayed = await confirm(file);
  assert.equal(replayed.reason, "invalid-input", replayed.summary);

  await appendRecords(f.session, { ...bind, key: "rebind" }, f.deps);
  const rebound = await confirm(file);
  assert.equal(rebound.exit, 0, rebound.summary);
  assert.equal(confirms().length, 1);
  assert.equal(
    fs.readFileSync(file, "utf-8"),
    SPEC.replace("> **Status:** draft", STAMP)
  );
});
