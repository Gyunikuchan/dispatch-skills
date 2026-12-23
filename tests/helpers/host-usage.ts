import { mock } from "node:test";

import type { PlatformId } from "../../skills/dispatch/scripts/lib/platform-registry.ts";
import { USAGE_ADAPTERS } from "../../skills/dispatch/scripts/lib/usage/adapters.ts";
import {
  foldHostUsage,
  readHostRaw,
} from "../../skills/dispatch/scripts/lib/usage/index.ts";
import type {
  HostUsageAdapter,
  HostUsageFs,
} from "../../skills/dispatch/scripts/lib/usage/rows.ts";

type HostUsageInput = Parameters<typeof readHostRaw>[1];

type FakeAdapters = Partial<Record<PlatformId, Pick<HostUsageAdapter, "read">>>;

/** `readHostRaw`, with the platform's adapter read replaced when `fakes` holds one. */
export const readRaw = (
  platform: PlatformId | null,
  input: HostUsageInput,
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

/** One host session read and folded, as a report does for a single session. */
export const readHostUsage = (
  platform: PlatformId | null,
  input: HostUsageInput,
  fsPort: HostUsageFs,
  fakes?: FakeAdapters
) => foldHostUsage(platform, input, readRaw(platform, input, fsPort, fakes));
