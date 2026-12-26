// Compares the shipped rate table with OpenRouter and lists the models of the effective Dispatch config that it cannot price.

import fs from "node:fs";
import path from "node:path";

import {
  configProblems,
  readConfig,
} from "../../../../skills/dispatch/scripts/lib/config.ts";
import { isRecord } from "../../../../skills/dispatch/scripts/lib/json.ts";
import type {
  JsonObject,
  JsonValue,
} from "../../../../skills/dispatch/scripts/lib/json.ts";
import { isEntry } from "../../../../skills/dispatch/scripts/lib/node-fs-ext.ts";
import { resolvePricing } from "../../../../skills/dispatch/scripts/lib/pricing.ts";

const API = "https://openrouter.ai/api/v1/models";
const TIMEOUT_MS = 30_000;
const COUNTERS = ["prompt", "completion", "input_cache_read"] as const;

/** Priced from the provider's own page, not from OpenRouter. */
const OFFICIAL = /^(?:claude|gpt|gemini)-/u;

/** OpenRouter keeps these undated ids on their first snapshot, so the newest dated variant holds the current price. */
const SNAPSHOT_IDS = new Set(["deepseek-v4.1-flash"]);

/** Endpoint tag of a maker whose OpenRouter author slug differs. */
const MAKER_TAGS = new Map([
  ["qwen", "alibaba"],
  ["x-ai", "xai"],
]);

type GetJson = (url: string) => Promise<unknown>;

const records = (value: unknown) =>
  Array.isArray(value) ? value.filter(isRecord) : [];

const field = (value: JsonObject, key: string) => {
  const inner = value[key];

  return isRecord(inner) ? inner : {};
};

const textOf = (value: JsonObject, key: string) => {
  const inner = value[key];

  return typeof inner === "string" ? inner : "";
};

const show = (value: JsonValue | undefined) =>
  typeof value === "string" || typeof value === "number" ? `${value}` : "-";

/** `input / output / cache read` in USD per 1M tokens. */
const ratesOf = (pricing: JsonObject) =>
  COUNTERS.map((key) =>
    pricing[key] === undefined
      ? "-"
      : String(Number((Number(pricing[key]) * 1e6).toFixed(5)))
  ).join(" / ");

/** One text for the base rates and every prompt-size tier, so that a tier change alone also differs. */
const tieredText = (
  base: string,
  tiers: readonly { above: JsonValue | undefined; rates: string }[]
) =>
  [
    base,
    ...tiers
      .toSorted((a, b) => Number(a.above) - Number(b.above))
      .map(({ above, rates }) => `above ${show(above)} tokens ${rates}`),
  ].join("; ");

const tableRates = (rates: JsonObject) =>
  ["input", "output", "cacheRead"].map((key) => show(rates[key])).join(" / ");

const tableText = (entry: JsonObject) =>
  tieredText(
    tableRates(field(entry, "rates")),
    records(entry["tiers"]).map((tier) => ({
      above: tier["abovePromptTokens"],
      rates: tableRates(field(tier, "rates")),
    }))
  );

const priceText = (pricing: JsonObject) => {
  const overrides = records(pricing["overrides"]);
  const tiers = overrides.filter((o) => o["min_prompt_tokens"] !== undefined);
  const hourly = overrides.filter((o) => o["min_prompt_tokens"] === undefined);

  const [peak = pricing] = [pricing, ...hourly].toSorted(
    (a, b) => Number(b["prompt"]) - Number(a["prompt"])
  );

  const notes = hourly
    .filter((o) => ratesOf(o) !== ratesOf(peak))
    .map((o) => {
      const days = Array.isArray(o["utc_days"])
        ? `${o["utc_days"].map(show).join(",")} `
        : "";

      const hours =
        o["utc_start"] === undefined
          ? "all day"
          : `${show(o["utc_start"])}-${show(o["utc_end"])} UTC`;

      return `off-peak ${days}${hours}: ${ratesOf(o)}`;
    });

  return {
    price: tieredText(
      ratesOf(peak),
      tiers.map((o) => ({ above: o["min_prompt_tokens"], rates: ratesOf(o) }))
    ),
    notes,
  };
};

const tail = (m: JsonObject) => textOf(m, "id").split("/").at(-1) ?? "";

const listingOf = (id: string, listings: readonly JsonObject[]) => {
  const named = listings.filter((m) => !textOf(m, "id").startsWith("~"));

  const dated = SNAPSHOT_IDS.has(id)
    ? named
        .filter(
          (m) =>
            tail(m).startsWith(`${id}-`) &&
            /^\d{4}$/u.test(tail(m).slice(id.length + 1))
        )
        .toSorted((a, b) => Number(b["created"]) - Number(a["created"]))
    : [];

  return dated[0] ?? named.find((m) => tail(m) === id);
};

/** The maker's standard endpoint: its shortest tag, because variants such as `/fast` extend it. */
const makerEndpoint = (slug: string, endpoints: readonly JsonObject[]) => {
  const author = slug.split("/")[0] ?? "";
  const maker = MAKER_TAGS.get(author) ?? author;

  return endpoints
    .filter((e) => textOf(e, "tag").split("/")[0] === maker)
    .toSorted((a, b) => textOf(a, "tag").length - textOf(b, "tag").length)[0];
};

const configModels = (value: unknown): string[] => {
  if (Array.isArray(value)) {
    return value.flatMap(configModels);
  }

  return isRecord(value)
    ? Object.entries(value).flatMap(([key, inner]) =>
        key === "model"
          ? [inner].flat().filter((id) => typeof id === "string")
          : configModels(inner)
      )
    : [];
};

const bareId = (model: string) =>
  (model.split("/").at(-1) ?? model).replace(/[-:]free$/u, "");

export const comparePrices = async (
  table: JsonObject,
  config: JsonObject,
  getJson: GetJson
) => {
  const pricer = resolvePricing(table, undefined);

  if (!pricer) {
    throw new Error("pricing.json is not a valid rate table");
  }

  const models = field(table, "models");

  const configured = [
    ...new Set(
      ["reasoning", "coding", "utility"].flatMap((key) =>
        configModels(config[key])
      )
    ),
  ];

  const missing = new Set(
    configured.flatMap((id) =>
      pricer.price(id, { input: 1, output: 1 }).priced ? [] : [bareId(id)]
    )
  );

  const list = await getJson(API);
  const listings = records(isRecord(list) ? list["data"] : undefined);

  if (listings.length === 0) {
    throw new Error(`${API} returned no models`);
  }

  const routed = [...Object.keys(models), ...missing]
    .filter((id) => !OFFICIAL.test(id))
    .toSorted();

  const rows = await Promise.all(
    routed.map(async (id) => {
      const listing = listingOf(id, listings);

      if (!listing) {
        return `UNCONFIRMED ${id}: no OpenRouter listing`;
      }

      const slug = textOf(listing, "id");
      const url = `${API}/${slug}/endpoints`;
      const reply = await getJson(url);
      const data = isRecord(reply) ? field(reply, "data") : {};
      const maker = makerEndpoint(slug, records(data["endpoints"]));
      const { price, notes } = priceText(field(maker ?? listing, "pricing"));
      const old = tableText(field(models, id));

      let state = old === price ? "same" : "CHANGED";

      if (missing.has(id)) {
        state = "ADD";
      }

      return [
        `${state} ${id}: ${state === "CHANGED" ? `${old} -> ` : ""}${price} (${maker ? "maker" : "list price, no maker endpoint"}, ${url})`,
        ...notes.map((note) => `  ${note}`),
      ].join("\n");
    })
  );

  const official = [...missing].flatMap((id) =>
    OFFICIAL.test(id) ? [`ADD ${id}: price from the provider's page`] : []
  );

  return [...official, ...rows];
};

const fetchJson: GetJson = async (url) => {
  const reply = await fetch(url, { signal: AbortSignal.timeout(TIMEOUT_MS) });

  if (!reply.ok) {
    throw new Error(`${url} returned HTTP ${reply.status}`);
  }

  return await reply.json();
};

if (isEntry(import.meta.url)) {
  const skill = path.resolve("skills/dispatch");
  const file = readConfig(skill);

  for (const problem of configProblems(file)) {
    process.stderr.write(`config: ${problem}\n`);
  }

  const table: unknown = JSON.parse(
    fs.readFileSync(path.join(skill, "references/pricing.json"), "utf-8")
  );

  const rows = await comparePrices(
    isRecord(table) ? table : {},
    "source" in file ? file.source : {},
    fetchJson
  );

  process.stdout.write(
    `USD per 1M tokens: input / output / cache read\n${rows.join("\n")}\n`
  );
}
