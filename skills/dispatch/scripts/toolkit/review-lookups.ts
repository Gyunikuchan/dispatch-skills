import fs from "node:fs";
import path from "node:path";

import { within } from "../lib/fs-ext.ts";
import { findSensitiveMatch } from "../platforms/sensitive-paths.ts";
import { capped, differingFixes } from "./accepted-fixes.ts";
import { realpathOrNull } from "./contained-path.ts";
import { addedCitations, safePathspec } from "./domain/fix-review-lite.ts";
import { parsePlan } from "./domain/plan-parse.ts";
import type { InterRound } from "./domain/prompt.ts";
import { safeRelativePath } from "./domain/relative-path.ts";
import type { FileRef } from "./domain/relative-path.ts";
import { displayPath, safeText } from "./domain/sanitize.ts";
import { listFiles } from "./git.ts";
import type { GitDeps } from "./git.ts";
import { present } from "./narrow.ts";
import { clipBytes } from "./output.ts";
import type { Fold } from "./records.ts";
import { sessionScope } from "./session-scope.ts";
import type { SessionScope } from "./session-scope.ts";

const span = (citation: FileRef) => {
  if (citation.start === null) {
    return citation.path;
  }

  if (citation.start === citation.end) {
    return `${citation.path}:${citation.start}`;
  }

  return `${citation.path}:${citation.start}-${citation.end}`;
};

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
  scope: SessionScope;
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
    const normalized: FileRef = {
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
      withheld.push(
        safeText(`- \`${displayPath(normalized.path)}\`: ${reason}`)
      );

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
  scope: SessionScope,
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

// Unresolved and withheld lines carry the raw cited span, so every list item clips.
const cappedItems = (items: readonly string[]) =>
  capped(items.map((item) => clipBytes(safeText(item), 400)));

/** Round-2+ lookups: the citations the governed-text diff adds with their check, and the fix choices accepted since the last review. They never narrow a review, so a failed build yields no lines. */
export const reviewerLookups = async ({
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
}): Promise<Pick<InterRound, "citations" | "fixes">> => {
  try {
    const citations: string[] = [];

    if (patch !== undefined) {
      const { kept, unresolved, withheld } = resolveCitations({
        root,
        diff: patch,
        listing: await listFiles(deps, root),
        scope: sessionScope(root, session),
        ...(planned !== undefined && { planned }),
      });

      if (kept.length + unresolved.length + withheld.length > 0) {
        citations.push(
          ...(kept.length
            ? ["Changed citations (readable and listed):", ...cappedItems(kept)]
            : []),
          `Citation check: ${kept.length} resolved, ${unresolved.length} unresolved, ${withheld.length} withheld.`,
          ...cappedItems(unresolved),
          ...cappedItems(withheld)
        );
      }
    }

    const fixes = differingFixes(fold, review, findings);

    return {
      ...(citations.length > 0 && { citations }),
      ...(fixes.length > 0 && { fixes }),
    };
  } catch {
    // NOTE: a failed lookup must never refuse the round.
    return {};
  }
};
