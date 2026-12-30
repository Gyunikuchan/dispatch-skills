import { hasText } from "../lib/json.ts";
import type { PlatformId } from "../lib/platform-registry.ts";
import { rawHostSessionId, validSessionId } from "../lib/session-id.ts";
import { readSessionTree } from "../lib/usage/adapters.ts";
import { readErrorReason } from "../lib/usage/read.ts";
import type { HostUsageFs, SessionTree } from "../lib/usage/store.ts";
import { placeCalls } from "./domain/host-calls.ts";
import type {
  UsageRow,
  HostUsageResult,
  PlacementInput,
} from "./domain/host-calls.ts";
import { contextSources } from "./domain/host-context.ts";

/** The span of one host session that another run of the same report already counts. */
export interface HostWindow {
  platform: PlatformId | null;
  hostId: string;
  startMs: number;
  endMs: number;
}

interface HostReadInput extends PlacementInput {
  startMs: number;
  home: string;
  env: (name: string) => string | undefined;
  excludeWindows?: readonly HostWindow[] | undefined;
  /** Read instead of the session that the environment names; the same id checks apply. */
  sessionId?: string;
  /** The model that a transcript without one ran on; absent for another session than the rendering host's. */
  hostModel?: string | undefined;
}

/** A failed check or read gives a rowless result that names why. */
export const readHostRaw = (
  platform: PlatformId | null,
  input: HostReadInput,
  fsPort: HostUsageFs
): HostUsageResult => {
  const { sessionId: namedSession, excludeWindows = [], ...query } = input;

  if (platform === null) {
    return { rows: [], unavailable: "no adapter" };
  }

  const sessionId = namedSession ?? rawHostSessionId(platform, input.env);

  if (!hasText(sessionId)) {
    return { rows: [], unavailable: "no host id" };
  }

  if (validSessionId(sessionId) === null) {
    return { rows: [], unavailable: "invalid host id" };
  }

  // A window names a host session by its own id or by a descendant's actor id, since Codex and OpenCode read children through the parent.
  const owned = ({
    responseActor,
    sourceSessionId,
    atMs,
  }: Partial<UsageRow> & { atMs: number }) =>
    excludeWindows.some(
      (window) =>
        window.platform === platform &&
        (window.hostId === sessionId ||
          window.hostId === responseActor ||
          (platform === "copilot" && window.hostId === sourceSessionId)) &&
        atMs >= window.startMs &&
        atMs <= window.endMs
    );

  let read: SessionTree;

  try {
    read = readSessionTree(
      platform,
      {
        sessionId,
        startMs: query.startMs,
        endMs: query.endMs,
        home: query.home,
        env: query.env,
        hostModel: query.hostModel,
      },
      fsPort
    );
  } catch (error) {
    return { rows: [], unavailable: readErrorReason(error) };
  }

  const placed = placeCalls(read, { ...input, sessionId });

  const rows = placed.rows.filter((row) => !owned(row));

  if (platform === "copilot" && rows.length !== placed.rows.length) {
    const childSessionIds = [
      ...new Set([
        ...rows.flatMap(({ role, responseActor }) =>
          role === "subagent" && responseActor !== undefined
            ? [responseActor]
            : []
        ),
        ...rows.flatMap(({ sourceSessionId }) =>
          sourceSessionId === undefined ? [] : [sourceSessionId]
        ),
      ]),
    ];

    if (childSessionIds.length) {
      placed.childSessionIds = childSessionIds;
    } else {
      delete placed.childSessionIds;
    }
  }

  return {
    ...placed,
    rows,
    ...(read.contextMessages && {
      contextSources: contextSources(read.contextMessages, query, owned),
    }),
  };
};
