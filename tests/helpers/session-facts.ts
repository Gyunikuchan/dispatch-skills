import { readManifest } from "../../skills/dispatch/scripts/lib/session.ts";
import { sessionFacts as readSessionFacts } from "../../skills/dispatch/scripts/toolkit/diagnostics.ts";
import { usageFs } from "./usage-fs.ts";

type HostContext = Parameters<typeof readSessionFacts>[3];

/** The context of a render that no host runs: it detects no host session, and its host stores are empty. */
export const noHost = (session: string): HostContext => ({
  manifest: readManifest(session),
  host: null,
  deps: { env: {}, clock: () => 0, hostUsageFs: usageFs({}) },
});

/** `sessionFacts`, read without a host unless the test passes one. */
export const sessionFacts = (
  session: string,
  fold: Parameters<typeof readSessionFacts>[1],
  outcome: string,
  context: HostContext = noHost(session)
) => readSessionFacts(session, fold, outcome, context);
