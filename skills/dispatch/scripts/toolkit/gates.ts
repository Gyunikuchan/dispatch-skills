import type { PhasePolicy } from "../lib/config-types.ts";
import { DEFAULT_LEVEL, isLevel, isUserLevel } from "../lib/level.ts";
import type { Level } from "../lib/level.ts";
import type { RefusalReason } from "../lib/tool-error.ts";
import { codeReviewRequired, planApprovalRequired } from "../policy/roster.ts";
import type { HandlerContext } from "./handler.ts";
import { phasesOf } from "./host-config.ts";
import { currentHashes } from "./ledger.ts";
import { refuse } from "./output.ts";
import { artifactKinds, binding, latest, rowsOf } from "./records.ts";
import type { Fold, Hashes, LedgerRecord } from "./records.ts";

type ApprovalChainResult =
  | { allowed: true }
  | { allowed: false; reason: "unrecorded-change" | "intent-change" };

const walkEdits = (start: string, rows: readonly LedgerRecord<"edit">[]) => {
  let hash = start;

  for (const edit of rows) {
    if (edit.data.before !== hash) {
      return { allowed: false as const, reason: "unrecorded-change" as const };
    }

    if (edit.data.class !== "non-intent") {
      return { allowed: false as const, reason: "intent-change" as const };
    }

    hash = edit.data.after;
  }

  return { allowed: true as const, hash };
};

/** Edit history before the last edit that starts at `hash` is unrelated to that hash. */
export const editsFrom = (
  fold: Fold,
  artifact: string,
  hash: string,
  beforeSeq = Infinity
) => {
  const edits = rowsOf(fold, "edit").filter(
    (row) => row.data.artifact === artifact && row.seq < beforeSeq
  );

  const start = edits.findLastIndex((edit) => edit.data.before === hash);

  return start === -1 ? [] : edits.slice(start);
};

/** Without an approval seq, every edit counts as before the approval. */
export const approvalChain = (
  fold: Fold,
  artifact: string,
  approved: string,
  current: string | null | undefined,
  approvalSeq = Infinity
): ApprovalChainResult => {
  const baselines = [approved];

  const chain = walkEdits(
    approved,
    editsFrom(fold, artifact, approved, approvalSeq)
  );

  if (chain.allowed && chain.hash !== approved) {
    baselines.push(chain.hash);
  }

  const after = rowsOf(fold, "edit").filter(
    (row) => row.data.artifact === artifact && row.seq > approvalSeq
  );

  let failure: ApprovalChainResult | undefined;

  for (const baseline of baselines) {
    const reached = walkEdits(baseline, after);

    if (!reached.allowed) {
      failure ??= reached;
      continue;
    }

    if (reached.hash === current) {
      return { allowed: true };
    }

    failure ??= { allowed: false, reason: "unrecorded-change" };
  }

  return failure ?? { allowed: false, reason: "unrecorded-change" };
};

interface GateRefusal {
  allowed: false;
  reason: RefusalReason;
  artifact?: string;
}

type GateResult =
  | { allowed: true; reason?: never; artifact?: never }
  | GateRefusal;

export const gateEvidence = ({ reason, artifact }: GateRefusal) =>
  artifact === undefined ? reason : `${reason}: ${artifact}`;

export const recordedLevel = (fold: Fold): Level =>
  latest(fold, "level")?.data.level ?? DEFAULT_LEVEL;

/** Undefined for an explicit value that names no level, which each caller refuses in its own terms. */
export const selectedLevel = (
  fold: Fold,
  explicit?: string
): Level | undefined => {
  const level = explicit ?? recordedLevel(fold);

  return isLevel(level) ? level : undefined;
};

export const levelGate = (fold: Fold, level?: string): GateResult => {
  const selected = latest(fold, "level");
  const resolvedLevel = selectedLevel(fold, level);

  if (
    isUserLevel(resolvedLevel) &&
    (selected?.by !== "user" || selected.data.level !== resolvedLevel)
  ) {
    return { allowed: false, reason: "level-unapproved" };
  }

  return { allowed: true };
};

// Fail closed: a missing spec hash or confirm record cannot match, so the spec is never implicitly confirmed.
export const confirmGate = (
  fold: Fold,
  specHash: string | null | undefined
): GateResult => {
  const confirmed = latest(fold, "confirm")?.data.spec;

  if (
    typeof specHash !== "string" ||
    confirmed === undefined ||
    !approvalChain(fold, "spec", confirmed, specHash).allowed
  ) {
    return { allowed: false, reason: "missing-confirmation" };
  }

  return { allowed: true };
};

export const planApprovalSkipped = (
  fold: Fold,
  policy: PhasePolicy | undefined
) => !planApprovalRequired(policy, recordedLevel(fold));

export const codeReviewOwed = (fold: Fold, policy: PhasePolicy | undefined) =>
  codeReviewRequired(policy, recordedLevel(fold));

export const gate = (
  fold: Fold,
  current: Hashes,
  policy: PhasePolicy | undefined
): GateResult => {
  const decision = levelGate(fold);

  if (!decision.allowed) {
    return decision;
  }

  const confirmation = confirmGate(fold, current.spec);

  if (!confirmation.allowed) {
    return confirmation;
  }

  if (planApprovalSkipped(fold, policy)) {
    return { allowed: true };
  }

  const approval = latest(fold, "approval");
  const artifacts = artifactKinds(binding(fold) ?? {});

  if (
    !approval ||
    artifacts.some((kind) => !Object.hasOwn(approval.data, kind))
  ) {
    return { allowed: false, reason: "missing-approval" };
  }

  const approved = approval.data;

  for (const artifact of artifacts) {
    const chain = approvalChain(
      fold,
      artifact,
      approved[artifact] ?? "",
      current[artifact],
      approval.seq
    );

    if (!chain.allowed) {
      return { ...chain, artifact };
    }
  }

  return { allowed: true };
};

export const planGate = (
  { manifest, config }: Pick<HandlerContext, "manifest" | "config">,
  fold: Fold
) =>
  gate(
    fold,
    currentHashes(manifest.repositoryRoot, binding(fold)),
    phasesOf(config)["plan-review"]
  );

export const requireGate = (decision: GateResult) => {
  if (!decision.allowed) {
    refuse(decision.reason, JSON.stringify(decision));
  }
};

export const latestDesignApproval = (fold: Fold) =>
  rowsOf(fold, "approval").findLast((row) => Object.hasOwn(row.data, "design"));

export const designApprovalCurrent = (
  fold: Fold,
  specHash: string | null | undefined,
  designHash: string | null | undefined,
  policy: PhasePolicy | undefined
) => {
  if (planApprovalSkipped(fold, policy)) {
    return true;
  }

  const approval = latestDesignApproval(fold);

  const holds = (
    artifact: "spec" | "design",
    current: string | null | undefined
  ) => {
    const approved = approval?.data[artifact];

    return (
      approved !== undefined &&
      approvalChain(fold, artifact, approved, current, approval?.seq).allowed
    );
  };

  return holds("spec", specHash) && holds("design", designHash);
};
