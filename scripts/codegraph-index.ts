// Builds this checkout's CodeGraph index when absent, else syncs it (AGENTS.md § CodeGraph).
// A worktree without its own index reads the parent checkout's index (another branch); without MCP nothing else syncs.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";

const root = path.join(import.meta.dirname, "..");

// NOTE: Node resolution walks up, so a Dispatch writer worktree nested in the main checkout uses its node_modules.
const resolveShim = () => {
  try {
    const manifest = createRequire(path.join(root, "package.json")).resolve(
      "@colbymchenry/codegraph/package.json"
    );

    return path.join(path.dirname(manifest), "npm-shim.js");
  } catch {
    return null;
  }
};

const shim = resolveShim();

// NOTE: stdout enters the agent context; stay silent and exit 0 whatever the outcome.
if (shim !== null) {
  const args = fs.existsSync(path.join(root, ".codegraph/codegraph.db"))
    ? ["sync", "--quiet"]
    : ["init", "--yes"];

  spawnSync(process.execPath, [shim, ...args, root], {
    cwd: root,
    stdio: "ignore",
  });
}
