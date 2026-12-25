import assert from "node:assert/strict";
import { test } from "node:test";

import {
  numberedRows,
  patchFiles,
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
  "",
].join("\n");

test("each file of a patch keeps its hunks, a type change both sections, and each row its line numbers", () => {
  const files = patchFiles(patch);

  assert.equal(files.length, 2);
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
    ]
  );
});
