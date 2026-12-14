import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, test } from "node:test";

import { artifactHash } from "../../../skills/dispatch/scripts/toolkit/artifacts.ts";
import { main } from "../../../skills/dispatch/scripts/toolkit/cli.ts";
import type { GitResult } from "../../../skills/dispatch/scripts/toolkit/git.ts";
import {
  defined,
  listOf,
  nullable,
  numeric,
  readJson,
  text,
  withFields,
} from "../../helpers/guards.ts";
import { gitModel } from "./helpers/git-model.ts";
import { sessionFixture } from "./helpers/session.ts";

const scoped = sessionFixture({ memory: true });

after(() => {
  scoped.cleanup();
});

// The repository holds four committed files; each case edits the working tree of the file it needs.
const git = gitModel([".scratch"]);
const calls: string[][] = [];

scoped.deps.run = async (argv, options) => {
  calls.push(argv);

  return await git.run(argv, options);
};

for (const name of ["file", "edited", "gone", "old"]) {
  fs.mkdirSync(path.join(scoped.root, "src"), { recursive: true });
  fs.writeFileSync(path.join(scoped.root, "src", `${name}.ts`), "File\n");
}

const HEAD = git.commit(scoped.root);

/** A map whose every entry cites `file`; `tag` ends each entry, and `commit` fills the metadata. */
const contextMap = (file = "src/file.ts", tag = "", commit = HEAD) =>
  [
    "# Context map: file",
    "",
    `> **Commit:** ${commit}`,
    ">",
    "> **Tool:** text",
    "",
    "## Map",
    `- File — \`${file}:1\`${tag}`,
    "",
    "## Flows",
    `- file: \`${file}:1\`${tag}`,
    "",
    "## Invariants",
    `- File exists — \`${file}:1\` — "File"${tag}`,
    "",
    "## Coverage",
    `- entry-points: \`${file}:1\`${tag}`,
    "",
    "## Precedent",
    `- File: \`${file}\`${tag}`,
    "",
    "## Surprises",
    `- none — \`${file}:1\`${tag}`,
    "",
    "## Not covered",
    "- Dynamic dispatch",
    "",
  ].join("\n");

const CONTEXT_MAP = contextMap();
const MARKED = " (uncommitted)";

const lint = async (name: string, source: string) => {
  const f = { ...scoped, cleanup: () => {} };
  f.lines.length = 0;

  try {
    const exit = await main(
      ["lint", "run", f.artifact(name, source), "--session", f.session],
      f.deps
    );

    const output = f.output();

    const result = readJson(
      defined(output.path),
      withFields({
        hash: text,
        errors: listOf(
          withFields({ code: text, message: text, line: nullable(numeric) })
        ),
      })
    );

    return { exit, output, result };
  } finally {
    f.cleanup();
  }
};

const empty = (commit: string) =>
  `# Context map: none\n\n> **Commit:** ${commit}\n`;

const codes = (result: Awaited<ReturnType<typeof lint>>) =>
  result.result.errors.map((issue) => issue.code);

const EDIT_FIELDS = {
  class: "non-intent",
  affects: ["T1"],
  rationale: "Clarify",
  diffRef: "edit.diff",
};

const sixTimes = (code: string) => Array.from({ length: 6 }, () => code);

describe("lint severity", () => {
  test("lint run passes a committed map and asks Git about the Commit and each path set once", async () => {
    calls.length = 0;
    const result = await lint("committed.context.md", CONTEXT_MAP);

    assert.equal(result.exit, 0, result.output.summary);
    assert.deepEqual(result.result.errors, []);
    // A formatter-only rewrite keeps the map hash, as for the governed artifacts.
    assert.equal(result.result.hash, artifactHash("context", CONTEXT_MAP));

    assert.deepEqual(calls, [
      ["git", "rev-parse", "--verify", "--quiet", `${HEAD}^{commit}`],
      ["git", "ls-tree", "-r", "--name-only", "-z", HEAD],
      ["git", "diff", "--name-only", "--no-renames", "-z", HEAD, "--"],
    ]);
  });

  test("lint run fails closed on a missing, malformed or unresolvable Commit", async () => {
    const cases: [string, string, number | null, number][] = [
      ["missing", contextMap().replace(`> **Commit:** ${HEAD}\n`, ""), null, 0],
      ["malformed", contextMap(undefined, "", "abcdef"), 3, 0],
      // An option-like value never reaches Git argv.
      ["option-like", contextMap(undefined, "", "--exec=x"), 3, 0],
      ["unknown", contextMap(undefined, "", "a".repeat(40)), 3, 1],
      ["unknown short", contextMap(undefined, "", "abcdef0"), 3, 1],
    ];

    for (const [label, source, line, gitCalls] of cases) {
      calls.length = 0;
      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits observe the shared call log
      const result = await lint(`commit-${label}.context.md`, source);

      assert.equal(result.exit, 4, label);
      assert.equal(result.output.reason, "lint-errors", label);
      assert.deepEqual(codes(result), ["context-commit"], label);
      assert.equal(result.result.errors[0]?.line, line, label);
      assert.equal(calls.length, gitCalls, label);
    }
  });

  test("lint run resolves the Commit of a map with no cited path and classifies nothing", async () => {
    calls.length = 0;

    const known = await lint("none-known.context.md", empty(HEAD));
    assert.equal(known.exit, 0, known.output.summary);
    assert.equal(calls.length, 1);

    const unknown = await lint(
      "none-unknown.context.md",
      empty("a".repeat(40))
    );

    assert.equal(unknown.exit, 4);
    assert.deepEqual(codes(unknown), ["context-commit"]);
  });

  test("lint run reports a Git fault on the Commit lookup instead of a lint result", async () => {
    git.fail(
      ([command]) => command === "rev-parse",
      {
        exit: 128,
        stderr: "fatal: not a git repository\n",
      },
      1
    );

    scoped.lines.length = 0;

    const exit = await main(
      [
        "lint",
        "run",
        scoped.artifact("fault.context.md", CONTEXT_MAP),
        "--session",
        scoped.session,
      ],
      scoped.deps
    );

    assert.equal(exit, 2);
    assert.equal(scoped.output().reason, "fault");
  });

  test("lint run needs (uncommitted) on a citation of an untracked, edited or renamed-in path", async () => {
    fs.writeFileSync(path.join(scoped.root, "src", "untracked.ts"), "File\n");
    fs.writeFileSync(
      path.join(scoped.root, "src", "edited.ts"),
      "File\nmore\n"
    );
    // An unstaged rename: the source leaves the tree and the destination is untracked.
    fs.renameSync(
      path.join(scoped.root, "src", "old.ts"),
      path.join(scoped.root, "src", "renamed.ts")
    );

    for (const file of ["untracked", "edited", "renamed"]) {
      const cited = `src/${file}.ts`;
      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits observe the shared fixture
      const bare = await lint(`${file}.context.md`, contextMap(cited));
      assert.equal(bare.exit, 4, file);
      assert.deepEqual(codes(bare), sixTimes("context-uncommitted"), file);
      assert.match(
        defined(bare.result.errors[0]).message,
        new RegExp(cited, "u")
      );

      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits observe the shared fixture
      const marked = await lint(
        `${file}-marked.context.md`,
        contextMap(cited, MARKED)
      );

      assert.equal(marked.exit, 0, marked.output.summary);
      assert.deepEqual(marked.result.errors, []);
    }
  });

  test("lint run keeps context-ref-missing for a deleted path or a rename source, marked or not", async () => {
    fs.rmSync(path.join(scoped.root, "src", "gone.ts"));
    fs.rmSync(path.join(scoped.root, "src", "old.ts"), { force: true });

    for (const file of ["gone", "old"]) {
      for (const tag of ["", MARKED]) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits observe the shared fixture
        const result = await lint(
          `${file}.context.md`,
          contextMap(`src/${file}.ts`, tag)
        );

        assert.equal(result.exit, 4, file);
        assert.deepEqual(codes(result), sixTimes("context-ref-missing"), file);
      }
    }
  });

  test("lint run classifies a backslash citation as its POSIX path", async () => {
    const result = await lint(
      "backslash.context.md",
      contextMap("src\\file.ts")
    );

    assert.equal(result.exit, 0, result.output.summary);
    assert.deepEqual(result.result.errors, []);
  });

  test("lint run refuses --edit before any lint or Git call and keeps the --fix refusal", async () => {
    const file = scoped.artifact("edit.context.md", CONTEXT_MAP);
    const fields = scoped.artifact("edit.json", JSON.stringify(EDIT_FIELDS));
    calls.length = 0;
    scoped.lines.length = 0;

    assert.equal(
      await main(
        ["lint", "run", file, "--session", scoped.session, "--edit", fields],
        scoped.deps
      ),
      1
    );
    assert.equal(scoped.output().reason, "invalid-input");
    assert.match(
      scoped.output().summary,
      /--edit cannot record a context map/u
    );

    scoped.lines.length = 0;

    assert.equal(
      await main(
        ["lint", "run", file, "--session", scoped.session, "--fix"],
        scoped.deps
      ),
      1
    );
    assert.equal(scoped.output().reason, "invalid-input");
    assert.match(
      scoped.output().summary,
      /--fix applies to a \.plan\.md artifact/u
    );
    assert.deepEqual(calls, []);
  });

  test("lint run classifies citations through directory links on a real filesystem", async () => {
    const f = sessionFixture();
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "context-outside-"));
    const link = process.platform === "win32" ? "junction" : "dir";
    const sha = "c".repeat(40);
    let tree: string[] = [];
    let changed: string[] = [];

    // Real Git lists a committed symlink as one entry and never descends into it.
    f.deps.run = async (argv): Promise<GitResult> => {
      await Promise.resolve();
      const [, command] = argv;

      if (command === "rev-parse") {
        return { exit: 0, stdout: `${sha}\n`, stderr: "" };
      }

      const listed = command === "ls-tree" ? tree : changed;

      return {
        exit: 0,
        stdout: listed.map((name) => `${name}\0`).join(""),
        stderr: "",
      };
    };

    const check = async (name: string, cited: string, tag = "") => {
      f.lines.length = 0;

      const exit = await main(
        [
          "lint",
          "run",
          f.artifact(name, contextMap(cited, tag, sha)),
          "--session",
          f.session,
        ],
        f.deps
      );

      const { path: out } = f.output();

      const { errors } = readJson(
        defined(out),
        withFields({ errors: listOf(withFields({ code: text })) })
      );

      return { exit, codes: errors.map((issue) => issue.code) };
    };

    try {
      for (const [dir, name] of [
        ["skills/dispatch", "SKILL.md"],
        ["fresh", "file.ts"],
      ] as const) {
        fs.mkdirSync(path.join(f.root, dir), { recursive: true });
        fs.writeFileSync(path.join(f.root, dir, name), "File\n");
      }

      fs.mkdirSync(path.join(f.root, ".agents", "skills"), { recursive: true });
      fs.symlinkSync(
        path.join(f.root, "skills", "dispatch"),
        path.join(f.root, ".agents", "skills", "dispatch"),
        link
      );
      fs.symlinkSync(
        path.join(f.root, "fresh"),
        path.join(f.root, "linked-fresh"),
        link
      );
      fs.writeFileSync(path.join(outside, "secret.ts"), "File\n");
      fs.symlinkSync(outside, path.join(f.root, "linked"), link);

      // A clean path under a committed directory link classifies committed through the link and its target.
      tree = [".agents/skills/dispatch", "skills/dispatch/SKILL.md"];
      const cited = ".agents/skills/dispatch/SKILL.md";
      assert.deepEqual(await check("link-clean.context.md", cited), {
        exit: 0,
        codes: [],
      });

      // The target of a committed link can be edited while the link is clean.
      changed = ["skills/dispatch/SKILL.md"];
      const edited = await check("link-edited.context.md", cited);
      assert.deepEqual(edited, {
        exit: 4,
        codes: sixTimes("context-uncommitted"),
      });
      assert.deepEqual(
        await check("link-edited-marked.context.md", cited, MARKED),
        { exit: 0, codes: [] }
      );

      // An uncommitted target behind a committed link needs the marker.
      changed = [];
      tree = ["linked-fresh"];

      const fresh = await check(
        "link-fresh.context.md",
        "linked-fresh/file.ts"
      );

      assert.deepEqual(fresh, {
        exit: 4,
        codes: sixTimes("context-uncommitted"),
      });
      assert.deepEqual(
        await check(
          "link-fresh-marked.context.md",
          "linked-fresh/file.ts",
          MARKED
        ),
        { exit: 0, codes: [] }
      );

      // A target outside the repository reads as missing, and the marker cannot accept it.
      tree = ["linked"];

      for (const tag of ["", MARKED]) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits observe the shared fixture
        const escaped = await check(
          "link-outside.context.md",
          "linked/secret.ts",
          tag
        );

        assert.deepEqual(escaped, {
          exit: 4,
          codes: sixTimes("context-ref-missing"),
        });
      }
    } finally {
      f.cleanup();
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });

  test("invalid artifact fields persist actionable input failures", async () => {
    const f = { ...scoped, cleanup: () => {} };

    try {
      for (const artifact of [
        `${f.root}/missing.plan.md`,
        f.root,
        f.artifact("unknown.txt", "text"),
      ]) {
        f.lines.length = 0;
        assert.equal(
          // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
          await main(["lint", "run", artifact, "--session", f.session], f.deps),
          1
        );
        assert.match(
          fs.readFileSync(defined(f.output().path), "utf-8"),
          /artifact/u
        );
        assert.equal(f.output().reason, "invalid-input");
      }
    } finally {
      f.cleanup();
    }
  });
});
