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

  assert.deepEqual(kept(execution), { ref, reused: 0 });
  assert.equal(kept({ ...execution, ref: "../capture" }), undefined);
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

test("model counters: a host response keeps the counters of each model whose name passes the gate", () => {
  const counters = { input: 2, output: 3, turns: 1 };

  assert.deepEqual(responseModels({ "model-a": counters }), {
    "model-a": counters,
  });
  assert.equal(responseModels({ "C:/Users/me/model": counters }), undefined);
  assert.deepEqual(responseModels({ "C:/Users/me/model#high": counters }), {
    "#high": counters,
  });
});

const verbOf = (verb: string) => sanitizeFacts({ ...EMPTY_RUN, verb }).verb;

test("the allowlist keeps a known verb and drops an unknown one", () => {
  assert.equal(verbOf("verify"), "verify");
  assert.equal(verbOf("ship"), undefined);
});

test("the allowlist keeps fix-induced counts and review rounds only as positive integers", () => {
  const facts = sanitizeFacts({
    ...EMPTY_RUN,
    reviews: [2, 0, -1].map((fixInduced, index) =>
      reviewRow({
        phase: "review-1234567890abcdef",
        round: index + 1,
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
  });

  assert.deepEqual(
    facts.reviews.map((review) => review.fixInduced),
    [2, undefined, undefined]
  );
  assert.deepEqual(
    facts.invocations.map((invocation) => invocation.reviewRound),
    [1, undefined, undefined, undefined]
  );
});

test("the allowlist drops the cache writes of a response that reports no observed turns", () => {
  const response = {
    stage: "implementation",
    role: "host",
    basis: "claude-assistant-message",
    cacheWrite: 9,
  };

  const facts = sanitizeFacts({
    ...EMPTY_RUN,
    hostUsages: [
      {
        platform: "claude",
        rows: [],
        responses: [
          { ...response, agent: "host-1", coverage: "complete", observed: 2 },
          { ...response, coverage: "unknown" },
        ],
      },
    ],
  });

  assert.deepEqual(
    facts.hostUsages?.[0]?.responses?.map((row) => row.cacheWrite),
    [9, undefined]
  );
});

test("the allowlist keeps the host tokens and platform of a round and drops malformed ones", () => {
  const review = `review-${"a".repeat(16)}`;

  const hostModels = {
    "m#high": {
      input: 4,
      output: 1,
      bands: { le100k: { input: 4, output: 1 } },
    },
  };

  const facts = sanitizeFacts({
    ...EMPTY_RUN,
    roundWorkload: [
      { review, round: 1, hostModels, hostPlatform: "opencode" },
      {
        review,
        round: 2,
        hostModels: { "m#": { input: -1, output: 1 } },
        hostPlatform: 1,
      },
    ],
  });

  assert.deepEqual(
    facts.roundWorkload?.map((row) => [row.hostModels, row.hostPlatform]),
    [
      [hostModels, "opencode"],
      [undefined, undefined],
    ]
  );
});

const waitsOf = (userWaits: unknown) =>
  sanitizeFacts({ ...EMPTY_RUN, userWaits }).userWaits;

test("the allowlist keeps an empty record of waits, which says that the run never waited", () => {
  assert.deepEqual(waitsOf({}), {});
  assert.deepEqual(waitsOf({ spec: 5, other: 1 }), { spec: 5 });
  assert.equal(waitsOf({ spec: -1 }), undefined);
  assert.equal(waitsOf(undefined), undefined);
});
