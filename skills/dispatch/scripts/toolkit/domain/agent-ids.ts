import { MAX_RESPONSE_AGENTS } from "../../lib/usage/folds.ts";
import { HOST_ROLES } from "../../lib/usage/store.ts";
import type { HostRole } from "../../lib/usage/store.ts";

const DELEGATE_KINDS = ["delegate", "delegate-child"] as const;

type DelegateKind = (typeof DELEGATE_KINDS)[number];

/** A subagent that a platform delegate launched is a `delegate-child`. */
type AgentKind = HostRole | DelegateKind;

const ORDINAL_ID = new RegExp(
  `^(?<kind>${[...HOST_ROLES, ...DELEGATE_KINDS].join("|")})-(?<ordinal>[1-9]\\d*)$`,
  "u"
);

/** The suffix is the agent's ordinal; a stored delegate has a digest instead. */
export const agentIdOf = (kind: AgentKind, suffix: number | string) =>
  `${kind}-${suffix}`;

/** Undefined for an id that ends in no ordinal. */
export const parseAgentId = (id: string) => {
  const { kind, ordinal } = ORDINAL_ID.exec(id)?.groups ?? {};

  return kind === undefined
    ? undefined
    : {
        ordinal: Number(ordinal),
        hostRole: HOST_ROLES.find((role) => role === kind),
      };
};

/** The role of an agent of a host read; undefined for another id, or for an ordinal that no read gives. */
export const hostRoleOf = (id: string) => {
  const parsed = parseAgentId(id);

  return parsed && parsed.ordinal <= MAX_RESPONSE_AGENTS
    ? parsed.hostRole
    : undefined;
};

export const STORED_DELEGATE_ID = /^delegate-(?:child-)?[a-f0-9]{16}$/u;

export const delegateKindOf = (id: string): DelegateKind =>
  id.startsWith("delegate-child-") ? "delegate-child" : "delegate";

export const isDelegateChild = (id: string) =>
  delegateKindOf(id) === "delegate-child";
