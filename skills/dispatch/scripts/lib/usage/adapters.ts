import { hasLimitedResponses, responseBasis } from "../platform-registry.ts";
import type { PlatformId } from "../platform-registry.ts";
import { agy } from "./agy.ts";
import { claudeCode } from "./claude.ts";
import { codex } from "./codex.ts";
import { copilot } from "./copilot.ts";
import { opencode } from "./opencode.ts";
import { MAX_TOTAL_BYTES } from "./read.ts";
import { readGap } from "./store.ts";
import type {
  HostUsageAdapter,
  HostUsageFs,
  SessionQuery,
  SessionTree,
} from "./store.ts";

export const USAGE_ADAPTERS: Readonly<Record<PlatformId, HostUsageAdapter>> = {
  agy,
  claude: claudeCode,
  codex,
  copilot,
  opencode,
};

/** With `floorStart`, a record without a fraction of a second may carry the second that the window starts in. */
export const readSessionTree = (
  platform: PlatformId,
  query: SessionQuery,
  fs: HostUsageFs,
  floorStart = false
): SessionTree => {
  const { read, treeStore } = USAGE_ADAPTERS[platform];

  const floored = floorStart
    ? Math.floor(query.startMs / 1000) * 1000
    : query.startMs;

  const { limited, ...all } = read(
    { budget: { remaining: MAX_TOTAL_BYTES }, ...query, startMs: floored },
    fs
  );

  const calls = all.calls.filter(
    ({ atMs, wholeSecond }) =>
      atMs >= (wholeSecond ? floored : query.startMs) && atMs <= query.endMs
  );

  const silent = treeStore
    ? calls.length === 0
    : !calls.some((call) => call.role === "host");

  // A repeated record leaves open which of the two is the response.
  const repeated = calls.some((call) => call.skip === "repeat");

  const inWindow = (atMs: number) =>
    atMs >= query.startMs && atMs <= query.endMs;

  return {
    ...all,
    calls,
    ...(all.userMessages && {
      userMessages: all.userMessages.filter(inWindow),
    }),
    ...(all.questionAnswers && {
      questionAnswers: all.questionAnswers.filter(inWindow),
    }),
    response: {
      basis: responseBasis(platform),
      ...((limited === true || repeated || hasLimitedResponses(platform)) && {
        limited: true,
      }),
    },
    ...(silent &&
      all.unavailable === undefined &&
      readGap(all.notes, "host") !== "stopped" && {
        unavailable: "no usage records",
      }),
  };
};
