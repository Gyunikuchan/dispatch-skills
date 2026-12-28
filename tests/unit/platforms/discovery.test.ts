import assert from "node:assert/strict";
import { test } from "node:test";

import type { OsEnv } from "../../../skills/dispatch/scripts/lib/platform.ts";
import { createDiscovery } from "../../../skills/dispatch/scripts/platforms/discovery.ts";
import type { DiscoveryFs } from "../../../skills/dispatch/scripts/platforms/discovery.ts";

const env: OsEnv = {
  os: "linux",
  bubblewrap: false,
  argvLimit: 100_000,
  home: "/h",
  path: ["/usr/bin", "/opt/bin"],
  pathExt: [],
};

/** Fake fs table: path → 'exec' | 'file'; directories derive from the paths. */
function table(entries: Record<string, "exec" | "file">): DiscoveryFs {
  return {
    list: (dir) => [
      ...new Set(
        Object.keys(entries)
          .filter((p) => p.startsWith(`${dir}/`))
          .map((p) => p.slice(dir.length + 1).split("/")[0] ?? "")
      ),
    ],
    executable: (file) => entries[file] === "exec",
  };
}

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
