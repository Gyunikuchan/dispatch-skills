import { RESOLUTION_HEADING } from "./document-lint.ts";
import {
  criterionHeading,
  FINDING_ID_SOURCE,
  isCriterionId,
  isRequirementId,
} from "./ids.ts";
import {
  isDetailOpen,
  isDetailWrapper,
  sectionRanges,
} from "./markdown-structure.ts";
import type { StructuralLine } from "./markdown-structure.ts";
import type { Criterion } from "./plan-draft.ts";
import {
  EXCLUDED_CHANGE_PATH,
  checkPathTokens,
  excluded,
  isTestPath,
  isTestSupportPath,
  normalizePlanPath,
} from "./plan-lint.ts";
import { lint, PLAN_HEADINGS } from "./plan-schema.ts";
import { skipsToolEvidence } from "./types.ts";
import type { EvidenceClass, LintDefect, PlanChange } from "./types.ts";

const EVIDENCE: readonly EvidenceClass[] = ["check", "review", "inspect"];

const CRITERION_FIELDS = [
  "Satisfies",
  "Changes",
  "Tests",
  "Check",
  "Evidence",
  "Parallel",
  "Review",
  "Enforcement infeasibility",
  "Integration",
];

const CRITERION_FIELD_NAME =
  /^ {2,}[-*+] (?<cap1>[A-Za-z][A-Za-z -]*):(?:\s|$)/u;

/** Matches any plan-defined ID as a whole token, case-insensitively; null when the plan defines none. */
const planIdPattern = (ids: readonly string[]) => {
  if (!ids.length) {
    return null;
  }

  const escaped = ids.map((id) =>
    id.replaceAll(/[.*+?^${}()|[\]\\]/gu, String.raw`\$&`)
  );

  return new RegExp(
    `(?<![A-Za-z0-9-])(?:${escaped.join("|")})(?![A-Za-z0-9])`,
    "iu"
  );
};

const FINDING_ID = new RegExp(String.raw`\b${FINDING_ID_SOURCE}\b`, "giu");
const CRITICAL = /\b(?:correctness|safety|recovery|durability|protocol)\b/iu;

/** Reads the visible criteria, their fold entries and the field lines beneath each; `current` takes the fields that follow. */
const readCriteria = (
  section: readonly StructuralLine[],
  changes: readonly PlanChange[],
  out: LintDefect[]
) => {
  const approved = new Set(changes.map((change) => change.path));
  const ids = new Set<string>();
  const started: Criterion[] = [];
  const byId = new Map<string, Criterion>();
  const folded = new Set<string>();
  const hasFold = section.some((entry) => isDetailOpen(entry.text));
  let current: Criterion | null = null;
  let inFold = false;

  for (const entry of section) {
    if (isDetailOpen(entry.text)) {
      inFold = true;
      current = null;
      continue;
    }

    if (isDetailWrapper(entry.text)) {
      if (entry.text.trim() === "</details>") {
        inFold = false;
        current = null;
      }

      continue;
    }

    if (entry.text.trim().startsWith("|")) {
      out.push(
        lint(
          "criterion-format",
          entry.line,
          "Success Criteria requires detailed [SC#] entries."
        )
      );
      continue;
    }

    const item = /^(?:[-*+]|\d+[.)])\s+(?<cap1>.+)$/u.exec(entry.text)?.[1];

    if (item === undefined) {
      if (current) {
        readMapping(current, entry, approved, out);
      }

      continue;
    }

    // Without a fold, a bare `- [SC#]` is a field entry: only fields lack outcome text.
    if (inFold || (!hasFold && BARE_ENTRY.test(item))) {
      current = foldEntry(item, entry.line, byId, folded, out);
      continue;
    }

    current = startCriterion(item, entry.line, ids, out);
    started.push(current);

    if (current.draft.valid && !byId.has(current.id)) {
      byId.set(current.id, current);
    }
  }

  return { started, ids, folded, hasFold };
};

const FOLD_ENTRY = /^\[(?<id>[^\]]+)\](?:\s.*)?$/u;
const BARE_ENTRY = /^\[[^\]]+\]\s*$/u;

export const parseCriteria = (
  lines: readonly StructuralLine[],
  changes: readonly PlanChange[],
  out: LintDefect[]
) => {
  const ranges = sectionRanges(lines, PLAN_HEADINGS.criteria);

  if (!ranges.length) {
    out.push(
      lint(
        "missing-success-criteria",
        null,
        "Plan has no Success Criteria section."
      )
    );

    return [];
  }

  const [range] = ranges;

  if (ranges.length > 1 || !range) {
    out.push(
      lint(
        "success-criteria",
        null,
        "Expected at most one Success Criteria section."
      )
    );

    return [];
  }

  const { started, ids, folded, hasFold } = readCriteria(
    lines.slice(range.start + 1, range.end),
    changes,
    out
  );

  if (started.length && !hasFold) {
    out.push(
      lint(
        "unfolded-section",
        lines[range.start]?.line ?? null,
        "Success Criteria omits its <details> Verification fields fold."
      )
    );
  }

  const criteria: Criterion[] = [];
  const paired = hasFold || folded.size > 0;

  for (const criterion of started) {
    if (paired && criterion.draft.valid && !folded.has(criterion.id)) {
      out.push(
        lint(
          "criterion-format",
          criterion.line,
          `Criterion ${criterion.id} has no entry in the Verification fields.`
        )
      );
    }

    finishCriterion(criterion, out);

    if (criterion.draft.valid) {
      criteria.push(criterion);
    }
  }

  if (!ids.size) {
    out.push(
      lint(
        "success-criteria",
        lines[range.start]?.line ?? null,
        "Success Criteria requires at least one detailed [SC#] entry."
      )
    );
  }

  return criteria;
};

/** Pairs a fold `- [SC<n>]` entry with its visible criterion by ID; null when the entry cannot take fields. */
const foldEntry = (
  item: string,
  line: number,
  visible: ReadonlyMap<string, Criterion>,
  folded: Set<string>,
  out: LintDefect[]
) => {
  const id = FOLD_ENTRY.exec(item)?.groups?.["id"];

  if (id === undefined || !isCriterionId(id)) {
    out.push(
      lint(
        "criterion-id",
        line,
        "Verification fields entry requires a stable [SC#] identifier."
      )
    );

    return null;
  }

  if (folded.has(id)) {
    out.push(
      lint("duplicate-id", line, `Verification fields repeat criterion ${id}.`)
    );

    return null;
  }

  folded.add(id);
  const criterion = visible.get(id);

  if (!criterion) {
    out.push(
      lint(
        "criterion-format",
        line,
        `Verification fields name ${id}, which has no visible outcome line.`
      )
    );
  }

  return criterion ?? null;
};

const startCriterion = (
  text: string,
  line: number,
  ids: Set<string>,
  out: LintDefect[]
) => {
  const id = criterionHeading(text);

  const base: Criterion = {
    id: "",
    title: text,
    line,
    satisfies: [],
    changes: [],
    tests: [],
    verify: [],
    evidence: null,
    review: null,
    reviews: [],
    enforcementInfeasibility: null,
    draft: {
      verifyLines: [],
      testsLine: null,
      integration: null,
      mapped: false,
      evidenceRaw: null,
      evidenceLine: line,
      parallelLine: line,
      reviewLines: [],
      critical: CRITICAL.test(text),
      valid: false,
    },
  };

  if (!id) {
    out.push(
      lint(
        "criterion-id",
        line,
        "Success criterion requires a stable [SC#] identifier."
      )
    );

    return base;
  }

  if (ids.has(id.id)) {
    out.push(lint("duplicate-id", line, `Duplicate criterion ${id.id}.`));
  }

  ids.add(id.id);
  base.draft.valid = true;

  return { ...base, id: id.id, title: id.title };
};

/** One missing-satisfies defect per criterion: an earlier one at or after its line already names it. */
const reportMissingSatisfies = (
  out: LintDefect[],
  criterionLine: number,
  line: number,
  detail: string
) => {
  const reported = out.some(
    (defect) =>
      defect.code === "missing-satisfies" &&
      defect.line !== null &&
      defect.line >= criterionLine
  );

  if (!reported) {
    out.push(lint("missing-satisfies", line, detail));
  }
};

const readSatisfies = (
  current: Criterion,
  raw: string | undefined,
  entry: StructuralLine,
  out: LintDefect[]
) => {
  if (raw === undefined) {
    return;
  }

  const ids = raw.split(",").map((value) => value.trim());

  if (ids.some((id) => !isRequirementId(id))) {
    reportMissingSatisfies(
      out,
      current.line,
      entry.line,
      "Satisfies requires comma-separated REQ-<n> IDs."
    );

    return;
  }

  current.satisfies = ids;
};

const readChangesMapping = (
  current: Criterion,
  raw: string | undefined,
  approved: ReadonlySet<string>,
  entry: StructuralLine,
  out: LintDefect[]
) => {
  if (raw === undefined || raw === "") {
    return;
  }

  current.draft.mapped = true;
  const paths: string[] = [...current.changes];

  for (const value of raw.split(",")) {
    const normalized = normalizePlanPath(value);

    if (
      normalized.path !== null &&
      EXCLUDED_CHANGE_PATH.test(normalized.path)
    ) {
      out.push(excluded(entry.line, normalized.path));
    } else if (normalized.path === null || !approved.has(normalized.path)) {
      out.push(
        lint(
          "criterion-change-path",
          entry.line,
          `Criterion references unknown change path "${value.trim()}".`
        )
      );
    }

    if (normalized.path !== null && normalized.path !== "") {
      paths.push(normalized.path);
    }
  }

  current.changes = paths;
};

const readTestsMapping = (
  current: Criterion,
  raw: string | undefined,
  entry: StructuralLine,
  out: LintDefect[]
) => {
  if (raw === undefined) {
    return;
  }

  current.draft.testsLine ??= entry.line;
  const paths: string[] = [...current.tests];

  for (const value of raw.split(",")) {
    const normalized = normalizePlanPath(value);

    if (normalized.path !== null && normalized.path !== "") {
      paths.push(normalized.path);
    } else {
      out.push(
        lint(
          "criterion-tests-path",
          entry.line,
          `Tests requires comma-separated relative test paths; "${value.trim()}" is ${normalized.reason}.`
        )
      );
    }
  }

  current.tests = [...new Set(paths)];
};

const readCheckMapping = (
  current: Criterion,
  raw: string | undefined,
  entry: StructuralLine,
  out: LintDefect[]
) => {
  if (raw === undefined) {
    return;
  }

  current.draft.mapped = true;
  const command = /^`(?<cap1>[^`]+)`\s*$/u.exec(raw);

  if (command?.[1] !== undefined && command[1] !== "") {
    current.verify = [...current.verify, { command: command[1].trim() }];
    current.draft.verifyLines = [...current.draft.verifyLines, entry.line];
  } else {
    out.push(
      lint(
        "criterion-check",
        entry.line,
        "Check requires exactly one inline-code command."
      )
    );
  }
};

const readMapping = (
  current: Criterion,
  entry: StructuralLine,
  approved: ReadonlySet<string>,
  out: LintDefect[]
) => {
  const field = (name: string) =>
    new RegExp(`^ {2,}[-*+] ${name}:\\s*(.*)$`, "iu")
      .exec(entry.text)?.[1]
      ?.trim();

  readSatisfies(current, field("Satisfies"), entry, out);
  readChangesMapping(current, field("Changes"), approved, entry, out);
  readTestsMapping(current, field("Tests"), entry, out);
  readCheckMapping(current, field("Check"), entry, out);

  const unknown = CRITERION_FIELD_NAME.exec(entry.text)?.[1];

  if (
    unknown !== undefined &&
    !CRITERION_FIELDS.some(
      (name) => name.toLowerCase() === unknown.toLowerCase()
    )
  ) {
    out.push(
      lint(
        "criterion-format",
        entry.line,
        `Unknown criterion field "${unknown}"; accepted fields are ${CRITERION_FIELDS.join(", ")}.`
      )
    );
  }

  const evidence = /^ {2,}[-*+] Evidence:\s*(?<cap1>\S+)\s*$/u.exec(
    entry.text
  )?.[1];

  if (evidence !== undefined) {
    if (current.draft.evidenceRaw !== null) {
      out.push(
        lint(
          "criterion-evidence",
          entry.line,
          "Criterion requires exactly one Evidence mapping."
        )
      );
    }

    current.draft.evidenceRaw = evidence.toLowerCase();
    current.draft.evidenceLine = entry.line;
    current.evidence =
      EVIDENCE.find((item) => item === current.draft.evidenceRaw) ?? null;
  }

  const parallel = field("Parallel");

  if (parallel !== undefined) {
    if (!/^(?<cap1>yes|no)$/iu.test(parallel)) {
      out.push(
        lint("criterion-format", entry.line, "Parallel must be yes or no.")
      );
    }

    current.parallel = /^yes$/iu.test(parallel);
    current.draft.parallelLine = entry.line;
  }

  const review = field("Review");

  if (review !== undefined) {
    current.review = review;
    current.reviews.push(review);
    current.draft.reviewLines.push(entry.line);
  }

  const integration = field("Integration");

  if (integration !== undefined) {
    current.draft.integration = integration;
  }

  const enforcement = field("Enforcement infeasibility");

  if (enforcement !== undefined && enforcement.trim()) {
    current.enforcementInfeasibility = enforcement.trim();
  }
};

/** Criterion IDs plus finding IDs recorded under Review Findings, which governedText strips. */
export const collectPlanIds = (
  lines: readonly StructuralLine[],
  criteria: readonly Criterion[]
) => {
  const ids = new Set(criteria.map((criterion) => criterion.id));

  for (const range of sectionRanges(lines, RESOLUTION_HEADING)) {
    for (const { text } of lines.slice(range.start + 1, range.end)) {
      for (const id of text.match(FINDING_ID) ?? []) {
        ids.add(id.toUpperCase());
      }
    }
  }

  return [...ids].toSorted();
};

/** Tests outlive plans, so Check commands and test file names must not carry plan-scoped IDs. */
export const lintPlanIdNames = (
  criteria: readonly Criterion[],
  changes: readonly PlanChange[],
  ids: readonly string[],
  out: LintDefect[]
) => {
  const pattern = planIdPattern(ids);

  if (!pattern) {
    return;
  }

  const check = (where: string, value: string, line: number) => {
    const id = pattern.exec(value)?.[0];

    if (id !== undefined) {
      out.push(
        lint(
          "plan-id-in-test-name",
          line,
          `${where} names plan ID ${id.toUpperCase()}; name the behavior instead.`
        )
      );
    }
  };

  for (const criterion of criteria) {
    for (const [index, item] of criterion.verify.entries()) {
      check(
        `Criterion ${criterion.id} Check`,
        item.command,
        criterion.draft.verifyLines[index] ?? criterion.line
      );
    }
  }

  const declared = new Set(criteria.flatMap((criterion) => criterion.tests));

  for (const change of changes) {
    if (declared.has(change.path)) {
      check(
        `Test path ${change.path}`,
        change.path.slice(change.path.lastIndexOf("/") + 1),
        change.line
      );
    }
  }
};

const checkCoverageDefects = (
  current: Criterion,
  name: string,
  out: LintDefect[]
) => {
  // Only test-like Check paths count: an aggregate Check such as `npm test` names no file and stays exempt.
  const runnable = current.tests.filter((item) => !isTestSupportPath(item));
  const named = current.verify.flatMap((item) => checkPathTokens(item.command));

  const covers = (token: string) =>
    runnable.some(
      (item) =>
        item === token ||
        item.startsWith(token.endsWith("/") ? token : `${token}/`)
    );

  if (runnable.length && named.some(isTestPath) && !named.some(covers)) {
    out.push(
      lint(
        "criterion-check-tests",
        current.draft.verifyLines[0] ?? current.line,
        `Criterion ${name} Check names none of its Tests paths: ${runnable.join(", ")}.`
      )
    );
  }
};

// Each label needs a non-empty value up to the next `;`.
const REVIEW_LABELS: readonly (readonly [RegExp, string])[] = [
  [
    /(?:artifact|file|path)\s*:\s*[^;\s]/iu,
    "Review must name the artifact with artifact:, file:, or path:.",
  ],
  [
    /scenario\s*:\s*[^;\s]/iu,
    "Review must name a bounded scenario with scenario:.",
  ],
  [
    /(?:pass|observable)\s*:\s*[^;\s]/iu,
    "Review must name the observable pass condition with pass: or observable:.",
  ],
];

const reviewEvidenceDefects = (current: Criterion, out: LintDefect[]) => {
  if (!skipsToolEvidence(current.evidence)) {
    return;
  }

  if (current.review === null) {
    out.push(
      lint(
        "criterion-review",
        current.line,
        "Review evidence requires Review: <artifact>; scenario: <scenario>; pass: <observable condition>."
      )
    );

    return;
  }

  for (const [index, review] of current.reviews.entries()) {
    const line = current.draft.reviewLines[index] ?? current.line;

    for (const [pattern, message] of REVIEW_LABELS) {
      if (!pattern.test(review)) {
        out.push(lint("criterion-review", line, message));
      }
    }
  }

  if (
    current.evidence === "review" &&
    current.draft.critical &&
    current.enforcementInfeasibility === null
  ) {
    out.push(
      lint(
        "criterion-critical-review",
        current.line,
        "Critical correctness, safety, recovery, durability, or protocol review evidence requires Enforcement infeasibility: <reason>."
      )
    );
  }
};

const parallelDefects = (current: Criterion, out: LintDefect[]) => {
  if (
    current.parallel === true &&
    (skipsToolEvidence(current.evidence) || !current.verify.length)
  ) {
    out.push(
      lint(
        "criterion-format",
        current.draft.parallelLine,
        "Parallel: yes needs a Check: command and cannot apply to Evidence: review or inspect."
      )
    );
  }
};

const finishCriterion = (current: Criterion, out: LintDefect[]) => {
  if (!current.satisfies?.length) {
    reportMissingSatisfies(
      out,
      current.line,
      current.line,
      "Criterion requires Satisfies: REQ-<n>."
    );
  }

  const name = current.id || "without an ID";

  if (!current.draft.mapped) {
    out.push(
      lint(
        "criterion-mapping",
        current.line,
        "Criterion requires Changes or Check mapping."
      )
    );
  }

  if (current.draft.evidenceRaw === null) {
    out.push(
      lint(
        "criterion-evidence",
        current.line,
        `Criterion ${name} requires exactly one Evidence mapping: ${EVIDENCE.join(", ")}.`
      )
    );
  } else if (!current.evidence) {
    out.push(
      lint(
        "criterion-evidence",
        current.draft.evidenceLine,
        `Unknown Evidence class "${current.draft.evidenceRaw}"; accepted classes are ${EVIDENCE.join(", ")}.`
      )
    );
  }

  const changes = new Set(current.changes);

  for (const path of current.tests.filter((item) => !changes.has(item))) {
    out.push(
      lint(
        "criterion-tests-path",
        current.draft.testsLine ?? current.line,
        `Criterion ${name} Tests path ${path} is not in its Changes.`
      )
    );
  }

  checkCoverageDefects(current, name, out);

  parallelDefects(current, out);
  reviewEvidenceDefects(current, out);
};
