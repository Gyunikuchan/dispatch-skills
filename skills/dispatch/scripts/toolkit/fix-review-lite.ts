import fs from "node:fs";
import path from "node:path";

import { errorMessage } from "../lib/fs-ext.ts";
import { isRecord } from "../lib/json.ts";
import { readTextIfPresent } from "../lib/node-fs-ext.ts";
import { readManifest } from "../lib/session.ts";
import { artifactHash, artifactKind } from "./artifacts.ts";
import {
  briefBarBullet,
  briefSummary,
  prepareBriefDirectory,
  resolveHost,
  templatesDir,
  warningCount,
  writeBrief,
} from "./brief-shared.ts";
import { roundApplies } from "./confirmations.ts";
import { DEFAULT_RESEARCH_REPLY_LIMIT } from "./domain/context.ts";
import { governedText } from "./domain/document-lint.ts";
import {
  consumerSearchText,
  excludeSpec,
  liteNoteSkeleton,
  nextNoteOrdinal,
  skipBlockers,
  parseLiteNote,
} from "./domain/fix-review-lite.ts";
import type { LiteReviewKind } from "./domain/fix-review-lite.ts";
import {
  INTEGRATION_REVIEW,
  isArtifactReviewKind,
  liteNoteKey,
  liteNoteKeyPrefix,
  reviewId,
  syncReviewKeyPrefix,
  VERIFICATION_SUBJECT,
} from "./domain/ids.ts";
import { admission } from "./findings.ts";
import { gitPaths, gitRaw, readOnlyEnv } from "./git.ts";
import type { HandlerContext } from "./handler.ts";
import {
  currentVerificationCycle,
  generatedPaths,
  integrationCheckout,
  integrationClosed,
  integrationRecord,
  isSyncRepair,
  liteCoveredCommits,
  openingSeq,
  owedSyncReview,
  syncedRecords,
} from "./integration-state.ts";
import { foldLedger, withLedger } from "./ledger.ts";
import { stringList, textValue } from "./narrow.ts";
import { ToolError } from "./output.ts";
import { boundPlan } from "./plan-view.ts";
import { artifactSections } from "./prompts.ts";
import type { Fold, LedgerRecord } from "./records.ts";
import { isPhase, latest } from "./records.ts";
import { worktreeSnapshot } from "./review-capture.ts";
import {
  acceptedFixes,
  inputDiff,
  listFiles,
  packetScope,
  plannedNewPaths,
  resolveCitations,
  safeText,
  sensitiveScan,
} from "./review-packet.ts";
import {
  baseOf,
  canonical,
  completedReviewRounds,
  headOf,
  isFindingsFile,
  latestArtifactRound,
  listRounds,
  readRound,
  readStored,
  reviewDirectory,
  reviewFindingsFile,
  reviewRoundDirectory,
  reviewRoundFile,
  reviewedRound,
  reviewerInputPath,
  specSnapshotFile,
} from "./review-state.ts";
import { nextBriefPath, renderTemplate } from "./template-blocks.ts";
import { cycleFiles, cycleRel } from "./verification-layout.ts";

type Round = NonNullable<ReturnType<typeof latestArtifactRound>>;

const list = (items: readonly string[]) =>
  items.length ? items.join("\n") : "- None.";

const NO_CHANGE = "No change since the reviewed round input";

/** The next ordinal of the lite notes recorded for one round of a review; 1 means none yet. */
const nextLiteOrdinal = (fold: Fold, review: string, round: number) =>
  nextNoteOrdinal(fold.records, liteNoteKeyPrefix(review, round));

/** The spec and artifact text a round's brief reads; refuses with the reason a round cannot be briefed. */
const briefSources = (round: Round, artifact: string) => {
  const specMeta = round.metadata["spec"];
  const specPath = isRecord(specMeta) ? specMeta["path"] : undefined;
  const specHash = isRecord(specMeta) ? specMeta["hash"] : undefined;

  if (typeof specPath !== "string" || typeof specHash !== "string") {
    throw new ToolError(
      1,
      "invalid-input",
      "Round records no spec path and hash"
    );
  }

  const specText = readTextIfPresent(specPath);

  if (specText === null) {
    throw new ToolError(1, "invalid-input", `Cannot read spec ${specPath}`);
  }

  const source = readTextIfPresent(artifact);

  if (source === null) {
    throw new ToolError(1, "invalid-input", `Cannot read artifact ${artifact}`);
  }

  return { specPath, specHash, specText, source };
};

export interface OwedRound {
  review: string;
  round: number;
}

export interface OwedRoundResult {
  owed?: OwedRound;
  /** A round whose accepted fixes the next admitted round reviews, so no lite review is owed. */
  followup?: OwedRound;
  warning?: string;
}

/** An owed lite review of a review round; a code review also names the commits that no note covers, oldest first. */
export type OwedLite =
  | (OwedRound & { kind: "code"; commits: string[] })
  | (OwedRound & { kind: "plan" | "design" });

export interface OwedLiteResult {
  owed?: OwedLite;
  warning?: string;
}

/** The bound plan, else the bound design, as an absolute path with its review kind; undefined when the latest bind names neither. */
const boundArtifact = (session: string, fold: Fold) => {
  const bound = latest(fold, "bind")?.data;
  const plan = bound?.["plan"];
  const design = bound?.["design"];
  const planned = typeof plan === "string" && plan !== "";
  const target = planned ? plan : design;

  if (typeof target === "string" && target !== "") {
    return {
      kind: planned ? "plan" : "design",
      artifact: path.resolve(readManifest(session).repositoryRoot, target),
    } as const;
  }

  // oxlint-disable-next-line unicorn/no-useless-undefined -- explicit undefined keeps consistent-return satisfied across the bound and unbound branches.
  return undefined;
};

/** Whether the review admits the round after the fixes' round, which re-reviews every fix of any severity; a round 1 with no saved cap admits nothing, so its fixes stay owed. */
const reviewedByNextRound = (session: string, fold: Fold, review: string) => {
  const cap = readRound(
    reviewRoundDirectory(reviewDirectory(session, review), 1)
  )?.cap;

  if (cap === undefined) {
    return false;
  }

  try {
    return admission(session, fold, review, cap).budget.state === "allowed";
  } catch {
    // NOTE: a round file that cannot be read proves no later round, so the lite review stays owed.
    return false;
  }
};

/** Whether the newest lite note of a round clears its debt: it parses, names the `current` governed hash, and is either a reviewed note or a skipped note that the tool minted. Older notes and a legacy note clear nothing. */
const liteNoteClears = (
  fold: Fold,
  review: string,
  round: number,
  current: string
) => {
  const last = nextLiteOrdinal(fold, review, round) - 1;
  const key = liteNoteKey(review, round, last);

  const note =
    last > 0
      ? fold.records.find((row) => row.kind === "note" && row.key === key)
      : undefined;

  const parsed = note ? parseLiteNote(note.data["text"]) : null;

  return (
    parsed?.hash === current &&
    (parsed.mode === "reviewed" || note?.by === "tool")
  );
};

/** The bound plan or design round whose accepted fixes still lack a current lite note: the newest completed round only, since the brief and `--note` address no other. A batch that the next admitted round reviews comes back as `followup` instead. A round the brief cannot render is not owed and comes back as a warning. */
export const owedLiteRound = (session: string, fold: Fold): OwedRoundResult => {
  const bound = boundArtifact(session, fold);

  if (bound === undefined) {
    return {};
  }

  const { artifact } = bound;
  const review = reviewId(bound.kind, artifact);
  const reviewDir = reviewDirectory(session, review);
  const round = latestArtifactRound(reviewDir, artifact);

  if (!round || acceptedFixes(fold, review, round.findings).length === 0) {
    return {};
  }

  try {
    const { source } = briefSources(round, artifact);

    if (
      liteNoteClears(
        fold,
        review,
        round.number,
        artifactHash(bound.kind, source)
      )
    ) {
      return {};
    }

    // The brief refuses a round whose governed text still equals its input, so such a round is no owed check.
    const input = readTextIfPresent(reviewerInputPath(reviewDir, round.number));

    if (input === governedText(source)) {
      throw new ToolError(4, "nothing-to-review", NO_CHANGE);
    }
  } catch (error) {
    if (error instanceof ToolError) {
      return {
        warning: `fix-review-lite round ${round.number} of ${review} is not owed: ${error.message}`,
      };
    }

    throw error;
  }

  const debt = { review, round: round.number };

  return reviewedByNextRound(session, fold, review)
    ? { followup: debt }
    : { owed: debt };
};

// SECTION: code lite debt

/** One recorded fix commit: its reason, and the review findings it names; a plain fix names none. */
const fixOf = (row: LedgerRecord) => {
  const fix: unknown = row.data["reviewFix"];

  return {
    commit: textValue(row.data["commit"]),
    reason: textValue(row.data["reason"]),
    plain: fix === undefined,
    findings:
      isRecord(fix) && Array.isArray(fix["findings"])
        ? stringList(fix["findings"])
        : [],
  };
};

type Fix = ReturnType<typeof fixOf>;

/** The fix commits of the open integration after `reviewedSeq` that are no sync repair, oldest first. */
const codeFixes = (fold: Fold, reviewedSeq: number) => {
  const firstSync = syncedRecords(fold)[0]?.seq ?? Number.POSITIVE_INFINITY;

  return fold.records
    .filter(
      (row) =>
        row.seq > Math.max(openingSeq(fold), reviewedSeq) &&
        isPhase(row, "integrate", "fix") &&
        !(row.seq > firstSync && isSyncRepair(row))
    )
    .map((row) => fixOf(row));
};

const integrationReviewed = (session: string, fold: Fold) =>
  reviewedRound(
    completedReviewRounds(session, {
      applies: roundApplies(session, fold, INTEGRATION_REVIEW),
    })
  );

/** The `startSeq` of the integration review's reviewed round; 0 without one, or when a round file cannot be read. */
export const reviewedSeqOf = (session: string, fold: Fold) => {
  try {
    return integrationReviewed(session, fold)?.startSeq ?? 0;
  } catch {
    // NOTE: `owedCodeRound` reports the unreadable file; here it proves no reviewed round.
    return 0;
  }
};

/** Whether a round after `round` is a full round that has not finalized. It reviews the fixes on its rerun, and the coverage gate holds delivery until then. */
const hasUnfinishedFullRound = (reviewDir: string, round: number) =>
  listRounds(reviewDir).some(({ name, number }) => {
    if (number <= round) {
      return false;
    }

    const dir = path.join(reviewDir, name);
    const saved = readStored(reviewRoundFile(dir));

    return (
      saved.state !== "missing" &&
      !(
        saved.state === "ok" &&
        isRecord(saved.value) &&
        saved.value["confirmationOnly"] === true
      ) &&
      readStored(reviewFindingsFile(dir)).state === "missing"
    );
  });

/** The integration review's reviewed round, when a fix commit after it is named by no lite note and no unfinished round will review it. A round file that cannot be read owes nothing and comes back as a warning, so status keeps reporting. */
export const owedCodeRound = (session: string, fold: Fold): OwedLiteResult => {
  if (integrationRecord(fold) === undefined || integrationClosed(fold)) {
    return {};
  }

  try {
    const reviewed = integrationReviewed(session, fold);

    if (!reviewed) {
      return {};
    }

    const covered = liteCoveredCommits(fold);

    const commits = codeFixes(fold, reviewed.startSeq)
      .map(({ commit }) => commit)
      .filter((commit) => !covered.has(commit));

    if (
      commits.length === 0 ||
      hasUnfinishedFullRound(
        reviewDirectory(session, INTEGRATION_REVIEW),
        reviewed.round
      )
    ) {
      return {};
    }

    return {
      owed: {
        kind: "code",
        review: INTEGRATION_REVIEW,
        round: reviewed.round,
        commits,
      },
    };
  } catch (error) {
    return {
      warning: `fix-review-lite round of ${INTEGRATION_REVIEW} is not owed: ${errorMessage(error)}`,
    };
  }
};

/** The oldest owed lite review of a round: the integration review's code debt, else the bound plan or design round. Reads files only. */
export const owedLite = (session: string, fold: Fold): OwedLiteResult => {
  const code = owedCodeRound(session, fold);

  if (code.owed) {
    return code;
  }

  const { owed, warning } = owedLiteRound(session, fold);
  const bound = owed && boundArtifact(session, fold);
  const warnings = [code.warning, warning].filter((text) => text !== undefined);

  return {
    ...(owed && bound && { owed: { ...owed, kind: bound.kind } }),
    ...(warnings.length > 0 && { warning: warnings.join("; ") }),
  };
};

/** What one review kind supplies to the shared brief core. */
interface LiteCollected<Identity extends object, Counts extends object> {
  summary: string;
  subject: string;
  questions: readonly string[];
  /** Markdown input lines placed under the repository root line. */
  inputs: string;
  /** The checkout that relative reads and the consumer search resolve against; the caller root when unset. Git reads stay on the caller root, which shares the object store. */
  root?: string;
  excludes: readonly string[];
  withheld: readonly string[];
  /** Result fields naming the reviewed subject, such as `review` and `round`. */
  identity: Identity;
  counts: Counts;
  /** The commits that the brief shows and a code or sync note names. */
  commits?: readonly string[];
}

interface LiteCollector<Identity extends object, Counts extends object> {
  kind: LiteReviewKind;
  fold: Fold;
  noteKey: string;
  /** The governed hash a plan or design note records, so an edit after the review reopens the debt. */
  hash?: string;
  /** Writes the kind's sidecar files and the sectioned diff to `diffFile`, recording each path in `written` so a refusal removes it. */
  collect: (files: {
    base: string;
    diffFile: string;
    written: string[];
  }) => Promise<LiteCollected<Identity, Counts>>;
}

const PLAN_DESIGN_SUBJECT =
  "Judge each accepted fix to the artifact below against its finding's defect and governing requirement, not its proposed fix.";

const planDesignCollector = async (
  ctx: HandlerContext,
  target: string
): Promise<
  LiteCollector<
    { review: string; round: number },
    { citations: number; unresolved: number }
  >
> => {
  const root = canonical(ctx.manifest.repositoryRoot);
  const artifact = path.resolve(ctx.manifest.repositoryRoot, target);
  const kind = artifactKind(artifact);

  if (!isArtifactReviewKind(kind)) {
    throw new ToolError(
      1,
      "invalid-input",
      "fix-review-lite reviews a plan or design artifact only"
    );
  }

  // NOTE: selection by recorded artifactPath, not the bind, so a same-basename artifact or an unbound session never picks the wrong round.
  const review = reviewId(kind, artifact);
  const reviewDir = reviewDirectory(ctx.session, review);
  const round = latestArtifactRound(reviewDir, artifact);

  if (!round) {
    throw new ToolError(
      4,
      "nothing-to-review",
      `No completed review round reviewed ${artifact}`
    );
  }

  const fold = foldLedger(ctx.session);
  const questions = acceptedFixes(fold, review, round.findings);

  if (!questions.length) {
    throw new ToolError(
      4,
      "nothing-to-review",
      "No accepted finding in the reviewed round"
    );
  }

  const { specPath, specHash, specText, source } = briefSources(
    round,
    artifact
  );

  const snapshot = specSnapshotFile(round.dir);
  let specLine: string;

  if (artifactHash("spec", specText) === specHash) {
    specLine = `Governing spec: \`${specPath}\`.`;
  } else {
    const reviewed = readTextIfPresent(snapshot);
    specLine =
      reviewed !== null && artifactHash("spec", reviewed) === specHash
        ? `Governing spec: \`${specPath}\`, changed since the round. Reviewed spec text: \`${snapshot}\`.`
        : `Governing spec: \`${specPath}\`, changed since the round. The reviewed spec text is unavailable.`;
  }

  const listing = await listFiles(ctx.deps, root);
  const scope = packetScope(root, ctx.session);
  const inputFile = reviewerInputPath(reviewDir, round.number);

  const noteKey = liteNoteKey(
    review,
    round.number,
    nextLiteOrdinal(fold, review, round.number)
  );

  return {
    kind,
    fold,
    noteKey,
    hash: artifactHash(kind, source),
    collect: async ({ base, diffFile, written }) => {
      const governedFile = `${base}.governed.md`;

      fs.writeFileSync(governedFile, governedText(source));
      written.push(governedFile);

      const diff = await inputDiff(ctx.deps, root, inputFile, governedFile);

      if (!diff.ok) {
        throw new ToolError(2, "fault", diff.reason);
      }

      if (!diff.changed) {
        throw new ToolError(4, "nothing-to-review", NO_CHANGE);
      }

      fs.writeFileSync(diffFile, diff.stdout);
      written.push(diffFile);

      const citations = resolveCitations({
        root,
        diff: diff.stdout,
        listing,
        scope,
        planned: kind === "plan" ? plannedNewPaths(source) : new Set<string>(),
      });

      const { kept, unresolved } = citations;
      const scan = sensitiveScan(root, listing, scope, citations.unrenderable);
      const withheld = [...citations.withheld, ...scan.withheld];

      return {
        summary: `fix-review-lite brief ${review} round ${round.number}: ${questions.length} accepted, ${kept.length} citations, ${unresolved.length} unresolved, ${withheld.length} withheld`,
        subject: PLAN_DESIGN_SUBJECT,
        questions,
        inputs: [
          `- Diff from the reviewed round input to the current text: \`${safeText(diffFile)}\`.`,
          `- Artifact, read whole: \`${safeText(artifact)}\`.`,
          `- ${safeText(specLine)}`,
          "- Citations from the diff's added lines. Read each with its enclosing section or symbol:",
          "",
          list(kept),
          ...(unresolved.length
            ? [
                "",
                "- Unresolved citations. You may read their listed matches:",
                "",
                list(unresolved),
              ]
            : []),
        ].join("\n"),
        excludes: scan.excludes,
        withheld,
        identity: { review, round: round.number },
        counts: { citations: kept.length, unresolved: unresolved.length },
      };
    },
  };
};

// SECTION: shared Git collector reads

// A path in a Markdown line or section title stays on one line and holds no backtick.
const displayPath = (rel: string) =>
  rel
    .replaceAll("\r", String.raw`\r`)
    .replaceAll("\n", String.raw`\n`)
    .replaceAll("`", "%60");

/** The integration checkout, where integrated work lives before delivery; the caller root when no checkout is open. */
const integrationRoot = (ctx: HandlerContext, fold: Fold) =>
  canonical(
    integrationCheckout(ctx.session, fold) ?? ctx.manifest.repositoryRoot
  );

/** The Git reads of one lite brief: each runs from the repository root without an optional lock. */
const gitReads = (ctx: HandlerContext) => {
  const root = canonical(ctx.manifest.repositoryRoot);
  const env = readOnlyEnv();

  return {
    read: async (args: string[]) => await gitRaw(ctx.deps, root, args, env),
    // The paths that a range changes, so a deleted or renamed path counts on both sides.
    changedBetween: async (from: string, to: string) =>
      await gitPaths(
        ctx.deps,
        root,
        ["diff", "--name-only", "--no-renames", "-z", from, to],
        env
      ),
  };
};

/** Scans the listing of `root` and the changed paths for sensitive ones; `root` is the checkout the reader searches, so the scan covers every path the reader can reach. A flagged path drops out of every section through its exclude and comes back as withheld, so no range prints its content. The session scope stays repository-relative, so it follows the caller root. */
const scanChanged = async (
  ctx: HandlerContext,
  root: string,
  changed: readonly string[]
) => {
  const listing = await listFiles(ctx.deps, root);

  const scan = sensitiveScan(
    root,
    [...new Set([...listing, ...changed])],
    packetScope(canonical(ctx.manifest.repositoryRoot), ctx.session),
    new Set()
  );

  const excluded = new Set(scan.excludes);

  return {
    excludes: scan.excludes,
    excluded,
    withheld: changed.flatMap((file) =>
      excluded.has(file)
        ? [safeText(`- \`${displayPath(file)}\`: sensitive`)]
        : []
    ),
  };
};

interface DiffRange {
  title: string;
  from: string;
  to: string;
  pathspec: string;
}

/** One labelled `git diff` section per range, each with every excluded path as an exclude pathspec. */
const diffSections = async (
  read: (args: string[]) => Promise<string>,
  ranges: readonly DiffRange[],
  excludes: readonly string[]
) => {
  const sections: string[] = [];

  for (const { title, from, to, pathspec } of ranges) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- sequential Git reads keep the process count bounded.
    const diff = await read([
      "diff",
      "--no-color",
      "--no-ext-diff",
      "--no-textconv",
      "--no-renames",
      from,
      to,
      "--",
      pathspec,
      ...excludes.map(excludeSpec),
    ]);

    sections.push(`=== ${title} ===\n${diff || "(no change)\n"}`);
  }

  return sections.join("\n");
};

// SECTION: fix questions

/** The findings of a saved round; none when its file is missing or malformed. */
const roundFindings = (session: string, review: string, round: number) => {
  const saved = readStored(
    reviewFindingsFile(
      reviewRoundDirectory(reviewDirectory(session, review), round)
    )
  );

  return saved.state === "ok" && isFindingsFile(saved.value)
    ? saved.value.findings
    : [];
};

const oneLine = (text: string) => safeText(text.replaceAll(/[\r\n]+/gu, " "));

/** The issues of one verification cycle whose latest ruling accepts them, with its rationale. */
const acceptedIssues = (fold: Fold, cycle: number) => {
  const latestRulings = new Map<string, LedgerRecord>();

  for (const row of fold.records) {
    const subject: unknown = row.data["subject"];

    if (
      row.seq > openingSeq(fold) &&
      row.kind === "ruling" &&
      Number(VERIFICATION_SUBJECT.parse(subject)?.["cycle"]) === cycle
    ) {
      latestRulings.set(textValue(subject), row);
    }
  }

  return [...latestRulings].flatMap(([subject, row]) =>
    row.data["ruling"] === "accepted"
      ? [`- ${subject}: ${oneLine(textValue(row.data["rationale"]))}`]
      : []
  );
};

/** The questions on the fix commits that a brief shows, and the input lines they need: the findings the commits name, the accepted issues of the current verification cycle with its report files, and the reason of each plain fix. */
const fixQuestions = (session: string, fold: Fold, fixes: readonly Fix[]) => {
  const named = new Set(fixes.flatMap((fix) => fix.findings));

  // A finding ID `R<n>-F<nnn>` names the round that holds it.
  const rounds = new Set(
    [...named].map((id) => Number(id.slice(1, id.indexOf("-"))))
  );

  const findings = acceptedFixes(
    fold,
    INTEGRATION_REVIEW,
    [...rounds].flatMap((round) =>
      roundFindings(session, INTEGRATION_REVIEW, round).filter((finding) =>
        named.has(finding.id)
      )
    )
  );

  const cycle = currentVerificationCycle(fold);
  const issues = cycle === undefined ? [] : acceptedIssues(fold, cycle);
  const folder = cycle === undefined ? "" : cycleRel(cycle);

  const reports =
    issues.length > 0
      ? cycleFiles(path.join(session, folder), "report").map(
          (name) => `\`${safeText(path.join(session, folder, name))}\``
        )
      : [];

  return {
    questions: [
      ...findings,
      ...issues,
      ...fixes.flatMap((fix) =>
        fix.plain
          ? [`- Plain fix \`${fix.commit}\`: ${oneLine(fix.reason)}`]
          : []
      ),
    ],
    inputs:
      reports.length > 0
        ? [`- Verification reports of cycle ${cycle}: ${reports.join(", ")}.`]
        : [],
  };
};

// SECTION: sync collector

type SyncDebt = NonNullable<ReturnType<typeof owedSyncReview>>;

const SYNC_SUBJECT =
  "Judge the sync merge below. For each hand-resolved path, compare each parent's diff against the merge base with the merged file, and report a side change that the merge lost or altered as a contradiction. Judge each repair commit's diff against the merged content.";

const REPAIR_SUBJECT =
  "Judge each repair commit below against the merged content that it repairs.";

const NO_FINDINGS = "- None: a sync merge has no accepted findings.";

/** Reads every Git range of one owed sync review. */
const readSyncRanges = async (
  ctx: HandlerContext,
  fold: Fold,
  owed: SyncDebt
) => {
  const { read, changedBetween } = gitReads(ctx);
  const root = integrationRoot(ctx, fold);
  const parents = await read(["rev-list", "--parents", "-n", "1", owed.merge]);
  const [, first, second] = parents.trim().split(" ");

  // A sync that the integration already held records its head, which has at most one parent and so no sides to compare.
  const mergeBase =
    first !== undefined && second !== undefined
      ? await read(["merge-base", first, second])
      : "";

  const sides =
    first !== undefined && second !== undefined
      ? { first, second, base: mergeBase.trim() }
      : undefined;

  const repairPaths = new Set<string>();

  for (const commit of owed.repairs) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- sequential Git reads keep the process count bounded.
    for (const file of await changedBetween(`${commit}^`, commit)) {
      repairPaths.add(file);
    }
  }

  const scan = await scanChanged(ctx, root, [
    ...new Set([...owed.paths, ...repairPaths]),
  ]);

  const shown = owed.paths.filter((file) => !scan.excluded.has(file));

  const ranges: DiffRange[] = [
    ...(sides
      ? shown.flatMap((file) =>
          [
            { label: `parent 1 ${sides.first}`, commit: sides.first },
            { label: `parent 2 ${sides.second}`, commit: sides.second },
            { label: `the merge ${owed.merge}`, commit: owed.merge },
          ].map(({ label, commit }) => ({
            title: `${displayPath(file)}: merge base ${sides.base} to ${label}`,
            from: sides.base,
            to: commit,
            pathspec: `:(literal)${file}`,
          }))
        )
      : []),
    ...owed.repairs.map((commit) => ({
      title: `repair ${commit} against its first parent`,
      from: `${commit}^`,
      to: commit,
      pathspec: ".",
    })),
  ];

  return {
    diff: await diffSections(read, ranges, scan.excludes),
    root,
    sides,
    shown,
    withheld: scan.withheld,
    excludes: scan.excludes,
  };
};

const syncCollector = (
  ctx: HandlerContext,
  fold: Fold,
  owed: SyncDebt
): LiteCollector<{ merge: string }, { [key: string]: never }> => {
  const prefix = syncReviewKeyPrefix(owed.merge);

  const repairs = fold.records
    .filter(
      (row) =>
        isPhase(row, "integrate", "fix") &&
        owed.repairs.includes(textValue(row.data["commit"]))
    )
    .map((row) => fixOf(row));

  return {
    kind: "sync",
    fold,
    noteKey: `${prefix}${nextNoteOrdinal(fold.records, prefix)}`,
    collect: async ({ diffFile, written }) => {
      const ranges = await readSyncRanges(ctx, fold, owed).catch(
        (error: unknown) => {
          throw new ToolError(
            1,
            "invalid-input",
            `Cannot read sync merge ${owed.merge}: ${errorMessage(error)}`
          );
        }
      );

      fs.writeFileSync(diffFile, ranges.diff);
      written.push(diffFile);

      const { sides, shown, withheld } = ranges;

      const asked =
        repairs.length > 0
          ? fixQuestions(ctx.session, fold, repairs)
          : { questions: [NO_FINDINGS], inputs: [] };

      return {
        summary: `fix-review-lite brief sync ${owed.merge}: ${shown.length} paths, ${owed.repairs.length} repairs, ${withheld.length} withheld`,
        subject: sides && shown.length > 0 ? SYNC_SUBJECT : REPAIR_SUBJECT,
        questions: asked.questions,
        root: ranges.root,
        inputs: [
          `- Diff sections, one per range: \`${safeText(diffFile)}\`.`,
          sides
            ? `- Sync merge \`${owed.merge}\`; first parent \`${sides.first}\`; second parent \`${sides.second}\`; merge base \`${sides.base}\`.`
            : `- Sync merge \`${owed.merge}\`. It has no second parent: the integration already held the caller commit.`,
          `- Read a merged file with \`git show ${owed.merge}:<path>\`.`,
          "- Hand-resolved paths:",
          "",
          list(shown.map((file) => `- \`${safeText(displayPath(file))}\``)),
          "",
          "- Repair commits, oldest first:",
          "",
          list(owed.repairs.map((commit) => `- \`${commit}\``)),
          ...asked.inputs,
        ].join("\n"),
        // The merge stays out once a note covers it or it resolved no path by hand.
        commits: [
          ...(owed.paths.length > 0 ? [owed.merge] : []),
          ...owed.repairs,
        ],
        excludes: ranges.excludes,
        withheld,
        identity: { merge: owed.merge },
        counts: {},
      };
    },
  };
};

// SECTION: code collector

/** A reviewed code round: the integration review's, or a worktree review's. */
interface CodeSelection {
  review: string;
  round: number;
  /** The `startSeq` of the review's reviewed round. */
  reviewedSeq: number;
}

const CODE_SUBJECT =
  "Judge each accepted fix to the code below against its finding's defect and governing requirement, not its proposed fix. The diff holds only the edits made after the review.";

const FIX_SUBJECT =
  "Judge each fix commit below against what asked for it, not against a proposed fix: an accepted finding's defect and governing requirement, an accepted verification issue's ruling, or a plain fix's stated reason. The diff holds only the edits made after the review.";

const NO_ACCEPTED = "- None: no accepted finding names these fixes.";

/** Reads the Git ranges of one reviewed code round: the owed fix commits of the integration review (every fix after the reviewed round when none is owed), or the working tree against the round's reviewed snapshot. */
const readCodeRanges = async (
  ctx: HandlerContext,
  fold: Fold,
  selection: CodeSelection
) => {
  const { review, round } = selection;

  const saved = readRound(
    reviewRoundDirectory(reviewDirectory(ctx.session, review), round)
  );

  if (saved === null) {
    throw new Error("the round file is missing");
  }

  const { read, changedBetween } = gitReads(ctx);
  const integration = review === INTEGRATION_REVIEW;
  const recorded = integration ? codeFixes(fold, selection.reviewedSeq) : [];
  const covered = liteCoveredCommits(fold);
  const owed = recorded.filter((fix) => !covered.has(fix.commit));
  const fixes = owed.length > 0 ? owed : recorded;
  const reviewedHead = headOf(saved.target);
  let ranges: DiffRange[];

  if (integration) {
    ranges = fixes.map(({ commit }) => ({
      title: `fix ${commit} against its first parent`,
      from: `${commit}^`,
      to: commit,
      pathspec: ".",
    }));
  } else {
    if (reviewedHead === undefined) {
      throw new Error("the round records no reviewed snapshot");
    }

    const snapshot = await worktreeSnapshot(
      ctx.deps,
      canonical(ctx.manifest.repositoryRoot),
      ctx.session
    );

    ranges = [
      {
        title: `working tree against reviewed snapshot ${reviewedHead}`,
        from: reviewedHead,
        to: snapshot.head,
        pathspec: ".",
      },
    ];
  }

  const changed = new Set<string>();

  for (const { from, to } of ranges) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- sequential Git reads keep the process count bounded.
    for (const file of await changedBetween(from, to)) {
      changed.add(file);
    }
  }

  const root = integration
    ? integrationRoot(ctx, fold)
    : canonical(ctx.manifest.repositoryRoot);

  const scan = await scanChanged(ctx, root, [...changed]);

  return {
    diff: await diffSections(read, ranges, scan.excludes),
    specPath: saved.spec.path,
    fixes,
    reviewedHead,
    root,
    changed: changed.size,
    withheld: scan.withheld,
    excludes: scan.excludes,
  };
};

const codeCollector = (
  ctx: HandlerContext,
  fold: Fold,
  selection: CodeSelection
): LiteCollector<
  { review: string; round: number },
  { [key: string]: never }
> => {
  const { review, round } = selection;

  return {
    kind: "code",
    fold,
    noteKey: liteNoteKey(review, round, nextLiteOrdinal(fold, review, round)),
    collect: async ({ diffFile, written }) => {
      const ranges = await readCodeRanges(ctx, fold, selection).catch(
        (error: unknown) => {
          throw new ToolError(
            1,
            "invalid-input",
            `Cannot read code review ${review} round ${round}: ${errorMessage(error)}`
          );
        }
      );

      const { fixes, reviewedHead } = ranges;

      if (review === INTEGRATION_REVIEW && fixes.length === 0) {
        throw new ToolError(
          4,
          "nothing-to-review",
          `No fix commit is recorded after round ${round} of ${review}`
        );
      }

      if (ranges.changed === 0) {
        throw new ToolError(
          4,
          "nothing-to-review",
          "No change since the reviewed snapshot"
        );
      }

      fs.writeFileSync(diffFile, ranges.diff);
      written.push(diffFile);

      // A worktree review records no fix commit, so it asks about every accepted finding of its round.
      const integration = review === INTEGRATION_REVIEW;

      const asked = integration
        ? fixQuestions(ctx.session, fold, fixes)
        : {
            questions: acceptedFixes(
              fold,
              review,
              roundFindings(ctx.session, review, round)
            ),
            inputs: [],
          };

      return {
        summary: `fix-review-lite brief ${review} round ${round}: ${asked.questions.length} ${integration ? "questions" : "accepted"}, ${ranges.withheld.length} withheld`,
        subject: integration ? FIX_SUBJECT : CODE_SUBJECT,
        questions: asked.questions.length > 0 ? asked.questions : [NO_ACCEPTED],
        root: ranges.root,
        inputs: [
          `- Diff sections, one per range: \`${safeText(diffFile)}\`.`,
          ...(integration
            ? [
                "- Fix commits after the reviewed round, oldest first:",
                "",
                list(fixes.map(({ commit }) => `- \`${commit}\``)),
                "",
                "- Read a fixed file with `git show <commit>:<path>`.",
              ]
            : [
                `- Reviewed snapshot \`${reviewedHead}\`. The diff runs from it to the working tree, new files included; read a changed file in the working tree.`,
              ]),
          `- Governing spec: \`${safeText(ranges.specPath)}\`.`,
          ...asked.inputs,
        ].join("\n"),
        excludes: ranges.excludes,
        withheld: ranges.withheld,
        identity: { review, round },
        counts: {},
        commits: fixes.map(({ commit }) => commit),
      };
    },
  };
};

/** The quality-bar lines and grounding rules every lite brief carries, as template slots; a plan or design brief adds the line that sets its altitude, which a code or sync brief has no use for. */
const barSlots = (ctx: HandlerContext, kind: LiteReviewKind) => {
  const grounding = artifactSections(
    fs.readFileSync(
      path.join(templatesDir(ctx.deps.skillRoot), "review-severity.md"),
      "utf-8"
    )
  ).get("grounding");

  if (grounding === undefined) {
    throw new ToolError(2, "fault", "Review severity has no grounding section");
  }

  return {
    fixBar: briefBarBullet(ctx.deps.skillRoot, "fix-bar"),
    proportionality: briefBarBullet(ctx.deps.skillRoot, "proportionality"),
    grounding,
    evidence: briefBarBullet(ctx.deps.skillRoot, "evidence"),
    altitude:
      kind === "plan" || kind === "design"
        ? `\n${briefBarBullet(ctx.deps.skillRoot, kind)}`
        : "",
  };
};

/** Renders one lite brief from a kind's collector: the shared bars, reading bound, reply limit and note skeleton wrap what the collector gathers. */
const renderLiteBrief = async <Identity extends object, Counts extends object>(
  ctx: HandlerContext,
  collector: LiteCollector<Identity, Counts>
) => {
  // An invalid config refuses before the first write, so no brief directory, governed text, diff or launch exists.
  const { host, utility: entry, launch, warnings } = resolveHost(ctx);

  const directory = prepareBriefDirectory(ctx.session);
  const briefFile = nextBriefPath(directory, "fix-review-lite");
  const base = briefFile.slice(0, -".md".length);
  const diffFile = `${base}.diff`;
  const written: string[] = [];

  try {
    const collected = await collector.collect({ base, diffFile, written });

    const template = fs.readFileSync(
      path.join(templatesDir(ctx.deps.skillRoot), "fix-review-lite-brief.md"),
      "utf-8"
    );

    const slots = {
      ...barSlots(ctx, collector.kind),
      subject: collected.subject,
      questions: collected.questions.join("\n"),
      repositoryRoot: safeText(
        collected.root ?? canonical(ctx.manifest.repositoryRoot)
      ),
      inputs: collected.inputs,
      // The block stays out when no path is withheld, so the brief names no empty list.
      withheld: collected.withheld.length
        ? `\n\n- Withheld paths. Never read them, even as a search hit:\n\n${list(collected.withheld)}`
        : "",
      consumerSearch: consumerSearchText(collected.excludes),
      replyLimit: DEFAULT_RESEARCH_REPLY_LIMIT.toLocaleString("en-US"),
    };

    const text = renderTemplate("fix-review-lite", template, { slots });
    writeBrief(ctx, briefFile, "utility", text);

    const noteSkeleton = liteNoteSkeleton(
      collector.kind,
      collector.noteKey,
      collector.hash,
      collected.commits
    );

    const value = {
      briefPath: briefFile,
      bytes: Buffer.byteLength(text),
      ...collected.identity,
      noteKey: collector.noteKey,
      noteSkeleton,
      diffPath: diffFile,
      ...collected.counts,
      withheld: collected.withheld.length,
      contextLimit: entry ? entry.contextLimit : null,
      ...launch,
      ...(warnings.length > 0 && { warnings }),
    };

    return {
      ok: true,
      exit: 0,
      value,
      summary: briefSummary(
        collected.summary,
        host,
        launch,
        briefFile,
        value.bytes,
        `; skeleton ${JSON.stringify(noteSkeleton)}${warningCount(warnings)}`
      ),
      postFold: collector.fold,
    };
  } catch (error) {
    for (const file of written) {
      fs.rmSync(file, { force: true });
    }

    throw error;
  }
};

/** Renders the brief of one plan or design artifact. */
export const renderFixReviewLiteBrief = async (ctx: HandlerContext) => {
  const [target] = ctx.args;

  if (ctx.args.length !== 1 || target === undefined) {
    throw new ToolError(
      1,
      "invalid-input",
      "One plan or design artifact path is required"
    );
  }

  return await renderLiteBrief(ctx, await planDesignCollector(ctx, target));
};

/** The oldest owed lite review: a sync review, else the code, plan or design review that `owedLite` names. Reads files only, so a refusal writes nothing. */
const owedReview = (ctx: HandlerContext, fold: Fold) => {
  const reviewedSeq = reviewedSeqOf(ctx.session, fold);

  if (
    integrationRecord(fold) !== undefined &&
    !integrationClosed(fold) &&
    syncedRecords(fold).length > 0
  ) {
    const read = boundPlan(fold, ctx.manifest.repositoryRoot);

    if (read.state === "unreadable") {
      throw new ToolError(
        1,
        "invalid-input",
        `Cannot read bound plan ${read.path}: ${errorMessage(read.error)}`
      );
    }

    if (read.state !== "ok") {
      throw new ToolError(4, "lint-errors", read.reason);
    }

    const owed = owedSyncReview(fold, generatedPaths(read.plan), reviewedSeq);

    if (owed) {
      return { kind: "sync", owed } as const;
    }
  }

  const { owed, warning } = owedLite(ctx.session, fold);
  const bound = boundArtifact(ctx.session, fold);

  if (!owed) {
    throw new ToolError(
      4,
      "nothing-to-review",
      warning ?? "No lite review is owed"
    );
  }

  if (owed.kind === "code") {
    return {
      kind: "code",
      selection: { review: owed.review, round: owed.round, reviewedSeq },
    } as const;
  }

  if (bound === undefined) {
    throw new ToolError(4, "nothing-to-review", "No lite review is owed");
  }

  return { kind: bound.kind, artifact: bound.artifact } as const;
};

// A review ID holds no path separator, so it names one review directory of the session.
const CODE_REVIEW_ID = /^code-[A-Za-z0-9._-]+$/u;

/** The reviewed round of a code review ID that a lite brief can check: the integration review, or a worktree review, which is the only Git target whose reviewed snapshot a working-tree diff can start from. */
const selectCodeReview = (
  ctx: HandlerContext,
  fold: Fold,
  review: string
): CodeSelection => {
  let reviewed: ReturnType<typeof reviewedRound>;
  let base: string | undefined;

  try {
    reviewed = reviewedRound(
      completedReviewRounds(ctx.session, {
        review,
        applies: roundApplies(ctx.session, fold, review),
      })
    );

    const target =
      reviewed &&
      readRound(
        reviewRoundDirectory(
          reviewDirectory(ctx.session, review),
          reviewed.round
        )
      )?.target;

    base = target === undefined || target === null ? undefined : baseOf(target);
  } catch (error) {
    throw new ToolError(
      1,
      "invalid-input",
      `Cannot read code review ${review}: ${errorMessage(error)}`
    );
  }

  if (!reviewed) {
    throw new ToolError(
      4,
      "nothing-to-review",
      `No round of ${review} has finished`
    );
  }

  // NOTE: a worktree round records HEAD at review as the base of its ID series; matching the whole ID keeps a revision review of a branch named `worktree-*` out.
  if (
    review !== INTEGRATION_REVIEW &&
    (base === undefined || reviewId("code", "worktree", `@${base}`) !== review)
  ) {
    throw new ToolError(
      1,
      "invalid-input",
      `Review ${review} is no integration or worktree review: its round head is a history commit, so a diff against it cannot hold only the fixes`
    );
  }

  return { review, round: reviewed.round, reviewedSeq: reviewed.startSeq };
};

/** Records a tool-minted skip note for the owed plan or design round when only the skippable text changed since its input. The comparison runs under the lock on the locked fold, so nothing is written on a refusal, and it never resolves a host. */
const skipLiteReview = async (ctx: HandlerContext, target?: string) => {
  const { reason } = ctx.values;

  if (
    typeof reason !== "string" ||
    reason.trim() === "" ||
    /[\r\n\u2028\u2029]/u.test(reason)
  ) {
    throw new ToolError(
      1,
      "invalid-input",
      "--skip needs --reason with a non-blank one-line text"
    );
  }

  return await withLedger(ctx.session, ctx.deps, async ({ fold, append }) => {
    const bound = boundArtifact(ctx.session, fold);

    if (
      target !== undefined &&
      canonical(path.resolve(ctx.manifest.repositoryRoot, target)) !==
        (bound && canonical(bound.artifact))
    ) {
      throw new ToolError(
        1,
        "invalid-input",
        "--skip applies to the bound plan or design only, not a code review or another artifact"
      );
    }

    const { owed, warning } = owedLiteRound(ctx.session, fold);

    if (!owed || bound === undefined) {
      throw new ToolError(
        4,
        "nothing-to-review",
        warning ?? "No plan or design lite review is owed"
      );
    }

    const input = readTextIfPresent(
      reviewerInputPath(reviewDirectory(ctx.session, owed.review), owed.round)
    );

    const source = readTextIfPresent(bound.artifact);

    if (input === null || source === null) {
      throw new ToolError(
        1,
        "invalid-input",
        `Cannot read the round input or artifact of ${owed.review}`
      );
    }

    const changed = skipBlockers(bound.kind, input, governedText(source));

    if (changed.length > 0) {
      throw new ToolError(
        4,
        "review-required",
        `Changes outside the skippable text need a lite review: ${changed.join(", ")}`
      );
    }

    const noteKey = liteNoteKey(
      owed.review,
      owed.round,
      nextLiteOrdinal(fold, owed.review, owed.round)
    );

    const hash = artifactHash(bound.kind, source);

    const { seq } = await append({
      kind: "note",
      by: "tool",
      key: noteKey,
      data: { text: `mode=skipped; hash=${hash}; reason=${reason.trim()}` },
    });

    return {
      ok: true,
      exit: 0,
      value: { skipped: true, ...owed, noteKey, hash, seq },
      summary: `fix-review-lite skipped for ${owed.review} round ${owed.round}: note ${noteKey}`,
      postFold: fold,
    };
  });
};

export const renderLiteReview = async (ctx: HandlerContext) => {
  if (ctx.args.length > 1) {
    throw new ToolError(
      1,
      "invalid-input",
      "At most one plan or design artifact path or code review ID is accepted"
    );
  }

  const [target] = ctx.args;

  if (ctx.values["skip"] === true) {
    return await skipLiteReview(ctx, target);
  }

  if (ctx.values["reason"] !== undefined) {
    throw new ToolError(1, "invalid-input", "--reason is only for --skip");
  }

  if (target === undefined) {
    const fold = foldLedger(ctx.session);
    const owed = owedReview(ctx, fold);

    if (owed.kind === "sync") {
      return await renderLiteBrief(ctx, syncCollector(ctx, fold, owed.owed));
    }

    if (owed.kind === "code") {
      return await renderLiteBrief(
        ctx,
        codeCollector(ctx, fold, owed.selection)
      );
    }

    return await renderLiteBrief(
      ctx,
      await planDesignCollector(ctx, owed.artifact)
    );
  }

  if (
    !isArtifactReviewKind(artifactKind(target)) &&
    CODE_REVIEW_ID.test(target)
  ) {
    const fold = foldLedger(ctx.session);

    return await renderLiteBrief(
      ctx,
      codeCollector(ctx, fold, selectCodeReview(ctx, fold, target))
    );
  }

  return await renderFixReviewLiteBrief(ctx);
};
