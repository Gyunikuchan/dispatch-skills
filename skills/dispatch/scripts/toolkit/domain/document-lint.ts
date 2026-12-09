import { FINDING_ID_SOURCE } from "./ids.ts";
import {
  closesFence,
  isDetailWrapper,
  openingFence,
  withoutSections,
} from "./markdown-structure.ts";
import type { StructuralLine } from "./markdown-structure.ts";

export const RESOLUTION_TITLE = "Review Findings & Resolutions";
export const RESOLUTION_HEADING = `## ${RESOLUTION_TITLE}`;

/** Plan and design hashing input: the source without review history. */
export const governedText = (source: string) =>
  withoutSections(source, [RESOLUTION_HEADING]);

export const SPEC_PIN_VALUE =
  /^`(?<cap1>[^`\s]+\.spec\.md)` · sha256:(?<cap2>[0-9a-f]{64})$/u;

// SECTION: Lint severity

type LintSeverity = "defect" | "warning";

export interface LintDefect {
  code: string;
  severity: LintSeverity;
  line: number | null;
  message: string;
}

export type Linter<Code extends string> = (
  code: Code,
  line: number | null,
  message: string
) => LintDefect;

/** A document kind's `lint(code, line, message)`: its own table rates each code, so one code has one severity per kind. */
export const linter =
  <Table extends Readonly<Record<string, LintSeverity>>>(
    table: Table
  ): Linter<Extract<keyof Table, string>> =>
  (code, line, message) => {
    const severity = Object.hasOwn(table, code) ? table[code] : undefined;

    if (severity === undefined) {
      throw new Error(`unhandled lint code: ${code}`);
    }

    return { code, severity, line, message };
  };

/** Defects block the parse; warnings only report. */
const partitionFindings = (found: readonly LintDefect[]) => ({
  defects: found.filter((item) => item.severity === "defect"),
  warnings: found.filter((item) => item.severity === "warning"),
});

type ProseCode = "long-paragraph" | "section-order" | "diagram-missing-summary";

type BoxCode = "missing-summary-box" | "summary-label";

const LONG_PARAGRAPH_WORDS = 60;

/** Count prose only; structural boundaries also stop a preceding paragraph. */
const lintLongParagraphs = (lines: readonly StructuralLine[]) => {
  const out: { line: number; words: number }[] = [];
  let paragraph: { line: number; words: number } | null = null;

  const finish = () => {
    if (paragraph && paragraph.words > LONG_PARAGRAPH_WORDS) {
      out.push(paragraph);
    }

    paragraph = null;
  };

  for (const entry of lines) {
    const { text } = entry;

    if (
      !text.trim() ||
      /^(?:#{1,6}\s|\s*(?:[-*+]\s|\d+[.)]\s|\|))/u.test(text) ||
      isDetailWrapper(text)
    ) {
      finish();
      continue;
    }

    if (!paragraph && /^\s/u.test(text)) {
      continue;
    }

    paragraph ??= { line: entry.line, words: 0 };

    paragraph.words += text.trim().split(/\s+/u).length;
  }

  finish();

  return out;
};

/** Each present `order` heading must follow every earlier-listed present heading; absent and unlisted `##` sections are ignored. */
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

const MERMAID_INFO = /^mermaid(?:\s|$)/iu;
const TEXT_SUMMARY = /^Text summary:\s*\S/iu;

/** Index of the fence line that closes `fence`, or -1. */
const findCloser = (
  lines: readonly StructuralLine[],
  from: number,
  fence: Parameters<typeof closesFence>[1]
) =>
  lines.findIndex(
    (entry, offset) =>
      offset >= from && entry.fenced && closesFence(entry.original, fence)
  );

/** True when the first non-blank line after `closer` is a non-empty `Text summary:`. */
const hasTextSummary = (lines: readonly StructuralLine[], closer: number) => {
  if (closer === -1) {
    return false;
  }

  const next = lines
    .slice(closer + 1)
    .find((entry) => entry.fenced || entry.text.trim() !== "");

  return (
    next !== undefined && !next.fenced && TEXT_SUMMARY.test(next.text.trim())
  );
};

/** Warns on each outer `mermaid` fence lacking a `Text summary:` line next; other outer fences are skipped whole, so nested examples never count. */
const lintMermaidSummaries = (
  lines: readonly StructuralLine[],
  lint: Linter<ProseCode>
) => {
  const out: LintDefect[] = [];
  let index = 0;

  while (index < lines.length) {
    const opener = lines[index];

    const fence =
      opener?.fenced === true ? openingFence(opener.original) : null;

    index += 1;

    if (opener === undefined || fence === null) {
      continue;
    }

    const closer = findCloser(lines, index, fence);

    if (MERMAID_INFO.test(fence.info) && !hasTextSummary(lines, closer)) {
      out.push(
        lint(
          "diagram-missing-summary",
          opener.line,
          'Add a "Text summary: <one sentence>" line directly after this mermaid diagram.'
        )
      );
    }

    index = closer === -1 ? lines.length : closer + 1;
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

interface BoxValues {
  [label: string]: string;
}

const BOX_VALUE_RULES: ValueRules = {
  Risk: /^(?<cap1>low|med|high) — \S/u,
};

/** Lines after optional `---` frontmatter and their 1-based line offset. */
const bodyLines = (source: string) => {
  const lines = source.split(/\r?\n/u);

  if (lines[0]?.trim() === "---") {
    const close = lines.findIndex(
      (line, index) => index > 0 && line.trim() === "---"
    );

    if (close !== -1) {
      return { lines: lines.slice(close + 1), offset: close + 1 };
    }
  }

  return { lines, offset: 0 };
};

export const documentTitle = (source: string) => {
  const line = bodyLines(source).lines.find((item) => item.trim());

  return line !== undefined && /^#\s+\S/u.test(line)
    ? line.replace(/^#\s+/u, "").trim()
    : null;
};

const parseBoxEntries = (
  lines: readonly string[],
  start: number,
  offset: number
) => {
  const entries: BoxEntry[] = [];
  let index = start;

  for (
    ;
    index < lines.length && (lines[index] ?? "").startsWith(">");
    index += 1
  ) {
    const raw = (lines[index] ?? "").trimEnd();

    if (/^>\s*$/u.test(raw)) {
      continue;
    }

    const match = BOX_LINE.exec(raw);

    entries.push({
      label: match?.[1] ?? null,
      value: match?.[2]?.trim() ?? "",
      line: index + 1 + offset,
      raw,
    });
  }

  return { entries, index };
};

const afterBlankLines = (lines: readonly string[], start: number) => {
  let index = start;

  while (index < lines.length && !(lines[index] ?? "").trim()) {
    index += 1;
  }

  return index;
};

const boxTrailing = (lines: readonly string[], index: number) => {
  const next = lines[index];

  return next === undefined || /^##\s/u.test(next) ? null : next;
};

/** H1, one blank line, `> **Label:** value` lines with optional blank quote separators, then the first `##`; null when absent. */
export const parseSummaryBox = (source: string) => {
  const { lines, offset } = bodyLines(source);
  let index = lines.findIndex((line) => line.trim());

  if (index === -1 || !/^#\s+\S/u.test(lines[index] ?? "")) {
    return null;
  }

  index += 1;

  if (
    lines[index]?.trim() !== "" ||
    lines[index + 1]?.startsWith(">") !== true
  ) {
    return null;
  }

  const parsed = parseBoxEntries(lines, index + 1, offset);

  return {
    entries: parsed.entries,
    trailing: boxTrailing(lines, afterBlankLines(lines, parsed.index)),
  };
};

export const boxValues = (source: string) => {
  const values: BoxValues = {};

  for (const entry of parseSummaryBox(source)?.entries ?? []) {
    if (entry.label !== null && entry.label !== "") {
      values[entry.label] = entry.value;
    }
  }

  return values;
};

const lintBoxEntry = (
  entry: BoxEntry,
  rules: ValueRules,
  label: (line: number, message: string) => void
) => {
  if (entry.label === null || entry.label === "") {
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

/** The summary box a document template fixes: its labels in order and the value rules beyond the shared ones. */
interface BoxSchema {
  labels: readonly string[];
  rules: Readonly<Record<string, ValueRule>>;
}

const lintSummaryBox = (
  source: string,
  { labels, rules: valueRules }: BoxSchema,
  lint: Linter<BoxCode>
) => {
  const box = parseSummaryBox(source);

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

  const label = (line: number | null, message: string): void => {
    out.push(lint("summary-label", line, message));
  };

  for (const entry of box.entries) {
    if (entry.label === null || entry.label === "") {
      label(
        entry.line,
        `Malformed summary line "${entry.raw}"; use > **Label:** value.`
      );
    }
  }

  const found = box.entries.flatMap((entry) =>
    entry.label !== null && entry.label !== "" ? [entry.label] : []
  );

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

  if (box.trailing !== null) {
    label(null, "The summary box must be followed by the first ## section.");
  }

  return out;
};

// SECTION: Document shell

/** What a document template fixes for every kind: its `##` order and, except for a spec, its summary box. */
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

/** Appends the checks every document kind shares to the kind's own findings, then splits defects from warnings. */
export const lintDocumentShell = (
  source: string,
  lines: readonly StructuralLine[],
  schema: DocumentSchema,
  found: readonly LintDefect[]
) => {
  const out = [...found];

  for (const { line, words } of lintLongParagraphs(lines)) {
    out.push(
      schema.lint(
        "long-paragraph",
        line,
        `Prose paragraph has ${words} words; use bullets or shorten it to ${LONG_PARAGRAPH_WORDS} words.`
      )
    );
  }

  out.push(
    ...lintSectionOrder(lines, schema.sectionOrder, schema.lint),
    ...lintMermaidSummaries(lines, schema.lint)
  );

  if (schema.box) {
    out.push(...lintSummaryBox(source, schema.box, schema.lint));
  }

  return partitionFindings(out);
};

// SECTION: Filler notes

// CommonMark spans close on a backtick run of the opener's exact length.
const CODE_SPAN = /(?<!`)(?<cap1>`+)(?!`)[\s\S]*?(?<!`)\1(?!`)/gu;

const FILLER = new Set([
  "same",
  "see above",
  "unchanged",
  "n/a",
  "approved implementation scope",
  "included in the selected review scope",
]);

const DELTA = /^\+\d+ −\d+$/u;

const FIXES_SUFFIX = new RegExp(
  `(?:^|; )fixes (?<cap1>${FINDING_ID_SOURCE}(?:, ${FINDING_ID_SOURCE})*)$`,
  "u"
);

const normalizeNote = (note: string) =>
  note.replaceAll(/\s+/gu, " ").trim().toLowerCase().replace(/\.$/u, "");

const baseNote = (note: string) => {
  const match = FIXES_SUFFIX.exec(note.trim());

  return match ? note.trim().slice(0, match.index) : note;
};

/** Empty, a stock phrase, or a copy of a sibling note (ignoring `fixes <IDs>` suffixes). */
export const isFillerNote = (
  note: string,
  siblings: readonly string[] = []
) => {
  const value = normalizeNote(note);

  if (!value || FILLER.has(value)) {
    return true;
  }

  const base = normalizeNote(baseNote(note));

  if (!base || DELTA.test(base)) {
    return false;
  }

  return siblings.some((sibling) => normalizeNote(baseNote(sibling)) === base);
};

const BEHAVIOUR_PLACEHOLDER =
  /^(?:TODO|TBD|implement later|fill in|<[^<>]+>)$/iu;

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
