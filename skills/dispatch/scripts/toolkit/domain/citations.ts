import { defined } from "./defined.ts";
import { governedLines, linter } from "./document-lint.ts";
import type { LintDefect } from "./document-lint.ts";
import { codeSpans } from "./markdown-structure.ts";
import {
  lineCount,
  lineRangeFits,
  parseLineRef,
  safeRelativePath,
} from "./relative-path.ts";

const lint = linter({ "broken-citation": "defect" });

const IPV4 = /^\d+(?:\.\d+){3}$/u;
const HOSTNAME_TLD = /\.(?:com|org|net|io|dev|app|edu|gov|local|internal)$/iu;
const DOTTED_EXT = /\.[A-Za-z][A-Za-z0-9_-]*$/u;

const WELL_KNOWN_ROOT_FILES = new Set([
  "LICENSE",
  "NOTICE",
  "README",
  "COPYING",
  "CHANGELOG",
  "Makefile",
  "Dockerfile",
  "Containerfile",
  "Vagrantfile",
  "Procfile",
  "Gemfile",
  "Rakefile",
  "Justfile",
]);

const isHost = (value: string) =>
  IPV4.test(value) ||
  /^localhost$/iu.test(value) ||
  (!value.includes("/") && HOSTNAME_TLD.test(value));

const isNonRepoRef = (token: string, prefix: string) =>
  prefix.includes("://") || /^sha256:/iu.test(token) || isHost(prefix);

const skipUnreadableRef = (prefix: string) => {
  if (/\s/u.test(prefix)) {
    const tokens = prefix.trim().split(/\s+/u);
    const firstToken = defined(tokens[0]);

    return (
      /\s--?[A-Za-z]/u.test(prefix) ||
      isHost(defined(tokens.at(-1))) ||
      !firstToken.includes("/")
    );
  }

  return !(
    prefix.includes("/") ||
    DOTTED_EXT.test(prefix) ||
    WELL_KNOWN_ROOT_FILES.has(prefix)
  );
};

/** Validates backticked exact repo-relative `path:line` and `path:start-end` citations in governed plan/design sections. */
export const lintCitations = (
  source: string,
  readRepoFile: (relPath: string) => string | null
) => {
  const defects: LintDefect[] = [];

  for (const { line, prose } of governedLines(source)) {
    for (const span of codeSpans(prose)) {
      const token = span.trim();
      const ref = parseLineRef(token);

      if (!ref || isNonRepoRef(token, ref.path)) {
        continue;
      }

      const { path: prefix, start, end } = ref;

      const safe = safeRelativePath(prefix);
      const existing = safe ? readRepoFile(prefix) : null;

      if (existing === null && skipUnreadableRef(prefix)) {
        continue;
      }

      if (!safe) {
        defects.push(
          lint(
            "broken-citation",
            line,
            `Unsafe repository citation path: ${prefix}; a citation path is repo-relative`
          )
        );
        continue;
      }

      if (existing === null) {
        defects.push(
          lint(
            "broken-citation",
            line,
            `Missing or unreadable cited file: ${prefix}; a citation path is repo-relative`
          )
        );
        continue;
      }

      if (!lineRangeFits(ref, existing)) {
        defects.push(
          lint(
            "broken-citation",
            line,
            `Citation line range ${start}${end === start ? "" : `-${end}`} is out of bounds for ${prefix} (${lineCount(existing)} lines)`
          )
        );
      }
    }
  }

  return defects;
};
