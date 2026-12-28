import type { RunFacts } from "./diagnostics-facts.ts";
import { timeText } from "./digest-cells.ts";
import { formatDuration } from "./format.ts";
import { countOf, numberOf } from "./report-values.ts";

/**
 * The time without the waits for the user: subagents or delegates, else toolkit calls, else the main agent alone.
 * A report over several runs has no split, because its capture span also holds the time between them.
 */
export const workingTimeOf = (runs: readonly RunFacts[]) => {
  const [only, ...more] = runs;
  const split = more.length === 0 ? only?.workingTime : undefined;
  const open = only?.captureSpan?.lowerBound === true;

  const part = (value: number | undefined) => countOf([value], open ? 1 : 0);

  return {
    agentsMs: part(split?.agentsMs),
    toolkitMs: part(split?.toolkitMs),
    mainMs: part(split?.mainMs),
  };
};

/** Each part prints in whole seconds, so the last one takes what rounding drops from the others. */
export const workingTimeLines = ({
  agentsMs,
  toolkitMs,
  mainMs,
}: ReturnType<typeof workingTimeOf>) => {
  const agents = numberOf(agentsMs);
  const toolkit = numberOf(toolkitMs);
  const main = numberOf(mainMs);

  if (agents === undefined || toolkit === undefined || main === undefined) {
    return [];
  }

  const rest = main + (agents % 1000) + (toolkit % 1000);
  const bound = mainMs.state === "lowerBound" ? "≥" : "";

  return [
    `- Working time: ${timeText(agentsMs)} with a subagent or delegate running · ${timeText(toolkitMs)} in toolkit calls only · ${bound}${formatDuration(rest)} main agent alone`,
  ];
};
