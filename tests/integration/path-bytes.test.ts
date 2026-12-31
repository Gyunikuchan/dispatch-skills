import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { BRIEF_GOLDEN_DIR } from "../../scripts/brief-golden.ts";
import { PACK_CEILINGS } from "../../scripts/pack-report.ts";
import { cli } from "../../scripts/path-bytes.ts";
import type { CliOptions } from "../../scripts/path-bytes.ts";
import { READING_LIMITS, VERBS } from "../../scripts/reading-size.ts";
import { defined } from "../helpers/guards.ts";
import { OVERLAY_ROOT } from "./scan.ts";

const skillDir = path.join(OVERLAY_ROOT, "skills/dispatch");

const readFile = (file: string) =>
  fs.readFileSync(path.join(skillDir, file), "utf-8");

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

test("the gate passes this checkout with one line and prints every figure on growth", async () => {
  const { exit, stdout, stderr } = await run([]);

  assert.deepEqual({ exit, stderr }, { exit: 0, stderr: "" });
  assert.equal(stdout.trimEnd().split("\n").length, 1);

  const grown = await run([], {
    limits: { ...READING_LIMITS, design: 1 },
  });

  assert.equal(grown.exit, 1);
  assert.match(grown.stdout, /^verify: \d+ bytes/mu);
  assert.match(grown.stderr, /^design reads \d+ bytes, above its limit 1\n$/u);
});

const show = (edit: (file: string) => string) => (args: string[]) => {
  if (args[0] === "rev-parse") {
    return "resolved-object\n";
  }

  const [object, file] = defined(args[1]).split(":skills/dispatch/");
  assert.equal(object, "resolved-object");

  return edit(defined(file));
};

const figures = (stdout: string) =>
  VERBS.map((verb) =>
    Number(new RegExp(`^${verb}: (\\d+) bytes`, "mu").exec(stdout)?.[1])
  );

test("a commit is measured through git show, and a verb with an absent read is named", async () => {
  const added = "x".repeat(100);
  const whole = await run(["--at", "fake"], { git: show(readFile) });

  const grown = await run(["--at", "fake"], {
    git: show((file) =>
      file === "SKILL.md" ? readFile(file) + added : readFile(file)
    ),
  });

  assert.equal(whole.exit, 0);
  assert.equal(whole.stdout.trimEnd().split("\n").length, VERBS.length);
  assert.ok(figures(whole.stdout).every((bytes) => bytes > 0));
  assert.deepEqual(
    figures(grown.stdout),
    figures(whole.stdout).map((bytes) => bytes + added.length)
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
  assert.doesNotMatch(partial.stdout, /^(?:verify|plan): \d/mu);
  assert.match(partial.stdout, /^review: \d/mu);

  assert.deepEqual(
    await run(["--at", "missing"], {
      git: () => {
        throw new Error("unknown commit");
      },
    }),
    { exit: 2, stdout: "", stderr: "unknown commit\n" }
  );
});

test("any form but none, --at with a commit and --report alone prints the usage", async () => {
  for (const args of [
    ["--bad"],
    ["--at"],
    ["--report", "--at", "x"],
    ["--report", "x"],
  ]) {
    const { exit, stdout, stderr } = await run(args);

    assert.deepEqual({ exit, stdout }, { exit: 2, stdout: "" }, args.join(" "));
    assert.match(stderr, /^Usage: path-bytes /u);
  }
});

// SECTION: Report

const failingGit: NonNullable<CliOptions["run"]> = async () => {
  await Promise.resolve();

  return { exit: 128, stdout: "", stderr: "fatal: no repository" };
};

const withParent = async (body: (parent: string) => Promise<void>) => {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), "path-bytes-"));

  try {
    await body(parent);
  } finally {
    fs.rmSync(parent, { recursive: true, force: true });
  }
};

test("the report prints each verb figure and every actor pack within its ceiling, and removes its fixture", async () => {
  await withParent(async (parent) => {
    const { exit, stdout, stderr } = await run(["--report"], {
      fixtureParent: parent,
    });

    assert.deepEqual({ exit, stderr }, { exit: 0, stderr: "" });
    assert.ok(figures(stdout).every((bytes) => bytes > 0));

    for (const verb of VERBS) {
      assert.match(
        stdout,
        new RegExp(
          String.raw`^${verb} \(whole files\): [1-9]\d* bytes \([1-9]\d* files\)$`,
          "mu"
        )
      );
    }

    assert.deepEqual(
      [...stdout.matchAll(/^(?<label>.+): \d+ rendered/gmu)].map(
        ({ groups }) => groups?.["label"]
      ),
      PACK_CEILINGS.map(({ label }) => label)
    );
    assert.deepEqual(fs.readdirSync(parent), []);
  });
});

test("every brief type with a golden has a pack row", () => {
  const renders = new Set(PACK_CEILINGS.map(({ render }) => `${render}.md`));

  assert.deepEqual(
    fs.readdirSync(BRIEF_GOLDEN_DIR).filter((name) => !renders.has(name)),
    []
  );
});

test("the report prints its rows, then fails on a pack above its ceiling", async () => {
  await withParent(async (parent) => {
    const { exit, stdout, stderr } = await run(["--report"], {
      fixtureParent: parent,
      packs: [{ label: "delegate prompt", render: "delegate", limit: 1 }],
    });

    assert.equal(exit, 1);
    assert.match(stdout, /^delegate prompt: /mu);
    assert.match(
      stderr,
      /^delegate prompt grew to \d+ portable bytes above ceiling 1\n$/u
    );
  });
});

test("the report fails naming the pack and removes its fixture when a render fails", async () => {
  await withParent(async (parent) => {
    const failed = await run(["--report"], {
      fixtureParent: parent,
      run: failingGit,
    });

    assert.equal(failed.exit, 1);
    assert.match(
      failed.stderr,
      /^fix-review-lite brief: .*fatal: no repository/u
    );
    assert.equal(failed.stdout, "");
    assert.deepEqual(fs.readdirSync(parent), []);
  });
});
