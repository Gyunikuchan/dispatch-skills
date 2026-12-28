import fs from "node:fs";
import path from "node:path";

import { errorMessage, toPosixPath } from "../lib/fs-ext.ts";
import { sha256 } from "../lib/hash.ts";
import type { Manifest } from "../lib/session.ts";
import { ToolError } from "../lib/tool-error.ts";
import { CONTRACT_CRITERION } from "./domain/ids.ts";
import { parseReview } from "./domain/plan-criteria.ts";
import { parsePlan } from "./domain/plan-parse.ts";
import { selectTaskBrief } from "./domain/plan-views.ts";
import { skipsToolEvidence } from "./domain/types.ts";
import type { ParsedPlan } from "./domain/types.ts";
import { binding } from "./records.ts";
import type { Fold } from "./records.ts";

type CheckEvidenceClass =
  | ParsedPlan["criteria"][number]["evidence"]
  | "contract";

export interface Check {
  criterion: string;
  commands: readonly string[];
  evidenceClass: CheckEvidenceClass;
  /** Null when no ruling may carry across a sync. */
  inspectPaths?: InspectPaths | null;
}

/** `artifact:`, `file:` and `path:` segments stay apart, because only a segment must name existing paths. */
export interface InspectPaths {
  segments: readonly (readonly string[])[];
  others: readonly string[];
}

const UNBOUND = "No bound plan";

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

export const requirePlan = (source: string) => {
  const parsed = parsePlan(source);

  if (!parsed.ok) {
    throw new ToolError("lint-errors", JSON.stringify(parsed.defects));
  }

  return parsed.plan;
};

export const loadPlan = (fold: Fold, manifest: Manifest) => {
  const read = boundPlan(fold, manifest.repositoryRoot);

  if (read.state === "ok") {
    return read.plan;
  }

  throw read.state === "unreadable"
    ? read.error
    : new ToolError("lint-errors", read.reason);
};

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

/** Moved or reformatted lines keep the identity. */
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

const reviewTokens = (review: string) => {
  const { parts } = parseReview(review);

  return {
    segments: parts
      .filter(({ label }) => label === "artifact")
      .map(({ text }) => tokens(text)),
    others: parts
      .filter(({ label }) => label !== "artifact")
      .flatMap(({ text }) => tokens(text)),
  };
};

/** Null on any doubt that only the text shows, so the ruling needs a new inspection. */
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
      criterion: CONTRACT_CRITERION,
      commands: plan.checks,
      evidenceClass: "contract",
    });
  }

  return rows;
};

export const generatedPaths = (plan: ParsedPlan | undefined) =>
  new Set(
    plan?.changes
      .filter((change) => change.action === "GENERATED")
      .map((change) => change.path)
  );
