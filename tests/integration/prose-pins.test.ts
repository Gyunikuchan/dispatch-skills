// Whole-tree guard: a test literal that repeats shipped prose pins its wording and blocks prose moves.
// A pin stays only when it guards code-doc parity, a parsed anchor or a user gate, and carries a `// NOTE: parity|anchor|gate:` line naming it.
// Goldens own rendered-clause coverage and the duplicate check below owns one-home rules, so neither is a pin reason.

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";

import {
  closesFence,
  openingFence,
} from "../../skills/dispatch/scripts/toolkit/domain/markdown-structure.ts";
import { slotText } from "../../skills/dispatch/scripts/toolkit/domain/prompt.ts";
import { OVERLAY_ROOT } from "./scan.ts";

/** Words in a doc sentence that make it a pin; shorter sentences are too generic to attribute to a doc. */
export const SENTENCE_FLOOR = 3;

/** Consecutive words of one doc sentence that make a pin even when the literal holds only part of it. */
export const FRAGMENT_WORDS = 8;

// A regex alternation, character class, interpolation or any-match breaks word contiguity.
const WILDCARD = "\u0000";

export interface Literal {
  line: number;
  text: string;
}

export interface SourceFile {
  path: string;
  text: string;
}

// SECTION: Doc sentences

const wordOf = (token: string) =>
  token.replaceAll(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "").toLowerCase();

const wordsOf = (text: string) =>
  text.split(/\s+/u).map(wordOf).filter(Boolean);

const stripMarkup = (text: string) =>
  text
    .replaceAll(/\[(?<label>[^\]]*)\]\([^)]*\)/gu, "$<label>")
    .replaceAll(/<\/?(?:details|summary|br|p)>/gu, " ")
    .replaceAll(/[`*]/gu, "");

interface Block {
  text: string;
  /** A table cell: a unit of its own that needs no terminal punctuation. */
  cell: boolean;
}

/** Prose blocks of a Markdown file: no fenced code, headings or table rules; table rows split into prose cells. */
const proseBlocks = (markdown: string) => {
  const blocks: Block[] = [];
  let current: string[] = [];
  let fence: ReturnType<typeof openingFence> = null;

  const flush = () => {
    if (current.length > 0) {
      blocks.push({ text: current.join(" "), cell: false });
      current = [];
    }
  };

  for (const raw of markdown.split(/\r?\n/u)) {
    const line = raw.trim();

    if (fence !== null) {
      flush();
      fence = closesFence(line, fence) ? null : fence;
    } else if (openingFence(line) !== null) {
      flush();
      fence = openingFence(line);
    } else if (line === "" || /^#{1,6}\s/u.test(line)) {
      flush();
    } else if (line.startsWith("|")) {
      flush();

      if (!/^\|[\s:|-]*$/u.test(line)) {
        blocks.push(
          ...line
            .split(/(?<!\\)\|/u)
            .filter((cell) => !cell.trim().startsWith("`"))
            .map((text) => ({ text, cell: true }))
        );
      }
    } else if (/^(?:[-*+]|\d+\.)\s/u.test(line)) {
      flush();
      current.push(line.replace(/^(?:[-*+]|\d+\.)\s+/u, ""));
    } else {
      current.push(line.replace(/^>\s*/u, ""));
    }
  }

  flush();

  return blocks;
};

/** Word arrays of the doc sentences that count as pins: any unit of `FRAGMENT_WORDS` words or more; below that a table cell or a capitalised unit ending in a full stop, so labels and enum lists are not sentences. */
export const docSentences = (markdown: string) =>
  proseBlocks(markdown)
    .flatMap(({ text, cell }) =>
      stripMarkup(text)
        .split(/(?<=[.!?])\s+(?=[\p{Lu}\p{N}"'(])/u)
        .map((sentence) => ({ sentence: sentence.trim(), cell }))
    )
    .map(({ sentence, cell }) => ({
      cell,
      sentence,
      words: wordsOf(sentence),
    }))
    .filter(
      ({ cell, sentence, words }) =>
        words.length >= FRAGMENT_WORDS ||
        (words.length >= SENTENCE_FLOOR &&
          (cell || /^\p{Lu}.*[.!?]$/su.test(sentence)))
    )
    .map(({ words }) => words);

// SECTION: Test literals

/** Regex source as literal text: `\s` is a space and `\b` vanishes; any other construct becomes a wildcard. */
const regexText = (body: string) => {
  let out = "";
  let index = 0;

  while (index < body.length) {
    const char = body.charAt(index);
    const next = body.charAt(index + 1);

    if (char === "\\") {
      index += 2;

      if (/[sntr]/u.test(next)) {
        out += " ";
        index += /[+*]/u.test(body.charAt(index)) ? 1 : 0;
      } else if (!/[bB]/u.test(next)) {
        out += /[\p{L}\p{N}]/u.test(next) ? WILDCARD : next;
      }
    } else if (char === "[") {
      index = body.indexOf("]", index + 1) + 1 || body.length;
      out += WILDCARD;
    } else if (char === "{") {
      index = body.indexOf("}", index) + 1 || body.length;
      out += WILDCARD;
    } else if (char === "(") {
      const prefix = /^\?(?:[:=!]|<[=!]|<[^>]*>)/u.exec(
        body.slice(index + 1)
      )?.[0];

      index += 1 + (prefix?.length ?? 0);
      out += WILDCARD;
    } else if (/[).|^$*+?]/u.test(char)) {
      index += 1;
      out += WILDCARD;
    } else {
      index += 1;
      out += char;
    }
  }

  return out;
};

const REGEX_KEYWORDS = new Set([
  "return",
  "typeof",
  "case",
  "in",
  "of",
  "delete",
  "void",
  "throw",
  "new",
  "else",
  "do",
  "yield",
  "await",
]);

// A test title names behaviour and is not an assertion, so its literal is not a pin.
const TITLE_CALLEES = new Set(["test", "it", "describe", "suite"]);

/** Single pass over TypeScript source that collects string, template and regex-source literals. */
class LiteralScanner {
  readonly literals: Literal[] = [];
  private readonly source: string;
  private pos = 0;
  private line = 1;
  // True after a token that ends a value, where `/` divides and does not open a regex.
  private afterValue = false;
  private lastWord = "";
  // True between a title callee's opening parenthesis and its first token.
  private titleNext = false;

  constructor(source: string) {
    this.source = source;
  }

  scan(untilBrace: boolean) {
    let depth = 0;

    while (this.pos < this.source.length) {
      const char = this.source.charAt(this.pos);

      if (char === "}" && untilBrace && depth === 0) {
        this.step();

        return;
      }

      depth += this.token(char);
    }
  }

  private step(count = 1) {
    for (
      let taken = 0;
      taken < count && this.pos < this.source.length;
      taken += 1
    ) {
      this.line += this.source.charAt(this.pos) === "\n" ? 1 : 0;
      this.pos += 1;
    }
  }

  private escaped() {
    const char = this.source.charAt(this.pos + 1);
    this.step(2);

    return /[ntr]/u.test(char) ? " " : char;
  }

  private push(startLine: number, text: string, isTitle: boolean) {
    if (!isTitle) {
      this.literals.push({ line: startLine, text });
    }
  }

  private readQuoted(quote: string, isTitle: boolean) {
    const startLine = this.line;
    let text = "";
    this.step();

    while (
      this.pos < this.source.length &&
      this.source.charAt(this.pos) !== quote
    ) {
      if (this.source.charAt(this.pos) === "\\") {
        text += this.escaped();
      } else {
        text += this.source.charAt(this.pos);
        this.step();
      }
    }

    this.step();
    this.push(startLine, text, isTitle);
  }

  private readTemplate(isTitle: boolean) {
    const startLine = this.line;
    let text = "";
    this.step();

    while (
      this.pos < this.source.length &&
      this.source.charAt(this.pos) !== "`"
    ) {
      if (this.source.charAt(this.pos) === "\\") {
        text += this.escaped();
      } else if (this.source.startsWith("${", this.pos)) {
        text += WILDCARD;
        this.step(2);
        this.scan(true);
      } else {
        text += this.source.charAt(this.pos);
        this.step();
      }
    }

    this.step();
    this.push(startLine, text, isTitle);
  }

  private readRegex() {
    const startLine = this.line;
    let body = "";
    let inClass = false;
    this.step();

    while (
      this.pos < this.source.length &&
      (inClass || this.source.charAt(this.pos) !== "/")
    ) {
      const char = this.source.charAt(this.pos);

      if (char === "\\") {
        body += this.source.slice(this.pos, this.pos + 2);
        this.step(2);
        continue;
      }

      if (char === "[") {
        inClass = true;
      } else if (char === "]") {
        inClass = false;
      }

      body += char;
      this.step();
    }

    this.step();

    while (/[a-z]/u.test(this.source.charAt(this.pos))) {
      this.step();
    }

    this.push(startLine, regexText(body), false);
  }

  private skipComment(char: string) {
    const next = this.source.charAt(this.pos + 1);

    if (char === "/" && next === "/") {
      while (
        this.pos < this.source.length &&
        this.source.charAt(this.pos) !== "\n"
      ) {
        this.step();
      }

      return true;
    }

    if (char === "/" && next === "*") {
      const end = this.source.indexOf("*/", this.pos + 2);
      this.step((end === -1 ? this.source.length : end + 2) - this.pos);

      return true;
    }

    return false;
  }

  private readWord() {
    const word =
      /^[\p{L}\p{N}_$]+/u.exec(this.source.slice(this.pos))?.[0] ?? "";

    this.step(word.length);
    this.lastWord = word;
    this.afterValue = !REGEX_KEYWORDS.has(word);
  }

  /** Consumes one token and returns its brace depth change. */
  private token(char: string) {
    const wasTitle = this.titleNext;

    if (char === '"' || char === "'") {
      this.titleNext = false;
      this.readQuoted(char, wasTitle);
      this.afterValue = true;
    } else if (char === "`") {
      this.titleNext = false;
      this.readTemplate(wasTitle);
      this.afterValue = true;
    } else if (this.skipComment(char)) {
      return 0;
    } else if (/\s/u.test(char)) {
      this.step();
    } else {
      this.titleNext = false;

      return this.codeToken(char);
    }

    return 0;
  }

  private codeToken(char: string) {
    if (char === "/") {
      const divides = this.afterValue;

      if (divides) {
        this.step();
      } else {
        this.readRegex();
      }

      this.afterValue = !divides;

      return 0;
    }

    if (/[\p{L}\p{N}_$]/u.test(char)) {
      this.readWord();

      return 0;
    }

    this.step();

    if (char === "{" || char === "}") {
      this.afterValue = char === "}";

      return char === "{" ? 1 : -1;
    }

    this.titleNext = char === "(" && TITLE_CALLEES.has(this.lastWord);
    this.afterValue = char === ")" || char === "]";

    return 0;
  }
}

/** String, template and regex-source literals of a TypeScript file, comments and test titles skipped; interpolations become wildcards. */
export const extractLiterals = (source: string) => {
  const scanner = new LiteralScanner(source);
  scanner.scan(false);

  return scanner.literals;
};

// SECTION: Matching

interface DocIndex {
  /** Doc file that owns each `FRAGMENT_WORDS`-word window of a doc sentence of that length or more. */
  windows: Map<string, string>;
  /** Doc file that owns each whole doc sentence of fewer than `FRAGMENT_WORDS` words. */
  shortOwners: Map<string, string>;
}

const indexDocs = (docs: readonly SourceFile[]): DocIndex => {
  const index: DocIndex = { windows: new Map(), shortOwners: new Map() };

  for (const doc of docs) {
    for (const words of docSentences(doc.text)) {
      if (words.length < FRAGMENT_WORDS) {
        index.shortOwners.set(words.join(" "), doc.path);
        continue;
      }

      for (let start = 0; start + FRAGMENT_WORDS <= words.length; start += 1) {
        index.windows.set(
          words.slice(start, start + FRAGMENT_WORDS).join(" "),
          doc.path
        );
      }
    }
  }

  return index;
};

/** The doc sentence a literal repeats in full, or `FRAGMENT_WORDS` or more words of, or null. */
const pinnedSentence = (literal: string, index: DocIndex) => {
  for (const segment of literal.split(WILDCARD)) {
    const words = wordsOf(stripMarkup(segment));

    for (let start = 0; start < words.length; start += 1) {
      const window = words.slice(start, start + FRAGMENT_WORDS).join(" ");
      const owner = index.windows.get(window);

      if (owner !== undefined) {
        return { owner, words: window };
      }

      const longest = Math.min(FRAGMENT_WORDS - 1, words.length - start);

      for (let size = SENTENCE_FLOOR; size <= longest; size += 1) {
        const key = words.slice(start, start + size).join(" ");
        const shortOwner = index.shortOwners.get(key);

        if (shortOwner !== undefined) {
          return { owner: shortOwner, words: key };
        }
      }
    }
  }

  return null;
};

/** Pin classes that justify repeating doc prose in a test. */
const PIN_NOTE = /\/\/ NOTE: (?:parity|anchor|gate): /u;

// A lint directive line must stay directly above its target, so a note may sit above it.
const isDirective = (text: string) => /^\s*\/\/ (?:eslint|oxlint)-/u.test(text);

const hasNote = (lines: readonly string[], line: number) => {
  let above = line - 2;

  while (isDirective(lines[above] ?? "")) {
    above -= 1;
  }

  return [lines[line - 1], lines[above]].some((text) =>
    PIN_NOTE.test(text ?? "")
  );
};

/** One message per test literal that repeats doc prose with no tagged `// NOTE:` on its line or the line before. */
export const findProsePins = (
  docs: readonly SourceFile[],
  sources: readonly SourceFile[]
) => {
  const index = indexDocs(docs);
  const messages: string[] = [];

  for (const file of sources) {
    const lines = file.text.split(/\r?\n/u);

    for (const literal of extractLiterals(file.text)) {
      const hit = pinnedSentence(literal.text, index);

      if (hit !== null && !hasNote(lines, literal.line)) {
        messages.push(
          `${file.path}:${literal.line} repeats "${hit.words}" from ${hit.owner}`
        );
      }
    }
  }

  return messages;
};

// SECTION: Doc duplicates

// Templates render into one actor's brief and stay self-contained; readmes and host files are parallel by design.
const DUPLICATE_EXEMPT = /\/(?:templates|readme|hosts)\/|README\.md$/u;

/** Count of `FRAGMENT_WORDS`-word windows each set of orchestrator docs shares, keyed by the sorted paths joined with ` + `. */
export const docDuplicates = (docs: readonly SourceFile[]) => {
  const owners = new Map<string, Set<string>>();

  for (const doc of docs.filter(
    ({ path: file }) => !DUPLICATE_EXEMPT.test(file)
  )) {
    for (const words of docSentences(doc.text)) {
      for (let start = 0; start + FRAGMENT_WORDS <= words.length; start += 1) {
        const window = words.slice(start, start + FRAGMENT_WORDS).join(" ");
        owners.set(window, (owners.get(window) ?? new Set()).add(doc.path));
      }
    }
  }

  const counts: Record<string, number> = {};

  for (const files of owners.values()) {
    if (files.size > 1) {
      const key = [...files].toSorted().join(" + ");
      counts[key] = (counts[key] ?? 0) + 1;
    }
  }

  return counts;
};

/** Messages for file sets whose shared windows exceed the baseline; a drop below it passes. */
export const duplicateGrowth = (
  counts: Readonly<Record<string, number>>,
  baseline: Readonly<Record<string, number>>
) =>
  Object.entries(counts)
    .filter(([files, count]) => count > (baseline[files] ?? 0))
    .map(
      ([files, count]) =>
        `${files} share ${count} ${FRAGMENT_WORDS}-word windows (baseline ${baseline[files] ?? 0}); keep each rule in one home and link to it`
    );

// SECTION: Tests

const walk = (dir: string, extension: string) => {
  const files: string[] = [];

  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);

    if (entry.isDirectory()) {
      files.push(...walk(full, extension));
    } else if (entry.name.endsWith(extension)) {
      files.push(full);
    }
  }

  return files;
};

// A file that cannot be read throws, which fails the test.
const readTree = (relativeDir: string, extension: string) =>
  walk(path.join(OVERLAY_ROOT, relativeDir), extension).map((file) => ({
    path: path.relative(OVERLAY_ROOT, file).replaceAll("\\", "/"),
    text: fs.readFileSync(file, "utf-8"),
  }));

test("no test literal repeats a sentence of a shipped doc without a reason note", () => {
  const docs = readTree("skills/dispatch", ".md");
  const sources = readTree("tests", ".ts");

  assert.ok(docs.length > 0 && sources.length > 0, "both trees are read");
  assert.deepEqual(findProsePins(docs, sources), []);
});

// Known overlaps at introduction; lower or drop an entry when a merge removes its windows.
// NOTE: `self-build.md + toolkit.md` keeps its window: the self-build step shows the exact `session controller-capture` command a self-build run types, and a link alone would hide its flags.
const DUPLICATE_BASELINE = {
  "skills/dispatch/references/self-build.md + skills/dispatch/references/toolkit.md": 1,
} satisfies Readonly<Record<string, number>>;

test("orchestrator references share no new sentence beyond the duplicate baseline", () => {
  assert.deepEqual(
    duplicateGrowth(
      docDuplicates(readTree("skills/dispatch", ".md")),
      DUPLICATE_BASELINE
    ),
    []
  );
});

test("a sentence repeated across two orchestrator docs grows the count and exempt trees are skipped", () => {
  const sentence =
    "Keep every launched worker until the integration commit is recorded.";

  const docs = [
    { path: "skills/x/a.md", text: sentence },
    { path: "skills/x/b.md", text: sentence },
    { path: "skills/x/templates/c.md", text: sentence },
  ];

  const counts = docDuplicates(docs);

  assert.deepEqual(Object.keys(counts), ["skills/x/a.md + skills/x/b.md"]);
  assert.equal(duplicateGrowth(counts, {}).length, 1);
  assert.deepEqual(
    duplicateGrowth(counts, { "skills/x/a.md + skills/x/b.md": 9 }),
    []
  );
});

const FIXTURE_DOC: SourceFile = {
  path: "skills/x/doc.md",
  text: [
    "# Heading with four words",
    "",
    "Run the sample check. Keep every launched worker until the integration commit is recorded in the ledger.",
    "",
    "| Step | Reads |",
    "| --- | --- |",
    "| Launch worker | [workers](../w.md) |",
  ].join("\n"),
};

const pins = (testSource: string) =>
  findProsePins([FIXTURE_DOC], [{ path: "tests/a.test.ts", text: testSource }]);

test("a literal that repeats a whole doc sentence or eight words of one is reported with its line", () => {
  assert.equal(
    pins('assert.ok(text.includes("Run the sample check"));').length,
    1
  );

  assert.deepEqual(
    pins(
      "const a = 1;\nconst b = `keep every launched worker until the integration commit`;"
    ),
    [
      'tests/a.test.ts:2 repeats "keep every launched worker until the integration commit" from skills/x/doc.md',
    ]
  );

  assert.equal(
    pins("assert.match(text, /Run\\s+the\\s+sample\\s+check/u);").length,
    1
  );
});

test("short fragments, headings, cells under the floor, test titles and wildcard-broken literals are not pins", () => {
  for (const source of [
    'headingBody(text, "Heading with four words");',
    'text.includes("Run the sample");',
    'text.includes("keep every launched worker until");',
    [
      "text.includes(`keep every launched ",
      "$",
      "{n} worker until the integration commit`);",
    ].join(""),
    "assert.match(text, /keep every launched (?:a|b) worker until the integration commit/u);",
    'text.includes("Launch worker");',
    'test("Run the sample check", () => {});',
    'describe("Run the sample check", () => {});',
  ]) {
    assert.deepEqual(pins(source), [], source);
  }
});

test("a tagged note on the line before the literal or before its lint directive exempts it and an untagged note does not", () => {
  const literal = 'text.includes("Run the sample check");';

  assert.deepEqual(pins(`// NOTE: parity: reason.\n${literal}`), []);
  assert.deepEqual(
    pins(`// NOTE: parity: reason.\n// eslint-disable-next-line x\n${literal}`),
    []
  );
  assert.equal(pins(`// NOTE: parity: reason.\n\n${literal}`).length, 1);
  assert.equal(pins(`// NOTE: the brief carries it.\n${literal}`).length, 1);
});

test("literals inside comments and after a division are tokenised correctly", () => {
  assert.deepEqual(
    pins(
      '// "Run the sample check"\nconst r = a / b; /* "Run the sample check" */'
    ),
    []
  );
  assert.equal(
    pins('const r = a / b; text.includes("Run the sample check");').length,
    1
  );
});

// SECTION: Canonical document homes

const CANONICAL_DOCUMENTS = [
  "spec",
  "design",
  "plan",
  "walkthrough",
  "diagnostics",
] as const;

const reference = (file: string) =>
  fs.readFileSync(
    path.join(OVERLAY_ROOT, "skills/dispatch/references", file),
    "utf-8"
  );

test("the five canonical documents keep one home each for the layout rules", () => {
  const glossaryRow = reference("glossary.md")
    .split("\n")
    .find((line) => line.startsWith("| canonical document |"));

  // NOTE: parity: the glossary row defines the canonical document set that the layout guides name.
  assert.ok(glossaryRow !== undefined, "glossary defines canonical document");

  for (const name of CANONICAL_DOCUMENTS) {
    assert.ok(
      glossaryRow.includes(`\`${name}\``),
      `glossary row names ${name}`
    );
  }

  const layout = reference("templates/quality-bar.md")
    .split("\n")
    .find((line) => line.startsWith("- Artifact layout:"));

  // NOTE: parity: the author-only layout bullet states the principle and leaves method and examples to the guide.
  assert.ok(layout !== undefined, "quality bar keeps the layout bullet");

  for (const token of [
    ...CANONICAL_DOCUMENTS.map((name) => `\`${name}\``),
    "## Agent Details",
    "artifact-readability.md",
  ]) {
    assert.ok(layout.includes(token), `layout bullet names ${token}`);
  }

  // NOTE: parity: the fold under `## Agent Details` belongs to the artifacts that have one, and the walkthrough wireframe has none.
  assert.ok(layout.includes("a walkthrough has none"));
  assert.ok(
    !reference("templates/walkthrough.md").includes("## Agent Details")
  );

  const evidence = slotText(reference("templates/quality-bar.md"), "evidence");

  // NOTE: parity: the evidence bullet owns the vocabulary that verifier rows and walkthroughs use for an unsettled claim and an unchecked absence.
  assert.ok(evidence.includes("`not proved`"));
  assert.ok(evidence.includes("`unverified`"));

  const guide = reference("artifact-readability.md");

  // NOTE: anchor: the guide's progression table holds one row per canonical document.
  assert.ok(guide.includes("## Disclose progressively"));

  for (const name of CANONICAL_DOCUMENTS) {
    assert.match(guide, new RegExp(`^\\| ${name} `, "imu"), name);
  }

  // NOTE: parity: the plan verb names the plan-template section that holds the fast checks.
  assert.ok(
    reference("verbs/plan.md").includes("Agent Details > Checks & Seams")
  );

  const stage = reference("spec-stage.md");
  const paragraphOne = slotText(stage, "document-layers");

  // NOTE: parity: the anchored layers paragraph feeds briefs, so the fifth document sits in the next paragraph.
  assert.ok(!paragraphOne.includes("Diagnostics"));
  assert.equal(
    stage
      .split("<!-- /slot:document-layers -->\n\n")[1]
      ?.split("\n\n")[0]
      ?.includes("Diagnostics (when enabled)"),
    true
  );
});
