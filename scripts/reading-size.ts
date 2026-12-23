import { fileOf, requiredLinks, targetText } from "./doc-links.ts";
import type { Read } from "./doc-links.ts";

// SECTION: Types

/** The verb guides that the measure covers, in report order. */
export const VERBS = [
  "design",
  "review",
  "verify",
  "plan",
  "implement",
] as const;

export type Verb = (typeof VERBS)[number];

/** What the text of `SKILL.md` and a guide does not state about the reads of a normal run. */
interface VerbReads {
  /** `SKILL.md` links that every normal run of the verb follows. */
  skill: readonly string[];
  /** Per conditional guide link, the phrase that states its condition where no pattern of `requiredLinks` reads it. */
  conditions?: Readonly<Record<string, string>>;
}

// SECTION: Reads (fixed normal-path model)

const RUN_LEVEL = "references/spec-stage.md#run-level";
const APPROVAL = "references/spec-stage.md#approval";
const USER_GATE = "references/decision-frame.md#user-gate-boundaries";
const BAR = "references/quality-bar.md";

// NOTE: `SKILL.md` sends a run to the grounding sections only when no covering artifact settles the request, which design and plan never have.
const AUTHORING = [
  "references/grounding.md#launch",
  "references/grounding.md#check-and-recover",
  APPROVAL,
  RUN_LEVEL,
];

export const VERB_READS: Record<Verb, VerbReads> = {
  design: {
    skill: AUTHORING,
    conditions: {
      "references/verbs/implement.md": "increment",
      "references/platforms.md#child-orchestrators": "brief",
      [USER_GATE]: "user gate",
    },
  },
  // A normal review has a code target; its guide scopes the other bars by kind.
  review: {
    skill: [RUN_LEVEL],
    conditions: {
      [`${BAR}#spec`]: "for plan",
      [`${BAR}#plan`]: "for plan",
      [`${BAR}#design`]: "for design",
    },
  },
  verify: {
    skill: [RUN_LEVEL],
    conditions: {
      [USER_GATE]: "approval quote",
      "references/templates/verifier-brief.md#proof-standards": "approvals",
    },
  },
  plan: { skill: AUTHORING },
  implement: {
    skill: [USER_GATE, APPROVAL, RUN_LEVEL, `${BAR}#shared`],
    conditions: {
      "references/grounding.md#phases": "authors",
      "references/templates/test-cleanup-brief.md": "otherwise it renders",
      "references/templates/dispatch-rules.md#two-writers": "relaunch",
      "references/decision-frame.md#review-escalation": "coverage-decision",
      [USER_GATE]: "Discarding work",
    },
  },
};

/** The section whose own links are reads too: a verb that runs the lifecycle takes each step that it links. */
const LIFECYCLE = "references/spec-stage.md#artifact-lifecycle";

/** The byte limit of each verb's reading, about 2% above its size when set, so a small fix passes and growth fails. Cut or merge first; after a large cut, lower the limit. */
export const READING_LIMITS: Record<Verb, number> = {
  design: 55_600,
  review: 33_700,
  verify: 19_600,
  plan: 62_200,
  implement: 64_200,
};

// SECTION: Measure

const textAt = (read: Read, target: string) => {
  const text = targetText(read, target);

  if (text === null) {
    throw new Error(`no file or section ${target}`);
  }

  return text;
};

// NOTE: CRLF is normalized so Windows checkouts and Git blobs give the same figures.
const bytes = (text: string) =>
  Buffer.byteLength(text.replaceAll("\r\n", "\n"), "utf-8");

/** The bytes that a normal run of one verb must read; a section counts once, and never beside its whole file. */
export const measure = (
  read: Read,
  verb: Verb,
  { skill, conditions }: VerbReads = VERB_READS[verb]
) => {
  const guide = `references/verbs/${verb}.md`;
  const links = requiredLinks(guide, textAt(read, guide), conditions);

  const followed = links.has(LIFECYCLE)
    ? requiredLinks(fileOf(LIFECYCLE), textAt(read, LIFECYCLE))
    : [];

  const reads = new Set(["SKILL.md", guide, ...links, ...skill, ...followed]);
  let total = 0;

  for (const target of reads) {
    if (target.includes("#") && reads.has(fileOf(target))) {
      continue;
    }

    total += bytes(textAt(read, target));
  }

  return total;
};

// SECTION: Comparison and report

/** The message of a reading above its limit; none within it. */
export const growthErrors = (
  verb: Verb,
  total: number,
  limit = READING_LIMITS[verb]
) =>
  total > limit
    ? [`${verb} reads ${total} bytes, above its limit ${limit}`]
    : [];

export const readingLine = (
  verb: Verb,
  total: number,
  limit = READING_LIMITS[verb]
) => `${verb}: ${total} bytes (limit ${limit})`;
