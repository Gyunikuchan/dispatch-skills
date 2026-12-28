import { defined } from "./defined.ts";
import { INCREMENT_ID_SOURCE } from "./ids.ts";
import {
  authoredText,
  CODE_SPAN,
  structuralLines,
  withoutSection,
} from "./markdown-structure.ts";
import type { StructuralLine } from "./markdown-structure.ts";
import { RISK_LEVELS } from "./types.ts";
import type { GoverningPin, Risk } from "./types.ts";

/** The summary section that the spec, the plan and the design templates share. */
export const GLANCE_HEADING = "## At a Glance";

export const RESOLUTION_HEADING = "## Review Findings & Resolutions";

/** The lines of a plan or design outside its review history: what its hash and its citation lint cover. */
export const governedLines = (source: string) =>
  withoutSection(structuralLines(source), RESOLUTION_HEADING);

/** Plan and design hashing input. */
export const governedText = (source: string) =>
  authoredText(governedLines(source)).replace(/\s+$/u, "\n");

export const SPEC_PIN_VALUE =
  /^`(?<cap1>[^`\s]+\.spec\.md)` · sha256:(?<cap2>[0-9a-f]{64})$/u;

export const DESIGN_PIN_VALUE = new RegExp(
  `^\`(?<cap1>[^\`\\s]+\\.design\\.md)\` · (?<cap2>${INCREMENT_ID_SOURCE})$`,
  "u"
);

// SECTION: Lint severity

type LintSeverity = "defect" | "warning";

export interface LintDefect {
  code: string;
  severity: LintSeverity;
  line: number | null;
  message: string;
}

export const lintLine = (defect: LintDefect) =>
  `L${defect.line ?? "-"} ${defect.code}: ${defect.message}`;

export type Linter<Code extends string> = (
  code: Code,
  line: number | null,
  message: string
) => LintDefect;

export const linter =
  <Code extends string>(
    table: Readonly<Record<Code, LintSeverity>>
  ): Linter<Code> =>
  (code, line, message) => ({ code, severity: table[code], line, message });

/** Defects block the parse; warnings only report. */
export const partitionFindings = (found: readonly LintDefect[]) => ({
  defects: found.filter((item) => item.severity === "defect"),
  warnings: found.filter((item) => item.severity === "warning"),
});

/** The cited requirements that the governing document lacks, and those of its own that nothing cites. */
export const requirementCoverage = (
  known: readonly string[],
  cited: readonly string[]
) => ({
  unknown: cited.filter((id) => !known.includes(id)),
  uncited: known.filter((id) => !cited.includes(id)),
});

type ProseCode = "section-order";

type BoxCode = "missing-summary-box" | "summary-label";

const lintSectionOrder = (
  lines: readonly StructuralLine[],
  order: readonly string[],
  lint: Linter<ProseCode>
) => {
  const out: LintDefect[] = [];
  let latest: { rank: number; heading: string } | null = null;

  for (const entry of lines) {
    const heading = entry.text.trimEnd();
    const rank = order.indexOf(heading);

    if (rank === -1) {
      continue;
    }

    if (latest && rank < latest.rank) {
      out.push(
        lint(
          "section-order",
          entry.line,
          `Move "${heading}" before "${latest.heading}"; sections follow the template order.`
        )
      );
    } else {
      latest = { rank, heading };
    }
  }

  return out;
};

// SECTION: Summary box

interface BoxEntry {
  label: string | null;
  value: string;
  line: number;
  raw: string;
}

type ValueRule = RegExp | ((value: string) => string | null);

const BOX_LINE = /^> \*\*(?<cap1>[^*]+?):\*\*(?: (?<cap2>.*))?$/u;

// Keyed by whatever label the author wrote, so any string may be looked up.
interface ValueRules {
  readonly [label: string]: ValueRule | undefined;
}

const BOX_VALUE_RULES: ValueRules = {
  Risk: new RegExp(`^(?<cap1>${RISK_LEVELS.join("|")}) — \\S`, "u"),
};

interface SummaryBox {
  entries: readonly BoxEntry[];
  /** Whether text other than a `##` heading follows the box. */
  trailing: boolean;
}

interface DocumentHeader {
  title: string | null;
  box: SummaryBox | null;
}

const isBlank = ({ original }: StructuralLine) => original.trim() === "";

const isQuoted = (line: StructuralLine | undefined) =>
  line?.original.startsWith(">") === true;

const boxEntries = (quoted: readonly StructuralLine[]) =>
  quoted.flatMap(({ original, line }): BoxEntry[] => {
    const raw = original.trimEnd();
    const [, label = null, value = ""] = BOX_LINE.exec(raw) ?? [];

    return /^>\s*$/u.test(raw)
      ? []
      : [{ label, value: value.trim(), line, raw }];
  });

export const parseHeader = (
  lines: readonly StructuralLine[]
): DocumentHeader => {
  const start = lines.findIndex((line) => !isBlank(line));
  const [heading, separator, ...rest] = start === -1 ? [] : lines.slice(start);

  if (!heading || !/^#\s+\S/u.test(heading.original)) {
    return { title: null, box: null };
  }

  const title = heading.original.replace(/^#\s+/u, "").trim();

  if (!separator || !isBlank(separator) || !isQuoted(rest[0])) {
    return { title, box: null };
  }

  const end = rest.findIndex((line) => !isQuoted(line));
  const after = end === -1 ? [] : rest.slice(end);
  const next = after.find((line) => !isBlank(line));

  return {
    title,
    box: {
      entries: boxEntries(rest.slice(0, end === -1 ? undefined : end)),
      trailing: next !== undefined && !/^##\s/u.test(next.original),
    },
  };
};

const boxValue = ({ box }: DocumentHeader, label: string) =>
  box?.entries.findLast((entry) => entry.label === label)?.value ?? "";

export const parentPin = (header: DocumentHeader): GoverningPin | null => {
  const value = boxValue(header, "Parent");
  const spec = SPEC_PIN_VALUE.exec(value);

  if (spec) {
    return {
      kind: "spec",
      path: defined(spec[1]),
      hash: `sha256:${defined(spec[2])}`,
    };
  }

  const design = DESIGN_PIN_VALUE.exec(value);

  return (
    design && {
      kind: "design",
      path: defined(design[1]),
      increment: defined(design[2]),
    }
  );
};

const RISK = new RegExp(
  String.raw`^(?<level>${RISK_LEVELS.join("|")})(?!\S)(?:\s+—\s+(?<reason>.+))?`,
  "u"
);

export const parseRisk = (header: DocumentHeader): Risk => {
  const { level, reason = null } =
    RISK.exec(boxValue(header, "Risk"))?.groups ?? {};

  return { level: RISK_LEVELS.find((name) => name === level) ?? "low", reason };
};

export const labelledValues = (
  lines: readonly StructuralLine[],
  known: readonly string[]
) => {
  const values: Record<string, string> = {};

  for (const { text } of lines) {
    const match = /^\s*[-*+]\s+(?<cap1>[^:]+):\s*(?<cap2>.*)$/u.exec(text);
    const name = match?.[1]?.trim() ?? "";

    if (name !== "") {
      const spelling = known.find(
        (field) => field.toLowerCase() === name.toLowerCase()
      );

      values[spelling ?? name] = (match?.[2] ?? "").trim();
    }
  }

  return values;
};

const lintBoxEntry = (
  entry: BoxEntry,
  rules: ValueRules,
  label: (line: number, message: string) => void
) => {
  if (entry.label === null) {
    return;
  }

  if (entry.value === "") {
    label(entry.line, `Summary label ${entry.label} requires a value.`);

    return;
  }

  const rule = rules[entry.label];

  if (typeof rule === "object" && "test" in rule && !rule.test(entry.value)) {
    label(
      entry.line,
      `Summary ${entry.label} value "${entry.value}" does not match ${String(rule)}.`
    );
  }

  if (typeof rule === "function") {
    const message = rule(entry.value);

    if (message !== null && message !== "") {
      label(entry.line, message);
    }
  }
};

interface BoxSchema {
  labels: readonly string[];
  rules: Readonly<Record<string, ValueRule>>;
}

const lintSummaryBox = (
  { box }: DocumentHeader,
  { labels, rules: valueRules }: BoxSchema,
  lint: Linter<BoxCode>
) => {
  if (!box) {
    return [
      lint(
        "missing-summary-box",
        null,
        `Summary box required after the H1: ${labels.map((label) => `> **${label}:**`).join(", ")}.`
      ),
    ];
  }

  const out: LintDefect[] = [];

  const label = (line: number | null, message: string) => {
    out.push(lint("summary-label", line, message));
  };

  for (const entry of box.entries) {
    if (entry.label === null) {
      label(
        entry.line,
        `Malformed summary line "${entry.raw}"; use > **Label:** value.`
      );
    }
  }

  const found = box.entries.flatMap(({ label: name }) => name ?? []);

  if (found.join("\n") !== labels.join("\n")) {
    label(
      box.entries[0]?.line ?? null,
      `Summary labels must be exactly ${labels.join(", ")} in order; found ${found.join(", ") || "none"}.`
    );
  }

  const rules: ValueRules = { ...BOX_VALUE_RULES, ...valueRules };

  for (const entry of box.entries) {
    lintBoxEntry(entry, rules, label);
  }

  if (box.trailing) {
    label(null, "The summary box must be followed by the first ## section.");
  }

  return out;
};

// SECTION: Document shell

export type DocumentSchema =
  | {
      sectionOrder: readonly string[];
      lint: Linter<ProseCode>;
      box?: undefined;
    }
  | {
      sectionOrder: readonly string[];
      lint: Linter<ProseCode | BoxCode>;
      box: BoxSchema;
    };

export const lintDocumentShell = (
  lines: readonly StructuralLine[],
  schema: DocumentSchema,
  found: readonly LintDefect[]
) => {
  const header = parseHeader(lines);
  const out = [...found];

  out.push(...lintSectionOrder(lines, schema.sectionOrder, schema.lint));

  if (schema.box) {
    out.push(...lintSummaryBox(header, schema.box, schema.lint));
  }

  return { header, ...partitionFindings(out) };
};

// SECTION: Filler notes

const FILLER = new Set([
  "same",
  "see above",
  "unchanged",
  "n/a",
  "approved implementation scope",
  "included in the selected review scope",
]);

export const isFillerNote = (note: string) => {
  const value = note
    .replaceAll(/\s+/gu, " ")
    .trim()
    .toLowerCase()
    .replace(/\.$/u, "");

  return !value || FILLER.has(value);
};

export const PLACEHOLDER_WORDS = "TODO|TBD|implement later|fill in";

const BEHAVIOUR_PLACEHOLDER = new RegExp(
  `^(?:${PLACEHOLDER_WORDS}|<[^<>]+>)$`,
  "iu"
);

const FILE_COUNT_SUMMARY =
  /^\d+\s+(?:(?:new|modified|deleted|changed)\s+)?files?(?:(?:\s*[,;]\s*|\s+and\s+)\d+\s+(?:(?:new|modified|deleted|changed)\s+)?files?)*(?:\s+(?:touched|changed|modified))?$/iu;

export const hasBehaviour = (behaviour: readonly string[]) =>
  behaviour.some((bullet) => {
    const value = bullet
      .replaceAll(CODE_SPAN, "")
      .trim()
      .replace(/\.$/u, "")
      .trim();

    return (
      Boolean(value) &&
      !BEHAVIOUR_PLACEHOLDER.test(value) &&
      !FILE_COUNT_SUMMARY.test(value)
    );
  });
