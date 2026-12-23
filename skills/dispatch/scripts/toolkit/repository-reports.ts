import path from "node:path";

import { isRecord } from "../lib/json.ts";
import { writeJsonAtomic } from "../lib/node-fs-ext.ts";
import { parseRepositoryNoteKey } from "./domain/ids.ts";
import { isQuotedByUser, rowsOf } from "./records.ts";
import type { Fold } from "./records.ts";
import {
  isWholeTargetRound,
  reviewDirectory,
  reviewGenerationDirectory,
  reviewGenerationNumber,
  savedRound,
  savedRounds,
} from "./review-state.ts";
import type {
  RepositoryComparison,
  RepositoryReport,
  SavedRound,
} from "./review-state.ts";
import { entriesOrEmpty, readStoredAs, valueOrRefuse } from "./stored-file.ts";

// SECTION: Report files

// Every write of a generation takes the next number, so a restored path or a clean comparison never erases a report that no note closed.
const REPORT_FILE = /^checkout-report(?:-(?<attempt>\d+))?\.json$/u;

const reportFiles = (generationDir: string) =>
  entriesOrEmpty(generationDir)
    .flatMap(({ name }) => {
      const match = REPORT_FILE.exec(name);

      return match
        ? [{ name, attempt: Number(match.groups?.["attempt"] ?? 1) }]
        : [];
    })
    .toSorted((left, right) => left.attempt - right.attempt);

export const writeRepositoryReport = (
  roundDir: string,
  generation: number,
  report: RepositoryReport
) => {
  const dir = reviewGenerationDirectory(roundDir, generation);
  const attempt = (reportFiles(dir).at(-1)?.attempt ?? 0) + 1;

  writeJsonAtomic(
    path.join(
      dir,
      attempt === 1 ? "checkout-report.json" : `checkout-report-${attempt}.json`
    ),
    report
  );
};

const isRepositoryReport = (value: unknown): value is RepositoryReport =>
  isRecord(value) && Number.isSafeInteger(value["asOfSeq"]);

/** Every report of a round that found a change or could not check: the findings copy first, then each generation's files. */
const reportsOf = (saved: SavedRound) => {
  const { dir } = saved;

  const generations = entriesOrEmpty(dir)
    .flatMap(({ name }) => reviewGenerationNumber(name) ?? [])
    .toSorted((left, right) => left - right)
    .map((generation) => reviewGenerationDirectory(dir, generation));

  return [
    valueOrRefuse(saved.findings),
    ...generations.flatMap((generationDir) =>
      reportFiles(generationDir).map(({ name }) =>
        valueOrRefuse(
          readStoredAs(path.join(generationDir, name), isRepositoryReport)
        )
      )
    ),
  ].filter(
    (report): report is RepositoryReport =>
      report !== null &&
      ((report.repositoryChanges?.length ?? 0) > 0 ||
        report.repositoryCheck !== undefined)
  );
};

// SECTION: Report decisions

/** The notes of one kind that name a round of a review, each with the report it decides. */
const notesOf = (
  fold: Fold,
  kind: "changes" | "rerun",
  review: string,
  round: number
) =>
  rowsOf(fold, "note").flatMap((row) => {
    const parsed = parseRepositoryNoteKey(row.key);

    return parsed?.kind === kind &&
      parsed.review === review &&
      parsed.round === round &&
      // A rerun counts only as a quoted decision by the user.
      (kind === "changes" || isQuotedByUser(row))
      ? [{ seq: row.seq, reportSeq: parsed.reportSeq }]
      : [];
  });

/** The reports of a round that no note closes. A note closes only the report it names, and only one recorded before it, so a report under a reused round number stays open. */
const openReports = (fold: Fold, review: string, saved: SavedRound) => {
  const notes = notesOf(fold, "changes", review, saved.number);

  return reportsOf(saved).filter(
    ({ asOfSeq }) =>
      !notes.some((note) => note.reportSeq === asOfSeq && note.seq > asOfSeq)
  );
};

const latestSeq = (reports: readonly RepositoryReport[]) =>
  Math.max(...reports.map(({ asOfSeq }) => asOfSeq));

/** Whether a user's rerun decision names the latest open report of a round; a decision for an earlier or closed report grants nothing. */
export const rerunGranted = (
  session: string,
  fold: Fold,
  review: string,
  round: number
) => {
  const reports = openReports(
    fold,
    review,
    savedRound(reviewDirectory(session, review), round)
  );

  return notesOf(fold, "rerun", review, round).some(
    ({ reportSeq }) => reportSeq === latestSeq(reports)
  );
};

/** Whether `next` finished the rerun that a note of `seq` asked for: a later whole-target round with every logical slot of the reported round. */
const ranRerun = (saved: SavedRound, next: SavedRound, seq: number) => {
  // A corrupt round file proves no rerun.
  if (
    !next.complete ||
    next.round.state === "malformed" ||
    saved.round.state === "malformed"
  ) {
    return false;
  }

  const rerun = valueOrRefuse(next.round);
  const reported = valueOrRefuse(saved.round);

  return (
    rerun !== null &&
    reported !== null &&
    isWholeTargetRound(rerun) &&
    rerun.startSeq >= seq &&
    reported.roster
      .filter((slot) => !slot.reserve)
      .every(({ slot }) =>
        rerun.roster.some((entry) => !entry.reserve && entry.slot === slot)
      )
  );
};

interface OpenRepositoryReport extends RepositoryComparison {
  review: string;
  round: number;
  reportSeq: number;
  /** The user asked for a rerun that no finished round answers yet. */
  rerunPending?: true;
}

/** The rounds of a review with a report that neither a note nor a finished rerun settles, each with its open reports merged. */
export const openRepositoryReports = (
  session: string,
  fold: Fold,
  review: string
) => {
  const rounds = savedRounds(reviewDirectory(session, review));

  return rounds.flatMap((saved): OpenRepositoryReport[] => {
    const next = rounds.find(({ number }) => number === saved.number + 1);
    const reruns = notesOf(fold, "rerun", review, saved.number);

    const open = openReports(fold, review, saved).filter(({ asOfSeq }) => {
      const asked = reruns.filter(({ reportSeq }) => reportSeq === asOfSeq);

      return !(
        next &&
        asked.length > 0 &&
        ranRerun(saved, next, Math.max(...asked.map(({ seq }) => seq)))
      );
    });

    if (open.length === 0) {
      return [];
    }

    const pathsByCwd = new Map<string, Set<string>>();

    for (const { cwd, paths } of open.flatMap(
      ({ repositoryChanges = [] }) => repositoryChanges
    )) {
      pathsByCwd.set(cwd, new Set([...(pathsByCwd.get(cwd) ?? []), ...paths]));
    }

    const reportSeq = latestSeq(open);

    const check = open.findLast(
      ({ repositoryCheck }) => repositoryCheck !== undefined
    )?.repositoryCheck;

    return [
      {
        review,
        round: saved.number,
        reportSeq,
        ...(pathsByCwd.size > 0 && {
          repositoryChanges: [...pathsByCwd].map(([cwd, paths]) => ({
            cwd,
            paths: [...paths].toSorted(),
          })),
        }),
        ...(check && { repositoryCheck: check }),
        ...(next?.complete !== true &&
          reruns.some((note) => note.reportSeq === reportSeq) && {
            rerunPending: true as const,
          }),
      },
    ];
  });
};

// SECTION: Notice

/** The clauses that a review summary adds for a report, each led by `separator`. */
export const repositoryNotice = (
  { repositoryChanges = [], repositoryCheck }: RepositoryComparison,
  separator: string
) => {
  const paths = repositoryChanges.flatMap((entry) => entry.paths).toSorted();

  return [
    ...(paths.length > 0 ? [`repository changes: ${paths.join(", ")}`] : []),
    ...(repositoryCheck
      ? [`repository check unavailable: ${repositoryCheck.reason}`]
      : []),
  ]
    .map((clause) => separator + clause)
    .join("");
};
