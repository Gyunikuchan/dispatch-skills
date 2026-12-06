import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import { resolvePricing } from "../../../skills/dispatch/scripts/lib/pricing.ts";
import { claude } from "../../../skills/dispatch/scripts/platforms/claude.ts";
import { observeTool } from "../../../skills/dispatch/scripts/toolkit/diagnostics-capture.ts";
import {
  sessionFacts,
  writeDiagnostics,
} from "../../../skills/dispatch/scripts/toolkit/diagnostics.ts";
import {
  normalizeUsage,
  renderDiagnostics,
} from "../../../skills/dispatch/scripts/toolkit/domain/diagnostics.ts";
import type { Fold } from "../../../skills/dispatch/scripts/toolkit/ledger.ts";
import { defined } from "../../helpers/guards.ts";
import { narrow, withFields, text } from "./helpers/json.ts";
import { sessionFixture } from "./helpers/session.ts";

const writeJson = (file: string, value: unknown) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(value)}\n`);
};

const rosterSlot = (
  slot: string,
  platform: string,
  options: { native?: boolean; reserve?: boolean; model?: string } = {}
) => ({
  slot,
  platform,
  index: 0,
  native: options.native ?? false,
  reserve: options.reserve ?? false,
  model: options.model ?? "model-a",
});

const finding = (
  id: string,
  marker: {
    recurrence?: { of: string };
    unresolved?: { of: string };
    severity?: string;
    sources?: string[];
  } = {}
) => ({
  id,
  severity: marker.severity ?? "SHOULD",
  category: "correctness",
  locus: "scripts/dispatch.ts:L1",
  defect: `Finding ${id} describes a repeat`,
  proposedFix: `Resolve ${id}`,
  sources: marker.sources ?? ["claude[0]"],
  scope: "in",
  ...(marker.recurrence && { recurrence: marker.recurrence }),
  ...(marker.unresolved && { unresolved: marker.unresolved }),
});

const slotFile = (
  reviewDir: string,
  round: number,
  slot: string,
  generation = 1
) =>
  path.join(
    reviewDir,
    `round-${round}`,
    `gen-${generation}`,
    "slots",
    `${slot}.json`
  );

const roundSubject = (
  session: string,
  review: string,
  round: number,
  generation = 1
) =>
  crypto
    .createHash("sha256")
    .update(
      path.join(
        session,
        ".state",
        "reviews",
        review,
        `round-${round}`,
        `gen-${generation}`
      )
    )
    .digest("hex")
    .slice(0, 16);

const captureRuns = (session: string, invocations: unknown[]) => {
  writeJson(path.join(session, ".state", "diagnostics", "run-1.json"), {
    capture: { state: "completed", start: 0, end: 1 },
    phases: [],
    invocations,
    reviews: [],
  });
};

const attempt = (
  subject: string,
  input: {
    slot: string;
    platform: string;
    model: string;
    attempt?: number;
    targetSlot?: string;
    outcome?: string;
    launched?: boolean;
    tokens?: number;
  }
) => ({
  phase: "plan-review",
  subject,
  attempt: input.attempt ?? 1,
  platform: input.platform,
  model: input.model,
  mode: "cli",
  surface: "cli",
  launched: input.launched ?? true,
  outcome: input.outcome ?? "ok",
  slot: input.slot,
  ...((input.targetSlot ?? "").length > 0 && { targetSlot: input.targetSlot }),
  ...(!(input.tokens === undefined) && {
    usage: { input: input.tokens, output: 0 },
  }),
});

const ruling = (seq: number, review: string, id: string, value: string) => ({
  seq,
  key: `ruling-${seq}`,
  at: `2026-01-01T00:00:0${seq}Z`,
  kind: "ruling",
  by: "tool",
  data: {
    subject: `review:${review}:${id}`,
    ruling: value,
    rationale: "Recorded.",
  },
});

const saveRound = (input: {
  session: string;
  review: string;
  round: number;
  roster: ReturnType<typeof rosterSlot>[];
  outcomes: unknown[];
  findings?: unknown[];
  generation?: number;
}) => {
  const generation = input.generation ?? 1;
  const reviewDir = path.join(input.session, ".state", "reviews", input.review);
  const roundDir = path.join(reviewDir, `round-${input.round}`);
  writeJson(path.join(roundDir, "round.json"), {
    round: input.round,
    generation,
    cap: 4,
    level: "high",
    roster: input.roster,
    scope: "Full review",
    startSeq: 0,
    spec: { path: "spec.md", hash: `sha256:${"a".repeat(64)}` },
    target: { base: "a".repeat(40), head: "b".repeat(40) },
  });

  for (const outcome of input.outcomes) {
    const { slot } = narrow(outcome, withFields({ slot: text }));
    writeJson(slotFile(reviewDir, input.round, slot, generation), outcome);
  }

  if (input.findings) {
    writeJson(path.join(roundDir, "findings.json"), {
      review: input.review,
      round: input.round,
      cap: 4,
      level: "high",
      findings: input.findings,
      clusters: [],
      failed: input.outcomes.filter(
        (outcome) =>
          narrow(outcome, withFields({ state: text })).state === "failed"
      ),
    });
  }
};

test("review yield renders per slot outcomes", () => {
  const f = sessionFixture({ memory: true });

  try {
    const review = "plan-yield";
    const must = finding("F1", { severity: "MUST", sources: ["claude[0]"] });

    const should = finding("F2", {
      severity: "SHOULD",
      sources: ["claude[0]"],
    });

    const consider = finding("F3", {
      severity: "CONSIDER",
      sources: ["codex[0]"],
    });

    const duplicate = finding("F4", {
      severity: "MUST",
      sources: ["codex[0]"],
    });

    const shared = finding("F5", {
      severity: "SHOULD",
      sources: ["claude[0]", "codex[0]"],
    });

    const nativeFinding = finding("F6", {
      severity: "MUST",
      sources: ["native[0]"],
    });

    const toolFinding = finding("F7", { severity: "MUST", sources: ["tool"] });

    const unruledFinding = finding("F8", {
      severity: "MUST",
      sources: ["claude[0]"],
    });

    saveRound({
      session: f.session,
      review,
      round: 1,
      roster: [
        rosterSlot("claude[0]", "claude", { model: "model-a" }),
        rosterSlot("codex[0]", "codex", { model: "model-b" }),
        rosterSlot("agy[0]", "agy", { model: "model-c" }),
        rosterSlot("native[0]", "codex", { native: true }),
      ],
      outcomes: [
        {
          slot: "claude[0]",
          state: "done",
          text: "ok",
          responder: {
            slot: "claude[0]",
            platform: "claude",
            model: "model-a",
            native: false,
          },
        },
        {
          slot: "codex[0]",
          state: "done",
          text: "ok",
          responder: {
            slot: "codex[0]",
            platform: "codex",
            model: "model-b",
            native: false,
          },
        },
        { slot: "agy[0]", state: "done", text: "ok" },
        {
          slot: "native[0]",
          state: "done",
          text: "ok",
          responder: {
            slot: "native[0]",
            platform: "codex",
            model: "model-a",
            native: true,
          },
        },
      ],
      findings: [
        must,
        should,
        consider,
        duplicate,
        shared,
        nativeFinding,
        toolFinding,
        unruledFinding,
      ],
    });
    const subject = roundSubject(f.session, review, 1);
    captureRuns(f.session, [
      attempt(subject, {
        slot: "claude[0]",
        platform: "claude",
        model: "model-a",
        tokens: 1000,
      }),
      attempt(subject, {
        slot: "codex[0]",
        platform: "codex",
        model: "model-b",
        tokens: 500,
      }),
      attempt(subject, { slot: "agy[0]", platform: "agy", model: "model-c" }),
    ]);

    // oxlint-disable-next-line anti-slop/require-safety-comment-for-type-assertion -- test fixture establishes this shape before the assertion
    const fold = {
      records: [
        ruling(1, review, "F1", "accepted"),
        ruling(2, review, "F2", "rejected"),
        ruling(3, review, "F3", "deferred"),
        ruling(4, review, "F4", "duplicate"),
        ruling(5, review, "F5", "accepted"),
        ruling(6, review, "F6", "accepted"),
        ruling(7, review, "F7", "accepted"),
      ],
      lastSeq: 7,
      torn: null,
    } as Fold;

    const facts = sessionFacts(f.session, fold, "complete");

    const row = (platform: string, kind = "platform") =>
      defined(
        defined(facts.slotYield).find(
          (value) => value.platform === platform && value.kind === kind
        )
      );

    assert.deepEqual(row("claude"), {
      kind: "platform",
      platform: "claude",
      model: "model-a",
      raised: { MUST: 2, SHOULD: 2, CONSIDER: 0 },
      accepted: 2,
      rejected: 1,
      deferred: 0,
      duplicate: 0,
      unruled: 1,
      tokens: 1000,
      measured: 1,
      launched: 1,
      attempts: [
        {
          platform: "claude",
          model: "model-a",
          effort: null,
          usage: { input: 1000, output: 0 },
        },
      ],
    });
    assert.deepEqual(row("codex"), {
      kind: "platform",
      platform: "codex",
      model: "model-b",
      raised: { MUST: 1, SHOULD: 1, CONSIDER: 1 },
      accepted: 1,
      rejected: 0,
      deferred: 1,
      duplicate: 1,
      unruled: 0,
      tokens: 500,
      measured: 1,
      launched: 1,
      attempts: [
        {
          platform: "codex",
          model: "model-b",
          effort: null,
          usage: { input: 500, output: 0 },
        },
      ],
    });
    assert.deepEqual(row("agy"), {
      kind: "platform",
      platform: "agy",
      model: "model-c",
      raised: { MUST: 0, SHOULD: 0, CONSIDER: 0 },
      accepted: 0,
      rejected: 0,
      deferred: 0,
      duplicate: 0,
      unruled: 0,
      measured: 0,
      launched: 1,
      attempts: [{ platform: "agy", model: "model-c", effort: null }],
    });
    assert.deepEqual(row("codex", "native"), {
      kind: "native",
      platform: "codex",
      model: null,
      raised: { MUST: 1, SHOULD: 0, CONSIDER: 0 },
      accepted: 1,
      rejected: 0,
      deferred: 0,
      duplicate: 0,
      unruled: 0,
      measured: 0,
      launched: 0,
    });
    assert.deepEqual(row("tool", "tool"), {
      kind: "tool",
      platform: "tool",
      model: null,
      raised: { MUST: 1, SHOULD: 0, CONSIDER: 0 },
      accepted: 1,
      rejected: 0,
      deferred: 0,
      duplicate: 0,
      unruled: 0,
      measured: 0,
      launched: 0,
    });
    const report = fs.readFileSync(writeDiagnostics(f.session, facts), "utf-8");
    assert.match(report, /### Responder yield/u);
    assert.match(
      report,
      /^\| claude \| model-a \| 2\/2\/0 \| 2 \| 1 \| 0 \| — \| — \| none \|$/mu
    );
    assert.match(
      report,
      /^\| codex \| model-b \| 1\/1\/1 \| 1 \| 0 \| 1 \| — \| — \| none \|$/mu
    );
    assert.match(
      report,
      /^\| agy \| model-c \| 0\/0\/0 \| 0 \| 0 \| 0 \| — \| 0 accepted \| none \|$/mu
    );
    assert.match(
      report,
      /^\| codex \| native \| 1\/0\/0 \| 1 \| 0 \| 0 \| — \| — \| none \|$/mu
    );
    assert.match(
      report,
      /^\| tool \| n\/a \| 1\/0\/0 \| 1 \| 0 \| 0 \| n\/a \| n\/a \| none \|$/mu
    );
  } finally {
    f.cleanup();
  }
});

test("unconfigured native responder renders unavailable instead of the roster model", () => {
  const f = sessionFixture({ memory: true });

  try {
    saveRound({
      session: f.session,
      review: "plan-null-model",
      round: 1,
      roster: [
        rosterSlot("codex[0]", "codex", {
          native: true,
          model: "model-roster",
        }),
      ],
      outcomes: [
        {
          slot: "codex[0]",
          state: "done",
          text: "ok",
          responder: {
            slot: "codex[0]",
            platform: "codex",
            model: null,
            native: true,
          },
        },
      ],
    });
    // oxlint-disable-next-line anti-slop/require-safety-comment-for-type-assertion -- test fixture establishes this shape before the assertion
    const fold = { records: [], lastSeq: 0, torn: null } as Fold;
    const facts = sessionFacts(f.session, fold, "complete");
    const row = facts.invocations.find((i) => i.slot === "codex[0]");
    assert.ok(row, "the native invocation is reported");
    assert.equal(row?.surface, "native");
    assert.equal(row?.platform, "codex");
    assert.equal(
      row?.model,
      "unavailable",
      `a null responder model never borrows the roster model: ${JSON.stringify(row)}`
    );
  } finally {
    f.cleanup();
  }
});

test("review yield counts every reserve alias attempt", () => {
  const f = sessionFixture({ memory: true });

  try {
    const review = "plan-reserve-alias";
    saveRound({
      session: f.session,
      review,
      round: 1,
      roster: [
        rosterSlot("claude[0]", "claude"),
        rosterSlot("codex[0]", "codex"),
        rosterSlot("copilot[0]", "copilot", {
          reserve: true,
          model: "model-r",
        }),
      ],
      outcomes: [
        {
          slot: "claude[0]",
          state: "done",
          text: "ok",
          responder: {
            slot: "copilot[0]",
            platform: "copilot",
            model: "model-r",
            native: false,
          },
        },
        {
          slot: "codex[0]",
          state: "done",
          text: "ok",
          responder: {
            slot: "copilot[0]",
            platform: "copilot",
            model: "model-r",
            native: false,
          },
        },
      ],
      findings: [
        finding("F1", { severity: "MUST", sources: ["claude[0]"] }),
        finding("F2", { severity: "MUST", sources: ["codex[0]"] }),
      ],
    });
    const subject = roundSubject(f.session, review, 1);
    captureRuns(f.session, [
      attempt(subject, {
        slot: "claude[0]",
        platform: "claude",
        model: "model-a",
        outcome: "auth",
        tokens: 100,
      }),
      attempt(subject, {
        slot: "copilot[0]",
        platform: "copilot",
        model: "model-r",
        targetSlot: "claude[0]",
        attempt: 2,
        tokens: 300,
      }),
      attempt(subject, {
        slot: "copilot[0]",
        platform: "copilot",
        model: "model-r",
        targetSlot: "claude[0]",
        attempt: 3,
        tokens: 300,
      }),
      attempt(subject, {
        slot: "copilot[0]",
        platform: "copilot",
        model: "model-r",
        targetSlot: "codex[0]",
        attempt: 1,
        tokens: 200,
      }),
    ]);

    // oxlint-disable-next-line anti-slop/require-safety-comment-for-type-assertion -- test fixture establishes this shape before the assertion
    const fold = {
      records: [
        ruling(1, review, "F1", "accepted"),
        ruling(2, review, "F2", "accepted"),
      ],
      lastSeq: 2,
      torn: null,
    } as Fold;

    const facts = sessionFacts(f.session, fold, "complete");
    assert.deepEqual(facts.slotYield, [
      {
        kind: "platform",
        platform: "copilot",
        model: "model-r",
        raised: { MUST: 2, SHOULD: 0, CONSIDER: 0 },
        accepted: 2,
        rejected: 0,
        deferred: 0,
        duplicate: 0,
        unruled: 0,
        tokens: 900,
        measured: 4,
        launched: 4,
        attempts: [
          {
            platform: "claude",
            model: "model-a",
            effort: null,
            usage: { input: 100, output: 0 },
          },
          {
            platform: "copilot",
            model: "model-r",
            effort: null,
            usage: { input: 300, output: 0 },
          },
          {
            platform: "copilot",
            model: "model-r",
            effort: null,
            usage: { input: 300, output: 0 },
          },
          {
            platform: "copilot",
            model: "model-r",
            effort: null,
            usage: { input: 200, output: 0 },
          },
        ],
      },
    ]);
    assert.match(
      fs.readFileSync(writeDiagnostics(f.session, facts), "utf-8"),
      /^\| copilot \| model-r \| 2\/0\/0 \| 2 \| 0 \| 0 \| — \| — \| none \|$/mu
    );
  } finally {
    f.cleanup();
  }
});

test("review yield credits the last attempted responder across captures", () => {
  const f = sessionFixture({ memory: true });

  try {
    const review = "plan-retry-capture";
    saveRound({
      session: f.session,
      review,
      round: 1,
      roster: [rosterSlot("claude[0]", "claude")],
      outcomes: [{ slot: "claude[0]", state: "failed", cls: "timeout" }],
    });
    const subject = roundSubject(f.session, review, 1);
    const directory = path.join(f.session, ".state", "diagnostics");
    writeJson(path.join(directory, "run-1.json"), {
      capture: { state: "completed", start: 1, end: 2 },
      phases: [],
      reviews: [],
      invocations: [
        attempt(subject, {
          slot: "claude[0]",
          platform: "claude",
          model: "model-a",
          attempt: 1,
          outcome: "auth",
          tokens: 100,
        }),
        attempt(subject, {
          slot: "claude[0]",
          platform: "claude",
          model: "model-b",
          attempt: 2,
          outcome: "timeout",
          tokens: 200,
        }),
      ],
    });
    writeJson(path.join(directory, "run-2.json"), {
      capture: { state: "completed", start: 3, end: 4 },
      phases: [],
      reviews: [],
      invocations: [
        attempt(subject, {
          slot: "claude[0]",
          platform: "claude",
          model: "model-a",
          attempt: 1,
          outcome: "timeout",
          tokens: 300,
        }),
      ],
    });

    const facts = sessionFacts(
      f.session,
      { records: [], lastSeq: 0, torn: null },
      "complete"
    );

    assert.deepEqual(facts.slotYield, [
      {
        kind: "platform",
        platform: "claude",
        model: "model-a",
        raised: { MUST: 0, SHOULD: 0, CONSIDER: 0 },
        accepted: 0,
        rejected: 0,
        deferred: 0,
        duplicate: 0,
        unruled: 0,
        tokens: 600,
        measured: 3,
        launched: 3,
        attempts: [
          {
            platform: "claude",
            model: "model-a",
            effort: null,
            usage: { input: 100, output: 0 },
          },
          {
            platform: "claude",
            model: "model-b",
            effort: null,
            usage: { input: 200, output: 0 },
          },
          {
            platform: "claude",
            model: "model-a",
            effort: null,
            usage: { input: 300, output: 0 },
          },
        ],
      },
    ]);
    assert.match(
      fs.readFileSync(writeDiagnostics(f.session, facts), "utf-8"),
      /^\| claude \| model-a \| 0\/0\/0 \| 0 \| 0 \| 0 \| — \| 0 accepted \| none \|$/mu
    );
  } finally {
    f.cleanup();
  }
});

test("review yield responder change across rounds", () => {
  const f = sessionFixture({ memory: true });

  try {
    const review = "plan-change";
    saveRound({
      session: f.session,
      review,
      round: 1,
      generation: 2,
      roster: [rosterSlot("claude[0]", "claude", { model: "model-a" })],
      outcomes: [
        {
          slot: "claude[0]",
          state: "done",
          text: "ok",
          responder: {
            slot: "claude[0]",
            platform: "claude",
            model: "model-a",
            native: false,
          },
        },
      ],
      findings: [finding("F1", { severity: "MUST", sources: ["claude[0]"] })],
    });
    saveRound({
      session: f.session,
      review,
      round: 2,
      roster: [rosterSlot("claude[0]", "codex", { model: "model-b" })],
      outcomes: [
        {
          slot: "claude[0]",
          state: "done",
          text: "ok",
          responder: {
            slot: "claude[0]",
            platform: "codex",
            model: "model-b",
            native: false,
          },
        },
      ],
      findings: [finding("F2", { severity: "MUST", sources: ["claude[0]"] })],
    });
    fs.mkdirSync(
      path.join(f.session, ".state", "reviews", review, "round-1", "gen-1"),
      { recursive: true }
    );
    captureRuns(f.session, [
      attempt(roundSubject(f.session, review, 1, 1), {
        slot: "claude[0]",
        platform: "claude",
        model: "model-a",
        tokens: 900,
      }),
      attempt(roundSubject(f.session, review, 1, 2), {
        slot: "claude[0]",
        platform: "claude",
        model: "model-a",
        attempt: 2,
        tokens: 100,
      }),
      attempt(roundSubject(f.session, review, 2), {
        slot: "claude[0]",
        platform: "codex",
        model: "model-b",
        tokens: 200,
      }),
    ]);

    // oxlint-disable-next-line anti-slop/require-safety-comment-for-type-assertion -- test fixture establishes this shape before the assertion
    const fold = {
      records: [
        ruling(1, review, "F1", "accepted"),
        ruling(2, review, "F2", "accepted"),
      ],
      lastSeq: 2,
      torn: null,
    } as Fold;

    const facts = sessionFacts(f.session, fold, "complete");
    assert.deepEqual(
      facts.slotYield
        ?.map((row) => [
          row.platform,
          row.model,
          row.tokens,
          row.accepted,
          row.measured,
          row.launched,
        ])
        .toSorted(),
      [
        ["claude", "model-a", 100, 1, 1, 1],
        ["codex", "model-b", 200, 1, 1, 1],
      ]
    );
    const report = fs.readFileSync(writeDiagnostics(f.session, facts), "utf-8");
    assert.match(
      report,
      /^\| claude \| model-a \| 1\/0\/0 \| 1 \| 0 \| 0 \| — \| — \| 1 prior-generation launches excluded \|$/mu
    );
    assert.match(
      report,
      /^\| codex \| model-b \| 1\/0\/0 \| 1 \| 0 \| 0 \| — \| — \| none \|$/mu
    );
  } finally {
    f.cleanup();
  }
});

test("token table groups by effort and persists reasoning tokens", () => {
  const f = sessionFixture({ memory: true });

  try {
    assert.equal(
      normalizeUsage({ input: 100, output: 10, reasoning: 7 }, "uncached")
        ?.reasoning,
      7
    );
    captureRuns(f.session, [
      {
        phase: "plan-review",
        attempt: 1,
        platform: "codex",
        model: "gpt",
        effort: "low",
        mode: "cli",
        surface: "cli",
        launched: true,
        outcome: "ok",
        usage: { input: 100, output: 10 },
      },
      {
        phase: "plan-review",
        attempt: 2,
        platform: "codex",
        model: "gpt",
        effort: "high",
        mode: "cli",
        surface: "cli",
        launched: true,
        outcome: "ok",
        usage: { input: 200, output: 20 },
      },
      {
        phase: "plan-review",
        attempt: 3,
        platform: "copilot",
        model: "auto",
        effort: "high",
        mode: "cli",
        surface: "cli",
        launched: true,
        outcome: "ok",
        coverage: ["no usage"],
      },
      {
        phase: "plan-review",
        attempt: 4,
        platform: "claude",
        model: "m",
        effort: "high",
        mode: "cli",
        surface: "cli",
        launched: true,
        outcome: "ok",
        usage: {
          input: 100,
          output: 10,
          cacheRead: 20,
          cacheWrite: 3,
          reasoning: 7,
          scope: "invocation",
          provenance: "test",
          inputSemantics: "uncached",
        },
      },
    ]);

    const facts = sessionFacts(
      f.session,
      { records: [], lastSeq: 0, torn: null },
      "complete"
    );

    assert.deepEqual(
      facts.invocations.find((i) => i.platform === "copilot")?.coverage,
      ["no usage"]
    );
    assert.deepEqual(
      facts.invocations.find((i) => i.platform === "claude")?.usage,
      {
        input: 100,
        output: 10,
        cacheRead: 20,
        cacheWrite: 3,
        reasoning: 7,
      }
    );
    const table = fs.readFileSync(writeDiagnostics(f.session, facts), "utf-8");
    assert.match(table, /### Tokens by stage/u);
    assert.match(
      table,
      // NOTE: parity: diagnostics-render.ts emits this column order that diagnostics-format.md defines.
      /^\| Stage \| Platform \| Role \| Model \| Effort \| Uncached input \| Cache read \| Cache write \| Output \| Reasoning \| Coverage \| Cost notes \| Cost \|$/mu
    );
    assert.match(
      table,
      /^\| — \| codex \| delegate \| gpt \(configured\) \| low \| 100 \| — \| — \| 10 \| — \| 1\/1 \| — \| — \|$/mu
    );
    assert.match(
      table,
      /^\| — \| codex \| delegate \| gpt \(configured\) \| high \| 200 \| — \| — \| 20 \| — \| 1\/1 \| — \| — \|$/mu
    );
    assert.match(
      table,
      /^\| — \| copilot \| delegate \| auto \(configured\) \| high \| — \| — \| — \| — \| — \| 0\/1 no usage \| — \| — \|$/mu
    );
    assert.match(
      table,
      /^\| — \| claude \| delegate \| m \(configured\) \| high \| 100 \| 20 \| 3 \| 10 \| 7 \| 1\/1 \| — \| — \|$/mu
    );
    assert.doesNotMatch(table, /^\| — \| codex \| delegate \| all models \|/mu);
  } finally {
    f.cleanup();
  }
});

test("Claude per model reasoning survives the observer capture", async () => {
  const f = sessionFixture({ memory: true });

  try {
    const skill = path.join(f.root, "skill");
    fs.mkdirSync(skill);
    writeJson(path.join(skill, "config.jsonc"), { diagnostics: true });
    f.deps.skillRoot = skill;

    const stdout = JSON.stringify({
      type: "result",
      modelUsage: {
        alpha: { inputTokens: 10, outputTokens: 2, thinkingTokens: 3 },
        beta: { inputTokens: 5, outputTokens: 1, thinkingTokens: 4 },
      },
    });

    const usage = defined(defined(claude.usage)(stdout));
    // eslint-disable-next-line typescript/promise-function-async -- mock returns a Promise; async would require a no-op await
    f.deps.delegate = () =>
      Promise.resolve({
        outcome: {
          status: "ok",
          text: "answer",
          resume: null,
          sessionId: null,
        },
        invocations: [
          {
            platform: "claude",
            model: "aggregate",
            effort: "high",
            mode: "cli",
            launched: true,
            outcome: "ok",
            usage,
          },
        ],
      });

    const observer = defined(
      observeTool(f.session, "delegate", "run", undefined, f.deps)
    );

    const dir = path.join(f.session, "work");
    await observer.deps.delegate(
      "claude",
      {
        promptPath: path.join(dir, "logs", "claude[0].prompt.md"),
        model: null,
        effort: null,
        sandbox: true,
        schemaPath: null,
        resume: null,
        cwd: f.root,
        timeoutMs: 1000,
        outputCapBytes: 1024,
        attachments: [],
        logPath: path.join(dir, "logs", "claude[0].log"),
        briefPath: path.join(dir, "logs", "claude[0].brief.md"),
      },
      "cli"
    );

    const facts = sessionFacts(
      f.session,
      { records: [], lastSeq: 0, torn: null },
      "complete"
    );

    assert.deepEqual(facts.invocations[0]?.usage?.models, {
      alpha: { input: 10, output: 2, reasoning: 3 },
      beta: { input: 5, output: 1, reasoning: 4 },
    });
    const table = fs.readFileSync(writeDiagnostics(f.session, facts), "utf-8");
    assert.match(
      table,
      /^\| — \| claude \| delegate \| alpha \| high \| 10 \| — \| — \| 2 \| 3 \| 1\/1 \| — \| — \|$/mu
    );
    assert.match(
      table,
      /^\| — \| claude \| delegate \| beta \| high \| 5 \| — \| — \| 1 \| 4 \| 1\/1 \| — \| — \|$/mu
    );
    assert.doesNotMatch(table, /^\| — \| claude \| delegate \| aggregate \|/mu);
  } finally {
    f.cleanup();
  }
});

test("origin: a nonzero fix-induced count renders the column", () => {
  const f = sessionFixture({ memory: true });

  try {
    const review = "plan-origin";
    saveRound({
      session: f.session,
      review,
      round: 2,
      roster: [rosterSlot("claude[0]", "claude", { model: "model-a" })],
      outcomes: [
        {
          slot: "claude[0]",
          state: "done",
          text: "ok",
          responder: {
            slot: "claude[0]",
            platform: "claude",
            model: "model-a",
            native: false,
          },
        },
      ],
      findings: [
        { ...finding("F1", { severity: "MUST" }), origin: "fix-induced" },
        { ...finding("F2", { severity: "SHOULD" }), origin: "original" },
        { ...finding("F3", { severity: "SHOULD" }), origin: "fix-induced" },
      ],
    });
    captureRuns(f.session, [
      attempt(roundSubject(f.session, review, 2), {
        slot: "claude[0]",
        platform: "claude",
        model: "model-a",
        tokens: 100,
      }),
    ]);
    // oxlint-disable-next-line anti-slop/require-safety-comment-for-type-assertion -- test fixture establishes this shape before the assertion
    const fold = { records: [], lastSeq: 0, torn: null } as Fold;
    const facts = sessionFacts(f.session, fold, "complete");
    assert.equal(
      facts.slotYield?.find((row) => row.platform === "claude")?.fixInduced,
      2
    );
    const report = fs.readFileSync(writeDiagnostics(f.session, facts), "utf-8");
    assert.match(
      report,
      /^\| Platform \| Model \| M\/S\/C \| Fix-induced \| Accepted /mu
    );
    assert.match(
      report,
      /^\| claude \| model-a \| 1\/2\/0 \| 2 \| 0 \| 0 \| 0 \| — \| 0 accepted \| none \|$/mu
    );
  } finally {
    f.cleanup();
  }
});

test("review yield prices an observed route and keeps redacted mixed usage in the partial subtotal", () => {
  const f = sessionFixture({ memory: true });

  try {
    const review = "plan-observed-model";
    const configured = "configured/alpha";
    const observed = "actual/alpha";
    const subject = roundSubject(f.session, review, 1);
    saveRound({
      session: f.session,
      review,
      round: 1,
      roster: [rosterSlot("opencode[0]", "opencode", { model: configured })],
      outcomes: [
        {
          slot: "opencode[0]",
          state: "done",
          text: "ok",
          responder: { platform: "opencode", model: configured, native: false },
        },
      ],
      findings: [finding("F1", { sources: ["opencode[0]"] })],
    });

    const raw = attempt(subject, {
      slot: "opencode[0]",
      platform: "opencode",
      model: configured,
      tokens: 1_000_000,
    });

    captureRuns(f.session, [
      { ...raw, reportedModels: [observed], usageSource: "session" },
      {
        ...raw,
        attempt: 2,
        usage: { input: 25, output: 0 },
        reportedModels: [observed, "bad model"],
        usageSource: "session",
      },
      {
        ...raw,
        attempt: 3,
        usage: { input: 1_000_000, output: 0 },
        usageSource: "stdout",
        coverage: ["transcript unavailable"],
      },
    ]);

    // oxlint-disable-next-line anti-slop/require-safety-comment-for-type-assertion -- test fixture establishes this shape before the assertion
    const fold = {
      records: [ruling(1, review, "F1", "accepted")],
      lastSeq: 1,
      torn: null,
    } as Fold;

    const facts = sessionFacts(f.session, fold, "complete");
    assert.equal(facts.invocations[1]?.reportedModelAmbiguous, true);
    assert.deepEqual(facts.invocations[1]?.reportedModels, [observed]);
    assert.equal(
      facts.slotYield?.[0]?.attempts?.[1]?.reportedModelAmbiguous,
      true
    );

    const pricer = defined(
      resolvePricing(
        {
          asOf: "2026-11-16",
          source: ["https://example.test/pricing"],
          models: {
            alpha: { rates: { input: 0, output: 0 } },
            [configured]: { rates: { input: 9, output: 9 } },
          },
        },
        { [observed]: { rates: { input: 3, output: 3 } } }
      )
    );

    // oxlint-disable-next-line eslint/no-shadow -- local fixture binding intentionally mirrors shared name
    const { text } = renderDiagnostics([facts], pricer);
    assert.match(
      text,
      /^\| Platform delegates \| ██████████ 100% \| ~\$3\.00 \| 2,000,025 \| — \| — \| n\/a \| — \| — \| 2 session, 1 stdout fallback, transcript unavailable, 1 observed unit unpriced \|$/mu
    );
    const yieldRows = defined(text.split("### Responder yield")[1]);
    assert.match(
      yieldRows,
      /\| ~\$3\.00 partial \| ~\$3\.00 partial \| unpriced model, override qualified rate .*session, stdout fallback, reported: actual\/alpha \|/u
    );
  } finally {
    f.cleanup();
  }
});

test("count value: a tool row prints n/a for Model, Cost and Cost / accepted and none for notes", () => {
  // oxlint-disable-next-line eslint/no-shadow -- local fixture binding intentionally mirrors shared name
  const { text } = renderDiagnostics([
    {
      phases: [],
      invocations: [],
      reviews: [],
      slotYield: [
        {
          kind: "tool",
          platform: "tool",
          model: null,
          raised: { MUST: 1, SHOULD: 0, CONSIDER: 0 },
          accepted: 1,
          rejected: 0,
          deferred: 0,
          duplicate: 0,
          unruled: 0,
          measured: 0,
          launched: 0,
        },
      ],
    },
  ]);

  assert.match(
    text,
    /^\| tool \| n\/a \| 1\/0\/0 \| 1 \| 0 \| 0 \| n\/a \| n\/a \| none \|$/mu
  );
});

test("review yield renders Cost, Cost / accepted, Cost notes and 0 accepted cells", () => {
  const pricer = defined(
    resolvePricing(
      {
        asOf: "2026-11-16",
        source: ["https://example.test/pricing"],
        models: {
          alpha: { rates: { input: 2, output: 10 } },
        },
      },
      undefined
    )
  );

  // oxlint-disable-next-line eslint/no-shadow -- local fixture binding intentionally mirrors shared name
  const { text } = renderDiagnostics(
    [
      {
        phases: [],
        invocations: [],
        reviews: [],
        slotYield: [
          {
            kind: "platform",
            platform: "claude",
            model: "alpha",
            raised: { MUST: 2, SHOULD: 0, CONSIDER: 0 },
            accepted: 2,
            rejected: 0,
            deferred: 0,
            duplicate: 0,
            unruled: 0,
            tokens: 1_000_000,
            measured: 1,
            launched: 2,
            attempts: [
              {
                platform: "claude",
                model: "alpha",
                effort: "high",
                usage: { input: 1_000_000, output: 0 },
              },
              { platform: "claude", model: "alpha", effort: "high" },
            ],
          },
          {
            kind: "platform",
            platform: "codex",
            model: "alpha",
            raised: { MUST: 0, SHOULD: 1, CONSIDER: 0 },
            accepted: 0,
            rejected: 1,
            deferred: 0,
            duplicate: 0,
            unruled: 0,
            tokens: 1_000_000,
            measured: 1,
            launched: 1,
            attempts: [
              {
                platform: "codex",
                model: "alpha",
                effort: "low",
                usage: { input: 1_000_000, output: 0 },
              },
            ],
          },
        ],
      },
    ],
    pricer
  );

  assert.match(
    text,
    /^\| claude \| alpha \| 2\/0\/0 \| 2 \| 0 \| 0 \| ~\$2\.00 partial \| ~\$1\.00 partial \| no usage \|$/mu
  );
  assert.match(
    text,
    /^\| codex \| alpha \| 0\/1\/0 \| 0 \| 1 \| 0 \| ~\$2\.00 \| 0 accepted \| none \|$/mu
  );
});
