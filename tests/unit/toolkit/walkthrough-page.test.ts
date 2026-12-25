import assert from "node:assert/strict";
import { test } from "node:test";

import type { ClaimRow } from "../../../skills/dispatch/scripts/toolkit/claim-table.ts";
import type { CoverageState } from "../../../skills/dispatch/scripts/toolkit/coverage.ts";
import type { DeliveredFile } from "../../../skills/dispatch/scripts/toolkit/delivered-diff.ts";
import {
  renderHtml,
  visibleText,
} from "../../../skills/dispatch/scripts/toolkit/domain/html.ts";
import type { Story } from "../../../skills/dispatch/scripts/toolkit/domain/story.ts";
import type { ProofView } from "../../../skills/dispatch/scripts/toolkit/proof-view.ts";
import {
  FILE_DIFF_BYTES,
  IMAGE_BYTES,
  PAGE_DIFF_BYTES,
  PAGE_IMAGE_BYTES,
  walkthroughPage,
} from "../../../skills/dispatch/scripts/toolkit/walkthrough-page.ts";
import type { WalkthroughView } from "../../../skills/dispatch/scripts/toolkit/walkthrough-page.ts";

const textFile = (path: string, body = "@@ -1 +1 @@\n-old\n+new") => ({
  path,
  action: "changed" as const,
  kind: "text" as const,
  added: 1,
  removed: 1,
  hunks: [{ header: "", body }],
});

const idea = (title: string, ref = "A1"): Story["ideas"][number] => ({
  title,
  before: "It failed.",
  after: "It works.",
  code: [{ path: "src/a.ts", lines: "1", note: "The new line" }],
  proof: [{ refs: [ref], text: `Proof of ${title}` }],
});

const story = (overrides: Partial<Story> = {}): Story => ({
  title: "Reviews can run again",
  outcome: "An extra review now runs.",
  why: { text: "Users could not ask twice." },
  ideas: [idea("The cap warns")],
  risks: [{ text: "A repeat run costs money.", effect: "It is paid." }],
  undo: { text: "Revert one commit." },
  checks: [{ title: "Run tests", why: "They pass.", run: "npm test" }],
  ...overrides,
});

const claim = (
  id: string,
  grade: ClaimRow["grade"],
  extra: Partial<ClaimRow> = {}
): ClaimRow => ({
  id,
  req: "REQ-1",
  claim: `claim ${id}`,
  grade,
  cycle: 1,
  evidence: [],
  source: [],
  ...extra,
});

const proof = (overrides: Partial<ProofView> = {}): ProofView => ({
  outcome: "proved",
  cycle: 1,
  head: "a".repeat(40),
  reason: "done",
  reports: [],
  rechecks: [],
  artifacts: [],
  rows: [claim("A1", "tested")],
  limits: [],
  concerns: [],
  warnings: [],
  cycles: [],
  laterNoOps: [],
  fixes: [],
  ...overrides,
});

const view = (overrides: Partial<WalkthroughView> = {}): WalkthroughView => ({
  planTitle: "Plan title",
  repositoryRoot: "/work/repo",
  session: "/work/repo/.scratch/session",
  branch: "main",
  noop: false,
  commits: ["1234567890abcdef"],
  updates: [],
  followUpOpen: false,
  diffRange: { base: "base123", commit: "head456" },
  risk: { tier: "med", reason: "A shared rule changes." },
  story: story(),
  storyProblems: [],
  files: [textFile("src/a.ts")],
  shared: [],
  scope: { testPaths: [], pinned: [], declared: [] },
  criteria: [],
  proof: proof(),
  proofFinal: true,
  screenshots: new Map(),
  openEscalations: [],
  findings: [],
  reviewsUnreadable: false,
  reviewFixes: [],
  unplanned: [],
  edits: [],
  deviations: [],
  deferred: [],
  ...overrides,
});

const seen = (overrides: Partial<WalkthroughView> = {}) =>
  visibleText(walkthroughPage(view(overrides)));

const html = (overrides: Partial<WalkthroughView> = {}) =>
  renderHtml(walkthroughPage(view(overrides)));

const assertOrder = (text: string, parts: readonly string[]) => {
  let from = 0;

  for (const part of parts) {
    const at = text.indexOf(part, from);

    assert.notEqual(at, -1, `missing or out of order: ${part}`);
    from = at + part.length;
  }
};

test("the page shows its parts in the reader's order", () => {
  assertOrder(seen(), [
    "Reviews can run again",
    "An extra review now runs.",
    "Commit 1234567890ab on main",
    "No open blockers",
    "Medium risk",
    "1 tested, 0 only read, 0 not proved",
    "Why this change",
    "What changed",
    "What could still go wrong",
    "A repeat run costs money.",
    "To undo it",
    "Check it yourself",
    "Full detail",
    "All 1 changed file",
  ]);
});

test("only a file that other commits also changed carries the mark", () => {
  const files = [textFile("src/a.ts"), textFile("src/b.ts")];
  const mark = "Other commits also changed this file";

  assert.ok(!html({ files }).includes(mark));

  const text = html({ files, shared: ["src/b.ts"] });
  assert.equal(text.split(mark).length, 2);
  assertOrder(text, ["src/a.ts", "src/b.ts", mark]);
});

const openCases: [string, Partial<WalkthroughView>, string][] = [
  [
    "an open decision",
    { openEscalations: [{ summary: "Pick a cap" }] },
    "Open decision: Pick a cap",
  ],
  [
    "an open finding",
    {
      findings: [
        { summary: "Lost data", severity: "MUST", ruling: null, rationale: "" },
      ],
    },
    "Open review finding: Lost data",
  ],
  [
    "an unconfirmed rejection of a serious finding",
    {
      findings: [
        {
          summary: "Race",
          severity: "MUST",
          ruling: "rejected",
          rationale: "no",
        },
      ],
    },
    "has not confirmed: Race",
  ],
  [
    "a failed claim",
    { proof: proof({ rows: [claim("A1", "failed")] }) },
    "Failed: claim A1",
  ],
  [
    "a missing criterion",
    {
      criteria: [
        { criterion: "SC1", state: "missing", title: "Totals add up" },
      ],
    },
    "Missing proof: Totals add up",
  ],
  [
    "unreadable review records",
    { reviewsUnreadable: true },
    "review records cannot be read",
  ],
  [
    "unreadable review coverage",
    { coverage: { state: "unreadable", message: "bad" } },
    "review records cannot be read",
  ],
];

for (const [name, overrides, line] of openCases) {
  test(`${name} needs a decision and has its own line`, () => {
    const text = seen(overrides);

    assert.match(text, /Needs your decision \(1\)/u);
    assert.ok(text.includes(line), text);
  });
}

test("a settled or confirmed finding blocks nothing", () => {
  const text = seen({
    findings: [
      { summary: "a", severity: "MUST", ruling: "accepted", rationale: "" },
      {
        summary: "b",
        severity: "MUST",
        ruling: "rejected",
        rationale: "",
        confirmed: true,
      },
      { summary: "c", severity: "SHOULD", ruling: "rejected", rationale: "" },
    ],
  });

  assert.match(text, /No open blockers/u);
});

const coverage: CoverageState = {
  state: "readable",
  targets: ["codex[1]"],
  completed: [],
  open: ["codex[1]"],
  reran: [],
  overridden: [],
  coverageRounds: [],
  freeUsed: false,
  unusedGrant: false,
  incomplete: null,
  decision: "user",
};

const badNews: [string, Partial<WalkthroughView>, string][] = [
  [
    "an unproved claim",
    { proof: proof({ rows: [claim("A1", "not proved")] }) },
    "Not proved: claim A1",
  ],
  [
    "an authored risk",
    {
      story: story({
        risks: [{ text: "Slow on big repos.", effect: "Waits." }],
      }),
    },
    "Slow on big repos.",
  ],
  [
    "an unanswered concern",
    {
      proof: proof({
        concerns: [
          {
            id: "C1",
            cycle: 1,
            questions: "Is the cache safe?",
            evidence: "e",
            alternative: "a",
          },
        ],
      }),
    },
    "Is the cache safe?",
  ],
  [
    "an open re-check",
    {
      proof: proof({
        rechecks: [{ cycle: 1, head: "x", reason: "rebased" }],
      }),
    },
    "still owed: rebased",
  ],
  [
    "an unaddressed late fix",
    {
      proof: proof({
        fixes: [
          { commit: "c".repeat(40), reason: "typo", state: "unaddressed" },
        ],
      }),
    },
    "not covered by any verification: typo",
  ],
  ["proof that is not final", { proofFinal: false }, "not final"],
  [
    "a decision that the user put off",
    { deferred: ["raise the limit"] },
    "[+] 1 problem put off",
  ],
  [
    "a deferred finding",
    {
      findings: [
        {
          summary: "a",
          severity: "SHOULD",
          ruling: "deferred",
          rationale: "",
        },
      ],
    },
    "[+] 1 problem put off",
  ],
  [
    "a waived command",
    {
      criteria: [
        {
          criterion: "contract",
          state: "waived",
          title: "",
          waived: [{ command: "npm test", seq: 1, reason: "flaky" }],
        },
      ],
    },
    "[+] 1 waived check",
  ],
  [
    "a recorded limit",
    { proof: proof({ limits: [{ cycle: 1, text: "no Mac" }] }) },
    "[+] 1 recorded limit",
  ],
  [
    "a proof warning",
    { proof: proof({ warnings: ["gap"] }) },
    "[+] 1 proof warning",
  ],
  ["reduced review coverage", { coverage }, "[+] 1 gap in review coverage"],
  ["an unplanned file", { unplanned: ["x.ts"] }, "[+] 1 unplanned file"],
  [
    "an unreviewed fix",
    {
      reviewFixes: [
        { commit: "d".repeat(40), reason: "r", status: "not verified" },
      ],
    },
    "[+] 1 unreviewed fix",
  ],
];

for (const [name, overrides, line] of badNews) {
  test(`${name} is visible without a click`, () => {
    const text = seen(overrides);

    assert.ok(text.includes(line), text);
    assert.match(text, /No open blockers/u);
  });
}

test("a gap wording shows in place of the recorded claim, which stays one click away", () => {
  const overrides = {
    proof: proof({ rows: [claim("A1", "not proved")] }),
    story: story({ gaps: [{ ref: "A1", text: "Never tried on a phone." }] }),
  };

  const text = seen(overrides);

  assert.ok(text.includes("Not proved: Never tried on a phone."), text);
  assert.ok(!text.includes("claim A1"), text);
  assert.ok(html(overrides).includes("claim A1"));
});

test("a proof line takes its label from the records, the weakest one first", () => {
  const rows = [
    claim("T", "observed"),
    claim("I", "inspected"),
    claim("N", "not proved"),
    claim("F", "failed"),
  ];

  const criteria: WalkthroughView["criteria"] = [
    { criterion: "SC1", state: "manual", title: "m" },
    { criterion: "SC2", state: "waived", title: "w", reason: "no device" },
    { criterion: "SC3", state: "verified", title: "v" },
  ];

  const cases: [string[], string][] = [
    [["T"], "Tested"],
    [["SC3"], "Tested"],
    [["SC1", "T"], "Confirmed by the user"],
    [["I", "SC1"], "Read only"],
    [["SC2", "I"], "Waived by the user"],
    [["N", "SC2"], "Not proved"],
    [["F", "N"], "Failed"],
    [["gone"], "Not proved"],
  ];

  for (const [refs, label] of cases) {
    const text = seen({
      proof: proof({ rows }),
      criteria,
      story: story({
        ideas: [{ ...idea("x"), proof: [{ refs, text: "the line" }] }],
      }),
    });

    assert.ok(text.includes(`${label}the line`), `${refs.join(",")}: ${text}`);
  }

  assert.ok(
    seen({
      proof: proof({ rows }),
      criteria,
      story: story({
        ideas: [{ ...idea("x"), proof: [{ refs: ["SC2"], text: "the line" }] }],
      }),
    }).includes("the line (Reason for the waiver: no device)")
  );
});

test("counts use criteria when the verification holds no claim", () => {
  const text = seen({
    proof: proof({ rows: [] }),
    criteria: [
      { criterion: "SC1", state: "verified", title: "a" },
      { criterion: "SC2", state: "inspected", title: "b" },
      { criterion: "contract", state: "verified", title: "" },
    ],
  });

  assert.match(text, /1 tested, 1 only read, 0 not proved/u);
  assert.match(text, /of 2 acceptance checks/u);
});

test("further ideas show their title and hold their content in a fold", () => {
  const overrides = {
    story: story({ ideas: ["a", "b", "c", "d"].map((name) => idea(name)) }),
  };

  const text = seen(overrides);

  assert.ok(text.includes("3. c"), text);
  assert.ok(text.includes("[+] 4. d"), text);
  assert.ok(!text.includes("Proof of d"), text);
  assert.ok(html(overrides).includes("Proof of d"));
});

test("an excerpt shows the cited rows and links to the diff of its file", () => {
  const page = html();
  const anchor = /href="#(?<id>f-\d+)">a\.ts/u.exec(page)?.groups?.["id"];

  assert.ok(anchor !== undefined, page);
  assert.ok(page.includes(`id="${anchor}"`));
  assert.ok(page.includes(">+new<"));
});

test("a page without a story says so and keeps the rest", () => {
  const text = seen({ story: null });

  assert.ok(text.includes("Plan title"));
  assert.ok(text.includes("written explanation of this change is missing"));
  assert.ok(text.includes("All 1 changed file"));

  const invalid = seen({
    story: null,
    storyProblems: [{ part: "title", message: "is blank" }],
  });

  assert.ok(invalid.includes("title: is blank"), invalid);
});

test("delivery state is said", () => {
  assert.ok(
    seen({ commits: [] }).includes("This change is not delivered yet.")
  );

  const noop = seen({ noop: true, files: [], story: null });

  assert.ok(noop.includes("already held this change"), noop);
  assert.ok(noop.includes("0 files changed"), noop);
  assert.ok(!noop.includes("not delivered"), noop);
});

const A = "a".repeat(40);
const B = "b".repeat(40);
const C = "c".repeat(40);
const [a, b, c] = [A, B, C].map((commit) => commit.slice(0, 12));

test("a page without an update has no list of updates and no revert command", () => {
  const text = seen();

  assert.ok(!text.includes("Updated since the first version"), text);
  assert.ok(!text.includes("git revert"), text);
});

test("each update shows its line and commits, and one command undoes every commit", () => {
  const text = seen({
    story: story({ updates: ["Totals add up.", "Names sort."] }),
    commits: [A, B, C],
    updates: [[B, C], [B]],
  });

  assertOrder(text, [
    `Commits ${a}, ${b}, ${c} on main`,
    "Updated since the first version",
    "Totals add up.",
    `Commits ${b}, ${c}`,
    "Names sort.",
    `Commit ${b}`,
    "No open blockers",
    "To undo it",
    "Revert one commit.",
    `git revert ${c} ${b} ${a}`,
  ]);
  assert.ok(!text.includes("not delivered"), text);
});

test("an open update is marked as not delivered, also without its line", () => {
  const alert = "The latest update is not delivered yet.";

  const open = seen({
    story: story({ updates: ["Totals add up.", "Names sort."] }),
    commits: [A, B],
    updates: [[B], []],
    followUpOpen: true,
  });

  assertOrder(open, [
    `Commits ${a}, ${b} on main`,
    alert,
    "Totals add up.",
    `Commit ${b}`,
    "Names sort.",
    "Not delivered yet",
  ]);
  assert.ok(!open.includes("This change is not delivered yet."), open);

  const unwritten = seen({
    story: null,
    commits: [A, B],
    updates: [[B]],
    followUpOpen: true,
  });

  assertOrder(unwritten, [
    alert,
    "No description yet",
    `Commit ${b}; the rest is not delivered yet`,
    `git revert ${b} ${a}`,
  ]);
});

const bodyOfSize = (bytes: number) =>
  `@@ -0,0 +1 @@\n+${"x".repeat(bytes - "@@ -0,0 +1 @@\n+".length)}`;

test("a diff over the file or page limit shows its counts and the Git command", () => {
  const atLimit = html({
    files: [textFile("src/a.ts", bodyOfSize(FILE_DIFF_BYTES))],
  });

  assert.ok(!atLimit.includes("git diff base123"));

  const over = html({
    files: [textFile("src/a.ts", bodyOfSize(FILE_DIFF_BYTES + 1))],
  });

  assert.ok(over.includes("git diff base123 head456 -- &quot;src/a.ts&quot;"));

  const fitting = PAGE_DIFF_BYTES / FILE_DIFF_BYTES;

  const files = Array.from({ length: fitting + 1 }, (_, at) =>
    textFile(`src/f${at}.ts`, bodyOfSize(FILE_DIFF_BYTES))
  );

  const page = html({ files, story: null });

  assert.ok(page.includes(`-- &quot;src/f${fitting}.ts&quot;`));
  assert.ok(!page.includes(`-- &quot;src/f${fitting - 1}.ts&quot;`));
});

test("files that hold no diff to show list what they are", () => {
  const files: DeliveredFile[] = [
    {
      path: "logo.png",
      action: "added",
      kind: "binary",
      added: null,
      removed: null,
      bytes: 42,
      hunks: [],
    },
    { ...textFile("lock.json"), kind: "generated", hunks: [] },
  ];

  const page = html({ files, story: null });

  assert.ok(page.includes("Binary file, 42 bytes"));
  assert.ok(page.includes("Generated file: line counts only"));
});

test("screenshots embed within the limits and are named when left out", () => {
  const entries = ["ok", "big", "gone", "a", "b", "c", "d"].map(
    (name) => `shots/${name}.png`
  );

  const screenshots = new Map<string, Uint8Array | null>(
    entries.map((entry) => [entry, new Uint8Array(IMAGE_BYTES)])
  );

  screenshots.set("shots/ok.png", new Uint8Array([1, 2, 3]));
  screenshots.set("shots/big.png", new Uint8Array(IMAGE_BYTES + 1));
  screenshots.set("shots/gone.png", null);

  const page = html({
    proof: proof({
      rows: [
        claim("A1", "tested", {
          evidence: [...entries, "https://ci.example/run", "log.txt"],
        }),
      ],
    }),
    screenshots,
  });

  assert.ok(page.includes('src="data:image/png;base64,AQID"'));
  assert.ok(page.includes("Screenshot big.png left out"));
  assert.ok(page.includes("Screenshot gone.png left out"));
  // Three full-size images fit beside the small one; the fourth does not.
  assert.equal(PAGE_IMAGE_BYTES / IMAGE_BYTES, 4);
  assert.ok(page.includes("Screenshot d.png left out"));
  assert.ok(!page.includes("Screenshot c.png left out"));
  assert.ok(page.includes("https://ci.example/run"));
  assert.ok(!page.includes("log.txt"));
});

test("the page holds no script, no outside link and no session data", () => {
  const root = "C:\\Users\\Ann Lee\\repo";
  const session = `${root}\\.scratch\\dispatch\\run-1`;
  const hash = "f".repeat(64);
  const quote = "please ship it now";

  const planted = [
    "<script>alert(1)</script>",
    '<a href="https://evil.example">x</a>',
    `${session}\\verification\\notes.txt`,
    ".scratch/dispatch/run-1/state.json",
    ".state/reviews/code/round.json",
    "verification/1/probe.mjs",
    "D:\\secret\\key.pem",
    "\\\\fileserver\\share\\plan.doc",
    "/home/ann/private.txt",
    "~/dotfiles/token",
    "/tmp/run/out.log",
    hash,
  ];

  const s = `${root}\\src\\a.ts /api/users ${planted.join(" ")}`;
  const detail = { label: s, text: s };

  const overrides: Partial<WalkthroughView> = {
    planTitle: s,
    repositoryRoot: root,
    session,
    branch: s,
    risk: { tier: "high", reason: s },
    story: {
      title: s,
      outcome: s,
      why: { text: s, detail },
      flow: { before: [s], after: [s] },
      ideas: [
        {
          title: s,
          before: s,
          after: s,
          code: [{ path: "src/a.ts", lines: "1", note: s }],
          proof: [{ refs: ["A1"], text: s }],
          detail,
        },
      ],
      risks: [{ text: s, effect: s, detail }],
      undo: { text: s, detail },
      gaps: [{ ref: "A2", text: s }],
      checks: [
        { title: s, why: s, run: s, detail },
        { title: s, why: s, path: s },
      ],
    },
    proof: proof({
      rows: [
        claim("A1", "tested", {
          claim: s,
          action: s,
          observed: s,
          source: [s],
          evidence: [`${session}\\log.txt`],
        }),
        claim("A2", "not proved", { claim: s, reason: s }),
      ],
      limits: [{ cycle: 1, text: s }],
      warnings: [s],
    }),
    criteria: [
      {
        criterion: "SC1",
        state: "waived",
        title: s,
        reason: s,
        quote,
        waived: [{ command: s, seq: 1, quote, reason: s }],
      },
    ],
    openEscalations: [{ summary: s }],
    findings: [{ summary: s, severity: "MUST", ruling: null, rationale: s }],
    coverage: {
      ...coverage,
      overridden: [{ slot: s, quote, seq: 1 }],
    },
    reviewFixes: [{ commit: "e".repeat(40), reason: s, status: s }],
    unplanned: [s],
    edits: [{ artifact: s, class: s, rationale: s }],
    deviations: [s],
    deferred: [s],
  };

  const page = html(overrides);

  assert.ok(!page.includes("<script"));

  for (const match of page.matchAll(/ (?:href|src)="(?<target>[^"]*)"/gu)) {
    assert.match(match.groups?.["target"] ?? "", /^(?:#|data:)/u);
  }

  for (const leak of [
    quote,
    hash,
    "Ann Lee",
    "run-1",
    "secret",
    "fileserver",
    "private.txt",
    "dotfiles",
    "out.log",
    "round.json",
    "probe.mjs",
    "A1",
    "SC1",
  ]) {
    assert.ok(!page.includes(leak), leak);
  }

  assert.ok(page.includes("src\\a.ts /api/users"));
});

test("a repository path keeps its folders, whatever the repository root and its own names are", () => {
  const files = [
    "packages/app/src/x.ts",
    "app/(shop)/home/page.tsx",
    "app/[lang]/home/page.tsx",
    "src/verification/1/x.ts",
    "docs/.state/y.md",
  ];

  const page = html({
    repositoryRoot: "/app",
    session: "/app/.scratch/session",
    unplanned: [...files, "/app/src/y.ts"],
  });

  for (const file of [...files, "src/y.ts"]) {
    assert.ok(page.includes(`<li>${file}</li>`), file);
  }
});

test("the Git command names a file without shell or pathspec characters", () => {
  const specs = {
    "routes/$slug.tsx": ":(glob)routes/?slug.tsx",
    "app/[lang]/page.tsx": ":(glob)app/?lang?/page.tsx",
    "docs/a';echo x;b.md": ":(glob)docs/a??echo?x?b.md",
    "docs/a\u2019.md": ":(glob)docs/a???.md",
  };

  for (const [file, spec] of Object.entries(specs)) {
    const page = html({
      files: [textFile(file, bodyOfSize(FILE_DIFF_BYTES + 1))],
      story: null,
    });

    assert.ok(page.includes(`-- &quot;${spec}&quot;`), file);
  }
});

test("diff text stays as it is", () => {
  const body = `@@ -1 +1 @@\n-x\n+/home/ann/kept <b> ${"a".repeat(64)}`;
  const page = html({ files: [textFile("src/a.ts", body)] });

  assert.ok(page.includes(`/home/ann/kept &lt;b&gt; ${"a".repeat(64)}`));
});

test("a finding that was rated down says so, and an inspected check keeps its evidence", () => {
  const page = html({
    findings: [
      {
        summary: "a",
        severity: "SHOULD",
        ruling: "rejected",
        rationale: "",
        downgradedFrom: "MUST",
      },
    ],
    criteria: [
      {
        criterion: "SC1",
        state: "inspected",
        title: "t",
        evidence: "read the parser",
      },
    ],
  });

  assert.match(page, /Moderate, rated down from serious, rejected/u);
  assert.match(page, /read the parser/u);
});
