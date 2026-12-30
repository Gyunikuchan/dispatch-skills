import path from "node:path";

import { toPosixPath } from "../lib/fs-ext.ts";
import { sha256 } from "../lib/hash.ts";
import {
  isNonBlank,
  isPositiveInteger,
  isRecord,
  isStringList,
} from "../lib/json.ts";
import { isLevel } from "../lib/level.ts";
import type { Level } from "../lib/level.ts";
import { statePath } from "../lib/session-paths.ts";
import type { Underfill, RosterSlot } from "../policy/roster.ts";
import { canonical } from "./contained-path.ts";
import type { FindingUnit } from "./domain/finding-units.ts";
import {
  INTEGRATION_REVIEW,
  isGitObjectId,
  isSlotLabel,
} from "./domain/ids.ts";
import type { InterRound } from "./domain/settled.ts";
import {
  findingRulings,
  gatingSeverity,
  isSeverity,
  shapesRound,
} from "./domain/severity.ts";
import type { refutedRating, Severity } from "./domain/severity.ts";
import type { Finding, RoundCause, StepBack } from "./domain/types.ts";
import { readSlots } from "./fanout/store.ts";
import type { FanoutState, SlotOutcome } from "./fanout/store.ts";
import type { Hashes, LedgerRecord } from "./records.ts";
import {
  corruptReview,
  entriesOrEmpty,
  readStored,
  readStoredAs,
  valueOrRefuse,
} from "./stored-file.ts";
import type { Stored } from "./stored-file.ts";

export const reviewRoot = (session: string) => statePath(session, "reviews");

export const reviewDirectory = (session: string, review: string) =>
  path.join(reviewRoot(session), review);

export const reviewRoundDirectory = (
  reviewDir: string,
  round: number | string
) => path.join(reviewDir, `round-${round}`);

export const reviewGenerationDirectory = (
  roundDir: string,
  generation: number
) => path.join(roundDir, `gen-${generation}`);

/** Saved so a re-entered round renders the same prompt. */
export const reviewPacketFile = (generationDir: string) =>
  path.join(generationDir, "diff-packet.md");

export const reviewRoundFile = (roundDir: string) =>
  path.join(roundDir, "round.json");

export const reviewFindingsFile = (roundDir: string) =>
  path.join(roundDir, "findings.json");

/** The findings as the orchestrator rules them. */
export const reviewFindingsDocument = (roundDir: string) =>
  path.join(roundDir, "findings.md");

/** The rulings template of the round's findings. */
export const reviewRulingsFile = (roundDir: string) =>
  path.join(roundDir, "rulings.json");

export const reviewPendingFile = (roundDir: string) =>
  path.join(roundDir, "pending.json");

export const targetSnapshotFile = (roundDir: string) =>
  path.join(roundDir, "target.snapshot.md");

export const specSnapshotFile = (roundDir: string) =>
  path.join(roundDir, "spec.snapshot.md");

// Reviewer input holds governed plan/design text; code reviews read the working tree directly.
export const reviewerInputPath = (reviewDir: string, roundNumber: number) =>
  path.join(reviewDir, `round-${roundNumber}.input.md`);

const reviewRoundNumber = (name: string) => {
  const match = /^round-(?<cap1>[1-9]\d*)$/u.exec(name);

  return match ? Number(match[1]) : undefined;
};

const reviewGenerationNumber = (name: string) => {
  const match = /^gen-(?<cap1>\d+)$/u.exec(name);

  return match ? Number(match[1]) : undefined;
};

export const reviewGenerations = (roundDir: string) =>
  entriesOrEmpty(roundDir)
    .flatMap(({ name }) => reviewGenerationNumber(name) ?? [])
    .toSorted((left, right) => left - right);

export const reviewRoundEntries = (names: readonly string[]) =>
  names
    .flatMap((name) => {
      const number = reviewRoundNumber(name);

      return number === undefined ? [] : [{ name, number }];
    })
    .toSorted((left, right) => left.number - right.number);

export const reviewPointer = (session: string, file: string) =>
  toPosixPath(path.relative(session, file));

export type ReviewTarget = string | { base: string; head: string };

// SECTION: Persisted findings

export interface RejectionRequest {
  requestId: string;
  review: string;
  finding: string;
  rulingSeq: number;
  claim: Finding;
  rating?: ReturnType<typeof refutedRating>;
  rationale: string;
  target: ReviewTarget;
  spec: { path: string; hash: string };
  sourceSlots: readonly string[];
}

export type RoundFinding = Finding & {
  recurrence?: { of: string };
  unresolved?: { of: string };
  // The qualified declaration around a code finding, read from the round head.
  symbol?: string;
};

export interface RepositoryChange {
  cwd: string;
  paths: string[];
}

export interface RepositoryCheckState {
  state: "unavailable";
  reason: string;
}

/** What a round's native voices left in the compared checkouts, or why nothing could compare them. */
export interface RepositoryComparison {
  repositoryChanges?: RepositoryChange[];
  repositoryCheck?: RepositoryCheckState;
}

/** A comparison under its durable identity, the last ledger sequence before it was written; the notes that decide it name that sequence. */
export interface RepositoryReport extends RepositoryComparison {
  asOfSeq: number;
}

export interface FindingsValue extends RepositoryReport {
  review: string;
  round: number;
  findings: RoundFinding[];
  // Contrived `degrades`/`minor` findings the review left out of adjudication.
  omitted?: RoundFinding[];
  units: FindingUnit[];
  failed: Extract<SlotOutcome, { state: "failed" }>[];
  // Set only for round 2 and later, once the round's findings are final.
  cause?: RoundCause;
  stepBack?: StepBack;
  wrapUps?: FanoutState["wrapUps"];
  // Reply parse notices, such as dropped unknown finding keys.
  warnings?: string[];
}

export interface ReviewSnapshot {
  artifactPath?: string;
  artifacts?: Hashes;
  spec: { path: string; hash: string };
  target: ReviewTarget;
}

const ROUND_MODES = [
  "full",
  "rereview",
  "narrowed",
  "coverage",
  "confirmation",
] as const;

/**
 * What a round reviews. `full` and `coverage` review the whole target: `full` with every slot in the first round, a rerun, an optional round or a round on an unchanged target, and `coverage` in a later round that closes failed slots.
 * `rereview` and `narrowed` review the change since the previous round, with the full roster or one slot. `confirmation` re-asks only the source slots of pending MUST rejections and re-uses the previous target.
 */
export type RoundMode = (typeof ROUND_MODES)[number];

export type Round = ReviewSnapshot & {
  round: number;
  generation: number;
  cap: number;
  level: Level;
  pins: string | null;
  roster: RosterSlot[];
  mode: RoundMode;
  /** The mode and its comparison as the reviewer reads them. */
  scope: string;
  startSeq: number;
  underfill?: Underfill;
  contextMapPath?: string;
  /** The slots of a coverage round: the open ones, or the full roster. */
  coverage?: "open" | "full";
  coverageUse?: "free" | "grant";
  /** Set on a round that no finding required; a `past-ceiling` one raises the ceiling. */
  optional?: "in-ceiling" | "past-ceiling";
  interRound?: InterRound;
  requests?: readonly RejectionRequest[];
  rulingSnapshot: string;
};

export const sameReviewCapture = (
  round: ReviewSnapshot,
  capture: ReviewSnapshot
) =>
  round.artifactPath === capture.artifactPath &&
  round.spec.hash === capture.spec.hash &&
  round.spec.path === capture.spec.path &&
  JSON.stringify(round.target) === JSON.stringify(capture.target) &&
  JSON.stringify(round.artifacts) === JSON.stringify(capture.artifacts);

/** Whether the reviewed target, or the MUST rulings when `snapshot` is given, moved since the round started. */
export const roundMoved = (
  round: Round,
  capture: ReviewSnapshot,
  snapshot: string | null
) =>
  !sameReviewCapture(round, capture) ||
  (snapshot !== null && round.rulingSnapshot !== snapshot);

export const reviewRulingSnapshot = (
  review: string,
  prior: readonly Pick<FindingsValue, "findings">[],
  rows: readonly LedgerRecord<"ruling">[]
) =>
  JSON.stringify(
    prior.flatMap((value) =>
      value.findings.flatMap((finding) => {
        const history = findingRulings(rows, review, finding.id);

        return gatingSeverity(finding, history) === "MUST"
          ? [[finding.id, history.findLast(shapesRound)?.seq ?? 0]]
          : [];
      })
    )
  );

export const recoveryTargetHash = ({
  base,
  head,
}: {
  base: string;
  head: string;
}) => sha256(JSON.stringify({ base, head }));

export const label = (target: ReviewTarget) =>
  typeof target === "string" ? target : target.head;

// An artifact target is a bare hash, so it has no base or head.
export const baseOf = (target: ReviewTarget) =>
  typeof target === "string" ? undefined : target.base;

export const headOf = (target: ReviewTarget) =>
  typeof target === "string" ? undefined : target.head;

// SECTION: Stored shapes
// One guard per stored file. Each proves the fields its readers rely on, not every field the writer sets.

type StoredRosterSlot = Partial<RosterSlot> &
  Pick<RosterSlot, "slot" | "models">;

type RoundFile = Pick<Round, "round" | "generation" | "cap"> & {
  roster: StoredRosterSlot[];
  level?: unknown;
};

interface FindingsFileEntry {
  id: string;
  defect?: string;
  severity?: string;
  impact?: unknown;
  trigger?: unknown;
  sources?: string[];
  recurrence?: { of: string };
  unresolved?: { of: string };
  origin?: string;
}

type FindingsFile = Partial<Pick<FindingsValue, "review" | "cause">> & {
  findings: FindingsFileEntry[];
};

export const isRoundFile = (value: unknown): value is RoundFile =>
  isRecord(value) &&
  isPositiveInteger(value["round"]) &&
  isPositiveInteger(value["generation"]) &&
  Number.isSafeInteger(value["cap"]) &&
  Array.isArray(value["roster"]) &&
  value["roster"].every(
    (slot) =>
      isRecord(slot) &&
      typeof slot["slot"] === "string" &&
      isStringList(slot["models"])
  );

/** A document's hash, which comes with its path, or two commits. */
const isReviewedTarget = (target: unknown, artifactPath: unknown) =>
  isRecord(target)
    ? isGitObjectId(target["base"]) && isGitObjectId(target["head"])
    : isNonBlank(target) && isNonBlank(artifactPath);

const isStartedRound = (value: unknown): value is Round =>
  isRoundFile(value) &&
  isRecord(value) &&
  ROUND_MODES.some((mode) => mode === value["mode"]) &&
  isLevel(value.level) &&
  Number.isSafeInteger(value["startSeq"]) &&
  isRecord(value["spec"]) &&
  isNonBlank(value["spec"]["path"]) &&
  isNonBlank(value["spec"]["hash"]) &&
  isReviewedTarget(value["target"], value["artifactPath"]);

const storedRound = (roundDir: string) =>
  readStoredAs(reviewRoundFile(roundDir), isStartedRound);

/** The round's round.json, or null when the round never started; a malformed or wrong-shaped file refuses as `review-corrupt`, and any other read error is rethrown. */
export const readRound = (roundDir: string) =>
  valueOrRefuse(storedRound(roundDir));

/** Whether a round judged the target; a confirmation-only round only re-asks rejections of the target that the round before it judged. */
export const isSubstantive = ({ mode }: Pick<Round, "mode">) =>
  mode !== "confirmation";

/** Whether a round reviewed the whole target, so its completions close failed slots. */
export const isWholeTargetRound = ({ mode }: Pick<Round, "mode">) =>
  mode === "full" || mode === "coverage";

/** Whether recovery can name a round's files and commits. */
export const isRecoveryRound = ({ target, roster }: Round) =>
  typeof target !== "string" && roster.every(({ slot }) => isSlotLabel(slot));

export const isFindingsFile = (value: unknown): value is FindingsFile =>
  isRecord(value) &&
  Array.isArray(value["findings"]) &&
  value["findings"].every(
    (finding) => isRecord(finding) && typeof finding["id"] === "string"
  );

/** A finalized round's findings: finalization always writes the failed slots beside the findings. */
export const isFinalizedFindings = (value: unknown): value is FindingsValue =>
  isFindingsFile(value) && isRecord(value) && Array.isArray(value["failed"]);

const isSavedFindings = (value: unknown): value is FindingsValue =>
  isFindingsFile(value);

// SECTION: Saved rounds

/** One `round-<n>` directory of a review. Each caller decides whether a file that it cannot trust refuses or drops the round. */
export interface SavedRound {
  number: number;
  dir: string;
  round: Stored<Round>;
  findings: Stored<FindingsValue>;
  /** Whether the round finalized: its findings file exists, readable or not. */
  complete: boolean;
}

export const savedRound = (reviewDir: string, number: number): SavedRound => {
  const dir = reviewRoundDirectory(reviewDir, number);
  const findings = readStoredAs(reviewFindingsFile(dir), isSavedFindings);

  return {
    number,
    dir,
    round: storedRound(dir),
    findings,
    complete: findings.state !== "missing",
  };
};

/** Undefined without a readable findings file. */
export const storedFindings = (
  session: string,
  review: string,
  round: number
) => {
  const { findings } = savedRound(reviewDirectory(session, review), round);

  return findings.state === "ok" ? findings.value : undefined;
};

export const savedRounds = (reviewDir: string) =>
  reviewRoundEntries(entriesOrEmpty(reviewDir).map((entry) => entry.name)).map(
    ({ number }) => savedRound(reviewDir, number)
  );

export interface FinishedRound {
  dir: string;
  metadata: Round;
  findings: FindingsValue;
}

/** The rounds that kept their findings; a malformed file refuses as `review-corrupt`. */
export const finishedRounds = (rounds: readonly SavedRound[]) =>
  rounds.flatMap(({ dir, round, findings }): FinishedRound[] => {
    const metadata = valueOrRefuse(round);
    const reported = valueOrRefuse(findings);

    return metadata && reported ? [{ dir, metadata, findings: reported }] : [];
  });

/** The last of `rounds`, oldest first, that judged the target, with its findings and those of the later confirmation-only rounds, which read the same text. */
export const latestReview = (rounds: readonly FinishedRound[]) => {
  const at = rounds.findLastIndex(({ metadata }) => isSubstantive(metadata));
  const reviewed = rounds[at];

  return (
    reviewed && {
      dir: reviewed.dir,
      metadata: reviewed.metadata,
      findings: rounds.slice(at).flatMap(({ findings }) => findings.findings),
    }
  );
};

// SECTION: Completed rounds

interface RoundedFinding {
  id: string;
  severity: Severity;
  impact?: unknown;
  trigger?: unknown;
  recurrenceOf?: string;
  unresolvedOf?: string;
}

export interface CompletedRound {
  round: number;
  base: string;
  head: string;
  spec: Round["spec"];
  startSeq: number;
  /** Whether a slot of the current generation finished; false for a confirmation round, which only re-asks rejections. */
  done: boolean;
  findings: RoundedFinding[];
}

const hasDoneSlot = (dir: string, generation: number, strict: boolean) =>
  readSlots(reviewGenerationDirectory(dir, generation)).some((slot) => {
    if (slot.state === "unreadable") {
      throw slot.error;
    }

    if (slot.state === "malformed" && strict) {
      corruptReview(slot.file);
    }

    return slot.state === "ok" && slot.value.state === "done";
  });

const roundedFindings = (read: Stored<FindingsValue>, strict: boolean) => {
  if (read.state !== "ok") {
    if (strict) {
      valueOrRefuse(read);
    }

    return [];
  }

  return read.value.findings.flatMap((entry): RoundedFinding[] => {
    const { id, severity, impact, trigger } = entry;

    if (!isSeverity(severity)) {
      return strict ? corruptReview(read.file) : [];
    }

    return [
      {
        id,
        severity,
        impact,
        trigger,
        ...(entry.recurrence && { recurrenceOf: entry.recurrence.of }),
        ...(entry.unresolved && { unresolvedOf: entry.unresolved.of }),
      },
    ];
  });
};

/** Null when a lenient read drops the round or `applies` rejects it. */
const roundHeader = (
  saved: Stored<Round>,
  applies: (round: Round) => boolean,
  strict: boolean
) => {
  if (saved.state === "unreadable") {
    throw saved.error;
  }

  if (saved.state !== "ok" || typeof saved.value.target === "string") {
    return strict ? corruptReview(saved.file) : null;
  }

  return applies(saved.value)
    ? { ...saved.value, ...saved.value.target }
    : null;
};

/**
 * Every round of one review (the integration review by default) that kept a findings file, oldest first, with its reviewed head, start and findings.
 * A round without a findings file never finalized and is skipped. Strict reads refuse a stored file that cannot be trusted as `review-corrupt`;
 * lenient reads drop such a round (or finding) instead. An I/O error on a round file is rethrown in both modes.
 */
export const completedReviewRounds = (
  session: string,
  {
    review = INTEGRATION_REVIEW,
    applies = () => true,
    strict = false,
  }: {
    review?: string;
    applies?: (round: Round) => boolean;
    strict?: boolean;
  } = {}
) =>
  savedRounds(reviewDirectory(session, review)).flatMap(
    ({ number, dir, round, findings, complete }): CompletedRound[] => {
      const header =
        complete || round.state === "unreadable"
          ? roundHeader(round, applies, strict)
          : null;

      if (!header) {
        return [];
      }

      const { base, head, spec, generation, startSeq } = header;

      return [
        {
          round: number,
          base,
          head,
          spec,
          startSeq,
          done: isSubstantive(header) && hasDoneSlot(dir, generation, strict),
          findings: roundedFindings(findings, strict),
        },
      ];
    }
  );

/** The round that later gates and lite reviews treat as the one reviewed: the last finished round that did not only re-ask rejections. */
export const reviewedRound = (rounds: readonly CompletedRound[]) =>
  rounds.findLast((round) => round.done);

// SECTION: Review tree

interface ScannedRound {
  review: string;
  dir: string;
  round: Stored<unknown>;
  /** Slot files of the current generation, read only when round.json has the round shape. */
  slots: Stored<SlotOutcome>[];
  findings: Stored<unknown>;
  /** Generation directories, plus the current generation. */
  generations: number[];
}

/** A directory that cannot be listed adds its error to `unreadable` and lists nothing. */
export const scanReviews = (session: string) => {
  const unreadable: unknown[] = [];

  const directories = (directory: string) => {
    try {
      return entriesOrEmpty(directory)
        .filter((entry) => entry.isDirectory())
        .toSorted((a, b) => a.name.localeCompare(b.name));
    } catch (error) {
      unreadable.push(error);

      return [];
    }
  };

  const slots = (dir: string, generation: number) => {
    try {
      return readSlots(reviewGenerationDirectory(dir, generation));
    } catch (error) {
      unreadable.push(error);

      return [];
    }
  };

  const rounds: ScannedRound[] = [];

  for (const reviewEntry of directories(reviewRoot(session))) {
    const reviewDir = reviewDirectory(session, reviewEntry.name);

    for (const roundEntry of directories(reviewDir).filter(
      (entry) => reviewRoundNumber(entry.name) !== undefined
    )) {
      const dir = path.join(reviewDir, roundEntry.name);
      const round = readStored(reviewRoundFile(dir));

      const current =
        round.state === "ok" && isRoundFile(round.value)
          ? round.value.generation
          : undefined;

      const generations = directories(dir).flatMap(
        (entry) => reviewGenerationNumber(entry.name) ?? []
      );

      rounds.push({
        review: reviewEntry.name,
        dir,
        round,
        slots: current === undefined ? [] : slots(dir, current),
        findings: readStored(reviewFindingsFile(dir)),
        generations: [
          ...new Set([
            ...generations,
            ...(current === undefined ? [] : [current]),
          ]),
        ].toSorted((a, b) => a - b),
      });
    }
  }

  return { rounds, unreadable };
};

export type ReviewRound = RoundFile & {
  startSeq?: number;
  review: string;
  slots: SlotOutcome[];
  findings: FindingsFile | null;
};

export const slotRecord = (
  { roster, slots }: Pick<ReviewRound, "roster" | "slots">,
  slot: string
) => {
  const outcome = slots.find((value) => value.slot === slot);

  return {
    target: roster.find((value) => value.slot === slot),
    outcome,
    responder: outcome?.state === "done" ? outcome.responder : undefined,
  };
};

/** A malformed file refuses as `review-corrupt`. */
export const readReviews = (session: string) => {
  const { rounds, unreadable } = scanReviews(session);

  if (unreadable.length > 0) {
    throw unreadable[0];
  }

  return rounds
    .flatMap((scanned): ReviewRound[] => {
      const round = valueOrRefuse(scanned.round);

      if (!isRoundFile(round)) {
        return [];
      }

      const bySlot = new Map<string, SlotOutcome>();

      for (const slot of scanned.slots) {
        const outcome = valueOrRefuse(slot);

        if (
          outcome !== null &&
          round.roster.some((entry) => entry.slot === outcome.slot)
        ) {
          bySlot.set(outcome.slot, outcome);
        }
      }

      const findings = valueOrRefuse(scanned.findings);

      return [
        {
          review: scanned.review,
          round: round.round,
          cap: round.cap,
          roster: round.roster,
          generation: round.generation,
          ...("startSeq" in round &&
            typeof round.startSeq === "number" && {
              startSeq: round.startSeq,
            }),
          slots: round.roster.flatMap((slot) => {
            const outcome = bySlot.get(slot.slot);

            return outcome ? [outcome] : [];
          }),
          findings: isFindingsFile(findings) ? findings : null,
        },
      ];
    })
    .toSorted((a, b) => a.review.localeCompare(b.review) || a.round - b.round);
};

// SECTION: Artifact rounds

export const recordsArtifact = (
  { artifactPath }: Pick<Round, "artifactPath">,
  real: string
) => artifactPath !== undefined && canonical(artifactPath) === real;

/** Whether a round's saved round.json records this artifact path; plan and design review IDs hold only the basename. */
export const roundRecordsArtifact = (
  reviewDir: string,
  number: number,
  artifact: string
) => {
  const { round } = savedRound(reviewDir, number);

  return (
    round.state === "ok" && recordsArtifact(round.value, canonical(artifact))
  );
};

/** The latest review of this artifact; a round with a file that cannot be read is not finished. */
export const latestArtifactReview = (reviewDir: string, artifact: string) => {
  const real = canonical(artifact);

  return latestReview(
    savedRounds(reviewDir).flatMap(({ dir, round, findings }) =>
      round.state === "ok" &&
      recordsArtifact(round.value, real) &&
      findings.state === "ok"
        ? [{ dir, metadata: round.value, findings: findings.value }]
        : []
    )
  );
};
