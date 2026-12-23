import type { DispatchRole } from "../../lib/usage/dispatch-role.ts";
import { STAGE_ORDER } from "../../lib/usage/rows.ts";
import type { CoverageReason } from "../../lib/usage/rows.ts";
import type { InvocationFacts } from "./diagnostics-facts.ts";
import type { DispatchTier } from "./diagnostics-types.ts";
import type { ModelUsage } from "./diagnostics-usage.ts";

export const ROLE_LABELS = {
  host: "Host",
  subagent: "Subagents",
  delegate: "Platform delegates",
} as const;

const isRole = (key: string): key is keyof typeof ROLE_LABELS =>
  Object.hasOwn(ROLE_LABELS, key);

export const ROLE_KEYS = Object.keys(ROLE_LABELS).filter(isRole);

export const ROLE_NAMES: readonly string[] = ROLE_KEYS;

export const TIERS: readonly DispatchTier[] = [
  "host",
  "utility",
  "coding",
  "reasoning",
  "orchestrator",
  "unknown",
];

export const TIER_LABELS = {
  host: "Host",
  utility: "Utility",
  coding: "Coding",
  reasoning: "Reasoning",
  orchestrator: "Orchestrator",
  unknown: "Unknown",
} as const satisfies Record<DispatchTier, string>;

// NOTE: distinct from `REVIEW_STAGES` of the toolkit, which also holds `delegate`; a delegate outside a review stage has no tier.
const TIER_REASONING_STAGES: ReadonlySet<string> = new Set([
  "plan review",
  "design review",
  "code review",
]);

const TIER_BY_DISPATCH_ROLE: Partial<Record<DispatchRole, DispatchTier>> = {
  explorer: "utility",
  utility: "utility",
  writer: "coding",
  reviewer: "reasoning",
  "child-orchestrator": "orchestrator",
  "verifier-lead": "utility",
};

// The role whose usage gap lands in a tier's counts.
export const TIER_GAP_ROLES: Partial<Record<DispatchTier, string>> = {
  host: "host",
  unknown: "subagent",
};

/** The routing tier of a row: the host row, then its Dispatch role, then a delegate's review stage; the rest are unknown. */
export const tierOf = (row: {
  role: string;
  dispatchRole?: DispatchRole | undefined;
  stage: string;
}): DispatchTier => {
  if (row.role === "host") {
    return "host";
  }

  const byRole =
    row.dispatchRole === undefined
      ? undefined
      : TIER_BY_DISPATCH_ROLE[row.dispatchRole];

  if (byRole !== undefined) {
    return byRole;
  }

  return row.role === "delegate" && TIER_REASONING_STAGES.has(row.stage)
    ? "reasoning"
    : "unknown";
};

export const STAGE_NAMES: readonly string[] = STAGE_ORDER;

export const stageRank = (stage: string) => {
  const rank = STAGE_NAMES.indexOf(stage);

  return rank === -1 ? 99 : rank;
};

interface UsageEvidence {
  usage?: ModelUsage | undefined;
  usageSource?: InvocationFacts["usageSource"];
  coverage?: readonly CoverageReason[];
}

export const sourceOfUsage = (item: UsageEvidence) => {
  if (!item.usage) {
    return "unmeasured";
  }

  if (
    item.usageSource === "stdout" &&
    item.coverage?.some(
      (reason) =>
        reason === "transcript unavailable" || reason === "unrecorded steps"
    ) === true
  ) {
    return "stdout fallback";
  }

  return item.usageSource ?? "legacy source unknown";
};

export const sourcesOf = (items: readonly UsageEvidence[]) => {
  const counts = {
    session: 0,
    stdout: 0,
    "stdout fallback": 0,
    "legacy source unknown": 0,
    unmeasured: 0,
  };

  for (const item of items) {
    counts[sourceOfUsage(item)] += 1;
  }

  return counts;
};
