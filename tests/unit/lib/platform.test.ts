import assert from "node:assert/strict";
import { test } from "node:test";

import { PLATFORMS } from "../../../skills/dispatch/scripts/lib/platform-registry.ts";
import type { PlatformId } from "../../../skills/dispatch/scripts/lib/platform-registry.ts";
import {
  currentOs,
  hostOsOf,
  hostModel,
  hostSandboxHelp,
  orchestratorFor,
  osFacts,
} from "../../../skills/dispatch/scripts/lib/platform.ts";
import type { OsEnv } from "../../../skills/dispatch/scripts/lib/platform.ts";
import { defined } from "../../helpers/guards.ts";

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

test("orchestratorFor accepts exactly the registry platform ids", () => {
  assert.deepEqual(
    PLATFORMS.map((key) => orchestratorFor(key)),
    PLATFORMS.map((platform) => ({ platform }))
  );

  // A hand-edited manifest never yields a platform outside PlatformId, including inherited object keys.
  for (const host of [undefined, "github-copilot", "", 7, null, "toString"]) {
    assert.equal(orchestratorFor(host), null, String(host));
  }
});

test("the host model comes from that platform's own markers, first name first", () => {
  const env = envOf({
    ANTIGRAVITY_MODEL: "",
    GEMINI_MODEL: "gemini",
    ANTHROPIC_MODEL: "opus",
  });

  assert.equal(hostModel("agy", env), "gemini");
  assert.equal(hostModel("claude", env), "opus");
  assert.equal(hostModel("codex", env), undefined);
});

const help = (host: PlatformId, values: Record<string, string>) =>
  hostSandboxHelp(host, envOf(values));

test("hostSandboxHelp answers for a Claude host's SANDBOX_RUNTIME or SANDBOX=1 and for no other platform's", () => {
  assert.match(
    defined(help("claude", { SANDBOX_RUNTIME: "seatbelt" })),
    /references\/hosts\/claude\.md/u
  );
  assert.notEqual(help("claude", { SANDBOX: "1" }), null);
  assert.equal(help("claude", {}), null);
  assert.equal(help("claude", { SANDBOX: "0", SANDBOX_RUNTIME: "" }), null);
  assert.equal(help("codex", { SANDBOX: "1" }), null);
});
