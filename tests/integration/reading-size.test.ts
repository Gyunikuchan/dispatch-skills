import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";

import { linkTargets, requiredLinks } from "../../scripts/doc-links.ts";
import {
  figureLines,
  growthErrors,
  measure,
  VERB_READS,
  VERBS,
} from "../../scripts/reading-size.ts";
import { OVERLAY_ROOT } from "./scan.ts";

const readFile = (file: string) =>
  fs.readFileSync(path.join(OVERLAY_ROOT, "skills/dispatch", file), "utf-8");

const section = (title: string, size: number) =>
  `## ${title}\n${"x".repeat(size - title.length - 4)}`;

test("the declared SKILL.md reads and link conditions each match the text that they describe", () => {
  const skillLinks = new Set(linkTargets("SKILL.md", readFile("SKILL.md")));

  for (const verb of VERBS) {
    const { skill, conditions = {} } = VERB_READS[verb];
    const guide = `references/verbs/${verb}.md`;
    const text = readFile(guide);

    for (const target of skill) {
      assert.ok(skillLinks.has(target), `${verb}: SKILL.md links ${target}`);
    }

    const stated = requiredLinks(guide, text, conditions);
    const unstated = requiredLinks(guide, text);

    for (const target of Object.keys(conditions)) {
      assert.ok(
        unstated.has(target) && !stated.has(target),
        `${verb}: the phrase for ${target} makes a link of the guide conditional`
      );
    }
  }
});

test("measure counts each read once, follows the lifecycle links and leaves frozen documents out of the editable bytes", () => {
  const files = new Map([
    ["SKILL.md", "S".repeat(1)],
    [
      "references/verbs/plan.md",
      "[a](../a.md) [again](../a.md) [part](../a.md#part) [skill](../../SKILL.md#routing) [bar](../quality-bar.md#plan) [cycle](../spec-stage.md#artifact-lifecycle)\nIf absent, [skipped](../skipped.md).",
    ],
    ["references/a.md", `${section("part", 20)}\n${section("rest", 30)}`],
    [
      "references/quality-bar.md",
      `${section("plan", 400)}\n${section("code", 900)}`,
    ],
    [
      "references/spec-stage.md",
      `## Artifact lifecycle\n[hop](hop.md) [revise](#revision)\n${section("Revision", 6000)}\n${section("Level", 50_000)}`,
    ],
    ["references/hop.md", "[no second hop](skipped.md)"],
    [
      "references/mandated.md",
      `${section("one", 100_000)}\n${section("two", 900_000)}`,
    ],
  ]);

  const read = (file: string) =>
    files.get(file) ?? assert.fail(`unexpected read ${file}`);

  const size = (file: string) => read(file).length;

  const editable =
    size("SKILL.md") +
    size("references/verbs/plan.md") +
    size("references/a.md") +
    size("references/hop.md") +
    100_000;

  const lifecycle = "## Artifact lifecycle\n[hop](hop.md) [revise](#revision)";

  const reads = { skill: ["references/mandated.md#one"] };

  assert.deepEqual(measure(read, "plan", reads), {
    total: editable + 400 + 6000 + lifecycle.length,
    editable,
  });

  // A Windows checkout gives the same figures.
  assert.deepEqual(
    measure((file) => read(file).replaceAll("\n", "\r\n"), "plan", reads),
    measure(read, "plan", reads)
  );

  files.set("references/quality-bar.md", section("code", 900));
  assert.throws(
    () => measure(read, "plan", reads),
    /no file or section references\/quality-bar\.md#plan/u
  );
});

test("only a figure above the baseline is growth, and each line prints its reduction", () => {
  const baseline = { total: 200, editable: 100 };

  assert.deepEqual(
    growthErrors("plan", { total: 200, editable: 99 }, baseline),
    []
  );
  assert.deepEqual(
    growthErrors("plan", { total: 201, editable: 101 }, baseline),
    [
      "plan total grew to 201 bytes above baseline 200",
      "plan editable grew to 101 bytes above baseline 100",
    ]
  );
  assert.deepEqual(
    figureLines("plan", { total: 151, editable: 110 }, baseline),
    [
      "plan total: 151 bytes (baseline 200, 24.5%)",
      "plan editable: 110 bytes (baseline 100, -10.0%)",
    ]
  );
});
