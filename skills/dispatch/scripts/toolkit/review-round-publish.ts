import path from "node:path";

import { errorMessage, toPosixPath } from "../lib/fs-ext.ts";
import { isRecord } from "../lib/json.ts";
import {
  readTextIfPresent,
  renameRetrying,
  writeAtomic,
  writeJsonAtomic,
} from "../lib/node-fs-ext.ts";
import { enclosingSymbol } from "./domain/code-symbol.ts";
import {
  isUnresolvedLocus,
  parseCodeLocus,
} from "./domain/finding-identity.ts";
import { isArtifactReviewKind, INTEGRATION_REVIEW } from "./domain/ids.ts";
import { SEVERITIES } from "./domain/severity.ts";
import { fallbackNote, underfillNote } from "./fanout/launch.ts";
import { fallbacksOf, wrapUpsOf } from "./fanout/store.ts";
import type { SlotOutcome } from "./fanout/store.ts";
import { collectReplies, finalizeRound } from "./findings.ts";
import type { Finalized, IntegrationMoves } from "./findings.ts";
import { diffPaths, git, readOnlyEnv } from "./git.ts";
import type { CliDeps } from "./handler.ts";
import { withLedger } from "./ledger-append.ts";
import type { OwedRoundResult } from "./lite-debt.ts";
import {
  clipBytes,
  summaryWithItems,
  SUMMARY_MAX_BYTES,
  ToolError,
} from "./output.ts";
import { loadPlan, ownedPaths } from "./plan-view.ts";
import { rowsOf } from "./records.ts";
import {
  repositoryNotice,
  writeRepositoryReport,
} from "./repository-reports.ts";
import { admission, renderBudget } from "./review-admission.ts";
import type { Capture } from "./review-capture.ts";
import { compareForRound } from "./review-checkout.ts";
import {
  refreshFindingsSection,
  renderFindingsFile,
  rulingsTemplate,
} from "./review-findings.ts";
import { blockedReport, hotUnitsNotice } from "./review-notices.ts";
import { refuseIfMoved } from "./review-round-plan.ts";
import { checkoutCheck, rulingRows } from "./review-round-view.ts";
import type { RoundView } from "./review-round-view.ts";
import {
  headOf,
  label,
  isFinalizedFindings,
  readRound,
  reviewFindingsFile,
  reviewGenerationDirectory,
  reviewerInputPath,
  reviewRoundDirectory,
} from "./review-state.ts";
import type { ReviewTarget, Round, RoundFinding } from "./review-state.ts";
import { readStoredAs, valueOrRefuse } from "./stored-file.ts";

/** The warnings of a round's plan, as the head of its summary and as fields of its value. */
export interface RoundNotice {
  prefix: string;
  value: { warning?: string; lintWarnings?: string[] };
}

export const roundNotice = (
  warnings: readonly string[],
  lintWarnings: string[]
): RoundNotice => {
  const warning = warnings.join("; ");
  const lintCount = lintWarnings.length;

  const lintNotice = lintCount
    ? `${summaryWithItems(
        `${lintCount} lint warning${lintCount === 1 ? "" : "s"}`,
        lintWarnings
      )}; `
    : "";

  return {
    prefix: `${warning ? `warning: ${warning}; ` : ""}${lintNotice}`,
    value: {
      ...(warning && { warning }),
      ...(lintCount > 0 && { lintWarnings }),
    },
  };
};

// `settleRound` is the only writer of pending.json; the guard proves the fields that publishing keys on.
const isPending = (value: unknown): value is Finalized =>
  isFinalizedFindings(value) &&
  isRecord(value) &&
  Array.isArray(value["escalations"]);

export const readPending = ({ pendingFile }: RoundView) =>
  valueOrRefuse(readStoredAs(pendingFile, isPending));

// SECTION: Enclosing symbols

/** The code findings, each with its enclosing declaration read from the round head the reviewers saw; a finding keeps no symbol when its file is missing there, unreadable or without a listed declaration. */
const withSymbols = async (
  deps: CliDeps,
  cwd: string,
  target: ReviewTarget,
  findings: readonly RoundFinding[]
) => {
  const head = headOf(target);
  const files = new Map<string, Promise<string | null>>();

  const read = async (file: string) => {
    try {
      const shown = await git(
        deps,
        cwd,
        ["show", `${head}:${file}`],
        readOnlyEnv()
      );

      return shown.exit === 0 ? shown.stdout : null;
    } catch {
      // NOTE: a failed read only costs the symbol; the whole-file key still groups the finding.
      return null;
    }
  };

  const marked: RoundFinding[] = [];

  for (const finding of findings) {
    const location = parseCodeLocus(finding.locus);

    if (location === null) {
      marked.push(finding);
      continue;
    }

    const { file, line } = location;
    const pending = files.get(file) ?? read(file);
    files.set(file, pending);
    // oxlint-disable-next-line eslint/no-await-in-loop -- each path reads once, in finding order.
    const source = await pending;

    const symbol =
      source === null ? undefined : enclosingSymbol(file, source, line);

    marked.push({ ...finding, ...(symbol !== undefined && { symbol }) });
  }

  return marked;
};

// SECTION: Round inputs

/** The start of every round up to this one, with the governed text that a plan or design round reviewed. */
const roundInputs = (
  { env: { kind, directory }, n }: RoundView,
  round: Round
) =>
  Array.from({ length: n }, (_, i) => {
    const number = i + 1;

    const metadata =
      number === n ? round : readRound(reviewRoundDirectory(directory, number));

    const text =
      kind === "code"
        ? null
        : readTextIfPresent(reviewerInputPath(directory, number));

    return {
      startSeq: metadata?.startSeq ?? 0,
      ...(text !== null && { text }),
    };
  });

// SECTION: Settle and finalize

/** Compares the checkout, finalizes the replies into the pending findings with the round cause, and saves them. */
// oxlint-disable-next-line eslint/complexity -- settling branches per all-failed state, integration target, checkout report and round cause scope.
export const settleRound = async (
  view: RoundView,
  round: Round,
  {
    replies,
    captured,
    ignoredReports,
  }: {
    replies: readonly SlotOutcome[];
    captured: Capture;
    ignoredReports: readonly string[];
  }
) => {
  const {
    ctx: { manifest, deps },
    kind,
    review,
    artifact,
    target,
    directory,
    cache,
  } = view.env;

  const { n, dir, earlier, pendingFile } = view;

  // A failed compare never blocks finalization, because that would lose the replies.
  const checkout = {
    ...(await compareForRound(
      checkoutCheck(view, captured.cwd),
      round.generation
    )),
    asOfSeq: cache.fold().lastSeq,
  };

  // An all-failed open-only or narrowed integration round finalizes as used, so its open slots get a whole-target rerun; a full-roster round keeps its number.
  if (
    !replies.some((reply) => reply.state === "done") &&
    round.coverage !== "open" &&
    !(review === INTEGRATION_REVIEW && round.mode === "narrowed")
  ) {
    const { notice } = blockedReport(directory, n);

    const ignoredSuffix = ignoredReports.length
      ? `; ignored reports: ${ignoredReports.join(", ")}`
      : "";

    const failedSummary = `${
      notice ? `${notice}; ` : ""
    }Every review slot failed${underfillNote(round)}${repositoryNotice(checkout, "; ")}${ignoredSuffix}`;

    try {
      writeRepositoryReport(dir, round.generation, checkout);
    } catch (error) {
      throw new ToolError(
        "review-failed",
        `${failedSummary}; checkout report unavailable: ${errorMessage(error)}`
      );
    }

    throw new ToolError("review-failed", failedSummary);
  }

  let moves: IntegrationMoves | undefined;

  if (target === "integration") {
    const changedSince: Record<number, string[]> = {};

    for (const { metadata } of earlier) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- iterations share mutable orchestration state and control flow; sequential execution is by design.
      changedSince[metadata.round] = await diffPaths(
        deps,
        manifest.repositoryRoot,
        { from: label(metadata.target), to: label(round.target) }
      );
    }

    const plan = loadPlan(cache.fold(), manifest);

    moves = {
      changedSince,
      owned: plan.tasks.map((task) => ownedPaths(plan, task.id)),
    };
  }

  const reported = collectReplies(kind, round, replies);

  const findings =
    kind === "code"
      ? await withSymbols(deps, captured.cwd, round.target, reported.findings)
      : reported.findings;

  const pending = finalizeRound({
    review,
    kind,
    artifact,
    round,
    earlier,
    replies,
    reported: { ...reported, findings },
    rulings: rulingRows(view.env),
    escalations: rowsOf(cache.fold(), "escalation"),
    moves,
    inputs: roundInputs(view, round),
    report: checkout,
    wrapUps: wrapUpsOf(reviewGenerationDirectory(dir, round.generation)),
  });

  try {
    writeRepositoryReport(dir, round.generation, checkout);
  } catch {
    void 0;
    // Best effort; findings.json already carries the report.
  }

  writeJsonAtomic(pendingFile, pending);
  await deps.hook?.("review:after-pending");

  return pending;
};

// SECTION: Publish and summary

/** Re-checks the ruling and target, appends the escalations and publishes findings.md, rulings.json and findings.json. */
export const publishRound = async (
  view: RoundView,
  round: Round,
  pending: Finalized
) => {
  const {
    ctx: { session, deps },
    cache,
    review,
  } = view.env;

  const { n, dir, pendingFile } = view;

  await refuseIfMoved(view, round, "finalization");

  await withLedger(session, deps, async (tx) => {
    for (const escalation of pending.escalations) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- iterations share mutable orchestration state and control flow; sequential execution is by design.
      await tx.append(escalation);
    }
  });
  await deps.hook?.("review:after-append");

  const relativeDir = toPosixPath(path.relative(session, dir));

  const findingsFile = `${relativeDir}/findings.md`;

  const rulings = rulingsTemplate(
    review,
    n,
    pending.findings,
    pending.stepBack
  );

  // A round with nothing to rule writes no rulings file.
  const rulingsFile = rulings.length
    ? `${relativeDir}/rulings.json`
    : undefined;

  writeAtomic(
    path.join(session, findingsFile),
    renderFindingsFile(pending.findings)
  );

  if (rulingsFile !== undefined) {
    writeJsonAtomic(path.join(session, rulingsFile), rulings);
  }

  cache.writeRound(() => {
    renameRetrying(pendingFile, reviewFindingsFile(dir));
  });

  return { findingsFile, rulingsFile };
};

// The owed round is an earlier one (the new round has no rulings yet), so its notice only warns. The lite brief selects the newest completed round, so only a note can explain the skipped one.
const owedLiteNotice = ({ owed, warning }: OwedRoundResult) =>
  [
    ...(owed
      ? [
          `fix-review-lite skipped for ${owed.review} round ${owed.round}; record a note explaining the skip`,
        ]
      : []),
    ...(warning === undefined ? [] : [warning]),
  ].join("; ");

// oxlint-disable-next-line eslint/complexity -- the summary adds one optional field or suffix per round outcome.
export const roundResult = (
  view: RoundView,
  {
    round,
    notice,
    pending,
    ignoredReports,
    published: { findingsFile, rulingsFile },
  }: {
    round: Round;
    notice: RoundNotice;
    pending: Finalized;
    ignoredReports: readonly string[];
    published: Awaited<ReturnType<typeof publishRound>>;
  }
) => {
  const { ctx, cache, kind, review, directory, lite } = view.env;
  const { session, manifest } = ctx;
  const { n, dir } = view;

  const counts = (severity: string) =>
    pending.findings.filter((finding) => finding.severity === severity).length;

  const recurrences = pending.findings.filter(
    (finding) => finding.recurrence
  ).length;

  const fixInduced = pending.findings.filter(
    (finding) => finding.origin === "fix-induced"
  ).length;

  const omittedCount = pending.omitted?.length ?? 0;
  const replyWarnings = pending.warnings ?? [];

  const file = reviewFindingsFile(dir);

  const refreshed = isArtifactReviewKind(kind)
    ? refreshFindingsSection(session, manifest, review)
    : undefined;

  const blocked = blockedReport(directory, n);

  const fallbacks = fallbacksOf(
    reviewGenerationDirectory(dir, round.generation)
  );

  const bySeverity = SEVERITIES.flatMap((severity) =>
    pending.findings.filter((finding) => finding.severity === severity)
  );

  const unresolved = bySeverity.filter((finding) =>
    isUnresolvedLocus(finding.locus)
  );

  // Advisory only: reporting a boundary opens no escalation and grants no round.
  const { budget } = admission(session, cache.fold(), review, {
    rejections: cache.rejections(),
  });

  const countsAndFiles = ` round ${n}/${round.cap}: ${counts("MUST")} MUST, ${counts("SHOULD")} SHOULD, ${counts("CONSIDER")} CONSIDER, ${recurrences} recurrences${omittedCount ? `, ${omittedCount} omitted` : ""}, ${renderBudget(budget)}, ${pending.failed.length} failed slots${unresolved.length ? `, ${unresolved.length} unresolved loci` : ""}${fixInduced ? `, ${fixInduced} fix-induced` : ""}; findings ${findingsFile}${rulingsFile === undefined ? "" : `; rulings ${rulingsFile}`}`;

  // Leave room for the cap's ellipsis if the notices push the summary over budget.
  const summaryReview =
    Buffer.byteLength(
      `${notice.prefix}review ${review}${countsAndFiles}`,
      "utf-8"
    ) >
    SUMMARY_MAX_BYTES - Buffer.byteLength("…", "utf-8")
      ? clipBytes(review, 40)
      : review;

  const countsHead = `${notice.prefix}review ${summaryReview}${
    countsAndFiles
  }${blocked.notice ? `; ${blocked.notice}` : ""}${fallbackNote(fallbacks)}${underfillNote(round)}${
    replyWarnings.length ? `; warnings: ${replyWarnings.join("; ")}` : ""
  }`;

  const suffixes = repositoryNotice(pending, ", ");

  const summaryHead =
    countsHead +
    hotUnitsNotice(
      pending.units,
      Buffer.byteLength(countsHead + suffixes, "utf-8"),
      pending.stepBack
    ) +
    suffixes;

  const summary = summaryWithItems(summaryHead, [
    ...unresolved.map(
      (finding) =>
        `${finding.id} ${finding.severity}: ${finding.locus} — ${finding.defect}`
    ),
    ...bySeverity.flatMap((finding) =>
      isUnresolvedLocus(finding.locus)
        ? []
        : [`${finding.id} ${finding.severity}: ${finding.defect}`]
    ),
  ]);

  const liteNotice = owedLiteNotice(lite);
  const noted = `warning: ${liteNotice}; ${summary}`;

  return {
    ok: true,
    exit: 0,
    value: {
      path: file,
      review,
      round: n,
      budget,
      findingsFile,
      findingsCount: pending.findings.length,
      stepBackDue: pending.stepBack !== undefined,
      ...(rulingsFile !== undefined && { rulingsFile }),
      ...notice.value,
      ...(replyWarnings.length > 0 && { warnings: replyWarnings }),
      ...(ignoredReports.length && { ignoredFailureReports: ignoredReports }),
      ...(pending.repositoryChanges && {
        repositoryChanges: pending.repositoryChanges,
      }),
      ...(pending.repositoryCheck && {
        repositoryCheck: pending.repositoryCheck,
      }),
      ...refreshed,
      ...blocked.fields,
      ...(fallbacks.length && { fallbacks }),
      ...(round.underfill && { underfill: round.underfill }),
      // The summary is bounded, so only this list names every marked finding.
      ...(unresolved.length && {
        unresolvedLoci: unresolved.map(({ id, locus }) => ({ id, locus })),
      }),
      ...(lite.owed && { owedLite: lite.owed }),
      ...(liteNotice !== "" && {
        warning: [notice.value.warning, liteNotice].filter(Boolean).join("; "),
      }),
    },
    // A summary already at its byte bound keeps its own text; the value warning still carries the notice.
    summary:
      liteNotice !== "" &&
      Buffer.byteLength(noted, "utf-8") <= SUMMARY_MAX_BYTES
        ? noted
        : summary,
  };
};
