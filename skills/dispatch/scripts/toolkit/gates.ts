import type { PhasePolicy } from "../lib/config-types.ts";
import { DEFAULT_LEVEL, isLevel, isUserLevel } from "../lib/level.ts";
import type { Level } from "../lib/level.ts";
import { codeReviewRequired, planApprovalRequired } from "../policy/roster.ts";
import { refuse } from "./output.ts";
import { artifactKinds, binding, latest, rowsOf } from "./records.ts";
import type { Fold, Hashes, LedgerRecord } from "./records.ts";

type ApprovalChainResult =
  | { allowed: true }
  | { allowed: false; reason: "unrecorded-change" | "intent-change" };

/** Follows recorded non-intent edits from one hash to the hash they end at. */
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

/** The recorded edits of an artifact before `beforeSeq`, from the last one that starts at `hash`; earlier edit history is unrelated to that hash. */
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

/** Whether the approved hash, or the hash that edits before the approval take it to, reaches the current one through the edits recorded after it; without an approval seq, every edit counts as before. */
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

type GateResult =
  | { allowed: true; reason?: never; artifact?: never }
  | { allowed: false; reason: string; artifact?: string };

export const recordedLevel = (fold: Fold): Level =>
  latest(fold, "level")?.data.level ?? DEFAULT_LEVEL;

/** The run level: the call's explicit value, else the recorded level; undefined for an explicit value that names no level, which each caller refuses in its own terms. */
export const selectedLevel = (
  fold: Fold,
  explicit?: unknown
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

// SECTION: intent confirmation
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

/** True when the selected level's `plan-review` targets entry is `0`; an unknown level never skips approval. */
export const planApprovalSkipped = (
  fold: Fold,
  policy: PhasePolicy | undefined,
  level?: string
) => {
  const selected = selectedLevel(fold, level);

  return selected !== undefined && !planApprovalRequired(policy, selected);
};

/** False only when the selected level's `code-review` rounds or targets entry is `0`, the levels where `review run` staffs no round. */
export const codeReviewOwed = (fold: Fold, policy: PhasePolicy | undefined) =>
  codeReviewRequired(policy, recordedLevel(fold));

export const gate = (
  fold: Fold,
  current: Hashes,
  policy: PhasePolicy | undefined,
  level?: string
): GateResult => {
  const decision = levelGate(fold, level);

  if (!decision.allowed) {
    return decision;
  }

  const confirmation = confirmGate(fold, current.spec);

  if (!confirmation.allowed) {
    return confirmation;
  }

  if (planApprovalSkipped(fold, policy, level)) {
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

/** Refuses with the whole decision while the plan gate blocks. */
export const requireGate = (
  fold: Fold,
  current: Hashes,
  policy: PhasePolicy | undefined
) => {
  const decision = gate(fold, current, policy);

  if (!decision.allowed) {
    refuse(decision.reason, JSON.stringify(decision));
  }
};

export const latestDesignApproval = (fold: Fold) =>
  rowsOf(fold, "approval").findLast((row) => Object.hasOwn(row.data, "design"));

/** True when the selected level needs no approval, or the latest approval that holds a design carries both spec and design hashes that reach the current ones through recorded non-intent edits only. */
export const designApprovalCurrent = (
  fold: Fold,
  specHash: string | null | undefined,
  designHash: string | null | undefined,
  policy: PhasePolicy | undefined,
  level?: string
) => {
  if (planApprovalSkipped(fold, policy, level)) {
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
