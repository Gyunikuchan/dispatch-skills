import { defined } from "./defined.ts";
import { parseBlock } from "./prompt.ts";
import type { QualityConsumer } from "./quality-families.ts";

/** Below `references/`. */
export const QUALITY_BAR = "templates/quality-bar.md";

// SECTION: Slots

const slotParts = (markdown: string, name: string) => {
  const opened = markdown.split(`<!-- slot:${name} -->`);
  const closed = opened[1]?.split(`<!-- /slot:${name} -->`);

  if (opened.length !== 2 || closed?.length !== 2) {
    throw new Error(`Missing slot anchor: ${name}`);
  }

  return [opened[0], ...closed].map(defined);
};

/** The trimmed text between one `<!-- slot:<name> -->` pair; a missing, unclosed or repeated pair throws, so a markup edit cannot silently change a render. */
export const slotText = (markdown: string, name: string) =>
  defined(slotParts(markdown, name)[1]).trim();

const withSlot = (markdown: string, name: string, text: string) =>
  slotParts(markdown, name).with(1, text).join("");

const SLOT_MARKER = /<!-- \/?slot:[a-z-]+ -->/gu;

// SECTION: Audiences

export const qualitySections = {
  code: ["shared", "code", "testing"],
  writer: ["shared", "code", "testing"],
  plan: ["shared", "spec", "plan"],
  design: ["shared", "spec", "design"],
  verifier: ["shared"],
  explorer: ["shared"],
} as const satisfies Record<QualityConsumer, readonly string[]>;

// NOTE: the audience tag of these sections' bullets is mandatory; other sections default to every reader.
const TAGGED_SECTIONS = new Set(["shared", "spec", "testing"]);

const AUDIENCE_TAG = /^\s*<!--\s*for:\s*(?<audiences>[^>]+?)\s*-->\s*$/u;

const audiencesOf = (line: string) => {
  const listed = AUDIENCE_TAG.exec(line)?.groups?.["audiences"];

  if (listed === undefined) {
    return null;
  }

  const tags = listed
    .split(",")
    .map((part) => part.trim())
    .filter((part) => part.length > 0);

  for (const tag of tags) {
    if (
      !Object.hasOwn(qualitySections, tag) &&
      tag !== "all" &&
      tag !== "author"
    ) {
      throw new Error(`Unknown audience tag: ${tag}`);
    }
  }

  if (!tags.length) {
    throw new Error(`Audience tag names no consumer: ${line.trim()}`);
  }

  return tags;
};

const sectionTitle = (line: string) =>
  /^##\s+(?<title>.*\S)/u.exec(line)?.groups?.["title"];

/** The bar without its tag lines and the bullets whose audiences `keep` refuses. A tag covers the next bullet, or the subsection of the next `###` heading; untagged text stays. */
export const filterBullets = (
  markdown: string,
  keep: (audiences: readonly string[]) => boolean
) => {
  const out: string[] = [];
  let section = "";
  let pending: string[] | null = null;
  let active: string[] | null = null;
  // Audience of the last bullet, so its wrapped continuation lines share its fate.
  let bullet: string[] | null = null;

  for (const line of markdown.split(/\r?\n/u)) {
    const tags = audiencesOf(line);

    if (tags !== null || /^##?\s/u.test(line)) {
      if (pending) {
        throw new Error(`Audience tag without target: ${pending.join(",")}`);
      }

      pending = tags;
    }

    if (tags !== null || (pending && line.trim() === "")) {
      continue;
    }

    if (/^#{1,3}\s/u.test(line)) {
      section = sectionTitle(line) ?? section;
      active = pending;
      bullet = null;
    } else if (line.startsWith("- ")) {
      if (!pending && TAGGED_SECTIONS.has(section)) {
        throw new Error(
          `Untagged bullet in quality section "${section}": ${line.slice(0, 60)}`
        );
      }

      bullet = pending ?? active;
    } else if (pending) {
      throw new Error(
        `Audience tag must precede a bullet or subsection: ${pending.join(",")}`
      );
    }

    pending = null;
    const audiences = bullet ?? active;

    if (audiences === null || keep(audiences)) {
      out.push(line);
    }
  }

  if (pending) {
    throw new Error(`Audience tag without target: ${pending.join(",")}`);
  }

  return out.join("\n");
};

// SECTION: Families

const FAMILY_LINE = /^- \*\*(?<family>[^*]+)\*\* —/u;

export const familiesIn = (text: string) =>
  text
    .split("\n")
    .flatMap((line) => FAMILY_LINE.exec(line)?.groups?.["family"] ?? []);

const rotate = <T>(items: readonly T[], by: number) => {
  if (!items.length) {
    return [];
  }

  const shift = ((by % items.length) + items.length) % items.length;

  return [...items.slice(shift), ...items.slice(0, shift)];
};

const rotateFamilies = (markdown: string, by: number) => {
  const lines = markdown.split("\n");

  const positions = lines.flatMap((line, index) =>
    FAMILY_LINE.test(line) ? [index] : []
  );

  const rotated = rotate(
    positions.map((index) => defined(lines[index])),
    by
  );

  for (const [index, position] of positions.entries()) {
    lines[position] = defined(rotated[index]);
  }

  return lines.join("\n");
};

// SECTION: Criteria

export const qualityCriteria = (
  markdown: string,
  consumer: QualityConsumer,
  rotation: number,
  specStageMarkdown: string
) => {
  if (!Object.hasOwn(qualitySections, consumer)) {
    throw new Error(`Unknown quality consumer: ${consumer}`);
  }

  const { sections } = parseBlock(
    filterBullets(
      withSlot(
        markdown,
        "document-layers",
        `document layers (${slotText(specStageMarkdown, "document-layers")})`
      ),
      (audiences) =>
        !audiences.includes("author") &&
        (audiences.includes("all") || audiences.includes(consumer))
    )
  );

  return qualitySections[consumer]
    .map((section) => {
      const text = sections.get(section);

      if (text === undefined) {
        throw new Error(`Missing quality section: ${section}`);
      }

      if (!text.trim()) {
        throw new Error(`Empty quality section: ${section}`);
      }

      const compact = text
        .replaceAll(/\n(?:[ \t]*\n)+(?=- )/gu, "\n")
        .replaceAll(SLOT_MARKER, "")
        .trim();

      return rotateFamilies(compact, rotation);
    })
    .join("\n\n");
};

/** `read` takes a path below `references/`. */
export const readQualityCriteria = (
  read: (name: string) => string,
  consumer: QualityConsumer,
  rotation = 0
) =>
  qualityCriteria(read(QUALITY_BAR), consumer, rotation, read("spec-stage.md"));
