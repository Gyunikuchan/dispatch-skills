import { isGitObjectId, parseLiteNoteKey, SYNC_REVIEW_KEY } from "./ids.ts";
import { CODE_SPAN, codeSpans } from "./markdown-structure.ts";
import { parseLineRef } from "./relative-path.ts";
import type { FileRef } from "./relative-path.ts";

// A leading-dot name such as `.env` has its extension in the last segment, so it counts.
const WHOLE_FILE = /^[^\s:`]*\.[A-Za-z0-9]{1,8}$/u;

// Rendered pathspecs are double-quoted; these characters pass bash, PowerShell and cmd unchanged.
const SAFE_CHAR = /[A-Za-z0-9._/@+-]/u;

export const safePathspec = (value: string) =>
  value !== "" && Array.from(value).every((char) => SAFE_CHAR.test(char));

// Removed and context lines carry no claim.
export const addedCitations = (diff: string) => {
  const citations: FileRef[] = [];

  for (const line of diff.split(/\r?\n/u)) {
    if (!line.startsWith("+") || line.startsWith("+++")) {
      continue;
    }

    let last: string | null = null;

    for (const span of codeSpans(line)) {
      const citation = citationOf(span, last);

      if (!citation) {
        continue;
      }

      last = citation.path;
      citations.push(citation);
    }
  }

  return citations;
};

/** A bare `:<line>` continues the last path cited on its line. */
const citationOf = (span: string, last: string | null): FileRef | null => {
  const ref = parseLineRef(
    last !== null && span.startsWith(":") ? last + span : span
  );

  if (ref && !/[\s:]/u.test(ref.path)) {
    return ref;
  }

  return WHOLE_FILE.test(span) ? { path: span, start: null, end: null } : null;
};

// Literal for a safe path; otherwise a glob with one `?` per UTF-8 byte outside the safe set, so no shell or pathspec metacharacter survives.
export const excludeSpec = (value: string) =>
  safePathspec(value)
    ? `:(exclude,literal)${value}`
    : `:(exclude,glob)${[...Buffer.from(value, "utf-8")]
        .map((byte) =>
          SAFE_CHAR.test(String.fromCodePoint(byte))
            ? String.fromCodePoint(byte)
            : "?"
        )
        .join("")}`;

/** The command that the explorer runs with `<name>` replaced; the brief states when it adds `-w`. */
export const consumerSearchText = (excludes: readonly string[]) =>
  [
    "git grep -n -I -F --untracked -e <name> -- .",
    ...excludes.map((value) => `"${excludeSpec(value)}"`),
  ].join(" ");

export type LiteReviewKind = "plan" | "design" | "code" | "sync";

/** The part of a lite review's ledger note that the tool reads; the orchestrator adds free text after `; `. The governed `hash` or the `commits` limit which debt it clears. */
export const liteNoteSkeleton = (
  kind: LiteReviewKind,
  key: string,
  hash?: string,
  commits: readonly string[] = []
) => ({
  kind: "note",
  by: "orchestrator",
  key,
  data: {
    text: `${hash === undefined ? "" : `mode=reviewed; hash=${hash}; `}kind ${kind}${commits.length > 0 ? `; commits=${commits.join(",")}` : ""}`,
  },
});

export const skippedNote = (hash: string, reason: string) =>
  `mode=skipped; hash=${hash}; reason=${reason}`;

// A reviewed note ends after its kind or goes on with `; ` and free text, also over several lines; a skipped note ends with its one-line reason, which may hold `;`.
const LITE_NOTE =
  /^mode=(?<mode>reviewed|skipped); hash=(?<hash>sha256:[0-9a-f]{64}); (?:(?<kind>kind (?:plan|design))(?:;[\s\S]*)?|reason=\S.*)$/u;

// A skeleton field left unfilled: `<` opens it at a letter or digit and not after a word character, `>` closes it with no space before. `Map<string, T>` and `took <4 ms and >3 runs` are text.
const PLACEHOLDER = /(?<!\w)<[A-Za-z0-9](?:[^<>]*[^<>\s])?>/u;

export const unfilledPlaceholder = (text: string) =>
  PLACEHOLDER.exec(text.replaceAll(CODE_SPAN, " "))?.[0] ?? null;

/** Null for a code, sync or malformed note and for a reviewed note that holds a placeholder. */
export const parseLiteNote = (text: unknown) => {
  const trimmed = typeof text === "string" ? text.trim() : "";
  const { mode, hash, kind } = LITE_NOTE.exec(trimmed)?.groups ?? {};

  return hash !== undefined &&
    (kind === undefined) === (mode === "skipped") &&
    (mode === "skipped" || unfilledPlaceholder(trimmed) === null)
    ? { mode, hash }
    : null;
};

const COMMIT_NOTE =
  /^kind (?<kind>code|sync); commits=(?<commits>[^;\s]+)(?:;[\s\S]*)?$/u;

export const parseCommitNote = (text: unknown) => {
  const trimmed = typeof text === "string" ? text.trim() : "";
  const { kind, commits } = COMMIT_NOTE.exec(trimmed)?.groups ?? {};
  const oids = commits?.split(",") ?? [];

  return kind !== undefined &&
    oids.every((oid) => isGitObjectId(oid)) &&
    unfilledPlaceholder(trimmed) === null
    ? { kind, commits: oids }
    : null;
};

/** The keys whose notes clear a delivery gate. */
export const isLiteNoteKey = (key: unknown) =>
  parseLiteNoteKey(key) !== null || SYNC_REVIEW_KEY.parse(key) !== null;

/** Only `brief fix-review-lite --skip` proves a skip, so an external append of one is refused whoever the author. */
export const isExternalSkippedNote = (key: string, text: unknown) =>
  parseLiteNoteKey(key) !== null &&
  typeof text === "string" &&
  /\bmode\s*=\s*skipped\b/iu.test(text);

/** A repeat review never reuses a key. */
export const nextNoteOrdinal = (
  records: readonly { kind: string; key: string }[],
  prefix: string
) =>
  Math.max(
    0,
    ...records.flatMap((record) => {
      const suffix =
        record.kind === "note" && record.key.startsWith(prefix)
          ? record.key.slice(prefix.length)
          : "";

      return /^[0-9]+$/u.test(suffix) ? [Number(suffix)] : [];
    })
  ) + 1;
