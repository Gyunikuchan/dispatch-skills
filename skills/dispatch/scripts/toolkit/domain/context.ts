import path from "node:path";

import { toPosixPath } from "../../lib/fs-ext.ts";
import { keysOf } from "./defined.ts";
import { linter, partitionFindings } from "./document-lint.ts";
import type { LintDefect } from "./document-lint.ts";
import {
  codeSpans,
  sectionsNamed,
  structuralLines,
} from "./markdown-structure.ts";
import {
  lineRangeFits,
  parseLineRef,
  safeRelativePath,
} from "./relative-path.ts";
import type { FileRef } from "./relative-path.ts";

/** In template order. */
const SECTION_REFS = {
  Map: "line",
  Flows: "line",
  Invariants: "line",
  Coverage: "path",
  Precedent: "path",
  Conventions: "line",
  Surprises: "line",
  "Not covered": null,
} as const;

type ContextSection = keyof typeof SECTION_REFS;

/** Map byte budget rendered into the explorer brief and the warning threshold for context maps. */
export const DEFAULT_MAP_BUDGET = 16_384;

const lint = linter({
  "context-ref-unsafe": "defect",
  "context-ref-missing": "defect",
  "context-ref-range": "defect",
  "context-quote-missing": "warning",
  "context-quote-mismatch": "defect",
  "context-commit": "defect",
  "context-uncommitted": "warning",
  "context-missing-section": "warning",
  "context-missing-ref": "warning",
  "context-size-warning": "warning",
});

/** Whether a cited path is committed and clean at the map's `Commit:`. */
export type ContextPathStatus = "committed" | "uncommitted";

type ReadRepoFile = (relativePath: string) => string | null;

interface ContextLintOptions {
  readRepoFile: ReadRepoFile;
  isRepoFolder: (relativePath: string) => boolean;
  /** Status per cited path; `null` when Git cannot resolve `Commit:`. */
  pathStatus: ReadonlyMap<string, ContextPathStatus> | null;
}

const MARKER = "(uncommitted)";

const COMMIT = /^>\s*\*\*Commit:\*\*\s*(?<cap1>.*?)\s*$/u;

// A command, glob, package name, URL or web route claims no path.
const NO_PATH_CLAIM = /[\s*?{}<>$|]|:\/\/|^[@/]/u;

// Lines of a file; with no file before them they belong to an earlier token.
const LINED = /^(?<cap1>.*?):(?<cap2>L?\d+(?:-L?\d+)?(?:,L?\d+(?:-L?\d+)?)*)$/u;

/** `plainUnlessExists`: the token is a reference only when its path exists below the repository root. */
const inlineReferences = (text: string, readRepoFile: ReadRepoFile) => {
  const earlier: { path: string; plainUnlessExists: boolean }[] = [];

  return codeSpans(text)
    .flatMap((span) => {
      // A backslash citation reads as its POSIX form, so Git and the file checks see one path.
      const token = toPosixPath(span.trim());
      const [, file = token, ranges] = LINED.exec(token) ?? [];
      const claim = ranges === undefined ? /\/|^[A-Za-z]:/u : /[/.]/u;

      const read =
        file === ""
          ? earlier.findLast(
              (item) =>
                readRepoFile(item.path) !== null ||
                (!item.plainUnlessExists && /[^/]\.[^/]+$/u.test(item.path))
            )
          : {
              path: path.posix.normalize(file).replace(/(?<=[^/])\/+$/u, ""),
              plainUnlessExists: NO_PATH_CLAIM.test(token) || !claim.test(file),
            };

      if (!read) {
        return [];
      }

      earlier.push(read);

      return (
        ranges
          ?.split(",")
          .flatMap((range) => parseLineRef(`${read.path}:${range}`) ?? []) ?? [
          { path: read.path, start: null, end: null },
        ]
      ).map((ref) => ({ ...ref, plainUnlessExists: read.plainUnlessExists }));
    })
    .filter((ref) => !ref.plainUnlessExists || safeRelativePath(ref.path));
};

const quoteFrom = (text: string) => {
  const last = [
    ...text.matchAll(/"(?<cap1>(?:\\.|[^"\\])*)"|“(?<cap2>[^”]*)”/gu),
  ].at(-1);

  return (last?.[1] ?? last?.[2] ?? "")
    .replaceAll(String.raw`\"`, '"')
    .replaceAll(String.raw`\\`, "\\");
};

const normalizeWhitespace = (value: string) =>
  value.replaceAll(/\s+/gu, " ").trim();

export const parseContextMap = (source: string, readRepoFile: ReadRepoFile) => {
  const lines = structuralLines(source);
  const commitLine = lines.find((entry) => COMMIT.test(entry.original));
  const commit = COMMIT.exec(commitLine?.original ?? "")?.[1] ?? "";

  return {
    commit: /^[0-9a-f]{7,64}$/iu.test(commit) ? commit : null,
    commitLine: commitLine?.line ?? null,
    sections: keysOf(SECTION_REFS).map((section) => {
      const found = sectionsNamed(lines, `## ${section}`);

      return {
        section,
        present: found.length > 0,
        entries: found
          .flatMap(({ body }) => body)
          .map((entry) => ({ line: entry.line, text: entry.text.trim() }))
          .filter(({ text }) => text)
          .map((entry) => ({
            ...entry,
            section,
            refs: inlineReferences(entry.text, readRepoFile),
          })),
      };
    }),
    bytes: Buffer.byteLength(source, "utf-8"),
  };
};

type ContextMap = ReturnType<typeof parseContextMap>;

export const mapEntries = (map: ContextMap) =>
  map.sections.flatMap((section) => section.entries);

export const citedPaths = (map: ContextMap) => [
  ...new Set(
    mapEntries(map)
      .flatMap((entry) => entry.refs.map((ref) => ref.path))
      .filter(safeRelativePath)
  ),
];

type AddIssue = (...args: Parameters<typeof lint>) => void;

const checkReference = (
  ref: FileRef,
  line: number,
  { readRepoFile, isRepoFolder }: ContextLintOptions,
  add: AddIssue
) => {
  const failed = (
    code: Parameters<AddIssue>[0],
    message: string,
    content: string | null = null
  ) => {
    add(code, line, message);

    return { ref, content, lines: null };
  };

  if (!safeRelativePath(ref.path)) {
    return failed(
      "context-ref-unsafe",
      `Reference path "${ref.path}" is absolute or escapes the repository root.`
    );
  }

  // A folder has no text; the empty string marks it as present.
  const content =
    readRepoFile(ref.path) ??
    (ref.start === null && isRepoFolder(ref.path) ? "" : null);

  if (content === null) {
    return failed(
      "context-ref-missing",
      `Referenced repository file is missing or unreadable: ${ref.path}.`
    );
  }

  if (ref.start !== null && !lineRangeFits(ref, content)) {
    return failed(
      "context-ref-range",
      `Reference line range ${ref.start}-${ref.end} is outside ${ref.path}.`,
      content
    );
  }

  const lines = content.split(/\r?\n/u);

  return {
    ref,
    content,
    lines: ref.start === null ? null : lines.slice(ref.start - 1, ref.end),
  };
};

const checkInvariantQuote = (
  text: string,
  line: number,
  checked: readonly ReturnType<typeof checkReference>[],
  add: AddIssue
) => {
  const quote = normalizeWhitespace(quoteFrom(text));

  if (!quote) {
    add(
      "context-quote-missing",
      line,
      "Invariant entry needs a verbatim quote in double quotes."
    );

    return;
  }

  const cited = checked.flatMap(({ ref, lines }) =>
    lines ? [{ ...ref, text: normalizeWhitespace(lines.join("\n")) }] : []
  );

  if (cited.length > 0 && !cited.some((item) => item.text.includes(quote))) {
    add(
      "context-quote-mismatch",
      line,
      `Invariant quote does not appear in ${cited.map((ref) => `${ref.path}:${ref.start}-${ref.end}`).join(", ")}.`
    );
  }
};

const missingRefRequirement = (
  section: ContextSection,
  refs: readonly FileRef[],
  text: string
) => {
  const needed = SECTION_REFS[section];

  return needed !== null &&
    refs.length === 0 &&
    !(section === "Coverage" && /\bnot covered\b/iu.test(text))
    ? `${section} entry needs a backticked repository path${needed === "line" ? " and line" : ""} ref.`
    : null;
};

export const lintContextMap = (
  { commit, commitLine, sections, bytes }: ContextMap,
  options: ContextLintOptions
) => {
  const { pathStatus, readRepoFile, isRepoFolder } = options;
  const found: LintDefect[] = [];

  const add: AddIssue = (...args) => {
    found.push(lint(...args));
  };

  if (commit === null || pathStatus === null) {
    add(
      "context-commit",
      commitLine,
      commit === null
        ? "Commit must be a bare hexadecimal revision from 7 to 64 characters."
        : `Commit ${commit} does not resolve to a commit in this repository.`
    );
  }

  for (const { section, present, entries } of sections) {
    if (!present) {
      if (section !== "Conventions") {
        add(
          "context-missing-section",
          null,
          `Context map has no ## ${section} section.`
        );
      }

      continue;
    }

    for (const entry of entries) {
      // Elsewhere a token without a line is plain text.
      const refs = entry.refs.filter(
        (ref) =>
          (ref.start !== null || SECTION_REFS[section] === "path") &&
          (!ref.plainUnlessExists ||
            readRepoFile(ref.path) !== null ||
            isRepoFolder(ref.path))
      );

      const requirement = missingRefRequirement(section, refs, entry.text);

      if (requirement !== null) {
        add("context-missing-ref", entry.line, requirement);
      }

      const checked = refs.map((ref) =>
        checkReference(ref, entry.line, options, add)
      );

      if (section === "Invariants") {
        checkInvariantQuote(entry.text, entry.line, checked, add);
      }

      // A missing file already reports `context-ref-missing`, so it adds no second defect.
      const unclean =
        commit !== null && pathStatus !== null && !entry.text.includes(MARKER)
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

  if (bytes > DEFAULT_MAP_BUDGET) {
    add(
      "context-size-warning",
      null,
      `Context map is ${bytes} UTF-8 bytes; the warning budget is ${DEFAULT_MAP_BUDGET}.`
    );
  }

  return partitionFindings(found);
};
