// The sensitive-file policy: the denylist, the guardrail prompt rendered from it, the matcher and the session scope it exempts. Delegate launches and review packets share it.

import path from "node:path";

import { within } from "../lib/fs-ext.ts";
import { hasText } from "../lib/json.ts";
import { SESSION_WORKTREES } from "../lib/session-paths.ts";
import type { RunnerFs } from "./types.ts";

const DENIED_EXTENSIONS = [
  "pem",
  "key",
  "pkcs12",
  "pfx",
  "p12",
  "kdbx",
  "keystore",
  "jks",
  "ovpn",
] as const;

const SENSITIVE_FILE_PATTERNS: readonly RegExp[] = [
  /\.env(?<rg1>$|\..+)/iu,
  new RegExp(`\\.(?:${DENIED_EXTENSIONS.join("|")})$`, "iu"),
  /id_(?<rg1>rsa|dsa|ecdsa|ed25519)(?<rg2>$|\.)/iu,
  /\.npmrc$/iu,
  /\.pypirc$/iu,
  /\.netrc$/iu,
  /\.htpasswd$/iu,
  /\.pgpass$/iu,
  /\.my\.cnf$/iu,
  /\.s3cfg$/iu,
  /\.boto$/iu,
  /\.terraformrc$/iu,
  /terraform\.rc$/iu,
  /wp-config\.php$/iu,
  /\.git[/\\]credentials/iu,
  /\.git-credentials$/iu,
  /\.aws[/\\]credentials/iu,
  /\.ssh[/\\]/iu,
  /\.gnupg[/\\]/iu,
  /\.docker[/\\]config\.json$/iu,
  /\.vault-token$/iu,
  /credentials\.json$/iu,
  /service[-_]?account.*\.json$/iu,
];

// Basename only: a full-path test would flag any ancestor such as `my-token-service/`.
// NOTE: `_` counts as a separator (`\b` treats it as a word char, so `api_token.txt` would slip through).
// NOTE: no `u` flag; `iu` folds U+212A/U+017F into [a-z], so those separators would hide a match.
const SENSITIVE_BASENAME_PATTERNS: readonly RegExp[] = [
  // oxlint-disable-next-line eslint/require-unicode-regexp -- see NOTE above.
  /(?:^|[^a-z0-9])token(?:[^a-z0-9]|$)/i,
  // oxlint-disable-next-line eslint/require-unicode-regexp -- see NOTE above.
  /(?:^|[^a-z0-9])secrets?(?:[^a-z0-9]|$)/i,
];

// NOTE: shell, SQL, config and data files stay denied, because they often hold literal credentials.
const SOURCE_EXTENSIONS = [
  "ts",
  "tsx",
  "mts",
  "cts",
  "js",
  "jsx",
  "mjs",
  "cjs",
  "vue",
  "svelte",
  "py",
  "pyi",
  "rb",
  "php",
  "go",
  "rs",
  "java",
  "kt",
  "kts",
  "scala",
  "groovy",
  "clj",
  "cs",
  "fs",
  "vb",
  "c",
  "h",
  "cc",
  "cpp",
  "cxx",
  "hh",
  "hpp",
  "m",
  "mm",
  "swift",
  "dart",
  "ex",
  "exs",
  "erl",
  "hs",
  "ml",
  "lua",
  "r",
  "jl",
  "zig",
] as const;

// oxlint-disable-next-line eslint/require-unicode-regexp -- see NOTE on SENSITIVE_BASENAME_PATTERNS.
const SOURCE_FILE_PATTERN = new RegExp(
  `\\.(?:${SOURCE_EXTENSIONS.join("|")})$`,
  "i"
);

const SENSITIVE_DIR_PATTERNS: readonly RegExp[] = [
  /[/\\]\.ssh(?<rg1>[/\\]|$)/iu,
  /[/\\]\.gnupg(?<rg1>[/\\]|$)/iu,
  /[/\\]\.gpg(?<rg1>[/\\]|$)/iu,
  /[/\\]\.aws(?<rg1>[/\\]|$)/iu,
  /[/\\]\.azure(?<rg1>[/\\]|$)/iu,
  /[/\\]\.docker(?<rg1>[/\\]|$)/iu,
  /[/\\]\.password-store(?<rg1>[/\\]|$)/iu,
  /[/\\]\.kube(?<rg1>[/\\]|$)/iu,
  /[/\\]\.helm(?<rg1>[/\\]|$)/iu,
  /[/\\]\.terraform\.d(?<rg1>[/\\]|$)/iu,
  /[/\\]\.config[/\\]gcloud(?<rg1>[/\\]|$)/iu,
  /[/\\]\.config[/\\]gh(?<rg1>[/\\]|$)/iu,
  /[/\\]\.config[/\\]op(?<rg1>[/\\]|$)/iu,
  /[/\\]\.local[/\\]share[/\\]keyrings(?<rg1>[/\\]|$)/iu,
  /[/\\]AppData[/\\]Roaming[/\\]gcloud(?<rg1>[/\\]|$)/iu,
  /[/\\]AppData[/\\]Roaming[/\\]GitHub CLI(?<rg1>[/\\]|$)/iu,
  /[/\\]Microsoft[/\\]Credentials(?<rg1>[/\\]|$)/iu,
];

const regexLiterals = (patterns: readonly RegExp[]) =>
  patterns.map(String).join(", ");

// The prompt text derives from the arrays above so it cannot drift from `findSensitiveMatch`.
const DENYLIST_BLOCK =
  `[DENIED FILE PATTERNS]: ${regexLiterals(SENSITIVE_FILE_PATTERNS)}\n` +
  `[DENIED BASENAME WORDS] (tested on the file name; any character other than ASCII letters and digits separates words, e.g. api_token.txt and client-secrets.json): ${regexLiterals(SENSITIVE_BASENAME_PATTERNS)}\n` +
  `[SOURCE FILES]: a file name that matches ${String(SOURCE_FILE_PATTERN)} is exempt from the denied basename words only; when the path is a symlink, its resolved file name must pass too.\n` +
  `[DENIED DIRECTORIES]: ${regexLiterals(SENSITIVE_DIR_PATTERNS)}`;

export const denylist = () => ({
  block: DENYLIST_BLOCK,
  extensions: DENIED_EXTENSIONS,
  file: SENSITIVE_FILE_PATTERNS,
  basename: SENSITIVE_BASENAME_PATTERNS,
  directory: SENSITIVE_DIR_PATTERNS,
});

export const GUARDRAIL_HEADER = "[SECURITY GUARDRAIL]";

/** Where the word-pattern exemption applies; worktree roots stay excluded because they hold host source. */
export interface SessionScope {
  sessionRoot?: string;
  sessionRealRoot?: string;
  worktreeRealRoot?: string;
  worktreeRoots?: readonly string[];
}

export const formatSafetyPrompt = (
  raw: string,
  scope: {
    workspaceRoot?: string;
  } & SessionScope = {}
) => {
  const lines: string[] = [];

  if (hasText(scope.workspaceRoot)) {
    lines.push(`[PRIMARY WORKSPACE]: ${scope.workspaceRoot}`);
  }

  // NOTE: only the word patterns yield inside one directory; the other denied patterns still apply there, and worktrees hold host source.
  const real =
    hasText(scope.sessionRealRoot) &&
    scope.sessionRealRoot !== scope.sessionRoot
      ? ` (resolved ${scope.sessionRealRoot})`
      : "";

  const worktree = hasText(scope.sessionRoot)
    ? `${scope.sessionRoot}/${SESSION_WORKTREES}`
    : "";

  const physicalWorktree =
    scope.worktreeRealRoot ??
    (hasText(scope.sessionRealRoot)
      ? `${scope.sessionRealRoot}/${SESSION_WORKTREES}`
      : worktree);

  const worktreeReal =
    physicalWorktree && physicalWorktree !== worktree
      ? ` (resolved ${physicalWorktree})`
      : "";

  const checkouts =
    scope.worktreeRoots !== undefined && scope.worktreeRoots.length > 0
      ? ` or a resolved checkout directory (${scope.worktreeRoots.join(", ")})`
      : "";

  const sessionExemption = hasText(scope.sessionRoot)
    ? `[SESSION ARTIFACTS]: a file under ${scope.sessionRoot}${real} whose resolved path is also under ${scope.sessionRealRoot ?? scope.sessionRoot} is exempt from the whole basename words token, secret, and secrets, except a file under ${worktree}${worktreeReal}${checkouts}; every other denied pattern applies; if the path cannot be resolved, no exemption applies.\n`
    : "";

  return (
    `${GUARDRAIL_HEADER}\n` +
    `- You may read files from the workspace, attached paths, and tool/runtime directories.\n` +
    `- You MUST NOT read files or directories matching the denied patterns below.\n${
      lines.length ? `${lines.join("\n")}\n` : ""
    }${DENYLIST_BLOCK}\n${sessionExemption}--------------------------------------------------\n\n${raw}`
  );
};

const basename = (file: string) => file.split(/[/\\]/u).pop() ?? file;

const worktreeRoot = (root: string) => path.join(root, SESSION_WORKTREES);

/** 'file' | 'dir' when `file` or its realpath (symlink target) matches the denylist, else null. */
// oxlint-disable-next-line eslint/complexity -- denylist checks enumerate every file, directory, and path-key branch; refactor deferred.
export const findSensitiveMatch = (
  file: string,
  realpath: (file: string) => string | null,
  session: SessionScope = {}
) => {
  const {
    sessionRoot,
    sessionRealRoot = sessionRoot,
    worktreeRealRoot,
    worktreeRoots = [],
  } = session;

  const real = realpath(file);
  const candidates = real === null || real === file ? [file] : [file, real];

  // NOTE: an unresolvable path gets no exemption: a symlink may point at a real secret outside the session.
  const lexicalWorktree =
    sessionRoot === undefined ? "" : worktreeRoot(sessionRoot);

  const physicalWorktree =
    sessionRealRoot === undefined
      ? lexicalWorktree
      : worktreeRoot(sessionRealRoot);

  const resolvedWorktree =
    worktreeRealRoot ??
    (lexicalWorktree ? realpath(lexicalWorktree) : null) ??
    "";

  const resolvedPhysical = physicalWorktree
    ? (realpath(physicalWorktree) ?? "")
    : "";

  const underWorktree = [
    lexicalWorktree,
    physicalWorktree,
    resolvedWorktree,
    resolvedPhysical,
    ...worktreeRoots,
  ]
    .filter(Boolean)
    .some(
      (root) => within(root, file) || (real !== null && within(root, real))
    );

  const sessionExempt =
    sessionRoot !== undefined &&
    real !== null &&
    within(sessionRoot, file) &&
    within(sessionRealRoot ?? sessionRoot, real) &&
    !underWorktree;

  for (const candidate of candidates) {
    const base = basename(candidate);

    if (
      SENSITIVE_FILE_PATTERNS.some(
        (pattern) => pattern.test(candidate) || pattern.test(base)
      )
    ) {
      return "file";
    }

    if (
      !sessionExempt &&
      !SOURCE_FILE_PATTERN.test(base) &&
      SENSITIVE_BASENAME_PATTERNS.some((pattern) => pattern.test(base))
    ) {
      return "file";
    }
  }

  return candidates.some((candidate) =>
    SENSITIVE_DIR_PATTERNS.some((pattern) => pattern.test(candidate))
  )
    ? "dir"
    : null;
};

/** Failed checkout discovery removes the exemption rather than failing open. */
export const sessionScope = (sessionRoot: string | undefined, fs: RunnerFs) => {
  if (sessionRoot === undefined) {
    return {};
  }

  const lexical = worktreeRoot(sessionRoot);
  let worktreeRoots: string[];

  try {
    worktreeRoots = fs.readdir(lexical).flatMap((name) => {
      const child = path.join(lexical, name);
      const real = fs.realpath(child);

      if (real === null) {
        throw new Error("unresolved checkout");
      }

      return real !== child && !within(lexical, real) ? [real] : [];
    });
  } catch {
    return {};
  }

  const sessionRealRoot = fs.realpath(sessionRoot);
  const worktreeRealRoot = fs.realpath(lexical);

  return {
    sessionRoot,
    ...(sessionRealRoot !== null && { sessionRealRoot }),
    ...(worktreeRealRoot !== null && { worktreeRealRoot }),
    ...(worktreeRoots.length && { worktreeRoots }),
  };
};
