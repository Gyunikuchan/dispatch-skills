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
      () => renderTemplate("t", "{{missing}}", { slots: {} }),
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
        slots: {},
        blocks: { x: false },
      }),
      "end"
    );
  });

  test("a block follows the slot of its name or its own condition, a nested one inside its parent", () => {
    const text =
      "a<!-- note --> {{note}}<!-- /note -->\n<!-- kind: map -->\nmap<!-- deep --> deep<!-- /deep -->\n<!-- /kind: map -->\nend";

    const rendered = (note: string, map: boolean, deep: boolean) =>
      renderTemplate("t", text, {
        slots: { note },
        blocks: { "kind: map": map, deep },
      });

    assert.equal(rendered("n", true, true), "a nmap deepend");
    assert.equal(rendered("", true, false), "amapend");
    assert.equal(rendered("", false, true), "aend");
  });

  test("a name that only the template or only the code knows refuses", () => {
    for (const [text, values, message] of [
      ["<!-- x -->a<!-- /x -->", { slots: {} }, /block x has no condition/u],
      ["a", { slots: {}, blocks: { x: true } }, /template has no block x/u],
      ["a", { slots: { x: "" } }, /template has no slot x/u],
    ] as const) {
      assert.throws(() => renderTemplate("t", text, values), message);
    }
  });
});
