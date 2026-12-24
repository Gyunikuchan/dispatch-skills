import assert from "node:assert/strict";
import { test } from "node:test";

import { PLATFORMS } from "../../../skills/dispatch/scripts/lib/platform-registry.ts";
import {
  hostOf,
  launchLine,
  summaryLaunch,
} from "../../../skills/dispatch/scripts/toolkit/host-config.ts";

test("launchLine and summaryLaunch use one host-neutral format", () => {
  assert.equal(
    launchLine(["opencode-go/deepseek-v4.1-flash"], "max"),
    "launch: model opencode-go/deepseek-v4.1-flash, effort max"
  );
  assert.equal(
    launchLine(["prov/a", "prov/b"], null),
    "launch: model prov/a, no effort set, else prov/b"
  );
  assert.equal(
    launchLine(["gemini-4-hydrogen", "gemini-4-flash"], "medium"),
    "launch: model gemini-4-hydrogen, effort medium, else gemini-4-flash"
  );
  assert.equal(
    launchLine(["claude-haiku-5-5"], ""),
    "launch: model claude-haiku-5-5, no effort set"
  );
  assert.equal(
    launchLine([], "low"),
    "launch: no model configured, effort low"
  );
  assert.equal(
    summaryLaunch(["gpt-6-luna", "gpt-6-mini", "gpt-6-nano"], "medium"),
    "launch: model gpt-6-luna, effort medium (+2 fallbacks in result)"
  );
  assert.equal(
    summaryLaunch(["claude-haiku-5-5"], "medium"),
    "launch: model claude-haiku-5-5, effort medium"
  );
});

test("hostOf accepts exactly the registry platform ids", () => {
  assert.deepEqual(
    PLATFORMS.map((host) => hostOf({ host })),
    PLATFORMS
  );

  // A hand-edited manifest never yields a platform outside PlatformId, including inherited object keys.
  for (const host of [undefined, "github-copilot", "", 7, null, "toString"]) {
    // SAFETY: the cast stands for a manifest that a person edited outside its type.
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the values are outside the declared type on purpose.
    const manifest = { host } as Parameters<typeof hostOf>[0];

    assert.equal(hostOf(manifest), null, String(host));
  }
});
