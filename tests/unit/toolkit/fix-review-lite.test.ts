import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { SQLInputValue } from "node:sqlite";
import { test } from "node:test";
import type { TestContext } from "node:test";

import {
  createSessionDb,
  insertLedgerRows,
  readDb,
  writeDb,
} from "../../../skills/dispatch/scripts/lib/session-db.ts";
import { readManifest } from "../../../skills/dispatch/scripts/lib/session.ts";
import { artifactHash } from "../../../skills/dispatch/scripts/toolkit/artifacts.ts";
import { main } from "../../../skills/dispatch/scripts/toolkit/cli.ts";
import { reviewId } from "../../../skills/dispatch/scripts/toolkit/domain/ids.ts";
import { slotText } from "../../../skills/dispatch/scripts/toolkit/domain/prompt.ts";
import { appendRecords } from "../../../skills/dispatch/scripts/toolkit/ledger-append.ts";
import {
  currentHashes,
  foldLedger,
} from "../../../skills/dispatch/scripts/toolkit/ledger.ts";
import {
  owedLite,
  owedLiteRound,
} from "../../../skills/dispatch/scripts/toolkit/lite-debt.ts";
import {
  clipBytes,
  SUMMARY_MAX_BYTES,
} from "../../../skills/dispatch/scripts/toolkit/output.ts";
import { binding } from "../../../skills/dispatch/scripts/toolkit/records.ts";
import {
  inputDiff,
  plannedNewPaths,
} from "../../../skills/dispatch/scripts/toolkit/review-packet.ts";
import { appendOne } from "../../helpers/append-one.ts";
import { defaultTestHost } from "../../helpers/default-host.ts";
import {
  defined,
  flag,
  jsonObject,
  listOf,
  narrow,
  nullable,
  optional,
  readJson,
  refusal,
  text as textCheck,
  withFields,
} from "../../helpers/guards.ts";
import type { JsonValue } from "../../helpers/guards.ts";
import {
  designSource,
  fixture,
  planSource,
  report as findingsReport,
} from "../../helpers/review-fixture.ts";
import { ledgerRow, seedRows } from "./helpers/ledger-row.ts";
import { patchManifest } from "./helpers/session.ts";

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

// The fixture copies only the review templates; the fix-review-lite template is read from the skill root.
const installLiteTemplate = (f: Fixture) => {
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
};

// `artifact` null renders the owed review without a target; more targets than one are for the refusal test.
const brief = async (
  f: Fixture,
  artifact: string | null = f.plan,
  ...more: string[]
) => {
  f.lines.length = 0;
  installLiteTemplate(f);

  const exit = await main(
    [
      "brief",
      "fix-review-lite",
      ...(artifact === null ? [] : [artifact]),
      ...more,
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

const TEMPLATES = path.resolve("skills/dispatch/references/templates");

const barLine = (name: string) =>
  `- ${slotText(fs.readFileSync(path.join(TEMPLATES, "quality-bar.md"), "utf-8"), name)}`;

const GROUNDING = defined(
  fs
    .readFileSync(path.join(TEMPLATES, "review-severity.md"), "utf-8")
    .split("## grounding\n")[1]
).trim();

/** The quality-bar lines of a brief in order: the altitude line sits between proportionality and grounding for a plan or design, and a code or sync brief has none. */
const barBlock = (altitude?: "plan" | "design") =>
  [
    barLine("fix-bar"),
    barLine("proportionality"),
    ...(altitude === undefined ? [] : [barLine(altitude)]),
    GROUNDING,
  ].join("\n");

const ALTITUDES = ["plan", "design"].map(barLine);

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
    assert.ok(text.includes(barBlock("design")), "design altitude");
    assert.ok(!text.includes(defined(ALTITUDES[0])), "no plan altitude");
  } finally {
    f.cleanup();
  }
});

const rootLine = (root: string) =>
  `Repository root: \`${fs.realpathSync.native(root)}\``;

// The directory that the opened integration records as its checkout.
const makeIntegrationCheckout = (f: Fixture) => {
  const dir = path.join(f.session, ".state", "worktrees", "integration");

  fs.mkdirSync(dir, { recursive: true });

  return dir;
};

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
    assert.ok(
      text.includes(rootLine(f.root)),
      "a plan brief keeps the caller root"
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

test("fix-review-lite brief: the plan subject opens the Objective and the reply shape sits in the Reply section", async () => {
  const f = await fixture();

  try {
    await reviewed(f);
    put(f, "skills/writer.ts");
    gitStub(f, ["skills/writer.ts"]);
    const { exit, text } = await brief(f);
    assert.equal(exit, 0);

    const section = (name: string) =>
      defined(text.split(`## ${name}\n`)[1]).split("\n## ")[0] ?? "";

    assert.match(
      section("Objective"),
      /^\s*Judge each accepted fix to the artifact below /u
    );
    assert.doesNotMatch(section("Objective"), /\{kind, claim, citation\}/u);
    assert.match(section("Reply"), /`\{kind, claim, citation\}`/u);
  } finally {
    f.cleanup();
  }
});

test("fix-review-lite brief: renders the fix bar, proportionality, the altitude of its kind, then the grounding block", async () => {
  const f = await fixture();

  try {
    await reviewed(f);
    put(f, "skills/writer.ts");
    gitStub(f, ["skills/writer.ts"]);
    const { exit, text } = await brief(f);
    assert.equal(exit, 0);

    assert.ok(
      text.includes(barBlock("plan")),
      "bars, the plan altitude and grounding render in order"
    );
    assert.ok(!text.includes(defined(ALTITUDES[1])), "no design altitude");
  } finally {
    f.cleanup();
  }
});

const citingDiff = (...lines: string[]) =>
  `${[
    "--- a/work.plan.md",
    "+++ b/work.plan.md",
    "@@ -1 +1,9 @@",
    ...lines.map((line) => `+${line}`),
  ].join("\n")}\n`;

test("fix-review-lite citations: a path that the plan creates is neither listed nor counted, and an unplanned missing path is, also with a planned file name", async () => {
  const f = await fixture();

  try {
    await reviewed(f);
    gitStub(f, [], () => ({
      exit: 1,
      stderr: "",
      stdout: citingDiff(
        "Creates `src/work.ts:1` and `./src/work.ts`.",
        "Misses `src/other.ts:2`, `lib/work.ts:3` and `work.ts`."
      ),
    }));

    const { exit, output, value, text } = await brief(f);
    assert.equal(exit, 0, text);
    assert.equal(defined(value)["unresolved"], 3);
    assert.ok(!text.includes("`src/work.ts"), "the planned path is left out");

    for (const missing of ["src/other.ts", "lib/work.ts", "work.ts"]) {
      assert.ok(text.includes(`\`${missing}\`: no match`), missing);
    }

    assert.match(output.summary, /0 citations, 3 unresolved, 0 withheld/u);
  } finally {
    f.cleanup();
  }
});

test("fix-review-lite citations: a planned path that exists is kept, and a design lists a missing path that a plan would create", async () => {
  const f = await fixture();

  try {
    await reviewed(f);
    put(f, "src/work.ts");
    gitStub(f, ["src/work.ts"], () => ({
      exit: 1,
      stderr: "",
      stdout: citingDiff("Reads `src/work.ts:1`."),
    }));

    const kept = await brief(f);
    assert.equal(kept.exit, 0, kept.text);
    assert.equal(defined(kept.value)["citations"], 1);
    assert.equal(defined(kept.value)["unresolved"], 0);
  } finally {
    f.cleanup();
  }

  const g = await fixture();

  try {
    const design = g.artifact(
      "work.design.md",
      designSource("Single writer.", "Design")
    );

    const opened = await g.call("design", design);

    assert.equal(opened.exit, 0);
    await g.add("ruling", {
      subject: "review:design-work.design:R1-F001",
      ruling: "accepted",
      fix: "proposed",
      rationale: "Serialized writes fix it",
    });
    fs.appendFileSync(design, "\n## Fix\nWrites are serialized.\n");
    gitStub(g, [], () => ({
      exit: 1,
      stderr: "",
      stdout: citingDiff("Cites `src/work.ts:1`."),
    }));

    const listed = await brief(g, design);
    assert.equal(listed.exit, 0, listed.text);
    assert.equal(defined(listed.value)["unresolved"], 1);
  } finally {
    g.cleanup();
  }
});

test("planned new paths are the [NEW] paths of a plan that parses, and none otherwise", () => {
  assert.deepEqual(plannedNewPaths(planSource()), new Set(["src/work.ts"]));
  assert.deepEqual(
    plannedNewPaths(planSource().replace("[NEW]", "[MODIFY]")),
    new Set()
  );
  assert.deepEqual(
    plannedNewPaths("# Work\n\n#### [NEW] src/work.ts\n"),
    new Set()
  );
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
    assert.ok(Buffer.byteLength(output.summary) <= SUMMARY_MAX_BYTES);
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

  // fix-review-lite spec: a snapshot that exists but cannot be read fails instead of reading as unavailable
  {
    const f = await fixture();

    try {
      await reviewed(f);
      fs.appendFileSync(f.spec, "\n### REQ-2 — Added later\n");
      const snapshot = path.join(f.directory, "round-1", "spec.snapshot.md");
      fs.rmSync(snapshot, { force: true });
      fs.mkdirSync(snapshot);
      put(f, "skills/writer.ts");
      gitStub(f, ["skills/writer.ts"]);
      const { exit, text } = await brief(f);
      assert.notEqual(exit, 0);
      assert.equal(text, "");
      assert.match(f.lines.join("\n"), /EISDIR/u);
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
      ?.split(
        "\n\n- Withheld paths. Never read them, even as a search hit:"
      )[0];

    const withheld = text
      .split("- Withheld paths. Never read them, even as a search hit:")[1]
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
      patchManifest(f.session, { repositoryRoot: fs.realpathSync(repo) });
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

// One plan review whose single finding has `defect`; its accepted ruling stores `fix`, then the plan gains a fix.
const acceptedFinding = async (f: Fixture, defect: string, fix: string) => {
  // eslint-disable-next-line typescript/promise-function-async -- mock returns a Promise; async would require a no-op await
  f.deps.delegate = () =>
    Promise.resolve({
      outcome: {
        status: "ok",
        text: findingReply(defect),
        sessionId: null,
      },
      invocations: [],
    });
  const callResult = await f.call();

  assert.equal(callResult.exit, 0);
  await f.add("ruling", {
    subject: "review:plan-work.plan:R1-F001",
    ruling: "accepted",
    fix,
    rationale: "Applied",
  });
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
      fix: "alternative: atomic rename covers both writers",
      rationale: "Applied",
    });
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

test("shared bar: the brief carries the fix bar and proportionality lines byte-identical to the quality bar", async () => {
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

    for (const name of ["fix-bar", "proportionality", "evidence"]) {
      const source = `- ${slotText(bar, name)}`;

      assert.equal(
        text.split("\n").filter((line) => line === source).length,
        1
      );
    }
  } finally {
    f.cleanup();
  }
});

const editBar = (f: Fixture, edit: (bar: string) => string) => {
  const bar = path.join(
    f.deps.skillRoot,
    "references",
    "templates",
    "quality-bar.md"
  );

  fs.writeFileSync(bar, edit(fs.readFileSync(bar, "utf-8")));
};

test("shared bar: a reworded bullet label still renders through its anchor", async () => {
  const f = await fixture();

  try {
    await reviewed(f);
    put(f, "skills/writer.ts");
    gitStub(f, ["skills/writer.ts"]);
    editBar(f, (bar) =>
      bar.replace("Fix bar: remove the cause", "Repair rule: remove the cause")
    );
    const { exit, text } = await brief(f);

    assert.equal(exit, 0);
    assert.ok(text.includes("\n- Repair rule: remove the cause"));
  } finally {
    f.cleanup();
  }
});

test("shared bar: a quality bar without an anchor faults and names it", async () => {
  const f = await fixture();

  try {
    await reviewed(f);
    put(f, "skills/writer.ts");
    gitStub(f, ["skills/writer.ts"]);
    editBar(f, (bar) => bar.replace("<!-- slot:proportionality -->", ""));
    const { exit, output } = await brief(f);

    assert.notEqual(exit, 0);
    assert.ok(output.summary.includes("proportionality"), output.summary);
  } finally {
    f.cleanup();
  }
});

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

    await appendRecords(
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
      await appendRecords(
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

    const appendRecordResult = await appendOne(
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
      await appendRecords(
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
        text: `mode=reviewed; hash=${artifactHash("plan", fs.readFileSync(f.plan, "utf-8"))}; kind plan`,
      },
    });
    assert.deepEqual(defined(value)["noteSkeleton"], skeleton);

    const filled = {
      ...skeleton,
      data: { text: `${skeleton.data.text}; rejected R1-F001: read at source` },
    };

    const appended = await appendOne(f.session, filled, f.deps);
    assert.equal(appended.deduped, false);
    assert.equal(foldLedger(f.session).records.at(-1)?.key, skeleton.key);
  } finally {
    f.cleanup();
  }
});

for (const [label, basename, model, keepLaunch, sessionBytes] of [
  ["shortens a long absolute path", "work.plan", "haiku", true, 1974],
  [
    "prioritizes the launch line over a long prefix",
    `${"a".repeat(245)}.plan`,
    "h".repeat(1264),
    true,
    1624,
  ],
  [
    "clips a long launch line after giving up the prefix",
    `${"a".repeat(245)}.plan`,
    "界".repeat(570),
    false,
    1624,
  ],
] as const) {
  test(`note skeleton: ${label}`, async () => {
    const f = await fixture();

    try {
      const folder = path.basename(f.session);

      const parentOf = (count: number) =>
        path.join(
          f.root,
          ...Array.from({ length: count }, () => "s".repeat(180))
        );

      // Whole 180-byte segments leave a final segment of at most 255 bytes, the component limit.
      let count = 0;

      while (
        sessionBytes - 2 - Buffer.byteLength(parentOf(count) + folder) >
        255
      ) {
        count += 1;
      }

      const parent = parentOf(count);

      const session = path.join(
        parent,
        "s".repeat(sessionBytes - 2 - Buffer.byteLength(parent + folder)),
        folder
      );

      fs.mkdirSync(session, { recursive: true });

      createSessionDb(session, {
        manifest: {
          ...readManifest(f.session),
          folderName: path.basename(session),
        },
      });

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
      assert.ok(Buffer.byteLength(output.summary) <= SUMMARY_MAX_BYTES);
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

const boundPlanFile = (f: Fixture) =>
  path.join(readManifest(f.session).repositoryRoot, "work.plan.md");

const owedNow = (f: Fixture) => owedLiteRound(f.session, foldLedger(f.session));

const reviewedText = (f: Fixture) =>
  `mode=reviewed; hash=${artifactHash("plan", fs.readFileSync(f.plan, "utf-8"))}; kind plan`;

const liteNote = async (
  f: Fixture,
  review: string,
  round: number,
  n = 1,
  text = "checked",
  by = "orchestrator"
) => {
  await appendRecords(
    f.session,
    {
      kind: "note",
      by,
      key: `fix-review-lite:${review}:${round}:${n}`,
      data: { text },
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

// A round-1 cap of 1 leaves a SHOULD-only batch of round 1 without an admitted round 2, so it is owed.
const withoutNextRound = (f: Fixture, review = "plan-work.plan") => {
  const file = path.join(
    f.session,
    ".state/reviews",
    review,
    "round-1/round.json"
  );

  fs.writeFileSync(
    file,
    JSON.stringify({ ...readJson(file, jsonObject), cap: 1 })
  );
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
    withoutNextRound(f);
    assert.deepEqual(owedNow(f), {
      owed: { review: "plan-work.plan", round: 1 },
    });
    await liteNote(f, "plan-work.plan", 1, 2, reviewedText(f));
    assert.deepEqual(owedNow(f), {});
  } finally {
    f.cleanup();
  }
});

test("owed lite round: a SHOULD-only batch that an admitted round 2 re-reviews is a followup and owes no lite review", async () => {
  const f = await fixture();

  try {
    await reviewed(f);
    assert.deepEqual(owedNow(f), {
      followup: { review: "plan-work.plan", round: 1 },
    });
    assert.deepEqual(owedLite(f.session, foldLedger(f.session)), {});

    withoutNextRound(f);
    assert.deepEqual(owedNow(f), {
      owed: { review: "plan-work.plan", round: 1 },
    });
  } finally {
    f.cleanup();
  }
});

// A reviewer that rates every finding MUST, so an accepted fix is a MUST batch.
const mustReviewer = (f: Fixture) => {
  // eslint-disable-next-line typescript/promise-function-async -- mock returns a Promise; async would require a no-op await
  f.deps.delegate = () =>
    Promise.resolve({
      outcome: {
        status: "ok",
        text: findingsReport("§ Work", "Writes are lost", "MUST"),
        sessionId: null,
      },
      invocations: [],
    });
};

// Two completed MUST rounds under a round-1 cap, with the round 2 fix accepted: cap 0 puts round 3 past the ceiling of 2, cap 1 puts it above the cap and within the ceiling of 3.
const secondMustBatch = async (f: Fixture, cap: number) => {
  mustReviewer(f);
  await reviewed(f);
  rewriteRound(f, 1, (metadata) => {
    metadata["cap"] = cap;
  });
  put(f, "skills/writer.ts", "line\n".repeat(40));

  const second = await f.call();
  assert.equal(second.exit, 0, JSON.stringify(second.output));
  // The repeated MUST on one unit asks for a step-back outcome before round 2 rulings.
  await f.add("ruling", {
    subject: "step-back:plan-work.plan:2",
    ruling: "patch",
    rationale: "The unit needs one more patch.",
  });
  await accept(f, "plan-work.plan", "R2-F001");
  fs.appendFileSync(f.plan, "\nSecond fix.\n");
};

test("owed lite round: a MUST batch that an admitted round 2 re-reviews is a followup and owes no lite review", async () => {
  const f = await fixture();

  try {
    mustReviewer(f);
    await reviewed(f);
    assert.deepEqual(owedNow(f), {
      followup: { review: "plan-work.plan", round: 1 },
    });
    assert.deepEqual(owedLite(f.session, foldLedger(f.session)), {});
  } finally {
    f.cleanup();
  }
});

test("owed lite round: a MUST batch above the saved cap and within the ceiling is a followup", async () => {
  const f = await fixture();

  try {
    await secondMustBatch(f, 1);
    assert.deepEqual(owedNow(f), {
      followup: { review: "plan-work.plan", round: 2 },
    });
  } finally {
    f.cleanup();
  }
});

test("owed lite round: a MUST batch whose next round lies past the ceiling stays owed", async () => {
  const f = await fixture();

  try {
    await secondMustBatch(f, 0);
    assert.deepEqual(owedNow(f), {
      owed: { review: "plan-work.plan", round: 2 },
    });
  } finally {
    f.cleanup();
  }
});

test("owed lite round: a round 1 with no saved cap keeps its MUST batch owed", async () => {
  const f = await fixture();

  try {
    await secondMustBatch(f, 1);
    assert.deepEqual(owedNow(f), {
      followup: { review: "plan-work.plan", round: 2 },
    });

    fs.rmSync(path.join(f.directory, "round-1", "round.json"));
    assert.deepEqual(owedNow(f), {
      owed: { review: "plan-work.plan", round: 2 },
    });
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

    await liteNote(f, "plan-work.plan", 2, 1, reviewedText(f));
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
    withoutNextRound(f);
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
    withoutNextRound(f, "design-work.design");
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
    withoutNextRound(f);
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

// SECTION: no-target resolver

const SHA = (digit: string) => digit.repeat(40);

// An open integration with one recorded sync, so the no-target call reads the bound plan for sync debt.
const syncedIntegration = async (f: Fixture, closed = false) => {
  const append = async (
    key: string,
    kind: string,
    data: { [key: string]: JsonValue }
  ) => {
    await appendRecords(f.session, { kind, by: "tool", key, data }, f.deps);
  };

  await append("opened", "integrate", {
    phase: "opened",
    path: ".state/worktrees/integration",
    branch: "integration",
    base: SHA("a"),
    dest: { path: f.root, branch: "main" },
  });
  await append("synced-1", "integrate", {
    phase: "synced",
    from: SHA("a"),
    to: SHA("b"),
    head: SHA("a"),
    merge: SHA("c"),
    resolved: ["src/work.ts"],
  });

  if (closed) {
    await append("closed", "integrate", { phase: "closed", reason: "done" });
  }
};

test("fix-review-lite without a target renders the owed plan round and returns its note key", async () => {
  const f = await fixture();

  try {
    await reviewed(f);
    withoutNextRound(f);
    put(f, "skills/writer.ts");
    gitStub(f, ["skills/writer.ts"]);

    const { exit, value, text } = await brief(f, null);

    assert.equal(exit, 0, text);
    assert.equal(value?.["noteKey"], "fix-review-lite:plan-work.plan:1:1");
    assert.equal(value?.["round"], 1);
  } finally {
    f.cleanup();
  }
});

test("fix-review-lite without a target refuses nothing-to-review and writes no file when nothing is owed", async () => {
  const f = await fixture();

  try {
    gitStub(f, []);

    const { exit, output } = await brief(f, null);

    assert.equal(exit, 4);
    assert.equal(output.reason, "nothing-to-review");
    assert.deepEqual(briefFiles(f), []);
  } finally {
    f.cleanup();
  }
});

test("fix-review-lite refuses a second target as invalid-input", async () => {
  const f = await fixture();

  try {
    await reviewed(f);
    gitStub(f, []);

    const { exit, output } = await brief(f, f.plan, f.plan);

    assert.equal(exit, 1);
    assert.equal(output.reason, "invalid-input");
    assert.deepEqual(briefFiles(f), []);
  } finally {
    f.cleanup();
  }
});

test("fix-review-lite without a target after a sync refuses invalid-input naming the plan when the bound plan is unreadable, and writes no file", async () => {
  const f = await fixture();

  try {
    await reviewed(f);
    await syncedIntegration(f);
    fs.rmSync(f.plan);
    gitStub(f, []);

    const { exit, output } = await brief(f, null);

    assert.equal(exit, 1);
    assert.equal(output.reason, "invalid-input");
    assert.match(output.summary, /work\.plan\.md/u);
    assert.deepEqual(briefFiles(f), []);
  } finally {
    f.cleanup();
  }
});

test("fix-review-lite without a target after a sync refuses lint-errors when the bound plan is defective, and writes no file", async () => {
  const f = await fixture();

  try {
    await reviewed(f);
    await syncedIntegration(f);
    fs.writeFileSync(f.plan, "not a plan\n");
    gitStub(f, []);

    const { exit, output } = await brief(f, null);

    assert.equal(exit, 4);
    assert.equal(output.reason, "lint-errors");
    assert.deepEqual(briefFiles(f), []);
  } finally {
    f.cleanup();
  }
});

test("fix-review-lite without a target owes no sync debt after the integration closes and renders the plan round instead", async () => {
  const f = await fixture();

  try {
    await reviewed(f);
    withoutNextRound(f);
    await syncedIntegration(f, true);
    put(f, "skills/writer.ts");
    gitStub(f, ["skills/writer.ts"]);

    const { exit, value, text } = await brief(f, null);

    assert.equal(exit, 0, text);
    assert.equal(value?.["noteKey"], "fix-review-lite:plan-work.plan:1:1");
  } finally {
    f.cleanup();
  }
});

// Scripts the Git reads of one sync brief: a two-parent merge, its merge base, an empty repository listing and one diff.
const out = (stdout: string) => ({ exit: 0, stdout, stderr: "" });

const syncGitStub = (f: Fixture, diff: GitResult) => {
  // eslint-disable-next-line typescript/promise-function-async -- mock returns a Promise; async would require a no-op await
  f.deps.run = (argv) => {
    const [, subcommand] = argv;

    if (subcommand === "rev-list") {
      return Promise.resolve(out(`${SHA("c")} ${SHA("a")} ${SHA("b")}\n`));
    }

    if (subcommand === "merge-base") {
      return Promise.resolve(out(`${SHA("d")}\n`));
    }

    if (subcommand === "ls-files") {
      return Promise.resolve(out(""));
    }

    if (subcommand === "diff") {
      return Promise.resolve(argv.includes("--name-only") ? out("") : diff);
    }

    throw new Error(`Unexpected Git argv ${JSON.stringify(argv)}`);
  };
};

test("fix-review-lite without a target renders the owed sync review before an owed plan round", async () => {
  const f = await fixture();

  try {
    await reviewed(f);
    await syncedIntegration(f);
    syncGitStub(f, { exit: 0, stdout: "diff text\n", stderr: "" });

    const checkout = makeIntegrationCheckout(f);
    const { exit, value, text } = await brief(f, null);

    assert.equal(exit, 0, text);
    assert.equal(value?.["merge"], SHA("c"));
    assert.equal(value?.["noteKey"], `sync-review:${SHA("c")}:1`);
    assert.equal(value?.["review"], undefined);
    assert.deepEqual(narrow(value?.["noteSkeleton"], jsonObject)["data"], {
      text: `kind sync; commits=${SHA("c")}`,
    });
    assert.ok(text.includes(barBlock()), "a sync brief has no altitude line");
    assert.ok(ALTITUDES.every((line) => !text.includes(line)));
    assert.ok(text.includes(SHA("d")), "merge base is named");
    assert.ok(text.includes("`src/work.ts`"), "resolved path is named");

    assert.ok(
      text.includes(rootLine(checkout)),
      "a sync brief resolves reads against the integration checkout"
    );
    assert.ok(!text.includes(rootLine(f.root)));

    const sections = fs
      .readFileSync(narrow(value?.["diffPath"], textCheck), "utf-8")
      .split("\n")
      .filter((line) => line.startsWith("=== "));

    assert.equal(sections.length, 3, "one side section per range of the path");
  } finally {
    f.cleanup();
  }
});

test("fix-review-lite sync brief: a Git fault refuses invalid-input naming the merge and writes no file", async () => {
  const f = await fixture();

  try {
    await syncedIntegration(f);
    syncGitStub(f, { exit: 128, stdout: "", stderr: "bad object" });

    const { exit, output } = await brief(f, null);

    assert.equal(exit, 1);
    assert.equal(output.reason, "invalid-input");
    assert.match(output.summary, new RegExp(SHA("c"), "u"));
    assert.deepEqual(briefFiles(f), []);
  } finally {
    f.cleanup();
  }
});

// SECTION: code lite debt

const CODE_REVIEW = "code-integration";

const owedCode = (f: Fixture) => owedLite(f.session, foldLedger(f.session));

const openIntegration = async (f: Fixture, closed = false) => {
  await appendRecords(
    f.session,
    {
      kind: "integrate",
      by: "tool",
      key: "opened",
      data: {
        phase: "opened",
        path: ".state/worktrees/integration",
        branch: "integration",
        base: SHA("a"),
        dest: { path: f.root, branch: "main" },
      },
    },
    f.deps
  );

  if (closed) {
    await appendRecords(
      f.session,
      {
        kind: "integrate",
        by: "tool",
        key: "closed",
        data: { phase: "closed", reason: "done" },
      },
      f.deps
    );
  }
};

let fixCounter = 0;

// A recorded fix commit; metadata makes it a review fix of the named round, none makes it a plain fix.
const recordFix = async (
  f: Fixture,
  commit: string,
  reviewFix?: { findings?: string[] },
  reason = "repair"
) => {
  fixCounter += 1;
  await appendRecords(
    f.session,
    {
      kind: "integrate",
      by: "tool",
      key: `fix-${fixCounter}`,
      data: {
        phase: "fix",
        commit,
        reason,
        ...(reviewFix && {
          reviewFix: {
            review: CODE_REVIEW,
            round: 1,
            generation: 1,
            findings: reviewFix.findings ?? ["R1-F001"],
            from: SHA("b"),
          },
        }),
      },
    },
    f.deps
  );
};

interface CodeRoundSeed {
  review?: string;
  generation?: number;
  mode?: "full" | "confirmation";
  /** `false` leaves a pending round: round.json without findings. */
  finalized?: boolean;
  /** `false` leaves a round whose only slot failed. */
  done?: boolean;
  /** The ledger seq at which the round started. */
  startSeq?: number;
  findings?: JsonValue[];
  roundFile?: "malformed" | "directory";
  target?: { base: string; head: string };
}

// Saves a code round directory; the default is a finished full review of the integration.
const seedCodeRound = (
  f: Fixture,
  round: number,
  {
    review = CODE_REVIEW,
    generation = 1,
    mode = "full",
    finalized = true,
    done = true,
    startSeq = 0,
    findings = [],
    roundFile,
    target = { base: SHA("a"), head: SHA("b") },
  }: CodeRoundSeed = {}
) => {
  const dir = path.join(
    f.session,
    ".state",
    "reviews",
    review,
    `round-${round}`
  );

  const slots = path.join(dir, `gen-${generation}`, "slots");
  fs.mkdirSync(slots, { recursive: true });

  const file = path.join(dir, "round.json");

  if (roundFile === "directory") {
    fs.mkdirSync(file);
  } else if (roundFile === "malformed") {
    fs.writeFileSync(file, "{");
  } else {
    fs.writeFileSync(
      file,
      JSON.stringify({
        round,
        generation,
        cap: 3,
        roster: [],
        scope: mode === "full" ? "Full review" : "Confirmation round",
        startSeq,
        spec: {
          path: fs.realpathSync.native(path.join(f.root, "mission.spec.md")),
          hash: "sha256:spec",
        },
        target,
        mode,
      })
    );
  }

  if (mode === "full") {
    fs.writeFileSync(
      path.join(slots, "reviewer.json"),
      JSON.stringify({ slot: "reviewer", state: done ? "done" : "failed" })
    );
  }

  if (finalized) {
    fs.writeFileSync(
      path.join(dir, "findings.json"),
      JSON.stringify({ review, round, failed: [], findings })
    );
  }
};

const withTextField = withFields({ text: textCheck });

const codeOwed = (round: number, ...commits: string[]) => ({
  owed: { kind: "code", review: CODE_REVIEW, round, commits },
});

const CODE_OWED = codeOwed(1, SHA("e"));

const codeNote = (...commits: string[]) =>
  `kind code; commits=${commits.join(",")}`;

const startedNow = (f: Fixture) => foldLedger(f.session).lastSeq;

test("owed lite code: a fix of the reviewed round is owed until a note lands, and a later confirmation-only round leaves it owed", async () => {
  const f = await fixture();

  try {
    await openIntegration(f);
    seedCodeRound(f, 1);
    assert.deepEqual(owedCode(f), {});

    await recordFix(f, SHA("e"), {});
    assert.deepEqual(owedCode(f), CODE_OWED);

    seedCodeRound(f, 2, { mode: "confirmation" });
    assert.deepEqual(owedCode(f), CODE_OWED);

    // A bare note, a malformed list, an unrecorded commit and a note of the other kind clear nothing.
    for (const [index, text] of [
      "kind code",
      "checked",
      `kind code; commits=${SHA("e")},`,
      codeNote(SHA("1")),
      `kind sync; commits=${SHA("e")}`,
    ].entries()) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential ledger appends keep one order
      await liteNote(f, CODE_REVIEW, 1, index + 1, text);
      assert.deepEqual(owedCode(f), CODE_OWED, text);
    }

    // An unrecorded commit beside a recorded one does not stop the recorded one from clearing.
    await liteNote(f, CODE_REVIEW, 1, 9, codeNote(SHA("1"), SHA("e")));
    assert.deepEqual(owedCode(f), {});
  } finally {
    f.cleanup();
  }
});

for (const [label, later, owes] of [
  ["a later full round that read the fix owes none", {}, false],
  [
    "a later unfinished round that will read the fix owes none",
    { finalized: false },
    false,
  ],
  [
    "a later unfinished round file that cannot be parsed owes none",
    { finalized: false, roundFile: "malformed" },
    false,
  ],
  [
    "a later finalized round with no done slot keeps the fix owed",
    { done: false },
    true,
  ],
] as const) {
  test(`owed lite code: ${label}`, async () => {
    const f = await fixture();

    try {
      await openIntegration(f);
      seedCodeRound(f, 1);
      await recordFix(f, SHA("e"), {});
      seedCodeRound(f, 2, { ...later, startSeq: startedNow(f) });
      assert.deepEqual(owedCode(f), owes ? CODE_OWED : {});
    } finally {
      f.cleanup();
    }
  });
}

test("owed lite code: every fix after the reviewed round's start is owed, plain or not, until a note names it", async () => {
  const f = await fixture();

  try {
    await openIntegration(f);
    await recordFix(f, SHA("e"), {});

    // The round started before the next fix landed and finalized after it, so only the earlier fix was read.
    const startSeq = startedNow(f);

    await recordFix(f, SHA("f"));
    seedCodeRound(f, 1, { startSeq });
    await recordFix(f, SHA("d"), {});
    assert.deepEqual(owedCode(f), codeOwed(1, SHA("f"), SHA("d")));

    await liteNote(f, CODE_REVIEW, 1, 1, codeNote(SHA("f")));
    assert.deepEqual(owedCode(f), codeOwed(1, SHA("d")));
  } finally {
    f.cleanup();
  }
});

test("owed lite code: a closed integration or none owes nothing", async () => {
  const closed = await fixture();

  try {
    await openIntegration(closed, true);
    seedCodeRound(closed, 1);
    await recordFix(closed, SHA("e"), {});
    assert.deepEqual(owedCode(closed), {});
  } finally {
    closed.cleanup();
  }

  const none = await fixture();

  try {
    seedCodeRound(none, 1);
    assert.deepEqual(owedCode(none), {});
  } finally {
    none.cleanup();
  }
});

test("owed lite code: an unreadable round file owes nothing and warns", async () => {
  const f = await fixture();

  try {
    await openIntegration(f);
    seedCodeRound(f, 1, { roundFile: "directory" });
    await recordFix(f, SHA("e"), {});

    const result = owedCode(f);

    assert.equal(result.owed, undefined);
    assert.match(defined(result.warning), /code-integration/u);
  } finally {
    f.cleanup();
  }
});

test("owed lite: code debt comes first, else the bound plan or design round with its kind", async () => {
  const f = await fixture();

  try {
    await reviewed(f);
    withoutNextRound(f);
    assert.deepEqual(owedCode(f), {
      owed: { kind: "plan", review: "plan-work.plan", round: 1 },
      artifact: boundPlanFile(f),
    });

    await openIntegration(f);
    seedCodeRound(f, 1);
    await recordFix(f, SHA("e"), {});
    assert.deepEqual(owedCode(f), CODE_OWED);
  } finally {
    f.cleanup();
  }
});

// SECTION: code brief

// Scripts the Git reads of a code brief: each fix commit's paths and diff, and an empty repository listing.
const codeGitStub = (f: Fixture, fault = false) => {
  const calls: string[][] = [];
  // eslint-disable-next-line typescript/promise-function-async -- mock returns a Promise; async would require a no-op await
  f.deps.run = (argv) => {
    calls.push(argv);
    const [, subcommand] = argv;

    if (fault) {
      return Promise.resolve({ exit: 128, stdout: "", stderr: "bad object" });
    }

    if (subcommand === "ls-files") {
      return Promise.resolve(out(""));
    }

    if (subcommand === "diff") {
      return Promise.resolve(
        argv.includes("--name-only") ? out("src/work.ts\0") : out("diff text\n")
      );
    }

    throw new Error(`Unexpected Git argv ${JSON.stringify(argv)}`);
  };

  return calls;
};

const sectionLines = (value: { [key: string]: JsonValue } | null) =>
  fs
    .readFileSync(narrow(value?.["diffPath"], textCheck), "utf-8")
    .split("\n")
    .filter((line) => line.startsWith("=== "));

test("fix-review-lite without a target renders owed code debt with one diff section per fix commit and a note skeleton that clears only those", async () => {
  const f = await fixture();

  try {
    await openIntegration(f);
    seedCodeRound(f, 1);
    await recordFix(f, SHA("e"), {});
    await recordFix(f, SHA("f"));
    codeGitStub(f);

    const { exit, value, text } = await brief(f, null);

    assert.equal(exit, 0, text);
    assert.equal(value?.["review"], CODE_REVIEW);
    assert.equal(value?.["round"], 1);
    assert.equal(value?.["noteKey"], "fix-review-lite:code-integration:1:1");

    const skeleton = narrow(
      narrow(value?.["noteSkeleton"], jsonObject)["data"],
      withTextField
    ).text;

    assert.equal(skeleton, codeNote(SHA("e"), SHA("f")));

    const sections = sectionLines(value);

    assert.equal(sections.length, 2, sections.join("\n"));
    assert.equal(sections[0]?.includes(`${SHA("e")} against its first`), true);
    assert.equal(sections[1]?.includes(`${SHA("f")} against its first`), true);

    // A fix that lands between the render and the note stays owed.
    await recordFix(f, SHA("c"));
    await liteNote(f, CODE_REVIEW, 1, 1, skeleton);
    assert.deepEqual(owedCode(f), codeOwed(1, SHA("c")));

    // A note that also names the commit made for the pass's claims clears it.
    await liteNote(f, CODE_REVIEW, 1, 2, codeNote(SHA("e"), SHA("c")));
    assert.deepEqual(owedCode(f), {});
  } finally {
    f.cleanup();
  }
});

test("fix-review-lite integration code brief: lists the review-fix commits with the git show line, no snapshot line, and names the integration checkout as root", async () => {
  const f = await fixture();

  try {
    await openIntegration(f);
    seedCodeRound(f, 1);
    await recordFix(f, SHA("e"), {});
    await recordFix(f, SHA("f"), {});

    const checkout = makeIntegrationCheckout(f);

    codeGitStub(f);

    const { exit, text } = await brief(f, null);

    assert.equal(exit, 0, text);
    assert.ok(text.includes(`- \`${SHA("e")}\``));
    assert.ok(text.includes(`- \`${SHA("f")}\``));
    assert.ok(text.includes("git show <commit>:<path>"));
    assert.ok(!text.includes("Reviewed snapshot"));
    assert.ok(text.includes(rootLine(checkout)));
    assert.ok(!text.includes(rootLine(f.root)));
    assert.ok(text.includes(barBlock()), "a code brief has no altitude line");
    assert.ok(ALTITUDES.every((line) => !text.includes(line)));
  } finally {
    f.cleanup();
  }
});

// Lists extra paths for the integration checkout only: the caller listing stays empty, so only a scan of the checkout sees them.
const listCheckout = (f: Fixture, checkout: string, listing: string[]) => {
  const inner = f.deps.run;
  const real = fs.realpathSync.native(checkout);

  // eslint-disable-next-line typescript/promise-function-async -- mock returns a Promise; async would require a no-op await
  f.deps.run = (argv, options) =>
    argv[1] === "ls-files" && fs.realpathSync.native(options.cwd) === real
      ? Promise.resolve(out(listing.map((file) => `${file}\0`).join("")))
      : inner(argv, options);
};

for (const kind of ["integration code", "sync"] as const) {
  for (const changed of [false, true]) {
    test(`fix-review-lite ${kind} brief: a sensitive path only the integration checkout lists leaves the consumer search and is ${changed ? "withheld when changed" : "not withheld when unchanged"}`, async () => {
      const f = await fixture();

      try {
        if (kind === "sync") {
          await reviewed(f);
          await syncedIntegration(f);

          // A repair commit after the sync is where a changed path enters a sync brief.
          await recordFix(f, SHA("9"));
          syncGitStub(f, { exit: 0, stdout: "diff text\n", stderr: "" });
        } else {
          await openIntegration(f);
          seedCodeRound(f, 1);
          await recordFix(f, SHA("e"), {});
          codeGitStub(f);
        }

        const checkout = makeIntegrationCheckout(f);

        fs.writeFileSync(path.join(checkout, ".env"), "TOKEN=1\n");

        const inner = f.deps.run;

        // eslint-disable-next-line typescript/promise-function-async -- mock returns a Promise; async would require a no-op await
        f.deps.run = (argv, options) =>
          changed && argv.includes("--name-only")
            ? Promise.resolve(out(".env\0src/work.ts\0"))
            : inner(argv, options);

        listCheckout(f, checkout, ["src/work.ts", ".env"]);

        const { exit, text } = await brief(f, null);

        assert.equal(exit, 0, text);
        assert.ok(text.includes(rootLine(checkout)));
        assert.ok(
          text.includes('":(exclude,literal).env"'),
          "the consumer search excludes the checkout-only sensitive path"
        );
        assert.equal(text.includes("`.env`: sensitive"), changed);
      } finally {
        f.cleanup();
      }
    });
  }
}

test("fix-review-lite renders the integration review again after a note, with the next ordinal", async () => {
  const f = await fixture();

  try {
    await openIntegration(f);
    seedCodeRound(f, 1);
    await recordFix(f, SHA("e"), {});
    await liteNote(f, CODE_REVIEW, 1, 1, codeNote(SHA("e")));
    codeGitStub(f);

    const none = await brief(f, null);

    assert.equal(none.output.reason, "nothing-to-review");

    const { exit, value, text } = await brief(f, CODE_REVIEW);

    assert.equal(exit, 0, text);
    assert.equal(value?.["noteKey"], "fix-review-lite:code-integration:1:2");
  } finally {
    f.cleanup();
  }
});

test("fix-review-lite refuses an unknown code review as nothing-to-review and writes no file", async () => {
  const f = await fixture();

  try {
    await openIntegration(f);
    codeGitStub(f);

    const unknown = await brief(f, "code-unknown");

    assert.equal(unknown.exit, 4);
    assert.equal(unknown.output.reason, "nothing-to-review");
    assert.deepEqual(briefFiles(f), []);
  } finally {
    f.cleanup();
  }
});

test("fix-review-lite code brief: a Git fault refuses invalid-input naming the round and writes no file", async () => {
  const f = await fixture();

  try {
    await openIntegration(f);
    seedCodeRound(f, 1);
    await recordFix(f, SHA("e"), {});
    codeGitStub(f, true);

    const { exit, output } = await brief(f, null);

    assert.equal(exit, 1);
    assert.equal(output.reason, "invalid-input");
    assert.match(output.summary, /code-integration round 1/u);
    assert.deepEqual(briefFiles(f), []);
  } finally {
    f.cleanup();
  }
});

test("fix-review-lite worktree brief: a snapshot Git fault refuses invalid-input naming the round and writes no file", async () => {
  const f = await fixture();

  try {
    const id = reviewId("code", "worktree", `@${SHA("a")}`);

    seedCodeRound(f, 1, { review: id });
    codeGitStub(f, true);

    const { exit, output } = await brief(f, id);

    assert.equal(exit, 1);
    assert.equal(output.reason, "invalid-input");
    assert.ok(output.summary.includes(id));
    assert.deepEqual(briefFiles(f), []);
  } finally {
    f.cleanup();
  }
});

test("fix-review-lite code brief: only an integration or worktree review is checked, so a revision, task or range review refuses invalid-input and writes no file", async () => {
  const f = await fixture();

  try {
    const worktree = reviewId("code", "worktree", `@${SHA("a")}`);

    // A revision review of a branch named worktree-foo, a task review and a range review save a round of the same shape.
    const refused = [
      reviewId("code", "worktree-foo", `@${SHA("a")}`),
      reviewId("code", "T1"),
      reviewId("code", "a..b", ""),
    ];

    for (const review of [worktree, ...refused]) {
      seedCodeRound(f, 1, { review });
    }

    // The worktree review reads HEAD and the staged snapshot of the working tree, then the diff between the snapshots.
    // eslint-disable-next-line typescript/promise-function-async -- mock returns a Promise; async would require a no-op await
    f.deps.run = (argv) => {
      const subcommand = argv[1] ?? "";

      switch (subcommand) {
        case "rev-parse": {
          return Promise.resolve(out(`${SHA("a")}\n`));
        }

        case "write-tree": {
          return Promise.resolve(out(`${SHA("d")}\n`));
        }

        case "commit-tree": {
          return Promise.resolve(out(`${SHA("c")}\n`));
        }

        case "read-tree":
        case "add":
        case "reset":
        case "ls-files": {
          return Promise.resolve(out(""));
        }

        case "diff": {
          return Promise.resolve(
            argv.includes("--name-only")
              ? out("after-review.txt\0")
              : out("diff text\n")
          );
        }

        default: {
          throw new Error(`Unexpected Git argv ${JSON.stringify(argv)}`);
        }
      }
    };

    for (const review of refused) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- each refusal reads the one session
      const { exit, output } = await brief(f, review);

      assert.equal(exit, 1, `${review}: ${output.summary}`);
      assert.equal(output.reason, "invalid-input", review);
    }

    assert.deepEqual(briefFiles(f), []);

    const rendered = await brief(f, worktree);

    assert.equal(rendered.exit, 0, rendered.output.summary);
    assert.equal(rendered.value?.["review"], worktree);
    assert.deepEqual(
      narrow(rendered.value?.["noteSkeleton"], jsonObject)["data"],
      { text: "kind code" }
    );
  } finally {
    f.cleanup();
  }
});

// SECTION: fix commit questions

const TERSE = "bounds check added";

const rule = async (f: Fixture, subject: string, ruling = "accepted") => {
  await f.add("ruling", {
    subject,
    ruling,
    rationale: TERSE,
    ...(subject.startsWith("review:") && { fix: "proposed" }),
  });
};

// A cycle the lead still works on: a brief record, an issue ruling and a report file, with no verification record.
const openCycle = async (f: Fixture) => {
  await appendRecords(
    f.session,
    {
      kind: "integrate",
      by: "tool",
      key: "brief-2",
      data: { phase: "verification-brief", cycle: 2, briefs: [] },
    },
    f.deps
  );
  await rule(f, "verification:2:V1");
  await rule(f, "verification:2:V2", "rejected");
  const cycle = path.join(f.session, "verification/2");

  fs.mkdirSync(cycle, { recursive: true });
  fs.writeFileSync(path.join(cycle, "report.txt"), "# Report");
};

// A later cycle whose only record targets another tree.
const otherTreeCycle = async (f: Fixture) => {
  await appendRecords(
    f.session,
    {
      kind: "integrate",
      by: "orchestrator",
      key: "other-3",
      data: {
        phase: "verification",
        cycle: 3,
        outcome: "no-op",
        head: SHA("b"),
        reason: "other tree",
        open: [],
        target: "other",
      },
    },
    f.deps
  );
  await rule(f, "verification:3:V1");
};

for (const route of ["code", "sync"] as const) {
  test(`fix-review-lite ${route} brief: a plain fix asks its reason and the current cycle's accepted issues with their reports`, async () => {
    const f = await fixture();

    try {
      if (route === "sync") {
        await reviewed(f);
        await syncedIntegration(f);
      } else {
        await openIntegration(f);
        seedCodeRound(f, 1);
      }

      await openCycle(f);
      await otherTreeCycle(f);
      await recordFix(f, SHA("9"), undefined, "guard the empty list");

      if (route === "sync") {
        syncGitStub(f, { exit: 0, stdout: "diff text\n", stderr: "" });
      } else {
        codeGitStub(f);
      }

      const { exit, value, text } = await brief(f, null);

      assert.equal(exit, 0, text);
      assert.ok(text.includes(`- verification:2:V1: ${TERSE}`), text);
      assert.ok(!text.includes("verification:2:V2"));
      assert.ok(!text.includes("verification:3:V1"));
      assert.ok(
        text.includes(`- Plain fix \`${SHA("9")}\`: guard the empty list`)
      );
      assert.ok(
        text.includes(path.join(f.session, "verification/2/report.txt"))
      );
      assert.ok(
        sectionLines(value).some((line) =>
          line.includes(`${SHA("9")} against its first parent`)
        )
      );
    } finally {
      f.cleanup();
    }
  });
}

test("fix-review-lite code brief: a batched review fix asks its named finding and the cycle's issues", async () => {
  const f = await fixture();

  try {
    await openIntegration(f);
    seedCodeRound(f, 1, {
      findings: [
        {
          id: "R1-F001",
          severity: "SHOULD",
          locus: "src/work.ts:L1",
          defect: "The list is unchecked",
          proposedFix: "Check the list",
          sources: ["reviewer"],
        },
      ],
    });
    await rule(f, `review:${CODE_REVIEW}:R1-F001`);
    await openCycle(f);
    await recordFix(f, SHA("e"), {});
    codeGitStub(f);

    const { exit, text } = await brief(f, null);

    assert.equal(exit, 0, text);
    assert.ok(text.includes("- R1-F001 SHOULD"), text);
    assert.ok(text.includes("- verification:2:V1"));
    assert.ok(!text.includes("- Plain fix"));
  } finally {
    f.cleanup();
  }
});

test("fix-review-lite sync brief: a repair is briefed alone once the merge and an earlier repair are named", async () => {
  const f = await fixture();

  try {
    await reviewed(f);
    await syncedIntegration(f);
    await recordFix(f, SHA("8"));
    await appendRecords(
      f.session,
      {
        kind: "note",
        by: "orchestrator",
        key: `sync-review:${SHA("c")}:1`,
        data: { text: `kind sync; commits=${SHA("c")},${SHA("8")}` },
      },
      f.deps
    );
    await recordFix(f, SHA("9"));
    syncGitStub(f, { exit: 0, stdout: "diff text\n", stderr: "" });

    const { exit, value, text } = await brief(f, null);

    assert.equal(exit, 0, text);
    assert.deepEqual(narrow(value?.["noteSkeleton"], jsonObject)["data"], {
      text: `kind sync; commits=${SHA("9")}`,
    });
    assert.equal(sectionLines(value).length, 1);
  } finally {
    f.cleanup();
  }
});

// SECTION: combined forms: lint run --fix-review-lite and review run --note
const KEY = "fix-review-lite:plan-work.plan:1:1";

const envelopeShape = withFields({
  ok: flag,
  summary: textCheck,
  path: optional(nullable(textCheck)),
  reason: optional(textCheck),
  step: optional(textCheck),
  help: optional(textCheck),
});

// Reads the raw envelope, because f.output() drops `step` and `help`.
const call = async (f: Fixture, session: string, args: string[]) => {
  f.lines.length = 0;

  const exit = await main([...args, "--session", session], f.deps);

  assert.equal(f.lines.length, 1);

  const raw: unknown = JSON.parse(defined(f.lines[0]));
  const envelope = narrow(raw, envelopeShape);

  assert.ok(Buffer.byteLength(envelope.summary) <= SUMMARY_MAX_BYTES);

  const value =
    envelope.path === undefined ||
    envelope.path === null ||
    envelope.path === ""
      ? null
      : readJson(envelope.path, jsonObject);

  return { exit, envelope, value };
};

// Everything the ledger holds except write times, so two sessions that ran different call forms compare equal.
const stored = (session: string) =>
  foldLedger(session).records.map(({ kind, by, key, data }) => ({
    kind,
    by,
    key,
    data,
  }));

const rowsOf = (session: string, kind: string) =>
  foldLedger(session).records.filter((record) => record.kind === kind);

// A second session on the same repository, bound and confirmed like the fixture session.
const twinOf = (f: Fixture) => {
  const session = path.join(path.dirname(f.session), "20261023T0001Z-twin");

  fs.mkdirSync(session, { recursive: true });
  createSessionDb(session, {
    manifest: {
      schemaVersion: 1,
      folderName: path.basename(session),
      sessionId: "twin",
      safeSessionId: "twin",
      repositoryRoot: fs.realpathSync(f.root),
    },
    records: seedRows(foldLedger(f.session).records),
  });

  return session;
};

// Reviews the plan in one session and accepts its only finding; the caller then edits the plan.
const reviewAndAccept = async (f: Fixture, session = f.session) => {
  const reviewedRound = await call(f, session, [
    "review",
    "run",
    f.plan,
    "--kind",
    "plan",
    "--level",
    "medium",
    "--host",
    defaultTestHost(f.deps.skillRoot),
  ]);

  assert.equal(reviewedRound.exit, 0, JSON.stringify(reviewedRound.envelope));
  await appendRecords(
    session,
    {
      kind: "ruling",
      by: "orchestrator",
      key: "accept-R1-F001",
      data: {
        subject: "review:plan-work.plan:R1-F001",
        ruling: "accepted",
        fix: "proposed",
        rationale: "Serialize writes",
      },
    },
    f.deps
  );
};

// Edits the plan once for every session and writes the edit fields from the bound hash.
const fixPlan = (f: Fixture) => {
  const before = currentHashes(f.root, binding(foldLedger(f.session))).plan;

  fs.writeFileSync(
    f.plan,
    fs
      .readFileSync(f.plan, "utf-8")
      .replace("Original body.", "Original body 1.")
  );

  const fields = path.join(f.root, "edit-fields.json");

  fs.writeFileSync(
    fields,
    JSON.stringify({
      class: "non-intent",
      affects: ["T1"],
      rationale: "Serialize writes",
      diffRef: "d1",
      before,
    })
  );

  return fields;
};

const combined = (f: Fixture, fields: string) => [
  "lint",
  "run",
  f.plan,
  "--edit",
  fields,
  "--fix-review-lite",
];

const separate = async (f: Fixture, session: string, fields: string) => ({
  edited: await call(f, session, ["lint", "run", f.plan, "--edit", fields]),
  brief: await call(f, session, [
    "brief",
    "fix-review-lite",
    f.plan,
    "--host",
    "opencode",
  ]),
});

const noteFile = (f: Fixture, key: string) => {
  const file = path.join(f.root, "note.json");

  fs.writeFileSync(
    file,
    JSON.stringify({
      kind: "note",
      by: "orchestrator",
      key,
      data: { text: "kind plan; raised 1; confirmed 1; mode inline" },
    })
  );

  return file;
};

// A fixture whose plan review owes a lite round: template installed, Git scripted, round 1 accepted unless `reviewed` is false.
const liteFixture = async ({
  twin = false,
  reviewed: accepted = true,
} = {}) => {
  const f = await fixture();
  const config = path.join(f.deps.skillRoot, "config.jsonc");

  fs.writeFileSync(
    config,
    JSON.stringify({
      ...readJson(config, jsonObject),
      utility: {
        opencode: {
          model: "fake-utility",
          effort: "medium",
          "context-limit": 150_000,
        },
      },
    })
  );
  installLiteTemplate(f);
  gitStub(f, []);

  const g = twin ? twinOf(f) : f.session;

  if (accepted) {
    await reviewAndAccept(f);

    if (twin) {
      await reviewAndAccept(f, g);
    }
  }

  return { f, twin: g };
};

test("lint run --fix-review-lite appends the edit and renders the brief in one call, and a twin running the separate calls holds the same records", async () => {
  const { f, twin } = await liteFixture({ twin: true });

  try {
    const fields = fixPlan(f);
    const one = await call(f, f.session, combined(f, fields));

    assert.equal(one.exit, 0, JSON.stringify(one.envelope));
    assert.equal(one.envelope.ok, true);
    assert.equal(one.envelope.step, undefined);
    assert.equal(one.envelope.help, undefined);

    const [edit] = rowsOf(f.session, "edit");

    const value = narrow(
      defined(one.value),
      withFields({
        brief: withFields({
          briefPath: textCheck,
          noteKey: textCheck,
          launchAs: textCheck,
        }),
      })
    );

    assert.match(
      one.envelope.summary,
      new RegExp(
        `0 errors, \\d+ warnings; .*edit seq ${defined(edit).seq} appended`,
        "u"
      )
    );
    assert.ok(one.envelope.summary.includes(value.brief.launchAs));
    assert.ok(one.envelope.summary.includes(`"key":"${KEY}"`));
    assert.equal(value.brief.noteKey, KEY);
    assert.ok(fs.existsSync(value.brief.briefPath));

    const retry = await call(f, f.session, combined(f, fields));

    assert.equal(retry.exit, 0);
    assert.match(retry.envelope.summary, /edit seq \d+ deduped/u);
    assert.equal(rowsOf(f.session, "edit").length, 1);

    const two = await separate(f, twin, fields);

    assert.equal(two.edited.exit, 0);
    assert.equal(two.brief.exit, 0);
    assert.deepEqual(stored(twin), stored(f.session));
  } finally {
    f.cleanup();
  }
});

test("lint run --fix-review-lite stops at lint errors with step edit and renders no brief", async () => {
  const { f, twin } = await liteFixture({ twin: true });

  try {
    const fields = fixPlan(f);

    fs.writeFileSync(
      f.plan,
      fs.readFileSync(f.plan, "utf-8").replace("(REQ-1 · check)", "(REQ-1)")
    );

    const before = stored(f.session);
    const briefsBefore = briefFiles(f);
    const one = await call(f, f.session, combined(f, fields));

    assert.equal(one.exit, 4, JSON.stringify(one.envelope));
    assert.equal(one.envelope.ok, false);
    assert.equal(one.envelope.reason, "lint-errors");
    assert.equal(one.envelope.step, "edit");
    assert.equal(one.envelope.help, "lint run");
    assert.ok(one.envelope.summary.startsWith("edit: lint-errors; "));
    assert.deepEqual(stored(f.session), before);
    assert.deepEqual(briefFiles(f), briefsBefore);

    const plain = await call(f, twin, [
      "lint",
      "run",
      f.plan,
      "--edit",
      fields,
    ]);

    assert.equal(plain.exit, 4);
    assert.equal(plain.envelope.step, undefined);
    assert.deepEqual(stored(twin), stored(f.session));
  } finally {
    f.cleanup();
  }
});

test("a brief refusal after the edit keeps the edit durable and a retry dedupes it", async () => {
  const { f, twin } = await liteFixture({ twin: true, reviewed: false });

  try {
    const fields = fixPlan(f);
    const one = await call(f, f.session, combined(f, fields));

    assert.equal(one.exit, 4, JSON.stringify(one.envelope));
    assert.equal(one.envelope.reason, "nothing-to-review");
    assert.equal(one.envelope.step, "fix-review-lite");
    assert.equal(one.envelope.help, "brief fix-review-lite");
    assert.ok(
      one.envelope.summary.startsWith("fix-review-lite: nothing-to-review: ")
    );

    const [edit] = rowsOf(f.session, "edit");

    assert.ok(
      one.envelope.summary.includes(`edit seq ${defined(edit).seq} appended`)
    );

    const retry = await call(f, f.session, combined(f, fields));

    assert.equal(retry.exit, 4);
    assert.equal(retry.envelope.step, "fix-review-lite");
    assert.ok(retry.envelope.summary.includes("deduped"));
    assert.equal(rowsOf(f.session, "edit").length, 1);

    const two = await separate(f, twin, fields);

    assert.equal(two.edited.exit, 0);
    assert.equal(two.brief.exit, 4);
    assert.equal(two.brief.envelope.step, undefined);
    assert.deepEqual(stored(twin), stored(f.session));
  } finally {
    f.cleanup();
  }
});

const nextRound = (f: Fixture, level = "medium") => [
  "review",
  "run",
  f.plan,
  "--kind",
  "plan",
  "--level",
  level,
  "--host",
  "opencode",
];

const notesUnder = (session: string, key: string) =>
  rowsOf(session, "note").filter((row) => row.key === key);

test("review run --note appends the note before the next round and a final batch uses ledger append", async () => {
  const { f, twin } = await liteFixture({ twin: true });

  try {
    const fields = fixPlan(f);

    await call(f, f.session, combined(f, fields));
    await separate(f, twin, fields);

    const file = noteFile(f, KEY);
    const one = await call(f, f.session, [...nextRound(f), "--note", file]);

    assert.equal(one.exit, 0, JSON.stringify(one.envelope));
    assert.equal(one.envelope.step, undefined);
    assert.equal(notesUnder(f.session, KEY).length, 1);
    assert.ok(fs.existsSync(path.join(f.directory, "round-2")));

    const appended = await call(f, twin, ["ledger", "append", file]);
    const plain = await call(f, twin, nextRound(f));

    assert.equal(appended.exit, 0);
    assert.equal(plain.exit, 0);
    assert.deepEqual(stored(twin), stored(f.session));

    // A final batch has no further round, so its note stays a plain append.
    const final = await call(f, f.session, [
      "ledger",
      "append",
      noteFile(f, "fix-review-lite:plan-work.plan:2:1"),
    ]);

    assert.equal(final.exit, 0);
    assert.equal(final.envelope.step, undefined);
  } finally {
    f.cleanup();
  }
});

test("review run --note refuses a foreign review, stale round, bad ordinal or same-basename artifact with step note", async () => {
  const { f } = await liteFixture();

  try {
    const sub = path.join(f.root, "sub", "work.plan.md");

    fs.mkdirSync(path.dirname(sub));
    fs.copyFileSync(f.plan, sub);

    const before = stored(f.session);

    const cases: [string, string, string][] = [
      ["foreign review", f.plan, "fix-review-lite:plan-other.plan:1:1"],
      ["stale round", f.plan, "fix-review-lite:plan-work.plan:2:1"],
      ["zero ordinal", f.plan, "fix-review-lite:plan-work.plan:1:0"],
      ["same basename at another path", sub, KEY],
    ];

    for (const [label, target, key] of cases) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits keep one envelope per call
      const refused = await call(f, f.session, [
        "review",
        "run",
        target,
        "--kind",
        "plan",
        "--host",
        "opencode",
        "--note",
        noteFile(f, key),
      ]);

      assert.equal(refused.exit, 1, label);
      assert.equal(refused.envelope.reason, "invalid-input", label);
      assert.equal(refused.envelope.step, "note", label);
      assert.equal(refused.envelope.help, "ledger append", label);
      assert.deepEqual(stored(f.session), before, label);
    }
  } finally {
    f.cleanup();
  }
});

test("a gate refusal after the note append carries step review and the note seq, and a retry dedupes", async () => {
  const { f, twin } = await liteFixture({ twin: true });

  try {
    const file = noteFile(f, KEY);
    const gated = nextRound(f, "xhigh");
    const one = await call(f, f.session, [...gated, "--note", file]);

    assert.equal(one.exit, 4, JSON.stringify(one.envelope));
    assert.equal(one.envelope.reason, "level-unapproved");
    assert.equal(one.envelope.step, "review");
    assert.equal(one.envelope.help, "review run");

    const [row] = notesUnder(f.session, KEY);

    assert.ok(
      one.envelope.summary.startsWith(
        `review: level-unapproved: note seq ${defined(row).seq} appended`
      )
    );

    const retry = await call(f, f.session, [...gated, "--note", file]);

    assert.equal(retry.envelope.step, "review");
    assert.ok(retry.envelope.summary.includes("deduped"));
    assert.equal(notesUnder(f.session, KEY).length, 1);

    await call(f, twin, ["ledger", "append", file]);

    const plain = await call(f, twin, gated);

    assert.equal(plain.exit, 4);
    assert.equal(plain.envelope.step, undefined);
    assert.deepEqual(stored(twin), stored(f.session));
  } finally {
    f.cleanup();
  }
});

test("review run --note retried after its round completed dedupes the note instead of refusing it as stale", async () => {
  const { f } = await liteFixture();

  try {
    const file = noteFile(f, KEY);
    const one = await call(f, f.session, [...nextRound(f), "--note", file]);

    assert.equal(one.exit, 0, JSON.stringify(one.envelope));
    assert.ok(fs.existsSync(path.join(f.directory, "round-2")));

    // Round 2 is now the latest, so the recorded round-1 note would be stale if it were new.
    const retry = await call(f, f.session, [...nextRound(f), "--note", file]);

    assert.notEqual(
      retry.envelope.step,
      "note",
      JSON.stringify(retry.envelope)
    );
    assert.equal(notesUnder(f.session, KEY).length, 1);

    const other = path.join(f.root, "other-note.json");

    fs.writeFileSync(
      other,
      JSON.stringify({
        kind: "note",
        by: "orchestrator",
        key: KEY,
        data: { text: "different content" },
      })
    );

    const conflict = await call(f, f.session, [
      ...nextRound(f),
      "--note",
      other,
    ]);

    assert.equal(conflict.envelope.reason, "key-conflict");
    assert.equal(conflict.envelope.step, "note");
  } finally {
    f.cleanup();
  }
});

// SECTION: step naming for faults and payload failures
// Fails the ledger insert of one record kind on the session's in-memory database; the plain error leaves the transaction rolled back, as a failed write does.
const failRecordWrite = (
  t: TestContext,
  f: Fixture,
  kind: string,
  message: string
) => {
  const db = readDb(f.session, (handle) => handle);
  const prepare = db.prepare.bind(db);

  return t.mock.method(db, "prepare", (sql: string) => {
    const statement = prepare(sql);

    if (!sql.startsWith("INSERT INTO ledger")) {
      return statement;
    }

    const run = statement.run.bind(statement);

    return Object.assign(statement, {
      run: (...params: SQLInputValue[]) => {
        if (params[1] === kind) {
          throw new Error(message);
        }

        return run(...params);
      },
    });
  });
};

const failBriefWrite = (t: TestContext, message: string) => {
  const memoryWriteFileSync = fs.writeFileSync;

  return t.mock.method(
    fs,
    "writeFileSync",
    (
      file: fs.PathOrFileDescriptor,
      data: string | NodeJS.ArrayBufferView,
      options?: fs.WriteFileOptions
    ) => {
      if (typeof file === "string" && file.endsWith(".governed.md")) {
        throw new Error(message);
      }

      memoryWriteFileSync(file, data, options);
    }
  );
};

const failReviewDirectory = (t: TestContext, f: Fixture, message: string) => {
  const memoryMkdirSync = fs.mkdirSync;

  return t.mock.method(
    fs,
    "mkdirSync",
    (
      target: fs.PathLike,
      options?: fs.MakeDirectoryOptions & { recursive: true }
    ) => {
      if (target === f.directory) {
        throw new Error(message);
      }

      return memoryMkdirSync(target, options);
    }
  );
};

const noteRun = (f: Fixture, file: string) => [
  "review",
  "run",
  f.plan,
  "--kind",
  "plan",
  "--host",
  "opencode",
  "--note",
  file,
];

test("lint run --fix-review-lite names step edit when the edit append faults", async (t) => {
  const { f } = await liteFixture();
  const fault = failRecordWrite(t, f, "edit", "simulated edit write failure");

  try {
    const fields = fixPlan(f);
    const before = stored(f.session);
    const one = await call(f, f.session, combined(f, fields));

    fault.mock.restore();
    assert.equal(one.exit, 2, JSON.stringify(one.envelope));
    assert.equal(one.envelope.reason, "fault");
    assert.equal(one.envelope.step, "edit");
    assert.ok(one.envelope.summary.includes("simulated edit write failure"));
    assert.deepEqual(stored(f.session), before);
  } finally {
    fault.mock.restore();
    f.cleanup();
  }
});

test("lint run --fix-review-lite names step fix-review-lite and keeps the edit seq when the brief faults", async (t) => {
  const { f } = await liteFixture();
  const fault = failBriefWrite(t, "simulated brief write failure");

  try {
    const fields = fixPlan(f);
    const one = await call(f, f.session, combined(f, fields));

    fault.mock.restore();

    const [edit] = rowsOf(f.session, "edit");

    assert.equal(one.exit, 2, JSON.stringify(one.envelope));
    assert.equal(one.envelope.reason, "fault");
    assert.equal(one.envelope.step, "fix-review-lite");
    assert.ok(one.envelope.summary.includes("simulated brief write failure"));
    assert.ok(
      one.envelope.summary.includes(`edit seq ${defined(edit).seq} appended`)
    );
    assert.equal(rowsOf(f.session, "edit").length, 1);
  } finally {
    fault.mock.restore();
    f.cleanup();
  }
});

test("review run --note names step note when the note append faults", async (t) => {
  const { f } = await liteFixture();
  const fault = failRecordWrite(t, f, "note", "simulated note write failure");

  try {
    const file = noteFile(f, KEY);
    const before = stored(f.session);
    const one = await call(f, f.session, noteRun(f, file));

    fault.mock.restore();
    assert.equal(one.exit, 2, JSON.stringify(one.envelope));
    assert.equal(one.envelope.reason, "fault");
    assert.equal(one.envelope.step, "note");
    assert.ok(one.envelope.summary.includes("simulated note write failure"));
    assert.deepEqual(stored(f.session), before);
  } finally {
    fault.mock.restore();
    f.cleanup();
  }
});

test("review run --note names step review and keeps the note seq when the review faults", async (t) => {
  const { f } = await liteFixture();
  const fault = failReviewDirectory(t, f, "simulated review directory failure");

  try {
    const one = await call(f, f.session, noteRun(f, noteFile(f, KEY)));

    fault.mock.restore();

    const [row] = notesUnder(f.session, KEY);

    assert.equal(one.exit, 2, JSON.stringify(one.envelope));
    assert.equal(one.envelope.reason, "fault");
    assert.equal(one.envelope.step, "review");
    assert.ok(
      one.envelope.summary.includes(`note seq ${defined(row).seq} appended`)
    );
    assert.ok(
      one.envelope.summary.includes("simulated review directory failure")
    );
  } finally {
    fault.mock.restore();
    f.cleanup();
  }
});

test("lint run --fix-review-lite names step edit for a malformed, unreadable or schema-invalid payload", async () => {
  const { f } = await liteFixture();

  try {
    const before = stored(f.session);
    const malformed = path.join(f.root, "malformed.json");
    const invalid = path.join(f.root, "invalid.json");

    fs.writeFileSync(malformed, "{not json");
    fs.writeFileSync(invalid, JSON.stringify({ class: "non-intent" }));

    const cases: [string, string][] = [
      ["malformed", malformed],
      ["unreadable", path.join(f.root, "missing.json")],
      ["schema-invalid", invalid],
    ];

    for (const [label, payload] of cases) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits keep one envelope per call
      const refused = await call(f, f.session, combined(f, payload));

      assert.equal(refused.exit, 1, label);
      assert.equal(refused.envelope.reason, "invalid-input", label);
      assert.equal(refused.envelope.step, "edit", label);
      assert.equal(refused.envelope.help, "lint run", label);
      assert.deepEqual(stored(f.session), before, label);

      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits keep one envelope per call
      const plain = await call(f, f.session, [
        "lint",
        "run",
        f.plan,
        "--edit",
        payload,
      ]);

      assert.equal(plain.exit, 1, label);
      assert.equal(plain.envelope.step, undefined, label);
    }
  } finally {
    f.cleanup();
  }
});

// SECTION: note binding, argument order and receipt budget
test("review run --note dedupes an existing key only for the artifact its round recorded", async () => {
  const { f } = await liteFixture();

  try {
    const sub = path.join(f.root, "sub", "work.plan.md");

    fs.mkdirSync(path.dirname(sub));
    fs.copyFileSync(f.plan, sub);

    const file = noteFile(f, KEY);
    const recorded = await call(f, f.session, ["ledger", "append", file]);

    assert.equal(recorded.exit, 0, JSON.stringify(recorded.envelope));

    const before = stored(f.session);

    const refused = await call(f, f.session, [
      "review",
      "run",
      sub,
      "--kind",
      "plan",
      "--host",
      "opencode",
      "--note",
      file,
    ]);

    assert.equal(refused.exit, 1, JSON.stringify(refused.envelope));
    assert.equal(refused.envelope.reason, "invalid-input");
    assert.equal(refused.envelope.step, "note");
    assert.deepEqual(stored(f.session), before);
  } finally {
    f.cleanup();
  }
});

test("review run --note with malformed --pins refuses before any append", async () => {
  const { f } = await liteFixture();

  try {
    const before = stored(f.session);

    const refused = await call(f, f.session, [
      "review",
      "run",
      f.plan,
      "--kind",
      "plan",
      "--host",
      "opencode",
      "--pins",
      "not-pins",
      "--note",
      noteFile(f, KEY),
    ]);

    assert.equal(refused.exit, 1, JSON.stringify(refused.envelope));
    assert.equal(refused.envelope.reason, "invalid-input");
    assert.equal(refused.envelope.step, undefined);
    assert.deepEqual(stored(f.session), before);
  } finally {
    f.cleanup();
  }
});

test("review run without --note keeps the level gate ahead of malformed --pins", async () => {
  const { f } = await liteFixture();

  try {
    const before = stored(f.session);

    const refused = await call(f, f.session, [
      ...nextRound(f, "xhigh"),
      "--pins",
      "not-pins",
    ]);

    assert.equal(refused.exit, 4, JSON.stringify(refused.envelope));
    assert.equal(refused.envelope.reason, "level-unapproved");
    assert.equal(refused.envelope.step, undefined);
    assert.deepEqual(stored(f.session), before);
  } finally {
    f.cleanup();
  }
});

test("a combined-form failure with an oversized message keeps the step, reason and receipt in the summary", async (t) => {
  const { f } = await liteFixture();
  const huge = `simulated ${"x".repeat(4000)}`;
  const directoryFault = failReviewDirectory(t, f, huge);
  let briefFault: ReturnType<typeof failBriefWrite> | undefined;

  try {
    const noted = await call(f, f.session, noteRun(f, noteFile(f, KEY)));

    directoryFault.mock.restore();

    const [row] = rowsOf(f.session, "note");

    assert.equal(noted.envelope.step, "review");
    assert.ok(
      noted.envelope.summary.startsWith(
        `review: fault: note seq ${defined(row).seq} appended; simulated`
      ),
      noted.envelope.summary
    );

    const fields = fixPlan(f);

    briefFault = failBriefWrite(t, huge);

    const edited = await call(f, f.session, combined(f, fields));

    briefFault.mock.restore();

    const [edit] = rowsOf(f.session, "edit");

    assert.equal(edited.envelope.step, "fix-review-lite");
    assert.ok(
      edited.envelope.summary.startsWith(
        `fix-review-lite: fault: edit seq ${defined(edit).seq} appended; simulated`
      ),
      edited.envelope.summary
    );
  } finally {
    directoryFault.mock.restore();
    briefFault?.mock.restore();
    f.cleanup();
  }
});

test("review run accepts a one-item note array and refuses a longer one with the shape", async () => {
  const { f } = await liteFixture();

  try {
    await call(f, f.session, combined(f, fixPlan(f)));

    const file = noteFile(f, KEY);
    const record: unknown = JSON.parse(fs.readFileSync(file, "utf-8"));

    const wrap = (...items: unknown[]) => {
      fs.writeFileSync(file, JSON.stringify(items));

      return file;
    };

    const two = await call(f, f.session, [
      ...nextRound(f),
      "--note",
      wrap(record, record),
    ]);

    assert.equal(two.exit, 1, JSON.stringify(two.envelope));
    assert.equal(two.envelope.step, "note");
    assert.match(two.envelope.summary, /a JSON object or a one-item array/u);
    assert.equal(rowsOf(f.session, "note").length, 0);

    const one = await call(f, f.session, [
      ...nextRound(f),
      "--note",
      wrap(record),
    ]);

    assert.equal(one.exit, 0, JSON.stringify(one.envelope));
    assert.equal(notesUnder(f.session, KEY).length, 1);
  } finally {
    f.cleanup();
  }
});

// SECTION: lite note clearance and skip proof

const PLAN_REVIEW = "plan-work.plan";

const LEGACY_NOTE =
  "kind plan; raised 1; confirmed 1; unhandled mechanism 0/0; rejected none";

const planHash = (f: Fixture) =>
  artifactHash("plan", fs.readFileSync(f.plan, "utf-8"));

test("owed lite round: only a reviewed note with the current hash clears the debt, and the newest note decides", async () => {
  const f = await fixture();

  try {
    await reviewed(f);
    withoutNextRound(f);
    const owed = { owed: { review: PLAN_REVIEW, round: 1 } };

    await liteNote(f, PLAN_REVIEW, 1, 1, LEGACY_NOTE);
    assert.deepEqual(owedNow(f), owed, "a note without mode clears nothing");

    await liteNote(f, PLAN_REVIEW, 1, 2, reviewedText(f));
    assert.deepEqual(owedNow(f), {});

    fs.appendFileSync(f.plan, "\nLater edit.\n");
    assert.deepEqual(owedNow(f), owed, "an edit after the note reopens it");

    await liteNote(f, PLAN_REVIEW, 1, 3, reviewedText(f));
    assert.deepEqual(owedNow(f), {});

    await liteNote(f, PLAN_REVIEW, 1, 4, LEGACY_NOTE);
    assert.deepEqual(owedNow(f), owed, "the newest note alone decides");
  } finally {
    f.cleanup();
  }
});

// A note that an older toolkit appended: it bypasses the append rules, so the ledger holds what a refusal now keeps out.
const storeNote = (f: Fixture, key: string, text: string) => {
  const seq = foldLedger(f.session).lastSeq + 1;

  writeDb(f.session, (tx) => {
    insertLedgerRows(tx, [
      {
        seq,
        kind: "note",
        key,
        by: "orchestrator",
        at: "2026-01-01T00:00:00.000Z",
        data: { text },
      },
    ]);
  });
};

test("owed lite round: a stored note with unfilled placeholders leaves the debt open for review run and status, and the next filled note clears it", async () => {
  const f = await fixture();

  try {
    await reviewed(f);
    withoutNextRound(f);
    const owed = { owed: { review: PLAN_REVIEW, round: 1 } };
    const key = (n: number) => `fix-review-lite:${PLAN_REVIEW}:1:${n}`;
    const hash = planHash(f);

    // The text of the skeleton of an earlier version, with its hash.
    storeNote(
      f,
      key(1),
      `mode=reviewed; hash=${hash}; kind plan; raised <n>; confirmed <n>; unhandled mechanism <raised>/<confirmed>; rejected <id: evidence | none>`
    );
    assert.deepEqual(owedNow(f), owed, "the unfilled note clears nothing");
    assert.deepEqual(owedLite(f.session, foldLedger(f.session)), {
      owed: { ...owed.owed, kind: "plan" },
      artifact: boundPlanFile(f),
    });

    await assert.rejects(
      liteNote(
        f,
        PLAN_REVIEW,
        1,
        2,
        `mode=reviewed; hash=${hash}; kind plan; <n>`
      ),
      (error) => narrow(error, refusal).reason === "invalid-record"
    );
    assert.deepEqual(owedNow(f), owed, "a refused note clears nothing either");

    await liteNote(
      f,
      PLAN_REVIEW,
      1,
      2,
      `mode=reviewed; hash=${hash}; kind plan`
    );
    assert.deepEqual(owedNow(f), {});
    assert.deepEqual(owedLite(f.session, foldLedger(f.session)), {});
  } finally {
    f.cleanup();
  }
});

test("owed lite round: a reviewed note clears with free text after the kind, with the old counts, and with bracketed code text", async () => {
  const f = await fixture();

  try {
    await reviewed(f);
    withoutNextRound(f);

    for (const [n, tail] of [
      [1, ""],
      [2, "; rejected R1-F001: `Map<string, T>` is read at `src/a.ts:3`"],
      [3, "; raised 1; confirmed 1; unhandled mechanism 0/0; rejected none"],
    ] as const) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- each note is the newest of its round in turn
      await liteNote(f, PLAN_REVIEW, 1, n, `${reviewedText(f)}${tail}`);
      assert.deepEqual(owedNow(f), {}, tail);
    }
  } finally {
    f.cleanup();
  }
});

test("owed lite round: a skipped note clears the debt only when the tool authored it", async () => {
  const f = await fixture();

  try {
    await reviewed(f);
    withoutNextRound(f);

    for (const [by, cleared] of [
      ["tool", true],
      ["orchestrator", false],
    ] as const) {
      const fold = foldLedger(f.session);

      fold.records.push(
        ledgerRow({
          seq: fold.lastSeq + 1,
          kind: "note",
          by,
          key: `fix-review-lite:${PLAN_REVIEW}:1:1`,
          at: "2026-01-01T00:00:00.000Z",
          data: {
            text: `mode=skipped; hash=${planHash(f)}; reason=Glance; only`,
          },
        })
      );

      assert.equal(
        owedLiteRound(f.session, fold).owed === undefined,
        cleared,
        by
      );
    }
  } finally {
    f.cleanup();
  }
});

// Round 1 with an accepted ruling and no later round, so the lite review is owed.
const ruledRound = async (f: Fixture) => {
  const round = await f.call();
  assert.equal(round.exit, 0, JSON.stringify(round.output));
  await f.add("ruling", {
    subject: `review:${PLAN_REVIEW}:R1-F001`,
    ruling: "accepted",
    fix: "proposed",
    rationale: "Serialized writes fix it",
  });
  withoutNextRound(f);
};

const skip = async (f: Fixture, target: string | null, ...more: string[]) =>
  await brief(f, target, "--skip", ...more);

const noteRows = (f: Fixture) => rowsOf(f.session, "note");

test("brief fix-review-lite --skip mints a tool note for allowlisted edits, also with brackets in its reason, renders no brief and resolves no host", async () => {
  const f = await fixture();

  try {
    await ruledRound(f);
    // A brief with no config carries a warning and launch fields; a skip resolves no host, so it carries neither.
    fs.rmSync(path.join(f.deps.skillRoot, "config.jsonc"));
    // The glance section and the ruling log are skippable; the log is outside the governed text.
    fs.writeFileSync(
      f.plan,
      `${fs.readFileSync(f.plan, "utf-8").replace("Driver log.", "Driver log. Ruled.")}\n## At a Glance\n- Summary.\n`
    );

    // The reason is the user's own text: a bracketed word in it passes the tool's own note where an agent's append would refuse it.
    const first = await skip(
      f,
      f.plan,
      "--reason",
      "Glance only; no contract; moved <old> to <new>"
    );

    assert.equal(first.exit, 0, first.output.summary);

    assert.equal(first.value?.["warnings"], undefined);
    assert.deepEqual(first.value, {
      skipped: true,
      review: PLAN_REVIEW,
      round: 1,
      noteKey: `fix-review-lite:${PLAN_REVIEW}:1:1`,
      hash: planHash(f),
      seq: foldLedger(f.session).lastSeq,
    });

    const [note] = noteRows(f);
    assert.equal(note?.by, "tool");

    assert.deepEqual(note?.data, {
      text: `mode=skipped; hash=${planHash(f)}; reason=Glance only; no contract; moved <old> to <new>`,
    });
    assert.deepEqual(briefFiles(f), []);
    assert.deepEqual(owedNow(f), {});

    fs.appendFileSync(f.plan, "\n## Background\n- More.\n");
    assert.deepEqual(owedNow(f), { owed: { review: PLAN_REVIEW, round: 1 } });

    const second = await skip(f, null, "--reason", "Background only");
    assert.equal(second.exit, 0, second.output.summary);
    assert.equal(
      second.value?.["noteKey"],
      `fix-review-lite:${PLAN_REVIEW}:1:2`
    );
  } finally {
    f.cleanup();
  }
});

test("brief fix-review-lite --skip refuses a change outside the allowlist and appends nothing", async () => {
  const f = await fixture();

  try {
    await reviewed(f);
    withoutNextRound(f);
    const before = foldLedger(f.session).lastSeq;
    const refused = await skip(f, null, "--reason", "Glance only");

    assert.equal(refused.exit, 4);
    assert.equal(refused.output.reason, "review-required");
    assert.match(refused.output.summary, /## Fix/u);
    assert.equal(foldLedger(f.session).lastSeq, before);
  } finally {
    f.cleanup();
  }
});

test("brief fix-review-lite --skip reports no owed review when none is owed or the text is unchanged", async () => {
  for (const ruled of [false, true]) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- each case needs its own session
    const f = await fixture();

    try {
      if (ruled) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- see above
        await ruledRound(f);
      }

      // oxlint-disable-next-line eslint/no-await-in-loop -- see above
      const refused = await skip(f, null, "--reason", "Glance only");

      assert.equal(refused.exit, 4, String(ruled));
      assert.equal(refused.output.reason, "nothing-to-review");
      assert.deepEqual(noteRows(f), []);
    } finally {
      f.cleanup();
    }
  }
});

test("brief fix-review-lite --skip refuses a code review, another artifact and a missing or misplaced reason", async () => {
  const f = await fixture();

  try {
    await reviewed(f);
    withoutNextRound(f);

    const cases: [string | null, string[]][] = [
      ["code-integration", ["--skip", "--reason", "x"]],
      ["other.plan.md", ["--skip", "--reason", "x"]],
      [null, ["--skip"]],
      [null, ["--skip", "--reason", "  "]],
      [null, ["--skip", "--reason", "two\nlines"]],
      [null, ["--reason", "x"]],
    ];

    for (const [target, more] of cases) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- each refusal runs against the one session
      const refused = await brief(f, target, ...more);

      assert.equal(refused.exit, 1, `${target} ${more.join(" ")}`);
      assert.equal(refused.output.reason, "invalid-input");
    }

    assert.deepEqual(noteRows(f), []);
  } finally {
    f.cleanup();
  }
});
