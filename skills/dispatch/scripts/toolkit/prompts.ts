import fs from "node:fs";
import path from "node:path";

import { requestAliases } from "./confirmations.ts";
import { detailField, parseDesign } from "./domain/design.ts";
import { RESOLUTION_TITLE } from "./domain/document-lint.ts";
import { structuralLines } from "./domain/markdown-structure.ts";
import { parentPin } from "./domain/plan.ts";
import {
  assembleTemplate,
  extractTemplate,
  familiesIn,
  fillTemplate,
  interRoundSection,
  qualityBar,
  settledSection,
} from "./domain/prompt.ts";
import type {
  InterRound,
  SettledEntry,
  UserDecision,
} from "./domain/prompt.ts";
import { REVIEW_TAGS_BY_KIND } from "./domain/report.ts";
import type { ReviewKind } from "./domain/types.ts";
import { present } from "./narrow.ts";
import { clipBytes } from "./output.ts";
import type { RejectionRequest, ReviewTarget } from "./review-state.ts";

const managedSections = new Set([RESOLUTION_TITLE]);

interface PromptValues {
  [placeholder: string]: string;
}

const sections = (source: string, subsections: boolean) => {
  const byHeading = new Map<string, string>();

  let heading = "";
  let body: string[] = [];
  let ignored = false;

  const save = () => {
    if (heading) {
      byHeading.set(heading, body.join("\n").trim());
    }
  };

  for (const line of structuralLines(source)) {
    const match = line.fenced
      ? null
      : /^(?<cap1>#{2,3})\s+(?<cap2>.+?)\s*$/u.exec(line.text);

    if (subsections && match?.[1] === "##") {
      ignored = managedSections.has(present(match[2], "the heading text"));
    }

    if (match && (subsections || match[1] === "##")) {
      save();
      heading = ignored ? "" : present(match[2], "the heading text");
      body = [];
    } else if (!ignored) {
      body.push(line.original);
    }
  }

  save();

  return byHeading;
};

export const artifactSections = (source: string) => sections(source, false);

export const changedHeadings = (before: string, after: string) => {
  const previous = sections(before, true);
  const current = sections(after, true);

  return [...new Set([...current.keys(), ...previous.keys()])].filter(
    (heading) =>
      !managedSections.has(heading) &&
      previous.get(heading) !== current.get(heading)
  );
};

// NOTE: contract fields clip wide because reviewers judge the plan against the design's own contract text.
const DESIGN_CONTEXT_FIELDS = [
  ["Affected contracts", 2400],
  ["Validation", 600],
  ["Rollback boundary", 2400],
] as const;

/** The design increment a plan pins, as a prompt section; empty when the plan pins no increment of a readable design. */
export const designContextSection = (
  planSource: string | null,
  read: (relativePath: string) => string | null,
  boundDesign: unknown
) => {
  const pin = planSource === null ? null : parentPin(planSource);

  if (pin === null || !("increment" in pin)) {
    return "";
  }

  const designPath =
    typeof boundDesign === "string" && boundDesign !== ""
      ? boundDesign
      : pin.path;

  const source = read(designPath);
  const design = source === null ? null : parseDesign(source);

  const parsed = design?.ok === true ? design.design : null;
  const details = parsed?.details[pin.increment];

  if (parsed === null || details === undefined) {
    return "";
  }

  const behaviour = (
    parsed.increments.find((row) => row.id === pin.increment)?.behaviour ?? []
  ).join(" ");

  const rows = [
    ...(behaviour === "" ? [] : [`- Behaviour: ${clipBytes(behaviour, 600)}`]),
    ...DESIGN_CONTEXT_FIELDS.flatMap(([field, limit]) => {
      const value = detailField(details, field).trim();

      return value === "" ? [] : [`- ${field}: ${clipBytes(value, limit)}`];
    }),
  ];

  return rows.length
    ? `\n\n### Approved technical-design context\nIncrement ${pin.increment} of \`${designPath}\`; its behaviour and acceptance bind this review like the spec.\n${rows.join("\n")}\n`
    : "";
};

// SECTION: MUST rejection confirmation, shared by the full and compact prompts
const CONFIRMATION_HEADING = "### Pending MUST rejection confirmation";

const confirmationFields = (requestIdNote: string) =>
  `Review each original claim and the host evidence. Add \`confirmations\` to the JSON report with exactly \`requestId\`${requestIdNote}, \`decision\` (\`agree|disagree\`), and a nonblank evidence-backed \`rationale\``;

const CONFIRMATION_ROW =
  '{"requestId":"<assigned ID>","decision":"agree|disagree","rationale":"<nonblank evidence-based reason>"}';

const CONFIRMATION_ONCE = "Answer every assigned request exactly once.";

const CONFIRMATION_OPEN =
  "A pending MUST rejection is open until explicit agreement; omission is not confirmation.";

const ratingLines = ({ claim, rating }: RejectionRequest) =>
  rating
    ? [claim, rating].map(
        ({ impact, trigger, severity }, index) =>
          `${index ? "Host" : "Original"} rating: ${impact}/${trigger} (${severity})`
      )
    : [];

const CONTEXT_HEADING = "\n### Context";
const DEFECT_ROW = "  - Defect: ";

const readUtf8 = (file: string) => fs.readFileSync(file, "utf-8");

/** Packet items minus the `Defect:` sub-line of a finding that Settled already shows as an accepted MUST row: that row carries the full defect. */
const withoutShownDefects = (
  settled: readonly SettledEntry[],
  packet: readonly string[]
) => {
  const shown = new Set(
    settled.flatMap((entry) =>
      "defect" in entry &&
      entry.ruling === "accepted" &&
      entry.severity === "MUST" &&
      settledSection([entry]) !== ""
        ? [entry.id]
        : []
    )
  );

  return shown.size === 0
    ? packet
    : packet.map((item) => {
        const [first = "", ...rest] = item.split("\n");
        const id = /^- (?<cap1>\S+)$/u.exec(first)?.[1];

        return id !== undefined && shown.has(id)
          ? [first, ...rest.filter((row) => !row.startsWith(DEFECT_ROW))].join(
              "\n"
            )
          : item;
      });
};

/** The reviewed text sits last: the per-round sections go before the template's closing `### Context` block. An empty `dynamic` leaves the prompt byte-identical. */
const beforeContext = (prompt: string, dynamic: string) => {
  if (dynamic === "") {
    return prompt;
  }

  const contextAt = prompt.lastIndexOf(CONTEXT_HEADING);

  if (contextAt === -1) {
    throw new Error("Review template has no ### Context section");
  }

  return (
    prompt.slice(0, contextAt).trimEnd() + dynamic + prompt.slice(contextAt)
  );
};

const interRoundBlock = (
  info: InterRound | undefined,
  settled: readonly SettledEntry[]
) =>
  info
    ? `\n\n${interRoundSection(
        { ...info, packet: withoutShownDefects(settled, info.packet ?? []) },
        false
      )}\n`
    : "";

const deadlineBody = (frameMarkdown: string, native = false) =>
  native
    ? ""
    : extractTemplate(frameMarkdown, "Platform deadline template").template;

export const reviewPrompt = (
  kind: ReviewKind,
  context: {
    skillRoot: string;
    spec: { path: string; hash: string };
    artifact: string;
    planPath?: string;
    designContext?: string;
    taskSummary?: string;
    scope: string;
    turnTarget: number;
    contextMapPath?: string;
    settled?: readonly SettledEntry[];
    interRound?: InterRound;
    requests?: readonly RejectionRequest[];
    rotation?: number;
    round: number;
    /** A native slot reads no `[DEADLINE]` line, so its prompt drops the platform-delegate deadline sentence. */
    native?: boolean;
    /** Reads one template file by absolute path; a round passes a memoizing reader so its slots share one read. */
    readTemplate?: (file: string) => string;
  }
) => {
  const directory = path.join(context.skillRoot, "references/templates");
  const readFile = context.readTemplate ?? readUtf8;
  const read = (name: string) => readFile(path.join(directory, name));

  const kindBlock = read(`review-prompt-${kind}.md`);
  const frameMarkdown = read("review-prompt.md");

  const specStage = readFile(
    path.join(context.skillRoot, "references/spec-stage.md")
  );

  const settledEntries = context.settled ?? [];

  const settled = settledSection(
    settledEntries,
    false,
    new Set(context.interRound?.accepted.map((entry) => entry.id))
  );

  const isRereview = context.round > 1;

  // NOTE: settled user decisions in round 1 still need the block's rule that closes them; only the pre-registration follows `isRereview`.
  const rereviewBody =
    isRereview || settled.length > 0
      ? extractTemplate(frameMarkdown, "Re-review template").template
      : "";

  const preregisterBody =
    kind !== "code" && !isRereview
      ? extractTemplate(frameMarkdown, "Pre-registration template").template
      : "";

  const template = assembleTemplate(frameMarkdown, kindBlock, undefined, [
    qualityBar(read("quality-bar.md"), kind, context.rotation ?? 0, specStage),
    read("review-severity.md"),
    `## rereview\n\n${rereviewBody}`,
    `## preregister\n\n${preregisterBody}`,
    `## deadline\n\n${deadlineBody(frameMarkdown, context.native)}`,
  ]);

  // The quality bar checks its own slice; this check also catches a family bullet that another review template adds.
  const renderedTags = new Set([
    ...familiesIn(template.template),
    "standards",
    "adjacent",
  ]);

  if (
    renderedTags.size !== REVIEW_TAGS_BY_KIND[kind].size ||
    [...renderedTags].some((tag) => !REVIEW_TAGS_BY_KIND[kind].has(tag))
  ) {
    throw new Error(
      `Review tags for ${kind} differ from rendered families: ${[...renderedTags].join(", ")}`
    );
  }

  // NOTE: the map is a pre-change locator, so code reviews never receive it; a leading newline keeps an absent map from leaving a blank line.
  const contextMap =
    context.contextMapPath !== undefined && context.contextMapPath !== ""
      ? `\n- Context Map: ${context.contextMapPath} — pre-change locator, not a completeness claim: verify claims at source, and run your own consumer and caller search for each contract the artifact changes.`
      : "";

  let kindSection: PromptValues;

  if (kind === "plan") {
    kindSection = { "Plan Path": context.artifact, "Context Map": contextMap };
  } else if (kind === "design") {
    kindSection = {
      "Design Path": context.artifact,
      "Context Map": contextMap,
    };
  } else {
    kindSection = {
      "Plan Path": context.planPath ?? "None",
      "Task Summary": context.taskSummary ?? "Review the selected changes.",
    };
  }

  const values: PromptValues = {
    "Spec Path": context.spec.path,
    "Spec Hash": context.spec.hash,
    "Review Scope": context.scope,
    "User Focus Areas": "General review",
    "Tool Turn Budget": String(context.turnTarget),
    ...kindSection,
  };

  const requests = context.requests ?? [];
  const aliases = requestAliases(requests);

  const confirmation = requests.length
    ? `\n\n${CONFIRMATION_HEADING}\n${confirmationFields("")}: [${CONFIRMATION_ROW}]. ${CONFIRMATION_ONCE} Keep ordinary \`status\` and \`findings\`. ${CONFIRMATION_OPEN}\n${requests
        .map(
          (request, index) =>
            `\nRequest ID: \`${present(aliases[index], "request alias").alias}\`\nOriginal finding: ${request.finding} ${request.claim.locus}: ${request.claim.defect}\nProposed fix: ${request.claim.proposedFix}\n${[...ratingLines(request), `Host rejection: ${request.rationale}`].join("\n")}\n`
        )
        .join("")}`
    : "";

  return beforeContext(
    fillTemplate(template.template, template.variables, values),
    (context.designContext ?? "") +
      settled +
      interRoundBlock(context.interRound, settledEntries) +
      confirmation
  );
};

/** A compact round that asks the assigned source slots to confirm or dispute one rejection each. */
export const confirmationPrompt = (
  kind: ReviewKind,
  context: {
    spec: { path: string; hash: string };
    artifact: string;
    target: ReviewTarget;
    cwd?: string;
    planPath?: string;
    taskSummary?: string;
    scope: string;
    interRound?: InterRound;
    requests: readonly RejectionRequest[];
    settled?: readonly UserDecision[];
  }
) => {
  const revision =
    typeof context.target === "string"
      ? context.target
      : `${context.target.base}..${context.target.head}`;

  let kindContext: string[];

  if (kind === "plan") {
    kindContext = [`- Plan: ${context.artifact}`];
  } else if (kind === "design") {
    kindContext = [`- Design: ${context.artifact}`];
  } else {
    kindContext = [
      `- Plan: ${context.planPath ?? "None"}`,
      `- Task: ${context.taskSummary ?? "Review the selected changes."}`,
    ];
  }

  const aliases = requestAliases(context.requests);

  const requests = context.requests.flatMap((request, index) => [
    `Request ID: \`${present(aliases[index], "request alias").alias}\``,
    `- Finding: ${request.finding}`,
    `- Target: ${request.claim.locus}`,
    `- Spec: ${context.spec.path}`,
    `- Original finding: ${request.claim.defect}`,
    `- Proposed fix: ${request.claim.proposedFix}`,
    ...ratingLines(request).map((line) => `- ${line}`),
    `- Host rejection: ${request.rationale}`,
    "",
  ]);

  return `${[
    "Confirm or dispute the host's evidence-backed rejection of your earlier MUST finding(s) on this unchanged target.",
    "",
    "### Context",
    `- Spec Path: ${context.spec.path}`,
    `- Spec Hash: ${context.spec.hash}`,
    `- Target: ${context.artifact}`,
    `- Target Revision: ${revision}`,
    ...(context.cwd !== undefined && context.cwd !== ""
      ? [`- Checkout Path: ${context.cwd}`]
      : []),
    ...kindContext,
    `- Scope: ${context.scope}`,
    "",
    ...(context.interRound ? [interRoundSection(context.interRound), ""] : []),
    // NOTE: the compact prompt has no template, so it repeats the re-review template's closing sentence.
    ...(context.settled !== undefined && context.settled.length > 0
      ? [
          settledSection(context.settled).trim(),
          "Listed user decisions are closed; re-raise one only with evidence that was not available when the user decided.",
          "",
        ]
      : []),
    "### Inspection",
    "Inspect read-only: read files and run Git inspection commands in the foreground only. Do not edit or create files, write the ledger, launch subagents, or change the target, the session or the repository. Do not raise new findings; answer only the assigned requests below.",
    "",
    CONFIRMATION_HEADING,
    `${confirmationFields(" (the assigned Request ID)")}. ${CONFIRMATION_ONCE} ${CONFIRMATION_OPEN} Reply with one JSON object and no other text:`,
    `{"status":"CLEAN","findings":[],"confirmations":[${CONFIRMATION_ROW}]}`,
    "",
    ...requests,
  ]
    .join("\n")
    .trimEnd()}\n`;
};
