import path from "node:path";

import { defined } from "./defined.ts";
import { linter } from "./document-lint.ts";
import type { LintDefect } from "./document-lint.ts";
import { sectionRanges, structuralLines } from "./markdown-structure.ts";
import {
  lineCount,
  LINE_REF,
  safeRelativePath,
  toPosixPath,
} from "./relative-path.ts";

const CONTEXT_SECTIONS = [
  "Map",
  "Flows",
  "Invariants",
  "Coverage",
  "Precedent",
  "Conventions",
  "Surprises",
  "Not covered",
] as const;

type ContextSection = (typeof CONTEXT_SECTIONS)[number];

/** Map byte budget rendered into the explorer brief; the warning threshold for context maps, below the failure threshold `MAP_HARD_LIMIT`. */
export const DEFAULT_MAP_BUDGET = 16_384;
export const MAP_HARD_LIMIT = 2 * DEFAULT_MAP_BUDGET;

// One byte of reading per token of `context-limit`: on 330 Claude-host launches, startup plus 0.66 tokens per byte read put a 150 KB launch near 147,000 tokens.
export const readingBudget = (contextLimit: number) =>
  `${Math.max(1, Math.floor(contextLimit / 1000)).toLocaleString("en-US")} KB`;

/** Research explorer inline reply size limit rendered into the explorer brief. */
export const DEFAULT_RESEARCH_REPLY_LIMIT = 8192;

const lint = linter({
  "context-ref-unsafe": "defect",
  "context-ref-missing": "defect",
  "context-ref-range": "defect",
  "context-quote-missing": "warning",
  "context-quote-mismatch": "defect",
  "context-commit": "defect",
  "context-uncommitted": "defect",
  "context-missing-section": "warning",
  "context-missing-ref": "warning",
  "context-size": "defect",
  "context-size-warning": "warning",
});

/** Whether a cited path is committed and clean at the map's `Commit:`. */
export type ContextPathStatus = "committed" | "uncommitted";

interface ContextLintOptions {
  readRepoFile: (relativePath: string) => string | null;
  /** Status per cited path; `null` when Git cannot resolve `Commit:`. */
  pathStatus: ReadonlyMap<string, ContextPathStatus> | null;
}

interface ContextReference {
  path: string;
  start: number | null;
  end: number | null;
}

const MARKER = "(uncommitted)";

const REQUIRED_LINE_SECTIONS = new Set<ContextSection>([
  "Map",
  "Flows",
  "Invariants",
  "Conventions",
  "Surprises",
]);

const entries = (
  lines: ReturnType<typeof structuralLines>,
  section: ContextSection
) =>
  sectionRanges(lines, `## ${section}`)
    .flatMap((range) => lines.slice(range.start + 1, range.end))
    .filter((entry) => entry.text.trim())
    .map((entry) => ({ line: entry.line, text: entry.text.trim() }));

const COMMIT = /^>\s*\*\*Commit:\*\*\s*(?<cap1>.*?)\s*$/u;

export const isValidCommit = (commit: string | null): commit is string =>
  commit !== null && /^[0-9a-f]{7,64}$/iu.test(commit);

/** The map's `Commit:` value, or null when absent. */
export const contextCommit = (source: string) =>
  structuralLines(source)
    .map((entry) => COMMIT.exec(entry.original)?.[1]?.trim() ?? null)
    .find((value) => value !== null) ?? null;

const pathOnlyReference = (
  value: string,
  allowBare = false
): ContextReference | null => {
  const ref = value.trim();
  const withLines = LINE_REF.exec(ref);

  if (withLines) {
    return {
      path: defined(withLines[1]),
      start: Number(withLines[2]),
      end:
        withLines[3] === undefined
          ? Number(withLines[2])
          : Number(withLines[3]),
    };
  }

  if (allowBare || /[/.\\]/u.test(ref) || /^[A-Za-z]:/u.test(ref)) {
    return { path: ref, start: null, end: null };
  }

  return null;
};

const inlineReferences = (text: string, allowBare: boolean) =>
  [...text.matchAll(/`(?<cap1>[^`]+)`/gu)].flatMap((match) => {
    const ref = pathOnlyReference(defined(match[1]), allowBare);

    // A backslash citation reads as its POSIX form, so Git and the file checks see one path.
    return ref
      ? [{ ...ref, path: path.posix.normalize(toPosixPath(ref.path)) }]
      : [];
  });

const quoteFrom = (text: string) => {
  const quotes = [
    ...text.matchAll(/"(?<cap1>(?:\\.|[^"\\])*)"|“(?<cap2>[^”]*)”/gu),
  ];

  const last = quotes.at(-1);

  if (!last) {
    return null;
  }

  return (last[1] ?? last[2] ?? "")
    .replaceAll(String.raw`\"`, '"')
    .replaceAll(String.raw`\\`, "\\");
};

const normalizeWhitespace = (value: string) =>
  value.replaceAll(/\s+/gu, " ").trim();

const sectionReferences = (section: ContextSection, entry: string) =>
  inlineReferences(entry, section === "Coverage" || section === "Precedent");

/** Every entry of the map's sections, one per line, in section order, with the references that it cites. */
export const mapEntries = (source: string) => {
  const lines = structuralLines(source);

  return CONTEXT_SECTIONS.flatMap((section) =>
    entries(lines, section).map((entry) => ({
      ...entry,
      section,
      refs: sectionReferences(section, entry.text),
    }))
  );
};

/** Every safe path that the map cites, once each. */
export const citedPaths = (source: string) => [
  ...new Set(
    mapEntries(source)
      .flatMap((entry) => entry.refs.map((ref) => ref.path))
      .filter(safeRelativePath)
  ),
];

type AddIssue = (...args: Parameters<typeof lint>) => void;

interface CheckedReference {
  ref: ContextReference;
  content: string | null;
  rangeValid: boolean;
}

const checkReference = (
  ref: ContextReference,
  line: number,
  read: (ref: string) => string | null,
  add: AddIssue
): CheckedReference => {
  if (!safeRelativePath(ref.path)) {
    add(
      "context-ref-unsafe",
      line,
      `Reference path "${ref.path}" is absolute or escapes the repository root.`
    );

    return { ref, content: null, rangeValid: false };
  }

  const content = read(ref.path);

  if (content === null) {
    add(
      "context-ref-missing",
      line,
      `Referenced repository file is missing or unreadable: ${ref.path}.`
    );

    return { ref, content: null, rangeValid: false };
  }

  if (ref.start === null) {
    return { ref, content, rangeValid: true };
  }

  const end = ref.end ?? ref.start;

  if (
    !Number.isSafeInteger(ref.start) ||
    !Number.isSafeInteger(end) ||
    ref.start < 1 ||
    end < ref.start ||
    end > lineCount(content)
  ) {
    add(
      "context-ref-range",
      line,
      `Reference line range ${ref.start}-${end} is outside ${ref.path}.`
    );

    return { ref, content, rangeValid: false };
  }

  return { ref, content, rangeValid: true };
};

const checkInvariantQuote = (
  text: string,
  line: number,
  checked: readonly CheckedReference[],
  add: AddIssue
) => {
  const quote = quoteFrom(text);

  if (quote === null || !quote.trim()) {
    add(
      "context-quote-missing",
      line,
      "Invariant entry needs a verbatim quote in double quotes."
    );

    return;
  }

  const cited = checked.find(
    (item) =>
      item.ref.start !== null && item.rangeValid && item.content !== null
  );

  if (!cited || cited.ref.start === null || cited.content === null) {
    return;
  }

  const { start } = cited.ref;
  const end = cited.ref.end ?? start;

  const selected = cited.content
    .split(/\r?\n/u)
    .slice(start - 1, end)
    .join("\n");

  if (!normalizeWhitespace(selected).includes(normalizeWhitespace(quote))) {
    add(
      "context-quote-mismatch",
      line,
      `Invariant quote does not appear in ${cited.ref.path}:${start}-${end}.`
    );
  }
};

const missingRefRequirement = (
  section: ContextSection,
  refs: readonly ContextReference[],
  text: string
) => {
  const missingLineRef =
    REQUIRED_LINE_SECTIONS.has(section) &&
    (refs.length === 0 || refs.some((ref) => ref.start === null));

  const missingPathRef =
    (section === "Coverage" &&
      refs.length === 0 &&
      !/\bnot covered\b/iu.test(text)) ||
    (section === "Precedent" && refs.length === 0);

  if (!missingLineRef && !missingPathRef) {
    return null;
  }

  const requirement = REQUIRED_LINE_SECTIONS.has(section)
    ? "repository path and line ref"
    : "repository path ref";

  return `${section} entry needs a backticked ${requirement}.`;
};

/** Checks map refs, invariant quotes and each cited path's Git status through the caller's readers. */
export const lintContextMap = (source: string, options: ContextLintOptions) => {
  const lines = structuralLines(source);
  const commit = contextCommit(source);
  const defects: LintDefect[] = [];
  const warnings: LintDefect[] = [];

  const add: AddIssue = (...args) => {
    const issue = lint(...args);

    (issue.severity === "defect" ? defects : warnings).push(issue);
  };

  const commitLine =
    lines.find((entry) => COMMIT.test(entry.original))?.line ?? null;

  const { pathStatus } = options;

  if (!isValidCommit(commit) || pathStatus === null) {
    add(
      "context-commit",
      commitLine,
      isValidCommit(commit)
        ? `Commit ${commit} does not resolve to a commit in this repository.`
        : "Commit must be a bare hexadecimal revision from 7 to 64 characters."
    );
  }

  const read = options.readRepoFile;
  const all = mapEntries(source);

  for (const section of CONTEXT_SECTIONS) {
    const sectionRangesForName = sectionRanges(lines, `## ${section}`);

    if (!sectionRangesForName.length) {
      if (section !== "Conventions") {
        add(
          "context-missing-section",
          null,
          `Context map has no ## ${section} section.`
        );
      }

      continue;
    }

    for (const entry of all.filter((item) => item.section === section)) {
      const { refs } = entry;

      const requirement = missingRefRequirement(section, refs, entry.text);

      if (requirement !== null) {
        add("context-missing-ref", entry.line, requirement);
      }

      const checked = refs.map((ref) =>
        checkReference(ref, entry.line, read, add)
      );

      if (section === "Invariants") {
        checkInvariantQuote(entry.text, entry.line, checked, add);
      }

      // A missing file already reports `context-ref-missing`, so it adds no second defect.
      const unclean =
        isValidCommit(commit) &&
        pathStatus !== null &&
        !entry.text.includes(MARKER)
          ? checked.filter(
              (item) =>
                item.content !== null &&
                pathStatus.get(item.ref.path) !== "committed"
            )
          : [];

      if (unclean.length > 0) {
        add(
          "context-uncommitted",
          entry.line,
          `Not committed and clean at Commit ${commit}: ${[...new Set(unclean.map((item) => item.ref.path))].join(", ")}; cite a committed path or add ${MARKER} to this entry.`
        );
      }
    }
  }

  const bytes = Buffer.byteLength(source, "utf-8");

  if (bytes > MAP_HARD_LIMIT) {
    add(
      "context-size",
      null,
      `Context map is ${bytes} UTF-8 bytes; the hard limit is ${MAP_HARD_LIMIT}.`
    );
  } else if (bytes > DEFAULT_MAP_BUDGET) {
    add(
      "context-size-warning",
      null,
      `Context map is ${bytes} UTF-8 bytes; the warning budget is ${DEFAULT_MAP_BUDGET}.`
    );
  }

  return { ok: defects.length === 0, defects, warnings };
};
