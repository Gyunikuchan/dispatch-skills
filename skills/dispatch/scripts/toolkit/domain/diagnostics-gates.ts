import { TABLES } from "../../lib/config.ts";
import type { JsonObject, JsonValue } from "../../lib/json.ts";
import { isNonBlank, isRecord as record } from "../../lib/json.ts";
import { LEVELS } from "../../lib/level.ts";
import { isIsoDate, pricingProblems } from "../../lib/pricing.ts";
import { validSessionId } from "../../lib/session.ts";
import { boundModels } from "../../lib/usage/bands.ts";
import { LAUNCH_ROLES } from "../../lib/usage/dispatch-role.ts";
import type { LaunchRecord } from "../../lib/usage/dispatch-role.ts";
import {
  baseCounters,
  count as safeCount,
  hasUsageTokens,
} from "../../lib/usage/read.ts";
import {
  addCounters,
  BANDS,
  BASE_OPTIONAL_COUNTER_KEYS,
  COVERAGE_REASONS,
  HOST_ROLES,
  ACTIVITY_KEYS,
  HOST_RESPONSE_BASES,
  MAX_RESPONSE_AGENTS,
  OPTIONAL_COUNTER_KEYS,
  RESPONSE_COVERAGES,
  RESPONSE_STAGES,
  HOST_NOTES,
  HOST_UNAVAILABLE,
  splitUsageKey,
  STAGE_ORDER,
  withoutActivity,
} from "../../lib/usage/rows.ts";
import type {
  CacheRebuilds,
  Bands,
  CopilotActor,
  Counters,
  HostResponseAggregate,
  HostUsageFacts,
  HostUsageRow,
  UsageSource,
} from "../../lib/usage/rows.ts";
import { LIFECYCLE_OUTCOMES, LIFECYCLE_STEPS } from "../../platforms/types.ts";
import type { LifecycleStep } from "../../platforms/types.ts";
import { defined } from "./defined.ts";
import {
  CATEGORIES,
  COMPONENTS,
  DASH,
  DELEGATE_AGENT,
  DELEGATE_CHILD_PREFIX,
  DIAGNOSTIC_LIMITS,
  isActorAgent,
  NATIVE_STATES,
  PHASE_NAMES,
  REFUSED_REQUESTS,
  REVIEW_KEY,
  ROUTING_STATES,
  SLOT_STATES,
  SUBJECT_ID,
} from "./diagnostics-types.ts";
import type {
  Category,
  DelegateResponseFacts,
  InvocationFacts,
  ModelUsage,
  RecoveryExecution,
  RetroObservation,
  RetroRejection,
  RunFacts,
  Usage,
  YieldFacts,
  YieldIssueFacts,
  SeverityCounts,
  YieldRowFacts,
} from "./diagnostics-types.ts";
import { REVIEW_KINDS } from "./ids.ts";
import { ROUND_CAUSES, STEP_BACK_OUTCOMES } from "./types.ts";

const MAX_REVIEW_ROUND_CAP = 1000;

// SECTION: Field gates

const VERBS = ["spec", "design", "plan", "review", "verify", "implement"];

const ID = /^[A-Za-z0-9_-]{1,48}$/u;

// Host text may name dispatch files and slash commands, never machine, network, or identity locators.
const PROHIBITED: readonly RegExp[] = [
  // POSIX absolute or home path
  /(?:^|[\s"'`(<[=,;])(?:~|\/[^\s/"'`]+)\/[^\s/"'`]/u,
  // drive letter or UNC share
  /\b[A-Za-z]:[\\/]|\\\\[^\s\\]+\\/u,
  // URL host
  /\b[a-z][a-z0-9+.-]*:\/\/|\bwww\.|\b[a-z0-9-]+\.(?:com|net|org|io|dev|ai|app|cloud|internal|corp)\b/iu,
  // email
  /[\w.%+-]+@[\w-]+(?:\.[\w-]+)+/u,
  // UUID-like or long hex id
  /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b|\b[0-9a-f]{32,}\b/iu,
];

const list = (v: unknown) => {
  if (!Array.isArray(v)) {
    return [];
  }

  const out: unknown[] = [];

  for (const item of v) {
    out.push(item);
  }

  return out;
};

const locatorFree = (v: string) => !PROHIBITED.some((re) => re.test(v));

// A refusal word is a plain word, an option name, a quoted key or one `data.<field>` or `record.<field>` token (the ledger names the rejected field): no digit, slash, backslash, `@`, `_`, `=`, second dot segment or other symbol, so no locator, host or credential shape matches.
const REFUSAL_WORD =
  /^[`'"(]?(?:-{0,2}[A-Za-z][A-Za-z-]{0,23}|(?:data|record)\.[A-Za-z][A-Za-z-]{0,23})[`'")]?[.,;:]?$/u;

const REFUSAL_REDACTED = "<redacted>";
const REFUSAL_MESSAGE_BYTES = 160;

/**
 * The refusal summary's leading allowlisted words; from the first other token to the end, one `<redacted>`, so no word after an echoed value survives. Clips at a word boundary; `undefined` when no word is kept.
 */
export const refusalMessage = (text: string) => {
  const tokens = text.split(/\s+/u).filter(Boolean);
  const stop = tokens.findIndex((token) => !REFUSAL_WORD.test(token));
  let kept = stop === -1 ? tokens : tokens.slice(0, stop);
  let redacted = stop !== -1;

  const render = () =>
    [...kept, ...(redacted ? [REFUSAL_REDACTED] : [])].join(" ");

  if (Buffer.byteLength(render()) > REFUSAL_MESSAGE_BYTES) {
    const words = kept;
    let bytes = 0;

    kept = [];
    redacted = true;

    for (const word of words) {
      const size = bytes + (kept.length > 0 ? 1 : 0) + Buffer.byteLength(word);

      if (size + 1 + REFUSAL_REDACTED.length > REFUSAL_MESSAGE_BYTES) {
        break;
      }

      kept.push(word);
      bytes = size;
    }
  }

  const message = render();

  return kept.length > 0 && locatorFree(message) ? message : undefined;
};

// Every rendered identifier and alias passes the locator gate too: a well-formed id can still be a UUID or a host name.
const match = (re: RegExp) => (v: unknown) =>
  typeof v === "string" && re.test(v) && locatorFree(v) ? v : undefined;

// A raw host id stays a shell-safe session id, the form adapters accept; it never renders.
const validHostId = (v: unknown) =>
  typeof v === "string" ? (validSessionId(v) ?? undefined) : undefined;

const RESPONSE_AGENT = /^(?<role>[a-z]+)-(?<serial>[1-9]\d*)$/u;

// Producer: `lib/usage/index.ts` numbers agents `<role>-<serial>` up to `MAX_RESPONSE_AGENTS`.
const responseAgent = (v: unknown) => {
  const text = typeof v === "string" ? v : "";
  const { role, serial } = RESPONSE_AGENT.exec(text)?.groups ?? {};

  return HOST_ROLES.some((r) => r === role) &&
    Number(serial) <= MAX_RESPONSE_AGENTS &&
    locatorFree(text)
    ? text
    : undefined;
};

const actorAgent = (v: unknown) =>
  typeof v === "string" && isActorAgent(v) && locatorFree(v) ? v : undefined;

const slotLabel = match(/^[A-Za-z0-9_.-]{1,40}(?:\[\d{1,3}\])?$/u);
export const token = match(/^[a-z][a-z0-9-]{0,39}$/u);
const phaseKey = match(/^[a-z0-9][a-z0-9/._-]{0,127}$/u);

const modelNameOf = (v: string) => {
  // A qualified model's UUID namespace is configuration, while its suffix still passes every locator gate.
  const name = v.replace(
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\//iu,
    ""
  );

  return name !== "" && locatorFree(name) ? v : undefined;
};

const modelName = (v: unknown) =>
  typeof v === "string" &&
  /^[A-Za-z0-9][A-Za-z0-9_.:/@[\]-]{0,95}$/u.test(v) &&
  !/^[A-Za-z]:|\/\//u.test(v)
    ? modelNameOf(v)
    : undefined;

const isoDate = (v: JsonValue | undefined) => (isIsoDate(v) ? v : undefined);

// A UTC instant that survives a `Date` round trip, so no calendar overflow or offset form passes.
const isoInstant = (v: unknown) => {
  const ms =
    typeof v === "string" &&
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u.test(v)
      ? Date.parse(v)
      : Number.NaN;

  return typeof v === "string" &&
    Number.isFinite(ms) &&
    new Date(ms).toISOString() === v
    ? v
    : undefined;
};

const responseCoverage = (v: unknown) =>
  RESPONSE_COVERAGES.find((c) => c === v) ?? "unknown";

const billingCoverageOf = (
  billingCoverage: ReturnType<typeof responseCoverage>,
  totalNanoAiu: number | undefined,
  statuses: readonly string[],
  multipliers: readonly number[]
): ReturnType<typeof responseCoverage> => {
  const incomplete =
    totalNanoAiu === undefined ||
    statuses.length === 0 ||
    statuses.some((s) => s !== "complete") ||
    multipliers.length === 0;

  if (billingCoverage !== "complete" || !incomplete) {
    return billingCoverage;
  }

  return totalNanoAiu === undefined ? "unknown" : "partial";
};

const copilotDetails = (value: JsonObject, raw: JsonObject) => {
  const statuses = list(raw["statuses"])
    .flatMap((v) => {
      const status = token(v);

      return status === undefined ? [] : [status];
    })
    .slice(0, 8);

  const multipliers = list(raw["multipliers"])
    .filter(
      (v): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0
    )
    .slice(0, 8);

  const totalNanoAiu = count(raw["totalNanoAiu"]);
  const billingCoverage = responseCoverage(raw["coverage"]);

  return {
    tokenCoverage: responseCoverage(value["tokenCoverage"]),
    lineageCoverage: responseCoverage(value["lineageCoverage"]),
    actorCoverage: responseCoverage(value["actorCoverage"]),
    billing: {
      coverage: billingCoverageOf(
        billingCoverage,
        totalNanoAiu,
        statuses,
        multipliers
      ),
      ...opt("totalNanoAiu", totalNanoAiu),
      ...(statuses.length && { statuses }),
      ...(multipliers.length && { multipliers }),
    },
  };
};

const copilotOf = (value: unknown) =>
  record(value) && record(value["billing"])
    ? copilotDetails(value, value["billing"])
    : undefined;

const count = (v: unknown) => (safeCount(v) ? v : undefined);

const positiveCount = (v: unknown) => (safeCount(v) && v > 0 ? v : undefined);

const millis = (v: unknown) =>
  typeof v === "number" && Number.isFinite(v) && v >= 0
    ? Math.round(v)
    : undefined;

// NOTE: A span that ends before it starts is dropped whole; repairing either end would invent a duration.
const sanitizeCaptureSpan = (v: unknown): RunFacts["captureSpan"] => {
  if (!record(v)) {
    return undefined;
  }

  const start = millis(v["start"]);
  const end = millis(v["end"]);

  return start === undefined || end === undefined || end < start
    ? undefined
    : {
        start,
        end,
        ...(v["lowerBound"] === true && { lowerBound: true as const }),
      };
};

export const opt = <K extends string, V>(key: K, value: V | undefined) => {
  const entry: { [P in K]?: V } = {};

  if (value !== undefined) {
    entry[key] = value;
  }

  return entry;
};

/** One-line host or validator text, or undefined when empty, oversized, or carrying a prohibited locator. */
const safeText = (v: unknown) =>
  isNonBlank(v) &&
  Buffer.byteLength(v) <= DIAGNOSTIC_LIMITS.fieldBytes &&
  locatorFree(v)
    ? v.replaceAll(/\s+/gu, " ").trim()
    : undefined;

const componentOf = (v: unknown) =>
  (typeof v === "string" ? [v.replace(/^skills\/dispatch\//u, "")] : []).find(
    (relative) => COMPONENTS.has(relative)
  );

const isCategory = (key: string): key is Category =>
  Object.hasOwn(CATEGORIES, key);

const categoryOf = (v: unknown) =>
  Object.keys(CATEGORIES)
    .filter(isCategory)
    .find((key) => v === key || v === CATEGORIES[key]);

// SECTION: Usage

const isBand = (key: string): key is keyof Bands =>
  BANDS.some((band) => band === key);

const bandsOfValue = (v: JsonObject, expected: Counters): Bands | null => {
  const entries = Object.entries(v);

  if (!entries.length) {
    return null;
  }

  const out: Bands = {};
  const summed: Counters = { input: 0, output: 0 };

  for (const [key, raw] of entries) {
    if (!isBand(key)) {
      return null;
    }

    const c = baseCounters(raw);

    if (!c) {
      return null;
    }

    out[key] = c;
    addCounters(summed, c);
  }

  if (summed.input !== expected.input || summed.output !== expected.output) {
    return null;
  }

  if (OPTIONAL_COUNTER_KEYS.some((k) => summed[k] !== expected[k])) {
    return null;
  }

  return out;
};

const bandsOf = (v: unknown, expected: Counters) => {
  const bands = record(v) ? bandsOfValue(v, expected) : null;

  return bands ?? undefined;
};

const countersValue = (v: JsonObject, out: Counters) => {
  const bands = bandsOf(v["bands"], out);

  return {
    ...out,
    ...(bands !== undefined && { bands }),
    ...opt("turns", count(v["turns"])),
    ...opt("toolCalls", count(v["toolCalls"])),
    ...opt("toolTurns", count(v["toolTurns"])),
  };
};

const counters = (v: unknown) => {
  const out = baseCounters(v);

  return out === undefined || !record(v) ? undefined : countersValue(v, out);
};

export const mergeModelUsage = (a: ModelUsage, b: ModelUsage) => {
  const merged: ModelUsage = addCounters(withoutActivity(a), b);

  for (const key of ACTIVITY_KEYS) {
    const aValue = a[key];
    const bValue = b[key];

    if (
      aValue !== undefined &&
      bValue !== undefined &&
      Number.isSafeInteger(aValue + bValue)
    ) {
      merged[key] = aValue + bValue;
    }
  }

  if (a.bands && b.bands) {
    const bands: Bands = { ...a.bands };

    const added = Object.entries(b.bands).filter(
      (entry): entry is [keyof Bands, Counters] => isBand(entry[0])
    );

    for (const [band, bv] of added) {
      bands[band] = bands[band]
        ? addCounters({ ...bands[band] }, bv)
        : { ...bv };
    }

    merged.bands = bands;
  } else {
    delete merged.bands;
  }

  return merged;
};

const collectCopilotActors = (
  raw: unknown,
  copilot: ReturnType<typeof copilotOf>,
  base: Counters
): CopilotActor[] | undefined => {
  if (copilot === undefined || !Array.isArray(raw)) {
    return undefined;
  }

  const actors: CopilotActor[] = [];

  for (const actor of raw) {
    if (!record(actor)) {
      continue;
    }

    const actorCounters = counters(actor);
    const evidence = copilotOf(actor["copilot"]);

    const role = (["delegate", "subagent"] as const).find(
      (candidate) =>
        candidate ===
        (typeof actor["role"] === "string" ? actor["role"] : undefined)
    );

    if (!actorCounters || !evidence || !role) {
      continue;
    }

    const agent = actorAgent(actor["agent"]);

    actors.push({
      ...actorCounters,
      role,
      model: modelName(actor["model"]) ?? DASH,
      effort: token(actor["effort"]) ?? null,
      copilot: evidence,
      ...opt("agent", agent),
      ...opt(
        "parent",
        agent === undefined ? undefined : actorAgent(actor["parent"])
      ),
      ...opt(
        "depth",
        agent !== undefined && evidence.lineageCoverage === "complete"
          ? count(actor["depth"])
          : undefined
      ),
    });
  }

  let total: Counters = { input: 0, output: 0 };

  for (const a of actors) {
    total = addCounters(total, a);
  }

  return actors.length > 0 &&
    (["input", "output", ...BASE_OPTIONAL_COUNTER_KEYS] as const).every(
      (k) => (total[k] ?? 0) === (base[k] ?? 0)
    )
    ? actors
    : undefined;
};

/** Per-`model#effort` counters of a saved map; all or none, so one bad entry never skews the sums. */
const keyedModels = (
  raw: unknown,
  canonical: (u: ModelUsage) => ModelUsage
) => {
  const entries = record(raw) ? Object.entries(raw) : [];

  // A `<model>#<effort>` key keeps its own effort; an empty or gate-failing part renders `—` but keeps its counters.
  const parts = entries.map(([key, part]) => {
    const split = splitUsageKey(key);
    const name = modelName(split.model);

    const effort =
      split.effort === undefined ? undefined : (token(split.effort) ?? "");

    return {
      key: effort === undefined ? name : `${name ?? ""}#${effort}`,
      part: counters(part),
      keyed: effort !== undefined,
    };
  });

  const valid =
    parts.length > 0 &&
    parts.every(
      ({ key, part, keyed }) =>
        part !== undefined && (keyed || (key !== undefined && key !== ""))
    );

  const grouped = new Map<string, ModelUsage>();

  for (const { key, part } of valid ? parts : []) {
    const name = defined(key);
    const usage = canonical(defined(part));
    const current = grouped.get(name);
    grouped.set(name, current ? mergeModelUsage(current, usage) : usage);
  }

  return valid ? boundModels(Object.fromEntries(grouped)) : undefined;
};

const usageDetails = (
  v: JsonObject,
  base: Counters,
  subtractCache: boolean
) => {
  const canonicalCounters = (u: Counters) =>
    subtractCache
      ? { ...u, input: Math.max(0, u.input - (u.cacheRead ?? 0)) }
      : u;

  const canonical = (u: ModelUsage) => {
    const c = canonicalCounters(u);

    return u.bands
      ? {
          ...c,
          bands: Object.fromEntries(
            Object.entries(u.bands).map(([b, bv]) => [b, canonicalCounters(bv)])
          ),
        }
      : c;
  };

  const out: Usage = {
    ...canonical(base),
    ...(typeof v["reasoningInOutput"] === "boolean" && {
      reasoningInOutput: v["reasoningInOutput"],
    }),
  };

  const copilot = copilotOf(v["copilot"]);

  if (copilot) {
    out.copilot = copilot;
  }

  const actors = collectCopilotActors(v["actors"], copilot, base);

  if (actors !== undefined) {
    out.actors = actors;
  }

  const models = keyedModels(v["models"], canonical);

  if (models !== undefined) {
    out.models = models;
  }

  return out;
};

const usageOf = (v: unknown, subtractCache: boolean) => {
  const base = counters(v);

  return base === undefined || !record(v)
    ? undefined
    : usageDetails(v, base, subtractCache);
};

/** Canonical counters: `input` excludes cache reads, so platforms that count them inside input (Codex) compare equally. */
export const normalizeUsage = (
  raw: unknown,
  inputSemantics: "includes-cache" | "uncached"
) => usageOf(raw, inputSemantics === "includes-cache");

/** Input, cache writes and output; reasoning adds only where the platform counts it apart from output. */
export const uncached = (
  u: ModelUsage,
  reasoningInOutput: boolean | undefined
) =>
  u.input +
  (u.cacheWrite ?? 0) +
  u.output +
  (reasoningInOutput === false ? (u.reasoning ?? 0) : 0);

export const measured = (i: InvocationFacts) =>
  i.surface !== "cli" || !i.launched ? undefined : i.usage;

// SECTION: Gates

/** Gates host retro items: at most `DIAGNOSTIC_LIMITS.observations`, valid id, dispatch-owned component, known category, bounded locator-free text. Each rejection counts once under the first rule it breaks. */
export const retroObservations = (value: unknown) => {
  const rejectedBy: Partial<Record<RetroRejection, number>> = {};

  /** One entry per refused note, in input order; `position` counts from 1. */
  const rejections: {
    position: number;
    id?: string;
    reason: RetroRejection;
  }[] = [];

  if (!Array.isArray(value)) {
    return {
      state: "invalid",
      values: [],
      rejected: 0,
      rejectedBy,
      rejections,
    };
  }

  const items = list(value);
  const values: RetroObservation[] = [];

  for (const [index, item] of items.entries()) {
    const row = record(item) ? item : {};
    const id = match(ID)(row["id"]);

    const reject = (reason: RetroRejection) => {
      rejections.push({ position: index + 1, ...opt("id", id), reason });
      rejectedBy[reason] = (rejectedBy[reason] ?? 0) + 1;
    };

    const component = componentOf(row["component"]);
    const category = categoryOf(row["category"]);
    const evidence = safeText(row["evidence"]);
    const impact = safeText(row["impact"]);
    const proposedFix = safeText(row["proposedFix"]);

    if (index >= DIAGNOSTIC_LIMITS.observations) {
      reject("over cap");
    } else if (id === undefined) {
      reject("invalid id");
    } else if (values.some((v) => v.id === id)) {
      reject("duplicate id");
    } else if (component === undefined) {
      reject("unknown component");
    } else if (category === undefined) {
      reject("unknown category");
    } else if (
      evidence === undefined ||
      impact === undefined ||
      proposedFix === undefined
    ) {
      reject("invalid text");
    } else {
      values.push({ id, component, category, evidence, impact, proposedFix });
    }
  }

  return {
    state: items.length ? "collected" : "empty",
    values,
    rejected: rejections.length,
    rejectedBy,
    rejections,
  };
};

const pricingKeyOk = (key: string) =>
  modelName(key) !== undefined ||
  (key.endsWith("/*") && token(key.slice(0, -2)) !== undefined);

/** Dotted ids and `route/*` keys fail `configValue`'s key gate, so pricing keeps its own: model-like keys with valid entries, whose rates are numbers. */
const pricingValue = (v: unknown) => {
  if (!record(v)) {
    return {};
  }

  return Object.fromEntries(
    Object.entries(v)
      .filter(
        ([key, entry]) =>
          pricingKeyOk(key) && !pricingProblems({ [key]: entry }).length
      )
      .slice(0, 32)
      .map(([key, entry]) => [key, structuredClone(entry)])
  );
};

const configValue = (v: unknown, depth: number): JsonValue => {
  if (typeof v === "boolean" || (typeof v === "number" && Number.isFinite(v))) {
    return v;
  }

  if (typeof v === "string") {
    return modelName(v) ?? DASH;
  }

  if (depth >= 6) {
    return DASH;
  }

  if (Array.isArray(v)) {
    return v.slice(0, 16).map((item) => configValue(item, depth + 1));
  }

  if (record(v)) {
    return Object.fromEntries(
      Object.entries(v)
        .filter(
          ([key]) => /^[A-Za-z0-9_-]{1,40}$/u.test(key) && locatorFree(key)
        )
        .slice(0, 32)
        .map(([key, item]) => [key, configValue(item, depth + 1)])
    );
  }

  return DASH;
};

const isLifecycleMs = (x: unknown): x is number =>
  Number.isSafeInteger(x) && Number(x) >= 0 && Number(x) <= 2_147_483_647;

/** Exact-shape rows only; invalid rows are dropped rather than clamped into success, and each step appears once. */
const lifecycleOf = (v: unknown) => {
  const rows: LifecycleStep[] = [];

  for (const r of list(v)) {
    if (!record(r) || Object.keys(r).length !== 4) {
      continue;
    }

    const step = LIFECYCLE_STEPS.find((x) => x === r["step"]);
    const outcome = LIFECYCLE_OUTCOMES.find((x) => x === r["outcome"]);

    if (
      step &&
      outcome &&
      isLifecycleMs(r["elapsedMs"]) &&
      isLifecycleMs(r["budgetMs"]) &&
      !rows.some((x) => x.step === step)
    ) {
      rows.push({
        step,
        elapsedMs: r["elapsedMs"],
        budgetMs: r["budgetMs"],
        outcome,
      });
    }
  }

  return rows.length ? rows : undefined;
};

const coverageOf = (v: unknown) => {
  const raw = typeof v === "string" ? [v] : list(v);

  const reasons = [
    ...new Set(
      raw.flatMap((x) => {
        const mapped = x === "no usage output" ? "no usage" : x;

        const reason = COVERAGE_REASONS.find(
          (candidate) => candidate === mapped
        );

        return reason ? [reason] : [];
      })
    ),
  ];

  return reasons.length ? reasons : undefined;
};

const reportedModelsOf = (
  v: JsonObject,
  usage: Usage | undefined
): Pick<InvocationFacts, "reportedModels" | "reportedModelAmbiguous"> => {
  const raw = list(v["reportedModels"]);
  const names = raw.slice(0, 8).map(modelName);

  const reported = [
    ...new Set(names.filter((name): name is string => name !== undefined)),
  ];

  const ambiguous =
    v["reportedModelAmbiguous"] === true ||
    raw.length > 8 ||
    names.some((name) => name === undefined) ||
    (v["reportedModels"] !== undefined &&
      !Array.isArray(v["reportedModels"])) ||
    (record(v["usage"]) &&
      record(v["usage"]["models"]) &&
      Object.keys(v["usage"]["models"]).length > 0 &&
      !usage?.models);

  return {
    ...opt("reportedModels", reported.length ? reported : undefined),
    ...(ambiguous && { reportedModelAmbiguous: true }),
  };
};

const usageSourceOf = (value: unknown): UsageSource | undefined =>
  value === "session" || value === "stdout" ? value : undefined;

const delegateAgent = match(DELEGATE_AGENT);

const responseIdentityOf = (item: JsonObject, delegate: boolean) => {
  const stage = RESPONSE_STAGES.find((x) => x === item["stage"]);

  const role = (
    delegate ? (["delegate", "subagent"] as const) : HOST_ROLES
  ).find((x) => x === item["role"]);

  const basis =
    delegate && item["basis"] === "unavailable"
      ? ("unavailable" as const)
      : HOST_RESPONSE_BASES.find((x) => x === item["basis"]);

  const coverage = RESPONSE_COVERAGES.find((x) => x === item["coverage"]);

  return stage !== undefined &&
    role !== undefined &&
    basis !== undefined &&
    coverage !== undefined
    ? { stage, role, basis, coverage }
    : undefined;
};

const responseAgentValidityOf = (
  item: JsonObject,
  delegate: boolean,
  role: string
) => {
  const agent = delegate
    ? delegateAgent(item["agent"])
    : responseAgent(item["agent"]);

  const valid =
    agent !== undefined &&
    (delegate
      ? agent.startsWith(DELEGATE_CHILD_PREFIX) === (role === "subagent")
      : agent.startsWith(`${role}-`));

  return item["agent"] !== undefined && !valid ? undefined : agent;
};

const unknownCoverageOk = (
  item: JsonObject,
  delegate: boolean,
  observed: number | undefined
) =>
  delegate
    ? item["observed"] === undefined && item["uncachedInput"] === undefined
    : observed === undefined;

const responseCountsValid = (
  item: JsonObject,
  delegate: boolean,
  coverage: (typeof RESPONSE_COVERAGES)[number],
  basis: string,
  agent: string | undefined,
  observed: number | undefined
) =>
  coverage === "unknown"
    ? unknownCoverageOk(item, delegate, observed)
    : observed !== undefined &&
      basis !== "unavailable" &&
      !(coverage === "complete" && agent === undefined);

const DISPATCH_ROLE_VALUES = [...LAUNCH_ROLES, "unknown"] as const;

// NOTE: A capture keeps at most this many launch records; a record beyond the cap is dropped and its agents show `unknown`.
const MAX_LAUNCHES = 256;

const dispatchRoleValue = (value: unknown) =>
  DISPATCH_ROLE_VALUES.find((x) => x === value);

const modelsOf = (value: unknown) => {
  const entries: [string, unknown][] = record(value)
    ? Object.entries(value)
    : [];

  const models = Object.fromEntries(
    entries.flatMap(([key, entry]) => {
      const usage = counters(entry);

      return usage === undefined ? [] : [[key, usage] as const];
    })
  );

  return Object.keys(models).length > 0 ? boundModels(models) : undefined;
};

const launchesOf = (value: unknown): LaunchRecord[] | undefined => {
  if (!Array.isArray(value)) {
    return undefined;
  }

  const launches = value.flatMap((item: unknown) => {
    if (!record(item)) {
      return [];
    }

    const role = LAUNCH_ROLES.find((x) => x === item["role"]);
    const file = match(SUBJECT_ID)(item["file"]);

    return role !== undefined && file !== undefined ? [{ role, file }] : [];
  });

  return launches.length > 0 ? launches.slice(0, MAX_LAUNCHES) : undefined;
};

// A cap that truncates or drops responses sets the flag even when the writer did not.
const agentsDroppedOf = (value: unknown, capped: boolean) => {
  if (capped) {
    return true;
  }

  return typeof value === "boolean" ? value : undefined;
};

const responsesFromItems = (value: unknown[], source: "host" | "delegate") => {
  const delegate = source === "delegate";
  const aliases = new Set<string>();
  const keys = new Set<string>();
  const items = delegate ? value.slice(0, MAX_RESPONSE_AGENTS + 2) : value;
  let capped = items.length < value.length;

  const responses = items.flatMap((item: unknown) => {
    if (!record(item)) {
      return [];
    }

    const identity = responseIdentityOf(item, delegate);

    if (identity === undefined) {
      return [];
    }

    const { stage, role, basis, coverage } = identity;
    const agent = responseAgentValidityOf(item, delegate, role);

    if (agent === undefined && item["agent"] !== undefined) {
      return [];
    }

    const observed = count(item["observed"]);

    if (
      !responseCountsValid(item, delegate, coverage, basis, agent, observed)
    ) {
      return [];
    }

    const key = JSON.stringify([stage, role, basis, agent]);

    if (
      agent !== undefined &&
      !aliases.has(agent) &&
      aliases.size >= MAX_RESPONSE_AGENTS
    ) {
      capped = true;

      return [];
    }

    if (keys.has(key)) {
      return [];
    }

    keys.add(key);

    if (agent !== undefined) {
      aliases.add(agent);
    }

    return [
      {
        stage,
        role,
        basis,
        coverage,
        ...opt("agent", agent),
        ...opt("dispatchRole", dispatchRoleValue(item["dispatchRole"])),
        ...opt("models", delegate ? undefined : modelsOf(item["models"])),
        ...opt("observed", observed),
        ...opt(
          "uncachedInput",
          observed === undefined ? undefined : count(item["uncachedInput"])
        ),
        ...opt(
          "cacheWrite",
          observed === undefined ? undefined : count(item["cacheWrite"])
        ),
        ...opt(
          "toolCalls",
          observed === undefined ? undefined : count(item["toolCalls"])
        ),
        ...opt(
          "toolTurns",
          observed === undefined ? undefined : count(item["toolTurns"])
        ),
      },
    ];
  });

  return {
    responses: delegate && responses.length === 0 ? undefined : responses,
    capped,
  };
};

const invocationIdentityOf = (v: JsonObject, surface: string) => ({
  phase: phaseKey(v["phase"]) ?? "",
  platform: token(v["platform"]) ?? DASH,
  model: modelName(v["model"]) ?? DASH,
  ...opt(
    "effort",
    v["effort"] === undefined ? undefined : (token(v["effort"]) ?? DASH)
  ),
  ...opt(
    "configuredEffort",
    surface === "cli" ? token(v["configuredEffort"]) : undefined
  ),
  ...opt("mode", token(v["mode"])),
});

const invocationEnumsOf = (v: JsonObject) => ({
  ...opt(
    "routingOutcome",
    ROUTING_STATES.find((x) => x === v["routingOutcome"])
  ),
  ...opt(
    "slotState",
    SLOT_STATES.find((x) => x === v["slotState"])
  ),
  ...opt("validationOutcome", token(v["validationOutcome"])),
  ...opt(
    "nativeState",
    NATIVE_STATES.find((x) => x === v["nativeState"])
  ),
  ...opt("subject", match(SUBJECT_ID)(v["subject"])),
  ...opt("reviewRound", positiveCount(v["reviewRound"])),
  ...opt("attempt", count(v["attempt"])),
  ...opt(
    "targetSlot",
    match(/^[A-Za-z0-9_-]{1,40}\[\d{1,3}\]$/u)(v["targetSlot"])
  ),
});

const invocationMarkersOf = (v: JsonObject) => ({
  ...(v["superseded"] === true && { superseded: true as const }),
  ...(v["nudge"] === true && { nudge: true as const }),
  ...(v["wrapUp"] === true && { wrapUp: true as const }),
});

const invocationUsageOf = (
  v: JsonObject,
  surface: string,
  launched: boolean,
  outcome: string
) => {
  const usageSource =
    surface === "cli" ? usageSourceOf(v["usageSource"]) : undefined;

  const coverage = new Set(coverageOf(v["coverage"]));
  let usage = usageOf(v["usage"], false);

  if (surface === "cli" && launched) {
    if (usage === undefined && v["usage"] !== undefined) {
      coverage.add("invalid counters");
    }

    if (
      usage !== undefined &&
      usageSource === undefined &&
      outcome !== "ok" &&
      !hasUsageTokens(usage)
    ) {
      usage = undefined;
      coverage.add("unverified zero");
    }
  }

  return { usage, coverage, usageSource };
};

const invocationOf = (v: unknown): InvocationFacts[] => {
  if (!record(v)) {
    return [];
  }

  const surface = v["surface"] === "native" ? "native" : "cli";
  const launched = v["launched"] === true;
  const outcome = token(v["outcome"]) ?? DASH;

  const { usage, coverage, usageSource } = invocationUsageOf(
    v,
    surface,
    launched,
    outcome
  );

  // The delegate source admits only the delegate and subagent roles; the predicate keeps that check at runtime.
  const delegateItems =
    surface === "cli" && launched && Array.isArray(v["responses"])
      ? responsesFromItems(v["responses"], "delegate")
      : undefined;

  const delegateResponses = delegateItems && {
    responses:
      delegateItems.responses !== undefined &&
      delegateItems.responses.every(
        (row): row is DelegateResponseFacts =>
          row.role === "delegate" || row.role === "subagent"
      )
        ? delegateItems.responses
        : undefined,
    capped: delegateItems.capped,
  };

  return [
    {
      ...invocationIdentityOf(v, surface),
      surface,
      launched,
      ...opt("durationMs", millis(v["durationMs"])),
      ...opt("startMs", millis(v["startMs"])),
      ...opt("endMs", millis(v["endMs"])),
      ...invocationEnumsOf(v),
      outcome,
      ...opt("usage", usage),
      ...(usage && usageSource && { usageSource }),
      ...reportedModelsOf(v, usage),
      ...opt("coverage", coverage.size ? [...coverage] : undefined),
      ...opt("dispatchRole", dispatchRoleValue(v["dispatchRole"])),
      ...opt(
        "agentsDropped",
        agentsDroppedOf(v["agentsDropped"], delegateResponses?.capped === true)
      ),
      ...opt("responses", delegateResponses?.responses),
      ...opt("lifecycleSteps", lifecycleOf(v["lifecycleSteps"])),
      ...opt("slot", slotLabel(v["slot"])),
      ...invocationMarkersOf(v),
    },
  ];
};

// A malformed tally is dropped whole, so a partial one never reads as measured.
const rebuildsOf = (v: unknown): CacheRebuilds | undefined => {
  if (!record(v) || !record(v["bands"])) {
    return undefined;
  }

  const rebuilds = count(v["count"]);
  const longestWaitMs = millis(v["longestWaitMs"]);
  const bands: Bands = {};

  for (const [key, raw] of Object.entries(v["bands"])) {
    const tokens = baseCounters(raw);

    if (!isBand(key) || !tokens) {
      return undefined;
    }

    bands[key] = tokens;
  }

  return rebuilds === undefined || longestWaitMs === undefined
    ? undefined
    : { count: rebuilds, longestWaitMs, bands };
};

const hostUsageDetails = (value: JsonObject) => {
  const rows: HostUsageRow[] = list(value["rows"]).flatMap((v) => {
    if (!record(v)) {
      return [];
    }

    const stage = STAGE_ORDER.find((x) => x === v["stage"]);
    const role = HOST_ROLES.find((x) => x === v["role"]);
    const usage = counters(v);

    if (!stage || !role || !usage) {
      return [];
    }

    return [
      {
        stage,
        ...opt("phase", phaseKey(v["phase"])),
        role,
        model: modelName(v["model"]) ?? DASH,
        effort: token(v["effort"]) ?? null,
        ...opt("copilot", copilotOf(v["copilot"])),
        ...opt("agent", responseAgent(v["agent"])),
        ...(v["advisor"] === true && { advisor: true as const }),
        ...opt("parent", responseAgent(v["parent"])),
        ...opt(
          "dispatchRole",
          role === "subagent" ? dispatchRoleValue(v["dispatchRole"]) : undefined
        ),
        ...usage,
        ...opt(
          "maxDepth",
          role === "subagent" ? count(v["maxDepth"]) : undefined
        ),
        ...(typeof v["reasoningInOutput"] === "boolean" && {
          reasoningInOutput: v["reasoningInOutput"],
        }),
        ...opt("rebuilds", rebuildsOf(v["rebuilds"])),
      },
    ];
  });

  const notes: NonNullable<HostUsageFacts["notes"]> = {};

  if (record(value["notes"])) {
    for (const role of HOST_ROLES) {
      const raw = value["notes"][role];

      if (!record(raw)) {
        continue;
      }

      const clean = Object.fromEntries(
        HOST_NOTES.flatMap((key) => {
          const n = count(raw[key]);

          return n === undefined ? [] : [[key, n]];
        })
      );

      if (Object.keys(clean).length) {
        notes[role] = clean;
      }
    }
  }

  const rawByStage = record(value["userTurnsByStage"])
    ? value["userTurnsByStage"]
    : undefined;

  const byStageEntries = rawByStage
    ? STAGE_ORDER.flatMap((stage) => {
        const n = count(rawByStage[stage]);

        return n === undefined ? [] : [[stage, n] as const];
      })
    : [];

  // SAFETY: byStageEntries keys come from STAGE_ORDER with count-validated numbers, matching userTurnsByStage.
  const userTurnsByStage = byStageEntries.length
    ? (Object.fromEntries(byStageEntries) as HostUsageFacts["userTurnsByStage"])
    : undefined;

  const unavailable = HOST_UNAVAILABLE.find((x) => x === value["unavailable"]);

  // The host source admits only the host and subagent roles; the predicate keeps that check at runtime.
  const hostItems = Array.isArray(value["responses"])
    ? responsesFromItems(value["responses"], "host")
    : undefined;

  const hostResponses = hostItems && {
    responses:
      hostItems.responses !== undefined &&
      hostItems.responses.every(
        (row): row is HostResponseAggregate =>
          row.role === "host" || row.role === "subagent"
      )
        ? hostItems.responses
        : undefined,
    capped: hostItems.capped,
  };

  return {
    platform: token(value["platform"]) ?? null,
    rows,
    ...opt("responses", hostResponses?.responses),
    ...opt(
      "agentsDropped",
      agentsDroppedOf(value["agentsDropped"], hostResponses?.capped === true)
    ),
    ...opt("userTurns", count(value["userTurns"])),
    ...opt("userTurnsByStage", userTurnsByStage),
    ...opt("subagentCount", count(value["subagentCount"])),
    ...opt("maxSubagentDepth", count(value["maxSubagentDepth"])),
    ...opt("unavailable", unavailable),
    ...(Object.keys(notes).length > 0 && { notes }),
  };
};

const hostUsagesOf = (value: unknown) => {
  const records = list(value).flatMap((item) =>
    record(item) ? [hostUsageDetails(item)] : []
  );

  return records.length > 0 ? records : undefined;
};

// Only the UUID v4 minted for a capture is eligible for correlation.
export const recoveryRef = (value: unknown): value is string =>
  typeof value === "string" &&
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u.test(
    value
  );

const recoverySelectionDetails = (value: JsonObject) => {
  const { review, targetHash, round, generation } = value;

  const valid =
    review === "code-integration" &&
    typeof targetHash === "string" &&
    /^[0-9a-f]{64}$/u.test(targetHash) &&
    safeCount(round) &&
    round >= 1 &&
    safeCount(generation) &&
    generation >= 1;

  return valid
    ? {
        review: "code-integration" as const,
        targetHash,
        round,
        generation,
      }
    : undefined;
};

const recoverySelectionOf = (value: unknown) =>
  record(value) ? recoverySelectionDetails(value) : undefined;

const recoveryExecutionDetails = (
  value: JsonObject,
  ref: string
): RecoveryExecution => {
  const result: RecoveryExecution = { ref };

  for (const key of ["reused", "launched", "unresolved"] as const) {
    const n = value[key];

    if (safeCount(n) && n <= 1_000_000) {
      result[key] = n;
    }
  }

  return result;
};

const recoveryExecutionOf = (value: unknown) => {
  const ref = record(value) ? value["ref"] : undefined;

  return recoveryRef(ref) && record(value)
    ? recoveryExecutionDetails(value, ref)
    : undefined;
};

const reviewIds = (value: unknown) =>
  list(value)
    .map(match(ID))
    .filter((id): id is string => id !== undefined);

const reviewChoicesOf = (value: unknown) => {
  const choices = list(value)
    .filter(record)
    .flatMap((v) => {
      const phase = phaseKey(v["phase"]);
      const proposed = count(v["proposed"]) ?? 0;
      const alternative = count(v["alternative"]) ?? 0;

      const stepBacks = list(v["stepBacks"])
        .filter(record)
        .flatMap((step) => {
          const round = count(step["round"]);
          const outcome = STEP_BACK_OUTCOMES.find((o) => o === step["outcome"]);

          return round !== undefined && round > 0 && outcome !== undefined
            ? [{ round, outcome }]
            : [];
        });

      return phase !== undefined &&
        (proposed > 0 || alternative > 0 || stepBacks.length > 0)
        ? [{ phase, proposed, alternative, stepBacks }]
        : [];
    });

  return choices.length ? choices : undefined;
};

const sanitizeConfigEntry = (key: string, value: JsonValue) =>
  key === "pricing" ? pricingValue(value) : configValue(value, 0);

const nonzeroCount = (value: number | undefined) =>
  value !== undefined && value !== 0 ? value : undefined;

const yieldIssueKey = match(
  /^review-[0-9a-f]{16}\/[0-9]{1,6}\/g[0-9]{1,6}\/[A-Za-z0-9._-]{1,40}$/u
);

const yieldAttemptsOf = (value: unknown) =>
  Array.isArray(value)
    ? value.filter(record).map((a) => {
        const usage = usageOf(a["usage"], false);

        return {
          ...opt("usage", usage),
          ...opt(
            "usageSource",
            usage === undefined ? undefined : usageSourceOf(a["usageSource"])
          ),
          ...reportedModelsOf(a, usage),
          ...opt("coverage", coverageOf(a["coverage"])),
          ...opt("startMs", millis(a["startMs"])),
          ...opt("endMs", millis(a["endMs"])),
        };
      })
    : [];

const yieldIssueCountsOf = (value: unknown) =>
  record(value)
    ? {
        distinct: count(value["distinct"]) ?? 0,
        unresolved: count(value["unresolved"]) ?? 0,
      }
    : undefined;

const severityCountsOf = (value: unknown): SeverityCounts => {
  const counts = record(value) ? value : {};

  return {
    MUST: count(counts["MUST"]) ?? 0,
    SHOULD: count(counts["SHOULD"]) ?? 0,
    CONSIDER: count(counts["CONSIDER"]) ?? 0,
  };
};

/** Rows keep their positions in `remap`, so an issue's row indices follow the rows that survive. */
const yieldFactsOf = (value: unknown): YieldFacts | undefined => {
  if (!record(value)) {
    return undefined;
  }

  const rows: YieldRowFacts[] = [];
  const remap = new Map<number, number>();

  for (const [index, v] of (Array.isArray(value["rows"])
    ? value["rows"]
    : []
  ).entries()) {
    if (!record(v)) {
      continue;
    }

    const kind = (["platform", "native", "tool"] as const).find(
      (name) => name === v["kind"]
    );

    const platform = token(v["platform"]);

    if (kind === undefined || platform === undefined) {
      continue;
    }

    remap.set(index, rows.length);
    rows.push({
      kind,
      platform,
      model: kind === "tool" ? null : (modelName(v["model"]) ?? DASH),
      effort: kind === "tool" ? null : (token(v["effort"]) ?? null),
      attempts: yieldAttemptsOf(v["attempts"]),
      rounds: count(v["rounds"]) ?? 0,
      raised: severityCountsOf(v["raised"]),
    });
  }

  const issues = (Array.isArray(value["issues"]) ? value["issues"] : [])
    .filter(record)
    .flatMap((v): YieldIssueFacts[] => {
      const key = yieldIssueKey(v["key"]);
      const canonical = yieldIssueKey(v["canonical"]);

      const severity = (["MUST", "SHOULD", "CONSIDER"] as const).find(
        (name) => name === v["severity"]
      );

      if (key === undefined || canonical === undefined || !severity) {
        return [];
      }

      const ruling = (["accepted", "rejected"] as const).find(
        (name) => name === v["ruling"]
      );

      return [
        {
          key,
          canonical,
          severity,
          ...opt("ruling", ruling),
          rows: (Array.isArray(v["rows"]) ? v["rows"] : [])
            .map((index: unknown) => remap.get(Number(index)))
            .filter((index): index is number => index !== undefined),
        },
      ];
    });

  // NOTE: an issue whose canonical issue is gone would count under a key no row can hold, so the report drops it.
  const keys = new Set(issues.map((issue) => issue.key));

  return {
    rows,
    issues: issues.filter((issue) => keys.has(issue.canonical)),
  };
};

const sanitizeRecoverySelectionsOf = (value: unknown) =>
  Array.isArray(value)
    ? value.slice(0, 1000).flatMap((item) => {
        const selection = recoverySelectionOf(item);

        return selection && record(item) && recoveryRef(item["ref"])
          ? [{ ...selection, ref: item["ref"] }]
          : [];
      })
    : undefined;

const sanitizeRecoveryExecutionsOf = (value: unknown) =>
  Array.isArray(value)
    ? value.slice(0, 1000).flatMap((item) => recoveryExecutionOf(item) ?? [])
    : undefined;

const sanitizeHostsOf = (value: unknown) => {
  const hosts = Array.isArray(value)
    ? [
        ...new Set(
          value.map(token).filter((h): h is string => h !== undefined)
        ),
      ].slice(0, 32)
    : undefined;

  return hosts !== undefined && hosts.length > 0 ? hosts : undefined;
};

const sanitizeCollectionOf = (value: unknown) =>
  record(value)
    ? Object.fromEntries(
        [
          "completed",
          "partial",
          "corrupt",
          "unreadable",
          "incomplete",
          "storageFailed",
        ].flatMap((k) => {
          const n = count(value[k]);

          return n === undefined ? [] : [[k, Math.min(1_000_000, n)]];
        })
      )
    : undefined;

const sanitizeProvenanceOf = (value: unknown) =>
  Array.isArray(value)
    ? value
        .slice(0, 100)
        .filter(record)
        .map((p) => {
          const clean = sanitizeFacts({
            ...p,
            phases: [],
            invocations: [],
            reviews: [],
          });

          return {
            ...opt("version", clean.version),
            ...opt("build", clean.build),
            ...opt("config", clean.config),
          };
        })
    : undefined;

const sanitizeRejectedToolsOf = (value: unknown) =>
  Array.isArray(value)
    ? value
        .slice(0, 1000)
        .filter(record)
        .flatMap((v) => {
          const cls = token(v["cls"]);
          const tool = token(v["tool"]);
          const action = token(v["action"]);
          const { message } = v;

          return cls !== undefined &&
            REFUSED_REQUESTS.has(cls) &&
            tool !== undefined &&
            action !== undefined
            ? [
                {
                  tool,
                  action,
                  cls,
                  ...opt(
                    "message",
                    typeof message === "string"
                      ? refusalMessage(message)
                      : undefined
                  ),
                },
              ]
            : [];
        })
    : undefined;

const sanitizeRelaunchesOf = (value: unknown) => {
  const n = count(value);

  return n === undefined ? undefined : Math.min(1_000_000, n);
};

const sanitizeVerificationOf = (v: unknown): RunFacts["verification"] => {
  if (!record(v)) {
    return undefined;
  }

  const cycles = count(v["cycles"]);
  const durationMs = millis(v["durationMs"]);
  const verifiers = count(v["verifiers"]);
  const untimed = count(v["untimed"]);

  return cycles === undefined ||
    durationMs === undefined ||
    verifiers === undefined
    ? undefined
    : {
        cycles,
        durationMs,
        verifiers,
        ...(untimed !== undefined && untimed > 0 && { untimed }),
      };
};

/** Rebuilds facts from allowlisted fields only, excluding session paths and arbitrary text. */
export const sanitizeFacts = (run: unknown): RunFacts => {
  const r = record(run) ? run : {};

  // A dispatch content hash, exempt from the long-hex locator rule; only its 12-character prefix renders.
  const build =
    typeof r["build"] === "string" && /^[a-f0-9]{12,64}$/u.test(r["build"])
      ? r["build"]
      : undefined;

  const savedConfig = r["config"];
  let config: RunFacts["config"];

  if (record(savedConfig)) {
    config = {};

    for (const key of TABLES) {
      const value = savedConfig[key];

      if (value !== undefined) {
        config[key] = sanitizeConfigEntry(key, value);
      }
    }
  }

  const fault = record(r["fault"]) ? r["fault"] : undefined;

  return {
    ...opt("recoverySelection", recoverySelectionOf(r["recoverySelection"])),
    ...opt("recoveryExecution", recoveryExecutionOf(r["recoveryExecution"])),
    ...opt(
      "recoverySelections",
      sanitizeRecoverySelectionsOf(r["recoverySelections"])
    ),
    ...opt(
      "recoveryExecutions",
      sanitizeRecoveryExecutionsOf(r["recoveryExecutions"])
    ),
    ...opt("launches", launchesOf(r["launches"])),
    ...opt("hostUsages", hostUsagesOf(r["hostUsages"])),
    ...opt("unreadHostSessions", count(r["unreadHostSessions"])),
    ...opt("usageCountedOnce", count(r["usageCountedOnce"])),
    ...opt("startedAt", isoDate(r["startedAt"])),
    ...opt("startedAtInstant", isoInstant(r["startedAtInstant"])),
    ...opt("hosts", sanitizeHostsOf(r["hosts"])),
    ...opt(
      "capture",
      record(r["capture"]) &&
        (r["capture"]["state"] === "opened" ||
          r["capture"]["state"] === "completed")
        ? ({
            state: r["capture"]["state"],
            start: millis(r["capture"]["start"]) ?? 0,
            ...opt("end", millis(r["capture"]["end"])),
            ...opt("storageFailed", count(r["capture"]["storageFailed"])),
          } satisfies NonNullable<RunFacts["capture"]>)
        : undefined
    ),
    ...opt("captureSpan", sanitizeCaptureSpan(r["captureSpan"])),
    ...opt(
      "retroState",
      (
        [
          "missing",
          "unreadable",
          "malformed",
          "invalid",
          "empty",
          "collected",
        ] as const
      ).find((x) => x === r["retroState"])
    ),
    ...opt("verification", sanitizeVerificationOf(r["verification"])),
    ...opt("collection", sanitizeCollectionOf(r["collection"])),
    ...opt("provenance", sanitizeProvenanceOf(r["provenance"])),
    ...opt("rejectedTools", sanitizeRejectedToolsOf(r["rejectedTools"])),
    ...opt("relaunches", sanitizeRelaunchesOf(r["relaunches"])),
    ...opt(
      "version",
      match(/^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]{1,32})?$/u)(r["version"])
    ),
    ...opt("build", build?.slice(0, 12)),
    ...opt("os", token(r["os"])),
    ...opt("host", token(r["host"])),
    ...opt("hostThread", match(SUBJECT_ID)(r["hostThread"])),
    ...opt("hostId", validHostId(r["hostId"])),
    ...opt(
      "verb",
      VERBS.find((v) => v === r["verb"])
    ),
    ...opt(
      "level",
      LEVELS.find((v) => v === r["level"])
    ),
    ...opt("pins", match(/^[A-Za-z0-9_.,:-]{1,96}$/u)(r["pins"])),
    ...opt("config", config),
    ...opt("outcome", token(r["outcome"])),
    ...opt(
      "fault",
      fault && {
        ...opt(
          "effectId",
          match(/^[a-z0-9-]+(?:\.[a-z0-9-]+){0,15}$/u)(fault["effectId"])
        ),
        cls: token(fault["cls"]) ?? DASH,
        ...opt("hostWaitMs", millis(fault["hostWaitMs"])),
        ...opt(
          "waitBy",
          (["user", "host"] as const).find((by) => by === fault["waitBy"])
        ),
        ...opt("driverMs", millis(fault["driverMs"])),
      }
    ),
    ...opt(
      "timingScope",
      r["timingScope"] === "tool-calls" ? ("tool-calls" as const) : undefined
    ),
    phases: list(r["phases"])
      .filter(record)
      .map((p) => ({
        key: phaseKey(p["key"]) ?? "",
        name: PHASE_NAMES.find((name) => name === p["name"]) ?? DASH,
        ...opt("outcome", token(p["outcome"])),
        ...opt("wallMs", millis(p["wallMs"])),
        ...opt("driverMs", millis(p["driverMs"])),
        ...opt("hostMs", millis(p["hostMs"])),
        ...opt("userMs", millis(p["userMs"])),
      })),
    invocations: list(r["invocations"]).flatMap(invocationOf),
    reviews: list(r["reviews"])
      .filter(record)
      .flatMap((v) => {
        const round = count(v["round"]);
        const cap = count(v["cap"]);
        const cause = ROUND_CAUSES.find((primary) => primary === v["cause"]);

        if (round === undefined || round === 0) {
          return [];
        }

        const reraised = reviewIds(v["reraised"]);

        const escalation = record(v["escalation"])
          ? v["escalation"]
          : undefined;

        const kind =
          escalation?.["kind"] === "regression" ||
          escalation?.["kind"] === "deadlock"
            ? escalation["kind"]
            : undefined;

        return [
          {
            ...opt("phase", phaseKey(v["phase"])),
            round,
            accepted: count(v["accepted"]) ?? 0,
            rejected: count(v["rejected"]) ?? 0,
            ...opt("recurring", count(v["recurring"])),
            ...opt("reraised", reraised.length ? reraised : undefined),
            ...opt(
              "escalation",
              kind && { kind, ids: reviewIds(escalation?.["ids"]) }
            ),
            ...opt(
              "cap",
              cap !== undefined && cap <= MAX_REVIEW_ROUND_CAP ? cap : undefined
            ),
            ...opt("cause", cause),
            ...opt("fixInduced", nonzeroCount(count(v["fixInduced"]))),
          },
        ];
      }),
    ...opt("reviewChoices", reviewChoicesOf(r["reviewChoices"])),
    ...opt(
      "roundTiming",
      Array.isArray(r["roundTiming"])
        ? r["roundTiming"].filter(record).flatMap((v) => {
            const review = match(REVIEW_KEY)(v["review"]);
            const round = count(v["round"]);
            const cap = count(v["cap"]);

            if (review === undefined || round === undefined || round === 0) {
              return [];
            }

            const slots = list(v["slots"]).map((s) => {
              const slot = record(s) ? slotLabel(s["slot"]) : undefined;
              const reserve = record(s) ? slotLabel(s["responder"]) : undefined;

              const attempts =
                slot !== undefined && record(s)
                  ? list(s["attempts"]).map((a) =>
                      record(a)
                        ? {
                            ...opt("startMs", millis(a["startMs"])),
                            ...opt("endMs", millis(a["endMs"])),
                            ...opt(
                              "surface",
                              (["cli", "native"] as const).find(
                                (surface) => surface === a["surface"]
                              )
                            ),
                            ...opt("outcome", token(a["outcome"])),
                            ...(a["wrapUp"] === true && {
                              wrapUp: true as const,
                            }),
                          }
                        : {}
                    )
                  : [];

              return {
                slot: slot ?? DASH,
                ...opt("responder", reserve),
                attempts,
              };
            });

            return [
              {
                review,
                round,
                ...opt(
                  "cap",
                  cap !== undefined && cap > 0 && cap <= MAX_REVIEW_ROUND_CAP
                    ? cap
                    : undefined
                ),
                slots,
              },
            ];
          })
        : undefined
    ),
    ...opt(
      "roundWorkload",
      Array.isArray(r["roundWorkload"])
        ? r["roundWorkload"]
            .slice(0, 1000)
            .filter(record)
            .flatMap((v) => {
              const review = match(REVIEW_KEY)(v["review"]);
              const round = count(v["round"]);

              if (review === undefined || round === undefined || round === 0) {
                return [];
              }

              const calls = record(v["calls"]) ? v["calls"] : undefined;

              const total =
                calls === undefined ? undefined : count(calls["total"]);

              const phases =
                calls !== undefined && Array.isArray(calls["phases"])
                  ? calls["phases"]
                      .slice(0, 100)
                      .filter(record)
                      .flatMap((p) => {
                        const key = phaseKey(p["key"]);
                        const n = count(p["count"]);

                        return key !== undefined &&
                          key !== "" &&
                          n !== undefined
                          ? [{ key, count: n }]
                          : [];
                      })
                  : [];

              const kind = REVIEW_KINDS.find(
                (candidate) => candidate === v["kind"]
              );

              return [
                {
                  review,
                  round,
                  ...opt("kind", kind),
                  ...opt("hostTurns", count(v["hostTurns"])),
                  ...opt(
                    "calls",
                    total === undefined ? undefined : { total, phases }
                  ),
                  ...opt("hostTokens", count(v["hostTokens"])),
                  ...opt(
                    "hostModels",
                    keyedModels(v["hostModels"], (u) => u)
                  ),
                  ...opt(
                    "hostReasoningInOutput",
                    typeof v["hostReasoningInOutput"] === "boolean"
                      ? v["hostReasoningInOutput"]
                      : undefined
                  ),
                  ...opt("reviewerTurns", count(v["reviewerTurns"])),
                  ...opt(
                    "reviewerTurnsUnmeasured",
                    count(v["reviewerTurnsUnmeasured"])
                  ),
                },
              ];
            })
        : undefined
    ),
    ...opt("reviewYield", yieldFactsOf(r["reviewYield"])),
    ...opt("yieldIssues", yieldIssueCountsOf(r["yieldIssues"])),
    ...opt("observations", r["observations"]),
  };
};
