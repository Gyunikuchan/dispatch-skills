import { criterionHeading, isRequirementId } from "./ids.ts";
import { sectionRanges } from "./markdown-structure.ts";
import type { StructuralLine } from "./markdown-structure.ts";
import type { Criterion } from "./plan-draft.ts";
import { lint, PLAN_HEADINGS } from "./plan-schema.ts";
import { skipsToolEvidence } from "./types.ts";
import type { EvidenceClass, LintDefect } from "./types.ts";

const EVIDENCE: readonly EvidenceClass[] = ["check", "review", "inspect"];

const CRITICAL = /\b(?:correctness|safety|recovery|durability|protocol)\b/iu;

const ITEM = /^(?:[-*+]|\d+[.)])\s+(?<cap1>.+)$/u;

const FIELD =
  /^ {2,}[-*+] (?<cap1>Review|Enforcement infeasibility|Integration):\s*(?<cap2>.*)$/iu;

/** The trailing `(REQ-<n>[, REQ-<n>...] · <class>)` of a criterion line. */
const NOTE = /\s*\((?<cap1>[^()]*)\)\s*$/u;

/** Splits a criterion's text into its outcome, requirement IDs and evidence class; the tail may be absent or malformed, which the caller reports. */
const readNote = (text: string) => {
  const note = NOTE.exec(text);
  const inner = note?.[1] ?? "";
  const dot = inner.lastIndexOf("·");

  if (note === null || dot === -1) {
    return { title: text, satisfies: [], evidenceRaw: null };
  }

  return {
    title: text.slice(0, note.index).trim(),
    satisfies: inner
      .slice(0, dot)
      .split(",")
      .map((value) => value.trim()),
    evidenceRaw: inner
      .slice(dot + 1)
      .trim()
      .toLowerCase(),
  };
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
    evidence: null,
    review: null,
    reviews: [],
    enforcementInfeasibility: null,
    draft: {
      integration: null,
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
  const { title, satisfies, evidenceRaw } = readNote(id.title);

  if (!satisfies.length || satisfies.some((item) => !isRequirementId(item))) {
    out.push(
      lint(
        "missing-satisfies",
        line,
        `Criterion ${id.id} requires REQ-<n> IDs before · in its trailing (REQ-<n> · <class>).`
      )
    );
  }

  const evidence = EVIDENCE.find((item) => item === evidenceRaw) ?? null;

  if (evidence === null) {
    out.push(
      lint(
        "criterion-evidence",
        line,
        evidenceRaw !== null && evidenceRaw !== ""
          ? `Unknown Evidence class "${evidenceRaw}"; accepted classes are ${EVIDENCE.join(", ")}.`
          : `Criterion ${id.id} requires an Evidence class in its trailing (REQ-<n> · <class>): ${EVIDENCE.join(", ")}.`
      )
    );
  }

  return {
    ...base,
    id: id.id,
    title,
    satisfies: satisfies.every(isRequirementId) ? satisfies : [],
    evidence,
    draft: { ...base.draft, valid: true },
  };
};

const readField = (
  current: Criterion,
  name: string,
  value: string,
  line: number
) => {
  switch (name.toLowerCase()) {
    case "review": {
      current.review = value;
      current.reviews.push(value);
      current.draft.reviewLines.push(line);
      break;
    }

    case "integration": {
      current.draft.integration = value;
      break;
    }

    default: {
      if (value) {
        current.enforcementInfeasibility = value;
      }
    }
  }
};

/** Reads each criterion line and the indented fields beneath it; any other line is a defect, so a retired syntax fails at its first line. */
const readCriteria = (
  section: readonly StructuralLine[],
  out: LintDefect[]
) => {
  const started: Criterion[] = [];
  const ids = new Set<string>();
  let current: Criterion | null = null;

  for (const entry of section) {
    if (!entry.text.trim()) {
      continue;
    }

    const item = ITEM.exec(entry.text)?.[1];

    if (item !== undefined) {
      current = startCriterion(item, entry.line, ids, out);
      started.push(current);
      continue;
    }

    const field = FIELD.exec(entry.text);

    if (current && field?.[1] !== undefined) {
      readField(current, field[1], (field[2] ?? "").trim(), entry.line);
      continue;
    }

    out.push(
      lint(
        "criterion-format",
        entry.line,
        `Unexpected line in Success Criteria: "${entry.text.trim()}"; only [SC#] criterion lines and their Review:, Enforcement infeasibility: and Integration: fields belong here; commands go under ### Checks & Seams.`
      )
    );
  }

  return { started, ids };
};

export const parseCriteria = (
  lines: readonly StructuralLine[],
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

  const { started, ids } = readCriteria(
    lines.slice(range.start + 1, range.end),
    out
  );

  for (const criterion of started) {
    reviewDefects(criterion, out);
  }

  if (!ids.size) {
    out.push(
      lint(
        "success-criteria",
        lines[range.start]?.line ?? null,
        "Success Criteria requires at least one [SC#] criterion."
      )
    );
  }

  return started.filter((criterion) => criterion.draft.valid);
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

/** A person or the host reads an `inspect` or `review` criterion through its `Review:` lines; a `check` criterion has the plan commands and takes no `Review:`. */
const reviewDefects = (current: Criterion, out: LintDefect[]) => {
  if (current.evidence === "check" && current.review !== null) {
    out.push(
      lint(
        "criterion-format",
        current.draft.reviewLines[0] ?? current.line,
        `Criterion ${current.id} takes no Review: line; the plan commands prove a check criterion.`
      )
    );
  }

  if (
    current.evidence !== null &&
    current.evidence !== "review" &&
    current.enforcementInfeasibility !== null
  ) {
    out.push(
      lint(
        "criterion-format",
        current.line,
        `Criterion ${current.id} takes no Enforcement infeasibility: line; only a review criterion does.`
      )
    );
  }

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
