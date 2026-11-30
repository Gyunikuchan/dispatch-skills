import { readDelegateSession } from "../lib/usage/delegate.ts";
import type { DelegateQuery, HostUsageFs } from "../lib/usage/rows.ts";
import type { ProviderUsageContext } from "./types.ts";

export const sessionUsageReader =
  (
    platform: DelegateQuery["platform"],
    findSession: (
      raw: string,
      context: ProviderUsageContext
    ) => string | null | undefined,
    options?: (
      context: ProviderUsageContext,
      fs: HostUsageFs
    ) => Partial<Pick<DelegateQuery, "appDataDir" | "cwd" | "fs">>
  ) =>
  (
    raw: string,
    context: ProviderUsageContext
  ): ReturnType<typeof readDelegateSession> | undefined => {
    const { transcripts, launchStartMs, launchEndMs } = context;

    if (
      transcripts === undefined ||
      launchStartMs === undefined ||
      launchEndMs === undefined
    ) {
      return undefined;
    }

    // A recovered read names its session in the context; a launch's own read finds the id in its stdout.
    const sessionId =
      context.sessionId === undefined || context.sessionId === ""
        ? findSession(raw, context)
        : context.sessionId;

    if (sessionId === undefined) {
      return undefined;
    }

    if (sessionId === null || sessionId === "") {
      return { complete: false };
    }

    return readDelegateSession({
      platform,
      sessionId,
      startMs: launchStartMs,
      endMs: launchEndMs,
      resumed: context.resumed ?? false,
      ...(context.collectResponses && { collectResponses: true }),
      home: context.platform.home,
      env: (name) => context.env[name],
      fs: transcripts.fs,
      budget: transcripts.budget,
      ...options?.(context, transcripts.fs),
    });
  };
