import path from "node:path";

import type { CliDeps } from "../../skills/dispatch/scripts/toolkit/handler.ts";
import { usageFs } from "./usage-fs.ts";

const settle = async () => {
  await Promise.resolve();
};

const refuse = (what: string) => async () =>
  await Promise.reject(new Error(what));

/** The one stand-in for the toolkit's ports: a frozen clock and every platform live, with no process, launch or output; `ports` replace the ones that a test scripts. */
export const stubDeps = (ports: Partial<CliDeps> = {}): CliDeps => ({
  run: refuse("Unit tests must not spawn processes"),
  probe: {
    spawn: refuse("Unscripted probe"),
    osEnv: {
      os: "linux",
      bubblewrap: false,
      argvLimit: 10_000,
      home: "/home/test",
      path: [],
      pathExt: [],
    },
    discovery: { resolve: () => null },
    exists: () => false,
    cwd: "/work",
    now: () => 0,
  },
  hostUsageFs: usageFs({}),
  delegate: refuse("Unscripted delegate"),
  modes: () => ["cli"],
  sandboxSupported: {},
  liveness: {
    claude: true,
    agy: true,
    codex: true,
    copilot: true,
    opencode: true,
  },
  readStdin: () => {
    throw new Error("Unscripted stdin");
  },
  stdout: () => {
    throw new Error("Unscripted stdout");
  },
  env: {},
  clock: () => 0,
  every: () => () => {
    void 0;
  },
  sleep: settle,
  pid: 42,
  host: "test-host",
  isAlive: () => false,
  skillRoot: path.resolve("skills/dispatch"),
  cwd: () => process.cwd(),
  ...ports,
});
