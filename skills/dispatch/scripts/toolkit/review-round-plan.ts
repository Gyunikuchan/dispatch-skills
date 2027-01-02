import fs from "node:fs";
import path from "node:path";

import { writeAtomic, writeJsonAtomic } from "../lib/node-fs-ext.ts";
import { ToolError } from "../lib/tool-error.ts";
import type { RosterSlot } from "../policy/roster.ts";
import { rejectionRequest } from "./confirmations.ts";
import { canonical } from "./contained-path.ts";
import { governedText } from "./domain/document-lint.ts";
import { INTEGRATION_REVIEW, isArtifactReviewKind } from "./domain/ids.ts";
import { changedHeadings } from "./domain/markdown-structure.ts";
import { acceptedFindings, effectiveSeverity } from "./domain/severity.ts";
import { diffPaths, inputDiff } from "./git.ts";
import { openFollowUp } from "./integration-state.ts";
import { assertLintClean } from "./lint.ts";
import { present } from "./narrow.ts";
import { binding } from "./records.ts";
import { writeReviewerInput, writeRoundSnapshots } from "./review-capture.ts";
import type { Capture } from "./review-capture.ts";
import { carryCheckoutBaseline } from "./review-checkout.ts";
import { plannedNewPaths, reviewerLookups } from "./review-lookups.ts";
import { diffPacket } from "./review-packet.ts";
import { noReviewer } from "./review-round-admit.ts";
import {
  captureTarget,
  rulingRows,
  rulingSnapshot,
} from "./review-round-view.ts";
import type { ReviewRoundEnv, RoundView } from "./review-round-view.ts";
import {
  headOf,
  label,
  isWholeTargetRound,
  latestReview,
  readRound,
  reviewGenerationDirectory,
  reviewPacketFile,
  reviewerInputPath,
  reviewRoundDirectory,
  roundMoved,
  sameReviewCapture,
  targetSnapshotFile,
} from "./review-state.ts";
import type { Round, RoundMode } from "./review-state.ts";

export interface RoundPlan {
  round: Round;
  warnings: string[];
  /** The open coverage slots that this call left out as dead. */
  skipped: readonly string[];
  lintWarnings: string[];
}

interface Staffing {
  targets: readonly RosterSlot[];
  mode: Exclude<RoundMode, "confirmation">;
  coverage?: "open" | "full";
  /** Open coverage slots left out because a launch would only fail them. */
  skipped?: readonly string[];
}

const UNCHANGED_TARGET =
  "none; the target is unchanged since the previous round.";

const UNCHANGED_TEXT =
  "none; the governed text is unchanged since the previous round.";

// SECTION: Roster replacement

const savedSlot = (view: RoundView, round: Round | null, name: string) =>
  [
    ...view.earlier.flatMap((value) => value.metadata.roster),
    ...(round?.roster ?? []),
  ].find((slot) => slot.slot === name);

const acceptedSeverities = (view: RoundView) =>
  acceptedFindings(
    rulingRows(view.env),
    view.env.review,
    latestReview(view.earlier)?.findings ?? []
  ).map(({ finding, history }) => effectiveSeverity(finding, history));

/** Whether the latest review accepted a finding that needs the full roster again. */
const isDecisive = (view: RoundView) => {
  const accepted = acceptedSeverities(view);
  const reviewed = latestReview(view.earlier)?.metadata.round ?? 0;

  return (
    accepted.includes("MUST") ||
    (accepted.includes("SHOULD") && reviewed < view.cap1)
  );
};

/** A rerun decision repeats every logical slot of the round that it names, once. */
const rerunSlots = (view: RoundView) => {
  const logical =
    latestReview(view.earlier)?.metadata.roster.filter(
      (slot) => !slot.reserve
    ) ?? [];

  if (logical.length) {
    return logical;
  }

  // An all-failed round has no findings, so only its round.json names the roster to rerun.
  const failedRound = readRound(
    reviewRoundDirectory(view.env.directory, view.n - 1)
  );

  return failedRound?.roster.filter((slot) => !slot.reserve) ?? [];
};

const optionalMark = (
  { admitted, n }: RoundView,
  saved: Round | null
): Round["optional"] => {
  if (saved) {
    return saved.optional;
  }

  if (admitted.state !== "optional") {
    return undefined;
  }

  return n > admitted.ceiling ? "past-ceiling" : "in-ceiling";
};

// A pending rejection sets its own scope, so it never counts as unchanged here.
const unchangedTarget = (
  { env: { directory, cache }, n }: RoundView,
  captured: Capture
) => {
  if (n === 1 || cache.rejections().some(({ state }) => state === "pending")) {
    return false;
  }

  const previous = readRound(reviewRoundDirectory(directory, n - 1));

  return previous !== null && sameReviewCapture(previous, captured);
};

/** Whether no finished round has read the commits that the open follow-up included. */
const readsIncludedFirst = ({ env: { cache, review }, earlier }: RoundView) => {
  if (review !== INTEGRATION_REVIEW) {
    return false;
  }

  const open = openFollowUp(cache.fold());

  return (
    open !== undefined &&
    open.data.included.length > 0 &&
    earlier.every(({ metadata }) => (metadata.startSeq ?? 0) < open.seq)
  );
};

const staffing = (
  view: RoundView,
  round: Round | null,
  captured: Capture
): Staffing => {
  const { pins, roster } = view.env;
  const { n, rerun, coverageSlots } = view;
  const optional = optionalMark(view, round) !== undefined;
  const unchanged = unchangedTarget(view, captured);
  const fresh = readsIncludedFirst(view);

  const mode =
    n === 1 || fresh || rerun || optional || unchanged ? "full" : "rereview";

  // The whole-target full roster of an optional round also covers a rerun and every open slot.
  if (pins || optional) {
    return { targets: roster.targets, mode };
  }

  const previous = latestReview(view.earlier);
  const repeated = rerun && !fresh ? rerunSlots(view) : [];

  if (repeated.length) {
    return { targets: repeated, mode };
  }

  // Open coverage replaces the narrowed slot, and a decisive finding keeps the full roster; both run at whole-target scope. A slot that only fails at launch replaces nothing, nor serves as the narrowed target.
  const { live: open, skipped } = coverageSlots;

  const target = previous?.metadata.roster.find(
    (slot) => !slot.reserve && !skipped.includes(slot.slot)
  );

  const narrowed = fresh || isDecisive(view) ? undefined : target;

  if (open.length && n > 1) {
    return {
      targets: narrowed
        ? open.flatMap((name) => {
            const slot = savedSlot(view, round, name);

            return slot ? [{ ...slot, reserve: false }] : [];
          })
        : roster.targets,
      mode: "coverage",
      coverage: narrowed ? "open" : "full",
      skipped,
    };
  }

  return narrowed && !unchanged
    ? { targets: [narrowed], mode: "narrowed", skipped }
    : { targets: roster.targets, mode, skipped };
};

// SECTION: Change since the last review

const acceptedSinceReview = (view: RoundView) => {
  const window = latestReview(view.earlier)?.metadata.startSeq;

  if (window === undefined) {
    return [];
  }

  return acceptedFindings(
    rulingRows(view.env),
    view.env.review,
    view.earlier.flatMap(({ findings }) => findings.findings),
    window
  ).map(({ finding }) => finding);
};

// NOTE: a failed diff never refuses the round; the diff only adds context, and every gate still holds without it.
const interRoundDiff = async (
  { env: { ctx, kind, directory }, n, dir }: RoundView,
  captured: Capture,
  mode: RoundMode
): Promise<{ text: string; patch?: string }> => {
  if (mode === "confirmation") {
    return { text: UNCHANGED_TARGET };
  }

  try {
    const previous = readRound(reviewRoundDirectory(directory, n - 1));

    if (!previous) {
      return { text: "unavailable." };
    }

    if (kind === "code") {
      return {
        text:
          label(previous.target) === label(captured.target)
            ? UNCHANGED_TARGET
            : `\`git diff ${label(previous.target)} ${label(captured.target)}\``,
      };
    }

    const before = reviewerInputPath(directory, n - 1);
    const after = reviewerInputPath(directory, n);

    if (!fs.existsSync(before) || !fs.existsSync(after)) {
      return { text: "unavailable." };
    }

    if (fs.readFileSync(before).equals(fs.readFileSync(after))) {
      return { text: UNCHANGED_TEXT };
    }

    const result = await inputDiff(ctx.deps, directory, before, after);

    if (!result.ok || !result.changed) {
      return { text: "unavailable." };
    }

    const file = path.resolve(dir, "inter-round.diff");
    fs.writeFileSync(file, result.stdout);

    return {
      text: `\`${file}\` (unified diff of the governed text)`,
      patch: result.stdout,
    };
  } catch {
    return { text: "unavailable." };
  }
};

// Code reads its captured range; a document reads the governed-text diff, which only round 2 and later have.
const saveDiffPacket = async (
  {
    env: {
      ctx: { deps, manifest, session },
    },
    previous,
    dir,
  }: RoundView,
  generation: number,
  captured: Capture,
  patch: string | undefined
): Promise<{ written: boolean; truncated: boolean; omitted: boolean }> => {
  const since = previous && headOf(previous.metadata.target);

  const { packet, truncated, omitted } = await diffPacket({
    deps,
    root: canonical(manifest.repositoryRoot),
    session,
    source:
      captured.kind === "document"
        ? { artifact: captured.artifactPath, patch }
        : {
            cwd: captured.cwd,
            ...captured.target,
            ...(since !== undefined && { since }),
          },
  });

  if (packet !== "") {
    writeAtomic(
      reviewPacketFile(reviewGenerationDirectory(dir, generation)),
      packet
    );

    return { written: true, truncated, omitted };
  }

  return { written: false, truncated: false, omitted: false };
};

// SECTION: Round mode and scope

// The reviewer reads this text, and references/review-coverage.md quotes its coverage form.
const REREVIEW_LABELS = {
  rereview: "full",
  narrowed: "narrowed",
  coverage: "coverage",
  confirmation: "confirmation-only",
} as const satisfies Record<Exclude<RoundMode, "full">, string>;

const changedSincePrevious = (
  { env: { directory }, n }: RoundView,
  captured: Capture,
  codePaths: readonly string[]
) => {
  if (captured.kind === "code") {
    return `changed paths: ${codePaths.join(", ")}`;
  }

  const snapshot = targetSnapshotFile(reviewRoundDirectory(directory, n - 1));

  const headings = fs.existsSync(snapshot)
    ? changedHeadings(
        governedText(fs.readFileSync(snapshot, "utf-8")),
        governedText(captured.source)
      )
    : [];

  return headings.length ? `changed: ${headings.join(", ")}` : "";
};

const scopeText = async (
  view: RoundView,
  mode: RoundMode,
  captured: Capture
) => {
  const {
    env: { ctx, kind },
    n,
    previous,
  } = view;

  const { target } = captured;

  const head =
    mode === "full"
      ? "Full review"
      : `Re-review round ${n} (${REREVIEW_LABELS[mode]})`;

  if (n === 1 && kind !== "code") {
    return head;
  }

  let changed: string;
  let comparison: string;

  if (isWholeTargetRound({ mode })) {
    changed = changedSincePrevious(
      view,
      captured,
      captured.kind === "code" ? captured.changed : []
    );
    comparison =
      typeof target === "string" ? target : `${target.base}..${target.head}`;
  } else {
    const from = label(present(previous, "the previous round").metadata.target);
    const to = label(target);
    comparison = `${from}..${to}`;

    changed =
      mode === "confirmation"
        ? ""
        : changedSincePrevious(
            view,
            captured,
            kind === "code"
              ? await diffPaths(ctx.deps, ctx.manifest.repositoryRoot, {
                  from,
                  to,
                })
              : []
          );
  }

  return `${head} — ${changed ? `${changed}; ` : ""}comparison: ${comparison}`;
};

// SECTION: Generation start

/** Refuses an unstaffed round; writes nothing. */
// oxlint-disable-next-line eslint/complexity -- the plan branches per confirmation state, spare, overrides and optional field.
const planGeneration = async (
  view: RoundView,
  saved: Round | null,
  captured: Capture
): Promise<Omit<RoundPlan, "lintWarnings">> => {
  const { ctx, level, roster, overrides, modelPlatform, cache } = view.env;
  const { admitted, n, cap1, previous, contextMapFile } = view;

  const staffed = staffing(view, saved, captured);
  const optional = optionalMark(view, saved);
  const { targets, coverage, skipped = [] } = staffed;

  const warnings = skipped.map((slot) => `${slot} skipped (dead-cli-breaker)`);

  const requests = cache
    .rejections()
    .filter((state) => state.state === "pending")
    .map((state) =>
      rejectionRequest({
        ...state.request,
        target: captured.target,
        spec: captured.spec,
      })
    );

  const confirmsOnly =
    !isWholeTargetRound(staffed) &&
    requests.length > 0 &&
    !acceptedSeverities(view).includes("MUST") &&
    previous !== undefined &&
    sameReviewCapture(previous.metadata, captured);

  const mode: RoundMode = confirmsOnly ? "confirmation" : staffed.mode;

  const savedSourceOf = (source: string) => {
    const slot = savedSlot(view, saved, source);

    if (!slot) {
      throw new ToolError(
        "review-confirmation-required",
        `Missing original reviewer slot ${source}`
      );
    }

    return slot;
  };

  const reviewers = confirmsOnly ? [] : [...targets];

  for (const source of requests.flatMap((request) => request.sourceSlots)) {
    if (!reviewers.some((slot) => slot.slot === source)) {
      reviewers.push({ ...savedSourceOf(source), reserve: false });
    }
  }

  // The reserve answers the failed slot's own prompt.
  const spare = roster.reserves.find(
    (reserve) => !reviewers.some((slot) => slot.slot === reserve.slot)
  );

  // The roster saved here also feeds `launchAs` and findings attribution, so one step grants every staffed slot.
  const slots = [...reviewers, ...(spare ? [spare] : [])].map((slot) => {
    const granted = { ...slot };

    if (overrides.effort !== undefined) {
      granted.effort = overrides.effort;
    }

    if (overrides.model !== undefined) {
      if (slot.platform === modelPlatform) {
        granted.models = [overrides.model];
      } else {
        warnings.push(
          `--model not applied to ${slot.slot}: it is not on ${String(modelPlatform)}`
        );
      }
    }

    return granted;
  });

  if (!slots.some((entry) => !entry.reserve)) {
    throw new ToolError("level-unapproved", noReviewer(view.env));
  }

  const contextMapPath =
    contextMapFile !== undefined && fs.existsSync(contextMapFile)
      ? contextMapFile
      : undefined;

  const round: Round = {
    round: n,
    generation: (saved?.generation ?? 0) + 1,
    cap: cap1,
    level,
    pins: ctx.values.pins ?? null,
    roster: slots,
    requests,
    rulingSnapshot: rulingSnapshot(view),
    mode,
    scope: await scopeText(view, mode, captured),
    startSeq: cache.fold().lastSeq,
    spec: captured.spec,
    target: captured.target,
    ...(contextMapPath !== undefined && { contextMapPath }),
    ...(captured.kind === "document"
      ? { artifactPath: captured.artifactPath }
      : captured.artifacts && { artifacts: captured.artifacts }),
    ...(roster.underfill && { underfill: roster.underfill }),
    ...(coverage && { coverage }),
    ...(admitted.coverage?.state === "readable" &&
      admitted.coverage.use && { coverageUse: admitted.coverage.use }),
    ...(optional && { optional }),
  };

  return { round, warnings, skipped };
};

/** Saves a planned round with the files its reviewers read, round.json last. */
const writeGeneration = async (
  view: RoundView,
  planned: Round,
  captured: Capture
) => {
  const { ctx, kind, review, directory, cache } = view.env;
  const { session, manifest, deps } = ctx;
  const { n, dir, roundFile } = view;
  const { generation, mode } = planned;
  const value = { ...planned };

  // The reviewer input is governed text only; artifactHash and review identity keep the original artifact.
  if (captured.kind === "document") {
    writeReviewerInput(directory, n, captured.source);
    writeRoundSnapshots(dir, captured);
  }

  fs.mkdirSync(reviewGenerationDirectory(dir, generation), {
    recursive: true,
  });

  const since = n > 1 ? await interRoundDiff(view, captured, mode) : undefined;

  const savedPacket =
    mode === "confirmation"
      ? { written: false, truncated: false, omitted: false }
      : await saveDiffPacket(view, generation, captured, since?.patch);

  if (since !== undefined) {
    const acceptedSince = acceptedSinceReview(view);

    const omitDiff =
      captured.kind === "document" &&
      mode !== "confirmation" &&
      savedPacket.written &&
      !savedPacket.omitted;

    value.interRound = {
      ...(!omitDiff && { diff: since.text }),
      accepted: acceptedSince.map(({ id, locus }) => ({ id, locus })),
      ...(mode !== "confirmation" &&
        (await reviewerLookups({
          ...(kind === "plan" &&
            captured.kind === "document" && {
              planned: plannedNewPaths(captured.source),
            }),
          deps,
          root: canonical(manifest.repositoryRoot),
          session,
          patch: since.patch,
          fold: cache.fold(),
          review,
          findings: acceptedSince,
        }))),
    };
  }

  cache.writeRound(() => {
    writeJsonAtomic(roundFile, value);
  });

  return value;
};

const assertLint = ({ kind, cache, artifact, ctx }: ReviewRoundEnv) => {
  if (!isArtifactReviewKind(kind)) {
    return [];
  }

  return assertLintClean(artifact, {
    repositoryRoot: ctx.manifest.repositoryRoot,
    binding: binding(cache.fold()),
  });
};

const supersede = async (
  view: RoundView,
  saved: Round,
  captured: Capture
): Promise<RoundPlan> => {
  const lintWarnings = assertLint(view.env);

  // A refused plan must leave the saved round and its pending findings as they are.
  const planned = await planGeneration(view, saved, captured);

  fs.rmSync(view.pendingFile, { force: true });

  // The carried baseline also lists the target's own change, which the orchestrator explains.
  carryCheckoutBaseline(view.dir, saved.generation);

  return {
    round: await writeGeneration(view, planned.round, captured),
    warnings: planned.warnings,
    skipped: planned.skipped,
    lintWarnings,
  };
};

/** Supersedes the round and refuses when the target or a ruling moved since it started; returns the capture that still matches. */
export const refuseIfMoved = async (
  view: RoundView,
  round: Round,
  phase: "fan-out" | "finalization",
  captured?: Capture
) => {
  const current = captured ?? (await captureTarget(view.env));

  if (roundMoved(round, current, rulingSnapshot(view))) {
    await supersede(view, round, current);
    throw new ToolError(
      "target-moved",
      `Review target or ruling moved during ${phase}`
    );
  }

  return current;
};

export const chooseRound = async (
  view: RoundView,
  saved: Round | null,
  current: Capture
): Promise<RoundPlan> => {
  const { overrides } = view.env;
  const hadPending = fs.existsSync(view.pendingFile);

  if (!saved) {
    const lintWarnings = hadPending ? [] : assertLint(view.env);
    const planned = await planGeneration(view, null, current);

    return {
      round: await writeGeneration(view, planned.round, current),
      warnings: planned.warnings,
      skipped: planned.skipped,
      lintWarnings,
    };
  }

  if (roundMoved(saved, current, rulingSnapshot(view))) {
    const superseded = await supersede(view, saved, current);

    if (hadPending) {
      throw new ToolError(
        "target-moved",
        "Review target moved during finalization"
      );
    }

    return superseded;
  }

  const ignored = [
    overrides.model !== undefined && "--model",
    overrides.effort !== undefined && "--effort",
  ].filter(Boolean);

  return {
    round: saved,
    warnings: ignored.length
      ? [`${ignored.join(" and ")} ignored: the saved round keeps its roster`]
      : [],
    skipped: [],
    lintWarnings: [],
  };
};
