import type { PhasePolicy } from "../lib/config-types.ts";
import { pendingRejectionWarnings } from "./confirmations.ts";
import { specApproval, splitSpecStatus } from "./domain/spec.ts";
import { gate, recordedLevel } from "./gates.ts";
import type { CliDeps, HandlerContext } from "./handler.ts";
import { phasesOf } from "./host-config.ts";
import { integrationRecord } from "./integration-state.ts";
import { currentSnapshot, foldLedger } from "./ledger.ts";
import { owedLite } from "./lite-debt.ts";
import { proofWarnings } from "./proof-view.ts";
import { binding, bindPaths, latest, openEscalations } from "./records.ts";
import type { Fold } from "./records.ts";
import { openRepositoryReports } from "./repository-reports.ts";
import { resumeStatus } from "./resume.ts";
import { admission } from "./review-admission.ts";
import type { ReviewBudget } from "./review-admission.ts";
import { reviewRoot } from "./review-state.ts";
import { worktreeSections, lateFixView } from "./status-view.ts";
import { entriesOrEmpty } from "./stored-file.ts";

const statusReport = async (
  session: string,
  repositoryRoot: string,
  deps: CliDeps,
  policy: PhasePolicy | undefined,
  fold: Fold
) => {
  const level = recordedLevel(fold);
  const bound = bindPaths(binding(fold) ?? {});
  const { hashes: current, bytes } = currentSnapshot(repositoryRoot, bound);
  const late = integrationRecord(fold) && lateFixView(fold);

  const reviews: Record<string, ReviewBudget> = {};

  const names = entriesOrEmpty(reviewRoot(session))
    .flatMap((entry) => (entry.isDirectory() ? [entry.name] : []))
    .toSorted();

  for (const review of names) {
    const { budget, rounds } = admission(session, fold, review);

    if (rounds) {
      reviews[review] = budget;
    }
  }

  const openRepositoryChanges = names.flatMap((review) =>
    openRepositoryReports(session, fold, review)
  );

  const sections = await worktreeSections(session, repositoryRoot, deps, fold);

  const rejectionWarnings = pendingRejectionWarnings(
    session,
    repositoryRoot,
    fold
  );

  const lite = owedLite(session, fold);

  // A crash between the `confirm` append and the stamp leaves the Status line without the quote.
  const confirm = latest(fold, "confirm");
  const specPath = bound.spec;

  const warnings = [
    lite.warning,
    specPath !== undefined &&
      confirm?.quote !== undefined &&
      confirm.data.spec === current.spec &&
      splitSpecStatus(bytes.spec ?? "")?.status.includes(
        specApproval(confirm.quote)
      ) !== true &&
      `spec-status-pending: ${specPath} Status line lacks the confirmed quote; rerun lint run ${specPath} --confirm "${confirm.quote}"`,
  ].filter((warning) => typeof warning === "string");

  return {
    level,
    bound,
    current,
    approved: latest(fold, "approval")?.data ?? {},
    gate: gate(fold, current, policy),
    escalations: openEscalations(fold).map((record) => record.data),
    reviews,
    recordCount: fold.records.length,
    ...(openRepositoryChanges.length > 0 && { openRepositoryChanges }),
    ...(late && { lateFixes: { ...late.counts, fixes: late.fixes } }),
    verificationWarnings: {
      integration: proofWarnings(fold, "integration"),
      other: proofWarnings(fold, "other"),
    },
    ...(rejectionWarnings.length > 0 && { rejectionWarnings }),
    ...(lite.owed && { owedLite: lite.owed }),
    ...(warnings.length > 0 && { warnings }),
    ...sections,
  };
};

export const statusShow = async (ctx: HandlerContext) => {
  const { session, manifest, deps } = ctx;

  if (ctx.values.resume === true) {
    const result = await resumeStatus(ctx);

    return {
      ok: true as const,
      ...result,
      summary: [result.value.reason, result.value.action]
        .filter(Boolean)
        .join("; "),
    };
  }

  const fold = foldLedger(session);

  const value = await statusReport(
    session,
    manifest.repositoryRoot,
    deps,
    phasesOf(ctx.config)["plan-review"],
    fold
  );

  return {
    ok: true as const,
    value,
    summary: `level ${value.level ?? "unset"}`,
    postFold: fold,
  };
};
