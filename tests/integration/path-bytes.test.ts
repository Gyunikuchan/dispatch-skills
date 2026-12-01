import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import {
  BASELINE,
  CALL_SEQUENCES,
  MANIFEST,
  PACK_FIXTURE,
  SKILL_LINKS,
  USAGE,
  checkGrowth,
  cli,
  fixtureIdentity,
  formatReport,
  main,
  measure,
  normalizeSkillLink,
  portableText,
  renderPackRows,
  report,
  slug,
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

const GUIDES = [
  "ask",
  "design",
  "plan",
  "implement",
  "review",
  "verify",
] as const;

// SECTION: Manifest completeness and classes

test("path link validation reports missing, stale and bad-anchor destinations for both declaration sources", () => {
  assert.deepEqual(validatePathLinks(readFile), []);
  const { guide } = MANIFEST.ask;
  const skill = "SKILL.md";
  const badAnchorSource = "references/providers.md";
  const originalAnchor = "## Native slots";
  assert.ok(readFile(badAnchorSource).includes(originalAnchor));
  const guideText = readFile(guide);
  const skillText = readFile(skill);
  const missing = "references/absent.md";
  const staleGuide = "references/decision-frame.md";
  const staleSkill = "references/decision-frame.md";

  const edited = new Map([
    [guide, guideText.replaceAll("](../decision-frame.md)", "](../absent.md)")],
    [
      skill,
      skillText.replaceAll(`](${staleSkill})`, "](<references/./absent.md>)"),
    ],
    [
      badAnchorSource,
      readFile(badAnchorSource).replace(originalAnchor, "## Renamed slots"),
    ],
  ]);

  const errors = validatePathLinks(
    (file) => edited.get(file) ?? readFile(file)
  );

  for (const [source, stale] of [
    [guide, staleGuide],
    [skill, staleSkill],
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
      errors.includes(
        `${source}: invalid link anchor references/providers.md#native-slots`
      ),
      errors.join("\n")
    );
  }
});

test("path link classes follow the step text and the stated conditions", () => {
  const [wrapped] = guideOccurrences(
    "ask",
    "Earlier condition. When the branch applies,\nread [guidance](../grounding.md)."
  );

  assert.equal(
    defined(wrapped).sentence,
    "When the branch applies, read [guidance](../grounding.md)."
  );

  const [first, second] = guideOccurrences(
    "ask",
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

      if (heading.level === 2) {
        assert.equal(
          heading.title,
          "Session commands",
          `${name}: ${target} names the session command group`
        );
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

test("measure counts each section per call before and once per run after", () => {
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
  assert.equal(after.distinct, reads + table);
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

  assert.equal(gate.plan.workload - base.plan.workload, 10);
  assert.equal(gate.implement.workload - base.implement.workload, 10);
  const outside = measure(grow("references/decision-frame.md", "# "), "after");
  assert.equal(outside.plan.workload - base.plan.workload, 10);
  assert.equal(outside.implement.workload - base.implement.workload, 0);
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

  if (rel === "references/verbs/ask.md") {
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
  assert.match(output, /ask distinct:/u);
  output = "";
  assert.equal(
    main(["--at", "fake"], showIncompleteCommit, undefined, capture),
    0
  );
  assert.match(output, /ask: missing absent file/u);
  assert.match(output, /plan: missing .*no section/u);
  assert.doesNotMatch(output, /ask distinct:|plan distinct:/u);
  assert.match(output, /review distinct:/u);
});

test("path bytes check baseline fails on any figure mismatch", () => {
  const git = (args: string[]) =>
    args[0] === "rev-parse"
      ? "ok"
      : readFile(defined(defined(args[1]).split(":skills/dispatch/")[1]));

  const current = measure(readFile, "preload");
  assert.equal(main(["--check-baseline"], git, current), 0);

  for (const [key, delta] of [
    ["workload", -1],
    ["workload", 1],
    ["distinct", 1],
  ] as const) {
    const changed = structuredClone(current);
    changed.plan[key] += delta;
    assert.equal(main(["--check-baseline"], git, changed), 1);
  }
});

test("path bytes resolves one archived repair brief only when the live section is absent", () => {
  const liveHeading = "### brief fix-review-lite";
  const archivedHeading = "### brief fix-archive-now";
  // Equal heading lengths isolate selection from measurement.
  const current = measure(readFile, "preload");

  const checkout = (heading: string) => (rel: string) =>
    rel === "references/toolkit.md"
      ? toolkit.replace(liveHeading, heading)
      : readFile(rel);

  let output = "";

  const capture = {
    stdout(text: string) {
      output += text;
    },
    stderr() {},
  };

  const check = (heading: string) => {
    output = "";

    return main(
      ["--check-baseline"],
      (args) =>
        args[0] === "rev-parse"
          ? "ok"
          : checkout(heading)(
              defined(defined(args[1]).split(":skills/dispatch/")[1])
            ),
      current,
      capture
    );
  };

  assert.equal(check(archivedHeading), 0);
  assert.throws(
    () => measure(checkout(archivedHeading), "preload"),
    /no section "brief fix-review-lite"/u
  );
  assert.equal(check("### archived other action"), 1);
  assert.match(output, /0 archived repair brief sections/u);
  assert.equal(check(`${archivedHeading}\n\n### brief fix-second`), 1);
  assert.match(output, /2 archived repair brief sections/u);
  assert.equal(
    check(`${archivedHeading}\n\n### brief fix-second\n\n${liveHeading}`),
    0
  );
});

// SECTION: Report (actor packs, fixture identity and static call sequences)

const FIXED_DIFF = `${[
  "--- a/fixture.plan.md",
  "+++ b/fixture.plan.md",
  "@@ -1 +1,2 @@",
  " # Fixture",
  "+Writes are serialized.",
].join("\n")}\n`;

// Spawn-free Git port with the two answers fix-review-lite needs: the repository listing and the round diff.
const fixedGit: NonNullable<ReportOptions["run"]> = async (argv) => {
  await Promise.resolve();

  if (argv[1] === "ls-files") {
    return { exit: 0, stdout: "", stderr: "" };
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

const configHash = (bytes: string) =>
  crypto.createHash("sha256").update(bytes).digest("hex").slice(0, 12);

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
  "writer brief (no RED capture)",
  "explorer brief (map)",
  "explorer brief (research)",
  "test-cleanup brief",
  "verifier brief",
  "fix-review-lite brief",
  "review prompt (code)",
  "review prompt (plan)",
  "review prompt (design)",
  "ask prompt",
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
    ["writer brief (no RED capture)", ["# Writer task T1"]],
    [
      "explorer brief (map)",
      ["# Explorer brief", PACK_FIXTURE.explorer.mapFile],
    ],
    ["explorer brief (research)", ["# Explorer brief"]],
    ["test-cleanup brief", ["# Test cleanup brief"]],
    ["verifier brief", ["# Runtime verification brief"]],
    ["fix-review-lite brief", ["# Fix-review-lite brief"]],
    ["review prompt (code)", [PACK_FIXTURE.review.taskSummary]],
    ["review prompt (plan)", [PACK_FIXTURE.planFile]],
    ["review prompt (design)", [PACK_FIXTURE.designFile]],
    ["ask prompt", ["# Ask", PACK_FIXTURE.ask.question]],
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

  const prompts = ["code", "plan", "design"].map(
    (kind) => rowFor(rows, `review prompt (${kind})`).text
  );

  assert.equal(new Set(prompts).size, 3);
});

test("report prints the fixture identity, per-verb reading and every pack row on success", async () => {
  const { exit, out, rows } = await successfulRun();
  assert.equal(exit, 0);
  assert.equal(out.stderr, "");

  const header = fixtureIdentity(skillDir);
  assert.match(header, /^Fixture: host claude · level medium · config /u);
  assert.ok(header.endsWith(` · platform ${process.platform}`));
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

test("fixture identity names the config file or none", () => {
  const skillRoot = fs.mkdtempSync(path.join(os.tmpdir(), "path-bytes-skill-"));

  try {
    assert.equal(
      fixtureIdentity(skillRoot),
      `Fixture: host claude · level medium · config none · platform ${process.platform}`
    );

    const headers = ["{}\n", "{ not json"].map((bytes) => {
      fs.writeFileSync(path.join(skillRoot, "config.jsonc"), bytes);
      const header = fixtureIdentity(skillRoot);

      assert.ok(
        header.includes(
          `config config.jsonc sha256:${configHash(bytes)} · platform`
        ),
        header
      );

      return header;
    });

    assert.notEqual(headers[0], headers[1]);
    fs.writeFileSync(path.join(skillRoot, "config.local.jsonc"), "{}\n");

    assert.ok(
      fixtureIdentity(skillRoot).includes(
        `config config.local.jsonc sha256:${configHash("{}\n")} ·`
      ),
      "config.local.jsonc wins over config.jsonc"
    );
  } finally {
    fs.rmSync(skillRoot, { recursive: true, force: true });
  }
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
      /^fix-review-lite brief: .*fatal: no repository/u
    );
    assert.doesNotMatch(failed.out.stdout, /rendered|Actor packs/u);
    assert.deepEqual(fs.readdirSync(parent), []);
  });

  assert.deepEqual(treeSnapshot(skillDir), before);
});

const SEQUENCE_LINES = [
  "task path, normal: 3 calls — worktree create, brief render, worktree land",
  "task path, integrate conflict: 5 calls — worktree create, brief render, worktree land, worktree continue, worktree land",
  "task path, check failure: 4 calls — worktree create, brief render, worktree land, check run --task",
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
  assert.deepEqual(forms.toSorted(), ["--at", "--check-baseline", "--report"]);
  assert.ok(USAGE.startsWith("Usage: path-bytes ") && USAGE.endsWith("\n"));

  const current = measure(readFile, "preload");

  const git = (args: string[]) =>
    args[0] === "rev-parse"
      ? "ok"
      : readFile(defined(defined(args[1]).split(":skills/dispatch/")[1]));

  const { exit: reportExit } = await successfulRun();

  const accepted: [string, number][] = [
    ["no argument", main([], undefined, undefined, sinks().options)],
    ["--at", main(["--at", "fake"], git, undefined, sinks().options)],
    [
      "--check-baseline",
      main(["--check-baseline"], git, current, sinks().options),
    ],
    ["--report", reportExit],
  ];

  for (const [form, exit] of accepted) {
    assert.equal(exit, 0, form);
  }

  const refused = await Promise.all(
    [
      ["--bad"],
      ["--at"],
      ["--report", "--at", "x"],
      ["--report", "x"],
      ["--check-baseline", "--report"],
    ].map(async (args) => {
      const { out, options } = sinks();

      return { args, exit: await cli(args, options), out };
    })
  );

  for (const { args, exit, out } of refused) {
    assert.equal(exit, 2, args.join(" "));
    assert.equal(out.stderr, USAGE);
    assert.equal(out.stdout, "");
  }
});

// SECTION: Reading against the one-home consolidation (consolidated reading baseline)

// NOTE: I05 replaces `outside-review` in `implement.md`'s recovery table with phase-reason rows (inventory row 1) and trims recovery-table wording (+705 B net in `implement.md`; lines outside `## Interruption recovery` stay untouched per REQ-5), raising `design` (unconditional link) and `implement` by 705 B each vs I04 (`81,104` -> `81,809` and `76,720` -> `77,425`); `ask` (`30,031`) and `verify` (`29,907`) were already at those measured figures at `8054ac44` (removing the 6 B cushion left in I04's pin); `review` and `plan` are unchanged. Every verb stays below `BASELINE` (REQ-2 acceptance 2).
// NOTE: The `ruling` fix choice adds the judging criteria in step 2 of `review-rules.md`, the `fix` text in `toolkit.md` and `, fix?` in the call table. `design` (`81,809` -> `82,160`), `review` (`52,775` -> `53,126`), `plan` (`72,495` -> `72,846`) and `implement` (`77,425` -> `77,776`) rise by 351 B; `ask` (`30,031` -> `30,037`) and `verify` (`29,907` -> `29,913`) by 6 B. Every verb stays below `BASELINE`.
// NOTE: The step-back procedure (new `### Step-back procedure` section in `review-rules.md`, the `stepBack` and step-back outcome text in `toolkit.md`, the `user` outcome paragraph in `decision-frame.md`) is a new rule reached through the `recur` link and step 7. Measured with the section in place: `design` 84,165, `review` 54,841, `plan` 74,829, `implement` 79,491, `verify` 30,203; `ask` stays 30,037. Every verb stays below `BASELINE`.
// NOTE: The shared quality-bar `Fix bar` and `New-mechanism bar` lines raise `design` 84,165 -> 84,475, `review` 54,841 -> 55,151, `plan` 74,829 -> 75,139 and `implement` 79,491 -> 79,801 (+310 B each in `distinct` and `workload`); `ask` and `verify` stay unchanged. Every verb stays below `BASELINE`.
// NOTE: The graded verification claim table (new `verification` record fields and the `ledger append` rules in `toolkit.md` and the call table, the verifier brief grades and claims file, the `maintainability` quality-bar tag, and the verify guides) is re-measured against `c3262f08`. Deltas in `distinct` and `workload`: `ask` +32 (`30,037` -> `30,069`, the call-table row), `design` +250 (`84,475` -> `84,725`), `review` +80 (`55,151` -> `55,231`), `verify` +891 (`30,203` -> `31,094`), `plan` +80 (`75,139` -> `75,219`), `implement` +1,109 (`79,801` -> `80,910`). Deltas in `editableDistinct` and `editableWorkload`: `ask` +32 (`29,274` -> `29,306`), `design` +87 (`71,290` -> `71,377`), `review` -83 (`34,536` -> `34,453`), `verify` +891 (`26,597` -> `27,488`), `plan` -83 (`57,341` -> `57,258`), `implement` +946 (`62,579` -> `63,525`). Every verb stays below `BASELINE`.
// NOTE: The assignment file, spec identity, REQ gaps and concerns are re-measured against the graded claim table figures above. Deltas in `distinct` and `workload`: `ask` +7 (`30,069` -> `30,076`, the `spec?` call-table cell), `design` +80 (`84,725` -> `84,805`), `review` +55 (`55,231` -> `55,286`), `plan` +55 (`75,219` -> `75,274`; the `spec?` cell plus the 48 B audience tag that moves the quality-bar `Altitude` bullet), `verify` +2,013 (`31,094` -> `33,107`) and `implement` +2,086 (`80,910` -> `82,996`; the verify guide gains the assignment file, row ID lifecycle, gap closure, concern and warning rules after this task cut 384 B of its wording to stay below the `verify` baseline). Deltas in `editableDistinct` and `editableWorkload`: `ask` +7, `design` +32, `review` +7, `plan` +7, `verify` +2,013 and `implement` +2,038. Code review fixes change `verify` by -43 B (`33,107` -> `33,064`, editable `29,501` -> `29,458`) and `implement` by -43 B (`82,996` -> `82,953`, editable `65,563` -> `65,520`): the step-6 restore and spec warnings and the step-5 added-row check, after cutting step-2 wording (including the `checks passed` sentence that step 3 states) and claims-path wording. Every verb stays below `BASELINE`.
// NOTE: The proof section (the `report complete` summary text in `toolkit.md`, the standalone verification summary and the per-target claim-ID reuse in `verify.md`) is re-measured against the assignment-file figures above. `verify` rises +53 B (`33,064` -> `33,117`, editable `29,458` -> `29,511`) and `implement` rises +53 B (`82,953` -> `83,006`, editable `65,520` -> `65,573`) because the verify guide counts toward both; `ask`, `design`, `review` and `plan` are unchanged. Every verb stays below `BASELINE` (`verify` keeps 7 B of headroom).
// NOTE: Late-fix states (the `covers` call-table cell, the `toolkit.md` integrate, ruling and status show prose, the `implement.md` re-check and `late-fix:` disposition rules, the `verify.md` `covers` and test-edit rules, and the walkthrough template fix-line states) are re-measured against the proof section figures above. Deltas in `distinct` and `workload`: `ask` +9 (`30,076` -> `30,085`, the `, covers?` cell that adds 9 B to every verb), `design` +272 (`84,805` -> `85,077`), `review` +9 (`55,286` -> `55,295`), `verify` +3 (`33,117` -> `33,120`), `plan` +9 (`75,274` -> `75,283`) and `implement` +266 (`83,006` -> `83,272`). Deltas in `editableDistinct` and `editableWorkload` equal those deltas. A code review fix (the `implement.md` step 9 disposition sentence now applies with or without a re-check: "With or without a re-check, rule each late fix that no re-check covers") raises `design` by 19 B (`85,077` -> `85,096`, editable `71,681` -> `71,700`) and `implement` by 19 B (`83,272` -> `83,291`, editable `65,839` -> `65,858`). Every verb stays below `BASELINE` (`verify` keeps 4 B of headroom).
// NOTE: The brief record (the `record | integrate (verification-brief) | cycle, briefs` call-table cell, the `cycle` value in the verify and implement guides) is re-measured against the late-fix figures above. Deltas in `distinct` and `workload`: `ask` +60 (`30,085` -> `30,145`), `design` +101 (`85,096` -> `85,197`), `review` +60 (`55,295` -> `55,355`), `verify` +3 (`33,120` -> `33,123`), `plan` +60 (`75,283` -> `75,343`) and `implement` +44 (`83,291` -> `83,335`); editable figures move by the same deltas. The verify guide cuts `Inspect its delta.`, the brief verifier link and other wording to stay below `BASELINE` (`verify` keeps 1 B of headroom).
// NOTE: The verify guide gains the lane pointer (+87 B) and merges its two host-refusal sentences (-139 B); the conditional `verifier-lanes.md` link and the `### brief verifier` lane link add no reading bytes. Deltas in `distinct` and `workload`: `verify` -52 (`33,123` -> `33,071`) and `implement` -52 (`83,335` -> `83,283`); editable figures move by the same delta. `BASELINE` is unchanged; `verify` keeps 53 B of headroom.
// NOTE: The providers.md sentence that a launch cut off by its toolkit process is recorded as its own row when a rerun resumes it (+143 B with its separator; `providers.md` is read whole through `SKILL.md`) raises `ask` `30,145` -> `30,288` in `distinct` and `workload`, and `29,382` -> `29,525` in `editableDistinct` and `editableWorkload`. `BASELINE` is unchanged; `ask` keeps 66 B of headroom.
// NOTE: Merge-back delivery (the generated call-table rows for the sync, withdraw and delivery records and the `--message` option, the `implement.md` step 11 delivery and sync procedure, the `review-rules.md` sync-merge paragraph, the design guide's removed delivery call, and the `decision-frame.md` cut of its `Use the four-part format` line) is re-measured against the lane figures above. The generated rows add 217 B to every verb. Figures now: `ask` 30,301, `design` 87,189, `review` 55,812, `verify` 33,219, `plan` 75,731, `implement` 85,508 (`distinct` and `workload`; editable figures in the pin). `verify` rises above its old `BASELINE` by 95 B (editable 57 B), so `BASELINE.verify` is raised to the measured figures with its own NOTE in `scripts/path-bytes.ts`; every other verb stays below `BASELINE`. Merged with the `providers.md` sentence above, `ask` is 30,444 (editable 29,681), 90 B above its old `BASELINE`, which is raised with its own NOTE. The `design` and `implement` figures include 220 B for the step 11 rule to regenerate a conflicted `[GENERATED]` path and to run the lite review for a hand-edited one.
// NOTE: The `brief orchestrator` call-table row and the `--host` list in `SKILL.md` add about 150 B to every verb's reading. `ask` adds 207 B with the `providers.md` sentence that names the action; `design` adds 166 B, its template read replaced by the action section. Figures are measured after that change and keep no headroom.
const CONSOLIDATED_READING: Record<PathName, Figures> = {
  ask: {
    distinct: 30_651,
    workload: 30_651,
    editableDistinct: 29_888,
    editableWorkload: 29_888,
  },
  design: {
    distinct: 87_355,
    workload: 87_355,
    editableDistinct: 73_959,
    editableWorkload: 73_959,
  },
  review: {
    distinct: 55_962,
    workload: 55_962,
    editableDistinct: 35_136,
    editableWorkload: 35_136,
  },
  verify: {
    distinct: 33_369,
    workload: 33_369,
    editableDistinct: 29_763,
    editableWorkload: 29_763,
  },
  plan: {
    distinct: 75_881,
    workload: 75_881,
    editableDistinct: 57_872,
    editableWorkload: 57_872,
  },
  implement: {
    distinct: 85_658,
    workload: 85_658,
    editableDistinct: 68_225,
    editableWorkload: 68_225,
  },
};

test("combined actions keep implement reading below the baseline and grow no verb", () => {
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

  assert.ok(
    result.implement.workload < BASELINE.implement.workload,
    "implement workload stays below the baseline"
  );
});

const withoutLand = (rel: string) =>
  rel === "references/toolkit.md"
    ? toolkit.replace(/### worktree land\n[\s\S]*?(?=\n### )/u, "")
    : readFile(rel);

test("path bytes check baseline skips a call section that the pinned baseline predates", () => {
  assert.ok(
    !withoutLand("references/toolkit.md").includes("### worktree land")
  );

  const git = (args: string[]) =>
    args[0] === "rev-parse"
      ? "ok"
      : withoutLand(defined(defined(args[1]).split(":skills/dispatch/")[1]));

  assert.equal(
    main(
      ["--check-baseline"],
      git,
      measure(withoutLand, "preload", MANIFEST, true)
    ),
    0
  );
});
