import fs from "node:fs";
import path from "node:path";

import { isRecord } from "../lib/config.ts";
import { parseJson } from "../lib/integrity.ts";
import type { JsonObject } from "../lib/integrity.ts";
import { readManifest } from "../lib/session.ts";
import { findSensitiveMatch } from "../platforms/runner.ts";
import { artifactHash, artifactKind } from "./artifacts.ts";
import {
  assertFilled,
  briefSummary,
  nextBriefPath,
  resolveHost,
  warningCount,
} from "./brief.ts";
import type { HandlerContext } from "./cli.ts";
import { reviewId } from "./confirmations.ts";
import { DEFAULT_RESEARCH_REPLY_LIMIT } from "./domain/context.ts";
import { governedDesignText } from "./domain/design.ts";
import {
  addedCitations,
  consumerSearchText,
  safePathspec,
} from "./domain/fix-review-lite.ts";
import type { Citation } from "./domain/fix-review-lite.ts";
import { governedPlanText } from "./domain/plan.ts";
import { qualityCriteria } from "./domain/prompt.ts";
import { effectiveSeverity, RANK } from "./domain/severity.ts";
import type { Severity } from "./domain/types.ts";
import { git, gitPaths } from "./git.ts";
import type { GitDeps } from "./git.ts";
import { foldLedger, latest } from "./ledger.ts";
import type { Fold } from "./ledger.ts";
import { safeRepoPath, within } from "./lint.ts";
import { present, strings } from "./narrow.ts";
import { clipBytes, ToolError } from "./output.ts";
import { isAlternativeFix } from "./records.ts";
import { line } from "./review-findings.ts";
import {
  canonical,
  reviewDirectory,
  reviewRoundFile,
  reviewFindingsFile,
  reviewRoundNumber,
} from "./review-state.ts";
import { fillSlots } from "./template-blocks.ts";

interface Round {
  number: number;
  dir: string;
  metadata: JsonObject;
  findings: JsonObject[];
}

const isSeverity = (value: string): value is Severity => value in RANK;

const toPosix = (file: string) => file.split(path.sep).join("/");

// Reviewer and path text must not add placeholders or relative links, which assertFilled refuses.
const safeText = (value: string) =>
  value.replaceAll("{{", "{ {").replaceAll("}}", "} }").replaceAll("](", "] (");

const realpathOrNull = (file: string) => {
  try {
    return fs.realpathSync(file);
  } catch {
    return null;
  }
};

const readText = (file: string) => {
  try {
    return fs.readFileSync(file, "utf-8");
  } catch {
    return null;
  }
};

const readJson = (file: string) => {
  const text = readText(file);

  try {
    const parsed = text === null ? null : parseJson(text);

    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
};

const span = (citation: Citation) => {
  if (citation.start === null) {
    return citation.path;
  }

  if (citation.start === citation.end) {
    return `${citation.path}:${citation.start}`;
  }

  return `${citation.path}:${citation.start}-${citation.end}`;
};

const list = (items: readonly string[]) =>
  items.length ? items.join("\n") : "- None.";

// Each sub-line sits under its finding and clips on its own, so a long finding line never hides it.
const subLine = (text: string, limit: number) =>
  `\n${clipBytes(safeText(text), limit)}`;

/** Where this session sits in the repository; the sessions root counts only when it is inside. */
export const packetScope = (root: string, session: string) => {
  const sessionRel = toPosix(path.relative(root, session));
  const rootRel = toPosix(path.relative(root, path.dirname(session)));

  const inside =
    rootRel !== "" && !rootRel.startsWith("..") && !path.isAbsolute(rootRel);

  return {
    rootRel,
    inside,
    inSessions: (rel: string) =>
      inside && (rel === rootRel || rel.startsWith(`${rootRel}/`)),
    ownSession: (rel: string) =>
      rel.startsWith(`${sessionRel}/`) &&
      rel !== `${sessionRel}/.state` &&
      !rel.startsWith(`${sessionRel}/.state/`),
  };
};

export type PacketScope = ReturnType<typeof packetScope>;

/** `git diff --no-index` of two files; a Git failure comes back as a result, and each caller owns its policy. */
export const inputDiff = async (
  deps: GitDeps,
  cwd: string,
  before: string,
  after: string
) => {
  try {
    const result = await git(deps, cwd, [
      "diff",
      "--no-index",
      "--no-color",
      "--no-ext-diff",
      "--",
      before,
      after,
    ]);

    if (result.exit === 0) {
      return { ok: true, changed: false, stdout: "" } as const;
    }

    // --no-index also exits 1 on an unreadable path, so exit 1 needs output.
    return result.exit === 1 && result.stdout
      ? ({ ok: true, changed: true, stdout: result.stdout } as const)
      : ({
          ok: false,
          reason: result.stderr || `git diff exited ${result.exit}`,
        } as const);
  } catch (error) {
    return {
      ok: false,
      reason: error instanceof Error ? error.message : String(error),
    } as const;
  }
};

/** Paths Git lists, tracked or untracked and not ignored: the set a citation or a search may reach. */
export const listFiles = async (deps: GitDeps, root: string) =>
  await gitPaths(deps, root, [
    "ls-files",
    "-z",
    "--cached",
    "--others",
    "--exclude-standard",
  ]);

/** Sorts each citation the diff adds into kept, unresolved or withheld; `unrenderable` names the listed paths to keep out of any search. */
export const resolveCitations = ({
  root,
  diff,
  listing,
  scope,
}: {
  root: string;
  diff: string;
  listing: readonly string[];
  scope: PacketScope;
}) => {
  const listed = new Set(listing);
  const kept = new Set<string>();
  const unresolved: string[] = [];
  const withheld: string[] = [];
  const seen = new Set<string>();
  const unrenderable = new Set<string>();

  const citationReason = (rel: string) => {
    // Names must fit a Markdown list line and pass template validation.
    if (/[\r\n`]|\{\{|\}\}|\]\(/u.test(rel)) {
      return "unrenderable name";
    }

    const abs = path.resolve(root, rel);

    if (!safeRepoPath(rel) || !within(root, abs)) {
      return "outside repository";
    }

    if (scope.inSessions(rel) && !scope.ownSession(rel)) {
      return "session";
    }

    const real = realpathOrNull(abs);

    if (real === null) {
      return "no match";
    }

    if (!within(root, real)) {
      return "outside repository";
    }

    if (fs.statSync(real, { throwIfNoEntry: false })?.isFile() !== true) {
      return "not a file";
    }

    if (findSensitiveMatch(abs, realpathOrNull)) {
      return "sensitive";
    }

    return listed.has(rel) ? null : "not listed";
  };

  for (const citation of addedCitations(diff)) {
    // NOTE: normalize to the repository-relative POSIX path so `./a.ts:1` and `a.ts:1` share one entry and one check.
    const normalized: Citation = {
      ...citation,
      path: path.posix.normalize(citation.path),
    };

    const key = span(normalized);

    if (seen.has(key)) {
      continue;
    }

    seen.add(key);
    let reason = citationReason(normalized.path);

    if (reason === "no match") {
      const matches = [...listed].filter(
        (rel) => rel === normalized.path || rel.endsWith(`/${normalized.path}`)
      );

      if (matches.length === 1) {
        const match = present(matches[0], "citation match");
        const real = realpathOrNull(path.resolve(root, match));

        if (
          real !== null &&
          fs.statSync(real, { throwIfNoEntry: false })?.isFile() === true
        ) {
          normalized.path = match;
          reason = citationReason(match);
        }
      } else if (matches.length > 1) {
        const readable = matches.filter((rel) => citationReason(rel) === null);
        const shown = readable.slice(0, 5);

        if (readable.length > 5) {
          shown.push(`+${readable.length - 5} more`);
        }

        unresolved.push(
          `- \`${normalized.path}\`: several matches${shown.length ? `: ${shown.join(", ")}` : ""}`
        );
        continue;
      }
    }

    if (reason === null) {
      kept.add(`- \`${span(normalized)}\``);
    } else if (reason === "no match" || reason === "not a file") {
      unresolved.push(`- \`${normalized.path}\`: ${reason}`);
    } else {
      const display = normalized.path
        .replaceAll("\r", String.raw`\r`)
        .replaceAll("\n", String.raw`\n`)
        .replaceAll("`", "%60");

      withheld.push(safeText(`- \`${display}\`: ${reason}`));

      if (reason === "unrenderable name") {
        unrenderable.add(normalized.path);
      }
    }
  }

  return { kept: [...kept], unresolved, withheld, unrenderable };
};

/** Flagged listed paths drop out of a search: the sessions root, then each sensitive or unrenderable listed path (glob-rendered when unsafe); an unsafe sensitive one is also withheld. Scans afresh on every call, so no result outlives its diff. */
export const sensitiveScan = (
  root: string,
  listing: readonly string[],
  scope: PacketScope,
  unrenderable: ReadonlySet<string>
) => {
  const excludes: string[] = scope.inside ? [scope.rootRel] : [];
  const withheld: string[] = [];

  for (const rel of listing) {
    if (scope.inSessions(rel)) {
      continue;
    }

    const sensitive = findSensitiveMatch(
      path.resolve(root, rel),
      realpathOrNull
    );

    if (!(sensitive || unrenderable.has(rel))) {
      continue;
    }

    excludes.push(rel);

    if (sensitive && !safePathspec(rel)) {
      withheld.push(safeText(`- \`${rel}\`: sensitive`));
    }
  }

  return { excludes, withheld };
};

/** One question per accepted finding with its alternates and fix choice; an empty list means none accepted. `lean` lists only the fix choice, its defect for an alternative choice and the alternates under each id, for a reader that already holds the finding. */
export const acceptedFixes = (
  fold: Fold,
  review: string,
  findings: readonly object[],
  lean = false
) => {
  const questions: string[] = [];

  for (const finding of findings) {
    const id = isRecord(finding) ? finding["id"] : undefined;

    if (!isRecord(finding) || typeof id !== "string") {
      continue;
    }

    const history = fold.records.filter(
      (record) =>
        record.kind === "ruling" &&
        record.data["subject"] === `review:${review}:${id}`
    );

    const ruling = history.at(-1);

    if (!ruling || ruling.data["ruling"] !== "accepted") {
      continue;
    }

    // A nonblank fix choice is judged as text; only an alternative choice adds the whole defect.
    const choice = ruling.data["fix"];
    const chosen = typeof choice === "string" && choice.trim() !== "";

    const choiceLine = chosen
      ? subLine(`  - Fix choice: ${line(choice)}`, 400)
      : "";

    const defectLine =
      chosen &&
      isAlternativeFix(choice) &&
      typeof finding["defect"] === "string"
        ? subLine(`  - Defect: ${line(finding["defect"])}`, 1024)
        : "";

    const alternates = strings(finding, "alternateFixes")
      .map((fix) => subLine(`  - Alternate fix: ${line(fix)}`, 400))
      .join("");

    if (lean) {
      // The id, choice and defect fit the clip, so only trailing alternates can be cut.
      if (choiceLine || alternates) {
        questions.push(
          clipBytes(
            safeText(`- ${line(id)}`) + choiceLine + defectLine + alternates,
            2048
          )
        );
      }

      continue;
    }

    const stored =
      typeof finding["severity"] === "string" ? finding["severity"] : "unknown";

    const severity = isSeverity(stored)
      ? effectiveSeverity({ ...finding, severity: stored }, history)
      : stored;

    questions.push(
      clipBytes(
        safeText(
          `- ${line(id)} ${line(severity)} ${line(finding["locus"])}: ${line(finding["defect"])}` +
            ` — Proposed fix: ${line(finding["proposedFix"])} — ruling: ${line(ruling.data["rationale"])}`
        ),
        400
      ) +
        alternates +
        choiceLine +
        defectLine
    );
  }

  return questions;
};

const PACKET_LIST = 12;

const capped = (items: readonly string[]) =>
  items.length > PACKET_LIST
    ? [...items.slice(0, PACKET_LIST), `- +${items.length - PACKET_LIST} more`]
    : items;

// Unresolved and withheld lines carry the raw cited span, so every list item clips.
const cappedItems = (items: readonly string[]) =>
  capped(items.map((item) => clipBytes(safeText(item), 400)));

/** Round-2+ lookup lines: the citations the governed-text diff adds with their check, and the fix choices accepted since the last review. They never narrow a review, so a failed build yields no lines. */
export const reviewerPacket = async ({
  deps,
  root,
  session,
  patch,
  fold,
  review,
  findings,
}: {
  deps: GitDeps;
  root: string;
  session: string;
  /** The inter-round diff of governed text; absent for a code review, whose diff is a git range. */
  patch: string | undefined;
  fold: Fold;
  review: string;
  /** The findings accepted since the last review. */
  findings: readonly object[];
}) => {
  try {
    const lines: string[] = [];

    if (patch !== undefined) {
      const { kept, unresolved, withheld } = resolveCitations({
        root,
        diff: patch,
        listing: await listFiles(deps, root),
        scope: packetScope(root, session),
      });

      if (kept.length + unresolved.length + withheld.length > 0) {
        lines.push(
          ...(kept.length
            ? ["Changed citations (readable and listed):", ...cappedItems(kept)]
            : []),
          `Citation check: ${kept.length} resolved, ${unresolved.length} unresolved, ${withheld.length} withheld.`,
          ...cappedItems(unresolved),
          ...cappedItems(withheld)
        );
      }
    }

    const fixes = acceptedFixes(fold, review, findings, true);

    if (fixes.length > 0) {
      lines.push(
        "Accepted-fix choices since the previous review:",
        ...capped(fixes)
      );
    }

    return lines;
  } catch {
    // NOTE: a packet failure must never refuse the round.
    return [];
  }
};

// Completed rounds of one review, newest first; a round without findings.json is still running.
const completedRounds = (reviewDir: string) => {
  if (!fs.existsSync(reviewDir)) {
    return [];
  }

  const rounds: Round[] = [];

  for (const name of fs.readdirSync(reviewDir)) {
    const number = reviewRoundNumber(name);

    if (number === undefined) {
      continue;
    }

    const dir = path.join(reviewDir, name);
    const metadata = readJson(reviewRoundFile(dir));
    const findings = readJson(reviewFindingsFile(dir))?.["findings"];

    if (!metadata || !Array.isArray(findings)) {
      continue;
    }

    rounds.push({ number, dir, metadata, findings: findings.filter(isRecord) });
  }

  return rounds.toSorted((a, b) => b.number - a.number);
};

const NO_CHANGE = "No change since the reviewed round input";

/** The newest completed round of a bound artifact, as the brief and `review run --note` select it: by recorded artifact path, because plan and design review IDs hold only the basename. */
const roundOf = (reviewDir: string, artifact: string) => {
  const real = canonical(artifact);

  return completedRounds(reviewDir).find(
    (candidate) =>
      typeof candidate.metadata["artifactPath"] === "string" &&
      canonical(candidate.metadata["artifactPath"]) === real
  );
};

/** Ordinals of the lite notes recorded under a key prefix; other keys under it are not lite notes. */
const liteNoteOrdinals = (fold: Fold, prefix: string) =>
  fold.records.flatMap((record) =>
    record.kind === "note" &&
    record.key.startsWith(prefix) &&
    /^[1-9]\d*$/u.test(record.key.slice(prefix.length))
      ? [Number(record.key.slice(prefix.length))]
      : []
  );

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
  const round = roundOf(reviewDir, artifact);

  if (
    !round ||
    acceptedFixes(fold, review, round.findings).length === 0 ||
    liteNoteOrdinals(fold, `fix-review-lite:${review}:${round.number}:`)
      .length > 0
  ) {
    return {};
  }

  try {
    const { source } = briefSources(round, artifact);

    // The brief refuses a round whose governed text still equals its input, so such a round is no owed check.
    const input = readText(
      path.join(reviewDir, `round-${round.number}.input.md`)
    );

    if (
      input ===
      (planned ? governedPlanText(source) : governedDesignText(source))
    ) {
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

  if (kind !== "plan" && kind !== "design") {
    throw new ToolError(
      1,
      "invalid-input",
      "fix-review-lite reviews a plan or design artifact only"
    );
  }

  // NOTE: selection by recorded artifactPath, not the bind, so a same-basename artifact or an unbound session never picks the wrong round.
  const review = reviewId(kind, artifact);
  const reviewDir = reviewDirectory(ctx.session, review);
  const round = roundOf(reviewDir, artifact);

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

  const snapshot = path.join(round.dir, "spec.snapshot.md");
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

  const directory = path.join(ctx.session, ".state", "briefs");
  fs.mkdirSync(directory, { recursive: true });
  const briefFile = nextBriefPath(directory, "fix-review-lite");
  const base = briefFile.slice(0, -".md".length);
  const governedFile = `${base}.governed.md`;
  const diffFile = `${base}.diff`;
  const inputFile = path.join(reviewDir, `round-${round.number}.input.md`);
  const written: string[] = [];

  try {
    fs.writeFileSync(
      governedFile,
      kind === "plan" ? governedPlanText(source) : governedDesignText(source)
    );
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

    const notePrefix = `fix-review-lite:${review}:${round.number}:`;

    const ordinal = Math.max(0, ...liteNoteOrdinals(fold, notePrefix)) + 1;

    const noteKey = notePrefix + ordinal;

    const noteSkeleton = {
      kind: "note",
      by: "orchestrator",
      key: noteKey,
      data: {
        text: `kind ${kind}; raised <n>; confirmed <n>; unhandled mechanism <raised>/<confirmed>; rejected <id: evidence | none>`,
      },
    };

    const bar = fs.readFileSync(
      path.join(
        ctx.deps.skillRoot,
        "references",
        "templates",
        "quality-bar.md"
      ),
      "utf-8"
    );

    const specStage = fs.readFileSync(
      path.join(ctx.deps.skillRoot, "references", "spec-stage.md"),
      "utf-8"
    );

    const criteria = qualityCriteria(bar, "code", 0, specStage).split("\n");

    const barLine = (label: string) => {
      const text = criteria.find((c) => c.startsWith(`- ${label}:`));

      if (text === undefined) {
        throw new ToolError(2, "fault", `Quality bar has no ${label} line`);
      }

      return text;
    };

    const template = fs.readFileSync(
      path.join(
        ctx.deps.skillRoot,
        "references",
        "templates",
        "fix-review-lite-brief.md"
      ),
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
      evidence: barLine("Evidence"),
    };

    const text = fillSlots("fix-review-lite", template, slots);
    assertFilled("fix-review-lite", text);
    fs.writeFileSync(briefFile, text);
    ctx.deps.launch?.("utility", briefFile);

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
      summary: briefSummary(summary, host, launch, briefFile, value.bytes, {
        tail: `; skeleton ${JSON.stringify(noteSkeleton)}${warningCount(warnings)}`,
        shortPath: `.state/briefs/${path.basename(briefFile)}`,
      }),
      postFold: fold,
    };
  } catch (error) {
    for (const file of written) {
      fs.rmSync(file, { force: true });
    }

    throw error;
  }
};
