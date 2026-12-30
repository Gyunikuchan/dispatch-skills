import assert from "node:assert/strict";
import { test } from "node:test";

import type { DeliveredFile } from "../../../../skills/dispatch/scripts/toolkit/domain/patch.ts";
import {
  checkStory,
  STORY_WORD_LIMIT,
  UPDATE_WORD_LIMIT,
} from "../../../../skills/dispatch/scripts/toolkit/domain/story.ts";
import type {
  Story,
  StoryFacts,
} from "../../../../skills/dispatch/scripts/toolkit/domain/story.ts";
import { defined } from "../../../helpers/guards.ts";

const long = Array.from({ length: 30 }, (_, index) => `+line ${index}`);

const gone = Array.from({ length: 30 }, (_, index) => `-gone ${index}`);

const textFile: DeliveredFile = {
  path: "src/a.ts",
  action: "changed",
  kind: "text",
  added: 31,
  removed: 31,
  hunks: [
    { header: "", body: "@@ -1,3 +1,3 @@\n same\n-old\n+new\n same" },
    { header: "", body: ["@@ -9,0 +10,30 @@", ...long].join("\n") },
    {
      header: "",
      body: ["@@ -50,32 +90,2 @@", " x", ...gone, " y"].join("\n"),
    },
  ],
};

const binary: DeliveredFile = {
  path: "img.png",
  action: "added",
  kind: "binary",
  added: null,
  removed: null,
  bytes: 3,
  hunks: [],
};

const facts: StoryFacts = {
  files: [textFile, binary],
  claims: [
    { id: "A1.1", claim: "Totals add up" },
    {
      id: "A1.2",
      claim: "See REQ-1",
      action: "ran undo",
      observed: "files back",
    },
    { id: "A1.3", claim: "Meets 1:V1 of T7" },
  ],
  criteria: [
    { criterion: "SC1", state: "verified" },
    { criterion: "SC2", state: "missing" },
  ],
  ids: ["T7", "A1.1"],
  followUps: 0,
  testFiles: [],
  followUpTests: [],
};

const idea = () => ({
  title: "An idea",
  before: "Old way",
  after: "New way",
  code: [{ path: "src/a.ts", lines: "1-2" }],
  proof: [{ refs: ["A1.1"], text: "It works" }],
});

const story = (): Story => ({
  title: "A title",
  outcome: "An outcome.",
  why: { text: "A reason" },
  ideas: [idea()],
  risks: [{ text: "A risk", effect: "An effect" }],
  undo: { text: "Revert it" },
  gaps: [{ ref: "SC2", text: "Not yet proved" }],
  checks: [{ title: "Try", why: "To see", run: "npm test" }],
});

const problemsOf = (value: unknown, given: StoryFacts = facts) => {
  const result = checkStory(
    typeof value === "string" ? value : JSON.stringify(value),
    given
  );

  return "problems" in result ? result.problems.map(({ part }) => part) : [];
};

const edited = (edit: (draft: Story) => void) => {
  const draft = story();
  edit(draft);

  return draft;
};

const withCode = (code: Story["ideas"][number]["code"]) =>
  edited((draft) => {
    draft.ideas = [{ ...idea(), code }];
  });

const words = (count: number) => "word ".repeat(count).trim();

// Every shown word of the valid story but the outcome.
const OTHER_WORDS = 26;

test("a story that follows every rule is returned as written", () => {
  assert.deepEqual(checkStory(JSON.stringify(story()), facts), {
    story: story(),
  });
});

/** The valid story, grown to show `count + 18` words. */
const sized = (count: number) =>
  edited((draft) => {
    draft.outcome = words(count - OTHER_WORDS);
    draft.why.detail = { label: "More", text: words(STORY_WORD_LIMIT) };

    // The label above and the fourth title add two words; the rest of that idea is folded.
    draft.ideas = [idea(), idea(), idea(), idea()];
    Object.assign(draft.ideas[3] ?? {}, {
      title: "Fourth",
      before: words(STORY_WORD_LIMIT),
    });
  });

const checked = (value: unknown) => checkStory(JSON.stringify(value), facts);

test("only the words that show before the reader expands anything count, and an excess is a notice", () => {
  // Ideas two and three show eight words each.
  assert.equal(checked(sized(STORY_WORD_LIMIT - 18)).notice, undefined);

  const over = sized(STORY_WORD_LIMIT - 17);
  const result = checked(over);
  assert.deepEqual("story" in result && result.story, over);
  assert.match(defined(result.notice), /\b501\b.*\b500\b/u);

  // A broken rule still refuses the story, beside the notice.
  const broken = checked({ ...over, title: "Meets REQ-1" });
  assert.ok("problems" in broken);
  assert.notEqual(broken.notice, undefined);
});

test("each broken rule is refused at the part to fix", () => {
  const cases: [string, unknown, string[]][] = [
    ["invalid JSON", "{", ["story"]],
    ["unknown key", { ...story(), extra: 1 }, ["story"]],
    ["missing part", { ...story(), undo: undefined }, ["story"]],
    [
      "internal IDs",
      edited((draft) => {
        draft.title = "Meets REQ-1";
        draft.outcome = "Follows DEC-2 and AD-003";
        draft.why = {
          text: "For SC4",
          detail: { label: "R1-F001", text: "Task T7 and claim A1.1" },
        };
      }),
      ["title", "outcome", "why.text", "why.detail.label", "why.detail.text"],
    ],
    [
      "no code and no proof",
      edited((draft) => {
        draft.ideas = [{ ...idea(), code: [], proof: [] }];
      }),
      ["ideas[0].code", "ideas[0].proof"],
    ],
    [
      "a file outside the diff",
      withCode([{ path: "src/b.ts", lines: "1" }]),
      ["ideas[0].code[0].path"],
    ],
    [
      "lines outside every hunk",
      withCode([{ path: "src/a.ts", lines: "4" }]),
      ["ideas[0].code[0].lines"],
    ],
    [
      "lines across two hunks",
      withCode([{ path: "src/a.ts", lines: "3-10" }]),
      ["ideas[0].code[0].lines"],
    ],
    [
      "no changed line",
      withCode([{ path: "src/a.ts", lines: "1" }]),
      ["ideas[0].code[0].lines"],
    ],
    [
      "too many lines",
      withCode([{ path: "src/a.ts", lines: "10-35" }]),
      ["ideas[0].code[0].lines"],
    ],
    [
      "too many removed lines between the cited ones",
      withCode([{ path: "src/a.ts", lines: "90-91" }]),
      ["ideas[0].code[0].lines"],
    ],
    [
      "lines left out of a shown diff",
      withCode([{ path: "src/a.ts" }]),
      ["ideas[0].code[0].lines"],
    ],
    [
      "lines of a file whose diff is not shown",
      withCode([{ path: "img.png", lines: "1" }]),
      ["ideas[0].code[0].lines"],
    ],
    [
      "a missing criterion and an unknown ref as proof",
      edited((draft) => {
        draft.ideas = [
          { ...idea(), proof: [{ refs: ["SC2", "A9.9"], text: "Trust me" }] },
        ];
      }),
      ["ideas[0].proof[0].refs[0]", "ideas[0].proof[0].refs[1]"],
    ],
    [
      "both run and path",
      edited((draft) => {
        draft.checks = [{ title: "a", why: "b", run: "c", path: "img.png" }];
      }),
      ["checks[0]"],
    ],
    [
      "too many checks",
      edited((draft) => {
        const [first] = draft.checks;
        draft.checks = first ? [first, first, first, first] : [];
      }),
      ["checks"],
    ],
  ];

  for (const [name, value, parts] of cases) {
    assert.deepEqual(problemsOf(value), parts, name);
  }
});

test("each follow-up needs one line in plain words, which stays out of the story's word limit", () => {
  const full = words(UPDATE_WORD_LIMIT);

  const cases: [string, unknown, number, string[]][] = [
    ["no line and no follow-up", undefined, 0, []],
    ["a line for each", [full, full], 2, []],
    ["no line", undefined, 1, ["updates"]],
    ["one line too few", ["One"], 2, ["updates"]],
    ["a line without a follow-up", ["One"], 0, ["updates"]],
    ["no list", "One", 1, ["updates"]],
    ["a blank line", [" "], 1, ["updates[0]"]],
    ["a long line", ["One", `${full} more`], 2, ["updates[1]"]],
    ["an internal ID", ["Meets REQ-1"], 1, ["updates[0]"]],
  ];

  for (const [name, updates, followUps, parts] of cases) {
    assert.deepEqual(
      problemsOf(
        { ...sized(STORY_WORD_LIMIT - 18), updates },
        { ...facts, followUps }
      ),
      parts,
      name
    );
  }
});

/** The valid story with one diagram at the top and in its idea. */
const withDiagrams = (diagram: unknown) => ({
  ...story(),
  diagram,
  ideas: [{ ...idea(), diagram }],
});

test("a diagram takes 1 to 4 rows of 1 to 5 steps, and a step 1 to 3 parts", () => {
  const row = {
    name: "Now",
    steps: ["a", "b", "c", "d", ["+ e", "- f", "--g"]],
  };

  assert.deepEqual(problemsOf(withDiagrams([row, row, row, row])), []);

  const cases: [string, unknown, string][] = [
    ["no row", [], ""],
    ["five rows", [row, row, row, row, row], ""],
    ["no step", [{ steps: [] }], "[0].steps"],
    ["six steps", [{ steps: ["a", "b", "c", "d", "e", "f"] }], "[0].steps"],
    ["no part", [{ steps: [[]] }], "[0].steps[0]"],
    ["four parts", [{ steps: [["a", "b", "c", "d"]] }], "[0].steps[0]"],
    ["a mark alone", [{ steps: ["+ "] }], "[0].steps[0]"],
    ["a list in a list", [{ steps: [[["a"]]] }], "[0].steps[0][0]"],
    ["an internal ID", [{ steps: [["a", "- T7"]] }], "[0].steps[0][1]"],
    ["an internal ID as name", [{ name: "REQ-1", steps: ["a"] }], "[0].name"],
  ];

  for (const [name, diagram, part] of cases) {
    assert.deepEqual(
      problemsOf(withDiagrams(diagram)),
      [`diagram${part}`, `ideas[0].diagram${part}`],
      name
    );
  }
});

test("a story with flow is refused once, and the message names diagram", () => {
  const result = checked({
    ...story(),
    flow: { before: ["a"], after: ["b"] },
  });

  assert.ok("problems" in result);
  assert.deepEqual(
    result.problems.map(({ part }) => part),
    ["flow"]
  );
  assert.match(defined(result.problems[0]).message, /"diagram"/u);
});

test("diagram words count without their marks, except in a folded idea", () => {
  const diagram = [{ name: "Now", steps: [["+ one", "- two"]] }];

  // Three more words take the story from two below the limit to one above it.
  const shown = sized(STORY_WORD_LIMIT - 20);
  shown.diagram = diagram;
  assert.match(defined(checked(shown).notice), /\b501\b/u);

  const folded = sized(STORY_WORD_LIMIT - 20);
  Object.assign(folded.ideas[3] ?? {}, { diagram });
  assert.equal(checked(folded).notice, undefined);
});

test("a citation may name the old side, a whole excerpt, or a file without a shown diff", () => {
  for (const code of [
    [{ path: "src/a.ts", lines: "2", side: "old" as const }],
    [{ path: "src/a.ts", lines: "10-34" }],
    [{ path: "img.png" }],
  ]) {
    assert.deepEqual(problemsOf(withCode(code)), [], JSON.stringify(code));
  }
});

test("an idea needs no citation when nothing was delivered", () => {
  assert.deepEqual(problemsOf(withCode([]), { ...facts, files: [] }), []);
});

test("without a diff only the form of the story is judged", () => {
  const unknown = edited((draft) => {
    draft.ideas = [
      {
        ...idea(),
        code: [{ path: "gone.ts", lines: "900" }],
        proof: [{ refs: ["A9.9"], text: "It works" }],
      },
    ];
    draft.title = "Meets REQ-1";
  });

  assert.deepEqual(problemsOf(unknown, { ...facts, files: null }), ["title"]);
});

test("a proof line may leave its text to the records, unless their words name an internal ID", () => {
  const cited = (ref: string, text?: string) =>
    edited((draft) => {
      draft.ideas = [
        {
          ...idea(),
          proof: [{ refs: [ref], ...(text !== undefined && { text }) }],
        },
      ];
    });

  // The page prints what was tried and seen, so the ID in this claim never shows.
  for (const value of [
    cited("A1.1"),
    cited("A1.2"),
    cited("A1.3", "It works"),
  ]) {
    assert.deepEqual(problemsOf(value), []);
  }

  assert.deepEqual(problemsOf(cited("A1.3")), ["ideas[0].proof[0]"]);

  // Recorded words stay out of the word limit.
  const long = edited((draft) => {
    Object.assign(draft, sized(STORY_WORD_LIMIT - 18));
    draft.ideas = draft.ideas.map((item) => ({
      ...item,
      proof: [{ refs: ["A1.1"] }],
    }));
  });

  assert.equal(checked(long).notice, undefined);
  assert.deepEqual(problemsOf(long), []);

  // An issue or concern ID of the run is internal too.
  assert.deepEqual(
    problemsOf(cited("A1.1", "Fixed 2:V1 and C4"), {
      ...facts,
      ids: ["C4"],
    }),
    ["ideas[0].proof[0].text"]
  );
});

const runChecks = (...commands: string[]) =>
  commands.map((command) => ({ title: "Try", why: "To see", run: command }));

test("a test file of a follow-up that the story's file-naming commands miss gets a notice", () => {
  const old = "tests/old.test.ts";
  const added = "tests/new/added.test.ts";

  const noticeOf = (
    checks: Story["checks"],
    followUpTests: readonly string[] = [added]
  ) =>
    checkStory(
      JSON.stringify(
        edited((draft) => {
          draft.checks = checks;
        })
      ),
      { ...facts, testFiles: [old, ...followUpTests], followUpTests }
    );

  const stale = noticeOf(runChecks(`node --test ${old}`));
  assert.ok("story" in stale);
  assert.ok(defined(stale.notice).includes(added));

  const silent = [
    runChecks("npm test"),
    runChecks("go test ./..."),
    runChecks("pytest"),
    runChecks("node --test other/else.test.ts"),
    runChecks(`node --test ${old} ${added}`),
    runChecks(`node --test ${old}`, 'pytest "tests\\new\\added.test.ts::case"'),
    runChecks(`node --test ./${old}:12 tests/new/`),
    runChecks(`node --test ${old} tests/**/*.test.ts`),
    [
      ...runChecks(`node --test ${old}`),
      { title: "Read", why: "To see", path: added },
    ],
  ];

  for (const checks of silent) {
    assert.equal(noticeOf(checks).notice, undefined, JSON.stringify(checks));
  }

  // A folder that holds a test of the work names it; the rest of a long list is a count.
  const many = [1, 2, 3, 4, 5].map((n) => `spec/${n}.test.ts`);
  const { notice } = noticeOf(runChecks("node --test tests/"), many);
  assert.match(defined(notice), /spec\/3\.test\.ts and 2 more/u);
  assert.ok(!defined(notice).includes("spec/4"));
});
