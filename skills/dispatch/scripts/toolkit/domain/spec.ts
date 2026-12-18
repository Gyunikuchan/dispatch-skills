// Spec parse + lint (governing spec, KD-8). Pure: callers supply the source text.

import { defined } from "./defined.ts";
import { documentTitle, linter, lintDocumentShell } from "./document-lint.ts";
import type { LintDefect, Linter } from "./document-lint.ts";
import {
  CRITERION_ID_SOURCE,
  DEC_ID_SOURCE,
  FINDING_ID_SOURCE,
  INCREMENT_ID_SOURCE,
  REQ_ID_SOURCE,
  TASK_ID_SOURCE,
} from "./ids.ts";
import {
  isDetailOpen,
  sectionRanges,
  structuralLines,
} from "./markdown-structure.ts";
import type { StructuralLine } from "./markdown-structure.ts";

const SPEC_HEADINGS = {
  glance: "## At a Glance",
  intent: "## Intent & Problem",
  background: "## Background",
  requirements: "## Requirements",
  nonGoals: "## Non-goals",
  openQuestions: "## Open Questions",
  decisions: "## Decisions",
  constraints: "## Constraints",
  discussion: "## Discussion Record",
} as const;

const SPEC_SEVERITIES = {
  "missing-section": "warning",
  "section-order": "warning",
  "missing-requirement": "defect",
  "missing-status": "defect",
  "malformed-id": "warning",
  "colliding-id": "warning",
  "id-sequence": "warning",
  "missing-acceptance": "warning",
  "duplicate-section": "warning",
  "unfolded-section": "warning",
} as const;

type SpecCode = keyof typeof SPEC_SEVERITIES;

const lint = linter(SPEC_SEVERITIES);

/** `## Requirements` gates the plan, so its absence and its ID faults block; the same faults elsewhere only warn. */
const requirementsLint = linter({
  ...SPEC_SEVERITIES,
  "missing-section": "defect",
  "malformed-id": "defect",
  "colliding-id": "defect",
  "id-sequence": "defect",
} as const);

const SPEC_SCHEMA = {
  sectionOrder: Object.values(SPEC_HEADINGS),
  lint,
};

// NOTE: plan, criterion, increment, round, and finding ID shapes; a spec heading using one would collide with downstream IDs.
const COLLIDING = new RegExp(
  String.raw`^(?:${TASK_ID_SOURCE}|${CRITERION_ID_SOURCE}|${INCREMENT_ID_SOURCE}|${FINDING_ID_SOURCE}|R[0-9]+)\b`,
  "iu"
);

const ID_SOURCES = { REQ: REQ_ID_SOURCE, DEC: DEC_ID_SOURCE } as const;

interface Block {
  id: number;
  heading: StructuralLine;
  body: StructuralLine[];
}

/** Lints every `heading` section; a repeat is a defect, and its blocks still lint so no ID or acceptance gap hides. */
const lintIds = (
  lines: readonly StructuralLine[],
  heading: string,
  prefix: "REQ" | "DEC",
  out: LintDefect[]
) => {
  const idDefect: Linter<SpecCode> =
    heading === SPEC_HEADINGS.requirements ? requirementsLint : lint;

  const ranges = sectionRanges(lines, heading);

  for (const extra of ranges.slice(1)) {
    out.push(
      idDefect(
        "duplicate-section",
        defined(lines[extra.start]).line,
        `${heading} appears more than once; merge it into one section.`
      )
    );
  }

  const pattern = new RegExp(
    String.raw`^(?<cap1>${ID_SOURCES[prefix]}) — \S`,
    "u"
  );

  const blocks: Block[] = [];

  for (const range of ranges) {
    let current: Block | null = null;

    for (const entry of lines.slice(range.start + 1, range.end)) {
      const sub = /^###\s+(?<cap1>.*)$/u.exec(entry.text.trimEnd())?.[1];

      if (sub === undefined) {
        current?.body.push(entry);
        continue;
      }

      const match = pattern.exec(sub);

      if (match) {
        current = {
          id: Number(match[1]?.slice(prefix.length + 1)),
          heading: entry,
          body: [],
        };
        blocks.push(current);
        continue;
      }

      current = null;

      if (COLLIDING.test(sub)) {
        out.push(
          idDefect(
            "colliding-id",
            entry.line,
            `Heading "${sub}" uses a plan, criterion, increment, or finding ID; use ${prefix}-<n>.`
          )
        );
      } else {
        out.push(
          idDefect(
            "malformed-id",
            entry.line,
            `Heading "${sub}" under ${heading} must be "### ${prefix}-<n> — <title>".`
          )
        );
      }
    }
  }

  const seen = new Set<number>();

  for (const [index, block] of blocks.entries()) {
    if (seen.has(block.id)) {
      out.push(
        idDefect(
          "id-sequence",
          block.heading.line,
          `${prefix}-${block.id} appears more than once.`
        )
      );
    } else if (block.id !== index + 1) {
      out.push(
        idDefect(
          "id-sequence",
          block.heading.line,
          `${prefix}-${block.id} is out of sequence; expected ${prefix}-${index + 1}.`
        )
      );
    }

    seen.add(block.id);
  }

  return blocks;
};

// NOTE: mirrors `STATUS_LINE` in `artifacts.ts`; `lint run --confirm` checks the stamped hash, so drift cannot move the governed hash silently.
const SPEC_STATUS_LINE = /^> \*\*Status:\*\*.*/mu;

/** The status text that records the user's confirmation. */
export const specApproval = (quote: string) => `approved by user — "${quote}"`;

/** The header `> **Status:**` line (before the first `##` heading), if any. */
export const specStatusLine = (source: string) =>
  SPEC_STATUS_LINE.exec(source.split(/^(?=## )/mu)[0] ?? "")?.[0];

/** The source with its header Status line replaced by the approval stamp. */
export const withSpecApproval = (
  source: string,
  quote: string,
  date: string
) => {
  const [head = "", ...sections] = source.split(/^(?=## )/mu);
  const stamp = `> **Status:** ${specApproval(quote)} (${date})`;

  return head.replace(SPEC_STATUS_LINE, () => stamp) + sections.join("");
};

/** Parses and lints a spec; any defect fails the parse. Prose is not scanned for IDs. */
export const parseSpec = (source: string) => {
  const lines = structuralLines(source);
  const defects: LintDefect[] = [];

  // Empty optional sections may be absent, but `Decisions` is required once a DEC block exists.
  const optional = new Set<string>([
    SPEC_HEADINGS.background,
    SPEC_HEADINGS.openQuestions,
    SPEC_HEADINGS.discussion,
    ...(lines.some(({ text }) => /^###\s+DEC-\d/u.test(text))
      ? []
      : [SPEC_HEADINGS.decisions]),
  ]);

  for (const heading of Object.values(SPEC_HEADINGS)) {
    if (!optional.has(heading) && !sectionRanges(lines, heading).length) {
      const missing =
        heading === SPEC_HEADINGS.requirements ? requirementsLint : lint;

      defects.push(
        missing("missing-section", null, `Spec requires ${heading}.`)
      );
    }
  }

  if (specStatusLine(source) === undefined) {
    defects.push(
      lint(
        "missing-status",
        null,
        'Spec requires a header "> **Status:**" line before the first ## heading.'
      )
    );
  }

  const reqs = lintIds(lines, SPEC_HEADINGS.requirements, "REQ", defects);
  const decs = lintIds(lines, SPEC_HEADINGS.decisions, "DEC", defects);

  if (sectionRanges(lines, SPEC_HEADINGS.requirements).length && !reqs.length) {
    defects.push(
      lint(
        "missing-requirement",
        null,
        "Requirements needs at least one ### REQ-<n> — <title> block."
      )
    );
  }

  for (const range of sectionRanges(lines, SPEC_HEADINGS.constraints)) {
    const body = lines.slice(range.start + 1, range.end);

    if (
      body.some(({ text }) => text.trim()) &&
      !body.some(({ text }) => isDetailOpen(text))
    ) {
      defects.push(
        lint(
          "unfolded-section",
          defined(lines[range.start]).line,
          "## Constraints omits its <details> fold."
        )
      );
    }
  }

  for (const block of reqs) {
    if (
      !block.body.some(({ text }) => /^\s*[-*]\s+Acceptance:\s*\S/u.test(text))
    ) {
      defects.push(
        lint(
          "missing-acceptance",
          block.heading.line,
          `REQ-${block.id} needs at least one "- Acceptance:" bullet.`
        )
      );
    }
  }

  const { defects: blocking, warnings } = lintDocumentShell(
    source,
    lines,
    SPEC_SCHEMA,
    defects
  );

  if (blocking.length) {
    return { ok: false as const, defects: blocking, warnings };
  }

  const sections = lines
    .map((entry) => entry.text.trimEnd())
    .filter((text) => /^##\s+\S/u.test(text) && !text.startsWith("###"));

  return {
    ok: true as const,
    warnings,
    spec: {
      title: documentTitle(source),
      reqIds: reqs.map((block) => `REQ-${block.id}`),
      decIds: decs.map((block) => `DEC-${block.id}`),
      sections,
    },
  };
};
