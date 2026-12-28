import assert from "node:assert/strict";
import { test } from "node:test";

import { ToolError } from "../../../skills/dispatch/scripts/lib/tool-error.ts";
import { parseSessionCommand } from "../../../skills/dispatch/scripts/toolkit/contracts.ts";
import { USAGE } from "../../../skills/dispatch/scripts/toolkit/domain/tool-actions.ts";
import type { SessionCommand } from "../../../skills/dispatch/scripts/toolkit/session-commands.ts";

const isUsage = (error: unknown) =>
  error instanceof ToolError && error.exit === 1 && error.reason === "usage";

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
        values: Object.fromEntries(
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
    ["init", "--brief"],
    ["list", "--host", "claude"],
    ["quota-reprobe", "--platform", "codex"],
    ["quota-reprobe", "--model", " "],
    ["quota-reprobe", "--"],
    ["quota-reprobe", "--", "x"],
    ["seed-increment", "--brief", "--brief"],
    ["seed-increment", "--brief", "true"],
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
    parse("quota-reprobe", "--model", "../literal alias").values.model,
    "../literal alias"
  );
  assert.equal(parse("list", "--limit", "5").values.limit, "5");
  assert.equal(parse("controller-capture", "--ref", "v1.2").values.ref, "v1.2");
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
      {
        exit: 1,
        reason: "usage",
        message: `${message}\nUsage: ${USAGE["session quota-reprobe"]}`,
      }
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
  const { values } = parseSessionCommand([
    "session",
    "seed-increment",
    "--brief",
    ...REQUIRED["seed-increment"].flat(),
    "--parent-model-effort",
    "gpt-5, high",
  ]);

  assert.deepEqual(values, {
    "design-session": "chat",
    increment: "I03",
    host: "claude",
    brief: true,
    "parent-model-effort": "gpt-5, high",
  });
});

test("--session names the session folder for each action that takes --session-dir, and only once", () => {
  for (const action of [
    "reactivate",
    "quota-reprobe",
    "controller-capture",
  ] as const) {
    const [, ...others] = REQUIRED[action];
    const args = ["session", action, ...others.flat(), "--session", "chat"];

    assert.equal(
      parseSessionCommand(args).values["session-dir"],
      "chat",
      action
    );
    assert.throws(() => parse(action, "--session", "chat"), isUsage, action);
  }

  assert.throws(() => parse("list", "--session", "chat"), isUsage);
});

test("one refusal names every fault of a session command in their order, with one usage line", () => {
  assert.throws(
    () =>
      parseSessionCommand([
        "session",
        "seed-increment",
        "--incremnt",
        "I01",
        "--mode=cli",
        "--design-session",
        "chat",
        "--increment",
        "i1",
      ]),
    {
      reason: "usage",
      message: `Unknown option --incremnt, did you mean --increment; --mode is only for session quota-reprobe; --increment must be an increment ID such as I01; --host is required\nUsage: ${USAGE["session seed-increment"]}`,
    }
  );
});

test("a session flag reads the --name=value form, and a bare -- drops the rest of init and reactivate", () => {
  assert.equal(parse("list", "--limit=5").limit, 5);
  assert.throws(
    () =>
      parseSessionCommand([
        "session",
        "quota-reprobe",
        "--session-dir=chat",
        "--mode=bogus",
        "--platform=codex",
      ]),
    /Unknown --mode for platform/u
  );

  for (const action of ["init", "reactivate"] as const) {
    assert.deepEqual(
      parse(action, "--", "--bogus", "text").values,
      parse(action).values,
      action
    );
  }
});
