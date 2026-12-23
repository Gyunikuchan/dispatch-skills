import fs from "node:fs";
import path from "node:path";

import { escapeRegExp } from "../skills/dispatch/scripts/lib/escape-regexp.ts";
import { isEntry } from "../skills/dispatch/scripts/lib/node-fs-ext.ts";
import {
  CODE_SPAN,
  structuralLines,
} from "../skills/dispatch/scripts/toolkit/domain/markdown-structure.ts";
import { toolingRoot } from "./cli-args.ts";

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

const ALLOWLISTED_PHRASES =
  /(?<!\w)(?:platform[- ]delegates?|delegate run|model[- ]providers?|multi-providers?|provider\/model|provider\.rate-limit)(?!\w)/giu;

const DISALLOWED_WORD_FAMILY =
  /(?<!\w)(?:providers?|delegates?|delegated|delegating|delegations?)(?!\w)/giu;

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

  for (const { line, prose } of structuralLines(text)) {
    errors.push(
      ...scanProseLine(
        file,
        startLine + line - 1,
        prose.replaceAll(CODE_SPAN, " "),
        banned
      )
    );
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

if (isEntry(import.meta.url)) {
  const root = toolingRoot(process.argv.slice(2));
  const errors = [...checkTerms(root), ...checkGlossaryMeanings(root)];

  if (errors.length) {
    process.stderr.write(`${errors.join("\n")}\n`);
    process.exitCode = 1;
  }
}
