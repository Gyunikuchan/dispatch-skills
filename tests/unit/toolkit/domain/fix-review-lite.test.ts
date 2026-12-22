import assert from "node:assert/strict";
import { test } from "node:test";

import {
  addedCitations,
  consumerSearchArgs,
  consumerSearchText,
  isExternalSkippedNote,
  liteNoteSkeleton,
  parseCommitNote,
  nextNoteOrdinal,
  skipBlockers,
  parseLiteNote,
  unfilledPlaceholder,
} from "../../../../skills/dispatch/scripts/toolkit/domain/fix-review-lite.ts";

const added = (...lines: string[]) =>
  [
    "--- a/work.plan.md",
    "+++ b/work.plan.md",
    "@@ -1 +1,9 @@",
    ...lines.map((line) => `+${line}`),
  ].join("\n");

test("fix-review-lite citation grammar resolves spans, continuations and added lines", () => {
  const cases: [string, string, ReturnType<typeof addedCitations>][] = [
    [
      "single line",
      "`skills/a.ts:12`",
      [{ path: "skills/a.ts", start: 12, end: 12 }],
    ],
    [
      "line range",
      "`skills/a.ts:12-30`",
      [{ path: "skills/a.ts", start: 12, end: 30 }],
    ],
    [
      "L-prefixed line",
      "`skills/a.ts:L12`",
      [{ path: "skills/a.ts", start: 12, end: 12 }],
    ],
    [
      "L-prefixed range",
      "`skills/a.ts:L12-L30`",
      [{ path: "skills/a.ts", start: 12, end: 30 }],
    ],
    [
      "whole file",
      "`skills/a.md`",
      [{ path: "skills/a.md", start: null, end: null }],
    ],
    [
      "root-level AGENTS.md",
      "`AGENTS.md`",
      [{ path: "AGENTS.md", start: null, end: null }],
    ],
    [
      "root-level package.json",
      "`package.json`",
      [{ path: "package.json", start: null, end: null }],
    ],
    ["dot-leading file", "`.env:3`", [{ path: ".env", start: 3, end: 3 }]],
    ["span with a space is not a path", "`npm test`", []],
    ["span without an extension is not a whole-file path", "`node`", []],
  ];

  for (const [name, span, expected] of cases) {
    assert.deepEqual(
      addedCitations(added(`Read ${span} first.`)),
      expected,
      name
    );
  }

  // A continuation reuses the last path cited on the same added line.
  assert.deepEqual(
    addedCitations(added("See `skills/a.ts:12` and `:541-544`.")),
    [
      { path: "skills/a.ts", start: 12, end: 12 },
      { path: "skills/a.ts", start: 541, end: 544 },
    ]
  );
  assert.deepEqual(addedCitations(added("Whole `docs/b.md` then `:L541`.")), [
    { path: "docs/b.md", start: null, end: null },
    { path: "docs/b.md", start: 541, end: 541 },
  ]);

  // A continuation with no earlier path on its line is dropped.
  assert.deepEqual(addedCitations(added("Only `:541-544` here.")), []);

  // Removed, context and +++ lines are ignored.
  const text = [
    "--- a/work.plan.md",
    "+++ b/work.plan.md",
    "@@ -1,3 +1,3 @@",
    " context `src/context.ts:1`",
    "-removed `src/removed.ts:2`",
    "+added `src/added.ts:3`",
    "+++ header-like `src/header.ts:4`",
  ].join("\n");

  assert.deepEqual(addedCitations(text), [
    { path: "src/added.ts", start: 3, end: 3 },
  ]);
});

test("fix-review-lite consumer search builds excludes, globs and display text", () => {
  // A leading-dash name takes -e with no -w and no exclude.
  const dashArgs = consumerSearchArgs([], "-x");
  assert.deepEqual(dashArgs, [
    "grep",
    "-n",
    "-I",
    "-F",
    "--untracked",
    "-e",
    "-x",
    "--",
    ".",
  ]);
  assert.ok(!dashArgs.some((arg) => arg.includes("exclude")));

  // -w applies only when the name starts and ends with a word character.
  assert.deepEqual(consumerSearchArgs([], "a.b[1].txt"), [
    "grep",
    "-n",
    "-I",
    "-F",
    "--untracked",
    "-w",
    "-e",
    "a.b[1].txt",
    "--",
    ".",
  ]);
  assert.deepEqual(consumerSearchArgs([], "foo("), [
    "grep",
    "-n",
    "-I",
    "-F",
    "--untracked",
    "-e",
    "foo(",
    "--",
    ".",
  ]);

  // A safe path renders as a literal exclude and an unsafe path as a glob.
  assert.deepEqual(
    consumerSearchArgs(
      [".scratch/dispatch-skills", ".env", "ops/my secrets.env"],
      "foo"
    ),
    [
      "grep",
      "-n",
      "-I",
      "-F",
      "--untracked",
      "-w",
      "-e",
      "foo",
      "--",
      ".",
      ":(exclude,literal).scratch/dispatch-skills",
      ":(exclude,literal).env",
      ":(exclude,glob)ops/my?secrets.env",
    ]
  );

  // Display text renders one ? per UTF-8 byte of an unsafe path, so no quote or metacharacter survives.
  assert.equal(
    consumerSearchText([
      ".scratch/dispatch-skills",
      ".env",
      "ops/my secrets.env",
      'café/a"$(x).env',
    ]),
    'git grep -n -I -F --untracked -e <name> -- . ":(exclude,literal).scratch/dispatch-skills" ":(exclude,literal).env" ' +
      '":(exclude,glob)ops/my?secrets.env" ":(exclude,glob)caf??/a???x?.env"'
  );
  assert.equal(
    consumerSearchText([]),
    "git grep -n -I -F --untracked -e <name> -- ."
  );
});

test("lite note skeleton renders the kind alone for every review kind", () => {
  for (const kind of ["plan", "design", "code", "sync"] as const) {
    assert.deepEqual(liteNoteSkeleton(kind, `key-${kind}`), {
      kind: "note",
      by: "orchestrator",
      key: `key-${kind}`,
      data: { text: `kind ${kind}` },
    });
  }
});

const note = (key: string) => ({ kind: "note", key });

test("next note ordinal is one past the highest integer suffix under the prefix", () => {
  const prefix = "fix-review-lite:plan-a:2:";

  assert.equal(nextNoteOrdinal([], prefix), 1);
  assert.equal(
    nextNoteOrdinal([note("fix-review-lite:plan-a:1:1")], prefix),
    1
  );
  assert.equal(
    nextNoteOrdinal([note(`${prefix}1`), note(`${prefix}4`)], prefix),
    5,
    "gaps do not refill"
  );
  assert.equal(
    nextNoteOrdinal(
      [
        note(`${prefix}2`),
        note(`${prefix}x`),
        note(`${prefix}1.5`),
        note(prefix),
      ],
      prefix
    ),
    3,
    "a non-integer suffix is ignored"
  );
  assert.equal(
    nextNoteOrdinal([note(`${prefix}9`), note(`${prefix}10`)], prefix),
    11,
    "ordinals compare as numbers"
  );
  assert.equal(
    nextNoteOrdinal([{ kind: "ruling", key: `${prefix}7` }], prefix),
    1,
    "only note records count"
  );
});

const HASH = `sha256:${"a".repeat(64)}`;

test("lite note skeleton prefixes the reviewed mode and hash only when it is given a hash", () => {
  assert.equal(
    liteNoteSkeleton("plan", "k", HASH).data.text,
    `mode=reviewed; hash=${HASH}; kind plan`
  );
  assert.equal(
    liteNoteSkeleton("design", "k", HASH).data.text,
    `mode=reviewed; hash=${HASH}; kind design`
  );
});

test("the skeleton of a plan or design kind parses as a filled reviewed note", () => {
  for (const kind of ["plan", "design"] as const) {
    assert.deepEqual(
      parseLiteNote(liteNoteSkeleton(kind, "k", HASH).data.text),
      { mode: "reviewed", hash: HASH }
    );
  }
});

test("lite note parser reads the mode and hash of a reviewed or skipped note and nothing else", () => {
  const reviewed = { mode: "reviewed", hash: HASH };

  for (const text of [
    `mode=reviewed; hash=${HASH}; kind plan`,
    `mode=reviewed; hash=${HASH}; kind design; rejected R1-F001: \`a.ts:3\` reads it`,
    `mode=reviewed; hash=${HASH}; kind plan; raised 1; confirmed 1; unhandled mechanism 0/0; rejected none`,
    `mode=reviewed; hash=${HASH}; kind plan; Map<string, T> keeps order`,
    `mode=reviewed; hash=${HASH}; kind plan; rejected R1-F001: a\nrejected R1-F002: b`,
    `mode=reviewed; hash=${HASH}; kind plan; `,
  ]) {
    assert.deepEqual(parseLiteNote(text), reviewed, text);
  }

  assert.deepEqual(parseLiteNote(`mode=skipped; hash=${HASH}; reason=<n> a`), {
    mode: "skipped",
    hash: HASH,
  });
  assert.deepEqual(parseLiteNote(`mode=skipped; hash=${HASH}; reason=a; b`), {
    mode: "skipped",
    hash: HASH,
  });

  for (const text of [
    "kind plan; raised 1; confirmed 1",
    "checked",
    `mode=reviewed; hash=${HASH}; raised 1`,
    `mode=reviewed; hash=${HASH}; kind code; raised 1`,
    `mode=reviewed; hash=${HASH}; kind plans`,
    `mode=reviewed; hash=${HASH}; kind plan raised 1`,
    `mode=reviewed; hash=${HASH}; kind plan; raised <n>; confirmed <n>`,
    `mode=reviewed; hash=${HASH}; kind plan; rejected <id: evidence | none>`,
    `mode=skipped; hash=${HASH}; kind plan; raised 1`,
    `mode=skipped; hash=${HASH}; reason=`,
    `mode=skipped; hash=${HASH}; reason=a\nb`,
    `mode=skipped; hash=sha256:abc; reason=a`,
    `Mode=skipped; hash=${HASH}; reason=a`,
    `mode=other; hash=${HASH}; reason=a`,
    42,
    undefined,
  ]) {
    assert.equal(parseLiteNote(text), null, String(text));
  }
});

test("a placeholder is angle-bracket text that opens at a letter or digit, closes after no space and follows no word character, outside code spans", () => {
  for (const text of [
    "raised <n>",
    "hash <64 hex>",
    "<raised>/<confirmed>",
    "rejected <id: evidence | none>",
    "`ok` then <n>",
    "(<n>)",
  ]) {
    assert.notEqual(unfilledPlaceholder(text), null, text);
  }

  assert.equal(unfilledPlaceholder("<raised>/<confirmed>"), "<raised>");

  for (const text of [
    "Map<string, T> keeps order",
    "took <4 ms and >3 runs",
    "a < b and c > d",
    "rejected `<id: evidence | none>`",
    "see `<n>` and `<64 hex>`",
    "<>",
    "< n>",
    "<n >",
    "<-- arrow",
    "",
  ]) {
    assert.equal(unfilledPlaceholder(text), null, text);
  }
});

test("an external skipped lite note is a lite key with a mode=skipped field, whatever its case", () => {
  const key = "fix-review-lite:plan-a:1:1";

  assert.equal(isExternalSkippedNote(key, `mode=skipped; hash=${HASH}`), true);
  assert.equal(isExternalSkippedNote(key, "x; MODE = Skipped; y"), true);
  assert.equal(
    isExternalSkippedNote(key, `mode=reviewed; hash=${HASH}`),
    false
  );
  assert.equal(isExternalSkippedNote(key, undefined), false);
  assert.equal(
    isExternalSkippedNote("note:other", "mode=skipped; hash=x"),
    false
  );
});

const glance = (text: string) => `## At a Glance\n${text}\n`;

const CRITERIA = "## Success Criteria\n- [SC1] Works (REQ-1 · check)\n\n";

const CONSTRAINTS =
  "## Agent Details\n\n<details>\n<summary>Worker constraints, automated tests & design traceability</summary>\n\n### Constraints\n- Keep `Case`.\n\n### Checks & Seams\n- `npm test`\n\n</details>\n\n";

const TASKS = "## Proposed Changes\n### T1 — Work\n- Purpose: keep work.\n\n";

const PLAN = `# Work\n\n> **Risk:** low — fixture\n\n${glance("- Glance.")}## Background\nWhy.\n\n${TASKS}${CRITERIA}${CONSTRAINTS}## Out of Scope\n- None.\n`;

const planChange = (from: string, to: string) =>
  skipBlockers("plan", PLAN, PLAN.replace(from, to));

test("plan skip comparison allows At a Glance, Background and whitespace edits only", () => {
  assert.deepEqual(planChange("- Glance.", "- Other.\n- More."), []);
  assert.deepEqual(planChange("Why.", "Because.\n\nTwo."), []);
  assert.deepEqual(planChange("- Keep `Case`.", "- Keep `Case`.  "), []);
  assert.deepEqual(planChange("## Background\nWhy.\n\n", ""), []);
  assert.deepEqual(planChange("`npm test`", "`npm run t`"), [
    "## Agent Details",
  ]);
  assert.deepEqual(planChange("- [SC1] Works", "- [SC1] Works\n- [SC2] New"), [
    "## Success Criteria",
  ]);
  assert.deepEqual(planChange("`Case`", "`case`"), ["## Agent Details"]);
  assert.deepEqual(planChange("`Case`", "Case"), ["## Agent Details"]);
  assert.deepEqual(planChange("# Work", "# Other"), ["(preamble)"]);
  assert.deepEqual(planChange("> **Risk:** low", "> **Risk:** high"), [
    "(preamble)",
  ]);
  assert.deepEqual(
    planChange("- Purpose: keep work.", "- Purpose: drop work."),
    ["## Proposed Changes"]
  );
  assert.deepEqual(planChange("Keep `Case`.\n", "Keep `Case`.\n\n"), [
    "## Agent Details",
  ]);
  assert.deepEqual(
    planChange("## Out of Scope", "## Extra\n- x\n\n## Out of Scope"),
    ["## Out of Scope", "## Extra"]
  );
});

test("plan skip comparison keeps every whitespace run but trailing, so a marker-gap or dedent edit blocks", () => {
  assert.deepEqual(planChange("- [SC1] Works", "-  [SC1] Works"), [
    "## Success Criteria",
  ]);
  assert.deepEqual(planChange("- `npm test`", "  - `npm test`"), [
    "## Agent Details",
  ]);
  assert.deepEqual(planChange("- Keep `Case`.", "-  Keep `Case`."), [
    "## Agent Details",
  ]);
  assert.deepEqual(planChange("- `npm test`", "- `npm test`\t "), []);
});

test("plan skip comparison names both places of a moved section", () => {
  const swapped = PLAN.replace(
    `${CRITERIA}${CONSTRAINTS}`,
    `${CONSTRAINTS}${CRITERIA}`
  );

  assert.deepEqual(skipBlockers("plan", PLAN, swapped), [
    "## Success Criteria",
    "## Agent Details",
  ]);
});

const DESIGN = [
  "# Design",
  "",
  glance("- Box."),
  "## Approach",
  "- Plain.",
  "",
  "## Increment Details",
  "### I01",
  "- I01 works.",
  "- Grounding leads: ask `x`.",
  "<details>",
  "- Increment contract: `a`",
  "</details>",
  "",
  "## Final Integration",
  "- Grounding leads: not an increment.",
  "",
].join("\n");

const designChange = (from: string, to: string) =>
  skipBlockers("design", DESIGN, DESIGN.replace(from, to));

test("design skip comparison allows At a Glance and increment Grounding leads only", () => {
  assert.deepEqual(designChange("- Box.", "- Other."), []);
  assert.deepEqual(designChange("- Grounding leads: ask `x`.\n", ""), []);
  assert.deepEqual(
    designChange(
      "- Grounding leads: ask `x`.",
      "- Grounding leads: new\n- Grounding leads: two"
    ),
    []
  );
  assert.deepEqual(
    designChange("- Increment contract: `a`", "- Increment contract: `b`"),
    ["## Increment Details"]
  );
  assert.deepEqual(designChange("- Plain.", "- Changed."), ["## Approach"]);
  assert.deepEqual(
    designChange("- Grounding leads: not", "- Grounding leads: moved"),
    ["## Final Integration"]
  );
  assert.deepEqual(
    designChange("- I01 works.", "- I01 works.\n- Grounding note: x"),
    ["## Increment Details"]
  );
});

test("a Grounding leads line with a comment marker is compared, so it cannot change the comment state of later fields", () => {
  const closed = DESIGN.replace("</details>", "</details>\n-->");

  const opened = closed.replace(
    "- Grounding leads: ask `x`.",
    "- Grounding leads: ask `x`. <!--"
  );

  assert.deepEqual(skipBlockers("design", closed, opened), [
    "## Increment Details",
  ]);
  assert.deepEqual(skipBlockers("design", opened, closed), [
    "## Increment Details",
  ]);
});

const fenced = (lead: string) =>
  DESIGN.replace(
    "- Grounding leads: ask `x`.",
    `\`\`\`\n- Grounding leads: ${lead}\n\`\`\``
  );

test("a Grounding leads line inside a fenced block of Increment Details is no allowlisted line", () => {
  assert.deepEqual(skipBlockers("design", fenced("a"), fenced("b")), [
    "## Increment Details",
  ]);
});

test("a code or sync note round-trips its commits from skeleton to parser, with free text after them", () => {
  const commits = ["a".repeat(40), "b".repeat(64)];

  for (const kind of ["code", "sync"] as const) {
    const { text } = liteNoteSkeleton(kind, "k", undefined, commits).data;

    assert.deepEqual(parseCommitNote(text), { kind, commits }, text);
    assert.deepEqual(
      parseCommitNote(`${text}; raised 0;\nmode inline`),
      { kind, commits },
      text
    );
  }
});

test("a note without commits, with a malformed list or with a placeholder names no commit", () => {
  const oid = "a".repeat(40);

  for (const text of [
    "kind code",
    "kind code; checked",
    "kind code; commits=",
    `kind code; commits=${oid},`,
    `kind code; commits=${oid}, ${oid}`,
    `kind code; commits=${oid.slice(1)}`,
    `kind code; commits=${oid.toUpperCase()}`,
    `kind plan; commits=${oid}`,
    "kind sync; commits=<oid>",
    `kind sync; commits=${oid}; raised <n>`,
    `commits=${oid}`,
    undefined,
  ]) {
    assert.equal(parseCommitNote(text), null, String(text));
  }
});
