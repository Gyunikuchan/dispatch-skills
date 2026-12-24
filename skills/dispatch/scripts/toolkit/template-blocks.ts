import { ToolError } from "../lib/tool-error.ts";

/** Skips the relative link check; prefer `renderTemplate`. */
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

/** A recipient with no base path cannot follow such a target. */
export const isRelativeLinkTarget = (target: string) =>
  !/^(?:#|<|[a-zA-Z][a-zA-Z0-9+.-]*:)/u.test(target);

const assertFilled = (label: string, text: string) => {
  if (
    [...text.matchAll(/\[[^\]]+\]\((?<target>[^)]+)\)/gu)].some(
      (link) =>
        link.groups?.["target"] !== undefined &&
        isRelativeLinkTarget(link.groups["target"])
    )
  ) {
    throw new ToolError(
      "fault",
      `Rendered ${label} brief contains a relative link`
    );
  }
};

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

/** `marker` is a regex fragment; blocks apply in list order. */
type Block = readonly [marker: string, keep: boolean];

/** A `{{token}}` inside a value is quoted text and stays. */
export const renderTemplate = (
  label: string,
  text: string,
  {
    blocks = [],
    slots,
  }: { blocks?: readonly Block[]; slots: Record<string, string> }
) => {
  let selected = text;

  for (const [marker, keep] of blocks) {
    selected = selectBlock(selected, marker, keep);
  }

  const filled = fillSlots(label, selected, slots);
  assertFilled(label, filled);

  return filled;
};
