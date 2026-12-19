import fs from "node:fs";
import path from "node:path";

import { errorMessage } from "../lib/fs-ext.ts";
import { sha256 } from "../lib/hash.ts";
import type { Manifest } from "../lib/session.ts";
import { parsePlan, selectTaskBrief } from "./domain/plan.ts";
import { safeRelativePath } from "./domain/relative-path.ts";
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
  /** For an `inspect` criterion, the paths its `Review:` lines declare; empty when they declare none cleanly, so no ruling carries across a sync. */
  inspectPaths?: string[];
  /** For an `inspect` criterion, the file-change paths of its owning task, so a ruling carries across a sync only while they are unchanged; empty for an `Integration:` criterion. */
  taskPaths?: readonly string[];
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

const INSPECTED_FIELD = /^\s*(?:artifact|file|path)\s*:\s*(?<cap1>.+)$/iu;

/** The paths that every `Review:` entry names in its `artifact:`, `file:` or `path:` segments, or none when any entry names no path or one token is empty or unsafe: the preserved ruling must cover every declared path, so a doubt keeps the re-inspection. */
const inspectPaths = (reviews: readonly string[]) => {
  const named = reviews.map((entry) =>
    entry
      .split(";")
      .flatMap(
        (segment) =>
          INSPECTED_FIELD.exec(segment)?.groups?.["cap1"]?.split(",") ?? []
      )
      .map((token) => token.replaceAll(/^[\s`'"]+|[\s`'"]+$/gu, ""))
  );

  const paths = named.flat();

  return named.some((tokens) => tokens.length === 0) ||
    paths.length === 0 ||
    paths.some(
      (file) => !safeRelativePath(file) || file.split("/").includes("..")
    )
    ? []
    : paths;
};

/** One row per criterion plus the `contract` row, which exists only when the plan has checks. */
export const checks = (plan: ParsedPlan) => {
  const rows: Check[] = plan.criteria.map((c) => ({
    criterion: c.id,
    commands: skipsToolEvidence(c.evidence) ? [] : plan.checks,
    evidenceClass: c.evidence,
    ...(c.evidence === "inspect" && {
      inspectPaths: inspectPaths(c.reviews),
      taskPaths: plan.tasks
        .filter((task) => task.criteria.includes(c.id))
        .flatMap((task) => task.paths),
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
