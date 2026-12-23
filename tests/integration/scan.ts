// Shared overlay file table and import extractor for the static guards. Guards take in-memory tables
// so their failure paths are tested without writing violating files.

import fs from "node:fs";
import path from "node:path";

import { LanguageVariant, SyntaxKind } from "typescript/ast";
import { createScanner } from "typescript/ast/scanner";

/** Absolute path of the shipped repository root. */
export const OVERLAY_ROOT = path.resolve(import.meta.dirname, "..", "..");

/** The text of one repository file, with LF line ends. */
export const readOverlay = (file: string) =>
  fs
    .readFileSync(path.join(OVERLAY_ROOT, file), "utf-8")
    .replaceAll("\r\n", "\n");

/** The Markdown files under a repository directory, as repository paths. */
export const markdownFiles = (dir: string) =>
  fs
    .globSync("**/*.md", { cwd: path.join(OVERLAY_ROOT, dir) })
    .map((file) => path.posix.join(dir, file.replaceAll("\\", "/")));

/** One overlay file: `path` is relative to the repository root with forward slashes. */
export interface FileEntry {
  path: string;
  text: string;
}

export type FileTable = readonly FileEntry[];

const TEXT_EXTENSIONS = new Set([
  ".ts",
  ".mjs",
  ".js",
  ".json",
  ".md",
  ".jsonc",
]);

// Path-only callers pass `withText: false` to skip reads that dominate the per-file budget under load.
export const scanOverlay = (root = OVERLAY_ROOT, withText = true) => {
  const out: FileEntry[] = [];

  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);

      if (entry.isDirectory()) {
        if (
          ![
            "node_modules",
            ".git",
            ".scratch",
            ".codegraph",
            ".agents",
            ".claude",
            ".codex",
            ".opencode",
          ].includes(entry.name)
        ) {
          walk(full);
        }

        continue;
      }

      const rel = path.relative(root, full).replaceAll("\\", "/");
      out.push({
        path: rel,
        text:
          withText && TEXT_EXTENSIONS.has(path.extname(entry.name))
            ? fs.readFileSync(full, "utf-8")
            : "",
      });
    }
  };

  walk(root);

  return out.toSorted((a, b) => a.path.localeCompare(b.path));
};

export interface ImportRef {
  specifier: string;
  typeOnly: boolean;
}

const STATIC_IMPORT =
  /(?:^|[\n;])\s*(?<g1>import|export)\s+(?<g2>type\s+)?(?<g3>(?:\{[^}]*\}|\*\s+as\s+\w+|\*|\w+(?:\s*,\s*(?:\{[^}]*\}|\*\s+as\s+\w+))?)\s+from\s+)?['"](?<g4>[^'"]+)['"]/gu;

const DYNAMIC_IMPORT = /\bimport\(\s*['"](?<g1>[^'"]+)['"]\s*\)/gu;

/** Static, re-export, side-effect, and literal dynamic imports; `typeOnly` when erased at runtime. */
export const extractImports = (text: string) => {
  const refs: ImportRef[] = [];

  for (const match of text.matchAll(STATIC_IMPORT)) {
    const clause = match[3] ?? "";
    const specifier = match[4] ?? "";

    if (match[1] === "export" && !clause) {
      continue;
    }

    const braces = /^\{(?<g1>[^}]*)\}\s+from\s+$/u.exec(`${clause.trim()} `);

    const names =
      braces?.[1]
        ?.split(",")
        .map((name) => name.trim())
        .filter(Boolean) ?? [];

    const allTypes =
      names.length > 0 && names.every((name) => name.startsWith("type "));

    refs.push({ specifier, typeOnly: Boolean(match[2]) || allTypes });
  }

  for (const match of text.matchAll(DYNAMIC_IMPORT)) {
    refs.push({ specifier: match[1] ?? "", typeOnly: false });
  }

  return refs;
};

/** Resolves a relative specifier against an overlay-relative importer; null for bare/builtin specifiers. */
export const resolveRelative = (importer: string, specifier: string) => {
  if (!specifier.startsWith(".")) {
    return null;
  }

  return path.posix.normalize(
    path.posix.join(path.posix.dirname(importer), specifier)
  );
};

export const isTestSource = (file: string) =>
  file.startsWith("tests/") && file.endsWith(".ts");

export interface Token {
  kind: SyntaxKind;
  text: string;
  /** Offset of the token in the source. */
  start: number;
}

// Tokens after which `/` opens a regex; after any other token it divides.
const REGEX_PREFIXES = new Set(
  "( [ { } , ; : ? = ! ~ + - * % & | ^ < > && || ?? => return throw case delete void typeof new yield await else do instanceof in of".split(
    " "
  )
);

/** The tokens of TypeScript source, comments and whitespace skipped; a template literal is its head, middle and tail tokens around the tokens of each interpolation. */
export const tokensOf = (source: string) => {
  const scanner = createScanner(true, LanguageVariant.Standard, source);
  const tokens: Token[] = [];
  // Open braces inside each enclosing template interpolation, innermost last.
  const depths: number[] = [];

  for (
    let kind = scanner.scan();
    kind !== SyntaxKind.EndOfFile;
    kind = scanner.scan()
  ) {
    const depth = depths.at(-1);

    if (
      kind === SyntaxKind.SlashToken ||
      kind === SyntaxKind.SlashEqualsToken
    ) {
      const previous = tokens.at(-1);

      if (previous === undefined || REGEX_PREFIXES.has(previous.text)) {
        kind = scanner.reScanSlashToken();
      }
    } else if (kind === SyntaxKind.TemplateHead) {
      depths.push(0);
    } else if (depth !== undefined && kind === SyntaxKind.OpenBraceToken) {
      depths[depths.length - 1] = depth + 1;
    } else if (depth !== undefined && kind === SyntaxKind.CloseBraceToken) {
      if (depth > 0) {
        depths[depths.length - 1] = depth - 1;
      } else {
        kind = scanner.reScanTemplateToken(false);

        if (kind === SyntaxKind.TemplateTail) {
          depths.pop();
        }
      }
    }

    tokens.push({
      kind,
      text: scanner.getTokenText(),
      start: scanner.getTokenStart(),
    });
  }

  return tokens;
};

export const lineAt = (source: string, offset: number) =>
  source.slice(0, offset).split("\n").length;
