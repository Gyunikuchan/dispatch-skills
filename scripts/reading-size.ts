import { fileOf, requiredLinks, targetText } from "./doc-links.ts";
import type { Read } from "./doc-links.ts";

// SECTION: Types

export const VERBS = [
  "design",
  "review",
  "verify",
  "plan",
  "implement",
] as const;

type Verb = (typeof VERBS)[number];

interface VerbReads {
  guides: readonly string[];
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
const SPEC_AUTHORING = "references/spec-authoring.md#resolve-and-author";

// NOTE: `SKILL.md` sends a run to the grounding sections only when no covering artifact settles the request, which design and plan never have.
const AUTHORING = [
  "references/grounding.md#launch",
  "references/grounding.md#check-and-recover",
  APPROVAL,
  RUN_LEVEL,
];

export const VERB_READS: Record<Verb, VerbReads> = {
  design: {
    guides: ["references/verbs/design.md"],
    skill: AUTHORING,
    conditions: {
      [SPEC_AUTHORING]: "No current spec",
      "references/verbs/implement.md": "increment",
      [USER_GATE]: "user gate",
    },
  },
  // A normal review has a code target; its guide scopes the other bars by kind.
  review: {
    guides: ["references/verbs/review.md"],
    skill: [RUN_LEVEL],
  },
  verify: {
    guides: ["references/verbs/verify.md"],
    skill: [RUN_LEVEL],
    conditions: {
      [USER_GATE]: "approval quote",
      "references/templates/verifier-brief.md#proof-standards": "approvals",
    },
  },
  plan: {
    guides: ["references/verbs/plan.md"],
    skill: AUTHORING,
    conditions: { [SPEC_AUTHORING]: "No current spec" },
  },
  implement: {
    guides: [
      "references/verbs/implement.md",
      "references/verbs/implement-finish.md",
    ],
    skill: [USER_GATE, APPROVAL, RUN_LEVEL, `${BAR}#shared`],
    conditions: {
      "references/grounding.md#phases": "authors",
      "references/review-coverage.md#failed-slot-coverage": "failed",
      "references/decision-frame.md#review-escalation": "coverage-decision",
      [USER_GATE]: "Discarding work",
    },
  },
};

/** The section whose own links are reads too: a verb that runs the lifecycle takes each step that it links. */
const LIFECYCLE = "references/spec-stage.md#artifact-lifecycle";

/** The byte limit of each verb's reading, at most about 2% above its size when set, so a small fix passes and growth fails. First cut or merge in the text that the change touches; when that is not enough, raise the limit to 1 to 2% above the new size rather than reword a sentence that the change does not touch; after a large cut, lower the limit. */
export const READING_LIMITS: Record<Verb, number> = {
  design: 36_150,
  review: 24_700,
  verify: 13_220,
  plan: 40_100,
  implement: 51_850,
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

export const measure = (
  read: Read,
  verb: Verb,
  { guides, skill, conditions }: VerbReads = VERB_READS[verb]
) => {
  const links = new Set(
    guides.flatMap((guide) => [
      ...requiredLinks(guide, textAt(read, guide), conditions),
    ])
  );

  const followed = links.has(LIFECYCLE)
    ? requiredLinks(fileOf(LIFECYCLE), textAt(read, LIFECYCLE))
    : [];

  const reads = new Set([
    "SKILL.md",
    ...guides,
    ...links,
    ...skill,
    ...followed,
  ]);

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
