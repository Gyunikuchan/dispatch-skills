import { ToolError } from "../lib/tool-error.ts";

/** A recipient with no base path cannot follow such a target. */
export const isRelativeLinkTarget = (target: string) =>
  !/^(?:#|<|[a-zA-Z][a-zA-Z0-9+.-]*:)/u.test(target);

const assertNoRelativeLink = (label: string, text: string) => {
  if (
    [...text.matchAll(/\[[^\]]+\]\((?<target>[^)]+)\)/gu)].some(
      (link) =>
        link.groups?.["target"] !== undefined &&
        isRelativeLinkTarget(link.groups["target"])
    )
  ) {
    throw new ToolError(
      "fault",
      `The ${label} brief template contains a relative link`
    );
  }
};

const MARKER = String.raw`<!-- (?<name>[\w-]+(?:: \w+)?) -->`;

const BLOCK = new RegExp(
  String.raw`${MARKER}(?:\r?\n)?(?<body>[\s\S]*?)<!-- \/\k<name> -->(?:\r?\n)?`,
  "gu"
);

const SLOT = /\{\{(?<name>\w+)\}\}/gu;

const namesOf = (text: string, form: RegExp) =>
  new Set(
    [...text.matchAll(form)].map((match) => match.groups?.["name"] ?? "")
  );

const keptText = (text: string, keeps: (name: string) => boolean): string =>
  text.replaceAll(BLOCK, (_, name: string, body: string) =>
    keeps(name) ? keptText(body, keeps) : ""
  );

/** A marked block stays when the slot of its name is filled, else when `blocks` says so. A `{{token}}` or a link inside a value is quoted text and stays. */
export const renderTemplate = (
  label: string,
  text: string,
  {
    slots,
    blocks = {},
  }: { slots: Record<string, string>; blocks?: Record<string, boolean> }
) => {
  const slotNames = namesOf(text, SLOT);
  const blockNames = namesOf(text, new RegExp(MARKER, "gu"));

  const faults = [
    ...[...blockNames].flatMap((name) =>
      Object.hasOwn({ ...slots, ...blocks }, name)
        ? []
        : [`the template block ${name} has no condition`]
    ),
    ...Object.keys(blocks)
      .filter((name) => !blockNames.has(name))
      .map((name) => `the template has no block ${name}`),
    ...Object.keys(slots)
      .filter((name) => !slotNames.has(name))
      .map((name) => `the template has no slot ${name}`),
  ];

  if (faults.length > 0) {
    throw new Error(`The ${label} brief: ${faults.join("; ")}`);
  }

  const kept = keptText(text, (name) => blocks[name] ?? slots[name] !== "");

  assertNoRelativeLink(label, kept);

  return kept.replaceAll(SLOT, (_, name: string) => {
    if (!Object.hasOwn(slots, name)) {
      throw new Error(`Unknown ${label} brief slot ${name}`);
    }

    return String(slots[name]);
  });
};
