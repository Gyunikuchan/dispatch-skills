import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";

import { artifactHash } from "../../../skills/dispatch/scripts/toolkit/artifacts.ts";
import type { GitResult } from "../../../skills/dispatch/scripts/toolkit/git.ts";
import {
  defined,
  listOf,
  nullable,
  numeric,
  text,
  withFields,
  narrow,
} from "../../helpers/guards.ts";
import { callTool, expectCall } from "../../helpers/session-call.ts";
import { sessionFixture } from "../../helpers/session-world.ts";
import { gitModel } from "./helpers/git-model.ts";

const scoped = sessionFixture({ memory: true });

// The repository holds three committed files; each case edits the working tree of the file it needs.
const git = gitModel([".scratch"]);
const calls: string[][] = [];

scoped.deps.run = async (argv, options) => {
  calls.push(argv);

  return await git.run(argv, options);
};

for (const name of ["file", "edited", "old"]) {
  fs.mkdirSync(path.join(scoped.root, "src"), { recursive: true });
  fs.writeFileSync(path.join(scoped.root, "src", `${name}.ts`), "File\n");
}

const HEAD = git.commit(scoped.root);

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
  const { exit, output, value } = await callTool(scoped, [
    "lint",
    "run",
    scoped.artifact(name, source),
  ]);

  const result = narrow(
    value,
    withFields({
      kind: text,
      hash: text,
      errors: listOf(
        withFields({ code: text, message: text, line: nullable(numeric) })
      ),
      warnings: listOf(withFields({ code: text, message: text })),
    })
  );

  return { exit, output, result };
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

const warned = (result: Awaited<ReturnType<typeof lint>>) =>
  result.result.warnings.filter(
    (issue) => issue.code === "context-uncommitted"
  );

const sixTimes = (code: string) => Array.from({ length: 6 }, () => code);

describe("lint run on a context map", () => {
  test("lint run passes a map that cites committed paths", async () => {
    const result = await lint("committed.context.md", CONTEXT_MAP);

    assert.equal(result.exit, 0, result.output.summary);
    assert.equal(result.result.kind, "context");
    assert.deepEqual(result.result.errors, []);
    // A formatter-only rewrite keeps the map hash, as for the governed artifacts.
    assert.equal(result.result.hash, artifactHash("context", CONTEXT_MAP));
  });

  test("lint run accepts a file of another repository named in plain text", async () => {
    const result = await lint(
      "other-repo.context.md",
      CONTEXT_MAP.replace(
        "## Flows",
        "- Caller: other-repo src/caller.ts, not in this repository\n\n## Flows"
      )
    );

    assert.equal(result.exit, 0, result.output.summary);
    assert.deepEqual(result.result.errors, []);
  });

  test("lint run fails closed on a missing, malformed or unresolvable Commit", async () => {
    const cases: [string, string, number | null, boolean][] = [
      [
        "missing",
        contextMap().replace(`> **Commit:** ${HEAD}\n`, ""),
        null,
        false,
      ],
      ["malformed", contextMap(undefined, "", "abcdef"), 3, false],
      // An option-like value never reaches Git argv.
      ["option-like", contextMap(undefined, "", "--exec=x"), 3, false],
      ["unknown", contextMap(undefined, "", "a".repeat(40)), 3, true],
      ["unknown short", contextMap(undefined, "", "abcdef0"), 3, true],
    ];

    for (const [label, source, line, asksGit] of cases) {
      calls.length = 0;
      const result = await lint(`commit-${label}.context.md`, source);

      assert.equal(result.exit, 4, label);
      assert.equal(result.output.reason, "lint-errors", label);
      assert.deepEqual(codes(result), ["context-commit"], label);
      assert.equal(result.result.errors[0]?.line, line, label);
      assert.equal(calls.length > 0, asksGit, label);
    }
  });

  test("lint run resolves the Commit of a map with no cited path", async () => {
    const known = await lint("none-known.context.md", empty(HEAD));
    assert.equal(known.exit, 0, known.output.summary);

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

    const { output } = await expectCall(scoped, 2, [
      "lint",
      "run",
      scoped.artifact("fault.context.md", CONTEXT_MAP),
    ]);

    assert.equal(output.reason, "fault");
  });

  test("lint run warns until (uncommitted) marks a citation of an untracked, edited or renamed-in path", async () => {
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
      const bare = await lint(`${file}.context.md`, contextMap(cited));
      assert.equal(bare.exit, 0, bare.output.summary);
      assert.deepEqual(codes(bare), [], file);
      assert.equal(warned(bare).length, 6, file);
      assert.match(defined(warned(bare)[0]).message, new RegExp(cited, "u"));

      const marked = await lint(
        `${file}-marked.context.md`,
        contextMap(cited, MARKED)
      );

      assert.equal(marked.exit, 0, marked.output.summary);
      assert.deepEqual(marked.result.errors, []);
      assert.deepEqual(warned(marked), [], file);
    }
  });

  test("lint run keeps context-ref-missing for a deleted path, marked or not", async () => {
    fs.rmSync(path.join(scoped.root, "src", "old.ts"), { force: true });

    for (const tag of ["", MARKED]) {
      const result = await lint(
        "gone.context.md",
        contextMap("src/old.ts", tag)
      );

      assert.equal(result.exit, 4, tag);
      assert.deepEqual(codes(result), sixTimes("context-ref-missing"), tag);
    }
  });

  test("lint run --fix completes short references in the map file", async () => {
    const short = contextMap("file.ts");
    const file = scoped.artifact("short.context.md", short);

    const run = async () => {
      const { exit, value } = await callTool(scoped, [
        "lint",
        "run",
        file,
        "--fix",
      ]);

      return {
        exit,
        ...narrow(value, withFields({ hash: text, fixed: listOf(text) })),
      };
    };

    const repaired = {
      exit: 0,
      hash: artifactHash("context", CONTEXT_MAP),
      fixed: ["file.ts -> src/file.ts"],
    };

    const first = await run();
    assert.deepEqual(
      { exit: first.exit, hash: first.hash, fixed: first.fixed },
      repaired
    );
    assert.equal(fs.readFileSync(file, "utf-8"), CONTEXT_MAP);
    const second = await run();
    assert.deepEqual(second.fixed, []);

    // Without a resolvable Commit the file stays.
    const unknown = contextMap("file.ts", "", "a".repeat(40));
    fs.writeFileSync(file, unknown);
    const unresolved = await run();
    assert.equal(unresolved.exit, 4);
    assert.equal(fs.readFileSync(file, "utf-8"), unknown);
  });

  test("lint run refuses --edit on a context map", async () => {
    const file = scoped.artifact("edit.context.md", CONTEXT_MAP);
    const fields = scoped.artifact("edit.json", JSON.stringify(EDIT_FIELDS));

    const { output } = await expectCall(scoped, 1, [
      "lint",
      "run",
      file,
      "--edit",
      fields,
    ]);

    assert.equal(output.reason, "invalid-input");
    assert.match(output.summary, /--edit cannot record a context map/u);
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
      const { exit, value } = await callTool(f, [
        "lint",
        "run",
        f.artifact(name, contextMap(cited, tag, sha)),
      ]);

      const { errors, warnings } = narrow(
        value,
        withFields({
          errors: listOf(withFields({ code: text })),
          warnings: listOf(withFields({ code: text })),
        })
      );

      return { exit, codes: [...errors, ...warnings].map(({ code }) => code) };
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
        exit: 0,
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
        exit: 0,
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

      // A folder is committed through the files below it, also through a committed link.
      const folder = async (cited: string) => {
        const map = `# Context map: folder\n\n> **Commit:** ${sha}\n\n## Precedent\n- folder: \`${cited}\`\n`;

        const { exit, value } = await callTool(f, [
          "lint",
          "run",
          f.artifact("folder.context.md", map),
        ]);

        const { errors, warnings } = narrow(
          value,
          withFields({
            errors: listOf(withFields({ code: text })),
            warnings: listOf(withFields({ code: text })),
          })
        );

        const found = [...errors, ...warnings].flatMap(({ code }) =>
          code === "context-missing-section" ? [] : [code]
        );

        return { exit, codes: found };
      };

      tree = [".agents/skills/dispatch", "skills/dispatch/SKILL.md"];
      changed = ["skills/dispatch/SKILL.md"];

      for (const cited of ["skills/", ".agents/skills/dispatch"]) {
        assert.deepEqual(await folder(cited), { exit: 0, codes: [] }, cited);
      }

      assert.deepEqual(await folder("fresh/"), {
        exit: 0,
        codes: ["context-uncommitted"],
      });
      assert.deepEqual(await folder("linked/"), {
        exit: 4,
        codes: ["context-ref-missing"],
      });
      changed = [];

      // A target outside the repository reads as missing, and the marker cannot accept it.
      tree = ["linked"];

      for (const tag of ["", MARKED]) {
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
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });

  test("reports multiple quote/anchor defects in one pass with nearest-line, cited-range, and line-count diagnostics", async () => {
    fs.writeFileSync(
      path.join(scoped.root, "src", "multi.ts"),
      "line one\nline two\nline three\nactual target\n"
    );

    const map = [
      "# Context map: multi",
      "",
      `> **Commit:** ${HEAD}`,
      ">",
      "> **Tool:** text",
      "",
      "## Map",
      "- Out of range — `src/multi.ts:10-12`",
      "",
      "## Flows",
      "- multi: `src/multi.ts:1`",
      "",
      "## Invariants",
      '- Moved quote — `src/multi.ts:1-2` — "actual target"',
      '- Absent quote — `src/multi.ts:1-2` — "nowhere in file"',
      "",
      "## Coverage",
      "- entry-points: `src/multi.ts:1`",
      "",
      "## Precedent",
      "- multi: `src/multi.ts`",
      "",
      "## Surprises",
      "- none — `src/multi.ts:1`",
      "",
      "## Not covered",
      "- none",
      "",
    ].join("\n");

    const result = await lint("multi-defect.context.md", map);
    assert.equal(result.exit, 4);
    assert.deepEqual(codes(result), [
      "context-ref-range",
      "context-quote-mismatch",
      "context-quote-mismatch",
    ]);

    const [range, moved, absent] = result.result.errors;
    assert.match(defined(range).message, /has 4 line\(s\)/u);
    assert.match(defined(moved).message, /found at src\/multi\.ts:4-4/u);
    assert.match(
      defined(absent).message,
      /cited range reads: "line one line two"/u
    );
  });

  test("invalid artifact fields persist actionable input failures", async () => {
    for (const artifact of [
      `${scoped.root}/missing.plan.md`,
      scoped.root,
      scoped.artifact("unknown.txt", "text"),
    ]) {
      const { output } = await expectCall(scoped, 1, ["lint", "run", artifact]);
      assert.match(output.summary, /artifact/u);
      assert.equal(output.reason, "invalid-input");
    }
  });
});
