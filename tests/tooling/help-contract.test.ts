import assert from "node:assert/strict";
import { test } from "node:test";

import { REFUSALS } from "../../skills/dispatch/scripts/lib/tool-error.ts";
import {
  ACTION_CONTRACTS,
  SESSION_CONTRACTS,
  stripGeneratedMarkers,
  TOOL_ACTIONS,
} from "../../skills/dispatch/scripts/toolkit/contracts.ts";
import type { ActionContract } from "../../skills/dispatch/scripts/toolkit/contracts.ts";
import { DELIVERY_REASONS } from "../../skills/dispatch/scripts/toolkit/delivery-gates.ts";
import { DOCTOR_REASONS } from "../../skills/dispatch/scripts/toolkit/doctor.ts";
import {
  CONCERN_SUBJECT,
  COVERAGE_ID,
  DEVIATION_SUBJECT,
  INSPECTION_SUBJECT,
  LATE_FIX_SUBJECT,
  REVIEW_SUBJECT,
  STEP_BACK_SUBJECT,
  SYNC_REVIEW_KEY,
  VERIFICATION_SUBJECT,
} from "../../skills/dispatch/scripts/toolkit/domain/ids.ts";
import {
  helpSection,
  sectionBodies,
  splitRow,
} from "../../skills/dispatch/scripts/toolkit/domain/markdown-structure.ts";
import { RULINGS } from "../../skills/dispatch/scripts/toolkit/domain/severity.ts";
import {
  CONTRACTS,
  KINDS,
  recordSchemas,
} from "../../skills/dispatch/scripts/toolkit/records.ts";
import type { RecordSchema } from "../../skills/dispatch/scripts/toolkit/records.ts";
import { RESUME_ROUTES } from "../../skills/dispatch/scripts/toolkit/status.ts";
import { defined } from "../helpers/guards.ts";
import { readOverlay, scanTree } from "../integration/scan.ts";

const readReference = (name: string) =>
  readOverlay(`skills/dispatch/references/${name}`);

const toolkitText = () => stripGeneratedMarkers(readReference("toolkit.md"));

/** The text `help <heading>` serves. */
const sectionOf = (heading: string) => {
  const found = helpSection(toolkitText(), heading);

  assert.ok(found !== null, `no help section for ${heading}`);

  return found.text;
};

const bodyOf = (name: string, title: string) =>
  defined(sectionBodies(readReference(name)).get(title));

const spans = (text: string) =>
  [...text.matchAll(/`(?<span>[^`]+)`/gu)].map((match) => defined(match[1]));

/** The cells of each table row whose first cell opens with a backticked value. */
const codeRows = (text: string) =>
  text
    .split("\n")
    .filter((line) => line.startsWith("| `"))
    .map(splitRow);

/** Every "<heading>: <token>" that the help of the heading lacks. */
const missing = (tokens: Readonly<Record<string, readonly string[]>>) =>
  Object.entries(tokens).flatMap(([heading, expected]) => {
    const text = sectionOf(heading);

    return expected
      .filter((token) => !text.includes(token))
      .map((token) => `${heading}: ${token}`);
  });

const SOURCES = new Map(
  scanTree("skills/dispatch/scripts")
    .filter(({ path }) => path.endsWith(".ts"))
    .map(({ path, text }) => [path, text])
);

/** The refusal codes that the calls of `refuse` and `ToolError` in one script state as literals; a script's own `refuse` callback takes no code. */
const raisedCodes = (source: string) => {
  const shared = /\brefuse\b[^}]*\} from "[^"]*output\.ts"/u.test(source);

  return [
    ...source.matchAll(
      /\b(?:(?<call>refuse)|new ToolError)\(\s*"(?<code>[^"]+)"/gu
    ),
  ].flatMap(({ groups }) =>
    groups?.["code"] !== undefined && (shared || groups["call"] === undefined)
      ? [groups["code"]]
      : []
  );
};

const namesCode = (text: string, code: string) =>
  new RegExp(String.raw`(?<![\w-])${code}(?![\w-])`, "u").test(text);

const WORD = /[A-Za-z]\w*(?:-[A-Za-z]\w*)*/gu;

/** Names that the help states and no script holds: a Git hook, and the range forms of `path:start-end` and `path:n-m`. */
const OUTSIDE_NAMES = new Set(["pre-merge-commit", "start-end", "n-m"]);

/** The camelCase and hyphenated names inside the code spans of `markdown`, without `<placeholders>`. */
const namesIn = (markdown: string) =>
  [...markdown.matchAll(/`(?<span>[^`\n]+)`/gu)]
    .flatMap(
      ({ groups }) =>
        groups?.["span"]?.replaceAll(/<[^>]*>/gu, " ").match(WORD) ?? []
    )
    .filter((name) => /^[a-z]/u.test(name) && /[A-Z-]/u.test(name));

const contracts: Readonly<Record<string, ActionContract>> = ACTION_CONTRACTS;

const refusalHelpOf = (action: string) => contracts[action]?.refusalHelp ?? {};

/** The reasons that a recovery section names and that the action's own section resolves, so they take no entry. */
const RESOLVED_BY_ACTION = [
  ["review run", ["native-pending"]],
  ["worktree deliver", ["checks-required", "integration-dirty"]],
] as const;

test("help has one section for the call table, each action, record kind and session command, and each recovery heading", () => {
  const headings = [...toolkitText().matchAll(/^### (?<heading>.+)$/gmu)].map(
    ({ groups }) => groups?.["heading"]?.trim() ?? ""
  );

  assert.deepEqual(
    headings.toSorted(),
    [
      ...new Set([
        "call table",
        ...TOOL_ACTIONS,
        ...KINDS,
        ...Object.keys(SESSION_CONTRACTS).map((action) => `session ${action}`),
        ...TOOL_ACTIONS.flatMap((action) =>
          Object.values(refusalHelpOf(action))
        ),
      ]),
    ].toSorted()
  );
});

test("the toolkit reference names every refusal code, and the delivery help every code that delivery raises", () => {
  const delivery = [...SOURCES].flatMap(([file, source]) =>
    /\/(?:deliver|delivery-gates|caller-sync)\.ts$/u.test(file)
      ? raisedCodes(source)
      : []
  );

  assert.ok(delivery.length > 0, "delivery codes found");

  const reference = toolkitText();
  const help = sectionOf("worktree deliver");
  const entries = refusalHelpOf("worktree deliver");

  assert.deepEqual(
    [
      ...Object.keys(REFUSALS).filter((code) => !namesCode(reference, code)),
      ...[...delivery, ...DELIVERY_REASONS].filter((code) => {
        const heading = entries[code];

        return !namesCode(
          heading === undefined ? help : sectionOf(heading),
          code
        );
      }),
    ],
    []
  );
});

test("each refusal reason that a recovery section names leads there or is resolved by the action's own section", () => {
  const codes = new Set([...Object.keys(REFUSALS), "native-pending"]);

  const unrouted = RESOLVED_BY_ACTION.flatMap(
    ([action, resolved]: readonly [string, readonly string[]]) => {
      const heading = `${action} recovery`;
      const text = sectionOf(heading);
      const entries = refusalHelpOf(action);

      return [...codes].flatMap((code) =>
        namesCode(text, code) &&
        entries[code] !== heading &&
        !resolved.includes(code)
          ? [`${heading}: ${code}`]
          : []
      );
    }
  );

  assert.deepEqual(unrouted, []);
});

test("every flag, field and code that the toolkit and diagnostics references name exists in a shipped script", () => {
  const known = new Set(
    [...SOURCES.values()].flatMap((source) => source.match(WORD) ?? [])
  );

  const named = ["toolkit.md", "diagnostics-format.md"].map((file) => ({
    file,
    names: namesIn(readReference(file)),
  }));

  for (const { file, names } of named) {
    assert.ok(names.length > 0, `${file} names found`);
  }

  assert.deepEqual(
    named.flatMap(({ file, names }) =>
      names
        .filter((name) => !known.has(name) && !OUTSIDE_NAMES.has(name))
        .map((name) => `${file}: ${name}`)
    ),
    []
  );
});

test("help states each subject and key form that the scripts parse, and each ruling value", () => {
  assert.deepEqual(
    missing({
      ruling: [
        ...[
          REVIEW_SUBJECT,
          STEP_BACK_SUBJECT,
          VERIFICATION_SUBJECT,
          DEVIATION_SUBJECT,
          INSPECTION_SUBJECT,
          CONCERN_SUBJECT,
          LATE_FIX_SUBJECT,
        ].map(({ grammar }) => grammar),
        ...RULINGS,
      ],
      escalation: [COVERAGE_ID.grammar],
      "brief fix-review-lite": [SYNC_REVIEW_KEY.grammar],
    }),
    []
  );
});

test("help states the rules and forms that a caller must follow and that no script names", () => {
  assert.deepEqual(
    missing({
      // NOTE: gate: a caller reads these before it records user evidence, discards work or reports a native reply.
      approval: ["user only with a nonblank quote", "never the `bind` key"],
      "Ledger records": ["Preserve quotes verbatim", "never invent user"],
      "Native-slot replies": ["unchanged arguments", "do not fabricate"],
      "worktree abandon": ["#user-gate-boundaries"],
      "worktree abort": ["#user-gate-boundaries"],
      "worktree close": ["#user-gate-boundaries"],
      // NOTE: parity: forms that a caller types.
      "brief fix-review-lite": [
        "mode=reviewed; hash=sha256:<64 hex>",
        "mode=skipped; hash=sha256:<64 hex>; reason=<text>",
      ],
      escalation: ["`close:`", "`defer:`", "`accept:`", "`grant:`"],
      ruling: ["alternative: <reason>", "Retry with the key you passed"],
      // NOTE: parity: how a caller runs a long call and resumes a stopped one.
      "delegate run": ["as a background command"],
      "review run": ["as a background command", "at least 90 minutes"],
      "worktree deliver": ["rerun it until it returns"],
      "worktree deliver recovery": ["git restore --source=<ref> -- <path>"],
    }),
    []
  );
});

/** Where a kind's help states the fields that its own section no longer holds. */
const FIELD_HOLDERS = new Map([
  ["integrate", ["verification re-check", "ledger query"]],
]);

test("each ledger kind's help names its fields, authority and key rule", () => {
  // SAFETY: recordSchemas() builds phased writer/integrate entries with phases and flat entries without; the inferred type widens phased to boolean, so assert the declared union for narrowing.
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- inferred type widens phased to boolean; values match the declared union.
  const schemas = recordSchemas() as RecordSchema[];

  for (const schema of schemas) {
    const text = sectionOf(schema.kind);
    const contract = CONTRACTS[schema.kind];

    const fields = schema.phased
      ? [
          "phase",
          ...schema.phases.flatMap((phase) => [
            phase.phase,
            ...phase.required,
            ...phase.optional,
          ]),
        ]
      : [...schema.required, ...schema.optional];

    const holders = [
      text,
      ...(FIELD_HOLDERS.get(schema.kind) ?? []).map(sectionOf),
    ];

    for (const field of new Set(fields)) {
      assert.ok(
        holders.some((holder) => holder.includes(field)),
        `${schema.kind} ${field}`
      );
    }

    if (contract.userOnly === true) {
      assert.match(text, /user only with a nonblank quote/u);
    }

    if (contract.key === "required") {
      // NOTE: parity: each keyed kind's help section states the key requirement.
      assert.match(text, /Requires a key/u, `${schema.kind} requires a key`);
    }
  }

  // The intro lists the keyed kinds in the sentence that asks for explicit keys.
  const keyRule = bodyOf("toolkit.md", "Ledger records")
    .split(/(?<=\.)\s/u)
    .find((sentence) => sentence.includes("explicit keys"));

  assert.deepEqual(
    KINDS.filter((kind) =>
      new RegExp(String.raw`\b${kind}\b`, "u").test(defined(keyRule))
    ).toSorted(),
    KINDS.filter((kind) => CONTRACTS[kind].key === "required").toSorted()
  );
});

test("the doctor reasons each have a troubleshooting row and stand in rank order in the doctor help", () => {
  const troubleshooting = readReference("readme/troubleshooting.md");
  const table = defined(troubleshooting.split("| `doctor.reason` |")[1]);

  assert.deepEqual(
    codeRows(defined(table.split("\n\n")[0]))
      .map(([cell]) => defined(cell).replaceAll("`", ""))
      .toSorted(),
    DOCTOR_REASONS.toSorted()
  );

  const named = new Set(spans(sectionOf("doctor run")));

  assert.deepEqual(
    [...named].filter((span) => DOCTOR_REASONS.some((code) => code === span)),
    DOCTOR_REASONS
  );
});

test("the design route table states each route as the toolkit returns it, and each single-word action is explained", () => {
  const status = sectionOf("status show");
  const increment = sectionOf("increment");
  const routes = new Map(Object.entries(RESUME_ROUTES));

  // The record section's phase table precedes the route table.
  const rows = codeRows(
    increment.slice(increment.indexOf("| `reason` | `next`"))
  ).slice(1);

  // The reply states every other route itself; the table explains when a design session meets each of its own.
  assert.deepEqual(
    rows.flatMap(([reason = "", next, action = ""]) => {
      const route = routes.get(reason.replaceAll("`", ""));

      return route !== undefined &&
        route.next === next &&
        (!("action" in route) || spans(action)[0] === route.action)
        ? []
        : [reason];
    }),
    []
  );
  assert.equal(new Set(rows.map(([reason]) => reason)).size, rows.length);

  // A single-word action names no tool call, so the reply alone cannot route it.
  const recoveries = ["implement", "implement-finish"].map((guide) =>
    bodyOf(`verbs/${guide}.md`, "Interruption recovery")
  );

  const explained = new Set(
    spans([status, increment, ...recoveries].join("\n"))
  );

  assert.deepEqual(
    [...routes].flatMap(([reason, route]) =>
      "action" in route &&
      !route.action.includes(" ") &&
      !explained.has(route.action)
        ? [`${reason}: ${route.action}`]
        : []
    ),
    []
  );
});
