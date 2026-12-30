import { PART_KEYS } from "../cost.ts";
import { hasText } from "../json.ts";
import type { ActivityKey, Surcharges } from "./counters.ts";
import { MAX_BILLING_VALUES } from "./store.ts";
import type {
  BillingParts,
  BillingRates,
  CallEvidence,
  ModelCall,
} from "./store.ts";

export const MAX_RESPONSE_AGENTS = 32;

export const actorIdOf = (serial: number) => `actor-${serial}`;

export const isActorId = (id: string) => {
  const serial = /^actor-(?<n>[1-9]\d*)$/u.exec(id)?.groups?.["n"];

  return serial !== undefined && Number(serial) <= MAX_RESPONSE_AGENTS;
};

const mergeBillingDetails = (
  billing: readonly (CallEvidence["billing"] | undefined)[],
  total: number
) => {
  const sums: BillingParts = {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
  };

  const rates: BillingRates = {};

  for (const key of PART_KEYS) {
    for (const member of billing) {
      sums[key] += member?.parts?.[key] ?? 0;
      const rate = member?.rates?.[key];

      if (rate !== undefined) {
        rates[key] =
          rates[key] === undefined || rates[key] === rate ? rate : null;
      }
    }
  }

  const completeParts =
    billing.every((member) => member?.parts !== undefined) &&
    PART_KEYS.every((key) => Number.isSafeInteger(sums[key])) &&
    Number.isSafeInteger(total);

  return {
    ...(completeParts && { parts: sums }),
    ...(Object.keys(rates).length && { rates }),
  };
};

/** Without a label for its agent, the group proves neither one agent nor its place. */
export const mergeEvidence = (
  parts: readonly (CallEvidence | undefined)[],
  labelled: boolean
): CallEvidence | undefined => {
  if (!parts.some(Boolean)) {
    return undefined;
  }

  const coverage = (key: "tokens" | "lineage" | "actor") => {
    if (parts.every((part) => part?.[key] === "complete")) {
      return "complete";
    }

    if (parts.every((part) => part === undefined || part[key] === "unknown")) {
      return "unknown";
    }

    return "partial";
  };

  const billing = parts.map((p) => p?.billing);

  const measured = billing.flatMap((b) =>
    b?.totalNanoAiu === undefined ? [] : [b.totalNanoAiu]
  );

  const total = measured.reduce((sum, nanoAiu) => sum + nanoAiu, 0);
  const details = mergeBillingDetails(billing, total);
  const allStatuses = [...new Set(billing.flatMap((b) => b?.statuses ?? []))];

  const allMultipliers = [
    ...new Set(billing.flatMap((b) => b?.multipliers ?? [])),
  ];

  const statuses = allStatuses.slice(0, MAX_BILLING_VALUES);
  const multipliers = allMultipliers.slice(0, MAX_BILLING_VALUES);

  const billingComplete =
    billing.every((part) => part?.coverage === "complete") &&
    Number.isSafeInteger(total) &&
    allStatuses.length <= MAX_BILLING_VALUES &&
    allMultipliers.length <= MAX_BILLING_VALUES;

  const billingCoverage = () => {
    if (billingComplete) {
      return "complete";
    }

    if (measured.length > 0) {
      return "partial";
    }

    return "unknown";
  };

  return {
    tokens: coverage("tokens"),
    lineage: labelled ? coverage("lineage") : "unknown",
    actor: labelled ? coverage("actor") : "partial",
    billing: {
      coverage: billingCoverage(),
      ...(measured.length &&
        Number.isSafeInteger(total) && { totalNanoAiu: total }),
      ...details,
      ...(statuses.length && { statuses }),
      ...(multipliers.length && { multipliers }),
    },
  };
};

/** Undefined when a row does not report the counter. */
export const activitySum = (
  rows: readonly ModelCall[],
  key: ActivityKey | keyof Surcharges
) =>
  rows.every((row) => row[key] !== undefined)
    ? rows.reduce((sum, row) => sum + (row[key] ?? 0), 0)
    : undefined;

/** Each total stays reportable only while every row in the group reports it. */
interface ToolTally {
  toolCalls: number;
  toolTurns: number;
  allToolCalls: boolean;
  allToolTurns: boolean;
}

const tallyRow = (
  group: { observed?: number; uncachedInput?: number; cacheWrite?: number },
  tally: ToolTally,
  row: Pick<
    ModelCall,
    "input" | "cacheWrite" | "turns" | "toolCalls" | "toolTurns"
  >
) => {
  group.observed = (group.observed ?? 0) + (row.turns ?? 1);
  const input = (group.uncachedInput ?? Number.NaN) + row.input;

  const written =
    row.cacheWrite === undefined
      ? group.cacheWrite
      : (group.cacheWrite ?? 0) + row.cacheWrite;

  if (Number.isSafeInteger(input) && Number.isSafeInteger(written ?? 0)) {
    group.uncachedInput = input;

    if (written !== undefined) {
      group.cacheWrite = written;
    }
  } else {
    delete group.uncachedInput;
    delete group.cacheWrite;
  }

  if (row.toolCalls === undefined) {
    tally.allToolCalls = false;
  } else {
    tally.toolCalls += row.toolCalls;
  }

  if (row.toolTurns === undefined) {
    tally.allToolTurns = false;
  } else {
    tally.toolTurns += row.toolTurns;
  }
};

interface ResponseGroup<R, H> {
  response: H & Parameters<typeof tallyRow>[0];
  members: R[];
  counted: number;
  tally: ToolTally;
}

/** A skipped row opens and joins its group, but counts no response. */
export const foldResponses = <R extends ModelCall, H extends object>(
  rows: readonly R[],
  headOf: (row: R) => H
) => {
  const groups = new Map<string, ResponseGroup<R, H>>();

  for (const row of rows) {
    const head = headOf(row);
    const key = JSON.stringify(head);

    const group: ResponseGroup<R, H> = groups.get(key) ?? {
      response: { ...head, observed: 0, uncachedInput: 0 },
      members: [],
      counted: 0,
      tally: {
        toolCalls: 0,
        toolTurns: 0,
        allToolCalls: true,
        allToolTurns: true,
      },
    };

    groups.set(key, group);
    group.members.push(row);

    if (row.skip === undefined) {
      group.counted += 1;
      tallyRow(group.response, group.tally, row);
    }
  }

  return [...groups.values()].map(({ tally, ...group }) => ({
    ...group,
    tools: {
      ...(tally.allToolCalls && { toolCalls: tally.toolCalls }),
      ...(tally.allToolTurns && { toolTurns: tally.toolTurns }),
    },
  }));
};

export const labelActors = <R extends ModelCall>(
  rows: readonly R[],
  room: number,
  nextLabel: (row: R) => string
) => {
  const labels = new Map<string, string>();

  for (const row of rows) {
    if (
      hasText(row.responseActor) &&
      !labels.has(row.responseActor) &&
      labels.size < room
    ) {
      labels.set(row.responseActor, nextLabel(row));
    }
  }

  return labels;
};
