import { keysOf } from "./defined.ts";
import type { DispatchRole } from "./dispatch-role.ts";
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

const AGENT_LABEL = /^(?<run>run \d+ )?(?<kind>[a-z-]+)-(?<ordinal>\d+)$/u;

/** Names each labelled agent by its role and its place among the agents of that role, in label order; the first entry of a label names it. */
export const agentNamesOf = (
  agents: readonly { label: string; role: DispatchRole | "host" }[]
) => {
  const names = new Map<string, string>();
  const places = new Map<string, number>();

  const parsed = agents.flatMap(({ label, role }) => {
    const [, run = "", kind, ordinal] = AGENT_LABEL.exec(label) ?? [];

    return kind === undefined
      ? []
      : [
          {
            label,
            role,
            run,
            delegate: kind.startsWith("delegate"),
            ordinal: Number(ordinal),
          },
        ];
  });

  for (const agent of parsed.toSorted((a, b) => a.ordinal - b.ordinal)) {
    if (names.has(agent.label)) {
      continue;
    }

    const base = `${agent.run}${WORK_NAMES[agent.role]}${agent.delegate ? " delegate" : ""}`;
    const place = (places.get(base) ?? 0) + 1;
    places.set(base, place);

    names.set(
      agent.label,
      agent.role === "host" && place === 1 ? base : `${base} ${place}`
    );
  }

  return names;
};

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
