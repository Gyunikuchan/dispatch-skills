import { DESIGN_SKIPPABLE } from "./design.ts";
import { splitSections, structuralLines } from "./markdown-structure.ts";
import type { StructuralLine } from "./markdown-structure.ts";
import { PLAN_SKIPPABLE } from "./plan-schema.ts";
import type { SkippableText } from "./types.ts";

const SKIPPABLE: Record<"plan" | "design", SkippableText> = {
  plan: PLAN_SKIPPABLE,
  design: DESIGN_SKIPPABLE,
};

const PREAMBLE = "(preamble)";

/** The normalized text of `source` by `##` section in document order, without its skippable text. */
const requiredSections = (kind: "plan" | "design", source: string) => {
  const { sections: dropped, field } = SKIPPABLE[kind];
  const { lead, sections } = splitSections(structuralLines(source), 2);

  const isSkippable = (section: string, { text, original }: StructuralLine) =>
    section === field?.section &&
    text.trim().startsWith(`- ${field.name}:`) &&
    !/<!--|-->/u.test(original);

  const named = [
    { heading: PREAMBLE, lines: lead },
    ...sections.map(({ heading, body }) => ({
      heading: heading.text.trimEnd(),
      lines: [heading, ...body],
    })),
  ];

  return named.flatMap(({ heading, lines }) => {
    if (dropped.includes(heading)) {
      return [];
    }

    // Whitespace outside the allowlist can be plan structure, so lines compare verbatim.
    const required = lines.flatMap((line) =>
      isSkippable(heading, line) ? [] : [line.original.trimEnd()]
    );

    return [{ heading, text: required.join("\n") }];
  });
};

/** The `##` sections that differ, by position, between the reviewed round input and the current governed text once the skippable text is removed; empty means a skip proof. A moved section names both places. */
export const skipBlockers = (
  kind: "plan" | "design",
  input: string,
  current: string
) => {
  const before = requiredSections(kind, input);
  const after = requiredSections(kind, current);
  const names = new Set<string>();
  const length = Math.max(before.length, after.length);

  for (let index = 0; index < length; index += 1) {
    const [old, now] = [before[index], after[index]];

    // The heading line opens each section text, so the text alone decides.
    if (old?.text !== now?.text) {
      for (const section of [old, now]) {
        if (section !== undefined) {
          names.add(section.heading);
        }
      }
    }
  }

  return [...names];
};
