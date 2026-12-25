import assert from "node:assert/strict";
import path from "node:path";
import { test } from "node:test";

import { VERB_READS, VERBS } from "../../scripts/reading-size.ts";
import { PLATFORMS } from "../../skills/dispatch/scripts/lib/platform-registry.ts";
import { stripGeneratedMarkers } from "../../skills/dispatch/scripts/toolkit/contracts.ts";
import { renderDispatchRules } from "../../skills/dispatch/scripts/toolkit/dispatch-rules.ts";
import type { DispatchRulesRole } from "../../skills/dispatch/scripts/toolkit/dispatch-rules.ts";
import {
  helpSection,
  structuralLines,
} from "../../skills/dispatch/scripts/toolkit/domain/markdown-structure.ts";
import { KINDS } from "../../skills/dispatch/scripts/toolkit/records.ts";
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
  "Cut or merge first, without squashing or stripping comments. Raise a limit only for a new behaviour or rule that no cut can make room for, and give the reason in the handoff; duplicates never justify a raise. After a large cut, lower the limit.";

test("toolkit stays within the structural size limits", () => {
  const lines = scanTree("skills/dispatch/scripts")
    .filter((file) => file.path.endsWith(".ts"))
    .reduce((total, { text }) => total + text.split("\n").length - 1, 0);

  const sizes: [string, number, number][] = [
    ["toolkit source lines", lines, 77_026],
    ["ledger kinds", KINDS.length, 14],
    ["SKILL.md bytes", Buffer.byteLength(readSkill("SKILL.md")), 6800],
    // Every run reads `hostRules` at its start.
    ["hostRules bytes", dispatchRulesBytes("host"), 5060],
  ];

  assert.deepEqual(
    sizes.flatMap(([name, size, limit]) =>
      size > limit ? [`${name}: ${size}, above the limit ${limit}`] : []
    ),
    [],
    CUT_FIRST
  );
});

// NOTE: about 1% above the largest pair, and under 75% of `SKILL.md` plus the implement guide before its split by phase (16,512 B).
const GUIDE_LIMIT = 16_100;

test("SKILL.md plus any one verb guide file stays within the guide limit", () => {
  const skillBytes = Buffer.byteLength(readSkill("SKILL.md"));
  const guides = VERBS.flatMap((verb) => VERB_READS[verb].guides);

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

// Split dense prose first; raise this cap only with the reason beside it.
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

// NOTE: the prose rule alone let the file double, so one ceiling holds every section that `help` serves; a `##` group prints all its sections and is exempt.
const HELP_SECTION_CEILING = 6750;

test("every help section stays within the section ceiling", () => {
  const text = stripGeneratedMarkers(readSkill("references/toolkit.md"));

  const over = text
    .split(/\r?\n/u)
    .filter((line) => line.startsWith("### "))
    .flatMap((line) => {
      const heading = line.slice("### ".length);

      const bytes = Buffer.byteLength(defined(helpSection(text, heading)).text);

      return bytes > HELP_SECTION_CEILING ? [`### ${heading}: ${bytes} B`] : [];
    });

  assert.deepEqual(
    over,
    [],
    `help sections exceed ${HELP_SECTION_CEILING} B: ${over.join(", ")}; keep only what a caller needs to choose the call, supply a value, read a result or act on a refusal, and ask the user for a ceiling decision when the kept details still do not fit`
  );
});
