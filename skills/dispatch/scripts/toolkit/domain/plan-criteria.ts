import type { LintDefect } from "./document-lint.ts";
import { criterionHeading, isRequirementId } from "./ids.ts";
import { sectionsNamed } from "./markdown-structure.ts";
import type { StructuralLine } from "./markdown-structure.ts";
import { lint, PLAN_HEADINGS } from "./plan-schema.ts";
import { skipsToolEvidence } from "./types.ts";
import type { EvidenceClass, PlanCriterion } from "./types.ts";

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

/** The ID and note of a `[SC#]` line; null without an ID, which leaves nothing to map or prove. */
const readHead = (text: string, line: number, out: LintDefect[]) => {
  const heading = criterionHeading(text);

  if (!heading) {
    out.push(
      lint(
        "criterion-id",
        line,
        "Success criterion requires a stable [SC#] identifier."
      )
    );

    return null;
  }

  const { id } = heading;
  const { title, satisfies, evidenceRaw } = readNote(heading.title);
  const traced = satisfies.length > 0 && satisfies.every(isRequirementId);

  if (!traced) {
    out.push(
      lint(
        "missing-satisfies",
        line,
        `Criterion ${id} requires REQ-<n> IDs before · in its trailing (REQ-<n> · <class>).`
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
          : `Criterion ${id} requires an Evidence class in its trailing (REQ-<n> · <class>): ${EVIDENCE.join(", ")}.`
      )
    );
  }

  return { id, title, satisfies: traced ? satisfies : [], evidence };
};

interface Field {
  name: string;
  value: string;
  line: number;
}

const unexpectedLine = ({ text, line }: StructuralLine) =>
  lint(
    "criterion-format",
    line,
    `Unexpected line in Success Criteria: "${text.trim()}"; only [SC#] criterion lines and their Review:, Enforcement infeasibility: and Integration: fields belong here; commands go under ### Checks & Seams.`
  );

/** The fields beneath a criterion line; any other line is a defect, so a retired syntax fails at its first line. */
const readFields = (lines: readonly StructuralLine[], out: LintDefect[]) =>
  lines.flatMap((entry): Field[] => {
    const { text, line } = entry;
    const [, name, value = ""] = FIELD.exec(text) ?? [];

    if (name !== undefined) {
      return [{ name: name.toLowerCase(), value: value.trim(), line }];
    }

    if (text.trim()) {
      out.push(unexpectedLine(entry));
    }

    return [];
  });

const parseCriterion = (
  text: string,
  head: StructuralLine,
  body: readonly StructuralLine[],
  out: LintDefect[]
): PlanCriterion | null => {
  const { line } = head;
  const read = readHead(text, line, out);
  const fields = readFields(body, out);

  if (read === null) {
    return null;
  }

  const reviews = fields.filter(({ name }) => name === "review");

  const criterion = {
    ...read,
    line,
    reviews: reviews.map(({ value }) => value),
    enforcementInfeasibility:
      fields.findLast(
        ({ name, value }) =>
          name === "enforcement infeasibility" && value !== ""
      )?.value ?? null,
    integration:
      fields.findLast(({ name }) => name === "integration")?.value ?? null,
    source: [
      head,
      ...body.filter((entry) => entry.fenced || entry.text.trim() !== ""),
    ]
      .map(({ original }) => original)
      .join("\n"),
  };

  reviewDefects(criterion, reviews, CRITICAL.test(text), out);

  return criterion;
};

export const parseCriteria = (
  lines: readonly StructuralLine[],
  out: LintDefect[]
) => {
  const [found, ...repeats] = sectionsNamed(lines, PLAN_HEADINGS.criteria);

  if (!found) {
    out.push(
      lint(
        "missing-success-criteria",
        null,
        "Plan has no Success Criteria section."
      )
    );

    return [];
  }

  if (repeats.length > 0) {
    out.push(
      lint(
        "success-criteria",
        null,
        "Expected at most one Success Criteria section."
      )
    );

    return [];
  }

  const section = found.body;

  const starts = section.flatMap((entry, index) => {
    const text = ITEM.exec(entry.text)?.[1];

    return text === undefined ? [] : [{ index, entry, text }];
  });

  // A field above the first criterion belongs to none.
  out.push(
    ...section
      .slice(0, starts[0]?.index)
      .flatMap((entry) => (entry.text.trim() ? [unexpectedLine(entry)] : []))
  );

  const criteria: PlanCriterion[] = [];

  for (const [at, { index, entry, text }] of starts.entries()) {
    const body = section.slice(index + 1, starts[at + 1]?.index);
    const criterion = parseCriterion(text, entry, body, out);

    if (criterion === null) {
      continue;
    }

    if (criteria.some(({ id }) => id === criterion.id)) {
      out.push(
        lint("duplicate-id", entry.line, `Duplicate criterion ${criterion.id}.`)
      );
    }

    criteria.push(criterion);
  }

  if (!criteria.length) {
    out.push(
      lint(
        "success-criteria",
        found.heading.line,
        "Success Criteria requires at least one [SC#] criterion."
      )
    );
  }

  return criteria;
};

type ReviewLabel = "artifact" | "scenario" | "pass";

const REVIEW_LABEL =
  /(?:(?<artifact>artifact|file|path)|(?<scenario>scenario)|pass|observable)\s*:(?=(?<filled>\s*[^;\s])?)/giu;

const labelOf = (groups: Record<string, string | undefined>): ReviewLabel => {
  if (groups["artifact"] !== undefined) {
    return "artifact";
  }

  return groups["scenario"] === undefined ? "pass" : "scenario";
};

/** One `Review:` value: the labels that hold a value, and its text cut where a label opens a part. A label opens a part at the start of a `;` segment; when no artifact label does, every label opens one. */
export const parseReview = (review: string) => {
  const labels = [...review.matchAll(REVIEW_LABEL)].map((match) => {
    const groups = match.groups ?? {};

    return {
      label: labelOf(groups),
      opens: /(?:^|;)\s*$/u.test(review.slice(0, match.index)),
      filled: groups["filled"] !== undefined,
      start: match.index,
      end: match.index + match[0].length,
    };
  });

  const opening = labels.filter(({ opens }) => opens);

  const cuts = opening.some(({ label }) => label === "artifact")
    ? opening
    : labels;

  return {
    named: new Set(
      labels.flatMap(({ label, filled }) => (filled ? [label] : []))
    ),
    parts: [
      { label: null, text: review.slice(0, cuts[0]?.start) },
      ...cuts.map(({ label, end }, index) => ({
        label,
        text: review.slice(end, cuts[index + 1]?.start),
      })),
    ],
  };
};

const REVIEW_MESSAGES: readonly (readonly [ReviewLabel, string])[] = [
  [
    "artifact",
    "Review must name the artifact with artifact:, file:, or path:.",
  ],
  ["scenario", "Review must name a bounded scenario with scenario:."],
  [
    "pass",
    "Review must name the observable pass condition with pass: or observable:.",
  ],
];

/** A person or the host reads an `inspect` or `review` criterion through its `Review:` lines; a `check` criterion has the plan commands and takes no `Review:`. */
const reviewDefects = (
  {
    id,
    line,
    evidence,
    enforcementInfeasibility,
  }: Omit<PlanCriterion, "source">,
  reviews: readonly Field[],
  critical: boolean,
  out: LintDefect[]
) => {
  const [first] = reviews;

  if (evidence === "check" && first !== undefined) {
    out.push(
      lint(
        "criterion-format",
        first.line,
        `Criterion ${id} takes no Review: line; the plan commands prove a check criterion.`
      )
    );
  }

  if (
    evidence !== null &&
    evidence !== "review" &&
    enforcementInfeasibility !== null
  ) {
    out.push(
      lint(
        "criterion-format",
        line,
        `Criterion ${id} takes no Enforcement infeasibility: line; only a review criterion does.`
      )
    );
  }

  if (!skipsToolEvidence(evidence)) {
    return;
  }

  if (first === undefined) {
    out.push(
      lint(
        "criterion-review",
        line,
        "Review evidence requires Review: <artifact>; scenario: <scenario>; pass: <observable condition>."
      )
    );

    return;
  }

  for (const review of reviews) {
    const { named } = parseReview(review.value);

    for (const [label, message] of REVIEW_MESSAGES) {
      if (!named.has(label)) {
        out.push(lint("criterion-review", review.line, message));
      }
    }
  }

  if (evidence === "review" && critical && enforcementInfeasibility === null) {
    out.push(
      lint(
        "criterion-critical-review",
        line,
        "Critical correctness, safety, recovery, durability, or protocol review evidence requires Enforcement infeasibility: <reason>."
      )
    );
  }
};
