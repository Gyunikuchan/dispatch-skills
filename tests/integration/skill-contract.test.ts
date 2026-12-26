import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";

import {
  fileOf,
  linkErrors,
  linkTargets,
  pointerErrors,
} from "../../scripts/doc-links.ts";
import type { PlatformId } from "../../skills/dispatch/scripts/lib/platform-registry.ts";
import { SPECS } from "../../skills/dispatch/scripts/platforms/index.ts";
import {
  BETWEEN_STEPS_MS,
  IDLE_TIMEOUT_MS,
  IN_STEP_MS,
} from "../../skills/dispatch/scripts/platforms/runner.ts";
import {
  ACTION_CONTRACTS,
  SESSION_CONTRACTS,
} from "../../skills/dispatch/scripts/toolkit/contracts.ts";
import { sectionBodies } from "../../skills/dispatch/scripts/toolkit/domain/markdown-structure.ts";
import { PLAN_SEVERITIES } from "../../skills/dispatch/scripts/toolkit/domain/plan-schema.ts";
import { qualitySections } from "../../skills/dispatch/scripts/toolkit/domain/prompt.ts";
import { GRADES } from "../../skills/dispatch/scripts/toolkit/domain/types.ts";
import { KINDS } from "../../skills/dispatch/scripts/toolkit/records.ts";
import { RESUME_GUIDES } from "../../skills/dispatch/scripts/toolkit/status.ts";
import { defined } from "../helpers/guards.ts";
import {
  markdownFiles as markdown,
  OVERLAY_ROOT,
  readOverlay as read,
} from "./scan.ts";

const root = "skills/dispatch/";

/** The ordering of a comparator-less `sort()`: UTF-16 code units of each value's string form. */
const byDefaultOrder = (a: unknown, b: unknown) => {
  const left = String(a);
  const right = String(b);

  if (left === right) {
    return 0;
  }

  return left < right ? -1 : 1;
};

const referenceDoc = (name: string) => read(`${root}references/${name}.md`);

const body = (text: string, title: string) =>
  defined(sectionBodies(text).get(title));

test("markdown links resolve to files and headings and carry no machine-local paths", () => {
  for (const file of [
    "README.md",
    "AGENTS.md",
    ...markdown("skills"),
    ...markdown("docs"),
  ]) {
    const text = read(file);

    if (file.startsWith("skills/")) {
      assert.doesNotMatch(text, /file:\/\/|[A-Z]:\\Users\\/u, file);
    }

    assert.deepEqual(linkErrors(file, read), []);
  }
});

test("links from SKILL.md reach every reference and verb guide", () => {
  const reached = new Set([`${root}SKILL.md`]);

  // A set yields the entries that the loop adds.
  for (const file of reached) {
    for (const target of linkTargets(file, read(file))) {
      const linked = fileOf(target);

      if (
        linked.endsWith(".md") &&
        fs.existsSync(path.join(OVERLAY_ROOT, linked))
      ) {
        reached.add(linked);
      }
    }
  }

  assert.deepEqual(
    markdown(`${root}references`).filter(
      (file) =>
        // Scripts render the templates and host files; the readme manuals and the glossary serve people and maintainers.
        !/\/(?:templates|hosts|readme)\/|\/glossary\.md$/u.test(file) &&
        !reached.has(file)
    ),
    []
  );
});

test("alias skills keep their name, stay explicit-invocation only and link into .agents", () => {
  const aliases = fs
    .readdirSync(path.join(OVERLAY_ROOT, "skills"))
    .filter((name) => name.startsWith("dispatch-"));

  assert.ok(aliases.length > 0, "alias skills found");

  for (const name of aliases) {
    const text = read(`skills/${name}/SKILL.md`);
    assert.match(text, new RegExp(`^name: ${name}$`, "mu"));
    assert.match(text, /^disable-model-invocation: true$/mu, name);
    assert.ok(
      fs.existsSync(
        path.join(OVERLAY_ROOT, ".agents/skills", name, "SKILL.md")
      ),
      `${name}: host link`
    );
  }

  // NOTE: keep dispatch model-invocable; Copilot had trouble resolving aliases without it.
  assert.doesNotMatch(read(`${root}SKILL.md`), /disable-model-invocation/u);
});

test("plan field notes name only codes that the plan lint emits and call exactly the blocking ones defects", () => {
  const severities = new Map<string, string>(Object.entries(PLAN_SEVERITIES));

  const named = [
    ...body(referenceDoc("templates/plan"), "Field notes").matchAll(
      /`(?<code>[a-z]+(?:-[a-z]+)*)`(?<defect> defect\b)?/gu
    ),
  ].map(({ groups }) => ({
    code: defined(groups?.["code"]),
    severity: groups?.["defect"] === undefined ? "warning" : "defect",
  }));

  assert.ok(
    named.some(({ code }) => severities.has(code)),
    "codes found"
  );

  // A single word that is no code is a field value; a hyphenated name is a code or a ledger kind.
  assert.deepEqual(
    named.filter(({ code, severity }) =>
      severities.has(code)
        ? severities.get(code) !== severity
        : code.includes("-") && !KINDS.some((kind) => kind === code)
    ),
    []
  );
});

const PLATFORM_NAMES = {
  claude: "Claude",
  codex: "Codex",
  agy: "Antigravity",
  copilot: "Copilot",
  opencode: "OpenCode",
} satisfies Record<PlatformId, string>;

test("platforms.md states the runner idle limits and the platforms they skip in one paragraph", () => {
  const terms = [
    ...[BETWEEN_STEPS_MS, IN_STEP_MS, IDLE_TIMEOUT_MS].map(
      (ms) => `${String(ms / 1000)} s`
    ),
    ...Object.values(SPECS)
      .filter((spec) => spec.silentUntilExit === true)
      .map((spec) => PLATFORM_NAMES[spec.id]),
  ];

  assert.ok(
    referenceDoc("platforms")
      .split("\n\n")
      .some((paragraph) => terms.every((term) => paragraph.includes(term))),
    terms.join(", ")
  );
});

test("each verb guide links the quality-bar sections of the work it covers", () => {
  for (const [guide, kinds] of Object.entries({
    plan: ["plan"],
    design: ["design"],
    "implement-finish": ["code"],
    review: ["plan", "design", "code"],
  } satisfies Record<string, (keyof typeof qualitySections)[]>)) {
    const file = `${root}references/verbs/${guide}.md`;
    const linked = linkTargets(file, read(file));

    for (const kind of kinds) {
      for (const section of qualitySections[kind]) {
        assert.ok(
          linked.includes(`${root}references/quality-bar.md#${section}`),
          `${guide}: ${kind} work needs #${section}`
        );
      }
    }
  }
});

test("the verifier brief and the verify manual name every claim grade", () => {
  for (const doc of ["templates/verifier-brief", "readme/verify"]) {
    const text = referenceDoc(doc);

    for (const grade of GRADES) {
      assert.ok(text.includes(`\`${grade}\``), `${doc}: ${grade}`);
    }
  }
});

test("every resume guide names a shipped file", () => {
  for (const guide of Object.values(RESUME_GUIDES)) {
    assert.ok(fs.existsSync(path.join(OVERLAY_ROOT, root, guide)), guide);
  }
});

test("guides name toolkit sections through resolving help pointers, never through toolkit anchors", () => {
  const guides = [
    `${root}SKILL.md`,
    ...markdown(`${root}references`).filter(
      (file) => !file.includes("/readme/")
    ),
  ];

  assert.ok(guides.length > 20, "guides found");

  for (const file of guides) {
    assert.deepEqual(
      pointerErrors(file.slice(root.length), (name) => read(root + name)),
      []
    );

    if (file.endsWith("references/toolkit.md")) {
      continue;
    }

    const anchors = linkTargets(file, read(file)).filter((target) =>
      target.includes("toolkit.md#")
    );

    assert.deepEqual(anchors, [], `${file}: toolkit anchor links`);
  }
});

/** The backticked spans of the sentence that opens with `Actions: ` in the `## Tool loop` section and ends at the next full stop followed by a space. */
const actionSpans = (skill: string) => {
  const loop = body(skill, "Tool loop");
  const start = loop.indexOf("Actions: ");
  const sentence = loop.slice(start, loop.indexOf(". ", start));

  return [...sentence.matchAll(/`(?<span>[^`]+)`/gu)].map((match) =>
    defined(match.groups?.["span"])
  );
};

test("SKILL.md action list names every contract action and session action", () => {
  const skill = read(`${root}SKILL.md`);

  // `tool a|b` stands for `tool a` and `tool b`.
  const named = actionSpans(skill).flatMap((span) => {
    const space = span.indexOf(" ");

    return span
      .slice(space + 1)
      .split("|")
      .map((verb) => `${span.slice(0, space)} ${verb}`);
  });

  // The sorted lists match exactly: a stale, missing or duplicated entry fails.
  assert.deepEqual(
    named.toSorted(byDefaultOrder),
    [
      ...Object.keys(ACTION_CONTRACTS),
      ...Object.keys(SESSION_CONTRACTS).map((action) => `session ${action}`),
    ].toSorted(byDefaultOrder)
  );
});
