// Pure fix-review-lite helpers: citations from added diff lines, the consumer-search command and the lite note skeleton.

import { defined } from "./defined.ts";
import { isGitObjectId, parseLiteNoteKey, SYNC_REVIEW_KEY } from "./ids.ts";
import { structuralLines } from "./markdown-structure.ts";
import { PLAN_HEADINGS } from "./plan-schema.ts";

export interface Citation {
  path: string;
  start: number | null;
  end: number | null;
}

const LINE_REF = /^(?<cap1>[^\s:`]+):L?(?<cap2>\d+)(?:-L?(?<cap3>\d+))?$/u;
const CONTINUATION = /^:L?(?<cap1>\d+)(?:-L?(?<cap2>\d+))?$/u;

// A leading-dot name such as `.env` has its extension in the last segment, so it counts.
const WHOLE_FILE = /^[^\s:`]*\.[A-Za-z0-9]{1,8}$/u;

// Rendered pathspecs are double-quoted; these characters pass bash, PowerShell and cmd unchanged.
const SAFE_CHAR = /[A-Za-z0-9._/@+-]/u;

export const safePathspec = (value: string) =>
  value !== "" && Array.from(value).every((char) => SAFE_CHAR.test(char));

// Citations come only from added lines (`+`, not the `+++` header); removed and context lines carry no claim.
export const addedCitations = (diff: string) => {
  const citations: Citation[] = [];

  for (const line of diff.split(/\r?\n/u)) {
    if (!line.startsWith("+") || line.startsWith("+++")) {
      continue;
    }

    let last: string | null = null;

    for (const match of line.matchAll(/`(?<cap1>[^`]+)`/gu)) {
      const citation = citationOf(defined(match[1]), last);

      if (!citation) {
        continue;
      }

      last = citation.path;
      citations.push(citation);
    }
  }

  return citations;
};

const citationOf = (span: string, last: string | null) => {
  const range = LINE_REF.exec(span);

  if (range) {
    return {
      path: defined(range[1]),
      start: Number(range[2]),
      end: Number(range[3] ?? range[2]),
    };
  }

  const continuation = CONTINUATION.exec(span);

  if (continuation) {
    return last === null
      ? null
      : {
          path: last,
          start: Number(continuation[1]),
          end: Number(continuation[2] ?? continuation[1]),
        };
  }

  return WHOLE_FILE.test(span) ? { path: span, start: null, end: null } : null;
};

// `-w` only when the first and last characters of the name are word characters, so `foo(` matches literally.
const wordEdged = (name: string) => /^\w/u.test(name) && /\w$/u.test(name);

const searchFlags = (word: boolean) => [
  "-n",
  "-I",
  "-F",
  "--untracked",
  ...(word ? ["-w"] : []),
];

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

export const consumerSearchArgs = (
  excludes: readonly string[],
  name: string
) => [
  "grep",
  ...searchFlags(wordEdged(name)),
  "-e",
  name,
  "--",
  ".",
  ...excludes.map(excludeSpec),
];

// The rendered command the explorer runs with `<name>` replaced; the explorer adds `-w` by the rule the brief states.
export const consumerSearchText = (excludes: readonly string[]) =>
  [
    "git",
    "grep",
    ...searchFlags(false),
    "-e",
    "<name>",
    "--",
    ".",
    ...excludes.map((value) => `"${excludeSpec(value)}"`),
  ].join(" ");

export type LiteReviewKind = "plan" | "design" | "code" | "sync";

/** The ledger note every lite review records: the part the tool reads. The orchestrator adds free text after `; `. A plan or design review passes the governed `hash` it reviewed, so only a note for the current text clears the debt. A code or sync review passes the `commits` that its brief shows, so the note clears only those. */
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

/** The text of the note that the tool mints when only skippable text changed. */
export const skippedNote = (hash: string, reason: string) =>
  `mode=skipped; hash=${hash}; reason=${reason}`;

// A reviewed note ends after its kind or goes on with `; ` and free text, also over several lines; a skipped note ends with its one-line reason, which may hold `;`.
const LITE_NOTE =
  /^mode=(?<mode>reviewed|skipped); hash=(?<hash>sha256:[0-9a-f]{64}); (?:(?<kind>kind (?:plan|design))(?:;[\s\S]*)?|reason=\S.*)$/u;

const CODE_SPAN = /`[^`]*`/gu;

// A skeleton field left unfilled: `<` opens it at a letter or digit and not after a word character, `>` closes it with no space before. `Map<string, T>` and `took <4 ms and >3 runs` are text.
const PLACEHOLDER = /(?<!\w)<[A-Za-z0-9](?:[^<>]*[^<>\s])?>/u;

/** The first placeholder in `text` outside code spans, or null: the one rule that the parser and the ledger share. */
export const unfilledPlaceholder = (text: string) =>
  PLACEHOLDER.exec(text.replaceAll(CODE_SPAN, " "))?.[0] ?? null;

/** The mode and governed hash of a plan or design lite note, or null for a code, sync or malformed note and for a reviewed note that holds a placeholder: the only reader of that note grammar. */
export const parseLiteNote = (text: unknown) => {
  const trimmed = typeof text === "string" ? text.trim() : "";
  const { mode, hash, kind } = LITE_NOTE.exec(trimmed)?.groups ?? {};

  return hash !== undefined &&
    (kind === undefined) === (mode === "skipped") &&
    (mode === "skipped" || unfilledPlaceholder(trimmed) === null)
    ? { mode, hash }
    : null;
};

// A code or sync note names its commits right after its kind, then ends or goes on with `; ` and free text.
const COMMIT_NOTE =
  /^kind (?<kind>code|sync); commits=(?<commits>[^;\s]+)(?:;[\s\S]*)?$/u;

/** The kind and commits of a code or sync lite note, or null for any other text, a malformed commit list and a note that holds a placeholder: the only reader of that note grammar. */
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

/** Whether `key` is a plan, design or code lite note key or a sync review key: the keys whose notes clear a delivery gate. */
export const isLiteNoteKey = (key: unknown) =>
  parseLiteNoteKey(key) !== null || SYNC_REVIEW_KEY.parse(key) !== null;

/** Whether a note under a lite key declares `mode=skipped`. Only `brief fix-review-lite --skip` proves a skip, so an external append of one is refused whoever the author. */
export const isExternalSkippedNote = (key: string, text: unknown) =>
  parseLiteNoteKey(key) !== null &&
  typeof text === "string" &&
  /\bmode\s*=\s*skipped\b/iu.test(text);

const DESIGN_DETAILS = "## Increment Details";
const PREAMBLE = "(preamble)";

/** The normalized text of `text` by `##` section in document order, without the text a skip may change: plan `## At a Glance` and `## Background`; design `## At a Glance` and the `- Grounding leads:` lines of `## Increment Details`. */
const skippableSections = (kind: "plan" | "design", text: string) => {
  const dropped: string[] =
    kind === "plan"
      ? [PLAN_HEADINGS.glance, PLAN_HEADINGS.background]
      : [PLAN_HEADINGS.glance];

  const sections = [{ heading: PREAMBLE, text: "" }];
  let heading = PREAMBLE;

  for (const { text: line, original } of structuralLines(text)) {
    if (/^##\s+/u.test(line)) {
      heading = line.trimEnd();
      sections.push({ heading, text: "" });
    }

    const skipped =
      dropped.includes(heading) ||
      (kind === "design" &&
        heading === DESIGN_DETAILS &&
        line.trim().startsWith("- Grounding leads:") &&
        !/<!--|-->/u.test(original));

    if (!skipped) {
      // Whitespace outside the allowlist can be plan structure, so lines compare verbatim.
      defined(sections.at(-1)).text += `${original.trimEnd()}\n`;
    }
  }

  return sections.filter(({ heading: name }) => !dropped.includes(name));
};

/** The `##` sections that differ, by position, between the reviewed round input and the current governed text once the skippable text is removed; empty means a skip proof. A moved section names both places. */
export const skipBlockers = (
  kind: "plan" | "design",
  input: string,
  current: string
) => {
  const before = skippableSections(kind, input);
  const after = skippableSections(kind, current);
  const names = new Set<string>();
  const length = Math.max(before.length, after.length);

  for (let index = 0; index < length; index += 1) {
    const [old, now] = [before[index], after[index]];

    // The heading line opens each section text, so the text alone decides.
    if (old?.text !== now?.text) {
      for (const section of [old, now]) {
        if (section !== undefined) {
          names.add(section.heading);
        }
      }
    }
  }

  return [...names];
};

/** One more than the highest integer suffix of a note key under `prefix`, so a repeat review never reuses a key. */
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
