import fs from "node:fs";
import path from "node:path";

import { errorMessage } from "../lib/fs-ext.ts";
import { sha256 } from "../lib/hash.ts";
import type { Manifest } from "../lib/session.ts";
import { parsePlan, selectTaskBrief } from "./domain/plan.ts";
import { toPosixPath } from "./domain/relative-path.ts";
import { stableValue } from "./domain/stable-value.ts";
import { skipsToolEvidence } from "./domain/types.ts";
import type { ParsedPlan } from "./domain/types.ts";
import { ToolError } from "./output.ts";
import { isKind } from "./records.ts";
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

/** The plan path of the latest `bind` record; undefined when it names none. */
export const boundPlanPath = (fold: Fold) => {
  const plan = fold.records.findLast((row) => isKind(row, "bind"))?.data[
    "plan"
  ];

  return typeof plan === "string" && plan !== "" ? plan : undefined;
};

const UNBOUND = "No bound plan";

/** Refuses unless the latest `bind` record names a plan; reads no file. */
export const requireBoundPlan = (fold: Fold) => {
  if (boundPlanPath(fold) === undefined) {
    throw new ToolError(4, "lint-errors", UNBOUND);
  }
};

type BoundPlan =
  | { state: "ok"; plan: ParsedPlan }
  | { state: "unbound"; reason: string }
  | { state: "unreadable"; path: string; error: unknown; reason: string }
  | { state: "defects"; path: string; reason: string };

/** Reads and parses the bound plan without throwing; `reason` words a failure for display, and callers may word their own. */
export const boundPlan = (fold: Fold, repositoryRoot: string): BoundPlan => {
  const relative = boundPlanPath(fold);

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

export const loadPlan = (fold: Fold, manifest: Manifest) => {
  const read = boundPlan(fold, manifest.repositoryRoot);

  if (read.state === "ok") {
    return read.plan;
  }

  throw read.state === "unreadable"
    ? read.error
    : new ToolError(4, "lint-errors", read.reason);
};

const selection = (plan: ParsedPlan, id: string) => {
  const brief = selectTaskBrief(plan, id);

  if (!brief) {
    const valid = plan.tasks.map((t) => t.id).join(", ");
    throw new ToolError(
      1,
      "invalid-input",
      `Unknown task ${id}${valid ? `; valid: ${valid}` : ""}`
    );
  }

  return brief;
};

export const ownedPaths = (plan: ParsedPlan, id: string) =>
  selection(plan, id).changes.map((c) => c.path);

type PlanValue =
  | string
  | number
  | boolean
  | null
  | undefined
  | PlanValue[]
  | { [key: string]: PlanValue };

// Plan data is JSON-shaped, so a leaf outside the JSON types is an absent field.
const stripPositions = (value: unknown): PlanValue => {
  if (Array.isArray(value)) {
    return value.map(stripPositions);
  }

  if (typeof value === "object" && value !== null) {
    return Object.fromEntries(
      Object.entries(value)
        .filter(
          ([key]) =>
            key !== "line" && key !== "reviews" && !/Lines?$/u.test(key)
        )
        .map(([key, item]) => [key, stripPositions(item)])
    );
  }

  return value === null ||
    typeof value === "string" ||
    typeof value === "number" ||
    typeof value === "boolean"
    ? value
    : undefined;
};

export const taskSection = (plan: ParsedPlan, id: string) => {
  const { task, changes, criteria } = selection(plan, id);

  return `sha256:${sha256(stableValue(stripPositions({ task, changes, criteria })))}`;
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
