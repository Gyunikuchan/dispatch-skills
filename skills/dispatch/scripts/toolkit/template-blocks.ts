import fs from "node:fs";
import path from "node:path";

import { ToolError } from "./output.ts";

/** `{{slot}}` substitution without the assert; an unknown slot name refuses instead of emitting raw braces. Prefer `renderTemplate`. */
export const fillSlots = (
  label: string,
  text: string,
  slots: Record<string, string>
) =>
  text.replaceAll(/\{\{(?<cap1>\w+)\}\}/gu, (_, name: string) => {
    if (!Object.hasOwn(slots, name)) {
      throw new Error(`Unknown ${label} brief slot ${name}`);
    }

    return String(slots[name]);
  });

/** A link target with no URI scheme, anchor or angle-bracket form, which a recipient with no base path cannot follow. */
export const isRelativeLinkTarget = (target: string) =>
  !/^(?:#|<|[a-zA-Z][a-zA-Z0-9+.-]*:)/u.test(target);

/** Refuses a leftover `{{slot}}` in `braceText` or a relative link in `text`; the two differ only by verbatim values. */
const assertFilled = (label: string, text: string, braceText: string) => {
  if (/\{\{\w+\}\}/u.test(braceText)) {
    throw new ToolError(2, "fault", `Unfilled ${label} brief placeholder`);
  }

  if (
    [...text.matchAll(/\[[^\]]+\]\((?<target>[^)]+)\)/gu)].some(
      (link) =>
        link.groups?.["target"] !== undefined &&
        isRelativeLinkTarget(link.groups["target"])
    )
  ) {
    throw new ToolError(
      2,
      "fault",
      `Rendered ${label} brief contains a relative link`
    );
  }
};

/** The first free `<base>-<n>.md` path in `directory`. */
export const nextBriefPath = (directory: string, base: string) => {
  let index = 1;

  while (fs.existsSync(path.join(directory, `${base}-${index}.md`))) {
    index += 1;
  }

  return path.join(directory, `${base}-${index}.md`);
};

/** Keeps a marked block's text and drops its markers, or drops the whole block; markers sit on their own lines. */
const selectBlock = (text: string, marker: string, keep: boolean) =>
  keep
    ? text.replaceAll(
        new RegExp(`<!--\\s*/?${marker}\\s*-->\\r?\\n?`, "gu"),
        ""
      )
    : text.replaceAll(
        new RegExp(
          `<!--\\s*${marker}\\s*-->[\\s\\S]*?<!--\\s*/${marker}\\s*-->\\r?\\n?`,
          "gu"
        ),
        ""
      );

/** One marked block: its marker (a regex fragment) and whether its text stays; blocks apply in list order. */
type Block = readonly [marker: string, keep: boolean];

/** The one template pipeline: select marked blocks, fill `{{slot}}` values, then refuse an unfilled slot or a relative link. Values of `verbatimSlots` carry caller text, so the brace scan skips them. */
export const renderTemplate = (
  label: string,
  text: string,
  {
    blocks = [],
    slots,
    verbatimSlots = [],
  }: {
    blocks?: readonly Block[];
    slots: Record<string, string>;
    verbatimSlots?: readonly string[];
  }
) => {
  let selected = text;

  for (const [marker, keep] of blocks) {
    selected = selectBlock(selected, marker, keep);
  }

  const filled = fillSlots(label, selected, slots);

  const braceText =
    verbatimSlots.length === 0
      ? filled
      : fillSlots(label, selected, {
          ...slots,
          ...Object.fromEntries(verbatimSlots.map((name) => [name, ""])),
        });

  assertFilled(label, filled, braceText);

  return filled;
};
