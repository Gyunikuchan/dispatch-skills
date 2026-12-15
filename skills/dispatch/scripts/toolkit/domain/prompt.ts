// Prompt template extraction, frame assembly, and fill. Pure: callers
// pass Markdown they read. Declared variables are the backtick-quoted `<Name>` bullets between the section
// heading and its first fence; substitution is single-pass over declared names, so undeclared grammar
// placeholders (`<file>:L<line>`, `<tag>`) pass through and a value's own text is never re-scanned.

import { defined } from "./defined.ts";
import { FINDING_ID_SOURCE } from "./ids.ts";

const extractDocumentLayers = (specStageMarkdown: string) => {
  const lines = specStageMarkdown.replaceAll("\r\n", "\n").split("\n");

  const headingIndex = lines.findIndex((line) =>
    /^##\s+Readers and document layers\s*$/u.test(line)
  );

  if (headingIndex === -1) {
    throw new Error('Section "Readers and document layers" not found');
  }

  const paragraph: string[] = [];
  let started = false;

  for (let index = headingIndex + 1; index < lines.length; index += 1) {
    const line = lines[index] ?? "";

    if (/^#{1,6}\s/u.test(line)) {
      break;
    }

    if (!line.trim()) {
      if (started) {
        break;
      }

      continue;
    }

    started = true;
    paragraph.push(line.trim());
  }

  if (!paragraph.length) {
    throw new Error('Section "Readers and document layers" has no paragraph');
  }

  return paragraph.join(" ");
};

export interface Settled {
  id: string;
  locus: string;
  defect: string;
  ruling: string;
  reason: string;
  revision?: string;
  severity?: string;
  /** `<impact>/<trigger> (<severity>)`, set only when a ruling changed the reviewer's rating. */
  rating?: string;
  rejectionConfirmed?: boolean;
}

// A user-resolved escalation: reviewers treat it as closed and it carries no locus or ruling.
export interface UserDecision {
  id: string;
  summary: string;
  quote: string;
}

export type SettledEntry = Settled | UserDecision;

const isDecision = (entry: SettledEntry): entry is UserDecision =>
  "quote" in entry;

const ratingTag = (rating?: string) =>
  rating === undefined ? "" : ` [rating: ${rating}]`;

const clip = (value: string, limit: number) =>
  value.length > limit ? `${value.slice(0, limit - 1)}…` : value;

const head = (value: string) => value.split(/\r\n|\n|\r/u)[0] ?? "";

const DUPLICATE_OF = new RegExp(
  String.raw`duplicate\s+of\s+(?<cap1>${FINDING_ID_SOURCE})`,
  "iu"
);

const CITED_FINDING = new RegExp(String.raw`\b${FINDING_ID_SOURCE}\b`, "gu");

export const settledSection = (
  settled: readonly SettledEntry[],
  revisions = false,
  acceptedNew?: ReadonlySet<string>
) => {
  const visible = settled.filter(
    (entry) =>
      isDecision(entry) ||
      entry.severity !== "MUST" ||
      entry.rejectionConfirmed === true ||
      (entry.rejectionConfirmed === undefined && entry.ruling !== "rejected")
  );

  if (!visible.length) {
    return "";
  }

  // Reviewers must re-read rejected and deferred text in full; accepted rows include the ruling rationale; duplicate rows need only identity.
  const row = (entry: SettledEntry) => {
    if (isDecision(entry)) {
      return `- ${entry.id} — user decision: ${clip(head(entry.summary), 120)} — quote: "${clip(head(entry.quote), 120)}"`;
    }

    const suffix =
      revisions && entry.revision !== undefined && entry.revision !== ""
        ? ` (reviewed revision ${entry.revision})`
        : "";

    const firstLine = entry.defect.split(/\r\n|\n|\r/u)[0] ?? "";
    const reasonLine = entry.reason.split(/\r\n|\n|\r/u)[0] ?? "";

    if (entry.ruling === "accepted") {
      return `- ${entry.id} ${entry.locus}: ${entry.severity === "MUST" ? entry.defect : clip(firstLine, 120)} — accepted${acceptedNew?.has(entry.id) === true ? " (new)" : ""}${reasonLine ? `: ${clip(reasonLine, 120)}` : ""}${suffix}${ratingTag(entry.rating)}`;
    }

    if (entry.ruling === "duplicate") {
      const reason = entry.reason || "no reason recorded";
      const labeled = DUPLICATE_OF.exec(reason)?.[1];

      const cited = [...reason.matchAll(CITED_FINDING)].flatMap(([id]) =>
        id === entry.id ? [] : [id]
      );

      const target =
        labeled !== undefined && labeled !== entry.id ? labeled : cited[0];

      return target !== undefined && target !== ""
        ? `- ${entry.id} ${entry.locus} — duplicate of ${target}${suffix}`
        : `- ${entry.id} ${entry.locus} — duplicate: ${clip(reason, 120)}${suffix}`;
    }

    return `- ${entry.id} ${entry.locus}: ${entry.defect} — ${entry.ruling}: ${entry.reason || "no reason recorded"}${suffix}${ratingTag(entry.rating)}`;
  };

  return `\n\n### Settled in earlier rounds\n${visible.map(row).join("\n")}\n`;
};

export interface InterRound {
  diff: string;
  accepted: readonly { id: string; locus: string }[];
  /** Round-2+ lookup lines from the shared builder; only a full review prompt renders them. */
  packet?: readonly string[];
}

const acceptedLines = (accepted: readonly { id: string; locus: string }[]) =>
  accepted.length > 0
    ? [
        "Check these accepted-finding loci and their interactions first:",
        ...accepted.map((entry) => `- ${entry.id} ${entry.locus}`),
      ]
    : ["No accepted findings since the previous round."];

/** The section's text serves both prompt builders; the compact confirmation prompt has no template to carry it. A full review prompt already lists accepted findings under Settled, so it carries the packet instead. */
export const interRoundSection = (info: InterRound, includeAccepted = true) => {
  const list = includeAccepted
    ? acceptedLines(info.accepted)
    : (info.packet ?? []);

  return [
    "### Since the previous round",
    `Inter-round diff: ${info.diff}`,
    ...list,
  ].join("\n");
};

export const delegatePrompt = (
  question: string,
  context: string,
  native = false
) =>
  [
    "# Delegate",
    "",
    "### Objective",
    question.trim() || "(empty question)",
    "",
    ...(context.trim() ? ["### Context", context.trim(), ""] : []),
    "### Evidence",
    "Read the workspace; edit no files and launch no subagents. Cite each claim with `<file>:L<line>` or a command you ran.",
    "",
    "### Stop condition",
    `Stop once the objective is answered or evidence is exhausted; say what remains unknown.${native ? "" : " Platform delegates receive a `[DEADLINE]` line: return your final answer before it, and if a wrap-up prompt arrives before the run deadline, stop tool calls and answer from work completed so far."}`,
    "",
    "### Output",
    "Plain text: a short answer first, then the supporting claims, one per line.",
    "",
  ].join("\n");

const DEFAULT_SECTION = "Prompt template";
const SLOT_PATTERN = /<<slot:(?<cap1>[A-Za-z0-9_-]+)>>/gu;
const VARIABLE_BULLET = /^-\s+`<(?<cap1>[^>]+)>`/u;

const escapeRegExp = (text: string) =>
  text.replaceAll(/[.*+?^${}()|[\]\\]/gu, String.raw`\$&`);

// SECTION: Extraction

/** Declared variables and fenced body of one `#… <section>` block. */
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
  let marker = "";

  for (let index = headingIndex + 1; index < lines.length; index += 1) {
    const line = lines[index] ?? "";
    const fence = /^(?<cap1>`{3,}|~{3,})/u.exec(line)?.[1];

    if (fence !== undefined) {
      open = index;
      marker = fence;
      break;
    }

    const variable = VARIABLE_BULLET.exec(line)?.[1];

    if (variable !== undefined) {
      variables.push(variable);
    }
  }

  if (open === -1) {
    throw new Error(`No fenced block found under section "${section}"`);
  }

  // The closer must repeat the marker character at least as long, so shorter inner fences survive.
  const closer = new RegExp(
    `^${escapeRegExp(marker[0] ?? "`")}{${marker.length},}\\s*$`,
    "u"
  );

  const close = lines.findIndex(
    (line, index) => index > open && closer.test(line)
  );

  if (close === -1) {
    throw new Error(`Unterminated fenced block under section "${section}"`);
  }

  return { variables, template: lines.slice(open + 1, close).join("\n") };
};

// SECTION: Frame assembly

/** Leading `<Name>` bullets and `## NAME` sections of a kind block; fences never open a section. */
const parseKindBlock = (markdown: string) => {
  const variables: string[] = [];
  const raw = new Map<string, string[]>();
  let current: string[] | null = null;
  let fence: string | null = null;

  for (const line of markdown.replaceAll("\r\n", "\n").split("\n")) {
    const fenceMarker = /^(?<cap1>`{3,}|~{3,})\s*\S*\s*$/u.exec(line)?.[1];

    if (fenceMarker !== undefined) {
      if (fence === null) {
        fence = fenceMarker;
      } else if (
        fenceMarker.startsWith(fence.charAt(0)) &&
        fenceMarker.length >= fence.length &&
        /^(?<cap1>`+|~+)\s*$/u.test(line)
      ) {
        fence = null;
      }
    }

    const heading =
      fence !== null || fenceMarker !== undefined
        ? null
        : /^##\s+(?<cap1>\S.*?)\s*$/u.exec(line)?.[1];

    if (heading !== undefined && heading !== null) {
      if (raw.has(heading)) {
        throw new Error(`Kind block declares section "${heading}" twice`);
      }

      current = [];
      raw.set(heading, current);
      continue;
    }

    if (current === null) {
      const variable = VARIABLE_BULLET.exec(line)?.[1];

      if (variable !== undefined) {
        variables.push(variable);
      }
    } else {
      current.push(line);
    }
  }

  const sections = new Map<string, string>();

  for (const [name, body] of raw) {
    sections.set(
      name,
      body
        .join("\n")
        .replace(/^(?:[ \t]*\n)+/u, "")
        .replace(/\s+$/u, "")
    );
  }

  return { variables, sections };
};

export type QualityConsumer =
  | "code"
  | "plan"
  | "design"
  | "writer"
  | "cleanup"
  | "verifier"
  | "explorer";

export const qualitySections = {
  code: ["shared", "code", "testing"],
  writer: ["shared", "code", "testing"],
  plan: ["shared", "spec", "plan", "testing"],
  design: ["shared", "spec", "design"],
  cleanup: ["shared", "testing"],
  verifier: ["shared", "testing"],
  explorer: ["shared"],
} as const satisfies Record<QualityConsumer, readonly string[]>;

const SHARED_FAMILIES = [
  "intent",
  "maintainability",
  "correctness",
  "reliability",
  "security",
  "performance",
  "compatibility",
  "operability",
  "usability",
] as const;

/** One quality-family bullet, `- **family** —`. */
const FAMILY_LINE = /^- \*\*(?<family>[^*]+)\*\* —/u;

/** The family name of every quality-family bullet in `text`, in order. */
export const familiesIn = (text: string) =>
  text
    .split("\n")
    .flatMap((line) => FAMILY_LINE.exec(line)?.groups?.["family"] ?? []);

/** Bold `**family** —` bullets each consumer's rendered slice holds exactly once; a tag edit that moves one throws. Review tags derive from it. */
export const REQUIRED_RULES_BY_CONSUMER = {
  code: [...SHARED_FAMILIES, "spec", "testing"],
  // NOTE: a writer owns no runtime surface; review slices hold operability.
  writer: [
    ...SHARED_FAMILIES.filter((family) => family !== "operability"),
    "spec",
    "testing",
  ],
  plan: [
    ...SHARED_FAMILIES,
    "spec",
    "architecture",
    "decomposition",
    "testing",
  ],
  design: [
    ...SHARED_FAMILIES,
    "spec",
    "architecture",
    "testing",
    "decomposition",
  ],
  cleanup: ["testing"],
  verifier: ["correctness", "testing"],
  explorer: [],
} as const satisfies Record<QualityConsumer, readonly string[]>;

// NOTE: the audience tag of these sections' bullets is mandatory; other sections default to every reader.
const TAGGED_SECTIONS: ReadonlySet<string> = new Set(["shared", "testing"]);

const FOR_TAG_PATTERN = /^\s*<!--\s*for:\s*(?<cap1>[^>]+?)\s*-->\s*$/u;

const DOCUMENT_LAYERS_LINK =
  "[document layers](../spec-stage.md#readers-and-document-layers); cite upstream IDs, not earlier layers.";

const parseAudienceTag = (line: string) => {
  const match = FOR_TAG_PATTERN.exec(line);

  if (!match) {
    return [];
  }

  return defined(match[1])
    .split(",")
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
};

const audienceAllows = (
  tags: readonly string[] | null,
  consumer: QualityConsumer
) => {
  if (tags === null) {
    return true;
  }

  if (tags.includes("author")) {
    return false;
  }

  if (tags.includes("all") || tags.includes(consumer)) {
    return true;
  }

  return false;
};

const rotate = <T>(items: readonly T[], by: number) => {
  if (!items.length) {
    return [];
  }

  const shift = ((by % items.length) + items.length) % items.length;

  return [...items.slice(shift), ...items.slice(0, shift)];
};

const rotateLines = (
  markdown: string,
  by: number,
  isRotated: (line: string) => boolean
) => {
  const lines = markdown.split("\n");

  const positions = lines.flatMap((line, index) =>
    isRotated(line) ? [index] : []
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

/** Joined bodies of the consumer's selected quality sections; a verifier with `testEdits: false` keeps the shared slice only. */
export const qualityCriteria = (
  markdown: string,
  consumer: QualityConsumer,
  rotation: number,
  specStageMarkdown: string,
  options: { testEdits?: boolean } = {}
) => {
  if (!Object.hasOwn(qualitySections, consumer)) {
    throw new Error(`Unknown quality consumer: ${consumer}`);
  }

  const { sections } = parseKindBlock(markdown);
  const layers = extractDocumentLayers(specStageMarkdown);

  const readOnly = consumer === "verifier" && options.testEdits === false;

  const rendered = (readOnly ? ["shared"] : qualitySections[consumer])
    .map((section) => {
      const raw = sections.get(section);

      if (raw === undefined) {
        throw new Error(`Missing quality section: ${section}`);
      }

      if (!raw.trim()) {
        throw new Error(`Empty quality section: ${section}`);
      }

      let out = filterSection(raw, consumer, section);

      if (!out.trim()) {
        throw new Error(`Empty quality section: ${section}`);
      }

      // NOTE: the cleanup, verifier and explorer slices carry no document layers bullet.
      if (
        section === "shared" &&
        consumer !== "explorer" &&
        consumer !== "verifier" &&
        consumer !== "cleanup"
      ) {
        if (!out.includes(DOCUMENT_LAYERS_LINK)) {
          throw new Error(`Missing document layers link in shared section`);
        }

        out = out.replace(
          DOCUMENT_LAYERS_LINK,
          () => `document layers (${layers})`
        );
      }

      return rotateLines(out.trim(), rotation, (line) =>
        FAMILY_LINE.test(line)
      );
    })
    .join("\n\n");

  const families = familiesIn(rendered);

  const expected: readonly string[] = readOnly
    ? ["correctness"]
    : REQUIRED_RULES_BY_CONSUMER[consumer];

  if (
    [...families].toSorted().join(",") !== [...expected].toSorted().join(",")
  ) {
    throw new Error(
      `Quality families mismatch for consumer "${consumer}": expected ${expected.join(", ")}, got ${families.join(", ")}`
    );
  }

  return rendered;
};

const validateAudienceTags = (line: string) => {
  const tags = parseAudienceTag(line);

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

const filterSection = (
  body: string,
  consumer: QualityConsumer,
  section: string
) => {
  const lines = body.replaceAll("\r\n", "\n").split("\n");
  const out: string[] = [];
  let pending: string[] | null = null;
  let active: string[] | null = null;
  // Audience of the last bullet, so its wrapped continuation lines share its fate.
  let bullet: string[] | null = null;

  for (const line of lines) {
    if (FOR_TAG_PATTERN.test(line)) {
      const tags = validateAudienceTags(line);

      if (pending) {
        throw new Error(`Audience tag without target: ${line.trim()}`);
      }

      while (out.at(-1)?.trim() === "") {
        out.pop();
      }

      pending = tags;
      continue;
    }

    const subheading = /^###\s/u.test(line);

    if (subheading) {
      if (pending) {
        active = pending;
        pending = null;
      } else {
        active = null;
      }

      bullet = null;

      if (!audienceAllows(active, consumer)) {
        continue;
      }

      out.push(line);
      continue;
    }

    if (pending) {
      if (line.trim() === "") {
        continue;
      }

      if (!line.startsWith("- ")) {
        throw new Error(
          `Audience tag must precede a bullet or subsection: ${pending.join(",")}`
        );
      }

      bullet = pending;
      pending = null;

      if (!audienceAllows(bullet, consumer)) {
        continue;
      }

      out.push(line);
      continue;
    }

    if (line.startsWith("- ")) {
      if (TAGGED_SECTIONS.has(section)) {
        throw new Error(
          `Untagged bullet in quality section "${section}": ${line.slice(0, 60)}`
        );
      }

      bullet = active;
    }

    if (!audienceAllows(bullet ?? active, consumer)) {
      continue;
    }

    out.push(line);
  }

  if (pending) {
    throw new Error(`Audience tag without target: ${pending.join(",")}`);
  }

  return out.join("\n");
};

/** Selects the consumer's criteria as the frame's single `quality` slot section. */
export const qualityBar = (
  markdown: string,
  consumer: QualityConsumer,
  rotation: number,
  specStageMarkdown: string
) =>
  `## quality\n\n${qualityCriteria(markdown, consumer, rotation, specStageMarkdown)}`;

/**
 * Fills every `<<slot:NAME>>` of the frame's template with the `## NAME` body of the kind block or a shared
 * kind block; variables are the union of all declarations. A slot without a section, a section without a
 * slot, or a section declared by more than one input throws.
 */
export const assembleTemplate = (
  frameMarkdown: string,
  kindMarkdown: string,
  section = DEFAULT_SECTION,
  shared: readonly string[] = []
) => {
  const frame = extractTemplate(frameMarkdown, section);
  const kind = parseKindBlock(kindMarkdown);

  // Shared blocks parse separately so each file's title line stays out of the previous input's last section.
  for (const block of shared.map(parseKindBlock)) {
    kind.variables.push(...block.variables);

    for (const [name, body] of block.sections) {
      if (kind.sections.has(name)) {
        throw new Error(`Kind block declares section "${name}" twice`);
      }

      kind.sections.set(name, body);
    }
  }

  const slots = new Set(
    [...frame.template.matchAll(SLOT_PATTERN)].map((match) => match[1] ?? "")
  );

  const missing = [...slots].filter((name) => !kind.sections.has(name));

  if (missing.length) {
    throw new Error(
      `Kind block has no section for slot(s): ${missing.join(", ")}`
    );
  }

  const unused = [...kind.sections.keys()].filter((name) => !slots.has(name));

  if (unused.length) {
    throw new Error(
      `Kind block declares section(s) with no frame slot: ${unused.join(", ")}`
    );
  }

  // An empty section removes its whole slot line so assembly adds no phantom blank line.
  const template = frame.template
    .replaceAll(
      /^[ \t]*<<slot:(?<cap1>[A-Za-z0-9_-]+)>>[ \t]*\n/gmu,
      (line, name: string) => {
        const replacement = kind.sections.get(name);

        return replacement !== undefined && replacement !== "" ? line : "";
      }
    )
    .replaceAll(
      SLOT_PATTERN,
      (_match, name: string) => kind.sections.get(name) ?? ""
    );

  return {
    variables: [...new Set([...frame.variables, ...kind.variables])],
    template,
  };
};

// SECTION: Substitution

/** Substitutes declared placeholders; a missing declared value or an undeclared value name throws. */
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
