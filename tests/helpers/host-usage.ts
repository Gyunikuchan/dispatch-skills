import { mock } from "node:test";

import type { PlatformId } from "../../skills/dispatch/scripts/lib/platform-registry.ts";
import {
  readSessionTree,
  USAGE_ADAPTERS,
} from "../../skills/dispatch/scripts/lib/usage/adapters.ts";
import type {
  HostUsageAdapter,
  HostUsageFs,
  StoreQuery,
} from "../../skills/dispatch/scripts/lib/usage/store.ts";
import { readHostRaw } from "../../skills/dispatch/scripts/toolkit/diagnostics-host-read.ts";
import { placeCalls } from "../../skills/dispatch/scripts/toolkit/domain/host-calls.ts";
import { foldHostUsage } from "../../skills/dispatch/scripts/toolkit/domain/host-usage.ts";

type HostReadInput = Parameters<typeof readHostRaw>[1];

type FakeAdapters = Partial<Record<PlatformId, Pick<HostUsageAdapter, "read">>>;

export const readRaw = (
  platform: PlatformId | null,
  input: HostReadInput,
  fsPort: HostUsageFs,
  fakes: FakeAdapters = {}
) => {
  const read = platform === null ? undefined : fakes[platform]?.read;

  const fake =
    platform !== null && read
      ? mock.method(USAGE_ADAPTERS[platform], "read", read)
      : undefined;

  try {
    return readHostRaw(platform, input, fsPort);
  } finally {
    fake?.mock.restore();
  }
};

/** One store read with the query's own budget, its calls placed as a host report places them. */
export const readStore = (
  platform: PlatformId,
  query: Parameters<typeof placeCalls>[1] & StoreQuery,
  fsPort: HostUsageFs
) => placeCalls(readSessionTree(platform, query, fsPort), query);

/** One host session read and folded, as a report does for a single session. */
export const readHostUsage = (
  platform: PlatformId | null,
  input: HostReadInput & Parameters<typeof foldHostUsage>[1],
  fsPort: HostUsageFs,
  fakes?: FakeAdapters
) => foldHostUsage(platform, input, readRaw(platform, input, fsPort, fakes));
