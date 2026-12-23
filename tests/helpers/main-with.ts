import { runAction } from "../../skills/dispatch/scripts/toolkit/cli.ts";
import { actionContract } from "../../skills/dispatch/scripts/toolkit/contracts.ts";
import type {
  CliDeps,
  Handler,
} from "../../skills/dispatch/scripts/toolkit/handler.ts";

export type StubDeps = CliDeps & { handler?: Handler };

/** Runs a toolkit call as `main` does, with `handler` in place of the action's own. */
export const mainWith = async (
  argv: string[],
  { handler, ...deps }: StubDeps
) =>
  await runAction(argv, deps, (action) => {
    const contract = actionContract(action);

    return contract && handler ? { ...contract, handler } : contract;
  });
