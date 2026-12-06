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
