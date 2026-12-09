// Design parse + lint + governed text. Increment selection by
// graph priority belongs to the design machine, not here.

import {
  SPEC_PIN_VALUE,
  boxValues,
  documentTitle,
  governedText,
  hasBehaviour,
  isFillerNote,
  linter,
  lintDocumentShell,
  RESOLUTION_HEADING,
} from "./document-lint.ts";
import { INCREMENT_ID_SOURCE, namesIncrement, REQ_ID_SOURCE } from "./ids.ts";
import {
  sectionRanges,
  splitRow,
  structuralLines,
} from "./markdown-structure.ts";
import type { StructuralLine } from "./markdown-structure.ts";
import type { DesignIncrement, LintDefect, ParsedDesign } from "./types.ts";

const REQUIREMENT_REF = new RegExp(String.raw`\b${REQ_ID_SOURCE}\b`, "gu");

// NOTE: every design code blocks except these presentation notices, so a bad design is withheld.
const lint = linter({
  "missing-section": "defect",
  "missing-requirement-ref": "defect",
  "missing-increment-details": "defect",
  "missing-increment-field": "defect",
  "missing-summary-box": "defect",
  "summary-label": "defect",
  "graph-header": "defect",
  "invalid-priority": "defect",
  "duplicate-id": "defect",
  "missing-increments": "defect",
  "invalid-id-sequence": "defect",
  "invalid-priority-order": "defect",
  "missing-prerequisite": "defect",
  cycle: "defect",
  "unknown-requirement": "defect",
  "unsatisfied-requirement": "defect",
  "increment-behaviour": "warning",
  "section-order": "warning",
  "long-paragraph": "warning",
  "filler-note": "warning",
  "diagram-missing-summary": "warning",
});

const BOX_LABELS = ["Parent", "Decide", "Risk", "Increments"];

/** The design's required `##` sections in template order. */
const DESIGN_HEADINGS = {
  glance: "## At a Glance",
  approach: "## Approach",
  architecture: "## Architecture & Boundaries",
  decisions: "## Alternatives & Decisions",
  risks: "## Risks, Security & Operations",
  graph: "## Increment Dependency Graph",
  details: "## Increment Details",
  integration: "## Final Integration",
} as const;

const DESIGN_SCHEMA = {
  sectionOrder: [...Object.values(DESIGN_HEADINGS), RESOLUTION_HEADING],
  lint,
};

const GRAPH_COLUMNS = ["ID", "Priority", "Summary", "Prerequisites", "Paths"];

// NOTE: visible behaviour bullets above `<details>` are the single home for an increment's outcome and observable behaviour.
const INCREMENT_FIELDS = [
  "Scope",
  "Non-scope",
  "Affected contracts",
  "Validation",
  "Rollback boundary",
  "Parallel safety",
];

const sectionBody = (lines: readonly StructuralLine[], heading: string) => {
  const [range] = sectionRanges(lines, heading);

  return range ? lines.slice(range.start + 1, range.end) : null;
};

// SECTION: Graph

/** Splits on commas outside `{}` so a brace group such as `a/{b,c}` stays one pattern. */
const splitTopLevel = (value: string) => {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;

  for (let index = 0; index < value.length; index += 1) {
    const char = value.charAt(index);

    if (char === "{") {
      depth += 1;
    } else if (char === "}") {
      depth = Math.max(0, depth - 1);
    } else if (char === "," && depth === 0) {
      parts.push(value.slice(start, index));
      start = index + 1;
    }
  }

  parts.push(value.slice(start));

  return parts;
};

const GRAPH_ROW = new RegExp(
  String.raw`^\|\s*${INCREMENT_ID_SOURCE}\s*\|`,
  "u"
);

const GRAPH_PRIORITY = new RegExp(
  String.raw`^\|\s*${INCREMENT_ID_SOURCE}\s*\|\s*(?<cap1>\d+)\s*\|`,
  "u"
);

const DETAIL_HEADING = new RegExp(
  String.raw`^###\s+(?<cap1>${INCREMENT_ID_SOURCE})\b`,
  "u"
);

/** The graph header must name GRAPH_COLUMNS in order, so no column is read from the wrong cell. */
const graphHeaderDefects = (header: { text: string; line: number } | null) =>
  splitRow(header?.text ?? "").join("|") === GRAPH_COLUMNS.join("|")
    ? []
    : [
        lint(
          "graph-header",
          header?.line ?? null,
          `Increment Dependency Graph columns must be ${GRAPH_COLUMNS.join(", ")} in that order.`
        ),
      ];

/** `| I<nn> | <priority> | <summary> | <prerequisites> | <paths> |` rows of the graph section only. */
export const parseIncrementGraph = (lines: readonly StructuralLine[]) => {
  const defects: LintDefect[] = [];
  const increments: DesignIncrement[] = [];
  const ids = new Set<string>();
  let header: { text: string; line: number } | null = null;

  for (const { text, line } of sectionBody(lines, DESIGN_HEADINGS.graph) ??
    []) {
    if (!GRAPH_ROW.test(text)) {
      if (header === null && text.trimStart().startsWith("|")) {
        header = { text, line };
      }

      continue;
    }

    const columns = splitRow(text);
    const id = columns[0] ?? "";
    const priority = Number(GRAPH_PRIORITY.exec(text)?.[1]);

    if (Number.isNaN(priority)) {
      defects.push(
        lint(
          "invalid-priority",
          line,
          `Increment ${id} needs an integer priority.`
        )
      );
      continue;
    }

    if (ids.has(id)) {
      defects.push(
        lint("duplicate-id", line, `Increment ${id} appears more than once.`)
      );
    }

    ids.add(id);

    const prerequisites = (columns[3] ?? "")
      .split(",")
      .map((item) => item.trim())
      .filter((item) => item !== "" && item !== "none");

    const paths = columns
      .slice(4)
      .flatMap((column) => splitTopLevel(column))
      .map((item) => item.replaceAll("`", "").trim())
      .filter(Boolean);

    increments.push({
      id,
      priority,
      summary: columns[2] ?? "",
      behaviour: [],
      prerequisites,
      paths,
    });
  }

  if (increments.length) {
    defects.push(...graphHeaderDefects(header));
  } else {
    defects.push(
      lint(
        "missing-increments",
        null,
        "Increment Dependency Graph requires at least one I<nn> row."
      )
    );
  }

  const sequence = increments
    .map((row) => Number(row.id.slice(1)))
    .toSorted((a, b) => a - b);

  if (sequence.some((number, index) => number !== index + 1)) {
    defects.push(
      lint(
        "invalid-id-sequence",
        null,
        "Increment IDs must run I01, I02, … without gaps."
      )
    );
  }

  const priorities = increments
    .map((row) => row.priority)
    .toSorted((a, b) => a - b);

  if (
    new Set(priorities).size !== priorities.length ||
    priorities.some((priority, index) => priority !== index + 1)
  ) {
    defects.push(
      lint(
        "invalid-priority-order",
        null,
        "Increment priorities must be unique and run 1..n."
      )
    );
  }

  const edges = new Map(increments.map((row) => [row.id, row.prerequisites]));

  for (const row of increments) {
    for (const prerequisite of row.prerequisites) {
      if (!ids.has(prerequisite)) {
        defects.push(
          lint(
            "missing-prerequisite",
            null,
            `Increment ${row.id} names unknown prerequisite ${prerequisite}.`
          )
        );
      }
    }
  }

  const visiting = new Set<string>();
  const visited = new Set<string>();

  const visit = (id: string) => {
    if (visiting.has(id)) {
      defects.push(
        lint("cycle", null, `Increment ${id} is part of a prerequisite cycle.`)
      );

      return;
    }

    if (visited.has(id) || !edges.has(id)) {
      return;
    }

    visiting.add(id);

    for (const dependency of edges.get(id) ?? []) {
      visit(dependency);
    }

    visiting.delete(id);
    visited.add(id);
  };

  for (const row of increments) {
    visit(row.id);
  }

  return { increments, defects };
};

// SECTION: Details and status

interface IncrementBlock {
  line: number;
  behaviour: string[];
  fields: StructuralLine[];
}

const incrementDetails = (lines: readonly StructuralLine[]) => {
  const blocks = new Map<string, IncrementBlock>();
  let current: IncrementBlock | null = null;
  let afterDetails = false;

  for (const entry of sectionBody(lines, DESIGN_HEADINGS.details) ?? []) {
    const heading = DETAIL_HEADING.exec(entry.text)?.[1];

    if (heading !== undefined) {
      current = { line: entry.line, behaviour: [], fields: [] };
      blocks.set(heading, current);
      afterDetails = false;
      continue;
    }

    if (!current) {
      continue;
    }

    if (entry.fenced) {
      continue;
    }

    if (entry.text.trim() === "<details>") {
      afterDetails = true;
      continue;
    }

    const text = entry.text.trim();

    if (afterDetails) {
      if (
        text === "</details>" ||
        text.startsWith("<summary>") ||
        text === "</summary>"
      ) {
        continue;
      }

      current.fields.push(entry);
      continue;
    }

    const bullet = /^ {0,3}[-*+]\s+(?<cap1>.+)$/u.exec(entry.text)?.[1]?.trim();

    if (bullet === undefined || bullet === "") {
      continue;
    }

    current.behaviour.push(bullet);
  }

  return blocks;
};

// SECTION: Public API

export const detailField = (
  details: Record<string, string> | undefined,
  field: string
) =>
  Object.entries(details ?? {}).find(
    ([k]) => k.toLowerCase() === field.toLowerCase()
  )?.[1] ?? "";

const incrementCountNote = (value: string, count: number) => {
  if (!/^[1-9]\d*$/u.test(value)) {
    return `Summary Increments value "${value}" must be a positive integer.`;
  }

  return Number(value) === count
    ? null
    : `Summary Increments ${value} must equal the graph increment count ${count}.`;
};

const detailFields = (
  block: IncrementBlock,
  id: string,
  defects: LintDefect[]
) => {
  const fields: Record<string, string> = {};

  for (const { text, line } of block.fields) {
    const match = /^\s*[-*]\s+(?<cap1>[^:]+):\s*(?<cap2>.*)$/u.exec(text);

    if (match?.[1] === undefined || match[1] === "") {
      continue;
    }

    const value = (match[2] ?? "").trim();

    fields[match[1].trim()] = value;

    if (value !== "" && isFillerNote(value)) {
      defects.push(
        lint(
          "filler-note",
          line,
          `Increment ${id} field "${text.trim()}" is filler.`
        )
      );
    }
  }

  return fields;
};

/** Parses and lints a design; any defect-severity diagnostic fails the parse and withholds the design. */
export const parseDesign = (source: string) => {
  const lines = structuralLines(source);
  const defects: LintDefect[] = [];

  for (const heading of Object.values(DESIGN_HEADINGS)) {
    if (!sectionRanges(lines, heading).length) {
      defects.push(
        lint("missing-section", null, `Design requires ${heading}.`)
      );
    }
  }

  const approach = (sectionBody(lines, DESIGN_HEADINGS.approach) ?? [])
    .map((entry) => entry.text)
    .join("\n");

  const approachRequirements = [...new Set(approach.match(REQUIREMENT_REF))];

  if (!approachRequirements.length) {
    defects.push(
      lint(
        "missing-requirement-ref",
        null,
        "## Approach requires a REQ-<n> reference."
      )
    );
  }

  const graph = parseIncrementGraph(lines);
  const blocks = incrementDetails(lines);
  const details: Record<string, Record<string, string>> = {};

  for (const { id } of graph.increments) {
    const block = blocks.get(id);

    if (!block) {
      defects.push(
        lint(
          "missing-increment-details",
          null,
          `Increment ${id} needs a ### ${id} block under Increment Details.`
        )
      );
      continue;
    }

    const { behaviour } = block;

    if (!hasBehaviour(behaviour)) {
      defects.push(
        lint(
          "increment-behaviour",
          block.line,
          `Increment ${id} needs a behavioural bullet before its details.`
        )
      );
    }

    const fields = detailFields(block, id, defects);

    for (const field of INCREMENT_FIELDS) {
      const found = Object.entries(fields).some(
        ([name, value]) =>
          name.toLowerCase() === field.toLowerCase() && value !== ""
      );

      if (!found) {
        defects.push(
          lint(
            "missing-increment-field",
            null,
            `Increment ${id} requires "- ${field}: <value>".`
          )
        );
      }
    }

    details[id] = fields;
  }

  const count = graph.increments.length;

  defects.push(...graph.defects);

  const { defects: blocking, warnings } = lintDocumentShell(
    source,
    lines,
    {
      ...DESIGN_SCHEMA,
      box: {
        labels: BOX_LABELS,
        rules: {
          Parent: SPEC_PIN_VALUE,
          Increments: (value: string) => incrementCountNote(value, count),
        },
      },
    },
    defects
  );

  if (blocking.length) {
    return { ok: false as const, defects: blocking, warnings };
  }

  const designIncrements = graph.increments.map((increment) => ({
    ...increment,
    behaviour: blocks.get(increment.id)?.behaviour ?? [],
  }));

  return {
    ok: true as const,
    warnings,
    design: {
      approachRequirements,
      title: documentTitle(source),
      box: boxValues(source),
      increments: designIncrements,
      details,
      governedText: governedText(source),
    },
  };
};

export const validateApproachRequirements = (
  design: ParsedDesign,
  reqIds: readonly string[]
) => {
  const known = new Set(reqIds);
  const cited = new Set(design.approachRequirements);

  return [
    ...[...cited].flatMap((id) =>
      known.has(id)
        ? []
        : [
            lint(
              "unknown-requirement",
              null,
              `Approach cites unknown requirement ${id}.`
            ),
          ]
    ),
    ...[...known].flatMap((id) =>
      cited.has(id)
        ? []
        : [
            lint(
              "unsatisfied-requirement",
              null,
              `Requirement ${id} is not cited by ## Approach.`
            ),
          ]
    ),
  ];
};

// SECTION: Increment scope

// Approach bullets read `REQ-<n> → <strategy> in `I01`` or `... in `I01`–`I04``; the arrow splits owned REQs from the increment refs.
const approachBullets = (source: string) => {
  const bullets: string[] = [];

  for (const { text } of sectionBody(
    structuralLines(source),
    DESIGN_HEADINGS.approach
  ) ?? []) {
    if (/^ {0,3}[-*+]\s+/u.test(text)) {
      bullets.push(text.replace(/^ {0,3}[-*+]\s+/u, ""));
    } else if (bullets.length && text.trim() !== "") {
      bullets[bullets.length - 1] += ` ${text.trim()}`;
    }
  }

  return bullets;
};

/** REQs scoped to one increment: bullets whose increment refs (single `I01` or range `I01`–`I04`) include it, unioned with the increment's `Scope` REQ refs. */
export const incrementRequirements = (
  design: Pick<ParsedDesign, "details" | "governedText">,
  id: string
) => {
  const scoped = new Set<string>();

  for (const bullet of approachBullets(design.governedText)) {
    const [owned = "", ...rest] = bullet.split("→");
    const refs = rest.length ? rest.join("→") : owned;

    if (namesIncrement(refs, id)) {
      for (const req of owned.match(REQUIREMENT_REF) ?? []) {
        scoped.add(req);
      }
    }
  }

  for (const req of detailField(design.details[id], "Scope").match(
    REQUIREMENT_REF
  ) ?? []) {
    scoped.add(req);
  }

  return [...scoped].toSorted(
    (a, b) => Number(a.slice(4)) - Number(b.slice(4))
  );
};

/** The design row and scoped REQs of one increment; `problem` finishes "Governing design <path> ...". Plan lint and the verification scope share it. */
export const resolveIncrement = (designText: string, increment: string) => {
  const design = parseDesign(designText);

  const row = design.ok
    ? design.design.increments.find((entry) => entry.id === increment)
    : undefined;

  if (!design.ok || !row) {
    return {
      problem: design.ok
        ? `has no increment ${increment}`
        : "has blocking defects",
    };
  }

  return {
    design: design.design,
    row,
    reqs: incrementRequirements(design.design, increment),
  };
};

// SECTION: Parallel safety

const INCREMENT_IN = new RegExp(String.raw`\b${INCREMENT_ID_SOURCE}\b`, "iu");

const SPELLED_RANGE = new RegExp(
  String.raw`(?<cap1>\b${INCREMENT_ID_SOURCE})\s*(?:\s(?:to|through)\s|[\u2010-\u2012])\s*(?<cap2>${INCREMENT_ID_SOURCE}\b)`,
  "giu"
);

/** The `Parallel safety` text that clauses and ids are read from: parenthetical spans go first (an unclosed `(` removes nothing); backticked spans without an id go next, so a file name never ends a clause; ids take one case; `to`, `through` and U+2010–U+2012 between two ids become the range dash. */
const safetyText = (field: string) => {
  let text = field;

  for (let next = ""; next !== text;) {
    next = text;
    text = text.replaceAll(/\([^()]*\)/gu, " ");
  }

  return text
    .replaceAll(/`[^`]*`/gu, (span) => (INCREMENT_IN.test(span) ? span : " "))
    .replaceAll("`", "")
    .replaceAll(/\bi(?=\d{2,}\b)/gu, "I")
    .replaceAll(SPELLED_RANGE, "$1–$2");
};

/** The text of each `unsafe` clause of a `Parallel safety` field. A clause runs to the next `;` or word `safe` or `unaffected`, never to `.`, so an abbreviation cannot hide a later id. */
const unsafeClauses = (field: string) =>
  [
    ...safetyText(field).matchAll(
      /\bunsafe\b(?<cap1>[^;]*?)(?=;|\bsafe\b|\bunaffected\b|$)/giu
    ),
  ].map((match) => match[1] ?? "");

/** Increment ids that the `unsafe` clauses of a `Parallel safety` field name. */
export const unsafeNamedIncrements = (field: string, ids: readonly string[]) =>
  new Set(
    ids.filter((id) =>
      unsafeClauses(field).some((clause) => namesIncrement(clause, id))
    )
  );

export const startsSafe = (field: string) => /^\s*safe\b/iu.test(field);

/** The `others` that cannot run beside `id`: either field names the other in an unsafe clause, holds an unsafe clause that names no increment, or names none and is not safe. An increment is never incompatible with itself. */
export const incompatibleIncrements = (
  design: Pick<ParsedDesign, "increments" | "details">,
  id: string,
  others: readonly string[]
) => {
  const ids = design.increments.map((row) => row.id);

  const profile = (target: string) => {
    const field = detailField(design.details[target], "Parallel safety");
    const named = unsafeNamedIncrements(field, ids);

    return {
      named,
      open:
        unsafeClauses(field).some(
          (clause) => !ids.some((other) => namesIncrement(clause, other))
        ) ||
        (named.size === 0 && !startsSafe(field)),
    };
  };

  const mine = profile(id);

  return others.filter((other) => {
    const theirs = profile(other);

    return (
      other !== id &&
      (mine.open ||
        theirs.open ||
        mine.named.has(other) ||
        theirs.named.has(id))
    );
  });
};
