import type { LintDefect } from "./document-lint.ts";
import {
  isDetailOpen,
  sectionsNamed,
  subsectionsNamed,
} from "./markdown-structure.ts";
import type { StructuralLine } from "./markdown-structure.ts";
import { normalizePlanPath } from "./plan-paths.ts";
import { CHECKS_HEADING, lint, PLAN_HEADINGS } from "./plan-schema.ts";
import type { ParsedPlan } from "./types.ts";

export const agentSubsections = (
  lines: readonly StructuralLine[],
  heading: string
) => subsectionsNamed(lines, PLAN_HEADINGS.agentDetails, heading);

const CHECK_ENTRY =
  /^-\s+`(?<cap1>[^`]+)`(?<cap2>\s+\(integration-only\))?\s*$/u;

const BULLET = /^\s*(?:[-*+]|\d+[.)])\s/u;

const NONE_ENTRY = /^-\s+None:\s*\S.*$/u;

const LIST_FIELD = /^[-*+]\s+(?<cap1>Seams|Test paths):\s*(?<cap2>.*?)\s*$/iu;

interface Checks extends Pick<
  ParsedPlan,
  "checks" | "integrationOnly" | "testPaths"
> {
  /** The line of its `- None: <reason>` entry, which no `check` criterion may rest on. */
  noneLine: number | null;
  /** A `Seams:` bullet names an entry point or says `none`. */
  seamsStated: boolean;
}

const listEntries = (value: string) =>
  (value.match(/(?:`[^`]*`|[^,])+/gu) ?? [])
    .map((item) => item.replaceAll("`", "").trim())
    .filter(Boolean);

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
  const empty: Checks = { checks: [], noneLine: null, seamsStated: false };

  if (sectionsNamed(lines, PLAN_HEADINGS.verification).length > 1) {
    out.push(
      lint(
        "agent-details",
        null,
        "Expected at most one ## Verification Plan section."
      )
    );
  }

  const [agent, ...repeats] = sectionsNamed(lines, PLAN_HEADINGS.agentDetails);

  if (!agent || repeats.length > 0) {
    out.push(
      lint(
        "agent-details",
        null,
        "Expected exactly one ## Agent Details section."
      )
    );

    return empty;
  }

  if (!agent.body.some((entry) => isDetailOpen(entry.text))) {
    out.push(
      lint(
        "unfolded-section",
        agent.heading.line,
        "## Agent Details omits its <details> fold."
      )
    );
  }

  const headings = lines.filter(
    ({ text }) => text.trimEnd() === CHECKS_HEADING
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

  if (headings.length > owned.length) {
    out.push(
      lint("checks-owner", null, "Checks & Seams must belong to Agent Details.")
    );
  }

  const [subsection] = owned;

  if (owned.length !== 1 || subsection === undefined) {
    return empty;
  }

  const listed = parseChecks(subsection.body, out);

  // Fenced commands are not parsed into `checks`, so they cannot satisfy the section.
  if (!listed.checks.length && listed.noneLine === null) {
    out.push(
      lint(
        "checks-command",
        subsection.heading.line,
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
  const testPaths: string[] = [];
  const integrationOnly: string[] = [];
  let noneLine: number | null = null;
  let seamsStated = false;

  for (const { text, line } of lines) {
    const [, span, mark] = CHECK_ENTRY.exec(text) ?? [];
    const command = span?.trim();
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
      integrationOnly.push(...(mark === undefined ? [] : [command]));
    } else if (NONE_ENTRY.test(text)) {
      noneLine ??= line;
    } else if (field?.toLowerCase() === "test paths") {
      testPaths.push(...testPathEntries(value, line, out));
    } else if (field !== undefined) {
      seamsStated ||= isNone(value) || listEntries(value).length > 0;
    } else if (BULLET.test(text)) {
      // `check run` would never run a command that this section drops, so an unreadable bullet is a defect.
      out.push(
        lint(
          "checks-command",
          line,
          `Unexpected bullet in Checks & Seams: "${text.trim()}"; write each command alone in its bullet, as one code span that only \`(integration-only)\` may follow.`
        )
      );
    }
  }

  return {
    checks,
    noneLine,
    seamsStated,
    ...(integrationOnly.length > 0 && { integrationOnly }),
    ...(testPaths.length > 0 && { testPaths }),
  };
};
