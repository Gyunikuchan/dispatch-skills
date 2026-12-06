import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

interface BannedTerm {
  word: string;
  term: string;
}

interface GlossaryMeaning {
  line: number;
  meaning: string;
}

interface ParsedGlossary {
  banned: BannedTerm[];
  meanings: GlossaryMeaning[];
  hasMeaningColumn: boolean;
}

interface Fence {
  marker: "`" | "~";
  length: number;
}

const ALLOWLISTED_PHRASES =
  /(?<!\w)(?:platform[- ]delegates?|delegate run|model[- ]providers?|multi-providers?|provider\/model|provider\.rate-limit)(?!\w)/giu;

const DISALLOWED_WORD_FAMILY =
  /(?<!\w)(?:providers?|delegates?|delegated|delegating|delegations?)(?!\w)/giu;

const escapeRegExp = (value: string) =>
  value.replaceAll(/[.*+?^${}()|[\]\\]/gu, String.raw`\$&`);

const parseGlossaryTable = (source: string): ParsedGlossary => {
  const banned: BannedTerm[] = [];
  const meanings: GlossaryMeaning[] = [];
  let bannedColumn = -1;
  let meaningColumn = -1;
  let hasMeaningColumn = false;

  for (const [index, line] of source.split(/\r?\n/u).entries()) {
    if (!line.startsWith("|")) {
      bannedColumn = -1;
      meaningColumn = -1;

      continue;
    }

    const cells = line
      .replaceAll(/^\||\|$/gu, "")
      .split("|")
      .map((cell) => cell.trim());

    const header = cells.findIndex((cell) => /^Banned synonyms?$/iu.test(cell));

    if (header !== -1) {
      bannedColumn = header;
      meaningColumn = cells.findIndex((cell) => /^Meanings?$/iu.test(cell));

      if (meaningColumn !== -1) {
        hasMeaningColumn = true;
      }

      continue;
    }

    if (bannedColumn < 0 || cells.every((cell) => /^:?-+:?$/u.test(cell))) {
      continue;
    }

    for (const word of (cells[bannedColumn] ?? "")
      .split(/[,/]/u)
      .map((part) => part.trim())
      .filter(Boolean)) {
      banned.push({ word, term: cells[0] ?? "" });
    }

    if (meaningColumn >= 0) {
      meanings.push({
        line: index + 1,
        meaning: cells[meaningColumn] ?? "",
      });
    }
  }

  return { banned, meanings, hasMeaningColumn };
};

const matchClosingFence = (line: string, fence: Fence) => {
  const closing = /^ {0,3}(?<close>`{3,}|~{3,})[ \t]*$/u.exec(line)?.[1];

  return (
    closing !== undefined &&
    closing !== "" &&
    closing.startsWith(fence.marker) &&
    closing.length >= fence.length
  );
};

const matchOpeningFence = (line: string): Fence | null => {
  const opening = /^ {0,3}(?<run>`{3,}|~{3,})(?<rest>.*)$/u.exec(line);
  const run = opening?.[1];
  const marker = run?.[0];

  if (
    run !== undefined &&
    (marker === "~" ||
      (marker === "`" && opening?.[2]?.includes("`") === false))
  ) {
    return { marker, length: run.length };
  }

  return null;
};

const findClosingTicks = (line: string, from: number, length: number) => {
  let cursor = from;

  while (cursor < line.length) {
    const idx = line.indexOf("`", cursor);

    if (idx === -1) {
      return -1;
    }

    let end = idx + 1;

    while (line[end] === "`") {
      end += 1;
    }

    if (end - idx === length) {
      return end;
    }

    cursor = end;
  }

  return -1;
};

// Strip HTML comments outside inline code spans and inline code spans outside HTML comments (CommonMark).
const stripLineCommentsAndCode = (
  line: string,
  initiallyInComment: boolean
) => {
  let prose = "";
  let cursor = 0;
  let inComment = initiallyInComment;

  while (cursor < line.length) {
    if (inComment) {
      const close = line.indexOf("-->", cursor);

      if (close === -1) {
        break;
      }

      inComment = false;
      prose += " ";
      cursor = close + 3;

      continue;
    }

    const tick = line.indexOf("`", cursor);
    const open = line.indexOf("<!--", cursor);

    if (tick === -1 && open === -1) {
      prose += line.slice(cursor);

      break;
    }

    if (open !== -1 && (tick === -1 || open < tick)) {
      prose += line.slice(cursor, open);
      inComment = true;
      cursor = open + 4;

      continue;
    }

    prose += line.slice(cursor, tick);
    let endTick = tick + 1;

    while (line[endTick] === "`") {
      endTick += 1;
    }

    const closer = findClosingTicks(line, endTick, endTick - tick);

    if (closer === -1) {
      prose += line.slice(tick, endTick);
      cursor = endTick;
    } else {
      prose += " ";
      cursor = closer;
    }
  }

  return { prose, inComment };
};

const scanProseLine = (
  file: string,
  lineNumber: number,
  prose: string,
  banned: readonly BannedTerm[]
) => {
  const errors: string[] = [];
  let remaining = prose.replaceAll(ALLOWLISTED_PHRASES, " ");

  for (const { word, term } of banned) {
    const pattern = new RegExp(`(?<!\\w)${escapeRegExp(word)}s?(?!\\w)`, "giu");
    const replaced = remaining.replaceAll(pattern, " ");

    if (replaced !== remaining) {
      errors.push(`${file}:${lineNumber}: ${word} (use ${term})`);
      // Strip matched Layer 1 phrase so Layer 2 only flags independent tokens.
      remaining = replaced;
    }
  }

  for (const [token] of remaining.matchAll(DISALLOWED_WORD_FAMILY)) {
    const hint = /^provider/iu.test(token)
      ? "platform or model provider"
      : "dispatch, subagent, or platform delegate";

    errors.push(`${file}:${lineNumber}: ${token} (use ${hint})`);
  }

  return errors;
};

const scanProseForTerms = (
  file: string,
  text: string,
  banned: readonly BannedTerm[],
  startLine = 1
) => {
  const errors: string[] = [];
  let fence: Fence | null = null;
  let inComment = false;

  for (const [index, line] of text.split(/\r?\n/u).entries()) {
    // Freeze fence state inside open HTML comments so commented fences cannot invert prose scanning.
    if (!inComment) {
      if (fence !== null) {
        if (matchClosingFence(line, fence)) {
          fence = null;
        }

        continue;
      }

      const opening = matchOpeningFence(line);

      if (opening !== null) {
        fence = opening;

        continue;
      }
    }

    const stripped = stripLineCommentsAndCode(line, inComment);
    ({ inComment } = stripped);

    if (stripped.prose.trim() !== "") {
      errors.push(
        ...scanProseLine(file, startLine + index, stripped.prose, banned)
      );
    }
  }

  return errors;
};

type GlossaryLoad =
  | { ok: false; errors: string[] }
  | { ok: true; skills: string; glossary: string; parsed: ParsedGlossary };

const loadGlossary = (root: string): GlossaryLoad => {
  const skills = path.resolve(root, "skills");

  if (!fs.existsSync(skills)) {
    return { ok: false, errors: [`${skills}: skills directory missing`] };
  }

  const glossary = path.join(skills, "dispatch/references/glossary.md");
  let source: string;

  try {
    source = fs.readFileSync(glossary, "utf-8");
  } catch (error) {
    return { ok: false, errors: [`${glossary}: ${String(error)}`] };
  }

  const parsed = parseGlossaryTable(source);

  if (!parsed.banned.length) {
    return {
      ok: false,
      errors: [`${glossary}: define a Banned synonym column`],
    };
  }

  return { ok: true, skills, glossary, parsed };
};

export const checkTerms = (root: string) => {
  const loaded = loadGlossary(root);

  if (!loaded.ok) {
    return loaded.errors;
  }

  const { skills, glossary, parsed } = loaded;
  const targets: string[] = [];

  for (const relative of fs.readdirSync(skills, { recursive: true })) {
    const file = path.join(skills, String(relative));

    if (
      !file.endsWith(".md") ||
      !fs.statSync(file).isFile() ||
      file === glossary
    ) {
      continue;
    }

    targets.push(file);
  }

  targets.push(
    path.resolve(root, "README.md"),
    path.resolve(root, "AGENTS.md")
  );

  const errors: string[] = [];

  for (const file of targets) {
    let text: string;

    try {
      text = fs.readFileSync(file, "utf-8");
    } catch (error) {
      errors.push(`${file}: ${String(error)}`);

      continue;
    }

    errors.push(...scanProseForTerms(file, text, parsed.banned));
  }

  return errors;
};

/** Validates every `Meaning` cell in `glossary.md` using the Layer 1 + Layer 2 prose scanner. */
export const checkGlossaryMeanings = (root: string) => {
  const loaded = loadGlossary(root);

  if (!loaded.ok) {
    return loaded.errors;
  }

  const { glossary, parsed } = loaded;

  if (!parsed.hasMeaningColumn) {
    return [`${glossary}: define a Meaning column`];
  }

  const errors: string[] = [];

  for (const { line, meaning } of parsed.meanings) {
    if (meaning.trim().length === 0) {
      errors.push(`${glossary}:${line}: empty Meaning`);

      continue;
    }

    errors.push(...scanProseForTerms(glossary, meaning, parsed.banned, line));
  }

  return errors;
};

export const toolingRoot = (args: readonly string[]) => {
  const index = args.indexOf("--root");

  if (index === -1) {
    return ".";
  }

  const value = args[index + 1];

  if (value === undefined || value === "" || value.startsWith("--")) {
    throw new Error("--root requires a directory value");
  }

  return value;
};

if (
  process.argv[1] !== undefined &&
  pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url
) {
  const errors = checkTerms(toolingRoot(process.argv.slice(2)));

  if (errors.length) {
    process.stderr.write(`${errors.join("\n")}\n`);
    process.exitCode = 1;
  }
}
