import { parseAgentId } from "./agent-ids.ts";
import type { RoleLabel } from "./dispatch-role.ts";
import { WORK_NAMES } from "./report-vocabulary.ts";

/** A labelled agent; the source numbers its labels per run. */
export interface AgentRef {
  run: number;
  id: string;
}

export const runPrefixOf = (run: number, runCount: number) =>
  runCount > 1 ? `run ${run} ` : "";

/** The label that `diagnostics.json` and the agent tables print. */
export const agentLabelOf = ({ run, id }: AgentRef, runCount: number) =>
  `${runPrefixOf(run, runCount)}${id}`;

export interface AgentName {
  prefix: string;
  role: RoleLabel;
  delegate: boolean;
  /** Absent for the first host, which is the only one in most runs. */
  place?: number;
}

export const agentNameText = (
  { prefix, role, delegate, place }: AgentName,
  hostName = WORK_NAMES.host
) =>
  [
    `${prefix}${role === "host" ? hostName : WORK_NAMES[role]}`,
    ...(delegate ? ["delegate"] : []),
    ...(place === undefined ? [] : [place]),
  ].join(" ");

export const agentKeyOf = ({ run, id }: AgentRef) => `${run} ${id}`;

/** Names each labelled agent by its role and its place among the agents of that role, in label order; the first entry of an agent names it. */
export const agentNamesOf = (
  agents: readonly (AgentRef & { role: RoleLabel })[],
  runCount: number
) => {
  const names = new Map<string, AgentName>();
  const places = new Map<string, number>();

  const parsed = agents.flatMap((agent) => {
    const id = parseAgentId(agent.id);

    return id
      ? [
          {
            ...agent,
            delegate: id.hostRole === undefined,
            ordinal: id.ordinal,
          },
        ]
      : [];
  });

  for (const agent of parsed.toSorted((a, b) => a.ordinal - b.ordinal)) {
    const key = agentKeyOf(agent);

    if (names.has(key)) {
      continue;
    }

    const { run, role, delegate } = agent;
    const peers = [run, role, delegate].join("\0");
    const place = (places.get(peers) ?? 0) + 1;
    places.set(peers, place);

    names.set(key, {
      prefix: runPrefixOf(run, runCount),
      role,
      delegate,
      ...(!(role === "host" && place === 1) && { place }),
    });
  }

  return (ref: AgentRef) => names.get(agentKeyOf(ref));
};

export type AgentNames = ReturnType<typeof agentNamesOf>;
