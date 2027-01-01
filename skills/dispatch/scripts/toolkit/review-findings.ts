import fs from "node:fs";
import path from "node:path";

import { errorMessage, toPosixPath } from "../lib/fs-ext.ts";
import { isRecord } from "../lib/json.ts";
import { writeAtomic } from "../lib/node-fs-ext.ts";
import type { Manifest } from "../lib/session.ts";
import { loadRejections } from "./confirmations.ts";
import type { RejectionState } from "./confirmations.ts";
import { RESOLUTION_HEADING } from "./domain/document-lint.ts";
import {
  parseReviewSubject,
  isArtifactReview,
  reviewSubject,
  stepBackSubject,
} from "./domain/ids.ts";
import {
  foldDetails,
  sectionLines,
  sectionsNamed,
  structuralLines,
} from "./domain/markdown-structure.ts";
import { isFindingOrigin } from "./domain/review-reply.ts";
import { cell, line, plural } from "./domain/sanitize.ts";
import {
  currentSeverity,
  findingRulings,
  isRuling,
  isSeverity,
  RANK,
  RULING_STATES,
  SEVERITIES,
} from "./domain/severity.ts";
import type { FindingRuling, Severity } from "./domain/severity.ts";
import type { Finding, FindingOrigin, StepBack } from "./domain/types.ts";
import { foldLedger } from "./ledger.ts";
import type { Fold } from "./records.ts";
import { binding, isAlternativeFix, rowsOf } from "./records.ts";
import { admission, renderBudget } from "./review-admission.ts";
import { boundReviews } from "./review-binding.ts";
import {
  reviewDirectory,
  reviewFindingsFile,
  readReviews,
  reviewRoundDirectory,
  slotRecord,
} from "./review-state.ts";
import type { ReviewRound } from "./review-state.ts";

interface ReviewRow {
  review: string;
  id: string;
  round: number;
  generation: number;
  severity: string;
  /** The reviewer's severity when a ruling correction lowered it. */
  downgradedFrom?: Severity;
  /** `model/effort` of each source slot, or the slot id when the roster lacks it. */
  sources: readonly string[];
  ruling: FindingRuling | null;
  /** Present for the rejection of a `MUST` finding. */
  confirmation?: RejectionState["state"];
  rationale: string;
  summary: string;
  /** The fix that the latest ruling chose, when it accepts the finding. */
  fix?: { proposed: boolean; text: string };
  category?: string;
  locus?: string;
  recurrence?: string;
  unresolved?: string;
  origin?: FindingOrigin;
}

interface RoundLink {
  review: string;
  startSeq?: number;
  round: number;
  findings: number;
  path: string;
}

// Only captured responder metadata identifies the model; roster effort needs a matching CLI slot.
const slotLabel = (round: ReviewRound, id: string) => {
  const { target, responder } = slotRecord(round, id);

  const platform =
    [responder?.platform, target?.platform].find(Boolean) ??
    "platform unavailable";

  const model =
    typeof responder?.model === "string" && responder.model.trim()
      ? responder.model
      : `unknown (${platform}/${responder?.slot ?? id})`;

  const physical =
    responder?.native === false
      ? round.roster.find(
          (slot) =>
            slot.slot === responder.slot &&
            slot.platform === responder.platform &&
            slot.native !== true
        )
      : responder;

  return physical?.effort === undefined ? model : `${model}/${physical.effort}`;
};

const clip = (value: string, limit: number) => {
  const chars: string[] = [];

  for (const character of line(value)) {
    chars.push(character);
  }

  return chars.length > limit
    ? `${chars.slice(0, limit - 1).join("")}…`
    : chars.join("");
};

const chosenFix = (choice: unknown, proposedFix: unknown) => {
  const proposed = choice === "proposed";
  let text: unknown = proposed ? proposedFix : undefined;

  if (isAlternativeFix(choice)) {
    text = choice.slice("alternative:".length);
  }

  return typeof text === "string" && text.trim() !== ""
    ? { proposed, text: text.trim() }
    : undefined;
};

// oxlint-disable-next-line eslint/complexity -- row assembly branches per round selection, findings shape, and raw entry.
export const reviewRows = (
  session: string,
  fold: Fold,
  confirmations: readonly RejectionState[],
  reviews?: readonly string[]
) => {
  const rows: ReviewRow[] = [];
  const selected = reviews ? new Set(reviews) : null;
  const rounds: RoundLink[] = [];
  const rulings = rowsOf(fold, "ruling");

  for (const round of readReviews(session)) {
    if (selected && !selected.has(round.review)) {
      continue;
    }

    const findings = round.findings?.findings;

    if (!findings) {
      continue;
    }

    rounds.push({
      review: round.review,
      ...(round.startSeq !== undefined && { startSeq: round.startSeq }),
      round: round.round,
      findings: findings.length,
      path: reviewFindingsFile(
        reviewRoundDirectory(
          reviewDirectory(session, round.review),
          round.round
        )
      ),
    });

    for (const finding of findings) {
      const history = findingRulings(rulings, round.review, finding.id);
      const ruling = history.at(-1);
      const severity = currentSeverity(finding, history);
      const stored = finding.severity;

      const rulingValue = ruling?.data.ruling;

      const confirmation = confirmations.find(
        (state) =>
          state.request.review === round.review &&
          state.request.finding === finding.id
      );

      const fix =
        rulingValue === "accepted"
          ? chosenFix(
              ruling?.data.fix,
              isRecord(finding) ? finding["proposedFix"] : undefined
            )
          : undefined;

      rows.push({
        review: round.review,
        id: finding.id,
        round: round.round,
        generation: round.generation,
        severity,
        ...(isSeverity(stored) &&
          isSeverity(severity) &&
          RANK[severity] < RANK[stored] && { downgradedFrom: stored }),
        sources: (Array.isArray(finding.sources) ? finding.sources : [])
          .filter((id): id is string => typeof id === "string")
          .map((id) => slotLabel(round, id)),
        ruling: isRuling(rulingValue) ? rulingValue : null,
        rationale: ruling?.data.rationale ?? "",
        ...(confirmation && { confirmation: confirmation.state }),
        summary: finding.defect ?? "",
        ...(fix && { fix }),
        ...(isRecord(finding) && {
          ...(typeof finding["category"] === "string" && {
            category: finding["category"],
          }),
          ...(typeof finding["locus"] === "string" && {
            locus: finding["locus"],
          }),
        }),
        ...(typeof finding.recurrence?.of === "string" && {
          recurrence: finding.recurrence.of,
        }),
        ...(typeof finding.unresolved?.of === "string" && {
          unresolved: finding.unresolved.of,
        }),
        ...(isFindingOrigin(finding.origin) && { origin: finding.origin }),
      });
    }
  }

  return { rows, rounds };
};

const findingRow = (row: ReviewRow) => {
  const markers = [
    row.recurrence !== undefined &&
      row.recurrence !== "" &&
      `(recurs ${line(row.recurrence)})`,
    row.unresolved !== undefined &&
      row.unresolved !== "" &&
      `(unresolved ${line(row.unresolved)})`,
    row.origin !== undefined && `(origin ${row.origin})`,
  ].filter(Boolean);

  const rulingStatus =
    row.ruling === null
      ? "Open"
      : row.ruling.charAt(0).toUpperCase() + row.ruling.slice(1);

  const status = [
    rulingStatus,
    ...(row.downgradedFrom === undefined
      ? []
      : [`(downgraded from ${row.downgradedFrom})`]),
    ...markers,
  ].join(" ");

  const rationale =
    (row.confirmation !== undefined && row.confirmation !== "confirmed"
      ? `[${row.confirmation} reviewer confirmation] `
      : "") + row.rationale;

  return `| ${cell(row.id)} | ${cell(row.severity)} | ${cell(row.sources.join(", ") || "—")} | ${cell(status)} | ${cell(clip(rationale, 80))} |`;
};

const tally = (values: readonly string[], order: readonly string[]) => {
  const counts = new Map<string, number>();

  for (const value of values) {
    counts.set(value, (counts.get(value) ?? 0) + 1);
  }

  return [...counts]
    .toSorted(
      ([a], [b]) =>
        (order.includes(a) ? order.indexOf(a) : order.length) -
        (order.includes(b) ? order.indexOf(b) : order.length)
    )
    .map(([value, count]) => `${count} ${value}`);
};

const roundSummary = (
  round: RoundLink,
  rows: readonly ReviewRow[],
  link: string
) => {
  const breakdown = rows.length
    ? ` (${[
        tally(
          rows.map((row) => row.severity),
          SEVERITIES
        ).join(", "),
        tally(
          rows.map((row) => row.ruling ?? "open"),
          RULING_STATES
        ).join(", "),
      ].join(" · ")})`
    : "";

  return `- **Round ${round.round}**: ${plural(round.findings, "finding")}${breakdown} — [full findings](${link})`;
};

export const renderFindingsSection = (
  rows: readonly ReviewRow[],
  rounds: readonly RoundLink[],
  fromDir: string,
  budget?: string
) => {
  if (!rounds.length) {
    return "*No reviews conducted yet.*";
  }

  const out = [
    `${plural(rows.length, "finding")} across ${plural(rounds.length, "round")} (${rows.filter((row) => row.ruling === null).length} open)${budget !== undefined && budget !== "" ? ` · ${budget}` : ""}`,
    "",
  ];

  for (const round of rounds) {
    const relative =
      toPosixPath(path.relative(fromDir, round.path)) ||
      path.basename(round.path);

    const link = encodeURI(relative)
      .replaceAll("(", "%28")
      .replaceAll(")", "%29");

    const roundRows = rows.filter((row) => row.round === round.round);

    out.push(roundSummary(round, roundRows, link));

    if (roundRows.length) {
      const fold = foldDetails(
        `Round ${round.round} details (${roundRows.length})`,
        [
          "| ID | Severity | Source | Status | Ruling |",
          "| --- | --- | --- | --- | --- |",
          ...roundRows.map(findingRow),
        ],
        roundRows.some((row) => row.ruling === null)
      );

      out.push(...fold.map((item) => (item === "" ? item : `  ${item}`)));
    }
  }

  return out.join("\n");
};

const field = (value: unknown) => line(value) || "—";

const FIX_RULE =
  "Ruling `fix`: an accepted finding takes `proposed` or `alternative: <reason>`; other rulings leave it empty." +
  " You may refute any finding detail: upgrade or downgrade `impact` or `trigger` (likelihood) individually or together, or dispute defect, locus, category, origin, or proposed fix with source evidence in `rationale`." +
  " Start the `rationale` of an accepted, rejected or deferred finding with the harm: what goes wrong, for whom and how often; for a defect that needs no event, what each later reader or change pays. Start that of a duplicate with the original finding id." +
  " A finding that you fix only in part is `accepted`: its `alternative:` reason names what you leave out and why, then what you fix, within 350 bytes, because later reviewers see only its start.";

export const renderFindingsFile = (findings: readonly Finding[]) => {
  if (!findings.length) {
    return "No findings.\n";
  }

  const sorted = [...findings].toSorted(
    (a, b) => RANK[b.severity] - RANK[a.severity]
  );

  const body = sorted
    .map((finding) =>
      [
        `### ${line(finding.id)} ${line(finding.severity)}`,
        `- Rating: ${field(finding.impact)}/${field(finding.trigger)}; category ${field(finding.category)}${finding.sourceTag === undefined ? "" : ` (reported: ${field(finding.sourceTag)})`}${(finding.alternateTags ?? []).length > 0 ? ` (alternate tags: ${field(finding.alternateTags?.join(", "))})` : ""}; scope ${field(finding.scope)}; origin ${field(finding.origin)}`,
        `- Locus: ${field(finding.locus)}`,
        `- Defect: ${field(finding.defect)}`,
        `- Proposed fix: ${field(finding.proposedFix)}`,
        ...((finding.alternateFixes ?? []).length > 0
          ? [`- Alternate fixes: ${field(finding.alternateFixes?.join("; "))}`]
          : []),
        `- Sources: ${field(finding.sources?.join(", "))}`,
      ].join("\n")
    )
    .join("\n\n");

  return `${FIX_RULE}\n\n${body}\n`;
};

export const rulingsTemplate = (
  review: string,
  round: number,
  findings: readonly Finding[],
  stepBack?: StepBack
) => [
  ...findings.map(({ id }) => ({
    kind: "ruling",
    by: "orchestrator",
    key: `ruling:${review}:${round}:${id}`,
    data: {
      subject: reviewSubject(review, id),
      ruling: "",
      rationale: "",
      fix: "",
    },
  })),
  ...(stepBack
    ? [
        {
          kind: "ruling",
          by: "orchestrator",
          key: stepBackSubject(review, round),
          data: {
            subject: stepBackSubject(review, round),
            ruling: "",
            rationale: "",
          },
        },
      ]
    : []),
];

const replaceFindingsSection = (source: string, body: string) => {
  const eol = /\r\n|\n/u.exec(source)?.[0] ?? "\n";
  const rendered = body.replaceAll(/\r\n?/gu, "\n").split("\n").join(eol);
  const [section] = sectionsNamed(structuralLines(source), RESOLUTION_HEADING);

  if (!section) {
    let separator = "";

    if (source) {
      separator =
        source.endsWith("\n") || source.endsWith("\r") ? eol : eol + eol;
    }

    return `${source}${separator}${RESOLUTION_HEADING}${eol}${eol}${rendered}${eol}`;
  }

  const { before, text, after } = sectionLines(source, section);
  const gap = (/\r\n|\n/u.exec(text)?.[0] ?? eol).repeat(2);

  return `${before}${section.heading.original}${gap}${rendered}${gap}${after}`;
};

const skippedSection = (reason: string) => ({
  findingsSection: "skipped",
  findingsSectionReason: reason,
});

export const refreshFindingsSection = (
  session: string,
  manifest: Manifest,
  review: string
) => {
  try {
    const fold = foldLedger(session);

    const artifact = boundReviews(binding(fold), manifest.repositoryRoot).find(
      (bound) => bound.review === review
    )?.artifact;

    if (artifact === undefined) {
      return skippedSection(
        `No bound plan or design matches review ${review}.`
      );
    }

    const source = fs.readFileSync(artifact, "utf-8");
    const rejections = loadRejections(session, fold, review);
    const current = reviewRows(session, fold, rejections, [review]);

    const budget = current.rounds.length
      ? `Budget (${line(review)}): ${renderBudget(admission(session, fold, review, { rejections }).budget)}`
      : undefined;

    const body = renderFindingsSection(
      current.rows,
      current.rounds,
      path.dirname(artifact),
      budget
    );

    const updated = replaceFindingsSection(source, body);

    if (updated === source) {
      return { findingsSection: "unchanged" };
    }

    writeAtomic(artifact, updated);

    return { findingsSection: "updated" };
  } catch (error) {
    return skippedSection(errorMessage(error));
  }
};

export const rulingReview = (subject: string) => {
  const review = parseReviewSubject(subject)?.review;

  return review !== undefined && isArtifactReview(review) ? review : null;
};
