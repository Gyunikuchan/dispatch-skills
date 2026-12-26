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
import { scriptDelegate, okReply } from "../../helpers/reporting-delegate.ts";
import {
  CLEAN,
  fixture,
  report,
  requestIds,
  confirmReply,
  reviewConfig,
} from "../../helpers/review-fixture.ts";
import type { ReviewFixture } from "../../helpers/review-fixture.ts";

type Request = ReviewFixture["launches"][number]["request"];

type Outcome = RunResult["outcome"];

const PRIOR = "prior-session";

const COUNTED = { input: 100, output: 10 };

const fail = (cls: Extract<Outcome, { status: "fail" }>["cls"]): Outcome => ({
  status: "fail",
  cls,
  detail: cls,
  sessionId: PRIOR,
});

/** A continuation prompt holds no request IDs, so they come from the prompt it continues. */
const agreement = ({ promptPath }: Request) =>
  confirmReply(
    requestIds({ promptPath: promptPath.replace(/\.continue\.md$/u, "") })
  );

const script = (
  f: ReviewFixture,
  answer: Parameters<typeof scriptDelegate>[1]
) => {
  f.launches.length = 0;
  scriptDelegate(f, answer);
};

const exitOf = async (f: ReviewFixture) => {
  const result = await f.call();

  return result.exit;
};

const launched = (f: ReviewFixture) =>
  f.launches.map(({ platform, request }) => [platform, request.resume]);

/** A clock that throws once `crash` runs, so the run dies where it next reads the time. */
const crashable = (f: ReviewFixture) => {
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

/** `answers` names the platform that raises the rejected MUST; when it is not claude, claude fails on quota and that platform is its reserve. */
const rejected = async (answers = "claude", models = ["fake"]) => {
  const f = await fixture();
  reviewConfig(f, {
    platforms: { claude: [models], agy: ["fake"], codex: ["fake"] },
  });

  scriptDelegate(f, (platform, request) => {
    if (platform === "claude" && answers !== "claude") {
      return fail("quota");
    }

    const raises = platform === answers;

    return {
      outcome: okReply(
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
  });

  assert.equal(await exitOf(f), 0);
  await f.add("ruling", {
    subject: "review:plan-work.plan:R1-F001",
    ruling: "rejected",
    rationale: "Writes have a bound",
  });

  return f;
};

const logFile = (f: ReviewFixture, round: number) =>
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

  script(f, (_, request) => okReply(agreement(request), PRIOR));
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
});

test("a resume without the prior total marks the baseline unknown", async () => {
  const f = await rejected();

  rewrite(logFile(f, 1), { baseline: null });
  script(f, (_, request) => agreement(request));
  assert.equal(await exitOf(f), 0);

  const [first] = f.launches;
  assert.equal(first?.request.resume, PRIOR);
  assert.deepEqual(first?.request.baseline, { known: false });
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
    const f = await rejected();

    script(f, (_, request) => {
      if (request.resume === null) {
        return agreement(request);
      }

      if (cls === "thrown") {
        throw new Error("spawn failed");
      }

      return fail(cls);
    });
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
  }
});

test("an unusable reply to the resumed prompt also gets the fresh launch", async () => {
  const f = await rejected();

  script(f, (_, request) =>
    request.resume === null ? agreement(request) : ""
  );
  assert.equal(await exitOf(f), 0);
  assert.deepEqual(launched(f), [
    ["claude", PRIOR],
    ["claude", null],
  ]);
});

test("a reserve starts only after the fresh launch also fails", async () => {
  const f = await rejected();

  script(f, (platform, request) =>
    platform === "claude" ? fail("not-found") : agreement(request)
  );
  assert.equal(await exitOf(f), 0);
  assert.deepEqual(launched(f), [
    ["claude", PRIOR],
    ["claude", null],
    ["codex", null],
  ]);
});

test("another failure class goes to the next model without the seeded session", async () => {
  const f = await rejected("claude", ["fake", "second"]);

  script(f, (_, request) =>
    request.resume === null ? agreement(request) : fail("timeout")
  );
  assert.equal(await exitOf(f), 0);
  assert.deepEqual(
    f.launches.map(({ request }) => [request.model, request.resume]),
    [
      ["fake", PRIOR],
      ["second", null],
    ]
  );
});

test("a session is not resumed when its model left the slot, or the slot did not answer on its own CLI", async () => {
  const changes = {
    model: (f: ReviewFixture) => {
      rewrite(logFile(f, 1), { model: "retired" });
    },
    native: (f: ReviewFixture) => {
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
    const f = await rejected();

    change(f);
    script(f, (_, request) => agreement(request));
    assert.equal(await exitOf(f), 0, name);
    assert.deepEqual(launched(f), [["claude", null]], name);
  }

  const f = await rejected("codex");

  // Past the quota cooldown of round 1, so the slot launches on its own CLI again.
  f.deps.clock = () => 86_400_000;
  script(f, (_, request) => agreement(request));
  assert.equal(await exitOf(f), 0);
  assert.deepEqual(launched(f), [["claude", null]]);
});

test("re-entry after a crash before the retry resumes the seeded session on its baseline", async () => {
  const f = await rejected();

  const power = crashable(f);
  script(f, () => {
    power.crash();

    return fail("not-found");
  });
  assert.notEqual(await exitOf(f), 0);

  power.recover();
  script(f, (_, request) => agreement(request));
  assert.equal(await exitOf(f), 0);

  const [first] = f.launches;
  assert.deepEqual(launched(f), [["claude", PRIOR]]);
  assert.deepEqual(first?.request.baseline?.counted, COUNTED);
  assert.match(
    fs.readFileSync(first?.request.promptPath ?? "", "utf-8"),
    /Request ID: /u
  );
});

test("re-entry after a crash in the fresh launch does not repeat the seeded resume", async () => {
  const f = await rejected();

  const power = crashable(f);
  script(f, (_, request) => {
    if (request.resume !== null) {
      return fail("not-found");
    }

    power.crash();

    return okReply(agreement(request), "fresh-session");
  });
  assert.notEqual(await exitOf(f), 0);

  power.recover();
  script(f, (_, request) => agreement(request));
  assert.equal(await exitOf(f), 0);
  assert.deepEqual(launched(f), [["claude", "fresh-session"]]);
});
