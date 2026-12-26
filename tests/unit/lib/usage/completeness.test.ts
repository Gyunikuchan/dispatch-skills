import assert from "node:assert/strict";
import { mock, test } from "node:test";

import {
  PLATFORMS,
  responseBasis,
} from "../../../../skills/dispatch/scripts/lib/platform-registry.ts";
import { USAGE_ADAPTERS } from "../../../../skills/dispatch/scripts/lib/usage/adapters.ts";
import { readDelegateSession } from "../../../../skills/dispatch/scripts/lib/usage/delegate.ts";
import {
  HOST_NOTES,
  HOST_ROLES,
} from "../../../../skills/dispatch/scripts/lib/usage/store.ts";
import type {
  HostRole,
  ModelCall,
  StoreRead,
} from "../../../../skills/dispatch/scripts/lib/usage/store.ts";
import { readHostUsage } from "../../../helpers/host-usage.ts";
import { query, usageFs } from "../../../helpers/usage-fs.ts";

const callOf = (role: HostRole): ModelCall => ({
  role,
  model: "m",
  effort: null,
  input: 10,
  output: 1,
  atMs: 1500,
  turns: 1,
  depth: role === "host" ? 0 : 1,
  responseActor: role,
});

const window = { ...query, startMs: 1000, endMs: 2000 };

/** What a delegate launch and a host session make of one store read. */
const verdictsOf = (read: StoreRead) => {
  const fs = usageFs({});

  const host = readHostUsage("claude", { ...window }, fs, {
    claude: { read: () => read },
  });

  const stub = mock.method(USAGE_ADAPTERS.claude, "read", () => read);

  try {
    const delegate = readDelegateSession({
      ...window,
      platform: "claude",
      resumed: false,
      cwd: "/repo",
      fs,
    });

    return { host, delegate };
  } finally {
    stub.mock.restore();
  }
};

test("a noted fault costs a delegate its usage, and a host session only the counts of that role", () => {
  for (const role of HOST_ROLES) {
    for (const name of HOST_NOTES) {
      const at = `${role}: ${name}`;

      const { host, delegate } = verdictsOf({
        calls: [callOf("host"), callOf("subagent")],
        notes: { [role]: { [name]: 1 } },
      });

      const unrecorded = name === "unrecorded steps";

      assert.equal(delegate.complete, false, at);
      assert.equal(delegate.unrecordedSteps, unrecorded || undefined, at);
      assert.equal(delegate.usage?.input, unrecorded ? 20 : undefined, at);

      const turnsOf = (of: HostRole) =>
        host.rows.find((row) => row.role === of)?.turns;

      assert.equal(turnsOf("host"), role === "host" ? undefined : 1, at);
      assert.equal(turnsOf("subagent"), undefined, at);

      const coverageOf = (of: HostRole) =>
        host.responses?.find((group) => group.role === of)?.coverage;

      assert.equal(coverageOf(role), "partial", at);
      assert.equal(
        coverageOf(role === "host" ? "subagent" : "host"),
        "complete",
        at
      );
    }
  }
});

test("a read that the budget stopped reports no silent session, and leaves its subagents unknown", () => {
  for (const name of HOST_NOTES) {
    const { host } = verdictsOf({
      calls: [],
      notes: { host: { [name]: 1 } },
    });

    const stopped = name === "read budget reached";

    assert.equal(
      host.unavailable,
      stopped ? undefined : "no usage records",
      name
    );
    assert.deepEqual(
      host.responses?.map(({ role, coverage }) => [role, coverage]),
      stopped
        ? [
            ["host", "unknown"],
            ["subagent", "unknown"],
          ]
        : [["host", "unknown"]],
      name
    );
  }
});

test("every platform reports the responses of an unreadable store with unknown coverage", () => {
  for (const platform of PLATFORMS) {
    const host = readHostUsage(platform, { ...window }, usageFs({}));

    const delegate = readDelegateSession({
      ...window,
      platform,
      resumed: false,
      cwd: "/repo",
      fs: usageFs({}),
    });

    assert.deepEqual(
      host.responses,
      [
        {
          stage: "unattributed",
          role: "host",
          basis: responseBasis(platform),
          coverage: "unknown",
        },
      ],
      platform
    );
    assert.deepEqual(
      delegate.responses,
      [{ role: "delegate", basis: "unavailable", coverage: "unknown" }],
      platform
    );
  }
});
