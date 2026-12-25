// The only place that writes markup: text and attribute values are always escaped.

export interface HtmlElement {
  tag: string;
  attributes: Readonly<Record<string, string | true>>;
  children: readonly HtmlNode[];
  /** Only `styleElement` sets it: the children are written unescaped. */
  raw?: true;
}

export type HtmlNode = string | HtmlElement;

export const el = (
  tag: string,
  attributes: Record<string, string | true> = {},
  ...children: HtmlNode[]
): HtmlElement => ({ tag, attributes, children });

export const styleElement = (css: string): HtmlElement => {
  if (css.includes("</")) {
    throw new TypeError("A style text must not hold `</`");
  }

  return { ...el("style", {}, css), raw: true };
};

const VOID_TAGS = new Set([
  "area",
  "base",
  "br",
  "col",
  "embed",
  "hr",
  "img",
  "input",
  "link",
  "meta",
  "source",
  "track",
  "wbr",
]);

const ENTITIES = new Map([
  ["&", "&amp;"],
  ["<", "&lt;"],
  [">", "&gt;"],
  ['"', "&quot;"],
  // A literal CR would be read back as LF.
  ["\r", "&#13;"],
]);

const escapeHtml = (text: string) =>
  text
    // Other control characters are invalid in HTML, as a character or as a reference.
    .replaceAll(/(?![\t\n\f\r])\p{Cc}/gu, "\uFFFD")
    .replaceAll(/[&<>"\r]/gu, (char) => ENTITIES.get(char) ?? char);

export const renderHtml = (node: HtmlNode): string => {
  if (typeof node === "string") {
    return escapeHtml(node);
  }

  const { tag, attributes, children, raw } = node;

  const open = `<${tag}${Object.entries(attributes)
    .map(([name, value]) =>
      value === true ? ` ${name}` : ` ${name}="${escapeHtml(value)}"`
    )
    .join("")}>`;

  if (VOID_TAGS.has(tag)) {
    return open;
  }

  const content = children
    .map((child) =>
      raw && typeof child === "string" ? child : renderHtml(child)
    )
    .join("");

  return `${open}${content}</${tag}>`;
};

const UNSEEN_TAGS = new Set(["head", "style", "script"]);

const BLOCK_TAGS = new Set([
  "address",
  "article",
  "aside",
  "blockquote",
  "body",
  "br",
  "caption",
  "dd",
  "details",
  "div",
  "dl",
  "dt",
  "figcaption",
  "figure",
  "footer",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "header",
  "hr",
  "li",
  "main",
  "nav",
  "ol",
  "p",
  "pre",
  "section",
  "summary",
  "table",
  "tr",
  "ul",
]);

const CELL_TAGS = new Set(["td", "th"]);

const seenText = (node: HtmlNode): string => {
  if (typeof node === "string") {
    return node;
  }

  const { tag, attributes, children } = node;

  if (UNSEEN_TAGS.has(tag)) {
    return "";
  }

  const closed = tag === "details" && attributes["open"] === undefined;

  const content = children
    .filter(
      (child) =>
        !closed || (typeof child !== "string" && child.tag === "summary")
    )
    .map(seenText)
    .join("");

  const text = tag === "summary" ? `[+] ${content}` : content;

  if (BLOCK_TAGS.has(tag)) {
    return `\n${text}\n`;
  }

  return CELL_TAGS.has(tag) ? `${text} ` : text;
};

/** What a reader sees before expanding anything, one block per line. */
export const visibleText = (node: HtmlNode): string =>
  seenText(node)
    .replaceAll(/[ \t]*\n\s*/gu, "\n")
    .trim();
