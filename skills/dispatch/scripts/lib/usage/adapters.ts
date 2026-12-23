import type { PlatformId } from "../platform-registry.ts";
import { agy } from "./agy.ts";
import { claudeCode } from "./claude.ts";
import { codex } from "./codex.ts";
import { copilot } from "./copilot.ts";
import { opencode } from "./opencode.ts";
import { LIMITED_RESPONSE_BASES } from "./rows.ts";
import type {
  HostUsageAdapter,
  HostUsageFs,
  StoreQuery,
  StoreRead,
} from "./rows.ts";

export const USAGE_ADAPTERS: Readonly<Record<PlatformId, HostUsageAdapter>> = {
  agy,
  claude: claudeCode,
  codex,
  copilot,
  opencode,
};

/** The calls and user messages of one session tree inside the query window. With `floorStart`, a record without a fraction of a second may carry the second that the window starts in. */
export const readSessionTree = (
  platform: PlatformId,
  query: StoreQuery,
  fs: HostUsageFs,
  floorStart = false
): StoreRead => {
  const { read, treeStore } = USAGE_ADAPTERS[platform];

  const floored = floorStart
    ? Math.floor(query.startMs / 1000) * 1000
    : query.startMs;

  const all = read({ ...query, startMs: floored }, fs);

  const calls = all.calls.filter(
    ({ atMs, wholeSecond }) =>
      atMs >= (wholeSecond ? floored : query.startMs) && atMs <= query.endMs
  );

  const silent = treeStore
    ? calls.length === 0
    : !calls.some((call) => call.role === "host");

  // A repeated record leaves open which of the two is the response.
  const repeated = calls.some(
    (call) => call.skipResponse === true && call.turns === undefined
  );

  return {
    ...all,
    calls,
    ...(all.userMessages && {
      userMessages: all.userMessages.filter(
        (atMs) => atMs >= query.startMs && atMs <= query.endMs
      ),
    }),
    ...(all.response &&
      (repeated || LIMITED_RESPONSE_BASES.has(all.response.basis)) && {
        response: { ...all.response, limited: true },
      }),
    ...(silent &&
      all.unavailable === undefined &&
      all.notes?.host?.["read budget reached"] === undefined && {
        unavailable: "no usage records",
      }),
  };
};
