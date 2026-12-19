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

  test("a relative link in an inserted value refuses", () => {
    assert.throws(
      () =>
        renderTemplate("t", "{{questions}}", {
          slots: { questions: "see [plan](docs/plan.md)" },
        }),
      { name: "ToolError", message: /relative link/u }
    );
  });
});
