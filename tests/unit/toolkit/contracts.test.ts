import assert from "node:assert/strict";
import path from "node:path";
import { describe, test } from "node:test";

import {
  actionContract,
  CALL_TABLE_MAX_BYTES,
  OPTIONS,
  renderCallTable,
  readArguments,
  SESSION_ACTIONS,
  TOOL_ACTIONS,
} from "../../../skills/dispatch/scripts/toolkit/contracts.ts";
import { recordSchemas } from "../../../skills/dispatch/scripts/toolkit/records.ts";
import { entryLine } from "../../helpers/entry-call.ts";
import { defined } from "../../helpers/guards.ts";
import { expectCall } from "../../helpers/session-call.ts";
import { sessionFixture } from "../../helpers/session-world.ts";

const AGENT_APPENDED = [
  "integrate (verification)",
  "integrate (verification-recheck)",
  "integrate (final-integration)",
  "increment (launched)",
  "increment (completed)",
  "increment (blocked)",
];

describe("contracts and help call table", () => {
  test("the call table lists only the phases an agent appends with ledger append", () => {
    const phased = renderCallTable()
      .split(/\r?\n/u)
      .filter((line) => /^\| record \| \w+ \(/u.test(line))
      .map((line) => line.split("|")[2]?.trim());

    assert.deepEqual(phased, AGENT_APPENDED);
  });

  test("help call table prints a row for each action, record kind and session command within the byte limit, without the skill files", async () => {
    const rendered = renderCallTable();
    const bytes = Buffer.byteLength(rendered, "utf-8");
    assert.ok(
      bytes <= CALL_TABLE_MAX_BYTES,
      `renderCallTable() is ${bytes} bytes (limit ${CALL_TABLE_MAX_BYTES})`
    );

    const rows = rendered
      .split("\n")
      .filter((line) => /^\| (?:action|record|session) \|/u.test(line))
      .map((line) => defined(line.split("|")[2]).trim());

    assert.deepEqual(
      rows.toSorted((a, b) => a.localeCompare(b)),
      [
        ...TOOL_ACTIONS,
        ...recordSchemas().flatMap((schema) =>
          schema.phased ? [] : [schema.kind]
        ),
        ...AGENT_APPENDED,
        ...SESSION_ACTIONS.map((action) => `session ${action}`),
      ].toSorted((a, b) => a.localeCompare(b))
    );

    const f = sessionFixture();

    const deps = { ...f.deps, skillRoot: path.join(f.root, "missing") };

    assert.equal(await entryLine(deps, 0, ["help", "call", "table"]), rendered);
  });
});

const positionalFaults = (action: string) =>
  readArguments(defined(actionContract(action)), ["T1", "--session", "s"])
    .faults;

test("an action whose grammar names no positional refuses one, and another takes its own", () => {
  assert.deepEqual(positionalFaults("worktree deliver"), [
    "Unexpected argument T1",
  ]);
  assert.deepEqual(positionalFaults("worktree abort"), [
    "--reason is required",
  ]);
});

const continueFaults = (...args: string[]) =>
  readArguments(defined(actionContract("worktree continue")), [
    ...args,
    "--session",
    "s",
  ]).faults;

test("a required positional is named from the usage line, and each one above the first is unexpected", () => {
  assert.deepEqual(continueFaults(), ["<task> is required"]);
  assert.deepEqual(continueFaults("T1", "T2", "T3"), [
    "Unexpected argument T2",
    "Unexpected argument T3",
  ]);
});

test("an option has one grammar in all usage lines", () => {
  const grammars = new Set(
    OPTIONS.map(({ flag, type, multiple }) => `${flag} ${type} ${multiple}`)
  );

  assert.equal(grammars.size, new Set(OPTIONS.map(({ flag }) => flag)).size);
});

test("each --native-failed of one call is read, so a malformed one before a valid one refuses", async () => {
  const f = sessionFixture({ memory: true });

  const { output } = await expectCall(f, 1, [
    "delegate",
    "run",
    "--text",
    "question",
    "--host",
    "claude",
    "--native-failed",
    "malformed",
    "--native-failed",
    "claude[0]#1=lost",
  ]);

  assert.match(output.summary, /--native-failed must be/u);
});
