import { sumCost } from "../../lib/cost.ts";
import type { Pricer } from "../../lib/pricing.ts";
import type { HostRole } from "../../lib/usage/store.ts";
import type { InvocationFacts, RunFacts } from "./diagnostics-facts.ts";
import type { RoleCoverageValues } from "./diagnostics-types.ts";
import { DASH } from "./format.ts";
import type { HostUsageFacts } from "./host-usage.ts";
import { NOT_APPLICABLE_COUNT } from "./report-values.ts";
import { ROLE_KEYS } from "./report-vocabulary.ts";
import { measured, sum, isLaunchedCli, isQuotaRefusal } from "./usage-math.ts";
import {
  costBasisOf,
  costsOf,
  sourceOfUsage,
  sourcesOf,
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

export const basesOf = (units: readonly Unit[]) =>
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
      gap: missing || notes.length > 0,
    };
  };

  const host = roleOf("host");

  return {
    host,
    subagent: roleOf("subagent"),
    userTurns:
      !unread && host.notes.length === 0 ? record.userTurns : undefined,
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

const GAP_TEXTS = new Map<string, string>([
  ["rate table unavailable", "no rate table, so no cost is estimated"],
  ["captures partial", "some toolkit call records are missing or unreadable"],
  ["delegate usage unavailable", "a platform delegate left no usage"],
  [
    "delegate stdout fallback",
    "a platform delegate's usage comes from its printed output only",
  ],
  ["host usage unavailable", "the host's usage was not read"],
  ["subagent usage unavailable", "the subagents' usage was not read"],
]);

const DELEGATE_REASON = "delegate coverage: ";
const UNREAD_SESSIONS = "host sessions unread ";

/** The plain words of a reason that marks a total partial. */
const gapText = (reason: string) => {
  if (reason.startsWith(DELEGATE_REASON)) {
    return `a platform delegate's usage is incomplete: ${reason.slice(DELEGATE_REASON.length)}`;
  }

  if (reason.startsWith(UNREAD_SESSIONS)) {
    return `host sessions that could not be read: ${reason.slice(UNREAD_SESSIONS.length)}`;
  }

  return GAP_TEXTS.get(reason) ?? `host records are incomplete: ${reason}`;
};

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
    run.invocations.filter((i) => isLaunchedCli(i) && !isQuotaRefusal(i))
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
  const gapTexts = new Set<string>();

  if (!pricer) {
    reasons.add("rate table unavailable");
    gapTexts.add(gapText("rate table unavailable"));
  } else if (pricedUnits < costs.length) {
    gapTexts.add(
      `usage records without a price: ${costs.length - pricedUnits}`
    );
  }

  if (total.priced && total.low < total.high) {
    reasons.add("bounded cost range");
  }

  if (runs.some((run) => run.collection.partial > 0)) {
    partial = true;
    reasons.add("captures partial");
    gapTexts.add(gapText("captures partial"));
  }

  const roleGapsOf = (role: (typeof ROLE_KEYS)[number]) => {
    const gaps = new Set<string>();

    if (role === "delegate") {
      if (sources.unmeasured) {
        gaps.add("delegate usage unavailable");
      }

      if (sources["stdout fallback"]) {
        gaps.add("delegate stdout fallback");
      }

      for (const reason of delegateReasons) {
        gaps.add(`delegate coverage: ${reason}`);
      }
    } else {
      if (hostCoverage.some((coverage) => coverage[role].missing)) {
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
      gapTexts.add(gapText(gap));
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
    coverage: {
      partial,
      reasons: [...reasons].toSorted(),
      gaps: [...gapTexts].toSorted(),
      sources,
    },
    rateBasis,
    roles,
    delegateReasons,
  };
};

export type CostCoverage = ReturnType<typeof costCoverage>;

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
  const launched = items.filter((i) => isLaunchedCli(i) && !isQuotaRefusal(i));

  return launched.length
    ? measuredText(
        launched.filter((i) => measured(i)).length,
        launched.length,
        new Set(launched.flatMap((i) => i.coverage ?? []))
      )
    : DASH;
};
