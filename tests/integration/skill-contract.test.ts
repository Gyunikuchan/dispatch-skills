import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";

import type { PlatformId } from "../../skills/dispatch/scripts/lib/platform-registry.ts";
import { SPECS } from "../../skills/dispatch/scripts/platforms/index.ts";
import {
  BETWEEN_STEPS_MS,
  IDLE_TIMEOUT_MS,
  IN_STEP_MS,
} from "../../skills/dispatch/scripts/platforms/runner.ts";
import { GRADES } from "../../skills/dispatch/scripts/toolkit/claim-table.ts";
import {
  ACTION_CONTRACTS,
  SESSION_CONTRACTS,
} from "../../skills/dispatch/scripts/toolkit/contracts.ts";
import { DOCTOR_REASONS } from "../../skills/dispatch/scripts/toolkit/doctor.ts";
import {
  headingSlug,
  helpSection,
  sectionBodies,
  splitRow,
} from "../../skills/dispatch/scripts/toolkit/domain/markdown-structure.ts";
import { PLAN_SEVERITIES } from "../../skills/dispatch/scripts/toolkit/domain/plan-schema.ts";
import { qualitySections } from "../../skills/dispatch/scripts/toolkit/domain/prompt.ts";
import {
  KINDS,
  recordSchemas,
} from "../../skills/dispatch/scripts/toolkit/records.ts";
import type { RecordSchema } from "../../skills/dispatch/scripts/toolkit/records.ts";
import { RESUME_ROUTES } from "../../skills/dispatch/scripts/toolkit/status.ts";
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

const links = (text: string) =>
  [...text.matchAll(/\[[^\]]+\]\((?<g1>[^)]+)\)/gu)].map((m) => defined(m[1]));

const referenceDoc = (name: string) => read(`${root}references/${name}.md`);

/** The body of one `##` section. */
const body = (text: string, title: string) =>
  defined(sectionBodies(text).get(title));

/** The section of toolkit.md that `help <heading>` serves. */
const help = (heading: string) => {
  const found = helpSection(referenceDoc("toolkit").split("\n"), heading);
  assert.ok(found !== null, `no help section for ${heading}`);

  return found.text;
};

/** The backticked spans of a text, in order. */
const spans = (text: string) =>
  [...text.matchAll(/`(?<span>[^`]+)`/gu)].map((match) => defined(match[1]));

/** The cells of each table row whose first cell opens with a backticked value. */
const codeRows = (text: string) =>
  text
    .split("\n")
    .filter((line) => line.startsWith("| `"))
    .map(splitRow);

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

    for (const target of links(text)) {
      if (/^(?:[a-z][a-z0-9+.-]*:|<)/iu.test(target)) {
        continue;
      }

      const [local, fragment] = target.split("#");

      const resolved = path.resolve(
        OVERLAY_ROOT,
        path.dirname(file),
        local === undefined || local === "" ? path.basename(file) : local
      );

      const label = `${file} -> ${target}`;
      assert.ok(fs.existsSync(resolved), label);

      if (
        fragment !== undefined &&
        fragment !== null &&
        fragment !== "" &&
        resolved.endsWith(".md")
      ) {
        const headings =
          fs.readFileSync(resolved, "utf-8").match(/^#{1,6}\s+.+$/gmu) ?? [];

        const slugs = headings.map((heading) =>
          headingSlug(heading.replace(/^#{1,6}\s+/u, ""))
        );

        assert.ok(slugs.includes(decodeURIComponent(fragment)), label);
      }
    }
  }
});

test("links from SKILL.md reach every reference and verb guide", () => {
  const reached = new Set([`${root}SKILL.md`]);

  // A set yields the entries that the loop adds.
  for (const file of reached) {
    for (const target of links(read(file))) {
      const linked = path.posix.join(
        path.posix.dirname(file),
        defined(target.split("#")[0])
      );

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

test("each ledger kind's help names its fields, authority and key rule", () => {
  // SAFETY: recordSchemas() builds phased writer/integrate entries with phases and flat entries without; the inferred type widens phased to boolean, so assert the declared union for narrowing.
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- inferred type widens phased to boolean; values match the declared union.
  const schemas = recordSchemas() as RecordSchema[];

  for (const schema of schemas) {
    const text = help(schema.kind);

    const fields = schema.phased
      ? [
          "phase",
          ...schema.phases.flatMap((phase) => [
            phase.phase,
            ...phase.required,
            ...phase.optional,
          ]),
        ]
      : [...schema.required, ...schema.optional];

    for (const field of new Set(fields)) {
      assert.ok(text.includes(field), `${schema.kind} ${field}`);
    }

    if (schema.userOnly) {
      assert.match(text, /user only with a nonblank quote/u);
    }

    if (schema.keyed) {
      // NOTE: parity: each keyed kind's help section states the key requirement.
      assert.match(text, /Requires a key/u, `${schema.kind} requires a key`);
    }

    // Each tool-only phase is marked as such beside its name, and no other phase is.
    const toolOnly = schema.phased
      ? schema.phases.filter(({ author }) => author === "tool-only")
      : [];

    for (const { phase } of toolOnly) {
      assert.match(
        text,
        new RegExp(String.raw`\b${phase}\b[^;]*\btool[ -]only`, "u"),
        `${schema.kind} ${phase} tool-only`
      );
    }

    assert.equal(
      text.match(/\btool[ -]only/gu)?.length ?? 0,
      toolOnly.length,
      `${schema.kind} tool-only markers`
    );
  }

  // The intro lists the keyed kinds in the sentence that asks for explicit keys.
  const keyRule = body(referenceDoc("toolkit"), "Ledger records")
    .split(/(?<=\.)\s/u)
    .find((sentence) => sentence.includes("explicit keys"));

  assert.deepEqual(
    KINDS.filter((kind) =>
      new RegExp(String.raw`\b${kind}\b`, "u").test(defined(keyRule))
    ).toSorted(),
    schemas
      .filter(({ keyed }) => keyed)
      .map(({ kind }) => kind)
      .toSorted()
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

test("the doctor reasons each have a troubleshooting row and stand in rank order in the doctor help", () => {
  const troubleshooting = referenceDoc("readme/troubleshooting");
  const table = defined(troubleshooting.split("| `doctor.reason` |")[1]);

  assert.deepEqual(
    codeRows(defined(table.split("\n\n")[0]))
      .map(([cell]) => defined(cell).replaceAll("`", ""))
      .toSorted(),
    DOCTOR_REASONS.toSorted()
  );

  const named = new Set(spans(help("doctor run")));

  assert.deepEqual(
    [...named].filter((span) => DOCTOR_REASONS.some((code) => code === span)),
    DOCTOR_REASONS
  );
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
    implement: ["cleanup", "code"],
    review: ["plan", "design", "code"],
  } satisfies Record<string, (keyof typeof qualitySections)[]>)) {
    const linked = links(referenceDoc(`verbs/${guide}`));

    for (const kind of kinds) {
      for (const section of qualitySections[kind]) {
        assert.ok(
          linked.includes(`../quality-bar.md#${section}`),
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

test("guides name toolkit sections through resolving help pointers, never through toolkit anchors", () => {
  const toolkitLines = read(`${root}references/toolkit.md`).split(/\r?\n/u);

  const guides = [
    `${root}SKILL.md`,
    ...markdown(`${root}references`).filter(
      (file) => !file.includes("/readme/")
    ),
  ];

  assert.ok(guides.length > 20, "guides found");

  for (const file of guides) {
    const text = read(file);

    for (const [, heading = ""] of text.matchAll(/`help (?<g1>[^`<]+)`/gu)) {
      assert.ok(
        helpSection(toolkitLines, heading) !== null,
        `${file}: help ${heading}`
      );
    }

    if (file.endsWith("references/toolkit.md")) {
      continue;
    }

    const anchors = links(text).filter((target) =>
      target.includes("toolkit.md#")
    );

    assert.deepEqual(anchors, [], `${file}: toolkit anchor links`);
  }
});

test("production scripts emit no host or OS rule text", () => {
  const scriptsDir = path.join(OVERLAY_ROOT, root, "scripts");

  for (const entry of fs.readdirSync(scriptsDir, { recursive: true })) {
    const file = String(entry);

    if (!file.endsWith(".ts")) {
      continue;
    }

    const content = fs.readFileSync(path.join(scriptsDir, file), "utf-8");

    assert.doesNotMatch(
      content,
      /OutputEncoding|TypeName: self|capability-(?:ready|missing)/u,
      `${file} emits no host or OS rule text`
    );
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

test("the design route table states each route as the toolkit returns it, and each single-word action is explained", () => {
  const status = help("status show");
  const routes = new Map(Object.entries(RESUME_ROUTES));
  const rows = codeRows(status).slice(1);

  // The reply states every other route itself; the table explains when a design session meets each of its own.
  assert.deepEqual(
    rows.flatMap(([reason = "", next, action = ""]) => {
      const route = routes.get(reason.replaceAll("`", ""));

      return route !== undefined &&
        route.next === next &&
        (!("action" in route) || spans(action)[0] === route.action)
        ? []
        : [reason];
    }),
    []
  );
  assert.equal(new Set(rows.map(([reason]) => reason)).size, rows.length);

  // A single-word action names no tool call, so the reply alone cannot route it.
  const explained = new Set(
    spans(
      `${status}\n${body(referenceDoc("verbs/implement"), "Interruption recovery")}`
    )
  );

  assert.deepEqual(
    [...routes].flatMap(([reason, route]) =>
      "action" in route &&
      !route.action.includes(" ") &&
      !explained.has(route.action)
        ? [`${reason}: ${route.action}`]
        : []
    ),
    []
  );
});
