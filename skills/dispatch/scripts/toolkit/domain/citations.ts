// Pure repo-relative line-reference validation for plan and design documents.

import { defined } from "./defined.ts";
import { governedLines, linter } from "./document-lint.ts";
import type { LintDefect } from "./document-lint.ts";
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

const isNonRepoRef = (token: string, prefix: string) =>
  prefix.includes("://") ||
  /^sha256:/iu.test(token) ||
  IPV4.test(prefix) ||
  /^localhost$/iu.test(prefix) ||
  (!prefix.includes("/") && HOSTNAME_TLD.test(prefix));

const skipUnreadableRef = (prefix: string) => {
  if (/\s/u.test(prefix)) {
    const tokens = prefix.trim().split(/\s+/u);
    const firstToken = defined(tokens[0]);
    const lastToken = defined(tokens.at(-1));

    return (
      /\s--?[A-Za-z]/u.test(prefix) ||
      /^localhost$/iu.test(lastToken) ||
      IPV4.test(lastToken) ||
      (!lastToken.includes("/") && HOSTNAME_TLD.test(lastToken)) ||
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
    for (const match of prose.matchAll(/`(?<cap1>[^`]+)`/gu)) {
      const token = defined(match[1]).trim();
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
