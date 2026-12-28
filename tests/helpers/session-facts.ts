import path from "node:path";

import { readManifest } from "../../skills/dispatch/scripts/lib/session.ts";
import { measureRun } from "../../skills/dispatch/scripts/toolkit/diagnostics.ts";
import { defined } from "./guards.ts";
import { usageFs } from "./usage-fs.ts";

type MeasureRun = Parameters<typeof measureRun>;

type HostContext = Omit<MeasureRun[3], "config">;

const noHost = (session: string): HostContext => ({
  manifest: readManifest(session),
  host: null,
  deps: {
    env: {},
    clock: () => 0,
    hostUsageFs: usageFs({}),
    skillRoot: path.resolve("skills/dispatch"),
  },
});

/** The facts that `measureRun` reads of one run, without a host unless the test passes one. */
export const sessionFacts = (
  session: string,
  fold: MeasureRun[1],
  outcome: string,
  context: HostContext = noHost(session)
) => {
  const measurement = measureRun(session, fold, outcome, {
    ...context,
    config: { state: "absent", message: "no config" },
  });

  if ("failure" in measurement) {
    throw new Error(measurement.failure);
  }

  return defined(measurement.runs[0]);
};
