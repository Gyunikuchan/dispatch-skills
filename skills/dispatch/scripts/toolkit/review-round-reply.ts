import { ToolError } from "../lib/tool-error.ts";
import { isUnresolvedLocus } from "./domain/finding-identity.ts";
import { isArtifactReviewKind } from "./domain/ids.ts";
import { SEVERITIES } from "./domain/severity.ts";
import {
  fallbackNote,
  nativeDescriptors,
  nativePendingReply,
  underfillNote,
} from "./fanout/launch.ts";
import { fallbacksOf } from "./fanout/store.ts";
import type { FanoutState, NativeOutcome } from "./fanout/store.ts";
import type { OwedRoundResult } from "./lite-debt.ts";
import { clipBytes, summaryWithItems, SUMMARY_MAX_BYTES } from "./output.ts";
import { repositoryNotice } from "./repository-reports.ts";
import { admission, renderBudget } from "./review-admission.ts";
import { refreshFindingsSection } from "./review-findings.ts";
import {
  blockedReport,
  breakerNote,
  hotUnitsNotice,
} from "./review-notices.ts";
import type { RoundPlan } from "./review-round-plan.ts";
import type {
  AllFailed,
  PendingRound,
  publishRound,
} from "./review-round-publish.ts";
import type { RoundView } from "./review-round-view.ts";
import { reviewGenerationDirectory } from "./review-state.ts";

const roundNotice = (
  warnings: readonly string[],
  lintWarnings: readonly string[]
) => {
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

// The owed round is an earlier one (the new round has no rulings yet), so its notice only warns. The lite brief selects the latest reviewed round, so only a note can explain the skipped one.
const owedLiteNotice = ({ owed, warning }: OwedRoundResult) =>
  [
    ...(owed
      ? [
          `fix-review-lite skipped for ${owed.review} round ${owed.round}; record a note explaining the skip`,
        ]
      : []),
    ...(warning === undefined ? [] : [warning]),
  ].join("; ");

const countSuffix = (count: number, name: string) =>
  count ? `, ${count} ${name}` : "";

/** The three replies of a round. Each carries the same warnings and reviewer facts, so a new fact reaches every reply from here. */
export const roundReply = (
  { env, n, dir }: RoundView,
  { round, skipped, lintWarnings }: RoundPlan,
  warnings: readonly string[]
) => {
  const { ctx, cache, kind, review, directory, lite } = env;
  const notice = roundNotice(warnings, lintWarnings);

  // Read when a reply is made: the fan-out writes these facts.
  const reviewerFacts = () => {
    const generation = reviewGenerationDirectory(dir, round.generation);
    const blocked = blockedReport(directory, n);
    const breaker = breakerNote(generation, skipped);
    const fallbacks = fallbacksOf(generation);
    const rosterNotes = `${fallbackNote(fallbacks)}${underfillNote(round)}`;

    return {
      breaker,
      blocked: blocked.notice,
      rosterNotes,
      clauses: `${breaker}${blocked.notice ? `; ${blocked.notice}` : ""}${rosterNotes}`,
      fields: {
        ...blocked.fields,
        ...(fallbacks.length && { fallbacks }),
        ...(round.underfill && { underfill: round.underfill }),
      },
    };
  };

  return {
    pending: (
      native: readonly NativeOutcome[],
      cliWave: FanoutState["wave"],
      ignoredReports: readonly string[]
    ) => {
      const { breaker, clauses, fields } = reviewerFacts();

      return nativePendingReply(native, cliWave, {
        value: {
          review,
          round: n,
          pending: nativeDescriptors(native),
          ...notice.value,
          ...(cliWave !== undefined && { cliWave }),
          ...(ignoredReports.length && {
            ignoredFailureReports: ignoredReports,
          }),
          ...fields,
        },
        before: `${notice.prefix}review ${review}: `,
        noteTail: breaker,
        after: clauses,
      });
    },

    failed: (
      { checkout, unwritten }: AllFailed,
      ignoredReports: readonly string[]
    ) => {
      const { breaker, blocked, rosterNotes } = reviewerFacts();
      const { warning } = notice.value;

      // The host must act on a blocked slot, so it stands before text that a long summary clips.
      return new ToolError(
        "review-failed",
        `${blocked ? `${blocked}; ` : ""}Every review slot failed${breaker}${rosterNotes}${repositoryNotice(checkout, "; ")}${
          ignoredReports.length
            ? `; ignored reports: ${ignoredReports.join(", ")}`
            : ""
        }${
          unwritten === undefined
            ? ""
            : `; checkout report unavailable: ${unwritten}`
        }${warning === undefined ? "" : `; warning: ${warning}`}`
      );
    },

    // oxlint-disable-next-line eslint/complexity -- the summary adds one optional field or suffix per round outcome.
    finished: (
      pending: PendingRound,
      { findingsFile, rulingsFile }: Awaited<ReturnType<typeof publishRound>>,
      ignoredReports: readonly string[]
    ) => {
      const countOf = (severity: string) =>
        pending.findings.filter((finding) => finding.severity === severity)
          .length;

      const recurrences = pending.findings.filter(
        (finding) => finding.recurrence
      ).length;

      const fixInduced = pending.findings.filter(
        (finding) => finding.origin === "fix-induced"
      ).length;

      const replyWarnings = pending.warnings ?? [];

      const refreshed = isArtifactReviewKind(kind)
        ? refreshFindingsSection(ctx.session, ctx.manifest, review)
        : undefined;

      const { breaker, clauses, fields } = reviewerFacts();

      const bySeverity = SEVERITIES.flatMap((severity) =>
        pending.findings.filter((finding) => finding.severity === severity)
      );

      const unresolved = bySeverity.filter((finding) =>
        isUnresolvedLocus(finding.locus)
      );

      const { budget } = admission(ctx.session, cache.fold(), review, {
        rejections: cache.rejections(),
      });

      const severities = SEVERITIES.map((name) => `${countOf(name)} ${name}`);
      const omitted = countSuffix(pending.omitted?.length ?? 0, "omitted");
      const loci = countSuffix(unresolved.length, "unresolved loci");
      const induced = countSuffix(fixInduced, "fix-induced");

      const rulingsNote =
        rulingsFile === undefined ? "" : `; rulings ${rulingsFile}`;

      const roundCounts = `${severities.join(", ")}, ${recurrences} recurrences${omitted}, ${renderBudget(budget)}, ${pending.failed.length} failed slots${loci}${induced}`;
      const countsAndFiles = ` round ${n}/${round.cap}: ${roundCounts}; findings ${findingsFile}${rulingsNote}`;

      const summaryReview =
        Buffer.byteLength(
          `${notice.prefix}review ${review}${countsAndFiles}${breaker}`,
          "utf-8"
        ) >
        SUMMARY_MAX_BYTES - Buffer.byteLength("…", "utf-8")
          ? clipBytes(review, 40)
          : review;

      const countsHead = `${notice.prefix}review ${summaryReview}${
        countsAndFiles
      }${clauses}${
        replyWarnings.length ? `; warnings: ${replyWarnings.join("; ")}` : ""
      }`;

      const suffixes = repositoryNotice(pending, ", ");

      const units = hotUnitsNotice(
        pending.units,
        Buffer.byteLength(countsHead + suffixes, "utf-8"),
        pending.stepBack
      );

      const summaryHead = countsHead + units + suffixes;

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
        ok: true as const,
        value: {
          review,
          round: n,
          budget,
          counts: `${roundCounts}${breaker}${units}`,
          findingsFile,
          findingsCount: pending.findings.length,
          stepBackDue: pending.stepBack !== undefined,
          ...(rulingsFile !== undefined && { rulingsFile }),
          ...notice.value,
          ...(replyWarnings.length > 0 && { warnings: replyWarnings }),
          ...(ignoredReports.length && {
            ignoredFailureReports: ignoredReports,
          }),
          ...(pending.repositoryChanges && {
            repositoryChanges: pending.repositoryChanges,
          }),
          ...(pending.repositoryCheck && {
            repositoryCheck: pending.repositoryCheck,
          }),
          ...refreshed,
          ...fields,
          // The summary is bounded, so only this list names every marked finding.
          ...(unresolved.length && {
            unresolvedLoci: unresolved.map(({ id, locus }) => ({ id, locus })),
          }),
          ...(lite.owed && { owedLite: lite.owed }),
          ...(liteNotice !== "" && {
            warning: [notice.value.warning, liteNotice]
              .filter(Boolean)
              .join("; "),
          }),
        },
        summary:
          liteNotice !== "" &&
          Buffer.byteLength(noted, "utf-8") <= SUMMARY_MAX_BYTES
            ? noted
            : summary,
      };
    },
  };
};
