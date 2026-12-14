import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { renderTemplate } from "../../../skills/dispatch/scripts/toolkit/template-blocks.ts";

describe("renderTemplate verbatim slots", () => {
  test("a verbatim slot value keeps a double-brace token", () => {
    assert.equal(
      renderTemplate("t", "Q: {{questions}}\nL: {{limit}}", {
        slots: { questions: "what is {{x}}?", limit: "5" },
        verbatimSlots: ["questions"],
      }),
      "Q: what is {{x}}?\nL: 5"
    );
  });

  test("a toolkit-built value with a double-brace token still refuses", () => {
    assert.throws(
      () =>
        renderTemplate("t", "{{questions}} {{limit}}", {
          slots: { questions: "ok", limit: "{{x}}" },
          verbatimSlots: ["questions"],
        }),
      { name: "ToolError", message: /Unfilled t brief placeholder/u }
    );
  });

  test("without verbatim slots a double-brace token in a value refuses", () => {
    assert.throws(
      () =>
        renderTemplate("t", "{{questions}}", { slots: { questions: "{{x}}" } }),
      { name: "ToolError" }
    );
  });

  test("an unknown template slot still throws", () => {
    assert.throws(
      () =>
        renderTemplate("t", "{{missing}}", {
          slots: { questions: "q" },
          verbatimSlots: ["questions"],
        }),
      /Unknown t brief slot missing/u
    );
  });

  test("a relative link in a verbatim value still refuses", () => {
    assert.throws(
      () =>
        renderTemplate("t", "{{questions}}", {
          slots: { questions: "see [plan](docs/plan.md)" },
          verbatimSlots: ["questions"],
        }),
      { name: "ToolError", message: /relative link/u }
    );
  });
});
