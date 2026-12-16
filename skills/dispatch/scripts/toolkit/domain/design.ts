// Design parse + lint + governed text. Increment selection by
// graph row order belongs to the design machine, not here.

import {
  CODE_SPAN,
  SPEC_PIN_VALUE,
  boxValues,
  documentTitle,
  governedText,
  hasBehaviour,
  linter,
  lintDocumentShell,
  RESOLUTION_HEADING,
} from "./document-lint.ts";
import { INCREMENT_ID_SOURCE, namesIncrement, REQ_ID_SOURCE } from "./ids.ts";
import {
  isDetailOpen,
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
  "duplicate-id": "defect",
  "missing-increments": "defect",
  "invalid-id-sequence": "defect",
  "missing-prerequisite": "defect",
  cycle: "defect",
  "unknown-requirement": "defect",
  "unsatisfied-requirement": "defect",
  "unmapped-increment": "defect",
  "parallel-contract": "defect",
  "missing-boundary-tokens": "defect",
  "increment-behaviour": "warning",
  "section-order": "warning",
  "unfolded-section": "warning",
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

const GRAPH_COLUMNS = ["ID", "Summary", "Prerequisites", "Paths"];

// NOTE: visible behaviour bullets above `<details>` are the single home for an increment's outcome and observable behaviour.
const INCREMENT_FIELDS = [
  "Scope",
  "Non-scope",
  "Affected contracts",
  "Validation",
  "Rollback boundary",
  "Parallel with",
  "Conflicts with",
];

/** Contract keys of an increment; `Grounding leads` is optional. */
const CONTRACT_KEYS = new Set(
  [...INCREMENT_FIELDS, "Grounding leads"].map((field) => field.toLowerCase())
);

const AD_HEADING = /^###\s+AD-\d+\b/u;
const AD_VISIBLE_BULLET = /^[-*+]\s+(?:\*\*)?(?:Decision|Rationale)\b/iu;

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

const DETAIL_HEADING = new RegExp(
  String.raw`^###\s+(?<cap1>${INCREMENT_ID_SOURCE})\b`,
  "u"
);

/** The graph header must name GRAPH_COLUMNS in order, so no column is read from the wrong cell. */
const graphHeaderDefects = (header: { text: string; line: number } | null) => {
  const cells = splitRow(header?.text ?? "");

  const removed = cells.includes("Priority")
    ? " The Priority column is removed: delete it and each row's priority cell; row order sets scheduling."
    : "";

  return cells.join("|") === GRAPH_COLUMNS.join("|")
    ? []
    : [
        lint(
          "graph-header",
          header?.line ?? null,
          `Increment Dependency Graph columns must be ${GRAPH_COLUMNS.join(", ")} in that order.${removed}`
        ),
      ];
};

/** `| I<nn> | <summary> | <prerequisites> | <paths> |` rows of the graph section only; row order is the scheduling order. */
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

    if (ids.has(id)) {
      defects.push(
        lint("duplicate-id", line, `Increment ${id} appears more than once.`)
      );
    }

    ids.add(id);

    const prerequisites = (columns[2] ?? "")
      .split(",")
      .map((item) => item.trim())
      .filter((item) => item !== "" && item !== "none");

    const paths = columns
      .slice(3)
      .flatMap((column) => splitTopLevel(column))
      .map((item) => item.replaceAll("`", "").trim())
      .filter(Boolean);

    increments.push({
      id,
      summary: columns[1] ?? "",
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
  /** A contract field written outside the `<details>` fold. */
  loose: boolean;
}

const incrementDetails = (lines: readonly StructuralLine[]) => {
  const blocks = new Map<string, IncrementBlock>();
  let current: IncrementBlock | null = null;
  let afterDetails = false;

  for (const entry of sectionBody(lines, DESIGN_HEADINGS.details) ?? []) {
    const heading = DETAIL_HEADING.exec(entry.text)?.[1];

    if (heading !== undefined) {
      current = { line: entry.line, behaviour: [], fields: [], loose: false };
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

    if (isDetailOpen(entry.text)) {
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

    if (
      CONTRACT_KEYS.has(
        /^(?<cap1>[^:]+):/u.exec(bullet)?.[1]?.trim().toLowerCase() ?? ""
      )
    ) {
      current.fields.push(entry);
      current.loose = true;
      continue;
    }

    current.behaviour.push(bullet);
  }

  return blocks;
};

/** Each `### AD-<n>` block folds its trade-offs and rejected alternatives; visible `Decision` and `Rationale` bullets alone need no fold. */
const unfoldedDecisions = (lines: readonly StructuralLine[]) => {
  const warnings: LintDefect[] = [];
  const body = sectionBody(lines, DESIGN_HEADINGS.decisions) ?? [];

  for (const [index, entry] of body.entries()) {
    if (!AD_HEADING.test(entry.text)) {
      continue;
    }

    const next = body.findIndex(
      (later, laterIndex) => laterIndex > index && /^###\s/u.test(later.text)
    );

    const block = body.slice(index + 1, next === -1 ? undefined : next);

    if (
      !block.some(({ text }) => isDetailOpen(text)) &&
      block.some(
        ({ text }) => text.trim() !== "" && !AD_VISIBLE_BULLET.test(text.trim())
      )
    ) {
      warnings.push(
        lint(
          "unfolded-section",
          entry.line,
          `${entry.text.trim()} omits a <details> fold for its trade-offs and rejected alternatives.`
        )
      );
    }
  }

  return warnings;
};

// SECTION: Public API

export const detailField = (
  details: Record<string, string> | undefined,
  field: string
) =>
  Object.entries(details ?? {}).find(
    ([k]) => k.toLowerCase() === field.toLowerCase()
  )?.[1] ?? "";

/** Backticked spans of a detail field, trimmed: the contract tokens a design-bound plan must restate. */
export const detailSpans = (
  details: Record<string, string> | undefined,
  field: string
) =>
  [...detailField(details, field).matchAll(CODE_SPAN)].flatMap((match) => {
    const span = (match[2] ?? "").trim();

    return span === "" ? [] : [span];
  });

const incrementCountNote = (value: string, count: number) => {
  if (!/^[1-9]\d*$/u.test(value)) {
    return `Summary Increments value "${value}" must be a positive integer.`;
  }

  return Number(value) === count
    ? null
    : `Summary Increments ${value} must equal the graph increment count ${count}.`;
};

const detailFields = (block: IncrementBlock) => {
  const fields: Record<string, string> = {};

  for (const { text } of block.fields) {
    const match = /^\s*[-*]\s+(?<cap1>[^:]+):\s*(?<cap2>.*)$/u.exec(text);

    if (match?.[1] === undefined || match[1] === "") {
      continue;
    }

    fields[match[1].trim()] = (match[2] ?? "").trim();
  }

  return fields;
};

/** A restored or changed contract is a backticked token, so a plan can match it structurally; `Affected contracts: none` needs none. */
const boundaryTokenDefects = (id: string, fields: Record<string, string>) =>
  ["Rollback boundary", "Affected contracts"].flatMap((field) => {
    const value = detailField(fields, field);

    return value === "" ||
      (field === "Affected contracts" && /^none\.?$/iu.test(value)) ||
      detailSpans(fields, field).length > 0
      ? []
      : [
          lint(
            "missing-boundary-tokens",
            null,
            `Increment ${id} "${field}" holds no backticked contract; put each restored or changed contract in backticks.`
          ),
        ];
  });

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

    const fields = detailFields(block);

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

    if (block.loose) {
      defects.push(
        lint(
          "unfolded-section",
          block.line,
          `Increment ${id} contract fields sit outside a <details> fold.`
        )
      );
    }

    defects.push(...boundaryTokenDefects(id, fields));
    details[id] = fields;
  }

  defects.push(...unfoldedDecisions(lines));

  const count = graph.increments.length;

  defects.push(
    ...graph.defects,
    ...parallelDefects(
      graph.increments.map((row) => row.id),
      details
    )
  );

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

/** Each increment must map to a REQ, so its child plan can resolve scoped requirements. */
export const validateIncrementRequirements = (
  design: Pick<ParsedDesign, "increments" | "details" | "governedText">
) =>
  design.increments
    .filter(({ id }) => incrementRequirements(design, id).length === 0)
    .map(({ id }) =>
      lint(
        "unmapped-increment",
        null,
        `Increment ${id} maps to no REQ: cite it in a "REQ-<n> → ... ${id}" ## Approach bullet or name a REQ in its Scope.`
      )
    );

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

// SECTION: Parallel contract

const BARE_ID = new RegExp(String.raw`^${INCREMENT_ID_SOURCE}$`, "u");

interface Relation {
  all: boolean;
  ids: readonly string[];
}

/** `all` (only where `allowAll`), `none` or bare comma-separated IDs; anything else is null. */
const parseRelation = (value: string, allowAll: boolean): Relation | null => {
  const text = value.trim();

  if (text === "none" || (allowAll && text === "all")) {
    return { all: text === "all", ids: [] };
  }

  const ids = text.split(",").map((id) => id.trim());

  return ids.every((id) => BARE_ID.test(id)) ? { all: false, ids } : null;
};

interface Relations {
  joins: Relation;
  conflicts: Relation;
}

/** An increment's two relations; null while either field is missing or unreadable. */
const relationsOf = (fields: Record<string, string> | undefined) => {
  const joins = parseRelation(detailField(fields, "Parallel with"), true);
  const conflicts = parseRelation(detailField(fields, "Conflicts with"), false);

  return joins === null || conflicts === null ? null : { joins, conflicts };
};

/** Faults inside one increment's readable relations: unknown or own IDs, `all` beside conflicts, an ID in both fields. */
const incrementMessages = (
  id: string,
  { joins, conflicts }: Relations,
  ids: readonly string[]
) => [
  ...(
    [
      ["Parallel with", joins],
      ["Conflicts with", conflicts],
    ] as const
  ).flatMap(([field, relation]) =>
    relation.ids
      .filter((named) => named === id || !ids.includes(named))
      .map((named) =>
        named === id
          ? `Increment ${id} "${field}" names itself.`
          : `Increment ${id} "${field}" names unknown increment ${named}.`
      )
  ),
  ...(joins.all && conflicts.ids.length > 0
    ? [`Increment ${id} holds "Parallel with: all" beside conflicts.`]
    : []),
  ...conflicts.ids
    .filter((named) => joins.ids.includes(named))
    .map(
      (named) =>
        `Increment ${id} names ${named} in both "Parallel with" and "Conflicts with".`
    ),
];

/** Each pair must agree: both list each other in `Conflicts with` or neither does, and both admit each other in `Parallel with` or neither does. */
const pairMessages = (
  ids: readonly string[],
  pairs: ReadonlyMap<string, Relations>
) => {
  const joins = (from: string, to: string) =>
    pairs.get(from)?.joins.all === true ||
    pairs.get(from)?.joins.ids.includes(to) === true;

  const conflicts = (from: string, to: string) =>
    pairs.get(from)?.conflicts.ids.includes(to) === true;

  return ids.flatMap((left, index) =>
    ids.slice(index + 1).flatMap((right) => {
      const pair = `Increments ${left} and ${right}`;

      if (!pairs.has(left) || !pairs.has(right)) {
        return [];
      }

      if (conflicts(left, right) !== conflicts(right, left)) {
        return [
          `${pair} disagree: only one lists the other in "Conflicts with".`,
        ];
      }

      return joins(left, right) === joins(right, left)
        ? []
        : [`${pair} disagree: only one lists the other in "Parallel with".`];
    })
  );
};

/** Whole-design check of the `Parallel with` and `Conflicts with` fields; a missing field already reports `missing-increment-field`. */
const parallelDefects = (
  ids: readonly string[],
  details: Readonly<Record<string, Record<string, string>>>
) => {
  const pairs = new Map<string, Relations>();
  const messages: string[] = [];

  for (const id of ids) {
    const fields = details[id];

    for (const [field, allowAll] of [
      ["Parallel with", true],
      ["Conflicts with", false],
    ] as const) {
      const value = detailField(fields, field);

      if (value !== "" && parseRelation(value, allowAll) === null) {
        messages.push(
          `Increment ${id} "${field}" must be ${allowAll ? "all, none" : "none"} or bare comma-separated increment IDs, found "${value}".`
        );
      }
    }

    const relations = relationsOf(fields);

    if (relations !== null) {
      pairs.set(id, relations);
      messages.push(...incrementMessages(id, relations, ids));
    }
  }

  return [...messages, ...pairMessages(ids, pairs)].map((message) =>
    lint("parallel-contract", null, message)
  );
};

/** The `others` that cannot run beside `id`: the pair is compatible only when each side admits the other through `Parallel with` (or `all`) and neither lists the other in `Conflicts with`. A field that cannot be read makes the pair incompatible; an increment is never incompatible with itself. */
export const incompatibleIncrements = (
  design: Pick<ParsedDesign, "increments" | "details">,
  id: string,
  others: readonly string[]
) => {
  const admits = (from: string, to: string) => {
    const relations = relationsOf(design.details[from]);

    return (
      relations !== null &&
      !relations.conflicts.ids.includes(to) &&
      (relations.joins.all || relations.joins.ids.includes(to))
    );
  };

  return others.filter(
    (other) => other !== id && !(admits(id, other) && admits(other, id))
  );
};
