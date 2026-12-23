import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { mock, test } from "node:test";
import { pathToFileURL } from "node:url";

import {
  isEntry,
  main as entryMain,
} from "../../../skills/dispatch/scripts/dispatch.ts";
import {
  PLATFORMS,
  sessionEnv,
} from "../../../skills/dispatch/scripts/lib/platform-registry.ts";
import {
  publishDeadCli,
  publishQuotaFailure,
  readDeadCliBreaker,
  readEmptyOutputBreaker,
  readQuotaState,
  recordEmptyOutputFailure,
} from "../../../skills/dispatch/scripts/lib/quota-store.ts";
import {
  createSessionDb,
  insertLedgerRows,
  writeDb,
} from "../../../skills/dispatch/scripts/lib/session-db.ts";
import { readManifest } from "../../../skills/dispatch/scripts/lib/session.ts";
import type { DelegateRequest } from "../../../skills/dispatch/scripts/platforms/types.ts";
import {
  H,
  emptyOutputBreakerOpen,
  quotaSnapshot,
} from "../../../skills/dispatch/scripts/policy/quota.ts";
import { main as toolkitMain } from "../../../skills/dispatch/scripts/toolkit/cli.ts";
import {
  CALL_TABLE_MAX_BYTES,
  SESSION_CONTRACTS,
  renderCallTable,
  stripGeneratedMarkers,
  TOOL_ACTIONS,
} from "../../../skills/dispatch/scripts/toolkit/contracts.ts";
import { headingSlug } from "../../../skills/dispatch/scripts/toolkit/domain/markdown-structure.ts";
import {
  appendRecords,
  currentHashes,
  foldLedger,
} from "../../../skills/dispatch/scripts/toolkit/ledger.ts";
import { SUMMARY_MAX_BYTES } from "../../../skills/dispatch/scripts/toolkit/output.ts";
import {
  KINDS,
  latest,
} from "../../../skills/dispatch/scripts/toolkit/records.ts";
import {
  defined,
  flag,
  jsonObject,
  listOf,
  narrow,
  numeric,
  optional,
  parseJson,
  readJson,
  text,
  withFields,
} from "../../helpers/guards.ts";
import {
  copyDispatchRulesSources,
  listCaptures,
  patchManifest,
  sessionFixture,
} from "./helpers/session.ts";

/** Points a fixture at a skill root with no hash manifest, since hashing the shipped skill on every session command costs more than the behaviour under test; the first test keeps the shipped root. */
const leanSkill = (f: ReturnType<typeof sessionFixture>) => {
  const skill = path.join(f.root, "skill");
  fs.mkdirSync(skill);
  copyDispatchRulesSources(skill, f.deps.skillRoot);
  f.deps.skillRoot = skill;
};

test("dispatch entry routes sessions and toolkit operations with bounded output", async () => {
  const f = sessionFixture();
  fs.mkdirSync(path.join(f.root, ".git"));
  const deps = { ...f.deps, cwd: () => f.root };

  const invoke = async (args: string[]) => {
    f.lines.length = 0;
    const exit = await entryMain(args, deps);

    return { exit, ...f.output() };
  };

  try {
    const created = await invoke([
      "session",
      "init",
      "--objective",
      "界".repeat(2000),
      "--host",
      "claude",
    ]);

    assert.equal(created.exit, 0);
    assert.equal(created.ok, true);
    assert.ok((created.path ?? "").length > 0);
    assert.match(
      readManifest(defined(created.path)).sessionId,
      /^[0-9a-f-]{36}$/u
    );
    assert.ok(Buffer.byteLength(created.summary) <= SUMMARY_MAX_BYTES);

    const active = await invoke([
      "session",
      "reactivate",
      "--session-dir",
      defined(created.path),
      "--host",
      "claude",
    ]);

    assert.equal(active.exit, 0);
    assert.equal(active.path, created.path);
    assert.ok(Buffer.byteLength(active.summary) <= SUMMARY_MAX_BYTES);

    const status = await invoke([
      "status",
      "show",
      "--session",
      defined(created.path),
    ]);

    assert.equal(status.exit, 0);
    assert.ok(
      (status.path ?? "").length > 0 && fs.existsSync(defined(status.path))
    );

    f.lines.length = 0;

    const quota = await entryMain(
      [
        "session",
        "quota-reprobe",
        "--session-dir",
        defined(created.path),
        "--platform",
        "codex",
        "--mode",
        "cli",
      ],
      deps
    );

    assert.equal(quota, 0);
    assert.deepEqual(JSON.parse(defined(f.lines[0])), {
      v: 1,
      action: "quota-reprobe",
      key: { platform: "codex", model: null, mode: "cli" },
      appliesTo: "future-waves",
    });

    for (const args of [
      ["start", "plan"],
      ["send", "--run", "x"],
      ["checkpoint"],
      [
        "session",
        "quota-reprobe",
        "--session-dir",
        defined(created.path),
        "--platform",
        "unknown",
        "--mode",
        "cli",
      ],
      ["session", "init", "--unknown", "界".repeat(2000), "--host", "claude"],
    ]) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
      const invalid = await invoke(defined(args));
      assert.equal(invalid.exit, 1);
      assert.equal(invalid.reason, "usage");
      assert.ok(Buffer.byteLength(invalid.summary) <= SUMMARY_MAX_BYTES);
    }

    const broken = await invoke([
      "session",
      "reactivate",
      "--session-dir",
      path.join(f.root, "界".repeat(2000)),
      "--host",
      "claude",
    ]);

    assert.equal(broken.exit, 2);
    assert.equal(broken.reason, "fault");
    assert.ok(Buffer.byteLength(broken.summary) <= SUMMARY_MAX_BYTES);

    const explicit = await invoke([
      "session",
      "init",
      "--objective",
      "Explicit",
      "--session-id",
      "chosen",
      "--host",
      "claude",
    ]);

    assert.equal(readManifest(defined(explicit.path)).sessionId, "chosen");

    // Quota preconditions and store faults
    const quotaArgs = [
      "session",
      "quota-reprobe",
      "--session-dir",
      defined(explicit.path),
      "--platform",
      "codex",
      "--mode",
      "cli",
    ];

    // A docs write that aborts leaves the manifest read intact, so the reprobe reaches the store and surfaces its fault.
    writeDb(defined(explicit.path), (tx) => {
      tx.exec(
        "CREATE TRIGGER fault_docs BEFORE INSERT ON docs BEGIN SELECT RAISE(ABORT, 'docs store faulted'); END"
      );
    });
    f.lines.length = 0;
    assert.equal(await entryMain(quotaArgs, deps), 2);
    const fault = f.output();
    assert.equal(fault.reason, "state-unreadable");
    assert.equal(fault.path, null);
    assert.match(fault.summary, /docs store faulted/u);
    writeDb(defined(explicit.path), (tx) => {
      tx.exec("DROP TRIGGER fault_docs");
    });

    patchManifest(defined(explicit.path), {
      repositoryRoot: "another-repository",
    });
    f.lines.length = 0;
    assert.equal(await entryMain(quotaArgs, deps), 1);
    assert.equal(f.output().reason, "usage");
  } finally {
    f.cleanup();
  }
});

test("quota-reprobe resets the dead-CLI breaker", async () => {
  const f = sessionFixture();
  fs.mkdirSync(path.join(f.root, ".git"));
  const deps = { ...f.deps, cwd: () => f.root };

  const store = {
    sessionDir: f.session,
    repositoryRoot: f.root,
    bucketWidth: H,
  };

  const target = { platform: "codex", slot: "codex[0]" };

  try {
    publishDeadCli(
      store,
      target,
      { kind: "round-failure", review: "A", round: 1, cls: "empty-output" },
      1
    );

    const exit = await entryMain(
      [
        "session",
        "quota-reprobe",
        "--session-dir",
        f.session,
        "--platform",
        "codex",
        "--mode",
        "cli",
      ],
      deps
    );

    assert.equal(exit, 0);
    assert.deepEqual(JSON.parse(defined(f.lines[0])), {
      v: 1,
      action: "quota-reprobe",
      key: { platform: "codex", model: null, mode: "cli" },
      appliesTo: "future-waves",
    });

    const newest = readDeadCliBreaker(store, target).records.at(-1);

    assert.ok(newest?.kind === "round-reset" && newest.reason === "reprobe");
  } finally {
    f.cleanup();
  }
});

const reprobeArgs = (sessionDir: string, model?: string) => [
  "session",
  "quota-reprobe",
  "--session-dir",
  sessionDir,
  "--platform",
  "codex",
  "--mode",
  "cli",
  ...(model === undefined ? [] : ["--model", model]),
];

test("quota-reprobe refuses a folder without a session manifest as usage and writes nothing", async () => {
  const f = sessionFixture({ memory: true });
  fs.mkdirSync(path.join(f.root, ".git"));
  const deps = { ...f.deps, cwd: () => f.root };

  try {
    const unowned = path.join(f.root, "unowned");
    fs.mkdirSync(unowned);

    assert.equal(await entryMain(reprobeArgs(unowned), deps), 1);
    assert.equal(f.output().reason, "usage");
    assert.deepEqual(fs.readdirSync(unowned), []);
  } finally {
    f.cleanup();
  }
});

test("quota-reprobe closes only the empty-output breaker of its platform and model", async () => {
  const f = sessionFixture();
  fs.mkdirSync(path.join(f.root, ".git"));
  const deps = { ...f.deps, cwd: () => f.root };

  const store = {
    sessionDir: f.session,
    repositoryRoot: f.root,
    bucketWidth: H,
  };

  const target = { platform: "codex", model: "m" };
  const nullModel = { platform: "codex", model: null };

  try {
    for (const breaker of [target, nullModel]) {
      recordEmptyOutputFailure(store, breaker, 1);
      recordEmptyOutputFailure(store, breaker, 1);
    }

    assert.equal(await entryMain(reprobeArgs(f.session, "m"), deps), 0);
    assert.equal(
      emptyOutputBreakerOpen(readEmptyOutputBreaker(store, target)),
      false
    );
    assert.equal(
      emptyOutputBreakerOpen(readEmptyOutputBreaker(store, nullModel)),
      true
    );
  } finally {
    f.cleanup();
  }
});

test("quota-reprobe starts a new generation, so a stored quota failure stops skipping its key", async () => {
  const f = sessionFixture();
  fs.mkdirSync(path.join(f.root, ".git"));
  const deps = { ...f.deps, cwd: () => f.root };

  const store = {
    sessionDir: f.session,
    repositoryRoot: f.root,
    bucketWidth: H,
  };

  const key = { platform: "codex", model: null, mode: "cli" } as const;
  const at = 100 * H + 100;

  const skipped = () => {
    const state = readQuotaState(store, [key], at + 2);

    return defined(
      quotaSnapshot([key], state.generations, state.observations, at + 2)
        .decisions[0]
    ).skipped;
  };

  try {
    const { generation } = defined(
      readQuotaState(store, [key], at).generations[0]
    );

    assert.equal(
      publishQuotaFailure(store, key, generation, at).published,
      true
    );
    assert.equal(skipped(), true);

    assert.equal(await entryMain(reprobeArgs(f.session), deps), 0);
    assert.deepEqual(JSON.parse(defined(f.lines[0])), {
      v: 1,
      action: "quota-reprobe",
      key,
      appliesTo: "future-waves",
    });
    assert.equal(skipped(), false);
  } finally {
    f.cleanup();
  }
});

test("session actions record the declared host, replace it and refuse a missing or unknown host", async () => {
  const f = sessionFixture();
  fs.mkdirSync(path.join(f.root, ".git"));
  leanSkill(f);
  const deps = { ...f.deps, cwd: () => f.root };

  const invoke = async (args: string[]) => {
    f.lines.length = 0;
    const exit = await entryMain(args, deps);

    return { exit, ...f.output() };
  };

  try {
    const created = await invoke([
      "session",
      "init",
      "--objective",
      "Host",
      "--session-id",
      "declared",
      "--host",
      "github-copilot",
    ]);

    assert.equal(created.exit, 0);
    assert.equal(readManifest(defined(created.path)).host, "copilot");

    const reused = await invoke([
      "session",
      "init",
      "--objective",
      "Host",
      "--session-id",
      "declared",
      "--host",
      "codex",
    ]);

    assert.equal(reused.path, created.path);
    assert.equal(readManifest(defined(created.path)).host, "codex");

    const switched = await invoke([
      "session",
      "reactivate",
      "--session-dir",
      defined(created.path),
      "--host",
      "claude",
    ]);

    assert.equal(switched.exit, 0);
    assert.equal(readManifest(defined(created.path)).host, "claude");

    const before = readManifest(defined(created.path));

    for (const args of [
      ["session", "init", "--objective", "Host", "--session-id", "declared"],
      [
        "session",
        "init",
        "--objective",
        "Host",
        "--session-id",
        "declared",
        "--host",
        "unknown-x",
      ],
      ["session", "reactivate", "--session-dir", defined(created.path)],
      [
        "session",
        "reactivate",
        "--session-dir",
        defined(created.path),
        "--host",
        "unknown-x",
      ],
    ]) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
      const refused = await invoke(args);
      assert.equal(refused.exit, 1, args.join(" "));
      assert.equal(refused.reason, "usage", args.join(" "));

      if (args.includes("unknown-x")) {
        assert.match(refused.summary, /claude, agy, copilot, opencode, codex/u);
      }
    }

    assert.deepEqual(readManifest(defined(created.path)), before);
  } finally {
    f.cleanup();
  }
});

test("ambiguous session identity exposes choices without changing retained work", async () => {
  const f = sessionFixture();

  try {
    fs.mkdirSync(path.join(f.root, ".git"));
    leanSkill(f);

    const deps = {
      ...f.deps,
      env: { CODEX_THREAD_ID: "test" },
      cwd: () => f.root,
    };

    const init = [
      "session",
      "init",
      "--objective",
      "Resume work",
      "--host",
      "codex",
    ];

    assert.equal(await entryMain(init, deps), 0);
    assert.equal(f.output().path, f.session);
    f.lines.length = 0;

    const root = path.dirname(f.session);
    const manifest = readManifest(f.session);
    const other = path.join(root, "20261022T0000Z-earlier");
    fs.mkdirSync(other);
    createSessionDb(other, {
      manifest: { ...manifest, folderName: path.basename(other) },
    });

    const retained = () => ({
      manifest: readManifest(f.session),
      records: foldLedger(f.session).records,
    });

    const before = retained();
    const entries = fs.readdirSync(root).toSorted();

    assert.equal(await entryMain(init, deps), 2);
    assert.deepEqual(fs.readdirSync(root).toSorted(), entries);
    assert.deepEqual(retained(), before);

    // oxlint-disable-next-line anti-slop/require-safety-comment-for-type-assertion -- test fixture establishes this shape before the assertion
    const failure = f.output() as ReturnType<typeof f.output> & {
      help?: string;
      candidates?: string[];
      candidateCount?: number;
      omitted?: number;
    };

    assert.equal(failure.ok, false);
    assert.equal(failure.reason, "fault");
    assert.equal(failure.path, null);
    assert.equal(failure.help, "session reactivate");
    assert.deepEqual(failure.candidates, [
      path.basename(other),
      path.basename(f.session),
    ]);
    assert.equal(failure.candidateCount, 2);
    assert.equal(failure.omitted, 0);

    f.lines.length = 0;
    const freshHost = { ...deps, env: { CODEX_THREAD_ID: "fresh" } };
    assert.equal(
      await entryMain(
        ["session", "reactivate", "--session-dir", other, "--host", "codex"],
        freshHost
      ),
      0
    );
    assert.equal(f.output().path, other);
    assert.equal(readManifest(other).sessionId, "test");
  } finally {
    f.cleanup();
  }
});

test("dispatch entry recognizes symlinked launch paths", () => {
  assert.equal(
    isEntry(
      "/linked/dispatch.ts",
      () => path.resolve("actual/dispatch.ts"),
      pathToFileURL(path.resolve("actual/dispatch.ts")).href
    ),
    true
  );
  assert.equal(
    isEntry("/other.ts", () => "/other.ts", "file:///actual/dispatch.ts"),
    false
  );
  assert.equal(
    isEntry(undefined, () => {
      throw new Error("unused");
    }),
    false
  );
});

const sessionReplyCheck = withFields({
  ok: flag,
  summary: text,
  path: text,
  reused: flag,
  hostRules: text,
  instructions: text,
  doctor: jsonObject,
});

const hostBriefFile = (session: string) =>
  path.join(session, ".state", "briefs", "host.md");

const scratchFolder = (session: string) =>
  path.join(session, ".state", "scratch");

const recoveryInstructions = (session: string) =>
  `Ground first unless earlier grounding still holds. Follow hostRules. ${hostBriefFile(session)} keeps a copy for recovery after compaction.`;

/** The printed rules and the recovery copy hold one text, and the diagnostics rules reach both only when diagnostics are enabled. */
const assertHostRulesCopy = (
  rules: string,
  file: string,
  diagnostics: boolean
) => {
  assert.equal(
    fs.readFileSync(file, "utf-8"),
    `# Host brief

${rules}`
  );
  assert.equal(/retro\.json/u.test(rules), diagnostics);
  assert.equal(/diagnostics/iu.test(rules), diagnostics);
};

/** A session fixture whose skill root holds the config and dispatch-rules sources a host brief renders from. */
const hostBriefFixture = (hostOs: NodeJS.Platform) => {
  const f = sessionFixture();
  fs.mkdirSync(path.join(f.root, ".git"));
  const skill = path.join(f.root, "skill");
  fs.mkdirSync(skill);
  copyDispatchRulesSources(skill, f.deps.skillRoot);

  const deps = { ...f.deps, skillRoot: skill, hostOs, cwd: () => f.root };

  const setDiagnostics = (diagnostics: boolean) => {
    fs.writeFileSync(
      path.join(skill, "config.jsonc"),
      JSON.stringify({
        diagnostics,
        reasoning: {
          claude: { targets: [{ low: { model: "reader" } }] },
          codex: { targets: [{ low: { model: "reader" } }] },
        },
        utility: {
          claude: { model: "u-claude", "context-limit": 200_000 },
          codex: { model: "u-codex", "context-limit": 200_000 },
        },
        coding: {
          claude: { medium: { model: "w-claude" } },
          codex: { medium: { model: "w-codex" } },
        },
      })
    );
  };

  setDiagnostics(false);

  const run = async (args: string[], exit = 0) => {
    f.lines.length = 0;
    assert.equal(await entryMain(["session", ...args], deps), exit);

    return f.output();
  };

  const reply = async (args: string[]) => {
    await run(args);

    return parseJson(defined(f.lines[0]), sessionReplyCheck);
  };

  return { f, skill, setDiagnostics, run, reply };
};

const checkHostBriefOnInit = async (hostOs: NodeJS.Platform) => {
  const windows = hostOs === "win32";
  const h = hostBriefFixture(hostOs);

  try {
    const init = ["init", "--objective", "host-brief", "--session-id", "hb"];
    const created = await h.reply([...init, "--host", "claude"]);
    const file = hostBriefFile(created.path);

    assert.equal(created.instructions, recoveryInstructions(created.path));

    const rules = created.hostRules;

    assert.ok(rules.includes("## Launch"), "template launch rules");
    assert.ok(rules.includes("## Claude Code"), "host file section");
    assert.equal(rules.includes("PowerShell 5.1"), windows, hostOs);
    assertHostRulesCopy(rules, file, false);
    assert.deepEqual(fs.readdirSync(path.dirname(file)), ["host.md"]);
    assert.deepEqual(fs.readdirSync(scratchFolder(created.path)), []);

    // A retried init reuses the session and rewrites the brief, now with the diagnostics rules.
    fs.writeFileSync(file, "stale");
    h.setDiagnostics(true);
    const again = await h.reply([...init, "--host", "claude"]);

    assert.equal(again.reused, true);
    assert.equal(again.path, created.path);
    assert.equal(again.instructions, recoveryInstructions(created.path));
    assert.ok(again.hostRules.startsWith(rules), "diagnostics rules follow");
    assertHostRulesCopy(again.hostRules, file, true);
  } finally {
    h.f.cleanup();
  }
};

test("session init writes the host brief", async () => {
  await checkHostBriefOnInit("win32");
  await checkHostBriefOnInit("linux");
});

const idOriginCheck = withFields({
  path: text,
  sessionIdSource: optional(text),
  warning: optional(text),
});

test("session init reports where the session id came from", async () => {
  const f = sessionFixture();
  fs.mkdirSync(path.join(f.root, ".git"));
  leanSkill(f);

  const session = async (args: string[], env: Record<string, string> = {}) => {
    f.lines.length = 0;
    f.deps.env = env;

    assert.equal(
      await entryMain(["session", ...args, "--host", "claude"], {
        ...f.deps,
        cwd: () => f.root,
      }),
      0
    );

    return parseJson(defined(f.lines[0]), idOriginCheck);
  };

  const init = ["init", "--objective", "origin"];

  try {
    const flagged = await session([...init, "--session-id", "chosen"]);

    assert.equal(flagged.sessionIdSource, "env");
    assert.equal(flagged.warning, undefined);

    const hosted = await session(init, { DISPATCH_CHAT_ID: "chat-1" });

    assert.equal(hosted.sessionIdSource, "env");
    assert.equal(hosted.warning, undefined);

    const generated = await session(init);

    assert.equal(generated.sessionIdSource, "generated");
    assert.match(defined(generated.warning), /--session-id/u);

    const reactivated = await session([
      "reactivate",
      "--session-dir",
      generated.path,
    ]);

    assert.equal(reactivated.sessionIdSource, undefined);
    assert.equal(reactivated.warning, undefined);
  } finally {
    f.cleanup();
  }
});

test("session init on each host finds its earlier session through the host's own session variable", async () => {
  for (const host of PLATFORMS) {
    const f = sessionFixture();

    try {
      fs.mkdirSync(path.join(f.root, ".git"));
      leanSkill(f);

      const init = async (env: Record<string, string>) => {
        f.lines.length = 0;

        assert.equal(
          // oxlint-disable-next-line eslint/no-await-in-loop -- each run reads the output of the one before it
          await entryMain(
            ["session", "init", "--objective", "origin", "--host", host],
            { ...f.deps, env, cwd: () => f.root }
          ),
          0
        );

        return parseJson(defined(f.lines[0]), idOriginCheck);
      };

      // A terminal of another host leaves its own variable behind.
      const foreign = PLATFORMS.filter((id) => id !== host).map(
        (id) => [defined(sessionEnv(id)[0]), "foreign"] as const
      );

      const env = {
        ...Object.fromEntries(foreign),
        [defined(sessionEnv(host)[0])]: `chat-${host}`,
      };

      // oxlint-disable-next-line eslint/no-await-in-loop -- one host at a time shares no state
      const first = await init(env);
      // oxlint-disable-next-line eslint/no-await-in-loop -- one host at a time shares no state
      const second = await init(env);

      assert.equal(first.sessionIdSource, "env", host);
      assert.equal(readManifest(first.path).sessionId, `chat-${host}`);
      assert.equal(second.path, first.path, host);
    } finally {
      f.cleanup();
    }
  }
});

const checkHostBriefOnReactivate = async (hostOs: NodeJS.Platform) => {
  const windows = hostOs === "win32";
  const h = hostBriefFixture(hostOs);

  try {
    const created = await h.reply([
      "init",
      "--objective",
      "hb",
      "--host",
      "claude",
    ]);

    const file = hostBriefFile(created.path);
    const reactivate = ["reactivate", "--session-dir", created.path];

    // A session folder with no `.state/briefs` gets the directory and the brief.
    fs.rmSync(path.dirname(file), { recursive: true });
    h.setDiagnostics(true);

    const active = await h.reply([...reactivate, "--host", "claude"]);

    assert.equal(active.instructions, recoveryInstructions(active.path));

    const rules = active.hostRules;

    assert.ok(rules.includes("## Claude Code"), "host file section");
    assert.equal(rules.includes("PowerShell 5.1"), windows, hostOs);
    assertHostRulesCopy(rules, file, true);

    fs.writeFileSync(file, "stale");
    const rewritten = await h.reply([...reactivate, "--host", "claude"]);

    assert.equal(rewritten.hostRules, rules);
    assertHostRulesCopy(rules, file, true);
    assert.deepEqual(fs.readdirSync(path.dirname(file)), ["host.md"]);
  } finally {
    h.f.cleanup();
  }
};

test("session reactivate rewrites the host brief", async () => {
  await checkHostBriefOnReactivate("win32");
  await checkHostBriefOnReactivate("linux");
});

test("session commands fail closed when the host brief cannot render or write", async () => {
  const h = hostBriefFixture("linux");

  try {
    const sessions = path.join(h.f.root, ".scratch", "dispatch-skills");
    const codexFile = path.join(h.skill, "references", "hosts", "codex.md");
    const codexSource = fs.readFileSync(codexFile, "utf-8");
    const init = ["init", "--objective", "hb", "--session-id", "hb"];

    // A render fault returns before `recordHost`; the retried init reuses the session.
    fs.rmSync(codexFile);
    const failedInit = await h.run([...init, "--host", "codex"], 2);

    assert.equal(failedInit.ok, false);
    assert.match(failedInit.summary, /codex\.md/u);
    assert.ok(!("instructions" in failedInit));
    assert.ok(!("hostRules" in failedInit));

    const folder = fs
      .readdirSync(sessions)
      .find((name) => name !== path.basename(h.f.session));

    const session = path.join(sessions, defined(folder));

    assert.equal(readManifest(session).host, undefined);
    assert.ok(!fs.existsSync(hostBriefFile(session)));

    fs.writeFileSync(codexFile, codexSource);
    const retried = await h.reply([...init, "--host", "codex"]);

    assert.equal(retried.reused, true);
    assert.equal(retried.path, session);
    assert.equal(readManifest(session).host, "codex");

    // A render fault on reactivate keeps the recorded host.
    fs.rmSync(codexFile);

    const failedReactivate = await h.run(
      ["reactivate", "--session-dir", session, "--host", "codex"],
      2
    );

    assert.equal(failedReactivate.ok, false);
    fs.writeFileSync(codexFile, codexSource);
    assert.equal(readManifest(session).host, "codex");

    // With diagnostics on, a missing `diagnostics.md` is a render fault too; with them off the file is never read.
    const diagnosticsFile = path.join(h.skill, "references", "diagnostics.md");
    const diagnosticsSource = fs.readFileSync(diagnosticsFile, "utf-8");

    fs.rmSync(diagnosticsFile);
    h.setDiagnostics(true);

    const failedDiagnostics = await h.run(
      ["reactivate", "--session-dir", session, "--host", "codex"],
      2
    );

    assert.equal(failedDiagnostics.ok, false);
    assert.match(failedDiagnostics.summary, /diagnostics\.md/u);
    assert.ok(!("instructions" in failedDiagnostics));
    assert.ok(!("hostRules" in failedDiagnostics));

    h.setDiagnostics(false);
    await h.reply(["reactivate", "--session-dir", session, "--host", "codex"]);
    fs.writeFileSync(diagnosticsFile, diagnosticsSource);

    // A write fault after `recordHost` names the brief, returns no instructions and leaves no temp file; a reactivate retry rewrites it.
    const briefFile = hostBriefFile(session);
    fs.rmSync(path.dirname(briefFile), { recursive: true });
    const rename = fs.renameSync;

    const failing = mock.method(
      fs,
      "renameSync",
      (from: fs.PathLike, to: fs.PathLike) => {
        if (to === briefFile) {
          throw Object.assign(new Error("EIO: rename failed"), { code: "EIO" });
        }

        rename(from, to);
      }
    );

    try {
      const failedWrite = await h.run(
        ["reactivate", "--session-dir", session, "--host", "claude"],
        2
      );

      assert.equal(failedWrite.ok, false);
      assert.ok(failedWrite.summary.includes(briefFile), failedWrite.summary);
      assert.ok(!("instructions" in failedWrite));
      assert.ok(!("hostRules" in failedWrite));
      assert.equal(readManifest(session).host, "claude");
      assert.deepEqual(fs.readdirSync(path.dirname(briefFile)), []);
    } finally {
      failing.mock.restore();
    }

    const rewritten = await h.reply([
      "reactivate",
      "--session-dir",
      session,
      "--host",
      "claude",
    ]);

    assert.equal(rewritten.instructions, recoveryInstructions(session));
    assert.ok(rewritten.hostRules.includes("## Claude Code"));
    assertHostRulesCopy(rewritten.hostRules, briefFile, false);
  } finally {
    h.f.cleanup();
  }
});

test("session commands embed the host doctor and print host rules and name the host brief as a recovery copy", async () => {
  const f = sessionFixture();

  try {
    fs.mkdirSync(path.join(f.root, ".git"));
    const skill = path.join(f.root, "skill");
    fs.mkdirSync(skill);
    copyDispatchRulesSources(skill, f.deps.skillRoot);

    const deps = {
      ...f.deps,
      skillRoot: skill,
      hostOs: "linux" as const,
      cwd: () => f.root,
    };

    const writeConfig = (diagnostics: boolean) => {
      fs.writeFileSync(
        path.join(skill, "config.jsonc"),
        JSON.stringify({
          diagnostics,
          reasoning: {
            codex: { targets: [{ low: { model: "reader" } }] },
          },
          utility: {
            claude: { model: "u-claude", "context-limit": 200_000 },
          },
          coding: { claude: { medium: { model: "w-claude" } } },
        })
      );
    };

    const session = async (args: string[]) => {
      f.lines.length = 0;
      assert.equal(await entryMain(["session", ...args], deps), 0);

      return parseJson(defined(f.lines[0]), sessionReplyCheck);
    };

    writeConfig(false);

    const created = await session([
      "init",
      "--objective",
      "doctor-embed",
      "--host",
      "claude",
    ]);

    assert.equal(created.ok, true);
    assert.equal(created.reused, false);
    assert.equal(created.summary, "Session init complete");
    assert.equal(created.instructions, recoveryInstructions(created.path));
    assert.deepEqual(Object.keys(created.doctor), [
      "ok",
      "host",
      "integrity",
      "ledger",
      "config",
      "level",
      "coding",
      "utility",
      "sandboxRemoved",
      "writeConcurrency",
      "reasoning",
    ]);
    assert.deepEqual(
      [created.doctor["ok"], created.doctor["host"], created.doctor["ledger"]],
      [true, { platform: "claude", source: "declared" }, { status: "ok" }]
    );
    assert.deepEqual(created.doctor["coding"], {
      claude: {
        models: ["w-claude"],
        effort: null,
        launchAs: "launch: model w-claude, no effort set",
      },
    });

    writeConfig(true);
    const reactivate = ["reactivate", "--session-dir", created.path];
    const active = await session([...reactivate, "--host", "claude"]);

    assert.equal(active.path, created.path);
    assert.equal(active.summary, "Session reactivate complete");
    assert.equal(active.instructions, recoveryInstructions(active.path));
  } finally {
    f.cleanup();
  }
});

/** `stdout` with each raw, JSON-escaped and forward-slash form of the path `value` replaced by `token`. */
const maskPath = (stdout: string, value: string, token: string) => {
  let masked = stdout;

  for (const form of [
    value,
    JSON.stringify(value).slice(1, -1),
    value.replaceAll("\\", "/"),
  ]) {
    masked = masked.replaceAll(form, token);
  }

  return masked;
};

// NOTE: the baseline is the `session init` stdout size at commit 86443f2a, measured with session and root paths masked and JSON-escaped backslash pairs read as `/`, so it holds on every OS.
const COLD_START_BASELINE = 6431;

test("session init stdout stays below the pre-enhancement cold-start size", async () => {
  const f = sessionFixture();

  try {
    fs.mkdirSync(path.join(f.root, ".git"));
    const skill = path.join(f.root, "skill");
    fs.mkdirSync(skill);
    copyDispatchRulesSources(skill, f.deps.skillRoot);

    fs.writeFileSync(
      path.join(skill, "config.jsonc"),
      JSON.stringify({
        diagnostics: false,
        utility: { claude: { model: "u-claude", "context-limit": 200_000 } },
        coding: {
          claude: {
            low: { model: "w1" },
            medium: { model: "w2" },
            high: { model: "w3" },
            xhigh: { model: "w4" },
            max: { model: "w5" },
          },
        },
        reasoning: { claude: { targets: [{ low: { model: "r" } }] } },
      })
    );

    const deps = {
      ...f.deps,
      skillRoot: skill,
      hostOs: "linux" as const,
      cwd: () => f.root,
    };

    assert.equal(
      await entryMain(
        ["session", "init", "--objective", "cold-start", "--host", "claude"],
        deps
      ),
      0
    );

    const stdout = defined(f.lines[0]);
    const { path: session } = parseJson(stdout, sessionReplyCheck);

    const root = path.resolve(session, "..", "..", "..");

    const masked = maskPath(
      maskPath(maskPath(stdout, session, "<SESSION>"), root, "<ROOT>"),
      f.root,
      "<ROOT>"
    ).replaceAll("\\\\", "/");

    assert.ok(!masked.includes(".scratch"), masked);
    assert.ok(
      Buffer.byteLength(masked) < COLD_START_BASELINE,
      `cold-start stdout is ${Buffer.byteLength(masked)} B`
    );
  } finally {
    f.cleanup();
  }
});

test("session commands return the path when the doctor finds a corrupt ledger or an unreadable config", async () => {
  const f = sessionFixture();

  try {
    fs.mkdirSync(path.join(f.root, ".git"));
    const skill = path.join(f.root, "skill");
    fs.mkdirSync(skill);
    copyDispatchRulesSources(skill, f.deps.skillRoot);

    const deps = {
      ...f.deps,
      skillRoot: skill,
      hostOs: "linux" as const,
      cwd: () => f.root,
    };

    fs.writeFileSync(
      path.join(skill, "config.jsonc"),
      JSON.stringify({
        reasoning: {
          codex: { targets: [{ low: { model: "reader" } }] },
        },
        utility: {
          codex: { model: "u-codex", "context-limit": 200_000 },
        },
        coding: { codex: { low: { model: "w-codex" } } },
      })
    );

    const session = async (args: string[]) => {
      f.lines.length = 0;
      assert.equal(await entryMain(["session", ...args], deps), 0);

      return parseJson(defined(f.lines[0]), sessionReplyCheck);
    };

    const created = await session([
      "init",
      "--objective",
      "doctor-faults",
      "--host",
      "codex",
    ]);

    const reactivate = [
      "reactivate",
      "--session-dir",
      created.path,
      "--host",
      "codex",
    ];

    const corruptSeq = foldLedger(created.path).lastSeq + 1;

    writeDb(created.path, (tx) => {
      insertLedgerRows(tx, [
        {
          seq: corruptSeq,
          kind: "not-a-ledger-kind",
          key: "corrupt",
          by: "test",
          at: "2026-12-11T00:00:00.000Z",
        },
      ]);
    });
    const corrupt = await session(reactivate);

    assert.deepEqual(
      [corrupt.ok, corrupt.path, corrupt.summary],
      [true, created.path, "Session reactivate complete; doctor ledger-corrupt"]
    );
    assert.deepEqual(
      [corrupt.doctor["ok"], corrupt.doctor["reason"], corrupt.doctor["level"]],
      [false, "ledger-corrupt", "medium"]
    );
    assert.deepEqual(corrupt.doctor["ledger"], {
      status: "fault",
      error: `invalid record at seq ${corruptSeq}, kind not-a-ledger-kind: record.kind is invalid; expected one of ${KINDS.join(", ")}`,
    });
    assert.deepEqual(
      Object.keys(narrow(corrupt.doctor["coding"], jsonObject)),
      ["codex"]
    );
    assert.deepEqual(
      Object.keys(narrow(corrupt.doctor["utility"], jsonObject)),
      ["codex"]
    );

    // A config read fault is a doctor finding that names the faulty file; the corrupt ledger still ranks first.
    const read = fs.readFileSync;
    const localConfig = path.join(skill, "config.local.jsonc");

    const failing = mock.method(
      fs,
      "readFileSync",
      (file: fs.PathOrFileDescriptor, options?: never) => {
        if (file === localConfig) {
          throw new Error("EIO: config lookup failed");
        }

        return read(file, options);
      }
    );

    try {
      const fallback = await session(reactivate);

      assert.deepEqual(
        [fallback.ok, fallback.path, fallback.summary],
        [
          true,
          created.path,
          "Session reactivate complete; doctor ledger-corrupt",
        ]
      );
      assert.deepEqual(
        [
          fallback.doctor["ok"],
          fallback.doctor["reason"],
          fallback.doctor["config"],
        ],
        [
          false,
          "ledger-corrupt",
          {
            path: localConfig,
            problems: ["EIO: config lookup failed"],
            warnings: [],
          },
        ]
      );
      assert.equal(fallback.instructions, recoveryInstructions(created.path));
    } finally {
      failing.mock.restore();
    }
  } finally {
    f.cleanup();
  }
});

test("disabled diagnostics add neither lifecycle collection requests nor capture artifacts for OpenCode", async () => {
  const f = sessionFixture({ memory: true });

  try {
    const skill = path.join(f.root, "skill");
    fs.mkdirSync(skill);
    fs.writeFileSync(
      path.join(skill, "config.jsonc"),
      JSON.stringify({ diagnostics: false })
    );
    f.deps.skillRoot = skill;
    const requests: DelegateRequest[] = [];
    // eslint-disable-next-line typescript/promise-function-async -- mock returns a Promise; async would require a no-op await
    f.deps.delegate = (platform, request, mode) => {
      requests.push(request);

      return Promise.resolve({
        outcome: {
          status: "ok",
          text: "answer",
          sessionId: null,
        },
        invocations: [
          {
            platform,
            model: null,
            mode,
            effort: null,
            launched: true,
            outcome: "ok",
          },
        ],
      });
    };

    f.deps.handler = async ({ deps }) => {
      await deps.delegate(
        "opencode",
        {
          promptPath: path.join(f.session, "logs", "opencode[0].prompt.md"),
          model: null,
          effort: null,
          sandbox: true,
          schemaPath: null,
          resume: null,
          cwd: f.root,
          timeoutMs: 1000,
          outputCapBytes: 1024,
          attachments: [],
          logPath: path.join(f.session, "logs", "opencode[0].log"),
          briefPath: path.join(f.session, "logs", "opencode[0].brief.md"),
        },
        "cli"
      );

      return { ok: true, exit: 0, summary: "done", value: null };
    };

    assert.equal(
      await toolkitMain(
        ["delegate", "run", "--session", f.session, "--host", "opencode"],
        f.deps
      ),
      0
    );
    assert.deepEqual(
      requests.map((r) => [r.collectUsage, r.collectLifecycle]),
      [[undefined, undefined]]
    );
    assert.deepEqual(listCaptures(f.session), []);
  } finally {
    f.cleanup();
  }
});

// SECTION: help command and session refusal pointer
const toolkitText = stripGeneratedMarkers(
  fs.readFileSync(
    path.resolve("skills/dispatch/references/toolkit.md"),
    "utf-8"
  )
).replaceAll("\r\n", "\n");

const sectionOf = (heading: string) => {
  const escaped = heading.replaceAll(/[.*+?^${}()|[\]\\]/gu, String.raw`\$&`);
  const match = new RegExp(`^(#{2,3}) ${escaped}$`, "mu").exec(toolkitText);

  if (!match) {
    throw new Error(`Missing toolkit heading: ${heading}`);
  }

  return `${defined(
    toolkitText
      .slice(match.index)
      .split(new RegExp(`\\n#{1,${defined(match[1]).length}} `, "u"))[0]
  ).trimEnd()}\n`;
};

const markdownFiles = (dir: string): string[] =>
  fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    if (entry.isDirectory()) {
      return markdownFiles(path.join(dir, entry.name));
    }

    return entry.name.endsWith(".md") ? [path.join(dir, entry.name)] : [];
  });

test("help prints exactly one section for each action, record kind, session command and the call table", async () => {
  const f = sessionFixture();

  try {
    const headings = [...toolkitText.matchAll(/^### (?<g1>.+)$/gmu)].map((m) =>
      defined(m[1])
    );

    assert.ok(headings.length >= 43);

    for (const heading of [
      ...TOOL_ACTIONS,
      ...KINDS,
      ...Object.keys(SESSION_CONTRACTS).map((action) => `session ${action}`),
      "call table",
    ]) {
      f.lines.length = 0;
      assert.equal(
        // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
        await entryMain(["help", ...heading.split(" ")], f.deps),
        0,
        heading
      );
      assert.equal(f.lines.length, 1);
      assert.doesNotMatch(defined(f.lines[0]), /<!-- (?:END )?GENERATED:/u);
      assert.equal(
        f.lines[0],
        heading === "call table" ? renderCallTable() : sectionOf(heading),
        heading
      );

      if (heading === "call table") {
        assert.ok(
          Buffer.byteLength(f.lines[0], "utf-8") <= CALL_TABLE_MAX_BYTES
        );
      }
    }
  } finally {
    f.cleanup();
  }
});

test("help prints each toolkit section linked from skill prose and nested subsections of a level-2 section", async () => {
  const headingsByAnchor = new Map(
    [...toolkitText.matchAll(/^(?<g2>#{2,3}) (?<g3>.+)$/gmu)].map((m) => [
      headingSlug(defined(m[2])),
      defined(m[2]),
    ])
  );

  const anchors = new Set<string>();

  for (const file of [
    path.resolve("skills/dispatch/SKILL.md"),
    ...markdownFiles(path.resolve("skills/dispatch/references")),
  ]) {
    for (const match of fs
      .readFileSync(file, "utf-8")
      .matchAll(/toolkit\.md#(?<g4>[a-z0-9-]+)/giu)) {
      anchors.add(defined(match[1]));
    }
  }

  assert.ok(anchors.size > 0);
  assert.ok(anchors.has("session-commands"));
  const f = sessionFixture();

  try {
    for (const anchor of anchors) {
      const heading = headingsByAnchor.get(anchor);
      assert.ok((heading ?? "").length > 0, anchor);
      f.lines.length = 0;
      assert.equal(
        // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
        await entryMain(["help", ...defined(heading).split(" ")], f.deps),
        0,
        anchor
      );
      assert.equal(f.lines.length, 1);
      assert.equal(f.lines[0], sectionOf(defined(heading)), anchor);

      if (anchor === "session-commands") {
        for (const sub of Object.keys(SESSION_CONTRACTS).map(
          (action) => `### session ${action}`
        )) {
          assert.ok(f.lines[0].includes(sub), sub);
        }
      }
    }
  } finally {
    f.cleanup();
  }
});

test("help resolves headings regardless of letter case and trailing flags", async () => {
  const f = sessionFixture();

  try {
    const cases: [string[], string][] = [
      [["native-slot", "replies"], "Native-slot replies"],
      [["LEDGER", "APPEND"], "ledger append"],
      [["ledger", "append", "--session", "x"], "ledger append"],
      [["native-slot", "replies", "--json"], "Native-slot replies"],
    ];

    for (const [args, heading] of cases) {
      f.lines.length = 0;
      assert.equal(
        // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
        await entryMain(["help", ...args], f.deps),
        0,
        args.join(" ")
      );
      assert.equal(f.lines.length, 1);
      assert.equal(f.lines[0], sectionOf(heading), args.join(" "));
    }
  } finally {
    f.cleanup();
  }
});

test("help worktree land names the out-of-scope recovery", async () => {
  const f = sessionFixture();

  try {
    assert.equal(await entryMain(["help", "worktree", "land"], f.deps), 0);
    assert.match(
      f.lines[0] ?? "",
      /out-of-scope[^\n]*lint run --edit[^\n]*--ack-stale/u
    );
  } finally {
    f.cleanup();
  }
});

test("help refuses an unknown or empty heading with the valid headings inside the summary cap", async () => {
  const f = sessionFixture();

  try {
    for (const args of [
      ["help"],
      ["help", "no", "such", "heading"],
      ["help", "Toolkit", "CLI", "contract"],
    ]) {
      f.lines.length = 0;
      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
      assert.equal(await entryMain(args, f.deps), 1);
      const out = f.output();
      assert.equal(out.ok, false);
      assert.equal(out.reason, "usage");
      assert.equal(out.path, null);
      assert.ok(Buffer.byteLength(out.summary) <= SUMMARY_MAX_BYTES);
      assert.match(
        out.summary,
        /Index, call table, Tool actions.*Native-slot replies, Session commands.*session quota-reprobe/u
      );
    }
  } finally {
    f.cleanup();
  }
});

test("help refuses an unreadable toolkit contract as a fault", async () => {
  const f = sessionFixture();

  try {
    assert.equal(
      await entryMain(["help", "doctor", "run"], {
        ...f.deps,
        skillRoot: path.join(f.root, "missing"),
      }),
      2
    );
    const out = f.output();
    assert.equal(out.reason, "fault");
    assert.equal(out.path, null);
  } finally {
    f.cleanup();
  }
});

test("session refusals name the section to read", async () => {
  const f = sessionFixture();
  fs.mkdirSync(path.join(f.root, ".git"));
  leanSkill(f);
  const deps = { ...f.deps, cwd: () => f.root };

  try {
    const cases: [string[], number, string][] = [
      [
        ["session", "init", "--unknown", "x", "--host", "claude"],
        1,
        "session init",
      ],
      [
        [
          "session",
          "reactivate",
          "--session-dir",
          path.join(f.root, "missing"),
          "--host",
          "claude",
        ],
        2,
        "session reactivate",
      ],
      [
        [
          "session",
          "quota-reprobe",
          "--session-dir",
          f.session,
          "--platform",
          "unknown",
          "--mode",
          "cli",
        ],
        1,
        "session quota-reprobe",
      ],
      [["session", "bogus"], 1, "call table"],
    ];

    for (const [args, exit, help] of cases) {
      f.lines.length = 0;
      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
      assert.equal(await entryMain(args, deps), exit, args.join(" "));
      assert.equal(
        narrow(f.output(), withFields({ help: optional(text) })).help,
        help,
        args.join(" ")
      );
    }

    f.lines.length = 0;
    assert.equal(
      await entryMain(
        ["session", "init", "--objective", "ok", "--host", "claude"],
        deps
      ),
      0
    );
    assert.equal("help" in f.output(), false);
  } finally {
    f.cleanup();
  }
});

const sessionListCheck = withFields({
  ok: flag,
  sessions: listOf(
    withFields({
      folderName: text,
      objective: optional(text),
      host: optional(text),
      status: optional(withFields({ reason: text })),
    })
  ),
});

test("session init stores the objective, session list reports it and a bad limit is a usage refusal", async () => {
  const f = sessionFixture();
  fs.mkdirSync(path.join(f.root, ".git"));
  leanSkill(f);
  const deps = { ...f.deps, cwd: () => f.root };

  const run = async (args: string[], exit = 0) => {
    f.lines.length = 0;
    assert.equal(await entryMain(["session", ...args], deps), exit);

    return f.output();
  };

  try {
    const init = await run([
      "init",
      "--objective",
      "Ship the importer",
      "--session-id",
      "design-1",
      "--host",
      "claude",
    ]);

    assert.equal(
      readManifest(defined(init.path)).objective,
      "Ship the importer"
    );

    f.lines.length = 0;
    assert.equal(await entryMain(["session", "list", "--limit", "1"], deps), 0);

    const listed = parseJson(defined(f.lines[0]), sessionListCheck);
    assert.equal(listed.ok, true);
    assert.deepEqual(
      listed.sessions.map((row) => [
        row.objective,
        row.host,
        row.status?.reason,
      ]),
      [["Ship the importer", "claude", "plan-pending"]]
    );

    const refused = await run(["list", "--limit", "0"], 1);
    assert.equal(refused.reason, "usage");
  } finally {
    f.cleanup();
  }
});

const seed = (design: string) => [
  "seed-increment",
  "--design-session",
  design,
  "--increment",
  "I01",
  "--host",
  "claude",
];

test("session seed-increment names its refusal reason through the entry", async () => {
  const f = sessionFixture();
  fs.mkdirSync(path.join(f.root, ".git"));
  leanSkill(f);
  fs.writeFileSync(path.join(f.root, "mission.spec.md"), "mission");
  fs.writeFileSync(path.join(f.root, "work.design.md"), "design");
  const deps = { ...f.deps, cwd: () => f.root };

  const run = async (args: string[], exit: number) => {
    f.lines.length = 0;
    assert.equal(await entryMain(["session", ...args], deps), exit);

    return f.output();
  };

  try {
    const init = await run(
      [
        "init",
        "--objective",
        "Design",
        "--session-id",
        "d",
        "--host",
        "claude",
      ],
      0
    );

    const design = defined(init.path);

    const append = async (record: Parameters<typeof appendRecords>[1]) =>
      await appendRecords(design, record, f.deps);

    const early = await run(seed(design), 1);
    assert.equal(early.reason, "usage");

    await append({
      kind: "bind",
      key: "bind",
      by: "tool",
      data: { spec: "mission.spec.md", design: "work.design.md" },
    });
    await append({
      kind: "level",
      key: "level",
      by: "orchestrator",
      data: { level: "medium" },
    });
    await append({
      kind: "confirm",
      key: "confirm",
      by: "user",
      quote: "confirmed",
      data: {
        spec: defined(
          currentHashes(f.root, latest(foldLedger(design), "bind")).spec
        ),
      },
    });

    const refused = await run(seed(design), 1);
    assert.equal(refused.reason, "design-approval-pending");
    assert.equal(refused.ok, false);
  } finally {
    f.cleanup();
  }
});

// A design with I01 ready and I02 waiting on it.
const TWO_INCREMENT_DESIGN = [
  "# Importer design",
  "",
  `> **Parent:** \`mission.spec.md\` · sha256:${"a".repeat(64)}`,
  "> **Decide:** none",
  "> **Risk:** med — touches ingestion",
  "> **Increments:** 2",
  "",
  "## At a Glance",
  "- Stage the importer.",
  "",
  "## Approach",
  "REQ-1 strategy",
  "",
  "## Architecture & Boundaries",
  "How.",
  "",
  "## Alternatives & Decisions",
  "Chosen.",
  "",
  "## Risks, Security & Operations",
  "Risks.",
  "",
  "## Increment Dependency Graph",
  "| ID | Summary | Prerequisites | Paths |",
  "| --- | --- | --- | --- |",
  "| I01 | Step I01 | none | src/i01.ts |",
  "| I02 | Step I02 | I01 | src/i02.ts |",
  "",
  "## Increment Details",
  ...["I01", "I02"].flatMap((id) => [
    `### ${id} Step`,
    `- ${id} behaviour is implemented.`,
    "<details>",
    "<summary>Increment contract</summary>",
    "",
    `- Scope: src/${id.toLowerCase()}.ts`,
    "- Non-scope: other modules",
    `- Affected contracts: \`${id} contract\``,
    `- Validation: node --test ${id}`,
    `- Rollback boundary: revert \`${id} contract\``,
    "- Parallel with: all",
    "- Conflicts with: none",
    "</details>",
    "",
  ]),
  "## Final Integration",
  "Run everything.",
  "",
  "## Review Findings & Resolutions",
  "*No reviews conducted yet.*",
  "",
].join("\n");

test("status show --resume on a design session lists the ready increment, then reports it active once session seed-increment seeds it", async () => {
  const f = sessionFixture();
  fs.mkdirSync(path.join(f.root, ".git"));
  leanSkill(f);
  fs.writeFileSync(path.join(f.root, "mission.spec.md"), "mission");
  fs.writeFileSync(path.join(f.root, "work.design.md"), TWO_INCREMENT_DESIGN);
  const deps = { ...f.deps, cwd: () => f.root };

  const run = async (args: string[]) => {
    f.lines.length = 0;
    const exit = await entryMain(args, deps);
    assert.equal(exit, 0, f.lines.join(""));

    return f.output();
  };

  try {
    const opened = await run([
      "session",
      "init",
      "--objective",
      "Design the importer",
      "--session-id",
      "design-1",
      "--host",
      "claude",
    ]);

    const design = defined(opened.path);

    const append = async (record: Parameters<typeof appendRecords>[1]) =>
      await appendRecords(design, record, f.deps);

    await append({
      kind: "bind",
      key: "bind",
      by: "tool",
      data: { spec: "mission.spec.md", design: "work.design.md" },
    });
    await append({
      kind: "level",
      key: "level",
      by: "orchestrator",
      data: { level: "medium" },
    });

    const hashes = currentHashes(f.root, latest(foldLedger(design), "bind"));

    await append({
      kind: "confirm",
      key: "confirm",
      by: "user",
      quote: "confirmed",
      data: { spec: defined(hashes.spec) },
    });
    await append({
      kind: "approval",
      key: "approval",
      by: "user",
      quote: "approved",
      data: { spec: defined(hashes.spec), design: defined(hashes.design) },
    });

    const resumed = async () => {
      const shown = await run([
        "status",
        "show",
        "--resume",
        "--session",
        design,
      ]);

      return readJson(defined(shown.path), jsonObject);
    };

    assert.deepEqual(await resumed(), {
      next: "continue",
      reason: "increment-ready",
      action: "session seed-increment",
      increments: [
        {
          id: "I01",
          state: "ready",
          action:
            "session seed-increment --design-session <session> --increment I01 --host <platform> --brief",
        },
      ],
    });

    await run(["session", ...seed(design)]);

    assert.deepEqual(await resumed(), {
      next: "inspect",
      reason: "increment-active",
      action: "session seed-increment",
      increments: [
        {
          id: "I01",
          state: "seeded",
          action:
            "session seed-increment --design-session <session> --increment I01 --host <platform> --brief",
        },
      ],
    });
  } finally {
    f.cleanup();
  }
});

const seedWith = (design: string, host: string, ...more: string[]) => [
  "seed-increment",
  "--design-session",
  design,
  "--increment",
  "I01",
  "--host",
  host,
  ...more,
];

const seedReplyCheck = withFields({
  path: text,
  reused: flag,
  briefPath: optional(text),
  bytes: optional(numeric),
  briefRefusal: optional(withFields({ reason: text, message: text })),
});

test("session seed-increment --brief renders the orchestrator brief for the --host platform and keeps the seed when the render refuses", async () => {
  const f = sessionFixture();
  fs.mkdirSync(path.join(f.root, ".git"));
  fs.writeFileSync(path.join(f.root, "mission.spec.md"), "mission");
  fs.writeFileSync(path.join(f.root, "work.design.md"), TWO_INCREMENT_DESIGN);

  // The process host differs from `--host`, so only the flag can make the brief inherit the parent's model.
  const deps = {
    ...f.deps,
    cwd: () => f.root,
    orchestrator: { platform: "codex" as const },
  };

  const run = async (args: string[], exit = 0) => {
    f.lines.length = 0;
    assert.equal(
      await entryMain(["session", ...args], deps),
      exit,
      f.lines.join("")
    );

    return f.output();
  };

  try {
    const opened = await run([
      "init",
      "--objective",
      "Design the importer",
      "--session-id",
      "design-1",
      "--host",
      "claude",
    ]);

    const design = defined(opened.path);

    const append = async (record: Parameters<typeof appendRecords>[1]) =>
      await appendRecords(design, record, f.deps);

    await append({
      kind: "bind",
      key: "bind",
      by: "tool",
      data: { spec: "mission.spec.md", design: "work.design.md" },
    });
    await append({
      kind: "level",
      key: "level",
      by: "orchestrator",
      data: { level: "medium" },
    });

    const hashes = currentHashes(f.root, latest(foldLedger(design), "bind"));

    await append({
      kind: "confirm",
      key: "confirm",
      by: "user",
      quote: "confirmed",
      data: { spec: defined(hashes.spec) },
    });
    await append({
      kind: "approval",
      key: "approval",
      by: "user",
      quote: "approved",
      data: { spec: defined(hashes.spec), design: defined(hashes.design) },
    });

    // A host that needs the flag leaves the seed durable and names the refusal.
    const codex = await run(seedWith(design, "codex", "--brief"));
    assert.equal(codex.ok, true);

    const kept = parseJson(defined(f.lines[0]), seedReplyCheck);
    assert.deepEqual(fs.readdirSync(scratchFolder(kept.path)), []);

    assert.equal(kept.reused, false);
    assert.equal(kept.briefPath, undefined);
    assert.equal(kept.briefRefusal?.reason, "invalid-input");
    assert.match(defined(kept.briefRefusal).message, /--parent-model-effort/u);
    assert.equal(
      foldLedger(design).records.filter((record) => record.kind === "increment")
        .length,
      1
    );

    await run(seedWith(design, "claude", "--brief"));

    const briefed = parseJson(defined(f.lines[0]), seedReplyCheck);

    assert.equal(briefed.reused, true);
    assert.equal(briefed.path, kept.path);
    assert.equal(briefed.briefRefusal, undefined);

    const brief = fs.readFileSync(defined(briefed.briefPath), "utf-8");

    assert.equal(Buffer.byteLength(brief), briefed.bytes);
    assert.ok(brief.includes("- Parent model and effort: inherited\n"), brief);

    await run(seedWith(design, "claude"));

    const plain = parseJson(defined(f.lines[0]), seedReplyCheck);

    assert.equal(plain.reused, true);
    assert.equal(plain.briefPath, undefined);
  } finally {
    f.cleanup();
  }
});

const hintCheck = withFields({
  path: text,
  reused: optional(flag),
  hint: optional(text),
});

test("session init hints at grounding for a new session; init of a reused session and reactivate hint at resume", async () => {
  const f = sessionFixture();
  fs.mkdirSync(path.join(f.root, ".git"));
  leanSkill(f);
  const deps = { ...f.deps, cwd: () => f.root };

  const init = async () => {
    f.lines.length = 0;

    assert.equal(
      await entryMain(
        [
          "session",
          "init",
          "--objective",
          "Hint",
          "--session-id",
          "hinted",
          "--host",
          "claude",
        ],
        deps
      ),
      0
    );

    return parseJson(defined(f.lines[0]), hintCheck);
  };

  try {
    const created = await init();

    assert.equal(created.reused, false);

    assert.equal(
      created.hint,
      'Ground — help brief explorer — brief explorer --objective "<objective>" --questions "<questions>" --output-path <path> --session <session> --host <platform>'
    );

    const reused = await init();

    assert.equal(reused.reused, true);
    assert.equal(reused.path, created.path);

    assert.equal(
      reused.hint,
      "Resume session — help status show — status show --resume --session <session>"
    );

    f.lines.length = 0;

    assert.equal(
      await entryMain(
        [
          "session",
          "reactivate",
          "--session-dir",
          created.path,
          "--host",
          "claude",
        ],
        deps
      ),
      0
    );
    assert.equal(
      parseJson(defined(f.lines[0]), hintCheck).hint,
      "Resume session — help status show — status show --resume --session <session>"
    );
  } finally {
    f.cleanup();
  }
});

test("a user confirm appended before any bind returns the Scope Round hint", async () => {
  const f = sessionFixture();

  try {
    const record = f.artifact(
      "confirm.json",
      JSON.stringify({
        kind: "confirm",
        by: "user",
        key: "confirm",
        quote: "Confirmed the spec",
        data: { spec: `sha256:${"1".repeat(64)}` },
      })
    );

    f.lines.length = 0;

    assert.equal(
      await entryMain(["ledger", "append", record, "--session", f.session], {
        ...f.deps,
        cwd: () => f.root,
      }),
      0
    );

    assert.equal(
      f.output().hint,
      'Scope Round — help brief explorer — brief explorer --objective "<objective>" --questions "<questions>" --output-path <path> --session <session> --host <platform>'
    );
  } finally {
    f.cleanup();
  }
});
