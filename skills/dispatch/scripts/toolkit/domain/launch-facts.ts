import type { CoverageReason } from "../../lib/usage/launch-usage.ts";
import type { InvocationFacts, YieldRowFacts } from "./diagnostics-facts.ts";
import type { DelegateResponseFacts } from "./diagnostics-usage.ts";
import { totals } from "./usage-math.ts";

/** A native reviewer run and a skipped attempt have no usage of their own. */
export const isLaunchedCli = ({ surface, launched }: InvocationFacts) =>
  surface === "cli" && launched;

/** The provider refused the launch before any response, so it spent nothing; an `unknown` response row records none. A capacity failure whose session could not be read may hide spending. */
export const isFreeRefusal = (i: InvocationFacts) =>
  isLaunchedCli(i) &&
  (i.outcome === "quota" ||
    (i.outcome === "capacity" &&
      i.coverage?.includes("transcript unavailable") !== true)) &&
  i.usage === undefined &&
  (i.responses ?? []).every(({ coverage }) => coverage === "unknown");

/** A launch that owes a cost: one without usage is unmeasured, not free. */
export const couldSpend = (i: InvocationFacts) =>
  isLaunchedCli(i) && !isFreeRefusal(i);

export const measured = (i: InvocationFacts) =>
  isLaunchedCli(i) ? i.usage : undefined;

/** The counters of a measured launch, with the total that its platform bills. */
export const launchTotalsOf = (i: InvocationFacts) => {
  const usage = measured(i);

  return usage && totals([{ usage, platform: i.platform }]);
};

interface InvocationResponses {
  usageSource?: InvocationFacts["usageSource"] | undefined;
  coverage?: readonly CoverageReason[] | undefined;
  responses?: readonly DelegateResponseFacts[] | undefined;
}

export const isSessionDelegate = (invocation: InvocationResponses) =>
  invocation.usageSource !== "stdout" &&
  invocation.coverage?.includes("transcript unavailable") !== true;

const isObservedResponse = (
  response: DelegateResponseFacts
): response is DelegateResponseFacts & { observed: number } =>
  response.coverage === "complete" && response.observed !== undefined;

export const completeDelegateResponses = (invocation: InvocationResponses) => {
  const delegates = isSessionDelegate(invocation)
    ? invocation.responses?.filter((response) => response.role === "delegate")
    : undefined;

  return delegates !== undefined &&
    delegates.length > 0 &&
    delegates.every(isObservedResponse)
    ? delegates
    : undefined;
};

export const yieldRowKey = (
  row: Pick<YieldRowFacts, "kind" | "platform" | "model" | "effort">
) => [row.kind, row.platform, row.model, row.effort ?? ""].join("\0");

export const yieldIdentityOf = (i: InvocationFacts) => ({
  kind: i.surface === "native" ? ("native" as const) : ("platform" as const),
  platform: i.platform,
  model: i.model,
  effort: i.effort ?? null,
});

/** `undefined` outside the review rounds and for a launch that never ran or was a free refusal. */
export const yieldRowOf = (i: InvocationFacts) =>
  i.reviewRound === undefined ||
  isFreeRefusal(i) ||
  !(i.surface === "native" ? i.nativeState === "completed" : i.launched)
    ? undefined
    : yieldIdentityOf(i);
