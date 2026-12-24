import path from "node:path";

import { nodeErrorCode } from "../skills/dispatch/scripts/lib/fs-ext.ts";
import {
  headingSlug,
  helpSection,
  sectionOf,
} from "../skills/dispatch/scripts/toolkit/domain/markdown-structure.ts";

/** Reads a file by its path from the root that its documents share; throws when the file is absent. */
export type Read = (file: string) => string;

export const TOOLKIT = "references/toolkit.md";

/** The file part of a `<file>#<anchor>` target. */
export const fileOf = (target: string) => target.split("#")[0] ?? "";

/** The text that a target names, a whole file or one section; null when the file or the heading is absent. */
export const targetText = (read: Read, target: string) => {
  const [file = "", anchor] = target.split("#");
  let text: string;

  try {
    text = read(file);
  } catch (error) {
    if (["ENOENT", "ENOTDIR", "EISDIR"].includes(nodeErrorCode(error) ?? "")) {
      return null;
    }

    throw error;
  }

  return anchor === undefined
    ? text
    : sectionOf(text, decodeURIComponent(anchor));
};

// SECTION: Parsing

const LINK = /\]\(\s*(?<target>[^)\s<]+)/gu;

/** A link of `source` as a target from the root; null for an external link. */
const resolveLink = (source: string, target: string) => {
  if (/^(?:[a-z][a-z0-9+.-]*:|\/\/)/iu.test(target)) {
    return null;
  }

  return target.startsWith("#")
    ? source + target
    : path.posix.join(path.posix.dirname(source), target);
};

/** Every relative link of a text in `source`, resolved to a target from the root; a `<...>` destination is a placeholder. */
export const linkTargets = (source: string, text: string) =>
  [...text.matchAll(LINK)].flatMap(
    ([, target = ""]) => resolveLink(source, target) ?? []
  );

/** The text of `source` as `copy` holds it: each link to another file names the same target from the copy's directory. */
export const rebaseLinks = (text: string, source: string, copy: string) =>
  text.replaceAll(LINK, (link, target: string) => {
    const resolved = target.startsWith("#")
      ? null
      : resolveLink(source, target);

    return resolved === null
      ? link
      : `](${path.posix.relative(path.posix.dirname(copy), resolved)}`;
  });

const helpHeadings = (text: string) =>
  [...text.matchAll(/`help (?<heading>[^`<]+)`/gu)].map(
    ([, heading = ""]) => heading
  );

/** The toolkit section that `help <heading>` prints, or null when it prints none. */
const helpTarget = (read: Read, heading: string) => {
  const found = helpSection(read(TOOLKIT), heading);

  return found === null ? null : `${TOOLKIT}#${headingSlug(found.heading)}`;
};

const stepRows = (text: string) =>
  (text.split(/^## Step reads\s*$/mu)[1]?.split(/^## /mu)[0] ?? "")
    .split(/\r?\n/u)
    .filter((line) => line.startsWith("| "))
    .slice(2)
    .map((line) => {
      const [, step = "", cell = ""] = line.split("|");

      return { step: step.trim(), cell: cell.trim() };
    });

/** The `## Step reads` rows of a guide with the target that each cell loads; null unless the cell holds one link outside `toolkit.md` or one known `help` heading. */
export const stepReads = (source: string, read: Read) =>
  stepRows(read(source)).map(({ step, cell }) => {
    const links = linkTargets(source, cell).map((target) =>
      fileOf(target) === TOOLKIT ? null : target
    );

    const helps = helpHeadings(cell).map((heading) =>
      helpTarget(read, heading)
    );

    const [target = null, ...rest] = [...links, ...helps];

    return { step, cell, target: rest.length === 0 ? target : null };
  });

// SECTION: Required links

const STEP_CONDITION = /\b(?:when|only)\b/iu;
const SENTENCE_CONDITION = /^\W*(?:when|if|for|on)\b/iu;
const CLAUSE_CONDITION = /\bonly (?:on|when|if|for)\b/iu;

/**
 * The links that every normal run of a guide follows. A `## Step reads` row decides for its link; elsewhere a link is
 * conditional when its own sentence or clause says so. `conditions` holds, per link, the phrase of a sentence that
 * states a condition in no form that these patterns read.
 */
export const requiredLinks = (
  source: string,
  text: string,
  conditions: Readonly<Record<string, string>> = {}
) => {
  const rows = stepRows(text).flatMap(({ step, cell }) =>
    linkTargets(source, cell).map((target) => ({
      target,
      conditional: STEP_CONDITION.test(step),
    }))
  );

  const inRows = new Set(rows.map(({ target }) => target));

  const prose = text.split(/\.\s+|\n/u).flatMap((sentence) =>
    sentence.split(";").flatMap((clause) =>
      linkTargets(source, clause)
        .filter((target) => !inRows.has(target))
        .map((target) => {
          const phrase = conditions[target];

          return {
            target,
            conditional:
              SENTENCE_CONDITION.test(sentence) ||
              CLAUSE_CONDITION.test(clause) ||
              (phrase !== undefined && sentence.includes(phrase)),
          };
        })
    )
  );

  return new Set(
    [...rows, ...prose].flatMap(({ target, conditional }) =>
      conditional ? [] : [target]
    )
  );
};

// SECTION: Validation

/** An error per relative link of `source` that leaves the root or names no file or heading. */
export const linkErrors = (source: string, read: Read) =>
  [...new Set(linkTargets(source, read(source)))].flatMap((target) =>
    target.startsWith("../") || targetText(read, target) === null
      ? [`${source}: broken link ${target}`]
      : []
  );

/** An error per link, `help` pointer and `## Step reads` cell of an agent guide that loads nothing. */
export const pointerErrors = (source: string, read: Read) => [
  ...linkErrors(source, read),
  ...helpHeadings(read(source))
    .filter((heading) => helpTarget(read, heading) === null)
    .map((heading) => `${source}: no toolkit.md heading "${heading}"`),
  ...stepReads(source, read)
    .filter(({ target }) => target === null)
    .map(({ cell }) => `${source}: invalid step read ${cell}`),
];
