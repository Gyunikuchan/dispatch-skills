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

// CommonMark spans close on a backtick run of the opener's exact length.
export const CODE_SPAN =
  /(?<!`)(?<cap1>`+)(?!`)(?<cap2>[\s\S]*?)(?<!`)\1(?!`)/gu;

/** The text inside each code span. */
export const codeSpans = (text: string) =>
  [...text.matchAll(CODE_SPAN)].map((match) => match[2] ?? "");

const CODE_OR_COMMENT = new RegExp(`${CODE_SPAN.source}|<!--`, "gu");

// NOTE: `<!--` inside a closed inline code span is literal (CommonMark); unmatched backticks stay literal too.
const commentOpenOutsideCode = (original: string, from: number) => {
  const opener = [...original.slice(from).matchAll(CODE_OR_COMMENT)].find(
    ([match]) => match === "<!--"
  );

  return opener ? from + opener.index : -1;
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

// SECTION: Outline

/** A heading with the lines beneath it. */
interface Section {
  level: number;
  title: string;
  heading: StructuralLine;
  /** The lines up to the next listed heading of the same or a higher level. */
  body: readonly StructuralLine[];
}

const HEADING = /^(?<marks>#{1,6})\s+(?<title>[^]*?)\s*$/u;

/** The sections that the headings of the listed `levels` open, in document order; a heading of another level is body text. */
export const outline = (
  lines: readonly StructuralLine[],
  levels: readonly number[] = [1, 2, 3, 4, 5, 6]
): Section[] => {
  const headings = lines.flatMap((heading, index) => {
    const { marks = "", title = "" } = HEADING.exec(heading.text)?.groups ?? {};

    return levels.includes(marks.length)
      ? [{ level: marks.length, title, heading, index }]
      : [];
  });

  return headings.map(({ index, ...section }, at) => {
    const end = headings
      .slice(at + 1)
      .find(({ level }) => level <= section.level)?.index;

    return { ...section, body: lines.slice(index + 1, end) };
  });
};

/** The lines above the first heading of `level`, and the sections of that level. */
export const splitSections = (
  lines: readonly StructuralLine[],
  level: number
) => {
  const sections = outline(lines, [level]);
  const [first] = sections;

  return {
    lead: first ? lines.slice(0, lines.indexOf(first.heading)) : lines,
    sections,
  };
};

const isNamed = (heading: string) => (section: Section) =>
  section.heading.text.trimEnd() === heading;

/** Each `##` section with exactly this `heading` line. */
export const sectionsNamed = (
  lines: readonly StructuralLine[],
  heading: string
) => outline(lines, [2]).filter(isNamed(heading));

/** Each `###` section with exactly this `heading` line inside a `parentHeading` section; a `</details>` line also ends it. */
export const subsectionsNamed = (
  lines: readonly StructuralLine[],
  parentHeading: string,
  heading: string
) =>
  sectionsNamed(lines, parentHeading).flatMap(({ body }) =>
    outline(body, [3])
      .filter(isNamed(heading))
      .map((section) => {
        const fold = section.body.findIndex(
          ({ text }) => text.trim() === "</details>"
        );

        return {
          ...section,
          body: section.body.slice(0, fold === -1 ? undefined : fold),
        };
      })
  );

/** The lines outside each exact `heading` section. */
export const withoutSection = (
  lines: readonly StructuralLine[],
  heading: string
) => {
  const dropped = new Set(
    sectionsNamed(lines, heading).flatMap((section) => [
      section.heading,
      ...section.body,
    ])
  );

  return lines.filter((line) => !dropped.has(line));
};

export const authoredText = (lines: readonly StructuralLine[]) =>
  lines.map(({ original }) => original).join("\n");

/** A section as authored, from its heading line. */
export const sectionText = ({ heading, body }: Section) =>
  authoredText([heading, ...body]).trimEnd();

/** GitHub-style heading anchor: lowercase, punctuation dropped, each whitespace char a hyphen. */
export const headingSlug = (heading: string) =>
  heading
    .trim()
    .toLowerCase()
    .replaceAll(/[^\p{L}\p{N}\s_-]/gu, "")
    .replaceAll(/\s/gu, "-");

/** The text of the section whose heading slug is `anchor`; null when absent. */
export const sectionOf = (text: string, anchor: string) => {
  const section = outline(structuralLines(text)).find(
    ({ title }) => headingSlug(title) === anchor
  );

  return section ? sectionText(section) : null;
};

const helpSections = (text: string) =>
  outline(structuralLines(text), [1, 2, 3]).filter(({ level }) => level > 1);

export const helpHeadings = (text: string) =>
  helpSections(text).map(({ title }) => title);

/** The `##` or `###` section whose heading equals `heading` (case-insensitive); null when absent. */
export const helpSection = (text: string, heading: string) => {
  const key = heading.toLowerCase();

  const section = helpSections(text).find(
    ({ title }) => key !== "" && title.toLowerCase() === key
  );

  return section
    ? { heading: section.title, text: sectionText(section) }
    : null;
};

/** The body of each `##` section, by title; a repeated title keeps the last body. */
export const sectionBodies = (source: string) =>
  new Map(
    outline(structuralLines(source), [2]).map(({ title, body }) => [
      title,
      authoredText(body).trim(),
    ])
  );

/** The body of each `##` and `###` section without its `###` sections, by title. */
const ownBodies = (source: string) =>
  new Map(
    outline(structuralLines(source), [2, 3]).map(({ title, body }) => [
      title,
      authoredText(splitSections(body, 3).lead).trim(),
    ])
  );

/** The `##` and `###` titles whose own body differs between two texts, or that only one of them has. */
export const changedHeadings = (before: string, after: string) => {
  const previous = ownBodies(before);
  const current = ownBodies(after);

  return [...new Set([...current.keys(), ...previous.keys()])].filter(
    (title) => previous.get(title) !== current.get(title)
  );
};
