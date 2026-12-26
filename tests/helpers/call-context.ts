import { readConfig } from "../../skills/dispatch/scripts/lib/config.ts";
import type { PlatformId } from "../../skills/dispatch/scripts/lib/platform-registry.ts";
import { observeCall } from "../../skills/dispatch/scripts/toolkit/diagnostics-capture.ts";
import type { ToolAction } from "../../skills/dispatch/scripts/toolkit/domain/tool-actions.ts";
import type {
  CallObserver,
  CliDeps,
} from "../../skills/dispatch/scripts/toolkit/handler.ts";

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
  rosterLaunch: () => {
    void 0;
  },
  walkthrough: () => {
    void 0;
  },
  recovery: () => {
    void 0;
  },
};

export const observerField = (observer: Partial<CallObserver> | undefined) =>
  observer && { observer: { ...silent, ...observer } };

/** Reads the config that the skill holds now; the result stands in for the fixture in `fanOutIn`. */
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
