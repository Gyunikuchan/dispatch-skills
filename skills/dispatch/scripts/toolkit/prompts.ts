import fs from "node:fs";
import path from "node:path";

import { fixLines } from "./accepted-fixes.ts";
import { resolveIncrement } from "./domain/design.ts";
import { parentPin, parseHeader } from "./domain/document-lint.ts";
import { structuralLines } from "./domain/markdown-structure.ts";
import {
  assembleTemplate,
  extractTemplate,
  familiesIn,
  fillTemplate,
  qualityBar,
  settledSection,
  showsDefectWhole,
} from "./domain/prompt.ts";
import type {
  InterRound,
  SettledEntry,
  UserDecision,
} from "./domain/prompt.ts";
import { TAGS_WITHOUT_FAMILY } from "./domain/quality-families.ts";
import { requestAliases, REVIEW_TAGS_BY_KIND } from "./domain/review-reply.ts";
import type { ReviewKind } from "./domain/types.ts";
import { present } from "./narrow.ts";
import { clipBytes } from "./output.ts";
import type { RejectionRequest, ReviewTarget } from "./review-state.ts";

interface PromptValues {
  [placeholder: string]: string;
}

// NOTE: contract fields clip wide because reviewers judge the plan against the design's own contract text.
const DESIGN_CONTEXT_FIELDS = [
  ["Affected contracts", 2400],
  ["Validation", 600],
  ["Rollback boundary", 2400],
] as const;

interface DesignContext {
  section: string;
  /** Why the reviewers lack the increment that the plan pins. */
  warning?: string;
}

/** The design increment a plan pins, as a prompt section; empty when the plan pins none. */
export const designContextOf = (
  planSource: string | null,
  read: (relativePath: string) => string | null,
  boundDesign: string | undefined
): DesignContext => {
  const pin =
    planSource === null
      ? null
      : parentPin(parseHeader(structuralLines(planSource)));

  if (pin?.kind !== "design") {
    return { section: "" };
  }

  const designPath = boundDesign ?? pin.path;
  const source = read(designPath);

  const resolved =
    source === null
      ? { problem: "cannot be read" }
      : resolveIncrement(source, pin.increment);

  if (!("increment" in resolved)) {
    return {
      section: "",
      warning: `pinned design ${designPath} ${resolved.problem}; the reviewers get no design context for ${pin.increment}`,
    };
  }

  const { increment } = resolved;
  const behaviour = increment.behaviour.join(" ");

  const rows = [
    ...(behaviour === "" ? [] : [`- Behaviour: ${clipBytes(behaviour, 600)}`]),
    ...DESIGN_CONTEXT_FIELDS.flatMap(([field, limit]) => {
      const value = increment.contract[field] ?? "";

      return value === "" ? [] : [`- ${field}: ${clipBytes(value, limit)}`];
    }),
  ];

  return {
    section: rows.length
      ? `\n\n### Approved technical-design context\nIncrement ${pin.increment} of \`${designPath}\`; its behaviour and acceptance bind this review like the spec.\n${rows.join("\n")}\n`
      : "",
  };
};

// SECTION: MUST rejection confirmation, shared by the full and compact prompts
const ratingLines = ({ claim, rating }: RejectionRequest) =>
  rating
    ? [claim, rating].map(
        ({ impact, trigger, severity }, index) =>
          `${index ? "Host" : "Original"} rating: ${impact}/${trigger} (${severity})`
      )
    : [];

const CONTEXT_HEADING = "\n### Context";

const readUtf8 = (file: string) => fs.readFileSync(file, "utf-8");

/** Where a prompt reads its templates: a round passes a memoizing reader so its slots share one read. */
interface TemplateSource {
  skillRoot: string;
  readTemplate?: (file: string) => string;
}

const referenceReader =
  ({ skillRoot, readTemplate = readUtf8 }: TemplateSource) =>
  (name: string) =>
    readTemplate(path.join(skillRoot, "references", name));

const FRAME_FILE = "templates/review-prompt.md";

const frameSection = (frame: string, name: string) =>
  extractTemplate(frame, name).template;

const shownDefects = (settled: readonly SettledEntry[]) =>
  new Set(
    settled.flatMap((entry) =>
      "defect" in entry &&
      entry.ruling === "accepted" &&
      showsDefectWhole(entry) &&
      settledSection([entry]) !== ""
        ? [entry.id]
        : []
    )
  );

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

const interRoundSection = (diff: string, lines: readonly string[]) =>
  ["### Since the previous round", `Inter-round diff: ${diff}`, ...lines].join(
    "\n"
  );

const acceptedLines = (accepted: InterRound["accepted"]) =>
  accepted.length > 0
    ? [
        "Check these accepted-finding loci and their interactions first:",
        ...accepted.map((entry) => `- ${entry.id} ${entry.locus}`),
      ]
    : ["No accepted findings since the previous round."];

/** A full review prompt lists the accepted findings under Settled, so this section carries only what Settled omits. */
const interRoundBlock = (
  info: InterRound | undefined,
  settled: readonly SettledEntry[]
) =>
  info
    ? `\n\n${interRoundSection(info.diff, [
        ...(info.citations ?? []),
        ...fixLines(info.fixes ?? [], shownDefects(settled)),
      ])}\n`
    : "";

const deadlineBody = (frameMarkdown: string, native = false) =>
  native
    ? ""
    : extractTemplate(frameMarkdown, "Platform deadline template").template;

export const reviewPrompt = (
  kind: ReviewKind,
  context: TemplateSource & {
    spec: { path: string; hash: string };
    artifact: string;
    planPath?: string;
    designContext?: string;
    /** Code reviews only. */
    taskSummary?: string;
    scope: string;
    contextMapPath?: string;
    /** The changed files and hunks that close the Context block; empty adds nothing. */
    diffPacket?: string;
    settled?: readonly SettledEntry[];
    interRound?: InterRound;
    requests?: readonly RejectionRequest[];
    rotation?: number;
    round: number;
    /** A native slot reads no `[DEADLINE]` line, so its prompt drops the platform-delegate deadline sentence. */
    native?: boolean;
  }
) => {
  const read = referenceReader(context);
  const kindBlock = read(`templates/review-prompt-${kind}.md`);
  const frameMarkdown = read(FRAME_FILE);
  const specStage = read("spec-stage.md");
  const settledEntries = context.settled ?? [];

  const settled = settledSection(
    settledEntries,
    new Set(context.interRound?.accepted.map((entry) => entry.id))
  );

  // NOTE: settled user decisions in round 1 still need the block's rule that closes them.
  const reReview = extractTemplate(frameMarkdown, "Re-review template");

  const rereviewBody =
    context.round > 1 || settled.length > 0
      ? fillTemplate(reReview.template, reReview.variables, {
          "Closed Decisions": frameSection(
            frameMarkdown,
            "Closed decisions template"
          ),
        })
      : "";

  const template = assembleTemplate(frameMarkdown, kindBlock, undefined, [
    qualityBar(
      read("templates/quality-bar.md"),
      kind,
      context.rotation ?? 0,
      specStage
    ),
    read("templates/review-severity.md"),
    `## readonly\n\n${frameSection(frameMarkdown, "Read-only template")}`,
    `## rereview\n\n${rereviewBody}`,
    `## deadline\n\n${deadlineBody(frameMarkdown, context.native)}`,
  ]);

  // The quality bar checks its own slice; this check also catches a family bullet that another review template adds.
  const renderedTags = new Set([
    ...familiesIn(template.template),
    ...TAGS_WITHOUT_FAMILY,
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
      "Task Summary": present(context.taskSummary, "task summary"),
    };
  }

  const values: PromptValues = {
    "Spec Path": context.spec.path,
    "Spec Hash": context.spec.hash,
    "Review Scope": context.scope,
    "Diff Packet":
      context.diffPacket !== undefined && context.diffPacket !== ""
        ? `\n${context.diffPacket}`
        : "",
    ...kindSection,
  };

  const requests = context.requests ?? [];
  const aliases = requestAliases(requests);

  const confirmation = requests.length
    ? `\n\n${frameSection(frameMarkdown, "Request rules template")}\n${requests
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

export const REPORT_REQUEST =
  'Your previous answer did not include a valid final report. Reply with only the final JSON report in the required format (a JSON object with "status" and "findings", plus "confirmations" with requestId (the assigned Request ID), decision and rationale for every assigned confirmation request), or {"status":"BLOCKED","reason":"<what you could not read, and why>"} if you cannot read the target or the governing spec. Do not repeat the review.';

export const confirmationPrompt = (
  kind: ReviewKind,
  context: TemplateSource & {
    spec: { path: string; hash: string };
    artifact: string;
    target: ReviewTarget;
    cwd?: string;
    planPath?: string;
    /** Code reviews only. */
    taskSummary?: string;
    scope: string;
    interRound?: InterRound;
    requests: readonly RejectionRequest[];
    settled?: readonly UserDecision[];
  }
) => {
  const frameMarkdown = referenceReader(context)(FRAME_FILE);

  const template = assembleTemplate(
    frameMarkdown,
    `## readonly\n\n${frameSection(frameMarkdown, "Read-only template")}`,
    "Confirmation template",
    [
      `## requestrules\n\n${frameSection(frameMarkdown, "Request rules template")}`,
    ]
  );

  let kindContext: string[];

  if (kind === "plan") {
    kindContext = [`- Plan: ${context.artifact}`];
  } else if (kind === "design") {
    kindContext = [`- Design: ${context.artifact}`];
  } else {
    kindContext = [
      `- Plan: ${context.planPath ?? "None"}`,
      `- Task: ${present(context.taskSummary, "task summary")}`,
    ];
  }

  const aliases = requestAliases(context.requests);

  const requests = context.requests.map((request, index) =>
    [
      `Request ID: \`${present(aliases[index], "request alias").alias}\``,
      `- Finding: ${request.finding}`,
      `- Target: ${request.claim.locus}`,
      `- Spec: ${context.spec.path}`,
      `- Original finding: ${request.claim.defect}`,
      `- Proposed fix: ${request.claim.proposedFix}`,
      ...ratingLines(request).map((line) => `- ${line}`),
      `- Host rejection: ${request.rationale}`,
    ].join("\n")
  );

  const decisions =
    context.settled !== undefined && context.settled.length > 0
      ? `${settledSection(context.settled).trimEnd()}\n${frameSection(frameMarkdown, "Closed decisions template")}`
      : "";

  const since = context.interRound
    ? `\n\n${interRoundSection(context.interRound.diff, acceptedLines(context.interRound.accepted))}`
    : "";

  // Reviewer text joins after the fill, so a claim that looks like a template variable stays literal.
  return `${beforeContext(
    fillTemplate(template.template, template.variables, {
      "Spec Path": context.spec.path,
      "Spec Hash": context.spec.hash,
      Target: context.artifact,
      "Target Revision":
        typeof context.target === "string"
          ? context.target
          : `${context.target.base}..${context.target.head}`,
      "Kind Context": [
        ...(context.cwd !== undefined && context.cwd !== ""
          ? [`- Checkout Path: ${context.cwd}`]
          : []),
        ...kindContext,
      ].join("\n"),
      "Review Scope": context.scope,
    }),
    `${since}${decisions}${requests.length > 0 ? `\n\n${requests.join("\n\n")}` : ""}\n`
  )}\n`;
};
