import fs from "node:fs";
import path from "node:path";

import { nodeErrorCode } from "../lib/fs-ext.ts";
import { sha256 } from "../lib/hash.ts";
import { isNonBlank, isRecord } from "../lib/json.ts";
import { isLevel } from "../lib/level.ts";
import type { Level } from "../lib/level.ts";
import { statePath } from "../lib/session-paths.ts";
import { validSessionId } from "../lib/session.ts";
import type { Underfill, RosterSlot } from "../policy/roster.ts";
import type { FindingUnit } from "./domain/finding-units.ts";
import {
  INTEGRATION_REVIEW,
  isGitObjectId,
  isSlotLabel,
  reviewId,
} from "./domain/ids.ts";
import type { InterRound } from "./domain/prompt.ts";
import { toPosixPath } from "./domain/relative-path.ts";
import type { ConfirmationDecision } from "./domain/report.ts";
import {
  findingRulings,
  gatingSeverity,
  isSeverity,
  shapesRound,
} from "./domain/severity.ts";
import type { refutedRating } from "./domain/severity.ts";
import type {
  Finding,
  RoundCause,
  Severity,
  StepBack,
} from "./domain/types.ts";
import { slotFile, SLOTS_DIR } from "./fanout/state.ts";
import type { FanoutState, PriorSession, SlotOutcome } from "./fanout/state.ts";
import { ToolError } from "./output.ts";
import type { Hashes, LedgerRecord } from "./records.ts";

/** Real path when it resolves, else the resolved input, so a missing file still compares by path. */
export const canonical = (file: string) => {
  try {
    return fs.realpathSync.native(file);
  } catch {
    return path.resolve(file);
  }
};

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

/** The diff packet of a generation, saved so a re-entered round renders the same prompt. */
export const reviewPacketFile = (generationDir: string) =>
  path.join(generationDir, "diff-packet.md");

export const reviewSlotsDirectory = (roundDir: string, generation: number) =>
  path.join(reviewGenerationDirectory(roundDir, generation), SLOTS_DIR);

export const reviewRoundFile = (roundDir: string) =>
  path.join(roundDir, "round.json");

export const reviewFindingsFile = (roundDir: string) =>
  path.join(roundDir, "findings.json");

export const reviewPendingFile = (roundDir: string) =>
  path.join(roundDir, "pending.json");

/** The governed target text a plan or design round reviewed. */
export const targetSnapshotFile = (roundDir: string) =>
  path.join(roundDir, "target.snapshot.md");

/** The spec text a plan or design round reviewed against. */
export const specSnapshotFile = (roundDir: string) =>
  path.join(roundDir, "spec.snapshot.md");

export const reviewAttemptsFile = (generationDir: string) =>
  path.join(generationDir, "attempts.json");

// Reviewer input holds governed plan/design text; code reviews read the working tree directly.
export const reviewerInputPath = (reviewDir: string, roundNumber: number) =>
  path.join(reviewDir, `round-${roundNumber}.input.md`);

export const reviewRoundNumber = (name: string) => {
  const match = /^round-(?<cap1>[1-9]\d*)$/u.exec(name);

  return match ? Number(match[1]) : undefined;
};

export const reviewGenerationNumber = (name: string) => {
  const match = /^gen-(?<cap1>\d+)$/u.exec(name);

  return match ? Number(match[1]) : undefined;
};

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
  sourceSlots: string[];
}

export type RejectionReply = RejectionRequest & {
  sourceSlot: string;
  responder?: Extract<SlotOutcome, { state: "done" }>["responder"];
  decision: ConfirmationDecision;
  replyRationale: string;
};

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
  cap: number;
  level: string;
  findings: RoundFinding[];
  // Contrived `degrades`/`minor` findings the review left out of adjudication.
  omitted?: RoundFinding[];
  units: FindingUnit[];
  clusters: { file: string; findings: string[] }[];
  failed: Extract<SlotOutcome, { state: "failed" }>[];
  // Set only for round 2 and later, once the round's findings are final.
  cause?: RoundCause;
  stepBack?: StepBack;
  confirmations?: RejectionReply[];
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
 * What a round reviews. `full` and `coverage` review the whole target: the first round or a rerun with every slot, and a later round that closes failed slots.
 * `rereview` and `narrowed` review the change since the previous round, with the full roster or one slot. `confirmation` re-asks only the source slots of pending MUST rejections and re-uses the previous target.
 */
export type RoundMode = (typeof ROUND_MODES)[number];

export type Round = ReviewSnapshot & {
  round: number;
  generation: number;
  cap: number;
  level: Level;
  pins?: string | null;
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
  interRound?: InterRound;
  requests?: readonly RejectionRequest[];
  rulingSnapshot: string;
};

export const sameReviewCapture = (
  round: ReviewSnapshot,
  capture: ReviewSnapshot
) =>
  (round.artifactPath === undefined ||
    round.artifactPath === capture.artifactPath) &&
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

// SECTION: Stored reads
// Readers return what they found; each caller decides whether a missing, malformed, unreadable or wrong-shaped file refuses, warns, counts or is skipped.

export type Stored<T> =
  | { file: string; state: "missing" }
  /** Not JSON, or JSON that its guard rejects. */
  | { file: string; state: "malformed"; error: Error }
  | { file: string; state: "unreadable"; error: unknown }
  | { file: string; state: "ok"; value: T };

export const readStored = (file: string): Stored<unknown> => {
  let text: string;

  try {
    text = fs.readFileSync(file, "utf-8");
  } catch (error) {
    return nodeErrorCode(error) === "ENOENT"
      ? { file, state: "missing" }
      : { file, state: "unreadable", error };
  }

  try {
    return { file, state: "ok", value: JSON.parse(text) };
  } catch (error) {
    if (error instanceof SyntaxError) {
      return { file, state: "malformed", error };
    }

    throw error;
  }
};

/** A stored file whose value `guard` proves; a value of another shape reads as malformed. */
export const readStoredAs = <T>(
  file: string,
  guard: (value: unknown) => value is T
): Stored<T> => {
  const read = readStored(file);

  if (read.state !== "ok") {
    return read;
  }

  return guard(read.value)
    ? { file, state: "ok", value: read.value }
    : { file, state: "malformed", error: new TypeError("unexpected shape") };
};

const corruptReview = (file: string): never => {
  throw new ToolError(2, "review-corrupt", `Malformed review JSON at ${file}`);
};

/** The value, or null for a missing file; a malformed file refuses as `review-corrupt`, and any other read error is rethrown. */
export const valueOrRefuse = <T>(read: Stored<T>) => {
  if (read.state === "ok") {
    return read.value;
  }

  if (read.state === "missing") {
    return null;
  }

  if (read.state === "malformed") {
    return corruptReview(read.file);
  }

  throw read.error;
};

export const entriesOrEmpty = (directory: string) => {
  try {
    return fs.readdirSync(directory, { withFileTypes: true });
  } catch (error) {
    if (nodeErrorCode(error) === "ENOENT") {
      return [];
    }

    throw error;
  }
};

// SECTION: Stored shapes
// One guard per stored file. Each proves the fields its readers rely on, not every field the writer sets.

type StoredRosterSlot = Partial<RosterSlot> & { slot: string };

type RoundFile = Pick<Round, "round" | "generation" | "cap"> & {
  roster: StoredRosterSlot[];
};

interface FindingsFileEntry {
  id: string;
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

const isPositiveInteger = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 1;

export const isRoundFile = (value: unknown): value is RoundFile =>
  isRecord(value) &&
  isPositiveInteger(value["round"]) &&
  isPositiveInteger(value["generation"]) &&
  Number.isSafeInteger(value["cap"]) &&
  Array.isArray(value["roster"]) &&
  value["roster"].every(
    (slot) => isRecord(slot) && typeof slot["slot"] === "string"
  );

// `start()` is the only round.json writer and sets every Round field; the guard proves the fields readers key on.
const isStartedRound = (value: unknown): value is Round =>
  isRoundFile(value) &&
  isRecord(value) &&
  ROUND_MODES.some((mode) => mode === value["mode"]);

const storedRound = (roundDir: string) =>
  readStoredAs(reviewRoundFile(roundDir), isStartedRound);

/** The round's round.json, or null when the round never started; a malformed or wrong-shaped file refuses as `review-corrupt`, and any other read error is rethrown. */
export const readRound = (roundDir: string) =>
  valueOrRefuse(storedRound(roundDir));

/** Whether a round reviewed the whole target, so its completions close failed slots. */
export const isWholeTargetRound = ({ mode }: Pick<Round, "mode">) =>
  mode === "full" || mode === "coverage";

/** A code round that recovery can resume: a Git target, the round's level and start, and labelled roster slots. */
export const isRecoveryRound = (value: unknown): value is Round => {
  if (!isStartedRound(value) || !isRecord(value)) {
    return false;
  }

  const { cap, startSeq, spec, target, roster } = value;

  return (
    isLevel(value.level) &&
    cap >= 0 &&
    typeof startSeq === "number" &&
    Number.isSafeInteger(startSeq) &&
    startSeq >= 0 &&
    typeof value.scope === "string" &&
    isRecord(spec) &&
    typeof spec.hash === "string" &&
    typeof spec.path === "string" &&
    isRecord(target) &&
    isGitObjectId(target.base) &&
    isGitObjectId(target.head) &&
    roster.length > 0 &&
    roster.every((slot) => isSlotLabel(slot.slot))
  );
};

export const isSlotOutcome = (value: unknown): value is SlotOutcome =>
  isRecord(value) &&
  typeof value["slot"] === "string" &&
  (value["state"] === "done" ||
    value["state"] === "native" ||
    value["state"] === "failed");

export const isFindingsFile = (value: unknown): value is FindingsFile =>
  isRecord(value) &&
  Array.isArray(value["findings"]) &&
  value["findings"].every(
    (finding) => isRecord(finding) && typeof finding["id"] === "string"
  );

/** A finalized round's findings: finalization always writes the failed slots beside the findings. */
export const isFinalizedFindings = (value: unknown): value is FindingsValue =>
  isFindingsFile(value) && isRecord(value) && Array.isArray(value["failed"]);

// `finalizeRound` builds every findings file; the guard proves the fields readers key on.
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

/** Every round of one review, oldest first; a missing review directory has none. */
export const savedRounds = (reviewDir: string) =>
  reviewRoundEntries(entriesOrEmpty(reviewDir).map((entry) => entry.name)).map(
    ({ number }) => savedRound(reviewDir, number)
  );

// SECTION: Completed rounds

/** One finding of a saved round, reduced to what delivery gates read. */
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
  head: string;
  generation: number;
  startSeq: number;
  confirmationOnly: boolean;
  /** Whether a slot of the current generation finished; a confirmation-only round never has one. */
  done: boolean;
  findings: RoundedFinding[];
}

/** Whether a round names the bound spec and target that a selection reads. */
export const isBoundRound = (round: Pick<Round, "spec" | "target">) =>
  isRecord(round.spec) && isNonBlank(round.spec.path) && Boolean(round.target);

/** Whether any slot file of the round's generation holds a finished review; the first one that does ends the read. */
const hasDoneSlot = (dir: string, generation: number, strict: boolean) => {
  const slots = reviewSlotsDirectory(dir, generation);

  return entriesOrEmpty(slots).some((entry) => {
    if (!entry.isFile() || !entry.name.endsWith(".json")) {
      return false;
    }

    const file = path.join(slots, entry.name);
    const slot = readStored(file);

    if (slot.state === "unreadable") {
      throw slot.error;
    }

    if (slot.state === "malformed" && strict) {
      corruptReview(file);
    }

    return (
      slot.state === "ok" &&
      isRecord(slot.value) &&
      slot.value["state"] === "done"
    );
  });
};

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

/** The reviewed head, generation and start of one saved round, or null when a lenient read drops it or `applies` rejects it. */
const roundHeader = (
  saved: Stored<Round>,
  applies: (round: Round) => boolean,
  strict: boolean
) => {
  const drop = () => (strict ? corruptReview(saved.file) : null);

  if (saved.state === "unreadable") {
    throw saved.error;
  }

  if (saved.state !== "ok") {
    return drop();
  }

  const { value } = saved;
  // A lenient read keeps a round that lacks the spec and target that `applies` reads.
  const bound = isBoundRound(value);

  if (strict && !bound) {
    return corruptReview(saved.file);
  }

  if (bound && !applies(value)) {
    return null;
  }

  const { generation, startSeq } = value;
  const head = headOf(value.target);

  if (
    !isGitObjectId(head) ||
    (strict && !(Number.isSafeInteger(startSeq) && startSeq >= 0))
  ) {
    return drop();
  }

  return {
    head,
    generation,
    startSeq: startSeq ?? 0,
    confirmationOnly: value.mode === "confirmation",
  };
};

/**
 * Every round of one review (the integration review by default) that kept a findings file, oldest first, with its reviewed head, generation, start and findings.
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

      return header
        ? [
            {
              round: number,
              ...header,
              done:
                !header.confirmationOnly &&
                hasDoneSlot(dir, header.generation, strict),
              findings: roundedFindings(findings, strict),
            },
          ]
        : [];
    }
  );

/** The round that later gates and lite reviews treat as the one reviewed: the last finished round that did not only re-ask rejections. */
export const reviewedRound = (rounds: readonly CompletedRound[]) =>
  rounds.findLast((round) => round.done && !round.confirmationOnly);

/** The session in which a source slot's own CLI voice answered in one generation; undefined for any other answer or an unreadable file. */
export const priorSlotSession = (
  roundDir: string,
  generation: number,
  slot: string
): PriorSession | undefined => {
  const dir = reviewGenerationDirectory(roundDir, generation);
  const outcome = readStored(slotFile(dir, slot));
  const state = readStored(path.join(dir, "logs", `${slot}.state.json`));

  if (
    outcome.state !== "ok" ||
    !isRecord(outcome.value) ||
    outcome.value["state"] !== "done" ||
    !isRecord(outcome.value["responder"]) ||
    outcome.value["responder"]["native"] !== false ||
    outcome.value["responder"]["slot"] !== slot ||
    state.state !== "ok" ||
    !isRecord(state.value) ||
    state.value["physicalSlot"] !== slot
  ) {
    return undefined;
  }

  const { platform, model, mode } = state.value;
  const saved = state.value["sessionId"];
  const sessionId = typeof saved === "string" ? validSessionId(saved) : null;

  return sessionId !== null &&
    typeof platform === "string" &&
    (typeof model === "string" || model === null) &&
    typeof mode === "string"
    ? {
        sessionId,
        platform,
        model,
        mode,
        sessionUsage: state.value["sessionUsage"],
        usageBaseline: state.value["usageBaseline"],
        usageWindowEndMs: state.value["usageWindowEndMs"],
      }
    : undefined;
};

// SECTION: Review tree

interface ScannedRound {
  review: string;
  dir: string;
  round: Stored<unknown>;
  /** Slot files of the current generation, read only when round.json has the round shape. */
  slots: Stored<unknown>[];
  findings: Stored<unknown>;
  /** Generation directories, plus the current generation. */
  generations: number[];
}

/** Every `round-<n>` directory of every review, by name; a directory that cannot be listed adds its error to `unreadable` and lists nothing. */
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

  const slotFiles = (directory: string) => {
    try {
      return entriesOrEmpty(directory)
        .filter((entry) => entry.isFile() && entry.name.endsWith(".json"))
        .toSorted((a, b) => a.name.localeCompare(b.name))
        .map((entry) => readStored(path.join(directory, entry.name)));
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
        slots:
          current === undefined
            ? []
            : slotFiles(reviewSlotsDirectory(dir, current)),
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
  review: string;
  slots: SlotOutcome[];
  findings: FindingsFile | null;
};

/** Initialized rounds with their current-generation slots and findings; a malformed file refuses as `review-corrupt`. */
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
          isSlotOutcome(outcome) &&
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

const recordsArtifact = (round: Pick<Round, "artifactPath">, real: string) =>
  typeof round.artifactPath === "string" &&
  canonical(round.artifactPath) === real;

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

/** The newest completed round that recorded this artifact path; a round with a file that cannot be read is not completed. */
export const latestArtifactRound = (reviewDir: string, artifact: string) => {
  const real = canonical(artifact);

  return savedRounds(reviewDir)
    .flatMap(({ number, dir, round, findings }) =>
      round.state === "ok" &&
      recordsArtifact(round.value, real) &&
      findings.state === "ok"
        ? [
            {
              number,
              dir,
              spec: round.value.spec,
              findings: findings.value.findings,
            },
          ]
        : []
    )
    .at(-1);
};

/** The last finished round of a plan's review whose reviewed hash `covers` accepts, with its findings; undefined when none. A round counts once it records the plan path, kept findings and has a finished slot of its generation; a confirmation-only round never counts. A malformed file refuses as `review-corrupt`. */
export const finishedPlanRound = (
  session: string,
  plan: string,
  covers: (reviewedHash: string) => boolean
) => {
  const real = canonical(plan);

  for (const saved of savedRounds(
    reviewDirectory(session, reviewId("plan", plan))
  ).toReversed()) {
    const { number, dir, findings, complete } = saved;
    const round = valueOrRefuse(saved.round);

    if (
      round !== null &&
      complete &&
      round.mode !== "confirmation" &&
      typeof round.target === "string" &&
      recordsArtifact(round, real) &&
      covers(round.target) &&
      hasDoneSlot(dir, round.generation, true)
    ) {
      return { number, findings: roundedFindings(findings, true) };
    }
  }

  // oxlint-disable-next-line unicorn/no-useless-undefined -- explicit undefined keeps consistent-return satisfied across the found and absent branches.
  return undefined;
};
