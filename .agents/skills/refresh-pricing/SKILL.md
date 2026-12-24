---
name: refresh-pricing
description: Refresh the Dispatch diagnostics rate table from official pricing pages.
disable-model-invocation: true
metadata:
  internal: true
---

# refresh-pricing

Maintainer procedure for this repository. The rate table is `skills/dispatch/references/pricing.json`; [diagnostics format](../../../skills/dispatch/references/diagnostics-format.md) owns how reports read it. It must price every model in the effective Dispatch config, and it keeps its other entries because the table ships to other users.

1. Collect prices, all in parallel:
   - **OpenRouter:** run `node .agents/skills/refresh-pricing/scripts/openrouter-prices.ts` from the repository root. It reads the effective config itself: `skills/dispatch/config.local.jsonc` if present, else `config.jsonc`, never merged. It prices each aggregator-routed model, such as one under `opencode-go`, and prints `ADD` for each config model that the table cannot price. It takes the model maker's own endpoint, even when discounted, because the list price is whichever single provider OpenRouter features and jumps when that changes. It takes the peak price, because the table holds one price and the top-level price can change with the hour.
   - **Provider pages:** for each other page in the table's `source`, launch one web-fetch agent. Ask for the standard rates, prompt-size tiers and dated price changes of that provider's table entries and of any newer model. Leave the table's rates out of the brief, so that the agent reports what the page says.
2. Edit the table:
   - Take each price from the first source that has it:
     1. The provider's own page, for Claude, GPT and Gemini models.
     2. The model maker's OpenRouter endpoint: `maker` rows.
     3. The OpenRouter list price: `list price` rows. When one differs sharply from the table, ask the user which price to record before you change the entry.
     4. None: an `UNCONFIRMED` entry keeps its table price, and a new model stays out, so that it renders unpriced.
   - Write each `ADD`, `CHANGED` and provider page difference to `rates` and `tiers`. Keep `models` sorted by id.
   - Add a `periods` entry only when the provider's page states the effective date of a change, using that date; the day you observed a new price is not one. Keep existing provider-stated periods.
   - Set `asOf` to today's UTC date.
3. Run `npm run maintain`. Done when it passes, a rerun of the script prints no `ADD` or `CHANGED` row that you have not explained, and every new `periods` date appears on the provider's page.
4. Report each changed rate with its source page, the off-peak prices and hours, and the unconfirmed models.
