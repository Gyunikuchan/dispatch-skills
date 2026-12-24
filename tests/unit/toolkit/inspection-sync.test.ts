import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, before, describe, test } from "node:test";

import { parsePlan } from "../../../skills/dispatch/scripts/toolkit/domain/plan-parse.ts";
import { preservedInspections } from "../../../skills/dispatch/scripts/toolkit/inspection-sync.ts";
import { checks } from "../../../skills/dispatch/scripts/toolkit/plan-view.ts";
import { sessionFixture } from "../../helpers/session-world.ts";
import { gitModel } from "./helpers/git-model.ts";
import { ledgerRow } from "./helpers/ledger-row.ts";
import { PLAN } from "./helpers/resume-session.ts";

const FILES = [
  "(group)/page.tsx",
  ".env",
  "README",
  "app/(group)/page.tsx",
  "app/[id]/x.ts",
  "dir/inner.ts",
  "docs/x.md",
  "scripts/a.ts",
  "src/a.ts",
  "src/b.ts",
  "src/other.ts",
];

/** `undefined` removes the file. */
type Edit = Record<string, string | undefined>;

const OTHER = { "src/other.ts": "changed\n" } satisfies Edit;

interface Case {
  name: string;
  title?: string;
  reviews?: string[];
  edit: Edit;
}

const review = (artifact: string, scenario = "read it", pass = "ok") =>
  `artifact: ${artifact}; scenario: ${scenario}; pass: ${pass}`;

const changed = (file: string) => ({ [file]: "changed\n" }) satisfies Edit;

const B = changed("src/b.ts");

// Each case names a path that the sync changed.
const changedCases: Case[] = [
  {
    name: "joined by a comma",
    reviews: [review("src/a.ts,src/b.ts")],
    edit: B,
  },
  {
    name: "joined by and",
    reviews: [review("src/a.ts and src/b.ts")],
    edit: B,
  },
  {
    name: "one of several in one quoted span",
    reviews: [review("`src/a.ts src/b.ts`")],
    edit: B,
  },
  {
    name: "adjacent quoted spans",
    reviews: [review("`src/a.ts`,`src/b.ts`")],
    edit: B,
  },
  { name: "curly quotes", reviews: [review("“src/b.ts”")], edit: B },
  { name: "in brackets before a period", title: "Holds (src/b.ts).", edit: B },
  { name: "with a line reference", title: "Holds src/b.ts:12-20", edit: B },
  {
    name: "with an anchor",
    title: "Holds docs/x.md#part",
    edit: changed("docs/x.md"),
  },
  {
    name: "after a label without a space",
    reviews: [review("src/a.ts", "read", "pass:src/b.ts")],
    edit: B,
  },
  {
    name: "with backslashes",
    title: "Holds scripts\\a.ts",
    edit: changed("scripts/a.ts"),
  },
  { name: "with a leading ./", title: "Holds ./src/b.ts", edit: B },
  { name: "with a leading .\\", title: "Holds .\\src\\b.ts", edit: B },
  {
    name: "without an extension",
    title: "Holds README",
    edit: changed("README"),
  },
  { name: "a dotfile", title: "Holds .env", edit: changed(".env") },
  { name: "a directory", title: "Holds dir/", edit: changed("dir/inner.ts") },
  { name: "only in the criterion text", title: "Holds src/b.ts", edit: B },
  {
    name: "after a label that does not open its part",
    reviews: ["read the artifact: src/b.ts; scenario: read; pass: ok"],
    edit: B,
  },
  {
    name: "only in scenario",
    reviews: [review("src/a.ts", "src/b.ts")],
    edit: B,
  },
  {
    name: "only in pass",
    reviews: [review("src/a.ts", "read", "src/b.ts holds")],
    edit: B,
  },
  {
    name: "later in the artifact segment",
    reviews: ["artifact: src/a.ts; src/b.ts; scenario: read; pass: ok"],
    edit: B,
  },
  {
    name: "on a second Review line",
    reviews: [review("src/a.ts"), review("src/b.ts")],
    edit: B,
  },
  { name: "wrapped in square brackets", title: "Holds [src/b.ts]", edit: B },
  {
    name: "removed by the sync",
    title: "Holds src/b.ts",
    edit: { "src/b.ts": undefined },
  },
  {
    name: "added by the sync",
    title: "Holds src/new.ts",
    edit: changed("src/new.ts"),
  },
];

// A name glued to other characters matches no token, so the ruling cannot carry.
changedCases.push(
  ...[
    "src/b.ts—then",
    "src/b.ts…",
    "src/b.ts→src/a.ts",
    "src/b.ts->src/a.ts",
    "src/a.ts&src/b.ts",
    "src/a.ts+src/b.ts",
  ].map((glued) => ({
    name: `glued ${glued}`,
    title: `Holds ${glued}`,
    edit: B,
  })),
  ...["(group)/page.tsx", "app/(group)/page.tsx", "app\\(group)\\page.tsx"].map(
    (route) => ({
      name: `route group ${route}`,
      title: `Holds ${route}`,
      edit: changed(route.replaceAll("\\", "/")),
    })
  )
);

// Each case is in doubt, so a change to an unrelated file already voids the ruling.
const doubtCases: Case[] = [
  ...[
    "src/*.ts",
    "src/?.ts",
    "src/a?.ts",
    "src/{a,b}.ts",
    "src/{a, b}.ts",
    "{a,b}.ts",
    "app/[id]/x.ts",
    "[id]/x.ts",
    "src/a.[jt]s",
    "`app/[id]`",
  ].flatMap((glob) => [
    { name: `glob ${glob} in the text`, title: `Holds ${glob}`, edit: OTHER },
    {
      name: `glob ${glob} in an artifact`,
      reviews: [review(`src/a.ts, ${glob}`)],
      edit: OTHER,
    },
    {
      name: `glob ${glob} in a scenario`,
      reviews: [review("src/a.ts", glob)],
      edit: OTHER,
    },
  ]),
  ...[
    "src/a.ts, /etc/passwd",
    "src/a.ts, ../x.ts",
    "src/a.ts, C:\\x.ts",
    "src/a.ts, <session>/verification/x.md",
    "<session>/verification/x.md",
    "src/a.ts, src/none.ts",
    "src/a.ts, none.ts",
    "src/a.ts, docs/none",
    "none",
    "the module",
    "src/a.ts; file: none",
  ].map((artifact) => ({
    name: `artifact: ${artifact}`,
    reviews: [review(artifact)],
    edit: OTHER,
  })),
  {
    name: "a Review line without an artifact segment",
    reviews: [review("src/a.ts"), "scenario: read src/a.ts; pass: ok"],
    edit: OTHER,
  },
];

// Each case names only paths that the sync left alone.
const carryCases: Case[] = [
  {
    name: "a label that does not open its part",
    reviews: ["read the artifact: src/a.ts; scenario: read; pass: ok"],
    edit: OTHER,
  },
  { name: "one artifact", edit: OTHER },
  { name: "square brackets", reviews: [review("[src/a.ts]")], edit: OTHER },
  {
    name: "square brackets before a period",
    title: "Holds [src/a.ts].",
    edit: OTHER,
  },
  { name: "parentheses", title: "Holds (src/a.ts).", edit: OTHER },
  { name: "a question", title: "Does src/a.ts hold?", edit: OTHER },
  { name: "a bracketed question", title: "Holds (really?)", edit: OTHER },
  { name: "a dotted symbol", title: "Fold.records holds", edit: OTHER },
  { name: "a slash between words", title: "Holds read/write", edit: OTHER },
  { name: "a call", title: "Holds call(arg)", edit: OTHER },
  {
    name: "prose with dashes, ampersands and arrows",
    title: "works — then stops, a & b, word—word, one -> two",
    edit: OTHER,
  },
  {
    name: "an unsafe token outside an artifact",
    reviews: [review("src/a.ts", "open /etc/hosts and ../x.ts")],
    edit: OTHER,
  },
  {
    name: "a missing path outside an artifact",
    reviews: [review("src/a.ts", "read docs/none.md")],
    edit: OTHER,
  },
  { name: "a directory artifact", reviews: [review("dir")], edit: OTHER },
  {
    name: "three path labels",
    reviews: ["file: src/a.ts; path: src/b.ts; observable: ok"],
    edit: OTHER,
  },
];

const RULING = "inspection:SC1";

const row = (seq: number, kind: string, data: Record<string, string>) =>
  ledgerRow({ seq, kind, data, key: String(seq), at: "now", by: "tool" });

describe("inspection carry across a clean sync", () => {
  const f = sessionFixture({ memory: true });
  const git = gitModel([".scratch"]);
  let ruled = "";

  const write = (edit: Edit) => {
    for (const [file, body] of Object.entries(edit)) {
      const target = path.join(f.root, file);

      if (body === undefined) {
        fs.rmSync(target);
      } else {
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, body);
      }
    }
  };

  const base = Object.fromEntries(FILES.map((file) => [file, `${file}\n`]));

  before(() => {
    write(base);
    ruled = git.commit(f.root);
  });

  after(() => {
    f.cleanup();
  });

  const tree = async (commit: string) => {
    const result = await git.run(["git", "rev-parse", `${commit}^{tree}`], {
      cwd: f.root,
    });

    return result.stdout.trim();
  };

  const carries = async ({
    title = "Works",
    reviews = [review("src/a.ts")],
    edit,
  }: Omit<Case, "name">) => {
    write(edit);
    const merge = git.commit(f.root);

    // The next case starts from the ruled files again.
    write(
      Object.fromEntries(Object.keys(edit).map((file) => [file, base[file]]))
    );

    const parsed = parsePlan(
      PLAN.replace(
        "- [SC1] File works (REQ-1 · check)",
        [
          `- [SC1] ${title} (REQ-1 · inspect)`,
          ...reviews.map((line) => `  - Review: ${line}`),
        ].join("\n")
      )
    );

    assert.equal(parsed.ok, true, JSON.stringify(parsed));

    if (!parsed.ok) {
      return false;
    }

    const headTree = await tree(merge);

    const records = [
      row(1, "integrate", { phase: "opened" }),
      row(2, "ruling", {
        subject: RULING,
        ruling: "met",
        tree: await tree(ruled),
      }),
      row(3, "integrate", { phase: "synced", head: ruled, merge }),
    ];

    const kept = await preservedInspections(
      { ...f.deps, run: git.run },
      f.root,
      { records, lastSeq: 3 },
      checks(parsed.plan),
      { headTree, testedTree: headTree }
    );

    return kept.has("SC1");
  };

  const table: [string, Case[], boolean][] = [
    ["voids a ruling on a changed path", changedCases, false],
    ["asks for a new inspection on doubt", doubtCases, false],
    ["keeps a ruling on unchanged paths", carryCases, true],
  ];

  for (const [group, cases, expected] of table) {
    test(group, async () => {
      for (const item of cases) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- the cases share one checkout.
        assert.equal(await carries(item), expected, item.name);
      }
    });
  }

  test("a failed tree read keeps no ruling", async () => {
    git.fail((args) => args[0] === "ls-tree", { exit: 128 }, 1);
    assert.equal(await carries({ edit: OTHER }), false);
    assert.equal(await carries({ edit: OTHER }), true);
  });
});
