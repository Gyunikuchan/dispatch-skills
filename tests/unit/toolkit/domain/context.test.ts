import assert from "node:assert/strict";
import { test } from "node:test";

import {
  citedPaths,
  lintContextMap,
  mapEntries,
  parseContextMap,
} from "../../../../skills/dispatch/scripts/toolkit/domain/context.ts";
import type { ContextPathStatus } from "../../../../skills/dispatch/scripts/toolkit/domain/context.ts";
import { defined } from "../../../helpers/guards.ts";

const MAP = [
  "# Context map: parser",
  "",
  "> **Commit:** abcdef0",
  ">",
  "> **Tool:** code-index",
  "",
  "## Map",
  "- Parser — `src/parser.ts:1-2`",
  "",
  "## Flows",
  "- parse: `src/parser.ts:1` → `src/entry.ts:1`",
  "",
  "## Invariants",
  '- Parser keeps the flag — `src/parser.ts:1` — "export const enabled = true;"',
  "",
  "## Coverage",
  "- entry-points: `src/entry.ts:1`",
  "",
  "## Precedent",
  "- Parser helper: `src/parser.ts`",
  "",
  "## Surprises",
  "- The entry is direct — `src/entry.ts:1`",
  "",
  "## Not covered",
  "- Dynamic dispatch",
  "",
].join("\n");

const repoFiles = new Map([
  [
    "src/parser.ts",
    "export const enabled = true;\nexport function parse() {}\n",
  ],
  ["src/entry.ts", "export function main() {}\n"],
]);

// Every cited path is committed unless a case names another status map.
const lint = (
  source: string,
  pathStatus: ReadonlyMap<string, ContextPathStatus> | null = new Map(
    citedPaths(parseContextMap(source)).map(
      (cited) => [cited, "committed"] as const
    )
  )
) =>
  lintContextMap(parseContextMap(source), {
    readRepoFile: (ref) => repoFiles.get(ref) ?? null,
    pathStatus,
  });

const uncommitted = (count: number) =>
  Array.from({ length: count }, () => "context-uncommitted");

const codes = (result: ReturnType<typeof lint>) =>
  [...result.defects, ...result.warnings].map((issue) => issue.code);

test("context lint reports bad refs quotes and size", () => {
  const invalid = MAP.replace("`src/parser.ts:1-2`", "`missing.ts:1`")
    .replace("`src/entry.ts:1`", "`src/entry.ts:2`")
    .replace(
      "- Parser helper: `src/parser.ts`",
      "- Parser helper: `../outside.ts:1`"
    )
    .replace(
      "- The entry is direct — `src/entry.ts:1`",
      "- The entry is direct — `C:/outside.ts:1`"
    )
    .replace(
      '"export const enabled = true;"',
      '"export const enabled = false;"'
    );

  const result = lint(invalid);
  assert.ok(
    result.defects.some((issue) => issue.code === "context-ref-missing")
  );
  assert.ok(result.defects.some((issue) => issue.code === "context-ref-range"));
  assert.ok(
    result.defects.some((issue) => issue.code === "context-ref-unsafe")
  );
  assert.ok(
    result.defects.some((issue) => issue.code === "context-quote-mismatch")
  );

  const incomplete = lint(
    "# Context map: partial\n\n## Map\n- Parser\n\n## Invariants\n- It is stable — `src/parser.ts:1`\n\n## Coverage\n- callers: no ref\n\n## Precedent\n- parser helper\n"
  );

  assert.ok(
    incomplete.warnings.some((issue) => issue.code === "context-missing-ref")
  );
  assert.ok(
    incomplete.warnings.some((issue) => issue.code === "context-quote-missing")
  );
  assert.ok(
    incomplete.warnings.some(
      (issue) => issue.code === "context-missing-section"
    )
  );

  const oversized = lint(MAP + "x".repeat(40_000));
  assert.ok(
    oversized.warnings.some((issue) => issue.code === "context-size-warning")
  );
  assert.equal(oversized.defects.length, 0);
});

test("context lint checks conventions refs and treats the section as optional", () => {
  const withoutConventions = lint(MAP);
  assert.deepEqual(withoutConventions.defects, []);
  assert.deepEqual(withoutConventions.warnings, []);

  const withConventions = MAP.replace(
    "## Surprises",
    [
      "## Conventions",
      "- reuse: parser helper — `src/parser.ts:1-2`",
      "- style: function exports — `src/entry.ts:1`",
      "- parallel: parser predicate — `src/parser.ts:1-2`",
      "",
      "## Surprises",
    ].join("\n")
  );

  const valid = lint(withConventions);
  assert.deepEqual(valid.defects, []);
  assert.deepEqual(valid.warnings, []);

  const invalid = lint(
    withConventions
      .replace(
        "- reuse: parser helper — `src/parser.ts:1-2`",
        "- reuse: parser helper — `src/parser.ts:2-3`"
      )
      .replace(
        "- style: function exports — `src/entry.ts:1`",
        "- style: function exports"
      )
  );

  assert.ok(
    invalid.defects.some(
      (issue) =>
        issue.code === "context-ref-range" &&
        issue.message.includes("src/parser.ts")
    )
  );
  assert.ok(
    invalid.warnings.some(
      (issue) =>
        issue.code === "context-missing-ref" &&
        issue.message.includes("Conventions")
    )
  );
});

const commitOf = (source: string) => parseContextMap(source).commit;

test("parseContextMap reads the commit of the metadata line by the 7 to 64 hex rule", () => {
  assert.equal(commitOf(MAP), "abcdef0");
  assert.equal(commitOf(MAP.replace("> **Commit:** abcdef0\n", "")), null);
  assert.equal(commitOf("Commit: abcdef0\n"), null);

  for (const [commit, valid] of [
    ["abcdef0", true],
    ["ABCDEF0", true],
    ["a".repeat(64), true],
    ["abcdef", false],
    ["a".repeat(65), false],
    ["abcdefg", false],
    ["--exec=x", false],
    ["", false],
  ] as const) {
    assert.equal(
      commitOf(`> **Commit:** ${commit}\n`),
      valid ? commit : null,
      commit
    );
  }
});

test("mapEntries returns each entry with its section, line, text and references", () => {
  const source = [
    "## Map",
    "- a — `src\\a.ts:2-4`",
    "## Coverage",
    "- b — `README.md`, `Makefile`",
  ].join("\n");

  assert.deepEqual(mapEntries(parseContextMap(source)), [
    {
      section: "Map",
      line: 2,
      text: "- a — `src\\a.ts:2-4`",
      refs: [{ path: "src/a.ts", start: 2, end: 4 }],
    },
    {
      section: "Coverage",
      line: 4,
      text: "- b — `README.md`, `Makefile`",
      refs: [
        { path: "README.md", start: null, end: null },
        { path: "Makefile", start: null, end: null },
      ],
    },
  ]);
});

test("citedPaths lists each safe cited path once in POSIX form", () => {
  assert.deepEqual(citedPaths(parseContextMap(MAP)), [
    "src/parser.ts",
    "src/entry.ts",
  ]);

  const odd = MAP.replace("`src/parser.ts:1-2`", "`src\\parser.ts:1-2`")
    .replace('`src/entry.ts:1` — "export', '`./src//entry.ts:1` — "export')
    .replace(
      "- Dynamic dispatch",
      "- Dynamic dispatch `../outside.ts:1` `C:\\x.ts:1`"
    );

  assert.deepEqual(citedPaths(parseContextMap(odd)), [
    "src/parser.ts",
    "src/entry.ts",
  ]);
});

test("context lint reads a backslash citation as its POSIX path", () => {
  const backslash = MAP.replaceAll("`src/parser.ts", "`src\\parser.ts");
  const result = lint(backslash);
  assert.deepEqual(result.defects, []);
});

test("context lint fails closed on the Commit and each unclean citation", () => {
  assert.deepEqual(codes(lint(MAP)), []);

  const missing = lint(MAP.replace("> **Commit:** abcdef0\n", ""));
  assert.deepEqual(codes(missing), ["context-commit"]);
  assert.equal(missing.defects[0]?.line, null);

  // An unresolved Commit classifies nothing, so no path reads as uncommitted.
  assert.deepEqual(codes(lint(MAP, null)), ["context-commit"]);

  assert.deepEqual(codes(lint(MAP.replace("abcdef0", "zz"), new Map())), [
    "context-commit",
  ]);

  // A cited path that the status map lacks fails closed, once per entry.
  assert.deepEqual(codes(lint(MAP, new Map())), uncommitted(6));

  const dirty = new Map<string, ContextPathStatus>([
    ["src/parser.ts", "uncommitted"],
    ["src/entry.ts", "committed"],
  ]);

  const result = lint(MAP, dirty);
  assert.deepEqual(codes(result), uncommitted(4));
  assert.match(defined(result.defects[0]).message, /src\/parser\.ts/u);
  assert.doesNotMatch(defined(result.defects[0]).message, /src\/entry\.ts/u);

  // The marker clears the entry that carries it and no other.
  const one = MAP.replace("- Parser — ", "- Parser (uncommitted) — ");
  assert.deepEqual(codes(lint(one, dirty)), uncommitted(3));

  const all = MAP.replaceAll(
    /^(?<entry>- .*src\/parser\.ts.*)$/gmu,
    "$<entry> (uncommitted)"
  );

  assert.deepEqual(codes(lint(all, dirty)), []);
});

test("outside Coverage and Precedent only a token with a line ref is a citation", () => {
  const plain =
    "- `parser.ts`, `npm test`, `src/*.ts`, `src/` and `Parser.parse` are plain";

  for (const [from, to, expected] of [
    ["- Dynamic dispatch", plain, []],
    ["- Dynamic dispatch", "- `parser.ts:1` is gone", ["context-ref-missing"]],
    ["`src/parser.ts:1-2`", "`src/parser.ts`", ["context-missing-ref"]],
    [
      "helper: `src/parser.ts`",
      "helper: `src/gone.ts`",
      ["context-ref-missing"],
    ],
  ] as const) {
    assert.deepEqual(codes(lint(MAP.replace(from, to))), expected, to);
  }
});

test("a missing file keeps context-ref-missing with or without the marker", () => {
  const gone = MAP.replace(
    "- Parser helper: `src/parser.ts`",
    "- Parser helper: `src/gone.ts`"
  );

  const marked = gone.replace("`src/gone.ts`", "`src/gone.ts` (uncommitted)");

  for (const source of [gone, marked]) {
    const result = lint(
      source,
      new Map([
        ["src/parser.ts", "committed"],
        ["src/entry.ts", "committed"],
      ])
    );

    assert.deepEqual(codes(result), ["context-ref-missing"]);
  }
});
