---
name: refresh-pricing
description: Refresh the Dispatch diagnostics rate table from official pricing pages.
disable-model-invocation: true
metadata:
  internal: true
---

# refresh-pricing

Maintainer procedure for this repository. The rate table is `skills/dispatch/references/pricing.json`; [diagnostics format](../../../skills/dispatch/references/diagnostics-format.md) owns how reports read it.

1. Launch a research explorer against each official pricing page in the table's `source`. For an aggregator-routed model such as `opencode-go`, use the OpenRouter list price of the undated model id. That price is a single provider's and can jump when the provider changes, so when it differs sharply from the table, compare `https://openrouter.ai/api/v1/models/<id>/endpoints` and ask the user which price to record.
2. Add or change only models with a confirmed official rate. Unconfirmed new models stay out and render unpriced.
3. Overwrite `rates` and `tiers` with the current price. Add a `periods` entry only when the provider's page states the effective date of a change, using that date; the day you observed a new price is not one. Keep existing provider-stated periods.
4. Set `asOf` to today's UTC date.
5. Run `npm run maintain`. Done when it passes, every changed rate cites its source page, and every new `periods` date appears on that page.
