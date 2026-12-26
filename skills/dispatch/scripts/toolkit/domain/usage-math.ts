import { reasoningApart } from "../../lib/platform-registry.ts";
import { addCounters, tokenTotal } from "../../lib/usage/counters.ts";
import type {
  Counters,
  DiagnosticModelUsage,
} from "../../lib/usage/counters.ts";
import type { InvocationFacts } from "./diagnostics-facts.ts";

export const sum = (values: readonly (number | undefined)[]) =>
  values.some((v) => v !== undefined)
    ? values.reduce<number>((a, v) => a + (v ?? 0), 0)
    : undefined;

export const cacheReadsOf = (
  items: readonly { input: number; cacheRead?: number; cacheWrite?: number }[]
) => {
  const cacheRead = items.reduce((n, item) => n + (item.cacheRead ?? 0), 0);

  const total = items.reduce(
    (n, item) => n + item.input + (item.cacheWrite ?? 0),
    cacheRead
  );

  return { cacheRead, total, share: total > 0 ? cacheRead / total : undefined };
};

/** Input, cache writes and output; reasoning adds only where the platform counts it apart from output. */
export const uncached = (
  u: DiagnosticModelUsage,
  platform: string | null | undefined
) =>
  u.input +
  (u.cacheWrite ?? 0) +
  u.output +
  (reasoningApart(platform) ? (u.reasoning ?? 0) : 0);

/** A native reviewer run and a skipped attempt have no usage of their own. */
export const isLaunchedCli = ({ surface, launched }: InvocationFacts) =>
  surface === "cli" && launched;

export const measured = (i: InvocationFacts) =>
  isLaunchedCli(i) ? i.usage : undefined;

export const billedTokens = (
  u: Counters,
  platform: string | null | undefined
) => tokenTotal(u) + (reasoningApart(platform) ? (u.reasoning ?? 0) : 0);

export interface UsageSample {
  usage: DiagnosticModelUsage;
  platform: string | null | undefined;
}

export interface Totals {
  input: number;
  output: number;
  cacheRead?: number;
  cacheWrite?: number;
  reasoning?: number;
  all: number;
}

const totalsOf = (samples: readonly UsageSample[]) => {
  const acc: DiagnosticModelUsage = { input: 0, output: 0 };
  let all = 0;

  for (const s of samples) {
    addCounters(acc, s.usage);
    all += billedTokens(s.usage, s.platform);
  }

  return { ...acc, all };
};

export const totals = (samples: readonly UsageSample[]) =>
  samples.length > 0 ? totalsOf(samples) : undefined;
