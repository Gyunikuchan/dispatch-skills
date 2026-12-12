import assert from "node:assert/strict";
import fs from "node:fs";
import { test } from "node:test";

import { PLATFORMS } from "../../../skills/dispatch/scripts/lib/platform-registry.ts";
import type { PlatformId } from "../../../skills/dispatch/scripts/lib/platform-registry.ts";
import { bwrapArgv } from "../../../skills/dispatch/scripts/platforms/opencode.ts";
import { probePlatforms } from "../../../skills/dispatch/scripts/platforms/probe.ts";
import type {
  ProbeDeps,
  ProbeSpawnPort,
} from "../../../skills/dispatch/scripts/platforms/probe.ts";
import type {
  ModeId,
  OsEnv,
} from "../../../skills/dispatch/scripts/platforms/types.ts";
import { defined } from "../../helpers/guards.ts";
import { scriptedProbeSpawn } from "./helpers/scripted-probe.ts";

const makeOsEnv = (os: OsEnv["os"], bubblewrap = false) => ({
  os,
  bubblewrap,
  arch: "x64",
  wsl: false,
  argvLimit: 10_000,
  home: "/home/probe",
  path: [],
  pathExt: [],
});

const result = (
  stdout = "tool v01.002.3",
  exit: number | null = 0,
  stderr = ""
) => ({ stdout, stderr, exit });

const target = (platform: PlatformId, sandboxRequired = true) => ({
  platform,
  sandboxRequired,
});

const deps = (
  spawn: ProbeSpawnPort = async () => {
    await Promise.resolve();

    return result();
  },
  env = makeOsEnv("win32")
): ProbeDeps => ({
  spawn,
  osEnv: env,
  cwd: "/work",
  exists: () => true,
  discovery: {
    // eslint-disable-next-line typescript/no-unsafe-assignment -- fixture/mock boundary: values are validated by helpers before use.
    resolve: (platform: PlatformId) => ({
      status: "path" as const,
      path: platform,
    }),
    doctor: () => [],
    probes: 0,
  },
});

const rows = async (
  platform: PlatformId,
  options: ProbeDeps,
  required = true
) =>
  defined(
    // eslint-disable-next-line eslint/no-await-expression-member -- direct await member access is intentional in this assertion.
    (await probePlatforms([target(platform, required)], options)).probes[0]
  );

test("probes every platform across supported and unsupported OS sandboxes", async () => {
  const { probes, probeSummary } = await probePlatforms(
    PLATFORMS.map((name) => target(name, name !== "agy")),
    deps(async (_binary, args) => {
      await Promise.resolve();

      return result(args.includes("debug") ? "[]" : undefined);
    })
  );

  // A Record over PlatformId makes a new platform a type error until it gets its expected row.
  const expected: Record<PlatformId, [string, string, string | null]> = {
    agy: ["unprobeable", "unsupported", null],
    claude: ["unprobeable", "unsupported", "sandbox-unsupported"],
    codex: ["unprobeable", "unverified", null],
    copilot: ["unprobeable", "unverified", null],
    opencode: ["ok", "unsupported", "sandbox-unsupported"],
  };

  assert.deepEqual(
    probes.map((row) => [
      row.platform,
      row.readiness,
      row.sandbox,
      row.failureCategory,
    ]),
    PLATFORMS.map((platform) => [platform, ...expected[platform]])
  );
  assert.deepEqual(probeSummary, {
    ok: 3,
    failed: 2,
    unprobeable: 4,
    unverified: 2,
  });
  assert.ok(
    // eslint-disable-next-line typescript/strict-boolean-expressions -- test predicate intentionally checks fixture value truthiness.
    probes.filter((row) => row.failureCategory).every((row) => row.remediation)
  );

  const claudeRemediation = defined(
    probes.find((row) => row.platform === "claude")?.remediation
  );

  assert.match(claudeRemediation, /sandbox: false for this platform/u);
  assert.match(claudeRemediation, /use an OS that supports its sandbox/u);

  for (const os of ["linux", "darwin"] as const) {
    // eslint-disable-next-line no-await-in-loop
    const outcome = await probePlatforms(
      probes.map((row) => target(row.platform, row.platform !== "agy")),
      deps(
        async (_binary, args) =>
          // eslint-disable-next-line typescript/await-thenable, typescript/return-await -- mock value is wrapped by async on return.
          await result(args.includes("debug") ? "[]" : undefined),
        makeOsEnv(os)
      )
    );

    const sandbox: Record<PlatformId, string> = {
      agy: "unsupported",
      claude: "unverified",
      codex: "unverified",
      copilot: "unverified",
      opencode: os === "linux" ? "unavailable" : "unsupported",
    };

    assert.deepEqual(
      outcome.probes.map((row) => row.sandbox),
      PLATFORMS.map((platform) => sandbox[platform])
    );
    assert.deepEqual(outcome.probeSummary, {
      ok: 4,
      failed: 1,
      unprobeable: 4,
      unverified: 3,
    });
  }
});

test("establishes binaryFound via --version exit and fails broken CLI exits", async () => {
  const cases = [
    [result("a secret", 2), "probe-error"],
    [result("a secret", null), "probe-error"],
    [{ ...result(), errorCode: "ENOENT" }, "not-found"],
    [{ ...result(), errorCode: "EACCES" }, "not-found"],
  ] as const;

  for (const [output, category] of cases) {
    // eslint-disable-next-line no-await-in-loop
    const row = await rows(
      "codex",
      // eslint-disable-next-line typescript/await-thenable, typescript/return-await -- mock value is wrapped by async on return.
      deps(async () => await output)
    );

    assert.deepEqual(
      [row.binaryFound, row.version, row.readiness, row.failureCategory],
      [false, null, "error", category]
    );
    assert.ok(
      row.remediation !== undefined &&
        row.remediation !== null &&
        row.remediation !== ""
    );
  }
});

test("respects sandboxRequired false opt-out and uniform failure predicate", async () => {
  // eslint-disable-next-line typescript/await-thenable, typescript/return-await -- mock value is wrapped by async on return.
  const probe = deps(async () => await result("opaque"));

  const { probes, probeSummary } = await probePlatforms(
    [target("claude", false), target("claude")],
    probe
  );

  assert.deepEqual(
    probes.map((row) => [row.version, row.sandbox, row.failureCategory]),
    [
      [null, "unsupported", null],
      [null, "unsupported", "sandbox-unsupported"],
    ]
  );
  assert.deepEqual(probeSummary, {
    ok: 1,
    failed: 1,
    unprobeable: 2,
    unverified: 0,
  });
});

test("probes OpenCode standalone readiness and Linux bwrapArgv", async () => {
  const env = { ...makeOsEnv("linux", true), xdg: { cache: "/xdg/cache" } };
  const launches: [string, readonly string[]][] = [];

  const options = deps(async (binary, args) => {
    await Promise.resolve();
    launches.push([binary, args]);

    return result(args.includes("debug") ? "[]" : undefined);
  }, env);

  const row = await rows("opencode", options);
  assert.deepEqual([row.readiness, row.sandbox], ["ok", "ok"]);

  const [bwrap, ...args] = bwrapArgv(
    { osEnv: env, cwd: "/work", briefFile: null },
    ["true"]
  );

  assert.deepEqual(launches, [
    ["opencode", ["--version"]],
    ["opencode", ["--standalone", "debug", "config"]],
    ["opencode", ["--standalone", "debug", "agents"]],
    [bwrap, args],
  ]);
  launches.length = 0;
  assert.equal(
    // eslint-disable-next-line eslint/no-await-expression-member -- direct await member access is intentional in this assertion.
    (
      await rows("opencode", {
        ...options,
        exists: (dir) => dir !== "/xdg/cache/opencode",
      })
    ).sandbox,
    "unavailable"
  );
  assert.equal(launches.length, 3);
  assert.ok(
    args.some((arg, index) => arg === "--bind" && args[index + 1] === "/work"),
    "sandbox probe binds the working directory writable"
  );
  assert.equal(
    // eslint-disable-next-line eslint/no-await-expression-member -- direct await member access is intentional in this assertion.
    (await rows("opencode", { ...options, exists: (dir) => dir !== "/work" }))
      .sandbox,
    "unavailable",
    "a missing working directory makes the sandbox probe unavailable"
  );

  const matrix = [
    [
      result("[]", 2, "unknown option '--standalone'"),
      "unsupported",
      "unsupported-version",
    ],
    [result("[]", 2), "error", "config-error"],
    [result("{malformed"), "error", "config-error"],
    [result("{}"), "error", "config-error"],
    [{ ...result(), errorCode: "EPERM" }, "error", "probe-error"],
  ] as const;

  for (const [output, readiness, failureCategory] of matrix) {
    // eslint-disable-next-line no-await-in-loop
    const outcome = await rows(
      "opencode",
      deps(
        // eslint-disable-next-line eslint/no-shadow -- fixture-local name intentionally mirrors the outer contract.
        async (_bin, args) =>
          // eslint-disable-next-line typescript/await-thenable, typescript/return-await -- mock value is wrapped by async on return.
          await (args.includes("debug") ? output : result()),
        makeOsEnv("linux")
      )
    );

    assert.deepEqual(
      [outcome.readiness, outcome.sandbox, outcome.failureCategory],
      [readiness, "unavailable", failureCategory]
    );
  }

  for (const output of [result("", 1), { ...result(), errorCode: "ENOENT" }]) {
    // eslint-disable-next-line no-await-in-loop
    const outcome = await rows(
      "opencode",
      deps(
        // eslint-disable-next-line eslint/no-shadow -- fixture-local name intentionally mirrors the outer contract.
        async (bin, args) =>
          // eslint-disable-next-line typescript/await-thenable, typescript/return-await -- mock value is wrapped by async on return.
          await (bin === "bwrap"
            ? output
            : result(args.includes("debug") ? "[]" : undefined)),
        env
      )
    );

    assert.deepEqual(
      [outcome.sandbox, outcome.failureCategory],
      ["unavailable", "sandbox-unavailable"]
    );
  }
});

test("enforces platform budgets across queued and active timeouts", async () => {
  const platforms: PlatformId[] = [
    "agy",
    "claude",
    "codex",
    "copilot",
    "opencode",
  ];

  for (const start of [15_100, 6000]) {
    let now = 100;
    const calls: number[] = [];

    const options = deps(
      async (_bin, _args, launch) => {
        calls.push(launch.timeoutMs);

        if (calls.length <= 4) {
          await Promise.resolve();
          now = start;
        }

        return { ...result(), timedOut: true };
      },
      makeOsEnv("linux", true)
    );

    // eslint-disable-next-line no-await-in-loop
    const { probes } = await probePlatforms(
      platforms.map((name) => target(name)),
      { ...options, now: () => now }
    );

    assert.deepEqual(
      calls,
      start === 15_100
        ? [10_000, 10_000, 10_000, 10_000]
        : [10_000, 10_000, 10_000, 10_000, 9100]
    );
    assert.deepEqual(
      probes.map((row) => [row.failureCategory, row.binaryFound, row.version]),
      platforms.map(() => ["timeout", false, null])
    );
    assert.equal(defined(probes[4]).sandbox, "unverified");
  }

  let now = 0;

  const options = deps(
    async (_bin, args, launch) => {
      await Promise.resolve();

      if (args.includes("--version")) {
        now = 8000;

        return result();
      }

      assert.equal(launch.timeoutMs, 2000);

      return { ...result(), timedOut: true };
    },
    makeOsEnv("linux", true)
  );

  const row = await rows("opencode", { ...options, now: () => now });
  assert.deepEqual(
    [row.binaryFound, row.version, row.sandbox, row.failureCategory],
    [true, "1.2.3", "unverified", "timeout"]
  );
});

test("reconstructs numeric version from integers and leaks zero credentials from version or debug output", async () => {
  const secret = "AbCdEf123456";
  assert.equal(
    // eslint-disable-next-line eslint/no-await-expression-member -- direct await member access is intentional in this assertion.
    (
      await rows(
        "codex",
        // eslint-disable-next-line typescript/await-thenable, typescript/return-await -- mock value is wrapped by async on return.
        deps(async () => await result("\n\n tool v001.02.003 built"))
      )
    ).version,
    "1.2.3"
  );

  const row = await rows(
    "opencode",
    deps(
      async (_bin, args) =>
        // eslint-disable-next-line typescript/await-thenable, typescript/return-await -- mock value is wrapped by async on return.
        await result(
          args.includes("debug") ? JSON.stringify([secret]) : `1.2.3-${secret}`,
          0,
          secret
        )
    )
  );

  assert.equal(row.version, null);
  assert.equal(JSON.stringify(row).includes(secret), false);

  const source = fs.readFileSync(
    new URL(
      "../../../skills/dispatch/scripts/platforms/probe.ts",
      import.meta.url
    ),
    "utf-8"
  );

  assert.doesNotMatch(
    source,
    /node-process\.ts|opencode-runtime\.ts|\b(?:writeFile(?:Sync)?|appendFile(?:Sync)?|createWriteStream)\b/u
  );
});

test("resolves first launchable platform mode including desktop or vscode installs", async () => {
  const called: string[] = [];

  const options = deps(async (binary) => {
    await Promise.resolve();
    called.push(binary);

    return result();
  });

  defined(options.discovery).resolve = (_id: PlatformId, mode: ModeId) =>
    mode === "desktop"
      ? { status: "path", path: "desktop-binary" }
      : { status: "unlaunchable", path: "nonexec" };
  await rows("claude", options, false);
  assert.deepEqual(called, ["desktop-binary"]);
  defined(options.discovery).resolve = () => ({
    status: "unlaunchable",
    path: "nonexec",
  });
  const row = await rows("claude", options, false);
  assert.deepEqual(
    [row.binaryFound, row.failureCategory],
    [false, "not-found"]
  );
  assert.deepEqual(called, ["desktop-binary"]);
});

test("an OpenCode debug listing past its 1 MiB cap reports config-error, and one that fits stays ready", async () => {
  const listing = JSON.stringify([
    { name: "explore", description: "x".repeat(100_000) },
  ]);

  const probed = await Promise.all(
    [false, true].map(async (overflow) => {
      // The padding keeps the capped prefix valid JSON, so only the truncation flag can fail the probe.
      const stdout = overflow ? `${listing.padEnd(1024 * 1024)}!` : listing;

      const row = await rows(
        "opencode",
        deps(async (binary, args, launch) => {
          if (args.at(2) === "agents") {
            return await scriptedProbeSpawn({ stdout })(binary, args, launch);
          }

          await Promise.resolve();

          return result(args.includes("debug") ? "[]" : undefined);
        }),
        false
      );

      return [overflow, row.readiness, row.failureCategory];
    })
  );

  assert.deepEqual(probed, [
    [false, "ok", null],
    [true, "error", "config-error"],
  ]);
});
