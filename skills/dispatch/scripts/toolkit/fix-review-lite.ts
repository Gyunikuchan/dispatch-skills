import fs from "node:fs";
import path from "node:path";

import { nodeErrorCode } from "../lib/fs-ext.ts";
import { isRecord } from "../lib/json.ts";
import { readManifest } from "../lib/session.ts";
import { artifactHash, artifactKind } from "./artifacts.ts";
import {
  briefQuality,
  briefSummary,
  prepareBriefDirectory,
  resolveHost,
  templatesDir,
  warningCount,
  writeBrief,
} from "./brief-shared.ts";
import { DEFAULT_RESEARCH_REPLY_LIMIT } from "./domain/context.ts";
import { governedText } from "./domain/document-lint.ts";
import { consumerSearchText } from "./domain/fix-review-lite.ts";
import {
  isArtifactReviewKind,
  liteNoteKey,
  parseLiteNoteKey,
  reviewId,
} from "./domain/ids.ts";
import type { HandlerContext } from "./handler.ts";
import { foldLedger } from "./ledger.ts";
import { ToolError } from "./output.ts";
import { artifactSections } from "./prompts.ts";
import type { Fold } from "./records.ts";
import { latest } from "./records.ts";
import {
  acceptedFixes,
  inputDiff,
  listFiles,
  packetScope,
  resolveCitations,
  safeText,
  sensitiveScan,
} from "./review-packet.ts";
import {
  canonical,
  latestArtifactRound,
  reviewDirectory,
  reviewerInputPath,
  specSnapshotFile,
} from "./review-state.ts";
import { nextBriefPath, renderTemplate } from "./template-blocks.ts";

type Round = NonNullable<ReturnType<typeof latestArtifactRound>>;

const readText = (file: string) => {
  try {
    return fs.readFileSync(file, "utf-8");
  } catch (error) {
    if (nodeErrorCode(error) === "ENOENT") {
      return null;
    }

    throw error;
  }
};

const list = (items: readonly string[]) =>
  items.length ? items.join("\n") : "- None.";

const NO_CHANGE = "No change since the reviewed round input";

/** Ordinals of the lite notes recorded for one round of a review. */
const liteNoteOrdinals = (fold: Fold, review: string, round: number) =>
  fold.records.flatMap((record) => {
    const key = record.kind === "note" ? parseLiteNoteKey(record.key) : null;

    return key?.review === review && key.round === round ? [key.ordinal] : [];
  });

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

  const specText = readText(specPath);

  if (specText === null) {
    throw new ToolError(1, "invalid-input", `Cannot read spec ${specPath}`);
  }

  const source = readText(artifact);

  if (source === null) {
    throw new ToolError(1, "invalid-input", `Cannot read artifact ${artifact}`);
  }

  return { specPath, specHash, specText, source };
};

export interface OwedLite {
  review: string;
  round: number;
}

export interface OwedLiteResult {
  owed?: OwedLite;
  warning?: string;
}

/** The bound plan or design round whose accepted fixes still lack a lite note: the newest completed round only, since the brief and `--note` address no other. A round the brief cannot render is not owed and comes back as a warning. */
export const owedLiteRound = (session: string, fold: Fold): OwedLiteResult => {
  const bound = latest(fold, "bind")?.data;
  const plan = bound?.["plan"];
  const design = bound?.["design"];
  const planned = typeof plan === "string" && plan !== "";
  const target = planned ? plan : design;

  if (typeof target !== "string" || target === "") {
    return {};
  }

  const artifact = path.resolve(readManifest(session).repositoryRoot, target);
  const review = reviewId(planned ? "plan" : "design", artifact);
  const reviewDir = reviewDirectory(session, review);
  const round = latestArtifactRound(reviewDir, artifact);

  if (
    !round ||
    acceptedFixes(fold, review, round.findings).length === 0 ||
    liteNoteOrdinals(fold, review, round.number).length > 0
  ) {
    return {};
  }

  try {
    const { source } = briefSources(round, artifact);

    // The brief refuses a round whose governed text still equals its input, so such a round is no owed check.
    const input = readText(reviewerInputPath(reviewDir, round.number));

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

  return { owed: { review, round: round.number } };
};

// oxlint-disable-next-line eslint/complexity -- lite-brief branches per arg shape, kind gate, round presence, and ruling state.
export const renderFixReviewLiteBrief = async (ctx: HandlerContext) => {
  const [target] = ctx.args;

  if (ctx.args.length !== 1 || target === undefined) {
    throw new ToolError(
      1,
      "invalid-input",
      "One plan or design artifact path is required"
    );
  }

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
    const reviewed = readText(snapshot);
    specLine =
      reviewed !== null && artifactHash("spec", reviewed) === specHash
        ? `Governing spec: \`${specPath}\`, changed since the round. Reviewed spec text: \`${snapshot}\`.`
        : `Governing spec: \`${specPath}\`, changed since the round. The reviewed spec text is unavailable.`;
  }

  const listing = await listFiles(ctx.deps, root);
  const scope = packetScope(root, ctx.session);

  // An invalid config refuses before the first write, so no brief directory, governed text, diff or launch exists.
  const { host, utility: entry, launch, warnings } = resolveHost(ctx);

  const directory = prepareBriefDirectory(ctx.session);
  const briefFile = nextBriefPath(directory, "fix-review-lite");
  const base = briefFile.slice(0, -".md".length);
  const governedFile = `${base}.governed.md`;
  const diffFile = `${base}.diff`;
  const inputFile = reviewerInputPath(reviewDir, round.number);
  const written: string[] = [];

  try {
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
    });

    const { kept, unresolved } = citations;
    const scan = sensitiveScan(root, listing, scope, citations.unrenderable);
    const withheld = [...citations.withheld, ...scan.withheld];

    const consumerSearch = consumerSearchText(scan.excludes);

    const ordinal =
      Math.max(0, ...liteNoteOrdinals(fold, review, round.number)) + 1;

    const noteKey = liteNoteKey(review, round.number, ordinal);

    const noteSkeleton = {
      kind: "note",
      by: "orchestrator",
      key: noteKey,
      data: {
        text: `kind ${kind}; raised <n>; confirmed <n>; unhandled mechanism <raised>/<confirmed>; rejected <id: evidence | none>`,
      },
    };

    const criteria = briefQuality(ctx.deps.skillRoot, "code").split("\n");

    const barLine = (label: string) => {
      const text = criteria.find((c) => c.startsWith(`- ${label}:`));

      if (text === undefined) {
        throw new ToolError(2, "fault", `Quality bar has no ${label} line`);
      }

      return text;
    };

    const grounding = artifactSections(
      fs.readFileSync(
        path.join(templatesDir(ctx.deps.skillRoot), "review-severity.md"),
        "utf-8"
      )
    ).get("grounding");

    if (grounding === undefined) {
      throw new ToolError(
        2,
        "fault",
        "Review severity has no grounding section"
      );
    }

    const template = fs.readFileSync(
      path.join(templatesDir(ctx.deps.skillRoot), "fix-review-lite-brief.md"),
      "utf-8"
    );

    const slots = {
      questions: questions.join("\n"),
      repositoryRoot: safeText(root),
      diffPath: safeText(diffFile),
      artifact: safeText(artifact),
      spec: safeText(specLine),
      citations: list(kept),
      unresolved: unresolved.length ? list(unresolved) : "- none",
      withheld: list(withheld),
      consumerSearch,
      replyLimit: DEFAULT_RESEARCH_REPLY_LIMIT.toLocaleString("en-US"),
      fixBar: barLine("Fix bar"),
      mechanismBar: barLine("New-mechanism bar"),
      proportionality: barLine("Proportionality"),
      grounding,
      evidence: barLine("Evidence"),
    };

    const text = renderTemplate("fix-review-lite", template, { slots });
    writeBrief(ctx, briefFile, "utility", text);

    const value = {
      briefPath: briefFile,
      bytes: Buffer.byteLength(text),
      review,
      round: round.number,
      noteKey,
      noteSkeleton,
      diffPath: diffFile,
      citations: kept.length,
      unresolved: unresolved.length,
      withheld: withheld.length,
      contextLimit: entry ? entry.contextLimit : null,
      ...launch,
      ...(warnings.length > 0 && { warnings }),
    };

    const summary = `fix-review-lite brief ${review} round ${round.number}: ${questions.length} accepted, ${kept.length} citations, ${unresolved.length} unresolved, ${withheld.length} withheld`;

    return {
      ok: true,
      exit: 0,
      value,
      summary: briefSummary(
        summary,
        host,
        launch,
        briefFile,
        value.bytes,
        `; skeleton ${JSON.stringify(noteSkeleton)}${warningCount(warnings)}`
      ),
      postFold: fold,
    };
  } catch (error) {
    for (const file of written) {
      fs.rmSync(file, { force: true });
    }

    throw error;
  }
};
