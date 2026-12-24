import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";

import {
  ACTION_CONTRACTS,
  SESSION_CONTRACTS,
  stripGeneratedMarkers,
  TOOL_ACTIONS,
} from "../../skills/dispatch/scripts/toolkit/contracts.ts";
import type { ActionContract } from "../../skills/dispatch/scripts/toolkit/contracts.ts";
import { DELIVERY_REASONS } from "../../skills/dispatch/scripts/toolkit/domain/delivery-reasons.ts";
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
import { helpSection } from "../../skills/dispatch/scripts/toolkit/domain/markdown-structure.ts";
import { RULINGS } from "../../skills/dispatch/scripts/toolkit/domain/severity.ts";
import { KINDS } from "../../skills/dispatch/scripts/toolkit/records.ts";

const ROOT = path.resolve(import.meta.dirname, "..", "..");
const REFERENCES = path.join(ROOT, "skills/dispatch/references");
const SCRIPTS = path.join(ROOT, "skills/dispatch/scripts");

const readReference = (name: string) =>
  fs.readFileSync(path.join(REFERENCES, name), "utf-8");

const toolkitText = () => stripGeneratedMarkers(readReference("toolkit.md"));

/** The text `help <heading>` serves. */
const sectionOf = (heading: string) => {
  const found = helpSection(toolkitText(), heading);

  assert.ok(found !== null, `no help section for ${heading}`);

  return found.text;
};

/** Every "<heading>: <token>" that the help of the heading lacks. */
const missing = (tokens: Readonly<Record<string, readonly string[]>>) =>
  Object.entries(tokens).flatMap(([heading, expected]) => {
    const text = sectionOf(heading);

    return expected
      .filter((token) => !text.includes(token))
      .map((token) => `${heading}: ${token}`);
  });

const SOURCES = new Map(
  fs
    .globSync("**/*.ts", { cwd: SCRIPTS })
    .map((file) => [
      file.replaceAll("\\", "/"),
      fs.readFileSync(path.join(SCRIPTS, file), "utf-8"),
    ])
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

test("the toolkit reference names every refusal code that a script raises, and the delivery help every code that delivery raises", () => {
  const raised = [...SOURCES].flatMap(([file, source]) =>
    raisedCodes(source).map((code) => ({ file, code }))
  );

  const delivery = raised.filter(({ file }) =>
    /\/(?:deliver|delivery-gates|caller-sync)\.ts$/u.test(file)
  );

  assert.ok(delivery.length > 0, "delivery codes found");

  const reference = toolkitText();
  const help = sectionOf("worktree deliver");
  const entries = refusalHelpOf("worktree deliver");

  assert.deepEqual(
    [
      ...raised.filter(({ code }) => !namesCode(reference, code)),
      ...[
        ...delivery.map(({ code }) => code),
        ...Object.keys(DELIVERY_REASONS),
      ].filter((code) => {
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
  const codes = new Set([
    ...[...SOURCES.values()].flatMap(raisedCodes),
    ...Object.keys(DELIVERY_REASONS),
    "native-pending",
  ]);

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
      confirm: ["user only with a nonblank quote"],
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
