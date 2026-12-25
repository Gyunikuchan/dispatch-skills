import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import {
  deliveredDiff,
  readingOrder,
} from "../../../skills/dispatch/scripts/toolkit/delivered-diff.ts";
import type { DeliveredFile } from "../../../skills/dispatch/scripts/toolkit/delivered-diff.ts";
import { lateFixScope } from "../../../skills/dispatch/scripts/toolkit/late-fix-paths.ts";
import { memoryFs } from "../../helpers/memory-fs.ts";
import { gitModel } from "./helpers/git-model.ts";

const root = path.join(os.tmpdir(), "delivered-diff");

test.after(memoryFs(root));

const session = path.join(root, ".scratch", "dispatch-skills", "s1");
const model = gitModel();

const write = (files: Record<string, string>) => {
  for (const [name, content] of Object.entries(files)) {
    const file = path.join(root, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
  }
};

const delivered = async () => {
  model.init(root);
  write({ "img.png": "a\0b", "src/old.ts": "gone\n", "z.ts": "one\n" });
  const from = model.commit(root);

  write({
    ".env": "KEY=hidden\n",
    ".scratch/dispatch-skills/s0/notes.md": "private note\n",
    "docs/guide.md": "guide\n",
    "empty.txt": "",
    "img.png": "a\0bcd",
    "gen.lock": "made\n",
    "tests/a.test.ts": "check\n",
    "z.ts": "two\n",
  });
  fs.rmSync(path.join(root, "src/old.ts"));
  const to = model.commit(root);

  return await deliveredDiff(model, {
    root,
    session,
    cwd: root,
    from,
    to,
    generated: ["gen.lock"],
  });
};

const files = await delivered();

const shown = (file: DeliveredFile) => ({
  ...file,
  hunks: file.hunks.map((hunk) => hunk.body),
});

const entry = (
  name: string,
  action: string,
  kind: string,
  [added, removed]: [number | null, number | null],
  hunks: string[] = []
) => ({ path: name, action, kind, added, removed, hunks });

test("each delivered file shows its counts, and only a text file its content", () => {
  assert.deepEqual(files.map(shown), [
    entry(".env", "added", "withheld", [1, 0]),
    entry(".scratch/dispatch-skills/s0/notes.md", "added", "withheld", [1, 0]),
    entry("docs/guide.md", "added", "text", [1, 0], ["@@ -0,0 +1 @@\n+guide"]),
    entry("empty.txt", "added", "empty", [0, 0]),
    entry("gen.lock", "added", "generated", [1, 0]),
    { ...entry("img.png", "changed", "binary", [null, null]), bytes: 5 },
    entry("src/old.ts", "deleted", "text", [0, 1], ["@@ -1 +0,0 @@\n-gone"]),
    entry(
      "tests/a.test.ts",
      "added",
      "text",
      [1, 0],
      ["@@ -0,0 +1 @@\n+check"]
    ),
    entry("z.ts", "changed", "text", [1, 1], ["@@ -1 +1 @@\n-one\n+two"]),
  ]);
});

test("a path list limits the diff to those paths, over any number of them", async () => {
  model.init(root);

  // Enough long names for several Git calls.
  const many = Array.from(
    { length: 120 },
    (_, index) => `many/${String(index).padStart(3, "0")}-${"n".repeat(90)}.ts`
  );

  write({ "limit/turned": "file\n" });
  const from = model.commit(root);

  fs.rmSync(path.join(root, "limit/turned"));
  write({
    "limit/turned/below.ts": "other\n",
    "limit/other.ts": "other\n",
    ...Object.fromEntries(many.map((name) => [name, `${name}\n`])),
  });
  const to = model.commit(root);

  const limited = async (paths: string[]) => {
    const found = await deliveredDiff(model, {
      root,
      session,
      cwd: root,
      from,
      to,
      generated: [],
      paths,
    });

    return found.map((file) => [file.path, file.hunks[0]?.body]);
  };

  assert.deepEqual(
    await limited(["limit/turned", ...many, "limit/unchanged.ts"]),
    [
      ["limit/turned", "@@ -1 +0,0 @@\n-file"],
      ...many.map((name) => [name, `@@ -0,0 +1 @@\n+${name}`]),
    ]
  );
  assert.deepEqual(await limited([]), []);
});

test("files read cited first, then source, docs, tests and generated", () => {
  const groups = readingOrder(
    files,
    ["z.ts", "docs/guide.md"],
    lateFixScope({ criteria: [], tasks: [] })
  );

  assert.deepEqual(
    groups.map(({ group, files: members }) => [
      group,
      members.map((file) => file.path),
    ]),
    [
      ["cited", ["z.ts", "docs/guide.md"]],
      ["source", [".env", "img.png", "src/old.ts"]],
      ["docs", [".scratch/dispatch-skills/s0/notes.md", "empty.txt"]],
      ["tests", ["tests/a.test.ts"]],
      ["generated", ["gen.lock"]],
    ]
  );
});
