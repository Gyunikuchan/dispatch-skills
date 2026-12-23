import { isRecord } from "../lib/json.ts";
import type { SessionRead } from "../lib/usage/delegate.ts";
import { baseCounters, hasUsageTokens } from "../lib/usage/read.ts";
import {
  addCounters,
  COUNTER_KEYS,
  emptyModelMap,
  MAX_ACTUAL_MODELS,
  soleModelUsage,
} from "../lib/usage/rows.ts";
import type {
  Counters,
  CoverageReason,
  DiagnosticModelUsage,
  DiagnosticUsage,
  Generation,
  MeasuredUsage,
} from "../lib/usage/rows.ts";
import type { SessionBaseline, StdoutUsage } from "./types.ts";

// SECTION: Session baseline

const isUsage = (value: unknown): value is MeasuredUsage => {
  if (!isRecord(value) || !baseCounters(value)) {
    return false;
  }

  const { actualModels, models } = value;

  return (
    (actualModels === undefined ||
      (Array.isArray(actualModels) &&
        actualModels.every((item) => typeof item === "string"))) &&
    (models === undefined ||
      (isRecord(models) && Object.values(models).every(baseCounters)))
  );
};

/** A stored baseline, or undefined when it cannot be trusted. */
export const savedBaseline = (value: unknown): SessionBaseline | undefined => {
  if (!isRecord(value) || typeof value["known"] !== "boolean") {
    return undefined;
  }

  const { known, counted, endMs } = value;

  if (counted !== undefined && !isUsage(counted)) {
    return undefined;
  }

  return {
    known,
    ...(counted !== undefined && { counted }),
    ...(typeof endMs === "number" && Number.isFinite(endMs) && { endMs }),
  };
};

// SECTION: Session-wide reports

/** The counted total after one more launch; a launch without per-model counters ends the per-model split. */
const addUsage = (
  counted: MeasuredUsage | undefined,
  launch: MeasuredUsage
): MeasuredUsage => {
  if (counted === undefined) {
    return launch;
  }

  const { models: _models, ...rest } = counted;
  const total: MeasuredUsage = addCounters(rest, launch);

  if (counted.models && launch.models) {
    const models = emptyModelMap<DiagnosticModelUsage>();

    for (const source of [counted.models, launch.models]) {
      for (const [model, part] of Object.entries(source)) {
        addCounters((models[model] ??= { input: 0, output: 0 }), part);
      }
    }

    total.models = models;
  }

  if (launch.actualModels) {
    total.actualModels = [
      ...new Set([...(counted.actualModels ?? []), ...launch.actualModels]),
    ].slice(0, MAX_ACTUAL_MODELS);
  }

  if (launch.actualEffort !== undefined) {
    total.actualEffort =
      counted.actualEffort === undefined ||
      counted.actualEffort === launch.actualEffort
        ? launch.actualEffort
        : null;
  }

  return total;
};

const subtract = <T extends Counters>(total: T, counted?: Counters): T => {
  const rest = { ...total };

  for (const key of COUNTER_KEYS) {
    if (total[key] !== undefined) {
      Object.assign(rest, {
        [key]: Math.max(0, total[key] - (counted?.[key] ?? 0)),
      });
    }
  }

  return rest;
};

/** The last launch's own share of a session-wide report, with only the models that it used. */
const launchShare = (
  { counters: total, attributed }: StdoutUsage,
  counted: MeasuredUsage | undefined
): MeasuredUsage => {
  if (counted === undefined) {
    return total;
  }

  const { models, actualModels, actualEffort, ...counters } = total;
  const share: MeasuredUsage = subtract(counters, counted);

  if (counted.models && models) {
    const active = Object.entries(models).flatMap(([model, part]) => {
      const own = subtract(
        part,
        Object.hasOwn(counted.models ?? {}, model)
          ? counted.models?.[model]
          : undefined
      );

      return hasUsageTokens(own) ? [[model, own] as const] : [];
    });

    return active.length === 0
      ? share
      : {
          ...share,
          models: Object.fromEntries(active),
          actualModels: active.map(([model]) => model),
          ...(actualEffort !== undefined && { actualEffort }),
        };
  }

  if (attributed !== true) {
    return share;
  }

  const [only, ...others] = Object.keys(models ?? {});

  return {
    ...share,
    ...(actualModels && { actualModels }),
    ...(actualEffort !== undefined && { actualEffort }),
    ...(only !== undefined &&
      others.length === 0 && { models: { [only]: soleModelUsage(share) } }),
  };
};

/** Gives a session-wide report the models that the platform's store recorded for each generation. */
const withGenerations = (
  usage: StdoutUsage,
  generations: readonly Generation[] | undefined
): StdoutUsage => {
  const last = generations?.at(-1);

  if (!generations || !last) {
    return usage;
  }

  const {
    models: _models,
    actualModels: _actualModels,
    actualEffort: _actualEffort,
    ...counters
  } = usage.counters;

  const named = generations.flatMap(({ model }) => model ?? []);
  const names = [...new Set(named)];
  const [only, ...others] = names;
  let models: Record<string, DiagnosticModelUsage> | undefined;

  if (only !== undefined && named.length === generations.length) {
    if (others.length === 0) {
      models = { [only]: soleModelUsage(counters) };
    } else {
      const perModel = emptyModelMap<DiagnosticModelUsage>();
      const sum: Counters = { input: 0, output: 0 };

      const counted = generations.every((generation) => {
        const part = generation.counters;

        if (part) {
          addCounters(
            (perModel[generation.model ?? ""] ??= { input: 0, output: 0 }),
            part
          );
          addCounters(sum, part);
        }

        return part !== undefined;
      });

      // The split counts only when it adds up to the report.
      if (
        counted &&
        COUNTER_KEYS.every((key) => (sum[key] ?? 0) === (counters[key] ?? 0))
      ) {
        models = perModel;
      }
    }
  }

  return {
    covers: usage.covers,
    counters: {
      ...counters,
      ...(names.length > 0 && {
        actualModels: names.slice(0, MAX_ACTUAL_MODELS),
      }),
      ...(models && { models }),
      ...(last.effort !== undefined && { actualEffort: last.effort }),
    },
  };
};

// SECTION: One launch

interface Measured {
  usage?: DiagnosticUsage;
  coverage: CoverageReason[];
  /** What the session's next launch starts from. */
  baseline: SessionBaseline;
}

const LOST: SessionBaseline = { known: false };

const measureStdout = (
  stdout: StdoutUsage,
  ok: boolean,
  baseline: SessionBaseline,
  generations: readonly Generation[] | undefined
): Measured => {
  if (!baseCounters(stdout.counters)) {
    return { coverage: ["invalid counters"], baseline: LOST };
  }

  const { covers, counters, observed } = stdout;
  const zero = !hasUsageTokens(counters);

  if (zero && observed !== true && !(ok && covers === "launch")) {
    return { coverage: ["unverified zero"], baseline: LOST };
  }

  if (covers === "launch") {
    return {
      usage: { ...counters, provenance: "stdout" },
      coverage: [],
      baseline: LOST,
    };
  }

  if (!baseline.known) {
    return { coverage: [], baseline: LOST };
  }

  const share = launchShare(
    withGenerations(stdout, generations),
    baseline.counted
  );

  // An unchanged session total keeps the baseline without proving a response.
  return zero || hasUsageTokens(share)
    ? {
        usage: { ...share, provenance: "stdout" },
        coverage: [],
        baseline: { known: true, counted: addUsage(baseline.counted, share) },
      }
    : { coverage: ["unverified zero"], baseline };
};

/** Measures one launch: the session store's record first, then the CLI's own report. */
export const measureLaunch = ({
  read,
  stdout,
  ok,
  baseline,
}: {
  /** The launch's session read; absent when the caller collects none. */
  read: SessionRead | undefined;
  /** The launch's stdout usage; absent for a cut or recovered launch, whose stdout is incomplete. */
  stdout: StdoutUsage | undefined;
  ok: boolean;
  baseline: SessionBaseline;
}): Measured => {
  if (read?.usage) {
    const gap = read.unrecordedSteps
      ? "unrecorded steps"
      : "transcript unavailable";

    return {
      usage: { ...read.usage, provenance: "session" },
      coverage: read.complete ? [] : [gap],
      baseline: LOST,
    };
  }

  const reported = stdout
    ? measureStdout(stdout, ok, baseline, read?.generations)
    : { coverage: [], baseline: LOST };

  const coverage = new Set<CoverageReason>();

  if (read && !read.unrecordedSteps) {
    coverage.add("transcript unavailable");
  }

  if (read?.invalidCounters) {
    coverage.add("invalid counters");
  }

  for (const reason of reported.coverage) {
    coverage.add(reason);
  }

  if (read?.unrecordedSteps) {
    coverage.add(reported.usage ? "unrecorded steps" : "no usage");
  }

  return { ...reported, coverage: [...coverage] };
};
