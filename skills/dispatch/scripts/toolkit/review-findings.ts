import fs from "node:fs";
import path from "node:path";

import { errorMessage } from "../lib/fs-ext.ts";
import { writeAtomic } from "../lib/node-fs-ext.ts";
import type { Manifest } from "../lib/session.ts";
import { loadRejections } from "./confirmations.ts";
import type { RejectionState } from "./confirmations.ts";
import { RESOLUTION_HEADING } from "./domain/document-lint.ts";
import {
  parseReviewSubject,
  reviewId,
  isArtifactReview,
  reviewSubject,
  stepBackSubject,
} from "./domain/ids.ts";
import {
  foldDetails,
  sectionRanges,
  structuralLines,
} from "./domain/markdown-structure.ts";
import { toPosixPath } from "./domain/relative-path.ts";
import { isFindingOrigin } from "./domain/report.ts";
import { cell, line, plural } from "./domain/sanitize.ts";
import {
  currentSeverity,
  findingRulings,
  isRuling,
  isSeverity,
  RANK,
  RULINGS,
  SEVERITIES,
} from "./domain/severity.ts";
import type { FindingRuling } from "./domain/severity.ts";
import type { Finding, StepBack } from "./domain/types.ts";
import { admission, renderBudget } from "./findings.ts";
import { foldLedger } from "./ledger.ts";
import { present } from "./narrow.ts";
import type { Fold } from "./records.ts";
import { latest } from "./records.ts";
import {
  reviewDirectory,
  reviewFindingsFile,
  reviewPointer,
  readReviews,
  reviewRoundDirectory,
} from "./review-state.ts";
import type { ReviewRound } from "./review-state.ts";

/** One review finding as the walkthrough and the findings section list it. */
export interface ReviewRow {
  review: string;
  id: string;
  round: number;
  severity: string;
  /** The reviewer's severity when a ruling correction lowered it. */
  downgradedFrom?: string;
  /** `model/effort` of each source slot, or the slot id when the roster lacks it. */
  sources?: readonly string[];
  ruling: FindingRuling | null;
  rationale: string;
  recurrence?: string;
  unresolved?: string;
  origin?: string;
}

export interface RoundLink {
  review: string;
  round: number;
  findings: number;
  path: string;
}

// Only captured responder metadata identifies the model; roster effort needs a matching CLI slot.
// oxlint-disable-next-line eslint/complexity -- label branches per responder nativeness, physical-slot match, and effort presence.
const slotLabel = (round: ReviewRound, id: string) => {
  const sourceSlot = round.roster.find((slot) => slot.slot === id);
  const outcome = round.slots.find((slot) => slot.slot === id);
  const responder = outcome?.state === "done" ? outcome.responder : undefined;

  const physicalSlot =
    responder && round.roster.find((slot) => slot.slot === responder.slot);

  const platform =
    // oxlint-disable-next-line typescript/prefer-nullish-coalescing, typescript/strict-boolean-expressions -- empty platform strings fall through to the next source.
    responder?.platform || sourceSlot?.platform || "platform unavailable";

  const model =
    typeof responder?.model === "string" && responder.model.trim()
      ? responder.model
      : `unknown (${platform}/${responder?.slot ?? id})`;

  let effort: string | undefined;

  if (responder?.native === true) {
    effort =
      typeof responder.effort === "string" ? responder.effort : undefined;
  } else if (
    responder?.native === false &&
    physicalSlot?.platform === responder.platform &&
    // SAFETY: the platform-equality guard above narrows physicalSlot to a defined roster entry; the assertion only reads its optional native flag.
    (physicalSlot as { native?: boolean }).native !== true
  ) {
    // SAFETY: the platform-equality guard above narrows physicalSlot to a defined roster entry; the assertion only reads its optional effort field.
    ({ effort } = physicalSlot as { effort?: string });
  } else {
    effort = undefined;
  }

  return typeof effort === "string" ? `${model}/${effort}` : model;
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

  for (const round of readReviews(session)) {
    if (selected && !selected.has(round.review)) {
      continue;
    }

    const findings = round.findings?.findings;

    if (!Array.isArray(findings)) {
      continue;
    }

    rounds.push({
      review: round.review,
      round: round.round,
      findings: findings.length,
      path: reviewPointer(
        session,
        reviewFindingsFile(
          reviewRoundDirectory(
            reviewDirectory(session, round.review),
            round.round
          )
        )
      ),
    });

    for (const raw of findings) {
      if (
        raw === null ||
        raw === undefined ||
        typeof raw !== "object" ||
        typeof raw.id !== "string"
      ) {
        continue;
      }

      // SAFETY: the object/id guard above narrows raw to a finding-shaped record; the assertion only names its optional finding fields.
      const finding = raw as {
        id: string;
        severity?: unknown;
        sources?: unknown;
        recurrence?: { of?: unknown };
        unresolved?: { of?: unknown };
        origin?: unknown;
        impact?: unknown;
        trigger?: unknown;
      };

      const history = findingRulings(fold.records, round.review, finding.id);
      const ruling = history.at(-1);
      const severity = currentSeverity(finding, history);
      const stored = finding.severity;

      const rulingValue: unknown = ruling?.data["ruling"];

      const confirmation = confirmations.find(
        (state) =>
          state.request.review === round.review &&
          state.request.finding === finding.id
      );

      rows.push({
        review: round.review,
        id: finding.id,
        round: round.round,
        severity,
        ...(isSeverity(stored) &&
          isSeverity(severity) &&
          RANK[severity] < RANK[stored] && { downgradedFrom: stored }),
        sources: (Array.isArray(finding.sources) ? finding.sources : [])
          .filter((id): id is string => typeof id === "string")
          .map((id) => slotLabel(round, id)),
        ruling: isRuling(rulingValue) ? rulingValue : null,
        rationale:
          (confirmation && confirmation.state !== "confirmed"
            ? `[${confirmation.state} reviewer confirmation] `
            : "") +
          (typeof ruling?.data["rationale"] === "string"
            ? ruling.data["rationale"]
            : ""),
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
    row.origin !== undefined &&
      row.origin !== "" &&
      `(origin ${line(row.origin)})`,
  ].filter(Boolean);

  const rulingStatus =
    row.ruling === null
      ? "Open"
      : row.ruling.charAt(0).toUpperCase() + row.ruling.slice(1);

  const status = [
    rulingStatus,
    ...(row.downgradedFrom !== undefined && row.downgradedFrom !== ""
      ? [`(downgraded from ${line(row.downgradedFrom)})`]
      : []),
    ...markers,
  ].join(" ");

  return `| ${cell(row.id)} | ${cell(row.severity)} | ${cell(row.sources !== undefined && row.sources.length > 0 ? row.sources.join(", ") : "—")} | ${cell(status)} | ${cell(clip(row.rationale, 80))} |`;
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
  link: string,
  multiReview: boolean
) => {
  const breakdown = rows.length
    ? ` (${[
        tally(
          rows.map((row) => row.severity),
          SEVERITIES
        ).join(", "),
        tally(
          rows.map((row) => row.ruling ?? "open"),
          [...RULINGS, "open"]
        ).join(", "),
      ].join(" · ")})`
    : "";

  return `- **Round ${round.round}**${multiReview ? ` (\`${line(round.review)}\`)` : ""}: ${plural(round.findings, "finding")}${breakdown} — [full findings](${link})`;
};

/** The per-round findings summary: counts, then one line per round with its findings table folded, open only while a finding awaits a ruling. */
export const renderFindingsSection = (
  rows: readonly ReviewRow[],
  rounds: readonly RoundLink[],
  fromDir: string,
  budget?: string,
  coverage?: readonly string[]
) => {
  if (!rounds.length) {
    return "*No reviews conducted yet.*";
  }

  const multiReview = new Set(rounds.map(({ review }) => review)).size > 1;

  const out = [
    `${plural(rows.length, "finding")} across ${plural(rounds.length, "round")} (${rows.filter((row) => row.ruling === null).length} open)${budget !== undefined && budget !== "" ? ` · ${budget}` : ""}`,
  ];

  if (coverage !== undefined && coverage.length > 0) {
    out.push("", ...coverage);
  }

  out.push("");

  for (const round of rounds) {
    const target = path.isAbsolute(round.path)
      ? round.path
      : path.resolve(fromDir, round.path);

    const relative =
      toPosixPath(path.relative(fromDir, target)) || path.basename(target);

    const link = encodeURI(relative)
      .replaceAll("(", "%28")
      .replaceAll(")", "%29");

    const roundRows = rows.filter(
      (row) => row.review === round.review && row.round === round.round
    );

    out.push(roundSummary(round, roundRows, link, multiReview));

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
  " You may refute any finding detail: upgrade or downgrade `impact` or `trigger` (likelihood) individually or together, or dispute defect, locus, category, origin, or proposed fix with source evidence in `rationale`.";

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

const lineStarts = (
  source: string,
  lines: ReturnType<typeof structuralLines>
) => {
  let offset = 0;

  return lines.map(({ original }) => {
    const start = offset;
    offset += original.length;

    if (source.startsWith("\r\n", offset)) {
      offset += 2;
    } else if (source[offset] === "\n") {
      offset += 1;
    }

    return start;
  });
};

const replaceFindingsSection = (source: string, body: string) => {
  const eol = /\r\n|\n/u.exec(source)?.[0] ?? "\n";
  const rendered = body.replaceAll(/\r\n?/gu, "\n").split("\n").join(eol);
  const lines = structuralLines(source);
  const [range] = sectionRanges(lines, RESOLUTION_HEADING);

  if (!range) {
    let separator = "";

    if (source) {
      separator =
        source.endsWith("\n") || source.endsWith("\r") ? eol : eol + eol;
    }

    return `${source}${separator}${RESOLUTION_HEADING}${eol}${eol}${rendered}${eol}`;
  }

  const starts = lineStarts(source, lines);

  const headerStart = present(
    starts[range.start],
    "the findings heading offset"
  );

  const headerEnd =
    headerStart +
    present(lines[range.start], "the findings heading line").original.length;

  let headerEol = "";

  if (source.startsWith("\r\n", headerEnd)) {
    headerEol = "\r\n";
  } else if (source[headerEnd] === "\n") {
    headerEol = "\n";
  }

  const bodyStart = headerEnd + headerEol.length;

  const end =
    range.end < starts.length
      ? present(starts[range.end], "the next section offset")
      : source.length;

  const separator = headerEol || eol;

  return `${source.slice(
    0,
    bodyStart
  )}${separator}${rendered}${separator}${separator}${source.slice(end)}`;
};

export const refreshFindingsSection = (
  session: string,
  manifest: Manifest,
  review: string,
  onSkip?: (reason: string) => void
) => {
  const skip = (reason: string) => {
    onSkip?.(reason);

    return "skipped";
  };

  try {
    const fold = foldLedger(session);
    const bound = latest(fold, "bind");

    const [artifact] = (["plan", "design"] as const).flatMap((kind) => {
      const relative: unknown = bound?.data[kind];

      if (typeof relative !== "string") {
        return [];
      }

      const file = path.resolve(manifest.repositoryRoot, relative);

      return reviewId(kind, file) === review ? [file] : [];
    });

    if (artifact === undefined || artifact === "") {
      return skip(`No bound plan or design matches review ${review}.`);
    }

    const source = fs.readFileSync(artifact, "utf-8");
    const confirmations = loadRejections(session, fold, [review]);
    const current = reviewRows(session, fold, confirmations, [review]);

    const resolvedRounds = current.rounds.map((round) => ({
      ...round,
      path: path.resolve(session, round.path),
    }));

    // Recomputed from the current ledger with the launch admission policy; showing it grants nothing.
    const budget = current.rounds.length
      ? `Budget (${line(review)}): ${renderBudget(admission(session, fold, review, 0).budget)}`
      : undefined;

    const body = renderFindingsSection(
      current.rows,
      resolvedRounds,
      path.dirname(artifact),
      budget
    );

    const updated = replaceFindingsSection(source, body);

    if (updated === source) {
      return "unchanged";
    }

    writeAtomic(artifact, updated);

    return "updated";
  } catch (error) {
    return skip(errorMessage(error));
  }
};

/** The plan or design review a ruling subject names; null for any other subject. */
export const rulingReview = (subject: string) => {
  const review = parseReviewSubject(subject)?.review;

  return review !== undefined && isArtifactReview(review) ? review : null;
};
