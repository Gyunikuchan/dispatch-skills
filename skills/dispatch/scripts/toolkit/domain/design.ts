// Design parse + lint + governed text. Increment selection by
// graph row order belongs to the design machine, not here.

import {
  CODE_SPAN,
  SPEC_PIN_VALUE,
  hasBehaviour,
  labelledValues,
  linter,
  lintDocumentShell,
  RESOLUTION_HEADING,
} from "./document-lint.ts";
import type { LintDefect } from "./document-lint.ts";
import {
  INCREMENT_ID_SOURCE,
  isIncrementId,
  namesIncrement,
  REQ_ID_SOURCE,
} from "./ids.ts";
import {
  isDetailOpen,
  sectionRanges,
  splitRow,
  structuralLines,
} from "./markdown-structure.ts";
import type { StructuralLine } from "./markdown-structure.ts";
import { prerequisiteGraph } from "./prerequisite-graph.ts";
import type { DesignIncrement, ParsedDesign } from "./types.ts";

const REQUIREMENT_REF = new RegExp(String.raw`\b${REQ_ID_SOURCE}\b`, "gu");

const requirementRefs = (text: string): readonly string[] =>
  text.match(REQUIREMENT_REF) ?? [];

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
];

/** Contract fields of an increment; the relation fields and `Grounding leads` are optional, and an omitted relation reads as `none`. */
const CONTRACT_FIELDS = [
  ...INCREMENT_FIELDS,
  "Parallel with",
  "Conflicts with",
  "Grounding leads",
];

const CONTRACT_KEYS = new Set(
  CONTRACT_FIELDS.map((field) => field.toLowerCase())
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

type GraphRow = Pick<
  DesignIncrement,
  "id" | "summary" | "prerequisites" | "paths"
>;

/** `| I<nn> | <summary> | <prerequisites> | <paths> |` rows of the graph section only; row order is the scheduling order. */
const parseIncrementGraph = (lines: readonly StructuralLine[]) => {
  const defects: LintDefect[] = [];
  const rows: GraphRow[] = [];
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

    rows.push({ id, summary: columns[1] ?? "", prerequisites, paths });
  }

  if (rows.length) {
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

  const sequence = rows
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

  for (const row of rows) {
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

  const { cycles } = prerequisiteGraph(
    new Map(rows.map((row) => [row.id, row.prerequisites]))
  );

  for (const id of cycles) {
    defects.push(
      lint("cycle", null, `Increment ${id} is part of a prerequisite cycle.`)
    );
  }

  return { rows, defects };
};

// SECTION: Details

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

    if (!current || entry.fenced) {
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

// SECTION: Increment requirements

/** The Approach bullets `REQ-<n> → <strategy> in `I01`` or `... in `I01`–`I04``: the REQs before the arrow and the increment refs after it. */
const approachMappings = (lines: readonly StructuralLine[]) => {
  const bullets: string[] = [];

  for (const { text } of sectionBody(lines, DESIGN_HEADINGS.approach) ?? []) {
    if (/^ {0,3}[-*+]\s+/u.test(text)) {
      bullets.push(text.replace(/^ {0,3}[-*+]\s+/u, ""));
    } else if (bullets.length && text.trim() !== "") {
      bullets[bullets.length - 1] += ` ${text.trim()}`;
    }
  }

  return bullets.map((bullet) => {
    const [owned = "", ...rest] = bullet.split("→");

    return {
      requirements: requirementRefs(owned),
      refs: rest.length ? rest.join("→") : owned,
    };
  });
};

// SECTION: Parallel contract

/** Bare comma-separated IDs; `none` or an omitted value names none, and anything else is null. */
const relationIds = (value = "") => {
  if (value === "" || value === "none") {
    return [];
  }

  const ids = value.split(",").map((id) => id.trim());

  return ids.every(isIncrementId) ? ids : null;
};

/** The one pair rule: an increment runs beside `other` only when it admits it, and the parse refuses a pair whose sides disagree. */
const admits = ({ parallelWith }: DesignIncrement, other: string) =>
  parallelWith === "all" || parallelWith.includes(other);

/** Faults inside one increment's relations: unknown or own IDs, `all` beside conflicts, an ID in both fields. */
const incrementMessages = (
  { id, parallelWith, conflictsWith }: DesignIncrement,
  ids: readonly string[]
) => {
  const joins = parallelWith === "all" ? [] : parallelWith;

  return [
    ...(
      [
        ["Parallel with", joins],
        ["Conflicts with", conflictsWith],
      ] as const
    ).flatMap(([field, relation]) =>
      relation
        .filter((named) => named === id || !ids.includes(named))
        .map((named) =>
          named === id
            ? `Increment ${id} "${field}" names itself.`
            : `Increment ${id} "${field}" names unknown increment ${named}.`
        )
    ),
    ...(parallelWith === "all" && conflictsWith.length > 0
      ? [`Increment ${id} holds "Parallel with: all" beside conflicts.`]
      : []),
    ...conflictsWith
      .filter((named) => joins.includes(named))
      .map(
        (named) =>
          `Increment ${id} names ${named} in both "Parallel with" and "Conflicts with".`
      ),
  ];
};

/** Each pair must agree: both list each other in `Conflicts with` or neither does, and both admit each other in `Parallel with` or neither does. */
const pairMessages = (increments: readonly DesignIncrement[]) =>
  increments.flatMap((left, index) =>
    increments.slice(index + 1).flatMap((right) => {
      const pair = `Increments ${left.id} and ${right.id}`;

      if (
        left.conflictsWith.includes(right.id) !==
        right.conflictsWith.includes(left.id)
      ) {
        return [
          `${pair} disagree: only one lists the other in "Conflicts with".`,
        ];
      }

      return admits(left, right.id) === admits(right, left.id)
        ? []
        : [`${pair} disagree: only one lists the other in "Parallel with".`];
    })
  );

/** Whole-design check of the `Parallel with` and `Conflicts with` fields; an increment with an unreadable field joins no further check. */
const parallelDefects = (increments: readonly DesignIncrement[]) => {
  const unreadable = increments.flatMap(({ id, contract }) =>
    (
      [
        ["Parallel with", "all, none"],
        ["Conflicts with", "none"],
      ] as const
    ).flatMap(([field, words]) => {
      const value = contract[field] ?? "";

      return relationIds(value) !== null ||
        (value === "all" && field === "Parallel with")
        ? []
        : [
            {
              id,
              message: `Increment ${id} "${field}" must be ${words} or bare comma-separated increment IDs, found "${value}".`,
            },
          ];
    })
  );

  const readable = increments.filter(
    ({ id }) => !unreadable.some((fault) => fault.id === id)
  );

  const ids = increments.map(({ id }) => id);

  return [
    ...unreadable.map(({ message }) => message),
    ...readable.flatMap((increment) => incrementMessages(increment, ids)),
    ...pairMessages(readable),
  ].map((message) => lint("parallel-contract", null, message));
};

/** The `others` that cannot run beside `id`; an increment is never incompatible with itself. */
export const incompatibleIncrements = (
  { increments }: ParsedDesign,
  id: string,
  others: readonly string[]
) => {
  const increment = increments.find((row) => row.id === id);

  return others.filter(
    (other) =>
      other !== id && (increment === undefined || !admits(increment, other))
  );
};

// SECTION: Public API

const incrementCountNote = (value: string, count: number) => {
  if (!/^[1-9]\d*$/u.test(value)) {
    return `Summary Increments value "${value}" must be a positive integer.`;
  }

  return Number(value) === count
    ? null
    : `Summary Increments ${value} must equal the graph increment count ${count}.`;
};

/** A restored or changed contract is a backticked token, so reviewers see it exactly; `none` needs none. */
const boundaryTokenDefects = ({ id, contract }: DesignIncrement) =>
  ["Rollback boundary", "Affected contracts"].flatMap((field) => {
    const value = contract[field] ?? "";

    return value === "" ||
      /^none\.?$/iu.test(value) ||
      [...value.matchAll(CODE_SPAN)].some(
        (match) => (match[2] ?? "").trim() !== ""
      )
      ? []
      : [
          lint(
            "missing-boundary-tokens",
            null,
            `Increment ${id} "${field}" holds no backticked contract; put each restored or changed contract in backticks.`
          ),
        ];
  });

/** Faults of one increment's behaviour, required fields, fold and contract tokens. */
const contractDefects = (increment: DesignIncrement, block: IncrementBlock) => {
  const { id, behaviour, contract } = increment;

  return [
    ...(hasBehaviour(behaviour)
      ? []
      : [
          lint(
            "increment-behaviour",
            block.line,
            `Increment ${id} needs a behavioural bullet before its details.`
          ),
        ]),
    ...INCREMENT_FIELDS.flatMap((field) =>
      (contract[field] ?? "") === ""
        ? [
            lint(
              "missing-increment-field",
              null,
              `Increment ${id} requires "- ${field}: <value>".`
            ),
          ]
        : []
    ),
    ...(block.loose
      ? [
          lint(
            "unfolded-section",
            block.line,
            `Increment ${id} contract fields sit outside a <details> fold.`
          ),
        ]
      : []),
    ...boundaryTokenDefects(increment),
  ];
};

/** The increments of a design with the faults of each contract; a row without its details block gets an empty contract. */
const parseIncrements = (lines: readonly StructuralLine[]) => {
  const graph = parseIncrementGraph(lines);
  const blocks = incrementDetails(lines);
  const mappings = approachMappings(lines);
  const defects: LintDefect[] = [];

  const increments = graph.rows.map((row): DesignIncrement => {
    const { id } = row;
    const block = blocks.get(id);
    const contract = labelledValues(block?.fields ?? [], CONTRACT_FIELDS);

    const requirements = [
      ...mappings
        .filter(({ refs }) => namesIncrement(refs, id))
        .flatMap((mapping) => mapping.requirements),
      ...requirementRefs(contract["Scope"] ?? ""),
    ];

    const increment = {
      ...row,
      behaviour: block?.behaviour ?? [],
      requirements: [...new Set(requirements)].toSorted(
        (a, b) => Number(a.slice(4)) - Number(b.slice(4))
      ),
      parallelWith:
        contract["Parallel with"] === "all"
          ? ("all" as const)
          : (relationIds(contract["Parallel with"]) ?? []),
      conflictsWith: relationIds(contract["Conflicts with"]) ?? [],
      contract,
    };

    defects.push(
      ...(block
        ? contractDefects(increment, block)
        : [
            lint(
              "missing-increment-details",
              null,
              `Increment ${id} needs a ### ${id} block under Increment Details.`
            ),
          ])
    );

    return increment;
  });

  return {
    increments,
    defects: [
      ...defects,
      ...unfoldedDecisions(lines),
      ...graph.defects,
      ...parallelDefects(increments),
    ],
  };
};

/** Parses and lints a design; any defect-severity diagnostic fails the parse and withholds the design but its increments, which a plan's paths can still be judged by. */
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

  const approachRequirements = [...new Set(requirementRefs(approach))];

  if (!approachRequirements.length) {
    defects.push(
      lint(
        "missing-requirement-ref",
        null,
        "## Approach requires a REQ-<n> reference."
      )
    );
  }

  const parsed = parseIncrements(lines);
  const { increments } = parsed;

  const { defects: blocking, warnings } = lintDocumentShell(
    source,
    lines,
    {
      ...DESIGN_SCHEMA,
      box: {
        labels: BOX_LABELS,
        rules: {
          Parent: SPEC_PIN_VALUE,
          Increments: (value: string) =>
            incrementCountNote(value, increments.length),
        },
      },
    },
    [...defects, ...parsed.defects]
  );

  if (blocking.length) {
    return { ok: false as const, defects: blocking, warnings, increments };
  }

  const design: ParsedDesign = { approachRequirements, increments };

  return { ok: true as const, warnings, design };
};

/** Each increment must map to a REQ, so its child plan can resolve scoped requirements. */
export const validateIncrementRequirements = ({ increments }: ParsedDesign) =>
  increments
    .filter(({ requirements }) => requirements.length === 0)
    .map(({ id }) =>
      lint(
        "unmapped-increment",
        null,
        `Increment ${id} maps to no REQ: cite it in a "REQ-<n> → ... ${id}" ## Approach bullet or name a REQ in its Scope.`
      )
    );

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

/** One increment of a design text; `problem` finishes "Governing design <path> ..." and withholds everything but the increment's paths. */
export const resolveIncrement = (designText: string, id: string) => {
  const parsed = parseDesign(designText);
  const { increments } = parsed.ok ? parsed.design : parsed;
  const increment = increments.find((row) => row.id === id);

  if (parsed.ok && increment !== undefined) {
    return { increment };
  }

  return {
    problem: parsed.ok ? `has no increment ${id}` : "has blocking defects",
    ...(increment && { paths: increment.paths }),
  };
};
