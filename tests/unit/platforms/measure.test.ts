import assert from "node:assert/strict";
import { test } from "node:test";

import type { MeasuredUsage } from "../../../skills/dispatch/scripts/lib/usage/launch-usage.ts";
import type { Generation } from "../../../skills/dispatch/scripts/lib/usage/store.ts";
import {
  measureLaunch,
  savedBaseline,
} from "../../../skills/dispatch/scripts/platforms/measure.ts";
import type {
  SessionBaseline,
  StdoutUsage,
} from "../../../skills/dispatch/scripts/platforms/types.ts";
import { NEW_SESSION } from "../../../skills/dispatch/scripts/platforms/types.ts";
import { defined } from "../../helpers/guards.ts";

const sessionWide = (
  counters: MeasuredUsage,
  over: Partial<StdoutUsage> = {}
): StdoutUsage => ({ covers: "session", counters, ...over });

const measured = (
  stdout: StdoutUsage,
  baseline: SessionBaseline = NEW_SESSION,
  generations?: Generation[]
) =>
  measureLaunch({
    read: generations && { complete: false, generations },
    stdout,
    ok: true,
    baseline,
  });

/** The launches of one session, each measured from the baseline that the launch before it left. */
const session = (...reports: StdoutUsage[]) => {
  let baseline = NEW_SESSION;

  return reports.map((report) => {
    const launch = measured(report, baseline);
    ({ baseline } = launch);

    return launch;
  });
};

test("a session-wide report gives each launch only what earlier launches did not count", () => {
  const total = { input: 10, output: 5, cacheRead: 20, cacheWrite: 30 };

  const rows = session(
    sessionWide({ ...total, reasoning: 4 }),
    sessionWide({
      input: 12,
      output: 7,
      cacheRead: 23,
      cacheWrite: 34,
      reasoning: 5,
    }),
    sessionWide({
      input: 15,
      output: 9,
      cacheRead: 29,
      cacheWrite: 41,
      reasoning: 7,
    })
  );

  assert.deepEqual(
    rows.map(({ usage }) => [
      usage?.input,
      usage?.output,
      usage?.cacheRead,
      usage?.cacheWrite,
      usage?.reasoning,
    ]),
    [
      [10, 5, 20, 30, 4],
      [2, 2, 3, 4, 1],
      [3, 2, 6, 7, 2],
    ]
  );
  assert.equal(rows[2]?.baseline.counted?.cacheWrite, 41);
});

const protoModels = (input: number, output: number, cacheRead: number) =>
  Object.fromEntries([["__proto__", { input, output, cacheRead }]]);

test("model keys that name an Object.prototype member count like any other", () => {
  const rows = session(
    sessionWide({
      input: 2,
      output: 1,
      cacheRead: 3,
      models: protoModels(2, 1, 3),
    }),
    sessionWide({
      input: 9,
      output: 3,
      cacheRead: 9,
      models: protoModels(9, 3, 9),
    })
  );

  const key = "__proto__";
  const counted = defined(rows[1]?.baseline.counted);

  assert.equal(Object.hasOwn(defined(counted.models), key), true);
  assert.deepEqual(counted.models?.[key], {
    input: 9,
    output: 3,
    cacheRead: 9,
  });
  assert.deepEqual(rows[1]?.usage?.models?.[key], {
    input: 7,
    output: 2,
    cacheRead: 6,
  });
});

const namedReport = (
  names: readonly string[],
  actualEffort: string | null | undefined
) =>
  sessionWide({
    input: 100 * names.length,
    output: 10 * names.length,
    actualModels: [...names],
    ...(actualEffort !== undefined && { actualEffort }),
    models: Object.fromEntries(
      names.map((name) => [name, { input: 100, output: 10 }])
    ),
  });

test("the counted total unions models and keeps an effort only while every launch agrees", () => {
  for (const [first, second, expected] of [
    ["medium", "medium", "medium"],
    ["medium", "high", null],
    ["medium", null, null],
    [undefined, undefined, undefined],
  ] as const) {
    const [, last] = session(
      namedReport(["model-a"], first),
      namedReport(["model-a", "model-b"], second)
    );

    const counted = last?.baseline.counted;
    assert.deepEqual(counted?.actualModels, ["model-a", "model-b"]);
    assert.equal(counted?.actualEffort, expected);
    assert.deepEqual(counted?.models?.["model-a"], { input: 100, output: 10 });
    // The launch itself names only the model that its share belongs to.
    assert.deepEqual(last?.usage?.actualModels, ["model-b"]);
    assert.equal(last?.usage?.actualEffort, second);
  }
});

test("a launch without per-model counters ends the per-model split of its session", () => {
  const models = { m: { input: 10, output: 5 } };

  const [, second, third] = session(
    sessionWide({ input: 10, output: 5, models }),
    sessionWide({ input: 12, output: 6 }),
    sessionWide({
      input: 15,
      output: 8,
      models: { m: { input: 15, output: 8 } },
    })
  );

  assert.equal(second?.baseline.counted?.models, undefined);
  assert.equal(third?.usage?.input, 3);
  assert.equal(third.usage.models, undefined);
});

test("without a per-model baseline only a report that names its model keeps the attribution", () => {
  const baseline = { known: true, counted: { input: 20, output: 5 } };

  const report = {
    input: 50,
    output: 10,
    actualModels: ["model-x"],
    actualEffort: "high",
    models: { "model-x": { input: 50, output: 10 } },
  };

  const named = measured(sessionWide(report, { attributed: true }), baseline);
  assert.deepEqual(named.usage, {
    input: 30,
    output: 5,
    actualModels: ["model-x"],
    actualEffort: "high",
    models: { "model-x": { input: 30, output: 5 } },
    provenance: "stdout",
  });

  const unnamed = measured(sessionWide(report), baseline);
  assert.deepEqual(unnamed.usage, {
    input: 30,
    output: 5,
    provenance: "stdout",
  });

  const several = measured(
    sessionWide(
      {
        ...report,
        actualModels: ["model-x", "model-y"],
        models: {
          "model-x": { input: 30, output: 5 },
          "model-y": { input: 20, output: 5 },
        },
      },
      { attributed: true }
    ),
    baseline
  );

  assert.deepEqual(several.usage?.actualModels, ["model-x", "model-y"]);
  assert.equal(several.usage?.models, undefined);
});

test("an unchanged session total keeps the baseline without proving a response", () => {
  const counted = { input: 9, output: 3 };

  assert.deepEqual(measured(sessionWide(counted), { known: true, counted }), {
    coverage: ["unverified zero"],
    baseline: { known: true, counted },
  });
});

test("an unknown baseline leaves a session-wide report unmeasured and a per-launch report whole", () => {
  const counters = { input: 9, output: 3 };

  assert.deepEqual(measured(sessionWide(counters), { known: false }), {
    coverage: [],
    baseline: { known: false },
  });
  assert.equal(
    measured({ covers: "launch", counters }, { known: false }).usage?.input,
    9
  );
});

test("a zero report counts only when an event or a successful launch proves it", () => {
  const counters = { input: 0, output: 0 };

  for (const [stdout, ok, zero] of [
    [{ covers: "launch", counters }, true, 0],
    [{ covers: "launch", counters }, false, undefined],
    [{ covers: "session", counters }, true, undefined],
    [{ covers: "session", counters, observed: true }, false, 0],
  ] as const) {
    const launch = measureLaunch({
      read: undefined,
      stdout,
      ok,
      baseline: NEW_SESSION,
    });

    assert.equal(launch.usage?.input, zero);
    assert.deepEqual(
      launch.coverage,
      zero === undefined ? ["unverified zero"] : []
    );
  }
});

test("an empty window that was read is no usage, unless stdout holds tokens", () => {
  const empty = { complete: false, noCalls: true } as const;
  const tokens = sessionWide({ input: 9, output: 3 });
  const zero = sessionWide({ input: 0, output: 0 });

  for (const [read, stdout, coverage] of [
    [empty, undefined, ["no usage"]],
    [empty, zero, ["no usage", "unverified zero"]],
    [{ complete: false }, undefined, ["transcript unavailable"]],
    [empty, tokens, ["transcript unavailable"]],
  ] as const) {
    const launch = measureLaunch({
      read,
      stdout,
      ok: false,
      baseline: { known: false },
    });

    assert.deepEqual(launch.coverage, coverage);
  }
});

const generation = (
  model: string | null,
  input: number,
  effort?: string | null
): Generation => ({
  model,
  counters: { input, output: input / 10 },
  ...(effort !== undefined && { effort }),
});

test("stored generations attribute a session-wide report that names no model", () => {
  const report = sessionWide({ input: 30, output: 3 });

  const attributed = (...generations: Generation[]) => {
    const { usage } = measured(report, NEW_SESSION, generations);

    return [
      usage?.actualModels,
      usage?.models && { ...usage.models },
      usage?.actualEffort,
    ];
  };

  assert.deepEqual(attributed(generation("a", 99, "high")), [
    ["a"],
    { a: { input: 30, output: 3 } },
    "high",
  ]);

  assert.deepEqual(
    attributed(generation("a", 10, "high"), generation("b", 20, null)),
    [
      ["a", "b"],
      { a: { input: 10, output: 1 }, b: { input: 20, output: 2 } },
      null,
    ]
  );

  // A split that misses the report's total, or a call without a model, gives names only.
  assert.deepEqual(attributed(generation("a", 10), generation("b", 10)), [
    ["a", "b"],
    undefined,
    undefined,
  ]);
  assert.deepEqual(attributed(generation("a", 30), generation(null, 0)), [
    ["a"],
    undefined,
    undefined,
  ]);
});

test("a saved baseline with malformed counters is refused", () => {
  const counted = {
    input: 1,
    output: 2,
    actualModels: ["m"],
    models: { m: { input: 1, output: 2 } },
  };

  assert.deepEqual(savedBaseline({ known: true, counted, endMs: 5 }), {
    known: true,
    counted,
    endMs: 5,
  });
  assert.deepEqual(savedBaseline({ known: false, endMs: "5" }), {
    known: false,
  });

  for (const value of [
    undefined,
    [],
    {},
    { known: "true" },
    { known: true, counted: null },
    { known: true, counted: { input: 1 } },
    { known: true, counted: { ...counted, input: -1 } },
    { known: true, counted: { ...counted, actualModels: [1] } },
    { known: true, counted: { ...counted, models: { m: { input: "1" } } } },
  ]) {
    assert.equal(savedBaseline(value), undefined, JSON.stringify(value));
  }
});
