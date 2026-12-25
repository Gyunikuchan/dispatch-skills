import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { renderTemplate } from "../../../skills/dispatch/scripts/toolkit/template-blocks.ts";

describe("renderTemplate quoted slot names", () => {
  test("an inserted value keeps a double-brace token", () => {
    assert.equal(
      renderTemplate("t", "Q: {{questions}}\nL: {{limit}}", {
        slots: { questions: "what is {{x}}?", limit: "{{y}}" },
      }),
      "Q: what is {{x}}?\nL: {{y}}"
    );
  });

  test("a template slot with no value refuses", () => {
    assert.throws(
      () =>
        renderTemplate("t", "{{missing}}", { slots: { questions: "{{x}}" } }),
      /Unknown t brief slot missing/u
    );
  });

  test("a relative link refuses in the template and stays in an inserted value", () => {
    const slots = { questions: "see [plan](docs/plan.md)" };

    assert.throws(
      () => renderTemplate("t", "{{questions}} [plan](plan.md)", { slots }),
      { name: "ToolError", message: /relative link/u }
    );
    assert.equal(
      renderTemplate("t", "Q: {{questions}}", { slots }),
      "Q: see [plan](docs/plan.md)"
    );
  });

  test("a relative link in a dropped block does not refuse", () => {
    assert.equal(
      renderTemplate("t", "<!-- x -->\n[plan](plan.md)\n<!-- /x -->\nend", {
        blocks: [["x", false]],
        slots: {},
      }),
      "end"
    );
  });
});
