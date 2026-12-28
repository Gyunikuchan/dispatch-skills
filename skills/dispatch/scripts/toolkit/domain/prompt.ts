// A template declares its variables as backtick-quoted `<Name>` bullets between the section heading and its first fence. Only declared names are replaced, in one pass, so grammar such as `<file>:L<line>` and the text of a value stay as they are.

import { escapeRegExp } from "../../lib/escape-regexp.ts";
import {
  authoredText,
  closesFence,
  openingFence,
  splitSections,
  structuralLines,
} from "./markdown-structure.ts";

export const delegatePrompt = (question: string) =>
  [
    "# Delegate",
    "",
    "### Objective",
    question.trim() || "(empty question)",
    "",
    "### Evidence",
    "Work read-only: output only your reply; launch no subagents. Cite each claim with `<file>:L<line>` or a command you ran.",
    "",
    "### Stop condition",
    "Stop once the objective is answered or evidence is exhausted; say what remains unknown.",
    "",
    "### Output",
    "Plain text: a short answer first, then the supporting claims, one per line.",
    "",
  ].join("\n");

const DEFAULT_SECTION = "Prompt template";
const SLOT_PATTERN = /<<slot:(?<cap1>[A-Za-z0-9_-]+)>>/gu;
const VARIABLE_BULLET = /^-\s+`<(?<cap1>[^>]+)>`/u;

// SECTION: Extraction

export const extractTemplate = (
  markdown: string,
  section = DEFAULT_SECTION
) => {
  const lines = markdown.replaceAll("\r\n", "\n").split("\n");
  const heading = new RegExp(`^#{1,6}\\s+${escapeRegExp(section)}\\s*$`, "u");
  const headingIndex = lines.findIndex((line) => heading.test(line));

  if (headingIndex === -1) {
    throw new Error(`Section "${section}" not found`);
  }

  const variables: string[] = [];
  let open = -1;
  let fence: ReturnType<typeof openingFence> = null;

  for (let index = headingIndex + 1; index < lines.length; index += 1) {
    const line = lines[index] ?? "";
    fence = openingFence(line);

    if (fence !== null) {
      open = index;
      break;
    }

    const variable = VARIABLE_BULLET.exec(line)?.[1];

    if (variable !== undefined) {
      variables.push(variable);
    }
  }

  if (fence === null) {
    throw new Error(`No fenced block found under section "${section}"`);
  }

  const opener = fence;

  const close = lines.findIndex(
    (line, index) => index > open && closesFence(line, opener)
  );

  if (close === -1) {
    throw new Error(`Unterminated fenced block under section "${section}"`);
  }

  return { variables, template: lines.slice(open + 1, close).join("\n") };
};

// SECTION: Frame assembly

/** The declared variables and the `##` sections of a block file. */
export const parseBlock = (markdown: string) => {
  const blocks = splitSections(structuralLines(markdown), 2);

  const variables = blocks.lead.flatMap(
    ({ text }) => VARIABLE_BULLET.exec(text)?.[1] ?? []
  );

  const sections = new Map<string, string>();

  for (const { title, body } of blocks.sections) {
    if (sections.has(title)) {
      throw new Error(`Block declares section "${title}" twice`);
    }

    sections.set(
      title,
      authoredText(body)
        .replace(/^(?:[ \t]*\n)+/u, "")
        .replace(/\s+$/u, "")
    );
  }

  return { variables, sections };
};

/** `blocks` are template files; `sections` are texts computed for this prompt, by slot name. */
export const assembleTemplate = (
  frameMarkdown: string,
  {
    section = DEFAULT_SECTION,
    blocks = [],
    sections: computed,
  }: {
    section?: string;
    blocks?: readonly string[];
    sections: Readonly<Record<string, string>>;
  }
) => {
  const frame = extractTemplate(frameMarkdown, section);
  const variables = new Set(frame.variables);
  const sections = new Map(Object.entries(computed));

  for (const block of blocks.map(parseBlock)) {
    for (const variable of block.variables) {
      variables.add(variable);
    }

    for (const [name, body] of block.sections) {
      if (sections.has(name)) {
        throw new Error(`Prompt section "${name}" is given twice`);
      }

      sections.set(name, body);
    }
  }

  const slots = new Set(
    [...frame.template.matchAll(SLOT_PATTERN)].map((match) => match[1] ?? "")
  );

  const missing = [...slots].filter((name) => !sections.has(name));

  if (missing.length) {
    throw new Error(`No section for slot(s): ${missing.join(", ")}`);
  }

  const unused = [...sections.keys()].filter((name) => !slots.has(name));

  if (unused.length) {
    throw new Error(`Section(s) with no frame slot: ${unused.join(", ")}`);
  }

  // An empty section removes its whole slot line so assembly adds no phantom blank line.
  const template = frame.template
    .replaceAll(
      /^[ \t]*<<slot:(?<cap1>[A-Za-z0-9_-]+)>>[ \t]*\n/gmu,
      (line, name: string) => {
        const replacement = sections.get(name);

        return replacement !== undefined && replacement !== "" ? line : "";
      }
    )
    .replaceAll(
      SLOT_PATTERN,
      (_match, name: string) => sections.get(name) ?? ""
    );

  return { variables: [...variables], template };
};

// SECTION: Substitution

export const fillTemplate = (
  template: string,
  variables: readonly string[],
  values: Readonly<Record<string, string>>
) => {
  const declared = new Set(variables);
  const missing = variables.filter((name) => !Object.hasOwn(values, name));

  if (missing.length) {
    throw new Error(
      `Missing value(s) for declared variable(s): ${missing.join(", ")}`
    );
  }

  const unknown = Object.keys(values).filter((name) => !declared.has(name));

  if (unknown.length) {
    throw new Error(
      `Unknown variable(s) not declared by this template: ${unknown.join(", ")}`
    );
  }

  if (!variables.length) {
    return template;
  }

  const pattern = new RegExp(
    `<(${variables.map(escapeRegExp).join("|")})>`,
    "gu"
  );

  return template.replaceAll(
    pattern,
    (_match, name: string) => values[name] ?? ""
  );
};
