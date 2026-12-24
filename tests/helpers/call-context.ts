import { readConfig } from "../../skills/dispatch/scripts/lib/config.ts";
import type { PlatformId } from "../../skills/dispatch/scripts/lib/platform-registry.ts";
import type { ToolAction } from "../../skills/dispatch/scripts/toolkit/capture-store.ts";
import { observeCall } from "../../skills/dispatch/scripts/toolkit/diagnostics-capture.ts";
import type {
  CallObserver,
  CliDeps,
} from "../../skills/dispatch/scripts/toolkit/handler.ts";

/** What a test sets of the call that it makes: the host that runs it, and the observer events it wants to hear. */
export interface Caller {
  host: PlatformId | null;
  observer?: Partial<CallObserver>;
}

const silent: CallObserver = {
  event: () => {
    void 0;
  },
  launch: () => {
    void 0;
  },
  recovery: () => {
    void 0;
  },
};

/** The observer of the fixture, as `mainWith` takes it. */
export const observerOf = ({ caller: { observer } }: { caller: Caller }) => ({
  ...(observer && { observer }),
});

/** The context field for `observer`, whose missing members stay silent. */
export const observerField = (observer: Partial<CallObserver> | undefined) =>
  observer && { observer: { ...silent, ...observer } };

/** Observes a call of the fixture as `runCall` does, with the config that its skill holds now; the result stands in for the fixture in `fanOutIn`. */
export const observe = (
  {
    session,
    deps,
    caller,
  }: { session: string; deps: CliDeps; caller?: Caller },
  name: ToolAction,
  kind?: string
) => {
  const host = caller?.host ?? null;

  const observed = observeCall(
    { session, host, config: readConfig(deps.skillRoot), deps },
    { name, kind }
  );

  return (
    observed && {
      ...observed,
      session,
      caller: { host, observer: observed.observer },
    }
  );
};
