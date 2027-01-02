import assert from "node:assert/strict";
import { test } from "node:test";

import type { CoverageState } from "../../../skills/dispatch/scripts/toolkit/coverage.ts";
import {
  renderHtml,
  visibleText,
} from "../../../skills/dispatch/scripts/toolkit/domain/html.ts";
import type {
  HtmlElement,
  HtmlNode,
} from "../../../skills/dispatch/scripts/toolkit/domain/html.ts";
import type { DeliveredFile } from "../../../skills/dispatch/scripts/toolkit/domain/patch.ts";
import type { Story } from "../../../skills/dispatch/scripts/toolkit/domain/story.ts";
import type { ClaimRow } from "../../../skills/dispatch/scripts/toolkit/domain/types.ts";
import type { ProofView } from "../../../skills/dispatch/scripts/toolkit/proof-view.ts";
import { measuredSections } from "../../../skills/dispatch/scripts/toolkit/walkthrough-measured.ts";
import {
  coldReadPage,
  FILE_DIFF_BYTES,
  IMAGE_BYTES,
  PAGE_DIFF_BYTES,
  PAGE_IMAGE_BYTES,
  walkthroughPage,
} from "../../../skills/dispatch/scripts/toolkit/walkthrough-page.ts";
import type { WalkthroughView } from "../../../skills/dispatch/scripts/toolkit/walkthrough-page.ts";
import { WALKTHROUGH_CSS } from "../../../skills/dispatch/scripts/toolkit/walkthrough-style.ts";
import { jpegBytes, pngBytes } from "../../helpers/image-bytes.ts";
import { EMPTY_RUN } from "../../helpers/run-facts.ts";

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
  artifacts: [],
  rows: [claim("A1", "tested")],
  limits: [],
  concerns: [],
  cycles: [],
  laterNoOps: [],
  ...overrides,
});

const FULL_COVERAGE: CoverageState = {
  state: "readable",
  open: [],
  reran: [],
  overridden: [],
  freeUsed: false,
  unusedGrant: false,
  incomplete: null,
  decision: "none",
};

const coverage: CoverageState = {
  ...FULL_COVERAGE,
  open: ["codex[1]"],
  decision: "user",
};

type Finding = WalkthroughView["findings"][number];

/** A test names only what it is about; the rest places the finding in the one round of `view`. */
type Overrides = Omit<Partial<WalkthroughView>, "findings"> & {
  findings?: readonly (Omit<Finding, "review" | "round"> &
    Partial<Pick<Finding, "review" | "round">>)[];
};

const view = ({
  findings = [],
  ...overrides
}: Overrides = {}): WalkthroughView => ({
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
  completedRounds: [{ review: "code-integration", round: 1 }],
  findings: findings.map((finding) => ({
    review: "code-integration",
    round: 1,
    ...finding,
  })),
  owedRechecks: [],
  uncoveredFixes: [],
  coverage: FULL_COVERAGE,
  reviewsUnreadable: false,
  reviewFixes: [],
  unplanned: [],
  edits: [],
  deviations: [],
  deferred: [],
  ids: [],
  taskGroups: [],
  reviewRounds: 1,
  ...overrides,
});

const seen = (overrides: Overrides = {}) =>
  visibleText(walkthroughPage(view(overrides)));

const html = (overrides: Overrides = {}) =>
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
    "1 claim checked",
    "No code findings",
    "Medium risk",
    "Nothing unsettled",
    "Why this change",
    "What changed",
    // The user guide names this heading.
    "What could still go wrong",
    "Medium risk: A shared rule changes.",
    "A repeat run costs money.",
    "To undo it",
    "Check it yourself",
    "Full detail",
    "All 1 changed file",
  ]);
});

test("a diagram draws its rows, names and side-by-side parts, and explains only the marks it uses", () => {
  const drawn = story({
    diagram: [
      { name: "Before", steps: ["Review ends", "- Asking is refused"] },
      {
        steps: ["Run --flag", ["Old result stays", "+ A round starts"], "Done"],
      },
    ],
    ideas: [{ ...idea("The cap warns"), diagram: [{ steps: ["+ Warns"] }] }],
  });

  const page = html({ story: drawn });
  const read = visibleText(coldReadPage(view({ story: drawn })));

  assert.match(page, /<div class="dg lab" style="--cols:3">/u);
  assert.match(page, /<li><div>Old result stays<\/div><div class="new">/u);

  // The diagram of the change opens its section; the one of an idea follows its before and after.
  assertOrder(read, [
    "What changed",
    "Before\nReview ends\nProblem or removed: Asking is refused\n",
    "Run --flag\nOld result stays\nNew or changed: A round starts\nDone\n",
    "New or changed\nProblem or removed\n",
    "1. The cap warns",
    "It works.\nNew or changed: Warns\nNew or changed\n",
  ]);
  assert.equal(read.split("Problem or removed").length, 3);

  const plain = html({ story: story({ diagram: [{ steps: ["One"] }] }) });

  assert.match(plain, /<div class="dg" style="--cols:1">/u);
  assert.doesNotMatch(plain, /New or changed|Problem or removed/u);
});

const spendPage = (model: string) =>
  renderHtml(
    walkthroughPage(
      view(),
      measuredSections({
        pricer: undefined,
        runs: [
          {
            ...EMPTY_RUN,
            collection: { ...EMPTY_RUN.collection, completed: 1 },
            hostUsages: [
              {
                platform: "claude",
                rows: [
                  {
                    stage: "plan",
                    role: "host",
                    model,
                    effort: null,
                    input: 1,
                    output: 1,
                  },
                ],
              },
            ],
          },
        ],
      }).sections
    )
  );

test("the cost section stands after the full detail, without scripts, links or private paths", () => {
  const page = spendPage("D:\\secret\\model");

  assertOrder(page, ["Check it yourself", "Full detail", "Cost and time"]);
  assert.ok(page.includes("Costliest agents"));
  assert.ok(!page.includes("<script"));
  assert.ok(!page.includes("secret"), "the model name is cleaned");

  for (const match of page.matchAll(/ (?:href|src)="(?<target>[^"]*)"/gu)) {
    assert.match(match.groups?.["target"] ?? "", /^(?:#|data:)/u);
  }
});

test("the reviews section follows cost and time, and reviewer names stay out of the cold read", () => {
  const finding = {
    integration: true,
    summary: "The retry never stops.",
    severity: "SHOULD",
    ruling: "accepted" as const,
    rationale: "",
  };

  const named = view({
    findings: [{ ...finding, reviewers: ["alpha-model", "beta-model"] }],
  });

  const page = renderHtml(
    walkthroughPage(named, measuredSections({ failure: "" }).sections)
  );

  assertOrder(page, [
    "Check it yourself",
    "Full detail",
    'id="all-findings"',
    "Found by alpha-model, beta-model",
    "Cost and time",
    "<h2>Reviews</h2>",
  ]);
  assert.ok(!visibleText(coldReadPage(named)).includes("alpha-model"));
});

test("only a file that other commits also changed carries the mark", () => {
  const files = [textFile("src/a.ts"), textFile("src/b.ts")];
  const mark = "Other commits also changed this file";

  assert.ok(!html({ files }).includes(mark));

  const text = html({ files, shared: ["src/b.ts"] });
  assert.equal(text.split(mark).length, 2);
  assertOrder(text, ["<b>a.ts</b>", "<b>b.ts</b>", mark]);
});

const FLAG = "Worth special attention";
const PROBLEM = "Review found a problem here: ";

const accepted = (overrides: Partial<Finding> = {}) => ({
  integration: true,
  summary: "The retry never stops.",
  severity: "SHOULD",
  ruling: "accepted" as const,
  rationale: "",
  locus: "src/b.ts:L3",
  ...overrides,
});

const twoFiles = [textFile("src/a.ts"), textFile("src/b.ts")];

/** The paths of the rows that carry the flag. */
const flaggedRows = (overrides: Overrides) =>
  elementsOf(walkthroughPage(view({ files: twoFiles, ...overrides })))
    .filter((node) => node.attributes["class"] === "path")
    .map((node) => visibleText(node))
    .filter((text) => text.startsWith(FLAG))
    .map((text) => text.slice(FLAG.length).trim());

test("an accepted or deferred, serious or moderate integration finding at a line flags its file", () => {
  for (const finding of [
    accepted(),
    accepted({ severity: "MUST", ruling: "deferred" }),
    accepted({ locus: "src\\b.ts:L3" }),
  ]) {
    assert.deepEqual(flaggedRows({ findings: [finding] }), ["src/b.ts"]);
  }

  for (const finding of [
    accepted({ severity: "CONSIDER" }),
    accepted({ severity: "CONSIDER", downgradedFrom: "SHOULD" }),
    accepted({ ruling: "rejected" }),
    accepted({ ruling: "duplicate" }),
    accepted({ ruling: null }),
    accepted({ integration: false }),
    accepted({ locus: "src/b.ts" }),
    accepted({ locus: "\u00A7 src/b.ts" }),
    accepted({ locus: "src/other.ts:L3" }),
  ]) {
    assert.deepEqual(
      flaggedRows({ findings: [finding] }),
      [],
      JSON.stringify(finding)
    );
  }
});

test("a story citation flags its file only when several plan tasks group the page", () => {
  assert.deepEqual(flaggedRows({}), []);
  assert.deepEqual(
    flaggedRows({
      taskGroups: [
        { title: "Add totals", files: ["src/a.ts"] },
        { title: "Show totals", files: ["src/b.ts"] },
      ],
    }),
    ["src/a.ts"]
  );
});

test("each reason stands before the diff or under a row without one, and no line explains the flag", () => {
  assert.ok(!html({ files: twoFiles }).includes('class="flag"'));

  const page = html({
    files: twoFiles,
    taskGroups: [{ title: "Add totals", files: ["src/a.ts", "src/b.ts"] }],
    findings: [
      accepted({ locus: "src/a.ts:L1", rationale: "Runs pile up. Fixed." }),
    ],
  });

  assertOrder(page, [
    "Add totals",
    "<svg",
    "file worth special attention",
    "<svg",
    "<b>a.ts</b>",
    'id="f-0"',
    "Key file of this change",
    `${PROBLEM}Runs pile up.</p>`,
    'class="diff"',
  ]);
  assert.match(page, /in reading order<\/summary><div class="nest"><details/u);
  assert.ok(!page.includes("<script"));

  const flat = html({
    files: [
      {
        path: "src/b.ts",
        action: "added",
        kind: "binary",
        added: 0,
        removed: 0,
        hunks: [],
      },
    ],
    findings: [accepted()],
  });

  assertOrder(flat, ['class="flat"', "<b>b.ts</b>", `${PROBLEM}The retry`]);
});

test("a closed task group gives the number of its flagged files", () => {
  const overrides = {
    files: twoFiles,
    taskGroups: [{ title: "Add totals", files: ["src/a.ts", "src/b.ts"] }],
  };

  assertOrder(seen({ ...overrides, findings: [accepted()] }), [
    "[+] Add totals 2 files  2 files worth special attention +2 −2",
  ]);
  assertOrder(seen({ ...overrides, story: null }), [
    "[+] Add totals 2 files +2 −2",
  ]);
});

const openCases: [string, Overrides, string][] = [
  [
    "an open decision",
    { openEscalations: [{ summary: "Pick a cap" }] },
    "Open decision: Pick a cap",
  ],
  [
    "an open finding",
    {
      findings: [
        {
          integration: true,
          summary: "Lost data",
          severity: "MUST",
          ruling: null,
          rationale: "",
        },
      ],
    },
    "Open review finding: Lost data",
  ],
  [
    "an unconfirmed rejection of a serious finding",
    {
      findings: [
        {
          integration: true,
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
    "so their result is unknown",
  ],
  [
    "unreadable review coverage",
    { coverage: { state: "unreadable", message: "bad" } },
    "so their result is unknown",
  ],
];

for (const [name, overrides, line] of openCases) {
  test(`${name} needs a decision and has its own line`, () => {
    const text = seen(overrides);

    assert.match(text, /Needs your decision \(1\)/u);
    assert.match(text, /1 thing to know/u);
    assert.equal(text.split(line).length, 2, text);
  });
}

test("a settled or confirmed finding blocks nothing", () => {
  const text = seen({
    findings: [
      {
        integration: true,
        summary: "a",
        severity: "MUST",
        ruling: "accepted",
        rationale: "",
      },
      {
        integration: true,
        summary: "b",
        severity: "MUST",
        ruling: "rejected",
        rationale: "",
        confirmed: true,
      },
      {
        integration: true,
        summary: "c",
        severity: "SHOULD",
        ruling: "rejected",
        rationale: "",
      },
    ],
  });

  assert.match(text, /No open blockers/u);
});

const badNews: [string, Overrides, string][] = [
  [
    "an unproved claim",
    { proof: proof({ rows: [claim("A1", "not proved")] }) },
    "Not proved: claim A1",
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
      proof: proof(),
      owedRechecks: ["rebased"],
    },
    "still owed: rebased",
  ],
  [
    "an unaddressed late fix",
    {
      proof: proof(),
      uncoveredFixes: [{ commit: "c".repeat(40), reason: "typo" }],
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
          integration: true,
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
  ["reduced review coverage", { coverage }, "[+] 1 gap in review coverage"],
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

test("an authored risk is visible and is no unsettled item", () => {
  const text = seen({
    story: story({ risks: [{ text: "Slow on big repos.", effect: "Waits." }] }),
  });

  assert.ok(text.includes("Slow on big repos."), text);
  assert.match(text, /Nothing unsettled/u);
});

for (const [name, overrides, line] of badNews) {
  test(`${name} is visible without a click`, () => {
    const text = seen(overrides);

    assert.ok(text.includes(line), text);
    assert.match(text, /No open blockers/u);
    assert.match(text, /\b1 thing to know/u);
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
    [["T"], "Tried live"],
    [["SC3"], "Automated test"],
    [["SC1", "T"], "Confirmed by the user"],
    [["SC1", "SC3"], "Automated test"],
    [["I", "SC1"], "Read, not run"],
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

    assert.ok(text.includes(`${label} the line`), `${refs.join(",")}: ${text}`);
  }

  assert.ok(
    seen({
      proof: proof({ rows }),
      criteria,
      story: story({
        ideas: [{ ...idea("x"), proof: [{ refs: ["SC2"], text: "the line" }] }],
      }),
    }).includes("the line\nReason for the waiver: no device")
  );
});

/** The title and line of each cell of the top box. */
const statusCells = (overrides: Overrides) =>
  [
    ...html(overrides).matchAll(
      /<div(?: class="ask")?><b>(?<title>.*?)<\/b> (?:<span class="proofbar" aria-hidden="true">(?:<i [^>]*><\/i>)+<\/span>)?<span>(?<line>.*?)<\/span><\/div>/gu
    ),
  ].map(({ groups }) => [
    groups?.["title"]?.replaceAll(/<[^>]*>/gu, ""),
    groups?.["line"],
  ]);

const reviewFinding = (ruling: Finding["ruling"]): Overrides => ({
  findings: [
    {
      integration: true,
      summary: "a",
      severity: "SHOULD",
      ruling,
      rationale: "",
    },
  ],
});

const fault = (overrides: Partial<Finding> = {}) => ({
  integration: false,
  summary: "The fault.",
  severity: "SHOULD",
  ruling: "rejected" as const,
  rationale: "",
  ...overrides,
});

const link = (text: string) => `<a href="#wrong">${text}</a>`;

const boxCases: [string, Overrides, number, string, string][] = [
  [
    "nothing open",
    {},
    0,
    "No open blockers",
    "No open decision, open finding, failed claim or check without a result.",
  ],
  [
    "an open finding",
    reviewFinding(null),
    0,
    "Needs your decision (1)",
    "Each item is listed under the risks.",
  ],
  [
    "claims that all count",
    {
      proof: proof({
        rows: [
          claim("A1", "observed"),
          claim("A2", "observed"),
          claim("A3", "tested"),
        ],
      }),
    },
    1,
    "3 claims checked",
    "2 tried live, 1 shown by an automated test.",
  ],
  [
    "claims of which some do not count",
    {
      proof: proof({
        rows: [
          claim("A1", "observed"),
          claim("A2", "inspected"),
          claim("A3", "not proved"),
          claim("A4", "failed"),
        ],
      }),
    },
    1,
    "2 of 4 claims checked",
    "1 tried live, 1 read but not run, 1 not proved, 1 failed.",
  ],
  [
    "acceptance checks that all count",
    {
      proof: proof({ rows: [] }),
      criteria: [
        { criterion: "SC1", state: "manual", title: "a" },
        { criterion: "SC2", state: "inspected", title: "b" },
        { criterion: "contract", state: "verified", title: "" },
      ],
    },
    1,
    "2 acceptance checks done",
    "1 confirmed by the user, 1 read but not run. Nothing was tried live.",
  ],
  [
    "a waived and a missing acceptance check",
    {
      proof: proof({ rows: [] }),
      criteria: [
        { criterion: "SC1", state: "verified", title: "a" },
        { criterion: "SC2", state: "waived", title: "b" },
        { criterion: "SC3", state: "missing", title: "c" },
      ],
    },
    1,
    "1 of 3 acceptance checks done",
    "1 shown by an automated test, 1 waived by the user, 1 not proved. Nothing was tried live.",
  ],
  [
    "no record at all",
    { proof: proof({ rows: [] }) },
    1,
    "No checks recorded",
    "No claim and no acceptance check is recorded.",
  ],
  [
    "a review without findings",
    { reviewRounds: 2 },
    2,
    "No code findings",
    "2 rounds by AI agents.",
  ],
  [
    "a review with a settled finding",
    reviewFinding("accepted"),
    2,
    "1 code finding, none open",
    "1 round by AI agents.",
  ],
  [
    "a review of the integration and of a task",
    {
      reviewRounds: 3,
      findings: [true, false].map((integration) => ({
        integration,
        summary: String(integration),
        severity: "SHOULD",
        ruling: null,
        rationale: "",
      })),
    },
    2,
    "1 code finding, 1 open",
    "3 rounds by AI agents.",
  ],
  [
    "no review",
    { reviewRounds: 0 },
    2,
    "No code review",
    "No independent review ran.",
  ],
  [
    "plan findings beside the code review",
    {
      findings: ["plan-work", "plan-work", "code-integration"].map((review) =>
        fault({ review, integration: review === "code-integration" })
      ),
    },
    2,
    "1 code finding, none open",
    "1 round by AI agents, plus 2 findings in plan review.",
  ],
  [
    "design findings only",
    { findings: [fault({ review: "design-work" })] },
    2,
    "No code findings",
    "1 round by AI agents, plus 1 finding in design review.",
  ],
  [
    "design and plan findings",
    {
      findings: ["plan-work", "design-work", "design-work"].map((review) =>
        fault({ review })
      ),
    },
    2,
    "No code findings",
    "1 round by AI agents, plus 3 findings in design and plan review.",
  ],
  [
    "plan findings without a code review",
    {
      reviewRounds: 0,
      findings: ["plan-work", "plan-work"].map((review) => fault({ review })),
    },
    2,
    "No code review",
    "2 findings in plan review.",
  ],
  [
    "unreadable review records",
    { reviewsUnreadable: true },
    2,
    "Code review unknown",
    "The review records cannot be read.",
  ],
  ["nothing unsettled", {}, 3, "Medium risk", link("Nothing unsettled")],
  [
    "things to know",
    { deferred: ["a", "b"] },
    3,
    "Medium risk",
    link("2 things to know"),
  ],
];

for (const [name, overrides, at, title, line] of boxCases) {
  test(`the top box states ${name}`, () => {
    const cells = statusCells(overrides);

    assert.equal(cells.length, 4);
    assert.deepEqual(cells[at], [title, line]);
  });
}

/** The class and share of each part of the proof bar. */
const barParts = (overrides: Overrides) =>
  [
    ...(
      /<span class="proofbar" aria-hidden="true">(?<parts>.*?)<\/span>/u.exec(
        html(overrides)
      )?.groups?.["parts"] ?? ""
    ).matchAll(/<i class="(?<css>\w+)" style="flex:(?<share>\d+)">/gu),
  ].map(({ groups }) => `${groups?.["css"]} ${groups?.["share"]}`);

test("the proof bar splits the claims or checks by the strength of their proof", () => {
  assert.deepEqual(
    barParts({
      proof: proof({
        rows: [
          claim("A1", "failed"),
          claim("A2", "inspected"),
          claim("A3", "tested"),
          claim("A4", "observed"),
          claim("A5", "not proved"),
        ],
      }),
    }),
    ["live 1", "test 1", "read 1", "unproved 2"]
  );
  assert.deepEqual(
    barParts({
      proof: proof({ rows: [] }),
      criteria: [
        { criterion: "SC1", state: "manual", title: "a" },
        { criterion: "SC2", state: "waived", title: "b" },
        { criterion: "SC3", state: "missing", title: "c" },
      ],
    }),
    ["live 1", "unproved 2"]
  );
  assert.ok(!html({ proof: proof({ rows: [] }) }).includes('class="proofbar"'));
});

test("AI agents are named only for a review that ran", () => {
  assert.equal(seen().split("AI agents").length, 2);
  assert.ok(!seen({ reviewRounds: 0 }).includes("AI agents"));
  assert.ok(!seen({ reviewsUnreadable: true }).includes("AI agents"));
});

test("a risk without a recorded reason says so above the risks", () => {
  assert.ok(
    seen({ risk: { tier: "high", reason: null } }).includes(
      "What could still go wrong\nHigh risk: No reason recorded."
    )
  );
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

test("a file diff and an excerpt mark the same changed words", () => {
  const body = "@@ -1 +1 @@\n-the old value\n+the new value";
  const page = html({ files: [textFile("src/a.ts", body)] });
  // The excerpt cites line 1 of the new side, which leaves out the removed row.
  const added = '<span class="l add">+the <mark>new</mark> value</span>';

  assert.equal(page.split(added).length - 1, 2, page);
  assert.ok(page.includes("-the <mark>old</mark> value"), page);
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

test("screenshots embed within the limits, and a line says why one is left out", () => {
  // Beside the small image, one full-size image fewer than the page limit holds still fits.
  const full = Array.from(
    { length: PAGE_IMAGE_BYTES / IMAGE_BYTES },
    (_unused, at) => `full-${at}`
  );

  const entries = ["ok", "big", "gone", ...full].map(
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

  const left = (reason: string) =>
    page.split(`Screenshot left out: ${reason}.`).length - 1;

  assert.equal(left("it is too large to include"), 1);
  assert.equal(left("the file could not be read"), 1);
  assert.equal(
    left("the screenshots before it use all the room for images"),
    1
  );
  assert.ok(!page.includes(".png"));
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

  const overrides: Overrides = {
    planTitle: s,
    repositoryRoot: root,
    session,
    branch: s,
    risk: { tier: "high", reason: s },
    story: {
      title: s,
      outcome: s,
      why: { text: s, detail },
      diagram: [{ name: s, steps: [s, [`+ ${s}`, `- ${s}`]] }],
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
    findings: [
      {
        integration: true,
        summary: s,
        severity: "MUST",
        ruling: null,
        rationale: s,
      },
    ],
    coverage: {
      ...coverage,
      overridden: [{ slot: s, quote, seq: 1 }],
    },
    reviewFixes: [
      { commit: "e".repeat(40), reason: s, status: "not verified" },
    ],
    reviewRounds: 0,
    unplanned: [s],
    edits: [{ artifact: s, class: s, rationale: s }],
    deviations: [s],
    deferred: [s],
    ids: ["A1", "A2"],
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
        integration: true,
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

  assert.match(
    page,
    /Moderate, rated down from serious<\/span> <span class="chip">Rejected</u
  );
  assert.match(page, /read the parser/u);
});

test("each record that an idea cites prints what was tried and seen, else its claim", () => {
  const rows = [
    claim("A1", "observed", { action: "ran undo", observed: "files back" }),
    claim("A2", "tested"),
  ];

  const text = seen({
    proof: proof({ rows }),
    criteria: [{ criterion: "SC1", state: "manual", title: "Totals add up" }],
    story: story({
      ideas: [{ ...idea("x"), proof: [{ refs: ["A1", "A2", "SC1"] }] }],
    }),
  });

  assertOrder(text, [
    "Tried live files back\nHow: ran undo",
    "Automated test claim A2",
    "Confirmed by the user Totals add up",
  ]);
  assert.ok(!text.includes("claim A1"), text);
  assert.ok(!text.includes("Nothing was tried live."), text);
});

test("an image shows once, beside its claim in the citing idea, and cited images take the budget first", () => {
  const rows = [
    claim("A2", "observed", {
      evidence: ["shots/u1.png", "shots/u2.png", "shots/u3.png"],
    }),
    claim("A1", "observed", {
      evidence: ["shots/cited.png", "shots/more.png"],
    }),
    claim("A3", "observed", { evidence: ["shots/cited.png"] }),
  ];

  const screenshots = new Map(
    rows
      .flatMap((row) => row.evidence)
      .map((entry) => [entry, new Uint8Array(IMAGE_BYTES)])
  );

  const page = html({
    proof: proof({ rows }),
    screenshots,
    story: story({
      ideas: [idea("first"), idea("second")],
    }),
  });

  assert.equal(page.split("<img").length - 1, PAGE_IMAGE_BYTES / IMAGE_BYTES);
  assertOrder(page, [
    "Proof of first",
    '<img alt="claim A1"',
    '<img alt="claim A1"',
    "<figcaption>claim A1</figcaption>",
    "Proof of second",
    "What could still go wrong",
    '<img alt="claim A2"',
    '<img alt="claim A2"',
    "Screenshot left out",
  ]);
});

test("screenshots of a claim share one caption per text, each as its image's alternative", () => {
  const shots = ["a", "b", "c", "d", "gone"].map((name) => `shots/${name}.png`);

  const rows = [
    claim("A1", "observed", {
      evidence: shots,
      captions: {
        "shots/a.png": "wide",
        "shots/b.png": "phone",
        "shots/c.png": "wide",
      },
    }),
    claim("A2", "observed", {
      evidence: ["shots/e.png", "shots/f.png", "shots/g.png"],
    }),
  ];

  const screenshots = new Map(
    rows
      .flatMap((row) => row.evidence)
      .flatMap((entry) =>
        entry === "shots/gone.png"
          ? []
          : [[entry, new Uint8Array([1])] as const]
      )
  );

  const page = html({ proof: proof({ rows }), screenshots });

  const figures = [...page.matchAll(/<figure>(?<inside>.*?)<\/figure>/gu)].map(
    ({ groups }) =>
      [
        ...(groups?.["inside"] ?? "").matchAll(
          /<img alt="(?<alt>[^"]*)"|<figcaption>(?<caption>[^<]*)/gu
        ),
      ].map((part) => part.groups?.["alt"] ?? `= ${part.groups?.["caption"]}`)
  );

  assert.deepEqual(figures, [
    ["wide", "wide", "= wide"],
    ["phone", "= phone"],
    ["claim A1", "= claim A1"],
    ["claim A2", "claim A2", "claim A2", "= claim A2"],
  ]);
  assertOrder(page, [
    "<figcaption>claim A1</figcaption>",
    "Screenshot left out: the file could not be read.",
  ]);
});

test("each screenshot stands once in a closed popover that named buttons open and close", () => {
  const evidence = ["shots/a.png", "shots/b.png"];
  const rows = [claim("A1", "observed", { evidence })];

  const screenshots = new Map(
    evidence.map((entry, at) => [entry, new Uint8Array([at])])
  );

  const overrides = { proof: proof({ rows }), screenshots };
  const page = html(overrides);

  const shots = [
    ...page.matchAll(
      /<div class="viewer" id="(?<id>[^"]+)" popover><img alt="(?<alt>[^"]*)" src="(?<src>[^"]*)"><button type="button" class="close" popovertarget="(?<close>[^"]+)" popovertargetaction="hide" aria-label="Close" autofocus><\/button><\/div><button type="button" class="enlarge" popovertarget="(?<open>[^"]+)" aria-label="(?<name>[^"]*)">/gu
    ),
  ].map(({ groups }) => ({ ...groups }));

  assert.deepEqual(
    shots,
    ["AA==", "AQ=="].map((data, at) => ({
      id: `shot-${at + 1}`,
      alt: "claim A1",
      src: `data:image/png;base64,${data}`,
      close: `shot-${at + 1}`,
      open: `shot-${at + 1}`,
      name: `Enlarge screenshot ${at + 1}: claim A1`,
    }))
  );
  assert.equal(page.split("<img").length - 1, shots.length);
  assert.ok(!page.includes("<script"));
  assert.ok(
    page.includes(
      `content="default-src 'none'; style-src 'unsafe-inline'; img-src data:"`
    )
  );
  assert.doesNotMatch(
    visibleText(coldReadPage(view(overrides))),
    /enlarge|close|zoom/iu
  );
});

test("a screenshot is previewed whole when shrinking keeps it readable, and cut when it would not or its size is unknown", () => {
  // In the 736 px column, 560 px is 60% of 933 px.
  const cases: [string, Uint8Array, boolean][] = [
    ["png-fits", pngBytes(736, 933), true],
    ["png-tall", pngBytes(736, 934), false],
    ["png-wide", pngBytes(1472, 1866), true],
    ["png-wide-tall", pngBytes(1472, 1868), false],
    ["png-narrow-tall", pngBytes(390, 934), false],
    ["jpeg-fits", jpegBytes(736, 933), true],
    ["jpeg-tall", jpegBytes(736, 934), false],
    ["cut-short", pngBytes(100, 100).subarray(0, 20), false],
    ["other", new Uint8Array([1, 2, 3]), false],
  ];

  const rows = cases.map(([name]) =>
    claim(name, "observed", { evidence: [`shots/${name}.png`] })
  );

  const screenshots = new Map(
    cases.map(([name, bytes]) => [`shots/${name}.png`, bytes])
  );

  const page = html({ proof: proof({ rows }), screenshots });

  const marked = [
    ...page.matchAll(
      /<div class="shot(?<whole> whole)?">.*?<img alt="claim (?<name>[^"]+)"/gu
    ),
  ].map(({ groups }) => [groups?.["name"], groups?.["whole"] !== undefined]);

  assert.deepEqual(
    marked,
    cases.map(([name, , expected]) => [name, expected])
  );
});

test("a file row splits its folder from its name and keeps its text, a folder named like an ID included", () => {
  const rows = elementsOf(
    walkthroughPage(
      view({
        story: null,
        ids: ["T1"],
        files: [textFile("docs/T1/guide.md"), textFile("top.ts")],
      })
    )
  )
    .filter((node) => node.attributes["class"] === "name")
    .map((node) => renderHtml(node));

  assert.deepEqual(
    new Set(rows),
    new Set([
      '<span class="name"><span class="dir">docs/T1/</span><b>guide.md</b></span>',
      '<span class="name"><b>top.ts</b></span>',
    ])
  );
});

test("the findings title links to its list whenever the list holds a finding", () => {
  const findings = [fault({ review: "plan-work" })];

  for (const [title, overrides] of [
    ["No code findings", {}],
    [
      "Code review unknown",
      { coverage: { state: "unreadable", message: "bad" } },
    ],
  ] as const) {
    const page = html({ findings, ...overrides });

    assert.ok(page.includes(`<a href="#all-findings">${title}</a>`), title);
  }
});

test("the top box links its counts to lists that the page holds, and the cold read links neither", () => {
  const overrides = reviewFinding(null);
  const page = html(overrides);

  for (const anchor of ["all-claims", "all-findings"]) {
    assert.ok(page.includes(`<a href="#${anchor}">`), anchor);
    assert.ok(page.includes(`id="${anchor}"`), anchor);
  }

  const cold = renderHtml(coldReadPage(view(overrides)));

  assert.doesNotMatch(cold, /href="#all-/u);
  assert.ok(!html().includes('href="#all-findings"'));
});

test("only a needed decision carries the warning class", () => {
  assert.ok(
    html(reviewFinding(null)).includes(
      '<div class="ask"><b>Needs your decision (1)</b>'
    )
  );
  assert.ok(!html().includes('class="ask"'));
});

test("one checkbox switches the theme away from the system theme, with intact icons and a focus outline", () => {
  const page = html();

  const found = /<main><label class="theme">(?<inside>.*?)<\/label>/u.exec(
    page
  );

  const inside = found?.groups?.["inside"] ?? "";

  assert.ok(
    inside.startsWith(
      '<input type="checkbox" id="theme" aria-label="Switch between light and dark theme">'
    ),
    inside
  );
  assert.equal(page.split('type="checkbox"').length, 2);
  // The cleaner rewrites attribute values that look like a hash or a path.
  assert.deepEqual(
    [...inside.matchAll(/ d="(?<d>[^"]*)"/gu)].map(
      ({ groups }) => groups?.["d"]
    ),
    [
      "M21 12.8A9 9 0 1 1 11.2 3 7 7 0 0 0 21 12.8z",
      "M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4",
    ]
  );

  for (const [system, other] of [
    ["light", "dark"],
    ["dark", "light"],
  ]) {
    assert.ok(
      WALKTHROUGH_CSS.includes(
        `(prefers-color-scheme:${system}){:root:has(#theme:checked){color-scheme:${other}}`
      ),
      system
    );
  }

  assert.match(WALKTHROUGH_CSS, /\.theme:has\(:focus-visible\)\{outline:/u);
  assert.doesNotMatch(WALKTHROUGH_CSS, /content:"(?:Enlarge|Close)"/u);
});

test("print keeps the colours of bars and labels", () => {
  assert.match(
    WALKTHROUGH_CSS,
    /@media print\{:root\{[^}]*print-color-adjust:exact/u
  );
});

/** The relative luminance of the light and the dark value of a palette colour. */
const luminances = (name: string) => {
  const found = new RegExp(
    `--${name}:light-dark\\(#([0-9a-f]{3,6}),#([0-9a-f]{3,6})\\)`,
    "u"
  ).exec(WALKTHROUGH_CSS);

  assert.ok(found, name);

  return found.slice(1).map((hex) => {
    const full = hex.length === 3 ? hex.replaceAll(/./gu, "$&$&") : hex;

    const [r = 0, g = 0, b = 0] = [0, 2, 4].map((from) => {
      const value = Number.parseInt(full.slice(from, from + 2), 16) / 255;

      return value <= 0.04045
        ? value / 12.92
        : ((value + 0.055) / 1.055) ** 2.4;
    });

    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  });
};

const contrast = (a = 0, b = 0) =>
  (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);

test("text on a mark stays readable and the mark stands out from its line", () => {
  const ink = luminances("ink");

  for (const kind of ["add", "del"]) {
    const line = luminances(kind);

    for (const [theme, mark] of luminances(`${kind}-mark`).entries()) {
      assert.ok(contrast(ink[theme], mark) >= 4.5, `${kind} text ${theme}`);
      assert.ok(contrast(line[theme], mark) >= 1.25, `${kind} line ${theme}`);
    }
  }
});

test("every palette colour has a light and a dark value, and other rules take theirs from the palette", () => {
  const colour = "#(?:[0-9a-f]{6}|[0-9a-f]{3})";
  const palette = /:root\{[^}]*\}/u.exec(WALKTHROUGH_CSS)?.[0] ?? "";
  const variables = [...WALKTHROUGH_CSS.matchAll(/--[\w-]+:[^;}]+/gu)];

  const pair = new RegExp(
    `^--[\\w-]+:light-dark\\(${colour},${colour}\\)$`,
    "u"
  );

  assert.ok(variables.length > 0);

  for (const [declaration] of variables) {
    assert.match(declaration, pair);
  }

  // The translucent shadow suits both themes.
  const allowed = new Set([
    "#0003",
    "color-mix",
    "in",
    "inherit",
    "inset",
    "linear-gradient",
    "transparent",
    "dashed",
    "none",
    "repeating-linear-gradient",
    "solid",
    "srgb",
  ]);

  const others = WALKTHROUGH_CSS.replace(palette, "");

  const values = [
    ...others.matchAll(
      /(?<![\w-])(?:[\w-]*color|[\w-]*shadow|fill|stroke|(?:background|border|outline)[\w-]*):(?<value>[^;}]+)/gu
    ),
  ].map(({ groups }) => groups?.["value"] ?? "");

  const words = values.flatMap(
    (value) =>
      value
        .replaceAll(/var\(--[\w-]+\)/gu, "")
        .match(/(?<![\w.#-])(?:#\w+|[a-z][\w-]*)/giu) ?? []
  );

  // Hex and colour functions count in every property, colour names only in `values`.
  const literals =
    others.match(
      /#[0-9a-f]{3,8}(?![\w-])|\b(?:rgba?|hsla?|hwb|lab|lch|oklab|oklch)\(/giu
    ) ?? [];

  assert.ok(values.length > 0);
  assert.deepEqual(
    [...words, ...literals].filter((word) => !allowed.has(word)),
    []
  );
});

test("a settled fix or finding and an unplanned file leave the risks", () => {
  const text = seen({
    proof: proof(),
    reviewFixes: [{ commit: C, reason: "typo", status: "re-reviewed" }],
    findings: [
      {
        integration: true,
        summary: "Old fault",
        severity: "SHOULD",
        ruling: "accepted",
        rationale: "",
      },
    ],
    unplanned: ["x.ts"],
  });

  assert.match(text, /Nothing unsettled/u);

  const risks = text.slice(
    // The user guide names this heading.
    text.indexOf("What could still go wrong"),
    text.indexOf("Check it yourself")
  );

  for (const settled of ["typo", "Old fault", "x.ts"]) {
    assert.ok(!risks.includes(settled), risks);
  }
});

test("each unsettled item counts once, also when two sources name it", () => {
  const cases: Overrides[] = [
    {
      proof: proof(),
      uncoveredFixes: [{ commit: C, reason: "typo" }],
      reviewFixes: [{ commit: C, reason: "typo", status: "not verified" }],
      proofFinal: false,
    },
    {
      findings: [
        {
          integration: true,
          escalated: true,
          summary: "Race",
          severity: "MUST",
          ruling: "rejected",
          rationale: "no",
        },
      ],
    },
    {
      deferred: ["Raise the limit"],
      findings: [
        {
          integration: false,
          summary: "Raise the limit",
          severity: "SHOULD",
          ruling: "deferred",
          rationale: "",
        },
      ],
    },
    { proof: proof({ gaps: ["REQ-2", "REQ-3"] }) },
    { reviewRounds: 0 },
  ];

  for (const overrides of cases) {
    assert.match(seen(overrides), /\b1 thing to know/u);
  }
});

test("recorded text shows no internal ID, hash or session file name, while paths, commands and delivered commits stay", () => {
  const recorded =
    "REQ-1 DEC-2 SC3 R1-F001 T4 A2.1 1:V1 1:C2 C3 broke 9f8e7d6 and 1234567890ab per check.json in docs/T4.md and src/cafe1234.ts after 3000000 runs";

  const text = seen({
    ids: ["T4", "A2", "A2.1", "C3"],
    openEscalations: [{ summary: recorded }],
    proof: proof({ artifacts: ["verification/1/check.json"] }),
    story: story({
      checks: [{ title: "Run", why: "See.", run: "git show 9f8e7d6 # SC3" }],
    }),
  });

  assert.ok(
    text.includes(
      "A requirement a decision a success check a finding a task a claim a verification issue a verification question a verification question broke [hash] and 1234567890ab per [session file] in docs/T4.md and src/cafe1234.ts after 3000000 runs"
    ),
    text
  );
  assert.ok(text.includes("git show 9f8e7d6 # SC3"), text);
  assert.ok(text.includes("Commit 1234567890ab on main"), text);
});

test("several plan tasks group the files in closed folds with their counts, and code starts folded", () => {
  const files = ["src/b.ts", "src/a.ts", "src/c.ts"].map((file) =>
    textFile(file)
  );

  const overrides = {
    files,
    taskGroups: [
      { title: "Add totals", files: ["src/b.ts", "src/a.ts"] },
      { title: "Nothing delivered", files: [] },
      { title: "Other changes", files: ["src/c.ts"] },
    ],
  };

  const text = seen(overrides);

  assertOrder(text, [
    "[+] Add totals 2 files  1 file worth special attention +2 −2",
    "[+] Other changes 1 file +1 −1",
  ]);
  assert.ok(!text.includes("Nothing delivered"), text);
  assert.ok(!text.includes("src/b.ts"), text);
  assert.ok(text.includes("[+] The new line"), text);
  assert.ok(!text.includes("+new"), text);
  // The cited file leads its group, and its diff keeps the anchor that the idea links to.
  assertOrder(html(overrides), [
    "Add totals",
    'id="f-0"',
    'id="f-1"',
    "Other changes",
  ]);
});

const elementsOf = (node: HtmlNode): HtmlElement[] =>
  typeof node === "string" ? [] : [node, ...node.children.flatMap(elementsOf)];

/** What a child of a collapsible is: its text, its summary, or its `nest` body. */
const slotOf = (child: HtmlNode) => {
  if (typeof child === "string") {
    return "text";
  }

  return child.tag === "div" ? child.attributes["class"] : child.tag;
};

test("every collapsible except a file or an idea holds its opened body in one nest element", () => {
  const run = {
    ...EMPTY_RUN,
    collection: { ...EMPTY_RUN.collection, completed: 1 },
    hostUsages: [
      {
        platform: "claude",
        subagentCount: 1,
        rows: [
          {
            stage: "plan" as const,
            role: "host" as const,
            model: "alpha",
            effort: null,
            input: 1,
            output: 1,
          },
          {
            stage: "implementation" as const,
            role: "subagent" as const,
            model: "beta",
            effort: null,
            input: 2,
            output: 2,
            dispatchRole: "writer" as const,
          },
        ],
      },
    ],
  };

  const tree = walkthroughPage(
    view({
      taskGroups: [{ title: "Add totals", files: ["src/a.ts"] }],
      story: story({
        why: {
          text: "Users could not ask twice.",
          detail: { label: "More on why", text: "The cap came from a loop." },
        },
        ideas: [
          idea("One"),
          idea("Two"),
          idea("Three"),
          {
            ...idea("Four"),
            detail: { label: "More on four", text: "Extra." },
          },
        ],
      }),
    }),
    measuredSections({ pricer: undefined, runs: [run] }).sections
  );

  const details = elementsOf(tree).filter((node) => node.tag === "details");
  const kinds = new Set<string>();

  for (const node of details) {
    const kind = String(node.attributes["class"]);

    kinds.add(kind);

    if (kind === "file" || kind === "idea") {
      continue;
    }

    assert.deepEqual(node.children.map(slotOf), ["summary", "nest"], kind);
  }

  assert.deepEqual(
    [...kinds].toSorted(),
    ["code", "detail", "file", "fold", "idea", "more"],
    "every kind of collapsible is on the page"
  );
  assert.ok(
    details.some(
      (group) =>
        group.attributes["class"] === "fold" &&
        elementsOf(group).some(
          (inner) => inner !== group && inner.attributes["class"] === "fold"
        )
    ),
    "a task group sits inside a section"
  );
});

/** The elements of one class, in page order. */
const byClass = (node: HtmlNode, name: string): HtmlElement[] => {
  if (typeof node === "string") {
    return [];
  }

  const own = node.attributes["class"] === name ? [node] : [];

  return [...own, ...node.children.flatMap((child) => byClass(child, name))];
};

const roundTitles = (overrides: Overrides) =>
  [
    ...html(overrides).matchAll(
      /<details class="fold"(?<open> open)?><summary>(?<title>[^<]*, round [^<]*)<\/summary>/gu
    ),
  ].map(
    ({ groups }) =>
      `${groups?.["title"] ?? ""}${groups?.["open"] === undefined ? "" : " (open)"}`
  );

test("each completed round has its own fold, in the order of the work", () => {
  const overrides: Overrides = {
    completedRounds: [
      { review: "code-integration", round: 1, startSeq: 40 },
      { review: "code-light", round: 1, startSeq: 30 },
      { review: "code-integration", round: 2, startSeq: 50 },
      { review: "plan-work", round: 1 },
      { review: "design-work", round: 1, startSeq: 90 },
    ],
    findings: [
      fault({ review: "plan-work", severity: "CONSIDER", summary: "Low." }),
      fault({ review: "plan-work", severity: "MUST", summary: "High." }),
      fault({ review: "plan-work", severity: "SHOULD", summary: "Middle." }),
      fault({ review: "code-integration", round: 2, ruling: null }),
      fault({ review: "code-light", summary: "Other review." }),
    ],
  };

  assert.deepEqual(roundTitles(overrides), [
    "Design review, round 1 \u2014 no findings",
    "Plan review, round 1 \u2014 3 findings: 1 serious, 1 moderate, 1 minor",
    "Code review 1, round 1 \u2014 1 finding: 1 moderate",
    "Code review 2, round 1 \u2014 no findings",
    "Code review 2, round 2 \u2014 1 finding: 1 moderate (open)",
  ]);

  const page = html(overrides);

  assertOrder(page, [
    "5 findings in 5 review rounds",
    'id="all-findings"',
    "High.",
    "Middle.",
    "Low.",
    "Other review.",
  ]);
});

test("reviews of one kind without a start come last, by name", () => {
  const page = html({
    completedRounds: [
      { review: "code-b", round: 1 },
      { review: "code-a", round: 1 },
      { review: "code-z", round: 1, startSeq: 5 },
    ],
    findings: ["code-z", "code-a", "code-b"].map((review) =>
      fault({ review, summary: `From ${review}.` })
    ),
  });

  assertOrder(page, ["From code-z.", "From code-a.", "From code-b."]);
});

test("unreadable review records are said, never counted as no finding", () => {
  const text = html({ reviewsUnreadable: true, completedRounds: [] });

  assert.match(text, /id="all-findings"><p>The review records cannot be read/u);
  assert.doesNotMatch(text, /0 findings in/u);
});

test("a finding shows its labels and headline without opening anything", () => {
  const [first, second] = byClass(
    walkthroughPage(
      view({
        findings: [
          fault({
            severity: "SHOULD",
            downgradedFrom: "MUST",
            ruling: "accepted" as const,
            category: "intent",
            reviewers: ["alpha", "beta"],
            summary: "The report text. More report.",
            rationale:
              "Users of review-rules.ts in 1.2.3, e.g. Ann in the U.S. office (fig. 2), lose work. More answer.",
            locus: "src/a.ts:L12",
          }),
          fault({
            ruling: null,
            category: "brand-new",
            summary: "Is it lost? More report.",
            rationale: "",
          }),
        ],
      })
    ),
    "finding"
  );

  assert.ok(first && second);
  assert.equal(
    visibleText(first),
    [
      "Moderate, rated down from serious Accepted Spec mismatch \u00B7 Found by alpha, beta",
      "Users of review-rules.ts in 1.2.3, e.g. Ann in the U.S. office (fig. 2), lose work.",
      "[+] Details",
    ].join("\n")
  );
  assert.equal(
    visibleText(second),
    [
      "Moderate Open Other \u00B7 Reviewer not recorded",
      "Is it lost?",
      "[+] Details",
    ].join("\n")
  );
  assert.ok(
    renderHtml(first).includes(
      '<dl class="said"><dt>Reason, continued</dt><dd>More answer.</dd><dt>Problem</dt><dd>The report text. More report.</dd><dt>Where</dt><dd>src/a.ts, line 12</dd></dl>'
    )
  );
  assert.ok(
    renderHtml(second).includes(
      '<dl class="said"><dt>Problem, continued</dt><dd>More report.</dd></dl>'
    )
  );
});

test("accepted and deferred findings lead with the reason, and every other text folds once", () => {
  const rulings = [
    "accepted",
    "deferred",
    "rejected",
    "duplicate",
    null,
  ] as const;

  const entries = byClass(
    walkthroughPage(
      view({
        findings: [
          ...rulings.map((ruling) =>
            fault({
              ruling,
              summary: "Report. More.",
              rationale: ruling ? "Reason. Rest." : "",
            })
          ),
          fault({
            ruling: "accepted" as const,
            summary: "Report. More.",
            rationale: "  ",
          }),
          fault({
            ruling: "accepted" as const,
            summary: "Report.",
            rationale: "Reason.",
          }),
          fault({ ruling: null, summary: "Only.", rationale: "" }),
        ],
      })
    ),
    "finding"
  ).map((entry) => {
    const markup = renderHtml(entry);

    return [
      visibleText(entry).split("\n")[1],
      ...[
        ...markup.matchAll(/<dt>(?<label>[^<]*)<\/dt><dd>(?<text>[^<]*)</gu),
      ].map(({ groups }) => `${groups?.["label"]}: ${groups?.["text"]}`),
      markup.includes("<details"),
    ];
  });

  const fromReason = [
    "Reason.",
    "Reason, continued: Rest.",
    "Problem: Report. More.",
    true,
  ];

  const fromReport = [
    "Report.",
    "Problem, continued: More.",
    "Reason: Reason. Rest.",
    true,
  ];

  const unruled = ["Report.", "Problem, continued: More.", true];

  assert.deepEqual(entries, [
    fromReason,
    fromReason,
    fromReport,
    fromReport,
    unruled,
    unruled,
    ["Reason.", "Problem: Report.", true],
    ["Only.", false],
  ]);
});

test("a chosen fix shows under the label for its source, cleaned", () => {
  const page = html({
    repositoryRoot: "/work/repo",
    session: "/work/repo/.scratch/s1",
    ids: ["T7"],
    findings: [
      fault({
        ruling: "accepted" as const,
        fix: { proposed: true, text: "Cap it." },
      }),
      fault({
        ruling: "accepted" as const,
        fix: {
          proposed: false,
          text: "Edit /work/repo/src/a.ts per /work/repo/.scratch/s1/plan.md for T7.",
        },
      }),
    ],
  });

  assert.ok(
    page.includes(
      "<dt>Chosen fix (the reviewer's proposal)</dt><dd>Cap it.</dd>"
    )
  );
  assert.ok(
    page.includes(
      "<dt>Chosen fix (different from the reviewer's proposal)</dt><dd>Edit src/a.ts per [session file] for a task.</dd>"
    )
  );
});

test("the fixes made follow the chosen fix, cleaned, and no commit adds no entry", () => {
  const accepted = {
    ruling: "accepted" as const,
    fix: { proposed: true, text: "Cap it." },
  };

  const page = html({
    ids: ["T7"],
    findings: [
      fault({
        ...accepted,
        fixesMade: ["cap the rounds of T7", "test the cap"],
      }),
      fault({ ...accepted, fixesMade: [] }),
      fault(accepted),
    ],
  });

  assert.deepEqual(page.match(/<dd>Cap it\.<\/dd><dt>Fix made<.*?<\/dd>/gu), [
    "<dd>Cap it.</dd><dt>Fix made</dt><dd>cap the rounds of a task; test the cap</dd>",
  ]);
  assert.equal(page.match(/Fix made/gu)?.length, 1);
});

test("the titles name the duplicates of the list and of each round", () => {
  const overrides = {
    completedRounds: [
      { review: "plan-work", round: 1 },
      { review: "code-integration", round: 1 },
    ],
    findings: [
      fault({ review: "plan-work", ruling: "duplicate" as const }),
      fault({ review: "plan-work", ruling: "duplicate" as const }),
      fault({ review: "plan-work" }),
      fault(),
    ],
  };

  assert.deepEqual(roundTitles(overrides), [
    "Plan review, round 1 \u2014 3 findings (2 duplicates): 3 moderate",
    "Code review, round 1 \u2014 1 finding: 1 moderate",
  ]);
  assert.ok(
    html(overrides).includes("4 findings (2 duplicates) in 2 review rounds")
  );
});

test("a location shows as a line or a section title, and nothing else", () => {
  const loci = [
    "\u00A7 I02 \u2014 Retry limits",
    "\u00A7 Task T3: Cap the rounds",
    "\u00A7 AD-4 Store choice",
    "unresolved-locus: /home/ann/private.txt:L3",
    "somewhere near the parser",
    "",
  ];

  const page = html({ findings: loci.map((locus) => fault({ locus })) });

  assert.deepEqual(
    [...page.matchAll(/<dt>Where<\/dt><dd>(?<where>[^<]*)<\/dd>/gu)].map(
      ({ groups }) => groups?.["where"]
    ),
    ["Retry limits", "Cap the rounds", "Store choice"]
  );
  assert.ok(!page.includes("private"));
});

test("each kind of internal ID reads as its words", () => {
  const cases = {
    "REQ-3": "a requirement",
    "DEC-1": "a decision",
    "AD-2": "a decision",
    SC4: "a success check",
    "R2-F001": "a finding",
    T7: "a task",
    I03: "a design part",
    "2:V1": "a verification issue",
    "2:C1": "a verification question",
    C9: "a verification question",
    "A2.1": "a claim",
    "login-claim": "an internal reference",
  };

  for (const [id, words] of Object.entries(cases)) {
    const text = seen({
      ids: ["T7", "C9", "A2.1", "login-claim"],
      openEscalations: [{ summary: `Held against ${id} now` }],
    });

    assert.ok(text.includes(`Held against ${words} now`), `${id}: ${text}`);
  }
});

test("the words for IDs fit the sentence around them", () => {
  const cases = {
    "Fixes R1-F001, R1-F002 and R1-F003: done": "Fixes 3 findings: done",
    "Breaks the REQ-1 acceptance": "Breaks the requirement acceptance",
    "Lands task T7 first": "Lands task first",
    "Lands task T7, T7 first": "Lands tasks first",
    "Lands the T7 task first": "Lands the task first",
    "No test checks SC2 yet": "No test checks a success check yet",
    "Then SC2 checks it": "Then a success check checks it",
    "Then 1:V2 issue shows": "Then an issue shows",
    "Then REQ-1 and REQ-2 requirements hold": "Then 2 requirements hold",
    "It stops. [REQ-1] requires the cap":
      "It stops. A requirement requires the cap",
    "It stops.\n[REQ-1] The cap holds": "It stops.\nThe cap holds",
    "Covers requirements REQ-1/REQ-2 only": "Covers requirements only",
    "Either SC1 or SC2 fails":
      "Either a success check or a success check fails",
    "Joins REQ-1, SC2 here": "Joins a requirement, a success check here",
  };

  for (const [summary, words] of Object.entries(cases)) {
    const text = seen({
      ids: ["T7"],
      story: story({ risks: [{ text: summary, effect: "x" }] }),
    });

    assert.ok(text.includes(words), `${summary}: ${text}`);
  }
});

test("an ID starts a sentence with a capital and takes its brackets with it", () => {
  const text = seen({
    ids: ["T2"],
    story: story({
      risks: [
        {
          text: "(SC1) The cap holds (REQ-1). T2 stays [I02] (REQ-1, SC2) in app/(T4)/a.ts",
          effect: "x",
        },
      ],
    }),
  });

  assert.ok(
    text.includes(
      "The cap holds. A task stays (a requirement, a success check) in app/(T4)/a.ts"
    ),
    text
  );
});

test("the other folds count results, group departures and show answered questions only", () => {
  const overrides: Overrides = {
    proof: proof({ rows: [claim("A1", "tested"), claim("A2", "observed")] }),
    criteria: [{ criterion: "SC1", state: "verified", title: "t" }],
    edits: [{ artifact: "plan", class: "intent", rationale: "moved" }],
    unplanned: ["x.ts", "y.ts"],
  };

  const page = html(overrides);

  assert.ok(page.includes("All 2 claims and 1 check</summary>"));
  assertOrder(page, [
    "3 departures from the plan",
    "<h3>Changes to the plan or spec (1)</h3><ul><li>Changed the plan (intent): moved</li></ul>",
    "<h3>Files outside the plan (2)</h3><ul><li>x.ts</li><li>y.ts</li></ul>",
  ]);
  assert.ok(!page.includes("Departures from the spec"));
  assert.ok(!page.includes("Fixes after review"));
  assert.ok(!page.includes("verification question"));
  assert.match(
    html(),
    /0 departures from the plan<\/summary><div class="nest"><p>None\./u
  );
  assert.match(
    html({
      proof: proof({
        concerns: [
          {
            id: "1:C1",
            questions: "Is it safe?",
            disposition: { ruling: "accepted", rationale: "yes" },
            evidence: "",
            alternative: "",
            cycle: 1,
          },
        ],
      }),
    }),
    /<summary>1 answered verification question<\/summary>/u
  );
});

test("the cold read holds no part of Full detail", () => {
  const text = visibleText(
    coldReadPage(view({ findings: [fault()], unplanned: ["x.ts"] }))
  );

  assert.ok(text.includes("Check it yourself"));

  for (const part of [
    "Full detail",
    "finding in",
    "departure",
    "changed file",
  ]) {
    assert.ok(!text.includes(part), part);
  }
});

/** The linear channels of a colour, which `color-mix` in sRGB mixes before linearising. */
const channels = (name: string, theme: number) => {
  const found = new RegExp(
    `--${name}:light-dark\\(#([0-9a-f]{3,6}),#([0-9a-f]{3,6})\\)`,
    "u"
  ).exec(WALKTHROUGH_CSS);

  const hex = found?.[theme + 1] ?? "";
  const full = hex.length === 3 ? hex.replaceAll(/./gu, "$&$&") : hex;

  return [0, 2, 4].map((from) =>
    Number.parseInt(full.slice(from, from + 2), 16)
  );
};

const luminance = (rgb: readonly number[]) => {
  const [r = 0, g = 0, b = 0] = rgb.map((byte) => {
    const value = byte / 255;

    return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  });

  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};

test("chip text reaches 4.5 to 1, and serious stands out more than moderate, in both themes", () => {
  for (const theme of [0, 1]) {
    const of = (name: string) => luminance(channels(name, theme));

    // Severity and ruling chips share the code background.
    assert.ok(contrast(of("ink"), of("code")) >= 4.5);
    assert.ok(
      contrast(of("must"), of("card")) > contrast(of("should"), of("card")),
      `${theme}`
    );
  }
});

/** The palette name that the rule of a selector uses first. */
const variableOf = (selector: string) => {
  const from = WALKTHROUGH_CSS.indexOf(`${selector}{`);

  assert.ok(from !== -1, selector);

  return (
    /var\(--(?<name>[\w-]+)\)/u.exec(WALKTHROUGH_CSS.slice(from))?.groups?.[
      "name"
    ] ?? ""
  );
};

test("each colour code has one meaning on the whole page, in both themes", () => {
  const meanings = {
    "main agent": [".spend .h"],
    "agents it started": [".spend .a"],
    "other platforms": [".spend .d"],
    serious: [".spend .must", ".chip.sev.must"],
    moderate: [".spend .should", ".chip.sev.should"],
    minor: [".spend .consider", ".chip.sev.consider"],
    accepted: [".spend .so", ".spend .sh", ".finding .chip.kept"],
  };

  for (const theme of [0, 1]) {
    const owners = new Map<string, string>();

    for (const [meaning, selectors] of Object.entries(meanings)) {
      const [colour = "", ...others] = new Set(
        selectors.map((selector) =>
          channels(variableOf(selector), theme).join(" ")
        )
      );

      assert.deepEqual(others, [], `${meaning} has one colour`);
      assert.equal(owners.get(colour), undefined, `${meaning} ${theme}`);
      owners.set(colour, meaning);
    }
  }
});

test("only the ruling chip of an accepted finding takes the colour of accepted findings", () => {
  const page = html({
    findings: [fault({ ruling: "accepted" }), fault({ ruling: "rejected" })],
  });

  assert.match(page, /<span class="chip kept">Accepted<\/span>/u);
  assert.match(page, /<span class="chip">Rejected<\/span>/u);
});

test("a backtick pair becomes inline code of cleaned and escaped text, and other backticks stay", () => {
  const page = html({
    risk: {
      tier: "med",
      reason:
        "Run `a<b>` on ``x`y`` in `/work/repo/.scratch/session/r.md` or a ` alone",
    },
  });

  assert.ok(
    page.includes(
      "Run <code>a&lt;b&gt;</code> on <code>x`y</code> in <code>[session file]</code> or a ` alone"
    ),
    page
  );
});

test("backticks stay in diffs and commands, whose session paths are still replaced", () => {
  const page = html({
    files: [textFile("src/a.ts", "@@ -1 +1 @@\n-`old`\n+`new`")],
    story: story({
      checks: [
        {
          title: "Run",
          why: "See.",
          run: "cat `/work/repo/.scratch/session/r.md`",
        },
      ],
    }),
  });

  assert.ok(page.includes("+`<mark>new</mark>`"), page);
  assert.ok(page.includes("<code>cat `[session file]`</code>"), page);
});

const rejected = (rationale: string, extra: Partial<Finding> = {}) => ({
  integration: true,
  summary: "Data is lost. It happens on retry.",
  severity: "MUST",
  ruling: "rejected" as const,
  rationale,
  ...extra,
});

const disputed = (severity: string) =>
  `<b>Rejected ${severity}finding that its reviewer has not confirmed: </b>Data is lost.</p><details class="detail"><summary>Details</summary><div class="nest"><p>It happens on retry.</p><dl class="said"><dt>Reason for the rejection</dt><dd>Retries are off.</dd></dl>`;

test("an item to decide shows its first sentence and folds the rest with the reason of a rejection", () => {
  // With an open escalation the finding stands for both, whatever its severity became.
  for (const [severity, extra] of [
    ["serious ", {}],
    ["", { escalated: true, severity: "SHOULD" }],
  ] as const) {
    const overrides = { findings: [rejected("Retries are off.", extra)] };

    assert.ok(html(overrides).includes(disputed(severity)), html(overrides));
    assert.match(seen(overrides), /Needs your decision \(1\)/u);
  }

  assert.ok(
    html({ openEscalations: [{ summary: "Pick a cap. Then run." }] }).includes(
      '<b>Open decision: </b>Pick a cap.</p><details class="detail"><summary>Details</summary><div class="nest"><p>Then run.</p>'
    )
  );
  assert.ok(
    html({ openEscalations: [{ summary: "Pick a cap" }] }).includes(
      "<b>Open decision: </b>Pick a cap</p></div>"
    )
  );
});

test("the list of findings explains duplicates only when it holds one", () => {
  const note =
    "A duplicate repeats another finding. Reviews counts both as one issue.";

  assert.ok(!html({ findings: [fault()] }).includes(note));
  assert.equal(
    html({ findings: [fault({ ruling: "duplicate" })] }).split(note).length,
    2
  );
});

test("the file count links to the changed files only on a page that holds them", () => {
  assert.ok(html().includes('<a href="#all-files">1 file changed</a>'));
  assert.ok(html().includes('id="all-files"'));

  const cold = renderHtml(coldReadPage(view()));

  assert.ok(!cold.includes('href="#all-files"'));
  assert.ok(cold.includes("1 file changed"));
});

test("a lone Read first heading is absent, and it stays beside another group", () => {
  assert.ok(!html().includes("<h3>Read first "));
  assert.ok(
    html({ files: [textFile("src/a.ts"), textFile("src/b.ts")] }).includes(
      "<h3>Read first "
    )
  );
});
