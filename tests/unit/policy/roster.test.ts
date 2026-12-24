import assert from "node:assert/strict";
import { test } from "node:test";

import { REVIEWER_ORDERS } from "../../../skills/dispatch/scripts/lib/config-types.ts";
import type { ReviewerOrder } from "../../../skills/dispatch/scripts/lib/config-types.ts";
import { parseConfig } from "../../../skills/dispatch/scripts/lib/config.ts";
import type { JsonObject } from "../../../skills/dispatch/scripts/lib/json.ts";
import type {
  Level,
  LevelMap,
} from "../../../skills/dispatch/scripts/lib/level.ts";
import { normalizePlatform } from "../../../skills/dispatch/scripts/lib/platform-registry.ts";
import {
  codeReviewRequired,
  slotRoute,
  parsePins,
  planApprovalRequired,
  resolveLevel,
  resolveRoster,
  resolveWrapUp,
} from "../../../skills/dispatch/scripts/policy/roster.ts";
import type { RosterInput } from "../../../skills/dispatch/scripts/policy/roster.ts";

/** The reasoning table as the config reader types it. */
const configured = (reasoning: JsonObject) =>
  parseConfig({ reasoning }).config.reasoning;

const base: RosterInput = {
  level: "high",
  reasoning: configured({
    claude: {
      targets: [
        { low: { model: "claude-opus" } },
        { low: { model: "claude-sonnet" } },
      ],
    },
    codex: {
      targets: [{ low: { model: "gpt-5" } }, { low: { model: "gpt-5-mini" } }],
    },
    agy: { targets: [{ low: { model: "gemini-pro" } }] },
  }),
  policy: { rounds: { low: 2 }, targets: { low: 3 } },
  host: "claude",
};

const slots = (roster: ReturnType<typeof resolveRoster>) =>
  roster.targets.map((slot) => `${slot.slot}:${String(slot.model)}`);

// SECTION: Grammar and level resolution

test("grammar-sparse-level-maps: nearest lower level, else the lowest higher one", () => {
  assert.equal(resolveLevel({ low: 1, xhigh: 4 }, "high"), 1);
  assert.equal(resolveLevel({ medium: 2, max: 5 }, "low"), 2);
  assert.equal(resolveLevel({ high: 3 }, "high"), 3);
  assert.equal(resolveLevel(undefined, "high"), undefined);
});

const roundsAt = (rounds: LevelMap<number> | undefined, level: Level) =>
  resolveRoster({ ...base, level, policy: rounds && { rounds } }).rounds;

test("phase-value: an exact zero stands alone and never cascades to another level", () => {
  assert.equal(roundsAt({ low: 0 }, "low"), 0);
  assert.equal(roundsAt({ low: 0 }, "medium"), 1);
  assert.equal(roundsAt({ low: 0, medium: 2 }, "high"), 2);
  assert.equal(roundsAt({ low: 0, medium: 2 }, "low"), 0);
  assert.equal(roundsAt({ medium: 0, high: 3 }, "medium"), 0);
  assert.equal(roundsAt({ medium: 0, high: 3 }, "low"), 3);
  assert.equal(roundsAt({ low: 2, medium: 0 }, "high"), 2);
  assert.equal(roundsAt(undefined, "max"), 1);
});

test("phase-gates: plan approval is skipped only on an exact zero targets entry, and a code round needs both maps nonzero", () => {
  const lowZero = { targets: { low: 0 }, rounds: { low: 1 } };

  assert.equal(planApprovalRequired(lowZero, "low"), false);
  assert.equal(planApprovalRequired(lowZero, "medium"), true);
  assert.equal(planApprovalRequired({ targets: { low: 1 } }, "low"), true);
  assert.equal(planApprovalRequired({ rounds: { low: 0 } }, "low"), true);
  assert.equal(planApprovalRequired(undefined, "low"), true);

  assert.equal(codeReviewRequired({ targets: { low: 0 } }, "low"), false);
  assert.equal(codeReviewRequired({ rounds: { low: 0 } }, "low"), false);
  assert.equal(codeReviewRequired({ targets: { low: 0 } }, "medium"), true);
  assert.equal(codeReviewRequired({ rounds: { low: 2 } }, "low"), true);
  assert.equal(codeReviewRequired({ targets: { low: 2 } }, "low"), true);
  assert.equal(codeReviewRequired(undefined, "low"), true);
});

test("phase-gates-roster: code review is required exactly when the roster staffs a round", () => {
  for (const policy of [
    { rounds: { low: 0 }, targets: { low: 3 } },
    { rounds: { low: 2 }, targets: { low: 0 } },
    { targets: { low: 0 } },
    { rounds: { low: 0 } },
    { rounds: { low: 0, medium: 2 }, targets: { low: 3 } },
    undefined,
  ]) {
    for (const level of ["low", "medium", "high"] as const) {
      const roster = resolveRoster({ ...base, level, policy: policy ?? {} });

      assert.equal(
        codeReviewRequired(policy, level),
        roster.rounds > 0 && roster.targets.length > 0,
        `${JSON.stringify(policy)} at ${level}`
      );
    }
  }
});

test("grammar-pins: (a,b), (3), and (all) parse; count and all stand alone", () => {
  assert.deepEqual(parsePins("(Antigravity, codex)"), {
    kind: "platforms",
    keys: ["agy", "codex"],
  });
  assert.deepEqual(parsePins("(3)"), { kind: "count", count: 3 });
  assert.deepEqual(parsePins("(all)"), { kind: "all" });
  assert.throws(() => parsePins("(2, codex)"), /stand alone/u);
  assert.throws(() => parsePins("(0)"), /positive/u);
  const pinned = resolveRoster({ ...base, pins: parsePins("(codex)") });
  assert.deepEqual(slots(pinned), ["codex[0]:gpt-5", "codex[1]:gpt-5-mini"]);
  assert.equal(
    resolveRoster({ ...base, pins: { kind: "all" } }).targets.length,
    5
  );
  assert.throws(
    () =>
      resolveRoster({
        ...base,
        pins: { kind: "platforms", keys: ["codex", "typo"] },
      }),
    /typo/u
  );
});

const slotIds = (r: ReturnType<typeof resolveRoster>) =>
  r.targets.map((slot) => slot.slot);

// SECTION: Ordering and identity

test("diversity-deep: unpinned rosters follow config order with host last regardless of model or effort", () => {
  const roster = resolveRoster({
    ...base,
    policy: {
      rounds: { low: 1 },
      targets: { low: "all" },
      order: "diversity-deep",
    },
  });

  assert.deepEqual(slots(roster), [
    "codex[0]:gpt-5",
    "codex[1]:gpt-5-mini",
    "agy[0]:gemini-pro",
    "claude[0]:claude-opus",
    "claude[1]:claude-sonnet",
  ]);

  const multiDelegates = configured({
    codex: { targets: [{ low: { model: "gpt-5", effort: "high" } }] },
    claude: { targets: [{ low: { model: "claude-opus", effort: "medium" } }] },
    opencode: {
      targets: [
        { low: { model: "oc-z", effort: "max" } },
        { low: { model: "oc-a", effort: "low" } },
        { low: { model: "oc-m", effort: "medium" } },
        { low: { model: "oc-b", effort: "high" } },
      ],
    },
    agy: { targets: [{ low: { model: "gemini-pro", effort: "low" } }] },
  });

  const allPolicy = {
    rounds: { low: 1 },
    targets: { low: "all" as const },
    order: "diversity-deep" as const,
  };

  assert.deepEqual(
    slotIds(
      resolveRoster({
        level: "low",
        reasoning: multiDelegates,
        policy: allPolicy,
        host: "claude",
      })
    ),
    [
      "codex[0]",
      "opencode[0]",
      "opencode[1]",
      "opencode[2]",
      "opencode[3]",
      "agy[0]",
      "claude[0]",
    ]
  );
  assert.deepEqual(
    slotIds(
      resolveRoster({
        level: "low",
        reasoning: multiDelegates,
        policy: allPolicy,
        host: "agy",
      })
    ),
    [
      "codex[0]",
      "claude[0]",
      "opencode[0]",
      "opencode[1]",
      "opencode[2]",
      "opencode[3]",
      "agy[0]",
    ]
  );
});

const example: RosterInput = {
  level: "low",
  reasoning: configured({
    claude: { targets: [{ low: { model: "C1" } }] },
    opencode: {
      targets: [
        { low: { model: "O1" } },
        { low: { model: "O2" } },
        { low: { model: "O3" } },
      ],
    },
    codex: { targets: [{ low: { model: "X1" } }] },
  }),
  policy: { rounds: { low: 1 }, targets: { low: "all" } },
  host: "claude",
};

const models = (list: ReturnType<typeof resolveRoster>["targets"]) =>
  list.map((slot) => slot.model);

const inOrder = (order: ReviewerOrder, targets: number | "all" = "all") => ({
  ...example,
  policy: { rounds: { low: 1 }, targets: { low: targets }, order },
});

test("reviewer-order: each value arranges the candidates, and config order is the default", () => {
  const written = ["C1", "O1", "O2", "O3", "X1"];
  const { policy: _policy, ...standalone } = example;

  for (const [input, expected] of [
    [example, written],
    [{ ...standalone, pins: { kind: "all" } }, written],
    [inOrder("config-order"), written],
    [inOrder("diversity-deep"), ["O1", "O2", "O3", "X1", "C1"]],
    [inOrder("diversity-broad"), ["O1", "X1", "C1", "O2", "O3"]],
  ] as const) {
    assert.deepEqual(models(resolveRoster(input).targets), expected);
  }

  assert.deepEqual(models(resolveRoster(standalone).targets), ["C1"]);
});

test("reviewer-order: the count cut, count pins and all pins follow the order", () => {
  const two = resolveRoster(inOrder("diversity-broad", 2));
  assert.deepEqual(models(two.targets), ["O1", "X1"]);
  assert.equal(two.reserves[0]?.model, "C1");

  const counted = resolveRoster({
    ...inOrder("diversity-broad", 1),
    pins: { kind: "count", count: 3 },
  });

  assert.deepEqual(models(counted.targets), ["O1", "X1", "C1"]);

  const every = resolveRoster({
    ...inOrder("diversity-broad", 1),
    pins: { kind: "all" },
  });

  assert.deepEqual(models(every.targets), ["O1", "X1", "C1", "O2", "O3"]);
});

test("reviewer-order: a platform pin gives one roster under every value", () => {
  for (const order of REVIEWER_ORDERS) {
    const roster = resolveRoster({
      ...inOrder(order),
      pins: { kind: "platforms", keys: ["claude", "opencode"] },
    });

    assert.deepEqual(models(roster.targets), ["C1", "O1", "O2", "O3"], order);
  }
});

test("grammar-target-identity: positional platform[index] slots; reserves follow targets", () => {
  const roster = resolveRoster({
    ...base,
    policy: { ...base.policy, order: "diversity-deep" },
  });

  assert.equal(roster.rounds, 2);
  assert.deepEqual(
    roster.targets.map((slot) => slot.slot),
    ["codex[0]", "codex[1]", "agy[0]"]
  );
  assert.deepEqual(
    roster.reserves.map((slot) => [slot.slot, slot.reserve]),
    [
      ["claude[0]", true],
      ["claude[1]", true],
    ]
  );
  const { policy: _policy, ...standalone } = base;
  const single = resolveRoster(standalone);
  assert.deepEqual([single.rounds, single.targets.length], [1, 1]);
});

// SECTION: Filters and overrides

test("grammar-only-filter: phase only keeps listed platforms", () => {
  const roster = resolveRoster({
    ...base,
    policy: {
      rounds: { low: 1 },
      targets: { low: "all" },
      only: ["claude"],
    },
  });

  assert.deepEqual(
    roster.targets.map((slot) => slot.platform),
    ["claude", "claude"]
  );
});

test("grammar-override-collapse: -m/-e collapse each platform to one target carrying the override", () => {
  const roster = resolveRoster({
    ...base,
    policy: { rounds: { low: 1 }, targets: { low: "all" } },
    overrides: { effort: "high" },
  });

  assert.deepEqual(
    roster.targets.map((slot) => [slot.slot, slot.effort]),
    [
      ["claude[0]", "high"],
      ["codex[0]", "high"],
      ["agy[0]", "high"],
    ]
  );
});

test("grammar-native-subagents-only: such platforms serve only as the orchestrator native subagents", () => {
  const reasoning = {
    ...base.reasoning,
    ...configured({
      copilot: {
        targets: [{ low: { model: "gpt-4.1" } }],
        nativeSubagentsOnly: true,
      },
    }),
  };

  const policy = { rounds: { low: 1 }, targets: { low: "all" as const } };
  const elsewhere = resolveRoster({ ...base, reasoning, policy });
  assert.ok(!elsewhere.targets.some((slot) => slot.platform === "copilot"));
  assert.ok(!elsewhere.reserves.some((slot) => slot.platform === "copilot"));

  const limited = resolveRoster({
    ...base,
    reasoning,
    policy: { rounds: { low: 1 }, targets: { low: 2 } },
    host: "claude",
  });

  assert.ok(
    limited.targets.length > 0 && limited.reserves.length > 0,
    `limited roster keeps reserves: ${JSON.stringify(limited)}`
  );
  assert.ok(!limited.targets.some((slot) => slot.platform === "copilot"));
  assert.ok(!limited.reserves.some((slot) => slot.platform === "copilot"));

  const native = resolveRoster({
    ...base,
    reasoning,
    policy,
    host: "copilot",
  });

  assert.deepEqual(
    native.targets
      .filter((slot) => slot.platform === "copilot")
      .map((slot) => [slot.slot, slot.native]),
    [["copilot[0]", true]]
  );
});

// SECTION: Native-first route

test("a slot routes by its native mark, then by whether the host owns its platform", () => {
  for (const [platform, native, host, expected] of [
    ["claude", false, "claude", "native-first"],
    ["codex", false, "claude", "cli"],
    ["claude", false, null, "cli"],
    ["claude", true, "claude", "native-only"],
    ["copilot", true, "claude", "native-only"],
  ] as const) {
    assert.equal(
      slotRoute({ platform, native }, host),
      expected,
      `${platform} native=${String(native)} host=${String(host)}`
    );
  }
});

// SECTION: Underfill

test("underfill-native-exclusion: native-only platforms of another host are listed once each in config order", () => {
  const reasoning = {
    ...base.reasoning,
    ...configured({
      copilot: {
        targets: [
          { low: { model: "gpt-4.1" } },
          { low: { model: "gpt-4.1-mini" } },
        ],
        nativeSubagentsOnly: true,
      },
    }),
  };

  const policy = { rounds: { low: 1 }, targets: { low: "all" as const } };
  assert.deepEqual(resolveRoster({ ...base, reasoning, policy }).underfill, {
    host: "claude",
    configured: "all",
    resolved: 5,
    excluded: ["copilot"],
  });
  assert.deepEqual(
    resolveRoster({ ...base, reasoning, policy, host: null }).underfill,
    {
      host: null,
      configured: "all",
      resolved: 5,
      excluded: ["copilot"],
    }
  );
  assert.deepEqual(
    resolveRoster({
      ...base,
      policy: { rounds: { low: 1 }, targets: { low: 9 } },
    }).underfill,
    {
      host: "claude",
      configured: 9,
      resolved: 5,
      excluded: [],
    }
  );
  assert.equal(resolveRoster(base).underfill, undefined);
  assert.equal(
    resolveRoster({
      ...base,
      reasoning,
      host: "copilot",
    }).underfill,
    undefined
  );
});

const ids = (roster: ReturnType<typeof resolveRoster>) => [
  roster.targets.map((slot) => slot.slot),
  roster.reserves.map((slot) => slot.slot),
];

// SECTION: Sandbox support

test("sandbox-unsupported platform leaves targets and reserves unless opted out or pinned", () => {
  const policy = {
    rounds: { low: 1 },
    targets: { low: 2 },
    order: "diversity-deep" as const,
  };

  assert.deepEqual(ids(resolveRoster({ ...base, policy })), [
    ["codex[0]", "codex[1]"],
    ["agy[0]", "claude[0]", "claude[1]"],
  ]);
  // The next candidate takes the slot, and an absent entry means supported.
  assert.deepEqual(
    ids(resolveRoster({ ...base, policy, sandboxSupported: { codex: false } })),
    [["agy[0]", "claude[0]"], ["claude[1]"]]
  );
  // The orchestrator's own platform stays native, so its sandbox never drops it.
  assert.deepEqual(
    ids(
      resolveRoster({ ...base, policy, sandboxSupported: { claude: false } })
    ),
    [
      ["codex[0]", "codex[1]"],
      ["agy[0]", "claude[0]", "claude[1]"],
    ]
  );

  const optedOut = {
    ...base.reasoning,
    ...configured({
      codex: { sandbox: false, targets: [{ low: { model: "gpt-5" } }] },
    }),
  };

  assert.deepEqual(
    ids(
      resolveRoster({
        ...base,
        policy,
        reasoning: optedOut,
        sandboxSupported: { codex: false },
      })
    ),
    [
      ["codex[0]", "agy[0]"],
      ["claude[0]", "claude[1]"],
    ]
  );

  const unsupported = { codex: false };
  assert.deepEqual(
    ids(
      resolveRoster({
        ...base,
        policy,
        sandboxSupported: unsupported,
        pins: { kind: "platforms", keys: ["codex"] },
      })
    ),
    [["codex[0]", "codex[1]"], []]
  );
  assert.equal(
    resolveRoster({
      ...base,
      policy,
      sandboxSupported: unsupported,
      pins: { kind: "all" },
    }).targets.filter((slot) => slot.platform === "codex").length,
    2
  );
  assert.equal(
    resolveRoster({
      ...base,
      policy,
      sandboxSupported: unsupported,
      pins: { kind: "count", count: 5 },
    }).targets.filter((slot) => slot.platform === "codex").length,
    2
  );

  // A native slot runs as the host's own subagent, so no platform sandbox applies.
  const native = configured({
    copilot: {
      nativeSubagentsOnly: true,
      targets: [{ low: { model: "gpt-4.1" } }],
    },
  });

  assert.deepEqual(
    ids(
      resolveRoster({
        ...base,
        policy,
        reasoning: native,
        host: "copilot",
        sandboxSupported: { copilot: false },
      })
    ),
    [["copilot[0]"], []]
  );
});

test("underfill names the sandbox gap once per platform and only when a platform left", () => {
  const dropped = resolveRoster({
    ...base,
    sandboxSupported: { codex: false },
  });

  assert.deepEqual(dropped.underfill, {
    host: "claude",
    configured: 3,
    resolved: 3,
    excluded: [],
    sandboxUnsupported: ["codex"],
  });
  assert.deepEqual(
    resolveRoster({
      ...base,
      sandboxSupported: { codex: false, claude: false },
    }).underfill,
    {
      host: "claude",
      configured: 3,
      resolved: 3,
      excluded: [],
      sandboxUnsupported: ["codex"],
    }
  );
  assert.equal(
    resolveRoster({ ...base, sandboxSupported: { codex: true } }).underfill,
    undefined
  );
  assert.deepEqual(
    resolveRoster({
      ...base,
      policy: { rounds: { low: 1 }, targets: { low: 9 } },
      sandboxSupported: {},
    }).underfill,
    { host: "claude", configured: 9, resolved: 5, excluded: [] }
  );
});

const hasHost = (roster: ReturnType<typeof resolveRoster>) =>
  roster.targets.some((slot) => slot.platform === "claude") ||
  roster.reserves.some((slot) => slot.platform === "claude");

test("host platform slots survive a missing CLI", () => {
  const policy = { rounds: { low: 1 }, targets: { low: 2 } };

  const reasoning = configured({
    claude: { targets: [{ low: { model: "c1" } }, { low: { model: "c2" } }] },
    codex: { targets: [{ low: { model: "g1" } }] },
  });

  const missingCli = resolveRoster({
    level: "low",
    reasoning,
    policy,
    host: "claude",
    liveness: { claude: false, codex: true },
  });

  assert.ok(
    hasHost(missingCli),
    `host stays with missing CLI: ${JSON.stringify(missingCli)}`
  );
});

// SECTION: Platform normalization

test("normalizePlatform canonicalizes every alias and keeps an unknown key unchanged", () => {
  const expected = {
    opencode: "opencode",
    agy: "agy",
    antigravity: "agy",
    claude: "claude",
    claudecode: "claude",
    "claude-code": "claude",
    copilot: "copilot",
    "github-copilot": "copilot",
    codex: "codex",
    "openai-codex": "codex",
  } satisfies Record<string, string>;

  for (const [alias, platform] of Object.entries(expected)) {
    assert.equal(normalizePlatform(alias), platform, alias);
    assert.equal(normalizePlatform(alias.toUpperCase()), platform, alias);
  }

  for (const key of ["Unknown-Key", "constructor", "toString", ""]) {
    assert.equal(normalizePlatform(key), key);
  }
});

test("wrap-up policy: one default at every level, overlaid per level, then resolved sparsely", () => {
  const byDefault = {
    floorMs: 900_000,
    peerGraceFactor: 1.5,
    peerGraceMinMs: 120_000,
  };

  const own = { floorMs: 1, softCapMs: 2, peerGraceMinMs: 0 };
  const resolved = { ...own, peerGraceFactor: 1.5 };

  for (const [wrapUp, expected] of [
    [undefined, [byDefault, byDefault, byDefault, byDefault, byDefault]],
    [false, [null, null, null, null, null]],
    [{ low: own }, [resolved, byDefault, byDefault, byDefault, byDefault]],
    [{ medium: own }, [byDefault, resolved, byDefault, byDefault, byDefault]],
    [{ high: own }, [byDefault, byDefault, resolved, resolved, resolved]],
    [
      { low: false, max: own },
      [null, byDefault, byDefault, byDefault, resolved],
    ],
  ] as const) {
    assert.deepEqual(
      (["low", "medium", "high", "xhigh", "max"] as const).map((level) =>
        resolveWrapUp(wrapUp === undefined ? undefined : { wrapUp }, level)
      ),
      expected
    );
  }
});
