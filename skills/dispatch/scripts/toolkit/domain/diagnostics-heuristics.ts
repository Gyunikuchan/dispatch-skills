import { formatCost, sumCost } from "../../lib/pricing.ts";
import type { Cost } from "../../lib/pricing.ts";
import { stateRel } from "../../lib/session-paths.ts";
import type { DispatchRole } from "../../lib/usage/dispatch-role.ts";
import type { HostUsageFacts } from "../../lib/usage/rows.ts";
import { MAX_RESUMES } from "../../platforms/types.ts";
import { defined } from "./defined.ts";
import { measured, uncached } from "./diagnostics-gates.ts";
import {
  CATEGORIES,
  DASH,
  formatDuration,
  REVIEW_KEY,
  ROUTING_STATES,
} from "./diagnostics-types.ts";
import type {
  AgentRow,
  Category,
  CostValue,
  CountValue,
  Finding,
  FindingSources,
  InvocationFacts,
  RecordKind,
  ReviewFacts,
  RoleLabel,
  RunFacts,
  Stake,
} from "./diagnostics-types.ts";
import { plural } from "./sanitize.ts";

// Share heuristics need `minSamples`, so one or two data points never read as a pattern.
export const DIAGNOSTIC_THRESHOLDS = {
  reviewRounds: 3,
  minSamples: 3,
  rejectedShare: 0.5,
  cacheReadShare: 0.5,
  invocationShare: 0.5,
  minCacheTokens: 100_000,
  hotspotShare: 0.35,
  churnShare: 0.2,
  hotspotMinUsd: 1,
  rebuildShare: 0.1,
} as const;

// NOTE: the total matches the report's `Cache hit` denominator: input, cache reads and cache writes.
const cacheReadMetrics = (
  items: readonly { input: number; cacheRead?: number; cacheWrite?: number }[]
) => {
  const cacheRead = sum(items.map((item) => item.cacheRead)) ?? 0;

  const total =
    cacheRead +
    (sum(items.map((item) => item.input)) ?? 0) +
    (sum(items.map((item) => item.cacheWrite)) ?? 0);

  return { cacheRead, total, share: total > 0 ? cacheRead / total : undefined };
};

// SECTION: Heuristics

const isMetered = (
  i: InvocationFacts
): i is InvocationFacts & { usage: NonNullable<InvocationFacts["usage"]> } =>
  measured(i) !== undefined;

const RANK = Object.keys(CATEGORIES);

export const bySeverity = <T extends { category: Category }>(
  items: readonly T[]
) =>
  [...items].toSorted(
    (a, b) => RANK.indexOf(a.category) - RANK.indexOf(b.category)
  );

/** Row ids a finding cites; `heuristics` adds the run to each. */
interface DraftSources {
  reviews?: readonly string[];
  attempts?: readonly string[];
  agents?: readonly string[];
  recordKind?: RecordKind;
  omitted?: CountValue;
}

const exactCount = (value: number): CountValue => ({ state: "exact", value });

type FindingDraft = Omit<Finding, "run" | "sources" | "stake"> & {
  stake?: Stake;
  sources: DraftSources;
};

type AddFinding = (draft: FindingDraft) => void;

type MeteredInvocation = InvocationFacts & {
  usage: NonNullable<InvocationFacts["usage"]>;
};

export type InvocationCost = (i: InvocationFacts) => Cost | undefined;

type Escalation = NonNullable<ReviewFacts["escalation"]>;

export const midOf = (cost: { low: number; high: number }) =>
  (cost.low + cost.high) / 2;

const NO_STAKE: Stake = { state: "unavailable" };

const stakeOf = (cost: Cost | undefined): Stake =>
  cost?.priced === true ? { low: cost.low, high: cost.high } : NO_STAKE;

/** The summed cost of the cited invocations; `undefined` unless each is priced. */
const citedCostOf = (
  items: readonly InvocationFacts[],
  costOf: InvocationCost | undefined
) => {
  const costs = items.map((i) => costOf?.(i));

  return costs.every((c) => c !== undefined) ? sumCost(costs) : undefined;
};

export const pct = (share: number) => `${Math.round(share * 100)}%`;

export const num = (n: number | undefined) =>
  n === undefined
    ? DASH
    : String(Math.round(n)).replaceAll(/\B(?=(?<cap1>\d{3})+(?!\d))/gu, ",");

const tally = (values: readonly string[]) =>
  [...new Set(values)]
    .map((v) => `${v} ×${values.filter((x) => x === v).length}`)
    .join(", ");

/** The full review subject key (`review-<16 hex>`) of a phase key, or `undefined` when the key is not one. */
export const reviewSubjectKey = (key: string | undefined) =>
  key !== undefined && REVIEW_KEY.test(key) ? key : undefined;

export const phaseName = (run: RunFacts, key: string | undefined) => {
  const name = run.phases.find((p) => p.key === key)?.name ?? DASH;
  const subject = reviewSubjectKey(key);

  return subject === undefined ? name : `${name} · ${subject}`;
};

/** The `reviews` source of a review key: the key cites its round rows only when it is a subject key. */
const reviewSourcesOf = (key: string): DraftSources =>
  reviewSubjectKey(key) === undefined
    ? { omitted: exactCount(1) }
    : { reviews: [key] };

/** The invocation row's attempt id: its ordinal in the appendix, which prints every invocation row in order. */
const attemptIdOf = (run: RunFacts, row: InvocationFacts) =>
  String(run.invocations.indexOf(row) + 1);

export const sum = (values: readonly (number | undefined)[]) =>
  values.some((v) => v !== undefined)
    ? values.reduce<number>((a, v) => a + (v ?? 0), 0)
    : undefined;

const groups = <T>(items: readonly T[], key: (item: T) => string) => {
  const out = new Map<string, T[]>();

  for (const item of items) {
    out.set(key(item), [...(out.get(key(item)) ?? []), item]);
  }

  return out;
};

const PREFLIGHT = [
  "scripts/toolkit/doctor.ts",
  "Detect this condition in the preflight check and skip the platform before launch.",
] as const;

// Keyed by a recorded failure class or tool action, so any string may be looked up.
interface FailureFixes {
  [cls: string]: readonly [string, string] | undefined;
}

interface ToolModules {
  readonly [action: string]: string | undefined;
}

const FAILURE_FIXES: FailureFixes = {
  "model-not-found": [
    "scripts/policy/cascade.ts",
    "Check configured model names in the preflight and cascade past unknown models before launch.",
  ],
  "model-not-loaded": [
    "references/platforms.md",
    "Check that the configured model is installed and loadable on the platform, or replace it in config.",
  ],
  quota: [
    "references/platforms.md",
    "Reorder or remove the exhausted model alias, or check its quota; quota limits may be shared.",
  ],
  capacity: [
    "references/platforms.md",
    "Check the platform capacity and retry delay; reduce concurrent launches on that platform or wait before re-running.",
  ],
  "no-report": [
    "references/templates/review-prompt.md",
    "Keep the required report JSON in the prompt and inspect the slot log when an answer ends without a report.",
  ],
  timeout: [
    "references/platforms.md",
    `Inspect the slot log nudge rows: if the stall persisted through ${MAX_RESUMES} resumes, check platform health and model load before re-running.`,
  ],
  blocked: [
    "references/platforms.md",
    "Read the blocked reason; fix the denied path or brief, or replace the model.",
  ],
  "context-overflow": [
    "scripts/toolkit/prompts.ts",
    "Bound prompt and attachment bytes per voice before launch so prompts fit the model context.",
  ],
  auth: PREFLIGHT,
  "cli-outdated": PREFLIGHT,
  "not-found": PREFLIGHT,
  "sandbox-unsupported": PREFLIGHT,
  config: PREFLIGHT,
};

const DEFAULT_FIX = [
  "references/platforms.md",
  "Inspect the slot log for the delegate's last output and consider replacing the model or platform.",
] as const;

// The domain layer cannot import contracts.ts; scripts/maintain.ts generates this map from the module exporting each handler.
const TOOL_MODULES: ToolModules = {
  // BEGIN GENERATED: tool modules
  "delegate run": "delegate",
  "review run": "review",
  "report render": "report",
  "report complete": "report",
  "brief render": "brief",
  "brief explorer": "brief-utility",
  "brief fix-review-lite": "fix-review-lite",
  "brief orchestrator": "brief-orchestrator",
  "brief test-cleanup": "brief-utility",
  "worktree continue": "integrate",
  "worktree commit": "integrate",
  "worktree abort": "integrate",
  "worktree deliver": "deliver",
  "worktree close": "deliver",
  "worktree cleanup": "worktree-cleanup",
  "worktree create": "brief",
  "worktree land": "land",
  "worktree abandon": "writers",
  "check run": "check",
  "brief verifier": "brief-verifier",
  "ledger append": "ledger-command",
  "ledger query": "ledger-command",
  "doctor run": "doctor",
  "status show": "status",
  "lint run": "lint-command",
  "diagnostics render": "diagnostics",
  // END GENERATED: tool modules
};

// A single failure absorbed by a retry or reserve is designed behavior; only repeated failures waste work.
const isOk = (i: InvocationFacts) =>
  i.outcome === "ok" &&
  (i.validationOutcome === undefined || i.validationOutcome === "ok");

const isFailure = (i: InvocationFacts) =>
  i.outcome !== "ok" ||
  (i.validationOutcome !== undefined && i.validationOutcome !== "ok");

const attemptIdentity = (i: InvocationFacts) =>
  [i.subject ?? i.phase, i.slot, i.platform, i.model].join("\0");

const failureClass = (i: InvocationFacts) =>
  i.outcome === "ok" ? defined(i.validationOutcome) : i.outcome;

// One clear refusal is not a pattern.
const rejection = (item: { tool: string; action: string; cls: string }) =>
  `${item.tool} ${item.action}: ${item.cls}`;

const idList = (values: readonly string[]) =>
  values.length ? ` (${values.slice(0, 5).join(", ")})` : "";

// A stall or missing report that a resume chain recovers is not waste: consecutive resume attempts of the same subject, slot, platform and model must end in a valid ok row for the whole chain to leave the failure set.
const recoveredByResume = (
  row: InvocationFacts,
  cli: readonly InvocationFacts[],
  cliIndex: ReadonlyMap<InvocationFacts, number>
) => {
  if (row.slot === undefined || row.attempt === undefined) {
    return false;
  }

  const start = cliIndex.get(row);

  if (start === undefined) {
    return false;
  }

  const key = attemptIdentity(row);
  let { attempt } = row;

  for (let index = start + 1; index < cli.length; index += 1) {
    const next = defined(cli[index]);

    if (attemptIdentity(next) !== key) {
      continue;
    }

    if (next.nudge !== true || next.attempt !== attempt + 1) {
      return false;
    }

    ({ attempt } = next);

    if (isOk(next)) {
      return true;
    }
  }

  return false;
};

const quotaRecoveries = (items: readonly InvocationFacts[], run: RunFacts) => {
  const indexOf = new Map(
    run.invocations.map((item, index) => [item, index] as const)
  );

  const routed = new Set<string>(
    ROUTING_STATES.filter((state) => state !== "stop")
  );

  return items.filter((failedItem) => {
    if (
      failedItem.subject === undefined ||
      failedItem.subject === "" ||
      failedItem.slot === undefined ||
      failedItem.slot === "" ||
      !routed.has(failedItem.routingOutcome ?? "")
    ) {
      return false;
    }

    const failedIndex = indexOf.get(failedItem);

    if (failedIndex === undefined) {
      return false;
    }

    return run.invocations.slice(failedIndex + 1).some((later) => {
      if (
        later.surface !== "cli" ||
        !later.launched ||
        later.subject !== failedItem.subject ||
        later.outcome !== "ok" ||
        (later.validationOutcome !== undefined &&
          later.validationOutcome !== "ok")
      ) {
        return false;
      }

      const retried =
        later.slot === failedItem.slot &&
        failedItem.attempt !== undefined &&
        later.attempt !== undefined &&
        later.attempt > failedItem.attempt;

      const reserved =
        later.slot !== undefined &&
        later.slot !== failedItem.slot &&
        later.targetSlot === failedItem.slot;

      return retried || reserved;
    });
  }).length;
};

const h1Failures = (
  run: RunFacts,
  cli: readonly InvocationFacts[],
  add: AddFinding,
  costOf: InvocationCost | undefined
) => {
  const cliIndex = new Map(cli.map((row, index) => [row, index] as const));

  const failed = cli
    .filter(isFailure)
    .filter((row) => !recoveredByResume(row, cli, cliIndex));

  const count = (key: (i: InvocationFacts) => string) => {
    const m = new Map<string, number>();

    for (const i of failed) {
      m.set(key(i), (m.get(key(i)) ?? 0) + 1);
    }

    return m;
  };

  const bySlot = count((i) => `${i.subject ?? i.phase}|${i.slot ?? ""}`);
  const byPlatform = count((i) => i.platform);

  const wasted = failed.filter(
    (i) =>
      (i.slot !== undefined &&
        (bySlot.get(`${i.subject ?? i.phase}|${i.slot}`) ?? 0) >= 2) ||
      (byPlatform.get(i.platform) ?? 0) >= 2
  );

  for (const [cls, items] of groups(wasted, failureClass)) {
    const [component, fix] = FAILURE_FIXES[cls] ?? DEFAULT_FIX;
    const spent = sum(items.map((i) => i.durationMs));
    const quota = cls === "quota";
    const cost = citedCostOf(items, costOf);
    const time = spent === undefined ? NO_STAKE : { ms: spent };

    const attempts = tally(items.map((i) => `${i.platform}/${i.model}`));

    const recovery = quota
      ? `, ${quotaRecoveries(items, run)} recovered by fallback`
      : "";

    add({
      source: "H1",
      category: "correctness",
      component,
      stake: cost?.priced === true && midOf(cost) > 0 ? stakeOf(cost) : time,
      evidence: `\`${cls}\`: ${items.length} of ${plural(cli.length, "CLI attempt")} failed (${attempts})${recovery}${spent === undefined ? "" : `, ${formatDuration(spent)} of driver time`}.`,
      impact:
        "Failed attempts delay the wave and trigger retries or cascade launches.",
      proposedFix: fix,
      sources: { attempts: items.map((i) => attemptIdOf(run, i)) },
    });
  }
};

const convergenceDetail = (
  run: RunFacts,
  key: string,
  rounds: number,
  reraised: readonly string[],
  escalation: Escalation | undefined,
  cap: number | undefined
) => {
  // NOTE: a deadlock in the cap round without re-raised findings is the cap-ending refresh label; past the cap it marks designed continuation, so its fix must not raise the cap.
  const capReached =
    cap !== undefined &&
    escalation?.kind === "deadlock" &&
    rounds === cap &&
    !reraised.length;

  const pastCap =
    cap !== undefined &&
    rounds > cap &&
    (escalation
      ? escalation.kind === "deadlock" && !reraised.length
      : reraised.length > 0);

  const detail = [
    plural(rounds, "round"),
    ...(capReached ? [`cap reached (${cap})`] : []),
    ...(pastCap ? [`continued past the cap (${cap})`] : []),
    ...(reraised.length
      ? [
          `${plural(reraised.length, "finding")} re-raised across rounds${idList(reraised)}`,
        ]
      : []),
    ...(escalation && !capReached
      ? [`${escalation.kind} escalation${idList(escalation.ids)}`]
      : []),
  ];

  return {
    capReached,
    evidence: `${phaseName(run, key)}: ${detail.join("; ")}.`,
  };
};

const h2Reviews = (run: RunFacts, add: AddFinding) => {
  const T = DIAGNOSTIC_THRESHOLDS;

  for (const [key, rows] of groups(run.reviews, (r) => r.phase ?? "")) {
    const rounds = Math.max(...rows.map((r) => r.round));
    const reraised = [...new Set(rows.flatMap((r) => r.reraised ?? []))];

    const escalation = rows.findLast(
      (r) => r.escalation !== undefined
    )?.escalation;

    // Known-cap continuation is designed; only a run without a recorded cap uses the fixed threshold.
    const cap = rows.findLast((r) => r.cap !== undefined)?.cap;

    const fallback = cap === undefined && rounds >= T.reviewRounds;

    if (!fallback && !reraised.length && !escalation) {
      continue;
    }

    const { capReached, evidence } = convergenceDetail(
      run,
      key,
      rounds,
      reraised,
      escalation,
      cap
    );

    add({
      source: "H2",
      category: "review-convergence",
      component: "references/review-rules.md",
      evidence,
      impact: "Each extra round adds voice launches and a host ruling turn.",
      proposedFix: capReached
        ? "Follow the step-back procedure: record a step-back outcome, rewrite the churning units or re-author the artifact, or narrow scope."
        : "Reject re-raised settled findings that cite no new code or requirement evidence by citing the earlier ruling; re-verify an accepted MUST instead of closing it.",
      sources: reviewSourcesOf(key),
    });
  }
};

const h3Rejections = (run: RunFacts, add: AddFinding) => {
  const T = DIAGNOSTIC_THRESHOLDS;

  for (const r of run.reviews) {
    const all = r.accepted + r.rejected;

    if (all < T.minSamples || r.rejected / all <= T.rejectedShare) {
      continue;
    }

    add({
      source: "H3",
      category: "review-convergence",
      component: "references/templates/review-prompt.md",
      evidence: `${phaseName(run, r.phase)} round ${r.round}: ${r.rejected} of ${plural(all, "finding")} rejected (${pct(r.rejected / all)}).`,
      impact:
        "Rejected findings cost reviewer tokens and host ruling time without changing the artifact.",
      proposedFix:
        "Read the rejection rulings; where reviewers misread scope or criteria, state that boundary in the artifact the prompt cites.",
      sources: reviewSourcesOf(r.phase ?? ""),
    });
  }
};

const h4PlatformCache = (
  run: RunFacts,
  metered: readonly MeteredInvocation[],
  add: AddFinding,
  costOf: InvocationCost | undefined
) => {
  const T = DIAGNOSTIC_THRESHOLDS;

  for (const [platform, items] of groups(metered, (i) => i.platform)) {
    const reporting = items.filter((i) => i.usage.cacheRead !== undefined);

    const {
      cacheRead,
      total: input,
      share,
    } = cacheReadMetrics(reporting.map((i) => i.usage));

    if (!reporting.length || share === undefined || share >= T.cacheReadShare) {
      continue;
    }

    // Cache reuse matters for the cost it saves: a platform whose every invocation is priced at zero has none to save.
    const costs = reporting.map((i) => costOf?.(i));

    if (
      costs.every((c) => c !== undefined) &&
      costs.reduce((total, c) => total + c.high, 0) === 0
    ) {
      continue;
    }

    add({
      source: "H4",
      category: "token-economy",
      component: "scripts/toolkit/domain/prompt.ts",
      stake: stakeOf(citedCostOf(reporting, costOf)),
      evidence: `${platform}: cache read ${pct(share)} of input and cache tokens (${num(cacheRead)} of ${num(input)} tokens) across ${plural(reporting.length, "invocation")}.`,
      impact: "Uncached input is billed and processed in full on every launch.",
      proposedFix:
        "Put stable content (rules, templates, shared context) before per-voice and per-round content so platform prompt caches hit.",
      sources: { attempts: reporting.map((i) => attemptIdOf(run, i)) },
    });
  }
};

const h10HostCache = (
  run: RunFacts,
  add: AddFinding,
  costs: CostContext | undefined
) => {
  // NOTE: two sessions of one platform share its cost groups, so only the first cause of a role carries their cost.
  const staked = new Set<string>();

  for (const record of run.hostUsages ?? []) {
    h10RecordCache(record, add, (role) => {
      const platform = record.platform ?? DASH;
      const key = `${platform}\0${role}`;

      const own = staked.has(key)
        ? []
        : (costs?.groups ?? []).filter(
            (g) => g.platform === platform && g.role === role
          );

      staked.add(key);

      return stakeOf(sumCost(own.map((g) => g.cost)));
    });
  }
};

const h10RecordCache = (
  record: HostUsageFacts,
  add: AddFinding,
  stakeOfRole: (role: string) => Stake
) => {
  const T = DIAGNOSTIC_THRESHOLDS;

  for (const [role, rows] of groups(record.rows, (r) => r.role)) {
    const reporting = rows.filter((r) => r.cacheRead !== undefined);
    const { cacheRead, total, share } = cacheReadMetrics(reporting);

    if (
      !reporting.length ||
      total < T.minCacheTokens ||
      share === undefined ||
      share >= T.cacheReadShare
    ) {
      continue;
    }

    const platform = record.platform ?? "host";

    add({
      source: "H10",
      category: "token-economy",
      component: "SKILL.md",
      stake: stakeOfRole(role),
      evidence: `${platform} ${role}: cache-read share of input and cache tokens ${pct(share)} (${num(cacheRead)} of ${num(total)} tokens).`,
      impact:
        "Low prompt-cache reuse forces the host or subagents to reprocess stable context at full input rates.",
      proposedFix:
        "Keep stable repository context and skill rules ahead of changing task state to preserve prompt-cache prefixes.",
      sources: {},
    });
  }
};

const h5DominantInvocation = (
  run: RunFacts,
  metered: readonly MeteredInvocation[],
  add: AddFinding,
  costOf: InvocationCost | undefined
) => {
  const T = DIAGNOSTIC_THRESHOLDS;

  // Cache reads are cheap and dominate long sessions, so rank launches by uncached tokens; zero-usage failures are not samples.
  const sizes = metered.flatMap((i) => {
    const value = uncached(i.usage, i.usage.reasoningInOutput);

    return value > 0 ? [[i, value] as const] : [];
  });

  if (sizes.length < T.minSamples) {
    return;
  }

  const all = sum(sizes.map(([, n]) => n)) ?? 0;
  let [top, n] = defined(sizes[0]);

  for (const [candidate, value] of sizes.slice(1)) {
    if (value > n) {
      top = candidate;
      n = value;
    }
  }

  // Above an even share (2/n) the largest invocation stands out; at small n, even shares already reach half.
  if (!all || n / all <= Math.max(T.invocationShare, 2 / sizes.length)) {
    return;
  }

  add({
    source: "H5",
    category: "token-economy",
    component: "scripts/toolkit/prompts.ts",
    stake: stakeOf(citedCostOf([top], costOf)),
    evidence: `${top.platform} ${top.model} in ${phaseName(run, top.phase)}: ${num(n)} of ${num(all)} measured uncached tokens (${pct(n / all)}).`,
    impact:
      "One invocation dominates token spend; its own repository exploration likely drives most of it.",
    proposedFix:
      "Lower that slot's turn budget or effort, or assign it a cheaper model.",
    sources: { attempts: [attemptIdOf(run, top)] },
  });
};

const NO_MESSAGE = "no message";

/** The stable message prefix: the stored words before the first `<redacted>`, or the `no message` marker when none survives sanitizing. */
const messagePrefix = (message = "") => {
  const prefix = message.replace(/\s*<redacted>.*$/u, "");

  return prefix === "" ? NO_MESSAGE : prefix;
};

const h8RejectedTools = (run: RunFacts, add: AddFinding) => {
  const classes = groups(
    run.rejectedTools ?? [],
    (item) => `${rejection(item)}|${messagePrefix(item.message)}`
  );

  for (const items of classes.values()) {
    const [first] = items;

    if (items.length < 2 || !first) {
      continue;
    }

    const prefix = messagePrefix(first.message);
    const unstored = prefix === NO_MESSAGE;
    const stated = unstored ? "message not stored" : `"${prefix}"`;
    const operation = `${first.tool} ${first.action}`;

    add({
      source: "H8",
      category: "instruction-clarity",
      component: `scripts/toolkit/${TOOL_MODULES[operation] ?? "cli"}.ts`,
      evidence: `${plural(items.length, "toolkit operation")} rejected (${rejection(first)}, ${stated}).`,
      impact: "Each repeated refusal costs another host turn.",
      // NOTE: an unstored message is not an unclear one, so the fix sends the reader to the host transcript instead of a rewrite.
      proposedFix: unstored
        ? `Read the \`${operation}\` refusal \`${first.cls}\` in the host transcript; its message was not stored.`
        : `State the allowed input and next action in the \`${operation}\` refusal \`${first.cls}\` (${stated}).`,
      sources: { recordKind: "toolkit refusals" },
    });
  }
};

const h9Relaunches = (run: RunFacts, add: AddFinding) => {
  // One relaunch without a recorded cause is not a pattern.
  const relaunches = run.relaunches ?? 0;

  if (relaunches < 2) {
    return;
  }

  add({
    source: "H9",
    category: "correctness",
    component: "scripts/toolkit/brief.ts",
    evidence: `${plural(relaunches, "writer relaunch")}; rework evidence, cause unavailable.`,
    impact: "Additional launches repeat context and may repeat verification.",
    proposedFix: `Read the writer launch reports at \`${stateRel("briefs", "<task>-<launch>.report.md")}\` for the relaunch cause.`,
    sources: { recordKind: "writer launches" },
  });
};

const listedSources = (
  {
    reviews = [],
    attempts = [],
    agents = [],
    recordKind,
    omitted = exactCount(0),
  }: DraftSources,
  run: number
): FindingSources => ({
  state: "listed",
  reviews: reviews.map((id) => ({ run, id })),
  attempts: attempts.map((id) => ({ run, id })),
  // NOTE: `agents` and `recordKind` appear only when set; the JSON key order is reviews, attempts, agents, recordKind, omitted.
  ...(agents.length > 0 && { agents: agents.map((id) => ({ run, id })) }),
  ...(recordKind !== undefined && { recordKind }),
  omitted,
});

/** One host or subagent `(stage, platform, role, model, effort)` group of a run, with its dispatch role and priced cost. */
export interface CostGroup {
  stage: string;
  platform: string;
  role: string;
  model: string;
  effort: string;
  dispatchRole: RoleLabel;
  /** The run-qualified agent label, set only when every unit of the group shares it. */
  agent?: string;
  cost: Cost;
}

/** The spend a run's cost-weighted findings compare against: its priced total, its host and subagent groups, its agents, and its past-cap review churn. */
export interface CostContext {
  total: Cost | undefined;
  groups: readonly CostGroup[];
  agents: readonly AgentRow[];
  /** The priced cache rebuilds of the run, and the host or subagent that paid most of them. */
  rebuild?: {
    cost: Cost;
    agent: {
      id: string;
      dispatchRole: RoleLabel;
      cost: Cost;
      count: number;
      longestWaitMs: number;
    };
  };
  pastCap?: { reviews: readonly string[]; rounds: number; cost: CostValue };
}

const COST_COMPONENTS: Partial<Record<DispatchRole, string>> = {
  explorer: "references/grounding.md",
  writer: "references/verbs/implement.md",
  "verifier-lead": "references/verbs/verify.md",
  reviewer: "references/review-rules.md",
};

/** The Dispatch file that routes a role's work; host, utility and unmatched roles route through the skill itself. */
const costComponentOf = (role: RoleLabel) =>
  role === "host" ? "SKILL.md" : (COST_COMPONENTS[role] ?? "SKILL.md");

// NOTE: The group's agent label is run-qualified in a multi-run report; the agent row names its run beside its id.
const isAgentOf = (g: CostGroup, a: AgentRow) =>
  g.agent === a.id || g.agent === `run ${a.run} ${a.id}`;

const h11CostHotspots = (costs: CostContext, add: AddFinding) => {
  const T = DIAGNOSTIC_THRESHOLDS;

  if (costs.total?.priced !== true || midOf(costs.total) <= 0) {
    return;
  }

  const totalMid = midOf(costs.total);

  const heavy = (cost: Cost) =>
    cost.priced &&
    midOf(cost) > T.hotspotMinUsd &&
    midOf(cost) / totalMid > T.hotspotShare;

  const evidenceOf = (label: string, cost: Cost) =>
    `${label}: ${formatCost(cost)} of ${formatCost(costs.total)} priced run cost (${pct(midOf(cost) / totalMid)}).`;

  const heavyAgents = costs.agents.filter(
    (a) => a.cost !== undefined && heavy(a.cost)
  );

  const merged = new Set<AgentRow>();

  for (const g of costs.groups.filter((group) => heavy(group.cost))) {
    const groupEvidence = evidenceOf(
      `${g.platform} ${g.role} ${g.model} (${g.effort}) in ${g.stage}`,
      g.cost
    );

    const same = heavyAgents.find((a) => !merged.has(a) && isAgentOf(g, a));

    if (same?.cost === undefined) {
      // NOTE: a group inside an agent that an earlier cause covers would count that spend twice.
      const covered = [...merged].some((a) => isAgentOf(g, a));

      add({
        source: "H11",
        category: "token-economy",
        component: costComponentOf(g.dispatchRole),
        stake: covered ? NO_STAKE : stakeOf(g.cost),
        evidence: groupEvidence,
        impact:
          "One host or subagent group dominates the run's priced spend; its context or turn count likely drives most of it.",
        proposedFix:
          "Narrow what that role reads and repeats, lower its effort, or route that work to a cheaper model.",
        sources: { recordKind: "host usage" },
      });

      continue;
    }

    merged.add(same);

    add({
      source: "H11",
      category: "token-economy",
      component: costComponentOf(g.dispatchRole),
      stake: stakeOf(same.cost),
      evidence: `${groupEvidence} ${evidenceOf(`${same.dispatchRole} agent ${same.id}`, same.cost)}`,
      impact:
        "One agent dominates the run's priced spend, in its group and across its stages; its brief, context or turn count likely drives most of it.",
      proposedFix:
        "Narrow that agent's brief and scope, lower its effort, cap its turns, or assign it a cheaper model.",
      sources: { agents: [same.id], recordKind: "host usage" },
    });
  }

  for (const a of heavyAgents.filter((agent) => !merged.has(agent))) {
    if (a.cost === undefined) {
      continue;
    }

    add({
      source: "H11",
      category: "token-economy",
      component: costComponentOf(a.dispatchRole),
      stake: stakeOf(a.cost),
      evidence: evidenceOf(`${a.dispatchRole} agent ${a.id}`, a.cost),
      impact:
        "One agent dominates the run's priced spend across its stages; its brief or exploration scope likely drives most of it.",
      proposedFix:
        "Narrow that agent's brief and scope, cap its turns, or assign it a cheaper model.",
      sources: { agents: [a.id] },
    });
  }
};

const h12ReviewChurn = (costs: CostContext, add: AddFinding) => {
  const T = DIAGNOSTIC_THRESHOLDS;
  const { pastCap, total } = costs;

  if (
    pastCap === undefined ||
    pastCap.rounds === 0 ||
    !("low" in pastCap.cost) ||
    total?.priced !== true ||
    midOf(total) <= 0
  ) {
    return;
  }

  const share = midOf(pastCap.cost) / midOf(total);

  if (midOf(pastCap.cost) <= T.hotspotMinUsd || share <= T.churnShare) {
    return;
  }

  const keys = pastCap.reviews.filter((r) => reviewSubjectKey(r) !== undefined);

  add({
    source: "H12",
    category: "review-convergence",
    component: "references/review-rules.md",
    stake: { low: pastCap.cost.low, high: pastCap.cost.high },
    evidence: `${plural(pastCap.rounds, "review round")} past the cap: ${formatCost({ ...pastCap.cost, priced: true, reasons: new Set() })} of ${formatCost(total)} priced run cost (${pct(share)}).`,
    impact:
      "Rounds past the cap add reviewer launches and host ruling turns that the rounds before it did not settle.",
    proposedFix:
      "Follow the step-back procedure at the cap: rewrite the churning units, re-author the artifact, or narrow scope.",
    sources: {
      reviews: keys,
      omitted: exactCount(pastCap.reviews.length - keys.length),
    },
  });
};

const h13CacheRebuilds = ({ total, rebuild }: CostContext, add: AddFinding) => {
  const T = DIAGNOSTIC_THRESHOLDS;

  if (total?.priced !== true || rebuild?.cost.priced !== true) {
    return;
  }

  const share = midOf(rebuild.cost) / midOf(total);

  if (midOf(rebuild.cost) <= T.hotspotMinUsd || share <= T.rebuildShare) {
    return;
  }

  const { agent } = rebuild;

  add({
    source: "H13",
    category: "token-economy",
    component: "references/templates/dispatch-rules.md",
    stake: stakeOf(rebuild.cost),
    evidence: `Cache rebuilds: ${formatCost(rebuild.cost)} of ${formatCost(total)} priced run cost (${pct(share)}); most in ${agent.dispatchRole} agent ${agent.id}: ${formatCost(agent.cost)}, ${plural(agent.count, "rebuild")}, longest wait ${formatDuration(agent.longestWaitMs)}.`,
    impact:
      "Prompt content that was already cached is written again at the cache-write price.",
    proposedFix:
      "Keep that agent's waits inside the cache lifetime, or end it and hand the remaining work to a fresh agent on a compact brief.",
    sources: { recordKind: "host usage" },
  });
};

/** Deterministic findings (H1–H5, H8–H13) for one run, in severity order; `runNumber` qualifies each cited row. `costOf` gives an invocation's cost when every unit of it is priced; `costs` is the run's own spend. */
export const heuristics = (
  run: RunFacts,
  runNumber = 1,
  costOf?: InvocationCost,
  costs?: CostContext
): Finding[] => {
  const out: Finding[] = [];

  const add: AddFinding = ({ sources, stake = NO_STAKE, ...finding }) => {
    out.push({
      ...finding,
      stake,
      run: runNumber,
      sources: listedSources(sources, runNumber),
    });
  };

  // Quota-store skips never launch, so they cost no driver time and are not attempts.
  const cli = run.invocations.filter((i) => i.surface === "cli" && i.launched);
  const metered = run.invocations.filter(isMetered);

  h1Failures(run, cli, add, costOf);
  h2Reviews(run, add);
  h3Rejections(run, add);
  h4PlatformCache(run, metered, add, costOf);
  h10HostCache(run, add, costs);
  h5DominantInvocation(run, metered, add, costOf);
  h8RejectedTools(run, add);
  h9Relaunches(run, add);

  if (costs !== undefined) {
    h11CostHotspots(costs, add);
    h12ReviewChurn(costs, add);
    h13CacheRebuilds(costs, add);
  }

  return bySeverity(out);
};
