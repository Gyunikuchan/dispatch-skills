import assert from "node:assert/strict";
import { test } from "node:test";

import {
  formatCost,
  sumCost,
} from "../../../skills/dispatch/scripts/lib/cost.ts";
import type { Cost } from "../../../skills/dispatch/scripts/lib/cost.ts";
import { pricedOf } from "../../helpers/guards.ts";

const reasonsOf = (cost: Cost) => [...cost.reasons].toSorted();

test("costs sum, format with an estimate mark and keep an unpriced sum apart", () => {
  const exact: Cost = { low: 0.5, high: 0.5, priced: true, reasons: new Set() };

  const ranged: Cost = {
    low: 0.1,
    high: 0.25,
    priced: true,
    reasons: new Set(["tier unknown"]),
  };

  const unpriced: Cost = {
    priced: false,
    reasons: new Set(["unpriced model"]),
  };

  const total = pricedOf(sumCost([exact, ranged, unpriced]));
  assert.deepEqual(
    [total.low, total.high, total.priced, reasonsOf(total)],
    [0.6, 0.75, true, ["tier unknown", "unpriced model"]]
  );
  const none = sumCost([unpriced]);
  assert.deepEqual([none.priced, reasonsOf(none)], [false, ["unpriced model"]]);
  assert.equal(sumCost([]).priced, false);

  assert.equal(formatCost(exact), "~$0.50");
  assert.equal(formatCost(ranged), "~$0.10–$0.25");
  assert.equal(formatCost({ ...exact, low: 0, high: 0 }), "~$0");
  assert.equal(formatCost({ ...exact, low: 0.004, high: 0.004 }), "~$<0.01");
  assert.equal(formatCost({ ...exact, low: 0, high: 12.345 }), "~$0–$12.35");
  assert.equal(formatCost({ ...exact, low: 1.234, high: 1.234 }), "~$1.23");
});
