// SECTION: Declaration starts
// One table per language family; each pattern names the declared symbol in `name` and may add an `owner` that qualifies it.
// A pattern misses a declaration rather than invents one: a miss keeps the whole-file key, a false hit splits one unit in two.

const MODIFIERS = String.raw`(?:(?:public|private|protected|internal|fileprivate|static|final|abstract|virtual|override|readonly|async|sealed|partial|open|extern|unsafe|inline|default|synchronized|native)\s+)*`;

/** Words that open a block with `(...) {` but declare nothing. */
const CONTROL_WORDS = new Set([
  "catch",
  "do",
  "else",
  "fixed",
  "for",
  "foreach",
  "if",
  "lock",
  "return",
  "switch",
  "synchronized",
  "throw",
  "try",
  "using",
  "when",
  "while",
  "with",
]);

const TYPESCRIPT: readonly RegExp[] = [
  /^\s*(?:export\s+)?(?:default\s+)?(?:declare\s+)?(?:abstract\s+)?class\s+(?<name>[\w$]+)/u,
  /^\s*(?:export\s+)?(?:default\s+)?(?:declare\s+)?(?:async\s+)?function\b\s*\*?\s*(?<name>[\w$]+)/u,
  /^\s*(?:export\s+)?(?:default\s+)?(?:declare\s+)?(?:const\s+)?(?:interface|enum|namespace|module)\s+(?<name>[\w$]+)/u,
  /^\s*(?:export\s+)?(?:declare\s+)?type\s+(?<name>[\w$]+)\s*(?:<.*>)?\s*=/u,
  /^\s*(?:export\s+)?(?:default\s+)?(?:const|let|var)\s+(?<name>[\w$]+)\s*(?::[^=]+)?=\s*(?:async\s+)?(?:function\b|[\w$]+\s*=>|\((?:.*=>|\s*$))/u,
  /^\s*(?:(?:public|private|protected|static|readonly|override|abstract|async|get|set|declare)\s+)*\*?\s*(?<name>[\w$#]+)\s*(?:<[^>(]*>)?\s*\((?:[^()]|\([^()]*\))*\)\s*(?::[^;]*)?\{\s*$/u,
];

const PYTHON: readonly RegExp[] = [
  /^\s*(?:async\s+)?def\s+(?<name>\w+)/u,
  /^\s*class\s+(?<name>\w+)/u,
];

const GO: readonly RegExp[] = [
  /^func\s+\(\s*(?:\w+\s+)?\*?\s*(?<owner>\w+)[^)]*\)\s*(?<name>\w+)/u,
  /^func\s+(?<name>\w+)/u,
  /^type\s+(?<name>\w+)\s+(?:struct|interface)\b/u,
];

const RUST: readonly RegExp[] = [
  /^\s*(?:pub(?:\([^)]*\))?\s+)?(?:(?:async|const|unsafe|extern(?:\s+"[^"]*")?)\s+)*fn\s+(?<name>\w+)/u,
  /^\s*(?:pub(?:\([^)]*\))?\s+)?(?:struct|enum|trait|mod|union)\s+(?<name>\w+)/u,
  /^\s*(?:unsafe\s+)?impl\b(?:<.*?>)?\s+(?:.*?\bfor\s+)?(?<name>\w+)/u,
];

const METHOD_NAME = String.raw`(?<name>[\w$~]+(?:::[\w$~]+)*)`;
const NOT_A_STATEMENT = String.raw`(?!(?:return|throw|await|yield|else|case|new|delete|goto)\b)`;

// The method patterns need a return type unless the line closes its parameters and opens a body, so a bare multi-line call never reads as a method.
const JAVA_LIKE: readonly RegExp[] = [
  new RegExp(
    String.raw`^\s*${MODIFIERS}(?:enum\s+)?(?:class|interface|enum|record|struct|namespace)\s+(?<name>[\w$.]+)(?!.*;\s*$)`,
    "u"
  ),
  new RegExp(
    String.raw`^\s*${NOT_A_STATEMENT}${MODIFIERS}(?:[\w$<>\[\]?,.:*&~]+\s+)+${METHOD_NAME}\s*\([^;]*(?:\{|[(,)])\s*$`,
    "u"
  ),
  new RegExp(
    String.raw`^\s*${NOT_A_STATEMENT}${MODIFIERS}${METHOD_NAME}\s*\((?:[^()]|\([^()]*\))*\)\s*[\w\s,.]*\{\s*$`,
    "u"
  ),
];

const RUBY: readonly RegExp[] = [
  /^\s*def\s+(?:self\.)?(?<name>[\w?!=]+)/u,
  /^\s*(?:class|module)\s+(?<name>[\w:]+)/u,
];

const SWIFT_KOTLIN: readonly RegExp[] = [
  /^\s*(?:(?:public|private|internal|fileprivate|protected|open|final|static|class|override|mutating|nonisolated|inline|suspend|operator|infix|tailrec|abstract|convenience|required|@\w+(?:\([^)]*\))?)\s+)*(?:func|fun)\s+(?:<[^>]*>\s*)?(?:[\w$]+\.)*(?<name>[\w$]+)/u,
  /^\s*(?:(?:public|private|internal|fileprivate|protected|open|final|abstract|sealed|data|inner|annotation|@\w+(?:\([^)]*\))?)\s+)*(?:enum\s+class|class|struct|enum|protocol|extension|actor|interface|object)\s+(?<name>[\w$.]+)/u,
];

const LANGUAGES: readonly (readonly [RegExp, readonly RegExp[]])[] = [
  [/\.(?:[cm]?[jt]s|[jt]sx)$/iu, TYPESCRIPT],
  [/\.pyi?$/iu, PYTHON],
  [/\.go$/iu, GO],
  [/\.rs$/iu, RUST],
  [/\.(?:java|cs|c|h|cc|cpp|cxx|hh|hpp|hxx)$/iu, JAVA_LIKE],
  [/\.rb$/iu, RUBY],
  [/\.(?:swift|kts?)$/iu, SWIFT_KOTLIN],
];

// SECTION: Lines

const COMMENT_START = ["//", "#", "/*", "*", "--"] as const;

const TAB_WIDTH = 4;

const isCode = (line: string) => {
  const trimmed = line.trim();

  return (
    trimmed !== "" && !COMMENT_START.some((start) => trimmed.startsWith(start))
  );
};

const indentOf = (line: string) => {
  let width = 0;

  for (const char of line) {
    if (char === " ") {
      width += 1;
    } else if (char === "\t") {
      width += TAB_WIDTH;
    } else {
      break;
    }
  }

  return width;
};

/** Lines that sit at a declaration's own indent without ending it: a signature closer (`) => {`, `}: Props) {`), an Allman `{` and a C++ access label. They must not hide the declaration above them. */
const sharesDeclarationIndent = (line: string) =>
  /^\s*(?:[)\]}]+\s*[^\s)\]};,]|\{\s*$|(?:public|private|protected)\s*:\s*$)/u.test(
    line
  );

const declaredName = (patterns: readonly RegExp[], line: string) => {
  const found = patterns
    .map((pattern) => pattern.exec(line)?.groups)
    .find(
      (groups) =>
        groups !== undefined && !CONTROL_WORDS.has(groups["name"] ?? "")
    );

  const name = found?.["name"];
  const owner = found?.["owner"];

  return owner === undefined ? name : `${owner}.${name}`;
};

/** The index of the nearest code line at or above `at`, or -1. */
const codeLineAtOrAbove = (lines: readonly string[], at: number) => {
  let index = at;

  while (index >= 0 && !isCode(lines[index] ?? "")) {
    index -= 1;
  }

  return index;
};

// SECTION: Enclosing symbol

/**
 * The qualified chain of declarations around a 1-based `line` (`Class.method`, `outer.inner`), or `undefined` for top-level code, an unlisted language, a binary source or an out-of-range line.
 * The walk goes upward from the nearest code line at or above `line` and accepts a declaration only when it sits left of every code line passed so far, so a sibling or an earlier top-level block never captures the line.
 */
export const enclosingSymbol = (
  file: string,
  source: string,
  line: number
): string | undefined => {
  const patterns = LANGUAGES.find(([extension]) => extension.test(file))?.[1];

  if (patterns === undefined || source.includes("\0")) {
    return undefined;
  }

  const lines = source.split(/\r?\n/u);

  const anchor =
    line > 0 && line <= lines.length ? codeLineAtOrAbove(lines, line - 1) : -1;

  if (anchor < 0) {
    return undefined;
  }

  const chain: string[] = [];
  let minIndent = indentOf(lines[anchor] ?? "");
  const own = declaredName(patterns, lines[anchor] ?? "");

  if (own !== undefined) {
    chain.push(own);
  }

  for (let at = anchor - 1; at >= 0 && minIndent > 0; at -= 1) {
    const text = lines[at] ?? "";

    if (isCode(text) && !sharesDeclarationIndent(text)) {
      const indent = indentOf(text);

      const name =
        indent < minIndent ? declaredName(patterns, text) : undefined;

      if (name !== undefined) {
        chain.push(name);
      }

      minIndent = Math.min(minIndent, indent);
    }
  }

  return chain.length > 0 ? chain.toReversed().join(".") : undefined;
};
