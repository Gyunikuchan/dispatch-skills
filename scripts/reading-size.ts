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
export interface VerbReads {
  /** `SKILL.md` links that every normal run of the verb follows. */
  skill: readonly string[];
  /** Per conditional guide link, the phrase that states its condition where no pattern of `requiredLinks` reads it. */
  conditions?: Readonly<Record<string, string>>;
}

/** Bytes that a normal run of a verb must read; `editable` leaves out the frozen documents. */
export interface Figures {
  total: number;
  editable: number;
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

// NOTE: current-head ceilings of the per-verb reading (the `after` model), each equal to its measured figure; git history records each reset, and a change that moves a figure re-measures and resets it in the same commit.
export const BASELINE: Record<Verb, Figures> = {
  // NOTE: `SKILL.md` links only the grounding sections that a launch needs and reads native-slot text only on `native-pending`, and each rule keeps one home, so every verb reads less. The design guide, the spec-stage approval text and the toolkit contract now state each rule once, which cuts 10 to 120 bytes from the design, review, verify and implement readings. The review rules then drop the fix-bar rider and the step-back refusal sentence, which the quality bar and the refusal itself state, and name the skip call of a lite review in their place. The verify guide then grows 190 bytes for the optional `--constraints` text and the narrow re-check rule, which the verify and implement readings both carry; the glossary, toolkit contract and dispatch-rule edits shift the other figures by at most 54 bytes. The per-task `Tier:`, grouped `[MODIFY]` and default check-reuse text then add 79 to 1,308 bytes, most to the plan reading. The merged `SKILL.md` routing table and the fallback moved into `hostRules` then cut 333 bytes from every reading. The bar now reads from its generated copy, which drops the 1,196 B of audience tags and slot anchors and shortens each link to it by ten bytes, so the design, review, plan and implement readings fall by 1,189 to 1,270 bytes and the verify reading by 10. The one fix-coverage rule for every round, the utility worker's `inspect` scenario allowance and the plan template's produced-artifact note then raise the design, review, plan and implement readings; the writer reply rules, the bounded delta read, the utility-worker artifact production and the host commit rules for delivery raise the implement reading further. The named-commit lite rule in the review rules then raises the design, review and plan readings, and the overlapped verification and review order raises the verify and implement readings. The grounding rule that a corrected map keeps the changed path cited beside its consumers then adds 121 bytes to the design and plan readings. The stage-boundary reuse and utility escalation text then raises the design, plan and implement readings. The bind lint, the rule that names each inspected file by its full path, the same-turn worktree creates and the untouched-writer recovery then raise the design, plan and implement readings; the standalone lint orders they replace are removed. The verify skip rule then names host verifications, which raises the verify and implement readings. The routing table's Work cells then state each tier's test before its examples, which adds 84 bytes to every reading, because every verb reads `SKILL.md` whole. The help-rule replacements that name the call table and drop the toolkit link then cut 10 bytes from every reading.
  design: {
    total: 54_503,
    editable: 44_355,
  },
  review: {
    total: 32_989,
    editable: 24_128,
  },
  verify: {
    total: 19_215,
    editable: 17_719,
  },
  // NOTE: the plan template states each rule once and holds no sample diagram, and the plan reads no `testing` slice from the quality bar, because the test-pruning rules apply to code and cleanup only; a criterion is one line and one command list replaces the folded fields, so the template and guide shrink.
  plan: {
    total: 60_933,
    editable: 49_801,
  },
  // NOTE: the implement reading drops with the same gated grounding and native-slot text, and the guide states one verification model; the rendered quality slice sits in the writer pack ceiling, not here. The scratch-folder permission in `writer-brief.md` then adds 45 bytes. The friction slot of both writer reply lists then adds 24 bytes.
  implement: {
    total: 63_055,
    editable: 50_767,
  },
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

const isFrozen = (target: string) =>
  /\/(?:quality-bar|spec-stage)\.md$/u.test(fileOf(target));

/** The mandatory reading of one verb guide; a section counts once, and never beside its whole file. */
export const measure = (
  read: Read,
  verb: Verb,
  { skill, conditions }: VerbReads = VERB_READS[verb]
): Figures => {
  const guide = `references/verbs/${verb}.md`;
  const links = requiredLinks(guide, textAt(read, guide), conditions);

  const followed = links.has(LIFECYCLE)
    ? requiredLinks(fileOf(LIFECYCLE), textAt(read, LIFECYCLE))
    : [];

  const reads = new Set(["SKILL.md", guide, ...links, ...skill, ...followed]);
  const figures = { total: 0, editable: 0 };

  for (const target of reads) {
    if (target.includes("#") && reads.has(fileOf(target))) {
      continue;
    }

    const size = bytes(textAt(read, target));
    figures.total += size;
    figures.editable += isFrozen(target) ? 0 : size;
  }

  return figures;
};

// SECTION: Comparison and report

const KEYS = ["total", "editable"] as const;

/** One message per figure above its baseline. */
export const growthErrors = (
  verb: Verb,
  figures: Figures,
  baseline: Figures = BASELINE[verb]
) =>
  KEYS.flatMap((key) =>
    figures[key] > baseline[key]
      ? [
          `${verb} ${key} grew to ${figures[key]} bytes above baseline ${baseline[key]}`,
        ]
      : []
  );

export const figureLines = (
  verb: Verb,
  figures: Figures,
  baseline: Figures = BASELINE[verb]
) =>
  KEYS.map((key) => {
    const reduction = (1 - figures[key] / baseline[key]) * 100;

    return `${verb} ${key}: ${figures[key]} bytes (baseline ${baseline[key]}, ${reduction.toFixed(1)}%)`;
  });
