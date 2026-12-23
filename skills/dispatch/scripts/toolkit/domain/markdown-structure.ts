import { fenceOpener } from "../../lib/canonical-markdown.ts";

export interface StructuralLine {
  line: number;
  /** The line as structure: `prose`, but empty in a block quote. */
  text: string;
  /** The line without HTML comments; empty in a fence. */
  prose: string;
  original: string;
  /** In a fence that no block quote holds. */
  fenced: boolean;
}

/** A fence opener indented up to 3 spaces (CommonMark): its char, run length and info string; null when not one. */
export const openingFence = (line: string) =>
  // NOTE: the canonical info pattern stops at a stray CR, U+2028 or U+2029, so cut the line there first.
  fenceOpener(
    line.replace(/^ {0,3}/u, "").replace(/[\r\u2028\u2029][^]*$/u, "")
  );

/** A closer is bare (no info string), the opener's char, and at least the opener's length (CommonMark). */
export const closesFence = (
  line: string,
  opener: { readonly char: string; readonly len: number }
) => {
  const run = /^ {0,3}(?<cap1>`{3,}|~{3,})\s*$/u.exec(line)?.[1];

  return (
    run !== undefined && run.startsWith(opener.char) && run.length >= opener.len
  );
};

// NOTE: `<!--` inside a closed inline code span is literal (CommonMark); unmatched backticks stay literal too.
const commentOpenOutsideCode = (original: string, from: number) => {
  const run = /`+/gu;
  let cursor = from;

  for (;;) {
    const open = original.indexOf("<!--", cursor);

    if (open === -1) {
      return -1;
    }

    run.lastIndex = cursor;
    const opener = run.exec(original);

    if (!opener || opener.index > open) {
      return open;
    }

    cursor = run.lastIndex;
    let closer: RegExpExecArray | null;

    while (
      (closer = run.exec(original)) &&
      closer[0].length !== opener[0].length
    ) {
      void 0;
      // Skip backtick runs of other lengths.
    }

    if (closer) {
      cursor = run.lastIndex;
    }
  }
};

/** `line` with HTML comments removed, and whether a comment is still open at its end. */
const stripComments = (line: string, inComment: boolean) => {
  let text = "";
  let cursor = 0;
  let open = inComment;

  while (cursor < line.length) {
    if (open) {
      const close = line.indexOf("-->", cursor);

      if (close === -1) {
        break;
      }

      open = false;
      cursor = close + 3;
      continue;
    }

    const start = commentOpenOutsideCode(line, cursor);

    if (start === -1) {
      text += line.slice(cursor);
      break;
    }

    text += line.slice(cursor, start);
    open = true;
    cursor = start + 4;
  }

  return { text, inComment: open };
};

/** A block quote or list item that is open around a line; `indent` is the column of the item's content. */
type Container = { kind: "quote" } | { kind: "list"; indent: number };

const QUOTE_MARKER = /^ {0,3}> ?/u;
const LIST_MARKER = /^ {0,3}(?:[-*+]|\d+[.)]) +/u;

/** The width of the prefix that keeps `text` in `container`; null when the line leaves it. */
const prefixWidth = (text: string, container: Container, inFence: boolean) => {
  if (container.kind === "quote") {
    return QUOTE_MARKER.exec(text)?.[0].length ?? null;
  }

  const width = /^ */u.exec(text)?.[0].length ?? 0;

  // NOTE: CommonMark ends the item, and so its fence, at an under-indented line; authors write such code, so the fence runs to its closer.
  return width >= container.indent || text.trim() === "" || inFence
    ? Math.min(width, container.indent)
    : null;
};

/** The text of `line` inside the `open` containers, and how many of them still hold it. */
const insideContainers = (
  line: string,
  open: readonly Container[],
  inFence: boolean
) => {
  let rest = line;

  for (const [held, container] of open.entries()) {
    const width = prefixWidth(rest, container, inFence);

    if (width === null) {
      return { rest, held };
    }

    rest = rest.slice(width);
  }

  return { rest, held: open.length };
};

/** The containers that the markers at the start of `text` open, and the text after them. */
const openedContainers = (text: string) => {
  const opened: Container[] = [];
  let rest = text;

  for (;;) {
    const quote = QUOTE_MARKER.exec(rest)?.[0].length;
    const width = quote ?? LIST_MARKER.exec(rest)?.[0].length;

    if (width === undefined) {
      return { opened, rest };
    }

    opened.push(
      quote === undefined ? { kind: "list", indent: width } : { kind: "quote" }
    );
    rest = rest.slice(width);
  }
};

/** The lines of a document with the fences of its lists and block quotes recognised; loci are 1-based source lines. */
export const structuralLines = (source: string): StructuralLine[] => {
  const open: Container[] = [];
  let fence: ReturnType<typeof openingFence> = null;
  let inComment = false;

  return source.split(/\r?\n/u).map((original, index) => {
    const line = index + 1;

    const code = () => ({
      line,
      text: "",
      prose: "",
      original,
      fenced: open.every(({ kind }) => kind === "list"),
    });

    const { rest, held } = insideContainers(original, open, fence !== null);

    if (fence !== null && held === open.length) {
      fence = closesFence(rest, fence) ? null : fence;

      return code();
    }

    fence = null;
    open.length = held;

    let prose = original;

    // Containers and fences freeze inside an open HTML comment, so a commented-out example cannot swallow later sections.
    if (!inComment) {
      const entered = openedContainers(rest);

      open.push(...entered.opened);
      fence = openingFence(entered.rest);

      if (fence !== null && entered.opened.length === 0) {
        return code();
      }
    }

    // The bullet that a fence opens on stays structure, so a lint of bullets still sees it.
    if (fence === null) {
      ({ text: prose, inComment } = stripComments(original, inComment));
    }

    return {
      line,
      text: /^\s*>/u.test(prose) ? "" : prose,
      prose,
      original,
      fenced: false,
    };
  });
};

/** `[start, end)` offsets of each cell of a table row; outer pipes are optional and an escaped pipe stays inside its cell. */
export const cellSpans = (row: string) => {
  const spans: [number, number][] = [];
  let start = /^\s*\|?/u.exec(row)?.[0].length ?? 0;

  for (let index = start; index < row.length; index += 1) {
    if (row[index] !== "|") {
      continue;
    }

    let slashes = 0;

    for (let back = index - 1; back >= start && row[back] === "\\"; back -= 1) {
      slashes += 1;
    }

    if (slashes % 2 === 0) {
      spans.push([start, index]);
      start = index + 1;
    }
  }

  if (!spans.length || row.slice(start).trim() !== "") {
    spans.push([start, row.length]);
  }

  return spans;
};

/** The trimmed cells of a table row, with each escaped pipe unescaped. */
export const splitRow = (row: string) =>
  cellSpans(row).map(([start, end]) =>
    row.slice(start, end).trim().replaceAll("\\|", "|")
  );

export const isDetailWrapper = (text: string) =>
  /^(?:<details(?: open)?>|<\/details>|<summary>.*<\/summary>)$/u.test(
    text.trim()
  );

/** Whether `text` alone is a `<details>` or `<details open>` opener. */
export const isDetailOpen = (text: string) =>
  /^<details(?: open)?>$/u.test(text.trim());

/** Portable GFM fold: the blank lines around the body keep Markdown inside `<details>` rendering on GitHub, VS Code, and Antigravity. */
export const foldDetails = (
  summary: string,
  body: readonly string[],
  open = false
) => [
  open ? "<details open>" : "<details>",
  `<summary>${summary}</summary>`,
  "",
  ...body,
  "",
  "</details>",
];

/** Index ranges of each exact `heading` line up to the next `##` heading. */
export const sectionRanges = (
  lines: readonly StructuralLine[],
  heading: string
) =>
  lines.flatMap((entry, index) => {
    if (entry.text.trimEnd() !== heading) {
      return [];
    }

    const next = lines.findIndex(
      (later, laterIndex) => laterIndex > index && /^##\s+/u.test(later.text)
    );

    return [{ start: index, end: next === -1 ? lines.length : next }];
  });

/** Index ranges of each exact `subHeading` line inside `parentHeading`, up to the next `##`/`###` heading or `</details>` line. */
export const subsectionRanges = (
  lines: readonly StructuralLine[],
  parentHeading: string,
  subHeading: string
) =>
  sectionRanges(lines, parentHeading).flatMap((parent) =>
    lines.slice(parent.start, parent.end).flatMap((entry, offset) => {
      const start = parent.start + offset;

      if (entry.text.trimEnd() !== subHeading) {
        return [];
      }

      const next = lines.findIndex(
        (later, index) =>
          index > start &&
          index < parent.end &&
          (/^#{2,3}\s+/u.test(later.text) || later.text.trim() === "</details>")
      );

      return [{ start, end: next === -1 ? parent.end : next }];
    })
  );

/** The lines outside each exact `heading` section. */
export const withoutSection = (
  lines: readonly StructuralLine[],
  heading: string
) => {
  const ranges = sectionRanges(lines, heading);

  return lines.filter(
    (_line, index) =>
      !ranges.some(({ start, end }) => index >= start && index < end)
  );
};

/** GitHub-style heading anchor: lowercase, punctuation dropped, each whitespace char a hyphen. */
export const headingSlug = (heading: string) =>
  heading
    .trim()
    .toLowerCase()
    .replaceAll(/[^\p{L}\p{N}\s_-]/gu, "")
    .replaceAll(/\s/gu, "-");

const headingLevel = (text: string) =>
  /^(?<hashes>#{1,6})\s/u.exec(text)?.groups?.["hashes"]?.length;

/** The heading line whose slug is `anchor` through the line before the next heading of the same or a higher level, outside fences, quotes and comments; null when absent. */
export const sectionOf = (text: string, anchor: string, level?: number) => {
  const lines = structuralLines(text);

  const start = lines.findIndex(
    (line) =>
      headingSlug(line.text.replace(/^#{1,6}\s/u, "")) === anchor &&
      headingLevel(line.text) === (level ?? headingLevel(line.text) ?? -1)
  );

  const depth = headingLevel(lines[start]?.text ?? "") ?? 0;

  const end = lines.findIndex(
    (line, index) => index > start && (headingLevel(line.text) ?? 7) <= depth
  );

  return start === -1
    ? null
    : lines
        .slice(start, end === -1 ? undefined : end)
        .map(({ original }) => original)
        .join("\n")
        .trimEnd();
};

/** The `##`/`###` line equal to `heading` (case-insensitive) through the next heading of the same or a higher level; null when absent. */
export const helpSection = (lines: readonly string[], heading: string) => {
  const key = heading.toLowerCase();

  const start = lines.findIndex(
    (line) =>
      key !== "" && [`## ${key}`, `### ${key}`].includes(line.toLowerCase())
  );

  const first = lines[start];

  if (first === undefined) {
    return null;
  }

  const stop = first.startsWith("## ") ? /^#{1,2} /u : /^#{1,3} /u;

  const end = lines.findIndex(
    (line, index) => index > start && stop.test(line)
  );

  return {
    heading: first.replace(/^#{2,3} /u, ""),
    text: lines
      .slice(start, end === -1 ? undefined : end)
      .join("\n")
      .trimEnd(),
  };
};

/** The trimmed body under each line that `heading` matches, by its `title`; a repeated title keeps the last body. */
const bodiesByTitle = (source: string, heading: RegExp) => {
  const bodies = new Map<string, string>();
  let open: { title: string; rows: string[] } | undefined;

  const save = () => {
    if (open !== undefined) {
      bodies.set(open.title, open.rows.join("\n").trim());
    }
  };

  for (const line of structuralLines(source)) {
    const title = heading.exec(line.text)?.groups?.["title"];

    if (title === undefined) {
      open?.rows.push(line.original);
    } else {
      save();
      open = { title, rows: [] };
    }
  }

  save();

  return bodies;
};

/** The body of each `##` section, by title. */
export const sectionBodies = (source: string) =>
  bodiesByTitle(source, /^##\s+(?<title>.+?)\s*$/u);

/** The `##` and `###` titles whose own body differs between two texts, or that only one of them has. */
export const changedHeadings = (before: string, after: string) => {
  const heading = /^#{2,3}\s+(?<title>.+?)\s*$/u;
  const previous = bodiesByTitle(before, heading);
  const current = bodiesByTitle(after, heading);

  return [...new Set([...current.keys(), ...previous.keys()])].filter(
    (title) => previous.get(title) !== current.get(title)
  );
};
