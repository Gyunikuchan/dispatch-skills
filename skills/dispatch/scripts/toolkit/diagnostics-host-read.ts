import { hasText } from "../lib/json.ts";
import type { PlatformId } from "../lib/platform-registry.ts";
import { rawHostSessionId, validSessionId } from "../lib/session-id.ts";
import { readSessionTree } from "../lib/usage/adapters.ts";
import { MAX_TOTAL_BYTES, readErrorReason } from "../lib/usage/read.ts";
import type { ContextMessage, HostUsageFs } from "../lib/usage/store.ts";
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

/** A message that another run counts keeps its prompt, which sizes the growth of the next one, and writes nothing here. A failed fold leaves the context unmeasured. */
const contextOf = (
  messages: readonly ContextMessage[],
  countedElsewhere: (atMs: number) => boolean,
  window: { startMs: number; endMs: number }
) => {
  try {
    return {
      contextSources: contextSources(
        messages.map((message) =>
          countedElsewhere(message.atMs)
            ? { ...message, cacheWrite: 0 }
            : message
        ),
        window
      ),
    };
  } catch {
    return {};
  }
};

/** A failed check or read gives a rowless result that names why. `childSessionIds` and `followUpStarts` never reach the folded facts. */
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
    atMs,
  }: Partial<UsageRow> & { atMs: number }) =>
    excludeWindows.some(
      (window) =>
        window.platform === platform &&
        (window.hostId === sessionId || window.hostId === responseActor) &&
        atMs >= window.startMs &&
        atMs <= window.endMs
    );

  try {
    const read = readSessionTree(
      platform,
      {
        sessionId,
        startMs: query.startMs,
        endMs: query.endMs,
        home: query.home,
        env: query.env,
        hostModel: query.hostModel,
        budget: { remaining: MAX_TOTAL_BYTES },
      },
      fsPort
    );

    const placed = placeCalls(read, { ...input, sessionId });

    const context =
      read.contextMessages &&
      contextOf(read.contextMessages, (atMs) => owned({ atMs }), {
        startMs: query.startMs,
        endMs: query.endMs,
      });

    return {
      ...placed,
      rows: placed.rows.filter((row) => !owned(row)),
      ...context,
    };
  } catch (error) {
    return { rows: [], unavailable: readErrorReason(error) };
  }
};
