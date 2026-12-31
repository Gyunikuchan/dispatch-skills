import assert from "node:assert/strict";
import { test } from "node:test";

import type { PlatformId } from "../../../skills/dispatch/scripts/lib/platform-registry.ts";
import type { OsEnv } from "../../../skills/dispatch/scripts/lib/platform.ts";
import { createDiscovery } from "../../../skills/dispatch/scripts/platforms/discovery.ts";
import type { DiscoveryFs } from "../../../skills/dispatch/scripts/platforms/discovery.ts";
import { SPECS } from "../../../skills/dispatch/scripts/platforms/index.ts";
import type { ModeId } from "../../../skills/dispatch/scripts/platforms/types.ts";

const env: OsEnv = {
  os: "linux",
  bubblewrap: false,
  argvLimit: 100_000,
  home: "/h",
  path: ["/usr/bin", "/opt/bin"],
  pathExt: [],
};

const slashed = (p: string) => p.replaceAll("\\", "/");

/** Fake fs table: path → 'exec' | 'file'; directories derive from the paths. Both separators name the same folder. */
function table(entries: Record<string, "exec" | "file">): DiscoveryFs {
  return {
    list: (dir) => [
      ...new Set(
        Object.keys(entries)
          .map(slashed)
          .filter((p) => p.startsWith(`${slashed(dir)}/`))
          .map((p) => p.slice(slashed(dir).length + 1).split("/")[0] ?? "")
      ),
    ],
    executable: (file) => entries[file] === "exec",
  };
}

const winHome = String.raw`C:\Users\test`;

const winEnv: OsEnv = {
  ...env,
  os: "win32",
  home: winHome,
  path: [String.raw`C:\bin`],
  pathExt: [".exe", ".cmd"],
};

const winPath = (...parts: string[]) => [winHome, ...parts].join("\\");

const local = (...parts: string[]) => winPath("AppData", "Local", ...parts);

const roaming = (...parts: string[]) => winPath("AppData", "Roaming", ...parts);

const HEX = "abcdef123456";

test("discovery resolves platform × mode to its first launchable path, else null, on a fake fs table", () => {
  const fs = table({
    "/opt/bin/claude": "exec",
    "/h/.vscode/extensions/anthropic.claude-code-1.0.0/resources/native-binary/claude":
      "file",
    "/h/.vscode/extensions/anthropic.claude-code-2.1.0/resources/native-binary/claude":
      "exec",
    "/usr/bin/codex": "file",
  });

  const discovery = createDiscovery(env, fs);
  assert.equal(discovery.resolve("claude", "cli"), "/opt/bin/claude");
  assert.equal(
    discovery.resolve("claude", "vscode"),
    "/h/.vscode/extensions/anthropic.claude-code-2.1.0/resources/native-binary/claude"
  );
  assert.equal(discovery.resolve("claude", "desktop"), null);
  assert.equal(discovery.resolve("codex", "cli"), null);
  assert.equal(discovery.resolve("agy", "cli"), null);
});

test("Claude and Codex resolve from the extension folder of every supported editor", () => {
  const binaries = {
    claude: "anthropic.claude-code-2.1.0/resources/native-binary/claude",
    codex: "openai.chatgpt-26.1.0/bin/linux-x86_64/codex",
  };

  for (const folder of [
    ".vscode",
    ".vscode-insiders",
    ".vscode-server",
    ".cursor",
  ]) {
    for (const platform of ["claude", "codex"] as const) {
      const file = `/h/${folder}/extensions/${binaries[platform]}`;

      assert.equal(
        createDiscovery(env, table({ [file]: "exec" })).resolve(
          platform,
          "vscode"
        ),
        file
      );
    }
  }
});

test("the newest of several launchable extension versions wins, in numeric order", () => {
  const older =
    "/h/.vscode/extensions/anthropic.claude-code-2.9.0/resources/native-binary/claude";

  const newest =
    "/h/.vscode/extensions/anthropic.claude-code-2.10.0/resources/native-binary/claude";

  const fs = table({ [older]: "exec", [newest]: "exec" });

  assert.equal(createDiscovery(env, fs).resolve("claude", "vscode"), newest);
});

test("Windows bare binary candidates use PATHEXT", () => {
  const win: OsEnv = {
    ...env,
    os: "win32",
    path: [String.raw`C:\bin`],
    pathExt: [".exe", ".cmd"],
    home: String.raw`C:\Users\test`,
  };

  const candidate = String.raw`C:\Users\test\AppData\Local\Programs\Codex\resources\bin\codex.exe`;

  const probes = table({
    "C:\\bin\\codex.cmd": "exec",
    [candidate]: "exec",
  });

  const discovery = createDiscovery(win, probes);
  assert.equal(discovery.resolve("codex", "cli"), String.raw`C:\bin\codex.cmd`);
  assert.equal(discovery.resolve("codex", "desktop"), candidate);

  const upperWin: OsEnv = {
    ...env,
    os: "win32",
    path: ["/bin"],
    pathExt: [".CMD", ".EXE"],
  };

  const upperDiscovery = createDiscovery(upperWin, {
    list: () => [],
    executable: (file) => file.replaceAll("\\", "/") === "/bin/claude.cmd",
  });

  assert.notEqual(upperDiscovery.resolve("claude", "cli"), null);
});

const resolveAlone = (platform: PlatformId, mode: ModeId, file: string) =>
  createDiscovery(winEnv, table({ [file]: "exec" })).resolve(platform, mode);

test("each OpenCode Windows location resolves alone in its mode", () => {
  assert.equal(
    resolveAlone(
      "opencode",
      "desktop",
      local("Programs", "ai.opencode.desktop", "opencode-cli.exe")
    ),
    local("Programs", "ai.opencode.desktop", "opencode-cli.exe")
  );
  assert.equal(
    resolveAlone(
      "opencode",
      "desktop",
      local("Programs", "@opencode-aidesktop", "opencode-cli.exe")
    ),
    local("Programs", "@opencode-aidesktop", "opencode-cli.exe")
  );
  assert.equal(
    resolveAlone(
      "opencode",
      "cli",
      winPath(".opencode", "bin", "opencode.exe")
    ),
    winPath(".opencode", "bin", "opencode.exe")
  );
});

test("a binary on PATH wins over the OpenCode shell-installer fallback", () => {
  const fs = table({
    "C:\\bin\\opencode.exe": "exec",
    [winPath(".opencode", "bin", "opencode.exe")]: "exec",
  });

  assert.equal(
    createDiscovery(winEnv, fs).resolve("opencode", "cli"),
    "C:\\bin\\opencode.exe"
  );
});

test("the Antigravity CLI installer path resolves in cli mode only", () => {
  const file = local("agy", "bin", "agy.exe");

  assert.equal(resolveAlone("agy", "cli", file), file);
  assert.equal(resolveAlone("agy", "desktop", file), null);
});

test("a binary on PATH wins over the Antigravity CLI installer path", () => {
  const fs = table({
    "C:\\bin\\agy.exe": "exec",
    [local("agy", "bin", "agy.exe")]: "exec",
  });

  assert.equal(
    createDiscovery(winEnv, fs).resolve("agy", "cli"),
    "C:\\bin\\agy.exe"
  );
});

test("each Claude Desktop data folder resolves alone in desktop mode", () => {
  const files = [
    local(
      "Claude-Data",
      "Claude_pzs8sxrjxfjjc",
      "claude-code",
      "2.10.0",
      HEX,
      "claude.exe"
    ),
    local("Claude-Data", "claude-code", "2.10.0", HEX, "claude.exe"),
    roaming("Claude", "claude-code", "2.10.0", HEX, "claude.exe"),
    local(
      "Packages",
      "Claude_pzs8sxrjxfjjc",
      "LocalCache",
      "Roaming",
      "Claude",
      "claude-code",
      "2.10.0",
      HEX,
      "claude.exe"
    ),
  ];

  for (const file of files) {
    assert.equal(resolveAlone("claude", "desktop", file), file);
  }
});

test("the older one-level Claude Desktop layout still resolves alone", () => {
  const file = roaming("Claude", "claude-code", "2.9.0", "claude.exe");

  assert.equal(resolveAlone("claude", "desktop", file), file);
});

test("the newest Claude Desktop version wins over an older one", () => {
  const older = roaming("Claude", "claude-code", "2.9.0", HEX, "claude.exe");
  const newest = roaming("Claude", "claude-code", "2.10.0", HEX, "claude.exe");
  const fs = table({ [older]: "exec", [newest]: "exec" });

  assert.equal(
    createDiscovery(winEnv, fs).resolve("claude", "desktop"),
    newest
  );
});

test("the Codex app copy resolves alone in desktop mode, past a hash folder without codex.exe", () => {
  const copy = local("OpenAI", "Codex", "bin", "0123456789abcdef", "codex.exe");

  const fs = table({
    [local("OpenAI", "Codex", "bin", "ffffffffffffffff", "readme.txt")]: "file",
    [copy]: "exec",
  });

  assert.equal(resolveAlone("codex", "desktop", copy), copy);
  assert.equal(createDiscovery(winEnv, fs).resolve("codex", "desktop"), copy);
});

test("Codex lists the vscode mode before the desktop mode", () => {
  assert.deepEqual(
    SPECS.codex.modes.map((mode) => mode.id),
    ["cli", "vscode", "desktop"]
  );
});

test("every earlier Windows location still resolves alone", () => {
  const cases: [PlatformId, ModeId, string][] = [
    ["agy", "desktop", local("Programs", "Antigravity", "bin", "agy.cmd")],
    ["agy", "cli", "C:\\bin\\agy.exe"],
    ["agy", "cli", "C:\\bin\\agy.cmd"],
    ["opencode", "desktop", local("OpenCode", "opencode-cli-1.2.3.exe")],
    ["opencode", "cli", "C:\\bin\\opencode.cmd"],
    ["opencode", "cli", "C:\\bin\\opencode.exe"],
    ["claude", "cli", "C:\\bin\\claude.exe"],
    ["claude", "cli", "C:\\bin\\claude.cmd"],
    ["claude", "cli", winPath(".local", "bin", "claude.exe")],
    ["claude", "cli", winPath(".claude", "local", "claude.exe")],
    [
      "claude",
      "vscode",
      winPath(
        ".vscode",
        "extensions",
        "anthropic.claude-code-2.1.0-win32-x64",
        "resources",
        "native-binary",
        "claude.exe"
      ),
    ],
    [
      "codex",
      "vscode",
      winPath(
        ".vscode",
        "extensions",
        "openai.chatgpt-26.1.0-win32-x64",
        "bin",
        "windows-x86_64",
        "codex.exe"
      ),
    ],
    ["codex", "cli", "C:\\bin\\codex.cmd"],
    ["codex", "cli", "C:\\bin\\codex.exe"],
    [
      "codex",
      "desktop",
      local("Programs", "Codex", "resources", "bin", "codex.exe"),
    ],
    ["codex", "desktop", local("Programs", "Codex", "bin", "codex.exe")],
    [
      "codex",
      "desktop",
      String.raw`C:\Program Files\Codex\resources\bin\codex.exe`,
    ],
  ];

  for (const [platform, mode, file] of cases) {
    assert.equal(
      resolveAlone(platform, mode, file),
      file,
      `${platform} ${mode} ${file}`
    );
  }
});
