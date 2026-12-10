import fs from "node:fs";
import path from "node:path";

import { nodeErrorCode } from "../lib/fs-ext.ts";
import { sha256 } from "../lib/hash.ts";
import { isRecord } from "../lib/json.ts";
import { boundRejections, requestAliases } from "./confirmations.ts";
import { coverageState } from "./coverage.ts";
import {
  INTEGRATION_REVIEW,
  isGitObjectId,
  reviewSubject,
  reviewSubjectPrefix,
} from "./domain/ids.ts";
import { parseReport } from "./domain/report.ts";
import {
  effectiveSeverity,
  findingRulings,
  isSeverity,
} from "./domain/severity.ts";
import { stableValue } from "./domain/stable-value.ts";
import type { Severity } from "./domain/types.ts";
import { slotFile } from "./fanout/state.ts";
import { gitOk, gitPaths } from "./git.ts";
import type { SessionScope } from "./handler.ts";
import { isSyncRepair, syncedRecords } from "./integration-state.ts";
import { currentHashes } from "./ledger.ts";
import { ToolError } from "./output.ts";
import type { Fold, ReviewFix } from "./records.ts";
import {
  isPhase,
  latest,
  openEscalations,
  validateReviewFix,
} from "./records.ts";
import { fixTrailer, reviewFixFromCommit } from "./review-fix.ts";
import {
  reviewDirectory,
  reviewRoundFile,
  reviewFindingsFile,
  reviewGenerationDirectory,
  reviewRoundEntries,
} from "./review-state.ts";

function refuse(reason: string, message = reason): never {
  throw new ToolError(4, reason, message);
}

/** Refuses a correction whose metadata fails validation and names the validator's cause; any other fault is rethrown. */
function refuseInvalidFix(error: unknown): never {
  if (!(error instanceof ToolError)) {
    throw error;
  }

  refuse("review-required", `review-required: ${error.message}`);
}

const rejections = (ctx: SessionScope, fold: Fold) => {
  try {
    return boundRejections(ctx, fold);
  } catch (error) {
    if (
      error instanceof ToolError &&
      error.reason === "review-confirmation-required"
    ) {
      return refuse("review-required");
    }

    throw error;
  }
};

const reviewRead = <T>(read: () => T) => {
  try {
    return read();
  } catch (error) {
    if (error instanceof SyntaxError || nodeErrorCode(error) === "ENOENT") {
      refuse("review-required");
    }

    throw error;
  }
};

const reviewObject = (file: string) =>
  reviewRead(() => {
    const value: unknown = JSON.parse(fs.readFileSync(file, "utf-8"));

    if (!isRecord(value)) {
      refuse("review-required");
    }

    return value;
  });

const storedFinding = (value: unknown) => {
  if (!isRecord(value)) {
    refuse("review-required");
  }

  const { id, severity, locus, unresolved, recurrence, impact, trigger } =
    value;

  if (typeof id !== "string" || !id.trim() || !isSeverity(severity)) {
    refuse("review-required");
  }

  return {
    id,
    severity,
    impact,
    trigger,
    locus,
    unresolved: isRecord(unresolved) ? unresolved["of"] : undefined,
    recurrence: isRecord(recurrence) ? recurrence["of"] : undefined,
  } satisfies {
    id: string;
    severity: Severity;
    impact: unknown;
    trigger: unknown;
    locus: unknown;
    unresolved: unknown;
    recurrence: unknown;
  };
};

const loadIdentityRound = (dir: string, number: number) => {
  const roundFile = reviewObject(reviewRoundFile(dir));
  const findingsFile = reviewObject(reviewFindingsFile(dir));

  const {
    target,
    spec,
    artifacts,
    round,
    generation,
    startSeq,
    scope,
    roster,
    cap,
    requests,
  } = roundFile;

  const { findings } = findingsFile;
  const rows: unknown[] = Array.isArray(findings) ? findings : [];

  return {
    dir,
    number,
    raw: { round: roundFile, findings: findingsFile },
    head: isRecord(target) ? target["head"] : undefined,
    base: isRecord(target) ? target["base"] : undefined,
    spec: isRecord(spec) ? spec["hash"] : undefined,
    artifacts,
    scope: typeof scope === "string" ? scope : "",
    confirmationOnly: roundFile["confirmationOnly"] === true,
    round,
    generation,
    startSeq,
    roster,
    cap,
    requests,
    findings: rows.map(storedFinding),
    hasFindings:
      Array.isArray(findings) && Array.isArray(findingsFile["failed"]),
  };
};

type IdentityRound = ReturnType<typeof loadIdentityRound>;

const validateHeader = (
  entry: IdentityRound,
  scope: RegExp,
  baseline: string,
  bases: readonly string[],
  hashes: unknown
) => {
  const { roster, round, generation, startSeq, artifacts } = entry;

  if (
    entry.head !== baseline ||
    typeof entry.base !== "string" ||
    !bases.includes(entry.base) ||
    !equal(artifacts, hashes) ||
    entry.spec !== (isRecord(artifacts) ? artifacts["spec"] : undefined) ||
    !scope.test(entry.scope) ||
    typeof round !== "number" ||
    !Number.isSafeInteger(round) ||
    round !== entry.number ||
    typeof generation !== "number" ||
    !Number.isSafeInteger(generation) ||
    generation < 1 ||
    typeof startSeq !== "number" ||
    !Number.isSafeInteger(startSeq) ||
    startSeq < 0 ||
    !Array.isArray(roster) ||
    !roster.length ||
    !entry.hasFindings
  ) {
    refuse("review-required");
  }

  const seats: unknown[] = roster;

  return { ...entry, round, generation, startSeq, roster: seats };
};

const requestsForSlot = (value: unknown, slot: string) => {
  if (value === undefined || value === null) {
    return [];
  }

  if (!Array.isArray(value)) {
    refuse("review-required");
  }

  const requests: unknown[] = value;

  return requests.flatMap((row) => {
    if (!isRecord(row)) {
      refuse("review-required");
    }

    const { sourceSlots, requestId, finding, rulingSeq } = row;

    if (
      !Array.isArray(sourceSlots) ||
      typeof requestId !== "string" ||
      typeof finding !== "string" ||
      typeof rulingSeq !== "number"
    ) {
      refuse("review-required");
    }

    return sourceSlots.includes(slot)
      ? [{ requestId, finding, rulingSeq }]
      : [];
  });
};

const rulingPrefix = reviewSubjectPrefix(INTEGRATION_REVIEW);

const digest = (value: unknown) => `sha256:${sha256(stableValue(value))}`;

const equal = (a: unknown, b: unknown) => stableValue(a) === stableValue(b);

interface ReviewCorrection {
  commit: string;
  seq: number;
  reason: string;
  reviewFix: ReviewFix;
  paths: string[];
}

const safeCorrectionPath = (value: unknown) => {
  if (typeof value !== "string" || !value.trim()) {
    return null;
  }

  const normalized = value.replaceAll("\\", "/");

  if (
    normalized.startsWith("/") ||
    /^[a-z]:/iu.test(normalized) ||
    normalized
      .split("/")
      .some((part) => !part || part === "." || part === "..") ||
    path.posix.normalize(normalized) !== normalized
  ) {
    return null;
  }

  return normalized;
};

const correctionScope = (
  finding: ReturnType<typeof storedFinding> | undefined,
  declared: unknown
) => {
  if (
    declared !== undefined &&
    declared !== null &&
    declared !== false &&
    declared !== "" &&
    declared !== 0
  ) {
    if (!Array.isArray(declared)) {
      return null;
    }

    const paths: string[] = [];
    const values: unknown[] = declared;

    for (const value of values) {
      const normalized = safeCorrectionPath(value);

      if (normalized === null) {
        return null;
      }

      paths.push(normalized);
    }

    return [...new Set(paths)];
  }

  const match =
    typeof finding?.locus === "string"
      ? /^(?<cap1>.+):L[1-9]\d*$/u.exec(finding.locus)
      : null;

  const file = match ? safeCorrectionPath(match[1]) : null;

  return file === null ? null : [file];
};

// oxlint-disable-next-line eslint/complexity -- identity branches per confirmation state, coverage decision, and roster entry.
export const reviewIdentity = async (
  ctx: SessionScope,
  fold: Fold,
  cwd: string,
  head: string,
  bases: readonly string[]
) => {
  const states = rejections(ctx, fold);

  if (states.some((state) => state.state !== "confirmed")) {
    refuse("review-required");
  }

  const directory = reviewDirectory(ctx.session, INTEGRATION_REVIEW);

  const entries = reviewRead(() =>
    reviewRoundEntries(fs.readdirSync(directory))
  );

  const rounds = entries.map(({ name, number }) =>
    loadIdentityRound(path.join(directory, name), number)
  );

  const latestRound = rounds.at(-1);

  // A confirmation-only round re-uses its predecessor's target, so identity and
  // settled findings anchor to the latest round that reviewed the target itself.
  const reviewed = rounds.findLast((value) => !value.confirmationOnly);

  const baseline = latestRound?.head;

  if (!latestRound || !reviewed || !isGitObjectId(baseline)) {
    refuse("review-required");
  }

  const hashes = currentHashes(
    ctx.manifest.repositoryRoot,
    latest(fold, "bind")
  );

  const last = validateHeader(
    latestRound,
    /^(?:Full review|Re-review round \d+ \((?:full|narrowed|coverage|confirmation-only)\))/iu,
    baseline,
    bases,
    hashes
  );

  const substantive = validateHeader(
    reviewed,
    /^(?:Full review|Re-review round \d+ \((?:full|narrowed|coverage)\))/iu,
    baseline,
    bases,
    hashes
  );

  // Coverage replaces the last-round failure check: majority or overridden slots pass; rerun, user and unreadable state refuse.
  let coverage;

  try {
    coverage = coverageState(ctx.session, fold, INTEGRATION_REVIEW);
  } catch (error) {
    if (error instanceof ToolError && error.reason === "coverage-required") {
      refuse("review-required");
    }

    throw error;
  }

  if (coverage.decision === "rerun" || coverage.decision === "user") {
    refuse("review-required");
  }

  const covered = new Set([
    ...coverage.open,
    ...coverage.overridden.map((item) => item.slot),
  ]);

  const validateSlots = (
    entry: ReturnType<typeof validateHeader>,
    expected?: (slot: string) => ReturnType<typeof requestsForSlot>
  ) => {
    const savedFiles = [];

    for (const seat of entry.roster) {
      if (!isRecord(seat)) {
        refuse("review-required");
      }

      if (
        seat["reserve"] !== undefined &&
        seat["reserve"] !== null &&
        seat["reserve"] !== false &&
        seat["reserve"] !== "" &&
        seat["reserve"] !== 0
      ) {
        continue;
      }

      const { slot } = seat;

      if (typeof slot !== "string") {
        refuse("review-required");
      }

      const saved = reviewObject(
        slotFile(reviewGenerationDirectory(entry.dir, entry.generation), slot)
      );

      const requests = expected?.(slot);

      if (
        saved["slot"] !== slot ||
        !(saved["state"] === "done"
          ? typeof saved["text"] === "string" &&
            parseReport({
              kind: "code",
              source: slot,
              text: saved["text"],
              ...(requests && { expectedRequests: requestAliases(requests) }),
            }).ok
          : saved["state"] === "failed" && covered.has(slot))
      ) {
        refuse("review-required");
      }

      savedFiles.push(saved);
    }

    if (!savedFiles.length) {
      refuse("review-required");
    }

    return savedFiles;
  };

  const files = validateSlots(substantive);

  if (latestRound !== reviewed) {
    const lastFiles = validateSlots(last, (slot) =>
      requestsForSlot(last.requests, slot)
    );

    files.push(...lastFiles);

    if (!lastFiles.some((saved) => saved["state"] === "done")) {
      refuse("review-required");
    }
  }

  if (!files.some((saved) => saved["state"] === "done")) {
    refuse("review-required");
  }

  const round = substantive;
  const { findings } = substantive;

  if (openEscalations(fold).length > 0) {
    refuse("review-required");
  }

  const all = rounds.flatMap((r) => r.findings);

  if (new Set(findings.map((finding) => finding.id)).size !== findings.length) {
    refuse("review-required");
  }

  // The corrected severity of a code-integration finding, from every ruling recorded for it.
  const effective = (finding: ReturnType<typeof storedFinding>) =>
    effectiveSeverity(
      finding,
      findingRulings(fold.records, INTEGRATION_REVIEW, finding.id)
    );

  // Stricter than status `findings-pending`: a MUST finding settles only by a confirmed rejection, a settled duplicate, or an acceptance that a later round did not report again.
  const settled = (
    finding: ReturnType<typeof storedFinding>,
    seen = new Set<string>()
  ): boolean => {
    if (seen.has(finding.id)) {
      return false;
    }

    seen.add(finding.id);

    const ruling = findingRulings(
      fold.records,
      INTEGRATION_REVIEW,
      finding.id
    ).at(-1);

    const rationale: unknown = ruling?.data["rationale"];

    if (!ruling || typeof rationale !== "string" || !rationale.trim()) {
      return false;
    }

    if (ruling.data["ruling"] === "rejected") {
      return (
        effective(finding) !== "MUST" ||
        states.some(
          (state) =>
            state.request.review === INTEGRATION_REVIEW &&
            state.request.finding === finding.id &&
            state.state === "confirmed"
        )
      );
    }

    if (ruling.data["ruling"] === "duplicate") {
      const original = all.find(
        (f) => f.id !== finding.id && rationale.includes(f.id)
      );

      return !!original && settled(original, seen);
    }

    if (ruling.data["ruling"] === "accepted") {
      return (
        ruling.seq <= round.startSeq &&
        rounds.some(
          (r) =>
            typeof r.round === "number" &&
            r.round < round.round &&
            r.head !== baseline &&
            r.findings.some((f) => f.id === finding.id)
        ) &&
        !findings.some(
          (f) =>
            f.id === finding.id ||
            f.unresolved === finding.id ||
            f.recurrence === finding.id
        ) &&
        !last.findings.some(
          (f) =>
            f.id === finding.id ||
            f.unresolved === finding.id ||
            f.recurrence === finding.id
        )
      );
    }

    return false;
  };

  if (all.some((f) => effective(f) === "MUST" && !settled(f))) {
    refuse("review-required");
  }

  const corrections: ReviewCorrection[] = [];

  if (head !== baseline) {
    // Review fixes need a round at the cap; sync merges and sync repairs do not.
    const capReached =
      typeof round.cap === "number" &&
      Number.isSafeInteger(round.cap) &&
      round.cap >= 1 &&
      round.round >= round.cap;

    // The first-parent chain skips the caller commits that a sync merged in.
    const lines = await gitOk(ctx.deps, cwd, [
      "rev-list",
      "--reverse",
      "--parents",
      "--first-parent",
      `${baseline}..${head}`,
    ]);

    const commits = lines
      .split(/\r?\n/u)
      .filter(Boolean)
      .map((line) => line.split(" "));

    if (!commits.length) {
      refuse("review-required");
    }

    let parent = baseline;
    let lastSeq = round.startSeq;

    const finalFindings = new Map(
      findings.map((finding) => [finding.id, finding])
    );

    for (const row of commits) {
      const [commit, ...parents] = row;

      if (commit === undefined || commit === "" || parents[0] !== parent) {
        refuse("review-required");
      }

      const sync = syncedRecords(fold).find(
        (record) =>
          record.data["merge"] === commit &&
          record.data["head"] === parents[0] &&
          record.data["to"] === parents[1]
      );

      if (parents.length === 2 && sync) {
        parent = commit;
        lastSeq = sync.seq;
        continue;
      }

      const matches = fold.records.filter(
        (record) =>
          isPhase(record, "integrate", "fix") &&
          record.data["commit"] === commit
      );

      const [record] = matches;

      if (parents.length !== 1 || !record || matches.length !== 1) {
        refuse("review-required");
      }

      const [firstSync] = syncedRecords(fold);

      if (
        isSyncRepair(record) &&
        record.by === "tool" &&
        firstSync !== undefined &&
        record.seq > firstSync.seq
      ) {
        parent = commit;
        lastSeq = record.seq;
        continue;
      }

      if (!capReached) {
        refuse("review-required");
      }

      let metadata: ReviewFix;

      try {
        metadata = validateReviewFix(record.data["reviewFix"]);
      } catch (error) {
        refuseInvalidFix(error);
      }

      if (
        record.by !== "tool" ||
        metadata.review !== INTEGRATION_REVIEW ||
        metadata.round !== round.round ||
        metadata.generation !== round.generation ||
        metadata.from !== baseline ||
        record.seq <= lastSeq
      ) {
        refuse("review-required");
      }

      for (const id of metadata.findings) {
        const finding = finalFindings.get(id);

        const ruling = fold.records.findLast(
          (candidate) =>
            candidate.kind === "ruling" &&
            candidate.data["subject"] === reviewSubject(INTEGRATION_REVIEW, id)
        );

        // NOTE: a finding corrected down to CONSIDER keeps its required fix; a reviewer-rated CONSIDER does not qualify.
        const qualifies =
          finding &&
          (effective(finding) === "SHOULD" ||
            (effective(finding) === "CONSIDER" &&
              finding.severity !== "CONSIDER"));

        if (
          qualifies !== true ||
          !ruling ||
          ruling.data["ruling"] !== "accepted" ||
          // oxlint-disable-next-line typescript/no-base-to-string -- record data fields are schema-validated scalars; stringification renders their scalar text.
          !String(ruling.data["rationale"] ?? "").trim() ||
          ruling.seq <= round.startSeq ||
          ruling.seq >= record.seq
        ) {
          refuse("review-required");
        }
      }

      const allowed = new Set<string>();

      for (const id of metadata.findings) {
        const declaration = fold.records.findLast(
          (candidate) =>
            candidate.kind === "ruling" &&
            candidate.data["subject"] ===
              reviewSubject(INTEGRATION_REVIEW, id) &&
            candidate.data["ruling"] === "accepted" &&
            Object.hasOwn(candidate.data, "paths")
        );

        const paths = correctionScope(
          finalFindings.get(id),
          declaration?.data["paths"]
        );

        if (paths === null || paths.length === 0) {
          refuse("review-required");
        }

        for (const file of paths) {
          allowed.add(file);
        }
      }

      // oxlint-disable-next-line eslint/no-await-in-loop -- iterations share mutable orchestration state and control flow; sequential execution is by design.
      const changes = await gitPaths(ctx.deps, cwd, [
        "diff-tree",
        "--no-commit-id",
        "--name-only",
        "--no-renames",
        "-r",
        "-z",
        commit,
      ]);

      if (
        !changes.length ||
        changes.some((file) => !allowed.has(file.replaceAll("\\", "/")))
      ) {
        refuse("review-required");
      }

      // oxlint-disable-next-line eslint/no-await-in-loop -- iterations share mutable orchestration state and control flow; sequential execution is by design.
      const message = await gitOk(ctx.deps, cwd, [
        "log",
        "-1",
        "--format=%B",
        commit,
      ]);

      if (
        message.split(/\r?\n/u)[0] !==
          // oxlint-disable-next-line typescript/restrict-template-expressions, typescript/no-base-to-string -- reason is a validated record string field; interpolation renders its scalar text.
          `fix(dispatch): ${record.data["reason"]}` ||
        !message
          .split(/\r?\n/u)
          .includes(fixTrailer(ctx.manifest.safeSessionId))
      ) {
        refuse("review-required");
      }

      let committed: ReviewFix | undefined;

      try {
        committed = reviewFixFromCommit(message);
      } catch (error) {
        refuseInvalidFix(error);
      }

      if (!committed || !equal(committed, metadata)) {
        refuse("review-required");
      }

      corrections.push({
        commit,
        seq: record.seq,
        // oxlint-disable-next-line typescript/no-base-to-string -- record data fields are schema-validated scalars; stringification renders their scalar text.
        reason: String(record.data["reason"]),
        reviewFix: metadata,
        paths: changes,
      });
      parent = commit;
      lastSeq = record.seq;
    }

    if (parent !== head) {
      refuse("review-required");
    }
  }

  const identity = digest({
    rounds: rounds.map((r) => r.raw),
    files,
    rulings: fold.records.filter((r) => {
      const subject: unknown = r.data["subject"];

      return (
        r.kind === "ruling" &&
        typeof subject === "string" &&
        subject.startsWith(rulingPrefix)
      );
    }),
    baseline,
    corrections,
  });

  return {
    identity,
    baseline,
    round: round.round,
    generation: round.generation,
    startSeq: round.startSeq,
    corrections,
  };
};
