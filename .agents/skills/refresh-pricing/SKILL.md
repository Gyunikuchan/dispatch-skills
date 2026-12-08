---
name: refresh-pricing
description: Refresh the Dispatch diagnostics rate table from official pricing pages.
disable-model-invocation: true
metadata:
  internal: true
---

# refresh-pricing

Maintainer procedure for this repository. The rate table is `skills/dispatch/references/pricing.json`; [diagnostics format](../../../skills/dispatch/references/diagnostics-format.md) owns how reports read it.

1. Launch a research explorer against each official pricing page in the table's `source`. For an aggregator-routed model such as `opencode-go`, use the OpenRouter list price of the undated model id.
2. Add or change only models with a confirmed official rate, each as a dated `periods` entry. Unconfirmed models stay out and render unpriced.
3. Set `asOf` to today's UTC date.
4. Run `npm run maintain`. Done when it passes and every changed rate cites its source page.
