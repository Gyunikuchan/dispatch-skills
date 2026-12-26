// Delegate launches and review packets share this sensitive-file policy.

import path from "node:path";

import { samePath, within } from "../lib/fs-ext.ts";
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

type ScopeFs = Pick<RunnerFs, "realpath" | "readdir">;

export const GUARDRAIL_HEADER = "[SECURITY GUARDRAIL]";

/** Where the word-pattern exemption applies: under both roots, except under `worktrees` and `checkouts`, which hold host source. */
interface ExemptionScope {
  root: string;
  /** The resolved `root`, or `root` itself when it does not resolve. */
  realRoot: string;
  /** The worktrees directory as `root` names it, then each other path that it resolves to. */
  worktrees: readonly [string, ...string[]];
  /** Resolved checkouts that lie outside the worktrees directory. */
  checkouts: readonly string[];
}

const worktreesOf = (root: string) => `${root}/${SESSION_WORKTREES}`;

/** Null when no exemption applies; a checkout that cannot be listed or resolved removes it, so the guard fails closed. */
const exemptionScope = (
  root: string | undefined,
  fs: ScopeFs
): ExemptionScope | null => {
  if (!hasText(root)) {
    return null;
  }

  const lexical = worktreesOf(root);
  const checkouts: string[] = [];

  try {
    for (const name of fs.readdir(lexical)) {
      const child = path.join(lexical, name);
      const real = fs.realpath(child);

      if (real === null) {
        return null;
      }

      if (real !== child && !within(lexical, real)) {
        checkouts.push(real);
      }
    }
  } catch {
    return null;
  }

  const realRoot = fs.realpath(root) ?? root;
  const physical = worktreesOf(realRoot);

  const resolved = [fs.realpath(lexical), fs.realpath(physical), physical]
    .filter((candidate) => candidate !== null)
    .filter((candidate) => candidate !== lexical);

  return {
    root,
    realRoot,
    worktrees: [
      lexical,
      ...resolved.filter(
        (candidate, index) =>
          resolved.findIndex((other) => samePath(other, candidate)) === index
      ),
    ],
    checkouts,
  };
};

const exemptionText = ({
  root,
  realRoot,
  worktrees: [worktree, ...resolved],
  checkouts,
}: ExemptionScope) => {
  const real = realRoot === root ? "" : ` (resolved ${realRoot})`;

  const worktreeReal = resolved.length
    ? ` (resolved ${resolved.join(", ")})`
    : "";

  const relocated = checkouts.length
    ? ` or a resolved checkout directory (${checkouts.join(", ")})`
    : "";

  return `[SESSION ARTIFACTS]: a file under ${root}${real} whose resolved path is also under ${realRoot} is exempt from the whole basename words token, secret, and secrets, except a file under ${worktree}${worktreeReal}${relocated}; every other denied pattern applies; if the path cannot be resolved, no exemption applies.\n`;
};

/** An unresolvable path gets no exemption: a symlink may point at a real secret outside the session. */
const isExempt = (
  { root, realRoot, worktrees, checkouts }: ExemptionScope,
  file: string,
  real: string | null
) =>
  real !== null &&
  within(root, file) &&
  within(realRoot, real) &&
  ![...worktrees, ...checkouts].some(
    (excluded) => within(excluded, file) || within(excluded, real)
  );

export const formatSafetyPrompt = (
  raw: string,
  fs: ScopeFs,
  {
    workspaceRoot,
    sessionRoot,
  }: { workspaceRoot?: string; sessionRoot?: string | undefined } = {}
) => {
  const scope = exemptionScope(sessionRoot, fs);

  const workspace = hasText(workspaceRoot)
    ? `[PRIMARY WORKSPACE]: ${workspaceRoot}\n`
    : "";

  return (
    `${GUARDRAIL_HEADER}\n` +
    `- You may read files from the workspace, attached paths, and tool/runtime directories.\n` +
    `- You MUST NOT read files or directories matching the denied patterns below.\n` +
    `${workspace}${DENYLIST_BLOCK}\n${scope ? exemptionText(scope) : ""}--------------------------------------------------\n\n${raw}`
  );
};

const basename = (file: string) => file.split(/[/\\]/u).pop() ?? file;

const hasDeniedWord = (base: string) =>
  !SOURCE_FILE_PATTERN.test(base) &&
  SENSITIVE_BASENAME_PATTERNS.some((pattern) => pattern.test(base));

/** Also matches the realpath (symlink target); an artifact of the session at `session` is exempt from the word patterns. */
export const findSensitiveMatch = (
  file: string,
  fs: ScopeFs,
  session?: string
) => {
  const scope = exemptionScope(session, fs);
  const real = fs.realpath(file);
  const candidates = real === null || real === file ? [file] : [file, real];
  const exempt = scope !== null && isExempt(scope, file, real);

  for (const candidate of candidates) {
    const base = basename(candidate);

    if (
      SENSITIVE_FILE_PATTERNS.some(
        (pattern) => pattern.test(candidate) || pattern.test(base)
      )
    ) {
      return "file";
    }

    if (!exempt && hasDeniedWord(base)) {
      return "file";
    }
  }

  return candidates.some((candidate) =>
    SENSITIVE_DIR_PATTERNS.some((pattern) => pattern.test(candidate))
  )
    ? "dir"
    : null;
};
