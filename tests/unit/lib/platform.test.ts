import assert from "node:assert/strict";
import { test } from "node:test";

import { PLATFORMS } from "../../../skills/dispatch/scripts/lib/platform-registry.ts";
import type { PlatformId } from "../../../skills/dispatch/scripts/lib/platform-registry.ts";
import {
  hostSandboxed,
  currentOs,
  hostOsOf,
  launchLine,
  orchestratorFor,
  osFacts,
  summaryLaunch,
} from "../../../skills/dispatch/scripts/lib/platform.ts";
import type { OsEnv } from "../../../skills/dispatch/scripts/lib/platform.ts";

const envOf = (values: Record<string, string>) => (name: string) =>
  values[name];

test("os facts: os, WSL, bubblewrap, argv limit, PATH and PATHEXT", () => {
  const win: OsEnv = osFacts({
    os: "win32",
    arch: "x64",
    release: "10",
    home: String.raw`C:\u`,
    env: envOf({ Path: String.raw`C:\a;C:\b`, PATHEXT: ".EXE;.CMD" }),
    bubblewrap: true,
  });

  assert.deepEqual(win, {
    os: "win32",
    arch: "x64",
    wsl: false,
    bubblewrap: false,
    argvLimit: 24_000,
    home: String.raw`C:\u`,
    path: [String.raw`C:\a`, String.raw`C:\b`],
    pathExt: [".exe", ".cmd"],
  });

  const wsl = osFacts({
    os: "linux",
    arch: "x64",
    release: "5.15.0-microsoft-standard-WSL2",
    home: "/h",
    env: envOf({ PATH: "/a:/b" }),
    bubblewrap: true,
  });

  assert.deepEqual(
    [wsl.os, wsl.wsl, wsl.bubblewrap, wsl.argvLimit, wsl.path, wsl.pathExt],
    ["linux", true, true, 100_000, ["/a", "/b"], []]
  );
  assert.equal(
    osFacts({
      os: "darwin",
      arch: "arm64",
      release: "",
      home: "/h",
      env: envOf({}),
      bubblewrap: true,
    }).bubblewrap,
    false
  );
  assert.equal(hostOsOf({ hostOs: "win32" }), "win32");
  assert.equal(hostOsOf({}), process.platform);
  const live: OsEnv = currentOs();
  assert.ok(["win32", "darwin", "linux"].includes(live.os));
});

test("orchestrator comes from the recorded host and that platform's model markers only", () => {
  assert.equal(orchestratorFor(undefined, envOf({ CLAUDECODE: "1" })), null);
  const copilotHost: PlatformId = "copilot";
  assert.deepEqual(
    orchestratorFor(
      copilotHost,
      envOf({
        CLAUDECODE: "1",
        COPILOT_MODEL: "gpt-5",
        ANTHROPIC_MODEL: "opus",
      })
    ),
    { platform: "copilot", model: "gpt-5" }
  );
  assert.deepEqual(
    orchestratorFor("claude", envOf({ ANTHROPIC_MODEL: "opus" })),
    {
      platform: "claude",
      model: "opus",
    }
  );
  assert.deepEqual(orchestratorFor("codex", envOf({})), {
    platform: "codex",
    model: null,
  });

  // A hand-edited manifest never yields a platform outside PlatformId, including inherited object keys.
  for (const host of ["unknown-x", "github-copilot", "", 7, null, "toString"]) {
    assert.equal(
      orchestratorFor(host, envOf({ CODEX_MODEL: "x" })),
      null,
      String(host)
    );
  }
});

test("hostSandboxed detects a Claude host's SANDBOX_RUNTIME or SANDBOX=1 and no other platform's", () => {
  assert.equal(
    hostSandboxed("claude", envOf({ SANDBOX_RUNTIME: "seatbelt" })),
    true
  );
  assert.equal(hostSandboxed("claude", envOf({ SANDBOX: "1" })), true);
  assert.equal(hostSandboxed("claude", envOf({})), false);
  assert.equal(
    hostSandboxed("claude", envOf({ SANDBOX: "0", SANDBOX_RUNTIME: "" })),
    false
  );
  assert.equal(hostSandboxed("codex", envOf({ SANDBOX: "1" })), false);
});

test("launchLine and summaryLaunch use one host-neutral format", () => {
  assert.equal(
    launchLine(["opencode-go/deepseek-v4.1-flash"], "max"),
    "launch: model opencode-go/deepseek-v4.1-flash, effort max"
  );
  assert.equal(
    launchLine(["prov/a", "prov/b"], null),
    "launch: model prov/a, no effort set, else prov/b"
  );
  assert.equal(
    launchLine(["gemini-4-hydrogen", "gemini-4-flash"], "medium"),
    "launch: model gemini-4-hydrogen, effort medium, else gemini-4-flash"
  );
  assert.equal(
    launchLine(["claude-haiku-5-5"], ""),
    "launch: model claude-haiku-5-5, no effort set"
  );
  assert.equal(
    launchLine([], "low"),
    "launch: no model configured, effort low"
  );
  assert.equal(
    summaryLaunch(["gpt-6-luna", "gpt-6-mini", "gpt-6-nano"], "medium"),
    "launch: model gpt-6-luna, effort medium (+2 fallbacks in result)"
  );
  assert.equal(
    summaryLaunch(["claude-haiku-5-5"], "medium"),
    "launch: model claude-haiku-5-5, effort medium"
  );
});

test("orchestratorFor accepts exactly the registry platform ids", () => {
  const keys: readonly PlatformId[] = PLATFORMS;

  assert.deepEqual(
    keys.map((key) => orchestratorFor(key, envOf({}))?.platform),
    [...PLATFORMS]
  );
  assert.equal(orchestratorFor("antigravity", envOf({})), null);
});
