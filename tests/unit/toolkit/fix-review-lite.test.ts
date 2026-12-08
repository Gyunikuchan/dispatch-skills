import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { main } from "../../../skills/dispatch/scripts/toolkit/cli.ts";
import {
  inputDiff,
  owedLiteRound,
} from "../../../skills/dispatch/scripts/toolkit/fix-review-lite.ts";
import {
  appendRecord,
  appendRecords,
  foldLedger,
} from "../../../skills/dispatch/scripts/toolkit/ledger.ts";
import { clipBytes } from "../../../skills/dispatch/scripts/toolkit/output.ts";
import { defined } from "../../helpers/guards.ts";
import {
  designSource,
  fixture,
  planSource,
  report as findingsReport,
} from "../../helpers/review-fixture.ts";
import {
  jsonObject,
  listOf,
  narrow,
  parseJson,
  readJson,
  text as textCheck,
} from "./helpers/json.ts";
import type { JsonValue } from "./helpers/json.ts";

type Fixture = Awaited<ReturnType<typeof fixture>>;

interface GitResult {
  exit: number;
  stdout: string;
  stderr: string;
}

const DIFF = `${[
  "--- a/work.plan.md",
  "+++ b/work.plan.md",
  "@@ -1 +1,3 @@",
  " # Work",
  "+",
  "+Writes are serialized; see `skills/writer.ts:12-30`.",
].join("\n")}\n`;

const put = (f: Fixture, rel: string, text = "export const value = 1;\n") => {
  const file = path.join(f.root, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
};

// Scripts only the Git reads fix-review-lite makes: the repository listing and the round diff.
const gitStub = (
  f: Fixture,
  listing: string[],
  diff: (argv: string[]) => GitResult = () => ({
    exit: 1,
    stdout: DIFF,
    stderr: "",
  })
) => {
  const calls: string[][] = [];
  // eslint-disable-next-line typescript/promise-function-async -- mock returns a Promise; async would require a no-op await
  f.deps.run = (argv) => {
    calls.push(argv);

    if (argv[1] === "ls-files") {
      return Promise.resolve({
        exit: 0,
        stdout: listing.map((file) => `${file}\0`).join(""),
        stderr: "",
      });
    }

    if (argv[1] === "diff") {
      return Promise.resolve(diff(argv));
    }

    throw new Error(`Unexpected Git argv ${JSON.stringify(argv)}`);
  };

  return calls;
};

const brief = async (f: Fixture, artifact = f.plan) => {
  f.lines.length = 0;
  // The fixture copies only the review templates; the fix-review-lite template is read from the skill root.
  fs.copyFileSync(
    path.resolve(
      "skills/dispatch/references/templates/fix-review-lite-brief.md"
    ),
    path.join(
      f.deps.skillRoot,
      "references",
      "templates",
      "fix-review-lite-brief.md"
    )
  );

  const exit = await main(
    [
      "brief",
      "fix-review-lite",
      artifact,
      "--session",
      f.session,
      "--host",
      "claude",
    ],
    f.deps
  );

  const output = f.output();

  const value =
    (output.path ?? "").length > 0
      ? readJson(defined(output.path), jsonObject)
      : null;

  return {
    exit,
    output,
    value,
    text:
      typeof value?.["briefPath"] === "string"
        ? fs.readFileSync(value["briefPath"], "utf-8")
        : "",
  };
};

// One plan round whose only finding is accepted, then a fix appended to the plan.
const reviewed = async (f: Fixture) => {
  const callResult = await f.call();

  assert.equal(callResult.exit, 0);
  await f.add("ruling", {
    subject: "review:plan-work.plan:R1-F001",
    ruling: "accepted",
    fix: "proposed",
    rationale: "Serialized writes fix it",
  });
  fs.appendFileSync(
    f.plan,
    "\n## Fix\nWrites are serialized; see `skills/writer.ts:12-30`.\n"
  );
};

const briefFiles = (f: Fixture) => {
  const dir = path.join(f.session, ".state", "briefs");

  return fs.existsSync(dir)
    ? fs.readdirSync(dir).filter((name) => name.startsWith("fix-review-lite-"))
    : [];
};

test("fix-review-lite renders an accepted design fix and returns the design round note key", async () => {
  const f = await fixture();

  try {
    const design = f.artifact(
      "work.design.md",
      designSource("Single writer.", "Design")
    );

    const callResult2 = await f.call("design", design);

    assert.equal(callResult2.exit, 0);
    await f.add("ruling", {
      subject: "review:design-work.design:R1-F001",
      ruling: "accepted",
      fix: "proposed",
      rationale: "Serialized writes fix it",
    });
    fs.appendFileSync(design, "\n## Fix\nWrites are serialized.\n");
    gitStub(f, []);

    const { exit, text, value } = await brief(f, design);
    assert.equal(exit, 0, text);
    assert.match(text, /R1-F001.*Serialized writes fix it/u);
    assert.equal(value?.["noteKey"], "fix-review-lite:design-work.design:1:1");
  } finally {
    f.cleanup();
  }
});

test("fix-review-lite brief: names the repository root, readable diff and artifact, and lists no round input", async () => {
  const f = await fixture();

  try {
    await reviewed(f);
    put(f, "skills/writer.ts");
    gitStub(f, ["skills/writer.ts"]);
    const { exit, value, text } = await brief(f);
    assert.equal(exit, 0);
    assert.ok(
      text.includes(fs.realpathSync(f.root)),
      "repository root is named"
    );
    const diffPath = narrow(value?.["diffPath"], textCheck);
    assert.ok(text.includes(diffPath), "diff path is readable");
    assert.ok(!text.includes("round-1.input.md"), "round input is not listed");
    assert.equal(fs.readFileSync(diffPath, "utf-8"), DIFF);
    assert.ok(
      text.includes(f.plan) || text.includes(path.basename(f.plan)),
      "artifact is readable"
    );
    assert.doesNotMatch(text, /\{\{\w+\}\}/u);
  } finally {
    f.cleanup();
  }
});

test("fix-review-lite brief: cites added-line references only and withholds nothing in the repository", async () => {
  const f = await fixture();

  try {
    await reviewed(f);
    put(f, "skills/writer.ts");
    put(f, "skills/context.ts");
    gitStub(f, ["skills/writer.ts", "skills/context.ts"], () => ({
      exit: 1,
      stderr: "",
      stdout: `${[
        "--- a/work.plan.md",
        "+++ b/work.plan.md",
        "@@ -1,3 +1,3 @@",
        " context `skills/context.ts:1`",
        "-removed `skills/removed.ts:2`",
        "+added `skills/writer.ts:12-30`",
      ].join("\n")}\n`,
    }));
    const { exit, value, text } = await brief(f);
    assert.equal(exit, 0);
    assert.equal(defined(value)["citations"], 1);
    assert.equal(defined(value)["withheld"], 0);
    assert.ok(text.includes("`skills/writer.ts:12-30`"));
    assert.ok(!text.includes("skills/context.ts"));
    assert.ok(!text.includes("skills/removed.ts"));
  } finally {
    f.cleanup();
  }
});

test("fix-review-lite brief: launch values come from the utility entry of the host", async () => {
  const f = await fixture();

  try {
    await reviewed(f);
    put(f, "skills/writer.ts");
    gitStub(f, ["skills/writer.ts"]);
    fs.writeFileSync(
      path.join(f.deps.skillRoot, "config.jsonc"),
      JSON.stringify({
        reasoning: {
          codex: { targets: [{ low: { model: "reader" } }] },
        },
        utility: {
          claude: {
            model: "haiku",
            effort: "medium",
            "context-limit": 150_000,
          },
        },
      })
    );
    const { exit, value } = await brief(f);
    assert.equal(exit, 0);
    assert.deepEqual(defined(value)["model"], ["haiku"]);
    assert.equal(defined(value)["effort"], "medium");
    assert.equal(defined(value)["contextLimit"], 150_000);
    assert.match(narrow(value?.["launchAs"], textCheck), /haiku/u);
  } finally {
    f.cleanup();
  }
});

test("fix-review-lite brief: an existing invalid config refuses and leaves no brief, diff, governed text or launch", async () => {
  const f = await fixture();

  try {
    await reviewed(f);
    put(f, "skills/writer.ts");
    gitStub(f, ["skills/writer.ts"]);
    const launched: string[] = [];

    f.deps.launch = (_role, file) => {
      launched.push(file);
    };

    for (const config of ["{", "[]", '{"unknown":true}']) {
      fs.writeFileSync(path.join(f.deps.skillRoot, "config.jsonc"), config);

      // oxlint-disable-next-line eslint/no-await-in-loop -- each config renders against the one session
      const { exit, output, text } = await brief(f);

      assert.equal(exit, 2, config);
      assert.equal(output.reason, "config-invalid", config);
      assert.equal(text, "", config);
      assert.deepEqual(briefFiles(f), [], config);
      assert.deepEqual(launched, [], config);
    }
  } finally {
    f.cleanup();
  }
});

test("fix-review-lite brief: a missing config renders null launch values and a warning that names the tried files", async () => {
  const f = await fixture();

  try {
    await reviewed(f);
    put(f, "skills/writer.ts");
    gitStub(f, ["skills/writer.ts"]);
    fs.rmSync(path.join(f.deps.skillRoot, "config.jsonc"));

    const { exit, output, value } = await brief(f);

    assert.equal(exit, 0, output.summary);
    assert.equal(defined(value)["model"], null);
    assert.equal(defined(value)["contextLimit"], null);

    const warnings = narrow(defined(value)["warnings"], listOf(textCheck));

    assert.equal(warnings.length, 1);
    assert.match(
      defined(warnings[0]),
      /^Config file not found: tried .*config\.local\.jsonc.*config\.jsonc\. Copy config\.sample\.jsonc to /u
    );
    assert.match(output.summary, /; 1 warning/u);
    assert.ok(Buffer.byteLength(output.summary) <= 1024);
    assert.ok(
      output.summary.includes("; skeleton {"),
      "the note skeleton stays whole"
    );
  } finally {
    f.cleanup();
  }
});

test("fix-review-lite selection resolves the reviewed round across artifacts", async () => {
  // fix-review-lite selection: picks the latest round of this artifact when a same-basename artifact has a later round
  {
    const f = await fixture();

    try {
      await reviewed(f);
      const other = path.join(f.root, "other", "work.plan.md");
      put(f, "other/work.plan.md", planSource("Another body."));
      assert.equal(
        await main(
          [
            "review",
            "run",
            other,
            "--kind",
            "plan",
            "--level",
            "medium",
            "--session",
            f.session,
            "--host",
            "opencode",
          ],
          f.deps
        ),
        0
      );
      put(f, "skills/writer.ts");
      gitStub(f, ["skills/writer.ts"]);
      const { exit, value } = await brief(f);
      assert.equal(exit, 0);
      assert.equal(defined(value)["round"], 1);
    } finally {
      f.cleanup();
    }
  }

  // fix-review-lite selection: an artifact outside the repository renders and collides with no repository review
  {
    const f = await fixture();

    const outsideDir = fs.mkdtempSync(
      path.join(os.tmpdir(), "fix-review-lite-outside-")
    );

    try {
      const outside = path.join(outsideDir, "work.plan.md");
      fs.writeFileSync(outside, planSource("Outside body."));
      assert.equal(
        await main(
          [
            "review",
            "run",
            outside,
            "--kind",
            "plan",
            "--level",
            "medium",
            "--session",
            f.session,
            "--host",
            "opencode",
          ],
          f.deps
        ),
        0
      );
      await f.add("ruling", {
        subject: "review:plan-work.plan:R1-F001",
        ruling: "accepted",
        fix: "proposed",
        rationale: "Serialized writes fix it",
      });
      fs.appendFileSync(outside, "\n## Fix\nChanged.\n");
      put(f, "skills/writer.ts");
      gitStub(f, ["skills/writer.ts"]);
      const { exit, value } = await brief(f, outside);
      assert.equal(exit, 0);
      assert.equal(defined(value)["round"], 1);
    } finally {
      fs.rmSync(outsideDir, { recursive: true, force: true });
      f.cleanup();
    }
  }

  // fix-review-lite selection: works with no bind record
  {
    const f = await fixture(false);

    try {
      assert.equal(
        await main(
          [
            "review",
            "run",
            f.plan,
            "--kind",
            "plan",
            "--level",
            "medium",
            "--session",
            f.session,
            "--host",
            "opencode",
            "--spec",
            f.spec,
          ],
          f.deps
        ),
        0
      );
      await f.add("ruling", {
        subject: "review:plan-work.plan:R1-F001",
        ruling: "accepted",
        fix: "proposed",
        rationale: "Serialized writes fix it",
      });
      fs.appendFileSync(f.plan, "\n## Fix\nChanged.\n");
      put(f, "skills/writer.ts");
      gitStub(f, ["skills/writer.ts"]);
      const { exit, value } = await brief(f);
      assert.equal(exit, 0);
      assert.equal(defined(value)["round"], 1);
    } finally {
      f.cleanup();
    }
  }
});

test("fix-review-lite refusals leave no file without reviewable accepted changes", async () => {
  // fix-review-lite refusals: a round without artifactPath, an unreviewed artifact and a code-review artifact refuse without files
  {
    const f = await fixture();

    try {
      await reviewed(f);
      put(f, "skills/writer.ts");
      gitStub(f, ["skills/writer.ts"]);
      const roundFile = path.join(f.directory, "round-1", "round.json");
      // eslint-disable-next-line typescript/no-unsafe-assignment -- test binds the untyped JSON/fixture surface for assertions; narrowing would not change assertions
      const metadata = JSON.parse(fs.readFileSync(roundFile, "utf-8"));
      // eslint-disable-next-line typescript/no-unsafe-member-access -- test reads the untyped JSON/fixture surface under assertion; narrowing would not change assertions
      delete metadata.artifactPath;
      fs.writeFileSync(roundFile, JSON.stringify(metadata));
      const missing = await brief(f);
      assert.equal(missing.exit, 4);
      assert.equal(missing.output.reason, "nothing-to-review");
      assert.deepEqual(briefFiles(f), []);

      put(f, "unreviewed.plan.md", "# Unreviewed\n");

      const unreviewed = await brief(
        f,
        path.join(f.root, "unreviewed.plan.md")
      );

      assert.equal(unreviewed.output.reason, "nothing-to-review");

      put(f, "change.code.md", "# Code\n");
      const code = await brief(f, path.join(f.root, "change.code.md"));
      assert.equal(code.exit, 1);
      assert.equal(code.output.reason, "invalid-input");
    } finally {
      f.cleanup();
    }
  }

  // fix-review-lite refusals: no accepted finding refuses
  {
    const f = await fixture();

    const callResult3 = await f.call();

    try {
      assert.equal(callResult3.exit, 0);
      fs.appendFileSync(f.plan, "\n## Fix\nChanged.\n");
      put(f, "skills/writer.ts");
      gitStub(f, ["skills/writer.ts"]);
      const { exit, output } = await brief(f);
      assert.equal(exit, 4);
      assert.equal(output.reason, "nothing-to-review");
      assert.deepEqual(briefFiles(f), []);
    } finally {
      f.cleanup();
    }
  }

  // fix-review-lite refusals: no change since the round input refuses and leaves no file
  {
    const f = await fixture();

    try {
      await reviewed(f);
      put(f, "skills/writer.ts");
      gitStub(f, ["skills/writer.ts"], () => ({
        exit: 0,
        stdout: "",
        stderr: "",
      }));
      const { exit, output } = await brief(f);
      assert.equal(exit, 4);
      assert.equal(output.reason, "nothing-to-review");
      assert.deepEqual(briefFiles(f), []);
    } finally {
      f.cleanup();
    }
  }

  // fix-review-lite refusals: an unexpected diff exit is a fault and leaves no file
  {
    const f = await fixture();

    try {
      await reviewed(f);
      put(f, "skills/writer.ts");
      gitStub(f, ["skills/writer.ts"], () => ({
        exit: 1,
        stdout: "",
        stderr: "access denied",
      }));
      const { exit, output } = await brief(f);
      assert.equal(exit, 2);
      assert.equal(output.reason, "fault");
      assert.deepEqual(briefFiles(f), []);
    } finally {
      f.cleanup();
    }
  }

  // fix-review-lite refusals: an unreadable spec refuses
  {
    const f = await fixture();

    try {
      await reviewed(f);
      put(f, "skills/writer.ts");
      gitStub(f, ["skills/writer.ts"]);
      fs.unlinkSync(f.spec);
      const { exit, output } = await brief(f);
      assert.equal(exit, 1);
      assert.equal(output.reason, "invalid-input");
    } finally {
      f.cleanup();
    }
  }
});

test("fix-review-lite spec states the reviewed text or its unavailability", async () => {
  // fix-review-lite spec: an unchanged spec names one governing path and no snapshot
  {
    const f = await fixture();

    try {
      await reviewed(f);
      put(f, "skills/writer.ts");
      gitStub(f, ["skills/writer.ts"]);
      const { text } = await brief(f);
      assert.ok(text.includes(fs.realpathSync(f.spec)));
      assert.doesNotMatch(text, /unavailable/u);
    } finally {
      f.cleanup();
    }
  }

  // fix-review-lite spec: drift names the reviewed snapshot as the reviewed text
  {
    const f = await fixture();

    try {
      await reviewed(f);
      fs.appendFileSync(f.spec, "\n### REQ-2 — Added later\n");
      put(f, "skills/writer.ts");
      gitStub(f, ["skills/writer.ts"]);
      const { exit, text } = await brief(f);
      assert.equal(exit, 0);
      assert.ok(
        text.includes(path.join(f.directory, "round-1", "spec.snapshot.md"))
      );
      assert.doesNotMatch(text, /unavailable/u);
    } finally {
      f.cleanup();
    }
  }

  // fix-review-lite spec: drift without a snapshot states the reviewed spec text is unavailable
  {
    const f = await fixture();

    try {
      await reviewed(f);
      fs.appendFileSync(f.spec, "\n### REQ-2 — Added later\n");
      fs.rmSync(path.join(f.directory, "round-1", "spec.snapshot.md"), {
        force: true,
      });
      put(f, "skills/writer.ts");
      gitStub(f, ["skills/writer.ts"]);
      const { exit, text } = await brief(f);
      assert.equal(exit, 0);
      assert.match(text, /reviewed spec text is unavailable/u);
    } finally {
      f.cleanup();
    }
  }

  // fix-review-lite spec: a rewritten snapshot that no longer matches the round hash is unavailable
  {
    const f = await fixture();

    try {
      await reviewed(f);
      fs.appendFileSync(f.spec, "\n### REQ-2 — Added later\n");
      fs.writeFileSync(
        path.join(f.directory, "round-1", "spec.snapshot.md"),
        "# Rewritten\n"
      );
      put(f, "skills/writer.ts");
      gitStub(f, ["skills/writer.ts"]);
      const { exit, text } = await brief(f);
      assert.equal(exit, 0);
      assert.match(text, /reviewed spec text is unavailable/u);
      assert.ok(
        !text.includes(path.join(f.directory, "round-1", "spec.snapshot.md"))
      );
    } finally {
      f.cleanup();
    }
  }
});

test("fix-review-lite withholding: sensitive, outside, session and unlisted citations are withheld with reasons", async () => {
  const f = await fixture();

  try {
    await reviewed(f);

    const sensitive = [
      ".env",
      "deploy/service-account.json",
      ".ssh/config",
      "src/secrets.ts",
      "Config/API_TOKEN.txt",
    ];

    for (const file of sensitive) {
      put(f, file);
    }

    put(f, "skills/writer.ts");
    put(f, "ignored/y.ts");

    const sessionRel = path
      .relative(f.root, f.session)
      .split(path.sep)
      .join("/");

    put(f, `${sessionRel}/notes.md`);
    put(f, ".scratch/dispatch-skills/20261022T0000Z-other/a.md");
    put(f, `${sessionRel}/.state/briefs/x.md`);

    const listing = [
      ...sensitive,
      "skills/writer.ts",
      `${sessionRel}/notes.md`,
      ".scratch/dispatch-skills/20261022T0000Z-other/a.md",
      `${sessionRel}/.state/briefs/x.md`,
    ];

    const cited = [
      ...sensitive,
      "skills/writer.ts",
      "ignored/y.ts",
      "missing.ts",
      "../x.md",
      ".scratch/dispatch-skills/20261022T0000Z-other/a.md",
      `${sessionRel}/notes.md`,
      `${sessionRel}/.state/briefs/x.md`,
    ];

    const diff = `${[
      "--- a/work.plan.md",
      "+++ b/work.plan.md",
      "@@ -1 +1,20 @@",
      ...cited.map((file) => `+Cites \`${file}:1\`.`),
    ].join("\n")}\n`;

    gitStub(f, listing, () => ({ exit: 1, stdout: diff, stderr: "" }));
    const { exit, value, text } = await brief(f);
    assert.equal(exit, 0);

    for (const file of sensitive) {
      assert.ok(text.includes(`\`${file}\`: sensitive`), file);
    }

    assert.ok(text.includes("`../x.md`: outside repository"));
    assert.ok(
      text.includes(
        "`.scratch/dispatch-skills/20261022T0000Z-other/a.md`: session"
      )
    );
    assert.ok(text.includes(`\`${sessionRel}/.state/briefs/x.md\`: session`));
    assert.ok(text.includes("`ignored/y.ts`: not listed"));
    assert.ok(text.includes("`missing.ts`: no match"));

    const unresolved = text
      .split("- Unresolved citations. You may read their listed matches:")[1]
      ?.split("\n\n- Withheld paths. Do not read them:")[0];

    const withheld = text
      .split("- Withheld paths. Do not read them:")[1]
      ?.split("\n\n## Reading bound")[0];

    assert.ok(
      unresolved?.includes("`missing.ts`: no match") === true,
      unresolved
    );
    assert.ok(
      withheld?.includes("`../x.md`: outside repository") === true,
      withheld
    );
    assert.ok(
      text.includes(`\`${sessionRel}/notes.md:1\``) ||
        text.includes(`\`${sessionRel}/notes.md\``),
      "current session artifact is kept"
    );
    assert.ok(text.includes("`skills/writer.ts:1`"));
    assert.equal(defined(value)["unresolved"], 1);
    assert.equal(defined(value)["withheld"], sensitive.length + 4);
  } finally {
    f.cleanup();
  }
});

const citationCases = [
  {
    name: "unique basename keeps its span",
    cited: "writer.ts",
    files: ["lib/writer.ts"],
    expected: "- `lib/writer.ts:1-3`",
    counts: [1, 0, 0],
  },
  {
    name: "two matches list both paths",
    cited: "index.ts",
    files: ["a/index.ts", "b/index.ts"],
    expected: "- `index.ts`: several matches: a/index.ts, b/index.ts",
    counts: [0, 1, 0],
  },
  {
    name: "several matches omit withheld names and cap readable matches",
    cited: "index.ts",
    files: [
      "a/index.ts",
      "b/index.ts",
      "c/index.ts",
      "d/index.ts",
      "e/index.ts",
      "f/index.ts",
      "{{x}}/index.ts",
      ".ssh/index.ts",
    ],
    expected:
      "- `index.ts`: several matches: a/index.ts, b/index.ts, c/index.ts, d/index.ts, e/index.ts, +1 more",
    counts: [0, 1, 0],
  },
  {
    name: "directory is unresolved even with a file suffix match",
    cited: "dir.ts",
    files: ["dir.ts/child.ts", "lib/dir.ts"],
    expected: "- `dir.ts`: not a file",
    counts: [0, 1, 0],
  },
  {
    name: "unique sensitive match is withheld",
    cited: "secrets.ts",
    files: ["src/secrets.ts"],
    expected: "- `src/secrets.ts`: sensitive",
    counts: [0, 0, 1],
  },
  {
    name: "unique other-session match is withheld",
    cited: "hidden.ts",
    files: [".scratch/dispatch-skills/20261022T0000Z-other/hidden.ts"],
    expected:
      "- `.scratch/dispatch-skills/20261022T0000Z-other/hidden.ts`: session",
    counts: [0, 0, 1],
  },
  {
    name: "nonexistent other-session path is withheld",
    cited: ".scratch/dispatch-skills/20261022T0000Z-other/absent.ts",
    files: [],
    expected:
      "- `.scratch/dispatch-skills/20261022T0000Z-other/absent.ts`: session",
    counts: [0, 0, 1],
  },
  {
    name: "nonexistent unrenderable path is withheld",
    cited: "{{x}}/absent.ts",
    files: [],
    expected: "- `{ {x} }/absent.ts`: unrenderable name",
    counts: [0, 0, 1],
  },
  {
    name: "tracked deleted match is unresolved",
    cited: "deleted.ts",
    files: [],
    deleted: "lib/deleted.ts",
    expected: "- `deleted.ts`: no match",
    counts: [0, 1, 0],
  },
];

test(`fix-review-lite citation resolution resolves, lists, withholds and unresolves matches`, async () => {
  for (const {
    name,
    cited,
    files,
    deleted,
    expected,
    counts,
  } of citationCases) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
    const f = await fixture();

    try {
      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
      await reviewed(f);

      for (const file of files) {
        put(f, file);
      }

      gitStub(
        f,
        defined((deleted ?? "").length) > 0
          ? [...files, defined(deleted)]
          : files,
        () => ({
          exit: 1,
          stderr: "",
          stdout: `+Cites \`${cited}:1-3\`.\n`,
        })
      );
      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
      const { exit, value, text } = await brief(f);
      assert.equal(exit, 0, name);

      let section: string;

      if (Math.abs(counts[0] ?? 0) > 0) {
        section = "Citations from";
      } else if (Math.abs(counts[1] ?? 0) > 0) {
        section = "Unresolved citations";
      } else {
        section = "Withheld paths";
      }

      const body = text.split(`- ${section}`)[1]?.split("\n\n")[1];
      assert.ok(body?.split("\n").includes(expected) === true, body);
      assert.deepEqual(
        [
          defined(value)["citations"],
          defined(value)["unresolved"],
          defined(value)["withheld"],
        ],
        counts,
        name
      );
    } finally {
      f.cleanup();
    }
  }
});

for (const aliases of [
  ["writer.ts", "lib/writer.ts"],
  ["lib/writer.ts", "writer.ts"],
]) {
  test(`fix-review-lite citation resolution: keeps one span when ${aliases[0]} appears first`, async () => {
    const f = await fixture();

    try {
      await reviewed(f);
      put(f, "lib/writer.ts");
      const citations = aliases.map((alias) => `\`${alias}:1-3\``);
      gitStub(f, ["lib/writer.ts"], () => ({
        exit: 1,
        stderr: "",
        stdout: `+Cites ${citations.join(" and ")}.\n`,
      }));
      const { exit, value, text } = await brief(f);
      assert.equal(exit, 0);
      assert.equal(text.split("- `lib/writer.ts:1-3`").length - 1, 1);
      assert.deepEqual(
        [
          defined(value)["citations"],
          defined(value)["unresolved"],
          defined(value)["withheld"],
        ],
        [1, 0, 0]
      );
    } finally {
      f.cleanup();
    }
  });
}

test("fix-review-lite consumer search excludes sessions roots and unlisted paths", async () => {
  // fix-review-lite consumer search: excludes the sessions root and each flagged listed path, unsafe paths as globs
  {
    const f = await fixture();

    try {
      await reviewed(f);
      put(f, "skills/writer.ts");
      put(f, ".env");
      put(f, "src/secrets.ts");
      put(f, "weird secret.txt");
      gitStub(f, [
        "skills/writer.ts",
        ".env",
        "src/secrets.ts",
        "weird secret.txt",
      ]);
      const { exit, text } = await brief(f);
      assert.equal(exit, 0);
      assert.match(text, /git grep -n -I -F --untracked -e <name> -- \. /u);
      assert.ok(!text.includes("-l -I"), "no names-only fallback");
      assert.ok(text.includes('":(exclude,literal).scratch/dispatch-skills"'));
      assert.ok(text.includes('":(exclude,literal).env"'));
      assert.ok(text.includes('":(exclude,literal)src/secrets.ts"'));
      assert.ok(text.includes('":(exclude,glob)weird?secret.txt"'));
      assert.ok(text.includes("`weird secret.txt`: sensitive"));
    } finally {
      f.cleanup();
    }
  }

  // fix-review-lite consumer search: a session outside the repository adds no sessions-root exclude
  {
    const f = await fixture();

    try {
      await reviewed(f);
      // The repository is a subfolder of the virtual root, so the session and its sessions root sit outside it.
      const repo = path.join(f.root, "repo");
      fs.mkdirSync(repo, { recursive: true });
      const manifest = path.join(f.session, "manifest.json");
      fs.writeFileSync(
        manifest,
        JSON.stringify({
          ...JSON.parse(fs.readFileSync(manifest, "utf-8")),
          repositoryRoot: fs.realpathSync(repo),
        })
      );
      put(f, "repo/skills/writer.ts");
      gitStub(f, ["skills/writer.ts"]);
      const { exit, text } = await brief(f);
      assert.equal(exit, 0);
      assert.ok(
        text.includes("`skills/writer.ts:12-30`") ||
          text.includes("`skills/writer.ts:12`"),
        "repository citation kept"
      );
      assert.ok(
        !text.includes(":(exclude"),
        "no exclude for the outside sessions root"
      );
    } finally {
      f.cleanup();
    }
  }

  // fix-review-lite consumer search: a listed path cited as unrenderable gets one glob exclude, an unlisted one none
  {
    const f = await fixture();

    try {
      await reviewed(f);
      put(f, "{{x}}/a.md");
      put(f, "{{x}}/.env");
      put(f, "skills/writer.ts");

      const diff = `${[
        "--- a/work.plan.md",
        "+++ b/work.plan.md",
        "@@ -1 +1,3 @@",
        " # Work",
        "+Cites `{{x}}/a.md:1`, `{{x}}/.env:1` and `{{y}}/b.md:1`.",
      ].join("\n")}\n`;

      gitStub(f, ["{{x}}/a.md", "{{x}}/.env", "skills/writer.ts"], () => ({
        exit: 1,
        stdout: diff,
        stderr: "",
      }));
      const { exit, text } = await brief(f);
      assert.equal(exit, 0);
      assert.ok(text.includes("`{ {x} }/a.md`: unrenderable name"));
      assert.ok(text.includes("`{ {y} }/b.md`: unrenderable name"));
      assert.equal(text.split('":(exclude,glob)??x??/a.md"').length - 1, 1);
      // Sensitive and cited as unrenderable: one exclude, not one per reason.
      assert.equal(text.split('":(exclude,glob)??x??/.env"').length - 1, 1);
      assert.ok(
        !text.includes("??y??"),
        "unlisted unrenderable citation adds no exclude"
      );
    } finally {
      f.cleanup();
    }
  }
});

const diffCiting = (cited: string) =>
  `${[
    "--- a/work.plan.md",
    "+++ b/work.plan.md",
    "@@ -1 +1,2 @@",
    " # Work",
    `+Cites \`${cited}\`.`,
  ].join("\n")}\n`;

const gitRuns = (result: GitResult | Error) => async () => {
  await Promise.resolve();

  if (result instanceof Error) {
    throw result;
  }

  return result;
};

test("fix-review-lite consumer search: an unrenderable exclude from one diff never reaches the brief of a later diff", async () => {
  const f = await fixture();

  try {
    await reviewed(f);
    put(f, "{{x}}/a.md");
    put(f, "skills/writer.ts");
    let current = diffCiting("{{x}}/a.md:1");

    gitStub(f, ["{{x}}/a.md", "skills/writer.ts"], () => ({
      exit: 1,
      stdout: current,
      stderr: "",
    }));
    const first = await brief(f);
    assert.equal(first.exit, 0);
    assert.ok(first.text.includes('":(exclude,glob)??x??/a.md"'));

    current = diffCiting("skills/writer.ts:1");
    fs.appendFileSync(f.plan, "\nAnother edit.\n");
    const second = await brief(f);
    assert.equal(second.exit, 0);
    assert.ok(second.text.includes("`skills/writer.ts:1`"));
    assert.ok(!second.text.includes("??x??"));
    assert.ok(!second.text.includes("unrenderable name"));
  } finally {
    f.cleanup();
  }
});

test("input diff: a Git failure comes back as a result and never throws", async () => {
  const f = await fixture();

  const inputs = [
    {
      name: "exit 0 is unchanged",
      result: { exit: 0, stdout: "", stderr: "" },
      expected: { ok: true, changed: false, stdout: "" },
    },
    {
      name: "exit 1 with output is changed",
      result: { exit: 1, stdout: DIFF, stderr: "" },
      expected: { ok: true, changed: true, stdout: DIFF },
    },
    {
      name: "exit 1 without output reports the Git exit",
      result: { exit: 1, stdout: "", stderr: "" },
      expected: { ok: false, reason: "git diff exited 1" },
    },
    {
      name: "another exit reports stderr",
      result: { exit: 128, stdout: "", stderr: "fatal: bad path" },
      expected: { ok: false, reason: "fatal: bad path" },
    },
    {
      name: "a spawn failure reports its message",
      result: new Error("spawn git ENOENT"),
      expected: {
        ok: false,
        reason: `spawn git ENOENT; Git did not start (no code): git diff in ${f.root}`,
      },
    },
  ];

  try {
    const results = await Promise.all(
      inputs.map(
        async ({ result }) =>
          await inputDiff(
            { ...f.deps, run: gitRuns(result) },
            f.root,
            "before.md",
            "after.md"
          )
      )
    );

    for (const [index, { name, expected }] of inputs.entries()) {
      assert.deepEqual(results[index], expected, name);
    }
  } finally {
    f.cleanup();
  }
});

test("fix-review-lite citations: a leading ./ normalizes to the repository path, so one citation is kept once", async () => {
  const f = await fixture();

  try {
    await reviewed(f);
    put(f, "skills/writer.ts");

    const diff = `${[
      "--- a/work.plan.md",
      "+++ b/work.plan.md",
      "@@ -1 +1,3 @@",
      " # Work",
      "+Cites `./skills/writer.ts:12` and `skills/writer.ts:12`.",
    ].join("\n")}\n`;

    gitStub(f, ["skills/writer.ts"], () => ({
      exit: 1,
      stdout: diff,
      stderr: "",
    }));
    const { exit, value, text } = await brief(f);
    assert.equal(exit, 0);
    assert.ok(!text.includes("./skills"), "no unnormalized path");
    assert.equal(text.split("`skills/writer.ts:12`").length - 1, 1);
    assert.equal(defined(value)["citations"], 1);
  } finally {
    f.cleanup();
  }
});

test("fix-review-lite withholding: a sensitive listed path with braces renders withheld and as a glob exclude", async () => {
  const f = await fixture();

  try {
    await reviewed(f);
    const rel = "{{cookiecutter.slug}}/.env";
    put(f, rel);
    put(f, "skills/writer.ts");
    gitStub(f, [rel, "skills/writer.ts"]);
    const { exit, text } = await brief(f);
    assert.equal(exit, 0);
    assert.ok(text.includes("`{ {cookiecutter.slug} }/.env`: sensitive"));
    assert.ok(text.includes(":(exclude,glob)??cookiecutter.slug??/.env"));
    assert.doesNotMatch(text, /\{\{cookiecutter/u);
  } finally {
    f.cleanup();
  }
});

test("fix-review-lite citations: a name with braces or a link opener is withheld as unrenderable and the brief renders", async () => {
  const f = await fixture();

  try {
    await reviewed(f);
    put(f, "skills/writer.ts");

    const diff = `${[
      "--- a/work.plan.md",
      "+++ b/work.plan.md",
      "@@ -1 +1,3 @@",
      " # Work",
      "+Cites `{{x}}/a.md:1`, `[a](b).md:1` and `skills/writer.ts:12`.",
    ].join("\n")}\n`;

    gitStub(f, ["skills/writer.ts"], () => ({
      exit: 1,
      stdout: diff,
      stderr: "",
    }));
    const { exit, value, text } = await brief(f);
    assert.equal(exit, 0);
    assert.ok(text.includes("`{ {x} }/a.md`: unrenderable name"));
    assert.ok(text.includes("`[a] (b).md`: unrenderable name"));
    assert.ok(text.includes("`skills/writer.ts:12`"));
    assert.equal(defined(value)["citations"], 1);
  } finally {
    f.cleanup();
  }
});

test("fix-review-lite questions: list only accepted findings and neutralize reviewer text on one line", async () => {
  const f = await fixture();

  try {
    // eslint-disable-next-line typescript/promise-function-async -- mock returns a Promise; async would require a no-op await
    f.deps.delegate = () =>
      Promise.resolve({
        outcome: {
          status: "ok",
          text: JSON.stringify({
            status: "FINDINGS",
            findings: [
              {
                impact: "degrades",
                trigger: "realistic",
                tag: "reliability",
                locus: "§ Work",
                defect:
                  "Line one\n## Heading <!-- hidden --> {{slot}} [text](docs/a.md)",
                proposedFix: "Keep writes isolated",
              },
              {
                impact: "degrades",
                trigger: "realistic",
                tag: "reliability",
                locus: "§ Other",
                defect: "Rejected defect",
                proposedFix: "Not applied",
              },
            ],
          }),
          resume: null,
          sessionId: null,
        },
        invocations: [],
      });
    const callResult4 = await f.call();

    assert.equal(callResult4.exit, 0);
    await f.add("ruling", {
      subject: "review:plan-work.plan:R1-F001",
      ruling: "accepted",
      fix: "proposed",
      rationale: "Applied",
    });
    await f.add("ruling", {
      subject: "review:plan-work.plan:R1-F002",
      ruling: "rejected",
      rationale: "Not needed",
    });
    fs.appendFileSync(f.plan, "\n## Fix\nChanged.\n");
    put(f, "skills/writer.ts");
    gitStub(f, ["skills/writer.ts"]);
    const { exit, text } = await brief(f);
    assert.equal(exit, 0);
    assert.ok(text.includes("R1-F001"));
    assert.ok(text.includes("Proposed fix: Keep writes isolated"));
    assert.ok(!text.includes("Not applied"));
    assert.ok(!text.includes("R1-F002"));
    assert.ok(!text.includes("Rejected defect"));
    assert.ok(!text.split("\n").some((line) => line.startsWith("## Heading")));
    assert.ok(!text.includes("<!-- hidden -->"));
    assert.ok(text.includes("{ {slot} }"));
    assert.ok(text.includes("] (docs/a.md)"));
  } finally {
    f.cleanup();
  }
});

test("fix-review-lite questions: a trigger-only ruling lowers the accepted finding severity", async () => {
  const f = await fixture();

  try {
    // eslint-disable-next-line typescript/promise-function-async -- mock returns a Promise; async would require a no-op await
    f.deps.delegate = () =>
      Promise.resolve({
        outcome: {
          status: "ok",
          text: JSON.stringify({
            status: "FINDINGS",
            findings: [
              {
                impact: "blocks",
                trigger: "realistic",
                tag: "reliability",
                locus: "§ Work",
                defect: "Writes are lost",
                proposedFix: "Keep writes isolated",
              },
            ],
          }),
          resume: null,
          sessionId: null,
        },
        invocations: [],
      });
    const callResult = await f.call();

    assert.equal(callResult.exit, 0);
    await f.add("ruling", {
      subject: "review:plan-work.plan:R1-F001",
      ruling: "accepted",
      trigger: "contrived",
      fix: "proposed",
      rationale: "trigger: only a contrived path loses writes",
    });
    fs.appendFileSync(f.plan, "\n## Fix\nChanged.\n");
    put(f, "skills/writer.ts");
    gitStub(f, ["skills/writer.ts"]);
    const { exit, text } = await brief(f);

    assert.equal(exit, 0);
    assert.ok(text.includes("- R1-F001 SHOULD § Work: Writes are lost"));
  } finally {
    f.cleanup();
  }
});

const singleReviewReply = (proposedFix: string) =>
  JSON.stringify({
    status: "FINDINGS",
    findings: [
      {
        impact: "degrades",
        trigger: "realistic",
        tag: "reliability",
        locus: "§ Work",
        defect: "Writes are lost",
        proposedFix,
      },
    ],
  });

test("fix-review-lite questions: alternate fixes from two reviewers follow the accepted question line", async () => {
  const f = await fixture();

  try {
    // eslint-disable-next-line typescript/promise-function-async -- mock returns a Promise; async would require a no-op await
    f.deps.delegate = (provider) =>
      Promise.resolve({
        outcome: {
          status: "ok",
          text: singleReviewReply(
            provider === "agy"
              ? "Use an atomic rename"
              : "Serialize all writes with a queue"
          ),
          resume: null,
          sessionId: null,
        },
        invocations: [],
      });
    const callResult = await f.call();

    assert.equal(callResult.exit, 0);
    await f.add("ruling", {
      subject: "review:plan-work.plan:R1-F001",
      ruling: "accepted",
      fix: "proposed",
      rationale: "Applied",
    });
    fs.appendFileSync(f.plan, "\n## Fix\nChanged.\n");
    put(f, "skills/writer.ts");
    gitStub(f, ["skills/writer.ts"]);
    const { exit, text } = await brief(f);

    assert.equal(exit, 0);
    const lines = text.split("\n");
    const question = lines.findIndex((line) => line.startsWith("- R1-F001 "));
    assert.notEqual(question, -1);
    assert.match(lines[question] ?? "", /Proposed fix: Serialize all writes/u);
    assert.equal(
      lines[question + 1],
      "  - Alternate fix: Use an atomic rename"
    );
    assert.equal(
      lines.filter((line) => line.startsWith("- R1-F001 ")).length,
      1
    );
  } finally {
    f.cleanup();
  }
});

test("fix-review-lite questions: alternate fixes keep every line when the question clips and the alternates exceed 400 bytes", async () => {
  const f = await fixture();

  try {
    const alpha = `Alpha fix ${"a".repeat(240)}`;
    const beta = `Beta fix ${"b".repeat(240)}`;

    // eslint-disable-next-line typescript/promise-function-async -- mock returns a Promise; async would require a no-op await
    f.deps.delegate = () =>
      Promise.resolve({
        outcome: {
          status: "ok",
          text: JSON.stringify({
            status: "FINDINGS",
            findings: [
              {
                impact: "degrades",
                trigger: "realistic",
                tag: "reliability",
                locus: "§ Work",
                defect: "Writes are lost",
                proposedFix: "Serialize all writes with a queue",
              },
              {
                impact: "degrades",
                trigger: "realistic",
                tag: "reliability",
                locus: "§ Work",
                defect: "Writes are lost",
                proposedFix: alpha,
              },
              {
                impact: "degrades",
                trigger: "realistic",
                tag: "reliability",
                locus: "§ Work",
                defect: "Writes are lost",
                proposedFix: beta,
              },
            ],
          }),
          resume: null,
          sessionId: null,
        },
        invocations: [],
      });
    const callResult = await f.call();

    assert.equal(callResult.exit, 0);
    await f.add("ruling", {
      subject: "review:plan-work.plan:R1-F001",
      ruling: "accepted",
      fix: "proposed",
      rationale: "Long ruling ".concat("r".repeat(450)),
    });
    fs.appendFileSync(f.plan, "\n## Fix\nChanged.\n");
    put(f, "skills/writer.ts");
    gitStub(f, ["skills/writer.ts"]);
    const { exit, text } = await brief(f);

    assert.equal(exit, 0);
    const lines = text.split("\n");
    const question = lines.findIndex((line) => line.startsWith("- R1-F001 "));
    assert.notEqual(question, -1);
    assert.ok(Buffer.byteLength(lines[question] ?? "", "utf-8") <= 400);
    assert.equal(lines[question + 1], `  - Alternate fix: ${alpha}`);
    assert.equal(lines[question + 2], `  - Alternate fix: ${beta}`);
  } finally {
    f.cleanup();
  }
});

const findingReply = (defect: string) =>
  JSON.stringify({
    status: "FINDINGS",
    findings: [
      {
        impact: "degrades",
        trigger: "realistic",
        tag: "reliability",
        locus: "§ Work",
        defect,
        proposedFix: "Serialize all writes with a queue",
      },
    ],
  });

// Rewrites the newest stored ruling's fix as an earlier version stored it; undefined removes the field.
const storeRulingFix = (f: Fixture, fix: string | undefined) => {
  const ledger = path.join(f.session, "ledger.jsonl");

  const rows = fs
    .readFileSync(ledger, "utf-8")
    .trimEnd()
    .split("\n")
    .map((row) => parseJson(row, jsonObject));

  const ruling = defined(rows.findLast((row) => row["kind"] === "ruling"));
  const data = narrow(ruling["data"], jsonObject);

  const next =
    fix === undefined
      ? Object.fromEntries(
          Object.entries(data).filter(([key]) => key !== "fix")
        )
      : { ...data, fix };

  rows[rows.indexOf(ruling)] = { ...ruling, data: next };
  fs.writeFileSync(
    ledger,
    `${rows.map((row) => JSON.stringify(row)).join("\n")}\n`
  );
};

// One plan review whose single finding has `defect`; its accepted ruling stores `fix`, then the plan gains a fix.
const acceptedFinding = async (
  f: Fixture,
  defect: string,
  fix: string | undefined
) => {
  // eslint-disable-next-line typescript/promise-function-async -- mock returns a Promise; async would require a no-op await
  f.deps.delegate = () =>
    Promise.resolve({
      outcome: {
        status: "ok",
        text: findingReply(defect),
        resume: null,
        sessionId: null,
      },
      invocations: [],
    });
  const callResult = await f.call();

  assert.equal(callResult.exit, 0);
  await f.add("ruling", {
    subject: "review:plan-work.plan:R1-F001",
    ruling: "accepted",
    fix: "proposed",
    rationale: "Applied",
  });
  storeRulingFix(f, fix);
  fs.appendFileSync(f.plan, "\n## Fix\nChanged.\n");
  put(f, "skills/writer.ts");
  gitStub(f, ["skills/writer.ts"]);
};

const questionLines = (text: string) => {
  const lines = text.split("\n");
  const question = lines.findIndex((line) => line.startsWith("- R1-F001 "));

  assert.notEqual(question, -1, "the accepted finding is listed");

  return { lines, question };
};

// The finding line of the default test defect, as the renderer wrote it before fix choices.
const PRIOR_FINDING_LINE =
  "- R1-F001 SHOULD § Work: Writes are lost — Proposed fix: Serialize all writes with a queue — ruling: Applied";

test("fix choice: an alternative choice adds its line and the whole defect line after the finding line", async () => {
  const f = await fixture();

  try {
    const defect = "Writes are lost. ".padEnd(800, "w");
    const choice = "alternative: atomic rename covers both writers";
    await acceptedFinding(f, defect, choice);
    const { exit, output, text } = await brief(f);

    assert.equal(exit, 0);
    const { lines, question } = questionLines(text);
    assert.ok(Buffer.byteLength(defined(lines[question])) <= 400);
    assert.ok(
      defined(lines[question]).startsWith(
        "- R1-F001 SHOULD § Work: Writes are lost. w"
      )
    );
    assert.equal(lines[question + 1], `  - Fix choice: ${choice}`);
    assert.equal(lines[question + 2], `  - Defect: ${defect}`);
    assert.match(output.summary, /1 accepted, /u);
  } finally {
    f.cleanup();
  }
});

test("fix choice: a proposed choice renders its line and no defect line", async () => {
  const f = await fixture();

  try {
    await acceptedFinding(f, "Writes are lost", "proposed");
    const { exit, text } = await brief(f);

    assert.equal(exit, 0);
    const { lines, question } = questionLines(text);
    assert.equal(lines[question], PRIOR_FINDING_LINE);
    assert.equal(lines[question + 1], "  - Fix choice: proposed");
    assert.ok(!text.includes("  - Defect:"));
  } finally {
    f.cleanup();
  }
});

test("fix choice: a ruling without fix renders the earlier entry bytes and no fix-choice line", async () => {
  const f = await fixture();

  try {
    await acceptedFinding(f, "Writes are lost", undefined);
    const { exit, text } = await brief(f);

    assert.equal(exit, 0);
    const { lines, question } = questionLines(text);
    assert.equal(lines[question], PRIOR_FINDING_LINE);
    assert.ok(!(lines[question + 1] ?? "").startsWith("  - "));
    assert.ok(!text.includes("Fix choice:"));
  } finally {
    f.cleanup();
  }
});

for (const fix of ["", "   "]) {
  test(`fix choice: a blank fix ${JSON.stringify(fix)} renders the earlier entry bytes and no fix-choice line`, async () => {
    const f = await fixture();

    try {
      await acceptedFinding(f, "Writes are lost", fix);
      const { exit, text } = await brief(f);

      assert.equal(exit, 0);
      const { lines, question } = questionLines(text);
      assert.equal(lines[question], PRIOR_FINDING_LINE);
      assert.ok(!text.includes("Fix choice:"));
    } finally {
      f.cleanup();
    }
  });
}

test("fix choice: a choice over 400 bytes clips to 400 bytes and the finding line keeps its defect", async () => {
  const f = await fixture();

  try {
    await acceptedFinding(
      f,
      "Writes are lost",
      `alternative: ${"x".repeat(450)}`
    );
    const { exit, text } = await brief(f);

    assert.equal(exit, 0);
    const { lines, question } = questionLines(text);
    const choice = defined(lines[question + 1]);
    assert.ok(choice.startsWith("  - Fix choice: alternative: xxx"));
    assert.equal(Buffer.byteLength(choice, "utf-8"), 400);
    assert.equal(lines[question], PRIOR_FINDING_LINE);
  } finally {
    f.cleanup();
  }
});

test("fix choice: a 1,500 byte defect keeps the finding line and clips the whole defect line to 1,024 bytes", async () => {
  const f = await fixture();

  try {
    const defect = "Writes are lost. ".padEnd(1500, "w");
    await acceptedFinding(
      f,
      defect,
      "alternative: atomic rename covers both writers"
    );
    const { exit, text } = await brief(f);

    assert.equal(exit, 0);
    const { lines, question } = questionLines(text);
    assert.equal(
      lines[question],
      clipBytes(
        `- R1-F001 SHOULD § Work: ${defect} — Proposed fix: Serialize all writes with a queue — ruling: Applied`,
        400
      )
    );
    assert.equal(lines[question + 2], clipBytes(`  - Defect: ${defect}`, 1024));
    assert.equal(
      Buffer.byteLength(defined(lines[question + 2]), "utf-8"),
      1024
    );
  } finally {
    f.cleanup();
  }
});

test("fix choice: a finding without a string defect gets no defect line", async () => {
  const f = await fixture();

  try {
    await acceptedFinding(
      f,
      "Writes are lost",
      "alternative: atomic rename covers both writers"
    );
    const findingsPath = path.join(f.directory, "round-1", "findings.json");
    const report = readJson(findingsPath, jsonObject);
    const [first, ...others] = narrow(report["findings"], listOf(jsonObject));
    const finding = { ...defined(first), defect: 42 };

    fs.writeFileSync(
      findingsPath,
      JSON.stringify({ ...report, findings: [finding, ...others] })
    );
    const { exit, text } = await brief(f);

    assert.equal(exit, 0);
    const { lines, question } = questionLines(text);
    assert.equal(
      lines[question + 1],
      "  - Fix choice: alternative: atomic rename covers both writers"
    );
    assert.ok(!text.includes("  - Defect:"));
  } finally {
    f.cleanup();
  }
});

test("fix choice: the choice line follows the alternate lines and the whole defect follows the choice", async () => {
  const f = await fixture();

  try {
    // eslint-disable-next-line typescript/promise-function-async -- mock returns a Promise; async would require a no-op await
    f.deps.delegate = (provider) =>
      Promise.resolve({
        outcome: {
          status: "ok",
          text: singleReviewReply(
            provider === "agy"
              ? "Use an atomic rename"
              : "Serialize all writes with a queue"
          ),
          resume: null,
          sessionId: null,
        },
        invocations: [],
      });
    const callResult = await f.call();

    assert.equal(callResult.exit, 0);
    await f.add("ruling", {
      subject: "review:plan-work.plan:R1-F001",
      ruling: "accepted",
      fix: "proposed",
      rationale: "Applied",
    });
    storeRulingFix(f, "alternative: atomic rename covers both writers");
    fs.appendFileSync(f.plan, "\n## Fix\nChanged.\n");
    put(f, "skills/writer.ts");
    gitStub(f, ["skills/writer.ts"]);
    const { exit, text } = await brief(f);

    assert.equal(exit, 0);
    const { lines, question } = questionLines(text);
    assert.equal(
      lines[question + 1],
      "  - Alternate fix: Use an atomic rename"
    );
    assert.equal(
      lines[question + 2],
      "  - Fix choice: alternative: atomic rename covers both writers"
    );
    assert.equal(lines[question + 3], "  - Defect: Writes are lost");
  } finally {
    f.cleanup();
  }
});

test("shared bar: the brief carries the fix bar and new-mechanism lines byte-identical to the quality bar", async () => {
  // NOTE: parity: fix-review-lite.ts copies these quality-bar lines into the brief and faults when one is missing (the next tests).
  const f = await fixture();

  try {
    await reviewed(f);
    put(f, "skills/writer.ts");
    gitStub(f, ["skills/writer.ts"]);
    const { exit, text } = await brief(f);

    const bar = fs.readFileSync(
      path.resolve("skills/dispatch/references/templates/quality-bar.md"),
      "utf-8"
    );

    assert.equal(exit, 0);

    for (const prefix of ["- Fix bar:", "- New-mechanism bar:"]) {
      const source = defined(
        bar.split("\n").find((line) => line.startsWith(prefix))
      );

      assert.equal(
        text.split("\n").filter((line) => line === source).length,
        1
      );
    }
  } finally {
    f.cleanup();
  }
});

for (const [label, line] of [
  ["Fix bar", "- Fix bar:"],
  ["New-mechanism bar", "- New-mechanism bar:"],
] as const) {
  test(`shared bar: a quality bar without the ${label} line faults and names it`, async () => {
    const f = await fixture();

    try {
      await reviewed(f);
      put(f, "skills/writer.ts");
      gitStub(f, ["skills/writer.ts"]);

      const bar = path.join(
        f.deps.skillRoot,
        "references",
        "templates",
        "quality-bar.md"
      );

      fs.writeFileSync(
        bar,
        fs
          .readFileSync(bar, "utf-8")
          .replace(line, `${line.slice(0, -1)} rule:`)
      );
      const { exit, output } = await brief(f);

      assert.equal(exit, 2);
      assert.equal(output.reason, "fault");
      assert.ok(output.summary.includes(label), output.summary);
    } finally {
      f.cleanup();
    }
  });
}

test("fix-review-lite repeat: a repeat after a further edit diffs from the same round input with the same note key", async () => {
  const f = await fixture();

  try {
    await reviewed(f);
    put(f, "skills/writer.ts");
    const calls = gitStub(f, ["skills/writer.ts"]);
    const first = await brief(f);
    assert.equal(first.exit, 0);
    fs.appendFileSync(f.plan, "\nAnother edit.\n");
    const second = await brief(f);
    assert.equal(second.exit, 0);
    const diffs = calls.filter((argv) => argv[1] === "diff");
    assert.equal(diffs.length, 2);
    const input = path.join(f.directory, "round-1.input.md");
    assert.equal(defined(diffs[0]).at(-2), input);
    assert.equal(defined(diffs[1]).at(-2), input);
    assert.equal(
      defined(first.value)["noteKey"],
      defined(second.value)["noteKey"]
    );
  } finally {
    f.cleanup();
  }
});

test("fix-review-lite verification: an accepted MUST renders, launches the utility explorer and carries its question on a first, repeat and later-batch render", async () => {
  const f = await fixture();

  try {
    // eslint-disable-next-line typescript/promise-function-async -- mock returns a Promise; async would require a no-op await
    f.deps.delegate = () =>
      Promise.resolve({
        outcome: {
          status: "ok",
          text: findingsReport("§ Work", "Writes are lost", "MUST"),
          resume: null,
          sessionId: null,
        },
        invocations: [],
      });
    await reviewed(f);
    put(f, "skills/writer.ts");
    gitStub(f, ["skills/writer.ts"]);
    const launched: [string, string][] = [];

    f.deps.launch = (role, file) => {
      launched.push([role, file]);
    };

    const renders = [];
    renders.push(await brief(f));
    fs.appendFileSync(f.plan, "\nAnother edit.\n");
    renders.push(await brief(f));
    const { noteKey } = defined(renders[1]?.value);

    await appendRecord(
      f.session,
      {
        kind: "note",
        by: "orchestrator",
        key: narrow(noteKey, textCheck),
        data: { text: "Checked" },
      },
      f.deps
    );

    renders.push(await brief(f));

    assert.deepEqual(
      renders.map(({ exit }) => exit),
      [0, 0, 0]
    );

    assert.equal(
      defined(renders[0]?.value)["noteKey"],
      defined(renders[1]?.value)["noteKey"]
    );

    assert.match(
      narrow(defined(renders[2]?.value)["noteKey"], textCheck),
      /:2$/u
    );
    assert.deepEqual(
      launched,
      renders.map(({ value }) => [
        "utility",
        narrow(defined(value)["briefPath"], textCheck),
      ])
    );

    for (const { text } of renders) {
      assert.ok(text.includes("- R1-F001 MUST § Work: Writes are lost"));
    }
  } finally {
    f.cleanup();
  }
});

test("fix-review-lite advisory notes: the ordinal skips past existing keys, ignores other keys and a note under it appends", async () => {
  const f = await fixture();

  try {
    await reviewed(f);
    put(f, "skills/writer.ts");
    gitStub(f, ["skills/writer.ts"]);
    const prefix = "fix-review-lite:plan-work.plan:1:";

    for (const suffix of ["1", "3", "x", "0"]) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
      await appendRecord(
        f.session,
        {
          kind: "note",
          by: "orchestrator",
          key: prefix + suffix,
          data: { text: "Checked <!-- odd --> text" },
        },
        f.deps
      );
    }

    const { exit, value } = await brief(f);
    assert.equal(exit, 0);
    assert.equal(defined(value)["noteKey"], `${prefix}4`);

    const appendRecordResult = await appendRecord(
      f.session,
      {
        kind: "note",
        by: "orchestrator",
        key: defined(value)["noteKey"],
        data: { text: "Advisory result" },
      },
      f.deps
    );

    assert.equal(appendRecordResult.deduped, false);
  } finally {
    f.cleanup();
  }
});

test("fix-review-lite advisory notes: the ordinal passes nine, so notes 1 to 10 make the next ordinal 11", async () => {
  const f = await fixture();

  try {
    await reviewed(f);
    put(f, "skills/writer.ts");
    gitStub(f, ["skills/writer.ts"]);
    const prefix = "fix-review-lite:plan-work.plan:1:";

    for (let ordinal = 1; ordinal <= 10; ordinal += 1) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
      await appendRecord(
        f.session,
        {
          kind: "note",
          by: "orchestrator",
          key: prefix + String(ordinal),
          data: { text: "Checked" },
        },
        f.deps
      );
    }

    const { exit, value } = await brief(f);
    assert.equal(exit, 0);
    assert.equal(defined(value)["noteKey"], `${prefix}11`);
  } finally {
    f.cleanup();
  }
});

test("note skeleton: the summary keeps the absolute path and the filled note appends under the displayed key", async () => {
  const f = await fixture();

  try {
    await reviewed(f);
    gitStub(f, ["skills/writer.ts"]);
    const { exit, output, value } = await brief(f);
    assert.equal(exit, 0);
    const [head, json] = output.summary.split("; skeleton ");
    assert.match(
      defined(head),
      /1 accepted, 0 citations, 1 unresolved, 0 withheld/u
    );
    assert.ok(defined(head).includes(narrow(value?.["briefPath"], textCheck)));
    assert.ok((json ?? "").length > 0, "summary must include a note skeleton");
    // eslint-disable-next-line typescript/no-unsafe-assignment -- test binds the untyped JSON/fixture surface for assertions; narrowing would not change assertions
    const skeleton = JSON.parse(defined(json));
    assert.deepEqual(skeleton, {
      kind: "note",
      by: "orchestrator",
      key: defined(value)["noteKey"],
      data: {
        text: "kind plan; raised <n>; confirmed <n>; unhandled mechanism <raised>/<confirmed>; rejected <id: evidence | none>",
      },
    });
    assert.deepEqual(defined(value)["noteSkeleton"], skeleton);

    const filled = {
      ...skeleton,
      data: {
        text: "kind plan; raised 1; confirmed 1; unhandled mechanism 0/0; rejected none; mode explorer",
      },
    };

    const appended = await appendRecords(f.session, filled, f.deps);
    assert.equal(appended.deduped, false);
    assert.equal(foldLedger(f.session).records.at(-1)?.key, skeleton.key);
  } finally {
    f.cleanup();
  }
});

for (const [label, basename, model, keepLaunch, sessionBytes] of [
  ["shortens a long absolute path", "work.plan", "haiku", true, 950],
  [
    "prioritizes the launch line over a long prefix",
    `${"a".repeat(245)}.plan`,
    "h".repeat(240),
    true,
    600,
  ],
  [
    "clips a long launch line after giving up the prefix",
    `${"a".repeat(245)}.plan`,
    "界".repeat(230),
    false,
    600,
  ],
] as const) {
  test(`note skeleton: ${label}`, async () => {
    const f = await fixture();

    try {
      const segments =
        sessionBytes === 950 ? [180, 180, 180, 180, 130] : [180, 180, 100];

      const parent = path.join(
        f.root,
        ...segments.map((size) => "s".repeat(size))
      );

      const folder = path.basename(f.session);

      const session = path.join(
        parent,
        "s".repeat(sessionBytes - 2 - Buffer.byteLength(parent + folder)),
        folder
      );

      fs.mkdirSync(session, { recursive: true });

      // eslint-disable-next-line typescript/no-unsafe-assignment -- test binds the untyped JSON/fixture surface for assertions; narrowing would not change assertions
      const manifest = JSON.parse(
        fs.readFileSync(path.join(f.session, "manifest.json"), "utf-8")
      );

      fs.writeFileSync(
        path.join(session, "manifest.json"),
        JSON.stringify({ ...manifest, folderName: path.basename(session) })
      );

      const artifact = f.artifact(
        `${basename}.md`,
        planSource("Original body.")
      );

      const review = `plan-${basename}`;
      const target = { ...f, session };
      await reviewed(f);
      const round = path.join(session, ".state", "reviews", review, "round-1");
      fs.mkdirSync(round, { recursive: true });
      const originalRound = path.join(f.directory, "round-1");
      fs.copyFileSync(
        path.join(originalRound, "findings.json"),
        path.join(round, "findings.json")
      );
      const metadata = narrow(f.read(1, "round.json"), jsonObject);
      fs.writeFileSync(
        path.join(round, "round.json"),
        JSON.stringify({ ...metadata, artifactPath: artifact })
      );
      await appendRecords(
        session,
        {
          kind: "ruling",
          by: "orchestrator",
          key: "accepted-finding",
          data: {
            subject: `review:${review}:R1-F001`,
            ruling: "accepted",
            fix: "proposed",
            rationale: "Applied",
          },
        },
        f.deps
      );
      fs.appendFileSync(artifact, "\n## Fix\nChanged.\n");
      gitStub(f, ["skills/writer.ts"]);
      fs.writeFileSync(
        path.join(f.deps.skillRoot, "config.jsonc"),
        JSON.stringify({
          reasoning: {
            codex: { targets: [{ low: { model: "reader" } }] },
          },
          utility: {
            claude: { model, effort: "medium", "context-limit": 150_000 },
          },
        })
      );
      const { exit, output, value } = await brief(target, artifact);
      assert.equal(exit, 0);
      const [head, json] = output.summary.split("; skeleton ");
      assert.ok(
        (json ?? "").length > 0,
        "summary must include a note skeleton"
      );
      assert.ok(Buffer.byteLength(output.summary) <= 1024);
      assert.deepEqual(
        JSON.parse(defined(json)),
        defined(value)["noteSkeleton"]
      );
      assert.equal(
        // eslint-disable-next-line typescript/no-unsafe-member-access -- test reads the untyped JSON/fixture surface under assertion; narrowing would not change assertions
        JSON.parse(defined(json)).key,
        `fix-review-lite:${review}:1:1`
      );

      const rel = /session-relative (?<g1>\S+) \(\d+ bytes\)$/u.exec(
        defined(head)
      )?.[1];

      assert.ok((rel ?? "").length > 0);
      const briefPath = narrow(value?.["briefPath"], textCheck);
      assert.equal(path.resolve(session, defined(rel)), briefPath);
      assert.ok(fs.existsSync(briefPath));
      assert.equal(
        defined(head).includes(narrow(value?.["launchAs"], textCheck)),
        keepLaunch
      );

      if (keepLaunch && basename.length === 250) {
        assert.match(
          defined(head),
          /^fix-review-lite brief .*…: launch: model /u
        );
      }

      if (!keepLaunch) {
        assert.match(defined(head), /^launch: model 界+…; /u);
      }
    } finally {
      f.cleanup();
    }
  });
}

// SECTION: owed lite round

const owedNow = (f: Fixture) => owedLiteRound(f.session, foldLedger(f.session));

const liteNote = async (f: Fixture, review: string, round: number, n = 1) => {
  await appendRecord(
    f.session,
    {
      kind: "note",
      by: "orchestrator",
      key: `fix-review-lite:${review}:${round}:${n}`,
      data: { text: "checked" },
    },
    f.deps
  );
};

const accept = async (f: Fixture, review: string, id: string) => {
  await f.add("ruling", {
    subject: `review:${review}:${id}`,
    ruling: "accepted",
    fix: "proposed",
    rationale: "Serialized writes fix it",
  });
};

const rewriteRound = (
  f: Fixture,
  round: number,
  change: (metadata: { [key: string]: JsonValue }) => void
) => {
  const file = path.join(f.directory, `round-${round}`, "round.json");
  const metadata = readJson(file, jsonObject);
  change(metadata);
  fs.writeFileSync(file, JSON.stringify(metadata));
};

const runOther = async (f: Fixture, other: string) =>
  await main(
    [
      "review",
      "run",
      other,
      "--kind",
      "plan",
      "--level",
      "medium",
      "--session",
      f.session,
      "--host",
      "opencode",
    ],
    f.deps
  );

test("owed lite round: the newest completed round with an accepted ruling and no lite note is owed until a note lands", async () => {
  const f = await fixture();

  try {
    await reviewed(f);
    assert.deepEqual(owedNow(f), {
      owed: { review: "plan-work.plan", round: 1 },
    });
    await liteNote(f, "plan-work.plan", 1, 2);
    assert.deepEqual(owedNow(f), {});
  } finally {
    f.cleanup();
  }
});

test("owed lite round: only the newest completed round can be owed", async () => {
  const f = await fixture();

  try {
    await reviewed(f);
    put(f, "skills/writer.ts", "line\n".repeat(40));
    const second = await f.call();
    assert.equal(second.exit, 0, JSON.stringify(second.output));
    // Round 2 has findings and no ruling, so the unnoted round 1 behind it is not owed.
    assert.deepEqual(owedNow(f), {});

    await accept(f, "plan-work.plan", "R2-F001");
    fs.appendFileSync(f.plan, "\nSecond fix.\n");
    assert.deepEqual(owedNow(f), {
      owed: { review: "plan-work.plan", round: 2 },
    });

    await liteNote(f, "plan-work.plan", 2);
    assert.deepEqual(owedNow(f), {});
  } finally {
    f.cleanup();
  }
});

test("owed lite round: a session with no bound plan or design owes nothing", async () => {
  const f = await fixture(false);

  try {
    assert.equal(
      await main(
        [
          "review",
          "run",
          f.plan,
          "--kind",
          "plan",
          "--level",
          "medium",
          "--session",
          f.session,
          "--host",
          "opencode",
          "--spec",
          f.spec,
        ],
        f.deps
      ),
      0
    );
    await accept(f, "plan-work.plan", "R1-F001");
    assert.deepEqual(owedNow(f), {});
  } finally {
    f.cleanup();
  }
});

test("owed lite round: a round recorded for another artifact path with the same basename is not the bound artifact's round", async () => {
  {
    const f = await fixture();

    try {
      put(f, "other/work.plan.md", planSource("Another body."));
      assert.equal(
        await runOther(f, path.join(f.root, "other/work.plan.md")),
        0
      );
      await accept(f, "plan-work.plan", "R1-F001");
      assert.deepEqual(owedNow(f), {});
    } finally {
      f.cleanup();
    }
  }

  // The brief picks the newest round of the bound artifact, so a later round of the other artifact does not hide it.
  const f = await fixture();

  try {
    await reviewed(f);
    put(f, "other/work.plan.md", planSource("Another body."));
    assert.equal(await runOther(f, path.join(f.root, "other/work.plan.md")), 0);
    assert.deepEqual(owedNow(f), {
      owed: { review: "plan-work.plan", round: 1 },
    });
  } finally {
    f.cleanup();
  }
});

test("owed lite round: a bind holding a plan and a design matches the plan", async () => {
  const f = await fixture();

  try {
    const design = f.artifact(
      "work.design.md",
      designSource("Single writer.", "Design")
    );

    await f.add("bind", {
      spec: "mission.spec.md",
      plan: "work.plan.md",
      design: "work.design.md",
    });

    const designRound = await f.call("design", design);
    assert.equal(designRound.exit, 0);
    await accept(f, "design-work.design", "R1-F001");
    // The design round is accepted and unnoted, but the plan has no round.
    assert.deepEqual(owedNow(f), {});

    const planRound = await f.call();
    assert.equal(planRound.exit, 0);
    await accept(f, "plan-work.plan", "R1-F001");
    fs.appendFileSync(f.plan, "\n## Fix\nChanged.\n");
    assert.deepEqual(owedNow(f), {
      owed: { review: "plan-work.plan", round: 1 },
    });
  } finally {
    f.cleanup();
  }
});

test("owed lite round: a design bind owes its newest accepted design round", async () => {
  const f = await fixture(false);

  try {
    const design = f.artifact(
      "work.design.md",
      designSource("Single writer.", "Design")
    );

    await f.add("bind", { spec: "mission.spec.md", design: "work.design.md" });
    await f.confirm();

    const designRound = await f.call("design", design);
    assert.equal(designRound.exit, 0);
    await accept(f, "design-work.design", "R1-F001");
    fs.appendFileSync(design, "\n## Fix\nWrites are serialized.\n");
    assert.deepEqual(owedNow(f), {
      owed: { review: "design-work.design", round: 1 },
    });
  } finally {
    f.cleanup();
  }
});

test("owed lite round: a round the brief cannot render is not owed and its warning names the round and the reason", async () => {
  {
    const f = await fixture();

    try {
      await reviewed(f);
      rewriteRound(f, 1, (metadata) => {
        delete metadata["spec"];
      });

      const result = owedNow(f);
      assert.equal(result.owed, undefined);
      assert.match(
        defined(result.warning),
        /round 1 of plan-work.plan.*Round records no spec path and hash/u
      );
    } finally {
      f.cleanup();
    }
  }

  const f = await fixture();

  try {
    await reviewed(f);
    fs.rmSync(f.spec);

    const result = owedNow(f);
    assert.equal(result.owed, undefined);
    assert.match(
      defined(result.warning),
      /round 1 of plan-work.plan.*Cannot read spec/u
    );
  } finally {
    f.cleanup();
  }
});

test("owed lite round: a round whose governed text is unchanged since its input is not owed and yields the no-change warning", async () => {
  const f = await fixture();

  try {
    const first = await f.call();
    assert.equal(first.exit, 0);
    await accept(f, "plan-work.plan", "R1-F001");

    const result = owedNow(f);
    assert.equal(result.owed, undefined);
    assert.match(
      defined(result.warning),
      /round 1 of plan-work.plan.*No change since the reviewed round input/u
    );

    // An edit to the governed text makes the check owed again.
    fs.appendFileSync(f.plan, "\n## Fix\nChanged.\n");
    assert.deepEqual(owedNow(f), {
      owed: { review: "plan-work.plan", round: 1 },
    });
  } finally {
    f.cleanup();
  }
});

test("owed lite round: an unreadable newest round falls back to the newest readable round", async () => {
  const f = await fixture();

  try {
    await reviewed(f);
    put(f, "skills/writer.ts", "line\n".repeat(40));
    const second = await f.call();
    assert.equal(second.exit, 0);
    fs.writeFileSync(path.join(f.directory, "round-2", "findings.json"), "{");
    assert.deepEqual(owedNow(f), {
      owed: { review: "plan-work.plan", round: 1 },
    });
  } finally {
    f.cleanup();
  }
});
