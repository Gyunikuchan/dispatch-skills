/** The quality-bar families that each reader applies, and the finding tags that they give. */

export type QualityConsumer =
  | "code"
  | "plan"
  | "design"
  | "writer"
  | "verifier"
  | "explorer";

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

/** Bold `**family** —` bullets each consumer's rendered slice holds exactly once; a test, not a render, checks the shipped bar against it. Review tags derive from it. */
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
  verifier: [
    "correctness",
    "reliability",
    "security",
    "compatibility",
    "usability",
  ],
  explorer: [],
} as const satisfies Record<QualityConsumer, readonly string[]>;

/** Finding tags that name no quality family. */
export const TAGS_WITHOUT_FAMILY = ["standards", "adjacent"] as const;

export type ReviewTag =
  | (typeof REQUIRED_RULES_BY_CONSUMER)[QualityConsumer][number]
  | (typeof TAGS_WITHOUT_FAMILY)[number];
