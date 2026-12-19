import fs from "node:fs";
import path from "node:path";

import { errorMessage, strictlyWithin, within } from "../lib/fs-ext.ts";
import { isRecord } from "../lib/json.ts";
import { STATE_DIR } from "../lib/session-paths.ts";
import { findSensitiveMatch } from "../platforms/sensitive-paths.ts";
import { addedCitations, safePathspec } from "./domain/fix-review-lite.ts";
import type { Citation } from "./domain/fix-review-lite.ts";
import { parsePlan } from "./domain/plan-parse.ts";
import { safeRelativePath, toPosixPath } from "./domain/relative-path.ts";
import { line } from "./domain/sanitize.ts";
import { currentSeverity, findingRulings } from "./domain/severity.ts";
import { git, gitPaths } from "./git.ts";
import type { GitDeps } from "./git.ts";
import { present, strings, textValue } from "./narrow.ts";
import { clipBytes } from "./output.ts";
import { isAlternativeFix } from "./records.ts";
import type { Fold } from "./records.ts";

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
  rows: Fold["records"],
  review: string,
  findings: readonly Finding[],
  since?: number
) =>
  findings.flatMap((finding) => {
    if (!isRecord(finding) || typeof finding["id"] !== "string") {
      return [];
    }

    const { id } = finding;

    const history = findingRulings(rows, review, id);
    const ruling = history.at(-1);

    return ruling?.data["ruling"] === "accepted" &&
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
    fold.records,
    review,
    findings
  )) {
    // An accepted ruling always records its fix choice; only an alternative choice adds the whole defect.
    const choice = textValue(ruling.data["fix"]);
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
            ` — Proposed fix: ${line(finding["proposedFix"])} — ruling: ${line(ruling.data["rationale"])}`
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
