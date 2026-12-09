import assert from "node:assert/strict";
import { test } from "node:test";

import { parseSessionCommand } from "../../../skills/dispatch/scripts/toolkit/contracts.ts";
import { ToolError } from "../../../skills/dispatch/scripts/toolkit/output.ts";

const isUsage = (error: unknown) =>
  error instanceof ToolError && error.exit === 1 && error.reason === "usage";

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

  const command = parseSessionCommand(args);
  assert.equal(command.action, "quota-reprobe");
  assert.equal(command.flags["platform"], "codex");
  assert.equal(command.flags["model"] ?? null, null);
  assert.equal(
    parseSessionCommand([...args, "--model", "../literal alias"]).flags[
      "model"
    ],
    "../literal alias"
  );

  for (const name of ["session-dir", "platform", "mode"]) {
    const index = args.indexOf(`--${name}`);
    assert.throws(
      () =>
        parseSessionCommand(
          args.filter((_, i) => i !== index && i !== index + 1)
        ),
      isUsage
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
    assert.throws(() => parseSessionCommand([...args, ...extra]), isUsage);
  }

  for (const action of ["init", "reactivate"]) {
    for (const name of ["platform", "model", "mode"]) {
      assert.throws(
        () =>
          parseSessionCommand([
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
        isUsage
      );
    }
  }
});

test("quota reprobe refuses an unknown platform or a mode outside the platform", () => {
  const base = ["session", "quota-reprobe", "--session-dir", "chat"];

  assert.throws(
    () =>
      parseSessionCommand([...base, "--platform", "bogus", "--mode", "cli"]),
    { exit: 1, reason: "usage", message: "Unknown --platform" }
  );
  assert.throws(
    () =>
      parseSessionCommand([...base, "--platform", "codex", "--mode", "bogus"]),
    { exit: 1, reason: "usage", message: "Unknown --mode for platform" }
  );
});

test("quota reprobe rejects retired --provider flag with isUsage", () => {
  assert.throws(
    () =>
      parseSessionCommand([
        "session",
        "quota-reprobe",
        "--session-dir",
        "chat",
        "--provider",
        "codex",
        "--mode",
        "cli",
      ]),
    isUsage
  );
});

test("session init and reactivate require a host value", () => {
  const base = {
    init: ["session", "init", "--objective", "x"],
    reactivate: ["session", "reactivate", "--session-dir", "chat"],
  };

  for (const [action, args] of Object.entries(base)) {
    assert.equal(
      parseSessionCommand([...args, "--host", "github-copilot"]).flags["host"],
      "github-copilot",
      action
    );
    assert.throws(
      () => parseSessionCommand(args),
      /--host is required/u,
      action
    );
    assert.throws(
      () => parseSessionCommand([...args, "--host"]),
      /--host requires a value/u,
      action
    );
  }
});

test("session list accepts only a positive integer limit", () => {
  assert.deepEqual(parseSessionCommand(["session", "list"]), {
    action: "list",
    flags: {},
  });
  assert.equal(
    parseSessionCommand(["session", "list", "--limit", "5"]).flags["limit"],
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
      () => parseSessionCommand(["session", "list", ...extra]),
      isUsage,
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

  assert.deepEqual(parseSessionCommand(args).flags, {
    "design-session": "chat",
    increment: "I03",
    host: "claude",
  });

  for (const name of ["design-session", "increment", "host"]) {
    const index = args.indexOf(`--${name}`);
    assert.throws(
      () =>
        parseSessionCommand(
          args.filter((_, i) => i !== index && i !== index + 1)
        ),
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
    assert.throws(() => parseSessionCommand([...args, ...extra]), isUsage);
  }

  assert.throws(
    () => parseSessionCommand([...args.slice(0, 5), "i3", ...args.slice(6)]),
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
      assert.throws(() => parseSessionCommand([...base, ...extra]), isUsage);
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

  assert.deepEqual(parseSessionCommand(args).flags, {
    "session-dir": "chat",
    host: "claude",
  });

  assert.deepEqual(parseSessionCommand([...args, "--ref", "v1.2"]).flags, {
    "session-dir": "chat",
    host: "claude",
    ref: "v1.2",
  });

  for (const name of ["session-dir", "host"]) {
    const index = args.indexOf(`--${name}`);
    assert.throws(
      () =>
        parseSessionCommand(
          args.filter((_, i) => i !== index && i !== index + 1)
        ),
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
    assert.throws(() => parseSessionCommand([...args, ...extra]), isUsage);
  }
});

test("the other session actions reject the ref flag", () => {
  for (const base of [
    ["session", "init", "--objective", "x", "--host", "claude"],
    ["session", "reactivate", "--session-dir", "chat", "--host", "claude"],
    ["session", "list"],
  ]) {
    assert.throws(
      () => parseSessionCommand([...base, "--ref", "HEAD"]),
      isUsage
    );
  }
});
