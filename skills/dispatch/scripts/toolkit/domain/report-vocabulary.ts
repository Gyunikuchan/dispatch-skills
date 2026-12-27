import { keysOf } from "./defined.ts";
import type { DispatchRole } from "./dispatch-role.ts";
import { DASH } from "./format.ts";
import { REVIEW_KINDS, reviewStageOf } from "./ids.ts";

export const ROLE_LABELS = {
  host: "Host",
  subagent: "Subagents",
  delegate: "Platform delegates",
} as const;

export const ROLE_KEYS = keysOf(ROLE_LABELS);

export const ROLE_NAMES: readonly string[] = ROLE_KEYS;

/** The routing tiers in report order; `unknown` holds subagents and delegates no tier names. */
export const TIER_LABELS = {
  host: "Host",
  utility: "Utility",
  coding: "Coding",
  reasoning: "Reasoning",
  orchestrator: "Orchestrator",
  unknown: "Unknown",
} as const;

export type DispatchTier = keyof typeof TIER_LABELS;

export const TIERS = keysOf(TIER_LABELS);

const TIER_REASONING_STAGES: ReadonlySet<string> = new Set(
  REVIEW_KINDS.map(reviewStageOf)
);

const TIER_BY_DISPATCH_ROLE: Readonly<
  Record<DispatchRole, DispatchTier | undefined>
> = {
  explorer: "utility",
  utility: "utility",
  writer: "coding",
  reviewer: "reasoning",
  voice: "reasoning",
  "child-orchestrator": "orchestrator",
  "verifier-lead": "utility",
  "ad hoc": undefined,
  unknown: undefined,
};

/** In the order the glossary prints them. */
export const DISPATCH_ROLES = keysOf(TIER_BY_DISPATCH_ROLE);

/** What a person calls the agents of each role. */
export const WORK_NAMES: Readonly<Record<DispatchRole | "host", string>> = {
  host: "Host (main agent)",
  explorer: "Explorer",
  utility: "Utility",
  writer: "Writer",
  reviewer: "Reviewer",
  voice: "Voice",
  "child-orchestrator": "Child orchestrator",
  "verifier-lead": "Verifier",
  "ad hoc": "Ad hoc helper",
  unknown: "Unidentified helper",
};

export const configuredModelOf = (
  model: string,
  configured: boolean | undefined,
  advisor?: boolean
) => {
  if (model === DASH) {
    return DASH;
  }

  const label = configured === true ? `${model} (configured)` : model;

  return advisor === true ? `${label} (advisor)` : label;
};

export const modelNameOf = ({
  model,
  effort,
  configured,
  advisor,
}: {
  model: string;
  effort: string;
  configured: boolean;
  advisor: boolean;
}) => `${configuredModelOf(model, configured, advisor)} ${effort}`;

export const TIER_GAP_ROLES: Partial<Record<DispatchTier, string>> = {
  host: "host",
  unknown: "subagent",
};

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
