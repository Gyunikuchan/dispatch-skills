import assert from "node:assert/strict";
import { test } from "node:test";

import {
  CODE_SPAN,
  structuralLines,
} from "../../skills/dispatch/scripts/toolkit/domain/markdown-structure.ts";
import { scanTree } from "./scan.ts";
import type { FileTable } from "./scan.ts";

const SHARED_WORDS = 8;

// Templates render into one actor's brief and stay self-contained; readmes and host files are parallel by design.
const EXEMPT = /\/(?:templates|readme|hosts)\/|README\.md$/u;

/** Code spans do not count, because two docs may show the same command. */
const wordsOf = (text: string) =>
  text
    .replaceAll(CODE_SPAN, " ")
    .replaceAll(/\[(?<label>[^\]]*)\]\([^)]*\)/gu, "$<label>")
    .split(/\s+/u)
    .map((word) =>
      word.replaceAll(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "").toLowerCase()
    )
    .filter(Boolean);

const wordRuns = (markdown: string) =>
  structuralLines(markdown)
    .filter(({ original, fenced }) => !fenced && !/^#{1,6}\s/u.test(original))
    .flatMap(({ original }) =>
      original.split(/(?<=[.!?])\s+(?=[\p{Lu}\p{N}"'(])|(?<!\\)\|/u)
    )
    .flatMap((sentence) => {
      const words = wordsOf(sentence);

      return words
        .slice(SHARED_WORDS - 1)
        .map((_, at) => words.slice(at, at + SHARED_WORDS).join(" "));
    });

const repeatedRules = (docs: FileTable) => {
  const owners = new Map<string, Set<string>>();

  for (const { path, text } of docs) {
    if (path.endsWith(".md") && !EXEMPT.test(path)) {
      for (const run of wordRuns(text)) {
        owners.set(run, (owners.get(run) ?? new Set()).add(path));
      }
    }
  }

  return [...owners].flatMap(([run, files]) =>
    files.size > 1 ? [`${run}: ${[...files].join(", ")}`] : []
  );
};

test("no two orchestrator references state the same rule", () => {
  assert.deepEqual(repeatedRules(scanTree("skills/dispatch")), []);
});

test("a rule in two references is reported with both files, and a copy in a template is not", () => {
  const rule =
    "- Keep every launched [worker](w.md) until `x` the commit is recorded.";

  assert.deepEqual(
    repeatedRules([
      { path: "skills/x/a.md", text: rule },
      { path: "skills/x/b.md", text: `Read this first. ${rule.slice(2)}` },
      { path: "skills/x/templates/c.md", text: rule },
    ]),
    [
      "keep every launched worker until the commit is: skills/x/a.md, skills/x/b.md",
      "every launched worker until the commit is recorded: skills/x/a.md, skills/x/b.md",
    ]
  );
});
