import assert from "node:assert/strict";
import test from "node:test";

import { sanitizeFacts } from "../../../skills/dispatch/scripts/toolkit/domain/diagnostics-facts.ts";
import { EMPTY_RUN, reviewRow } from "../../helpers/run-facts.ts";
import { sessionFixture } from "../../helpers/session-world.ts";
import { readBack } from "./helpers/diagnosed-session.ts";

test("keeps bounded recovery facts and strips raw text and locators", () => {
  const ref = "01234567-89ab-4def-8123-0123456789ab";
  const f = sessionFixture({ memory: true });

  const kept = (recoveryExecution: { ref: string }) =>
    readBack(f.session, { result: { end: 1, recoveryExecution } }).result
      ?.recoveryExecution;

  const execution = {
    ref,
    reused: 0,
    launched: -1,
    unresolved: Number.MAX_SAFE_INTEGER,
    prompt: "/private/prompt",
  };

  try {
    assert.deepEqual(kept(execution), { ref, reused: 0 });
    assert.equal(kept({ ...execution, ref: "../capture" }), undefined);
  } finally {
    f.cleanup();
  }
});

const roleResponse = (dispatchRole: string) => ({
  stage: "implementation",
  role: "delegate",
  basis: "claude-assistant-message",
  coverage: "complete",
  agent: "delegate-0123456789abcdef",
  observed: 5,
  dispatchRole,
});

test("dispatch role: the allowlist keeps the invocation and delegate response roles and drops a bad response role", () => {
  const facts = sanitizeFacts({
    ...EMPTY_RUN,
    invocations: [
      {
        phase: "delegate-run",
        platform: "claude",
        model: "custom/model",
        mode: "cli",
        surface: "cli",
        launched: true,
        outcome: "ok",
        dispatchRole: "reviewer",
        responses: [roleResponse("reviewer"), roleResponse("bogus")],
      },
    ],
  });

  assert.equal(facts.invocations[0]?.dispatchRole, "reviewer");
  assert.equal(facts.invocations[0]?.responses?.[0]?.dispatchRole, "reviewer");
  assert.equal(facts.invocations[0]?.responses?.[1]?.dispatchRole, undefined);
});

const usageRow = (role: string, dispatchRole: string) => ({
  stage: "implementation",
  role,
  model: "custom/model",
  effort: null,
  input: 1,
  output: 1,
  dispatchRole,
});

test("dispatch role: the allowlist keeps the role of a subagent usage row and drops a bad role and a host row's role", () => {
  const facts = sanitizeFacts({
    ...EMPTY_RUN,
    hostUsages: [
      {
        platform: "claude",
        rows: [
          usageRow("subagent", "writer"),
          usageRow("subagent", "bogus"),
          usageRow("host", "writer"),
        ],
      },
    ],
  });

  assert.deepEqual(
    facts.hostUsages?.[0]?.rows.map((row) => row.dispatchRole),
    ["writer", undefined, undefined]
  );
});

const delegateResponse = (index: number) => ({
  stage: "implementation",
  role: "delegate",
  basis: "claude-assistant-message",
  coverage: "complete",
  agent: `delegate-${index.toString(16).padStart(16, "0")}`,
  observed: 1,
});

const agentInvocation = (responses: unknown[], agentsDropped?: boolean) => ({
  phase: "delegate-run",
  platform: "claude",
  model: "custom/model",
  mode: "cli",
  surface: "cli",
  launched: true,
  outcome: "ok",
  agentsDropped,
  responses,
});

test("agents dropped: the allowlist keeps a false invocation flag and sets it when delegate responses exceed the cap", () => {
  const facts = sanitizeFacts({
    ...EMPTY_RUN,
    invocations: [
      agentInvocation([delegateResponse(1)], false),
      agentInvocation(
        Array.from({ length: 34 }, (_, index) => delegateResponse(index))
      ),
    ],
  });

  assert.equal(facts.invocations[0]?.agentsDropped, false);
  assert.equal(facts.invocations[1]?.responses?.length, 32);
  assert.equal(facts.invocations[1]?.agentsDropped, true);
});

test("agents dropped: the allowlist keeps the host usage flag", () => {
  const facts = sanitizeFacts({
    ...EMPTY_RUN,
    hostUsages: [{ platform: "claude", rows: [], agentsDropped: true }],
  });

  assert.equal(facts.hostUsages?.[0]?.agentsDropped, true);
});

test("model counters: the allowlist keeps per-model counters on host response records", () => {
  const facts = sanitizeFacts({
    ...EMPTY_RUN,
    hostUsages: [
      {
        platform: "claude",
        rows: [],
        responses: [
          {
            stage: "implementation",
            role: "subagent",
            agent: "subagent-1",
            basis: "claude-assistant-message",
            coverage: "complete",
            observed: 5,
            models: { "model-a": { input: 2, output: 3, turns: 1 } },
          },
        ],
      },
    ],
  });

  assert.deepEqual(facts.hostUsages?.[0]?.responses?.[0]?.models, {
    "model-a": { input: 2, output: 3, turns: 1 },
  });
});

const responseModels = (models: unknown) =>
  sanitizeFacts({
    ...EMPTY_RUN,
    hostUsages: [
      {
        platform: "claude",
        rows: [],
        responses: [
          {
            stage: "implementation",
            role: "subagent",
            agent: "subagent-1",
            basis: "claude-assistant-message",
            coverage: "complete",
            observed: 5,
            models,
          },
        ],
      },
    ],
  }).hostUsages?.[0]?.responses?.[0]?.models;

test("model counters: a host response model key passes the model-name gate", () => {
  const counters = { input: 2, output: 3 };

  assert.equal(responseModels({ "C:/Users/me/model": counters }), undefined);
  assert.deepEqual(responseModels({ "C:/Users/me/model#high": counters }), {
    "#high": counters,
  });
});

test("the allowlist keeps the new counters and verbs and drops invalid ones", () => {
  const clean = sanitizeFacts({
    ...EMPTY_RUN,
    verb: "verify",
    reviews: [2, 0, -1].map((fixInduced, i) =>
      reviewRow({
        phase: "review",
        round: i + 1,
        accepted: 0,
        rejected: 0,
        fixInduced,
      })
    ),
    invocations: [1, 0, 1.5, -2].map((reviewRound) => ({
      phase: "p",
      surface: "cli",
      reviewRound,
    })),
    hostUsages: [
      {
        platform: "claude",
        rows: [],
        responses: [
          {
            stage: "implementation",
            role: "subagent",
            agent: "subagent-1",
            basis: "claude-assistant-message",
            coverage: "complete",
            observed: 2,
            uncachedInput: 5,
            cacheWrite: 9,
          },
          {
            stage: "implementation",
            role: "host",
            basis: "claude-assistant-message",
            coverage: "unknown",
            cacheWrite: 9,
          },
        ],
      },
    ],
    roundWorkload: [
      {
        review: `review-${"a".repeat(16)}`,
        round: 1,
        hostModels: {
          "m#high": {
            input: 4,
            output: 1,
            bands: { le100k: { input: 4, output: 1 } },
          },
        },
        hostPlatform: "opencode",
      },
      {
        review: `review-${"a".repeat(16)}`,
        round: 2,
        hostModels: { "m#": { input: -1, output: 1 } },
        hostPlatform: 1,
      },
    ],
  });

  assert.equal(clean.verb, "verify");
  assert.deepEqual(
    clean.reviews.map((r) => r.fixInduced),
    [2, undefined, undefined]
  );
  assert.deepEqual(
    clean.invocations.map((i) => i.reviewRound),
    [1, undefined, undefined, undefined]
  );
  assert.deepEqual(
    clean.hostUsages?.[0]?.responses?.map((r) => r.cacheWrite),
    [9, undefined]
  );
  assert.deepEqual(clean.roundWorkload?.[0]?.hostModels, {
    "m#high": {
      input: 4,
      output: 1,
      bands: { le100k: { input: 4, output: 1 } },
    },
  });
  assert.equal(clean.roundWorkload?.[0]?.hostPlatform, "opencode");
  assert.equal(clean.roundWorkload?.[1]?.hostModels, undefined);
  assert.equal(clean.roundWorkload?.[1]?.hostPlatform, undefined);
  assert.equal(
    sanitizeFacts({ ...EMPTY_RUN, verb: "ship", reviews: [] }).verb,
    undefined
  );
});
