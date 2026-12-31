import assert from "node:assert/strict";
import path from "node:path";
import { test } from "node:test";

import { VERB_READS, VERBS } from "../../scripts/reading-size.ts";
import { PLATFORMS } from "../../skills/dispatch/scripts/lib/platform-registry.ts";
import { renderDispatchRules } from "../../skills/dispatch/scripts/toolkit/dispatch-rules.ts";
import type { DispatchRulesRole } from "../../skills/dispatch/scripts/toolkit/dispatch-rules.ts";
import {
  helpSection,
  structuralLines,
} from "../../skills/dispatch/scripts/toolkit/domain/markdown-structure.ts";
import { KINDS } from "../../skills/dispatch/scripts/toolkit/records.ts";
import { RESUME_GUIDES } from "../../skills/dispatch/scripts/toolkit/resume.ts";
import { defined } from "../helpers/guards.ts";
import { markdownFiles, OVERLAY_ROOT, readOverlay, scanTree } from "./scan.ts";

const skillRoot = path.join(OVERLAY_ROOT, "skills/dispatch");

// The largest render of the role's dispatch-rules section over every host, with diagnostics off; the skill-root prefix of its links is stripped so the figure ignores the checkout path.
const dispatchRulesBytes = (role: DispatchRulesRole) =>
  Math.max(
    ...PLATFORMS.map((platform) =>
      Buffer.byteLength(
        renderDispatchRules({
          skillRoot,
          role,
          platform,
          hostOs: "win32",
          diagnostics: false,
          utility: { launchAs: "launch: model m, effort e" },
        }).replaceAll(skillRoot, "")
      )
    )
  );

const readSkill = (file: string) => readOverlay(`skills/dispatch/${file}`);

// Each limit sits at most about 2% above the size when set, so a small fix passes and growth fails.
const CUT_FIRST =
  "First cut or merge in the text that the change touches, without squashing or stripping comments; when that is not enough, raise the limit to 1 to 2% above the new size rather than reword a sentence that the change does not touch. Duplicates never justify a raise. After a large cut, lower the limit.";

test("toolkit stays within the structural size limits", () => {
  const lines = scanTree("skills/dispatch/scripts")
    .filter((file) => file.path.endsWith(".ts"))
    .reduce((total, { text }) => total + text.split("\n").length - 1, 0);

  const sizes: [string, number, number][] = [
    ["toolkit source lines", lines, 83_400],
    ["ledger kinds", KINDS.length, 14],
    ["SKILL.md bytes", Buffer.byteLength(readSkill("SKILL.md")), 6865],
    // Every run reads `hostRules` at its start.
    ["hostRules bytes", dispatchRulesBytes("host"), 4820],
  ];

  assert.deepEqual(
    sizes.flatMap(([name, size, limit]) =>
      size > limit ? [`${name}: ${size}, above the limit ${limit}`] : []
    ),
    [],
    CUT_FIRST
  );
});

// About 1% above the largest pair when set.
const GUIDE_LIMIT = 14_980;

test("SKILL.md plus any one verb guide file stays within the guide limit", () => {
  const skillBytes = Buffer.byteLength(readSkill("SKILL.md"));

  const guides = [
    ...new Set([
      ...VERBS.flatMap((verb) => VERB_READS[verb].guides),
      ...Object.values(RESUME_GUIDES),
    ]),
  ];

  assert.deepEqual(
    guides.flatMap((guide) => {
      const total = skillBytes + Buffer.byteLength(readSkill(guide));

      return total > GUIDE_LIMIT
        ? [`${guide}: ${total} bytes, above the limit ${GUIDE_LIMIT}`]
        : [];
    }),
    [],
    CUT_FIRST
  );
});

test("reference prose lines stay within the line byte cap", () => {
  const files = [
    "skills/dispatch/SKILL.md",
    ...markdownFiles("skills/dispatch/references").filter(
      (file) =>
        !file.includes("/references/readme/") &&
        !file.endsWith("/quality-bar.md")
    ),
  ];

  assert.deepEqual(
    files.flatMap((file) =>
      structuralLines(readOverlay(file)).flatMap(
        ({ line, original, fenced }) => {
          const bytes = Buffer.byteLength(original);

          return fenced || /^\s*\|/u.test(original) || bytes <= 1200
            ? []
            : [`${file}:${line} is ${bytes} bytes`];
        }
      )
    ),
    [],
    "split first, else raise the cap with the reason beside it"
  );
});

// One ceiling holds every section that `help` serves; a `##` group prints all its sections and is exempt.
const HELP_SECTION_CEILING = 6750;

test("every help section stays within the section ceiling", () => {
  const text = readSkill("references/toolkit.md");

  const over = text
    .split(/\r?\n/u)
    .filter((line) => line.startsWith("### "))
    .flatMap((line) => {
      const heading = line.slice("### ".length);

      const bytes = Buffer.byteLength(defined(helpSection(text, heading)));

      return bytes > HELP_SECTION_CEILING ? [`### ${heading}: ${bytes} B`] : [];
    });

  assert.deepEqual(
    over,
    [],
    `help sections exceed ${HELP_SECTION_CEILING} B: ${over.join(", ")}; keep only what a caller needs to choose the call, supply a value, read a result or act on a refusal, and ask the user for a ceiling decision when the kept details still do not fit`
  );
});
