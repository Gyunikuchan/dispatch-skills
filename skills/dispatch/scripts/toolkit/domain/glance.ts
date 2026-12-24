import { defined } from "./defined.ts";
import { sectionsNamed } from "./markdown-structure.ts";
import type { StructuralLine } from "./markdown-structure.ts";
import type { Glance } from "./types.ts";

/** The summary section that the spec, the plan and the design templates share. */
export const GLANCE_HEADING = "## At a Glance";

/** The `What` text and the visuals of the first summary section; null without one. */
export const parseGlance = (
  lines: readonly StructuralLine[]
): Glance | null => {
  const [glance] = sectionsNamed(lines, GLANCE_HEADING);

  if (!glance) {
    return null;
  }

  const entries = glance.body;
  let what = "";
  let active: "what" | "how" | null = null;
  let lastSummaryIndex = -1;
  let visualStart: number | null = null;

  for (let index = 0; index < entries.length; index += 1) {
    const entry = defined(entries[index]);

    if (entry.fenced) {
      if (lastSummaryIndex !== -1 && visualStart === null) {
        visualStart = index;
      }

      active = null;
      continue;
    }

    const bullet =
      /^[-*+]\s+\*\*(?<cap1>What|How it works):\*\*\s*(?<cap2>.*)$/iu.exec(
        entry.text
      );

    if (bullet) {
      active = bullet[1]?.toLowerCase() === "what" ? "what" : "how";

      if (active === "what") {
        what = bullet[2]?.trim() ?? "";
      }

      lastSummaryIndex = index;
      continue;
    }

    if (active && /^ {2,}\S/u.test(entry.text)) {
      if (active === "what") {
        what += `${what ? "\n" : ""}${entry.text.trim()}`;
      }

      lastSummaryIndex = index;
      continue;
    }

    if (entry.text.trim()) {
      active = null;

      if (lastSummaryIndex !== -1 && visualStart === null) {
        visualStart = index;
      }
    }
  }

  const visuals =
    visualStart === null
      ? ""
      : entries
          .slice(visualStart)
          .map(({ original }) => original)
          .join("\n")
          .replaceAll(/^(?:\r?\n)+|(?:\r?\n)+$/gu, "");

  return { what, visuals };
};
