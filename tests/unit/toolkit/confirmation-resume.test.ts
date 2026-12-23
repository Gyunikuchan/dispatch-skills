import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";

import {
  isRecord,
  parseJson,
} from "../../../skills/dispatch/scripts/lib/json.ts";
import type { JsonObject } from "../../../skills/dispatch/scripts/lib/json.ts";
import type { RunResult } from "../../../skills/dispatch/scripts/platforms/types.ts";
import { CLEAN, fixture, report } from "../../helpers/review-fixture.ts";

type Fixture = Awaited<ReturnType<typeof fixture>>;

type Request = Fixture["launches"][number]["request"];

type Outcome = RunResult["outcome"];

const PRIOR = "prior-session";

const COUNTED = { input: 100, output: 10 };

const ok = (text: string, sessionId: string | null = null): Outcome => ({
  status: "ok",
  text,
  sessionId,
});

const fail = (cls: Extract<Outcome, { status: "fail" }>["cls"]): Outcome => ({
  status: "fail",
  cls,
  detail: cls,
  sessionId: PRIOR,
});

const agreement = (request: Request) => {
  // A continuation prompt holds no request IDs, so they come from the prompt it continues.
  const prompt = fs.readFileSync(
    request.promptPath.replace(/\.continue\.md$/u, ""),
    "utf-8"
  );

  return JSON.stringify({
    status: "CLEAN",
    findings: [],
    confirmations: [...prompt.matchAll(/Request ID: `(?<id>[^`]+)`/gu)].map(
      (match) => ({
        requestId: match.groups?.["id"],
        decision: "agree",
        rationale: "Writes have a bound",
      })
    ),
  });
};

const script = (
  f: Fixture,
  reply: (platform: string, request: Request) => Outcome
) => {
  f.launches.length = 0;
  // oxlint-disable-next-line typescript/require-await -- the delegate port is asynchronous
  f.deps.delegate = async (platform, request, mode) => {
    f.launches.push({ platform, request, mode });

    return { outcome: reply(platform, request), invocations: [] };
  };
};

const exitOf = async (f: Fixture) => {
  const result = await f.call();

  return result.exit;
};

const launched = (f: Fixture) =>
  f.launches.map(({ platform, request }) => [platform, request.resume]);

const writeConfig = (f: Fixture, models: string[]) => {
  fs.writeFileSync(
    path.join(f.deps.skillRoot, "config.jsonc"),
    JSON.stringify({
      reasoning: {
        claude: { targets: [{ low: { model: models } }] },
        agy: { targets: [{ low: { model: "fake" } }] },
        codex: { targets: [{ low: { model: "fake" } }] },
      },
      phases: {
        "plan-review": { targets: { medium: 2 }, rounds: { medium: 2 } },
      },
    })
  );
};

/** A clock that throws once `crash` runs, so the run dies where it next reads the time. */
const crashable = (f: Fixture) => {
  let down = false;

  f.deps.clock = () => {
    if (down) {
      throw new Error("crash");
    }

    return 0;
  };

  return {
    crash: () => {
      down = true;
    },
    recover: () => {
      down = false;
    },
  };
};

/** Round 1 in which claude raises a MUST that is then rejected; `answers` names the platform that raises it. */
const rejected = async (answers = "claude", models = ["fake"]) => {
  const f = await fixture();
  writeConfig(f, models);

  // oxlint-disable-next-line typescript/require-await -- the delegate port is asynchronous
  f.deps.delegate = async (platform, request) => {
    if (platform === "claude" && answers !== "claude") {
      return { outcome: fail("quota"), invocations: [] };
    }

    const raises = platform === answers;

    return {
      outcome: ok(
        raises ? report("§ Work", "Unbounded writes", "MUST") : CLEAN,
        raises ? PRIOR : null
      ),
      invocations: [
        {
          platform,
          model: request.model,
          mode: "cli",
          effort: null,
          launched: true,
          outcome: "ok",
          usage: { ...COUNTED, provenance: "stdout" },
          baseline: { known: true, counted: COUNTED },
        },
      ],
    };
  };

  assert.equal(await exitOf(f), 0);
  await f.add("ruling", {
    subject: "review:plan-work.plan:R1-F001",
    ruling: "rejected",
    rationale: "Writes have a bound",
  });

  return f;
};

const logFile = (f: Fixture, round: number) =>
  path.join(
    f.directory,
    `round-${round}`,
    "gen-1",
    "logs",
    "claude[0].state.json"
  );

const rewrite = (file: string, change: JsonObject) => {
  const value = parseJson(fs.readFileSync(file, "utf-8"));
  assert.ok(isRecord(value));
  fs.writeFileSync(file, JSON.stringify({ ...value, ...change }));
};

test("a confirmation-only round resumes the source session on its usage baseline", async () => {
  const f = await rejected();

  try {
    script(f, (_, request) => ok(agreement(request), PRIOR));
    assert.equal(await exitOf(f), 0);
    assert.deepEqual(launched(f), [["claude", PRIOR]]);

    const [first] = f.launches;
    assert.deepEqual(first?.request.baseline, {
      known: true,
      counted: COUNTED,
    });
    assert.equal(first?.request.softWrapUp, undefined);
    assert.match(
      fs.readFileSync(first?.request.promptPath ?? "", "utf-8"),
      /Request ID: /u
    );
  } finally {
    f.cleanup();
  }
});

test("a resume without the prior total marks the baseline unknown", async () => {
  const f = await rejected();

  try {
    rewrite(logFile(f, 1), { baseline: null });
    script(f, (_, request) => ok(agreement(request)));
    assert.equal(await exitOf(f), 0);

    const [first] = f.launches;
    assert.equal(first?.request.resume, PRIOR);
    assert.deepEqual(first?.request.baseline, { known: false });
  } finally {
    f.cleanup();
  }
});

test("each resume failure class gets one fresh launch of the same slot", async () => {
  const cases = [
    "not-found",
    "empty-output",
    "context-overflow",
    "launch-error",
    "refusal",
    "thrown",
  ] as const;

  for (const cls of cases) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- each class builds its own fixture
    const f = await rejected();

    try {
      script(f, (_, request) => {
        if (request.resume === null) {
          return ok(agreement(request));
        }

        if (cls === "thrown") {
          throw new Error("spawn failed");
        }

        return fail(cls);
      });
      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential fixture steps
      assert.equal(await exitOf(f), 0, cls);
      assert.deepEqual(
        launched(f),
        [
          ["claude", PRIOR],
          ["claude", null],
        ],
        cls
      );
      assert.ok(f.launches[1]?.request.softWrapUp, cls);
    } finally {
      f.cleanup();
    }
  }
});

test("an unusable reply to the resumed prompt also gets the fresh launch", async () => {
  const f = await rejected();

  try {
    script(f, (_, request) =>
      ok(request.resume === null ? agreement(request) : "")
    );
    assert.equal(await exitOf(f), 0);
    assert.deepEqual(launched(f), [
      ["claude", PRIOR],
      ["claude", null],
    ]);
  } finally {
    f.cleanup();
  }
});

test("a reserve starts only after the fresh launch also fails", async () => {
  const f = await rejected();

  try {
    script(f, (platform, request) =>
      platform === "claude" ? fail("not-found") : ok(agreement(request))
    );
    assert.equal(await exitOf(f), 0);
    assert.deepEqual(launched(f), [
      ["claude", PRIOR],
      ["claude", null],
      ["codex", null],
    ]);
  } finally {
    f.cleanup();
  }
});

test("another failure class goes to the next model without the seeded session", async () => {
  const f = await rejected("claude", ["fake", "second"]);

  try {
    script(f, (_, request) =>
      request.resume === null ? ok(agreement(request)) : fail("timeout")
    );
    assert.equal(await exitOf(f), 0);
    assert.deepEqual(
      f.launches.map(({ request }) => [request.model, request.resume]),
      [
        ["fake", PRIOR],
        ["second", null],
      ]
    );
  } finally {
    f.cleanup();
  }
});

test("a session is not resumed when its model left the slot, or the slot did not answer on its own CLI", async () => {
  const changes = {
    model: (f: Fixture) => {
      rewrite(logFile(f, 1), { model: "retired" });
    },
    native: (f: Fixture) => {
      rewrite(
        path.join(f.directory, "round-1", "gen-1", "slots", "claude[0].json"),
        {
          responder: {
            slot: "claude[0]",
            platform: "claude",
            model: "fake",
            native: true,
          },
        }
      );
    },
  };

  for (const [name, change] of Object.entries(changes)) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- each case builds its own fixture
    const f = await rejected();

    try {
      change(f);
      script(f, (_, request) => ok(agreement(request)));
      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential fixture steps
      assert.equal(await exitOf(f), 0, name);
      assert.deepEqual(launched(f), [["claude", null]], name);
    } finally {
      f.cleanup();
    }
  }

  const f = await rejected("codex");

  try {
    // Past the quota cooldown of round 1, so the slot launches on its own CLI again.
    f.deps.clock = () => 86_400_000;
    script(f, (_, request) => ok(agreement(request)));
    assert.equal(await exitOf(f), 0);
    assert.deepEqual(launched(f), [["claude", null]]);
  } finally {
    f.cleanup();
  }
});

test("re-entry after a crash before the retry resumes the seeded session on its baseline", async () => {
  const f = await rejected();

  try {
    const power = crashable(f);
    script(f, () => {
      power.crash();

      return fail("not-found");
    });
    assert.notEqual(await exitOf(f), 0);

    power.recover();
    script(f, (_, request) => ok(agreement(request)));
    assert.equal(await exitOf(f), 0);

    const [first] = f.launches;
    assert.deepEqual(launched(f), [["claude", PRIOR]]);
    assert.deepEqual(first?.request.baseline?.counted, COUNTED);
    assert.match(
      fs.readFileSync(first?.request.promptPath ?? "", "utf-8"),
      /Request ID: /u
    );
  } finally {
    f.cleanup();
  }
});

test("re-entry after a crash in the fresh launch does not repeat the seeded resume", async () => {
  const f = await rejected();

  try {
    const power = crashable(f);
    script(f, (_, request) => {
      if (request.resume !== null) {
        return fail("not-found");
      }

      power.crash();

      return ok(agreement(request), "fresh-session");
    });
    assert.notEqual(await exitOf(f), 0);

    power.recover();
    script(f, (_, request) => ok(agreement(request)));
    assert.equal(await exitOf(f), 0);
    assert.deepEqual(launched(f), [["claude", "fresh-session"]]);
  } finally {
    f.cleanup();
  }
});
