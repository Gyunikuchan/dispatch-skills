import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { stepReads, targetText } from "../../scripts/doc-links.ts";
import { VERBS } from "../../scripts/reading-size.ts";
import { PLATFORMS } from "../../skills/dispatch/scripts/lib/platform-registry.ts";
import { stripGeneratedMarkers } from "../../skills/dispatch/scripts/toolkit/contracts.ts";
import { renderDispatchRules } from "../../skills/dispatch/scripts/toolkit/dispatch-rules.ts";
import type { DispatchRulesRole } from "../../skills/dispatch/scripts/toolkit/dispatch-rules.ts";
import { helpSection } from "../../skills/dispatch/scripts/toolkit/domain/markdown-structure.ts";
import { KINDS } from "../../skills/dispatch/scripts/toolkit/records.ts";
import { defined } from "../helpers/guards.ts";

const root = fileURLToPath(new URL("../../", import.meta.url));

const skillRoot = path.join(root, "skills/dispatch");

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

const readSkill = (file: string) =>
  fs.readFileSync(path.join(skillRoot, file), "utf-8");

// Each limit sits about 2% above the size when set, so a small fix passes and growth fails.
const CUT_FIRST =
  "Cut or merge first, without squashing or stripping comments. Raise a limit only for a new behaviour or rule that no cut can make room for, and give the reason in the handoff; duplicates never justify a raise. After a large cut, lower the limit.";

test("toolkit stays within the structural size limits", () => {
  const files = fs
    .readdirSync(path.join(root, "skills/dispatch/scripts"), {
      recursive: true,
    })
    .map(String)
    .filter((file) => file.endsWith(".ts") && !file.endsWith(".test.ts"));

  const lines = files.reduce(
    (total, file) =>
      total +
      fs
        .readFileSync(path.join(root, "skills/dispatch/scripts", file), "utf-8")
        .split("\n").length -
      1,
    0
  );

  const sizes: [string, number, number][] = [
    ["toolkit source lines", lines, 77_000],
    ["ledger kinds", KINDS.length, 15],
    ["SKILL.md bytes", Buffer.byteLength(readSkill("SKILL.md")), 6800],
    // Every run reads `hostRules` at its start.
    ["hostRules bytes", dispatchRulesBytes("host"), 5300],
  ];

  assert.deepEqual(
    sizes.flatMap(([name, size, limit]) =>
      size > limit ? [`${name}: ${size}, above the limit ${limit}`] : []
    ),
    [],
    CUT_FIRST
  );
});

const STEP_LIMIT = 31_500;

test("verb steps stay within the per-step byte limit, counting help pointers by their toolkit section", () => {
  const skillBytes = Buffer.byteLength(readSkill("SKILL.md"));

  for (const verb of VERBS) {
    const guide = `references/verbs/${verb}.md`;
    const guideBytes = Buffer.byteLength(readSkill(guide));
    const rows = stepReads(guide, readSkill);
    assert.ok(rows.length > 0, `${guide} has step rows`);

    for (const { cell, target } of rows) {
      const text = targetText(readSkill, defined(target));
      const total = Buffer.byteLength(defined(text)) + skillBytes + guideBytes;

      assert.ok(
        total <= STEP_LIMIT,
        `${verb} step reads ${total} bytes, above the limit ${STEP_LIMIT}: ${cell}. ${CUT_FIRST}`
      );
    }
  }
});

// Split dense prose first; raise this cap only with the reason beside it.
test("reference prose lines stay within the line byte cap", () => {
  const skill = path.join(root, "skills/dispatch");

  const files = [
    "SKILL.md",
    ...fs
      .readdirSync(path.join(skill, "references"), { recursive: true })
      .map(String)
      .map((file) => `references/${file.replaceAll("\\", "/")}`)
      .filter(
        (file) =>
          file.endsWith(".md") &&
          !file.startsWith("references/readme/") &&
          file !== "references/templates/quality-bar.md" &&
          file !== "references/quality-bar.md"
      ),
  ];

  for (const file of files) {
    let fence: string | null = null;

    for (const [index, line] of fs
      .readFileSync(path.join(skill, file), "utf-8")
      .split(/\r?\n/u)
      .entries()) {
      const marker = /^\s*(?<g1>`{3,}|~{3,})/u.exec(line)?.[1];

      if (marker !== undefined && marker !== null && marker !== "") {
        if (fence === undefined || fence === null || fence === "") {
          fence = defined(marker[0]);
        } else if (marker.startsWith(fence)) {
          fence = null;
        }

        continue;
      }

      if (
        (fence !== undefined && fence !== null && fence !== "") ||
        /^\s*\|/u.test(line)
      ) {
        continue;
      }

      const bytes = Buffer.byteLength(line);
      assert.ok(
        bytes <= 1200,
        `${file}:${index + 1} is ${bytes} bytes; split first, else raise the cap with the reason beside it`
      );
    }
  }
});

// NOTE: the prose rule alone let the file double, so one ceiling holds every section that `help` serves; a `##` group prints all its sections and is exempt.
const HELP_SECTION_CEILING = 8192;

test("every help section stays within the section ceiling", () => {
  const lines = stripGeneratedMarkers(
    fs.readFileSync(path.join(skillRoot, "references/toolkit.md"), "utf-8")
  ).split(/\r?\n/u);

  const over = lines
    .filter((line) => line.startsWith("### "))
    .flatMap((line) => {
      const heading = line.slice("### ".length);

      const bytes = Buffer.byteLength(
        defined(helpSection(lines, heading)).text
      );

      return bytes > HELP_SECTION_CEILING ? [`### ${heading}: ${bytes} B`] : [];
    });

  assert.deepEqual(
    over,
    [],
    `help sections exceed ${HELP_SECTION_CEILING} B: ${over.join(", ")}; keep only what a caller needs to choose the call, supply a value, read a result or act on a refusal, and ask the user for a ceiling decision when the kept details still do not fit`
  );
});
