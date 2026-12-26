import assert from "node:assert/strict";
import { test } from "node:test";

import type { PlatformId } from "../../../skills/dispatch/scripts/lib/platform-registry.ts";
import {
  hostModel,
  hostSandboxHelp,
  osFacts,
} from "../../../skills/dispatch/scripts/lib/platform.ts";
import type { OsEnv } from "../../../skills/dispatch/scripts/lib/platform.ts";
import { defined } from "../../helpers/guards.ts";

const envOf = (values: Record<string, string>) => (name: string) =>
  values[name];

// Windows caps a whole command line at 32,767 characters; Linux caps one argument at 131,072 bytes.
const WINDOWS_COMMAND_LINE_MAX = 32_767;
const LINUX_ARGUMENT_MAX = 131_072;

test("os facts: os, bubblewrap, argv limit, PATH and PATHEXT", () => {
  const win: OsEnv = osFacts({
    os: "win32",
    home: String.raw`C:\u`,
    env: envOf({ Path: String.raw`C:\a;C:\b`, PATHEXT: ".EXE;.CMD" }),
    hasBubblewrap: () => true,
  });

  assert.deepEqual(
    [win.os, win.bubblewrap, win.path, win.pathExt],
    ["win32", false, [String.raw`C:\a`, String.raw`C:\b`], [".exe", ".cmd"]]
  );
  assert.ok(win.argvLimit < WINDOWS_COMMAND_LINE_MAX);

  const linux = osFacts({
    os: "linux",
    home: "/h",
    env: envOf({ PATH: "/a:/b" }),
    hasBubblewrap: (dirs) => dirs.includes("/b"),
  });

  assert.deepEqual(
    [linux.os, linux.bubblewrap, linux.path, linux.pathExt],
    ["linux", true, ["/a", "/b"], []]
  );
  assert.ok(linux.argvLimit < LINUX_ARGUMENT_MAX);
  assert.equal(
    osFacts({
      os: "darwin",
      home: "/h",
      env: envOf({}),
      hasBubblewrap: () => true,
    }).bubblewrap,
    false
  );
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
