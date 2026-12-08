import assert from "node:assert/strict";
import { test } from "node:test";

import {
  UsageError,
  parseCommand,
} from "../../../skills/dispatch/scripts/lib/cli.ts";

test("quota reprobe validates its exact session action", () => {
  const args = [
    "session",
    "quota-reprobe",
    "--session-dir",
    "chat",
    "--platform",
    "codex",
    "--mode",
    "cli",
  ];

  const command = parseCommand(args);
  assert.equal(command.action, "quota-reprobe");
  assert.equal(command.flags["platform"], "codex");
  assert.equal(command.flags["model"] ?? null, null);
  assert.equal(
    parseCommand([...args, "--model", "../literal alias"]).flags["model"],
    "../literal alias"
  );

  for (const name of ["session-dir", "platform", "mode"]) {
    const index = args.indexOf(`--${name}`);
    assert.throws(
      () => parseCommand(args.filter((_, i) => i !== index && i !== index + 1)),
      UsageError
    );
  }

  for (const extra of [
    ["--objective", "x"],
    ["--session-id", "x"],
    ["--model", " "],
    ["--platform", "codex"],
    ["--host", "claude"],
    ["--", "x"],
    ["--"],
  ]) {
    assert.throws(() => parseCommand([...args, ...extra]), UsageError);
  }

  for (const action of ["init", "reactivate"]) {
    for (const name of ["platform", "model", "mode"]) {
      assert.throws(
        () =>
          parseCommand([
            "session",
            action,
            ...(action === "init"
              ? ["--objective", "x"]
              : ["--session-dir", "chat"]),
            "--host",
            "claude",
            `--${name}`,
            "x",
          ]),
        UsageError
      );
    }
  }
});

test("quota reprobe rejects retired --provider flag with UsageError", () => {
  assert.throws(
    () =>
      parseCommand([
        "session",
        "quota-reprobe",
        "--session-dir",
        "chat",
        "--provider",
        "codex",
        "--mode",
        "cli",
      ]),
    UsageError
  );
});

test("session init and reactivate require a host value", () => {
  const base = {
    init: ["session", "init", "--objective", "x"],
    reactivate: ["session", "reactivate", "--session-dir", "chat"],
  };

  for (const [action, args] of Object.entries(base)) {
    assert.equal(
      parseCommand([...args, "--host", "github-copilot"]).flags["host"],
      "github-copilot",
      action
    );
    assert.throws(() => parseCommand(args), /--host is required/u, action);
    assert.throws(
      () => parseCommand([...args, "--host"]),
      /--host requires a value/u,
      action
    );
  }
});

test("session list accepts only a positive integer limit", () => {
  assert.deepEqual(parseCommand(["session", "list"]), {
    action: "list",
    flags: {},
  });
  assert.equal(
    parseCommand(["session", "list", "--limit", "5"]).flags["limit"],
    "5"
  );

  for (const extra of [
    ["--limit", "0"],
    ["--limit", "-1"],
    ["--limit", "1.5"],
    ["--limit", "many"],
    ["--host", "claude"],
    ["--session-dir", "chat"],
    ["--objective", "x"],
    ["--design-session", "chat"],
    ["--increment", "I01"],
    ["--", "x"],
  ]) {
    assert.throws(
      () => parseCommand(["session", "list", ...extra]),
      UsageError,
      extra.join(" ")
    );
  }
});

test("session seed-increment requires its design session, increment and host and rejects other flags", () => {
  const args = [
    "session",
    "seed-increment",
    "--design-session",
    "chat",
    "--increment",
    "I03",
    "--host",
    "claude",
  ];

  assert.deepEqual(parseCommand(args).flags, {
    "design-session": "chat",
    increment: "I03",
    host: "claude",
  });

  for (const name of ["design-session", "increment", "host"]) {
    const index = args.indexOf(`--${name}`);
    assert.throws(
      () => parseCommand(args.filter((_, i) => i !== index && i !== index + 1)),
      new RegExp(`--${name} is required`, "u"),
      name
    );
  }

  for (const extra of [
    ["--session-dir", "chat"],
    ["--objective", "x"],
    ["--limit", "5"],
    ["--platform", "codex"],
    ["--", "x"],
  ]) {
    assert.throws(() => parseCommand([...args, ...extra]), UsageError);
  }

  assert.throws(
    () => parseCommand([...args.slice(0, 5), "i3", ...args.slice(6)]),
    /--increment must be/u
  );
});

test("the other session actions reject the list and seed-increment flags", () => {
  const bases = [
    ["session", "init", "--objective", "x", "--host", "claude"],
    ["session", "reactivate", "--session-dir", "chat", "--host", "claude"],
    [
      "session",
      "quota-reprobe",
      "--session-dir",
      "chat",
      "--platform",
      "codex",
      "--mode",
      "cli",
    ],
  ];

  for (const base of bases) {
    for (const extra of [
      ["--limit", "5"],
      ["--design-session", "chat"],
      ["--increment", "I01"],
    ]) {
      assert.throws(() => parseCommand([...base, ...extra]), UsageError);
    }
  }
});

test("session controller-capture requires its session directory and host and takes an optional ref", () => {
  const args = [
    "session",
    "controller-capture",
    "--session-dir",
    "chat",
    "--host",
    "claude",
  ];

  assert.deepEqual(parseCommand(args).flags, {
    "session-dir": "chat",
    host: "claude",
  });

  assert.deepEqual(parseCommand([...args, "--ref", "v1.2"]).flags, {
    "session-dir": "chat",
    host: "claude",
    ref: "v1.2",
  });

  for (const name of ["session-dir", "host"]) {
    const index = args.indexOf(`--${name}`);
    assert.throws(
      () => parseCommand(args.filter((_, i) => i !== index && i !== index + 1)),
      new RegExp(`--${name} is required`, "u"),
      name
    );
  }

  for (const extra of [
    ["--objective", "x"],
    ["--platform", "codex"],
    ["--limit", "5"],
    ["--increment", "I01"],
    ["--ref"],
    ["--", "x"],
  ]) {
    assert.throws(() => parseCommand([...args, ...extra]), UsageError);
  }
});

test("the other session actions reject the ref flag", () => {
  for (const base of [
    ["session", "init", "--objective", "x", "--host", "claude"],
    ["session", "reactivate", "--session-dir", "chat", "--host", "claude"],
    ["session", "list"],
  ]) {
    assert.throws(() => parseCommand([...base, "--ref", "HEAD"]), UsageError);
  }
});
