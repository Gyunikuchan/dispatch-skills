// The parts that the sections of the walkthrough page share, and the collapsible that its folds are built from.
import { el } from "./domain/html.ts";
import type { HtmlNode } from "./domain/html.ts";
import { costValueText } from "./domain/report-values.ts";
import type { CostValue, CountValue } from "./domain/report-values.ts";

export const UNMEASURED = "not measured";

export const countText = (
  count: CountValue,
  format: (value: number) => string = String
) => {
  if (!("value" in count)) {
    return UNMEASURED;
  }

  const text = format(count.value);

  return count.state === "lowerBound" ? `at least ${text}` : text;
};

export const costText = (cost: CostValue) =>
  "low" in cost ? costValueText(cost) : UNMEASURED;

export const gapMark = (incomplete: boolean) =>
  incomplete ? [el("small", {}, " incomplete")] : [];

/** Only a measured cost can be incomplete. */
export const markedCost = (cost: CostValue, lowerBound: boolean) => [
  costText(cost),
  ...gapMark("low" in cost && lowerBound),
];

const widthOf = (value: number, max: number) =>
  `width:${Math.min(100, (100 * value) / max).toFixed(2)}%`;

export const segment = (css: string, value: number, max: number) =>
  value > 0 && max > 0
    ? [el("i", { class: css, style: widthOf(value, max) })]
    : [];

export const bar = (css: string, segments: readonly HtmlNode[]) =>
  el("span", { class: css, "aria-hidden": "true" }, ...segments);

export const legendKey = (css: string, label: string) =>
  el("span", {}, el("i", { class: css }), label);

/** Text for screen readers only. */
export const hidden = (text: string) => el("span", { class: "vh" }, text);

export const figure = (
  label: string,
  value: string,
  incomplete = false,
  note = ""
) =>
  el(
    "div",
    {},
    el("dt", {}, label),
    el(
      "dd",
      value === UNMEASURED ? { class: "gap" } : {},
      value,
      ...gapMark(incomplete),
      ...(note === "" ? [] : [el("small", {}, note)])
    )
  );

/** The opened body sits in one `nest` element, which the style indents beside a guide line. */
export const collapsible = (
  attributes: Record<string, string | true>,
  summary: readonly HtmlNode[],
  ...body: HtmlNode[]
) =>
  el(
    "details",
    attributes,
    el("summary", {}, ...summary),
    el("div", { class: "nest" }, ...body)
  );

/** The style of the parts hangs on the class `spend`; `css` adds to it. */
export const measuredSection = (
  title: string,
  children: readonly HtmlNode[],
  css = ""
) =>
  el(
    "section",
    { class: `spend ${css}`.trim() },
    el("h2", {}, title),
    ...children
  );
