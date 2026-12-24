import { sumCost } from "../../lib/pricing.ts";
import type { Pricer } from "../../lib/pricing.ts";
import type { HostRole, HostUsageFacts } from "../../lib/usage/rows.ts";
import type { InvocationFacts, RunFacts } from "./diagnostics-facts.ts";
import type { RoleCoverageValues } from "./diagnostics-types.ts";
import { DASH } from "./format.ts";
import { NOT_APPLICABLE_COUNT } from "./report-values.ts";
import { ROLE_KEYS } from "./report-vocabulary.ts";
import { measured, sum, isLaunchedCli } from "./usage-math.ts";
import {
  costBasisOf,
  costsOf,
  sourceOfUsage,
  sourcesOf,
} from "./usage-units.ts";
import type { Unit, PricedRun } from "./usage-units.ts";

/** Code-unit order with `null` compared as its text, as a bare `sort()` orders these values. */
const byText = (a: string | null, b: string | null) => {
  const left = String(a);
  const right = String(b);

  if (left === right) {
    return 0;
  }

  return left < right ? -1 : 1;
};

export const basesOf = (units: readonly Unit[]) =>
  costsOf(units).flatMap((cost) =>
    cost.priced && cost.rateBasis ? [cost.rateBasis] : []
  );

/** A host usage record, or `undefined` for the record a run lacks. */
export type HostRecord = HostUsageFacts | undefined;

/** The records of a run; a run with none counts as one absent record, so it shows the same gap as an unread one. */
export const hostRecordsOf = (run: RunFacts): readonly HostRecord[] =>
  run.hostUsages !== undefined && run.hostUsages.length > 0
    ? run.hostUsages
    : [undefined];

/** What a host usage record proves of each role. A `gap` is one unmeasured unit of the role: for the host, a read that failed, holds a note or found no host row; for subagents, a note, or a failed read without a subagent row. */
export const hostCoverageOf = (record: HostRecord) => {
  const unread = record === undefined || record.unavailable !== undefined;

  const roleOf = (role: HostRole) => ({
    measured: record?.rows.some((entry) => entry.role === role) === true,
    notes: Object.keys(record?.notes?.[role] ?? {}),
  });

  const host = roleOf("host");
  const subagent = roleOf("subagent");
  const complete = !unread && host.notes.length === 0;

  return {
    unread,
    host: { ...host, gap: !complete || !host.measured },
    subagent: {
      ...subagent,
      gap: subagent.notes.length > 0 || (unread && !subagent.measured),
    },
    // User turns count only from a complete host read.
    userTurns: complete ? record.userTurns : undefined,
  };
};

/** Roles whose usage of the run has a gap; each gap record is one extra unmeasured unit of its role. */
export const gapRolesOf = (run: RunFacts) =>
  hostRecordsOf(run).flatMap((record) => {
    const { host, subagent } = hostCoverageOf(record);

    return [
      ...(host.gap ? ["host"] : []),
      ...(subagent.gap ? ["subagent"] : []),
    ];
  });

/** The Coverage counts of one spend row: a launch counts once in `sources`, though it has one unit per model. `delegatesOnly` marks a row that holds no host or subagent unit; `launches` is absent on a row that holds no delegate. */
export const coverageCountsOf = (
  units: readonly Unit[],
  delegatesOnly: boolean,
  launches: readonly InvocationFacts[] | undefined
): RoleCoverageValues => {
  const observed = units.filter((u) => u.usage);

  return {
    usageGroups: delegatesOnly
      ? NOT_APPLICABLE_COUNT
      : {
          state: "exact",
          value: observed.filter((u) => u.role !== "delegate").length,
        },
    unpricedUnits: observed.filter((u) => u.cost?.priced === false).length,
    sources: launches ? sourcesOf(launches) : { state: "notApplicable" },
  };
};

// Inputs are sanitized by the report or by sessionFacts before comparison.
export const costCoverage = (
  priced: readonly PricedRun[],
  pricer: Pricer | undefined
) => {
  const runs = priced.map(({ run }) => run);
  const units = priced.flatMap((run) => run.units);
  const costs = costsOf(units);

  const total = sumCost(costs);

  const hostCoverage = runs.flatMap(hostRecordsOf).map(hostCoverageOf);

  const delegates = runs.flatMap((run) =>
    run.invocations.filter(isLaunchedCli)
  );

  const sources = sourcesOf(delegates);

  const delegateReasons = [
    ...new Set(delegates.flatMap((i) => i.coverage ?? [])),
  ].toSorted();

  const unreadHostSessions =
    sum(runs.map((run) => run.unreadHostSessions)) ?? 0;

  const pricedUnits = costs.filter((c) => c.priced).length;
  const reasons = new Set<string>(total.reasons);
  let partial = !pricer || pricedUnits < costs.length;

  if (!pricer) {
    reasons.add("rate table unavailable");
  }

  if (total.priced && total.low < total.high) {
    reasons.add("bounded cost range");
  }

  if (runs.some((run) => run.collection.partial > 0)) {
    partial = true;
    reasons.add("captures partial");
  }

  const roleGapsOf = (role: (typeof ROLE_KEYS)[number]) => {
    const gaps = new Set<string>();

    if (role === "delegate") {
      if (sources.unmeasured) {
        gaps.add("delegate usage unavailable");
      }

      if (sources["legacy source unknown"]) {
        gaps.add("delegate legacy source unknown");
      }

      if (sources["stdout fallback"]) {
        gaps.add("delegate stdout fallback");
      }

      for (const reason of delegateReasons) {
        gaps.add(`delegate coverage: ${reason}`);
      }
    } else {
      // NOTE: A missing subagent row is a gap only when the host read failed; a successful read that found no subagent is not.
      if (
        hostCoverage.some(({ unread, [role]: { measured: found } }) =>
          role === "host" ? unread || !found : unread && !found
        )
      ) {
        gaps.add(
          role === "host"
            ? "host usage unavailable"
            : "subagent usage unavailable"
        );
      }

      if (role === "host" && unreadHostSessions > 0) {
        gaps.add(`host sessions unread ${unreadHostSessions}`);
      }

      for (const note of hostCoverage.flatMap((c) => c[role].notes)) {
        gaps.add(note);
      }
    }

    return gaps;
  };

  const roles = ROLE_KEYS.map((role) => {
    const own = units.filter((u) => u.role === role);
    const gaps = roleGapsOf(role);

    if (gaps.size > 0) {
      partial = true;
    }

    for (const gap of gaps) {
      reasons.add(gap);
    }

    const counts = coverageCountsOf(
      own,
      role === "delegate",
      role === "delegate" ? delegates : undefined
    );

    return { role, basis: costBasisOf(own), gaps, counts };
  });

  const bases = basesOf(units);
  const days = [...new Set(bases.map((b) => b.effectiveDay))].toSorted(byText);
  const origins = [...new Set(bases.map((b) => b.origin))].toSorted();
  const matches = [...new Set(bases.map((b) => b.match))].toSorted();
  const periods = [...new Set(bases.map((b) => b.periodFrom))].toSorted(byText);
  const originCounts = { shipped: 0, override: 0 };
  const matchCounts = { qualified: 0, wildcard: 0, generic: 0 };

  for (const basis of bases) {
    originCounts[basis.origin] += 1;
    matchCounts[basis.match] += 1;
  }

  const rateBasis = {
    tableAsOf: pricer?.meta.asOf ?? null,
    effectiveDay: days.length === 1 ? (days[0] ?? null) : null,
    effectiveDays: days,
    origins,
    matches,
    periods,
    originCounts,
    matchCounts,
  };

  return {
    total,
    priced: pricedUnits,
    unpriced: costs.length - pricedUnits,
    coverage: { partial, reasons: [...reasons].toSorted(), sources },
    rateBasis,
    roles,
    delegateReasons,
  };
};

export type CostCoverage = ReturnType<typeof costCoverage>;

/** The record's host rows' shared `reasoningInOutput`; undefined when they disagree or set none. */
export const hostReasoningInOutput = (record: HostRecord) => {
  const values = new Set(record?.rows.map((r) => r.reasoningInOutput));

  return values.size === 1 ? [...values][0] : undefined;
};

export const rateNotes = (units: readonly Unit[]) => {
  const notes = new Set<string>();

  for (const basis of basesOf(units)) {
    if (basis.origin === "override" || basis.match !== "generic") {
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
  const launched = items.filter(isLaunchedCli);

  return launched.length
    ? measuredText(
        launched.filter((i) => measured(i)).length,
        launched.length,
        new Set(launched.flatMap((i) => i.coverage ?? []))
      )
    : DASH;
};
