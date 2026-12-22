import assert from "node:assert/strict";
import { test } from "node:test";

import { normalizePlatform } from "../../../skills/dispatch/scripts/lib/platform-registry.ts";
import {
  codeReviewRequired,
  nativeFirstRoute,
  parsePins,
  planApprovalRequired,
  resolveLevel,
  resolvePhaseValue,
  resolveRoster,
  resolveWrapUp,
} from "../../../skills/dispatch/scripts/policy/roster.ts";
import type {
  ReasoningEntry,
  RosterInput,
} from "../../../skills/dispatch/scripts/policy/roster.ts";

const base: RosterInput = {
  level: "high",
  reasoning: {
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
  },
  policy: { rounds: { low: 2 }, targets: { low: 3 } },
  orchestrator: { platform: "claude" },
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

test("phase-value: an exact zero stands alone and never cascades to another level", () => {
  assert.equal(resolvePhaseValue({ low: 0 }, "low", 1), 0);
  assert.equal(resolvePhaseValue({ low: 0 }, "medium", 1), 1);
  assert.equal(resolvePhaseValue({ low: 0, medium: 2 }, "high", 1), 2);
  assert.equal(resolvePhaseValue({ low: 0, medium: 2 }, "low", 1), 0);
  assert.equal(resolvePhaseValue({ medium: 0, high: 3 }, "medium", 1), 0);
  assert.equal(resolvePhaseValue({ medium: 0, high: 3 }, "low", 1), 3);
  assert.equal(resolvePhaseValue({ low: 2, medium: 0 }, "high", 1), 2);
  assert.equal(resolvePhaseValue({ low: "all" }, "high", 1), "all");
  assert.equal(resolvePhaseValue(undefined, "max", 1), 1);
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
  assert.equal(normalizePlatform("Antigravity"), "agy");
  assert.equal(normalizePlatform("Claude-Code"), "claude");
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

test("config-order: unpinned rosters follow config order with host last regardless of model or effort", () => {
  // Wider host object, as the toolkit passes at runtime: the model must not affect ordering.
  const host = { platform: "claude", model: "claude-opus-20260101" };

  const roster = resolveRoster({
    ...base,
    orchestrator: host,
    policy: { rounds: { low: 1 }, targets: { low: "all" } },
  });

  assert.deepEqual(slots(roster), [
    "codex[0]:gpt-5",
    "codex[1]:gpt-5-mini",
    "agy[0]:gemini-pro",
    "claude[0]:claude-opus",
    "claude[1]:claude-sonnet",
  ]);

  const multiDelegates = {
    codex: { targets: [{ low: { model: "gpt-5", effort: "high" } }] },
    claude: { targets: [{ low: { model: "claude-opus", effort: "medium" } }] },
    opencode: {
      targets: [
        { low: { model: "oc-1", effort: "low" } },
        { low: { model: "oc-2", effort: "medium" } },
        { low: { model: "oc-3", effort: "high" } },
        { low: { model: "oc-4", effort: "max" } },
      ],
    },
    agy: { targets: [{ low: { model: "gemini-pro", effort: "low" } }] },
  } satisfies Record<string, ReasoningEntry>;

  const allPolicy = { rounds: { low: 1 }, targets: { low: "all" as const } };

  assert.deepEqual(
    slotIds(
      resolveRoster({
        level: "low",
        reasoning: multiDelegates,
        policy: allPolicy,
        orchestrator: { platform: "claude" },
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
        orchestrator: { platform: "agy" },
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

  // Changing candidate model and effort does not alter platform or target order.
  const alteredDelegates = {
    ...multiDelegates,
    opencode: {
      targets: [
        { low: { model: "oc-z", effort: "max" } },
        { low: { model: "oc-a", effort: "low" } },
        { low: { model: "oc-m", effort: "medium" } },
        { low: { model: "oc-b", effort: "high" } },
      ],
    },
  } satisfies Record<string, ReasoningEntry>;

  assert.deepEqual(
    slotIds(
      resolveRoster({
        level: "low",
        reasoning: alteredDelegates,
        policy: allPolicy,
        orchestrator: { platform: "claude" },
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
});

test("grammar-target-identity: positional platform[index] slots; reserves follow targets", () => {
  const roster = resolveRoster(base);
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
      only: ["Claude-Code"],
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
      ["codex[0]", "high"],
      ["agy[0]", "high"],
      ["claude[0]", "high"],
    ]
  );
});

test("grammar-native-subagents-only: such platforms serve only as the orchestrator native subagents", () => {
  const reasoning = {
    ...base.reasoning,
    copilot: {
      targets: [{ low: { model: "gpt-4.1" } }],
      nativeSubagentsOnly: true,
    },
  };

  const policy = { rounds: { low: 1 }, targets: { low: "all" as const } };
  const elsewhere = resolveRoster({ ...base, reasoning, policy });
  assert.ok(!elsewhere.targets.some((slot) => slot.platform === "copilot"));
  assert.ok(!elsewhere.reserves.some((slot) => slot.platform === "copilot"));

  const limited = resolveRoster({
    ...base,
    reasoning,
    policy: { rounds: { low: 1 }, targets: { low: 2 } },
    orchestrator: { platform: "claude" },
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
    orchestrator: { platform: "copilot" },
  });

  assert.deepEqual(
    native.targets
      .filter((slot) => slot.platform === "copilot")
      .map((slot) => [slot.slot, slot.native]),
    [["copilot[0]", true]]
  );
});

// SECTION: Native-first route

test("native-first route runs a host delegate unless it stays native-only", () => {
  const targets = [{ low: { model: "m" } }];

  const cases: [
    string,
    string,
    Record<string, ReasoningEntry>,
    { platform: string } | null,
    boolean,
  ][] = [
    [
      "host default",
      "claude",
      { claude: { targets } },
      { platform: "claude" },
      true,
    ],
    [
      "normalized key",
      "claude",
      { "Claude-Code": { targets } },
      { platform: "Claude-Code" },
      true,
    ],
    [
      "normalized host",
      "Claude-Code",
      { "Claude-Code": { targets } },
      { platform: "claude" },
      true,
    ],
    [
      "another platform",
      "codex",
      { claude: { targets }, codex: { targets } },
      { platform: "claude" },
      false,
    ],
    ["no host", "claude", { claude: { targets } }, null, false],
    [
      "native-only",
      "claude",
      { claude: { nativeSubagentsOnly: true, targets } },
      { platform: "claude" },
      false,
    ],
  ];

  for (const [name, platform, reasoning, orchestrator, expected] of cases) {
    assert.equal(
      nativeFirstRoute(platform, reasoning, orchestrator),
      expected,
      name
    );
  }
});

// SECTION: Underfill

test("underfill-native-exclusion: native-only platforms of another host are listed once each in config order", () => {
  const reasoning = {
    ...base.reasoning,
    copilot: {
      targets: [
        { low: { model: "gpt-4.1" } },
        { low: { model: "gpt-4.1-mini" } },
      ],
      nativeSubagentsOnly: true,
    },
  };

  const policy = { rounds: { low: 1 }, targets: { low: "all" as const } };
  assert.deepEqual(resolveRoster({ ...base, reasoning, policy }).underfill, {
    host: "claude",
    configured: "all",
    resolved: 5,
    excluded: ["copilot"],
  });
  assert.deepEqual(
    resolveRoster({ ...base, reasoning, policy, orchestrator: null }).underfill,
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
      orchestrator: { platform: "copilot" },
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
  const policy = { rounds: { low: 1 }, targets: { low: 2 } };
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
    codex: { sandbox: false, targets: [{ low: { model: "gpt-5" } }] },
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
  const native = {
    copilot: {
      nativeSubagentsOnly: true,
      targets: [{ low: { model: "gpt-4.1" } }],
    },
  };

  assert.deepEqual(
    ids(
      resolveRoster({
        ...base,
        policy,
        reasoning: native,
        orchestrator: { platform: "copilot" },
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

test("host platform slots survive missing CLI and unsupported sandbox", () => {
  const policy = { rounds: { low: 1 }, targets: { low: 2 } };

  const reasoning = {
    claude: { targets: [{ low: { model: "c1" } }, { low: { model: "c2" } }] },
    codex: { targets: [{ low: { model: "g1" } }] },
  };

  const missingCli = resolveRoster({
    level: "low",
    reasoning,
    policy,
    orchestrator: { platform: "claude" },
    liveness: { claude: false, codex: true },
  });

  assert.ok(
    hasHost(missingCli),
    `host stays with missing CLI: ${JSON.stringify(missingCli)}`
  );

  const unsupported = resolveRoster({
    level: "low",
    reasoning,
    policy,
    orchestrator: { platform: "claude" },
    sandboxSupported: { claude: false, codex: true },
  });

  assert.ok(
    hasHost(unsupported),
    `host stays with unsupported sandbox: ${JSON.stringify(unsupported)}`
  );
  assert.ok(
    !(unsupported.underfill?.sandboxUnsupported ?? []).includes("claude"),
    "host leaves sandboxUnsupported"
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

test("wrap-up policy: defaults at low and medium, overlaid per level, then resolved sparsely", () => {
  const grace = { peerGraceFactor: 1.5, peerGraceMinMs: 120_000 };
  const low = { floorMs: 240_000, softCapMs: 480_000, ...grace };
  const medium = { floorMs: 360_000, softCapMs: 720_000, ...grace };
  const own = { floorMs: 1, softCapMs: 2, peerGraceMinMs: 0 };
  const resolved = { ...own, peerGraceFactor: 1.5 };

  for (const [wrapUp, expected] of [
    [undefined, [low, medium, null, null, null]],
    [false, [null, null, null, null, null]],
    [{ medium: own }, [low, resolved, null, null, null]],
    [{ high: own }, [low, medium, resolved, resolved, resolved]],
    [{ low: false, max: own }, [null, medium, null, null, resolved]],
  ] as const) {
    assert.deepEqual(
      (["low", "medium", "high", "xhigh", "max"] as const).map((level) =>
        resolveWrapUp(wrapUp === undefined ? undefined : { wrapUp }, level)
      ),
      expected
    );
  }
});
