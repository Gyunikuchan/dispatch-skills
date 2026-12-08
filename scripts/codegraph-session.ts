// Session-start hook for every host: sync this checkout's CodeGraph index, or build it when absent.
// A worktree without its own index silently reads the parent checkout's index (another branch), so build it here.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const root = path.join(import.meta.dirname, "..");

const shim = path.join(
  root,
  "node_modules/@colbymchenry/codegraph/npm-shim.js"
);

const db = path.join(root, ".codegraph/codegraph.db");

// NOTE: hook stdout enters the agent context; stay silent and never fail session start.
if (fs.existsSync(shim)) {
  const args = fs.existsSync(db) ? ["sync", "--quiet"] : ["init", "--yes"];
  spawnSync(process.execPath, [shim, ...args, root], {
    cwd: root,
    stdio: "ignore",
  });
}
