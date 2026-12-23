import assert from "node:assert/strict";
import path from "node:path";
import { describe, test } from "node:test";

import { main } from "../../../skills/dispatch/scripts/dispatch.ts";
import {
  ACTION_CONTRACTS,
  actionContract,
  CALL_TABLE_MAX_BYTES,
  FLAG_GRAMMAR,
  HOST_SCOPE,
  parseSessionCommand,
  renderCallTable,
  SESSION_ACTIONS,
  SESSION_CONTRACTS,
  TOOL_ACTIONS,
} from "../../../skills/dispatch/scripts/toolkit/contracts.ts";
import {
  STRUCTURED_SUMMARY_MAX_BYTES,
  SUMMARY_MAX_BYTES,
} from "../../../skills/dispatch/scripts/toolkit/output.ts";
import {
  KINDS,
  recordSchemas,
  validateRecord,
} from "../../../skills/dispatch/scripts/toolkit/records.ts";
import type { JsonValue } from "../../helpers/guards.ts";
import { sessionFixture } from "./helpers/session.ts";

const HASH = `sha256:${"a".repeat(64)}`;
const COMMIT = "b".repeat(40);

// oxlint-disable-next-line eslint/complexity -- sample matrix covers every ledger kind and phase; splitting would scatter the fixture
const sampleField = (
  kind: string,
  phase: string | undefined,
  field: string
) => {
  if (kind === "integrate" && field === "spec") {
    return "docs/verified.spec.md";
  }

  if (field === "spec" || field === "plan" || field === "design") {
    return kind === "bind" ? `${field}.md` : HASH;
  }

  if (field === "before" || field === "after") {
    return kind === "evidence" ? COMMIT : HASH;
  }

  if (field === "tier") {
    return "coding";
  }

  if (field === "taskSection") {
    return HASH;
  }

  if (
    field === "tree" ||
    field === "commit" ||
    field === "from" ||
    field === "fromTree" ||
    field === "to" ||
    field === "source" ||
    field === "head" ||
    field === "merge" ||
    field === "candidate"
  ) {
    return COMMIT;
  }

  if (field === "base") {
    return phase === "launched"
      ? { commit: COMMIT, taskSection: HASH, seq: 0 }
      : COMMIT;
  }

  if (field === "dest") {
    return { branch: "main", path: "repo" };
  }

  if (field === "reports") {
    return ["reports/verify.txt"];
  }

  if (field === "artifacts") {
    return kind === "evidence"
      ? { spec: HASH, plan: HASH }
      : ["reports/out.md"];
  }

  if (field === "reviewFix") {
    return {
      review: "code-1",
      round: 1,
      generation: 1,
      findings: ["R1-F001"],
      from: COMMIT,
    };
  }

  if (field === "bullets") {
    return [{ text: "Check boundary", evidence: "src/index.ts" }];
  }

  if (kind === "bind" && field === "hashes") {
    return { spec: HASH };
  }

  if (kind === "ruling" && field === "fix") {
    return "proposed";
  }

  if (
    field === "affects" ||
    field === "paths" ||
    field === "differing" ||
    field === "resolved"
  ) {
    return ["T1"];
  }

  if (field === "open") {
    return [];
  }

  if (field === "clean" || field === "dirty" || field === "noop") {
    return field === "clean";
  }

  if (
    field === "seq" ||
    field === "deleted" ||
    field === "merged" ||
    field === "exit"
  ) {
    return 0;
  }

  if (field === "launch" || field === "cycle") {
    return 1;
  }

  if (field === "increment") {
    return "I01";
  }

  if (field === "sessionDir" || field === "walkthrough") {
    return `.scratch/dispatch-skills/20261207T1822Z-design-i01/${field}.md`;
  }

  if (field === "allIncrements") {
    return true;
  }

  if (field === "level") {
    return "medium";
  }

  if (field === "state") {
    return "open";
  }

  if (field === "artifact") {
    return "plan";
  }

  if (field === "class") {
    return "non-intent";
  }

  if (field === "outcome") {
    return phase === "final-integration" ? "passed" : "no-op";
  }

  if (field === "checks") {
    return ["npm test"];
  }

  if (field === "ruling") {
    return "accepted";
  }

  if (field === "impact") {
    return "degrades";
  }

  if (field === "trigger") {
    return "realistic";
  }

  if (field === "subject") {
    return "note:check";
  }

  if (field === "report") {
    return "reports/verify.md";
  }

  if (field === "target") {
    return "integration";
  }

  if (field === "claims") {
    return ["verification/claims.json"];
  }

  if (field === "corrections") {
    return "verification/corrections.json";
  }

  if (field === "covers") {
    return [COMMIT];
  }

  if (field === "briefs") {
    return [".state/briefs/verifier-1.md"];
  }

  return `${field}-value`;
};

const AGENT_APPENDED = [
  "integrate (verification)",
  "integrate (verification-recheck)",
  "integrate (final-integration)",
  "increment (launched)",
  "increment (completed)",
  "increment (blocked)",
];

const flagsWhere = (match: (type: string, multiple: boolean) => boolean) =>
  [...FLAG_GRAMMAR]
    .flatMap(([flag, { type, multiple }]) =>
      match(type, multiple) ? [flag] : []
    )
    .toSorted();

const actionsWith = (has: (action: string) => boolean) =>
  TOOL_ACTIONS.filter(has).toSorted();

describe("contracts and help call table", () => {
  test("the ruling record schema and call table list fix as an optional field", () => {
    const ruling = recordSchemas().find((schema) => schema.kind === "ruling");
    assert.ok(ruling && !ruling.phased);
    assert.ok(ruling.optional.includes("fix"));
    assert.ok(!ruling.required.includes("fix"));
    assert.match(
      renderCallTable()
        .split("\n")
        .find((line) => line.startsWith("| record | ruling |")) ?? "",
      /fix\?/u
    );
  });

  test("the focus call table row names the text and evidence fields of a bullet", () => {
    const focus = recordSchemas().find((schema) => schema.kind === "focus");
    assert.ok(focus && !focus.phased);
    assert.ok(
      focus.required.includes("bullets"),
      "schema keeps the plain name"
    );

    assert.equal(
      renderCallTable()
        .split("\n")
        .find((line) => line.startsWith("| record | focus |")),
      // NOTE: parity: the call table renders the focus bullet shape into toolkit.md.
      "| record | focus | bullets {text, evidence}[], visual? |"
    );
  });

  // oxlint-disable-next-line eslint/complexity -- schema matrix asserts every kind and phase; splitting would scatter the assertions
  test("recordSchemas covers every ledger kind and phase matching validateRecord", () => {
    const schemas = recordSchemas();
    assert.deepEqual(
      schemas.map((schema) => schema.kind),
      [...KINDS]
    );
    const writer = schemas.find((schema) => schema.kind === "writer");
    const integrate = schemas.find((schema) => schema.kind === "integrate");
    assert.ok(writer?.phased === true && writer.phases.length === 3);
    assert.ok(integrate?.phased === true && integrate.phases.length === 20);

    const increment = schemas.find((schema) => schema.kind === "increment");
    assert.ok(increment?.phased === true);
    assert.deepEqual(
      increment.phases.map((phase) => [phase.phase, ...phase.required]),
      [
        ["seeded", "increment", "sessionDir"],
        ["launched", "increment", "sessionDir"],
        ["completed", "increment", "sessionDir", "commit", "walkthrough"],
        ["blocked", "increment", "sessionDir", "reason"],
      ]
    );

    const approval = schemas.find((schema) => schema.kind === "approval");
    assert.ok(approval && !approval.phased);
    assert.deepEqual(approval.required, ["spec"]);
    assert.deepEqual(approval.optional, [
      "plan",
      "design",
      "allIncrements",
      "delegatedFrom",
    ]);

    assert.deepEqual(
      integrate.phases.find((phase) => phase.phase === "verification-brief")
        ?.required,
      ["cycle", "briefs"]
    );

    for (const schema of schemas) {
      if (!schema.phased) {
        const data = Object.fromEntries<JsonValue>([]);

        for (const field of schema.required) {
          data[field] = sampleField(schema.kind, undefined, field);
        }

        if (schema.kind === "bind") {
          data["plan"] = "plan.md";
        }

        if (schema.kind === "approval") {
          data["plan"] = HASH;
        }

        if (schema.kind === "waiver") {
          data["command"] = "npm test";
        }

        assert.doesNotThrow(
          () =>
            validateRecord({
              kind: schema.kind,
              by: "user",
              quote: "approved",
              key: `k:${schema.kind}`,
              data,
            }),
          `${schema.kind} required fields pass validation`
        );

        for (const reqField of schema.required) {
          const incomplete = { ...data };
          // eslint-disable-next-line typescript/no-dynamic-delete -- test drops one required field per iteration to assert rejection; delete states the missing field directly
          delete incomplete[reqField];
          assert.throws(
            () =>
              validateRecord({
                kind: schema.kind,
                by: "user",
                quote: "approved",
                key: `k:${schema.kind}:no-${reqField}`,
                data: incomplete,
              }),
            { reason: "invalid-record" },
            `${schema.kind} rejects missing required field ${reqField}`
          );
        }

        for (const field of schema.optional) {
          // A waiver names one subject, so its criterion replaces the command.
          const withOptional = {
            ...Object.fromEntries(
              Object.entries(data).filter(
                ([name]) =>
                  !(
                    schema.kind === "waiver" &&
                    field === "criterion" &&
                    name === "command"
                  )
              )
            ),
            [field]: sampleField(schema.kind, undefined, field),
          };

          // The append records bind hashes, so an input that carries them refuses.
          if (schema.kind === "bind" && field === "hashes") {
            assert.throws(
              () =>
                validateRecord({
                  kind: "bind",
                  by: "user",
                  quote: "approved",
                  key: "k:bind:hashes",
                  data: withOptional,
                }),
              { reason: "invalid-record", message: /stored-only/u }
            );

            continue;
          }

          if (schema.kind === "ruling" && field === "fix") {
            withOptional["subject"] = "review:code-integration:R1-F001";
            withOptional["fix"] = sampleField(schema.kind, undefined, "fix");
          }

          if (
            schema.kind === "ruling" &&
            (field === "impact" || field === "trigger")
          ) {
            withOptional["subject"] = "review:plan-1:R1-F001";
            withOptional["fix"] = sampleField(schema.kind, undefined, "fix");
            withOptional["impact"] = sampleField(
              schema.kind,
              undefined,
              "impact"
            );
            withOptional["trigger"] = sampleField(
              schema.kind,
              undefined,
              "trigger"
            );
          }

          if (schema.kind === "ruling" && field === "tree") {
            withOptional["subject"] = "inspection:SC1";
            withOptional["ruling"] = "met";
          }

          // A delegated approval is the orchestrator's append, never the user's.
          const by =
            schema.kind === "approval" && field === "delegatedFrom"
              ? "orchestrator"
              : "user";

          assert.doesNotThrow(
            () =>
              validateRecord({
                kind: schema.kind,
                by,
                quote: "approved",
                key: `k:${schema.kind}:${field}`,
                data: withOptional,
              }),
            `${schema.kind} optional field ${field} is accepted`
          );
        }

        continue;
      }

      for (const phaseSchema of schema.phases) {
        const data = Object.fromEntries<JsonValue>([
          ["phase", phaseSchema.phase],
        ]);

        for (const field of phaseSchema.required) {
          data[field] = sampleField(schema.kind, phaseSchema.phase, field);
        }

        assert.doesNotThrow(
          () =>
            validateRecord({
              kind: schema.kind,
              by: "tool",
              key: `k:${schema.kind}:${phaseSchema.phase}`,
              data,
            }),
          `${schema.kind} (${phaseSchema.phase}) required fields pass validation`
        );

        for (const reqField of phaseSchema.required) {
          const incomplete = { ...data };
          // eslint-disable-next-line typescript/no-dynamic-delete -- test drops one required field per iteration to assert rejection; delete states the missing field directly
          delete incomplete[reqField];
          assert.throws(
            () =>
              validateRecord({
                kind: schema.kind,
                by: "tool",
                key: `k:${schema.kind}:${phaseSchema.phase}:no-${reqField}`,
                data: incomplete,
              }),
            { reason: "invalid-record" },
            `${schema.kind} (${phaseSchema.phase}) rejects missing required field ${reqField}`
          );
        }

        for (const field of phaseSchema.optional) {
          const withOptional = Object.fromEntries<JsonValue>([
            ...Object.entries(data),
            [field, sampleField(schema.kind, phaseSchema.phase, field)],
          ]);

          if (
            schema.kind === "integrate" &&
            phaseSchema.phase === "verification"
          ) {
            withOptional["outcome"] = "proved";
            withOptional["report"] = "reports/verify.md";
          }

          assert.doesNotThrow(
            () =>
              validateRecord({
                kind: schema.kind,
                by: "tool",
                key: `k:${schema.kind}:${phaseSchema.phase}:${field}`,
                data: withOptional,
              }),
            `${schema.kind} (${phaseSchema.phase}) optional field ${field} is accepted`
          );
        }
      }
    }
  });

  test("the call table lists only the phases an agent appends with ledger append", () => {
    const phased = renderCallTable()
      .split(/\r?\n/u)
      .filter((line) => /^\| record \| \w+ \(/u.test(line))
      .map((line) => line.split("|")[2]?.trim());

    assert.deepEqual(phased, AGENT_APPENDED);
    assert.doesNotMatch(renderCallTable(), /\| record \| writer/u);

    // Every phase outside the table is one a tool appends; `help writer` and `help integrate` still list them.
    const phases = new Set(
      recordSchemas().flatMap((schema) =>
        schema.phased ? schema.phases.map((phase) => phase.phase) : []
      )
    );

    assert.ok(phases.has("launched"));
    assert.ok(phases.has("delivered"));
    assert.ok(phases.has("seeded"));
    assert.doesNotMatch(
      renderCallTable(),
      /\| record \| increment \(seeded\)/u
    );
  });

  test("the verification schema lists the input fields and no stored-only field", () => {
    const verification = recordSchemas()
      .flatMap((schema) => (schema.phased ? schema.phases : []))
      .find((phase) => phase.phase === "verification");

    assert.ok(verification);

    const fields = new Set([
      ...verification.required,
      ...verification.optional,
    ]);

    for (const field of ["target", "spec", "claims", "corrections", "covers"]) {
      assert.ok(fields.has(field), field);
    }

    for (const field of ["rows", "limits", "specHash", "gaps", "concerns"]) {
      assert.ok(!fields.has(field), field);
    }

    assert.doesNotMatch(
      renderCallTable(),
      /\brows\b|\blimits\b|\bspecHash\b|\bgaps\b|\bconcerns\b/u
    );
  });

  test("ACTION_CONTRACTS and SESSION_CONTRACTS name each action with its grammar and handler", () => {
    for (const action of TOOL_ACTIONS) {
      const contract = actionContract(action);
      assert.ok(
        contract?.arguments.startsWith(action) === true &&
          typeof contract.handler === "function",
        `action contract for ${action}`
      );
    }

    assert.deepEqual(
      [...SESSION_ACTIONS],
      [
        "init",
        "reactivate",
        "quota-reprobe",
        "list",
        "seed-increment",
        "controller-capture",
      ]
    );

    for (const action of SESSION_ACTIONS) {
      assert.ok(
        SESSION_CONTRACTS[action].arguments.startsWith(`session ${action}`),
        `session contract for ${action}`
      );
    }

    assert.match(
      SESSION_CONTRACTS["quota-reprobe"].arguments,
      /--platform <id>/u
    );
    assert.doesNotMatch(
      SESSION_CONTRACTS["quota-reprobe"].arguments,
      /--provider/u
    );

    assert.throws(
      () => parseSessionCommand(["session", "bogus"]),
      /session requires init, reactivate, quota-reprobe, list, seed-increment, or controller-capture/u
    );
  });

  test("the flag grammar derives each flag's type and repetition from the contracts", () => {
    assert.deepEqual(
      flagsWhere((type) => type === "boolean"),
      [
        "brief",
        "fix",
        "fix-review-lite",
        "helper-cleanup",
        "no-check",
        "no-reuse",
        "probe",
        "relaunch",
        "resume",
        "skip",
        "solo",
      ]
    );
    assert.deepEqual(
      flagsWhere((_, multiple) => multiple),
      ["lane-failed", "native-failed"]
    );
    assert.deepEqual(FLAG_GRAMMAR.get("lane-failed"), {
      type: "string",
      multiple: true,
      actions: ["brief test-cleanup"],
    });

    for (const flag of [
      "class",
      "rationale",
      "affects",
      "diff-ref",
      "confirm",
    ]) {
      assert.deepEqual(
        FLAG_GRAMMAR.get(flag),
        { type: "string", multiple: false, actions: ["lint run"] },
        flag
      );
    }
  });

  test("each verifier flag has one string grammar over every action that names it", () => {
    const verifier = ["brief verifier"];

    for (const [flag, actions] of [
      ["constraints", verifier],
      ["checkout-path", verifier],
      ["spec-path", verifier],
      ["cycle", ["brief verifier", "lint run"]],
      ["base", ["brief test-cleanup", "brief verifier"]],
    ] as const) {
      assert.deepEqual(
        FLAG_GRAMMAR.get(flag),
        { type: "string", multiple: false, actions },
        flag
      );
    }
  });

  test("routing options name the actions they apply to", () => {
    assert.deepEqual(
      actionsWith((action) => actionContract(action)?.hint === false),
      [
        "brief explorer",
        "delegate run",
        "diagnostics render",
        "doctor run",
        "ledger query",
        "worktree cleanup",
      ]
    );
    assert.deepEqual(
      actionsWith((action) => actionContract(action)?.observe === false),
      ["diagnostics render", "report complete", "report render"]
    );
    assert.deepEqual(
      actionsWith((action) => actionContract(action)?.okReason === "complete"),
      ["delegate run", "review run"]
    );
    assert.deepEqual(
      TOOL_ACTIONS.flatMap((action) => {
        const step = actionContract(action)?.step;

        return step === undefined ? [] : [`${step}=${action}`];
      }).toSorted(),
      [
        "check=check run",
        "edit=lint run",
        "fix-review-lite=brief fix-review-lite",
        "integrate:integration-abandoned=worktree create",
        "note=ledger append",
        "review=review run",
      ]
    );
    assert.deepEqual(FLAG_GRAMMAR.get("spec")?.actions, [
      "review run",
      "status show",
    ]);
    assert.doesNotMatch(
      String(actionContract("status show")?.arguments),
      /--spec/u
    );
    assert.equal(
      HOST_SCOPE,
      "--host is only for delegate run, review run, brief render, brief explorer, brief fix-review-lite, brief orchestrator, brief test-cleanup, worktree create --brief, brief verifier and doctor run"
    );
  });

  test("worktree commit is the only owner of the cleanup flags, including --helper-cleanup", () => {
    for (const flag of ["helper-cleanup", "test-cleanup", "review-fix"]) {
      assert.deepEqual(
        FLAG_GRAMMAR.get(flag)?.actions,
        ["worktree commit"],
        flag
      );
    }

    assert.equal(
      ACTION_CONTRACTS["worktree commit"]?.arguments.endsWith(
        " | --helper-cleanup]"
      ),
      true
    );
  });

  test("worktree land is the only owner of --ack-stale, --no-check and its task list", () => {
    const grammar =
      // NOTE: parity: the call table renders the contract grammar into toolkit.md.
      "worktree land <task>[,<task>...] --session <session> [--no-check | --no-reuse] [--ack-stale <rationale>]";

    assert.equal(ACTION_CONTRACTS["worktree land"]?.arguments, grammar);
    assert.deepEqual(FLAG_GRAMMAR.get("ack-stale")?.actions, ["worktree land"]);
    assert.deepEqual(FLAG_GRAMMAR.get("no-check")?.actions, ["worktree land"]);
    assert.equal(
      FLAG_GRAMMAR.get("no-reuse")?.actions.includes("worktree land"),
      true
    );
    assert.ok(
      renderCallTable().includes(
        `| action | worktree land | \`${grammar.replaceAll("|", "\\|")}\` |`
      )
    );
  });

  test("brief fix-review-lite takes an optional plan, design or code review target and a skip proof, and the call table renders that grammar", () => {
    const grammar =
      // NOTE: parity: the call table renders the contract grammar into toolkit.md.
      "brief fix-review-lite [<plan-or-design-path|code-review-id>] [--skip --reason <reason>] --session <session> --host <platform>";

    assert.equal(ACTION_CONTRACTS["brief fix-review-lite"]?.arguments, grammar);
    assert.equal(FLAG_GRAMMAR.get("skip")?.type, "boolean");
    assert.equal(FLAG_GRAMMAR.get("reason")?.type, "string");
    assert.equal(
      FLAG_GRAMMAR.get("reason")?.actions.includes("brief fix-review-lite"),
      true
    );
    assert.ok(
      renderCallTable().includes(
        `| action | brief fix-review-lite | \`${grammar.replaceAll("|", "\\|")}\` |`
      )
    );
  });

  test("worktree create is the only owner of --brief and names --host for it", () => {
    const grammar =
      // NOTE: parity: the call table renders the contract grammar into toolkit.md.
      "worktree create <task> --session <session> [--relaunch] [--tier coding] [--brief --host <platform>]";

    assert.equal(ACTION_CONTRACTS["worktree create"]?.arguments, grammar);
    assert.deepEqual(FLAG_GRAMMAR.get("brief")?.actions, ["worktree create"]);
    assert.equal(
      FLAG_GRAMMAR.get("host")?.actions.includes("worktree create"),
      true
    );
    assert.ok(
      renderCallTable().includes(
        `| action | worktree create | \`${grammar}\` |`
      )
    );
  });

  test("worktree deliver requires one commit message flag and shares --commit and --message with the commit actions", () => {
    assert.equal(
      ACTION_CONTRACTS["worktree deliver"]?.arguments,
      // NOTE: parity: ACTION_CONTRACTS in contracts.ts emits this action grammar that toolkit.md's call table prints.
      "worktree deliver --session <session> (--commit <message-file|-> | --message <text>)"
    );
    assert.equal(
      FLAG_GRAMMAR.get("commit")?.actions.includes("worktree deliver"),
      true
    );
    assert.equal(
      FLAG_GRAMMAR.get("message")?.actions.includes("worktree deliver"),
      true
    );
  });

  test("the call table intro states the key fields, the structured JSON summary bound and its pointer fallback", () => {
    const intro = renderCallTable();

    assert.ok(
      intro.includes(
        `whole up to ${STRUCTURED_SUMMARY_MAX_BYTES} B, else \`{"truncated":true,"bytes":<n>}\``
      )
    );
    assert.ok(intro.includes(`\`summary\` <=${SUMMARY_MAX_BYTES} B`));

    const keyFields =
      // NOTE: parity: the call table intro renders the stdout key fields into toolkit.md.
      "plus the string or number value of `briefPath`, `findingsCount`, `rulingsFile`, `hash` or `warning` when the handler returns it";

    assert.ok(intro.includes(keyFields));
  });

  test("renderCallTable and dispatch help call table emit all contracts within the byte limit", async () => {
    const rendered = renderCallTable();
    assert.ok(rendered.startsWith("### call table\n"));
    assert.ok(rendered.endsWith("\n"));
    const bytes = Buffer.byteLength(rendered, "utf-8");
    assert.ok(
      bytes <= CALL_TABLE_MAX_BYTES,
      `renderCallTable() is ${bytes} bytes (limit ${CALL_TABLE_MAX_BYTES})`
    );

    assert.match(
      rendered,
      /subagent assigned a map[^\n]*`lint run` on that map only/iu
    );
    assert.match(rendered, /\{ok, summary, path, reason\?\}/u);
    // The Windows stdin note reaches agents through the host brief, never the call table.
    assert.doesNotMatch(rendered, /PowerShell|\$OutputEncoding/u);
    assert.match(
      rendered,
      /ledger append <record\.json\|-> --session <session>/u
    );

    const rows = rendered
      .split("\n")
      .filter((line) => line.startsWith("| "))
      .slice(2);

    const rowSet = new Set(
      rows.map((line) => {
        const cells = line
          .split("|")
          .map((cell) => cell.trim())
          .filter(Boolean);

        return `${cells[0]}:${cells[1]}`;
      })
    );

    for (const action of TOOL_ACTIONS) {
      assert.ok(rowSet.has(`action:${action}`), `missing action row ${action}`);
    }

    for (const sessionAction of SESSION_ACTIONS) {
      assert.ok(
        rowSet.has(`session:session ${sessionAction}`),
        `missing session row ${sessionAction}`
      );
    }

    for (const schema of recordSchemas()) {
      if (schema.phased) {
        for (const phaseSchema of schema.phases.filter((phase) =>
          AGENT_APPENDED.includes(`${schema.kind} (${phase.phase})`)
        )) {
          const heading = `${schema.kind} (${phaseSchema.phase})`;
          assert.ok(
            rowSet.has(`record:${heading}`),
            `missing phased row ${heading}`
          );

          const row =
            rows.find((line) => line.startsWith(`| record | ${heading} |`)) ??
            "";

          for (const field of phaseSchema.required) {
            assert.ok(row.includes(field), `${heading} row includes ${field}`);
          }

          for (const field of phaseSchema.optional) {
            assert.ok(
              row.includes(`${field}?`),
              `${heading} row includes ${field}?`
            );
          }
        }
      } else {
        assert.ok(
          rowSet.has(`record:${schema.kind}`),
          `missing flat record row ${schema.kind}`
        );

        const row =
          rows.find((line) => line.startsWith(`| record | ${schema.kind} |`)) ??
          "";

        for (const field of schema.required) {
          assert.ok(
            row.includes(field),
            `${schema.kind} row includes ${field}`
          );
        }

        for (const field of schema.optional) {
          assert.ok(
            row.includes(`${field}?`),
            `${schema.kind} row includes ${field}?`
          );
        }
      }
    }

    const f = sessionFixture();

    try {
      const code = await main(["help", "call", "table"], {
        ...f.deps,
        skillRoot: path.join(f.root, "missing"),
      });

      assert.equal(code, 0);
      assert.equal(f.lines.length, 1);
      assert.equal(f.lines[0], rendered);
    } finally {
      f.cleanup();
    }
  });
});
