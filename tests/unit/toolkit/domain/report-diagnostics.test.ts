import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { resolvePricing } from "../../../../skills/dispatch/scripts/lib/pricing.ts";
import type {
  Pricer,
  PricedCost,
} from "../../../../skills/dispatch/scripts/lib/pricing.ts";
import type {
  HostResponseAggregate,
  HostUsageFacts,
} from "../../../../skills/dispatch/scripts/lib/usage/rows.ts";
import { TOOL_ACTIONS } from "../../../../skills/dispatch/scripts/toolkit/contracts.ts";
import { COMPONENTS } from "../../../../skills/dispatch/scripts/toolkit/domain/components.ts";
import { sanitizeFacts } from "../../../../skills/dispatch/scripts/toolkit/domain/diagnostics-facts.ts";
import type {
  InvocationFacts,
  RunFacts,
  YieldRowFacts,
} from "../../../../skills/dispatch/scripts/toolkit/domain/diagnostics-facts.ts";
import { retroObservations } from "../../../../skills/dispatch/scripts/toolkit/domain/diagnostics-gates.ts";
import { heuristics } from "../../../../skills/dispatch/scripts/toolkit/domain/diagnostics-heuristics.ts";
import { serializeDiagnostics } from "../../../../skills/dispatch/scripts/toolkit/domain/diagnostics-json.ts";
import { reconcileChecks } from "../../../../skills/dispatch/scripts/toolkit/domain/diagnostics-model.ts";
import {
  costPerAcceptedText,
  costValueText,
  countText,
  ratioText,
  toolCellOf,
  yieldCostText,
  renderDiagnostics,
} from "../../../../skills/dispatch/scripts/toolkit/domain/diagnostics-render.ts";
import type {
  ReportModel,
  Finding,
  RatioValue,
} from "../../../../skills/dispatch/scripts/toolkit/domain/diagnostics-types.ts";
import {
  CATEGORIES,
  DIAGNOSTIC_LIMITS,
} from "../../../../skills/dispatch/scripts/toolkit/domain/diagnostics-types.ts";
import type {
  DelegateResponseFacts,
  Usage,
} from "../../../../skills/dispatch/scripts/toolkit/domain/diagnostics-usage.ts";
import { formatDuration } from "../../../../skills/dispatch/scripts/toolkit/domain/format.ts";
import { FOLD_ORDER } from "../../../../skills/dispatch/scripts/toolkit/domain/report-sections.ts";
import { responseEvidence } from "../../../../skills/dispatch/scripts/toolkit/domain/response-rows.ts";
import { defined, jsonObject, narrow } from "../../../helpers/guards.ts";
import type { JsonObject } from "../../../helpers/guards.ts";
import { readHostUsage } from "../../../helpers/host-usage.ts";
import { missingDb } from "../../../helpers/usage-fs.ts";

// SECTION: Diagnostics reports

/** The model of a report that was not cut at the byte limit. */
const whole = (model: ReportModel) => {
  if (model.truncated) {
    throw new Error("the report was cut at the byte limit");
  }

  return model;
};

const SKILL_ROOT = fileURLToPath(
  new URL("../../../../skills/dispatch/", import.meta.url)
);

// SAFETY: fixture defaults and overrides describe a complete shape; undefined overrides are omitted at runtime.
const invocation = (overrides: Partial<InvocationFacts> = {}) =>
  ({
    phase: "review",
    platform: "codex",
    model: "gpt-6-sol",
    effort: "medium",
    mode: "cli",
    surface: "cli",
    launched: true,
    durationMs: 60_000,
    outcome: "ok",
    usage: { input: 1000, cacheRead: 2000, cacheWrite: 300, output: 40 },
    ...overrides,
    // SAFETY: fixture defaults and overrides describe a complete shape; undefined overrides are omitted at runtime.
  }) as InvocationFacts;

const bare = (overrides: Partial<InvocationFacts> = {}) => {
  const { usage: _usage, ...rest } = invocation(overrides);

  return rest;
};

const YIELD_REVIEW = "review-1234567890abcdef";

interface YieldSeed {
  row: Pick<YieldRowFacts, "platform"> & Partial<YieldRowFacts>;
  /** Each issue only this row found, as severity and ruling. */
  issues?: [
    "MUST" | "SHOULD" | "CONSIDER",
    "accepted" | "rejected" | undefined,
  ][];
}

/** Yield facts for reviewer rows that each found their own issues. */
const yieldFacts = (
  seeds: readonly YieldSeed[]
): Pick<RunFacts, "reviewYield"> => {
  let ordinal = 0;

  return {
    reviewYield: {
      rows: seeds.map(({ row }) => ({
        kind: "platform",
        model: null,
        effort: null,
        attempts: [],
        rounds: 0,
        raised: { MUST: 0, SHOULD: 0, CONSIDER: 0 },
        ...row,
      })),
      issues: seeds.flatMap(({ issues = [] }, index) =>
        issues.map(([severity, ruling]) => {
          ordinal += 1;
          const key = `${YIELD_REVIEW}/1/g1/R1-F${String(ordinal).padStart(3, "0")}`;

          return {
            key,
            canonical: key,
            severity,
            ...(ruling !== undefined && { ruling }),
            rows: [index],
          };
        })
      ),
    },
  };
};

// SAFETY: fixture defaults and overrides describe a complete shape; undefined overrides are omitted at runtime.
const facts = (overrides: Partial<RunFacts> = {}) =>
  ({
    provenance: [{ version: "0.7.1", build: "ab".repeat(32) }],
    os: "windows",
    host: "claude",
    verb: "review",
    level: "medium",
    outcome: "complete",
    phases: [
      {
        key: "review",
        name: "code review",
        outcome: "complete",
        wallMs: 3_723_000,
      },
    ],
    invocations: [invocation()],
    reviews: [],
    ...overrides,
    // SAFETY: fixture defaults and overrides describe a complete shape; undefined overrides are omitted at runtime.
  }) as RunFacts;

const observation = (overrides: JsonObject = {}) => ({
  id: "o1",
  component: "scripts/toolkit/records.ts",
  category: "instruction-clarity",
  evidence: "The `rule` frame reply template omits the allowed verdict values.",
  impact: "Hosts send invalid rulings and need a second turn.",
  proposedFix:
    "List the verdict values in the reply template and check them in validate.",
  ...overrides,
});

const render = (runs: RunFacts[]) => renderDiagnostics(runs).text;

const only = (findings: readonly Finding[], source: string) =>
  findings.filter((f) => f.source === source);

const assertStructure = (
  finding: Finding | undefined,
  category: keyof typeof CATEGORIES
) => {
  assert.ok(finding, "finding expected");
  assert.equal(finding.category, category);
  assert.ok(
    COMPONENTS.has(finding.component),
    `dispatch component: ${finding.component}`
  );

  for (const field of [finding.evidence, finding.impact, finding.proposedFix]) {
    assert.ok(field.trim().length > 0);
  }

  return finding;
};

// SECTION: Layout, durations, and token columns

// SECTION: Heuristics, severity, and model attribution

const rejections = (tool: string, action: string, cls: string, count = 2) =>
  Array.from({ length: count }, () => ({ tool, action, cls }));

const h8 = (rejectedTools: NonNullable<RunFacts["rejectedTools"]>) =>
  only(heuristics(facts({ rejectedTools })), "H8");

// SECTION: Scope gate and redaction

const GLOSSARY_SUMMARY = "<summary>Glossary & metric definitions</summary>";

const LEAKS = [
  "see /home/alice/repo/src/app.ts",
  "at ~/work/app",
  String.raw`path C:\Users\alice\repo`,
  "path d:/work/repo",
  String.raw`share \\server\team\x`,
  "docs at https://intranet.example/x",
  "host www.example.org",
  "host build.example.com",
  "mail alice@example.com",
  "session 123e4567-e89b-12d3-a456-426614174000",
  `hash ${"a1".repeat(20)}`,
];

const CLEAN =
  "The `/dispatch review` frame in scripts/toolkit/records.ts mixes input/output fields in config.local.jsonc.";

// SECTION: Finding origin

type Snapshot = NonNullable<RunFacts["provenance"]>[number];

const cleanConfig = (config: NonNullable<Snapshot["config"]>) =>
  sanitizeFacts({ ...facts(), provenance: [{ config }] }).provenance?.[0]
    ?.config;

test("diagnostics config renders the utility entry", () => {
  const config = {
    utility: {
      codex: { model: "gpt-6-luna", effort: "low", "context-limit": 300_000 },
    },
  };

  assert.deepEqual(cleanConfig(config)?.["utility"], config.utility);
  const text = render([facts({ provenance: [{ config }] })]);
  assert.match(text, /"utility": \{/u);
  assert.match(text, /"effort": "low"/u);
});

test("pricing override snapshot keeps dotted ids and provider wildcards and drops unsafe keys and invalid entries", () => {
  const entry = {
    rates: { input: 1, output: 5, cacheRead: 0.05 },
    tiers: [
      {
        abovePromptTokens: 272_000,
        rates: { input: 2, output: 7.5, cacheRead: 0.1 },
      },
    ],
  };

  const zero = { rates: { input: 0, output: 0 } };

  const pricing = {
    "gpt-6.1-terra": entry,
    "lmstudio/*": zero,
    "bedrock.claude-opus-5-5": zero,
    "build.example.com": zero,
    "C:\\canary": zero,
    "bad-rate": { rates: { input: -1, output: 1 } },
    "bad-withFields": "x",
    "Upper/*": zero,
  };

  const clean = cleanConfig({ pricing })?.["pricing"];

  assert.deepEqual(clean, {
    "gpt-6.1-terra": entry,
    "lmstudio/*": zero,
    "bedrock.claude-opus-5-5": zero,
  });
  assert.deepEqual(cleanConfig({ pricing: "cheap" })?.["pricing"], {});

  const many = Object.fromEntries(
    Array.from({ length: 40 }, (_, i) => [`model-${i}`, zero])
  );

  assert.equal(
    Object.keys(narrow(cleanConfig({ pricing: many })?.["pricing"], jsonObject))
      .length,
    32
  );
  const text = render([facts({ provenance: [{ config: { pricing } }] })]);
  assert.ok(
    text.includes('"gpt-6.1-terra"') &&
      text.includes('"lmstudio/*"') &&
      text.includes('"abovePromptTokens": 272000'),
    text
  );
  assert.ok(!text.includes("build.example.com") && !text.includes("canary"));
});

test("diagnostics render one subject per phase cell and bound observed collection coverage", () => {
  const subject = "1234567890abcdef";
  const generations = ["1111222233334444", "aaaabbbbccccdddd"];

  const text = render([
    facts({
      phases: [{ key: `review-${subject}`, name: "code review" }],
      invocations: [
        invocation({
          phase: `review-${subject}`,
          subject: defined(generations[0]),
          attempt: 1,
          slot: "codex[0]",
        }),
        invocation({
          phase: `review-${subject}`,
          subject: defined(generations[0]),
          attempt: 2,
          slot: "codex[0]",
        }),
        invocation({
          phase: `review-${subject}`,
          subject: defined(generations[1]),
          attempt: 1,
          slot: "codex[0]",
        }),
      ],
    }),
  ]);

  for (const line of text
    .split("\n")
    .filter(
      (candidate) =>
        candidate.startsWith("|") && /review-[a-f0-9]{16}/u.test(candidate)
    )) {
    assert.equal(line.match(/review-[a-f0-9]{16}/gu)?.length, 1, line);
  }

  for (const identity of [
    `${generations[0]}/1`,
    `${generations[0]}/2`,
    `${generations[1]}/1`,
  ]) {
    assert.ok(
      text.includes(
        `code review · review-${subject} · launch ${identity} · slot codex[0]`
      ),
      identity
    );
  }

  const delegateRender = render([
    facts({
      phases: [{ key: "delegate", name: "delegate" }],
      invocations: [
        invocation({
          phase: "delegate",
          subject: defined(generations[0]),
          attempt: 3,
          slot: "codex[0]",
        }),
      ],
    }),
  ]);

  assert.ok(
    delegateRender.includes(
      `delegate · subject ${generations[0]} · launch 3 · slot codex[0]`
    )
  );
  assert.match(text, /storage loss are unobservable/u);
  assert.equal(
    sanitizeFacts(facts({ collection: { completed: 9_000_000 } })).collection
      ?.completed,
    1_000_000
  );
});

test("diagnostics distinguish invalid retro native completion and unavailable coverage", () => {
  for (const observations of [{}, null, "bad"]) {
    assert.equal(
      // oxlint-disable-next-line anti-slop/require-safety-comment-for-type-assertion -- test fixture establishes this shape before the assertion
      (retroObservations(observations) as { state?: string }).state,
      "invalid"
    );
    assert.match(render([facts({ observations })]), /Host retro: invalid/u);
  }

  assert.match(render([facts({ observations: [] })]), /Host retro: empty/u);

  for (const retroState of ["missing", "malformed", "unreadable"] as const) {
    assert.match(
      render([facts({ retroState })]),
      new RegExp(`Host retro: ${retroState}`, "u")
    );
  }

  const text = render([
    facts({
      invocations: [
        bare({
          surface: "native",
          launched: false,
          nativeState: "completed",
          outcome: "ok",
          subject: "a".repeat(16),
          attempt: 0,
        }),
        bare({
          surface: "native",
          launched: false,
          nativeState: "pending",
          outcome: "native-pending",
          attempt: 0,
        }),
      ],
    }),
  ]);

  assert.match(text, /native completed/u);
  assert.match(text, /native pending/u);
  assert.doesNotMatch(text, /attempt 0\b|\/0\b/u);
  assert.doesNotMatch(text, /ok \(not launched\)/u);
  assert.doesNotMatch(text, /native (?:completed|pending) \(not launched\)/u);
  assert.match(text, /\| Platform delegates \|[^|]+\| — \| — \|/u);
  assert.match(
    render([
      facts({ invocations: [invocation({ usage: { input: 0, output: 0 } })] }),
    ]),
    /\| Platform delegates \|[^|]+\| — \| 0 \|/u
  );

  const semantic = render([
    facts({
      invocations: [
        invocation({ slot: "codex[0]", validationOutcome: "schema" }),
        invocation({ slot: "codex[0]", validationOutcome: "schema" }),
      ],
    }),
  ]);

  assert.match(semantic, /`schema`: 2 of 2 CLI attempts failed/u);
  assert.match(semantic, /ok · validation schema/u);
});

test("diagnostics render collection health and provenance within privacy limits", () => {
  const text = render([
    facts({
      collection: { corrupt: 2, incomplete: 1, storageFailed: 1 },
      provenance: [
        {
          version: "1.2.3",
          build: "ab".repeat(32),
          config: {
            diagnostics: true,
            "api-key": "secret-canary",
            reasoning: { codex: { model: "/home/canary/model" } },
          },
        },
      ],
    }),
  ]);

  assert.match(text, /Collection health: partial/u);
  assert.match(text, /corrupt 2/u);
  assert.match(text, /incomplete 1/u);
  assert.match(text, /storage-failed 1/u);
  assert.match(text, /dispatch 1\.2\.3 · build abababababab/u);
  assert.match(text, /storage loss are unobservable/u);
  assert.doesNotMatch(text, /canary|api-key|secret/u);
  assert.ok(Buffer.byteLength(text) <= DIAGNOSTIC_LIMITS.reportBytes);
});

test("diagnostics report: renders summary shell with sections, version, and durations", () => {
  const text = render([facts()]);

  const at = [
    "## Summary",
    "## Findings",
    "### Spend & Turns by Role",
    "### Spend & Turns by Stage",
    "## Cost drivers",
    "<summary>Cost & token breakdown",
  ].map((marker) => text.indexOf(marker));

  assert.ok(
    at.every((index) => index >= 0),
    `all sections present: ${at.join(",")}`
  );
  assert.deepEqual(
    [...at].toSorted((a, b) => a - b),
    at
  );
  assert.match(text, /^- Build: dispatch 0\.7\.1 · build abababababab$/mu);
  assert.match(
    render([facts({ provenance: [{ build: "not-a-hash" }] })]),
    /^- Build: dispatch — · build —$/mu
  );
  assert.equal(formatDuration(3_723_000), "1h 2m 3s");
  assert.equal(formatDuration(45_000), "45s");
  assert.equal(formatDuration(400), "<1s");
  assert.equal(formatDuration(undefined), "—");
});

test("diagnostics report: renders duration, token, and estimate columns with unavailable handling", () => {
  const text = render([facts()]);
  assert.match(text, /\| Phase \| Outcome \| Wall \| Launches \|/u);
  assert.ok(
    text.includes(
      "| code review · review | complete | 1h 2m 3s | 1 | 1/1 measured |"
    ),
    text
  );
  assert.match(
    text,
    /^- Runs: 1 · Verb: review · Level: medium · Host: claude · OS: windows · Capture span: — · Toolkit time: 1h 2m 3s$/mu
  );
  assert.match(text, /\| Input \| Cache read \| Cache write \| Output \|/u);
  assert.ok(
    text.includes("| Platform delegates | ██████████ 100% | — | 3,340 | 61% |"),
    text
  );

  const partial = render([
    facts({
      phases: [
        {
          key: "review",
          name: "code review",
          outcome: "complete",
          wallMs: 3_723_000,
        },
      ],
      invocations: [
        invocation({ usage: { input: 500, output: 20 } }),
        bare({
          platform: "claude",
          model: "claude-opus-5-5",
          outcome: "timeout",
        }),
      ],
    }),
  ]);

  assert.ok(
    partial.includes(
      "| code review · review | complete | 1h 2m 3s | 2 | 1/2 measured |"
    ),
    partial
  );
  assert.ok(
    partial.includes(
      "| code review | claude | delegate | claude-opus-5-5 (configured) | medium | — | — | — | — | — | 0/1 measured | — | — |"
    ),
    partial
  );

  const legacy = render([
    sanitizeFacts({
      ...facts(),
      invocations: [
        { ...invocation(), estimated: true, tokens: 5000 },
        {
          ...bare({
            surface: "native",
            platform: "claude",
            model: "claude-opus-5-5",
            mode: "native",
          }),
          estimated: true,
          tokens: 5000,
        },
      ],
    }),
  ]);

  assert.ok(
    legacy.includes(
      "| Platform delegates | ██████████ 100% | — | 3,340 | 61% |"
    ),
    legacy
  );
  assert.doesNotMatch(legacy, /Estimated, excluded from measured totals/u);
  assert.doesNotMatch(legacy, /~5,000/u);
  assert.ok(legacy.includes("| 2 | 1/1 measured |"), legacy);
});

test("elapsed waits and partial usage remain explicit", () => {
  const usage = {
    input: 1000,
    cacheRead: 2000,
    output: 40,
    reasoning: 20,
  };

  const run = facts({
    invocations: [
      invocation({ usage }),
      bare({ platform: "claude", outcome: "timeout" }),
      bare({ surface: "native", mode: "native" }),
    ],
  });

  const text = render([run]);
  assert.match(
    text,
    /\| codex \| 1,000 \| 2,000 \| — \| 40 \| 20 \| delegates 1\/1 measured \|/u
  );
  assert.match(text, /Full conversation totals unavailable/u);

  assert.ok(
    text.includes("| — | native completed |"),
    "unattested native usage stays unavailable"
  );

  const quota = defined(
    only(
      heuristics(
        facts({
          invocations: [
            invocation({ outcome: "quota" }),
            invocation({ outcome: "quota" }),
          ],
        })
      ),
      "H1"
    )[0]
  );

  assert.match(
    quota.proposedFix,
    /Reorder or remove the exhausted model alias, or check its quota/u
  );
  assert.doesNotMatch(quota.proposedFix, /add another model alias/u);
  assert.doesNotMatch(quota.proposedFix, /each model has its own quota/u);
});

test("H8 names the handling module of repeated rejections and ignores one-offs", () => {
  const verify = assertStructure(
    h8(rejections("check", "run", "invalid-input"))[0],
    "instruction-clarity"
  );

  assert.equal(verify.component, "scripts/toolkit/check.ts");
  assert.equal(verify.impact, "Each repeated refusal costs another host turn.");
  assert.match(
    verify.evidence,
    /2 toolkit operations rejected \(check run: invalid-input, message not stored\)/u
  );

  const pending = assertStructure(
    h8(rejections("check", "run", "prerequisite-pending"))[0],
    "instruction-clarity"
  );

  assert.match(
    pending.evidence,
    /2 toolkit operations rejected \(check run: prerequisite-pending, message not stored\)/u
  );

  const unknown = assertStructure(
    h8(rejections("record", "append", "invalid-record"))[0],
    "instruction-clarity"
  );

  assert.equal(unknown.component, "scripts/toolkit/cli.ts");
  assert.match(unknown.evidence, /record append: invalid-record/u);

  for (const name of TOOL_ACTIONS) {
    const [tool = "", action = ""] = name.split(" ");

    const finding = assertStructure(
      h8(rejections(tool, action, "invalid-input"))[0],
      "instruction-clarity"
    );

    assert.notEqual(
      finding.component,
      "scripts/toolkit/cli.ts",
      `${name} has a module`
    );
  }

  assert.deepEqual(h8(rejections("check", "run", "invalid-input", 1)), []);
  assert.deepEqual(
    h8([
      ...rejections("check", "run", "invalid-input", 1),
      ...rejections("check", "run", "user-only", 1),
    ]),
    []
  );
  assert.deepEqual(
    h8([
      ...rejections("ledger", "append", "key-conflict", 1),
      ...rejections("ledger", "query", "key-conflict", 1),
    ]),
    []
  );

  const [mixed] = h8([
    ...rejections("check", "run", "invalid-input"),
    ...rejections("check", "run", "user-only", 1),
  ]);

  assert.match(
    defined(mixed).evidence,
    /2 toolkit operations rejected \(check run: invalid-input, message not stored\)/u
  );
});

test("H8 emits one finding per refusal class and names its refusal as the fix location", () => {
  const stated = (message: string, count = 2) =>
    rejections("check", "run", "invalid-input", count).map((row) => ({
      ...row,
      message,
    }));

  const found = h8([
    ...rejections("ledger", "append", "approval-stale"),
    ...rejections("ledger", "query", "invalid-input"),
    ...rejections("worktree", "create", "invalid-input"),
  ]);

  assert.equal(found.length, 3, "two absent-message classes stay separate");

  const ledger = found.filter(
    (item) => item.component === "scripts/toolkit/ledger-command.ts"
  );

  assert.deepEqual(ledger.map((item) => item.evidence).toSorted(), [
    "2 toolkit operations rejected (ledger append: approval-stale, message not stored).",
    "2 toolkit operations rejected (ledger query: invalid-input, message not stored).",
  ]);

  for (const item of found) {
    assert.doesNotMatch(item.proposedFix, /refused precondition/u);
    assert.doesNotMatch(item.proposedFix, /allowed input and next action/u);
    assert.match(item.proposedFix, /host transcript/u);
  }

  assert.match(
    defined(found.find((item) => item.evidence.includes("approval-stale")))
      .proposedFix,
    /`ledger append` refusal `approval-stale` in the host transcript/u
  );

  // Messages split a tool, action and reason code into classes by their stable prefix.
  const classes = h8([
    ...stated("Unknown value incrementFacts <redacted>"),
    ...stated("Missing required key"),
    ...stated("<redacted>"),
    ...stated("Unknown value incrementFacts", 1),
    ...stated("Empty segment", 1),
  ]);

  assert.deepEqual(classes.map((item) => item.evidence).toSorted(), [
    '2 toolkit operations rejected (check run: invalid-input, "Missing required key").',
    "2 toolkit operations rejected (check run: invalid-input, message not stored).",
    '3 toolkit operations rejected (check run: invalid-input, "Unknown value incrementFacts").',
  ]);
  assert.match(
    defined(classes.find((item) => item.evidence.includes('"Missing')))
      .proposedFix,
    /`check run` refusal `invalid-input` \("Missing required key"\)/u
  );
});

test("H2 reports no continuation label for a past-cap round whose recurrences were all accepted", () => {
  const reviews = [1, 2, 3, 4].map((round) => ({
    phase: "review",
    round,
    accepted: 1,
    rejected: 0,
    recurring: round === 4 ? 2 : 0,
    cap: 3,
  }));

  assert.deepEqual(only(heuristics(facts({ reviews })), "H2"), []);

  const [flagged] = only(
    heuristics(
      facts({
        reviews: reviews.map((row) =>
          row.round === 4 ? { ...row, reraised: ["R1-F001"] } : row
        ),
      })
    ),
    "H2"
  );

  assert.match(defined(flagged).evidence, /continued past the cap \(3\)/u);
});

test("diagnostics report: orders findings by severity", () => {
  const run = facts({
    invocations: [
      invocation({ outcome: "quota" }),
      invocation({ outcome: "quota" }),
      invocation({ usage: { input: 9000, cacheRead: 100, output: 0 } }),
    ],
    reviews: [1, 2, 3].map((round) => ({
      phase: "review",
      round,
      accepted: 1,
      rejected: 0,
      cap: 3,
      ...(round === 3 && { reraised: ["R1-F001"] }),
    })),
    observations: [observation()],
  });

  const order = Object.keys(CATEGORIES);
  const categories = heuristics(run).map((f) => order.indexOf(f.category));
  assert.deepEqual(
    [...categories].toSorted((a, b) => a - b),
    categories
  );

  const headings = [
    ...render([run]).matchAll(/^### \d+\. (?<g1>[^·]+) ·/gmu),
  ].map((m) => defined(m[1]).trim());

  assert.deepEqual(
    [...new Set(headings)],
    [
      "Correctness / protocol",
      "Token economy",
      "Review convergence",
      "Instruction clarity",
    ]
  );
});

const run = (platform: string, usage: Usage | undefined) =>
  facts({ invocations: [invocation({ platform, ...(usage && { usage }) })] });

const measuredLine = (text: string) =>
  /^- Platform CLI measured tokens: .*$/mu.exec(text)?.[0];

test("diagnostics report: equivalent codex and claude usage yield equal totals and heuristics", () => {
  const usage = { input: 700, cacheRead: 300, cacheWrite: 0, output: 50 };

  const [a, b] = [
    heuristics(run("codex", usage)),
    heuristics(run("claude", usage)),
  ];

  assert.deepEqual(
    a.map((f) => [f.source, f.category, f.evidence.replace("codex", "P")]),
    b.map((f) => [f.source, f.category, f.evidence.replace("claude", "P")])
  );
  assert.deepEqual(
    a.map((f) => f.source),
    ["H4"]
  );

  assert.equal(
    measuredLine(render([run("codex", usage)])),
    measuredLine(render([run("claude", usage)]))
  );
});

test("diagnostics report: renders per-model token rows across launch states", () => {
  const split = render([
    facts({
      invocations: [
        invocation({
          platform: "claude",
          model: "claude-opus-5-5",
          reportedModels: ["claude-opus-5-5", "claude-haiku-5"],
          usage: {
            input: 150,
            output: 15,
            models: {
              "claude-opus-5-5": { input: 100, output: 10 },
              "claude-haiku-5": { input: 50, output: 5 },
            },
          },
        }),
      ],
    }),
  ]);

  assert.ok(
    split.includes(
      "| code review | claude | delegate | claude-haiku-5 | medium | 50 | — | — | 5 | — | 1/1 measured |"
    ),
    split
  );
  assert.ok(
    split.includes(
      "| code review | claude | delegate | claude-opus-5-5 | medium | 100 | — | — | 10 | — | 1/1 measured |"
    ),
    split
  );
  assert.doesNotMatch(split, /\(configured\)/u);

  const mixed = render([
    facts({
      invocations: [
        invocation({
          platform: "claude",
          model: "claude-opus-5-5",
          usage: {
            input: 100,
            output: 10,
            models: { "claude-opus-5-5": { input: 100, output: 10 } },
          },
        }),
        bare({
          platform: "claude",
          model: "claude-opus-5-5",
          outcome: "timeout",
        }),
      ],
    }),
  ]);

  assert.ok(
    mixed.includes(
      "| code review | claude | delegate | claude-opus-5-5 | medium | 100 | — | — | 10 | — | 1/1 measured |"
    ),
    mixed
  );

  const table = defined(
    defined(mixed.split("### Tokens by stage")[1]).split("</details>")[0]
  );

  assert.equal((table.match(/claude-opus-5-5/gu) ?? []).length, 2);

  const configured = render([
    facts({
      invocations: [
        invocation({
          reportedModels: ["gpt-6-sol-2026"],
          usage: { input: 100, output: 10 },
        }),
      ],
    }),
  ]);

  assert.ok(
    configured.includes(
      "| code review | codex | delegate | gpt-6-sol-2026 | medium | 100 | — | — | 10 | — | 1/1 measured |"
    ),
    configured
  );
  assert.ok(
    configured.includes("gpt-6-sol (reported: gpt-6-sol-2026)"),
    configured
  );

  const multi = render([
    facts({
      invocations: [
        invocation({
          platform: "claude",
          model: "claude-opus-5-5",
          reportedModels: ["claude-opus-5-5", "claude-haiku-5"],
          usage: { input: 100, output: 10 },
        }),
      ],
    }),
  ]);

  assert.ok(
    multi.includes(
      "| code review | claude | delegate | — | medium | 100 | — | — | 10 | — | 1/1 measured |"
    ),
    multi
  );
  assert.doesNotMatch(multi, /\(configured\)/u);
});

test("retro rejection reasons name each rejected item", () => {
  const attributed = retroObservations([
    observation({ id: "ok" }),
    observation({ id: "ok" }),
    observation({ id: "bad id" }),
    observation({ id: "readme", component: "README.md" }),
    observation({ id: "vibes", category: "vibes" }),
    observation({ id: "empty-text", evidence: "" }),
    // A duplicate id is attributed before its unknown component.
    observation({ id: "ok", component: "README.md" }),
    // An unknown category is attributed before its empty text.
    observation({ id: "fine", category: "vibes", evidence: "" }),
  ]);

  assert.deepEqual(attributed.rejectedBy, {
    "invalid id": 1,
    "duplicate id": 2,
    "unknown component": 1,
    "unknown category": 2,
    "invalid text": 1,
  });
  assert.equal(
    Object.values(attributed.rejectedBy).reduce((sum, n) => sum + n, 0),
    attributed.rejected
  );
  assert.deepEqual(attributed.rejections, [
    { position: 2, id: "ok", reason: "duplicate id" },
    { position: 3, reason: "invalid id" },
    { position: 4, id: "readme", reason: "unknown component" },
    { position: 5, id: "vibes", reason: "unknown category" },
    { position: 6, id: "empty-text", reason: "invalid text" },
    { position: 7, id: "ok", reason: "duplicate id" },
    { position: 8, id: "fine", reason: "unknown category" },
  ]);

  const overCap = retroObservations(
    Array.from({ length: 21 }, (_, i) => observation({ id: `o${i + 1}` }))
  );

  assert.deepEqual(overCap.rejectedBy, { "over cap": 1 });
  assert.deepEqual(overCap.rejections, [
    { position: 21, id: "o21", reason: "over cap" },
  ]);
  assert.equal(overCap.rejected, 1);

  assert.deepEqual(retroObservations("bad").rejectedBy, {});
  assert.deepEqual(retroObservations([observation({})]).rejectedBy, {});

  const rejectionLine = (observations: unknown[]) =>
    renderDiagnostics([facts({ observations })])
      .text.split("\n")
      .find((line) => line.startsWith("- Host retro:"));

  assert.equal(
    rejectionLine([
      observation({ id: "ok" }),
      observation({ id: "ok" }),
      observation({ id: "other", component: "README.md" }),
    ]),
    "- Host retro: collected · 1 accepted · 2 rejected (duplicate id 1, unknown component 1)"
  );
  assert.equal(
    rejectionLine([observation({ id: "ok" })]),
    "- Host retro: collected · 1 accepted · 0 rejected"
  );

  const twoRuns = renderDiagnostics([
    facts({
      observations: [observation({ id: "a" }), observation({ id: "a" })],
    }),
    facts({ observations: [observation({ id: "b", component: "README.md" })] }),
  ]).text;

  assert.match(
    twoRuns,
    /- Host retro: collected · 1 accepted · 2 rejected \(duplicate id 1, unknown component 1\)/u
  );
});

test("grounding notes in the old and the counted form, with a slashed model ID, pass the gate and print", () => {
  const notes = [
    "changed 2, missed 0, host vendor/host-model, explorer route/vendor/explorer-model; one consumer changed the scope",
    "map 1, nested 0, research 0, not-covered 0, yield 0/0, tokens unavailable",
  ].map((evidence, i) =>
    observation({
      id: `grounding-${i === 0 ? "plan" : "spec"}`,
      component: "references/grounding.md",
      category: "information-access",
      evidence,
    })
  );

  assert.equal(retroObservations(notes).rejected, 0);

  const text = render([facts({ observations: notes })]);
  const table = defined(text.split("### Grounding")[1]);

  for (const { evidence } of notes) {
    assert.ok(table.includes(`| ${evidence} |`), text);
  }
});

test("retro observations: validates ids, components, categories, content, and size", () => {
  const ids = Array.from({ length: 21 }, (_, i) => `o${i + 1}`);
  const result = retroObservations(ids.map((id) => observation({ id })));
  assert.deepEqual(
    result.values.map((v) => v.id),
    ids.slice(0, 20)
  );
  assert.equal(result.rejected, 1);
  assert.deepEqual(retroObservations([]), {
    state: "empty",
    values: [],
    rejected: 0,
    rejectedBy: {},
    rejections: [],
  });

  for (const component of [
    "src/app.ts",
    "core/frame.ts",
    "../dispatch/scripts/toolkit/records.ts",
    "skills/dispatch-plan/SKILL.md",
    "README.md",
  ]) {
    assert.deepEqual(
      retroObservations([observation({ component })]),
      {
        state: "collected",
        values: [],
        rejected: 1,
        rejectedBy: { "unknown component": 1 },
        rejections: [{ position: 1, id: "o1", reason: "unknown component" }],
      },
      component
    );
  }

  assert.equal(
    retroObservations([
      observation({ component: "skills/dispatch/scripts/toolkit/records.ts" }),
    ]).values[0]?.component,
    "scripts/toolkit/records.ts"
  );

  const shipped = [
    "SKILL.md",
    ...["scripts", "references"].flatMap((dir) =>
      fs
        .readdirSync(path.join(SKILL_ROOT, dir), { recursive: true })
        .map((entry) => path.join(dir, String(entry)))
        .filter((file) => fs.statSync(path.join(SKILL_ROOT, file)).isFile())
        .map((file) => file.split(path.sep).join("/"))
    ),
  ];

  assert.deepEqual([...COMPONENTS].toSorted(), shipped.toSorted());

  for (const component of shipped) {
    assert.equal(
      retroObservations([observation({ component })]).values.length,
      1,
      component
    );
  }

  assert.equal(
    retroObservations([observation({ component: "scripts/toolkit/cli.ts" })])
      .values.length,
    1
  );
  assert.equal(
    retroObservations([
      observation({ component: "scripts/toolkit/review-state.ts" }),
    ]).values[0]?.component,
    "scripts/toolkit/review-state.ts"
  );
  assert.equal(
    retroObservations([
      observation({ component: "references/templates/writer-brief.md" }),
    ]).values.length,
    1
  );

  for (const category of ["vibes", "driver protocol", "", undefined]) {
    assert.equal(
      retroObservations([observation({ category })]).rejected,
      1,
      String(category)
    );
  }

  for (const category of [...Object.keys(CATEGORIES), "Token economy"]) {
    assert.equal(
      retroObservations([observation({ category })]).values.length,
      1,
      category
    );
  }

  for (const id of ["", "bad id", "x".repeat(49), "a/b", 7]) {
    assert.equal(
      retroObservations([observation({ id })]).rejected,
      1,
      String(id)
    );
  }

  assert.deepEqual(
    retroObservations([observation({ id: "dup" }), observation({ id: "dup" })])
      .rejected,
    1
  );

  for (const field of ["evidence", "impact", "proposedFix"] as const) {
    for (const leak of LEAKS) {
      assert.equal(
        retroObservations([observation({ [field]: leak })]).rejected,
        1,
        `${field}: ${leak}`
      );
    }

    assert.equal(
      retroObservations([observation({ [field]: CLEAN })]).values[0]?.[field],
      CLEAN
    );
  }

  assert.equal(
    retroObservations([observation({ evidence: "z".repeat(512) })]).values
      .length,
    1
  );

  for (const evidence of ["z".repeat(513), "é".repeat(257), "   ", 42]) {
    assert.equal(
      retroObservations([observation({ evidence })]).rejected,
      1,
      String(evidence).slice(0, 8)
    );
  }
});

test("retro observations: sanitizes model and config facts", () => {
  const config = {
    diagnostics: true,
    "write-concurrency": 2,
    "api-key": "secret-canary",
    reasoning: {
      codex: {
        sandbox: true,
        targets: [{ low: { model: "gpt-6-sol", effort: "medium" } }],
      },
    },
    coding: { claude: { low: { model: "/opt/models/private" } } },
  };

  const raw = facts({
    provenance: [{ config }],
    invocations: [
      invocation({
        model: String.raw`C:\models\private`,
        platform: "Codex Cloud",
        effort: "h i g h",
        reportedModels: [
          "gpt-6-sol-2026",
          "https://host/model",
          "user@example.com",
        ],
      }),
      invocation({
        model: "opencode-go/glm-5.3-flash",
        platform: "opencode",
        effort: "max",
      }),
    ],
  });

  const clean = sanitizeFacts({
    ...raw,
    invocations: [
      // oxlint-disable-next-line anti-slop/require-safety-comment-for-type-assertion -- test fixture establishes this shape before the assertion
      {
        ...defined(raw.invocations[0]),
        resume: "resume-canary",
      } as InvocationFacts,
      defined(raw.invocations[1]),
    ],
  });

  assert.deepEqual(clean.provenance?.[0]?.config, {
    diagnostics: true,
    "write-concurrency": 2,
    reasoning: {
      codex: {
        sandbox: true,
        targets: [{ low: { model: "gpt-6-sol", effort: "medium" } }],
      },
    },
    coding: { claude: { low: { model: "—" } } },
  });
  const [bad, good] = clean.invocations;
  assert.deepEqual(
    [bad?.model, bad?.platform, bad?.effort, bad?.reportedModels],
    ["—", "—", "—", ["gpt-6-sol-2026"]]
  );
  assert.deepEqual(
    [good?.model, good?.platform, good?.effort],
    ["opencode-go/glm-5.3-flash", "opencode", "max"]
  );
  assert.ok(!("resume" in defined(bad)));
});

test("retro observations: rejects locators in ids models and config", () => {
  for (const locator of [
    "123e4567-e89b-12d3-a456-426614174000",
    "build.example.com",
  ]) {
    const text = render([
      facts({
        provenance: [
          {
            config: {
              reasoning: {
                codex: { targets: [{ low: { model: locator } }] },
                [locator]: { model: "gpt-6-sol" },
              },
            },
          },
        ],
        invocations: [
          invocation({
            model: locator,
            reportedModels: [locator, "gpt-6-sol"],
            usage: {
              input: 10,
              output: 1,
              models: { [locator]: { input: 10, output: 1 } },
            },
          }),
        ],
        reviews: [
          {
            phase: "review",
            round: 1,
            accepted: 1,
            rejected: 0,
            reraised: [locator, "R1-F001"],
          },
        ],
        observations: [observation({ id: locator })],
      }),
    ]);

    assert.ok(!text.includes(locator), `${locator} withheld:\n${text}`);
    assert.match(
      text,
      /- Host retro: collected · 0 accepted · 1 rejected/u,
      "observation id"
    );
    assert.match(
      text,
      /code review: 1 round; 1 finding re-raised across rounds \(R1-F001\)\./u,
      "review ids"
    );
    assert.ok(
      text.includes("— (reported: gpt-6-sol)"),
      "model and reported-model keys"
    );
    assert.ok(
      text.includes(
        "| code review | codex | delegate | — | medium | 10 | — | — | 1 | — | 1/1 measured |"
      ),
      "usage.models keys drop the per-model split"
    );
    assert.ok(text.includes('"model": "—"'), "config strings");
  }

  const names = [
    "gemini-3.8-flash",
    "gpt-6.1-sol",
    "opencode-go/muse-spark-1.3-contributor",
    "claude-opus-5-5",
  ];

  const text = render([
    facts({
      provenance: [
        {
          config: {
            reasoning: {
              codex: { targets: names.map((model) => ({ low: { model } })) },
            },
          },
        },
      ],
      invocations: names.map((model) =>
        invocation({
          model,
          reportedModels: [model],
          usage: {
            input: 10,
            output: 1,
            models: { [model]: { input: 10, output: 1 } },
          },
        })
      ),
    }),
  ]);

  for (const name of names) {
    assert.doesNotMatch(
      text,
      new RegExp(`\\| ${name} \\(reported: ${name}\\) \\|`, "u")
    );
    assert.ok(
      text.includes(
        `| code review | codex | delegate | ${name} | medium | 10 |`
      ),
      `usage key ${name}`
    );
    assert.ok(text.includes(`"model": "${name}"`), `config ${name}`);
  }
});

test("diagnostics report: never renders resume objective or absolute paths", () => {
  // oxlint-disable-next-line eslint/no-shadow -- local fixture binding intentionally mirrors shared name
  const run = sanitizeFacts({
    ...facts(),
    objective: "objective-canary",
    argument: "argument-canary",
    sessionPath: "C:/sessions/canary",
    provenance: [
      {
        version: "/opt/canary",
        config: {
          diagnostics: true,
          "canary-key": "value",
          phases: { "plan-review": { only: [String.raw`C:\canary`] } },
        },
      },
    ],
    phases: [
      {
        key: "review",
        name: "canary phase",
        outcome: "complete",
        wallMs: 1000,
      },
    ],
    hostGaps: [{ await: "/canary", ms: 1000 }],
    invocations: [
      {
        ...invocation({
          model: "/Users/canary/model",
          reportedModels: ["C:/canary"],
        }),
        resume: "resume-canary",
        sessionId: "canary-session",
        stdoutPath: "C:/canary/out",
      },
    ],
    reviews: [
      {
        phase: "review",
        round: 1,
        reraised: ["C:/canary", "F1"],
        accepted: 0,
        rejected: 1,
      },
    ],
    rejectedEvents: [
      { eventType: "RULINGS", reason: "bad path /Users/canary/repo/file.ts" },
      { eventType: "canary", reason: "ok" },
    ],
    observations: [
      observation({ evidence: "canary at /home/canary/x" }),
      observation({ id: "o2", component: "canary.ts" }),
      { ...observation({ id: "o3" }), extra: "canary-extra" },
    ],
  });

  const { text } = renderDiagnostics([run]);
  assert.doesNotMatch(text, /canary/iu);
  assert.doesNotMatch(text, /host event/u);
  assert.match(text, /- Host retro: collected · 1 accepted · 2 rejected/u);
});

test("the gate drops a malformed rebuild tally and keeps its row", () => {
  const row = {
    stage: "plan",
    role: "host",
    model: "m",
    effort: null,
    input: 10,
    output: 2,
  };

  const rows = sanitizeFacts({
    hostUsages: [
      {
        platform: "claude",
        rows: [
          {
            ...row,
            rebuilds: { count: 1, longestWaitMs: 5, bands: { le9k: {} } },
          },
          { ...row, rebuilds: { count: -1, longestWaitMs: 5, bands: {} } },
          row,
        ],
      },
    ],
  }).hostUsages?.[0]?.rows;

  assert.equal(rows?.length, 3);
  assert.ok(rows.every((r) => !("rebuilds" in r)));
});

test("host rows preserve totals and notes, scrub labels, and surface unavailability", () => {
  // oxlint-disable-next-line eslint/no-shadow -- local fixture binding intentionally mirrors shared name
  const run = facts({
    hostUsages: [
      {
        platform: "claude",
        rows: [
          {
            stage: "plan",
            role: "host",
            model: "m",
            effort: null,
            input: 10,
            output: 2,
            cacheRead: 5,
            cacheWrite: 2,
            reasoning: 4,
          },
          {
            stage: "plan",
            role: "subagent",
            model: "m",
            effort: null,
            input: 20,
            output: 3,
          },
        ],
        notes: {
          host: { "unparsed lines": 2 },
          subagent: { "read budget reached": 1 },
        },
      },
    ],
    invocations: [
      invocation({ platform: "claude", usage: { input: 7, output: 1 } }),
    ],
  });

  Reflect.set(
    defined(defined(run.hostUsages?.[0]).rows[0]),
    "text",
    "secret transcript"
  );
  const text = render([run]);
  assert.ok(
    text.includes(
      "| claude | 37 | 5 | 2 | 6 | 4 | host measured (unparsed lines 2) · subagents measured (read budget reached 1) · delegates 1/1 measured |"
    )
  );
  assert.ok(
    text.includes("| plan | claude | host | m | — | 10 | 5 | 2 | 2 | 4 | — |")
  );
  assert.ok(
    text.includes(
      "| plan | claude | subagent | m | — | 20 | — | — | 3 | — | — |"
    )
  );
  assert.ok(
    text.includes(
      "| code review | claude | delegate | gpt-6-sol (configured) | medium | 7 | — | — | 1 | — | 1/1 measured |"
    )
  );
  assert.ok(
    text.includes(
      "rows cover recorded host sessions in their windows; full collection and storage loss are unobservable."
    )
  );
  assert.ok(!text.includes("secret transcript"));

  // oxlint-disable-next-line anti-slop/require-safety-comment-for-type-assertion -- test fixture establishes this shape before the assertion
  const invalidUsage = {
    platform: "claude",
    rows: [
      {
        stage: "plan",
        role: "host",
        model: "C:/private/path",
        effort: "C:/private",
        input: 4,
        output: 1,
      },
    ],
    unavailable: "read-error:EACCES",
    notes: { subagent: { "unreadable files": 2 } },
  } as HostUsageFacts;

  const sanitized = render([
    facts({ hostUsages: [invalidUsage], invocations: [] }),
  ]);

  assert.ok(
    sanitized.includes(
      "| plan | claude | host | — | — | 4 | — | — | 1 | — | — |"
    )
  );
  assert.ok(sanitized.includes("host unavailable: read-error:EACCES"));
  assert.ok(sanitized.includes("subagents not measured (unreadable files 2)"));
  assert.ok(!sanitized.includes("C:/private"));
});

test("Codex delegates keep their own platform under a Claude host and timing scope reports native timing", () => {
  // oxlint-disable-next-line eslint/no-shadow -- local fixture binding intentionally mirrors shared name
  const run = facts({
    timingScope: "tool-calls",
    hostUsages: [
      {
        platform: "claude",
        rows: [
          {
            stage: "plan",
            role: "host",
            model: "claude-model",
            effort: null,
            input: 10,
            output: 2,
          },
        ],
      },
    ],
    invocations: [
      invocation({ platform: "claude", usage: { input: 3, output: 1 } }),
      invocation({ platform: "codex", usage: { input: 7, output: 4 } }),
    ],
  });

  const text = render([run]);
  assert.ok(
    text.includes(
      "| claude | 13 | — | — | 3 | — | host measured · delegates 1/1 measured |"
    )
  );
  assert.ok(
    text.includes("| codex | 7 | — | — | 4 | — | delegates 1/1 measured |")
  );
  assert.ok(
    text.includes(
      "| code review | codex | delegate | gpt-6-sol (configured) | medium | 7 | — | — | 4 | — | 1/1 measured |"
    )
  );
  assert.match(text, /Timing scope:.*native\/writer timing/u);
});

test("host platform edges render adapter coverage or explicit unavailability", () => {
  const missing = render([
    facts({
      hostUsages: [{ platform: null, rows: [], unavailable: "no adapter" }],
      invocations: [],
    }),
  ]);

  assert.ok(
    missing.includes("| — | — | — | — | — | — | host unavailable: no adapter |")
  );

  const onlyFs = {
    list: () => [],
    stat: () => null,
    read: () => Buffer.alloc(0),
    decompress: null,
    readDb: missingDb,
  };

  const hostUsage = readHostUsage(
    "agy",
    {
      startMs: 0,
      endMs: 10,
      home: "unused",
      env: () => "thread",
      stages: [{ stage: "plan", atMs: 0 }],
    },
    onlyFs,
    {
      agy: {
        read: () => ({
          calls: [
            {
              role: "host",
              model: "stub-model",
              effort: null,
              depth: 0,
              atMs: 0,
              reasoningInOutput: false,
              input: 17,
              output: 4,
              cacheRead: 2,
            },
          ],
        }),
      },
    }
  );

  const covered = render([facts({ hostUsages: [hostUsage], invocations: [] })]);
  assert.ok(covered.includes("| agy | 17 | 2 | — | 4 | — | host measured |"));
  assert.ok(
    covered.includes(
      "| plan | agy | host | stub-model | — | 17 | 2 | — | 4 | — | — |"
    )
  );
});

const step = (name: string, outcome: string, extra: JsonObject = {}) => ({
  step: name,
  elapsedMs: 120,
  budgetMs: 5000,
  outcome,
  ...extra,
});

test("diagnostics report names each lifecycle step outcome and keeps raw details out", () => {
  const hostile = {
    ...bare({ outcome: "timeout" }),
    lifecycleSteps: [
      step("debug-config", "timeout"),
      step("prepare", "failed", { detail: "/home/me/.config/opencode" }),
      step("teardown", "unconfirmed"),
    ],
  };

  const text = render([sanitizeFacts({ ...facts(), invocations: [hostile] })]);
  assert.match(
    text,
    /lifecycle debug-config timeout 120\/5000 ms, teardown unconfirmed 120\/5000 ms/u
  );
  assert.doesNotMatch(text, /prepare failed|home\/me|opencode/u);
});

const cli = (startMs: number, endMs?: number) => ({
  surface: "cli" as const,
  startMs,
  ...(!(endMs === undefined) && { endMs }),
});

// oxlint-disable-next-line eslint/no-shadow -- local fixture binding intentionally mirrors shared name
const slot = (slot: string, ...attempts: unknown[]) => ({ slot, attempts });

test("a host response model with a locator never reaches the report", () => {
  const text = render([
    facts({
      hostUsages: [
        {
          platform: "claude",
          rows: [],
          responses: [
            {
              stage: "plan",
              role: "host",
              agent: "host-1",
              basis: "claude-assistant-message",
              coverage: "complete",
              observed: 1,
              models: {
                "https://example.com/m#high": { input: 100, output: 5 },
              },
            },
          ],
        },
      ],
    }),
  ]);

  assert.match(text, /\| plan \| host \| host-1 \| host \| — \| — \|/u);
  assert.doesNotMatch(text, /example\.com/u);
});

test("review timing renders attempts, gaps and compaction without leaking names", () => {
  // review timing preserves unknown slots and limits CLI spans to launched attempts
  {
    const timing = [
      {
        review: "review-1234567890abcdef",
        round: 1,
        slots: [
          { slot: "codex[0]", attempts: [{ startMs: 0, endMs: 100 }] },
          { slot: "claude[0]", attempts: [{ startMs: 90, endMs: 110 }] },
        ],
      },
    ];

    const text = render([facts({ roundTiming: timing })]);
    assert.match(text, /review-1234567890abcdef/u);
    assert.match(text, /claude\[0\].*✓ \|/u);

    const unknown = render([
      sanitizeFacts({
        ...facts(),
        roundTiming: [
          {
            ...timing[0],
            slots: [
              ...defined(timing[0]).slots,
              { slot: "native[0]", attempts: [] },
            ],
          },
        ],
      }),
    ]);

    assert.match(unknown, /claude\[0\].*✓ \(lower bound\)/u);
    assert.match(unknown, /native\[0\].*not launched/u);
    const review = "review-1234567890abcdef";

    const native = { surface: "native" as const };
    const empty = { slot: "empty[0]", attempts: [] };
    const nativeOnly = { slot: "native[0]", attempts: [native] };
    const prior = { slot: "codex[0]", attempts: [cli(1000, 2500), native] };
    const last = { slot: "native[1]", attempts: [cli(6000, 8000)] };

    const cliText = render([
      facts({
        roundTiming: [
          { review, round: 1, slots: [prior, empty, nativeOnly, last] },
          {
            review,
            round: 2,
            slots: [prior, { ...last, attempts: [cli(6000)] }],
          },
          { review, round: 3, slots: [empty, nativeOnly] },
          {
            review,
            round: 4,
            slots: [
              prior,
              { ...last, attempts: [{ startMs: 6000, endMs: 8000 }] },
            ],
          },
        ],
      }),
    ]);

    const health = defined(cliText.split("## Review health")[1]);
    assert.match(
      health,
      /\| review-1234567890abcdef \| 1\/4 \| 7s \(lower bound\) \|/u
    );
    assert.match(
      cliText,
      /\| 1 \| empty\[0\] \| — \| — \| — \| not launched \|/u
    );
    assert.match(
      cliText,
      /\| 1 \| native\[0\] \| — \| — \| — \| native without timing \|/u
    );
  }

  // review timing includes retry gaps, ties and invalid endpoints
  {
    const rounds = [
      {
        review: "review-1234567890abcdef",
        round: 1,
        slots: [
          slot(
            "a[0]",
            { startMs: 0, endMs: 1000 },
            { startMs: 3000, endMs: 5000 }
          ),
          slot("b[0]", { startMs: 4000, endMs: 5000 }),
        ],
      },
      {
        review: "review-1234567890abcdef",
        round: 2,
        slots: [
          slot(
            "a[0]",
            { startMs: 0, endMs: 1000 },
            { startMs: 3000, endMs: 2000 }
          ),
          slot("b[0]", { startMs: 0, endMs: 5000 }),
        ],
      },
      {
        review: "review-1234567890abcdef",
        round: 3,
        slots: [slot("native[0]"), slot("a[0]", { startMs: 1 })],
      },
    ];

    const text = render([sanitizeFacts({ ...facts(), roundTiming: rounds })]);
    assert.match(
      text,
      /\| review-1234567890abcdef \| 1 \| a\[0\] \| <1s \| 5s \| <1s \| ✓ \|/u
    );
    assert.match(
      text,
      /\| review-1234567890abcdef \| 1 \| b\[0\] \| 4s \| 1s \| <1s \| — \|/u
    );
    // An invalid retry endpoint leaves the slot to its valid attempt.
    assert.match(
      text,
      /\| review-1234567890abcdef \| 2 \| a\[0\] \| <1s \| 1s \| 4s \| — \|/u
    );
    assert.match(
      text,
      /\| review-1234567890abcdef \| 3 \| native\[0\] \| — \| — \|/u
    );
    assert.equal((text.match(/✓/gu) ?? []).length, 2);
    assert.doesNotMatch(text, /slot removal|remove.*slot/iu);
  }

  // review timing compaction omits complete rounds and retains the omission count
  {
    const rounds = Array.from({ length: 3000 }, (_, i) => ({
      review: "review-1234567890abcdef",
      round: i + 1,
      slots: [{ slot: "codex[0]", attempts: [{ startMs: 0, endMs: 1000 }] }],
    }));

    const text = render([facts({ roundTiming: rounds })]);
    assert.ok(Buffer.byteLength(text) <= DIAGNOSTIC_LIMITS.reportBytes);

    const count = Number(
      /(?<g2>\d+) review round rows omitted\./u.exec(text)?.[1]
    );

    assert.ok(count > 1);
    assert.match(text, /\d+ review timing rounds omitted/u);
    const kept = 3000 - count;
    assert.match(
      text,
      new RegExp(`\\| review-1234567890abcdef \\| ${kept}/3000 \\|`, "u")
    );
    assert.doesNotMatch(
      text,
      new RegExp(`\\| review-1234567890abcdef \\| ${kept + 1}/3000 \\|`, "u")
    );

    const next = text.replace(
      `\n\n${count} review round rows omitted.`,
      `\n| review-1234567890abcdef | ${kept + 1}/3000 | — | — | — | — | — | — |\n\n${count - 1} review round rows omitted.`
    );

    assert.ok(
      Buffer.byteLength(next) > DIAGNOSTIC_LIMITS.reportBytes,
      "another complete round exceeds the cap"
    );
  }

  // review timing rejects nonopaque identities and invalid endpoints
  {
    const text = render([
      facts({
        roundTiming: [
          {
            review: "private/path",
            round: 1,
            slots: [{ slot: "a[0]", attempts: [{ startMs: 0, endMs: 1 }] }],
          },
          {
            review: "review-1234567890abcdef",
            round: 2,
            slots: [{ slot: "a[0]", attempts: [{ startMs: -1, endMs: 5 }] }],
          },
        ],
      }),
    ]);

    assert.doesNotMatch(text, /private\/path/u);
    assert.match(
      text,
      /\| review-1234567890abcdef \| 2 \| a\[0\] \| — \| — \|/u
    );
  }

  // malformed timing slots and attempts stay unknown without leaking names
  {
    const text = render([
      sanitizeFacts({
        ...facts(),
        roundTiming: [
          {
            review: "review-1234567890abcdef",
            round: 1,
            slots: [
              { slot: "private/path", attempts: [{ startMs: 0, endMs: 3 }] },
              { slot: "a[0]", attempts: [{ startMs: 0, endMs: 4 }, null] },
              null,
              { slot: "b[0]", attempts: [{ startMs: 0, endMs: 5 }] },
            ],
          },
        ],
      }),
    ]);

    assert.doesNotMatch(text, /private\/path/u);

    const timing = defined(
      defined(text.split("### Review round timing")[1]).split(
        "### Review yield"
      )[0]
    );

    assert.equal((timing.match(/\| not launched \|/gu) ?? []).length, 2);
    assert.match(text, /\| a\[0\] \| <1s \| <1s \| <1s \| — \|/u);
    assert.match(
      text,
      /\| b\[0\] \| <1s \| <1s \| <1s \| ✓ \(lower bound\) \|/u
    );
  }
});

test("round workload renders observed calls, dashes for unavailable cells, and the not-counted note", () => {
  const review = "review-1234567890abcdef";

  const text = render([
    facts({
      roundWorkload: [
        {
          review,
          round: 1,
          calls: {
            total: 9,
            phases: [
              { key: "ledger-append", count: 4 },
              { key: "lint-run", count: 3 },
              { key: "brief-explorer", count: 1 },
              { key: "review-run-plan", count: 1 },
            ],
          },
          hostTokens: 8_214_330,
        },
        {
          review,
          kind: "plan",
          round: 2,
          calls: { total: 1, phases: [{ key: "review-run-plan", count: 1 }] },
          hostTokens: 2_901_550,
        },
        { review, round: 3 },
        {
          review,
          round: 4,
          calls: { total: 1, phases: [{ key: "review-run-plan", count: 1 }] },
        },
      ],
    }),
  ]);

  assert.match(
    text,
    /### Review round workload\n\n\| Review \| Round \| Toolkit calls \| Host tokens \|\n\| --- \| ---: \| --- \| ---: \|/u
  );
  assert.match(
    text,
    /\| review-1234567890abcdef \| 1 \| 9: ledger-append 4 · lint-run 3 · brief-explorer 1 · review-run-plan 1 \| 8,214,330 \|/u
  );
  assert.match(
    text,
    /\| review-1234567890abcdef \| 2 \| 1: review-run-plan 1 \| 2,901,550 \|/u
  );
  assert.match(text, /\| review-1234567890abcdef \| 3 \| — \| — \|/u);
  assert.match(
    text,
    /\| review-1234567890abcdef \| 4 \| 1: review-run-plan 1 \| — \|/u
  );
  assert.match(
    text,
    /Observed toolkit calls only \(`report`, `diagnostics`, and outside-window work excluded\)\./u
  );
  assert.match(
    text,
    /Advisory budget \(lightweight fix review\): <=10 toolkit calls, <=25 host turns; over: none/u
  );
  assert.doesNotMatch(text, /capture storage failure/u);
});

test("advisory fix-review budget flags plan and design rounds only above 10 toolkit calls or 25 host turns", () => {
  const review = "review-1234567890abcdef";

  const text = render([
    facts({
      roundWorkload: [
        { review, kind: "plan", round: 1, calls: { total: 10, phases: [] } },
        { review, kind: "plan", round: 2, calls: { total: 11, phases: [] } },
        {
          review,
          kind: "design",
          round: 3,
          calls: { total: 1, phases: [] },
          hostTurns: 25,
        },
        {
          review,
          kind: "design",
          round: 4,
          calls: { total: 1, phases: [] },
          hostTurns: 26,
        },
        {
          review,
          kind: "code",
          round: 5,
          calls: { total: 20, phases: [] },
          hostTurns: 40,
        },
      ],
    }),
  ]);

  assert.match(
    text,
    /Advisory budget \(lightweight fix review\): <=10 toolkit calls, <=25 host turns; over: review-1234567890abcdef round 2, review-1234567890abcdef round 4/u
  );
});

test("round workload notes storage failures once and is omitted without review rounds", () => {
  const review = "review-1234567890abcdef";

  const failed = render([
    facts({
      roundWorkload: [
        {
          review,
          round: 1,
          calls: { total: 1, phases: [{ key: "lint-run", count: 1 }] },
        },
      ],
      collection: { storageFailed: 2 },
    }),
  ]);

  assert.equal(
    (
      failed.match(
        /2 capture storage failures: calls from failed updates may be missing from the counts above\./gu
      ) ?? []
    ).length,
    1
  );
  assert.doesNotMatch(render([facts({})]), /### Review round workload/u);
  assert.doesNotMatch(
    render([facts({ roundWorkload: [] })]),
    /### Review round workload/u
  );
});

test("round workload follows review round timing inside Execution & review detail", () => {
  const review = "review-1234567890abcdef";

  const text = render([
    facts({
      roundTiming: [
        {
          review,
          round: 1,
          slots: [
            { slot: "claude[0]", attempts: [{ startMs: 0, endMs: 100 }] },
          ],
        },
      ],
      roundWorkload: [
        {
          review,
          round: 1,
          calls: { total: 1, phases: [{ key: "review-run-plan", count: 1 }] },
        },
      ],
    }),
  ]);

  const at = (heading: string) => text.indexOf(heading);
  assert.ok(at("## Review health") >= 0);
  assert.ok(at("### Review round timing") >= 0);
  assert.ok(at("## Review health") < at("### Review round timing"));
  assert.ok(at("### Review round timing") < at("### Review round workload"));
});

test("round workload survives sanitizing and drops malformed rows, keys, and fields", () => {
  const review = "review-1234567890abcdef";

  const clean = sanitizeFacts({
    ...facts(),
    roundWorkload: [
      {
        review,
        round: 1,
        calls: {
          total: 2,
          phases: [
            { key: "lint-run", count: 2 },
            { key: "Bad Key", count: 1 },
          ],
        },
        hostTokens: 40,
        secret: "/private/path",
      },
      { review: "plan-x", round: 1, calls: { total: 1, phases: [] } },
      { review, round: 2 },
    ],
  });

  assert.deepEqual(clean.roundWorkload, [
    {
      review,
      round: 1,
      calls: { total: 2, phases: [{ key: "lint-run", count: 2 }] },
      hostTokens: 40,
    },
    { review, round: 2 },
  ]);
});

test("the render path keeps allowlisted host response facts and removes raw identities", () => {
  const response = {
    stage: "plan",
    role: "host",
    agent: "host-1",
    basis: "claude-assistant-message",
    coverage: "complete",
    observed: 2,
    uncachedInput: 18,
  } as const;

  const hostUsage = {
    platform: "claude",
    rows: [
      {
        stage: "plan",
        role: "host",
        model: "fixture-model",
        effort: null,
        input: 18,
        output: 2,
      },
    ],
    responses: [
      { ...response, actor: "private-thread", raw: "secret transcript" },
      { ...response, agent: "private-thread" },
      { ...response, coverage: "partial", observed: -1 },
      { ...response, basis: "unverified-withFields" },
      {
        ...response,
        stage: "unattributed",
        role: "subagent",
        agent: undefined,
        coverage: "unknown",
        observed: undefined,
        uncachedInput: undefined,
      },
    ],
  };

  // oxlint-disable-next-line eslint/no-shadow -- local fixture binding intentionally mirrors shared name
  const run = sanitizeFacts({
    ...facts(),
    hostUsages: [hostUsage],
    invocations: [],
  });

  const clean = sanitizeFacts(run);
  assert.deepEqual(clean.hostUsages?.[0]?.responses, [
    response,
    {
      stage: "unattributed",
      role: "subagent",
      basis: "claude-assistant-message",
      coverage: "unknown",
    },
  ]);
  assert.deepEqual(
    sanitizeFacts(clean).hostUsages?.[0]?.responses,
    clean.hostUsages?.[0]?.responses
  );
  const report = render([run]);
  assert.match(report, /fixture-model/u);
  assert.doesNotMatch(
    report,
    /private-thread|secret transcript|unverified-withFields/u
  );
  assert.equal(
    sanitizeFacts(facts({ hostUsages: [{ platform: "claude", rows: [] }] }))
      .hostUsages?.[0]?.responses,
    undefined
  );
});

test("response tables reconcile matched input while retaining partial and zero evidence", () => {
  const basis = "claude-assistant-message" as const;

  const text = render([
    facts({
      hostUsages: [
        {
          platform: "claude",
          rows: [],
          responses: [
            {
              stage: "plan",
              role: "host",
              agent: "host-1",
              basis,
              coverage: "partial",
              observed: 2,
              uncachedInput: 21,
            },
            {
              stage: "plan",
              role: "host",
              basis,
              coverage: "partial",
              observed: 1,
            },
            {
              stage: "plan review",
              role: "host",
              agent: "host-1",
              basis,
              coverage: "complete",
              observed: 1,
              uncachedInput: 80,
            },
          ],
        },
      ],
      invocations: [
        invocation({
          responses: [
            {
              stage: "code review",
              role: "delegate",
              agent: "delegate-0123456789abcdef",
              basis,
              coverage: "complete",
              observed: 0,
              uncachedInput: 0,
            },
          ],
        }),
        invocation({
          responses: [
            {
              stage: "code review",
              role: "delegate",
              agent: "delegate-fedcba9876543210",
              basis,
              coverage: "complete",
              observed: 2,
              uncachedInput: 10,
            },
          ],
        }),
        invocation(),
      ],
    }),
  ]);

  assert.match(
    text,
    /\| plan \| host \| claude-assistant-message \| 3 \| partial \| 2 \| 21 \| 10\.50 \|/u
  );
  assert.match(
    text,
    /\| plan review \| host \| host-1 \| host \| — \| — \| claude-assistant-message \| 1 \| complete \| 1 \| 80 \| 80\.00 \|/u
  );
  assert.match(
    text,
    /\| code review \| delegate \| delegate-1 \| unknown \| — \| [^|]* \| claude-assistant-message \| 0 \| complete \| 0 \| 0 \| — \|/u
  );
  assert.match(
    text,
    /\| code review \| delegate \| unavailable \| — \| unavailable \|/u
  );
  assert.doesNotMatch(
    text,
    /delegate-0123456789abcdef|delegate-fedcba9876543210/u
  );
});

test("each run retains its own bounded response aliases", () => {
  const invocations = Array.from({ length: 33 }, (_, index) =>
    invocation({
      responses: [
        {
          stage: "code review",
          role: "delegate",
          agent: `delegate-${index.toString(16).padStart(16, "0")}`,
          basis: "claude-assistant-message",
          coverage: "complete",
          observed: 1,
          uncachedInput: 2,
        },
      ],
    })
  );

  const returning = invocation({
    responses: [
      {
        ...defined(defined(defined(invocations[0]).responses)[0]),
        stage: "plan review",
      },
    ],
  });

  // oxlint-disable-next-line eslint/no-shadow -- local fixture binding intentionally mirrors shared name
  const run = facts({ invocations: [...invocations, returning] });
  const text = render([run, run]);

  const detail = defined(
    defined(text.split("### Turns & context efficiency by agent")[1]).split(
      "</details>"
    )[0]
  );

  // oxlint-disable-next-line eslint/no-shadow -- local fixture binding intentionally mirrors shared name
  for (const run of [1, 2]) {
    assert.equal(
      detail.match(
        new RegExp(
          `\\| code review \\| delegate \\| run ${run} delegate-\\d+ \\|`,
          "gu"
        )
      )?.length,
      32
    );
    assert.ok(
      detail.includes(`| plan review | delegate | run ${run} delegate-1 |`)
    );
  }

  assert.match(
    detail,
    /\| code review \| delegate \| Unnamed or folded \| unknown \| — \| — \| claude-assistant-message \| 2 \| partial \| 2 \| 4 \|/u
  );
  assert.match(
    text,
    /\| code review \| delegate \| claude-assistant-message \| 66 \| partial \| 66 \| 132 \|/u
  );
});

test("report compaction retains response coverage and totals ahead of bounded agent and workload detail", () => {
  const responses = Array.from({ length: 64 }, (_, i) => ({
    stage: "code review" as const,
    role: "delegate" as const,
    agent: `delegate-${i.toString(16).padStart(16, "0")}`,
    basis: "claude-assistant-message" as const,
    coverage: "complete" as const,
    observed: 1,
    uncachedInput: 2,
  }));

  const phases = Array.from({ length: 100 }, (_, i) => ({
    key: `ledger-append-${i}`,
    count: i,
  }));

  const text = render([
    facts({
      invocations: responses.map((response) =>
        invocation({ responses: [response] })
      ),
      roundWorkload: Array.from({ length: 1000 }, (_, i) => ({
        review: "review-1234567890abcdef",
        round: i + 1,
        calls: { total: 4950, phases },
      })),
    }),
  ]);

  assert.ok(Buffer.byteLength(text) <= DIAGNOSTIC_LIMITS.reportBytes);
  assert.match(
    text,
    /\| code review \| delegate \| claude-assistant-message \| 64 \| partial \| 64 \| 128 \| 2\.00 \|/u
  );
  assert.match(text, /workload rows omitted/u);
  assert.doesNotMatch(text, /Truncated at the report size limit/u);
});

// SECTION: 3-tier executive layout, unified turns, Unicode bars, and compaction

const testPricer = () =>
  resolvePricing(
    {
      asOf: "2026-11-23",
      source: ["test"],
      models: {
        "gpt-6-sol": {
          rates: { input: 2, output: 10, cacheRead: 0.2, cacheWrite5m: 2.5 },
        },
        "claude-opus-5-5": {
          rates: { input: 15, output: 75, cacheRead: 1.5, cacheWrite5m: 18.75 },
        },
        "claude-haiku-5": {
          rates: {
            input: 0.25,
            output: 1.25,
            cacheRead: 0.025,
            cacheWrite5m: 0.3,
          },
        },
        "bounded-model": {
          rates: { input: 1, output: 5, cacheRead: 0.1 },
          tiers: [
            {
              abovePromptTokens: 1000,
              rates: { input: 3, output: 15, cacheRead: 0.3 },
            },
          ],
        },
      },
    },
    undefined
  );

const multiRoundFixture = () => {
  const review = "review-1234567890abcdef";

  return facts({
    startedAt: "2026-11-23T12:00:00Z",
    host: "claude",
    hosts: ["claude"],
    relaunches: 1,
    phases: [
      {
        key: "plan",
        name: "plan",
        outcome: "complete",
        wallMs: 120_000,
      },
      {
        key: "plan-review",
        name: "plan review",
        outcome: "complete",
        wallMs: 180_000,
      },
      {
        key: "implementation",
        name: "implementation",
        outcome: "complete",
        wallMs: 300_000,
      },
      {
        key: review,
        name: "code review",
        outcome: "complete",
        wallMs: 240_000,
      },
      { key: "delegate", name: "delegate", outcome: "complete", wallMs: 400 },
    ],
    hostUsages: [
      {
        platform: "claude",
        userTurns: 6,
        userTurnsByStage: {
          plan: 2,
          "plan review": 1,
          implementation: 2,
          "code review": 1,
        },
        subagentCount: 2,
        maxSubagentDepth: 2,
        rows: [
          {
            stage: "plan",
            phase: "plan",
            role: "host",
            model: "claude-opus-5-5",
            effort: "high",
            input: 50_000,
            cacheRead: 200_000,
            output: 4000,
            turns: 5,
            toolCalls: 8,
            toolTurns: 4,
          },
          {
            stage: "implementation",
            phase: "implementation",
            role: "host",
            model: "claude-opus-5-5",
            effort: "high",
            input: 80_000,
            cacheRead: 400_000,
            output: 10_000,
            turns: 10,
            toolCalls: 20,
            toolTurns: 8,
          },
          {
            stage: "implementation",
            phase: "implementation",
            role: "subagent",
            model: "claude-haiku-5",
            effort: null,
            input: 40_000,
            cacheRead: 100_000,
            output: 3000,
            turns: 8,
            toolCalls: 12,
            toolTurns: 6,
            maxDepth: 2,
          },
        ],
        responses: [
          {
            stage: "plan",
            role: "host",
            agent: "host-1",
            basis: "claude-assistant-message",
            coverage: "complete",
            observed: 5,
            uncachedInput: 50_000,
            toolCalls: 8,
            toolTurns: 4,
          },
          {
            stage: "implementation",
            role: "host",
            agent: "host-1",
            basis: "claude-assistant-message",
            coverage: "complete",
            observed: 10,
            uncachedInput: 80_000,
            toolCalls: 20,
            toolTurns: 8,
          },
          {
            stage: "implementation",
            role: "subagent",
            agent: "subagent-1",
            basis: "claude-assistant-message",
            coverage: "complete",
            observed: 8,
            uncachedInput: 40_000,
            toolCalls: 12,
            toolTurns: 6,
          },
        ],
      },
    ],
    invocations: [
      invocation({
        phase: "plan-review",
        platform: "codex",
        model: "gpt-6-sol",
        reportedModels: ["gpt-6-sol"],
        effort: "medium",
        usageSource: "session",
        usage: {
          input: 20_000,
          cacheRead: 60_000,
          output: 2000,
          turns: 4,
          toolCalls: 6,
          toolTurns: 3,
          models: {
            "gpt-6-sol": {
              input: 20_000,
              cacheRead: 60_000,
              output: 2000,
              turns: 4,
              toolCalls: 6,
              toolTurns: 3,
            },
          },
        },
        responses: [
          {
            stage: "plan review",
            role: "delegate",
            agent: "delegate-1111222233334444",
            basis: "codex-token-count",
            coverage: "complete",
            observed: 4,
            uncachedInput: 20_000,
            toolCalls: 6,
            toolTurns: 3,
          },
        ],
        subject: "1111222233334444",
        attempt: 1,
        slot: "codex[0]",
      }),
      invocation({
        phase: review,
        platform: "codex",
        model: "gpt-6-sol",
        reportedModels: ["gpt-6-sol"],
        effort: "medium",
        usageSource: "session",
        wrapUp: true,
        usage: {
          input: 30_000,
          cacheRead: 90_000,
          output: 3000,
          turns: 5,
          toolCalls: 7,
          toolTurns: 4,
          models: {
            "gpt-6-sol": {
              input: 30_000,
              cacheRead: 90_000,
              output: 3000,
              turns: 5,
              toolCalls: 7,
              toolTurns: 4,
            },
          },
        },
        responses: [
          {
            stage: "code review",
            role: "delegate",
            agent: "delegate-2222333344445555",
            basis: "codex-token-count",
            coverage: "complete",
            observed: 5,
            uncachedInput: 30_000,
            toolCalls: 7,
            toolTurns: 4,
          },
        ],
        subject: "2222333344445555",
        attempt: 1,
        slot: "codex[0]",
      }),
    ],
    reviews: [
      {
        phase: "plan-review",
        round: 1,
        accepted: 2,
        rejected: 1,
        recurring: 0,
      },
      { phase: review, round: 1, accepted: 3, rejected: 0, recurring: 0 },
    ],
    roundTiming: [
      {
        review: "review-aaaa111122223333",
        round: 1,
        slots: [
          {
            slot: "codex[0]",
            attempts: [{ surface: "cli", startMs: 1000, endMs: 41_000 }],
          },
        ],
      },
      {
        review,
        round: 1,
        slots: [
          {
            slot: "codex[0]",
            attempts: [{ surface: "cli", startMs: 50_000, endMs: 110_000 }],
          },
        ],
      },
    ],
    roundWorkload: [
      {
        review: "review-aaaa111122223333",
        kind: "plan",
        round: 1,
        calls: { total: 3, phases: [{ key: "review-run-plan", count: 1 }] },
        hostTokens: 120_000,
        hostTurns: 4,
        reviewerTurns: 4,
      },
      {
        review,
        kind: "code",
        round: 1,
        calls: { total: 4, phases: [{ key: "review-run-code", count: 1 }] },
        hostTokens: 180_000,
        hostTurns: 5,
        reviewerTurns: 5,
      },
    ],
    ...yieldFacts([
      {
        row: {
          platform: "codex",
          model: "gpt-6-sol",
          effort: "medium",
          attempts: [
            {
              usageSource: "session",
              usage: {
                input: 20_000,
                cacheRead: 60_000,
                output: 2000,
                turns: 4,
              },
            },
            {
              usageSource: "session",
              usage: {
                input: 30_000,
                cacheRead: 90_000,
                output: 3000,
                turns: 5,
              },
            },
          ],
        },
        issues: [
          ["MUST", "accepted"],
          ["MUST", "accepted"],
          ["SHOULD", "accepted"],
          ["SHOULD", "accepted"],
          ["SHOULD", "accepted"],
          ["CONSIDER", "rejected"],
        ],
      },
    ]),
    yieldIssues: { distinct: 6, unresolved: 0 },
  });
};

test("3-tier executive layout renders visible dashboard and 4 labeled details blocks", () => {
  const pricer = testPricer();
  const { text } = renderDiagnostics([multiRoundFixture()], pricer);
  const firstDetails = text.indexOf("<summary>Cost & token");
  assert.ok(firstDetails > 0);
  const visible = text.slice(0, firstDetails);

  for (const heading of [
    "## Summary",
    "### Spend & Turns by Role",
    "### Spend & Turns by Stage",
    "## Cost drivers",
    "## Review health",
    "## Findings",
  ]) {
    assert.ok(visible.includes(heading), `visible missing ${heading}`);
  }

  assert.doesNotMatch(
    visible,
    /### Tokens by platform|### Tokens by stage|### Phases|### Review round timing|### Review round workload|### Responses by agent|### Turns & context efficiency/u
  );
  assert.doesNotMatch(
    text,
    /### Response events by stage and role|### Review CLI attempt spans/u
  );

  for (const label of [
    // NOTE: parity: diagnostics-render.ts emits this summary label that diagnostics-format.md defines.
    "<summary>Cost & token breakdown (platform, stage, model, and metadata)</summary>",
    // NOTE: parity: diagnostics-render.ts emits this summary label that diagnostics-format.md defines.
    "<summary>Turn & context efficiency (by stage, role, and agent)</summary>",
    // NOTE: parity: diagnostics-render.ts emits this summary label that diagnostics-format.md defines.
    "<summary>Execution & review detail (phases, per-slot timing, and workload)</summary>",
    "<summary>Invocations, provenance, and configuration</summary>",
  ]) {
    assert.ok(text.includes(label), `missing ${label}`);
  }
});

const findingObservations = (count: number) =>
  Array.from({ length: count }, (_, index) =>
    observation({
      id: `o${index + 1}`,
      evidence: `Evidence sentence ${index + 1} is unique.`,
    })
  );

const findingNumbersOf = (text: string) =>
  [
    ...text
      .slice(text.indexOf("## Findings"))
      .matchAll(/^### (?<number>\d+)\. /gmu),
  ].map((match) => defined(match.groups?.["number"]));

const roleCells = (text: string, label: string) =>
  defined(text.split("### Spend & Turns by Role")[1])
    .split("\n")
    .find((line) => line.startsWith(`| ${label} |`))
    ?.split(" | ") ?? [];

const isFindingRow = (line: string) => /^\| \d+ \| /u.test(line);

test("findings: a summary table precedes one fold of per-finding blocks, and the glossary follows at the end of Tier-1", () => {
  const { text } = renderDiagnostics(
    [facts({ observations: findingObservations(2) })],
    testPricer()
  );

  const section = sectionOf(text, "## Findings", "### Spend & Turns by Role");
  const lines = section.trimEnd().split("\n");
  const header = lines.indexOf("| # | At stake | Component | Finding |");
  const fold = lines.indexOf("<details>");
  const detailsBody = lines.slice(fold);

  assert.ok(header !== -1 && header < fold, "table opens the section");
  assert.equal(lines.filter(isFindingRow).length, 2);
  assert.equal(lines[fold + 1], "<summary>Finding details (2)</summary>");
  assert.equal(lines.at(-1), "</details>");

  for (const label of [
    "- At stake:",
    "- Source:",
    "- Evidence:",
    "- Impact:",
    "- Proposed fix (unverified):",
  ]) {
    assert.equal(
      detailsBody.filter((line) => line.startsWith(label)).length,
      2,
      label
    );
  }

  assert.ok(
    text.indexOf(GLOSSARY_SUMMARY) <
      text.indexOf("<summary>Cost & token breakdown")
  );
});

test("findings: an empty report prints No findings. with no table or fold before the glossary", () => {
  const { text } = renderDiagnostics([facts()], testPricer());
  const section = sectionOf(text, "## Findings", "### Spend & Turns by Role");

  assert.equal(section.trim(), "No findings.");
});

test("findings: a compacted report lists only its kept findings", () => {
  const runs = Array.from({ length: 12 }, () =>
    facts({
      observations: findingObservations(20).map((entry) => ({
        ...entry,
        evidence: "x".repeat(512),
      })),
    })
  );

  const { text } = renderDiagnostics(runs, testPricer());
  const kept = findingNumbersOf(text).length;
  assert.match(text, /lower-ranked findings? omitted/u);

  const section = sectionOf(text, "## Findings", "### Spend & Turns by Role");

  assert.equal(section.split("\n").filter(isFindingRow).length, kept);
  assert.equal(
    section.includes(`<summary>Finding details (${kept})</summary>`),
    kept > 0
  );
});

test("legend: the marker line defines every marker of the visible sections", () => {
  const { text } = renderDiagnostics([multiRoundFixture()], testPricer());

  assert.ok(
    text.includes(
      // NOTE: parity: diagnostics-render.ts emits this legend line that diagnostics-format.md defines.
      "`—` unavailable · `n/a` not applicable · `≥` lower bound · `~` USD estimate · bars show cost-midpoint share (or tokens if unpriced)."
    )
  );
});

test("legend: the folded glossary at the end of Tier-1 defines each term and leaves the Summary free of a Terms wall", () => {
  const { text } = renderDiagnostics([multiRoundFixture()], testPricer());
  const start = text.indexOf(GLOSSARY_SUMMARY);
  const end = text.indexOf("</details>", start);

  assert.ok(start > text.indexOf("## Findings"), "glossary follows Findings");
  assert.ok(start < text.indexOf("<summary>Cost & token breakdown"));
  assert.doesNotMatch(text, /^Terms:$/mu);
  assert.doesNotMatch(
    sectionOf(text, "## Summary", "## Findings"),
    /Terms|<details>/u
  );

  for (const term of [
    "At stake",
    "Capture span",
    "Toolkit time",
    "Tokens (all classes)",
    "Cache hit",
    "Tool calls",
    "Tool turns",
    "Usage group",
    "`session`",
    "`stdout`",
    "`stdout fallback`",
    "`legacy source unknown`",
    "`unmeasured`",
    "`none`",
    "`partial`",
    "`limited`",
    "Unmeasured unit",
  ]) {
    assert.ok(text.slice(start, end).includes(term), term);
  }
});

test("legend: partial names the run measured gap, the reasons in the Coverage warning and Role table, and the costs or shares it marks", () => {
  const { text } = renderDiagnostics([multiRoundFixture()], testPricer());

  assert.ok(
    text.includes(
      "- `partial`: the run has a measured gap. The Summary Coverage warning and the Role table Coverage column name each reason. A cost or share marked `partial` omits that gap."
    )
  );
});

test("legend: the headers name tokens and source and rate notes", () => {
  const { text } = renderDiagnostics([multiRoundFixture()], testPricer());

  assert.match(
    text,
    /^\| Role \| Share \| Cost \| Tokens \(all classes\) \| Cache hit \|/mu
  );
  assert.match(
    text,
    /^\| Stage \| Share \| Cost \| Tokens \(all classes\) \| Cache hit \|/mu
  );
  assert.match(
    text,
    // NOTE: parity: the report prints the Cost drivers columns that diagnostics-format.md lists.
    /^\| Agent \| Dispatch role \| Tier \| Platform \| Model and effort \| Stages \| Cost \| Share \| Cumulative \| Uncached input \| Cache write \| Cache read \| Output \| Cache rebuilds \| Source and rate notes \|$/mu
  );
});

test("legend: cache hit is marked partial for a delegate role with an unmeasured launch and for a subagent role gap", () => {
  const delegate = renderDiagnostics([
    facts({
      invocations: [
        invocation({
          usageSource: "session",
          usage: { input: 1000, cacheRead: 1000, output: 100, turns: 2 },
        }),
        bare(),
      ],
    }),
  ]).text;

  assert.deepEqual(roleCells(delegate, "Platform delegates").slice(3, 5), [
    "2,100",
    "50% (partial)",
  ]);

  const subagentGap = renderDiagnostics([
    facts({
      hostUsages: [
        {
          platform: "claude",
          userTurns: 1,
          userTurnsByStage: { "code review": 1 },
          notes: { subagent: { "unparsed lines": 1 } },
          rows: [
            {
              stage: "code review",
              role: "subagent",
              model: "claude-opus-5-5",
              effort: null,
              input: 1000,
              cacheRead: 500,
              output: 100,
              turns: 2,
            },
          ],
        },
      ],
    }),
  ]).text;

  assert.deepEqual(roleCells(subagentGap, "Subagents").slice(3, 5), [
    "1,600",
    "33% (partial)",
  ]);
});

test("legend: the Phases table states that it covers delegate and toolkit phases only", () => {
  const { text } = renderDiagnostics([multiRoundFixture()], testPricer());

  assert.ok(
    text.includes(
      // NOTE: parity: diagnostics-render.ts emits this legend that diagnostics-format.md describes.
      "### Phases\n\nDelegate and toolkit phases only: coverage and cost cover the delegates of each recorded phase. Host and subagent spend is in Spend & Turns by Stage.\n\n| "
    )
  );
});

test("legend: the Role coverage counts usage groups instead of observed rows", () => {
  const { text } = renderDiagnostics([multiRoundFixture()], testPricer());

  assert.match(text, /\d+ usage groups/u);
  assert.doesNotMatch(text, /observed rows/u);
});

test("divergent cost vs token ranking uses priced midpoint bars, 1-block floor, 0% empty bar, and unpriced dash", () => {
  const pricer = testPricer();

  const { text } = renderDiagnostics(
    [
      facts({
        invocations: [
          invocation({
            platform: "claude",
            model: "claude-opus-5-5",
            usage: { input: 10_000, output: 2000, turns: 3 },
          }),
          invocation({
            platform: "claude",
            model: "claude-haiku-5",
            usage: { input: 200_000, output: 20_000, turns: 5 },
          }),
          invocation({
            platform: "codex",
            model: "gpt-6-sol",
            usage: { input: 1500, output: 100, turns: 1 },
          }),
          invocation({
            platform: "codex",
            model: "gpt-6-sol",
            effort: "low",
            usage: { input: 10, output: 1, turns: 1 },
          }),
          invocation({
            platform: "codex",
            model: "unpriced-model",
            usage: { input: 50_000, output: 1000, turns: 2 },
          }),
        ],
      }),
    ],
    pricer
  );

  const drivers = defined(
    defined(text.split("## Cost drivers")[1]).split("## ")[0]
  );

  const opusAt = drivers.indexOf("claude-opus-5-5");
  const haikuAt = drivers.indexOf("claude-haiku-5");
  assert.ok(
    opusAt > 0 && haikuAt > 0 && opusAt < haikuAt,
    "priced cost midpoint ranks opus ahead of higher-token haiku"
  );
  assert.match(drivers, /█.*1%/u, "1% share renders at least one filled block");
  assert.match(
    drivers,
    /░░░░░░░░░░ 0%/u,
    "valid 0% share renders empty 10-char bar"
  );
  assert.match(drivers, /unpriced-model.*\| — \|/u);
});

test("Review health consolidates round timing and responder yield and omits empty review sections", () => {
  const pricer = testPricer();

  const empty = renderDiagnostics(
    [facts({ reviews: [], roundTiming: [], roundWorkload: [] })],
    pricer
  ).text;

  assert.doesNotMatch(empty, /## Review health/u);
  const review = "review-1234567890abcdef";

  const withReview = renderDiagnostics(
    [
      facts({
        reviews: [{ phase: review, round: 1, accepted: 2, rejected: 1 }],
        roundTiming: [
          {
            review,
            round: 1,
            slots: [
              {
                slot: "codex[0]",
                attempts: [{ surface: "cli", startMs: 0, endMs: 12_000 }],
              },
            ],
          },
        ],
        roundWorkload: [
          {
            review,
            round: 1,
            calls: { total: 3, phases: [] },
            hostTokens: 1000,
            hostTurns: 4,
            reviewerTurns: 3,
            reviewerTurnsUnmeasured: 1,
          },
        ],
        ...yieldFacts([
          {
            row: {
              platform: "codex",
              model: "gpt-6-sol",
              effort: "medium",
              attempts: [
                {
                  usageSource: "session",
                  usage: { input: 900, output: 100, turns: 3 },
                },
              ],
            },
            issues: [
              ["MUST", "accepted"],
              ["SHOULD", "accepted"],
              ["CONSIDER", "rejected"],
            ],
          },
        ]),
      }),
    ],
    pricer
  ).text;

  const health = defined(
    defined(withReview.split("## Review health")[1]).split("\n## ")[0]
  );

  assert.match(health, /Reviewer turns ≥3 \(1 unmeasured\)/u);
  assert.ok(
    health.includes(
      "| Platform | Model | Effort | Rounds | Raised (M/S/C) | Unique |"
    )
  );
  assert.ok(health.includes("| Total | — | — | — | 0 (0/0/0) | 3 |"));
  assert.doesNotMatch(withReview, /### Review CLI attempt spans/u);
});

test("mixed undefined-turn units render lower bounds across Summary, Role, Stage, and Cost drivers", () => {
  const pricer = testPricer();

  const { text } = renderDiagnostics(
    [
      facts({
        invocations: [
          invocation({
            usageSource: "session",
            usage: {
              input: 1000,
              output: 100,
              turns: 4,
              toolCalls: 2,
              toolTurns: 1,
              models: {
                "gpt-6-sol": {
                  input: 1000,
                  output: 100,
                  turns: 4,
                  toolCalls: 2,
                  toolTurns: 1,
                },
              },
            },
          }),
          invocation({
            usageSource: "stdout",
            usage: { input: 500, output: 50 },
          }),
        ],
      }),
    ],
    pricer
  );

  const roleSection = defined(
    defined(text.split("### Spend & Turns by Role")[1]).split(
      "### Spend & Turns by Stage"
    )[0]
  );

  assert.match(
    roleSection,
    /\| Platform delegates \|[^|]+\|[^|]+\|[^|]+\| — \| n\/a \| ≥4 \(1 unmeasured\) \| ≥2 \(≥1\) \(1 unmeasured\) \|/u
  );
});

test("delegate-and-child turns reconcile Summary, Role, and Stage without cost duplication across shared, split, and Codex limited fixtures", () => {
  const pricer = testPricer();

  // Shared model: root delegate + child subagent on gpt-6-sol
  const shared = renderDiagnostics(
    [
      facts({
        invocations: [
          invocation({
            usageSource: "session",
            usage: {
              input: 1000,
              output: 100,
              turns: 3,
              toolCalls: 2,
              toolTurns: 2,
              models: {
                "gpt-6-sol": {
                  input: 1000,
                  output: 100,
                  turns: 3,
                  toolCalls: 2,
                  toolTurns: 2,
                },
              },
            },
            responses: [
              {
                stage: "code review",
                role: "delegate",
                agent: "delegate-1111222233334444",
                basis: "claude-assistant-message",
                coverage: "complete",
                observed: 3,
                uncachedInput: 1000,
                toolCalls: 2,
                toolTurns: 2,
              },
              {
                stage: "code review",
                role: "subagent",
                agent: "delegate-child-1111222233334444",
                basis: "claude-assistant-message",
                coverage: "complete",
                observed: 5,
                uncachedInput: 400,
                toolCalls: 4,
                toolTurns: 3,
              },
            ],
          }),
        ],
      }),
    ],
    pricer
  ).text;

  assert.match(shared, /LLM ≥8 \(2 unmeasured\)/u);
  assert.match(
    defined(shared.split("### Spend & Turns by Role")[1]),
    /\| Subagents \|[^|]+\| — \| — \| — \| n\/a \| ≥5 \(1 unmeasured\) \| ≥4 \(≥3\) \(1 unmeasured\) \|/u
  );
  assert.match(
    defined(shared.split("### Spend & Turns by Role")[1]),
    /\| Platform delegates \|[^|]+\|[^|]+\|[^|]+\|[^|]+\| n\/a \| 3 \| 2 \(2\) \|/u
  );
  assert.match(
    defined(shared.split("## Cost drivers")[1]),
    /^\| delegate ×1 \| unknown \| reasoning \| codex \| gpt-6-sol medium \| code review 100% \|/mu
  );

  // Root-A / Child-B different models: root gpt-6-sol, child-only claude-haiku-5 with known-zero root turns
  const split = renderDiagnostics(
    [
      facts({
        invocations: [
          invocation({
            usageSource: "session",
            usage: {
              input: 1500,
              output: 150,
              turns: 3,
              toolCalls: 2,
              toolTurns: 2,
              models: {
                "gpt-6-sol": {
                  input: 1000,
                  output: 100,
                  turns: 3,
                  toolCalls: 2,
                  toolTurns: 2,
                },
                "claude-haiku-5": {
                  input: 500,
                  output: 50,
                  turns: 0,
                  toolCalls: 0,
                  toolTurns: 0,
                },
              },
            },
            responses: [
              {
                stage: "code review",
                role: "delegate",
                agent: "delegate-1111222233334444",
                basis: "claude-assistant-message",
                coverage: "complete",
                observed: 3,
                uncachedInput: 1000,
                toolCalls: 2,
                toolTurns: 2,
              },
              {
                stage: "code review",
                role: "subagent",
                agent: "delegate-child-2222333344445555",
                basis: "claude-assistant-message",
                coverage: "complete",
                observed: 4,
                uncachedInput: 500,
                toolCalls: 1,
                toolTurns: 1,
              },
            ],
          }),
        ],
      }),
    ],
    pricer
  ).text;

  assert.match(split, /LLM ≥7 \(2 unmeasured\)/u);
  assert.match(
    defined(split.split("### Spend & Turns by Role")[1]),
    /\| Platform delegates \|[^|]+\|[^|]+\|[^|]+\|[^|]+\| n\/a \| 3 \| 2 \(2\) \|/u
  );

  // Codex session delegate+child with limited codex-token-count coverage
  const codexLimited = renderDiagnostics(
    [
      facts({
        invocations: [
          invocation({
            usageSource: "session",
            usage: {
              input: 1000,
              output: 100,
              turns: 2,
              toolCalls: 1,
              toolTurns: 1,
              models: {
                "gpt-6-sol": {
                  input: 1000,
                  output: 100,
                  turns: 2,
                  toolCalls: 1,
                  toolTurns: 1,
                },
              },
            },
            responses: [
              {
                stage: "code review",
                role: "delegate",
                agent: "delegate-1111222233334444",
                basis: "codex-token-count",
                coverage: "complete",
                observed: 2,
                uncachedInput: 1000,
                toolCalls: 1,
                toolTurns: 1,
              },
              {
                stage: "code review",
                role: "subagent",
                agent: "delegate-child-3333444455556666",
                basis: "codex-token-count",
                coverage: "partial",
                observed: 6,
                uncachedInput: 300,
              },
            ],
          }),
        ],
      }),
    ],
    pricer
  ).text;

  assert.match(codexLimited, /LLM ≥8 \(2 unmeasured, limited\)/u);
  assert.match(
    defined(codexLimited.split("### Spend & Turns by Role")[1]),
    /\| Subagents \|[^\n]*limited/u
  );
});

// NOTE: 14_091 bytes before the cost-driver table gained its Agent, Dispatch role, Tier and Cumulative columns; the timing table then gained Start and Slack; the yield table then gained Effort, Unique, Exclusive, Shared, Runtime and a Total row; the list-price line, the yield term definitions, the Rounds and Raised cells and the Stage Coverage column then added about 800 bytes.
const BASELINE_MULTI_ROUND_BYTES = 15_500;

test("multi-round report stays within its byte ceiling", () => {
  const { text } = renderDiagnostics([multiRoundFixture()], testPricer());
  const bytes = Buffer.byteLength(text);
  assert.ok(
    bytes < BASELINE_MULTI_ROUND_BYTES,
    `expected ${bytes} < baseline ${BASELINE_MULTI_ROUND_BYTES}`
  );
});

test("bounded-range waste cost, midpoint share, wrapUp, and writerRelaunches render in Summary and Tier 2", () => {
  const pricer = testPricer();

  const { text } = renderDiagnostics(
    [
      facts({
        relaunches: 2,
        invocations: [
          invocation({
            model: "bounded-model",
            usageSource: "session",
            usage: { input: 10_000, output: 1000, turns: 2 },
            slot: "codex[0]",
            subject: "1111222233334444",
            attempt: 1,
          }),
          invocation({
            model: "bounded-model",
            usageSource: "session",
            usage: { input: 10_000, output: 1000, turns: 2 },
            slot: "codex[0]",
            subject: "1111222233334444",
            attempt: 2,
            nudge: true,
          }),
          invocation({
            model: "bounded-model",
            usageSource: "session",
            usage: { input: 10_000, output: 1000, turns: 2 },
            slot: "codex[0]",
            subject: "2222333344445555",
            attempt: 1,
            wrapUp: true,
            superseded: true,
          }),
        ],
      }),
    ],
    pricer
  );

  assert.match(text, /Waste \/ recovery:.*~/u);
  assert.match(text, /wrap-up/iu);
  assert.match(text, /writer relaunch/iu);
  assert.match(text, /wrapUp/u);
});

test("session and stdout delegate turns, subagent depth, and thread-verified workload render cleanly", () => {
  const pricer = testPricer();
  const { text } = renderDiagnostics([multiRoundFixture()], pricer);
  assert.doesNotMatch(text, /0123456789abcdef/u);
  assert.match(text, /Subagents: 2 · max depth 2/u);
  assert.doesNotMatch(text, /\| Run \|/u);
  assert.doesNotMatch(text, /gpt-6-sol \(reported: gpt-6-sol\)/u);
  assert.doesNotMatch(text.slice(0, text.indexOf("<details>")), /^- Build:/mu);
});

test("folds Tier-2 details before Tier-1 yield and keeps Summary and Cost drivers intact", () => {
  const responses = Array.from({ length: 64 }, (_, i) => ({
    stage: "code review" as const,
    role: "delegate" as const,
    agent: `delegate-${i.toString(16).padStart(16, "0")}`,
    basis: "claude-assistant-message" as const,
    coverage: "complete" as const,
    observed: 1,
    uncachedInput: 2,
  }));

  const phases = Array.from({ length: 100 }, (_, i) => ({
    key: `ledger-append-${i}`,
    count: i,
  }));

  const { text } = renderDiagnostics(
    [
      facts({
        invocations: responses.map((response) =>
          invocation({ responses: [response] })
        ),
        roundWorkload: Array.from({ length: 1000 }, (_, i) => ({
          review: "review-1234567890abcdef",
          round: i + 1,
          calls: { total: 4950, phases },
        })),
        ...yieldFacts([
          {
            row: { platform: "codex", model: "gpt-6-sol" },
            issues: [["MUST", "accepted"]],
          },
        ]),
      }),
    ],
    testPricer()
  );

  assert.ok(Buffer.byteLength(text) <= DIAGNOSTIC_LIMITS.reportBytes);
  assert.match(text, /## Summary/u);
  assert.match(text, /### Spend & Turns by Role/u);
  assert.match(text, /## Cost drivers/u);
  assert.match(text, /<summary>Execution & review detail/u);
  assert.match(text, /workload rows omitted/u);
  assert.doesNotMatch(text, /yield rows omitted/u);
});

test("yield-heavy overflow folds Tier-2 first and then folds Responder yield last-resort", () => {
  const seeds = Array.from({ length: 3500 }, (_, i) => ({
    row: { platform: `p${i}`, model: `model-${i}` },
    // SAFETY: the literal tuple widens to string[] without the assertion.
    issues: [["MUST", "accepted"]] as NonNullable<YieldSeed["issues"]>,
  }));

  const { text } = renderDiagnostics([facts(yieldFacts(seeds))], testPricer());
  assert.ok(Buffer.byteLength(text) <= DIAGNOSTIC_LIMITS.reportBytes);
  assert.match(text, /## Summary/u);
  assert.match(text, /### Spend & Turns by Role/u);
  assert.match(text, /## Cost drivers/u);
  assert.match(text, /yield rows omitted/u);
});

test("Context efficiency tables keep exact header-to-cell alignment with distinct Observed turns and Matched turns", () => {
  const fixture = multiRoundFixture();
  defined(defined(fixture.hostUsages?.[0]).responses).push({
    stage: "plan",
    role: "host",
    basis: "claude-assistant-message",
    coverage: "partial",
    observed: 2,
  });
  const { text } = renderDiagnostics([fixture], testPricer());

  for (const heading of [
    "### Context efficiency by stage and role",
    "### Turns & context efficiency by agent",
  ]) {
    const table = defined(
      defined(text.split(heading)[1]).split(/\n###|\n<\/details>/u)[0]
    )
      .split("\n")
      .filter((l) => l.startsWith("|"));

    const headers = defined(table[0]).slice(2, -2).split(" | ");

    for (const dataRow of table.slice(2)) {
      assert.equal(
        dataRow.slice(2, -2).split(" | ").length,
        headers.length,
        `${heading}: ${dataRow}`
      );
    }
  }

  const stageTable = defined(
    defined(text.split("### Context efficiency by stage and role")[1]).split(
      /\n###|\n<\/details>/u
    )[0]
  )
    .split("\n")
    .filter((l) => l.startsWith("|"));

  const sHeaders = defined(stageTable[0]).slice(2, -2).split(" | ");

  const planRow = defined(
    stageTable.slice(2).find((l) => l.includes("| plan | host |"))
  )
    .slice(2, -2)
    .split(" | ");

  assert.equal(planRow[sHeaders.indexOf("Observed turns")], "7");
  assert.equal(planRow[sHeaders.indexOf("Coverage")], "partial");
  assert.equal(planRow[sHeaders.indexOf("Matched turns")], "5");
});

test("Summary qualifies missing host turns without degrading Platform delegates and preserves sparse zero User turns", () => {
  const pricer = testPricer();

  // Missing host usage + session delegate -> Summary partial, Platform delegates and Stage unqualified
  const delegateOnly = renderDiagnostics(
    [
      facts({
        collection: {
          completed: 5,
          incomplete: 1,
          corrupt: 0,
          unreadable: 0,
          storageFailed: 0,
        },
        invocations: [
          invocation({
            usageSource: "session",
            usage: {
              input: 1000,
              output: 100,
              turns: 4,
              toolCalls: 2,
              toolTurns: 1,
              models: {
                "gpt-6-sol": {
                  input: 1000,
                  output: 100,
                  turns: 4,
                  toolCalls: 2,
                  toolTurns: 1,
                },
              },
            },
          }),
        ],
      }),
    ],
    pricer
  ).text;

  assert.match(
    delegateOnly,
    /LLM ≥4 \(2 unmeasured\) · Tool calls ≥2 \(≥1\) \(2 unmeasured\) · Captured toolkit calls 6 \(partial\) \(excl\. report\/diagnostics\)/u
  );
  assert.match(
    defined(delegateOnly.split("### Spend & Turns by Role")[1]),
    /\| Platform delegates \|[^|]+\|[^|]+\|[^|]+\|[^|]+\| n\/a \| 4 \| 2 \(1\) \|/u
  );
  assert.match(
    defined(delegateOnly.split("### Spend & Turns by Stage")[1]),
    /Stage totals use measured usage groups\. The Summary flags missing host or subagent data\./u
  );
  assert.match(
    defined(delegateOnly.split("### Spend & Turns by Stage")[1]),
    /\| code review \|[^|]+\|[^|]+\|[^|]+\|[^|]+\| — \| 4 \| 2 \(1\) \|/u
  );

  // Incomplete host notes.host degrades Summary and Host role User turns to —, and marks Host/plan stage Cache hit & turns (partial)
  const incompleteHost = renderDiagnostics(
    [
      facts({
        hostUsages: [
          {
            platform: "claude",
            userTurns: 2,
            userTurnsByStage: { plan: 2 },
            notes: { host: { "unparsed lines": 1 } },
            rows: [
              {
                stage: "plan",
                role: "host",
                model: "claude-opus-5-5",
                effort: null,
                input: 100,
                cacheRead: 50,
                output: 10,
                turns: 2,
              },
            ],
          },
        ],
        invocations: [],
      }),
    ],
    pricer
  ).text;

  assert.match(incompleteHost, /Turns: User — · LLM ≥2 \(1 unmeasured\)/u);
  assert.match(
    defined(incompleteHost.split("### Spend & Turns by Role")[1]),
    /\| Host \|[^|]+\|[^|]+\|[^|]+\|[^|]+\| — \|/u
  );
  assert.match(
    defined(incompleteHost.split("### Spend & Turns by Role")[1]),
    /\| Host \|[^|]+\|[^|]+\|[^|]+\| 33% \(partial\) \| — \| ≥2 \(1 unmeasured\) \|/u
  );
  assert.match(
    defined(incompleteHost.split("### Spend & Turns by Stage")[1]),
    /\| plan \|[^|]+\|[^|]+\|[^|]+\| 33% \(partial\) \| — \| ≥2 \(1 unmeasured\) \|/u
  );

  // Sparse userTurnsByStage on complete host -> zero-turn stage renders 0; multi-run sums 2 + 0 = 2
  const runA = facts({
    hostUsages: [
      {
        platform: "claude",
        userTurns: 2,
        userTurnsByStage: { plan: 2 },
        rows: [
          {
            stage: "plan",
            role: "host",
            model: "claude-opus-5-5",
            effort: null,
            input: 100,
            output: 10,
            turns: 2,
          },
        ],
      },
    ],
    invocations: [],
  });

  const runB = facts({
    hostUsages: [
      {
        platform: "claude",
        userTurns: 1,
        userTurnsByStage: { implementation: 1 },
        rows: [
          {
            stage: "implementation",
            role: "host",
            model: "claude-opus-5-5",
            effort: null,
            input: 100,
            output: 10,
            turns: 1,
          },
        ],
      },
    ],
    invocations: [],
  });

  const multiStage = defined(
    defined(
      renderDiagnostics([runA, runB], pricer).text.split(
        "### Spend & Turns by Stage"
      )[1]
    ).split("## ")[0]
  );

  assert.match(multiStage, /\| plan \|[^|]+\|[^|]+\|[^|]+\|[^|]+\| 2 \|/u);
  assert.match(
    multiStage,
    /\| implementation \|[^|]+\|[^|]+\|[^|]+\|[^|]+\| 1 \|/u
  );
});

test("Cache hit marks missing host usage (partial) in Summary only and distinguishes zero-token from unmeasured units", () => {
  const pricer = testPricer();

  // Delegate cache counters with missing host -> Summary Cache hit (partial), Stage code review unqualified
  const delegateCacheOnly = renderDiagnostics(
    [
      facts({
        invocations: [
          invocation({
            usageSource: "session",
            usage: {
              input: 1000,
              cacheRead: 500,
              output: 100,
              turns: 2,
              models: {
                "gpt-6-sol": {
                  input: 1000,
                  cacheRead: 500,
                  output: 100,
                  turns: 2,
                },
              },
            },
          }),
        ],
      }),
    ],
    pricer
  ).text;

  assert.match(delegateCacheOnly, /Cache hit: 33% \(partial\)/u);
  assert.match(
    defined(delegateCacheOnly.split("### Spend & Turns by Stage")[1]),
    /\| code review \|[^|]+\|[^|]+\|[^|]+\| 33% \|/u
  );

  // Measured zero-token unit does not mark Cache hit (partial); wholly unmeasured unit does
  const completeHost: HostUsageFacts = {
    platform: "claude",
    userTurns: 1,
    userTurnsByStage: { "code review": 1 },
    rows: [
      {
        stage: "code review",
        role: "host" as const,
        model: "claude-opus-5-5",
        effort: null,
        input: 0,
        output: 0,
        turns: 1,
      },
    ],
  };

  const withZeroToken = renderDiagnostics(
    [
      facts({
        hostUsages: [completeHost],
        invocations: [
          invocation({
            usageSource: "session",
            usage: {
              input: 1000,
              cacheRead: 1000,
              output: 100,
              turns: 2,
              models: {
                "gpt-6-sol": {
                  input: 1000,
                  cacheRead: 1000,
                  output: 100,
                  turns: 2,
                },
              },
            },
          }),
          invocation({
            usageSource: "session",
            usage: { input: 0, output: 0 },
          }),
        ],
      }),
    ],
    pricer
  ).text;

  assert.match(withZeroToken, /Cache hit: 50%\n/u);

  const withUnmeasured = renderDiagnostics(
    [
      facts({
        hostUsages: [completeHost],
        invocations: [
          invocation({
            usageSource: "session",
            usage: {
              input: 1000,
              cacheRead: 1000,
              output: 100,
              turns: 2,
              models: {
                "gpt-6-sol": {
                  input: 1000,
                  cacheRead: 1000,
                  output: 100,
                  turns: 2,
                },
              },
            },
          }),
          bare(),
        ],
      }),
    ],
    pricer
  ).text;

  assert.match(withUnmeasured, /Cache hit: 50% \(partial\)/u);
});

test("Cache hit distinguishes missing vs zero, waste qualifies incomplete denominator, and override rates warn in Summary", () => {
  const overridePricer = resolvePricing(
    {
      asOf: "2026-11-23",
      source: ["test"],
      models: {
        "gpt-6-sol": { rates: { input: 2, output: 10 } },
        "claude-opus-5-5": { rates: { input: 15, output: 75 } },
      },
    },
    { "tiny-override": { rates: { input: 0.01, output: 0.01 } } }
  );

  const { text } = renderDiagnostics(
    [
      facts({
        invocations: [
          invocation({
            model: "gpt-6-sol",
            usage: { input: 1000, output: 100 },
          }),
          invocation({
            model: "gpt-6-sol",
            effort: "low",
            usage: { input: 1000, cacheRead: 0, output: 100 },
          }),
          invocation({
            model: "claude-opus-5-5",
            usage: { input: 10_000, output: 1000 },
          }),
          invocation({
            model: "claude-opus-5-5",
            effort: "low",
            usage: { input: 9000, output: 1000 },
          }),
          invocation({
            model: "claude-opus-5-5",
            effort: "high",
            usage: { input: 8000, output: 1000 },
          }),
          invocation({
            model: "claude-opus-5-5",
            effort: "xhigh",
            usage: { input: 7000, output: 1000 },
          }),
          invocation({
            model: "tiny-override",
            effort: "low",
            usage: { input: 100, output: 10 },
            nudge: true,
          }),
          invocation({
            model: "unpriced-model",
            usage: { input: 100, output: 10 },
          }),
        ],
      }),
    ],
    overridePricer
  );

  assert.match(text, /- Rate warning: 1 override rate applied/u);
  assert.match(text, /Cache hit: 0% \(partial\)/u);
  assert.match(text, /Waste \/ recovery:.*\(partial\)/u);
});

test("Review health shows per-round rows, a measured native-then-CLI span, unmeasured hostTurns, and uncompacted empty phases", () => {
  const review = "review-1234567890abcdef";

  const { text } = renderDiagnostics(
    [
      facts({
        phases: [
          { key: "plan", name: "plan", outcome: "ok", wallMs: 400 },
          { key: "delegate", name: "delegate", outcome: "ok", wallMs: 300 },
        ],
        reviews: [
          { phase: review, round: 1, accepted: 1, rejected: 0 },
          { phase: review, round: 2, accepted: 0, rejected: 1 },
        ],
        roundTiming: [
          {
            review,
            round: 1,
            slots: [
              {
                slot: "codex[0]",
                attempts: [{ surface: "cli", startMs: 0, endMs: 5000 }],
              },
            ],
          },
          {
            review,
            round: 2,
            slots: [
              {
                slot: "codex[0]",
                attempts: [
                  { surface: "cli", startMs: 0, endMs: 3000 },
                  { surface: "native" },
                ],
              },
            ],
          },
        ],
        roundWorkload: [
          {
            review,
            round: 1,
            calls: { total: 1, phases: [] },
            hostTokens: 100,
            hostTurns: 4,
            reviewerTurns: 2,
          },
          {
            review,
            round: 2,
            calls: { total: 1, phases: [] },
            reviewerTurns: 1,
          },
        ],
        invocations: [],
      }),
    ],
    testPricer()
  );

  assert.match(text, /Host turns ≥4 \(1 unmeasured\)/u);
  assert.match(
    text,
    /\| review-1234567890abcdef \| 1\/2 \| 5s \| 4 \| 2 \| 1 \| 0 \| — \|/u
  );
  assert.match(
    text,
    /\| review-1234567890abcdef \| 2\/2 \| 3s \| — \| 1 \| 0 \| 1 \| — \|/u
  );
  assert.match(text, /\| plan, delegate \| ok \| <1s \|/u);

  // Legacy partial-only collection without completed/incomplete does not emit Toolkit calls 0,
  // and multi-run identical review/round IDs retain separate round rows.
  const reviewRun = (n: number) =>
    facts({
      collection: { storageFailed: 1 },
      reviews: [
        { phase: review, round: 1, accepted: n, rejected: 0 },
        { phase: review, round: 3, accepted: 0, rejected: 1 },
      ],
      roundWorkload: [
        {
          review,
          round: 1,
          calls: { total: 1, phases: [] },
          hostTurns: n,
          reviewerTurns: 1,
        },
        {
          review,
          round: 3,
          calls: { total: 1, phases: [] },
          hostTurns: 1,
          reviewerTurns: 1,
        },
      ],
    });

  const multiRun = renderDiagnostics(
    [reviewRun(2), reviewRun(3)],
    testPricer()
  ).text;

  assert.match(
    multiRun,
    /Review-window toolkit calls 4 \(excl\. report\/diagnostics\)/u
  );
  assert.match(
    multiRun,
    /- 2 reviews · 4 rounds · Host turns 7 · Reviewer turns 4/u
  );
  assert.match(
    multiRun,
    /\| 1 \| review-1234567890abcdef \| 1\/3 \| — \| 2 \|/u
  );
  assert.match(
    multiRun,
    /\| 2 \| review-1234567890abcdef \| 3\/3 \| — \| 1 \|/u
  );
});

// SECTION: Count values, markers, and response gap rows

const sectionOf = (text: string, heading: string, next: string) =>
  defined(defined(text.split(heading)[1]).split(next)[0]);

const lineOf = (text: string, prefix: string) =>
  defined(text.split("\n").find((line) => line.startsWith(prefix)));

const cellsOf = (line: string) => line.slice(2, -2).split(" | ");

const roleSection = (text: string) =>
  sectionOf(text, "### Spend & Turns by Role", "### Spend & Turns by Stage");

const stageSection = (text: string) =>
  sectionOf(text, "### Spend & Turns by Stage", "## Cost drivers");

test("count value: exact totals print the plain sum when every unit is measured", () => {
  const { text } = renderDiagnostics([
    facts({
      hostUsages: [
        {
          platform: "claude",
          rows: [
            {
              stage: "plan",
              role: "host",
              model: "m",
              effort: null,
              input: 10,
              output: 2,
              turns: 3,
              toolCalls: 2,
              toolTurns: 1,
            },
            {
              stage: "plan",
              role: "subagent",
              model: "m",
              effort: null,
              input: 20,
              output: 3,
              turns: 4,
              toolCalls: 1,
              toolTurns: 1,
            },
          ],
          userTurns: 5,
          subagentCount: 1,
        },
      ],
      invocations: [],
    }),
  ]);

  assert.match(
    text,
    /^- Turns: User 5 · LLM 7 · Tool calls 3 \(2\) · Captured toolkit calls —$/mu
  );

  const host = cellsOf(lineOf(roleSection(text), "| Host |"));

  assert.equal(host[5], "5");
  assert.equal(host[6], "3");
});

test("count value: a unit without the value gives a lower bound with its unmeasured count", () => {
  const { text } = renderDiagnostics([
    facts({
      hostUsages: [
        {
          platform: "claude",
          rows: [
            {
              stage: "plan",
              role: "host",
              model: "m",
              effort: null,
              input: 10,
              output: 2,
              turns: 3,
              toolCalls: 2,
              toolTurns: 1,
            },
            {
              stage: "plan",
              role: "subagent",
              model: "m",
              effort: null,
              input: 20,
              output: 3,
            },
          ],
          userTurns: 5,
        },
      ],
      invocations: [],
    }),
  ]);

  assert.match(
    text,
    /^- Turns: User 5 · LLM ≥3 \(1 unmeasured\) · Tool calls ≥2 \(≥1\) \(1 unmeasured\) · Captured toolkit calls —$/mu
  );
});

test("count value: a host reader note counts the host role as one unmeasured unit", () => {
  const { text } = renderDiagnostics([
    facts({
      hostUsages: [
        {
          platform: "claude",
          rows: [
            {
              stage: "plan",
              role: "host",
              model: "m",
              effort: null,
              input: 10,
              output: 2,
              turns: 3,
            },
            {
              stage: "plan",
              role: "subagent",
              model: "m",
              effort: null,
              input: 20,
              output: 3,
              turns: 4,
            },
          ],
          notes: { host: { "unparsed lines": 2 } },
        },
      ],
      invocations: [],
    }),
  ]);

  assert.match(text, /^- Turns: User — · LLM ≥7 \(1 unmeasured\) · /mu);
  assert.equal(
    cellsOf(lineOf(roleSection(text), "| Host |"))[6],
    "≥3 (1 unmeasured)"
  );
  assert.equal(cellsOf(lineOf(roleSection(text), "| Subagents |"))[6], "4");
});

test("count value: a failed host read adds two unmeasured units to each total and one to its rows", () => {
  const { text } = renderDiagnostics([
    facts({
      hostUsages: [
        {
          platform: "claude",
          rows: [
            {
              stage: "plan",
              role: "host",
              model: "m",
              effort: null,
              input: 10,
              output: 2,
              turns: 3,
            },
          ],
          unavailable: "read-error:EACCES",
        },
      ],
      invocations: [
        invocation({ usage: { input: 1000, output: 40, turns: 4 } }),
      ],
    }),
  ]);

  assert.match(text, /^- Turns: User — · LLM ≥7 \(2 unmeasured\) · /mu);
  assert.equal(
    cellsOf(lineOf(roleSection(text), "| Host |"))[6],
    "≥3 (1 unmeasured)"
  );
  assert.equal(
    cellsOf(lineOf(roleSection(text), "| Platform delegates |"))[6],
    "4"
  );
  assert.equal(
    cellsOf(lineOf(stageSection(text), "| plan |"))[6],
    "≥3 (1 unmeasured)"
  );
  assert.equal(cellsOf(lineOf(stageSection(text), "| code review |"))[6], "4");
});

test("count value: a total with no unit of the value prints a dash", () => {
  const { text } = renderDiagnostics([
    facts({
      invocations: [invocation({ usage: { input: 1000, output: 40 } })],
    }),
  ]);

  assert.match(text, /^- Turns: User — · LLM — · Tool calls — · /mu);
});

test("count value: a tool cell states each side and the unmeasured count of each lower bound", () => {
  const partialTools = renderDiagnostics([
    facts({
      hostUsages: [
        {
          platform: "claude",
          rows: [
            {
              stage: "plan",
              role: "host",
              model: "m",
              effort: null,
              input: 1,
              output: 1,
              turns: 3,
              toolCalls: 2,
              toolTurns: 1,
            },
            {
              stage: "plan",
              role: "subagent",
              model: "m",
              effort: null,
              input: 1,
              output: 1,
              turns: 4,
              toolTurns: 1,
            },
            {
              stage: "plan",
              role: "subagent",
              model: "m",
              effort: null,
              input: 1,
              output: 1,
              turns: 5,
            },
          ],
        },
      ],
      invocations: [],
    }),
  ]).text;

  assert.match(
    partialTools,
    /^- Turns: User — · LLM 12 · Tool calls ≥2 \(≥2\) \(2 \/ 1 unmeasured\) · /mu
  );

  const callsOnly = renderDiagnostics([
    facts({
      hostUsages: [
        {
          platform: "claude",
          rows: [
            {
              stage: "plan",
              role: "host",
              model: "m",
              effort: null,
              input: 1,
              output: 1,
              toolCalls: 12,
            },
          ],
        },
      ],
      invocations: [],
    }),
  ]).text;

  assert.match(
    callsOnly,
    /^- Turns: User — · LLM — · Tool calls 12 \(—\) · /mu
  );
});

test("count value: n/a marks a visible cell with no meaning and — keeps a cell with no value", () => {
  const { text } = renderDiagnostics([
    facts({
      hostUsages: [
        {
          platform: "claude",
          rows: [
            {
              stage: "plan",
              role: "host",
              model: "m",
              effort: null,
              input: 0,
              output: 0,
              cacheRead: 0,
            },
          ],
        },
      ],
      invocations: [],
    }),
  ]);

  const role = roleSection(text);
  const host = cellsOf(lineOf(role, "| Host |"));
  const subagents = cellsOf(lineOf(role, "| Subagents |"));
  const delegates = cellsOf(lineOf(role, "| Platform delegates |"));

  assert.equal(host[1], "n/a", "zero-token share of a group with usage");
  assert.equal(host[4], "n/a", "cache hit over a measured zero denominator");
  assert.equal(host[5], "—", "host user turns without a value");
  assert.equal(subagents[1], "—", "share of a group without usage");
  assert.equal(subagents[4], "—", "cache hit with no reporting unit");
  assert.equal(subagents[5], "n/a", "user turns of the subagent row");
  assert.equal(delegates[5], "n/a", "user turns of the Platform delegates row");
});

test("count value: none marks a Cost drivers notes cell without a note", () => {
  const { text } = renderDiagnostics([
    facts({
      hostUsages: [
        {
          platform: "claude",
          rows: [
            {
              stage: "plan",
              role: "host",
              model: "m",
              effort: null,
              input: 10,
              output: 2,
              turns: 1,
            },
          ],
        },
      ],
      invocations: [],
    }),
  ]);

  const drivers = sectionOf(text, "## Cost drivers", "## Review health");

  assert.equal(
    cellsOf(lineOf(drivers, "| host (no label) | host |")).at(-1),
    "none"
  );
});

test("count value: a collapsed notes cell without a note keeps a dash", () => {
  const { text } = renderDiagnostics([
    facts({
      hostUsages: [
        {
          platform: "claude",
          rows: [
            {
              stage: "plan",
              role: "host",
              model: "m",
              effort: null,
              input: 10,
              output: 2,
              turns: 1,
            },
          ],
        },
      ],
      invocations: [],
    }),
  ]);

  const tokensByStage = lineOf(text, "| plan | claude | host | m | — | 10 |");

  assert.equal(cellsOf(tokensByStage).at(-2), "—");
});

test("count value: each run without a host read adds its own response gap row", () => {
  const { rows: responses } = responseEvidence([
    facts({ invocations: [] }),
    facts({ invocations: [] }),
  ]);

  const hostGaps = responses.filter(
    (row) => row.role === "host" && row.basis === "unavailable"
  );

  assert.equal(hostGaps.length, 2);
});

test("count value: each delegate launch without responses in one stage adds its own response gap row", () => {
  const { rows: responses } = responseEvidence([
    facts({ invocations: [invocation(), invocation()] }),
  ]);

  const delegateGaps = responses.filter(
    (row) => row.role === "delegate" && row.basis === "unavailable"
  );

  assert.equal(delegateGaps.length, 2);
});

test("count value: two runs without a host read share one unavailable response row that prints an em dash", () => {
  const { text } = renderDiagnostics([
    facts({ invocations: [] }),
    facts({ invocations: [] }),
  ]);

  // A gap-only group has no measured unit, so countOf returns UNAVAILABLE and the cell prints `—`; the two units stay in the row count.
  assert.match(
    text,
    /^\| unattributed \| host \| unavailable \| — \| unavailable \| — \| — \| — \| — \|$/mu
  );
});

test("count value: a response group with an unmeasured row prints lower bounds for observed turns and tool counts", () => {
  const { text } = renderDiagnostics([
    facts({
      hostUsages: [
        {
          platform: "claude",
          rows: [
            {
              stage: "plan",
              role: "host",
              model: "m",
              effort: null,
              input: 10,
              output: 2,
              turns: 3,
            },
          ],
          responses: [
            {
              stage: "plan",
              role: "host",
              basis: "claude-assistant-message",
              coverage: "complete",
              agent: "host-1",
              observed: 3,
              uncachedInput: 10,
              toolCalls: 2,
              toolTurns: 1,
            },
            {
              stage: "plan",
              role: "host",
              basis: "claude-assistant-message",
              coverage: "unknown",
            },
          ],
        },
      ],
      invocations: [],
    }),
  ]);

  assert.match(
    text,
    /\| plan \| host \| claude-assistant-message \| ≥3 \(1 unmeasured\) \| partial \|/u
  );
  assert.match(
    text,
    /\| plan \| host \| claude-assistant-message \|.* \| ≥2 \(≥1\) \(1 unmeasured\) \|/u
  );
});

test("count value: a host read without a subagent has no subagent gap row, and a subagent usage row keeps it", () => {
  const hostRow = {
    stage: "plan" as const,
    role: "host" as const,
    model: "m",
    effort: null,
    input: 10,
    output: 2,
    turns: 3,
  };

  const hostResponse = {
    stage: "plan" as const,
    role: "host" as const,
    basis: "claude-assistant-message" as const,
    coverage: "complete" as const,
    agent: "host-1",
    observed: 3,
    uncachedInput: 10,
  };

  const measured = renderDiagnostics([
    facts({
      hostUsages: [
        {
          platform: "claude",
          rows: [hostRow],
          responses: [hostResponse],
          userTurns: 5,
        },
      ],
      invocations: [],
    }),
  ]).text;

  assert.match(measured, /^- Turns: User 5 · LLM 3 · /mu);
  assert.ok(!measured.includes("| unattributed | subagent | unavailable |"));
  assert.match(
    measured,
    /\| plan \| host \| claude-assistant-message \| 3 \| complete \|/u
  );

  const withSubagent = renderDiagnostics([
    facts({
      hostUsages: [
        {
          platform: "claude",
          rows: [
            hostRow,
            {
              stage: "plan",
              role: "subagent",
              model: "m",
              effort: null,
              input: 20,
              output: 3,
              turns: 4,
            },
          ],
          responses: [hostResponse],
          userTurns: 5,
        },
      ],
      invocations: [],
    }),
  ]).text;

  assert.ok(withSubagent.includes("| unattributed | subagent | unavailable |"));
});

test("count value: limited joins the suffix beside a lower bound", () => {
  const { text } = renderDiagnostics([
    facts({
      hostUsages: [
        {
          platform: "claude",
          rows: [
            {
              stage: "plan",
              role: "host",
              model: "m",
              effort: null,
              input: 10,
              output: 2,
              turns: 3,
            },
          ],
        },
      ],
      invocations: [
        invocation({
          usageSource: "session",
          usage: { input: 1000, output: 40 },
          responses: [
            {
              stage: "code review",
              role: "subagent",
              basis: "codex-token-count",
              coverage: "complete",
              agent: "delegate-child-0123456789abcdef",
              observed: 4,
            },
          ],
        }),
      ],
    }),
  ]);

  assert.match(
    text,
    /^- Turns: User — · LLM ≥\d+ \(1 unmeasured, limited\) · /mu
  );
});

test("count value: the Review health bullet and round cell state reviewer launches that were not measured", () => {
  const review = "review-1234567890abcdef";

  const { text } = renderDiagnostics([
    facts({
      roundWorkload: [
        {
          review,
          round: 1,
          hostTurns: 3,
          reviewerTurns: 4,
          reviewerTurnsUnmeasured: 2,
        },
      ],
    }),
  ]);

  assert.match(
    text,
    /^- 1 review · 1 round · Host turns 3 · Reviewer turns ≥4 \(2 unmeasured\)$/mu
  );
  assert.equal(
    cellsOf(lineOf(text, "| review-1234567890abcdef | 1/1 |"))[4],
    "≥4 (2 unmeasured)"
  );
});

test("count value: no visible summary line nests one parenthesised qualifier in another", () => {
  const { text } = renderDiagnostics(
    [
      facts({
        invocations: [
          invocation({
            model: "bounded-model",
            usageSource: "session",
            usage: { input: 10_000, output: 1000, turns: 2 },
            slot: "codex[0]",
            subject: "1111222233334444",
            attempt: 1,
            wrapUp: true,
            superseded: true,
          }),
        ],
      }),
    ],
    testPricer()
  );

  assert.doesNotMatch(
    sectionOf(text, "## Summary", "### Spend & Turns by Role"),
    /\([^()\n]*\(/u
  );
});

// SECTION: Capture span and coverage gaps

const SPAN_START = 1_700_000_000_000;
const SPAN_3H58M = 14_280_000;

test("capture span: one complete span prints beside the toolkit time and no duration is labelled measured", () => {
  const text = render([
    facts({ captureSpan: { start: SPAN_START, end: SPAN_START + SPAN_3H58M } }),
  ]);

  assert.match(
    text,
    /^- Runs: 1 · Verb: review · Level: medium · Host: claude · OS: windows · Capture span: 3h 58m 0s · Toolkit time: 1h 2m 3s$/mu
  );
  assert.doesNotMatch(text, /Measured duration/u);
});

test("capture span: a lower-bound span prints with a ≥ marker", () => {
  const text = render([
    facts({
      captureSpan: {
        start: SPAN_START,
        end: SPAN_START + SPAN_3H58M,
        lowerBound: true,
      },
    }),
  ]);

  assert.match(text, /· Capture span: ≥3h 58m 0s · Toolkit time: 1h 2m 3s$/mu);
});

test("capture span: a run without a span prints a dash", () => {
  assert.match(
    render([facts()]),
    /· Capture span: — · Toolkit time: 1h 2m 3s$/mu
  );
});

test("capture span: two runs span the earliest start to the latest end, not the sum of their spans", () => {
  const disjoint = render([
    facts({ captureSpan: { start: 1000, end: 2000 } }),
    facts({ captureSpan: { start: 5000, end: 9000 } }),
  ]);

  const overlapping = render([
    facts({ captureSpan: { start: 1000, end: 6000 } }),
    facts({ captureSpan: { start: 4000, end: 9000 } }),
  ]);

  for (const text of [disjoint, overlapping]) {
    assert.match(text, /· Capture span: 8s · Toolkit time: 2h 4m 6s$/mu);
  }
});

test("capture span: a run without a span beside a run with one prints a lower bound", () => {
  const text = render([
    facts({ captureSpan: { start: 1000, end: 2000 } }),
    facts(),
  ]);

  assert.match(text, /· Capture span: ≥1s · Toolkit time: 2h 4m 6s$/mu);
});

const spanOf = (runs: RunFacts[]) =>
  whole(renderDiagnostics(runs, testPricer()).model).summary.captureSpanMs;

test("capture span: the JSON holds the span in milliseconds as an exact value, a lower bound or an unavailable state", () => {
  assert.deepEqual(
    spanOf([facts({ captureSpan: { start: 1000, end: 6000 } })]),
    { state: "exact", value: 5000 }
  );
  assert.deepEqual(
    spanOf([facts({ captureSpan: { start: 1000, end: 2000 } }), facts()]),
    { state: "lowerBound", value: 1000, unmeasured: 1 }
  );
  assert.deepEqual(spanOf([facts()]), { state: "unavailable" });
});

test("capture span: sanitizeFacts drops a span that ends before it starts and keeps the lower-bound flag", () => {
  assert.equal(
    sanitizeFacts({
      ...facts(),
      captureSpan: { start: 9000, end: 1000 },
    }).captureSpan,
    undefined
  );
  assert.deepEqual(
    sanitizeFacts({
      ...facts(),
      captureSpan: { start: 1000, end: 5000, lowerBound: true },
    }).captureSpan,
    { start: 1000, end: 5000, lowerBound: true }
  );
});

// SECTION: Coverage gap fixtures

const measuredHostUsage = (): HostUsageFacts => ({
  platform: "claude",
  rows: [
    {
      stage: "plan",
      role: "host",
      model: "claude-opus-5-5",
      effort: null,
      input: 10,
      output: 2,
    },
    {
      stage: "plan",
      role: "subagent",
      model: "claude-haiku-5",
      effort: null,
      input: 20,
      output: 3,
    },
  ],
  userTurns: 2,
  subagentCount: 1,
  maxSubagentDepth: 1,
});

const measuredDelegate = (overrides: Partial<InvocationFacts> = {}) =>
  invocation({
    usageSource: "session",
    usage: { input: 1000, cacheRead: 2000, output: 40 },
    ...overrides,
  });

const measuredRun = (overrides: Partial<RunFacts> = {}) =>
  facts({
    hostUsages: [measuredHostUsage()],
    invocations: [measuredDelegate()],
    ...overrides,
  });

const coverageWarnings = (subject: RunFacts) =>
  renderDiagnostics([subject], testPricer())
    .text.split("\n")
    .filter((line) => line.startsWith("- Coverage warning:"));

test("coverage gap: a fully measured run shows no coverage warning and states the scope line once", () => {
  const subject = measuredRun();

  assert.deepEqual(coverageWarnings(subject), []);
  assert.equal(
    renderDiagnostics([subject], testPricer()).text.split(
      "Full conversation totals:"
    ).length - 1,
    1
  );
});

test("coverage gap: a successful host read with no subagent row shows no warning", () => {
  const hostRow = defined(measuredHostUsage().rows[0]);

  const subject = measuredRun({
    hostUsages: [{ ...measuredHostUsage(), rows: [hostRow] }],
  });

  assert.deepEqual(coverageWarnings(subject), []);
});

test("coverage gap: a subagent reader note is the only reason and sets partial", () => {
  const subject = measuredRun({
    hostUsages: [
      {
        ...measuredHostUsage(),
        notes: { subagent: { "read budget reached": 1 } },
      },
    ],
  });

  assert.deepEqual(coverageWarnings(subject), [
    "- Coverage warning: partial (read budget reached)",
  ]);
});

// SECTION: Host usage records of several host sessions

const opencodeUsage = (): HostUsageFacts => ({
  platform: "opencode",
  rows: [
    {
      stage: "implementation",
      role: "host",
      model: "claude-haiku-5",
      effort: null,
      input: 400,
      output: 50,
      reasoningInOutput: false,
    },
  ],
  userTurns: 1,
  subagentCount: 0,
  maxSubagentDepth: 0,
});

const twoHostRun = (overrides: Partial<RunFacts> = {}) =>
  measuredRun({
    hosts: ["claude", "opencode"],
    hostUsages: [measuredHostUsage(), opencodeUsage()],
    ...overrides,
  });

test("host usage records aggregate like runs: two platforms keep their own host segments in the platform table, Cost drivers and Summary", () => {
  const { text, model } = renderDiagnostics([twoHostRun()], testPricer());

  assert.match(text, /\| claude \|[^\n]*host measured/u);
  assert.match(text, /\| opencode \|[^\n]*host measured/u);
  assert.match(text, /- Host: claude, opencode/u);

  const { summary } = whole(model);

  assert.deepEqual(summary.userTurns, { state: "exact", value: 3 });
  assert.deepEqual(summary.subagents, { state: "exact", value: 1 });
  assert.deepEqual(summary.maxSubagentDepth, { state: "exact", value: 1 });

  const drivers = defined(
    defined(text.split("## Cost drivers")[1]).split("## Findings")[0]
  );

  assert.match(drivers, /claude/u);
  assert.match(drivers, /opencode/u);
});

const lowCacheUsage = (platform: string): HostUsageFacts => ({
  platform,
  rows: [
    {
      stage: "implementation",
      role: "host",
      model: "m",
      effort: null,
      input: 200_000,
      cacheRead: 0,
      output: 10,
      turns: 1,
    },
  ],
});

test("host usage records aggregate like runs: an H10 finding names the platform of the record it comes from", () => {
  const { text } = renderDiagnostics(
    [
      facts({
        hostUsages: [lowCacheUsage("claude"), lowCacheUsage("opencode")],
      }),
    ],
    testPricer()
  );

  assert.match(text, /claude host: cache-read share/u);
  assert.match(text, /opencode host: cache-read share/u);
});

test("host usage records aggregate like runs: each agent prices with its own record's reasoningInOutput", () => {
  const reasoned = { input: 1000, output: 100, reasoning: 100 };

  const record = (
    platform: string,
    agent: string,
    reasoningInOutput: boolean
  ): HostUsageFacts => ({
    platform,
    rows: [
      {
        stage: "implementation",
        role: "host",
        model: "claude-haiku-5",
        effort: null,
        input: 1,
        output: 1,
        reasoningInOutput,
      },
    ],
    agentsDropped: false,
    responses: [hostAgent({ agent, models: { "claude-haiku-5": reasoned } })],
  });

  const subject = facts({
    hostUsages: [
      record("claude", "subagent-1", true),
      record("opencode", "subagent-2", false),
    ],
  });

  const costOf = (id: string) => {
    const { cost } = agentRowOf(id, subject, testPricer());

    return defined(cost);
  };

  // Rates are per million tokens: 1000 input at 0.25 and 100 output at 1.25; the separate reasoning adds 100 at 1.25.
  const inOutput = costOf("subagent-1");
  const apart = costOf("subagent-2");

  assert.ok("low" in inOutput && "low" in apart);
  assert.ok(Math.abs(inOutput.low - 375e-6) < 1e-9);
  assert.ok(Math.abs(apart.low - 500e-6) < 1e-9);
});

test("host usage records aggregate like runs: a record lacking user turns, subagent count and depth makes the totals lower bounds", () => {
  const partial: HostUsageFacts = {
    platform: "opencode",
    rows: opencodeUsage().rows,
  };

  const { model } = renderDiagnostics(
    [twoHostRun({ hostUsages: [measuredHostUsage(), partial] })],
    testPricer()
  );

  const { summary } = whole(model);

  assert.deepEqual(summary.userTurns, {
    state: "lowerBound",
    value: 2,
    unmeasured: 1,
  });
  assert.deepEqual(summary.subagents, {
    state: "lowerBound",
    value: 1,
    unmeasured: 1,
  });
  assert.deepEqual(summary.maxSubagentDepth, { state: "unavailable" });
});

test("host usage records aggregate like runs: an unread record and the unread count give the coverage reason beside the unavailable gap", () => {
  const subject = twoHostRun({
    hostUsages: [
      measuredHostUsage(),
      { platform: "opencode", rows: [], unavailable: "host id not captured" },
    ],
    unreadHostSessions: 1,
  });

  const [warning] = coverageWarnings(subject);

  assert.match(defined(warning), /host sessions unread 1/u);
  assert.match(defined(warning), /host usage unavailable/u);
  assert.deepEqual(coverageWarnings(twoHostRun()), []);
});

test("host usage records aggregate like runs: sanitizeFacts keeps every record and the unread count, and drops the read's alias chain and round rows", () => {
  const clean = sanitizeFacts(
    // SAFETY: the extra keys model a raw read result that a caller stored by mistake.
    facts({
      hostUsages: [
        {
          ...measuredHostUsage(),
          aliasNext: { host: 1, subagent: 1 },
          roundRows: [],
        } as HostUsageFacts,
        opencodeUsage(),
      ],
      unreadHostSessions: 2.5,
    })
  );

  assert.deepEqual(
    clean.hostUsages?.map((record) => record.platform),
    ["claude", "opencode"]
  );
  assert.equal(
    clean.hostUsages?.some((record) => "aliasNext" in record),
    false
  );
  assert.equal(
    clean.hostUsages?.some((record) => "roundRows" in record),
    false
  );
  assert.equal(clean.unreadHostSessions, undefined);
  assert.equal(
    sanitizeFacts(facts({ unreadHostSessions: 2 })).unreadHostSessions,
    2
  );
});

test("coverage gap: a failed host read reports both role reasons", () => {
  const subject = measuredRun({
    hostUsages: [{ platform: "claude", rows: [], unavailable: "no adapter" }],
  });

  assert.deepEqual(coverageWarnings(subject), [
    "- Coverage warning: partial (host usage unavailable, subagent usage unavailable)",
  ]);
});

test("coverage gap: a host model without a rate reports partial with the pricing reason", () => {
  const [hostRow, subagentRow] = measuredHostUsage().rows;

  const subject = measuredRun({
    hostUsages: [
      {
        ...measuredHostUsage(),
        rows: [
          { ...defined(hostRow), model: "unrated-model" },
          defined(subagentRow),
        ],
      },
    ],
  });

  assert.deepEqual(coverageWarnings(subject), [
    "- Coverage warning: partial (unpriced model)",
  ]);
});

test("coverage gap: a session-measured delegate with an incomplete transcript reports partial with its reason", () => {
  const subject = measuredRun({
    invocations: [measuredDelegate({ coverage: ["transcript unavailable"] })],
  });

  assert.deepEqual(coverageWarnings(subject), [
    "- Coverage warning: partial (delegate coverage: transcript unavailable)",
  ]);
});

test("coverage gap: a second host name alone adds no coverage reason", () => {
  const subject = measuredRun({ hosts: ["claude", "codex"] });

  assert.deepEqual(coverageWarnings(subject), []);
});

// SECTION: Agent identity, role column and list caps

const agentPhases = [
  {
    key: "build",
    name: "implementation",
    outcome: "complete",
    wallMs: 60_000,
  },
  {
    key: "check",
    name: "code review",
    outcome: "complete",
    wallMs: 60_000,
  },
];

const hostAgent = (
  overrides: Partial<HostResponseAggregate> = {}
): HostResponseAggregate => ({
  stage: "implementation",
  role: "subagent",
  basis: "claude-assistant-message",
  coverage: "complete",
  observed: 2,
  uncachedInput: 3,
  ...overrides,
});

const delegateAgent = (
  overrides: Partial<DelegateResponseFacts> = {}
): DelegateResponseFacts => ({
  stage: "implementation",
  role: "delegate",
  basis: "claude-assistant-message",
  coverage: "complete",
  observed: 2,
  ...overrides,
});

const hostUsageWith = (
  responses: HostResponseAggregate[],
  overrides: JsonObject = {}
) => ({
  platform: "claude",
  rows: [],
  agentsDropped: false,
  responses,
  ...overrides,
});

const hostIdentities = (count: number, overrides: JsonObject = {}) =>
  hostUsageWith(
    Array.from({ length: count }, (_, index) =>
      hostAgent({ agent: `subagent-${index + 1}` })
    ),
    overrides
  );

// NOTE: A delegate identity is `delegate-` and a 16-hex digest; a subagent of a delegate uses `delegate-child-`.
const delegateIdOf = (ordinal: number, child = false) =>
  `delegate-${child ? "child-" : ""}${ordinal.toString(16).padStart(16, "0")}`;

const agentTableOf = (text: string) =>
  defined(
    defined(text.split("### Turns & context efficiency by agent")[1]).split(
      "</details>"
    )[0]
  );

test("dispatch role column: each launch role prints on its agent row, and a record with no role prints unknown", () => {
  const roles = [
    "explorer",
    "utility",
    "writer",
    "reviewer",
    "child-orchestrator",
    "unknown",
    undefined,
  ] as const;

  const { text } = renderDiagnostics(
    [
      facts({
        hostUsages: [
          hostUsageWith(
            roles.map((dispatchRole, index) =>
              hostAgent({
                agent: `subagent-${index + 1}`,
                ...(dispatchRole !== undefined && { dispatchRole }),
              })
            )
          ),
        ],
      }),
    ],
    testPricer()
  );

  const section = agentTableOf(text);

  assert.match(
    section,
    /^\| Stage \| Role \| Agent \| Dispatch role \| Model \| Cost \| Event basis \|/mu
  );

  for (const [index, role] of roles.entries()) {
    assert.match(
      section,
      new RegExp(
        `\\| implementation \\| subagent \\| subagent-${index + 1} \\| ${role ?? "unknown"} \\|`,
        "u"
      )
    );
  }
});

test("dispatch role column: a subagent of a delegate and a delegate with no role field print unknown, a reviewer launch prints reviewer", () => {
  const { text } = renderDiagnostics(
    [
      facts({
        phases: agentPhases,
        invocations: [
          invocation({
            phase: "build",
            responses: [
              delegateAgent({
                agent: delegateIdOf(1),
                dispatchRole: "reviewer",
              }),
              delegateAgent({ agent: delegateIdOf(2) }),
              delegateAgent({
                role: "subagent",
                agent: delegateIdOf(3, true),
              }),
            ],
          }),
        ],
      }),
    ],
    testPricer()
  );

  const section = agentTableOf(text);

  assert.match(
    section,
    /\| implementation \| delegate \| delegate-1 \| reviewer \|/u
  );
  assert.match(
    section,
    /\| implementation \| delegate \| delegate-2 \| unknown \|/u
  );
  assert.match(
    section,
    /\| implementation \| subagent \| delegate-child-1 \| unknown \|/u
  );
});

test("no-label count: native and delegate identities above the label cap count together, and one identity in two invocations counts once", () => {
  const { model } = renderDiagnostics(
    [
      facts({
        phases: agentPhases,
        hostUsages: [hostIdentities(32, { agentsDropped: false })],
        invocations: [
          invocation({
            phase: "build",
            agentsDropped: false,
            responses: [
              delegateAgent({ agent: delegateIdOf(1) }),
              delegateAgent({ agent: delegateIdOf(2) }),
              delegateAgent({ agent: delegateIdOf(3) }),
            ],
          }),
          invocation({
            phase: "build",
            agentsDropped: false,
            responses: [
              delegateAgent({ agent: delegateIdOf(3) }),
              delegateAgent({ agent: delegateIdOf(4) }),
            ],
          }),
        ],
      }),
    ],
    testPricer()
  );

  assert.deepEqual(whole(model).agents.noLabel, { state: "exact", value: 4 });
  // A cost driver never names a label that the agent table does not have.
  assert.deepEqual(
    whole(model).costDrivers.flatMap((driver) =>
      driver.groups.flatMap((g) => (g.role === "delegate" ? [g.agent] : []))
    ),
    ["—"]
  );
});

test("no-label count: a host read that dropped agents makes the count a lower bound of its unmeasured record", () => {
  const { model } = renderDiagnostics(
    [
      facts({
        phases: agentPhases,
        hostUsages: [hostIdentities(32, { agentsDropped: true })],
        invocations: [
          invocation({
            phase: "build",
            agentsDropped: false,
            responses: [delegateAgent({ agent: delegateIdOf(1) })],
          }),
        ],
      }),
    ],
    testPricer()
  );

  assert.deepEqual(whole(model).agents.noLabel, {
    state: "lowerBound",
    value: 1,
    unmeasured: 1,
  });
});

test("no-label count: a capture with no agentsDropped field is a lower bound with that record as its unmeasured count", () => {
  const { model } = renderDiagnostics(
    [
      facts({
        phases: agentPhases,
        hostUsages: [hostIdentities(32, { agentsDropped: false })],
        invocations: [
          invocation({
            phase: "build",
            responses: [delegateAgent({ agent: delegateIdOf(1) })],
          }),
        ],
      }),
    ],
    testPricer()
  );

  assert.deepEqual(whole(model).agents.noLabel, {
    state: "lowerBound",
    value: 1,
    unmeasured: 1,
  });
});

const priceableCounters = { input: 1000, output: 100 };

const agentRowOf = (
  id: string,
  subject: RunFacts,
  pricer: Pricer | undefined
) =>
  defined(
    whole(renderDiagnostics([subject], pricer).model).agents.rows.find(
      (row) => row.id === id
    )
  );

const labelledAgent = (id: string, subject: RunFacts) =>
  agentRowOf(id, subject, testPricer());

test("agent cost: a labelled agent with complete priced counters has a priced cost", () => {
  const subject = facts({
    hostUsages: [
      hostUsageWith([
        hostAgent({
          agent: "subagent-1",
          models: { "claude-haiku-5": priceableCounters },
        }),
      ]),
    ],
  });

  const row = labelledAgent("subagent-1", subject);

  const cost = defined(row.cost);

  assert.ok("low" in cost && cost.low > 0);
});

test("agent cost: a record with no counters, partial coverage, an unpriced model or no pricer makes the cost unavailable", () => {
  const withModels = (overrides: JsonObject) =>
    facts({
      hostUsages: [
        hostUsageWith([
          hostAgent({
            agent: "subagent-1",
            models: { "claude-haiku-5": priceableCounters },
            ...overrides,
          }),
        ]),
      ],
    });

  assert.equal(
    labelledAgent(
      "subagent-1",
      facts({
        hostUsages: [hostUsageWith([hostAgent({ agent: "subagent-1" })])],
      })
    ).cost,
    undefined
  );
  assert.equal(
    labelledAgent("subagent-1", withModels({ coverage: "partial" })).cost,
    undefined
  );
  assert.equal(
    labelledAgent(
      "subagent-1",
      withModels({ models: { "unpriced-model": priceableCounters } })
    ).cost,
    undefined
  );
  assert.equal(
    agentRowOf("subagent-1", withModels({}), undefined).cost,
    undefined
  );
});

test("agent cost: a delegate subagent has no counters and its cost is unavailable", () => {
  const subject = facts({
    phases: agentPhases,
    invocations: [
      invocation({
        phase: "build",
        responses: [
          delegateAgent({ role: "subagent", agent: delegateIdOf(3, true) }),
        ],
      }),
    ],
  });

  assert.equal(labelledAgent("delegate-child-1", subject).cost, undefined);
});

test("agent cost: review-stage records join the identity cost, and an unmeasured one makes it unavailable and partial", () => {
  const priced = (stage: HostResponseAggregate["stage"]) =>
    hostAgent({
      agent: "subagent-1",
      stage,
      models: { "claude-haiku-5": priceableCounters },
    });

  const lowOf = (subject: RunFacts) => {
    const { cost } = labelledAgent("subagent-1", subject);

    return cost !== undefined && "low" in cost ? cost.low : Number.NaN;
  };

  const one = lowOf(
    facts({ hostUsages: [hostUsageWith([priced("implementation")])] })
  );

  const both = lowOf(
    facts({
      hostUsages: [
        hostUsageWith([priced("implementation"), priced("code review")]),
      ],
    })
  );

  assert.equal(both, one * 2);

  const unmeasured = labelledAgent(
    "subagent-1",
    facts({
      hostUsages: [
        hostUsageWith([
          priced("implementation"),
          hostAgent({ agent: "subagent-1", stage: "code review" }),
        ]),
      ],
    })
  );

  assert.deepEqual(
    [unmeasured.cost, unmeasured.costPartial],
    [undefined, true]
  );
});

const listCapFacts = (overrides: Partial<RunFacts> = {}) =>
  facts({
    phases: agentPhases,
    ...overrides,
  });

const groundingOf = (ordinal: number) =>
  Array.from({ length: 20 }, (_, index) =>
    observation({
      id: `grounding-r${ordinal}-${index}`,
      evidence: `Grounding evidence ${ordinal}-${index}.`,
    })
  );

test("list cap: grounding rows stop at twenty for the report and print the omitted count", () => {
  const { text, model } = renderDiagnostics(
    [
      listCapFacts({ observations: groundingOf(1) }),
      listCapFacts({ observations: groundingOf(2) }),
    ],
    testPricer()
  );

  const rows = defined(text.split("### Grounding")[1])
    .split("\n")
    .filter((line) => /^\| (?:\d \| )?r\d-\d+ \|/u.test(line));

  assert.equal(rows.length, 20);
  assert.match(text, /\+20 omitted at the list cap/u);
  assert.equal(whole(model).omitted.groundingRows, 20);
});

test("list cap: rounds past cap, fix choices and step-backs stop at eight lines and print the omitted count", () => {
  const reviews = Array.from({ length: 9 }, (_, index) => [
    {
      phase: `review-${String(index).padStart(16, "a")}`,
      round: 1,
      accepted: 1,
      rejected: 0,
      cap: 1,
    },
    {
      phase: `review-${String(index).padStart(16, "a")}`,
      round: 2,
      accepted: 1,
      rejected: 0,
      cap: 1,
    },
  ]).flat();

  const reviewChoices = Array.from({ length: 9 }, (_, index) => ({
    phase: `review-${String(index).padStart(16, "a")}`,
    proposed: 1,
    alternative: 0,
    stepBacks: [{ round: 1, outcome: "patch" as const }],
  }));

  const { text, model } = renderDiagnostics(
    [listCapFacts({ reviews, reviewChoices })],
    testPricer()
  );

  assert.equal(
    text.split("\n").filter((line) => /^- Rounds past cap: (?!\+)/u.test(line))
      .length,
    8
  );
  assert.equal(
    text.split("\n").filter((line) => /^- Fix choices: (?!\+)/u.test(line))
      .length,
    8
  );
  assert.equal(
    text.split("\n").filter((line) => /^- Step-backs: (?!\+)/u.test(line))
      .length,
    8
  );
  assert.match(text, /- Rounds past cap: \+1 omitted at the list cap/u);
  assert.match(text, /- Fix choices: \+1 omitted at the list cap/u);
  assert.match(text, /- Step-backs: \+1 omitted at the list cap/u);
  assert.equal(whole(model).omitted.roundsPastCapLines, 1);
  assert.equal(whole(model).omitted.fixChoiceLines, 1);
  assert.equal(whole(model).omitted.stepBackLines, 1);
});

test("list cap: one step-back line keeps sixteen entries and prints the omitted count", () => {
  const stepBacks = Array.from({ length: 17 }, (_, index) => ({
    round: index + 1,
    outcome: "patch" as const,
  }));

  const { text } = renderDiagnostics(
    [
      listCapFacts({
        reviewChoices: [
          {
            phase: "review-aaaaaaaaaaaaaaaa",
            proposed: 0,
            alternative: 0,
            stepBacks,
          },
        ],
      }),
    ],
    testPricer()
  );

  assert.match(
    text,
    /^- Step-backs: .*R16 patch, \+1 omitted at the list cap$/mu
  );
  assert.doesNotMatch(text, /R17 patch/u);
});

test("list cap: hosts and operating systems stop at sixteen and eight values and print the omitted counts", () => {
  const runs = Array.from({ length: 17 }, (_, index) =>
    listCapFacts({
      host: `host-${String(index).padStart(2, "0")}`,
      hosts: [`host-${String(index).padStart(2, "0")}`],
      os: `os-${String(index).padStart(2, "0")}`,
    })
  );

  const { text } = renderDiagnostics(runs, testPricer());

  assert.match(text, /- Host: .*host-15, \+1 omitted at the list cap/u);
  assert.doesNotMatch(text, /host-16/u);
  assert.match(text, /OS: .*os-07, \+9 omitted at the list cap/u);
});

test("list cap: a report with no list at its cap prints no omitted count", () => {
  const { text } = renderDiagnostics([multiRoundFixture()], testPricer());

  assert.doesNotMatch(text, /\+\d+ omitted at the list cap/u);
});

// SAFETY: the bounded fixture is a complete run; every list above its cap comes from the run count.
// A host or OS token at its 40-character bound, unique per run.
const boundToken = (prefix: string, index: number) =>
  `${prefix}-${index}`.padEnd(40, "x");

const boundRun = (index: number) =>
  listCapFacts({
    host: boundToken("host", index),
    hosts: [boundToken("host", index)],
    os: boundToken("os", index),
    observations: Array.from({ length: 20 }, (_, n) =>
      observation({
        id: `grounding-${index}-${n}`,
        // The worst escape text of a 512-byte cell: each `<a` pair becomes `&lt;a`.
        evidence: "<a".repeat(256),
        impact: "<a".repeat(256),
        proposedFix: "<a".repeat(256),
      })
    ),
    hostUsages: [
      hostUsageWith(
        Array.from({ length: 32 }, (_, n) =>
          hostAgent({
            agent: `subagent-${n + 1}`,
            models: { "claude-haiku-5": priceableCounters },
          })
        )
      ),
    ],
    invocations: [
      invocation({
        phase: "build",
        agentsDropped: false,
        responses: Array.from({ length: 32 }, (_, n) =>
          delegateAgent({
            agent: delegateIdOf(n + 1),
            dispatchRole: "reviewer",
          })
        ),
      }),
    ],
    // Twenty rounds at cap 1 give nineteen past-cap causes, more than one line holds.
    reviews: Array.from({ length: 9 }, (_, n) =>
      Array.from({ length: 20 }, (__, round) => ({
        phase: `review-${index.toString(16).padStart(2, "0")}${n.toString(16).padStart(14, "0")}`,
        round: round + 1,
        accepted: 1,
        rejected: 0,
        cap: 1,
      }))
    ).flat(),
    reviewChoices: Array.from({ length: 9 }, (_, n) => ({
      phase: `review-${index.toString(16).padStart(2, "0")}${n.toString(16).padStart(14, "0")}`,
      proposed: 1,
      alternative: 1,
      stepBacks: Array.from({ length: 17 }, (__, round) => ({
        round: round + 1,
        outcome: "patch",
      })),
    })),
  });

test("fixed part: sixty-four runs at every bound stay within the report limit with each capped list marked", () => {
  const runs = Array.from({ length: 64 }, (_, index) => boundRun(index));
  const { text } = renderDiagnostics(runs, testPricer());

  assert.ok(
    Buffer.byteLength(text) <= 131_072,
    `${Buffer.byteLength(text)} bytes`
  );
  assert.ok(!text.includes("Truncated at the report size limit."));
  assert.match(text, /\+1260 omitted at the list cap/u);
  assert.match(text, /- Rounds past cap: \+568 omitted at the list cap/u);
  assert.match(text, /- Fix choices: \+568 omitted at the list cap/u);
  assert.match(text, /- Step-backs: \+568 omitted at the list cap/u);
  assert.match(text, /Host: host-0x+, [^\n]*\+48 omitted at the list cap/u);
  assert.match(text, /OS: os-0x+, [^\n]*\+56 omitted at the list cap/u);
  assert.match(text, /R16 patch, \+1 omitted at the list cap/u);
  assert.match(text, /R17 unrecorded, \+3 omitted at the list cap/u);
});

const sourceLinesOf = (text: string) =>
  text.split("\n").filter((line) => line.startsWith("- Source: "));

// SAFETY: bare omits usage on purpose; a failed launch reports none, and the report reads it as absent.
const failedInvocation = () => bare({ outcome: "timeout" }) as InvocationFacts;

// An agent at 60 non-review turns and a stage at 130, both past the former turn-count thresholds.
const overThresholdFacts = () =>
  facts({
    hostUsages: [
      hostUsageWith(
        [
          hostAgent({
            agent: "subagent-1",
            observed: 60,
            dispatchRole: "explorer",
          }),
        ],
        {
          rows: [
            {
              stage: "implementation",
              role: "host",
              model: "claude-haiku-5",
              effort: null,
              input: 1_000_000,
              output: 1_000_000,
              turns: 130,
            },
          ],
        }
      ),
    ],
  });

test("turn counts produce no finding while the tables and JSON rows keep turns and cost", () => {
  const { text, model } = renderDiagnostics(
    [overThresholdFacts()],
    testPricer()
  );

  const json = serializeJson(model);

  // The fixture's one host group holds the whole run cost, so only the H11 hotspot finding prints.
  assert.deepEqual(
    json.findings.map((finding) => finding.source),
    ["H11"]
  );
  assert.doesNotMatch(text, /- Source: H(?!11\b)[0-9]/u);
  assert.ok(
    agentTableOf(text).includes(
      "| implementation | subagent | subagent-1 | explorer |"
    )
  );
  assert.deepEqual(
    json.agents.responseRows
      .filter(
        (row) => row.agent.state === "value" && row.agent.value === "subagent-1"
      )
      .map((row) => row.observed),
    [{ state: "exact", value: 60 }]
  );

  const stage = defined(
    json.stages.find((row) => row.stage === "implementation")
  );

  assert.deepEqual(stage.llmTurns, { state: "exact", value: 130 });
  assert.ok(
    "low" in stage.cost && stage.cost.low > 0,
    "the stage keeps its cost"
  );
});

test("diagnostics json: a finding's sources and the rows they cite hold run and id with no run prefix", () => {
  const key = "review-0123456789abcdef";

  const { model } = renderDiagnostics(
    [
      facts({
        reviews: [{ phase: key, round: 1, accepted: 1, rejected: 3 }],
        invocations: [invocation(), failedInvocation(), failedInvocation()],
      }),
    ],
    testPricer()
  );

  const json = serializeJson(model);

  const listed = json.findings.flatMap((finding) =>
    finding.sources.state === "listed" ? [finding.sources] : []
  );

  assert.ok(
    listed.some((sources) => sources.reviews.length > 0),
    "a finding cites review rows"
  );
  assert.ok(
    listed.some((sources) => sources.attempts.length > 0),
    "a finding cites attempt rows"
  );

  for (const sources of listed) {
    for (const source of [...sources.reviews, ...sources.attempts]) {
      assert.equal(typeof source.run, "number");
      assert.equal(source.id.startsWith("run "), false);
    }

    for (const source of sources.reviews) {
      assert.ok(
        json.reviewHealth.roundRows.some(
          (row) => row.run === source.run && row.review === source.id
        ),
        `${source.id} resolves to a round row`
      );
    }

    for (const source of sources.attempts) {
      assert.ok(
        json.invocations.some(
          (row) => row.run === source.run && row.id === source.id
        ),
        `${source.id} resolves to an invocation row`
      );
    }
  }
});

test("finding sources: an attempt source lists the ordinal of an invocation row in print order", () => {
  const { text } = renderDiagnostics(
    [
      facts({
        invocations: [invocation(), failedInvocation(), failedInvocation()],
      }),
    ],
    testPricer()
  );

  assert.ok(
    sourceLinesOf(text).includes("- Source: H1 · run 1 · attempts 2, 3")
  );
  assert.match(text, /\| code review \| 2 \| codex \| gpt-6-sol \|/u);
});

test("finding sources: a heuristic with no agent, review or attempt prints none", () => {
  const { text } = renderDiagnostics(
    [
      facts({
        hostUsages: [
          {
            platform: "claude",
            rows: [
              {
                stage: "implementation",
                role: "host",
                model: "m",
                effort: null,
                input: 200_000,
                cacheRead: 0,
                output: 10,
                turns: 1,
              },
            ],
          },
        ],
      }),
    ],
    testPricer()
  );

  assert.ok(sourceLinesOf(text).includes("- Source: H10 · run 1 · none"));
});

test("finding sources: H8 and H9 name their record kind and list no row id", () => {
  const refusal = { tool: "review", action: "run", cls: "invalid-input" };

  const { text } = renderDiagnostics(
    [facts({ rejectedTools: [refusal, refusal], relaunches: 2 })],
    testPricer()
  );

  assert.ok(
    sourceLinesOf(text).includes("- Source: H8 · run 1 · toolkit refusals")
  );
  assert.ok(
    sourceLinesOf(text).includes("- Source: H9 · run 1 · writer launches")
  );
});

test("finding sources: a retro finding prints not recorded for its sources", () => {
  const { text } = renderDiagnostics(
    [facts({ observations: [observation({ id: "o1" })] })],
    testPricer()
  );

  assert.ok(
    sourceLinesOf(text).includes(
      "- Source: host retro `o1` · run 1 · not recorded"
    )
  );
});

test("finding sources: a two-run review source resolves to the round row of its own run", () => {
  const key = "review-0123456789abcdef";

  const reviewFacts = () =>
    facts({ reviews: [{ phase: key, round: 1, accepted: 1, rejected: 3 }] });

  const { text } = renderDiagnostics(
    [reviewFacts(), reviewFacts()],
    testPricer()
  );

  assert.ok(
    sourceLinesOf(text).includes(`- Source: H3 · run 1 · reviews run 1 ${key}`)
  );
  assert.ok(
    sourceLinesOf(text).includes(`- Source: H3 · run 2 · reviews run 2 ${key}`)
  );
  assert.equal(
    text
      .split("\n")
      .filter(
        (line) => line.startsWith("| 2 |") && line.includes(`| ${key} | 1/1 |`)
      ).length,
    1
  );
});

test("finding sources: a hashed review key equals the key on its review round row", () => {
  const key = "review-0123456789abcdef";

  const { text } = renderDiagnostics(
    [facts({ reviews: [{ phase: key, round: 1, accepted: 1, rejected: 3 }] })],
    testPricer()
  );

  assert.ok(
    sourceLinesOf(text).includes(`- Source: H3 · run 1 · reviews ${key}`)
  );
  assert.ok(text.includes(`| ${key} | 1/1 |`));
});

test("finding sources: attempt sources are counted as omitted when compaction drops the appendix", () => {
  const { text } = renderDiagnostics(
    [
      facts({
        invocations: [
          failedInvocation(),
          failedInvocation(),
          // About 1,200 invocation rows fit the report limit today; two thousand rows drop the appendix with a wide margin.
          ...Array.from({ length: 2000 }, () => invocation()),
        ],
      }),
    ],
    testPricer()
  );

  assert.match(text, /Omitted at the report size limit\./u);
  assert.ok(sourceLinesOf(text).includes("- Source: H1 · run 1 · omitted 2"));
});

test("finding sources: invocation rows print an attempt id in print order and the stored launch ordinal as launch", () => {
  // A review invocation's phase key is `review-<subject>`, so the subject is the key's 16-hex suffix.
  const { text } = renderDiagnostics(
    [
      facts({
        phases: [
          { key: "review", name: "code review", outcome: "complete" },
          {
            key: "review-1234567890abcdef",
            name: "code review",
            outcome: "complete",
          },
        ],
        invocations: [
          invocation({ attempt: 2 }),
          invocation({
            phase: "review-1234567890abcdef",
            subject: "1234567890abcdef",
            attempt: 1,
          }),
        ],
      }),
    ],
    testPricer()
  );

  assert.ok(text.includes("| Phase | Attempt id | Platform |"));
  assert.ok(text.includes("| code review · launch 2 | 1 | codex |"));
  assert.ok(
    text.includes(
      "| code review · review-1234567890abcdef · launch 1234567890abcdef/1 | 2 | codex |"
    )
  );
});

test("finding sources: the legend defines the source, attempt id, launch and review subject key terms", () => {
  const { text } = renderDiagnostics(
    [
      facts({
        invocations: [invocation(), failedInvocation(), failedInvocation()],
      }),
    ],
    testPricer()
  );

  const terms = defined(
    defined(text.split(GLOSSARY_SUMMARY)[1]).split("</details>")[0]
  );

  for (const term of [
    "- Source:",
    "- Attempt id:",
    "- Launch:",
    "- Review subject key:",
    "`not recorded`",
    "`toolkit refusals`",
    "`writer launches`",
  ]) {
    assert.ok(terms.includes(term), term);
  }
});

// SECTION: Diagnostics JSON

type SerializedDiagnostics = ReturnType<typeof serializeDiagnostics>;

// The fields of a report that was not cut at the byte limit.
type JsonTree = Extract<SerializedDiagnostics, { summary: unknown }>;

const isWhole = (json: SerializedDiagnostics): json is JsonTree =>
  !json.truncated;

/** The JSON of a report that was not cut; throws for a cut report. */
const serializeJson = (model: Parameters<typeof serializeDiagnostics>[0]) => {
  const json = serializeDiagnostics(model);

  if (!isWhole(json)) {
    throw new Error("the report was cut at the byte limit");
  }

  return json;
};

const perTurnCell = (ratio: RatioValue) =>
  ratio.state === "exact" ? ratio.value.toFixed(2) : "—";

// The shared formatters that the report cells use; the tests apply them to the JSON values.
const cellFormatters = {
  costValueText,
  countText,
  toolCellOf,
  ratioText,
  yieldCostText,
  costPerAcceptedText,
};

/** The data rows of the first table after a heading, split into cells. */
const tableRowsAfter = (text: string, heading: string) => {
  const lines = text.slice(text.indexOf(heading)).split("\n").slice(1);
  const first = lines.findIndex((line) => line.startsWith("|"));
  const rows: string[][] = [];

  for (const line of lines.slice(first + 2)) {
    if (!line.startsWith("|")) {
      break;
    }

    rows.push(line.slice(2, -2).split(" | "));
  }

  return rows;
};

const JSON_SECTIONS = [
  "provenance",
  "warnings",
  "reconcile",
  "summary",
  "reviewHealth",
  "roles",
  "tiers",
  "stages",
  "costDrivers",
  "grounding",
  "tokensByPlatform",
  "tokensByStage",
  "phases",
  "recovery",
  "roundTiming",
  "roundWorkload",
  "agents",
  "findings",
  "invocations",
  "omitted",
];

const compactLimit = (text: string) =>
  Math.max(DIAGNOSTIC_LIMITS.reportBytes / 32, Buffer.byteLength(text) - 2000);

test("diagnostics json: a full report serialises schema version 5 with the listed sections only", () => {
  const { model, text } = renderDiagnostics(
    [multiRoundFixture()],
    testPricer()
  );

  const json = serializeJson(model);

  assert.equal(json.schemaVersion, 5);
  assert.equal(json.truncated, false);
  assert.deepEqual(
    Object.keys(json).toSorted(),
    [...JSON_SECTIONS, "schemaVersion", "truncated"].toSorted()
  );
  // The serializer spreads the model, so the model's key order is the JSON byte order.
  assert.deepEqual(Object.keys(json), [
    "schemaVersion",
    "truncated",
    ...JSON_SECTIONS,
  ]);
  assert.equal(text.includes("### Spend & Turns by Role"), true);
});

test("diagnostics json: role and stage numbers equal the report cells on a full and a compacted report", () => {
  const pricer = testPricer();
  const full = renderDiagnostics([multiRoundFixture()], pricer);

  const compact = renderDiagnostics(
    [multiRoundFixture()],
    pricer,
    compactLimit(full.text)
  );

  for (const { text, model } of [full, compact]) {
    const json = serializeJson(model);
    const rows = tableRowsAfter(text, "### Spend & Turns by Role");

    assert.equal(rows.length, 3);
    assert.equal(json.roles.length, 3);

    for (const [index, cells] of rows.entries()) {
      const expected = defined(json.roles[index]);

      assert.equal(cells[0], expected.label);
      assert.equal(expected.share.state, "exact");
      assert.ok(
        defined(cells[1]).endsWith(` ${String(expected.share.value)}%`),
        cells[1]
      );
      assert.equal(cells[5], cellFormatters.countText(expected.userTurns));
      assert.equal(cells[6], cellFormatters.countText(expected.llmTurns));
      assert.equal(
        cells[7],
        cellFormatters.toolCellOf(expected.toolCalls, expected.toolTurns)
      );
      assert.equal(cells[4], cellFormatters.ratioText(expected.cacheHit));

      const { usageGroups, sources } = expected.coverage;

      if (usageGroups.state === "exact") {
        assert.ok(
          defined(cells[8]).startsWith(`${usageGroups.value} usage groups`),
          cells[8]
        );
      } else if ("state" in sources) {
        assert.fail("the delegate row holds its usage source counts");
      } else {
        assert.equal(cells[8], `${String(sources["session"])} session`);
      }
    }

    const stageRows = tableRowsAfter(text, "### Spend & Turns by Stage");

    assert.equal(stageRows.length, json.stages.length);

    for (const [index, cells] of stageRows.entries()) {
      const { share } = defined(json.stages[index]);

      assert.equal(share.state, "exact");
      assert.ok(
        defined(cells[1]).endsWith(` ${String(share.value)}%`),
        cells[1]
      );
    }
  }
});

test("diagnostics json: a lower bound, an unavailable value and a not-applicable value are explicit states", () => {
  const { model } = renderDiagnostics([multiRoundFixture()], testPricer());
  const json = serializeJson(model);

  const states: string[] = json.roles.flatMap((role) => [
    role.userTurns.state,
    role.llmTurns.state,
    role.toolCalls.state,
  ]);

  assert.equal(defined(json.roles[2]).userTurns.state, "notApplicable");
  assert.ok(
    states.every((state) =>
      ["exact", "lowerBound", "unavailable", "notApplicable"].includes(state)
    )
  );
});

test("diagnostics json: a compacted report holds no finding, agent row or invocation row that its text omits", () => {
  const pricer = testPricer();
  const full = renderDiagnostics([multiRoundFixture()], pricer);

  const compact = renderDiagnostics(
    [multiRoundFixture()],
    pricer,
    compactLimit(full.text)
  );

  const json = serializeJson(compact.model);
  const printedFindings = compact.text.match(/^### \d+\. /gmu)?.length ?? 0;

  assert.equal(json.findings.length, printedFindings);

  const printedAgents = new Set(
    tableRowsAfter(compact.text, "### Turns & context efficiency by agent").map(
      (cells) => cells[2]
    )
  );

  assert.equal(json.agents.rows.length, printedAgents.size);

  for (const row of json.agents.rows) {
    assert.equal(printedAgents.has(row.id), true, row.id);
  }

  assert.equal(
    json.invocations.length === 0,
    !compact.text.includes("| Attempt id |")
  );
});

test("diagnostics json: each omitted count equals the count its report line prints", () => {
  const pricer = testPricer();
  const full = renderDiagnostics([multiRoundFixture()], pricer);

  const compact = renderDiagnostics(
    [multiRoundFixture()],
    pricer,
    compactLimit(full.text)
  );

  const json = serializeJson(compact.model);
  const { tableRows } = json.omitted;

  assert.equal(json.omitted.findings, compact.findings - json.findings.length);
  assert.ok(Object.keys(tableRows).length > 0, "compaction folds a table");

  // Each folded table names its omitted rows in its own line; the Phase, Platform and Stage tables share the merged-row label.
  const printedRows = new Map<string, (count: number) => string>([
    ["health", (count) => `${count} review round rows omitted.`],
    ["yield", (count) => `${count} yield rows omitted.`],
    ["responses", (count) => `${count} response detail rows omitted.`],
    ["timing", (count) => `${count} review timing rounds omitted`],
    ["workload", (count) => `${count} workload rows omitted.`],
    [
      "copilot",
      (count) => `${count} additional rows omitted at the report size limit`,
    ],
  ]);

  for (const [table, count] of Object.entries(tableRows)) {
    const printed = (
      printedRows.get(table) ?? ((n: number) => `${n} smaller rows`)
    )(defined(count));

    assert.ok(compact.text.includes(printed), `${table} prints ${printed}`);
  }

  for (const [field, marker] of [
    ["roundsPastCapLines", "- Rounds past cap: +"],
    ["fixChoiceLines", "- Fix choices: +"],
    ["stepBackLines", "- Step-backs: +"],
  ] as const) {
    const count = json.omitted[field];

    assert.equal(
      compact.text.includes(`${marker}${count} omitted at the list cap`),
      count > 0,
      field
    );
  }

  assert.equal(
    compact.text.includes(`${json.omitted.findings} lower-ranked finding`),
    json.omitted.findings > 0
  );
});

test("diagnostics json: summary numbers equal the Summary bullet cells on a full and a compacted report", () => {
  const pricer = testPricer();
  const full = renderDiagnostics([multiRoundFixture()], pricer);

  const compact = renderDiagnostics(
    [multiRoundFixture()],
    pricer,
    compactLimit(full.text)
  );

  for (const { text, model } of [full, compact]) {
    const { summary } = serializeJson(model);
    const turns = `- Turns: User ${cellFormatters.countText(summary.userTurns)} · LLM ${cellFormatters.countText(summary.llmTurns, summary.limited)} · Tool calls ${cellFormatters.toolCellOf(summary.toolCalls, summary.toolTurns, summary.limited)} · `;

    assert.ok(text.includes(turns), turns);
    assert.ok(
      text.includes(
        `· priced ${summary.priced} · unpriced ${summary.unpriced} · Cache hit: ${cellFormatters.ratioText(summary.cacheHit)}`
      )
    );
    assert.ok(
      text.includes(
        `- Subagents: ${cellFormatters.countText(summary.subagents)} · max depth ${cellFormatters.countText(summary.maxSubagentDepth)}`
      )
    );
    assert.ok(
      text.includes(
        `extra ${cellFormatters.countText(summary.recovery.extraLaunches)} · superseded ${cellFormatters.countText(summary.recovery.supersededLaunches)}`
      )
    );
  }
});

const raisedCell = (raised: {
  MUST: number;
  SHOULD: number;
  CONSIDER: number;
}) =>
  `${raised.MUST + raised.SHOULD + raised.CONSIDER} (${raised.MUST}/${raised.SHOULD}/${raised.CONSIDER})`;

test("diagnostics json: review health numbers, rows and line caps equal the Review health cells on a full and a compacted report", () => {
  const pricer = testPricer();
  const full = renderDiagnostics([multiRoundFixture()], pricer);

  const compact = renderDiagnostics(
    [multiRoundFixture()],
    pricer,
    compactLimit(full.text)
  );

  for (const { text, model } of [full, compact]) {
    const health = serializeJson(model).reviewHealth;

    assert.ok(
      text.includes(
        `Host turns ${cellFormatters.countText(health.hostTurns)} · Reviewer turns ${cellFormatters.countText(health.reviewerTurns)}`
      )
    );

    const rounds = tableRowsAfter(text, "## Review health");

    assert.equal(rounds.length, health.roundRows.length);

    for (const [index, cells] of rounds.entries()) {
      const expected = defined(health.roundRows[index]);

      assert.equal(cells[0], expected.review);
      assert.equal(cells[1], `${expected.round}/${expected.totalRounds}`);
      assert.equal(cells[3], cellFormatters.countText(expected.hostTurns));
      assert.equal(cells[4], cellFormatters.countText(expected.reviewerTurns));
      assert.equal(cells[5], cellFormatters.countText(expected.accepted));
      assert.equal(cells[6], cellFormatters.countText(expected.rejected));
      assert.equal(cells[7], cellFormatters.countText(expected.recurring));
    }

    // The last row is the Total row, which counts each distinct issue once.
    const yieldRows = tableRowsAfter(text, "### Responder yield");
    const total = defined(yieldRows.pop());

    assert.equal(yieldRows.length, health.yields.length);

    assert.deepEqual(
      [total[0], total[4], total[5], total[8], total[9]],
      [
        "Total",
        raisedCell(health.yieldTotal.raised),
        String(health.yieldTotal.unique),
        String(health.yieldTotal.accepted),
        String(health.yieldTotal.rejected),
      ]
    );

    for (const [index, cells] of yieldRows.entries()) {
      const expected = defined(health.yields[index]);

      assert.equal(cells[0], expected.platform);
      assert.equal(cells[1], expected.model);
      assert.equal(cells[2], expected.effort);
      assert.equal(
        cells[3],
        "value" in expected.rounds ? String(expected.rounds.value) : "n/a"
      );
      assert.equal(
        cells[4],
        "state" in expected.raised ? "n/a" : raisedCell(expected.raised)
      );
      assert.equal(cells[5], String(expected.unique));
      assert.equal(cells[6], String(expected.exclusive));
      assert.equal(cells[7], String(expected.shared));
      assert.equal(expected.exclusive + expected.shared, expected.unique);
      assert.equal(cells[8], String(expected.accepted));
      assert.equal(cells[9], String(expected.rejected));
      assert.equal(
        cells[11],
        cellFormatters.yieldCostText(expected.cost, expected.costPartial)
      );
      assert.equal(cells[12], cellFormatters.costPerAcceptedText(expected));

      if ("low" in expected.cost && "low" in expected.costPerAccepted) {
        assert.equal(
          expected.costPerAccepted.low,
          expected.cost.low / expected.accepted
        );
      }
    }

    const pastCapLines = text.match(/^- Rounds past cap: (?!\+)/gmu)?.length;

    assert.equal(pastCapLines ?? 0, health.pastCap.length);

    for (const line of health.pastCap) {
      if (line.omittedEntries > 0) {
        assert.ok(
          text.includes(`+${line.omittedEntries} omitted at the list cap`)
        );
      }
    }

    const fixLines = text.match(/^- Fix choices: (?!\+)/gmu)?.length;
    const stepLines = text.match(/^- Step-backs: (?!\+)/gmu)?.length;

    assert.equal(
      fixLines ?? 0,
      health.choices.filter((c) => c.kind === "fix").length
    );
    assert.equal(
      stepLines ?? 0,
      health.choices.filter((c) => c.kind === "step-backs").length
    );
  }
});

// A small fixture with one row per state the yield and role JSON holds; the multi-round fixture keeps its defaults.
const stateFixture = () =>
  facts({
    host: "claude",
    hosts: ["claude"],
    hostUsages: [
      {
        platform: "claude",
        userTurns: 2,
        userTurnsByStage: { "code review": 2 },
        subagentCount: 1,
        maxSubagentDepth: 0,
        rows: [
          {
            stage: "code review",
            phase: "review",
            role: "host",
            model: "claude-opus-5-5",
            effort: "high",
            input: 50_000,
            cacheRead: 100_000,
            output: 4000,
            turns: 3,
            toolCalls: 4,
            toolTurns: 2,
          },
          {
            stage: "code review",
            phase: "review",
            role: "subagent",
            model: "unpriced-model",
            effort: null,
            input: 4000,
            output: 300,
            turns: 2,
            toolCalls: 1,
            toolTurns: 1,
          },
        ],
        responses: [],
      },
    ],
    invocations: [
      invocation({
        phase: "review",
        platform: "codex",
        model: "gpt-6-sol",
        reportedModels: ["gpt-6-sol"],
        effort: "medium",
        usageSource: "session",
        usage: {
          input: 1000,
          output: 100,
          turns: 2,
          toolCalls: 1,
          toolTurns: 1,
          models: {
            "gpt-6-sol": {
              input: 1000,
              output: 100,
              turns: 2,
              toolCalls: 1,
              toolTurns: 1,
            },
          },
        },
        responses: [
          {
            stage: "code review",
            role: "delegate",
            agent: "delegate-1111222233334444",
            basis: "codex-token-count",
            coverage: "complete",
            observed: 2,
            uncachedInput: 1000,
            toolCalls: 1,
            toolTurns: 1,
          },
          {
            stage: "code review",
            role: "subagent",
            agent: "delegate-child-3333444455556666",
            basis: "codex-token-count",
            coverage: "partial",
            observed: 6,
            uncachedInput: 300,
          },
        ],
        subject: "1111222233334444",
        attempt: 1,
        slot: "codex[0]",
      }),
      invocation({
        phase: "review",
        platform: "codex",
        model: "gpt-6-sol",
        reportedModels: ["gpt-6-sol"],
        effort: "medium",
        usageSource: "stdout",
        usage: {
          input: 2000,
          output: 200,
          turns: 1,
          models: {
            "gpt-6-sol": { input: 2000, output: 200, turns: 1 },
          },
        },
        subject: "5555666677778888",
        attempt: 1,
        slot: "codex[1]",
      }),
    ],
    reviews: [],
    ...yieldFacts([
      {
        row: {
          platform: "codex",
          model: "gpt-6-sol",
          effort: "medium",
          attempts: [
            {
              usageSource: "session",
              usage: {
                input: 20_000,
                cacheRead: 60_000,
                output: 2000,
                turns: 4,
              },
            },
            {},
          ],
        },
        issues: [
          ["MUST", "accepted"],
          ["MUST", "accepted"],
          ["SHOULD", "accepted"],
          ["SHOULD", "accepted"],
          ["SHOULD", "accepted"],
          ["CONSIDER", "rejected"],
        ],
      },
      {
        row: {
          platform: "claude",
          model: "unpriced-model",
          effort: "medium",
          attempts: [
            {
              usageSource: "session",
              usage: { input: 5000, output: 500, turns: 2 },
            },
          ],
        },
        issues: [
          ["SHOULD", "accepted"],
          ["SHOULD", "accepted"],
        ],
      },
      {
        row: { kind: "native", platform: "host", model: "native-model" },
        issues: [["CONSIDER", "rejected"]],
      },
      { row: { kind: "tool", platform: "toolkit" } },
      {
        row: { kind: "tool", platform: "review" },
        issues: [
          ["SHOULD", "accepted"],
          ["SHOULD", "accepted"],
          ["SHOULD", "accepted"],
        ],
      },
    ]),
  });

test("diagnostics json: each yield and role state holds the value its report cell formats", () => {
  const { model, text } = renderDiagnostics([stateFixture()], testPricer());
  const json = serializeJson(model);
  const { yields } = json.reviewHealth;

  const yieldCells = tableRowsAfter(text, "### Responder yield");

  assert.equal(yieldCells.length, yields.length + 1);

  // Each row is found by its platform and model, so a missing or reordered state fails by name.
  const yieldOf = (platform: string, modelText: string) => {
    const index = yields.findIndex(
      (row) => row.platform === platform && row.model === modelText
    );

    assert.ok(index !== -1, `yield row ${platform} ${modelText}`);

    return { row: defined(yields[index]), cells: defined(yieldCells[index]) };
  };

  // A priced row: the partial suffix, a launch with no usage and the quotient of the cost by accepted.
  const priced = yieldOf("codex", "gpt-6-sol");
  const pricedCost = priced.row.cost;

  assert.ok("low" in pricedCost);
  assert.ok("low" in priced.row.costPerAccepted);
  assert.equal(priced.row.costPerAccepted.low, pricedCost.low / 5);
  assert.equal(priced.row.costPartial, true);
  assert.equal(priced.cells[8], "5");
  assert.equal(
    priced.cells[11],
    cellFormatters.yieldCostText(priced.row.cost, true)
  );
  assert.equal(
    priced.cells[12],
    cellFormatters.costPerAcceptedText(priced.row)
  );
  assert.ok(defined(priced.cells[12]).endsWith(" partial"));

  // An unpriced row: `unavailable` prints `—` in both cost cells.
  const unpriced = yieldOf("claude", "unpriced-model");

  assert.deepEqual(unpriced.row.cost, { state: "unavailable" });
  assert.deepEqual(unpriced.row.costPerAccepted, { state: "unavailable" });
  assert.equal(unpriced.row.costPartial, false);
  assert.equal(unpriced.cells[11], "—");
  assert.equal(unpriced.cells[12], "—");

  // A native row with no accepted finding prints `0 accepted`, not `n/a`; its launch has no span.
  const native = yieldOf("host (native)", "native-model");

  assert.equal(native.row.accepted, 0);
  assert.deepEqual(native.row.costPerAccepted, { state: "notApplicable" });
  assert.equal(native.cells[12], "0 accepted");

  // Tool rows: `0 accepted` wins over `n/a` on a row with no accepted finding, and `n/a` otherwise.
  const noAccepted = yieldOf("toolkit", "n/a");
  const withAccepted = yieldOf("review", "n/a");

  assert.deepEqual(noAccepted.row.cost, { state: "notApplicable" });
  assert.deepEqual(noAccepted.row.runtimeMs, { state: "notApplicable" });
  assert.equal(noAccepted.cells[11], "n/a");
  assert.equal(noAccepted.cells[12], "0 accepted");

  assert.equal(withAccepted.row.accepted, 3);
  assert.deepEqual(withAccepted.row.costPerAccepted, {
    state: "notApplicable",
  });
  assert.equal(withAccepted.cells[12], "n/a");

  // Role rows: the limited marker, the unpriced unit and the two usage sources come from their fields.
  const roleTable = tableRowsAfter(text, "### Spend & Turns by Role");

  const roleOf = (role: string) => {
    const index = json.roles.findIndex((row) => row.role === role);

    assert.ok(index !== -1, `role row ${role}`);

    return {
      row: defined(json.roles[index]),
      cells: defined(roleTable[index]),
    };
  };

  const host = roleOf("host");
  const subagent = roleOf("subagent");
  const delegate = roleOf("delegate");

  assert.equal(host.row.limited, false);
  assert.equal(host.row.coverage.unpricedUnits, 0);
  assert.ok(defined(host.cells[8]).startsWith("1 usage groups"), host.cells[8]);
  assert.doesNotMatch(defined(host.cells[8]), /limited/u);

  assert.equal(subagent.row.limited, true);
  assert.equal(subagent.row.coverage.unpricedUnits, 1);
  assert.ok(
    defined(subagent.cells[8]).includes("1 observed unit unpriced"),
    subagent.cells[8]
  );
  assert.ok(defined(subagent.cells[8]).endsWith("limited"), subagent.cells[8]);

  assert.equal(delegate.row.limited, false);
  assert.equal(delegate.row.coverage.unpricedUnits, 0);
  assert.equal(delegate.row.coverage.usageGroups.state, "notApplicable");
  assert.deepEqual(delegate.row.coverage.sources, {
    session: 1,
    stdout: 1,
    "stdout fallback": 0,
    "legacy source unknown": 0,
    unmeasured: 0,
  });
  assert.ok(
    defined(delegate.cells[8]).startsWith("1 session, 1 stdout"),
    delegate.cells[8]
  );
});

test("diagnostics json: 30 cost-driver groups list all 30 ranked, with the remainder's cost per tier", () => {
  // Group i takes 500k input tokens at $2 per million: $(30 - i), written to the cent.
  const { text, model } = renderDiagnostics(
    [
      facts({
        invocations: Array.from({ length: 30 }, (_, i) =>
          invocation({
            effort: `e${String(i).padStart(2, "0")}`,
            dispatchRole: i % 2 === 0 ? "writer" : "explorer",
            usage: { input: (30 - i) * 500_000, output: 0 },
          })
        ),
      }),
    ],
    testPricer()
  );

  const json = serializeJson(model);
  const printed = tableRowsAfter(text, "## Cost drivers");

  assert.equal(json.costDrivers.length, 30);
  assert.equal(json.omitted.costDrivers, 18);
  assert.equal(printed.length, 13);
  assert.deepEqual(
    json.costDrivers.map((d) => d.models[0]?.effort).slice(0, 3),
    ["e00", "e01", "e02"]
  );

  const share = (index: number) =>
    defined(json.costDrivers[index]).cumulativeShare;

  assert.deepEqual(share(29), { state: "exact", value: 100 });

  // The remainder holds groups 12 to 29: writers $18 down to $2 and explorers $17 down to $1.
  assert.deepEqual(json.omitted.remainderByTier, [
    { tier: "utility", cost: { low: 81, high: 81 } },
    { tier: "coding", cost: { low: 90, high: 90 } },
  ]);
});

test("diagnostics json: invocation rows equal the appendix rows the text prints", () => {
  const { model, text } = renderDiagnostics(
    [multiRoundFixture()],
    testPricer()
  );

  const { invocations } = serializeJson(model);

  const rows = tableRowsAfter(
    text,
    "Invocations, provenance, and configuration"
  );

  assert.ok(invocations.length > 0, "the fixture prints an appendix");
  assert.equal(rows.length, invocations.length);

  for (const [index, cells] of rows.entries()) {
    const appendix = defined(invocations[index]);

    assert.equal(cells[0], appendix.phase);
    assert.equal(cells[1], appendix.id);
    assert.equal(cells[2], appendix.platform);
    assert.equal(cells[3], appendix.model);
  }
});

// The host responses give the agent table labelled rows; the multi-round fixture alone prints none.
const agentFixture = () =>
  facts({
    ...multiRoundFixture(),
    hostUsages: [
      hostUsageWith([
        hostAgent({ agent: "subagent-1" }),
        hostAgent({ agent: "subagent-2", stage: "plan review", observed: 5 }),
      ]),
    ],
  });

test("diagnostics json: cost-driver and agent-table numbers equal their cells on a full and a compacted report", () => {
  const pricer = testPricer();

  const full = renderDiagnostics([agentFixture()], pricer);

  const compact = renderDiagnostics(
    [agentFixture()],
    pricer,
    compactLimit(full.text)
  );

  // The compacted report folds the agent table away, so only the full report proves non-empty agent rows.
  assert.ok(
    serializeJson(full.model).agents.responseRows.length > 0,
    "the full fixture prints agent rows"
  );

  for (const { text, model } of [full, compact]) {
    const json = serializeJson(model);
    const drivers = json.costDrivers;
    const driverRows = tableRowsAfter(text, "## Cost drivers");

    assert.ok(drivers.length > 0, "the fixture lists cost drivers");
    // The JSON holds every group; the text prints the first rows and one remainder row for the rest.
    const printed = drivers.length - json.omitted.costDrivers;

    assert.equal(
      driverRows.length,
      printed + (printed < drivers.length ? 1 : 0)
    );

    for (const [index, cells] of driverRows.slice(0, printed).entries()) {
      const driver = defined(drivers[index]);

      assert.equal(cells[0], driver.agent);
      assert.equal(cells[1], driver.dispatchRoles.join(", "));
      assert.equal(cells[2], driver.tiers.join(", "));
      assert.equal(cells[3], driver.platform);
      assert.equal(cells[6], cellFormatters.costValueText(driver.cost));
      assert.equal(
        cells[8],
        `${cellFormatters.countText(driver.cumulativeShare)}%`
      );
      assert.equal(cells[9], cellFormatters.costValueText(driver.parts.input));
      assert.equal(
        cells[12],
        cellFormatters.costValueText(driver.parts.output)
      );
    }

    const agentRows = tableRowsAfter(
      text,
      "### Turns & context efficiency by agent"
    );

    const { responseRows } = json.agents;

    assert.equal(agentRows.length, responseRows.length);

    for (const [index, cells] of agentRows.entries()) {
      const expected = defined(responseRows[index]);

      assert.equal(cells[0], expected.stage);
      assert.equal(cells[1], expected.role);
      assert.equal(
        cells[2],
        expected.agent.state === "value"
          ? expected.agent.value
          : "Unnamed or folded"
      );
      assert.equal(cells[3], expected.dispatchRole);
      assert.equal(
        cells[4],
        expected.model.state === "value" ? expected.model.value : "—"
      );
      assert.equal(cells[5], cellFormatters.costValueText(expected.cost));
      assert.equal(cells[6], expected.basis);
      assert.equal(cells[7], cellFormatters.countText(expected.observed));
      assert.equal(
        cells[8],
        expected.coverage === "unknown" ? "unavailable" : expected.coverage
      );
      assert.equal(
        cells[9],
        cellFormatters.countText(expected.matchedObserved)
      );
      assert.equal(
        cells[10],
        cellFormatters.countText(expected.matchedUncachedInput)
      );
      assert.equal(cells[11], perTurnCell(expected.newInputPerTurn));
      assert.equal(
        cells[12],
        cellFormatters.toolCellOf(expected.toolCalls, expected.toolTurns)
      );
      assert.equal(cells[13], cellFormatters.countText(expected.tokens));
      assert.equal(cells[14], cellFormatters.ratioText(expected.cacheHit));
      assert.equal(cells[15], cellFormatters.countText(expected.llmTurns));
    }
  }
});

test("diagnostics json: a retro finding holds the notRecorded state", () => {
  const { model } = renderDiagnostics(
    [facts({ observations: [observation()] })],
    testPricer()
  );

  const retro = serializeJson(model).findings.filter(
    (finding) => finding.source === "retro"
  );

  assert.equal(retro.length, 1);
  assert.deepEqual(defined(retro[0]).sources, { state: "notRecorded" });
});

test("diagnostics json: the densest two-run report stays within 1,048,576 bytes", () => {
  const { model } = renderDiagnostics(
    [multiRoundFixture(), multiRoundFixture()],
    testPricer()
  );

  assert.ok(
    Buffer.byteLength(JSON.stringify(serializeJson(model))) <= 1_048_576
  );
});

test("diagnostics json: a render forced through the byte cut keeps only schemaVersion and truncated", () => {
  const cut = renderDiagnostics([multiRoundFixture()], testPricer(), 4096);

  assert.deepEqual(serializeDiagnostics(cut.model), {
    schemaVersion: 5,
    truncated: true,
  });
  assert.throws(() =>
    renderDiagnostics([multiRoundFixture()], testPricer(), 4095)
  );
});

test("diagnostics json privacy: the serialised report holds no canary string", () => {
  // SAFETY: the canary fields are extra raw inputs the privacy check must see; the report ignores them.
  const canaryRun = {
    ...multiRoundFixture(),
    objective: "objective-canary",
    argument: "argument-canary",
    sessionPath: "C:/sessions/canary",
  } as RunFacts;

  const { model } = renderDiagnostics([canaryRun], testPricer());

  assert.equal(JSON.stringify(serializeJson(model)).includes("canary"), false);
});

// SECTION: Recovery, review churn and cost heuristics

const churnKey = "review-aaaaaaaaaaaaaaaa";

const churnHostUsage = (input = 300_000) => ({
  platform: "claude",
  rows: [
    {
      stage: "implementation" as const,
      role: "host" as const,
      model: "claude-opus-5-5",
      effort: "high",
      input,
      output: 0,
    },
  ],
});

// One round whose host counters cost $1.50 at the test rates.
const churnRound = (round: number, input = 100_000) => ({
  review: churnKey,
  round,
  hostTokens: input,
  hostModels: { "claude-opus-5-5#high": { input, output: 0 } },
});

const churnFacts = (overrides: Partial<RunFacts> = {}) =>
  facts({
    startedAt: "2026-11-23T12:00:00Z",
    phases: [{ key: churnKey, name: "code review", outcome: "complete" }],
    hostUsages: [churnHostUsage()],
    invocations: [],
    reviews: [1, 2, 3].map((round) => ({
      phase: churnKey,
      round,
      accepted: 1,
      rejected: 0,
      cap: 2,
    })),
    roundWorkload: [1, 2, 3].map((round) => churnRound(round)),
    ...overrides,
  });

const recoveryOfRun = (runs: RunFacts[], pricer = testPricer()) =>
  whole(renderDiagnostics(runs, pricer).model).recovery;

const slottedLaunch = (overrides: Partial<InvocationFacts>) =>
  invocation({
    slot: "codex[0]",
    subject: "1111222233334444",
    durationMs: 10_000,
    ...overrides,
  });

test("recovery: failed attempts and driver time count every failed launch, apart from the cause groups", () => {
  const { text, model } = renderDiagnostics(
    [
      facts({
        invocations: [
          slottedLaunch({ attempt: 1, outcome: "timeout", durationMs: 7000 }),
          slottedLaunch({ attempt: 2, outcome: "ok" }),
          slottedLaunch({
            attempt: 3,
            outcome: "ok",
            slot: "codex[1]",
            superseded: true,
          }),
          slottedLaunch({
            attempt: 4,
            outcome: "ok",
            slot: "codex[2]",
            nudge: true,
          }),
        ],
      }),
    ],
    testPricer()
  );

  const { failedAttempts, failedDriverMs, byCause } = whole(model).recovery;

  // Only the timed-out first attempt failed; its cause group holds the retry that followed, so the two sets and their driver times differ.
  assert.deepEqual(failedAttempts, { state: "exact", value: 1 });
  assert.deepEqual(failedDriverMs, { state: "exact", value: 7000 });
  assert.deepEqual(Object.keys(byCause).toSorted(), [
    "nudge",
    "superseded generation",
    "timeout",
  ]);
  assert.deepEqual(defined(byCause["timeout"]).driverMs, {
    state: "exact",
    value: 10_000,
  });
  assert.match(
    text,
    /^- Waste \/ recovery: .* · 1 failed · 7s/mu,
    "the Summary prints the failed pair beside the waste figures"
  );
  assert.match(text, /^- CLI recovery: .* 1 failed · 7s/mu);
});

test("recovery: a cause with a retry that has no usage marks its cost partial in JSON and Markdown", () => {
  const reportedModels = ["gpt-6-sol"];
  const usage = { input: 1000, cacheRead: 2000, output: 40 };

  const runs = [
    facts({
      startedAt: "2026-11-23T12:00:00Z",
      invocations: [
        slottedLaunch({
          attempt: 1,
          outcome: "timeout",
          reportedModels,
          usage,
        }),
        slottedLaunch({
          attempt: 2,
          outcome: "timeout",
          reportedModels,
          usage,
        }),
        bare({
          slot: "codex[0]",
          subject: "1111222233334444",
          durationMs: 10_000,
          attempt: 3,
          outcome: "ok",
          reportedModels,
        }),
        slottedLaunch({
          attempt: 3,
          outcome: "ok",
          slot: "codex[1]",
          nudge: true,
          reportedModels,
          usage,
        }),
      ],
    }),
  ];

  const { byCause } = recoveryOfRun(runs);
  const timeout = defined(byCause["timeout"]);

  assert.equal(timeout.partial, true);
  assert.equal("low" in timeout.cost, true);
  assert.equal(defined(byCause["nudge"]).partial, false);

  const { text } = renderDiagnostics(runs, testPricer());

  assert.match(
    text,
    /^ {2}- timeout · 2 launches · ~\$<0\.01 \(partial\) · /mu
  );
  assert.match(text, /^ {2}- nudge · 1 launches · ~\$<0\.01 · /mu);
});

test("recovery: a run without a failed attempt prints no failed pair and keeps an exact zero", () => {
  const { text, model } = renderDiagnostics(
    [
      facts({
        invocations: [
          invocation({
            slot: "codex[0]",
            subject: "1111222233334444",
            attempt: 1,
            outcome: "ok",
          }),
          invocation({
            slot: "codex[0]",
            subject: "1111222233334444",
            attempt: 2,
            outcome: "ok",
          }),
        ],
      }),
    ],
    testPricer()
  );

  const { failedAttempts, failedDriverMs } = whole(model).recovery;

  assert.deepEqual(failedAttempts, { state: "exact", value: 0 });
  assert.deepEqual(failedDriverMs, { state: "exact", value: 0 });
  assert.doesNotMatch(text, /\d failed ·/u);
});

test("review churn: a round past the cap is churn, priced from the round's host counters", () => {
  const churn = recoveryOfRun([churnFacts()]).reviewChurn;

  assert.equal(churn.rounds, 1);
  assert.deepEqual(churn.cost, { low: 1.5, high: 1.5 });
  assert.equal(churn.partial, false);
  assert.deepEqual(defined(churn.byRun[0]).pastCapReviews.length, 1);
  assert.equal(defined(churn.byRun[0]).pastCapRounds, 1);

  const { text } = renderDiagnostics([churnFacts()], testPricer());

  assert.match(text, /review churn 1 round · ~\$1\.50 · share \d+%/u);
  assert.match(text, /^- Review churn: 1 round · ~\$1\.50 · share \d+%/mu);
});

test("review churn: an under-cap fix-induced round is churn but not past the cap", () => {
  const scenario = churnFacts({
    reviews: [1, 2].map((round) => ({
      phase: churnKey,
      round,
      accepted: 1,
      rejected: 0,
      cap: 5,
      ...(round === 2 && { fixInduced: 1 }),
    })),
    roundWorkload: [churnRound(1), churnRound(2)],
  });

  const [first] = recoveryOfRun([scenario]).reviewChurn.byRun;

  assert.equal(defined(first).rounds, 1);
  assert.equal(defined(first).pastCapRounds, 0);
  assert.deepEqual(defined(first).pastCapCost, { low: 0, high: 0 });
  assert.deepEqual(defined(first).cost, { low: 1.5, high: 1.5 });
});

test("review churn: a run with zero priced cost has no share", () => {
  const free = resolvePricing(
    { asOf: "2026-11-23", source: [], models: {} },
    { "claude-opus-5-5": { rates: { input: 0, output: 0 } } }
  );

  const { share, cost } = recoveryOfRun([churnFacts()], free).reviewChurn;

  assert.deepEqual(cost, { low: 0, high: 0 });
  assert.deepEqual(share, { state: "unavailable" });
});

test("review churn: a band-straddling host round keeps the low-high range", () => {
  const scenario = churnFacts({
    roundWorkload: [1, 2, 3].map((round) => ({
      ...churnRound(round),
      hostModels: {
        "bounded-model": { input: 10_000, output: 1000, turns: 2 },
      },
    })),
  });

  const { cost } = recoveryOfRun([scenario]).reviewChurn;

  assert.ok(
    "low" in cost && cost.low < cost.high,
    "the tier bound stays a range"
  );
});

test("review churn: an unmeasured slot in a round that is not churn leaves the churn complete", () => {
  const scenario = churnFacts({
    reviews: [1, 2, 3].map((round) => ({
      phase: churnKey,
      round,
      accepted: 1,
      rejected: 0,
      cap: 2,
    })),
    invocations: [
      bare({
        phase: churnKey,
        reviewRound: 1,
        slot: "codex[0]",
      }),
    ],
  });

  const { reviewChurn } = recoveryOfRun([scenario]);

  assert.equal(reviewChurn.rounds, 1);
  assert.equal(reviewChurn.partial, false);
});

test("review churn: an unattributed review launch on a churned review marks the churn partial and counts in Tier 2", () => {
  const scenario = churnFacts({
    invocations: [
      invocation({
        phase: churnKey,
        slot: "codex[0]",
        subject: "1111222233334444",
      }),
    ],
  });

  const { text, model } = renderDiagnostics([scenario], testPricer());
  const { reviewChurn } = whole(model).recovery;

  assert.equal(reviewChurn.partial, true);
  assert.equal(reviewChurn.unattributedReviewLaunches, 1);
  assert.match(text, /review churn 1 round · [^\n]* \(partial\) ·/u);
  assert.match(
    text,
    /^- Review churn: [^\n]*\(partial\)[^\n]* · 1 unattributed review launch$/mu
  );
});

const hotFacts = (overrides: Partial<RunFacts> = {}) =>
  facts({
    startedAt: "2026-11-23T12:00:00Z",
    invocations: [],
    hostUsages: [churnHostUsage(200_000)],
    ...overrides,
  });

const findingsOf = (runs: RunFacts[], source: string) =>
  only(whole(renderDiagnostics(runs, testPricer()).model).findings, source);

test("H11: a host driver group above 35% of the run cost and $1 fires with a host usage source", () => {
  const found = findingsOf([hotFacts()], "H11");

  assert.equal(found.length, 1);
  assertStructure(found[0], "token-economy");
  assert.equal(defined(found[0]).component, "SKILL.md");
  assert.deepEqual(defined(found[0]).sources, {
    state: "listed",
    attempts: [],
    reviews: [],
    omitted: { state: "exact", value: 0 },
    recordKind: "host usage",
  });
});

test("H11: a group at or below $1 stays silent however large its share", () => {
  assert.deepEqual(
    findingsOf([hotFacts({ hostUsages: [churnHostUsage(60_000)] })], "H11"),
    []
  );
});

const writerEntry = (name: "implementation" | "code review") =>
  hostAgent({
    agent: "subagent-1",
    stage: name,
    dispatchRole: "writer",
    models: { "claude-opus-5-5": { input: 60_000, output: 0 } },
  });

test("H11: one agent holding most of the run cost across two stages fires with an agent source", () => {
  const scenario = facts({
    startedAt: "2026-11-23T12:00:00Z",
    invocations: [],
    hostUsages: [
      hostUsageWith(
        [writerEntry("implementation"), writerEntry("code review")],
        {
          rows: [
            {
              stage: "plan",
              role: "host",
              model: "claude-haiku-5",
              effort: null,
              input: 1000,
              output: 0,
            },
          ],
        }
      ),
    ],
  });

  const agentLeg = findingsOf([scenario], "H11").filter(
    (finding) => "agents" in finding.sources
  );

  assert.equal(agentLeg.length, 1);
  assert.equal(defined(agentLeg[0]).component, "references/verbs/implement.md");
});

// SECTION: Reconciliation checks

const reconcileOf = (runs: RunFacts[]) => {
  const { model, text } = renderDiagnostics(runs, testPricer());
  const { reconcile, warnings } = whole(model);

  return {
    text,
    warnings: warnings.filter((w) => w.includes("reconcile ")),
    failed: reconcile.filter((c) => !c.passed),
    all: reconcile,
  };
};

const rerunKey = (generation: number) =>
  `${YIELD_REVIEW}/2/g${generation}/R2-F001`;

/** The multi-group fixture plus a round that ran twice: an earlier-generation issue folds into the current one and the slot retried. */
const rerunFixture = () => {
  const base = multiRoundFixture();
  const { rows, issues } = defined(base.reviewYield);

  return {
    ...base,
    reviewYield: {
      rows,
      issues: [
        ...issues,
        ...[1, 2].map((generation) => ({
          key: rerunKey(generation),
          canonical: rerunKey(2),
          severity: "MUST" as const,
          ruling: "accepted" as const,
          rows: [0],
        })),
      ],
    },
    yieldIssues: { distinct: 7, unresolved: 0 },
    roundTiming: defined(base.roundTiming).map((round) => ({
      ...round,
      slots: round.slots.map((timed) => ({
        ...timed,
        attempts: [
          ...timed.attempts,
          { surface: "cli" as const, startMs: 120_000, endMs: 130_000 },
        ],
      })),
    })),
  };
};

test("reconcile: a consistent multi-group fixture with a re-run round records every check passed and prints no warning", () => {
  const { all, failed, warnings, text } = reconcileOf([rerunFixture()]);

  assert.deepEqual(
    all.map(({ check, passed }) => [check, passed]),
    [
      ["usage-counted-once", true],
      ["drivers-sum", true],
      ["yield-total", true],
      ["yield-unresolved", true],
      ["round-critical", true],
    ]
  );
  assert.deepEqual([failed, warnings], [[], []]);
  assert.equal(text.includes("reconcile"), false);
});

test("reconcile: a usage row found in two runs warns usage-counted-once with both values", () => {
  const { failed, warnings, text } = reconcileOf([
    facts({ usageCountedOnce: 2 }),
  ]);

  assert.deepEqual(failed, [
    { check: "usage-counted-once", passed: false, values: [2, 0] },
  ]);
  assert.deepEqual(warnings, [
    "- Coverage warning: reconcile usage-counted-once: 2 != 0",
  ]);
  assert.ok(text.includes(defined(warnings[0])));
});

test("reconcile: a yield fold that drops a finding warns yield-total with both values", () => {
  const base = rerunFixture();

  const { failed, warnings } = reconcileOf([
    { ...base, yieldIssues: { distinct: 8, unresolved: 0 } },
  ]);

  assert.deepEqual(failed, [
    { check: "yield-total", passed: false, values: [8, 7] },
  ]);
  assert.deepEqual(warnings, [
    "- Coverage warning: reconcile yield-total: 8 != 7",
  ]);
});

test("reconcile: a duplicate with no finding id warns only yield-unresolved", () => {
  const base = rerunFixture();

  const { failed } = reconcileOf([
    { ...base, yieldIssues: { distinct: 7, unresolved: 2 } },
  ]);

  assert.deepEqual(
    failed.map(({ check, values }) => [check, values]),
    [["yield-unresolved", [2, 0]]]
  );
});

test("reconcile: a round with no critical slot and no reason warns round-critical", () => {
  const { failed } = reconcileOf([
    facts({ roundTiming: [{ review: YIELD_REVIEW, round: 1, slots: [] }] }),
  ]);

  assert.deepEqual(failed, [
    { check: "round-critical", passed: false, values: [1, 0] },
  ]);
});

test("reconcile: the check function fails drivers that miss the priced total by a cent", () => {
  const clean = {
    usageCountedOnce: 0,
    driverCents: [100, 100],
    yieldIssues: [3, 3],
    yieldUnresolved: 0,
    roundsWithoutCritical: 0,
  } as const;

  assert.deepEqual(
    reconcileChecks(clean).filter((c) => !c.passed),
    []
  );
  assert.deepEqual(
    reconcileChecks({ ...clean, driverCents: [99, 100] }).filter(
      (c) => !c.passed
    ),
    [{ check: "drivers-sum", passed: false, values: [99, 100] }]
  );
});

test("context efficiency tables print no Uncached input / turn column", () => {
  const { text } = renderDiagnostics([multiRoundFixture()], testPricer());

  assert.equal(text.includes("Uncached input / turn"), false);
  assert.ok(text.includes("New input / turn"));
});

// One run whose writer agents each hold `input` tokens of the run's only spend, as host rows and as response entries.
const writerRun = (agents: readonly string[], input = 100_000) =>
  facts({
    startedAt: "2026-11-23T12:00:00Z",
    invocations: [],
    hostUsages: [
      hostUsageWith(
        agents.map((agent) =>
          hostAgent({
            agent,
            dispatchRole: "writer",
            models: { "claude-opus-5-5": { input, output: 0 } },
          })
        ),
        {
          rows: agents.map((agent) => ({
            stage: "implementation",
            role: "subagent",
            agent,
            dispatchRole: "writer",
            model: "claude-opus-5-5",
            effort: null,
            input,
            output: 0,
          })),
        }
      ),
    ],
  });

test("H11: one agent that dominates both its group and the agent total yields one finding citing both", () => {
  const found = findingsOf([writerRun(["subagent-1"], 200_000)], "H11");

  assert.equal(found.length, 1);
  assert.deepEqual(defined(found[0]).sources, {
    state: "listed",
    attempts: [],
    reviews: [],
    agents: [{ run: 1, id: "subagent-1" }],
    omitted: { state: "exact", value: 0 },
    recordKind: "host usage",
  });
  assert.match(
    defined(found[0]).evidence,
    /claude subagent[^\n]*writer agent subagent-1/u
  );
});

test("H11: a two-run report merges a group with the agent row of its own run only", () => {
  const found = findingsOf(
    [writerRun(["subagent-1"], 1000), writerRun(["subagent-1"], 200_000)],
    "H11"
  );

  assert.equal(found.length, 1);
  assert.equal(defined(found[0]).run, 2);
  const { sources } = defined(found[0]);

  assert.deepEqual("agents" in sources && sources.agents, [
    { run: 2, id: "subagent-1" },
  ]);
});

test("H11: a group of several agents keeps its own finding beside each agent finding", () => {
  const found = findingsOf([writerRun(["subagent-1", "subagent-2"])], "H11");

  const groupOnly = found.filter((f) => !("agents" in f.sources));
  const agentOnly = found.filter((f) => !("recordKind" in f.sources));

  assert.equal(found.length, 3);
  assert.equal(groupOnly.length, 1);
  assert.equal(agentOnly.length, 2);
});

test("H12: review churn past the cap fires per run and cites the reviews; the other run stays silent", () => {
  const quiet = churnFacts({
    reviews: [1, 2].map((round) => ({
      phase: churnKey,
      round,
      accepted: 1,
      rejected: 0,
      cap: 3,
    })),
    roundWorkload: [churnRound(1), churnRound(2)],
  });

  const found = findingsOf(
    [
      churnFacts({
        reviews: [1, 2, 3].map((round) => ({
          phase: churnKey,
          round,
          accepted: 1,
          rejected: 0,
          cap: 1,
        })),
      }),
      quiet,
    ],
    "H12"
  );

  assert.equal(found.length, 1);
  assert.equal(defined(found[0]).run, 1);
  assert.equal(defined(found[0]).component, "references/review-rules.md");
});

test("H12: under-cap fix-induced churn above the thresholds does not fire", () => {
  const scenario = churnFacts({
    reviews: [1, 2].map((round) => ({
      phase: churnKey,
      round,
      accepted: 1,
      rejected: 0,
      cap: 5,
      fixInduced: 1,
    })),
    roundWorkload: [1, 2].map((round) => churnRound(round)),
  });

  assert.equal(findingsOf([scenario], "H12").length, 0);
  assert.ok(
    defined(recoveryOfRun([scenario]).reviewChurn.byRun[0]).rounds > 0,
    "the churn is measured and only H12 stays silent"
  );
});

// SECTION: Provenance, Summary and agent efficiency values

// A session-sourced launch whose reported model has a test rate, so the report prices it.
const pricedInvocation = () =>
  invocation({
    usageSource: "session",
    reportedModels: ["gpt-6-sol"],
    usage: {
      input: 1_000_000,
      output: 100_000,
      models: { "gpt-6-sol": { input: 1_000_000, output: 100_000 } },
    },
  });

test("summary and provenance: Verb and Level come from the first run with a value; startedAt is the earliest valid instant", () => {
  const { text, model } = renderDiagnostics(
    [
      // An empty verb and level do not pass the gate, so the run holds neither.
      sanitizeFacts({
        ...facts({ startedAtInstant: "2026-11-23T12:00:00.000Z" }),
        verb: "",
        level: "",
      }),
      facts({
        verb: "design",
        level: "high",
        startedAtInstant: "2026-11-22T09:00:00.000Z",
      }),
      facts({ verb: "review", level: "low", startedAtInstant: "not a date" }),
    ],
    testPricer()
  );

  const json = serializeJson(model);

  assert.deepEqual(json.summary.verb, { state: "value", value: "design" });
  assert.deepEqual(json.summary.level, { state: "value", value: "high" });
  assert.deepEqual(json.provenance.verb, json.summary.verb);
  assert.deepEqual(json.provenance.level, json.summary.level);
  assert.deepEqual(json.provenance.startedAt, {
    state: "value",
    value: "2026-11-22T09:00:00.000Z",
  });
  assert.match(text, /^- Runs: 3 · Verb: design · Level: high · /mu);
});

const rateDayRuns = (count: number) =>
  Array.from({ length: count }, (_, index) =>
    facts({
      startedAt: `2026-11-${String(10 + index).padStart(2, "0")}`,
      invocations: [pricedInvocation()],
    })
  );

test("provenance: the rate basis day joins up to eight days and counts more, as the rate basis line prints it", () => {
  for (const [count, expected] of [
    [2, "2026-11-10, 2026-11-11"],
    [9, "9 rate days or base-rate fallbacks"],
  ] as const) {
    const { text, model } = renderDiagnostics(rateDayRuns(count), testPricer());

    assert.deepEqual(serializeJson(model).provenance.rateBasis.effectiveDay, {
      state: "value",
      value: expected,
    });
    assert.ok(text.includes(`UTC day ${expected}`), expected);
  }
});

const provenanceOf = (collection?: RunFacts["collection"]) =>
  serializeJson(
    renderDiagnostics(
      [facts({ ...(collection && { collection }) })],
      testPricer()
    ).model
  ).provenance;

test("provenance: collection and retro state hold explicit states", () => {
  assert.equal(provenanceOf().collection.state, "unknown");
  assert.equal(
    provenanceOf({ completed: 2 }).collection.state,
    "complete for observed captures"
  );
  assert.equal(
    provenanceOf({ completed: 2, partial: 1 }).collection.state,
    "partial"
  );
  assert.equal(provenanceOf().retroState.state, "value");
});

test("summary: toolkit time is a count value and the estimated cost line keeps its range and counts", () => {
  const { text, model } = renderDiagnostics(
    [facts({ invocations: [pricedInvocation()] })],
    testPricer()
  );

  const { toolkitMs } = serializeJson(model).summary;

  assert.equal(toolkitMs.state, "exact");
  assert.match(
    text,
    /^- Estimated cost ~\$3\.00(?: \(partial\))? · priced 1 · unpriced 0/mu
  );
});

const lifecyclePrinted = (outcome: string) =>
  renderDiagnostics(
    [
      sanitizeFacts({
        ...facts(),
        invocations: [
          {
            ...bare({ outcome }),
            lifecycleSteps: [step("debug-config", "ok")],
          },
        ],
      }),
    ],
    testPricer()
  ).text;

test("invocations: a healthy attempt prints no lifecycle text; a failed one prints each step", () => {
  assert.doesNotMatch(lifecyclePrinted("ok"), /lifecycle debug-config/u);
  assert.match(
    lifecyclePrinted("timeout"),
    /lifecycle debug-config ok 120\/5000 ms/u
  );
});

const subagentResponse = (overrides: Partial<HostResponseAggregate>) =>
  hostAgent({
    agent: "subagent-1",
    observed: 4,
    uncachedInput: 40,
    cacheWrite: 20,
    ...overrides,
  });

const responseRowOf = (coverage: "complete" | "partial") =>
  defined(
    whole(
      renderDiagnostics(
        [
          facts({
            hostUsages: [hostUsageWith([subagentResponse({ coverage })])],
          }),
        ],
        testPricer()
      ).model
    ).agents.responseRows.find(
      (row) => row.agent.state === "value" && row.agent.value === "subagent-1"
    )
  );

test("response tables: New input / turn adds cache writes to uncached input, and a partial group marks it partial", () => {
  const exact = responseRowOf("complete");
  const partial = responseRowOf("partial");

  assert.deepEqual(exact.newInputPerTurn, {
    state: "exact",
    value: 15,
    partial: false,
  });
  assert.equal(
    partial.newInputPerTurn.state === "exact" &&
      partial.newInputPerTurn.partial,
    true
  );
});

const agentEntry = (
  stage: HostResponseAggregate["stage"],
  model: string,
  input: number
) =>
  hostAgent({
    agent: "subagent-1",
    stage,
    dispatchRole: "writer",
    models: { [model]: { input, output: 0 } },
  });

test("agent rows: one agent over two stages prices each row from its own entries and sorts by cost", () => {
  const { text, model } = renderDiagnostics(
    [
      facts({
        hostUsages: [
          hostUsageWith([
            agentEntry("implementation", "claude-haiku-5", 1_000_000),
            agentEntry("code review", "claude-opus-5-5", 100_000),
          ]),
        ],
      }),
    ],
    testPricer()
  );

  const rows = whole(model).agents.responseRows.filter(
    (row) => row.agent.state === "value" && row.agent.value === "subagent-1"
  );

  assert.deepEqual(
    rows.map((row) => [row.stage, row.model]),
    [
      ["code review", { state: "value", value: "claude-opus-5-5" }],
      ["implementation", { state: "value", value: "claude-haiku-5" }],
    ]
  );
  // Opus costs $1.50 and Haiku $0.25: each row prices its own entries and the dearer row sorts first.
  assert.deepEqual(
    rows.map((row) => row.cost),
    [
      { low: 1.5, high: 1.5 },
      { low: 0.25, high: 0.25 },
    ]
  );

  const [agent] = whole(model).agents.rows;

  assert.deepEqual(defined(agent).cost, { low: 1.75, high: 1.75 });
  assert.equal(defined(agent).costPartial, false);
  assert.ok(
    agentTableOf(text).indexOf("claude-opus-5-5") <
      agentTableOf(text).indexOf("claude-haiku-5"),
    "the table sorts the dearer row first"
  );
});

test("H5: reasoning tokens outside the output count toward the dominant invocation", () => {
  const reasoning = invocation({
    slot: "codex[0]",
    usage: {
      input: 1000,
      output: 0,
      reasoning: 9000,
      reasoningInOutput: false,
    },
  });

  const small = (id: string) =>
    invocation({ slot: id, usage: { input: 2000, output: 0 } });

  const found = only(
    heuristics(
      facts({ invocations: [reasoning, small("codex[1]"), small("codex[2]")] })
    ),
    "H5"
  );

  assert.equal(found.length, 1);
  assert.match(
    defined(found[0]).evidence,
    /10,000 of 14,000 measured uncached/u
  );
});

// SECTION: JSON v2 completeness and the Tier table fold

const nullPaths = (value: unknown, at = "$"): string[] => {
  if (value === null) {
    return [at];
  }

  if (Array.isArray(value)) {
    return value.flatMap((item, index) => nullPaths(item, `${at}[${index}]`));
  }

  return typeof value === "object"
    ? Object.entries(value).flatMap(([key, item]) =>
        nullPaths(item, `${at}.${key}`)
      )
    : [];
};

test("diagnostics json v2: a full, a sparse and a two-run report hold no bare null", () => {
  const pricer = testPricer();

  for (const runs of [
    [multiRoundFixture()],
    [multiRoundFixture(), facts({ invocations: [], phases: [] })],
    [facts({ invocations: [bare()], phases: [] })],
  ]) {
    const json = serializeJson(renderDiagnostics(runs, pricer).model);

    assert.deepEqual(nullPaths(json), []);
    assert.deepEqual(
      Object.keys(json).slice(0, 4),
      ["schemaVersion", "truncated", "provenance", "warnings"],
      "the v2 sections follow the schema version"
    );
  }
});

/** Host, subagent and delegate usage that is all priced, plus `launches` more delegate launches. */
const spendRun = (launches: InvocationFacts[] = []) =>
  facts({
    hostUsages: [
      {
        platform: "claude",
        userTurns: 3,
        userTurnsByStage: { plan: 3 },
        rows: (["host", "subagent"] as const).map((role) => ({
          stage: "plan" as const,
          role,
          model: "claude-opus-5-5",
          effort: null,
          input: 1000,
          output: 100,
          cacheRead: 0,
          turns: 2,
        })),
      },
    ],
    invocations: [
      invocation({
        usageSource: "session",
        usage: { input: 500, output: 50, turns: 1 },
      }),
      ...launches,
    ],
  });

const SPEND_HEADINGS = [
  "### Spend & Turns by Role",
  "### Spend & Turns by Tier",
  "### Spend & Turns by Stage",
];

test("spend tables: equal headers, equal Cost and Tokens totals, and User turns on the host alone", () => {
  const { text, model } = renderDiagnostics([spendRun()], testPricer());
  const json = whole(model);

  const headers = SPEND_HEADINGS.map((heading) =>
    defined(/^\| [^\n]*\|$/mu.exec(defined(text.split(heading)[1]))?.[0])
      .split(" | ")
      .slice(1)
      .join(" | ")
  );

  assert.equal(new Set(headers).size, 1, headers.join("\n"));

  const totals = [json.roles, json.tiers, json.stages].map((rows) => [
    rows.reduce((n, r) => n + ("low" in r.cost ? r.cost.low : 0), 0),
    rows.reduce((n, r) => n + ("value" in r.tokens ? r.tokens.value : 0), 0),
  ]);

  assert.ok((defined(totals[0])[0] ?? 0) > 0);
  assert.deepEqual(totals[1], totals[0]);
  assert.deepEqual(totals[2], totals[0]);

  assert.deepEqual(
    json.tiers.map((row) => [row.tier, row.userTurns]),
    [
      ["host", { state: "exact", value: 3 }],
      ["reasoning", { state: "notApplicable" }],
      ["unknown", { state: "notApplicable" }],
    ]
  );
  assert.deepEqual(
    tableRowsAfter(text, "### Spend & Turns by Tier").map((row) => row[5]),
    ["3", "n/a", "n/a"]
  );
});

test("spend tables: a Stage row names its unpriced and unmeasured usage and no gap of a role it lacks", () => {
  const { text, model } = renderDiagnostics(
    [
      spendRun([
        invocation({
          phase: "implement",
          model: "unlisted-model",
          usageSource: "session",
          usage: { input: 10, output: 1 },
        }),
        bare({ phase: "implement" }),
      ]),
    ],
    testPricer()
  );

  const { stages } = whole(model);

  const unpriced = stages.findIndex((row) => row.coverage.unpricedUnits > 0);

  const cell = defined(
    tableRowsAfter(text, "### Spend & Turns by Stage")[unpriced]?.at(-1)
  );

  assert.equal(stages[unpriced]?.coverage.unpricedUnits, 1);
  assert.match(cell, /1 session, 1 unmeasured/u);
  assert.match(cell, /1 observed unit unpriced/u);
  assert.doesNotMatch(cell, /usage unavailable/u);
});

test("tier table: the cells print the tier, share, cost, tokens, turns and roles", () => {
  const { text, model } = renderDiagnostics(
    [multiRoundFixture()],
    testPricer()
  );

  const rows = tableRowsAfter(text, "### Spend & Turns by Tier");
  const { tiers } = whole(model);

  assert.ok(text.includes("| Tier | Share |"));
  assert.equal(rows.length, tiers.length);

  for (const [index, cells] of rows.entries()) {
    const tier = defined(tiers[index]);

    assert.equal(cells[0], tier.label);
    assert.equal(cells[3], cellFormatters.countText(tier.tokens));
    assert.equal(cells[4], cellFormatters.ratioText(tier.cacheHit));
    assert.equal(cells[5], cellFormatters.countText(tier.userTurns));
    assert.equal(cells[6], cellFormatters.countText(tier.llmTurns));
    assert.equal(
      cells[7],
      cellFormatters.toolCellOf(tier.toolCalls, tier.toolTurns)
    );
  }
});

test("tier table: compaction folds the tier rows only after the other tables are dropped", () => {
  const pricer = testPricer();
  const full = renderDiagnostics([multiRoundFixture()], pricer);
  const fullTiers = whole(full.model).tiers.length;

  assert.ok(fullTiers > 1, "the fixture holds several tiers");
  assert.deepEqual(
    FOLD_ORDER.slice(-2),
    ["yield", "tiers"],
    "the tier rows fold last, after the responder yield rows"
  );

  let folded = 0;

  for (
    let limit = Buffer.byteLength(full.text);
    limit >= DIAGNOSTIC_LIMITS.reportBytes / 64;
    limit -= 50
  ) {
    const { model, text } = renderDiagnostics(
      [multiRoundFixture()],
      pricer,
      limit
    );

    if (model.truncated) {
      break;
    }

    if (model.tiers.length < fullTiers) {
      folded += 1;
      assert.ok(text.includes("tier rows"), "the fold names the tier rows");
      // A table folded to zero kept rows still prints its one folded row.
      assert.ok(
        model.tokensByStage.length <= 1 &&
          model.tokensByPlatform.length <= 1 &&
          model.roundTiming.length === 0 &&
          model.roundWorkload.length === 0,
        "every table that folds before the tier table is already at its minimum"
      );
    }
  }

  assert.ok(folded > 0, "some limit folds the tier rows without truncating");
});

const runWithDelegateCoverage = (coverage: InvocationFacts["coverage"]) =>
  facts({
    hostUsages: [
      {
        platform: "claude",
        rows: [
          {
            stage: "implementation",
            role: "host",
            model: "claude-haiku-5",
            effort: null,
            input: 10,
            cacheRead: 10,
            output: 1,
            turns: 1,
            toolCalls: 1,
            toolTurns: 1,
          },
        ],
      },
    ],
    invocations: [
      invocation({
        platform: "opencode",
        usageSource: "session",
        ...(coverage && { coverage }),
        usage: {
          input: 100,
          cacheRead: 100,
          output: 10,
          turns: 3,
          toolCalls: 2,
          toolTurns: 2,
          models: {
            "a#high": {
              input: 60,
              cacheRead: 60,
              output: 6,
              turns: 2,
              toolCalls: 1,
              toolTurns: 1,
            },
            "b#high": {
              input: 40,
              cacheRead: 40,
              output: 4,
              turns: 1,
              toolCalls: 1,
              toolTurns: 1,
            },
          },
        },
      }),
    ],
  });

const oneUnmeasured = (value: number) => ({
  state: "lowerBound",
  value,
  unmeasured: 1,
});

test("a delegate with an unrecorded step makes each turn and tool count that includes it a lower bound", () => {
  const { text, model } = renderDiagnostics(
    [runWithDelegateCoverage(["unrecorded steps"])],
    testPricer()
  );

  const report = whole(model);
  assert.deepEqual(report.summary.llmTurns, oneUnmeasured(4));
  assert.deepEqual(report.summary.toolCalls, oneUnmeasured(3));
  assert.deepEqual(report.summary.toolTurns, oneUnmeasured(3));
  assert.ok(report.summary.cacheHit.state === "exact");
  assert.equal(report.summary.cacheHit.partial, true);

  const role = defined(report.roles.find((r) => r.role === "delegate"));
  assert.deepEqual(role.llmTurns, oneUnmeasured(3));
  assert.deepEqual(role.toolCalls, oneUnmeasured(2));

  const review = report.stages.flatMap((s) =>
    s.llmTurns.state === "lowerBound" ? [s.llmTurns] : []
  );

  assert.deepEqual(review, [oneUnmeasured(3)]);

  const tiers = report.tiers.flatMap((t) =>
    t.llmTurns.state === "lowerBound" ? [t.llmTurns] : []
  );

  assert.deepEqual(tiers, [oneUnmeasured(3)]);

  const drivers = serializeJson(model).costDrivers.flatMap((r) =>
    r.llmTurns.state === "lowerBound" ? [r.llmTurns.value] : []
  );

  assert.deepEqual(
    drivers.toSorted((a, b) => a - b),
    [1, 2]
  );
  assert.ok(text.includes("delegate coverage: unrecorded steps"), text);
  assert.ok(text.includes("≥4 (1 unmeasured)"), text);

  const plain = whole(
    renderDiagnostics([runWithDelegateCoverage(undefined)], testPricer()).model
  );

  assert.deepEqual(plain.summary.llmTurns, { state: "exact", value: 4 });
});

test("stdout usage beside an unrecorded step is a stdout fallback and one unmeasured unit", () => {
  const { text, model } = renderDiagnostics([
    facts({
      hostUsages: [
        {
          platform: "claude",
          rows: [
            {
              stage: "implementation",
              role: "host",
              model: "claude-haiku-5",
              effort: null,
              input: 10,
              output: 1,
              turns: 1,
            },
          ],
        },
      ],
      invocations: [
        invocation({
          platform: "opencode",
          usageSource: "stdout",
          coverage: ["unrecorded steps"],
          usage: { input: 100, output: 10 },
        }),
      ],
    }),
  ]);

  assert.deepEqual(whole(model).summary.llmTurns, {
    state: "lowerBound",
    value: 1,
    unmeasured: 1,
  });
  assert.ok(text.includes("delegate stdout fallback"), text);
});

test("the Summary states that cost is a list-price equivalent", () => {
  assert.match(
    render([facts()]),
    /^- Cost is a list-price equivalent: .*not billed\.$/mu
  );
});

test("the agent table shows tokens, cache hit and LLM turns, and a delegate row its launch cost", () => {
  const { model } = renderDiagnostics(
    [
      facts({
        hostUsages: [
          hostUsageWith([
            hostAgent({
              agent: "subagent-1",
              models: {
                "claude-haiku-5": { input: 100, cacheRead: 300, output: 50 },
              },
            }),
          ]),
        ],
        invocations: [
          invocation({
            usage: { input: 1000, cacheRead: 1000, output: 100, turns: 3 },
            responses: [
              delegateAgent({ stage: "code review", agent: delegateIdOf(1) }),
            ],
          }),
        ],
      }),
    ],
    testPricer()
  );

  const rows = whole(model).agents.responseRows;
  const host = defined(rows.find((r) => r.role === "subagent"));
  const delegate = defined(rows.find((r) => r.role === "delegate"));

  assert.deepEqual(host.tokens, { state: "exact", value: 450 });
  assert.deepEqual(host.cacheHit, {
    state: "exact",
    value: 0.75,
    partial: false,
  });
  assert.deepEqual(host.llmTurns, { state: "exact", value: 2 });
  assert.deepEqual(delegate.tokens, { state: "exact", value: 2100 });
  assert.deepEqual(delegate.llmTurns, { state: "exact", value: 3 });
  assert.deepEqual(delegate.cost, { low: 0.0032, high: 0.0032 });
});

// SECTION: Ranked findings, cache rebuild finding, and short phases

const usd = (value: number): PricedCost => ({
  low: value,
  high: value,
  priced: true,
  reasons: new Set(),
});

const rebuildFindings = (total: number, cost: number) =>
  only(
    heuristics(facts(), 1, undefined, {
      total: usd(total),
      groups: [],
      agents: [],
      rebuild: {
        cost: usd(cost),
        agent: {
          id: "subagent-1",
          dispatchRole: "writer",
          cost: usd(cost),
          count: 3,
          longestWaitMs: 400_000,
        },
      },
    }),
    "H13"
  );

test("H13 fires only above both the rebuild share and the dollar limit", () => {
  const finding = assertStructure(
    rebuildFindings(10, 1.01)[0],
    "token-economy"
  );

  assert.equal(finding.component, "references/templates/dispatch-rules.md");
  assert.deepEqual(finding.stake, { low: 1.01, high: 1.01 });
  assert.match(finding.evidence, /writer agent subagent-1/u);
  assert.match(finding.evidence, /3 rebuilds, longest wait 6m 40s/u);
  assert.match(finding.proposedFix, /waits inside the cache lifetime/u);

  assert.deepEqual(rebuildFindings(20, 2), [], "at the share limit");
  assert.deepEqual(rebuildFindings(5, 1), [], "at the dollar limit");
  assert.deepEqual(rebuildFindings(30, 2), [], "below the share limit");
  assert.deepEqual(rebuildFindings(2, 0.9), [], "below the dollar limit");
});

test("H13 names the agent that paid most of the run's cache rebuilds", () => {
  const { model } = renderDiagnostics(
    [
      facts({
        invocations: [],
        hostUsages: [
          {
            platform: "claude",
            rows: [
              {
                stage: "plan",
                role: "subagent",
                model: "claude-opus-5-5",
                effort: null,
                input: 0,
                output: 0,
                cacheWrite: 1_000_000,
                cacheWrite5m: 1_000_000,
                dispatchRole: "writer",
                agent: "subagent-1",
                rebuilds: {
                  count: 2,
                  longestWaitMs: 1_366_000,
                  bands: {
                    le200k: {
                      input: 0,
                      output: 0,
                      cacheWrite: 1_000_000,
                      cacheWrite5m: 1_000_000,
                    },
                  },
                },
              },
            ],
          },
        ],
      }),
    ],
    testPricer()
  );

  const found = only(whole(model).findings, "H13");

  assert.equal(found.length, 1);
  assert.match(
    defined(found[0]).evidence,
    /writer agent subagent-1: ~\$[\d.]+, 2 rebuilds, longest wait 22m 46s/u
  );
});

const failedTwice = (outcome: string, model: string, count = 2) =>
  Array.from({ length: count }, () =>
    invocation({
      // SAFETY: the failure classes under test are recorded outcome strings.
      outcome,
      model,
      usage: { input: 1000, output: 40 },
    })
  );

const findingRows = (text: string) =>
  sectionOf(text, "## Findings", "### Spend & Turns by Role")
    .split("\n")
    .filter(isFindingRow)
    .map(cellsOf);

test("findings rank by cost, then time, then the former order", () => {
  const { text } = renderDiagnostics(
    [
      facts({
        invocations: [
          ...failedTwice("no-report", "mystery"),
          ...failedTwice("quota", "gpt-6-sol"),
        ],
        observations: [observation()],
      }),
    ],
    testPricer()
  );

  const rows = findingRows(text);

  assert.equal(rows.length, 3);
  assert.match(defined(rows[0])[1] ?? "", /^~\$/u);
  assert.match(defined(rows[1])[1] ?? "", /^\d+m/u);
  assert.equal(defined(rows[2])[1], "—");
  assert.ok(text.indexOf("## Findings") > text.indexOf("## Summary"));
  assert.doesNotMatch(text, /Top findings/u);
});

test("findings of one heuristic and component print once with every cause, the costliest first", () => {
  const { model, text } = renderDiagnostics(
    [
      facts({ invocations: failedTwice("quota", "gpt-6-sol") }),
      facts({ invocations: failedTwice("quota", "gpt-6-sol", 3) }),
    ],
    testPricer()
  );

  const rows = findingRows(text);
  const causes = only(whole(model).findings, "H1");

  assert.equal(rows.length, 1);
  assert.match(
    defined(rows[0])[3] ?? "",
    /^`quota`: 3 of 3 .*\(\+1 more cause\)$/u
  );
  assert.equal(causes.length, 2);

  for (const cause of causes) {
    assert.ok("low" in cause.stake, "each cause keeps its stake in JSON");
    assert.ok(text.includes(cause.evidence), cause.evidence);
  }

  const details = sectionOf(
    text,
    "## Findings",
    "### Spend & Turns by Role"
  ).split("\n");

  const count = (label: string) =>
    details.filter((line) => line.startsWith(label)).length;

  assert.equal(count("- Proposed fix (unverified):"), 1);
  assert.equal(count("- Evidence:"), 2);
  assert.equal(count("- Source:"), 2);
});

test("retro findings of one component stay separate", () => {
  const { text } = renderDiagnostics(
    [facts({ observations: [observation(), observation({ id: "o2" })] })],
    testPricer()
  );

  assert.equal(findingRows(text).length, 2);
});

const timedPhase = (key: string, outcome: string, wallMs: number) => ({
  key,
  name: key,
  outcome,
  wallMs,
});

test("Phases drop token columns and fold short successful phases into one row", () => {
  const { model, text } = renderDiagnostics(
    [
      facts({
        invocations: [],
        phases: [
          timedPhase("plan", "ok", 400),
          timedPhase("delegate", "ok", 300),
          timedPhase("lint", "failed", 200),
          timedPhase("review", "ok", 5000),
        ],
      }),
    ],
    testPricer()
  );

  const table = sectionOf(text, "### Phases", "</details>")
    .split("\n")
    .filter((line) => line.startsWith("|"));

  assert.doesNotMatch(defined(table[0]), /Input|Cache|Output/u);
  assert.deepEqual(
    table.slice(2).map((line) => cellsOf(line).slice(0, 2)),
    [
      ["plan, delegate", "ok"],
      ["— · lint", "failed"],
      ["— · review", "ok"],
      ["all phases", "complete"],
    ]
  );
  assert.equal(
    serializeJson(model).phases?.length,
    5,
    "each phase and all phases"
  );
});
