import {
  isDetailOpen,
  isDetailWrapper,
  sectionRanges,
  subsectionRanges,
} from "./markdown-structure.ts";
import type { StructuralLine } from "./markdown-structure.ts";
import { AUTOMATED_ENTRY, COVERED_BY_CRITERIA } from "./plan-lint.ts";
import {
  AUTOMATED_TESTS_HEADING,
  lint,
  MANUAL_VERIFICATION_HEADING,
  PLAN_HEADINGS,
} from "./plan-schema.ts";
import type { LintDefect } from "./types.ts";

export const agentSubsections = (
  lines: readonly StructuralLine[],
  heading: string
) => subsectionRanges(lines, PLAN_HEADINGS.agentDetails, heading);

// SECTION: Verification and seams

/** The `- None: <reason>` entry and the `- Covered by criteria` line of an Automated Tests section; the marker names the criterion `Check:` commands as the automated tests, and `parsePlan` warns when no criterion has one. */
const automatedMarkers = (section: readonly StructuralLine[]) => {
  const noneEntry = section.find(({ text }) =>
    /^-\s+None:\s*\S.*$/u.test(text)
  );

  return {
    noneEntry,
    none: noneEntry
      ? noneEntry.text.replace(/^-\s+None:\s*/u, "").trim()
      : null,
    covered:
      section.find(({ text }) => COVERED_BY_CRITERIA.test(text))?.line ?? null,
  };
};

const SEAMS_FIELD = /^[-*+]\s+Seams:\s*(?<cap1>.*?)\s*$/iu;

/** Visible `- <step>` bullets of `### Manual Verification` inside an optional `## Verification Plan`; a `<details>` wrapper ends them. */
const manualSteps = (lines: readonly StructuralLine[], out: LintDefect[]) => {
  const ranges = sectionRanges(lines, PLAN_HEADINGS.verification);

  if (ranges.length > 1) {
    out.push(
      lint(
        "agent-details",
        null,
        "Expected at most one ## Verification Plan section."
      )
    );
  }

  const [range] = ranges;

  const start = range
    ? lines.findIndex(
        (entry, index) =>
          index > range.start &&
          index < range.end &&
          entry.text.trimEnd() === MANUAL_VERIFICATION_HEADING
      )
    : -1;

  const steps: string[] = [];

  if (range === undefined || start === -1) {
    return steps;
  }

  for (const { text } of lines.slice(start + 1, range.end)) {
    if (/^#{2,3}\s+/u.test(text) || isDetailWrapper(text)) {
      break;
    }

    const step = /^[-*+]\s+(?<cap1>.+)$/u.exec(text)?.[1]?.trim();

    if (step !== undefined) {
      steps.push(step);
    }
  }

  return steps;
};

export const parseVerification = (
  lines: readonly StructuralLine[],
  out: LintDefect[]
) => {
  const empty = {
    automated: [],
    automatedLines: [],
    none: null,
    manual: manualSteps(lines, out),
    covered: null,
  };

  const agent = sectionRanges(lines, PLAN_HEADINGS.agentDetails);
  const [range] = agent;

  if (agent.length !== 1 || !range) {
    out.push(
      lint(
        "agent-details",
        null,
        "Expected exactly one ## Agent Details section."
      )
    );

    return empty;
  }

  if (
    !lines
      .slice(range.start + 1, range.end)
      .some((entry) => isDetailOpen(entry.text))
  ) {
    out.push(
      lint(
        "unfolded-section",
        lines[range.start]?.line ?? null,
        "## Agent Details omits its <details> fold."
      )
    );
  }

  const headings = lines.flatMap((entry, index) =>
    entry.text.trimEnd() === AUTOMATED_TESTS_HEADING ? [index] : []
  );

  const owned = agentSubsections(lines, AUTOMATED_TESTS_HEADING);

  if (owned.length !== 1) {
    out.push(
      lint(
        "automated-tests",
        null,
        "Expected exactly one ### Automated Tests & Seams under Agent Details."
      )
    );
  }

  if (headings.some((index) => !owned.some(({ start }) => start === index))) {
    out.push(
      lint(
        "automated-tests-owner",
        null,
        "Automated Tests & Seams must belong to Agent Details."
      )
    );
  }

  const [subsection] = owned;

  if (owned.length !== 1 || subsection === undefined) {
    return empty;
  }

  return { ...empty, ...parseAutomated(lines, subsection, out) };
};

/** The commands, `- None:` entry and `- Covered by criteria` marker of one `### Automated Tests & Seams` subsection. */
const parseAutomated = (
  lines: readonly StructuralLine[],
  subsection: { start: number; end: number },
  out: LintDefect[]
) => {
  const section = lines.slice(subsection.start + 1, subsection.end);
  const automated: string[] = [];
  const automatedLines: number[] = [];

  for (const entry of section) {
    const direct = AUTOMATED_ENTRY.exec(entry.text)?.[1];

    if (direct !== undefined) {
      automated.push(direct.trim());
      automatedLines.push(entry.line);
    }

    if (
      /^-\s+.*`[^`]+`.*`[^`]+`/u.test(entry.text) &&
      !SEAMS_FIELD.test(entry.text)
    ) {
      out.push(
        lint(
          "ambiguous-command",
          entry.line,
          "Automated-test bullet contains multiple inline-code spans."
        )
      );
    }
  }

  const { noneEntry, none, covered } = automatedMarkers(section);

  if (noneEntry) {
    out.push(
      lint(
        "automated-tests-unavailable",
        noneEntry.line,
        "Automated tests are explicitly unavailable."
      )
    );
  }

  // Fenced commands are not parsed into `automated`, so they cannot satisfy the section.
  if (!automated.length && !noneEntry && covered === null) {
    out.push(
      lint(
        "automated-command",
        lines[subsection.start]?.line ?? null,
        "Automated Tests & Seams requires a command, - Covered by criteria, or - None: <reason>."
      )
    );
  }

  return { automated, automatedLines, none, covered };
};

/** `- Seams: <entry>[, <entry>...]` bullets of `### Automated Tests & Seams` under `## Agent Details`. */
export const parseSeamDeclarations = (lines: readonly StructuralLine[]) => {
  const [range] = agentSubsections(lines, AUTOMATED_TESTS_HEADING);

  return range
    ? lines.slice(range.start + 1, range.end).flatMap(({ text }) => {
        const value = SEAMS_FIELD.exec(text)?.[1];

        return value === undefined ? [] : [{ value }];
      })
    : [];
};

export const seamsFromDeclarations = (
  declarations: readonly { value: string }[]
) => {
  const seams: string[] = [];

  for (const { value } of declarations) {
    if (/^none$/iu.test(value)) {
      continue;
    }

    // A comma inside a code span belongs to its entry.
    for (const item of value.match(/(?:`[^`]*`|[^,])+/gu) ?? []) {
      const seam = item.replaceAll("`", "").trim();

      if (seam) {
        seams.push(seam);
      }
    }
  }

  return seams;
};
