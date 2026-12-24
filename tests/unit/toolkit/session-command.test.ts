import assert from "node:assert/strict";
import { test } from "node:test";

import { ToolError } from "../../../skills/dispatch/scripts/lib/tool-error.ts";
import { parseSessionCommand } from "../../../skills/dispatch/scripts/toolkit/contracts.ts";
import type { SessionCommand } from "../../../skills/dispatch/scripts/toolkit/session-commands.ts";

const isUsage = (error: unknown) =>
  error instanceof ToolError && error.exit === 1 && error.reason === "usage";

// Each action with exactly its required flags.
const REQUIRED = {
  init: [
    ["--objective", "x"],
    ["--host", "github-copilot"],
  ],
  reactivate: [
    ["--session-dir", "chat"],
    ["--host", "github-copilot"],
  ],
  "quota-reprobe": [
    ["--session-dir", "chat"],
    ["--platform", "codex"],
    ["--mode", "cli"],
  ],
  list: [],
  "seed-increment": [
    ["--design-session", "chat"],
    ["--increment", "I03"],
    ["--host", "claude"],
  ],
  "controller-capture": [
    ["--session-dir", "chat"],
    ["--host", "claude"],
  ],
} satisfies Readonly<Record<string, readonly (readonly string[])[]>>;

// What the parser derives from the flags above; a flag without an entry stays text.
const TYPED = new Map<string, Partial<SessionCommand>>([
  ["init", { host: "copilot" }],
  ["reactivate", { host: "copilot" }],
  ["quota-reprobe", { platform: "codex" }],
  ["seed-increment", { host: "claude" }],
  ["controller-capture", { host: "claude" }],
]);

const parse = (action: keyof typeof REQUIRED, ...args: string[]) =>
  parseSessionCommand(["session", action, ...REQUIRED[action].flat(), ...args]);

test("each session action requires every flag it lists, with a value", () => {
  for (const [action, pairs] of Object.entries(REQUIRED)) {
    assert.deepEqual(
      parseSessionCommand(["session", action, ...pairs.flat()]),
      {
        action,
        host: undefined,
        platform: undefined,
        limit: undefined,
        flags: Object.fromEntries(
          pairs.map(([flag = "", value]) => [flag.slice(2), value])
        ),
        ...TYPED.get(action),
      },
      action
    );

    for (const pair of pairs) {
      const [flag = ""] = pair;
      const others = pairs.filter((entry) => entry !== pair).flat();
      const label = `${action} ${flag}`;

      assert.throws(
        () => parseSessionCommand(["session", action, ...others]),
        new RegExp(`${flag} is required`, "u"),
        label
      );
      assert.throws(
        () => parseSessionCommand(["session", action, ...others, flag]),
        new RegExp(`${flag} requires a value`, "u"),
        label
      );
    }
  }
});

test("a session action refuses a flag of another action, a repeated flag and a stray value", () => {
  for (const [action, ...extra] of [
    ["init", "--session-dir", "chat"],
    ["init", "--mode", "cli"],
    ["init", "--brief"],
    ["reactivate", "--objective", "x"],
    ["reactivate", "--ref", "HEAD"],
    ["quota-reprobe", "--host", "claude"],
    ["quota-reprobe", "--limit", "5"],
    ["quota-reprobe", "--platform", "codex"],
    ["quota-reprobe", "--model", " "],
    ["quota-reprobe", "--"],
    ["quota-reprobe", "--", "x"],
    ["list", "--host", "claude"],
    ["list", "--", "x"],
    ["seed-increment", "--session-dir", "chat"],
    ["seed-increment", "--brief", "--brief"],
    ["seed-increment", "--brief", "true"],
    ["seed-increment", "--", "x"],
    ["controller-capture", "--increment", "I01"],
    ["controller-capture", "--parent-model-effort", "high"],
    ["controller-capture", "--", "x"],
  ] as const) {
    assert.throws(
      () => parse(action, ...extra),
      isUsage,
      [action, ...extra].join(" ")
    );
  }
});

test("optional session flags reach the command", () => {
  assert.equal(
    parse("quota-reprobe", "--model", "../literal alias").flags["model"],
    "../literal alias"
  );
  assert.equal(parse("list", "--limit", "5").flags["limit"], "5");
  assert.equal(
    parse("controller-capture", "--ref", "v1.2").flags["ref"],
    "v1.2"
  );
});

test("a session flag refuses a value outside its form", () => {
  for (const limit of ["0", "-1", "1.5", "many"]) {
    assert.throws(() => parse("list", "--limit", limit), isUsage, limit);
  }

  for (const [args, message] of [
    [
      ["quota-reprobe", "--platform", "bogus", "--mode", "cli"],
      "Unknown --platform",
    ],
    [
      ["quota-reprobe", "--platform", "codex", "--mode", "bogus"],
      "Unknown --mode for platform",
    ],
  ] as const) {
    assert.throws(
      () => parseSessionCommand(["session", ...args, "--session-dir", "chat"]),
      { exit: 1, reason: "usage", message }
    );
  }

  assert.throws(
    () =>
      parseSessionCommand([
        "session",
        "seed-increment",
        "--design-session",
        "chat",
        "--increment",
        "i3",
        "--host",
        "claude",
      ]),
    /--increment must be/u
  );
});

test("seed-increment reads --brief as a flag without a value", () => {
  const { flags } = parseSessionCommand([
    "session",
    "seed-increment",
    "--brief",
    ...REQUIRED["seed-increment"].flat(),
    "--parent-model-effort",
    "gpt-5, high",
  ]);

  assert.deepEqual(flags, {
    "design-session": "chat",
    increment: "I03",
    host: "claude",
    brief: "true",
    "parent-model-effort": "gpt-5, high",
  });

  assert.throws(
    () => parse("seed-increment", "--brief", "yes"),
    /Unexpected argument yes/u
  );
});
