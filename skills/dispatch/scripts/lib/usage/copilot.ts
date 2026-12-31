import path from "node:path";

import { PART_KEYS } from "../cost.ts";
import { hasText, isCount, row, sortedJson } from "../json.ts";
import type { JsonObject } from "../json.ts";
import {
  lastRecordTime,
  mapNullableCounters,
  note,
  readErrorReason,
  readRoleTranscript,
  recordTime,
  storeRoot,
  transcriptRows,
} from "./read.ts";
import type { FieldMap, RecordTime } from "./read.ts";
import { billingCoverageOf } from "./store.ts";
import type {
  BillingParts,
  BillingRates,
  CallEvidence,
  HostNotes,
  HostRole,
  HostUsageAdapter,
  HostUsageFs,
  ModelCall,
  StoreQuery,
  StoreRead,
} from "./store.ts";

const responseActorFor = (
  actor: string | null | undefined,
  actorSupplied: boolean,
  sessionId: string
) => {
  if (hasText(actor)) {
    return { responseActor: actor };
  }

  if (actorSupplied) {
    return {};
  }

  return { responseActor: sessionId };
};

const eventsFile = (
  query: Pick<StoreQuery, "storeDir" | "env" | "home" | "sessionId">
) =>
  path.join(
    storeRoot(query, "copilot", path.join(query.home, ".copilot")),
    "session-state",
    query.sessionId,
    "events.jsonl"
  );

/* oxlint-disable eslint/complexity -- Copilot JSONL folding mirrors the on-disk event schema; refactor deferred to avoid behavior drift. */
const readCopilotStore = (query: StoreQuery, fs: HostUsageFs): StoreRead => {
  const file = eventsFile(query);

  try {
    if (!fs.stat(file)) {
      return { calls: [], unavailable: "host id file missing" };
    }
  } catch (error) {
    return { calls: [], unavailable: readErrorReason(error) };
  }

  const unread: StoreRead = { calls: [] };
  const text = readRoleTranscript(fs, file, unread, "host");

  if (text === undefined) {
    return unread;
  }

  const notes: HostNotes = {};

  const receipts = new Map<string, Receipt>();
  const sourceUsageIds = new Map<string, string>();
  const sourceSequences = new Map<string, string>();
  const links = new Map<string, Link>();
  const launchPrompts = new Map<string, string>();
  const userMessages: number[] = [];
  const conflicting = new Set<string>();

  for (const event of transcriptRows(text)) {
    const type = event?.["type"];

    if (!event || typeof type !== "string" || type === "") {
      note(notes, "host", "unparsed lines");
      continue;
    }

    const data = row(event["data"]);

    // The first prompt of each agent is its launch prompt; the text is matched and never stored.
    if (type === "user.message") {
      const actor = identity(event["agentId"]);
      const content = data?.["content"];

      if (
        hasText(actor) &&
        typeof content === "string" &&
        !launchPrompts.has(actor)
      ) {
        launchPrompts.set(actor, content);
      }

      if (
        event["agentId"] === undefined ||
        event["agentId"] === null ||
        event["agentId"] === ""
      ) {
        const time = recordTime(event["timestamp"]);

        if (time) {
          userMessages.push(time.atMs);
        }
      }

      continue;
    }

    if (type === "session.usage_checkpoint") {
      continue;
    }

    if (type === "subagent.started" && data) {
      const actor = identity(event["agentId"]);

      if (!hasText(actor)) {
        note(notes, "subagent", "unverified candidates");
        continue;
      }

      const parent = identity(data["parentId"]);

      if (data["parentId"] !== undefined && !hasText(parent)) {
        conflicting.add(actor);
        note(notes, "subagent", "unverified candidates");
        continue;
      }

      const link: Link = hasText(parent) ? { parent } : {};

      if (
        links.has(actor) &&
        JSON.stringify(links.get(actor)) !== JSON.stringify(link)
      ) {
        conflicting.add(actor);
      }

      links.set(actor, link);
      continue;
    }

    let raw: ReturnType<typeof row> = null;

    if (type === "session.usage_record") {
      raw = row(data?.["usage"]);
    } else if (type === "assistant.usage") {
      raw = data;
    } else if (type !== "subagent.started" && !type.includes("usage")) {
      // A conversation event; its text is never kept.
      continue;
    }

    if (!raw) {
      note(notes, "host", "unparsed lines");
      continue;
    }

    const accounting = row(raw["accounting"]);

    const source = identity(accounting?.["sourceSessionId"]);
    const id = receiptId(accounting?.["usageId"]);
    const sequence = accounting?.["sequence"];

    const time = recordTime(event["timestamp"]);

    if (!hasText(source) || !hasText(id) || !isCount(sequence) || !time) {
      note(notes, "host", "unparsed lines");
      continue;
    }

    const usage = Object.fromEntries(
      [
        "model",
        "reasoningEffort",
        ...Object.values(COPILOT_COUNTERS),
        "cost",
        "aiCreditsStatus",
      ].map((k) => [k, raw[k]])
    );

    const copilotUsage = row(raw["copilotUsage"]);
    const nano = copilotUsage?.["totalNanoAiu"];
    const counters = mapNullableCounters(usage, COPILOT_FIELDS);

    const details = billingDetails(
      copilotUsage?.["tokenDetails"],
      nano,
      counters
    );

    usage["copilotUsage"] = { totalNanoAiu: nano, ...details };
    const actorSupplied = Object.hasOwn(event, "agentId");
    const actor = identity(event["agentId"]);
    const signature = sortedJson([actor ?? null, actorSupplied, usage]);
    const key = JSON.stringify([source, sequence, id]);
    const prior = receipts.get(key);

    // Receipt identity precedes window filtering, including later-timestamp replays.
    if (prior) {
      if (prior.signature === signature) {
        prior.time = time.atMs < prior.time.atMs ? time : prior.time;
      } else {
        prior.conflict = true;
      }
    } else {
      const receipt: Receipt = {
        time,
        ...(hasText(actor) && { actor }),
        actorSupplied,
        source,
        details,
        usage,
        signature,
      };

      const usageIdentity = JSON.stringify([source, id]);
      const sequenceIdentity = JSON.stringify([source, sequence]);

      const conflicts = new Set(
        [
          sourceUsageIds.get(usageIdentity),
          sourceSequences.get(sequenceIdentity),
        ].filter((value): value is string => value !== undefined)
      );

      for (const conflictKey of conflicts) {
        const conflict = receipts.get(conflictKey);

        if (conflict) {
          conflict.conflict = true;
        }

        receipt.conflict = true;
      }

      if (!sourceUsageIds.has(usageIdentity)) {
        sourceUsageIds.set(usageIdentity, key);
      }

      if (!sourceSequences.has(sequenceIdentity)) {
        sourceSequences.set(sequenceIdentity, key);
      }

      receipts.set(key, receipt);
    }
  }

  interface Lineage {
    depth?: number;
    parent?: string;
  }

  const lineageCache = new Map<string, Lineage>([
    [query.sessionId, { depth: 0 }],
  ]);

  const lineage = (actor: string) => {
    const trail: { actor: string; parent: string }[] = [];
    const seen = new Set<string>();

    let current = actor;
    let result: Lineage = {};

    while (true) {
      const cached = lineageCache.get(current);

      if (cached) {
        result = cached;
        break;
      }

      const link = links.get(current);

      if (seen.has(current) || conflicting.has(current) || !link) {
        break;
      }

      seen.add(current);

      if (!hasText(link.parent)) {
        result = { depth: 1, parent: query.sessionId };
        break;
      }

      const { parent } = link;
      trail.push({ actor: current, parent });
      current = parent;
    }

    lineageCache.set(current, result);

    for (const step of trail.toReversed()) {
      result =
        result.depth === undefined
          ? {}
          : { depth: result.depth + 1, parent: step.parent };
      lineageCache.set(step.actor, result);
    }

    return result;
  };

  const calls: ModelCall[] = [];
  const agents = new Set<string>();
  const tokenLimited = new Set<HostRole>();

  for (const receipt of receipts.values()) {
    const { actor, time } = receipt;

    if (time.atMs < query.startMs || time.atMs > query.endMs) {
      continue;
    }

    const role: HostRole =
      !receipt.actorSupplied || actor === query.sessionId ? "host" : "subagent";

    if (receipt.conflict) {
      note(notes, role, "unverified candidates");
      tokenLimited.add(role);
      continue;
    }

    const u = receipt.usage;

    const counters = mapNullableCounters(u, COPILOT_FIELDS);

    if (!counters || (counters.reasoning ?? 0) > counters.output) {
      note(notes, role, "unparsed lines");
      continue;
    }

    let graph: ReturnType<typeof lineage>;

    if (role === "subagent") {
      graph = hasText(actor) ? lineage(actor) : {};

      if (hasText(actor)) {
        agents.add(actor);
      }
    } else {
      graph = { depth: 0 };
    }

    if (graph.depth === undefined) {
      note(notes, "subagent", "unverified candidates");
    }

    const nano = row(u["copilotUsage"])?.["totalNanoAiu"];
    const status = configuration(u["aiCreditsStatus"]);
    const multiplier = u["cost"];

    const validMultiplier =
      typeof multiplier === "number" &&
      Number.isFinite(multiplier) &&
      multiplier >= 0;

    const billed = {
      ...(isCount(nano) && { totalNanoAiu: nano }),
      ...receipt.details,
      ...(hasText(status) && { statuses: [status] }),
      ...(validMultiplier && { multipliers: [multiplier] }),
    };

    const billing: CallEvidence["billing"] = {
      coverage: billingCoverageOf(billed),
      ...billed,
    };

    const model = configuration(u["model"]) ?? "";
    const effort = configuration(u["reasoningEffort"]) ?? null;

    calls.push({
      ...counters,
      role,
      ...(graph.depth !== undefined && { depth: graph.depth }),
      ...time,
      model,
      effort,
      turns: 1,
      ...(receipt.source !== query.sessionId && {
        sourceSessionId: receipt.source,
      }),
      ...responseActorFor(actor, receipt.actorSupplied, query.sessionId),
      ...(hasText(graph.parent) && { parentActor: graph.parent }),
      evidence: {
        tokens: model === "" ? "partial" : "complete",
        lineage: graph.depth === undefined ? "unknown" : "complete",
        actor:
          receipt.actorSupplied && !hasText(actor) ? "unknown" : "complete",
        billing,
      },
    });
  }

  for (const { evidence, role } of calls) {
    if (
      evidence &&
      (notes[role]?.["unparsed lines"] !== undefined || tokenLimited.has(role))
    ) {
      evidence.tokens = "partial";

      if (evidence.billing.coverage === "complete") {
        evidence.billing.coverage = "partial";
      }
    }
  }

  return {
    calls,
    agents: [...agents].map((id) => ({
      id,
      launchPrompt: launchPrompts.get(id),
    })),
    ...(userMessages.length > 0 && { userMessages }),
    ...(Object.keys(notes).length && { notes }),
  };
};
/* oxlint-enable eslint/complexity */

const COPILOT_COUNTERS = {
  input: "inputTokens",
  output: "outputTokens",
  cacheRead: "cacheReadTokens",
  cacheWrite: "cacheWriteTokens",
  reasoning: "reasoningTokens",
};

const COPILOT_FIELDS: FieldMap = {
  ...COPILOT_COUNTERS,
  inputHolds: ["cacheRead", "cacheWrite"],
};

const nonnegative = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value) && value >= 0;

const tokenClass = (value: unknown): keyof BillingParts | undefined => {
  if (value === "input" || value === "output") {
    return value;
  }

  if (value === "cache_read") {
    return "cacheRead";
  }

  return value === "cache_write" ? "cacheWrite" : undefined;
};

const billingEntry = (entry: unknown) => {
  const detail = row(entry);
  const key = tokenClass(detail?.["tokenType"]);
  const tokens = detail?.["tokenCount"];
  const cost = detail?.["costPerBatch"];
  const size = detail?.["batchSize"];

  if (
    key === undefined ||
    !nonnegative(tokens) ||
    !nonnegative(cost) ||
    !nonnegative(size) ||
    size === 0
  ) {
    return null;
  }

  return { key, tokens, charge: (tokens * cost) / size, rate: cost / size };
};

const billingDetails = (
  raw: unknown,
  total: unknown,
  counters: ReturnType<typeof mapNullableCounters>
) => {
  const parts: BillingParts = {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
  };

  const covered = { ...parts };
  const rates: BillingRates = {};
  const seen = new Set<keyof BillingParts>();
  const entries: unknown[] = Array.isArray(raw) ? raw : [];
  let valid = entries.length > 0;

  for (const entry of entries) {
    const parsed = billingEntry(entry);

    if (!parsed) {
      valid = false;
      continue;
    }

    const { key, tokens, charge, rate } = parsed;
    seen.add(key);
    covered[key] += tokens;
    parts[key] += charge;
    rates[key] =
      nonnegative(rate) && (rates[key] === undefined || rates[key] === rate)
        ? rate
        : null;
  }

  const complete =
    valid &&
    isCount(total) &&
    PART_KEYS.every((key) => isCount(parts[key])) &&
    PART_KEYS.reduce((sum, key) => sum + parts[key], 0) === total &&
    PART_KEYS.every((key) => (counters?.[key] ?? 0) === 0 || seen.has(key));

  for (const key of PART_KEYS) {
    const count = counters?.[key] ?? 0;

    if (
      count > covered[key] ||
      (!complete && (count !== 0 || rates[key] !== undefined))
    ) {
      rates[key] = null;
    }
  }

  return {
    ...(complete && { parts }),
    ...(Object.keys(rates).length && { rates }),
  };
};

interface Link {
  parent?: string;
}

interface Receipt {
  time: RecordTime;
  actor?: string;
  actorSupplied: boolean;
  source: string;
  details: ReturnType<typeof billingDetails>;
  usage: JsonObject;
  signature: string;
  conflict?: true;
}

const identity = (v: unknown) =>
  typeof v === "string" && /^[A-Za-z0-9_.:-]{1,256}$/u.test(v) ? v : undefined;

const receiptId = (v: unknown) =>
  typeof v === "string" &&
  v.length > 0 &&
  Buffer.byteLength(v) <= 1024 &&
  /^[\u0021-\u007E]+$/u.test(v)
    ? v
    : undefined;

const configuration = (v: unknown) =>
  typeof v === "string" && v.length <= 256 && !/[\s`|<>]/u.test(v)
    ? v
    : undefined;

export const copilot: HostUsageAdapter = {
  treeStore: true,
  read: readCopilotStore,
  lastCompaction: (session, fs) =>
    lastRecordTime(
      fs.read(eventsFile(session)),
      "session.compaction_complete",
      (record) =>
        record["type"] === "session.compaction_complete" &&
        record["agentId"] === undefined &&
        row(record["data"])?.["success"] === true
          ? record["timestamp"]
          : undefined
    ),
};
