import assert from "node:assert/strict";
import { test } from "node:test";

import { markedRows } from "../../../../skills/dispatch/scripts/toolkit/domain/word-diff.ts";

/** Each row with its marked parts in brackets. */
const marked = (rows: string[]) =>
  markedRows(rows).map((parts) =>
    parts.map(({ text, changed }) => (changed ? `[${text}]` : text)).join("")
  );

test("a replaced word is marked whole on both sides", () => {
  assert.deepEqual(marked(["-the run refuses it", "+the run refused it"]), [
    "-the run [refuses] it",
    "+the run [refused] it",
  ]);
});

test("inserted or removed words are marked on their side only", () => {
  assert.deepEqual(marked(["-keep this", "+keep all of this"]), [
    "-keep this",
    "+keep [all of] this",
  ]);
  assert.deepEqual(marked(["-keep all of this", "+keep this"]), [
    "-keep [all of] this",
    "+keep this",
  ]);
});

test("a paragraph wrapped at other places keeps its shared words unmarked", () => {
  assert.deepEqual(
    marked(["-one two three", "-four five", "+one two", "+  three four six"]),
    ["-one two three", "-four [five]", "+one two", "+  three four [six]"]
  );
});

test("rows without a replacement hold no mark", () => {
  const rows = ["@@ -1 +1 @@", " same", "+new", " same", "-old", " same"];

  assert.deepEqual(marked(rows), rows);
});

test("marks start at three tenths of the shorter side", () => {
  assert.deepEqual(marked(["-abc defghij", "+abc klmnopq"]), [
    "-abc [defghij]",
    "+abc [klmnopq]",
  ]);

  const below = ["-ab cdefghij", "+ab klmnopqr"];

  assert.deepEqual(marked(below), below);

  // White space is not visible, so a shared indent does not raise the share.
  const indented = ["-        ab cdefghij", "+        ab klmnopqr"];

  assert.deepEqual(marked(indented), indented);
});

test("parts join to their row, also around a missing newline, a CR and wide characters", () => {
  const rows = [
    "-say 𝒳𝒴 now\r",
    "\\ No newline at end of file",
    "+say 𝒵 now\r",
    "\\ No newline at end of file",
  ];

  assert.deepEqual(
    markedRows(rows).map((parts) => parts.map(({ text }) => text).join("")),
    rows
  );
  assert.deepEqual(marked(rows), [
    "-say [𝒳𝒴] now\r",
    rows[1],
    "+say [𝒵] now\r",
    rows[3],
  ]);
});

test("a group above the size limit comes back without marks", () => {
  // Long equal ends keep the shared part large, so only the size can remove the marks.
  const same = "s".repeat(2000);

  const group = (removed: number) => [
    `-${same} ${"a ".repeat(removed)}${same}`,
    `+${same} ${"b ".repeat(1000)}${same}`,
  ];

  assert.ok(marked(group(1000)).every((row) => row.includes("[")));
  assert.deepEqual(marked(group(1001)), group(1001));
});
