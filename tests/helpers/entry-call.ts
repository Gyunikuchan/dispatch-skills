import assert from "node:assert/strict";

import { main } from "../../skills/dispatch/scripts/dispatch.ts";
import type { StubDeps } from "./main-with.ts";
import { onlyLine, printed, readOutput } from "./session-call.ts";

/** Runs a command through the `dispatch` entry, which also serves `session` and `help`; returns its exit and the lines it printed. */
export const runEntry = async (deps: StubDeps, args: string[]) =>
  await printed(deps, async (sinkDeps) => await main(args, sinkDeps));

/** The one line that such a command prints; it must end with `exit`. */
export const entryLine = async (
  deps: StubDeps,
  exit: number,
  args: string[]
) => {
  const reply = await runEntry(deps, args);

  assert.equal(
    reply.exit,
    exit,
    `${args.join(" ")}: ${reply.lines.join("\n")}`
  );

  return onlyLine(reply.lines);
};

/** The reply envelope of `entryLine`. */
export const expectEntry = async (...args: Parameters<typeof entryLine>) =>
  readOutput(await entryLine(...args));
