import assert from "node:assert/strict";
import { test } from "node:test";

import { comparePrices } from "../../.agents/skills/refresh-pricing/scripts/openrouter-prices.ts";
import type { JsonObject } from "../../skills/dispatch/scripts/lib/json.ts";

const API = "https://openrouter.ai/api/v1/models";

const pricing = (prompt: number, completion: number, read: number) => ({
  prompt: String(prompt / 1e6),
  completion: String(completion / 1e6),
  input_cache_read: String(read / 1e6),
});

const listing = (id: string, created = 1) => ({
  id,
  created,
  pricing: pricing(9, 9, 9),
});

const endpoint = (tag: string, price: JsonObject) => ({ tag, pricing: price });

const rates = (input: number) => ({
  rates: { input, output: 2, cacheRead: 0.1 },
});

test("refresh-pricing reports the maker's peak price and each unpriced config model", async () => {
  const replies = new Map<string, JsonObject>(
    Object.entries({
      [API]: {
        data: [
          listing("deepseek/deepseek-v4.1-flash"),
          listing("deepseek/deepseek-v4.1-flash-1017", 2),
          listing("deepseek/deepseek-v4.1-flash-1214", 3),
          listing("deepseek/deepseek-v4.1-flash-1214:batch", 4),
          listing("z-ai/glm-5.3"),
          listing("maker/new-model"),
          listing("maker/tiered"),
        ],
      },
      [`${API}/deepseek/deepseek-v4.1-flash-1214/endpoints`]: {
        data: {
          endpoints: [
            endpoint("other", pricing(0.01, 0.01, 0.01)),
            endpoint("deepseek", {
              ...pricing(1, 2, 0.1),
              overrides: [
                { utc_start: 100, utc_end: 400, ...pricing(2, 4, 0.2) },
                { utc_start: 400, utc_end: 100, ...pricing(1, 2, 0.1) },
              ],
            }),
          ],
        },
      },
      [`${API}/z-ai/glm-5.3/endpoints`]: {
        data: {
          endpoints: [
            endpoint("z-ai/fp8/fast", pricing(5, 5, 5)),
            endpoint("z-ai/fp8", pricing(1, 2, 0.1)),
          ],
        },
      },
      [`${API}/maker/tiered/endpoints`]: {
        data: {
          endpoints: [
            endpoint("maker", {
              ...pricing(1, 2, 0.1),
              overrides: [
                { min_prompt_tokens: 200_000, ...pricing(3, 4, 0.2) },
              ],
            }),
          ],
        },
      },
      [`${API}/maker/new-model/endpoints`]: {
        data: {
          endpoints: [
            endpoint("maker", {
              ...pricing(1, 2, 0.1),
              overrides: [
                { min_prompt_tokens: 200_000, ...pricing(2, 4, 0.2) },
              ],
            }),
          ],
        },
      },
    })
  );

  const table = {
    asOf: "2026-12-24",
    source: [API],
    models: {
      "claude-known": rates(1),
      "deepseek-v4.1-flash": rates(1),
      "glm-5.3": rates(1),
      "glm-gone": rates(1),
      tiered: {
        ...rates(1),
        tiers: [{ abovePromptTokens: 200_000, ...rates(2) }],
      },
    },
  };

  const config = {
    reasoning: {
      opencode: {
        targets: [
          {
            low: { model: ["opencode/new-model-free", "opencode-go/glm-5.3"] },
          },
        ],
      },
    },
    coding: { claude: { low: { model: "claude-known" } } },
    utility: { codex: { model: "gpt-new" } },
  };

  const rows = await comparePrices(table, config, async (url) => {
    await Promise.resolve();

    return replies.get(url);
  });

  assert.deepEqual(rows, [
    "ADD gpt-new: price from the provider's page",
    [
      `CHANGED deepseek-v4.1-flash: 1 / 2 / 0.1 -> 2 / 4 / 0.2 (maker, ${API}/deepseek/deepseek-v4.1-flash-1214/endpoints)`,
      "  off-peak 400-100 UTC: 1 / 2 / 0.1",
    ].join("\n"),
    `same glm-5.3: 1 / 2 / 0.1 (maker, ${API}/z-ai/glm-5.3/endpoints)`,
    "UNCONFIRMED glm-gone: no OpenRouter listing",
    `ADD new-model: 1 / 2 / 0.1; above 200000 tokens 2 / 4 / 0.2 (maker, ${API}/maker/new-model/endpoints)`,
    `CHANGED tiered: 1 / 2 / 0.1; above 200000 tokens 2 / 2 / 0.1 -> 1 / 2 / 0.1; above 200000 tokens 3 / 4 / 0.2 (maker, ${API}/maker/tiered/endpoints)`,
  ]);
});
