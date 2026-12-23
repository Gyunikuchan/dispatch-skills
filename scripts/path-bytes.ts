import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

import {
  headingSlug,
  helpSection,
  sectionOf,
} from "../skills/dispatch/scripts/toolkit/domain/markdown-structure.ts";
import type { GitDeps } from "../skills/dispatch/scripts/toolkit/git.ts";
import {
  briefRenders,
  renderAll,
  toolkitValues,
  withBriefFixture,
} from "./brief-fixture.ts";
import type { BriefFixture, BriefRender } from "./brief-fixture.ts";
import { BRIEF_GOLDEN_INPUTS as FIXTURE } from "./fixtures/brief-golden-inputs.ts";
import {
  REVIEW_PROMPT_INPUTS,
  REVIEW_PROMPT_PACKET,
} from "./fixtures/review-prompt-inputs.ts";

// SECTION: Types

export type LinkClass = "unconditional" | "conditional" | "owner";

/** `when` states the condition of a conditional link; the test requires it near every prose occurrence. */
export interface LinkEntry {
  class: LinkClass;
  when?: string;
}

/** Targets are `references/...` paths relative to skills/dispatch, with an optional `#anchor`. */
export interface PathManifest {
  guide: string;
  links: Record<string, LinkEntry>;
  /** Reads the agent makes one hop behind a declared link: the linking section target, then its links that are reads. */
  oneHop?: Record<string, Record<string, LinkEntry>>;
}

export interface Figures {
  distinct: number;
  workload: number;
  editableDistinct: number;
  editableWorkload: number;
}

export type Read = (rel: string) => string;

/** The verb guides that the manifest models, in report order. */
export const PATH_NAMES = [
  "design",
  "review",
  "verify",
  "plan",
  "implement",
] as const;

export type PathName = (typeof PATH_NAMES)[number];

// SECTION: Manifest (fixed normal-path model)

const unconditional: LinkEntry = { class: "unconditional" };

const conditional = (when: string) =>
  ({
    class: "conditional",
    when,
  }) satisfies LinkEntry;

const TOOLKIT = "references/toolkit.md";
const BAR = "references/quality-bar.md";
const LIFECYCLE = "references/spec-stage.md#artifact-lifecycle";

// NOTE: Design and plan always reach the approval gate, the review and the revision step that the lifecycle section links, so each hop is unconditional.
const LIFECYCLE_HOPS = {
  [LIFECYCLE]: {
    "references/decision-frame.md": unconditional,
    "references/verbs/review.md": unconditional,
    "references/spec-stage.md#revision-protocol": unconditional,
  },
} satisfies PathManifest["oneHop"];

export const MANIFEST: Record<PathName, PathManifest> = {
  design: {
    guide: "references/verbs/design.md",
    links: {
      "references/spec-authoring.md#resolve-and-author":
        conditional("No current spec"),
      "references/grounding.md#phases": unconditional,
      [`${BAR}#shared`]: unconditional,
      [`${BAR}#spec`]: unconditional,
      [`${BAR}#design`]: unconditional,
      "references/spec-stage.md#readers-and-document-layers": unconditional,
      "references/templates/design.md": unconditional,
      "references/grounding.md#check-and-recover": unconditional,
      "references/spec-stage.md#artifact-lifecycle": unconditional,
      "references/review-rules.md": unconditional,
      "references/verbs/implement.md": conditional("increment"),
      "references/platforms.md#child-orchestrators": conditional("brief"),
      "references/decision-frame.md#user-gate-boundaries":
        conditional("user gate"),
      "references/spec-stage.md#approval": conditional("plan approval"),
    },
    oneHop: LIFECYCLE_HOPS,
  },
  // Normal review assumes a code target (`#shared`, `#code`, `#testing` are read); `verbs/review.md` scopes the other bars by kind.
  review: {
    guide: "references/verbs/review.md",
    links: {
      "references/spec-stage.md#readers-and-document-layers": unconditional,
      [`${TOOLKIT}#review-run`]: unconditional,
      [`${BAR}#shared`]: unconditional,
      [`${BAR}#spec`]: conditional("for plan"),
      [`${BAR}#plan`]: conditional("for plan"),
      [`${BAR}#testing`]: unconditional,
      [`${BAR}#design`]: conditional("for design"),
      [`${BAR}#code`]: unconditional,
      "references/review-rules.md": unconditional,
      [`${TOOLKIT}#ruling`]: unconditional,
      "references/review-rules.md#fix": unconditional,
      [`${TOOLKIT}#edit`]: conditional("plan and design fixes"),
      "references/review-coverage.md#failed-slot-coverage": conditional("slot"),
      "references/review-coverage.md#repository-changes-from-native-voices":
        conditional("repository change"),
    },
  },
  // Step reads make the Decision Frame unconditional, including escalation without risky approval.
  verify: {
    guide: "references/verbs/verify.md",
    links: {
      [`${TOOLKIT}#brief-verifier`]: unconditional,
      [`${TOOLKIT}#check-run`]: unconditional,
      "SKILL.md#routing": conditional("On failure"),
      "references/decision-frame.md": unconditional,
      "references/decision-frame.md#user-gate-boundaries":
        conditional("approval quote"),
      "references/spec-stage.md#readers-and-document-layers": unconditional,
      "references/spec-stage.md#scope": unconditional,
      "references/spec-authoring.md#resolve-and-author":
        conditional("If absent"),
      [`${TOOLKIT}#ledger-append`]: unconditional,
      [`${TOOLKIT}#integrate`]: unconditional,
      "references/templates/verifier-brief.md#proof-standards":
        conditional("approval"),
    },
  },
  plan: {
    guide: "references/verbs/plan.md",
    links: {
      "references/spec-authoring.md#resolve-and-author":
        conditional("No current spec"),
      "references/grounding.md#phases": unconditional,
      [`${BAR}#shared`]: unconditional,
      [`${BAR}#spec`]: unconditional,
      [`${BAR}#plan`]: unconditional,
      "references/spec-stage.md#readers-and-document-layers": unconditional,
      "references/templates/plan.md": unconditional,
      "references/grounding.md#check-and-recover": unconditional,
      "references/spec-stage.md#artifact-lifecycle": unconditional,
      "references/review-rules.md": unconditional,
    },
    oneHop: LIFECYCLE_HOPS,
  },
  implement: {
    guide: "references/verbs/implement.md",
    links: {
      "references/spec-authoring.md#resolve-and-author":
        conditional("objective"),
      "references/spec-stage.md#readers-and-document-layers": unconditional,
      "references/verbs/plan.md": conditional("objective"),
      "references/verbs/design.md": conditional("authoring a design"),
      "references/verbs/design.md#implement-an-approved-design":
        conditional("supplied design"),
      "references/grounding.md#phases": conditional("authors"),
      "references/spec-stage.md#run-level": conditional("authors the plan"),
      "references/review-coverage.md#failed-slot-coverage": conditional("slot"),
      "references/review-coverage.md#repository-changes-from-native-voices":
        conditional("repository change"),
      [`${TOOLKIT}#worktree-create`]: unconditional,
      [`${TOOLKIT}#worktree-land`]: unconditional,
      [`${TOOLKIT}#check-run`]: unconditional,
      "references/verbs/verify.md": unconditional,
      [`${BAR}#shared`]: unconditional,
      [`${BAR}#testing`]: unconditional,
      [`${BAR}#code`]: unconditional,
      [`${BAR}#spec`]: unconditional,
      "SKILL.md#routing": unconditional,
      "references/templates/dispatch-rules.md#two-writers":
        conditional("relaunch"),
      "references/templates/test-cleanup-brief.md": conditional(
        "otherwise it renders"
      ),
      [`${TOOLKIT}#brief-test-cleanup`]: unconditional,
      [`${TOOLKIT}#worktree-commit`]: unconditional,
      "references/review-rules.md#rounds-and-convergence": unconditional,
      "references/review-rules.md#adjudicate": unconditional,
      "references/review-rules.md#fix": unconditional,
      "references/decision-frame.md#review-escalation":
        conditional("coverage-decision"),
      [`${TOOLKIT}#manual-complete`]: unconditional,
      "references/worktree-cleanup.md": unconditional,
      [`${TOOLKIT}#worktree-deliver`]: unconditional,
      "references/spec-stage.md#revision-protocol": unconditional,
      "references/decision-frame.md#user-gate-boundaries":
        conditional("Discarding work"),
      "references/templates/writer-brief.md": unconditional,
    },
  },
};

/** Every relative link in SKILL.md; true marks a read that the path makes on every normal run. */
export const SKILL_LINKS = {
  // NOTE: `SKILL.md` sends a run to these two sections only when no covering artifact settles the request, which design and plan never have.
  "references/grounding.md#launch": {
    design: true,
    plan: true,
    implement: false,
    review: false,
    verify: false,
  },
  "references/grounding.md#check-and-recover": {
    design: true,
    plan: true,
    implement: false,
    review: false,
    verify: false,
  },
  "references/decision-frame.md#user-gate-boundaries": {
    design: false,
    plan: false,
    implement: true,
    review: false,
    verify: false,
  },
  "references/templates/dispatch-rules.md#write-boundaries": {
    design: false,
    plan: false,
    implement: false,
    review: false,
    verify: false,
  },
  "references/platforms.md": {
    design: false,
    plan: false,
    implement: false,
    review: false,
    verify: false,
  },
  "references/platforms.md#native-slots": {
    design: false,
    plan: false,
    implement: false,
    review: false,
    verify: false,
  },
  "references/spec-stage.md#approval": {
    design: true,
    plan: true,
    implement: true,
    review: false,
    verify: false,
  },
  "references/spec-stage.md#run-level": {
    design: true,
    plan: true,
    implement: true,
    review: true,
    verify: true,
  },
  "references/quality-bar.md#shared": {
    design: false,
    plan: false,
    implement: true,
    review: false,
    verify: false,
  },
  [`${TOOLKIT}#native-slot-replies`]: {
    design: false,
    plan: false,
    implement: false,
    review: false,
    verify: false,
  },
  [`${TOOLKIT}#session-commands`]: {
    design: false,
    plan: false,
    implement: false,
    review: false,
    verify: false,
  },
  [`${TOOLKIT}#call-table`]: {
    design: false,
    plan: false,
    implement: false,
    review: false,
    verify: false,
  },
  "references/verbs/design.md": {
    design: false,
    plan: false,
    implement: false,
    review: false,
    verify: false,
  },
  "references/verbs/implement.md": {
    design: false,
    plan: false,
    implement: false,
    review: false,
    verify: false,
  },
  "references/verbs/plan.md": {
    design: false,
    plan: false,
    implement: false,
    review: false,
    verify: false,
  },
  "references/verbs/review.md": {
    design: false,
    plan: false,
    implement: false,
    review: false,
    verify: false,
  },
  "references/verbs/verify.md": {
    design: false,
    plan: false,
    implement: false,
    review: false,
    verify: false,
  },
} satisfies Record<string, Record<PathName, boolean>>;

// NOTE: current-head ceilings of the per-verb reading (the `after` model), each equal to its measured figure; git history records each reset, and a change that moves a figure re-measures and resets it in the same commit.
export const BASELINE: Record<PathName, Figures> = {
  // NOTE: `SKILL.md` links only the grounding sections that a launch needs and reads native-slot text only on `native-pending`, and each rule keeps one home, so every verb reads less. The design guide, the spec-stage approval text and the toolkit contract now state each rule once, which cuts 10 to 120 bytes from the design, review, verify and implement readings. The review rules then drop the fix-bar rider and the step-back refusal sentence, which the quality bar and the refusal itself state, and name the skip call of a lite review in their place. The verify guide then grows 190 bytes for the optional `--constraints` text and the narrow re-check rule, which the verify and implement readings both carry; the glossary, toolkit contract and dispatch-rule edits shift the other figures by at most 54 bytes. The per-task `Tier:`, grouped `[MODIFY]` and default check-reuse text then add 79 to 1,308 bytes, most to the plan reading. The merged `SKILL.md` routing table and the fallback moved into `hostRules` then cut 333 bytes from every reading. The bar now reads from its generated copy, which drops the 1,196 B of audience tags and slot anchors and shortens each link to it by ten bytes, so the design, review, plan and implement readings fall by 1,189 to 1,270 bytes and the verify reading by 10. The one fix-coverage rule for every round, the utility worker's `inspect` scenario allowance and the plan template's produced-artifact note then raise the design, review, plan and implement readings; the writer reply rules, the bounded delta read, the utility-worker artifact production and the host commit rules for delivery raise the implement reading further. The named-commit lite rule in the review rules then raises the design, review and plan readings, and the overlapped verification and review order raises the verify and implement readings. The grounding rule that a corrected map keeps the changed path cited beside its consumers then adds 121 bytes to the design and plan readings. The stage-boundary reuse and utility escalation text then raises the design, plan and implement readings. The bind lint, the rule that names each inspected file by its full path, the same-turn worktree creates and the untouched-writer recovery then raise the design, plan and implement readings; the standalone lint orders they replace are removed. The verify skip rule then names host verifications, which raises the verify and implement readings. The routing table's Work cells then state each tier's test before its examples, which adds 84 bytes to every reading, because every verb reads `SKILL.md` whole. The help-rule replacements that name the call table and drop the toolkit link then cut 10 bytes from every reading.
  design: {
    distinct: 54_503,
    workload: 54_503,
    editableDistinct: 44_355,
    editableWorkload: 44_355,
  },
  review: {
    distinct: 32_989,
    workload: 32_989,
    editableDistinct: 24_128,
    editableWorkload: 24_128,
  },
  verify: {
    distinct: 19_215,
    workload: 19_215,
    editableDistinct: 17_719,
    editableWorkload: 17_719,
  },
  // NOTE: the plan template states each rule once and holds no sample diagram, and the plan reads no `testing` slice from the quality bar, because the test-pruning rules apply to code and cleanup only; a criterion is one line and one command list replaces the folded fields, so the template and guide shrink.
  plan: {
    distinct: 60_933,
    workload: 60_933,
    editableDistinct: 49_801,
    editableWorkload: 49_801,
  },
  // NOTE: the implement reading drops with the same gated grounding and native-slot text, and the guide states one verification model; the rendered quality slice sits in the writer pack ceiling, not here. The scratch-folder permission in `writer-brief.md` then adds 45 bytes. The friction slot of both writer reply lists then adds 24 bytes.
  implement: {
    distinct: 63_055,
    workload: 63_055,
    editableDistinct: 50_767,
    editableWorkload: 50_767,
  },
};

// SECTION: Sections and bytes

/** Resolves a Markdown destination in the skill root, retaining its authored fragment. */
export const normalizeSkillLink = (source: string, target: string) => {
  const clean =
    target.startsWith("<") && target.endsWith(">")
      ? target.slice(1, -1)
      : target;

  if (/^(?:[a-z][a-z0-9+.-]*:|\/\/)/iu.test(clean)) {
    return null;
  }

  const fragment = clean.indexOf("#");
  const file = fragment === -1 ? clean : clean.slice(0, fragment);

  const resolved =
    file && !path.posix.isAbsolute(file)
      ? path.posix.join(path.posix.dirname(source), file)
      : file || source;

  return resolved + (fragment === -1 ? "" : clean.slice(fragment));
};

export type StepReadTarget =
  | { kind: "link"; target: string }
  | { kind: "help"; heading: string };

/** Parses one `## Step reads` cell: exactly one relative Markdown link or one backticked `help <heading>` pointer. */
export const stepReadTarget = (cell: string): StepReadTarget => {
  const links = [...cell.matchAll(/\[[^\]]*\]\((?<target>[^)]*)\)/gu)];
  const helps = [...cell.matchAll(/`help (?<heading>[^`]*)`/gu)];

  if (links.length + helps.length !== 1) {
    throw new Error(
      `${links.length} links and ${helps.length} help pointers; expected exactly one of either`
    );
  }

  const target = links[0]?.[1]?.trim();

  if (target !== undefined) {
    if (target === "" || /^(?:[a-z][a-z0-9+.-]*:|\/|<)/iu.test(target)) {
      throw new Error(`link ${target} is not a relative path`);
    }

    return { kind: "link", target };
  }

  return { kind: "help", heading: helps[0]?.[1]?.trim() ?? "" };
};

const stepReadCells = (text: string) =>
  (text.split(/^## Step reads[ \t]*\r?$/mu)[1]?.split(/^## /mu)[0] ?? "")
    .split(/\r?\n/u)
    .filter(
      (line) =>
        line.startsWith("| ") &&
        !line.startsWith("| Step") &&
        !line.startsWith("| ---")
    )
    .map((line) => line.split("|")[2]?.trim() ?? "");

/** The toolkit anchor links that a guide's help pointers stand for, and an error per invalid Step reads cell. */
const stepReadLinks = (
  source: string,
  text: string,
  toolkitText: () => string
) => {
  const links: string[] = [];
  const errors: string[] = [];

  for (const cell of stepReadCells(text)) {
    let step: StepReadTarget;

    try {
      step = stepReadTarget(cell);
    } catch (error) {
      errors.push(
        `${source}: invalid step read ${cell}: ${error instanceof Error ? error.message : String(error)}`
      );
      continue;
    }

    if (step.kind === "help") {
      const heading = helpSection(
        toolkitText().split(/\r?\n/u),
        step.heading
      )?.heading;

      if (heading === undefined) {
        errors.push(
          `${source}: invalid step read ${cell}: no toolkit.md heading "${step.heading}"`
        );
      } else {
        links.push(`${TOOLKIT}#${headingSlug(heading)}`);
      }
    }
  }

  // A prose pointer names the same read as a link; a placeholder such as `help <action>` names none.
  for (const [, name = ""] of text.matchAll(/`help (?<heading>[^`<]+)`/gu)) {
    const heading = helpSection(toolkitText().split(/\r?\n/u), name)?.heading;

    if (heading === undefined) {
      errors.push(`${source}: no toolkit.md heading "${name}"`);
    } else {
      links.push(`${TOOLKIT}#${headingSlug(heading)}`);
    }
  }

  return { links, errors };
};

/** Every relative link destination of a Markdown text, resolved from `source` in the skill root. */
const linkTargets = (source: string, text: string) => {
  const targets = new Set<string>();

  for (const [, target] of text.matchAll(
    /\]\([ \t]*(?<target><[^>\r\n]+>|[^)\s]+)(?:[ \t]+[^)\r\n]*)?\)/gu
  )) {
    const normalized =
      target === undefined ? null : normalizeSkillLink(source, target);

    if (normalized !== null) {
      targets.add(normalized);
    }
  }

  return targets;
};

// NOTE: a hop is checked against the links of its linking section only; other section links are not reads, so they need no declaration.
const oneHopErrors = (
  source: string,
  oneHop: NonNullable<PathManifest["oneHop"]>,
  readOnce: (file: string) => string | null
) => {
  const errors: string[] = [];
  const targets = new Set<string>();

  for (const [linking, hops] of Object.entries(oneHop)) {
    const [linkingFile = "", linkingAnchor = ""] =
      linking.split(/#(?<anchor>.*)/su);

    const linkingText = readOnce(linkingFile);

    const section =
      linkingText === null ? null : sectionOf(linkingText, linkingAnchor);

    if (section === null) {
      errors.push(`${source}: missing one-hop linking section ${linking}`);
      continue;
    }

    const sectionLinks = linkTargets(linkingFile, section);

    for (const target of Object.keys(hops)) {
      targets.add(target);

      if (!sectionLinks.has(target)) {
        errors.push(
          `${source}: stale one-hop declaration ${linking} -> ${target}`
        );
      }
    }
  }

  return { errors, targets };
};

/** Compares authored relative destinations with the editorial declarations and verifies their targets. */
export const validatePathLinks = (read: Read) => {
  const errors: string[] = [];
  const contents = new Map<string, string | null>();

  const readOnce = (file: string) => {
    if (!contents.has(file)) {
      try {
        contents.set(file, read(file));
      } catch (error) {
        const code =
          error !== null &&
          error !== undefined &&
          typeof error === "object" &&
          "code" in error
            ? error.code
            : undefined;

        if (code !== "ENOENT" && code !== "ENOTDIR" && code !== "EISDIR") {
          throw error;
        }

        contents.set(file, null);
      }
    }

    return contents.get(file) ?? null;
  };

  const sources: [string, string[], PathManifest["oneHop"]][] = [
    ...Object.values(MANIFEST).map(
      ({ guide, links, oneHop }) =>
        [guide, Object.keys(links), oneHop] satisfies [
          string,
          string[],
          PathManifest["oneHop"],
        ]
    ),
    ["SKILL.md", Object.keys(SKILL_LINKS), undefined],
  ];

  for (const [source, declarations, oneHopDeclared] of sources) {
    const oneHop = oneHopDeclared ?? {};

    const text = readOnce(source);

    if (text === null) {
      errors.push(`${source}: missing link source`);
      continue;
    }

    const declared = new Set(declarations);
    const steps = stepReadLinks(source, text, () => readOnce(TOOLKIT) ?? "");
    errors.push(...steps.errors);
    const found = new Set([...steps.links, ...linkTargets(source, text)]);

    for (const target of found) {
      if (!declared.has(target)) {
        errors.push(`${source}: undeclared link ${target}`);
      }
    }

    for (const target of declared) {
      if (!found.has(target)) {
        errors.push(`${source}: stale declaration ${target}`);
      }
    }

    const hops = oneHopErrors(source, oneHop, readOnce);
    errors.push(...hops.errors);

    for (const target of new Set([...found, ...declared, ...hops.targets])) {
      const [file = "", anchor] = target.split(/#(?<anchor>.*)/su);

      if (
        file === ".." ||
        file.startsWith("../") ||
        file.includes("\\") ||
        path.posix.isAbsolute(file)
      ) {
        errors.push(`${source}: link outside the skill ${target}`);
        continue;
      }

      const body = readOnce(file);

      if (body === null) {
        errors.push(`${source}: missing link file ${target}`);
      } else if (anchor !== undefined && sectionOf(body, anchor) === null) {
        errors.push(`${source}: invalid link anchor ${target}`);
      }
    }
  }

  return errors;
};

// NOTE: CRLF is normalized so Windows checkouts and Git blobs give the same figures.
const bytes = (text: string) =>
  Buffer.byteLength(text.replaceAll("\r\n", "\n"), "utf-8");

const isFrozen = (file: string) =>
  /(?<root>^|\/)(?<doc>quality-bar|spec-stage)\.md$/u.test(file);

interface ReadItem {
  file: string;
  anchor?: string;
}

const isPathName = (name: string): name is PathName =>
  PATH_NAMES.some((pathName) => pathName === name);

const pathReads = (spec: PathManifest, name: string) => {
  const items: ReadItem[] = [{ file: "SKILL.md" }, { file: spec.guide }];

  for (const [target, entry] of Object.entries(spec.links)) {
    if (entry.class !== "unconditional") {
      continue;
    }

    const [file = "", anchor] = target.split("#");

    // A toolkit anchor reaches the orchestrator through the call sequence, never as a separate read.
    if (file !== TOOLKIT) {
      items.push(anchor === undefined ? { file } : { file, anchor });
    }
  }

  // A section that SKILL.md mandates has no call heading, so it is a direct read even in toolkit.md.
  for (const [target, paths] of Object.entries(SKILL_LINKS)) {
    if (!isPathName(name) || !paths[name]) {
      continue;
    }

    const [file = "", anchor] = target.split("#");
    items.push(anchor === undefined ? { file } : { file, anchor });
  }

  // A hop is a read only behind an unconditional linking section; the linked section is never followed automatically.
  for (const [linking, hops] of Object.entries(spec.oneHop ?? {})) {
    if (spec.links[linking]?.class !== "unconditional") {
      continue;
    }

    for (const [target, entry] of Object.entries(hops)) {
      if (entry.class === "unconditional") {
        const [file = "", anchor] = target.split("#");
        items.push(anchor === undefined ? { file } : { file, anchor });
      }
    }
  }

  const whole = new Set(
    items.flatMap(({ file, anchor }) => (anchor === undefined ? [file] : []))
  );

  const seen = new Set<string>();

  return items.filter((item) => {
    const key = `${item.file}#${item.anchor ?? ""}`;

    if (seen.has(key) || (item.anchor !== undefined && whole.has(item.file))) {
      return false;
    }

    seen.add(key);

    return true;
  });
};

// SECTION: Measure

export function measure(read: Read): Record<PathName, Figures>;
export function measure<K extends string>(
  read: Read,
  manifest: Record<K, PathManifest>
): Record<K, Figures>;
export function measure(
  read: Read,
  manifest: Record<string, PathManifest> = MANIFEST
) {
  const result: Record<string, Figures> = {};

  // NOTE: no toolkit section is a mandatory read: `SKILL.md` carries the action index and `help <heading>` loads a section on demand.
  for (const [name, spec] of Object.entries(manifest)) {
    const figures: Figures = {
      distinct: 0,
      workload: 0,
      editableDistinct: 0,
      editableWorkload: 0,
    };

    for (const item of pathReads(spec, name)) {
      const text = read(item.file);

      const body =
        item.anchor === undefined ? text : sectionOf(text, item.anchor);

      if (body === null) {
        throw new Error(`${item.file} has no section "${item.anchor}"`);
      }

      const size = bytes(body);
      figures.distinct += size;
      figures.workload += size;

      if (!isFrozen(item.file)) {
        figures.editableDistinct += size;
        figures.editableWorkload += size;
      }
    }

    result[name] = figures;
  }

  return result;
}

// SECTION: Comparison and report

const LABELS: [keyof Figures, string][] = [
  ["distinct", "distinct"],
  ["workload", "workload"],
  ["editableDistinct", "editable distinct"],
  ["editableWorkload", "editable workload"],
];

// NOTE: only workload figures gate growth; distinct bytes rise by the call table, which replaces repeated reads, so they are reported only.
const GATED = new Set<keyof Figures>(["workload", "editableWorkload"]);

export const checkGrowth = (
  result: Partial<Record<PathName, Figures>>,
  baseline: Record<PathName, Figures> = BASELINE
) => {
  const errors: string[] = [];

  for (const [name, figures] of Object.entries(result)) {
    if (!isPathName(name)) {
      continue;
    }

    for (const [key, label] of LABELS) {
      if (GATED.has(key) && figures[key] > baseline[name][key]) {
        errors.push(
          `${name} ${label} grew to ${figures[key]} bytes above baseline ${baseline[name][key]}`
        );
      }
    }
  }

  return errors;
};

export const formatReport = (
  result: Partial<Record<PathName, Figures>>,
  baseline: Record<PathName, Figures> = BASELINE
) => {
  const lines: string[] = [];

  for (const [name, figures] of Object.entries(result)) {
    if (!isPathName(name)) {
      continue;
    }

    for (const [key, label] of LABELS) {
      const base = baseline[name][key];
      const reduction = base ? ((base - figures[key]) / base) * 100 : 0;
      lines.push(
        `${name} ${label}: ${figures[key]} bytes (baseline ${base}, ${reduction.toFixed(1)}%)`
      );
    }
  }

  return `${lines.join("\n")}\n`;
};

const SKILL_ROOT = path.join(import.meta.dirname, "../skills/dispatch");

const readSkillFile: Read = (rel) =>
  fs.readFileSync(path.join(SKILL_ROOT, rel), "utf-8");

interface Output {
  stdout: (text: string) => void;
  stderr: (text: string) => void;
}

const PROCESS_OUTPUT: Output = {
  stdout: (text) => {
    process.stdout.write(text);
  },
  stderr: (text) => {
    process.stderr.write(text);
  },
};

export const USAGE = "Usage: path-bytes [--at <commit> | --report]\n";

/** Measures the checkout against the current-head ceilings, or reports a Git revision without gating it. */
export const main = (
  args: string[] = process.argv.slice(2),
  git: (command: string[]) => string = (command) =>
    execFileSync("git", command, {
      encoding: "utf-8",
      stdio: ["ignore", "pipe", "pipe"],
    }),
  baseline: Record<PathName, Figures> = BASELINE,
  output?: Output
) => {
  const io = output ?? PROCESS_OUTPUT;

  if (!isValidMainArgs(args)) {
    io.stderr(USAGE);

    return 2;
  }

  const [, commit] = args;
  let objectId = "";

  if (commit !== undefined) {
    try {
      objectId = git(["rev-parse", "--verify", `${commit}^{commit}`]).trim();
    } catch (error) {
      io.stderr(`${formatGitError(error)}\n`);

      return 2;
    }
  }

  const read: Read =
    commit === undefined
      ? readSkillFile
      : (rel) => git(["show", `${objectId}:skills/dispatch/${rel}`]);

  const result: Partial<Record<PathName, Figures>> = {};
  measureManifest(read, commit, io, result);

  if (commit !== undefined) {
    io.stdout(formatReport(result, baseline));

    return 0;
  }

  const errors = checkGrowth(result, baseline);

  // NOTE: the gate prints the full figures only on growth; a pass prints one line because `npm test` output enters every agent's context.
  io.stdout(
    errors.length
      ? formatReport(result, baseline)
      : `path-bytes: ${Object.keys(result).length} paths within baseline\n`
  );

  for (const error of errors) {
    io.stderr(`${error}\n`);
  }

  return errors.length ? 1 : 0;
};

const isStringValue = (value: unknown): value is string =>
  typeof value === "string";

const formatGitError = (error: unknown) => {
  const raw =
    error !== null &&
    error !== undefined &&
    typeof error === "object" &&
    "stderr" in error
      ? error.stderr
      : undefined;

  const message = error instanceof Error ? error.message : String(error);
  const stderrText = isStringValue(raw) ? raw : undefined;

  return stderrText === undefined || stderrText === "" ? message : stderrText;
};

const isValidMainArgs = (args: string[]) =>
  args.length === 0 ||
  (args.length === 2 && args[0] === "--at" && args[1] !== undefined);

const measureManifest = (
  read: Read,
  commit: string | undefined,
  output: { stdout: (text: string) => void; stderr: (text: string) => void },
  result: Partial<Record<PathName, Figures>>
) => {
  for (const name of PATH_NAMES) {
    try {
      const figures = measure(read, { [name]: MANIFEST[name] })[name];

      if (figures === undefined) {
        throw new Error(`No figures recorded for ${name}`);
      }

      result[name] = figures;
    } catch (error) {
      if (commit === undefined) {
        throw error;
      }

      output.stdout(
        `${name}: missing ${error instanceof Error ? error.message : String(error)}\n`
      );
    }
  }
};

// SECTION: Actor-pack report

export interface PackRow {
  label: string;
  text: string;
  rendered: number;
  portable: number;
}

/** Portable-byte ceiling of one pack row; rendered bytes follow the temp path length, so no ceiling gates them. */
export interface PackCeiling {
  label: string;
  portable: number;
}

/** The only actor-pack byte ceilings: `--report` renders each row for the Claude host on win32 with diagnostics off and fails on growth. */
export const PACK_CEILINGS: readonly PackCeiling[] = [
  // NOTE: the host render holds the cannot-launch fallback that moved here from `SKILL.md`, so every host reads it at start; the verifier lead bullet in the role list stays, and naming both writer tiers adds 11 bytes. The utility worker's allowance to run an `inspect` scenario's toolkit commands on a disposable session copy then raises it. The rule that names the session scratch folder for temporary files then raises it.
  { label: "host brief", portable: 5205 },
  // NOTE: the brief embeds the rendered `writer` quality slice, and the bar states each rule in fewer words; a criterion is one line and the brief runs plan checks, not per-criterion fields, so the pack shrinks while it keeps every hard rule. The rule that a writer ends every process it started before any reply then raises it. The scratch-folder path in the write boundary then raises it.
  { label: "writer brief", portable: 8954 },
  // NOTE: the figure carries the design revision, inherited requirements, design context map lines and the structured `Parallel with` and `Conflicts with` fields; the shared rules text and quality slice are shorter, and the increment instructions state the parent-only record rule once. The utility worker's `inspect` scenario allowance in the embedded write boundaries then raises it. The scratch-folder rule in those write boundaries raises it again.
  { label: "increment orchestrator brief", portable: 6360 },
  // NOTE: each map explorer brief names the reply fields once in a `Reply` section and reads the map hard limit from `MAP_HARD_LIMIT`; the startup-cost nesting rule and principle-based coverage hold no fixed shard floor. The map field note that an entry listing consumers cites the changed path beside them then raises both, because a writer brief quotes only entries that cite a path of its task.
  { label: "explorer brief (pre-spec map)", portable: 8143 },
  { label: "explorer brief (scope map)", portable: 8952 },
  // NOTE: the research explorer brief keeps one `Reply` section with the inline limit, the list of fields and the nesting rule, so no reply rule repeats elsewhere in the brief.
  { label: "explorer brief (research)", portable: 3221 },
  // NOTE: `--solo` drops the nesting rules and the dispatch rules, so the pack stays below the explorer lead research brief.
  { label: "explorer brief (solo research)", portable: 1420 },
  // NOTE: the raise shows the test-name styles that the toolkit accepts for any language, so a worker makes no edit that the commit refuses; the reply is two counts, and the brief holds no criterion mapping. The scratch-folder path for temporary files then raises it.
  { label: "test-cleanup brief", portable: 5367 },
  // NOTE: the figure carries the run level, the proof-gap, concern-bar and parallel-launch rules, and the verifier quality lenses (reliability, security, compatibility, usability, proportionality and the tool-check skip); the template drops the verify types that those lenses now cover. The host verifications rule, which tells the lead to find, run and report them, then raises it.
  { label: "verifier brief", portable: 8901 },
  // NOTE: the lite brief reads the fix-bar, proportionality and evidence bullets by anchor from the shorter quality bar, and the objective and the reading bound state each rule once, with the reply kinds in one list.
  { label: "fix-review-lite brief", portable: 3725 },
  // NOTE: each review prompt carries the fixture's small diff packet and one sentence that says how to read it; a real packet varies with the change and has its own 12,288 B runtime cap.
  // NOTE: the fixture renders no cleanup record, so a real render adds the 133-byte cleanup-commit line with a 12-hex commit and its 2-byte blank-line separator. The sentence that names the `BLOCKED` reply then raises it.
  { label: "review prompt (code)", portable: 13_761 },
  // NOTE: the shared frame states one inspection principle (judge from the spec and code first, then check callers and requirements at source) and one read-only sentence, and no round-1 prompt asks for an expected-change list. The plan slice carries only the test rules that apply to a plan, so it drops the test-pruning rules and a path that a reviewer cannot open. The sentence that names the `BLOCKED` reply then raises it.
  { label: "review prompt (plan)", portable: 13_217 },
  // NOTE: a native slot reads no `[DEADLINE]` line, so its prompt drops the platform-delegate deadline sentence. The sentence that names the `BLOCKED` reply then raises it.
  { label: "review prompt (plan, native slot)", portable: 13_069 },
  // NOTE: the design prompt keeps the limits on `Form` (form only, never over correctness or security), on the live-disable check (risky live changes only) and on portability (supported platforms only), which it has no other cut to offset. The sentence that names the `BLOCKED` reply then raises it.
  { label: "review prompt (design)", portable: 11_588 },
];

export interface ReportOptions {
  stdout?: (text: string) => void;
  stderr?: (text: string) => void;
  /** Directory that holds the throwaway fixture session; defaults to the OS temp directory. */
  fixtureParent?: string;
  /** Git port for the renderers; defaults to the fixture's fixed answers, so rendering spawns nothing. */
  run?: GitDeps["run"];
  /** Skill tree that the fixture mirrors; defaults to this checkout's. Its config files never reach a renderer. */
  skillRoot?: string;
  /** Pack ceilings that `--report` enforces; defaults to PACK_CEILINGS. */
  ceilings?: readonly PackCeiling[];
}

export interface SequenceCall {
  action: string;
  flag?: string;
  kind?: string;
}

export interface CallSequence {
  family: "task path" | "review round";
  path: string;
  calls: SequenceCall[];
  sources: string[];
}

// SECTION: Static call sequences (source: the verb guide or reference section cited per entry)

const step = (action: string, flag?: string): SequenceCall =>
  flag === undefined ? { action } : { action, flag };

const append = (kind: string): SequenceCall => ({
  action: "ledger append",
  kind,
});

const TASK_HEAD = [step("worktree create", "--brief"), step("worktree land")];

export const CALL_SEQUENCES: readonly CallSequence[] = [
  {
    family: "task path",
    path: "normal",
    calls: TASK_HEAD,
    sources: ["skills/dispatch/references/verbs/implement.md#procedure"],
  },
  {
    family: "task path",
    path: "integrate conflict",
    calls: [...TASK_HEAD, step("worktree continue"), step("worktree land")],
    sources: ["skills/dispatch/references/verbs/implement.md#procedure"],
  },
  {
    // The repair itself is writer or orchestrator work, so only the check rerun adds a toolkit call.
    family: "task path",
    path: "check failure",
    calls: [...TASK_HEAD, step("check run")],
    sources: ["skills/dispatch/references/verbs/implement.md#procedure"],
  },
  {
    family: "review round",
    path: "no fixes",
    calls: [step("review run"), append("ruling")],
    sources: [
      "skills/dispatch/references/verbs/review.md",
      "skills/dispatch/references/review-rules.md#adjudicate",
    ],
  },
  {
    family: "review round",
    path: "plan/design fix batch",
    calls: [
      step("review run", "--note"),
      append("ruling"),
      step("lint run", "--edit --fix-review-lite"),
    ],
    sources: ["skills/dispatch/references/review-rules.md#fix"],
  },
  {
    family: "review round",
    path: "code fix batch",
    calls: [
      step("review run"),
      append("ruling"),
      step("worktree commit", "--review-fix"),
      step("check run"),
    ],
    sources: [
      "skills/dispatch/references/review-rules.md#writer-and-utility-fixes",
    ],
  },
];

const callLabel = ({ action, flag, kind }: SequenceCall) => {
  if (kind !== undefined) {
    return `${action} (${kind})`;
  }

  return flag === undefined ? action : `${action} ${flag}`;
};

const sequenceLines = () =>
  CALL_SEQUENCES.map(
    ({ family, path: variant, calls }) =>
      `${family}, ${variant}: ${calls.length} calls — ${calls.map(callLabel).join(", ")}`
  );

// SECTION: Fixture rows

/** Names the fixed inputs of every pack row. */
export const fixtureIdentity = () =>
  `Fixture: host ${FIXTURE.host} · level ${FIXTURE.level} · fixed config · os ${FIXTURE.hostOs} (dispatch-rules render)`;

// Report order and label of each render; the shared renders keep their golden names.
export const PACK_LABELS: ReadonlyMap<string, string> = new Map([
  ["host", "host brief"],
  ["writer", "writer brief"],
  ["child-orchestrator", "increment orchestrator brief"],
  ["explorer-pre-spec", "explorer brief (pre-spec map)"],
  ["explorer-map", "explorer brief (scope map)"],
  ["explorer-research", "explorer brief (research)"],
  ["explorer-research-solo", "explorer brief (solo research)"],
  ["test-cleanup", "test-cleanup brief"],
  ["verifier", "verifier brief"],
  ["fix-review-lite", "fix-review-lite brief"],
  ["review-code", "review prompt (code)"],
  ["review-plan", "review prompt (plan)"],
  ["review-plan-native", "review prompt (plan, native slot)"],
  ["review-design", "review prompt (design)"],
  ["delegate", "delegate prompt"],
]);

/** The shared renders plus the pre-spec explorer map, the solo research explorer and the native plan review. */
const packRenders = (fixture: BriefFixture): BriefRender[] => {
  const { layout, kit, brief } = fixture;
  const { objective, questions, preSpecMapFile } = FIXTURE.explorer;

  return [
    ...briefRenders(fixture),
    {
      name: "explorer-pre-spec",
      worktree: layout.integration,
      render: async () =>
        await brief(
          [
            "brief",
            "explorer",
            ...toolkitValues({
              objective,
              questions,
              outputPath: path.join(layout.repo, preSpecMapFile),
            }),
          ],
          "briefPath"
        ),
    },
    {
      name: "explorer-research-solo",
      worktree: layout.integration,
      render: async () =>
        await brief(
          [
            "brief",
            "explorer",
            ...toolkitValues({ objective, questions }),
            "--solo",
          ],
          "briefPath"
        ),
    },
    {
      name: "review-plan-native",
      worktree: layout.integration,
      render: () =>
        kit.prompts.reviewPrompt("plan", {
          skillRoot: layout.skillRoot,
          spec: {
            path: layout.specPath,
            hash:
              kit.ledger.currentHashes(layout.repo, { spec: FIXTURE.specFile })
                .spec ?? "",
          },
          artifact: layout.planPath,
          scope: REVIEW_PROMPT_INPUTS.plan["Review Scope"] ?? "",
          round: 1,
          native: true,
          diffPacket: REVIEW_PROMPT_PACKET,
        }),
    },
  ].map((render) => ({
    ...render,
    name: PACK_LABELS.get(render.name) ?? render.name,
  }));
};

/** One message per ceiling a row exceeds, and one per ceiling whose row is absent. */
export const checkPackCeilings = (
  rows: readonly PackRow[],
  ceilings: readonly PackCeiling[] = PACK_CEILINGS
) =>
  ceilings.flatMap(({ label, portable }) => {
    const row = rows.find((candidate) => candidate.label === label);

    if (row === undefined) {
      return [`${label}: no such pack row`];
    }

    return row.portable > portable
      ? [
          `${label} grew to ${row.portable} portable bytes above ceiling ${portable}`,
        ]
      : [];
  });

const failureReason = (error: unknown) =>
  error instanceof Error ? error.message : String(error);

/** Renders every actor pack in a throwaway fixture session and removes it, even when a render fails. */
export const renderPackRows = async (
  options: ReportOptions = {}
): Promise<PackRow[]> =>
  await withBriefFixture(
    {
      ...options,
      skillRoot: options.skillRoot ?? SKILL_ROOT,
      diagnostics: false,
    },
    async (fixture) => {
      const order = [...PACK_LABELS.values()];

      const rendered = await renderAll(fixture, packRenders(fixture));

      return rendered
        .map(({ name, text, portable }) => ({
          label: name,
          text,
          rendered: Buffer.byteLength(text),
          portable: Buffer.byteLength(portable),
        }))
        .toSorted((a, b) => order.indexOf(a.label) - order.indexOf(b.label));
    }
  );

const outputOf = ({ stdout, stderr }: ReportOptions): Output => ({
  stdout: stdout ?? PROCESS_OUTPUT.stdout,
  stderr: stderr ?? PROCESS_OUTPUT.stderr,
});

/** Prints the fixture identity, per-verb reading, actor-pack bytes and static call sequences; resolves to the exit code. */
export const report = async (options: ReportOptions = {}) => {
  const io = outputOf(options);
  let rows: PackRow[];

  try {
    rows = await renderPackRows(options);
  } catch (error) {
    io.stderr(`${failureReason(error)}\n`);

    return 1;
  }

  const figures: Partial<Record<PathName, Figures>> = {};
  measureManifest(readSkillFile, undefined, io, figures);

  const misses = checkPackCeilings(rows, options.ceilings);

  io.stdout(
    [
      fixtureIdentity(),
      "",
      "Per-verb mandatory reading (after model, bytes)",
      formatReport(figures),
      "Actor packs (static fixture; rendered = raw UTF-8 bytes the actor receives; portable = paths and line endings normalized)",
      ...rows.map(
        ({ label, rendered, portable }) =>
          `${label}: ${rendered} rendered, ${portable} portable`
      ),
      "",
      "Static toolkit-call sequences (static; observed counts come from diagnostics render)",
      ...sequenceLines(),
      "",
    ].join("\n")
  );

  for (const miss of misses) {
    io.stderr(`${miss}\n`);
  }

  return misses.length ? 1 : 0;
};

/** Runs `--report`, or one of the synchronous forms through `main`. */
export const cli = async (
  args: string[] = process.argv.slice(2),
  options: ReportOptions = {}
) =>
  args.length === 1 && args[0] === "--report"
    ? await report(options)
    : main(args, undefined, undefined, outputOf(options));

if (
  process.argv[1] !== undefined &&
  pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url
) {
  process.exitCode = await cli();
}
