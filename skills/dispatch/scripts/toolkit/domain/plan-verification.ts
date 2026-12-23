import type { LintDefect } from "./document-lint.ts";
import {
  isDetailOpen,
  sectionRanges,
  subsectionRanges,
} from "./markdown-structure.ts";
import type { StructuralLine } from "./markdown-structure.ts";
import { normalizePlanPath } from "./plan-paths.ts";
import { CHECKS_HEADING, lint, PLAN_HEADINGS } from "./plan-schema.ts";

export const agentSubsections = (
  lines: readonly StructuralLine[],
  heading: string
) => subsectionRanges(lines, PLAN_HEADINGS.agentDetails, heading);

// SECTION: Verification and seams

/** A command bullet: one inline-code span and nothing else. */
const CHECK_ENTRY = /^-\s+`(?<cap1>[^`]+)`\s*$/u;

const BULLET = /^\s*(?:[-*+]|\d+[.)])\s/u;

const NONE_ENTRY = /^-\s+None:\s*\S.*$/u;

const LIST_FIELD = /^[-*+]\s+(?<cap1>Seams|Test paths):\s*(?<cap2>.*?)\s*$/iu;

/** What `### Checks & Seams` lists. */
interface Checks {
  checks: string[];
  /** The line of its `- None: <reason>` entry, which no `check` criterion may rest on. */
  noneLine: number | null;
  /** The entry points of its `Seams:` bullets; null when they say `none`. */
  seams: string[] | null;
  testPaths: string[];
}

/** The entries of a comma list; a comma inside a code span belongs to its entry. */
const listEntries = (value: string) =>
  (value.match(/(?:`[^`]*`|[^,])+/gu) ?? [])
    .map((item) => item.replaceAll("`", "").trim())
    .filter(Boolean);

/** The `Test paths:` entries that are safe relative files or directories. */
const testPathEntries = (value: string, line: number, out: LintDefect[]) =>
  listEntries(value).flatMap((item) => {
    const { path, reason } = normalizePlanPath(item);

    if (path === null) {
      out.push(
        lint("invalid-change-path", line, `Invalid test path: ${reason}.`)
      );

      return [];
    }

    return [path];
  });

export const parseVerification = (
  lines: readonly StructuralLine[],
  out: LintDefect[]
): Checks => {
  const empty: Checks = {
    checks: [],
    noneLine: null,
    seams: [],
    testPaths: [],
  };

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

  const listed = parseChecks(
    lines.slice(subsection.start + 1, subsection.end),
    out
  );

  // Fenced commands are not parsed into `checks`, so they cannot satisfy the section.
  if (!listed.checks.length && listed.noneLine === null) {
    out.push(
      lint(
        "checks-command",
        lines[subsection.start]?.line ?? null,
        "Checks & Seams requires a command or - None: <reason>."
      )
    );
  }

  return listed;
};

const isNone = (value: string) => /^none$/iu.test(value);

const parseChecks = (
  lines: readonly StructuralLine[],
  out: LintDefect[]
): Checks => {
  const checks: string[] = [];
  const seamLists: string[] = [];
  const testPaths: string[] = [];
  let noneLine: number | null = null;

  for (const { text, line } of lines) {
    const command = CHECK_ENTRY.exec(text)?.[1]?.trim();
    const [, field, value = ""] = LIST_FIELD.exec(text) ?? [];

    if (command !== undefined && checks.includes(command)) {
      out.push(
        lint(
          "checks-command",
          line,
          `Command \`${command}\` is listed twice; list each command once.`
        )
      );
    } else if (command !== undefined) {
      checks.push(command);
    } else if (NONE_ENTRY.test(text)) {
      noneLine ??= line;
    } else if (field?.toLowerCase() === "test paths") {
      testPaths.push(...testPathEntries(value, line, out));
    } else if (field !== undefined) {
      seamLists.push(value);
    } else if (BULLET.test(text)) {
      // `check run` would never run a command that this section drops, so an unreadable bullet is a defect.
      out.push(
        lint(
          "checks-command",
          line,
          `Unexpected bullet in Checks & Seams: "${text.trim()}"; write each command alone in its bullet, as one code span.`
        )
      );
    }
  }

  const seams = seamLists
    .filter((value) => !isNone(value))
    .flatMap(listEntries);

  return {
    checks,
    noneLine,
    seams: !seams.length && seamLists.some(isNone) ? null : seams,
    testPaths,
  };
};
