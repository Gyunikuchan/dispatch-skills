import { main } from "../../skills/dispatch/scripts/toolkit/cli.ts";
import { ACTION_CONTRACTS } from "../../skills/dispatch/scripts/toolkit/contracts.ts";
import { isToolAction } from "../../skills/dispatch/scripts/toolkit/domain/tool-actions.ts";
import type {
  CliDeps,
  Handler,
  HandlerContext,
} from "../../skills/dispatch/scripts/toolkit/handler.ts";
import { observerField } from "./call-context.ts";
import type { Caller } from "./call-context.ts";

export type StubDeps = CliDeps &
  Pick<Caller, "observer"> & { handler?: Handler };

/** Runs a toolkit call as `main` does, with `handler` in place of the action's own and `observer` in its context. */
export const mainWith = async (
  argv: string[],
  { handler, observer, ...deps }: StubDeps
) => {
  const name = `${argv[0]} ${argv[1]}`;

  if (!isToolAction(name)) {
    return await main(argv, deps);
  }

  const contract = ACTION_CONTRACTS[name];

  return await main(argv, deps, {
    ...ACTION_CONTRACTS,
    [name]: {
      ...contract,
      handler: async (ctx: HandlerContext) =>
        await (handler ?? contract.handler)({
          ...ctx,
          ...observerField(observer),
        }),
    },
  });
};
