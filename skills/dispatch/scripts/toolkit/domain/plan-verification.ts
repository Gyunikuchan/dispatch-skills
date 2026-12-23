import {
  isDetailOpen,
  sectionRanges,
  subsectionRanges,
} from "./markdown-structure.ts";
import type { StructuralLine } from "./markdown-structure.ts";
import { normalizePlanPath } from "./plan-lint.ts";
import { CHECKS_HEADING, lint, PLAN_HEADINGS } from "./plan-schema.ts";
import type { LintDefect } from "./types.ts";

export const agentSubsections = (
  lines: readonly StructuralLine[],
  heading: string
) => subsectionRanges(lines, PLAN_HEADINGS.agentDetails, heading);

// SECTION: Verification and seams

/** A command bullet: one inline-code span and nothing else. */
const CHECK_ENTRY = /^-\s+`(?<cap1>[^`]+)`\s*$/u;

const BULLET = /^\s*(?:[-*+]|\d+[.)])\s/u;

const NONE_ENTRY = /^-\s+None:\s*\S.*$/u;

const SEAMS_FIELD = /^[-*+]\s+Seams:\s*(?<cap1>.*?)\s*$/iu;
const TEST_PATHS_FIELD = /^[-*+]\s+Test paths:\s*(?<cap1>.*?)\s*$/iu;

export const parseVerification = (
  lines: readonly StructuralLine[],
  out: LintDefect[]
) => {
  const empty = { checks: [], none: null };

  if (sectionRanges(lines, PLAN_HEADINGS.verification).length > 1) {
    out.push(
      lint(
        "agent-details",
        null,
        "Expected at most one ## Verification Plan section."
      )
    );
  }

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
    entry.text.trimEnd() === CHECKS_HEADING ? [index] : []
  );

  const owned = agentSubsections(lines, CHECKS_HEADING);

  if (owned.length !== 1) {
    out.push(
      lint(
        "checks-section",
        null,
        "Expected exactly one ### Checks & Seams under Agent Details."
      )
    );
  }

  if (headings.some((index) => !owned.some(({ start }) => start === index))) {
    out.push(
      lint("checks-owner", null, "Checks & Seams must belong to Agent Details.")
    );
  }

  const [subsection] = owned;

  if (owned.length !== 1 || subsection === undefined) {
    return empty;
  }

  return parseChecks(lines, subsection, out);
};

/** The commands and the `- None: <reason>` entry of one `### Checks & Seams` subsection; the entry's line is kept for the plan-level check that no `check` criterion rests on it. */
const parseChecks = (
  lines: readonly StructuralLine[],
  subsection: { start: number; end: number },
  out: LintDefect[]
) => {
  const checks: string[] = [];
  let none: { line: number } | null = null;

  for (const entry of lines.slice(subsection.start + 1, subsection.end)) {
    const command = CHECK_ENTRY.exec(entry.text)?.[1]?.trim();

    if (command !== undefined && checks.includes(command)) {
      out.push(
        lint(
          "checks-command",
          entry.line,
          `Command \`${command}\` is listed twice; list each command once.`
        )
      );
    } else if (command !== undefined) {
      checks.push(command);
    }

    // `check run` would never run a command that this section drops, so an unreadable bullet is a defect.
    if (
      BULLET.test(entry.text) &&
      ![CHECK_ENTRY, NONE_ENTRY, SEAMS_FIELD, TEST_PATHS_FIELD].some(
        (pattern) => pattern.test(entry.text)
      )
    ) {
      out.push(
        lint(
          "checks-command",
          entry.line,
          `Unexpected bullet in Checks & Seams: "${entry.text.trim()}"; write each command alone in its bullet, as one code span.`
        )
      );
    }

    if (NONE_ENTRY.test(entry.text)) {
      none ??= { line: entry.line };
    }
  }

  // Fenced commands are not parsed into `checks`, so they cannot satisfy the section.
  if (!checks.length && none === null) {
    out.push(
      lint(
        "checks-command",
        lines[subsection.start]?.line ?? null,
        "Checks & Seams requires a command or - None: <reason>."
      )
    );
  }

  return { checks, none };
};

/** `- Seams: <entry>[, <entry>...]` bullets of `### Checks & Seams` under `## Agent Details`. */
export const parseSeamDeclarations = (lines: readonly StructuralLine[]) => {
  const [range] = agentSubsections(lines, CHECKS_HEADING);

  return range
    ? lines.slice(range.start + 1, range.end).flatMap(({ text }) => {
        const value = SEAMS_FIELD.exec(text)?.[1];

        return value === undefined ? [] : [{ value }];
      })
    : [];
};

/** The entries of a comma list; a comma inside a code span belongs to its entry. */
const listEntries = (value: string) =>
  (value.match(/(?:`[^`]*`|[^,])+/gu) ?? [])
    .map((item) => item.replaceAll("`", "").trim())
    .filter(Boolean);

export const seamsFromDeclarations = (
  declarations: readonly { value: string }[]
) =>
  declarations.flatMap(({ value }) =>
    /^none$/iu.test(value) ? [] : listEntries(value)
  );

/** The `- Test paths: <path>[, <path>...]` entries of `### Checks & Seams`; each must be a safe relative file or directory. */
export const parseTestPaths = (
  lines: readonly StructuralLine[],
  out: LintDefect[]
) => {
  const [range] = agentSubsections(lines, CHECKS_HEADING);
  const paths: string[] = [];

  for (const { text, line } of range
    ? lines.slice(range.start + 1, range.end)
    : []) {
    for (const item of listEntries(TEST_PATHS_FIELD.exec(text)?.[1] ?? "")) {
      const { path, reason } = normalizePlanPath(item);

      if (path === null) {
        out.push(
          lint("invalid-change-path", line, `Invalid test path: ${reason}.`)
        );
      } else {
        paths.push(path);
      }
    }
  }

  return paths;
};
