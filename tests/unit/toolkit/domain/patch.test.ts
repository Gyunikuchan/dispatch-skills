import assert from "node:assert/strict";
import { test } from "node:test";

import {
  numberedRows,
  numstatRows,
  patchFiles,
  withHunks,
} from "../../../../skills/dispatch/scripts/toolkit/domain/patch.ts";

const patch = [
  "diff --git a/a.txt b/a.txt",
  "--- a/a.txt",
  "+++ b/a.txt",
  "@@ -1,2 +1,2 @@",
  " keep",
  "-old",
  "+new",
  "@@ -10 +10,2 @@ title",
  " ten",
  "+eleven",
  "diff --git a/link b/link",
  "deleted file mode 120000",
  "--- a/link",
  "+++ /dev/null",
  "@@ -1 +0,0 @@",
  "-target",
  "diff --git a/link b/link",
  "new file mode 100644",
  "--- /dev/null",
  "+++ b/link",
  "@@ -0,0 +1 @@",
  "+plain",
  "\\ No newline at end of file",
  "diff --git a/tab.png b/tab.png",
  "Binary files a/tab.png and b/tab.png differ",
  "",
].join("\n");

test("each file of a patch keeps its hunks, a type change both sections, and each row its line numbers", () => {
  const files = patchFiles(patch);

  assert.equal(files.length, 3);
  assert.deepEqual(
    files.map((hunks) => hunks.flatMap(numberedRows)),
    [
      [
        { mark: " ", old: 1, new: 1, text: "keep" },
        { mark: "-", old: 2, text: "old" },
        { mark: "+", new: 2, text: "new" },
        { mark: " ", old: 10, new: 10, text: "ten" },
        { mark: "+", new: 11, text: "eleven" },
      ],
      [
        { mark: "-", old: 1, text: "target" },
        { mark: "+", new: 1, text: "plain" },
        { mark: " ", text: "\\ No newline at end of file" },
      ],
      [],
    ]
  );
});

test("each numstat row takes the hunks of its position in the patch, and a binary file has no counts", () => {
  const rows = numstatRows(
    ["2\t1\ta.txt", "1\t1\tlink", "-\t-\twith\ttab.png", ""].join("\0")
  );

  assert.deepEqual(
    withHunks(rows, patch).map(({ hunks, ...row }) => [row, hunks.length]),
    [
      [{ path: "a.txt", added: 2, removed: 1 }, 2],
      [{ path: "link", added: 1, removed: 1 }, 2],
      [{ path: "with\ttab.png", added: null, removed: null }, 0],
    ]
  );
});

test("a patch of other files than the numstat rows faults instead of showing the hunks of another file", () => {
  assert.throws(
    () => withHunks(numstatRows("2\t1\ta.txt\0"), patch),
    /holds 3 files and the list 1/u
  );
});
