import path from "node:path";

import { toPosixPath } from "../../lib/fs-ext.ts";
import { keysOf } from "./defined.ts";
import { linter, partitionFindings } from "./document-lint.ts";
import type { LintDefect } from "./document-lint.ts";
import {
  CODE_SPAN,
  codeSpans,
  sectionsNamed,
  structuralLines,
} from "./markdown-structure.ts";
import {
  lineCount,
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
  /** Files of the map's `Commit:`. */
  files: readonly string[];
  /** Status per cited path; `null` when Git cannot resolve `Commit:`. */
  pathStatus: ReadonlyMap<string, ContextPathStatus> | null;
}

const MARKER = "(uncommitted)";

const COMMIT = /^>\s*\*\*Commit:\*\*\s*(?<cap1>.*?)\s*$/u;

// A command, glob, package name, URL or web route claims no path.
const NO_PATH_CLAIM = /[\s*?{}<>$|]|:\/\/|^[@/]/u;

// Lines of a file; with no file before them they belong to an earlier token.
const LINED = /^(?<cap1>.*?):(?<cap2>L?\d+(?:-L?\d+)?(?:,L?\d+(?:-L?\d+)?)*)$/u;

const EXTENSION = /[^/]\.[^/]+$/u;

/** A code span's POSIX token, split into its file part and its lines. */
const spanParts = (span: string) => {
  // A backslash citation reads as its POSIX form, so Git and the file checks see one path.
  const token = toPosixPath(span.trim());
  const [, file = token, ranges] = LINED.exec(token) ?? [];

  return {
    token,
    file,
    ranges,
    path: path.posix.normalize(file).replace(/(?<=[^/])\/+$/u, ""),
  };
};

/** `plainUnlessExists`: the token is a reference only when its path exists below the repository root. */
const inlineReferences = (text: string, readRepoFile: ReadRepoFile) => {
  const earlier: { path: string; plainUnlessExists: boolean }[] = [];

  return codeSpans(text)
    .flatMap((span) => {
      const { token, file, ranges, path: filePath } = spanParts(span);
      const claim = ranges === undefined ? /\/|^[A-Za-z]:/u : /[/.]/u;

      const read =
        file === ""
          ? earlier.findLast(
              (item) =>
                readRepoFile(item.path) !== null ||
                (!item.plainUnlessExists && EXTENSION.test(item.path))
            )
          : {
              path: filePath,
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

const QUOTED = /"(?<cap1>(?:\\.|[^"\\])*)"|“(?<cap2>[^”]*)”/gu;

const quoteFrom = (text: string) => {
  const last = [...text.matchAll(QUOTED)].at(-1);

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

type RepoReaders = Pick<
  ContextLintOptions,
  "files" | "readRepoFile" | "isRepoFolder"
>;

/** Committed files that a short reference can stand for; none when it is a full committed path. */
const matchingFiles = (files: readonly string[], short: string) =>
  files.includes(short)
    ? []
    : files.filter((file) => file.endsWith(`/${short}`));

type MapReference = ReturnType<typeof inlineReferences>[number];

/** The references of an entry that must hold; elsewhere a token is plain text. */
const checkedReferences = (
  section: ContextSection,
  refs: readonly MapReference[],
  { files, readRepoFile, isRepoFolder }: RepoReaders
) =>
  refs.filter((ref) => {
    if (ref.start === null && SECTION_REFS[section] !== "path") {
      return false;
    }

    if (
      !ref.plainUnlessExists ||
      readRepoFile(ref.path) !== null ||
      isRepoFolder(ref.path)
    ) {
      return true;
    }

    // A bare file name is a reference when a committed file has it; else it can be a symbol.
    return (
      ref.start === null &&
      !ref.path.includes("/") &&
      EXTENSION.test(ref.path) &&
      !NO_PATH_CLAIM.test(ref.path) &&
      (files.includes(ref.path) || matchingFiles(files, ref.path).length > 0)
    );
  });

const MAX_CANDIDATES = 5;

const candidateNote = (matches: readonly string[]) => {
  const rest = matches.length - MAX_CANDIDATES;

  return matches.length === 0
    ? ""
    : ` Committed files that end with it: ${matches.slice(0, MAX_CANDIDATES).join(", ")}${rest > 0 ? ` and ${rest} more` : ""}.`;
};

const checkReference = (
  ref: FileRef,
  line: number,
  { files, readRepoFile, isRepoFolder }: ContextLintOptions,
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
      `Referenced repository file is missing or unreadable: ${ref.path}.${candidateNote(matchingFiles(files, ref.path))}`
    );
  }

  if (ref.start !== null && !lineRangeFits(ref, content)) {
    return failed(
      "context-ref-range",
      `Reference line range ${ref.start}-${ref.end} is outside ${ref.path} (has ${lineCount(content)} line(s)).`,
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

const QUOTE_SNIPPET_MAX = 80;

const findQuoteRange = (content: string, quote: string) => {
  const index = normalizeWhitespace(content).indexOf(quote);

  if (index === -1) {
    return null;
  }

  let offset = 0;
  let start = 0;
  let end = 0;

  for (const [at, raw] of content.split(/\r?\n/u).entries()) {
    const part = normalizeWhitespace(raw);

    if (part === "") {
      continue;
    }

    const from = offset === 0 ? 0 : offset + 1;
    const to = from + part.length;

    if (start === 0 && to > index) {
      start = at + 1;
    }

    if (to >= index + quote.length) {
      end = at + 1;
      break;
    }

    offset = to;
  }

  return start > 0 && end >= start ? `${start}-${end}` : null;
};

const quoteHint = (
  quote: string,
  cited: readonly { path: string; content: string; text: string }[]
) => {
  for (const item of cited) {
    const range = findQuoteRange(item.content, quote);

    if (range !== null) {
      return ` found at ${item.path}:${range}.`;
    }
  }

  const snippet = cited[0]?.text.slice(0, QUOTE_SNIPPET_MAX) ?? "";

  return snippet === "" ? "" : ` cited range reads: "${snippet}".`;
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

  const cited = checked.flatMap(({ ref, content, lines }) =>
    lines && content !== null
      ? [{ ...ref, content, text: normalizeWhitespace(lines.join("\n")) }]
      : []
  );

  if (cited.length > 0 && !cited.some((item) => item.text.includes(quote))) {
    add(
      "context-quote-mismatch",
      line,
      `Invariant quote does not appear in ${cited.map((ref) => `${ref.path}:${ref.start}-${ref.end}`).join(", ")}.${quoteHint(quote, cited)}`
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

/** The line with the path part of each short code span replaced by its full path. */
const completeLine = (
  line: string,
  section: ContextSection,
  full: ReadonlyMap<string, string>,
  fixed: Set<string>
) => {
  // A code span inside an invariant's quote is source text.
  const quoted =
    section === "Invariants"
      ? [...line.matchAll(QUOTED)].map((match) => ({
          start: match.index,
          end: match.index + match[0].length,
        }))
      : [];

  return line.replaceAll(
    CODE_SPAN,
    (whole: string, ticks: string, inner: string, at: number) => {
      const { file, path: short } = spanParts(inner);
      const to = full.get(short);

      if (
        file === "" ||
        to === undefined ||
        quoted.some(({ start, end }) => at > start && at < end)
      ) {
        return whole;
      }

      fixed.add(`${file} -> ${to}`);
      const from = inner.indexOf(inner.trim());

      return `${ticks}${inner.slice(0, from)}${to}${inner.slice(from + file.length)}${ticks}`;
    }
  );
};

/** Completes each missing reference that exactly one committed file ends with. */
export const repairContextMap = (source: string, readers: RepoReaders) => {
  const { files, readRepoFile, isRepoFolder } = readers;
  const lines = source.split(/(?<=\n)/u);
  const fixed = new Set<string>();

  for (const entry of mapEntries(parseContextMap(source, readRepoFile))) {
    const full = new Map(
      checkedReferences(entry.section, entry.refs, readers).flatMap((ref) => {
        const [match, ...others] =
          safeRelativePath(ref.path) &&
          readRepoFile(ref.path) === null &&
          !isRepoFolder(ref.path)
            ? matchingFiles(files, ref.path)
            : [];

        return match === undefined || others.length > 0
          ? []
          : [[ref.path, match] as const];
      })
    );

    if (full.size > 0) {
      const at = entry.line - 1;
      lines[at] = completeLine(lines[at] ?? "", entry.section, full, fixed);
    }
  }

  return { source: lines.join(""), fixed: [...fixed] };
};

export const lintContextMap = (
  { commit, commitLine, sections, bytes }: ContextMap,
  options: ContextLintOptions
) => {
  const { pathStatus } = options;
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
      const refs = checkedReferences(section, entry.refs, options);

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
