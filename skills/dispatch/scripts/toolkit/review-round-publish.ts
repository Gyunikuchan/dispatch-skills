import { errorMessage } from "../lib/fs-ext.ts";
import { isRecord } from "../lib/json.ts";
import {
  readTextIfPresent,
  renameRetrying,
  writeAtomic,
  writeJsonAtomic,
} from "../lib/node-fs-ext.ts";
import { rejectionEscalations } from "./confirmations.ts";
import { enclosingSymbol } from "./domain/code-symbol.ts";
import { parseCodeLocus } from "./domain/finding-identity.ts";
import { INTEGRATION_REVIEW } from "./domain/ids.ts";
import { wrapUpsOf } from "./fanout/store.ts";
import type { SlotOutcome } from "./fanout/store.ts";
import { collectReplies, finalizeRound } from "./findings.ts";
import type { IntegrationMoves } from "./findings.ts";
import { diffPaths, git } from "./git.ts";
import type { CliDeps } from "./handler.ts";
import { withLedger } from "./ledger-append.ts";
import { loadPlan, ownedPaths } from "./plan-view.ts";
import { rowsOf } from "./records.ts";
import type { RecordInput } from "./records.ts";
import { writeRepositoryReport } from "./repository-reports.ts";
import type { Capture } from "./review-capture.ts";
import { compareForRound } from "./review-checkout.ts";
import { renderFindingsFile, rulingsTemplate } from "./review-findings.ts";
import { refuseIfMoved } from "./review-round-plan.ts";
import { checkoutCheck, rulingRows } from "./review-round-view.ts";
import type { RoundView } from "./review-round-view.ts";
import {
  headOf,
  label,
  isFinalizedFindings,
  readRound,
  reviewFindingsDocument,
  reviewFindingsFile,
  reviewPointer,
  reviewRulingsFile,
  reviewGenerationDirectory,
  reviewerInputPath,
  reviewRoundDirectory,
} from "./review-state.ts";
import type {
  FindingsValue,
  RepositoryReport,
  ReviewTarget,
  Round,
  RoundFinding,
} from "./review-state.ts";
import { readStoredAs, valueOrRefuse } from "./stored-file.ts";

/** The findings of a round that is not published yet, with the escalations to append first. */
export type PendingRound = FindingsValue & {
  escalations: RecordInput<"escalation">[];
};

// `settleRound` is the only writer of pending.json; the guard proves the fields that publishing keys on.
const isPending = (value: unknown): value is PendingRound =>
  isFinalizedFindings(value) &&
  isRecord(value) &&
  Array.isArray(value["escalations"]);

export const readPending = ({ pendingFile }: RoundView) =>
  valueOrRefuse(readStoredAs(pendingFile, isPending));

// SECTION: Enclosing symbols

/** Symbols come from the round head that the reviewers saw. */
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
      const shown = await git(deps, cwd, ["show", `${head}:${file}`]);

      return shown.exit === 0 ? shown.stdout : null;
    } catch {
      // NOTE: a failed read only costs the symbol; the whole-file key still groups the finding.
      return null;
    }
  };

  const locations = findings.map((finding) => parseCodeLocus(finding.locus));

  for (const location of locations) {
    if (location !== null && !files.has(location.file)) {
      files.set(location.file, read(location.file));
    }
  }

  const resolved = new Map(
    await Promise.all(
      [...files.entries()].map(
        async ([file, pending]) => [file, await pending] as const
      )
    )
  );

  return findings.map((finding, index) => {
    const location = locations[index];

    if (!location) {
      return finding;
    }

    const source = resolved.get(location.file) ?? null;

    const symbol =
      source === null
        ? undefined
        : enclosingSymbol(location.file, source, location.line);

    return { ...finding, ...(symbol !== undefined && { symbol }) };
  });
};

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

/** A round that no voice answered, so it stays open. */
export interface AllFailed {
  checkout: RepositoryReport;
  /** Why the checkout report could not be saved. */
  unwritten?: string;
}

export const settleRound = async (
  view: RoundView,
  round: Round,
  { replies, captured }: { replies: readonly SlotOutcome[]; captured: Capture }
): Promise<{ pending: PendingRound } | { allFailed: AllFailed }> => {
  const {
    ctx: { manifest, deps },
    kind,
    review,
    target,
    cache,
  } = view.env;

  const { dir, earlier, pendingFile } = view;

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
    try {
      writeRepositoryReport(dir, round.generation, checkout);
    } catch (error) {
      return { allFailed: { checkout, unwritten: errorMessage(error) } };
    }

    return { allFailed: { checkout } };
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

  const rulings = rulingRows(view.env);

  const pending: PendingRound = {
    ...finalizeRound({
      review,
      kind,
      round,
      earlier,
      replies,
      reported: { ...reported, findings },
      rulings,
      moves,
      inputs: roundInputs(view, round),
      report: checkout,
      wrapUps: wrapUpsOf(reviewGenerationDirectory(dir, round.generation)),
    }),
    escalations: rejectionEscalations(
      { review, round, earlier, replies },
      rulings,
      rowsOf(cache.fold(), "escalation")
    ),
  };

  try {
    writeRepositoryReport(dir, round.generation, checkout);
  } catch {
    // Best effort; findings.json already carries the report.
  }

  writeJsonAtomic(pendingFile, pending);
  await deps.hook?.("review:after-pending");

  return { pending };
};

// SECTION: Publish

export const publishRound = async (
  view: RoundView,
  round: Round,
  pending: PendingRound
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

  const rulings = rulingsTemplate(
    review,
    n,
    pending.findings,
    pending.stepBack
  );

  const findingsFile = reviewFindingsDocument(dir);
  const rulingsFile = rulings.length ? reviewRulingsFile(dir) : undefined;

  writeAtomic(findingsFile, renderFindingsFile(pending.findings));

  if (rulingsFile !== undefined) {
    writeJsonAtomic(rulingsFile, rulings);
  }

  cache.writeRound(() => {
    renameRetrying(pendingFile, reviewFindingsFile(dir));
  });

  return {
    findingsFile: reviewPointer(session, findingsFile),
    rulingsFile:
      rulingsFile === undefined
        ? undefined
        : reviewPointer(session, rulingsFile),
  };
};
