import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";

import {
  claudeHostSandboxed,
  hostInstructions,
  launchLine,
  orchestratorFor,
  platformFacts,
  summaryLaunch,
} from "../../../skills/dispatch/scripts/lib/platform.ts";

const envOf = (values: Record<string, string>) => (name: string) =>
  values[name];

test("platform facts: os, WSL, bubblewrap, argv limit, PATH and PATHEXT", () => {
  const win = platformFacts({
    platform: "win32",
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

  const wsl = platformFacts({
    platform: "linux",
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
    platformFacts({
      platform: "darwin",
      arch: "arm64",
      release: "",
      home: "/h",
      env: envOf({}),
      bubblewrap: true,
    }).bubblewrap,
    false
  );
});

test("orchestrator comes from the recorded host and that platform's model markers only", () => {
  assert.equal(orchestratorFor(undefined, envOf({ CLAUDECODE: "1" })), null);
  assert.deepEqual(
    orchestratorFor(
      "copilot",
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

  // A hand-edited manifest never yields a platform outside ProviderKey, including inherited object keys.
  for (const host of ["unknown-x", "github-copilot", "", 7, null, "toString"]) {
    assert.equal(
      orchestratorFor(host, envOf({ CODEX_MODEL: "x" })),
      null,
      String(host)
    );
  }
});

test("claudeHostSandboxed detects SANDBOX_RUNTIME or SANDBOX=1", () => {
  assert.equal(
    claudeHostSandboxed(envOf({ SANDBOX_RUNTIME: "seatbelt" })),
    true
  );
  assert.equal(claudeHostSandboxed(envOf({ SANDBOX: "1" })), true);
  assert.equal(claudeHostSandboxed(envOf({})), false);
  assert.equal(
    claudeHostSandboxed(envOf({ SANDBOX: "0", SANDBOX_RUNTIME: "" })),
    false
  );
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

const HOSTS = ["claude", "agy", "copilot", "opencode", "codex"] as const;

const OSES = ["win32", "linux", "darwin"] as const;

const SKILL_ROOT = path.resolve(
  import.meta.dirname,
  "../../../skills/dispatch"
);

test("hostInstructions session form links exactly the applicable host, OS and diagnostics files", () => {
  for (const host of HOSTS) {
    for (const osPlatform of OSES) {
      for (const diagnostics of [false, true]) {
        const files = [
          `references/hosts/${host}.md`,
          ...(osPlatform === "win32" ? ["references/hosts/windows.md"] : []),
          ...(diagnostics ? ["references/diagnostics.md"] : []),
        ];

        const expected = `Read ${
          files.length === 1
            ? files[0]
            : `${files.slice(0, -1).join(", ")} and ${files.at(-1)}`
        } from the Dispatch skill root.`;

        const text = hostInstructions(host, osPlatform, diagnostics);

        assert.equal(text, expected, `${host} on ${osPlatform} ${diagnostics}`);

        for (const file of files) {
          assert.ok(
            fs.existsSync(path.join(SKILL_ROOT, file)),
            `${file} exists`
          );
        }
      }
    }
  }
});

test("hostInstructions session form stays within 200 bytes for the largest case", () => {
  assert.ok(
    Buffer.byteLength(hostInstructions("opencode", "win32", true)) <= 200
  );
  assert.equal(
    hostInstructions("claude", "win32", true),
    "Read references/hosts/claude.md, references/hosts/windows.md and references/diagnostics.md from the Dispatch skill root."
  );
});

test("hostInstructions is empty only for a null host with diagnostics off and links diagnostics alone otherwise", () => {
  assert.equal(hostInstructions(null, "linux", false), "");
  assert.equal(
    hostInstructions(null, "linux", true),
    "Read references/diagnostics.md from the Dispatch skill root."
  );
  assert.equal(
    hostInstructions(null, "win32", false),
    "Read references/hosts/windows.md from the Dispatch skill root."
  );
});

test("hostInstructions brief form lists absolute existing paths for the child's host, OS and diagnostics state", () => {
  const brief = hostInstructions("agy", "win32", true, SKILL_ROOT);

  assert.equal(
    brief,
    `Read ${path.join(SKILL_ROOT, "references", "hosts", "agy.md")}, ${path.join(SKILL_ROOT, "references", "hosts", "windows.md")} and ${path.join(SKILL_ROOT, "references", "diagnostics.md")}.`
  );

  const withoutDiagnostics = hostInstructions(
    "agy",
    "linux",
    false,
    SKILL_ROOT
  );

  assert.equal(
    withoutDiagnostics,
    `Read ${path.join(SKILL_ROOT, "references", "hosts", "agy.md")}.`
  );

  for (const host of HOSTS) {
    const text = hostInstructions(host, "win32", true, SKILL_ROOT);
    const listed = text.slice("Read ".length, -1).split(/, | and /u);

    assert.equal(listed.length, 3);

    for (const file of listed) {
      assert.ok(path.isAbsolute(file), `${file} is absolute`);
      assert.ok(fs.existsSync(file), `${file} exists`);
    }

    assert.doesNotMatch(text, /Dispatch skill root/u);
  }

  assert.equal(hostInstructions(null, "linux", false, SKILL_ROOT), "");
});
