import fs from "node:fs";
import path from "node:path";

import { errorMessage, toPosixPath } from "../lib/fs-ext.ts";
import { sha256 } from "../lib/hash.ts";
import type { Manifest } from "../lib/session.ts";
import { parsePlan } from "./domain/plan-parse.ts";
import { selectTaskBrief } from "./domain/plan-views.ts";
import { skipsToolEvidence } from "./domain/types.ts";
import type { ParsedPlan } from "./domain/types.ts";
import { ToolError } from "./output.ts";
import { binding } from "./records.ts";
import type { Fold } from "./records.ts";

type CheckEvidenceClass =
  | ParsedPlan["criteria"][number]["evidence"]
  | "contract";

export interface Check {
  criterion: string;
  /** Every plan check for the `contract` row and each `check` criterion, none for an `inspect` or `review` criterion. */
  commands: readonly string[];
  evidenceClass: CheckEvidenceClass;
  /** For an `inspect` criterion, what its text and `Review:` lines name; null when no ruling may carry across a sync. */
  inspectPaths?: InspectPaths | null;
}

/** The tokens of each `artifact:`, `file:` or `path:` segment apart from the other tokens, because only a segment must name existing paths. */
export interface InspectPaths {
  segments: readonly (readonly string[])[];
  others: readonly string[];
}

const UNBOUND = "No bound plan";

/** The bound plan path; refuses when the latest `bind` record names none, and reads no file. */
export const requireBoundPlan = (fold: Fold, reason = UNBOUND) => {
  const plan = binding(fold)?.plan;

  if (plan === undefined) {
    throw new ToolError("lint-errors", reason);
  }

  return plan;
};

type BoundPlan =
  | { state: "ok"; plan: ParsedPlan }
  | { state: "unbound"; reason: string }
  | { state: "unreadable"; path: string; error: unknown; reason: string }
  | { state: "defects"; path: string; reason: string };

/** Reads and parses the bound plan without throwing; `reason` words a failure for display, and callers may word their own. */
export const boundPlan = (fold: Fold, repositoryRoot: string): BoundPlan => {
  const relative = binding(fold)?.plan;

  if (relative === undefined) {
    return { state: "unbound", reason: UNBOUND };
  }

  let source: string;

  try {
    source = fs.readFileSync(path.resolve(repositoryRoot, relative), "utf-8");
  } catch (error) {
    const detail = errorMessage(error);
    const reason = `Bound plan unreadable: ${detail}`;

    return { state: "unreadable", path: relative, error, reason };
  }

  const parsed = parsePlan(source);

  return parsed.ok
    ? { state: "ok", plan: parsed.plan }
    : {
        state: "defects",
        path: relative,
        reason: JSON.stringify(parsed.defects),
      };
};

/** The plan that `source` holds; refuses its defects. */
export const requirePlan = (source: string) => {
  const parsed = parsePlan(source);

  if (!parsed.ok) {
    throw new ToolError("lint-errors", JSON.stringify(parsed.defects));
  }

  return parsed.plan;
};

export const loadPlan = (fold: Fold, manifest: Manifest) =>
  requirePlan(
    fs.readFileSync(
      path.resolve(manifest.repositoryRoot, requireBoundPlan(fold)),
      "utf-8"
    )
  );

/** The parsed content of one task; refuses an unknown ID and names the valid ones. */
export const plannedBrief = (plan: ParsedPlan, id: string) => {
  const brief = selectTaskBrief(plan, id);

  if (!brief) {
    const valid = plan.tasks.map((t) => t.id).join(", ");
    throw new ToolError(
      "invalid-input",
      `Unknown task ${id}${valid ? `; valid: ${valid}` : ""}`
    );
  }

  return brief;
};

export const ownedPaths = (plan: ParsedPlan, id: string) =>
  plannedBrief(plan, id).task.paths;

/** The task's identity: its parsed content without the authored text and its place, so moved or reformatted lines keep it. */
export const taskSection = (plan: ParsedPlan, id: string) => {
  const content = JSON.stringify(
    plannedBrief(plan, id),
    (key, value: unknown) =>
      key === "line" || key === "source" ? undefined : value
  );

  return `sha256:${sha256(content)}`;
};

// `*`, a `?` before the end of its token, a brace or square bracket with path text before its opening or after its closing, or a parenthesis next to a slash inside a path; a pair that only wraps a path is punctuation.
const PATH_GLOB =
  /\*|[\\/]\(|\)[\\/]|\?(?![.?!]*(?:$|[\s,;:#=|'"\u2018-\u201F`)[\]{}<>]))|(?<=[^\s,;:#=|'"\u2018-\u201F`()[\]{}<>])[[{]|[\]}](?![.?!]*(?:$|[\s,;:#=|'"\u2018-\u201F`()[\]{}<>]))/u;

const TOKEN_BREAK = /[\s,;:#=|'"\u2018-\u201F`()[\]{}<>]+/u;

const tokens = (text: string) =>
  toPosixPath(text)
    .split(TOKEN_BREAK)
    .map((token) => token.replace(/[.?!]+$/u, ""))
    .filter(Boolean);

const REVIEW_LABEL =
  /^\s*(?:(?<path>artifact|file|path)|scenario|pass|observable)\s*:/iu;

/** A path segment opens at a path label that starts a `;` part and runs to the next label that does. */
const reviewTokens = (review: string) => {
  const segments: string[][] = [];
  const others: string[] = [];
  let segment: string[] | undefined;

  for (const part of review.split(";")) {
    const label = REVIEW_LABEL.exec(part);

    if (label) {
      segment = label.groups?.["path"] === undefined ? undefined : [];

      if (segment) {
        segments.push(segment);
      }
    }

    (segment ?? others).push(...tokens(part.slice(label?.[0].length ?? 0)));
  }

  return { segments, others };
};

/** Null on any doubt that only the text shows (a glob, or no `Review:` line with a path segment), so the ruling needs a new inspection. */
const inspectPaths = (
  title: string,
  reviews: readonly string[]
): InspectPaths | null => {
  const named = reviews.map(reviewTokens);

  return named.length === 0 ||
    named.some((review) => review.segments.length === 0) ||
    [title, ...reviews].some((text) => PATH_GLOB.test(text))
    ? null
    : {
        segments: named.flatMap((review) => review.segments),
        others: [...tokens(title), ...named.flatMap((review) => review.others)],
      };
};

/** One row per criterion plus the `contract` row, which exists only when the plan has checks. */
export const checks = (plan: ParsedPlan) => {
  const rows: Check[] = plan.criteria.map((c) => ({
    criterion: c.id,
    commands: skipsToolEvidence(c.evidence) ? [] : plan.checks,
    evidenceClass: c.evidence,
    ...(c.evidence === "inspect" && {
      inspectPaths: inspectPaths(c.title, c.reviews),
    }),
  }));

  if (plan.checks.length > 0) {
    rows.push({
      criterion: "contract",
      commands: plan.checks,
      evidenceClass: "contract",
    });
  }

  return rows;
};
