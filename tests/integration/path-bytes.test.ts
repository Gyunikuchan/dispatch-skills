import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import {
  BASELINE,
  CALL_SEQUENCES,
  MANIFEST,
  PACK_CEILINGS,
  PACK_FIXTURE,
  SKILL_LINKS,
  USAGE,
  checkGrowth,
  checkPackCeilings,
  cli,
  fixtureIdentity,
  formatReport,
  main,
  measure,
  normalizeSkillLink,
  portableText,
  renderPackRows,
  report,
  helpHeading,
  sectionOf,
  slug,
  stepReadTarget,
  validatePathLinks,
} from "../../scripts/path-bytes.ts";
import type {
  Figures,
  PackRow,
  PathManifest,
  PathName,
  ReportOptions,
} from "../../scripts/path-bytes.ts";
import { KINDS } from "../../skills/dispatch/scripts/toolkit/records.ts";
import { defined } from "../helpers/guards.ts";

const root = fileURLToPath(new URL("../../", import.meta.url));
const skillDir = path.join(root, "skills/dispatch");

const readFile = (rel: string) =>
  fs.readFileSync(path.join(skillDir, rel), "utf-8");

const toolkit = readFile("references/toolkit.md");

// SECTION: Guide link placement (the production measure takes classes from the manifest)

interface Occurrence {
  target: string;
  stepText: string | null;
  sentence: string;
  clause: string;
  line: string;
}

const guideOccurrences = (
  name: string,
  text = readFile(`references/verbs/${name}.md`)
) => {
  const stepStart = text.indexOf("## Step reads");
  const found: Occurrence[] = [];
  let offset = 0;

  for (const line of text
    .replaceAll(/(?<g1>[^\n])\n(?=[^\n|#])/gu, "$1 ")
    .split("\n")) {
    const inSteps = stepStart !== -1 && offset > stepStart;

    const isRow =
      inSteps &&
      line.startsWith("| ") &&
      !line.startsWith("| Step") &&
      !line.startsWith("| ---");

    const stepText = isRow ? defined(line.split("|")[1]).trim() : null;
    const pieces: { start: number; end: number }[] = [];
    let from = 0;

    for (const match of line.matchAll(/\.\s+/gu)) {
      pieces.push({ start: from, end: match.index + 1 });
      from = match.index + match[0].length;
    }

    pieces.push({ start: from, end: line.length });

    const step = isRow ? stepReadTarget(defined(line.split("|")[2])) : null;

    if (step?.kind === "help") {
      const heading = helpHeading(toolkit, step.heading);
      assert.ok(heading !== null, `${name}: unknown help heading ${line}`);

      found.push({
        target: `references/toolkit.md#${slug(heading)}`,
        stepText,
        sentence: line,
        clause: line,
        line,
      });
    }

    for (const match of line.matchAll(/\]\((?<g1>[^)\s]+)\)/gu)) {
      const target = normalizeSkillLink(
        `references/verbs/${name}.md`,
        defined(match[1])
      );

      if (target === null) {
        continue;
      }

      const piece = defined(
        pieces.find(
          (candidate) =>
            match.index >= candidate.start && match.index < candidate.end
        )
      );

      found.push({
        target,
        stepText,
        sentence: line.slice(piece.start, piece.end),
        clause: line.slice(
          Math.max(piece.start, line.lastIndexOf(";", match.index) + 1),
          (() => {
            const end = line.indexOf(";", match.index);

            return end === -1 ? piece.end : Math.min(end, piece.end);
          })()
        ),
        line,
      });
    }

    offset += line.length + 1;
  }

  return found;
};

interface Heading {
  title: string;
  group: string;
  level: 2 | 3;
}

const toolkitHeadings = () => {
  const map = new Map<string, Heading>();
  let group = "";

  for (const line of toolkit.split("\n")) {
    const match = /^(?<g1>#{2,3})\s+(?<g2>.*?)\s*$/u.exec(line);

    if (!match) {
      continue;
    }

    if (match[1] === "##") {
      group = defined(match[2]);
      map.set(slug(group), { title: group, group, level: 2 });
    } else {
      map.set(slug(defined(match[2])), {
        title: defined(match[2]),
        group,
        level: 3,
      });
    }
  }

  return map;
};

const GUIDES = ["design", "plan", "implement", "review", "verify"] as const;

// SECTION: Manifest completeness and classes

test("path link validation reports missing, stale and bad-anchor destinations for both declaration sources", () => {
  assert.deepEqual(validatePathLinks(readFile), []);
  const { guide } = MANIFEST.verify;
  const skill = "SKILL.md";
  const badAnchorSource = "references/platforms.md";
  const originalAnchor = "## Native slots";
  assert.ok(readFile(badAnchorSource).includes(originalAnchor));
  const guideText = readFile(guide);
  const skillText = readFile(skill);
  assert.ok(skillText.includes("## Routing\n"));
  const missing = "references/absent.md";
  const staleGuide = "references/decision-frame.md";
  const staleSkill = "references/self-build.md";

  const edited = new Map([
    [guide, guideText.replaceAll("](../decision-frame.md)", "](../absent.md)")],
    [
      skill,
      skillText
        .replaceAll(`](${staleSkill})`, "](<references/./absent.md>)")
        .replace("## Routing\n", "## Renamed routing\n"),
    ],
    [
      badAnchorSource,
      readFile(badAnchorSource).replace(originalAnchor, "## Renamed slots"),
    ],
  ]);

  const errors = validatePathLinks(
    (file) => edited.get(file) ?? readFile(file)
  );

  for (const [source, stale, badAnchor] of [
    [guide, staleGuide, "SKILL.md#routing"],
    [skill, staleSkill, "references/platforms.md#native-slots"],
  ] as const) {
    assert.ok(
      errors.includes(`${source}: undeclared link ${missing}`),
      errors.join("\n")
    );
    assert.ok(
      errors.includes(`${source}: stale declaration ${stale}`),
      errors.join("\n")
    );
    assert.ok(
      errors.includes(`${source}: missing link file ${missing}`),
      errors.join("\n")
    );
    assert.ok(
      errors.includes(`${source}: invalid link anchor ${badAnchor}`),
      errors.join("\n")
    );
  }
});

test("step read cells hold one link or one help pointer", () => {
  const { guide } = MANIFEST.verify;
  const step = "| Record outcome |";
  const row = `${step} \`help ledger append\` |`;
  const guideText = readFile(guide);
  assert.ok(guideText.includes(row));

  const files = new Map<string, string>();

  const cachedRead = (file: string) => {
    const text = files.get(file) ?? readFile(file);
    files.set(file, text);

    return text;
  };

  const validateCell = (cell: string) =>
    validatePathLinks((file) =>
      file === guide
        ? guideText.replace(row, `${step} ${cell} |`)
        : cachedRead(file)
    );

  assert.deepEqual(
    stepReadTarget("[ledger append](../toolkit.md#ledger-append)"),
    { kind: "link", target: "../toolkit.md#ledger-append" }
  );
  assert.deepEqual(stepReadTarget("`help Ledger Append`"), {
    kind: "help",
    heading: "Ledger Append",
  });
  assert.equal(helpHeading(toolkit, "Ledger Append"), "ledger append");
  assert.equal(helpHeading(toolkit, "ledger-append"), null);
  assert.deepEqual(validateCell("`help ledger append`"), []);

  const [occurrence] = guideOccurrences(
    "verify",
    "## Step reads\n\n| Step | Reads |\n| --- | --- |\n| Rule issues | `help ledger append` |\n"
  );

  assert.deepEqual(
    {
      target: defined(occurrence).target,
      stepText: defined(occurrence).stepText,
    },
    { target: "references/toolkit.md#ledger-append", stepText: "Rule issues" }
  );

  for (const cell of [
    "`help no such heading`",
    "`help ledger-append`",
    "`help ledger append` and `help check run`",
    "[ledger append](../toolkit.md#ledger-append) or `help check run`",
    "ledger append",
  ]) {
    const errors = validateCell(cell);

    assert.ok(
      errors.some((error) =>
        error.startsWith(`${guide}: invalid step read ${cell}: `)
      ),
      `${cell}\n${errors.join("\n")}`
    );
  }
});

test("path link classes follow the step text and the stated conditions", () => {
  const [wrapped] = guideOccurrences(
    "design",
    "Earlier condition. When the branch applies,\nread [guidance](../grounding.md)."
  );

  assert.equal(
    defined(wrapped).sentence,
    "When the branch applies, read [guidance](../grounding.md)."
  );

  const [first, second] = guideOccurrences(
    "design",
    "Read [routing](../../SKILL.md#routing); read [guidance](../grounding.md) only when needed."
  );

  const suffix = /\bonly (?<g1>on|when|if|for)\b/iu;
  assert.doesNotMatch(defined(first).clause, suffix);
  assert.match(defined(second).clause, suffix);

  for (const name of GUIDES) {
    const { links } = MANIFEST[name];
    const occurrences = guideOccurrences(name);

    for (const [target, entry] of Object.entries(links)) {
      const own = occurrences.filter((item) => item.target === target);

      if (target === "references/toolkit.md") {
        assert.equal(
          entry.class,
          "owner",
          `${name}: an anchorless toolkit link names the contract owner`
        );
        continue;
      }

      assert.notEqual(
        entry.class,
        "owner",
        `${name}: ${target} is not an owner link`
      );
      const rows = own.filter((item) => item.stepText !== null);

      if (rows.length) {
        const derived = rows.some(
          (item) => !/\b(?<g1>when|only)\b/iu.test(defined(item.stepText))
        )
          ? "unconditional"
          : "conditional";

        assert.equal(
          entry.class,
          derived,
          `${name}: ${target} class follows its Step reads text`
        );
      }

      if (entry.class === "conditional") {
        assert.ok(
          entry.when !== undefined && entry.when !== null && entry.when !== "",
          `${name}: ${target} states its condition`
        );

        for (const item of own.filter(
          (candidate) =>
            candidate.stepText === null &&
            !rows.some(
              (row) => !/\b(?<g1>when|only)\b/iu.test(defined(row.stepText))
            )
        )) {
          assert.ok(
            item.sentence.toLowerCase().includes(entry.when.toLowerCase()),
            `${name}: ${target} paragraph carries its condition "${entry.when}": ${item.sentence}`
          );
        }
      } else if (!rows.length) {
        for (const item of own) {
          assert.ok(
            !/^\W*(?<g1>when|if|for)\b/iu.test(item.sentence) &&
              !/\bonly (?<g1>on|when|if|for)\b/iu.test(item.clause),
            `${name}: ${target} is unconditional but its sentence states a condition: ${item.sentence}`
          );
        }
      }
    }
  }
});

const textBytes = (text: string) =>
  Buffer.byteLength(text.replaceAll("\r\n", "\n"), "utf-8");

const LIFECYCLE = "references/spec-stage.md#artifact-lifecycle";

test("declared one-hop reads count behind their linking section", () => {
  const files = new Map(
    Object.entries({
      "SKILL.md": "S".repeat(100),
      "references/verbs/p.md": "G".repeat(200),
      "references/hub.md": file(["hub", 10], ["other", 50]),
      "references/hop-whole.md": "W".repeat(300),
      "references/hop-section.md": file(["part", 70], ["rest", 90]),
      "references/hop-conditional.md": "C".repeat(400),
      "references/hop-skipped.md": "K".repeat(500),
      "references/skipped-hub.md": file(["gate", 20]),
      "references/toolkit.md": file(["call table", 5]),
    })
  );

  const read = (rel: string) =>
    files.get(rel) ?? assert.fail(`unexpected read ${rel}`);

  const links: PathManifest["links"] = {
    "references/hub.md#hub": { class: "unconditional" },
    "references/skipped-hub.md#gate": { class: "conditional", when: "x" },
  };

  const base: PathManifest = {
    guide: "references/verbs/p.md",
    links,
    calls: [],
  };

  const withHops: PathManifest = {
    ...base,
    oneHop: {
      "references/hub.md#hub": {
        "references/hop-whole.md": { class: "unconditional" },
        "references/hop-section.md#part": { class: "unconditional" },
        "references/hop-conditional.md": { class: "conditional", when: "y" },
      },
      "references/skipped-hub.md#gate": {
        "references/hop-skipped.md": { class: "unconditional" },
      },
    },
  };

  const figures = (manifest: PathManifest) =>
    measure(read, "after", { p: manifest }).p;

  const plain = figures(base);
  const hopped = figures(withHops);
  const added = 300 + sectionSize("part", 70);
  assert.equal(hopped.distinct - plain.distinct, added);
  assert.equal(hopped.workload - plain.workload, added);
  assert.equal(hopped.editableWorkload - plain.editableWorkload, added);

  const lifecycleHops = [
    "references/decision-frame.md",
    "references/verbs/review.md",
    "references/spec-stage.md#revision-protocol",
  ];

  for (const name of ["design", "plan"] as const) {
    const { guide, links: guideLinks, calls, oneHop } = MANIFEST[name];
    assert.deepEqual(Object.keys(oneHop?.[LIFECYCLE] ?? {}), lifecycleHops);

    for (const entry of Object.values(oneHop?.[LIFECYCLE] ?? {})) {
      assert.equal(entry.class, "unconditional", name);
    }

    const without = measure(readFile, "after", {
      p: { guide, links: guideLinks, calls },
    }).p;

    const withReal = measure(readFile, "after", { p: MANIFEST[name] }).p;

    const revision = sectionOf(
      readFile("references/spec-stage.md"),
      "revision-protocol"
    );

    const hopBytes =
      textBytes(readFile("references/decision-frame.md")) +
      textBytes(readFile("references/verbs/review.md")) +
      textBytes(defined(revision));

    assert.equal(withReal.workload - without.workload, hopBytes, name);
    assert.equal(withReal.distinct - without.distinct, hopBytes, name);

    // spec-stage.md is frozen, so only its section stays out of the editable figures.
    assert.equal(
      withReal.editableWorkload - without.editableWorkload,
      hopBytes - textBytes(defined(revision)),
      name
    );
  }

  assert.equal(MANIFEST.implement.oneHop, undefined);
  assert.equal(MANIFEST.review.oneHop, undefined);
  assert.equal(MANIFEST.verify.oneHop, undefined);
});

test("one-hop declarations validate against the linking section", () => {
  assert.deepEqual(validatePathLinks(readFile), []);
  const specStage = "references/spec-stage.md";
  const { guide } = MANIFEST.design;
  const section = readFile(specStage);
  assert.ok(section.includes("](decision-frame.md)"));
  assert.ok(section.includes("## Artifact lifecycle\n"));

  const lifecycle = defined(sectionOf(section, "artifact-lifecycle"));
  // Section links beyond the declared hops are not reads, so they need no declaration.
  assert.ok(lifecycle.includes("](toolkit.md#lint-run)"));

  assert.ok(
    !Object.keys(MANIFEST.design.oneHop?.[LIFECYCLE] ?? {}).includes(
      "references/toolkit.md#lint-run"
    )
  );

  const errorsFor = (edit: (text: string) => string, source = specStage) =>
    validatePathLinks((rel) =>
      rel === source ? edit(readFile(rel)) : readFile(rel)
    );

  const staleDecisionFrame = errorsFor((text) =>
    text.replace("](decision-frame.md)", "](review-rules.md)")
  );

  for (const name of ["design", "plan"] as const) {
    assert.ok(
      staleDecisionFrame.includes(
        `${MANIFEST[name].guide}: stale one-hop declaration ${LIFECYCLE} -> references/decision-frame.md`
      ),
      staleDecisionFrame.join("\n")
    );
  }

  const missingSection = errorsFor((text) =>
    text.replace("## Artifact lifecycle\n", "## Renamed lifecycle\n")
  );

  assert.ok(
    missingSection.includes(
      `${guide}: missing one-hop linking section ${LIFECYCLE}`
    ),
    missingSection.join("\n")
  );
});

test("review bar sections are conditional by kind", () => {
  const { links } = MANIFEST.review;
  const bar = "references/templates/quality-bar.md";

  const expected = {
    shared: ["unconditional", undefined],
    code: ["unconditional", undefined],
    testing: ["unconditional", undefined],
    spec: ["conditional", "for plan"],
    plan: ["conditional", "for plan"],
    design: ["conditional", "for design"],
  } as const;

  for (const [anchor, [cls, when]] of Object.entries(expected)) {
    const entry = defined(links[`${bar}#${anchor}`]);
    assert.equal(entry.class, cls, anchor);
    assert.equal(entry.when, when, anchor);
  }

  assert.equal(MANIFEST.design.links[`${bar}#design`]?.class, "unconditional");

  const unconditionalAll: PathManifest = {
    ...MANIFEST.review,
    links: Object.fromEntries(
      Object.entries(links).map(([target, entry]) => [
        target,
        target.startsWith(`${bar}#`) ? { class: "unconditional" } : entry,
      ])
    ),
  };

  const bytesOf = (anchor: string) =>
    textBytes(defined(sectionOf(readFile(bar), anchor)));

  const gap =
    measure(readFile, "after", { r: unconditionalAll }).r.workload -
    measure(readFile, "after", { r: MANIFEST.review }).r.workload;

  assert.equal(gap, bytesOf("spec") + bytesOf("plan") + bytesOf("design"));
});

test("path call sequences cover every toolkit anchor of their guides", () => {
  for (const name of GUIDES) {
    const { links, calls } = MANIFEST[name];
    const headings = toolkitHeadings();

    for (const [target, entry] of Object.entries(links)) {
      const anchor = /^references\/toolkit\.md#(?<g1>.+)$/u.exec(target)?.[1];

      if (anchor === undefined || anchor === null || anchor === "") {
        continue;
      }

      const heading = headings.get(anchor);
      assert.ok(heading, `${name}: ${target} resolves to a toolkit heading`);

      // NOTE: session commands run at session entry, outside the call sequence.
      if (heading.group === "Session commands") {
        assert.equal(
          entry.class,
          "conditional",
          `${name}: ${target} is read for the increment branch`
        );
        continue;
      }

      const call =
        heading.group === "Ledger records"
          ? calls.find(
              (item) =>
                item.action === "ledger append" && item.kind === heading.title
            )
          : calls.find(
              (item) =>
                item.action === heading.title &&
                (heading.title === "ledger append" || item.kind === undefined)
            );

      assert.ok(call, `${name}: ${target} is in the call sequence`);

      if (entry.class === "conditional") {
        assert.equal(
          call.count,
          0,
          `${name}: ${target} is conditional, so it counts 0`
        );
      } else {
        assert.ok(
          call.count > 0,
          `${name}: ${target} is unconditional, so it counts at least 1`
        );
      }
    }
  }
});

test("path ledger calls name a record kind and other calls name a tool action", () => {
  for (const name of GUIDES) {
    const headings = toolkitHeadings();

    for (const call of MANIFEST[name].calls) {
      if (call.action === "ledger append") {
        assert.ok(
          // SAFETY: test fixture pins the concrete shape asserted below.
          // eslint-disable-next-line typescript/strict-boolean-expressions -- fixture value is validated by the assertion.
          call.kind && (KINDS as readonly string[]).includes(call.kind),
          `${name}: ledger append names a record kind: ${call.kind}`
        );
        assert.equal(headings.get(slug(call.kind))?.group, "Ledger records");
      } else {
        assert.equal(
          call.kind,
          undefined,
          `${name}: ${call.action} takes no record kind`
        );
        assert.equal(
          headings.get(slug(call.action))?.group,
          "Tool actions",
          `${name}: ${call.action} is a tool action`
        );
      }
    }
  }
});

// SECTION: Measure formulas

const file = (...sections: [string, number][]) =>
  `${sections.map(([title, size]) => `### ${title}\n${"x".repeat(size)}`).join("\n")}\n`;

const sectionSize = (title: string, size: number) =>
  `### ${title}`.length + 1 + size;

test("measure counts each section per call before, once per run in preload, and reads no toolkit section after", () => {
  const files = new Map(
    Object.entries({
      "SKILL.md": "S".repeat(100),
      "references/verbs/p.md": "G".repeat(200),
      "references/a.md": "A".repeat(300),
      "references/templates/quality-bar.md": file(["plan", 50]),
      "references/toolkit.md": file(
        ["call table", 10],
        ["do it", 20],
        ["ledger append", 30],
        ["k", 40],
        ["unused", 99]
      ),
    })
  );

  const manifest: Record<"p", PathManifest> = {
    p: {
      guide: "references/verbs/p.md",
      links: {
        "references/a.md": { class: "unconditional" },
        "references/skipped.md": { class: "conditional", when: "x" },
        "references/templates/quality-bar.md#plan": { class: "unconditional" },
        "references/toolkit.md#do-it": { class: "unconditional" },
        "references/toolkit.md": { class: "owner" },
      },
      calls: [
        { action: "do it", count: 3 },
        { action: "ledger append", kind: "k", count: 2 },
        { action: "unused", count: 0 },
      ],
    },
  };

  const reads = 100 + 200 + 300 + sectionSize("plan", 50);

  const doIt = sectionSize("do it", 20);
  const append = sectionSize("ledger append", 30);
  const kind = sectionSize("k", 40);
  const table = sectionSize("call table", 10);

  const read = (rel: string) =>
    files.get(rel) ?? assert.fail(`unexpected read ${rel}`);

  files.set(
    "references/toolkit.md",
    read("references/toolkit.md").replace(
      `### do it\n${"x".repeat(20)}`,
      `### do it\n<!-- GENERATED: action:do-it -->${"x".repeat(20)}<!-- END GENERATED: action:do-it -->`
    )
  );
  const before = measure(read, "before", manifest).p;
  assert.equal(before.distinct, reads + doIt + append + kind);
  assert.equal(before.workload, reads + 3 * doIt + 2 * append + 2 * kind);
  assert.equal(
    before.editableDistinct,
    before.distinct - sectionSize("plan", 50)
  );
  assert.equal(
    before.editableWorkload,
    before.workload - sectionSize("plan", 50)
  );

  const preload = measure(read, "preload", manifest).p;
  assert.equal(preload.distinct, reads + table + doIt + append + kind);
  assert.equal(preload.workload, preload.distinct);
  assert.equal(
    preload.editableWorkload,
    preload.workload - sectionSize("plan", 50)
  );

  const after = measure(read, "after", manifest).p;
  // The call table is no mandatory read: `SKILL.md` carries the action index.
  assert.equal(after.distinct, reads);
  assert.equal(after.workload, after.distinct);
  assert.equal(
    after.editableWorkload,
    after.workload - sectionSize("plan", 50)
  );
});

test("measure counts a section once when its whole file is already read", () => {
  const read = (rel: string) =>
    ({
      "SKILL.md": "S",
      "references/verbs/p.md": "G",
      "references/a.md": file(["one", 5], ["two", 7]),
      "references/toolkit.md": file(["call table", 1]),
    })[rel] ?? "";

  const manifest = {
    p: {
      guide: "references/verbs/p.md",
      calls: [],
      links: {
        "references/a.md": { class: "unconditional" },
        "references/a.md#one": { class: "unconditional" },
        "SKILL.md#routing": { class: "unconditional" },
      },
    },
  } satisfies Record<"p", PathManifest>;

  const figures = measure(read, "before", manifest).p;
  assert.equal(
    figures.distinct,
    1 + 1 + Buffer.byteLength(file(["one", 5], ["two", 7]))
  );
});

// SECTION: Growth against the baseline

test("growth above the baseline fails and a smaller figure passes", () => {
  const same = {
    ...BASELINE,
    plan: { ...BASELINE.plan },
    implement: { ...BASELINE.implement },
  };

  assert.deepEqual(checkGrowth(same), []);

  const smaller = {
    ...BASELINE,
    plan: { ...BASELINE.plan, workload: BASELINE.plan.workload - 1 },
    implement: { ...BASELINE.implement },
  };

  assert.deepEqual(checkGrowth(smaller), []);

  const grown: Record<PathName, Figures> = {
    ...BASELINE,
    plan: { ...BASELINE.plan },
    implement: {
      ...BASELINE.implement,
      workload: BASELINE.implement.workload + 1,
    },
  };

  const errors = checkGrowth(grown);
  assert.equal(errors.length, 1);
  assert.match(defined(errors[0]), /implement.*workload/u);
});

test("the report prints distinct, workload and editable bytes with reductions for both paths", () => {
  const result = measure(readFile, "after");
  const renderedReport = formatReport(result);

  for (const name of GUIDES) {
    const figures = result[name];

    for (const [label, key] of [
      ["distinct", "distinct"],
      ["workload", "workload"],
      ["editable distinct", "editableDistinct"],
      ["editable workload", "editableWorkload"],
    ] as const) {
      assert.match(
        renderedReport,
        new RegExp(
          `${name} ${label}: ${figures[key]} bytes \\(baseline \\d+, -?\\d+(\\.\\d)?%\\)`,
          "u"
        )
      );
    }
  }

  const baseline: Record<PathName, Figures> = {
    ...BASELINE,
    plan: {
      distinct: 100,
      workload: 200,
      editableDistinct: 50,
      editableWorkload: 100,
    },
    implement: {
      distinct: 100,
      workload: 200,
      editableDistinct: 50,
      editableWorkload: 100,
    },
  };

  const synthetic: Record<PathName, Figures> = {
    ...BASELINE,
    plan: {
      distinct: 90,
      workload: 150,
      editableDistinct: 40,
      editableWorkload: 90,
    },
    implement: {
      distinct: 110,
      workload: 151,
      editableDistinct: 50,
      editableWorkload: 100,
    },
  };

  assert.equal(
    formatReport(
      { plan: synthetic.plan, implement: synthetic.implement },
      baseline
    ),
    [
      "plan distinct: 90 bytes (baseline 100, 10.0%)",
      "plan workload: 150 bytes (baseline 200, 25.0%)",
      "plan editable distinct: 40 bytes (baseline 50, 20.0%)",
      "plan editable workload: 90 bytes (baseline 100, 10.0%)",
      "plan workload 25% target: met (reported only)",
      "implement distinct: 110 bytes (baseline 100, -10.0%)",
      "implement workload: 151 bytes (baseline 200, 24.5%)",
      "implement editable distinct: 50 bytes (baseline 50, 0.0%)",
      "implement editable workload: 100 bytes (baseline 100, 0.0%)",
      "implement workload 25% target: not met (reported only)",
      "",
    ].join("\n")
  );
});

test("SKILL_LINKS flags count only normal-path reads", () => {
  const entries = Object.entries<Record<PathName, boolean>>(SKILL_LINKS);

  const original = entries.map(([target, cells]) => ({
    target,
    cells,
    flags: { ...cells },
  }));

  const fakeManifest = Object.fromEntries(
    GUIDES.map((name) => [
      name,
      {
        guide: `fake/${name}`,
        links: {},
        calls: [],
      },
    ])
  );

  try {
    for (const [, cells] of entries) {
      for (const name of GUIDES) {
        cells[name] = false;
      }
    }

    for (const { target, cells, flags } of original) {
      // eslint-disable-next-line eslint/no-shadow -- fixture-local name intentionally mirrors the outer contract.
      const [file, anchor] = target.split("#");

      const heading =
        anchor !== undefined && anchor !== null && anchor !== ""
          ? `## ${anchor}\n`
          : "";

      const body =
        heading +
        "x".repeat(10) +
        (file === "references/toolkit.md" ? "\n## call table\ntable" : "");

      const read = (rel: string) =>
        // eslint-disable-next-line eslint/no-nested-ternary -- compact fixture expectation table.
        rel === file
          ? body
          : rel === "references/toolkit.md"
            ? "## call table\ntable"
            : "";

      const size = Buffer.byteLength(
        anchor !== undefined && anchor !== null && anchor !== ""
          ? (heading + "x".repeat(10)).trimEnd()
          : body
      );

      const empty = measure(read, "after", fakeManifest);
      Object.assign(cells, flags);
      const actual = measure(read, "after", fakeManifest);

      for (const name of GUIDES) {
        const before = empty[name];
        const after = actual[name];
        assert.ok(before && after);
        assert.equal(
          after.workload - before.workload,
          flags[name] ? size : 0,
          `${name}: ${target}`
        );
      }

      for (const name of GUIDES) {
        cells[name] = false;
      }
    }
  } finally {
    for (const { cells, flags } of original) {
      Object.assign(cells, flags);
    }
  }
});

test("a read that SKILL.md mandates counts once on each path that makes it", () => {
  const pad = "x".repeat(10);

  const grow = (rel: string, marker: string) => (name: string) => {
    const text = readFile(name);

    return name === rel ? text.replace(marker, marker + pad) : text;
  };

  const base = measure(readFile, "after");

  const native = measure(
    grow("references/toolkit.md", "## Native-slot replies\n"),
    "after"
  );

  assert.equal(native.plan.workload - base.plan.workload, 10);
  assert.equal(native.implement.workload - base.implement.workload, 10);
  const onDiskMarker = "<!-- GENERATED: direct-read -->\n";

  const direct = measure(
    (rel) =>
      rel === "references/toolkit.md"
        ? readFile(rel).replace(
            "## Native-slot replies\n",
            `## Native-slot replies\n${onDiskMarker}`
          )
        : readFile(rel),
    "after"
  );

  assert.equal(
    direct.plan.workload - base.plan.workload,
    Buffer.byteLength(onDiskMarker)
  );

  const cleanup = measure(
    grow("references/worktree-cleanup.md", "# "),
    "after"
  );

  assert.equal(cleanup.plan.workload - base.plan.workload, 0);
  assert.equal(cleanup.implement.workload - base.implement.workload, 10);

  const gate = measure(
    grow("references/decision-frame.md", "## User Gate Boundaries\n"),
    "after"
  );

  // Design and plan read the whole file as a one-hop read; implement reads only the gate section.
  assert.equal(gate.plan.workload - base.plan.workload, 10);
  assert.equal(gate.design.workload - base.design.workload, 10);
  assert.equal(gate.implement.workload - base.implement.workload, 10);
  const outside = measure(grow("references/decision-frame.md", "# "), "after");
  assert.equal(outside.implement.workload - base.implement.workload, 0);
  assert.equal(outside.plan.workload - base.plan.workload, 10);

  // Run level is a SKILL.md read on every path; verify also reads all of spec-stage.md, yet the section counts once.
  const level = measure(
    grow("references/spec-stage.md", "## Run level\n"),
    "after"
  );

  for (const name of GUIDES) {
    assert.equal(level[name].workload - base[name].workload, 10, name);
  }
});

const unknownCommit = () => {
  throw new Error("unknown commit");
};

const showCommit = (args: string[]) => {
  if (args[0] === "rev-parse") {
    return "resolved-object\n";
  }

  assert.ok(defined(args[1]).startsWith("resolved-object:skills/dispatch/"));

  return readFile(defined(defined(args[1]).split(":skills/dispatch/")[1]));
};

const showIncompleteCommit = (args: string[]) => {
  if (args[0] === "rev-parse") {
    return "ok";
  }

  const rel = defined(defined(args[1]).split(":skills/dispatch/")[1]);

  if (rel === "references/verbs/verify.md") {
    throw new Error("absent file");
  }

  const text = readFile(rel);

  return rel === "references/grounding.md"
    ? text.replace("## Check and recover", "## Removed section")
    : text;
};

test("path bytes main refuses unknown arguments and commits", () => {
  let errors = "";
  let output = "";

  const capture = {
    stdout(text: string) {
      output += text;
    },
    stderr(text: string) {
      errors += text;
    },
  };

  for (const args of [["--bad"], ["--at"]]) {
    errors = "";
    assert.equal(main(args, undefined, undefined, capture), 2);
    assert.match(errors, /Usage:/u);
  }

  errors = "";
  assert.equal(main(["--at", "missing"], unknownCommit, undefined, capture), 2);
  assert.match(errors, /unknown commit/u);
  assert.equal(output, "");
});

const runGateAtScale = (scale: number) => {
  const out = { stdout: "", stderr: "" };

  const scaled = (figures: Figures): Figures => ({
    distinct: figures.distinct * scale,
    workload: figures.workload * scale,
    editableDistinct: figures.editableDistinct * scale,
    editableWorkload: figures.editableWorkload * scale,
  });

  const baseline: Record<PathName, Figures> = {
    design: scaled(BASELINE.design),
    implement: scaled(BASELINE.implement),
    plan: scaled(BASELINE.plan),
    review: scaled(BASELINE.review),
    verify: scaled(BASELINE.verify),
  };

  const exit = main([], undefined, baseline, {
    stdout: (text) => {
      out.stdout += text;
    },
    stderr: (text) => {
      out.stderr += text;
    },
  });

  return { exit, out };
};

test("path bytes gate prints one line on a pass and every figure on growth", () => {
  const passed = runGateAtScale(2);
  assert.equal(passed.exit, 0);
  assert.match(passed.out.stdout, /^path-bytes: \d+ paths within baseline/u);
  assert.equal(passed.out.stdout.split("\n").length, 2);

  const grown = runGateAtScale(0.5);
  assert.equal(grown.exit, 1);
  assert.match(grown.out.stdout, /verify workload: \d+ bytes/u);
  assert.match(grown.out.stderr, /grew to/u);
});

test("path bytes measures a commit through git show", () => {
  let output = "";

  const capture = {
    stdout(text: string) {
      output += text;
    },
    stderr: (text: string) => {
      throw new Error(text);
    },
  };

  assert.equal(main(["--at", "fake"], showCommit, undefined, capture), 0);
  assert.match(output, /verify distinct:/u);
  output = "";
  assert.equal(
    main(["--at", "fake"], showIncompleteCommit, undefined, capture),
    0
  );
  assert.match(output, /verify: missing absent file/u);
  assert.match(output, /plan: missing .*no section/u);
  assert.doesNotMatch(output, /verify distinct:|plan distinct:/u);
  assert.match(output, /review distinct:/u);
});

// SECTION: Report (actor packs, fixture identity and static call sequences)

const FIXED_DIFF = `${[
  "--- a/fixture.plan.md",
  "+++ b/fixture.plan.md",
  "@@ -1 +1,2 @@",
  " # Fixture",
  "+Writes are serialized.",
].join("\n")}\n`;

// Spawn-free Git port with the answers the packs need: the repository listing, the round diff, and the test-cleanup pack's HEAD and changed code path.
const fixedGit: NonNullable<ReportOptions["run"]> = async (argv) => {
  await Promise.resolve();

  if (argv[1] === "ls-files") {
    return { exit: 0, stdout: "", stderr: "" };
  }

  if (argv[1] === "rev-parse") {
    return { exit: 0, stdout: `${"b".repeat(40)}\n`, stderr: "" };
  }

  if (argv[1] === "diff" && argv.includes("--name-only")) {
    return { exit: 0, stdout: "src/fixture.ts\0", stderr: "" };
  }

  if (argv[1] === "diff") {
    return { exit: 1, stdout: FIXED_DIFF, stderr: "" };
  }

  throw new Error(`Unexpected Git argv ${argv.join(" ")}`);
};

const failingGit: NonNullable<ReportOptions["run"]> = async () => {
  await Promise.resolve();

  return { exit: 128, stdout: "", stderr: "fatal: no repository" };
};

const sinks = () => {
  const out = { stdout: "", stderr: "" };

  return {
    out,
    options: {
      stdout: (text: string) => {
        out.stdout += text;
      },
      stderr: (text: string) => {
        out.stderr += text;
      },
    },
  };
};

const withParent = async <T>(
  segments: string[],
  body: (parent: string) => Promise<T>
) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "path-bytes-"));
  const parent = path.join(base, ...segments);
  fs.mkdirSync(parent, { recursive: true });

  try {
    return await body(parent);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
};

const treeSnapshot = (dir: string): string[] =>
  fs
    .readdirSync(dir, { withFileTypes: true })
    .toSorted((a, b) => a.name.localeCompare(b.name))
    .flatMap((entry) => {
      const full = path.join(dir, entry.name);

      if (entry.isDirectory()) {
        return treeSnapshot(full);
      }

      const stat = fs.statSync(full);

      return [`${full}:${stat.size}:${stat.mtimeMs}`];
    });

const ROW_LINE =
  /^(?<label>[a-z][^:\n]*): (?<rendered>\d+) rendered, (?<portable>\d+) portable$/gmu;

const printedRows = (stdout: string) =>
  [...stdout.matchAll(ROW_LINE)].map((match) => ({
    label: defined(match.groups?.["label"]),
    rendered: Number(match.groups?.["rendered"]),
    portable: Number(match.groups?.["portable"]),
  }));

const PACK_LABELS = [
  "host brief",
  "writer brief (no RED capture)",
  "increment orchestrator brief",
  "explorer brief (pre-spec map)",
  "explorer brief (scope map)",
  "explorer brief (research)",
  "test-cleanup brief",
  "verifier brief",
  "fix-review-lite brief",
  "review prompt (code)",
  "review prompt (plan)",
  "review prompt (design)",
  "delegate prompt",
];

const rowFor = (rows: PackRow[], label: string) =>
  defined(rows.find((row) => row.label === label));

// One successful `--report` run serves every assertion that only reads its output, which keeps the file inside its time budget.
let sharedRun:
  | Promise<{
      exit: number;
      out: { stdout: string; stderr: string };
      rows: PackRow[];
      leftover: string[];
      skillRootUntouched: boolean;
    }>
  | undefined;

const successfulRun = async () =>
  await (sharedRun ??= withParent(["fixture"], async (parent) => {
    const before = treeSnapshot(skillDir);
    const { out, options } = sinks();

    const exit = await cli(["--report"], {
      ...options,
      fixtureParent: parent,
      run: fixedGit,
    });

    const rows = await renderPackRows({ fixtureParent: parent, run: fixedGit });

    return {
      exit,
      out,
      rows,
      leftover: fs.readdirSync(parent),
      skillRootUntouched:
        JSON.stringify(treeSnapshot(skillDir)) === JSON.stringify(before),
    };
  }));

test("report renders every actor pack through its renderer", async () => {
  const { rows } = await successfulRun();

  assert.deepEqual(
    rows.map((row) => row.label),
    PACK_LABELS
  );

  const markers: [string, string[]][] = [
    ["host brief", ["# Host brief", "## Launch", "## Claude Code"]],
    ["writer brief (no RED capture)", ["# Writer task T1"]],
    ["increment orchestrator brief", ["# Increment orchestrator brief"]],
    [
      "explorer brief (pre-spec map)",
      ["# Explorer brief", PACK_FIXTURE.explorer.mapFile],
    ],
    [
      "explorer brief (scope map)",
      [
        "# Explorer brief",
        PACK_FIXTURE.explorer.scopeMapFile,
        "For a scope round",
      ],
    ],
    ["explorer brief (research)", ["# Explorer brief"]],
    ["test-cleanup brief", ["# Test cleanup brief"]],
    ["verifier brief", ["# Runtime verification brief"]],
    ["fix-review-lite brief", ["# Fix-review-lite brief"]],
    ["review prompt (code)", [PACK_FIXTURE.review.taskSummary]],
    ["review prompt (plan)", [PACK_FIXTURE.planFile]],
    ["review prompt (design)", [PACK_FIXTURE.designFile]],
    ["delegate prompt", ["# Delegate", PACK_FIXTURE.delegate.question]],
  ];

  for (const [label, wanted] of markers) {
    const row = rowFor(rows, label);

    for (const marker of wanted) {
      assert.ok(row.text.includes(marker), `${label} carries ${marker}`);
    }

    assert.equal(row.rendered, Buffer.byteLength(row.text), label);
    assert.ok(row.portable > 0, label);
  }

  assert.ok(
    !rowFor(rows, "explorer brief (research)").text.includes(
      PACK_FIXTURE.explorer.mapFile
    )
  );

  assert.ok(
    !rowFor(rows, "explorer brief (pre-spec map)").text.includes(
      "For a scope round"
    )
  );

  // The fixture pins win32 and leaves diagnostics off, so the orchestrator row holds the Windows block and no diagnostics block; the writer and explorer rows get neither.
  const orchestrator = rowFor(rows, "increment orchestrator brief").text;
  assert.match(orchestrator, /\$OutputEncoding = \[Text\.Encoding\]::UTF8/u);
  assert.doesNotMatch(orchestrator, /retro\.json/u);

  const prompts = ["code", "plan", "design"].map(
    (kind) => rowFor(rows, `review prompt (${kind})`).text
  );

  assert.equal(new Set(prompts).size, 3);
});

test("report prints the fixture identity, per-verb reading and every pack row on success", async () => {
  const { exit, out, rows } = await successfulRun();
  assert.equal(exit, 0);
  assert.equal(out.stderr, "");

  const header = fixtureIdentity();
  assert.match(
    header,
    /^Fixture: host claude · level medium · fixed config · /u
  );
  assert.ok(header.endsWith(" · os win32 (dispatch-rules render)"));
  assert.ok(out.stdout.startsWith(`${header}\n`));

  const order = [
    header,
    "Per-verb mandatory reading (after model, bytes)",
    formatReport(measure(readFile, "after")),
    "Actor packs (static fixture; rendered = raw UTF-8 bytes the actor receives; portable = paths and line endings normalized)",
    "Static toolkit-call sequences (static; observed counts come from diagnostics render)",
  ].map((text) => out.stdout.indexOf(text));

  assert.ok(order.every((index) => index >= 0));
  assert.deepEqual(
    order,
    order.toSorted((a, b) => a - b)
  );

  // NOTE: Ceiling on portable bytes (raw rendered bytes vary with temp roots and line endings); 2947 B covers the two bar slots (+341 B) and the fix-choice and Objective text (+343 B) over 2263 B; 2965 B adds 18 B because the fixture session folder is now `20260101T0000Z-path-bytes` (the verifier brief appends a record that needs the manifest folder name) instead of `session`.
  assert.ok(
    rowFor(rows, "fix-review-lite brief").portable <= 2965,
    "fix-review-lite brief portable bytes stay within the ceiling"
  );

  assert.deepEqual(
    printedRows(out.stdout),
    rows.map(({ label, rendered, portable }) => ({
      label,
      rendered,
      portable,
    }))
  );
});

test("pack rows are identical with and without a local config file", async () => {
  const { rows } = await successfulRun();
  const source = fs.mkdtempSync(path.join(os.tmpdir(), "path-bytes-skill-"));

  try {
    for (const name of ["references", "scripts"]) {
      fs.symlinkSync(
        path.join(skillDir, name),
        path.join(source, name),
        "junction"
      );
    }

    // Both candidates name other models and limits than the fixed config does.
    const other = JSON.stringify({
      reasoning: {
        claude: { targets: [{ low: { model: "other-reader" } }] },
      },
      coding: {
        claude: { medium: { model: "other-writer", effort: "low" } },
      },
      utility: {
        claude: { model: "other-utility", "context-limit": 1000 },
      },
    });

    for (const name of ["config.local.jsonc", "config.jsonc"]) {
      fs.writeFileSync(path.join(source, name), other);
    }

    const local = await withParent(
      ["fixture"],
      async (parent) =>
        await renderPackRows({
          fixtureParent: parent,
          run: fixedGit,
          skillRoot: source,
        })
    );

    assert.deepEqual(
      local.map(({ label, portable }) => [label, portable]),
      rows.map(({ label, portable }) => [label, portable])
    );

    for (const row of local) {
      assert.ok(!/other-(?:reader|writer|utility)/u.test(row.text), row.label);
    }

    assert.ok(
      rowFor(local, "explorer brief (research)").text.includes(
        "claude-haiku-5-5"
      )
    );
  } finally {
    fs.rmSync(source, { recursive: true, force: true });
  }
});

test("report enforces the 75% actor-pack ceilings", async () => {
  const { exit, rows } = await successfulRun();
  assert.equal(exit, 0);

  // 75% of the portable bytes at 321d8e5c, rounded down; the explorer, writer and orchestrator briefs hold their measured bytes.
  const ceilings: [string, number][] = [
    ["test-cleanup brief", 7824],
    ["verifier brief", 7890],
    // The host brief replaces the SKILL.md launch rules and the host-file reads (Claude on win32, diagnostics off).
    // I02 resets 5,063 -> 4,884 (measured), as in `PACK_CEILINGS`.
    ["host brief", 4884],
    // Each explorer ceiling sits below its base figure (nested pre-spec map 8,892, scope map 10,077, research 4,057).
    ["explorer brief (pre-spec map)", 8744],
    ["explorer brief (scope map)", 9569],
    ["explorer brief (research)", 3975],
    // The writer and orchestrator briefs embed their role's dispatch-rules, host and OS blocks (base 13,613 and 2,010).
    ["writer brief (no RED capture)", 16_312],
    ["increment orchestrator brief", 5875],
  ];

  for (const [label, ceiling] of ceilings) {
    const { portable } = rowFor(rows, label);
    assert.ok(
      portable <= ceiling,
      `${label} ${portable} is at most ${ceiling}`
    );
  }

  assert.deepEqual(
    PACK_CEILINGS.map(({ label, portable }) => [label, portable]),
    ceilings
  );

  const { portable } = rowFor(rows, "verifier brief");

  assert.deepEqual(
    checkPackCeilings(rows, [{ label: "verifier brief", portable }]),
    []
  );

  assert.deepEqual(
    checkPackCeilings(rows, [
      { label: "verifier brief", portable: portable - 1 },
      { label: "a renamed pack", portable: 1_000_000 },
    ]),
    [
      `verifier brief grew to ${portable} portable bytes above ceiling ${portable - 1}`,
      "a renamed pack: no such pack row",
    ]
  );

  // The report prints its rows, then fails on a ceiling that a row exceeds or whose row is renamed.
  const missed = await withParent(["fixture"], async (parent) => {
    const { out, options } = sinks();

    const missedExit = await report({
      ...options,
      fixtureParent: parent,
      run: fixedGit,
      ceilings: [
        { label: "verifier brief", portable: 1 },
        { label: "a renamed pack", portable: 1_000_000 },
      ],
    });

    return { exit: missedExit, out };
  });

  assert.equal(missed.exit, 1);
  assert.match(missed.out.stdout, /Actor packs/u);
  assert.match(
    missed.out.stderr,
    /^verifier brief grew to \d+ portable bytes/u
  );
  assert.match(missed.out.stderr, /a renamed pack: no such pack row\n$/u);
});

test("report portable bytes ignore the fixture location and path separators", async () => {
  const { rows: short } = await successfulRun();

  const long = await withParent(
    ["much", "longer", "nested", "fixture", "parent"],
    async (parent) =>
      await renderPackRows({ fixtureParent: parent, run: fixedGit })
  );

  assert.deepEqual(
    short.map(({ label, portable }) => [label, portable]),
    long.map(({ label, portable }) => [label, portable])
  );

  assert.ok(
    short.some((row, index) => row.rendered !== defined(long[index]).rendered),
    "rendered bytes follow the path length"
  );

  const windows = portableText(
    "see C:\\Users\\a\\fx\\session\\.state\\x.md and `C:\\Users\\a\\fx` with \\n kept\r\nnext",
    [{ root: "C:\\Users\\a\\fx", placeholder: "<fixture>" }]
  );

  const posix = portableText(
    "see /home/a/fx/session/.state/x.md and `/home/a/fx` with \\n kept\nnext",
    [{ root: "/home/a/fx", placeholder: "<fixture>" }]
  );

  assert.equal(windows, posix);
  assert.equal(
    windows,
    "see <fixture>/session/.state/x.md and `<fixture>` with \\n kept\nnext"
  );

  assert.equal(
    portableText("/home/a/fxtra/x", [
      { root: "/home/a/fx", placeholder: "<fixture>" },
    ]),
    "/home/a/fxtra/x"
  );
});

test("report fails naming the pack and removes its fixture when a render fails", async () => {
  const succeeded = await successfulRun();
  assert.deepEqual(succeeded.leftover, []);
  assert.ok(succeeded.skillRootUntouched);

  const before = treeSnapshot(skillDir);

  await withParent(["fixture"], async (parent) => {
    const failed = sinks();

    assert.equal(
      await report({
        ...failed.options,
        fixtureParent: parent,
        run: failingGit,
      }),
      1
    );
    assert.match(
      failed.out.stderr,
      /^test-cleanup brief: .*fatal: no repository/u
    );
    assert.doesNotMatch(failed.out.stdout, /rendered|Actor packs/u);
    assert.deepEqual(fs.readdirSync(parent), []);
  });

  assert.deepEqual(treeSnapshot(skillDir), before);
});

const SEQUENCE_LINES = [
  "task path, normal: 2 calls — worktree create --brief, worktree land",
  "task path, integrate conflict: 4 calls — worktree create --brief, worktree land, worktree continue, worktree land",
  "task path, check failure: 3 calls — worktree create --brief, worktree land, check run --task",
  "review round, no fixes: 2 calls — review run, ledger append (ruling)",
  "review round, plan/design fix batch: 3 calls — review run --note, ledger append (ruling), lint run --edit --fix-review-lite",
  "review round, code fix batch: 4 calls — review run, ledger append (ruling), worktree commit --review-fix, check run",
];

test("report prints static toolkit-call sequences with their flags", async () => {
  const { out } = await successfulRun();

  const printed = out.stdout
    .split("\n")
    .filter((line) => /^(?:task path|review round), /u.test(line));

  assert.deepEqual(printed, SEQUENCE_LINES);

  const actions = new Map<string, string>();
  const records = new Set<string>();

  for (const line of toolkit.split("\n")) {
    const row =
      /^\| (?<type>action|record) \| (?<heading>[^|]+?) \| (?<args>.*) \|$/u.exec(
        line
      );

    if (row?.groups?.["type"] === "action") {
      actions.set(defined(row.groups["heading"]), defined(row.groups["args"]));
    } else if (row?.groups?.["type"] === "record") {
      records.add(defined(row.groups["heading"]).replace(/ \(.*\)$/u, ""));
    }
  }

  assert.equal(CALL_SEQUENCES.length, SEQUENCE_LINES.length);

  for (const sequence of CALL_SEQUENCES) {
    assert.ok(sequence.sources.length > 0, `${sequence.path} cites sources`);

    for (const call of sequence.calls) {
      const args = actions.get(call.action);
      assert.ok(args !== undefined, `${call.action} is a call-table action`);

      if (call.flag !== undefined) {
        for (const flag of call.flag.split(" ")) {
          assert.ok(args.includes(flag), `${call.action} takes ${flag}`);
        }
      }

      if (call.kind !== undefined) {
        assert.equal(call.action, "ledger append");
        assert.ok(records.has(call.kind), `${call.kind} is a record kind`);
      }
    }
  }
});

test("usage line lists every accepted path-bytes form", async () => {
  const forms = [...USAGE.matchAll(/--[a-z-]+/gu)].map((match) => match[0]);
  assert.deepEqual(forms.toSorted(), ["--at", "--report"]);
  assert.ok(USAGE.startsWith("Usage: path-bytes ") && USAGE.endsWith("\n"));

  const { exit: reportExit } = await successfulRun();

  const accepted: [string, number][] = [
    ["no argument", main([], undefined, undefined, sinks().options)],
    ["--at", main(["--at", "fake"], showCommit, undefined, sinks().options)],
    ["--report", reportExit],
  ];

  for (const [form, exit] of accepted) {
    assert.equal(exit, 0, form);
  }

  const refused = await Promise.all(
    [["--bad"], ["--at"], ["--report", "--at", "x"], ["--report", "x"]].map(
      async (args) => {
        const { out, options } = sinks();

        return { args, exit: await cli(args, options), out };
      }
    )
  );

  for (const { args, exit, out } of refused) {
    assert.equal(exit, 2, args.join(" "));
    assert.equal(out.stderr, USAGE);
    assert.equal(out.stdout, "");
  }
});

// SECTION: Reading against the one-home consolidation (consolidated reading baseline)

// NOTE: The ceilings equal the measured current-head reading of each verb (the `after` model) and `BASELINE` in `scripts/path-bytes.ts` holds the same figures. Each increment that grows a verb reading resets both, with a NOTE naming the cause.
// NOTE: I04 resets every figure to the integrated-tree reading. Only plan rises, by 150 B over 76,575 (editable 58,022 over 57,872), within the 200 B allowance: the new `Parallel` template field with its `Optional:` clause in `templates/plan.md` and the `--affected` synopsis in the toolkit call table.
// NOTE: I05 resets every figure to the integrated-tree reading. Every figure falls by 184 B and none rises: the call table drops the rows of the retired submit and integrate actions, and the folded refusals and the `rerun` value text sit in toolkit sections that no verb reading loads.
// NOTE: Diagnostics findings (T1-T5) reset design, verify and implement to the integrated-tree reading, as in `BASELINE`: the T4 `report` and claims-record clauses in `verbs/implement.md` (+73 B) and `verbs/verify.md` (+114 B) raise design by 73 B, verify by 114 B and implement by 187 B, each within the 200 B allowance over the prior reading.
// NOTE: The layered-base increment resets every figure to the integrated-tree reading, as in `BASELINE`, which itemizes the per-file deltas.
// NOTE: The streamlining reset sets every figure to the integrated-tree reading, as in `BASELINE`, which itemizes the moves; every figure falls.
// NOTE: The path-model correction resets every figure to the integrated-tree reading, as in `BASELINE`, which itemizes the design, review and plan changes (plan rises 8,495 B because counted one-hop reads were always made).
// NOTE: The hot-path cuts reset verify and implement to the measured reading plus 200 B rounded up to 100 B, as in `BASELINE`, which itemizes the moves (verify 33,213 to 30,900 with editable 28,909 to 29,200 under the REQ-4 exception (DEC-14): +192 B verify.md Step reads rows; implement 82,022 to 80,000 with editable 63,838 to 61,800); design, review and plan keep their figures.
// NOTE: Deputy autonomy resets every figure to the measured reading plus 200 B rounded up to 100 B, as in `BASELINE`, which itemizes the causes.
// NOTE: Routing/tier refactor lowers every ceiling to measured + 200 B rounded up to 100 B, matching `BASELINE`, which itemizes the per-verb reductions.
// NOTE: The host-reference prose move lowers every figure to measured + 200 B rounded up to 100 B, matching `BASELINE`, which itemizes the per-verb reductions.
// NOTE: The quality-bar principle clauses raise design, review, plan and implement distinct and workload to measured + 200 B rounded up to 100 B, matching `BASELINE`, which itemizes the deltas (design +346 B, review, plan and implement +431 B each, beyond the 200 B reset allowance); verify and editable figures keep their values.
// NOTE: I02 (cold start) lowers every ceiling to measured + 200 B rounded up to 100 B, matching `BASELINE`: `SKILL.md` carries the action index, so the `help call table` read (5,442 B) leaves every verb path and the `after` model counts no toolkit section up front. Measured workload/editable: design 59,931/44,978, review 38,375/25,342, verify 23,029/21,434, plan 68,364/48,582, implement 73,358/54,791.
// NOTE: I03 (T8 prose) resets every figure to measured + 200 B rounded up to 100 B, matching `BASELINE`: the Git-fault, review-settlement, task-setup, landing and zero-count cleanup text in `toolkit.md` and the `verbs/implement.md` steps 3, 5, 6 and 7 add 77 B to every verb reading and 100 B more to implement, and `verbs/implement.md` no longer links `toolkit.md#brief-render` because `worktree create --brief` renders the brief. Measured workload/editable: design 60,008/45,055 (59,931/44,978), review 38,452/25,419 (38,375/25,342), verify 23,106/21,511 (23,029/21,434), plan 68,441/48,659 (68,364/48,582), implement 73,535/54,968 (73,358/54,791).
// NOTE: Canonical document UX lowers design, plan and implement distinct and workload to measured + 200 B rounded up to 100 B, matching `BASELINE`, which itemizes the move of the visual-aid bar to the on-demand `artifact-readability.md` (quality-bar.md -1,396 B). The design figures now equal `BASELINE`; they sat 300 B and 200 B above it.
// NOTE: Diagnostics triage (T8, R1-F004) raises plan editable distinct and workload to 49,000, matching `BASELINE`, which itemizes the restored step 7 sentence (+39 B).
const CONSOLIDATED_READING: Record<PathName, Figures> = {
  design: {
    distinct: 58_700,
    workload: 58_700,
    editableDistinct: 45_100,
    editableWorkload: 45_100,
  },
  review: {
    distinct: 38_700,
    workload: 38_700,
    editableDistinct: 25_700,
    editableWorkload: 25_700,
  },
  verify: {
    distinct: 23_400,
    workload: 23_400,
    editableDistinct: 21_800,
    editableWorkload: 21_800,
  },
  plan: {
    distinct: 67_500,
    workload: 67_500,
    editableDistinct: 49_000,
    editableWorkload: 49_000,
  },
  implement: {
    distinct: 72_500,
    workload: 72_500,
    editableDistinct: 55_200,
    editableWorkload: 55_200,
  },
};

// NOTE: The path-model correction gated figures (old: design 75,402, review 53,938, plan 67,433, verify and implement unchanged), measured on the integrated tree; the next reset may raise each by at most 200 B over them. The hot-path cuts lower verify workload to 30,900 and implement to 80,000 (editable 61,800) at measured plus 200 B rounded up; verify editable keeps 28,909 because its rounded figure would exceed the current value.
// NOTE: Deputy autonomy gated figures, measured on the integrated tree; the next reset may raise each by at most 200 B over them. This reset exceeded +200 B on every path because of new rules (REQ-1, REQ-2, REQ-4, REQ-5: deputy role and decision classes, ruling reports, REQ deviations, `inspect` evidence class and plan trigger guidance), so the allowance did not apply. Workload/editable growth over the old figures: design +1,249/+1,249, review +313/+313, verify +1,120/+1,520 (editable over the old 28,909 value), plan +1,737/+1,737, implement +1,179/+1,195.
// NOTE: Routing/tier refactor lowers every gated figure on the integrated tree: design -725/-725, review -715/-715, verify -717/-717, plan -725/-725, implement -923/-923 over the prior gated figures.
// NOTE: The host-reference prose move gated figures, measured on the integrated tree; the next reset may raise each by at most 200 B over them: design -343/-343, review -68/-68, verify -68/-68, plan -133/-133, implement -105/-105 over the prior gated figures.
// NOTE: The quality-bar principle clauses gated figures, measured on the integrated tree; the next reset may raise each by at most 200 B over them: design +346 B, review +431 B, plan +431 B, implement +431 B over the prior gated workload figures (editable figures unchanged).
const PRIOR_READING: Record<
  PathName,
  Pick<Figures, "workload" | "editableWorkload">
> = {
  design: { workload: 68_894, editableWorkload: 53_874 },
  review: { workload: 47_211, editableWorkload: 34_157 },
  verify: { workload: 31_235, editableWorkload: 29_644 },
  plan: { workload: 77_238, editableWorkload: 57_389 },
  implement: { workload: 80_582, editableWorkload: 61_967 },
};

test("combined actions grow no verb", () => {
  const result = measure(readFile, "after");

  for (const name of GUIDES) {
    for (const key of [
      "distinct",
      "workload",
      "editableDistinct",
      "editableWorkload",
    ] as const) {
      const figure = result[name][key];
      const limit = CONSOLIDATED_READING[name][key];

      assert.ok(
        figure <= limit,
        `${name} ${key} ${figure} is at most ${limit}`
      );
    }
  }
});

test("a reset raises no gated figure more than 200 B over the prior reading", () => {
  const result = measure(readFile, "after");

  for (const name of GUIDES) {
    for (const key of ["workload", "editableWorkload"] as const) {
      const figure = result[name][key];
      const limit = PRIOR_READING[name][key] + 200;

      assert.ok(
        figure <= limit,
        `${name} ${key} ${figure} is at most ${limit}`
      );
    }
  }
});

// SECTION: Retired baseline surface

test("retired baseline surface leaves no archive reference and refuses its option", () => {
  const retired = [
    "88685174",
    "BASELINE_COMMIT",
    "--check-baseline",
    "POST_BASELINE_SECTIONS",
  ];

  for (const owner of [
    "scripts/path-bytes.ts",
    "docs/decisions/0013-toolkit-and-ledger.md",
  ]) {
    const text = fs.readFileSync(path.join(root, owner), "utf-8");

    for (const term of retired) {
      assert.ok(!text.includes(term), `${owner} holds no ${term}`);
    }
  }

  const { out, options } = sinks();
  assert.equal(main(["--check-baseline"], undefined, undefined, options), 2);
  assert.equal(out.stderr, USAGE);
  assert.equal(out.stdout, "");
});
