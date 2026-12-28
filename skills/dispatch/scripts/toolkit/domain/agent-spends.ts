import { agentNameText } from "./agent-names.ts";
import type { CostDriver, Spender } from "./cost-drivers.ts";
import { DASH } from "./format.ts";
import {
  countOf,
  exactOf,
  listText,
  numberOf,
  sumCostValues,
} from "./report-values.ts";
import { modelNameOf } from "./report-vocabulary.ts";
import { plural } from "./sanitize.ts";
import { namedStage } from "./stages.ts";

/** Unique per driver, except that agents without a label share a name. */
export const spenderText = (spender: Spender) => {
  if (spender.kind === "agent") {
    return agentNameText(spender.name);
  }

  if (spender.kind === "label") {
    return spender.label;
  }

  if (spender.kind === "unlabelled") {
    return `${spender.prefix}Other agents`;
  }

  const { work, platform, model, launches } = spender;

  return `${work} on ${platform}, ${model}, ${plural(launches, "delegate launch")}`;
};

const workText = (stages: CostDriver["value"]["stages"]) => {
  const names = [...new Set(stages.map(({ stage }) => namedStage(stage)))];

  return names.length > 2
    ? `${names.slice(0, 2).join(", ")} and ${names.length - 2} more`
    : listText(names);
};

const spendOf = (first: CostDriver, rows: readonly CostDriver[]) => {
  const drivers = rows.map(({ value }) => value);
  const models = drivers.flatMap((driver) => driver.models);
  const [model] = models;

  return {
    spender: first.spender,
    role: first.value.role,
    work: workText(drivers.flatMap((driver) => driver.stages)),
    model:
      model === undefined
        ? DASH
        : `${modelNameOf(model)}${models.length > 1 ? ` +${models.length - 1}` : ""}`,
    cost: sumCostValues(drivers.map((driver) => driver.cost)),
    share: countOf(drivers.map((driver) => exactOf(driver.share))),
    turns: countOf(
      drivers.map(({ llmTurns }) => numberOf(llmTurns)),
      drivers.reduce(
        (n, { llmTurns }) =>
          n + (llmTurns.state === "lowerBound" ? llmTurns.unmeasured : 0),
        0
      )
    ),
    lowerBound: rows.some((row) => row.lowerBound),
  };
};

/** The drivers of one name are one agent, in the order of the first of them. */
export const agentSpendsOf = (rows: readonly CostDriver[]) => {
  const spends = [
    ...Map.groupBy(rows, ({ spender }) => spenderText(spender)).values(),
  ].flatMap(([first, ...rest]) =>
    first === undefined ? [] : [spendOf(first, [first, ...rest])]
  );

  const isShared = ({ spender }: (typeof spends)[number]) =>
    spender.kind === "unlabelled";

  return {
    named: spends.filter((spend) => !isShared(spend)),
    shared: spends.filter(isShared),
  };
};
