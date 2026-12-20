import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { BRIEF_GOLDEN_INPUTS as FIXTURE } from "../../scripts/fixtures/brief-golden-inputs.ts";
import { REVIEW_PROMPT_INPUTS } from "../../scripts/fixtures/review-prompt-inputs.ts";
import {
  BASELINE,
  CALL_SEQUENCES,
  MANIFEST,
  PACK_CEILINGS,
  PACK_LABELS,
  PATH_NAMES,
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
  renderPackRows,
  report,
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
import {
  headingSlug as slug,
  helpSection,
  sectionOf,
} from "../../skills/dispatch/scripts/toolkit/domain/markdown-structure.ts";
import { KINDS } from "../../skills/dispatch/scripts/toolkit/records.ts";
import { defined } from "../helpers/guards.ts";

const helpHeading = (text: string, heading: string) =>
  helpSection(text.split(/\r?\n/u), heading)?.heading ?? null;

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
  const staleSkill = "references/toolkit.md";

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

test("prose help pointers resolve to toolkit anchors, and a placeholder names no heading", () => {
  const { guide } = MANIFEST.design;
  const guideText = readFile(guide);

  const withProse = (prose: string) =>
    validatePathLinks((file) =>
      file === guide ? `${guideText}\n${prose}\n` : readFile(file)
    );

  assert.deepEqual(withProse("Placeholder: `help <action>`."), []);

  assert.deepEqual(withProse("Unknown: `help no such heading`."), [
    `${guide}: no toolkit.md heading "no such heading"`,
  ]);

  assert.deepEqual(withProse("Known: `help check run`."), [
    `${guide}: undeclared link references/toolkit.md#check-run`,
  ]);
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

  for (const name of PATH_NAMES) {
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

  const figures = (manifest: PathManifest) => measure(read, { p: manifest }).p;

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
    const { guide, links: guideLinks, oneHop } = MANIFEST[name];
    assert.deepEqual(Object.keys(oneHop?.[LIFECYCLE] ?? {}), lifecycleHops);

    for (const entry of Object.values(oneHop?.[LIFECYCLE] ?? {})) {
      assert.equal(entry.class, "unconditional", name);
    }

    const without = measure(readFile, {
      p: { guide, links: guideLinks },
    }).p;

    const withReal = measure(readFile, { p: MANIFEST[name] }).p;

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
  assert.ok(lifecycle.includes("](#run-level)"));

  assert.ok(
    !Object.keys(MANIFEST.design.oneHop?.[LIFECYCLE] ?? {}).includes(
      "references/spec-stage.md#run-level"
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
    measure(readFile, { r: unconditionalAll }).r.workload -
    measure(readFile, { r: MANIFEST.review }).r.workload;

  assert.equal(gap, bytesOf("spec") + bytesOf("plan") + bytesOf("design"));
});

test("every toolkit anchor of a guide is a tool action, a ledger record or a conditional session command", () => {
  const headings = toolkitHeadings();

  for (const name of PATH_NAMES) {
    for (const [target, entry] of Object.entries(MANIFEST[name].links)) {
      const anchor = /^references\/toolkit\.md#(?<g1>.+)$/u.exec(target)?.[1];

      if (anchor === undefined || anchor === "") {
        continue;
      }

      const heading = headings.get(anchor);
      assert.ok(heading, `${name}: ${target} resolves to a toolkit heading`);
      assert.equal(heading.level, 3, `${name}: ${target} names one call`);

      // NOTE: session commands run at session entry, outside the call sequence.
      if (heading.group === "Session commands") {
        assert.equal(
          entry.class,
          "conditional",
          `${name}: ${target} is read for the increment branch`
        );
        continue;
      }

      assert.ok(
        heading.group === "Tool actions" ||
          (heading.group === "Ledger records" &&
            KINDS.some((kind) => kind === heading.title)),
        `${name}: ${target} is a call-table action or record kind`
      );
    }
  }
});

// SECTION: Measure formulas

const file = (...sections: [string, number][]) =>
  `${sections.map(([title, size]) => `### ${title}\n${"x".repeat(size)}`).join("\n")}\n`;

const sectionSize = (title: string, size: number) =>
  `### ${title}`.length + 1 + size;

test("measure counts each read once and reads no toolkit section", () => {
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
    },
  };

  const reads = 100 + 200 + 300 + sectionSize("plan", 50);

  const read = (rel: string) =>
    files.get(rel) ?? assert.fail(`unexpected read ${rel}`);

  const after = measure(read, manifest).p;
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
      links: {
        "references/a.md": { class: "unconditional" },
        "references/a.md#one": { class: "unconditional" },
        "SKILL.md#routing": { class: "unconditional" },
      },
    },
  } satisfies Record<"p", PathManifest>;

  const figures = measure(read, manifest).p;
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
  const result = measure(readFile);
  const renderedReport = formatReport(result);

  for (const name of PATH_NAMES) {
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
      "implement distinct: 110 bytes (baseline 100, -10.0%)",
      "implement workload: 151 bytes (baseline 200, 24.5%)",
      "implement editable distinct: 50 bytes (baseline 50, 0.0%)",
      "implement editable workload: 100 bytes (baseline 100, 0.0%)",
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
    PATH_NAMES.map((name) => [
      name,
      {
        guide: `fake/${name}`,
        links: {},
      },
    ])
  );

  try {
    for (const [, cells] of entries) {
      for (const name of PATH_NAMES) {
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

      const empty = measure(read, fakeManifest);
      Object.assign(cells, flags);
      const actual = measure(read, fakeManifest);

      for (const name of PATH_NAMES) {
        const before = empty[name];
        const after = actual[name];
        assert.ok(before && after);
        assert.equal(
          after.workload - before.workload,
          flags[name] ? size : 0,
          `${name}: ${target}`
        );
      }

      for (const name of PATH_NAMES) {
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

  const base = measure(readFile);

  // Design and plan mandate both grounding sections; the manifest links the second one as well, so it counts once.
  const launch = measure(grow("references/grounding.md", "## Launch\n"));
  assert.equal(launch.plan.workload - base.plan.workload, 10);
  assert.equal(launch.design.workload - base.design.workload, 10);
  assert.equal(launch.implement.workload - base.implement.workload, 0);

  const recover = measure(
    grow("references/grounding.md", "## Check and recover\n")
  );

  assert.equal(recover.plan.workload - base.plan.workload, 10);
  assert.equal(recover.implement.workload - base.implement.workload, 0);

  // A mandated toolkit section has no call heading, so it is a direct read; no link mandates one now, so the test marks one.
  const onDiskMarker = "<!-- GENERATED: direct-read -->\n";
  const replies = SKILL_LINKS["references/toolkit.md#native-slot-replies"];
  const flags = { ...replies };

  try {
    Object.assign(replies, { plan: true, implement: true });
    const mandated = measure(readFile);

    const native = measure(
      grow("references/toolkit.md", "## Native-slot replies\n")
    );

    assert.equal(native.plan.workload - mandated.plan.workload, 10);
    assert.equal(native.implement.workload - mandated.implement.workload, 10);

    const direct = measure((rel) =>
      rel === "references/toolkit.md"
        ? readFile(rel).replace(
            "## Native-slot replies\n",
            `## Native-slot replies\n${onDiskMarker}`
          )
        : readFile(rel)
    );

    assert.equal(
      direct.plan.workload - mandated.plan.workload,
      Buffer.byteLength(onDiskMarker)
    );
  } finally {
    Object.assign(replies, flags);
  }

  const cleanup = measure(grow("references/worktree-cleanup.md", "# "));

  assert.equal(cleanup.plan.workload - base.plan.workload, 0);
  assert.equal(cleanup.implement.workload - base.implement.workload, 10);

  const gate = measure(
    grow("references/decision-frame.md", "## User Gate Boundaries\n")
  );

  // Design and plan read the whole file as a one-hop read; implement reads only the gate section.
  assert.equal(gate.plan.workload - base.plan.workload, 10);
  assert.equal(gate.design.workload - base.design.workload, 10);
  assert.equal(gate.implement.workload - base.implement.workload, 10);
  const outside = measure(grow("references/decision-frame.md", "# "));
  assert.equal(outside.implement.workload - base.implement.workload, 0);
  assert.equal(outside.plan.workload - base.plan.workload, 10);

  // Run level is a SKILL.md read on every path; verify also reads all of spec-stage.md, yet the section counts once.
  const level = measure(grow("references/spec-stage.md", "## Run level\n"));

  for (const name of PATH_NAMES) {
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

  return rel === "references/templates/quality-bar.md"
    ? text.replace("\n## plan\n", "\n## removed\n")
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

const PACK_ROW_LABELS = [...PACK_LABELS.values()];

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
    });

    const rows = await renderPackRows({ fixtureParent: parent });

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
    PACK_ROW_LABELS
  );

  const markers: [string, string[]][] = [
    ["host brief", ["# Host brief", "## Launch", "## Claude Code"]],
    ["writer brief", ["# Writer task T1"]],
    ["increment orchestrator brief", ["# Increment orchestrator brief"]],
    [
      "explorer brief (pre-spec map)",
      ["# Explorer brief", FIXTURE.explorer.preSpecMapFile],
    ],
    [
      "explorer brief (scope map)",
      ["# Explorer brief", FIXTURE.explorer.mapFile, "For a scope round"],
    ],
    ["explorer brief (research)", ["# Explorer brief"]],
    ["explorer brief (solo research)", ["# Explorer brief"]],
    ["test-cleanup brief", ["# Test cleanup brief"]],
    [
      "verifier brief",
      ["# Verifier lead brief", FIXTURE.verifier.constraints, "Run level:"],
    ],
    ["fix-review-lite brief", ["# Fix-review-lite brief"]],
    [
      "review prompt (code)",
      [defined(REVIEW_PROMPT_INPUTS.code["Task Summary"])],
    ],
    ["review prompt (plan)", [FIXTURE.planFile]],
    ["review prompt (plan, native slot)", [FIXTURE.planFile]],
    ["review prompt (design)", [FIXTURE.designFile]],
    ["delegate prompt", ["# Delegate", FIXTURE.delegate.question]],
  ];

  assert.deepEqual(
    markers.map(([label]) => label).toSorted(),
    PACK_ROW_LABELS.toSorted(),
    "every pack row has markers"
  );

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
      FIXTURE.explorer.preSpecMapFile
    )
  );

  assert.ok(
    !rowFor(rows, "explorer brief (pre-spec map)").text.includes(
      "For a scope round"
    )
  );

  // A solo explorer and a native slot each carry less than their lead and delegate-slot counterparts.
  for (const [pruned, full] of [
    ["explorer brief (solo research)", "explorer brief (research)"],
    ["review prompt (plan, native slot)", "review prompt (plan)"],
  ] as const) {
    assert.ok(
      rowFor(rows, pruned).portable < rowFor(rows, full).portable,
      `${pruned} is smaller than ${full}`
    );
  }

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
    formatReport(measure(readFile)),
    "Actor packs (static fixture; rendered = raw UTF-8 bytes the actor receives; portable = paths and line endings normalized)",
    "Static toolkit-call sequences (static; observed counts come from diagnostics render)",
  ].map((text) => out.stdout.indexOf(text));

  assert.ok(order.every((index) => index >= 0));
  assert.deepEqual(
    order,
    order.toSorted((a, b) => a - b)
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

test("report enforces the actor-pack ceilings", async () => {
  const { exit, rows } = await successfulRun();
  assert.equal(exit, 0);
  assert.deepEqual(checkPackCeilings(rows), []);
  assert.ok(
    PACK_CEILINGS.every(({ label }) => PACK_ROW_LABELS.includes(label)),
    "every ceiling names a pack row"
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

test("report prints static toolkit-call sequences with their flags", async () => {
  const { out } = await successfulRun();

  const printed = out.stdout
    .split("\n")
    .filter((line) => /^(?:task path|review round), /u.test(line));

  assert.deepEqual(
    printed.map((line) => line.split(":")[0]),
    CALL_SEQUENCES.map(({ family, path: variant }) => `${family}, ${variant}`)
  );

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

  for (const sequence of CALL_SEQUENCES) {
    assert.ok(sequence.sources.length > 0, `${sequence.path} cites sources`);

    for (const source of sequence.sources) {
      const [doc, anchor] = source.split("#");
      const text = fs.readFileSync(path.join(root, defined(doc)), "utf-8");
      assert.ok(
        anchor === undefined || sectionOf(text, anchor) !== null,
        source
      );
    }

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
