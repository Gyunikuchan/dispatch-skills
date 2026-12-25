import assert from "node:assert/strict";
import { test } from "node:test";

import {
  el,
  renderHtml,
  styleElement,
  visibleText,
} from "../../../../skills/dispatch/scripts/toolkit/domain/html.ts";

test("text and attribute values add no markup, whatever they hold", () => {
  const hostile = `</script><a href="x">&'\u0000\u0007\r`;

  assert.equal(
    renderHtml(el("p", { title: hostile }, hostile)),
    `<p title="&lt;/script&gt;&lt;a href=&quot;x&quot;&gt;&amp;'\uFFFD\uFFFD&#13;">&lt;/script&gt;&lt;a href=&quot;x&quot;&gt;&amp;'\uFFFD\uFFFD&#13;</p>`
  );
});

test("void elements stay open, bare attributes have no value, and no whitespace is added", () => {
  assert.equal(
    renderHtml(
      el(
        "details",
        { open: true },
        el("br"),
        el("pre", {}, "  a\n\tb  "),
        el("img", { alt: "" })
      )
    ),
    '<details open><br><pre>  a\n\tb  </pre><img alt=""></details>'
  );
});

test("a style keeps its CSS selectors and cannot close its element", () => {
  assert.equal(
    renderHtml(styleElement("ul > li { margin: 0 }")),
    "<style>ul > li { margin: 0 }</style>"
  );
  assert.throws(() => styleElement("a{}</style><script>"), TypeError);
});

test("the visible text holds what shows before the reader opens a fold", () => {
  const page = el(
    "html",
    {},
    el("head", {}, el("title", {}, "head title")),
    el(
      "body",
      {},
      styleElement("p { color: red }"),
      el("h1", {}, "Heading"),
      el(
        "details",
        {},
        el("summary", {}, "Closed"),
        el("p", {}, "hidden"),
        el(
          "details",
          { open: true },
          el("summary", {}, "Nested"),
          "also hidden"
        )
      ),
      el(
        "details",
        { open: true },
        el("summary", {}, "Open"),
        el("p", {}, "shown ", el("b", {}, "words")),
        el("details", {}, el("summary", {}, "Inner"), "hidden too")
      )
    )
  );

  assert.equal(
    visibleText(page),
    "Heading\n[+] Closed\n[+] Open\nshown words\n[+] Inner"
  );
});
