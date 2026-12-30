import { sumCost } from "../../lib/cost.ts";
import type { Pricer } from "../../lib/pricing.ts";
import { readGap } from "../../lib/usage/store.ts";
import type { HostRole } from "../../lib/usage/store.ts";
import type { InvocationFacts, RunFacts } from "./diagnostics-facts.ts";
import { DASH } from "./format.ts";
import type { HostUsageFacts } from "./host-usage.ts";
import { couldSpend, measured } from "./launch-facts.ts";
import { NOT_APPLICABLE_COUNT, countCell } from "./report-values.ts";
import { ROLE_KEYS } from "./report-vocabulary.ts";
import { sum } from "./usage-math.ts";
import {
  costBasisOf,
  costsOf,
  sourceOfUsage,
  sourcesOf,
  isUnpricedMeasured,
} from "./usage-units.ts";
import type { Unit, PricedRun } from "./usage-units.ts";

const byText = (a: string | null, b: string | null) => {
  const left = String(a);
  const right = String(b);

  if (left === right) {
    return 0;
  }

  return left < right ? -1 : 1;
};

const basesOf = (units: readonly Unit[]) =>
  costsOf(units).flatMap((cost) =>
    cost.priced && cost.rateBasis ? [cost.rateBasis] : []
  );

export type HostRecord = HostUsageFacts | undefined;

/** A run with none counts as one absent record, so it shows the same gap as an unread one. */
export const hostRecordsOf = (run: RunFacts): readonly HostRecord[] =>
  run.hostUsages !== undefined && run.hostUsages.length > 0
    ? run.hostUsages
    : [undefined];

/** A `gap` is one unmeasured unit of the role. */
export const hostCoverageOf = (record: HostRecord) => {
  const unread = record === undefined || record.unavailable !== undefined;

  const roleOf = (role: HostRole) => {
    const found = record?.rows.some((entry) => entry.role === role) === true;
    const notes = Object.keys(record?.notes?.[role] ?? {});

    // A successful read that found no subagent misses nothing.
    const missing = role === "host" ? unread || !found : unread && !found;

    return {
      measured: found,
      notes,
      missing,
      // A cost-only note leaves the counts measured.
      gap: missing || readGap(record?.notes, role) !== undefined,
    };
  };

  const host = roleOf("host");

  return {
    host,
    subagent: roleOf("subagent"),
    userTurns:
      !unread && readGap(record.notes, "host") === undefined
        ? record.userTurns
        : undefined,
  };
};

export const gapRolesOf = (run: RunFacts) =>
  hostRecordsOf(run).flatMap((record) => {
    const { host, subagent } = hostCoverageOf(record);

    return [
      ...(host.gap ? ["host"] : []),
      ...(subagent.gap ? ["subagent"] : []),
    ];
  });

/** A launch counts once in `sources`, though it has one unit per model. */
export const coverageCountsOf = (
  units: readonly Unit[],
  delegatesOnly: boolean,
  launches: readonly InvocationFacts[] | undefined
) => {
  const observed = units.filter((u) => u.usage);

  return {
    usageGroups: delegatesOnly
      ? NOT_APPLICABLE_COUNT
      : countCell(observed.filter((u) => u.role !== "delegate").length),
    unpricedUnits: observed.filter(isUnpricedMeasured).length,
    sources: launches
      ? sourcesOf(launches)
      : { state: "notApplicable" as const },
  };
};

/** Why a total is partial: `reason` is the term that `diagnostics.json` holds, `text` its plain words. */
interface Gap {
  reason: string;
  text: string;
}

const NO_RATE_TABLE: Gap = {
  reason: "rate table unavailable",
  text: "no rate table, so no cost is estimated",
};

const PARTIAL_CAPTURES: Gap = {
  reason: "captures partial",
  text: "some toolkit call records are missing or unreadable",
};

const UNREAD_USAGE: Readonly<Record<HostRole, Gap>> = {
  host: {
    reason: "host usage unavailable",
    text: "the host's usage was not read",
  },
  subagent: {
    reason: "subagent usage unavailable",
    text: "the subagents' usage was not read",
  },
};

const delegateReasonsOf = (launches: readonly InvocationFacts[]) =>
  [...new Set(launches.flatMap((i) => i.coverage ?? []))].toSorted();

/** What the records of these delegate launches lack. */
const delegateGapsOf = (launches: readonly InvocationFacts[]): Gap[] => {
  const sources = sourcesOf(launches);

  return [
    ...(sources.unmeasured
      ? [
          {
            reason: "delegate usage unavailable",
            text: "a platform delegate left no usage",
          },
        ]
      : []),
    ...(sources["stdout fallback"]
      ? [
          {
            reason: "delegate stdout fallback",
            text: "a platform delegate's usage comes from its printed output only",
          },
        ]
      : []),
    ...delegateReasonsOf(launches).map((reason) => ({
      reason: `delegate coverage: ${reason}`,
      text: `a platform delegate's usage is incomplete: ${reason}`,
    })),
  ];
};

/** What the host records of these runs lack for one role. */
const hostGapsOf = (role: HostRole, runs: readonly RunFacts[]): Gap[] => {
  const coverage = runs.flatMap(hostRecordsOf).map(hostCoverageOf);
  const unread = sum(runs.map((run) => run.unreadHostSessions)) ?? 0;

  return [
    ...(coverage.some((record) => record[role].missing)
      ? [UNREAD_USAGE[role]]
      : []),
    ...(role === "host" && unread > 0
      ? [
          {
            reason: `host sessions unread ${unread}`,
            text: `host sessions that could not be read: ${unread}`,
          },
        ]
      : []),
    ...[...new Set(coverage.flatMap((record) => record[role].notes))].map(
      (note) => ({
        reason: note,
        text: `host records are incomplete: ${note}`,
      })
    ),
  ];
};

/** Why a figure that needs the host records is missing. */
export const hostReasonOf = (runs: readonly RunFacts[]) => {
  const records = runs.flatMap(hostRecordsOf);

  const read = records.filter(
    (record) => record !== undefined && record.unavailable === undefined
  ).length;

  if (read === 0) {
    return UNREAD_USAGE.host.text;
  }

  return read < records.length ||
    runs.some((run) => (run.unreadHostSessions ?? 0) > 0)
    ? "the host's usage was read only in part"
    : "the host's records do not date the user's messages";
};

/** A toolkit call record is missing or unreadable, which can hide a launch, a host session or the start of the run. */
export const hasPartialCaptures = (runs: readonly RunFacts[]) =>
  runs.some((run) => run.collection.partial > 0);

/** Whether the amount of one role's units is a lower bound, by the gaps that also mark the total partial. */
export const isLowerBound = (
  role: string,
  units: readonly Unit[],
  runs: readonly RunFacts[]
) =>
  hasPartialCaptures(runs) ||
  units.some((unit) => unit.cost?.priced !== true) ||
  delegateGapsOf(units.flatMap((unit) => unit.launch ?? [])).length > 0 ||
  ((role === "host" || role === "subagent") &&
    hostGapsOf(role, runs).length > 0);

/** `isLowerBound` of each role among `units`. */
export const roleLowerBoundsOf = (
  units: readonly Unit[],
  runs: readonly RunFacts[]
) => {
  const boundOf = (role: (typeof ROLE_KEYS)[number]) =>
    isLowerBound(
      role,
      units.filter((u) => u.role === role),
      runs
    );

  return {
    host: boundOf("host"),
    subagent: boundOf("subagent"),
    delegate: boundOf("delegate"),
  };
};

export const costCoverage = (
  priced: readonly PricedRun[],
  pricer: Pricer | undefined
) => {
  const runs = priced.map(({ run }) => run);
  const units = priced.flatMap((run) => run.units);
  const costs = costsOf(units);

  const total = sumCost(costs);

  const delegates = runs.flatMap((run) => run.invocations.filter(couldSpend));

  const pricedUnits = costs.filter((c) => c.priced).length;

  const unpriced =
    costs.filter((c) => !c.priced).length +
    units.filter((u) => Boolean(u.usage) && u.cost === undefined).length;

  const roles = ROLE_KEYS.map((role) => {
    const own = units.filter((u) => u.role === role);

    const gaps =
      role === "delegate" ? delegateGapsOf(delegates) : hostGapsOf(role, runs);

    const counts = coverageCountsOf(
      own,
      role === "delegate",
      role === "delegate" ? delegates : undefined
    );

    return { role, basis: costBasisOf(own), gaps, counts };
  });

  const gaps = [
    ...(!pricer && (units.some(isUnpricedMeasured) || pricedUnits === 0)
      ? [
          pricedUnits === 0
            ? NO_RATE_TABLE
            : {
                ...NO_RATE_TABLE,
                text: "no rate table for usage records without a price",
              },
        ]
      : []),
    ...(hasPartialCaptures(runs) ? [PARTIAL_CAPTURES] : []),
    ...roles.flatMap((role) => role.gaps),
  ];

  const reasons = new Set([
    ...total.reasons,
    ...(total.priced && total.low < total.high ? ["bounded cost range"] : []),
    ...gaps.map(({ reason }) => reason),
  ]);

  const texts = new Set([
    ...(pricer && unpriced > 0
      ? [`usage records without a price: ${unpriced}`]
      : []),
    ...gaps.map(({ text }) => text),
  ]);

  const bases = basesOf(units);

  const days = [
    ...new Set(
      bases.filter((b) => b.origin !== "billing").map((b) => b.effectiveDay)
    ),
  ].toSorted(byText);

  const originCounts = { shipped: 0, override: 0, billing: 0 };
  const matchCounts = { qualified: 0, wildcard: 0, generic: 0, billing: 0 };

  for (const basis of bases) {
    originCounts[basis.origin] += 1;
    matchCounts[basis.match] += 1;
  }

  const rateBasis = {
    tableAsOf: pricer?.meta.asOf ?? null,
    effectiveDays: days,
    originCounts,
    matchCounts,
  };

  return {
    total,
    priced: pricedUnits,
    unpriced,
    coverage: {
      partial: gaps.length > 0 || unpriced > 0,
      reasons: [...reasons].toSorted(),
      gaps: [...texts].toSorted(),
    },
    rateBasis,
    roles,
    /** Each delegate launch once, however many models it used. */
    launched: delegates.length,
  };
};

export type CostCoverage = ReturnType<typeof costCoverage>;

export const rateNotes = (units: readonly Unit[]) => {
  const notes = new Set<string>();

  for (const basis of basesOf(units)) {
    if (basis.origin === "billing") {
      notes.add("copilot billing telemetry ($0.01/AIU)");
    } else if (basis.origin === "override" || basis.match !== "generic") {
      notes.add(
        `${basis.origin} ${basis.match} rate (${basis.effectiveDay ?? "base fallback"})`
      );
    }
  }

  const labels = [...notes].toSorted();

  return labels.length > 8
    ? [...labels.slice(0, 8), `${labels.length - 8} more rate bases`]
    : labels;
};

export const knownSourceNotes = (units: readonly Unit[]) =>
  [
    ...new Set(units.flatMap((u) => (u.usageSource ? [sourceOfUsage(u)] : []))),
  ].toSorted();

export const measuredText = (
  count: number,
  launched: number,
  reasons: Iterable<string>
) => {
  const why = [...reasons].join(", ");

  return `${count}/${launched} measured${why ? ` (${why})` : ""}`;
};

export const delegateCoverageOf = (items: readonly InvocationFacts[]) => {
  const launched = items.filter(couldSpend);

  return launched.length
    ? measuredText(
        launched.filter((i) => measured(i)).length,
        launched.length,
        new Set(launched.flatMap((i) => i.coverage ?? []))
      )
    : DASH;
};
