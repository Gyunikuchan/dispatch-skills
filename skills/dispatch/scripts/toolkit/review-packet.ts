import fs from "node:fs";
import path from "node:path";

import { errorMessage, strictlyWithin, within } from "../lib/fs-ext.ts";
import { isRecord } from "../lib/json.ts";
import { STATE_DIR } from "../lib/session-paths.ts";
import { findSensitiveMatch } from "../platforms/sensitive-paths.ts";
import {
  addedCitations,
  excludeSpec,
  safePathspec,
} from "./domain/fix-review-lite.ts";
import type { Citation } from "./domain/fix-review-lite.ts";
import { parsePlan } from "./domain/plan-parse.ts";
import { safeRelativePath, toPosixPath } from "./domain/relative-path.ts";
import { line } from "./domain/sanitize.ts";
import { currentSeverity, findingRulings } from "./domain/severity.ts";
import { git, gitPaths, readOnlyEnv } from "./git.ts";
import type { GitDeps } from "./git.ts";
import { present, strings, textValue } from "./narrow.ts";
import { clipBytes } from "./output.ts";
import { isAlternativeFix, rowsOf } from "./records.ts";
import type { Fold, LedgerRecord } from "./records.ts";

// Reviewer and path text must not add placeholders or relative links, which renderTemplate refuses.
export const safeText = (value: string) =>
  value.replaceAll("{{", "{ {").replaceAll("}}", "} }").replaceAll("](", "] (");

const realpathOrNull = (file: string) => {
  try {
    return fs.realpathSync(file);
  } catch {
    return null;
  }
};

const span = (citation: Citation) => {
  if (citation.start === null) {
    return citation.path;
  }

  if (citation.start === citation.end) {
    return `${citation.path}:${citation.start}`;
  }

  return `${citation.path}:${citation.start}-${citation.end}`;
};

// Each sub-line sits under its finding and clips on its own, so a long finding line never hides it.
const subLine = (text: string, limit: number) =>
  `\n${clipBytes(safeText(text), limit)}`;

/** Where this session sits in the repository; the sessions root counts only when it is inside. */
export const packetScope = (root: string, session: string) => {
  const sessionRel = toPosixPath(path.relative(root, session));
  const rootRel = toPosixPath(path.relative(root, path.dirname(session)));

  const inside = strictlyWithin(root, path.dirname(session));

  return {
    rootRel,
    inside,
    inSessions: (rel: string) =>
      inside && (rel === rootRel || rel.startsWith(`${rootRel}/`)),
    ownSession: (rel: string) =>
      rel.startsWith(`${sessionRel}/`) &&
      rel !== `${sessionRel}/${STATE_DIR}` &&
      !rel.startsWith(`${sessionRel}/${STATE_DIR}/`),
  };
};

type PacketScope = ReturnType<typeof packetScope>;

/** `git diff --no-index` of two files; a Git failure comes back as a result, and each caller owns its policy. */
export const inputDiff = async (
  deps: GitDeps,
  cwd: string,
  before: string,
  after: string
) => {
  try {
    const result = await git(deps, cwd, [
      "diff",
      "--no-index",
      "--no-color",
      "--no-ext-diff",
      "--",
      before,
      after,
    ]);

    if (result.exit === 0) {
      return { ok: true, changed: false, stdout: "" } as const;
    }

    // --no-index also exits 1 on an unreadable path, so exit 1 needs output.
    return result.exit === 1 && result.stdout
      ? ({ ok: true, changed: true, stdout: result.stdout } as const)
      : ({
          ok: false,
          reason: result.stderr || `git diff exited ${result.exit}`,
        } as const);
  } catch (error) {
    return {
      ok: false,
      reason: errorMessage(error),
    } as const;
  }
};

/** Paths Git lists, tracked or untracked and not ignored: the set a citation or a search may reach. */
export const listFiles = async (deps: GitDeps, root: string) =>
  await gitPaths(deps, root, [
    "ls-files",
    "-z",
    "--cached",
    "--others",
    "--exclude-standard",
  ]);

/** The paths that a plan creates with `[NEW]`; a plan that does not parse plans nothing. */
export const plannedNewPaths = (source: string) => {
  const parsed = parsePlan(source);

  return new Set(
    parsed.ok
      ? parsed.plan.changes
          .filter((change) => change.action === "NEW")
          .map((change) => change.path)
      : []
  );
};

/** Sorts each citation the diff adds into kept, unresolved or withheld; `unrenderable` names the listed paths to keep out of any search. A missing path in `planned` is a file the plan will create, so it is none of these. */
export const resolveCitations = ({
  root,
  diff,
  listing,
  scope,
  planned = new Set<string>(),
}: {
  root: string;
  diff: string;
  listing: readonly string[];
  scope: PacketScope;
  planned?: ReadonlySet<string>;
}) => {
  const listed = new Set(listing);
  const kept = new Set<string>();
  const unresolved: string[] = [];
  const withheld: string[] = [];
  const seen = new Set<string>();
  const unrenderable = new Set<string>();

  const citationReason = (rel: string) => {
    // Names must fit a Markdown list line and pass template validation.
    if (/[\r\n`]|\{\{|\}\}|\]\(/u.test(rel)) {
      return "unrenderable name";
    }

    const abs = path.resolve(root, rel);

    if (!safeRelativePath(rel) || !within(root, abs)) {
      return "outside repository";
    }

    if (scope.inSessions(rel) && !scope.ownSession(rel)) {
      return "session";
    }

    const real = realpathOrNull(abs);

    if (real === null) {
      return "no match";
    }

    if (!within(root, real)) {
      return "outside repository";
    }

    if (fs.statSync(real, { throwIfNoEntry: false })?.isFile() !== true) {
      return "not a file";
    }

    if (findSensitiveMatch(abs, realpathOrNull)) {
      return "sensitive";
    }

    return listed.has(rel) ? null : "not listed";
  };

  for (const citation of addedCitations(diff)) {
    // NOTE: normalize to the repository-relative POSIX path so `./a.ts:1` and `a.ts:1` share one entry and one check.
    const normalized: Citation = {
      ...citation,
      path: path.posix.normalize(citation.path),
    };

    const key = span(normalized);

    if (seen.has(key)) {
      continue;
    }

    seen.add(key);
    let reason = citationReason(normalized.path);

    if (reason === "no match" && planned.has(normalized.path)) {
      continue;
    }

    if (reason === "no match") {
      const matches = [...listed].filter(
        (rel) => rel === normalized.path || rel.endsWith(`/${normalized.path}`)
      );

      if (matches.length === 1) {
        const match = present(matches[0], "citation match");
        const real = realpathOrNull(path.resolve(root, match));

        if (
          real !== null &&
          fs.statSync(real, { throwIfNoEntry: false })?.isFile() === true
        ) {
          normalized.path = match;
          reason = citationReason(match);
        }
      } else if (matches.length > 1) {
        const readable = matches.filter((rel) => citationReason(rel) === null);
        const shown = readable.slice(0, 5);

        if (readable.length > 5) {
          shown.push(`+${readable.length - 5} more`);
        }

        unresolved.push(
          `- \`${normalized.path}\`: several matches${shown.length ? `: ${shown.join(", ")}` : ""}`
        );
        continue;
      }
    }

    if (reason === null) {
      kept.add(`- \`${span(normalized)}\``);
    } else if (reason === "no match" || reason === "not a file") {
      unresolved.push(`- \`${normalized.path}\`: ${reason}`);
    } else {
      const display = normalized.path
        .replaceAll("\r", String.raw`\r`)
        .replaceAll("\n", String.raw`\n`)
        .replaceAll("`", "%60");

      withheld.push(safeText(`- \`${display}\`: ${reason}`));

      if (reason === "unrenderable name") {
        unrenderable.add(normalized.path);
      }
    }
  }

  return { kept: [...kept], unresolved, withheld, unrenderable };
};

/** Flagged listed paths drop out of a search: the sessions root, then each sensitive or unrenderable listed path (glob-rendered when unsafe); an unsafe sensitive one is also withheld. Scans afresh on every call, so no result outlives its diff. */
export const sensitiveScan = (
  root: string,
  listing: readonly string[],
  scope: PacketScope,
  unrenderable: ReadonlySet<string>
) => {
  const excludes: string[] = scope.inside ? [scope.rootRel] : [];
  const withheld: string[] = [];

  for (const rel of listing) {
    if (scope.inSessions(rel)) {
      continue;
    }

    const sensitive = findSensitiveMatch(
      path.resolve(root, rel),
      realpathOrNull
    );

    if (!(sensitive || unrenderable.has(rel))) {
      continue;
    }

    excludes.push(rel);

    if (sensitive && !safePathspec(rel)) {
      withheld.push(safeText(`- \`${rel}\`: sensitive`));
    }
  }

  return { excludes, withheld };
};

/** The findings whose latest ruling accepts them, with that ruling and its history; `since` keeps only rulings recorded after that ledger seq. */
export const acceptedFindings = <Finding extends object>(
  rulings: readonly LedgerRecord<"ruling">[],
  review: string,
  findings: readonly Finding[],
  since?: number
) =>
  findings.flatMap((finding) => {
    if (!isRecord(finding) || typeof finding["id"] !== "string") {
      return [];
    }

    const { id } = finding;

    const history = findingRulings(rulings, review, id);
    const ruling = history.at(-1);

    return ruling?.data.ruling === "accepted" &&
      (since === undefined || ruling.seq > since)
      ? [{ finding, id, history, ruling }]
      : [];
  });

/** One question per accepted finding with its alternates and fix choice; an empty list means none accepted. `lean` serves a reader whose settled list already shows each accepted finding: it lists only a finding that differs from the proposal, with its alternative choice, that choice's defect and the alternates. */
export const acceptedFixes = (
  fold: Fold,
  review: string,
  findings: readonly object[],
  lean = false
) => {
  const questions: string[] = [];

  for (const { finding, id, history, ruling } of acceptedFindings(
    rowsOf(fold, "ruling"),
    review,
    findings
  )) {
    // An accepted ruling always records its fix choice; only an alternative choice adds the whole defect.
    const choice = textValue(ruling.data.fix);
    const alternative = isAlternativeFix(choice);
    const choiceLine = subLine(`  - Fix choice: ${line(choice)}`, 400);

    const defectLine =
      alternative && typeof finding["defect"] === "string"
        ? subLine(`  - Defect: ${line(finding["defect"])}`, 1024)
        : "";

    const alternates = strings(finding, "alternateFixes")
      .map((fix) => subLine(`  - Alternate fix: ${line(fix)}`, 400))
      .join("");

    if (lean) {
      // A "proposed" choice refers to text that the prompt does not show, so it prints no line. The id, choice and defect fit the clip, so only trailing alternates can be cut.
      if (alternative || alternates !== "") {
        questions.push(
          clipBytes(
            safeText(`- ${line(id)}`) +
              (alternative ? choiceLine : "") +
              defectLine +
              alternates,
            2048
          )
        );
      }

      continue;
    }

    const severity = currentSeverity(finding, history);

    questions.push(
      clipBytes(
        safeText(
          `- ${line(id)} ${line(severity)} ${line(finding["locus"])}: ${line(finding["defect"])}` +
            ` — Proposed fix: ${line(finding["proposedFix"])} — ruling: ${line(ruling.data.rationale)}`
        ),
        400
      ) +
        alternates +
        choiceLine +
        defectLine
    );
  }

  return questions;
};

const PACKET_LIST = 12;

const capped = (items: readonly string[]) =>
  items.length > PACKET_LIST
    ? [...items.slice(0, PACKET_LIST), `- +${items.length - PACKET_LIST} more`]
    : items;

// Unresolved and withheld lines carry the raw cited span, so every list item clips.
const cappedItems = (items: readonly string[]) =>
  capped(items.map((item) => clipBytes(safeText(item), 400)));

/** Round-2+ lookup lines: the citations the governed-text diff adds with their check, and the fix choices accepted since the last review. They never narrow a review, so a failed build yields no lines. */
export const reviewerPacket = async ({
  deps,
  root,
  session,
  patch,
  fold,
  review,
  findings,
  planned,
}: {
  deps: GitDeps;
  root: string;
  session: string;
  /** The inter-round diff of governed text; absent for a code review, whose diff is a git range. */
  patch: string | undefined;
  fold: Fold;
  review: string;
  /** The findings accepted since the last review. */
  findings: readonly object[];
  /** The paths that the reviewed plan creates, which a citation may name before they exist. */
  planned?: ReadonlySet<string>;
}) => {
  try {
    const lines: string[] = [];

    if (patch !== undefined) {
      const { kept, unresolved, withheld } = resolveCitations({
        root,
        diff: patch,
        listing: await listFiles(deps, root),
        scope: packetScope(root, session),
        ...(planned !== undefined && { planned }),
      });

      if (kept.length + unresolved.length + withheld.length > 0) {
        lines.push(
          ...(kept.length
            ? ["Changed citations (readable and listed):", ...cappedItems(kept)]
            : []),
          `Citation check: ${kept.length} resolved, ${unresolved.length} unresolved, ${withheld.length} withheld.`,
          ...cappedItems(unresolved),
          ...cappedItems(withheld)
        );
      }
    }

    const fixes = acceptedFixes(fold, review, findings, true);

    if (fixes.length > 0) {
      lines.push(
        "Fixes that differ from the proposal, accepted since the previous review:",
        ...capped(fixes)
      );
    }

    return lines;
  } catch {
    // NOTE: a packet failure must never refuse the round.
    return [];
  }
};

// SECTION: Diff packet

/** The rendered block stays within this many bytes, notices and fences included. */
export const DIFF_PACKET_BYTES = 12_288;

const PACKET_LIST_BYTES = 4096;
const PACKET_NOTICE_BYTES = 1024;

interface PacketHunk {
  file: string;
  header: string;
  body: string;
}

interface PacketFile {
  name: string;
  counts: string;
  hunks: PacketHunk[];
}

// NOTE: a name with a control character would break out of its list line.
const packetName = (name: string) =>
  /\p{Cc}/u.test(name) ? JSON.stringify(name) : name;

// NOTE: split after `\n` only: the `m` flag also breaks at `\r` and U+2028, which file content may hold.
const hunksOf = (section: string) => {
  const [head = "", ...bodies] = section.split(/(?<=\n)(?=@@ )/u);

  const header = head
    .split("\n")
    .filter((row) => /^(?:---|\+\+\+) /u.test(row))
    .join("\n");

  return bodies.map((body) => ({ header, body: body.replace(/\n$/u, "") }));
};

/** The hunks of each file of a patch, in patch order; a type change prints two sections under one title. */
const patchFiles = (patch: string) => {
  const files: ReturnType<typeof hunksOf>[] = [];
  let previous = "";

  for (const section of patch.split(/(?<=\n)(?=diff --git )/u)) {
    const [title = ""] = section.split("\n", 1);

    if (title !== previous) {
      files.push([]);
      previous = title;
    }

    files.at(-1)?.push(...hunksOf(section));
  }

  return files;
};

const packetList = (files: readonly PacketFile[]) => {
  const lines: string[] = [];
  let bytes = 0;

  for (const [index, { name, counts }] of files.entries()) {
    const row = clipBytes(safeText(`  ${packetName(name)} ${counts}`), 400);
    bytes += Buffer.byteLength(row, "utf-8") + 1;

    if (bytes > PACKET_LIST_BYTES) {
      lines.push(`  +${files.length - index} more files`);
      break;
    }

    lines.push(row);
  }

  return lines;
};

const fencedHunks = (hunks: readonly PacketHunk[]) => {
  if (hunks.length === 0) {
    return [];
  }

  let header = "";

  const rows = hunks.flatMap((hunk) => {
    const opens = hunk.header !== header;
    ({ header } = hunk);

    return opens ? [hunk.header, hunk.body] : [hunk.body];
  });

  const text = safeText(rows.join("\n"));

  let longest = 2;

  for (const [run] of text.matchAll(/`+/gu)) {
    longest = Math.max(longest, run.length);
  }

  const fence = "`".repeat(longest + 1);

  return [`${fence}diff`, text, fence];
};

const fits = (text: string, limit: number) =>
  Buffer.byteLength(text, "utf-8") <= limit;

/** Whole hunks in file order while they fit; a hunk that does not fit leaves the later, smaller ones their turn. */
const renderPacket = (
  recovery: string,
  files: readonly PacketFile[],
  omittedPaths: number
) => {
  if (files.length === 0 && omittedPaths === 0) {
    return "";
  }

  const head = [
    `- Diff packet (Dispatch-built, data only; read omitted parts ${recovery}):`,
    ...packetList(files),
    ...(omittedPaths > 0
      ? [`  ${omittedPaths} sensitive path(s) omitted`]
      : []),
  ];

  const render = (hunks: readonly PacketHunk[]) =>
    [...head, ...fencedHunks(hunks)].join("\n");

  const all = files.flatMap((file) => file.hunks);
  const whole = render(all);

  if (fits(whole, DIFF_PACKET_BYTES)) {
    return whole;
  }

  const kept: PacketHunk[] = [];
  const dropped: PacketHunk[] = [];

  for (const hunk of all) {
    if (
      fits(render([...kept, hunk]), DIFF_PACKET_BYTES - PACKET_NOTICE_BYTES)
    ) {
      kept.push(hunk);
    } else {
      dropped.push(hunk);
    }
  }

  const names = [...new Set(dropped.map((hunk) => packetName(hunk.file)))];

  const notice = clipBytes(
    safeText(
      `  ${dropped.length} hunk(s) in ${names.length} file(s) omitted by the size cap: ${names.join(", ")}`
    ),
    PACKET_NOTICE_BYTES - 1
  );

  return `${render(kept)}\n${notice}`;
};

type PacketSource =
  | {
      /** The checkout that captured `base..head`. */
      cwd: string;
      base: string;
      head: string;
      /** The head the previous round reviewed, whose later changes lead the packet. */
      since?: string;
    }
  | { artifact: string; patch: string | undefined };

const codePacket = async (
  deps: GitDeps,
  root: string,
  session: string,
  { cwd, base, head, since }: Extract<PacketSource, { base: string }>
) => {
  const read = async (args: string[]) => {
    const result = await git(deps, cwd, ["diff", ...args], readOnlyEnv());

    if (result.exit !== 0) {
      throw new Error(result.stderr || `git diff exited ${result.exit}`);
    }

    return result.stdout;
  };

  // NOTE: `-l0` lifts the rename limit, past which Git would list a renamed sensitive file as an unrelated addition.
  const listed = await read(["--name-status", "-z", "-M", "-l0", base, head]);

  const status = listed.split("\0");

  const changes: string[][] = [];

  // The output ends with a separator, so the last field is empty.
  for (let at = 0; at < status.length - 1;) {
    const paths = /^[RC]/u.test(status[at] ?? "") ? 2 : 1;
    changes.push(status.slice(at + 1, at + 1 + paths));
    at += 1 + paths;
  }

  const scope = packetScope(root, session);

  const flagged = new Set(
    sensitiveScan(root, [...new Set(changes.flat())], scope, new Set()).excludes
  );

  flagged.delete(scope.rootRel);

  const omitted = new Set(
    changes
      .filter((names) => names.some((name) => flagged.has(name)))
      .flat()
      .filter((name) => !scope.inSessions(name))
  );

  const specs = [...(scope.inside ? [scope.rootRel] : []), ...omitted].map(
    excludeSpec
  );

  const content = async (format: string[]) =>
    await read([
      ...format,
      "--no-color",
      "--no-ext-diff",
      "--no-textconv",
      "--no-renames",
      base,
      head,
      "--",
      ".",
      ...specs,
    ]);

  const numstat = await content(["--numstat", "-z"]);
  const counted = numstat.split("\0").filter(Boolean);

  const hunks = patchFiles(await content(["--submodule=short"]));

  const files = counted.map((record, index) => {
    const [added, removed, ...rest] = record.split("\t");
    const name = rest.join("\t");

    return {
      name,
      counts: added === "-" ? "binary" : `+${added} -${removed}`,
      hunks: (hunks[index] ?? []).map((hunk) => ({ ...hunk, file: name })),
    };
  });

  const recent = new Set(
    since === undefined
      ? []
      : await gitPaths(deps, cwd, [
          "diff",
          "--name-only",
          "-z",
          "--no-renames",
          since,
          head,
        ])
  );

  return renderPacket(
    `with \`git diff ${base} ${head} -- <path>\``,
    files.toSorted(
      (left, right) =>
        Number(recent.has(right.name)) - Number(recent.has(left.name))
    ),
    omitted.size
  );
};

const textPacket = (
  root: string,
  session: string,
  { artifact, patch }: Extract<PacketSource, { artifact: string }>
) => {
  if (patch === undefined) {
    return "";
  }

  const recovery = "in the inter-round diff";
  const file = path.resolve(root, artifact);

  if (findSensitiveMatch(file, realpathOrNull, { sessionRoot: session })) {
    return renderPacket(recovery, [], 1);
  }

  const name = toPosixPath(path.relative(root, file));

  // The `--no-index` header names the absolute round inputs, so the artifact's own name replaces it.
  const hunks = patchFiles(patch)
    .flat()
    .map(({ body }) => ({
      file: name,
      header: `--- a/${name}\n+++ b/${name}`,
      body,
    }));

  const rows = hunks.flatMap(({ body }) => body.split("\n"));

  const count = (sign: string) =>
    rows.filter((row) => row.startsWith(sign)).length;

  return renderPacket(
    recovery,
    [{ name, counts: `+${count("+")} -${count("-")}`, hunks }],
    0
  );
};

/** The changed files and whole hunks a review prompt carries, or "": a failed build never refuses the round. Git excludes every sensitive path from each call that prints content or counts, so only their number appears. */
export const diffPacket = async ({
  deps,
  root,
  session,
  source,
}: {
  deps: GitDeps;
  root: string;
  session: string;
  source: PacketSource;
}) => {
  try {
    return "base" in source
      ? await codePacket(deps, root, session, source)
      : textPacket(root, session, source);
  } catch {
    // NOTE: a packet failure must never refuse the round.
    return "";
  }
};
