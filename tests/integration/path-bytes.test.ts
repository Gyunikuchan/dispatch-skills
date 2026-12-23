import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { BRIEF_GOLDEN_DIR } from "../../scripts/brief-golden.ts";
import { BRIEF_GOLDEN_INPUTS as FIXTURE } from "../../scripts/fixtures/brief-golden-inputs.ts";
import { REVIEW_PROMPT_INPUTS } from "../../scripts/fixtures/review-prompt-inputs.ts";
import {
  fixtureIdentity,
  PACK_CEILINGS,
  packErrors,
  packLines,
  renderPackRows,
} from "../../scripts/pack-report.ts";
import type { PackRow } from "../../scripts/pack-report.ts";
import { cli, USAGE } from "../../scripts/path-bytes.ts";
import type { CliOptions } from "../../scripts/path-bytes.ts";
import {
  BASELINE,
  figureLines,
  measure,
  VERBS,
} from "../../scripts/reading-size.ts";
import type { Figures } from "../../scripts/reading-size.ts";
import { defined } from "../helpers/guards.ts";
import { OVERLAY_ROOT } from "./scan.ts";

const skillDir = path.join(OVERLAY_ROOT, "skills/dispatch");

const readFile = (file: string) =>
  fs.readFileSync(path.join(skillDir, file), "utf-8");

/** Runs one command-line form and captures its output. */
const run = async (args: string[], options: CliOptions = {}) => {
  const out = { stdout: "", stderr: "" };

  const exit = await cli(args, {
    ...options,
    stdout: (text) => {
      out.stdout += text;
    },
    stderr: (text) => {
      out.stderr += text;
    },
  });

  return { exit, ...out };
};

// SECTION: Reading gate

const scaledBaseline = (scale: number) => {
  const scaled = ({ total, editable }: Figures) => ({
    total: total * scale,
    editable: editable * scale,
  });

  return {
    design: scaled(BASELINE.design),
    review: scaled(BASELINE.review),
    verify: scaled(BASELINE.verify),
    plan: scaled(BASELINE.plan),
    implement: scaled(BASELINE.implement),
  };
};

test("the gate passes this checkout with one line and prints every figure on growth", async () => {
  assert.deepEqual(await run([]), {
    exit: 0,
    stdout: "path-bytes: 5 paths within baseline\n",
    stderr: "",
  });

  const grown = await run([], { baseline: scaledBaseline(0.5) });
  assert.equal(grown.exit, 1);
  assert.match(grown.stdout, /verify total: \d+ bytes/u);
  assert.match(grown.stderr, /^design total grew to /u);
});

const show = (edit: (file: string) => string) => (args: string[]) => {
  if (args[0] === "rev-parse") {
    return "resolved-object\n";
  }

  const [object, file] = defined(args[1]).split(":skills/dispatch/");
  assert.equal(object, "resolved-object");

  return edit(defined(file));
};

test("a commit is measured through git show, and a verb with an absent read is named", async () => {
  const whole = await run(["--at", "fake"], { git: show(readFile) });
  assert.equal(whole.exit, 0);
  assert.equal(
    whole.stdout,
    `${VERBS.flatMap((verb) => figureLines(verb, measure(readFile, verb))).join("\n")}\n`
  );

  const partial = await run(["--at", "fake"], {
    git: show((file) => {
      if (file === "references/verbs/verify.md") {
        throw new Error("absent file");
      }

      return file === "references/quality-bar.md"
        ? readFile(file).replace("\n## plan\n", "\n## removed\n")
        : readFile(file);
    }),
  });

  assert.equal(partial.exit, 0);
  assert.match(partial.stdout, /^verify: missing absent file$/mu);
  assert.match(
    partial.stdout,
    /^plan: missing no file or section references\/quality-bar\.md#plan$/mu
  );
  assert.doesNotMatch(partial.stdout, /verify total:|plan total:/u);
  assert.match(partial.stdout, /review total:/u);

  assert.deepEqual(
    await run(["--at", "missing"], {
      git: () => {
        throw new Error("unknown commit");
      },
    }),
    { exit: 2, stdout: "", stderr: "unknown commit\n" }
  );
});

test("the usage line lists every accepted form, and any other form prints it", async () => {
  const forms = [...USAGE.matchAll(/--[a-z-]+/gu)].map((match) => match[0]);
  assert.deepEqual(forms, ["--at", "--report"]);

  for (const args of [
    ["--bad"],
    ["--at"],
    ["--report", "--at", "x"],
    ["--report", "x"],
  ]) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- each refusal returns at once.
    assert.deepEqual(await run(args), { exit: 2, stdout: "", stderr: USAGE });
  }
});

// SECTION: Report (actor packs and fixture identity)

const failingGit: NonNullable<CliOptions["run"]> = async () => {
  await Promise.resolve();

  return { exit: 128, stdout: "", stderr: "fatal: no repository" };
};

const withParent = async <T>(
  segments: string[],
  body: (parent: string) => Promise<T>
) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "path-bytes-"));
  const parent = path.join(base, ...segments);
  fs.mkdirSync(parent, { recursive: true });

  try {
    return await body(parent);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
};

const treeSnapshot = (dir: string): string[] =>
  fs
    .readdirSync(dir, { withFileTypes: true })
    .toSorted((a, b) => a.name.localeCompare(b.name))
    .flatMap((entry) => {
      const full = path.join(dir, entry.name);

      if (entry.isDirectory()) {
        return treeSnapshot(full);
      }

      const stat = fs.statSync(full);

      return [`${full}:${stat.size}:${stat.mtimeMs}`];
    });

const PACK_LABELS = PACK_CEILINGS.map(({ label }) => label);

const rowFor = (rows: PackRow[], label: string) =>
  defined(rows.find((row) => row.label === label));

// One successful `--report` run serves every assertion that only reads its output, which keeps the file inside its time budget.
let sharedRun:
  | Promise<{
      report: Awaited<ReturnType<typeof run>>;
      rows: PackRow[];
      leftover: string[];
      skillRootUntouched: boolean;
    }>
  | undefined;

const successfulRun = async () =>
  await (sharedRun ??= withParent(["fixture"], async (parent) => {
    const before = treeSnapshot(skillDir);
    const report = await run(["--report"], { fixtureParent: parent });
    const rows = await renderPackRows({ fixtureParent: parent });

    return {
      report,
      rows,
      leftover: fs.readdirSync(parent),
      skillRootUntouched:
        JSON.stringify(treeSnapshot(skillDir)) === JSON.stringify(before),
    };
  }));

test("report renders every actor pack through its renderer", async () => {
  const { rows } = await successfulRun();

  assert.deepEqual(
    rows.map((row) => row.label),
    PACK_LABELS
  );

  // A brief type with a golden has a pack row too.
  const renders = new Set(PACK_CEILINGS.map(({ render }) => `${render}.md`));
  assert.deepEqual(
    fs.readdirSync(BRIEF_GOLDEN_DIR).filter((name) => !renders.has(name)),
    []
  );

  const markers: [string, string[]][] = [
    ["host brief", ["# Host brief", "## Launch", "## Claude Code"]],
    ["writer brief", ["# Writer task T1"]],
    ["increment orchestrator brief", ["# Increment orchestrator brief"]],
    [
      "explorer brief (pre-spec map)",
      ["# Explorer brief", FIXTURE.explorer.preSpecMapFile],
    ],
    [
      "explorer brief (scope map)",
      ["# Explorer brief", FIXTURE.explorer.mapFile, "For a scope round"],
    ],
    ["explorer brief (research)", ["# Explorer brief"]],
    ["explorer brief (solo research)", ["# Explorer brief"]],
    ["test-cleanup brief", ["# Test cleanup brief"]],
    [
      "verifier brief",
      ["# Verifier lead brief", FIXTURE.verifier.constraints, "Run level:"],
    ],
    ["fix-review-lite brief", ["# Fix-review-lite brief"]],
    [
      "review prompt (code)",
      [defined(REVIEW_PROMPT_INPUTS.code["Task Summary"])],
    ],
    ["review prompt (plan)", [FIXTURE.planFile]],
    ["review prompt (plan, native slot)", [FIXTURE.planFile]],
    ["review prompt (design)", [FIXTURE.designFile]],
    ["delegate prompt", ["# Delegate", FIXTURE.delegate.question]],
  ];

  assert.deepEqual(
    markers.map(([label]) => label).toSorted(),
    PACK_LABELS.toSorted(),
    "every pack row has markers"
  );

  for (const [label, wanted] of markers) {
    const row = rowFor(rows, label);

    for (const marker of wanted) {
      assert.ok(row.text.includes(marker), `${label} carries ${marker}`);
    }

    assert.equal(row.rendered, Buffer.byteLength(row.text), label);
    assert.ok(row.portable > 0, label);
  }

  assert.ok(
    !rowFor(rows, "explorer brief (research)").text.includes(
      FIXTURE.explorer.preSpecMapFile
    )
  );

  assert.ok(
    !rowFor(rows, "explorer brief (pre-spec map)").text.includes(
      "For a scope round"
    )
  );

  // A solo explorer and a native slot each carry less than their lead and delegate-slot counterparts.
  for (const [pruned, full] of [
    ["explorer brief (solo research)", "explorer brief (research)"],
    ["review prompt (plan, native slot)", "review prompt (plan)"],
  ] as const) {
    assert.ok(
      rowFor(rows, pruned).portable < rowFor(rows, full).portable,
      `${pruned} is smaller than ${full}`
    );
  }

  // The fixture pins win32 and leaves diagnostics off, so the orchestrator row holds the Windows block and no diagnostics block; the writer and explorer rows get neither.
  const orchestrator = rowFor(rows, "increment orchestrator brief").text;
  assert.match(orchestrator, /\$OutputEncoding = \[Text\.Encoding\]::UTF8/u);
  assert.doesNotMatch(orchestrator, /retro\.json/u);

  const prompts = ["code", "plan", "design"].map(
    (kind) => rowFor(rows, `review prompt (${kind})`).text
  );

  assert.equal(new Set(prompts).size, 3);
});

test("report prints the fixture identity, per-verb reading and every pack row on success", async () => {
  const { report, rows } = await successfulRun();

  assert.match(
    fixtureIdentity(),
    /^Fixture: host claude · level medium · fixed config · os win32 /u
  );
  assert.deepEqual(report, {
    exit: 0,
    stderr: "",
    stdout: [
      fixtureIdentity(),
      "",
      "Per-verb mandatory reading (bytes)",
      ...VERBS.flatMap((verb) => figureLines(verb, measure(readFile, verb))),
      "",
      "Actor packs (static fixture; rendered = raw UTF-8 bytes the actor receives; portable = paths and line endings normalized)",
      ...packLines(rows),
      "",
    ].join("\n"),
  });
});

test("report prints its rows, then fails on a pack above its ceiling", async () => {
  const { rows } = await successfulRun();
  assert.deepEqual(packErrors(rows), []);

  const { portable } = rowFor(rows, "delegate prompt");
  const pack = { label: "delegate prompt", render: "delegate" };

  const exits = await withParent(["fixture"], async (parent) => [
    await run(["--report"], {
      fixtureParent: parent,
      packs: [{ ...pack, limit: portable }],
    }),
    await run(["--report"], {
      fixtureParent: parent,
      packs: [{ ...pack, limit: portable - 1 }],
    }),
  ]);

  assert.deepEqual(
    exits.map(({ exit, stderr }) => ({ exit, stderr })),
    [
      { exit: 0, stderr: "" },
      {
        exit: 1,
        stderr: `delegate prompt grew to ${portable} portable bytes above ceiling ${portable - 1}\n`,
      },
    ]
  );
  assert.match(defined(exits[1]).stdout, /^delegate prompt: /mu);
});

test("report fails naming the pack and removes its fixture when a render fails", async () => {
  const succeeded = await successfulRun();
  assert.deepEqual(succeeded.leftover, []);
  assert.ok(succeeded.skillRootUntouched);

  await withParent(["fixture"], async (parent) => {
    const failed = await run(["--report"], {
      fixtureParent: parent,
      run: failingGit,
    });

    assert.equal(failed.exit, 1);
    assert.match(failed.stderr, /^test-cleanup brief: .*fatal: no repository/u);
    assert.equal(failed.stdout, "");
    assert.deepEqual(fs.readdirSync(parent), []);
  });
});
