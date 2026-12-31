import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";

import { linkTargets, requiredLinks } from "../../scripts/doc-links.ts";
import {
  growthErrors,
  measure,
  measureWholeFiles,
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
    const { guides, skill, conditions = {} } = VERB_READS[verb];

    const linked = (phrases?: Record<string, string>) =>
      new Set(
        guides.flatMap((guide) => [
          ...requiredLinks(guide, readFile(guide), phrases),
        ])
      );

    for (const target of skill) {
      assert.ok(skillLinks.has(target), `${verb}: SKILL.md links ${target}`);
    }

    const stated = linked(conditions);
    const unstated = linked();

    for (const target of Object.keys(conditions)) {
      assert.ok(
        unstated.has(target) && !stated.has(target),
        `${verb}: the phrase for ${target} makes a link of the guide conditional`
      );
    }
  }
});

test("measure counts each read once and follows the lifecycle links", () => {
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

  const lifecycle = "## Artifact lifecycle\n[hop](hop.md) [revise](#revision)";

  const total =
    size("SKILL.md") +
    size("references/verbs/plan.md") +
    size("references/a.md") +
    size("references/hop.md") +
    100_000 +
    400 +
    6000 +
    lifecycle.length;

  const reads = {
    guides: ["references/verbs/plan.md"],
    skill: ["references/mandated.md#one"],
  };

  assert.equal(measure(read, "plan", reads), total);

  // A Windows checkout gives the same figures.
  assert.equal(
    measure((file) => read(file).replaceAll("\n", "\r\n"), "plan", reads),
    measure(read, "plan", reads)
  );

  files.set("references/quality-bar.md", section("code", 900));
  assert.throws(
    () => measure(read, "plan", reads),
    /no file or section references\/quality-bar\.md#plan/u
  );
});

test("measure unions the reads of two guides and counts a shared link once", () => {
  const files = new Map([
    ["SKILL.md", "S"],
    ["references/verbs/a.md", "[shared](../shared.md) [next](b.md)"],
    ["references/verbs/b.md", "[shared](../shared.md) [own](../own.md)"],
    ["references/shared.md", "x".repeat(100)],
    ["references/own.md", "y".repeat(1000)],
  ]);

  const read = (file: string) =>
    files.get(file) ?? assert.fail(`unexpected read ${file}`);

  const guides = ["references/verbs/a.md", "references/verbs/b.md"];

  assert.equal(
    measure(read, "implement", { guides, skill: [] }),
    [...files.values()].join("").length
  );
});

test("the whole-file figure counts each touched file once, whole, with the whole-file guides", () => {
  const files = new Map([
    ["SKILL.md", "S"],
    ["references/verbs/design.md", "[one](../a.md#one) [two](../a.md#two)\n"],
    ["references/verbs/design-implement.md", "[own](../own.md)\n"],
    ["references/a.md", `${section("one", 20)}\n${section("two", 30)}`],
    ["references/own.md", "y".repeat(1000)],
  ]);

  const read = (file: string) =>
    files.get(file) ?? assert.fail(`unexpected read ${file}`);

  const reads = {
    guides: ["references/verbs/design.md"],
    skill: [],
    wholeFileGuides: ["references/verbs/design-implement.md"],
  };

  const whole = {
    bytes: [...files.values()].join("").length,
    files: files.size,
  };

  assert.deepEqual(measureWholeFiles(read, "design", reads), whole);
  assert.deepEqual(
    measureWholeFiles(
      (file) => read(file).replaceAll("\n", "\r\n"),
      "design",
      reads
    ),
    whole
  );
});

test("only a reading above its limit is growth", () => {
  assert.deepEqual(growthErrors("plan", 200, 200), []);
  assert.deepEqual(growthErrors("plan", 201, 200), [
    "plan reads 201 bytes, above its limit 200",
  ]);
});
