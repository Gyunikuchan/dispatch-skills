import { sumCost } from "../../lib/pricing.ts";
import type { Pricer } from "../../lib/pricing.ts";
import type { HostRole, HostUsageFacts } from "../../lib/usage/rows.ts";
import { defined } from "./defined.ts";
import type { InvocationFacts, RunFacts } from "./diagnostics-facts.ts";
import type { RoleCoverageValues } from "./diagnostics-types.ts";
import { DASH } from "./format.ts";
import { NOT_APPLICABLE_COUNT } from "./report-values.ts";
import { ROLE_KEYS, sourceOfUsage, sourcesOf } from "./report-vocabulary.ts";
import { billedTokens, measured, sum, isLaunchedCli } from "./usage-math.ts";
import { costsOf } from "./usage-units.ts";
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

/** The rate basis of each priced unit. */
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

export const hasRowOf = (h: HostRecord, role: HostRole) =>
  h?.rows.some((entry) => entry.role === role) === true;

/** The host usage read succeeded and reported no host reader note. */
const hostReadComplete = (h: HostRecord) =>
  Boolean(h && !h.unavailable && !Object.keys(h.notes?.host ?? {}).length);

/** The host usage read is absent or reported an unavailable reason. */
const hostReadFailed = (h: HostRecord) => !h || h.unavailable !== undefined;

export const hasCompleteUser = (h: HostRecord) =>
  hostReadComplete(h) && h?.userTurns !== undefined;

/** A host gap: the host usage read is absent, failed, incomplete, or has no host row. */
const hostGap = (h: HostRecord) =>
  !(hostReadComplete(h) && hasRowOf(h, "host"));

/** A subagent gap: a subagent reader note, or no subagent row while the host read did not succeed. */
export const subagentGap = (h: HostRecord) =>
  Object.keys(h?.notes?.subagent ?? {}).length > 0 ||
  (!hasRowOf(h, "subagent") && (!h || Boolean(h.unavailable)));

/** Roles whose usage of the run has a gap; each gap record is one extra unmeasured unit of its role. */
export const gapRolesOf = (run: RunFacts) =>
  hostRecordsOf(run).flatMap((h) => [
    ...(hostGap(h) ? ["host"] : []),
    ...(subagentGap(h) ? ["subagent"] : []),
  ]);

// Inputs are sanitized by the report or by sessionFacts before comparison.
export const costCoverage = (
  priced: readonly PricedRun[],
  pricer: Pricer | undefined
) => {
  const runs = priced.map(({ run }) => run);
  const units = priced.flatMap((run) => run.units);
  const costs = costsOf(units);

  const total = sumCost(costs);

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

  if (runs.some((run) => (run.collection?.partial ?? 0) > 0)) {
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
        runs.some((run) =>
          hostRecordsOf(run).some((h) =>
            role === "host"
              ? hostReadFailed(h) || !hasRowOf(h, role)
              : hostReadFailed(h) && !hasRowOf(h, role)
          )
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

      for (const run of runs) {
        for (const h of run.hostUsages ?? []) {
          for (const note of Object.keys(h.notes?.[role] ?? {})) {
            gaps.add(note);
          }
        }
      }
    }

    return gaps;
  };

  const roles = ROLE_KEYS.map((role) => {
    const own = units.filter((u) => u.role === role);
    const observed = own.filter((u) => u.usage);
    const cost = sumCost(costsOf(own));

    const tokens = observed.length
      ? observed.reduce(
          (n, u) => n + billedTokens(defined(u.usage), u.reasoningInOutput),
          0
        )
      : null;

    const gaps = roleGapsOf(role);

    if (gaps.size > 0) {
      partial = true;
    }

    for (const gap of gaps) {
      reasons.add(gap);
    }

    const unpriced = own.filter(
      (u) => u.usage !== undefined && u.cost !== undefined && !u.cost.priced
    ).length;

    const counts: RoleCoverageValues = {
      usageGroups:
        role === "delegate"
          ? NOT_APPLICABLE_COUNT
          : { state: "exact", value: observed.length },
      unpricedUnits: unpriced,
      sources: role === "delegate" ? sources : { state: "notApplicable" },
    };

    return { role, tokens, cost, gaps, counts };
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

/** A delegate coverage cell: the measured launches of all launched, then any reasons for the rest. */
export const measuredText = (
  count: number,
  launched: number,
  reasons: Iterable<string>
) => {
  const why = [...reasons].join(", ");

  return `${count}/${launched} measured${why ? ` (${why})` : ""}`;
};

/** The coverage cell of launched CLI invocations; `—` with none. */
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
