---
name: refresh-pricing
description: Refresh the Dispatch diagnostics rate table from official pricing pages.
disable-model-invocation: true
metadata:
  internal: true
---

# refresh-pricing

Maintainer procedure for this repository. The rate table is `skills/dispatch/references/pricing.json`; [diagnostics format](../../../skills/dispatch/references/diagnostics-format.md) owns how reports read it.

1. Launch a research explorer against each official pricing page in the table's `source`. Price an aggregator-routed model, such as one under `opencode-go`, from OpenRouter:
   - **Variant:** use the model id as the table names it. Exception: price `deepseek-v4.1-flash` from its latest dated variant (`deepseek/deepseek-v4.1-flash-<MMDD>` with the newest `created` in `https://openrouter.ai/api/v1/models`), because OpenRouter keeps the undated id on the first snapshot. Dated table entries keep their own price.
   - **Provider:** record the price of the model maker's own endpoint in `https://openrouter.ai/api/v1/models/<id>/endpoints` (e.g., Z.AI for `glm-*`), even when it is discounted, because the list price is whichever single provider OpenRouter features and jumps when that changes. Without a maker endpoint, use the list price; when it differs sharply from the table, ask the user which price to record.
   - **Time-of-day pricing:** record the endpoint's top-level price, because the table cannot hold hourly `overrides`; report the overrides to the user.
2. Add or change only models with a confirmed official rate. Unconfirmed new models stay out and render unpriced.
3. Overwrite `rates` and `tiers` with the current price. Add a `periods` entry only when the provider's page states the effective date of a change, using that date; the day you observed a new price is not one. Keep existing provider-stated periods.
4. Set `asOf` to today's UTC date.
5. Run `npm run maintain`. Done when it passes, every changed rate cites its source page, and every new `periods` date appears on that page.
