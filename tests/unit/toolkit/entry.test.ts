import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";

import { quotaStore } from "../../../skills/dispatch/scripts/lib/quota-store.ts";
import type { QuotaKey } from "../../../skills/dispatch/scripts/lib/quota-store.ts";
import {
  createSessionDb,
  insertLedgerRows,
  writeDb,
} from "../../../skills/dispatch/scripts/lib/session-db.ts";
import { readManifest } from "../../../skills/dispatch/scripts/lib/session.ts";
import type { DelegateRequest } from "../../../skills/dispatch/scripts/platforms/types.ts";
import { cliHealth } from "../../../skills/dispatch/scripts/toolkit/cli-health.ts";
import { renderCallTable } from "../../../skills/dispatch/scripts/toolkit/contracts.ts";
import type { Handler } from "../../../skills/dispatch/scripts/toolkit/handler.ts";
import { foldLedger } from "../../../skills/dispatch/scripts/toolkit/ledger.ts";
import { SUMMARY_MAX_BYTES } from "../../../skills/dispatch/scripts/toolkit/output.ts";
import { entryLine, expectEntry, runEntry } from "../../helpers/entry-call.ts";
import {
  defined,
  flag,
  jsonObject,
  listOf,
  narrow,
  numeric,
  optional,
  parseJson,
  text,
  withFields,
} from "../../helpers/guards.ts";
import { expectCall, onlyLine } from "../../helpers/session-call.ts";
import {
  createSession,
  SESSION_FOLDER,
  sessionFixture,
  sessionManifest,
} from "../../helpers/session-world.ts";
import { minimalConfig, copySkill } from "../../helpers/skill-copy.ts";
import { slotRequest } from "../../helpers/slot-request.ts";
import { lines, usageFs } from "../../helpers/usage-fs.ts";
import { listCaptures } from "./helpers/session.ts";

/** A repository whose skill root has no hash manifest, since hashing the shipped skill on every session command costs more than the behaviour under test. */
const entryFixture = () => {
  const f = sessionFixture({ memory: true });
  fs.mkdirSync(path.join(f.root, ".git"));
  const skill = copySkill(path.join(f.root, "skill"));
  f.deps.skillRoot = skill;

  return { f, skill, deps: { ...f.deps, cwd: () => f.root } };
};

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
  const { f, deps } = entryFixture();

  const unowned = path.join(f.root, "unowned");
  fs.mkdirSync(unowned);

  const refused = await expectEntry(deps, 1, reprobeArgs(unowned));
  assert.equal(refused.reason, "usage");
  assert.deepEqual(fs.readdirSync(unowned), []);
});

test("quota-reprobe refuses a session of another repository or outside the session root as usage and keeps its rows", async () => {
  const { f, deps } = entryFixture();
  const key = { platform: "codex", model: null, mode: "cli" };

  const foreign = createSession(path.join(f.root, "other-repo"));
  const moved = path.join(f.root, "moved", SESSION_FOLDER);

  fs.mkdirSync(moved, { recursive: true });
  createSessionDb(moved, { manifest: sessionManifest(f.root) });

  for (const [session, refusal] of [
    [foreign, /different repository folder/u],
    [moved, /outside the workspace session root/u],
  ] as const) {
    const health = () => cliHealth(quotaStore(session));

    health().quotaFailed(key, 1);

    const refused = await expectEntry(deps, 1, reprobeArgs(session));

    assert.equal(refused.reason, "usage");
    assert.match(refused.summary, refusal);
    assert.equal(health().quotaCooling(key, 2), true);
  }
});

test("quota-reprobe ends the cooldown of exactly the key it is given and echoes that key", async () => {
  const { f, deps } = entryFixture();
  const store = quotaStore(f.session);
  const at = 360_000_100;
  const key = { platform: "codex", model: "m", mode: "cli" } as const;
  const noModel = { ...key, model: null };
  const cooling = (of: QuotaKey) => cliHealth(store).quotaCooling(of, at + 2);

  cliHealth(store).quotaFailed(key, at);
  cliHealth(store).quotaFailed(noModel, at);

  const reply = await entryLine(deps, 0, reprobeArgs(f.session, "m"));

  assert.deepEqual(JSON.parse(reply), {
    v: 1,
    action: "quota-reprobe",
    key,
    appliesTo: "future-waves",
  });
  assert.deepEqual([cooling(key), cooling(noModel)], [false, true]);
});

test("quota-reprobe reports a store that cannot be written as a fault, not as a usage error", async () => {
  const { f, deps } = entryFixture();

  // A docs write that aborts leaves the manifest readable, so the reprobe reaches the store.
  writeDb(f.session, (tx) => {
    tx.exec(
      "CREATE TRIGGER fault_docs BEFORE INSERT ON docs BEGIN SELECT RAISE(ABORT, 'docs store faulted'); END"
    );
  });

  const fault = await expectEntry(deps, 2, reprobeArgs(f.session));

  assert.equal(fault.reason, "state-unreadable");
  assert.match(fault.summary, /docs store faulted/u);
});

test("init and reactivate record the declared host, and only a new session is told to ground first", async () => {
  const { deps } = entryFixture();

  const init = ["init", "--objective", "Host", "--session-id", "declared"];

  const run = async (args: string[], host: string) =>
    narrow(
      await expectEntry(deps, 0, ["session", ...args, "--host", host]),
      withFields({ path: text, reused: flag, hint: text })
    );

  const created = await run(init, "github-copilot");

  assert.equal(readManifest(created.path).host, "copilot");
  assert.equal(created.reused, false);
  assert.match(created.hint, /^Ground /u);

  for (const [args, host] of [
    [init, "codex"],
    [["reactivate", "--session-dir", created.path], "claude"],
  ] as const) {
    const opened = await run([...args], host);

    assert.equal(opened.path, created.path, host);
    assert.equal(opened.reused, true, host);
    assert.match(opened.hint, /^Resume session /u, host);
    assert.equal(readManifest(created.path).host, host);
  }
});

test("ambiguous session identity exposes choices without changing retained work", async () => {
  const { f, deps: entry } = entryFixture();
  const deps = { ...entry, env: { CODEX_THREAD_ID: "test" } };

  const init = [
    "session",
    "init",
    "--objective",
    "Resume work",
    "--host",
    "codex",
  ];

  const opened = await expectEntry(deps, 0, init);
  assert.equal(opened.path, f.session);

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

  const ambiguous = await expectEntry(deps, 2, init);
  assert.deepEqual(fs.readdirSync(root).toSorted(), entries);
  assert.deepEqual(retained(), before);

  const failure = narrow(
    ambiguous,
    withFields({
      candidates: listOf(text),
      candidateCount: numeric,
      omitted: numeric,
    })
  );

  assert.equal(ambiguous.ok, false);
  assert.equal(ambiguous.reason, "fault");
  assert.equal(ambiguous.path, null);
  assert.equal(ambiguous.help, "session reactivate");
  assert.deepEqual(failure.candidates, [
    path.basename(other),
    path.basename(f.session),
  ]);
  assert.equal(failure.candidateCount, 2);
  assert.equal(failure.omitted, 0);

  const freshHost = { ...deps, env: { CODEX_THREAD_ID: "fresh" } };

  const active = await expectEntry(freshHost, 0, [
    "session",
    "reactivate",
    "--session-dir",
    other,
    "--host",
    "codex",
  ]);

  assert.equal(active.path, other);
  assert.equal(readManifest(other).sessionId, "test");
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

const assertHostRulesCopy = (
  rules: string,
  file: string,
  diagnostics: boolean
) => {
  assert.equal(fs.readFileSync(file, "utf-8"), `# Host brief\n\n${rules}`);
  assert.equal(/retro\.json/u.test(rules), diagnostics);
  assert.equal(/diagnostics/iu.test(rules), diagnostics);
};

const hostBriefFixture = (hostOs: NodeJS.Platform) => {
  const { skill, deps: entry } = entryFixture();
  const deps = { ...entry, hostOs };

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

  const run = async (args: string[], exit = 0) =>
    await expectEntry(deps, exit, ["session", ...args]);

  const reply = async (args: string[]) =>
    narrow(await run(args), sessionReplyCheck);

  return { skill, deps, setDiagnostics, run, reply };
};

const checkHostBriefOnInit = async (hostOs: NodeJS.Platform) => {
  const h = hostBriefFixture(hostOs);

  const init = ["init", "--objective", "host-brief", "--session-id", "hb"];
  const created = await h.reply([...init, "--host", "claude"]);
  const file = hostBriefFile(created.path);

  const rules = created.hostRules;

  assert.ok(rules.includes("## Claude Code"), "host file section");
  assert.equal(rules.includes("## Windows"), hostOs === "win32", hostOs);
  assertHostRulesCopy(rules, file, false);
  assert.deepEqual(fs.readdirSync(path.dirname(file)), ["host.md"]);
  assert.deepEqual(fs.readdirSync(scratchFolder(created.path)), []);

  fs.writeFileSync(file, "stale");
  h.setDiagnostics(true);
  const again = await h.reply([...init, "--host", "claude"]);

  assert.equal(again.reused, true);
  assert.equal(again.path, created.path);
  assert.ok(again.hostRules.startsWith(rules), "diagnostics rules follow");

  const added = again.hostRules.slice(rules.length);

  assert.ok(
    Buffer.byteLength(added.replaceAll(h.skill, "")) < 350,
    "diagnostics add only a pointer"
  );
  assertHostRulesCopy(again.hostRules, file, true);
};

test("session init writes the host brief", async () => {
  await checkHostBriefOnInit("win32");
  await checkHostBriefOnInit("linux");
});

test("session init takes the id from the flag, then the chat, then the host's own variable, and warns about a random one", async () => {
  const { deps } = entryFixture();

  const init = async (env: Record<string, string>, ...args: string[]) => {
    const opened = narrow(
      await expectEntry({ ...deps, env }, 0, [
        "session",
        "init",
        "--objective",
        "origin",
        "--host",
        "claude",
        ...args,
      ]),
      withFields({
        path: text,
        sessionIdSource: text,
        warning: optional(text),
      })
    );

    return { ...opened, id: readManifest(opened.path).sessionId };
  };

  // A terminal of another host leaves its own variable behind.
  const foreign = { CODEX_THREAD_ID: "foreign" };
  const host = { ...foreign, CLAUDE_CODE_SESSION_ID: "own" };
  const chat = { ...host, DISPATCH_CHAT_ID: "chat" };

  for (const [env, args, id] of [
    [chat, ["--session-id", "chosen"], "chosen"],
    [chat, [], "chat"],
    [host, [], "own"],
  ] as const) {
    const opened = await init(env, ...args);

    assert.equal(opened.id, id);
    assert.equal(opened.sessionIdSource, "env", id);
    assert.equal(opened.warning, undefined, id);
  }

  const generated = await init(foreign);

  assert.equal(generated.sessionIdSource, "generated");
  assert.notEqual(generated.id, "foreign");
  assert.match(defined(generated.warning), /--session-id/u);
});

test("a host brief that cannot render fails the command before the host is recorded, and a retried init reuses the session", async () => {
  const h = hostBriefFixture("linux");
  const codexFile = path.join(h.skill, "references", "hosts", "codex.md");
  const codexSource = fs.readFileSync(codexFile, "utf-8");
  const init = ["init", "--objective", "hb", "--session-id", "hb"];

  const { path: session } = await h.reply([...init, "--host", "claude"]);

  fs.rmSync(codexFile);

  for (const args of [init, ["reactivate", "--session-dir", session]]) {
    const failed = await h.run([...args, "--host", "codex"], 2);

    assert.match(failed.summary, /codex\.md/u);
    assert.ok(!("hostRules" in failed), defined(args[0]));
    assert.equal(readManifest(session).host, "claude");
  }

  fs.writeFileSync(codexFile, codexSource);
  const retried = await h.reply([...init, "--host", "codex"]);

  assert.equal(retried.path, session);
  assert.equal(readManifest(session).host, "codex");
});

test("a host brief that cannot be written fails the command by name, and reactivate writes it once it can", async () => {
  const h = hostBriefFixture("linux");

  const { path: session } = await h.reply([
    "init",
    "--objective",
    "hb",
    "--host",
    "codex",
  ]);

  const file = hostBriefFile(session);
  const reactivate = ["reactivate", "--session-dir", session, "--host"];

  fs.rmSync(path.dirname(file), { recursive: true });
  fs.mkdirSync(file, { recursive: true });

  const failed = await h.run([...reactivate, "claude"], 2);

  assert.ok(failed.summary.includes(file), failed.summary);
  assert.ok(!("hostRules" in failed));
  assert.deepEqual(fs.readdirSync(path.dirname(file)), ["host.md"]);

  // A session folder may lack the briefs folder.
  fs.rmSync(path.dirname(file), { recursive: true });

  const written = await h.reply([...reactivate, "claude"]);

  assert.ok(written.hostRules.includes("## Claude Code"));
  assertHostRulesCopy(written.hostRules, file, false);
});

test("session init embeds the report of the host doctor without the launch lines of other levels", async () => {
  const h = hostBriefFixture("linux");

  const { doctor } = await h.reply([
    "init",
    "--objective",
    "doctor-embed",
    "--host",
    "claude",
  ]);

  assert.equal(doctor["ok"], true);
  assert.deepEqual(doctor["host"], { platform: "claude", source: "declared" });
  assert.equal("codingByLevel" in doctor, false);
});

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

// Every run reads the `session init` reply once; masked paths make its size equal on every OS.
const INIT_REPLY_BUDGET = 6431;

test("the session init reply stays within its size budget", async () => {
  const { f, skill, deps } = entryFixture();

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

  const stdout = await entryLine({ ...deps, hostOs: "linux" }, 0, [
    "session",
    "init",
    "--objective",
    "cold-start",
    "--host",
    "claude",
  ]);

  const { path: session } = parseJson(stdout, sessionReplyCheck);

  const root = path.resolve(session, "..", "..", "..");

  const masked = maskPath(
    maskPath(maskPath(stdout, session, "<SESSION>"), root, "<ROOT>"),
    f.root,
    "<ROOT>"
  ).replaceAll("\\\\", "/");

  assert.ok(!masked.includes(".scratch"), masked);
  assert.ok(
    Buffer.byteLength(masked) < INIT_REPLY_BUDGET,
    `the session init reply is ${Buffer.byteLength(masked)} B`
  );
});

test("session reactivate returns the status show --resume value, and only it counts as a recovery", async () => {
  const h = hostBriefFixture("linux");
  const init = ["init", "--objective", "recover", "--session-id", "recover"];

  const { path: session } = await h.reply([...init, "--host", "codex"]);
  fs.writeFileSync(path.join(session, "a.context.md"), "# Map\n");

  const file = hostBriefFile(session);
  const earlier = new Date("2026-01-01T00:00:00.000Z");
  const changedAt = () => fs.statSync(file).mtimeMs;
  fs.utimesSync(file, earlier, earlier);

  // A reused init holds no status, so it leaves the time of the last recovery.
  await h.reply([...init, "--host", "codex"]);
  assert.equal(changedAt(), earlier.getTime());

  const reply = await h.run([
    "reactivate",
    "--session-dir",
    session,
    "--host",
    "codex",
  ]);

  assert.notEqual(changedAt(), earlier.getTime());

  const alone = await expectEntry(h.deps, 0, [
    "status",
    "show",
    "--resume",
    "--session",
    session,
  ]);

  const { resume, hint, hostRules } = narrow(
    reply,
    withFields({ resume: jsonObject, hint: text, hostRules: text })
  );

  assert.deepEqual(resume, alone.value);
  assert.deepEqual(resume["documents"], ["a.context.md"]);
  assert.ok(hostRules.length > 0);
  assert.doesNotMatch(hint, /status show/u);
});

test("session reactivate still opens the session when the doctor finds a corrupt ledger or an unreadable config", async () => {
  const h = hostBriefFixture("linux");

  const { path: session } = await h.reply([
    "init",
    "--objective",
    "doctor-faults",
    "--host",
    "codex",
  ]);

  const faultOf = async (reason: string) => {
    const opened = await h.reply([
      "reactivate",
      "--session-dir",
      session,
      "--host",
      "codex",
    ]);

    assert.equal(opened.path, session);
    assert.ok(opened.summary.endsWith(reason), opened.summary);
    assert.equal(opened.doctor["ok"], false);
    assert.equal(opened.doctor["reason"], reason);
    // The config refuses `status show`, so the reply names the separate call instead of a result.
    assert.ok(!("resume" in opened), reason);
    assert.match(
      narrow(opened, withFields({ hint: text })).hint,
      /status show --resume/u
    );

    return opened.doctor;
  };

  const localConfig = path.join(h.skill, "config.local.jsonc");

  fs.mkdirSync(localConfig);

  const { config } = await faultOf("config-invalid");

  assert.deepEqual(config, {
    path: localConfig,
    problems: [`EISDIR: ${localConfig}`],
    warnings: [],
  });

  const seq = foldLedger(session).lastSeq + 1;

  writeDb(session, (tx) => {
    insertLedgerRows(tx, [
      {
        seq,
        kind: "not-a-ledger-kind",
        key: "corrupt",
        by: "test",
        at: "2026-12-11T00:00:00.000Z",
      },
    ]);
  });
  await faultOf("ledger-corrupt");
});

test("disabled diagnostics still request delegate collection and record the OpenCode call", async () => {
  const f = sessionFixture({ memory: true });

  const skill = path.join(f.root, "skill");
  fs.mkdirSync(skill);
  fs.writeFileSync(
    path.join(skill, "config.jsonc"),
    JSON.stringify(minimalConfig({ diagnostics: false }))
  );
  f.deps.skillRoot = skill;
  const requests: DelegateRequest[] = [];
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

  const handler: Handler = async ({ deps }) => {
    await deps.delegate(
      "opencode",
      slotRequest(f.session, "opencode[0]"),
      "cli"
    );

    return { ok: true, exit: 0, summary: "done", value: null };
  };

  await expectCall(f, 0, ["delegate", "run", "--host", "opencode"], {
    handler,
  });
  assert.deepEqual(
    requests.map((r) => r.collectDiagnostics),
    [true]
  );
  assert.equal(listCaptures(f.session).length, 1);
});

// SECTION: help command and session refusal pointer

test("every help form prints its one section, or the call table, without writing to the session it names", async () => {
  const { f, deps } = entryFixture();

  const state = () => ({
    manifest: readManifest(f.session),
    ledger: foldLedger(f.session).records,
    files: fs.readdirSync(f.session, { recursive: true }),
  });

  const before = state();
  const session = ["--session", f.session, "--host", "codex"];

  for (const args of [
    ["help"],
    ["--help"],
    ["help", "--help"],
    ["nope", "--help"],
    ["doctor", "nope", "--help"],
    ["session", "nope", "--help"],
  ]) {
    assert.equal(
      await entryLine(deps, 0, args),
      renderCallTable(),
      args.join(" ")
    );
  }

  for (const [args, heading] of [
    [["doctor", "run", ...session, "--help"], "### doctor run"],
    [["session", "reactivate", "--help"], "### session reactivate"],
    [["help", "--help", "ledger", "append"], "### ledger append"],
    [["help", "LEDGER", "append", "--session", "x"], "### ledger append"],
    [["help", "native-slot", "replies", "--json"], "## Native-slot replies"],
  ] as const) {
    const section = await entryLine(deps, 0, [...args]);

    assert.equal(section.split("\n")[0], heading, args.join(" "));
  }

  assert.deepEqual(state(), before);
});

test("help refuses an unknown heading with the names of its group, or the tools, never every heading", async () => {
  const { deps } = entryFixture();
  const refused = await expectEntry(deps, 1, ["help", "no", "such"]);

  assert.equal(refused.reason, "usage");
  assert.match(refused.summary, /^Unknown help heading "no such"; tools: /u);
  assert.doesNotMatch(refused.summary, /quota-reprobe/u);

  const suggested = await expectEntry(deps, 1, ["help", "worktree", "lnad"]);

  assert.match(suggested.summary, /did you mean worktree land\?/u);

  // A heading is also compared with the record kinds.
  const kind = await expectEntry(deps, 1, ["help", "aproval"]);

  assert.match(kind.summary, /did you mean approval\?/u);
});

test("help <tool> lists only the rows of that tool", async () => {
  const { deps } = entryFixture();
  const worktree = await entryLine(deps, 0, ["help", "worktree"]);
  const session = await entryLine(deps, 0, ["help", "session"]);

  assert.match(worktree, /\| action \| worktree land /u);
  assert.doesNotMatch(worktree, /\| action \| ledger /u);
  assert.doesNotMatch(worktree, /\| record \|/u);
  assert.match(session, /\| session \| session list /u);
  assert.doesNotMatch(session, /\| action \|/u);
});

test("a --help after a bare -- is data, not a help request", async () => {
  const f = sessionFixture({ memory: true });

  const out = await expectEntry(f.deps, 1, [
    "status",
    "show",
    "--session",
    f.session,
    "--",
    "--help",
  ]);

  assert.equal(out.reason, "usage");
});

test("help refuses an unreadable toolkit contract as a fault", async () => {
  const f = sessionFixture({ memory: true });

  const deps = { ...f.deps, skillRoot: path.join(f.root, "missing") };
  const out = await expectEntry(deps, 2, ["help", "doctor", "run"]);
  assert.equal(out.reason, "fault");
  assert.equal(out.path, null);
});

test("a session refusal names its reason and the section to read, and its reply stays bounded", async () => {
  const { f, deps } = entryFixture();
  const long = "界".repeat(2000);
  const reprobe = reprobeArgs(f.session);

  for (const [args, exit, reason, help] of [
    [["init", `--${long}`, "x"], 1, "usage", "session init"],
    [
      ["reactivate", "--session-dir", path.join(f.root, long)],
      1,
      "usage",
      "session reactivate",
    ],
    [
      reprobe.slice(1).with(reprobe.indexOf("codex") - 1, "unknown"),
      1,
      "usage",
      "session quota-reprobe",
    ],
    [["bogus"], 1, "usage", "session"],
  ] as const) {
    const host = args[0] === "quota-reprobe" ? [] : ["--host", "claude"];

    const refused = await expectEntry(deps, exit, [
      "session",
      ...args,
      ...host,
    ]);

    assert.equal(refused.reason, reason, help);
    assert.equal(refused.help, help);
    assert.ok(Buffer.byteLength(refused.summary) <= SUMMARY_MAX_BYTES, help);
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

test("session list reports the objective, host and next step of a new session", async () => {
  const { deps } = entryFixture();

  await expectEntry(deps, 0, [
    "session",
    "init",
    "--objective",
    "Ship the importer",
    "--host",
    "claude",
  ]);

  const listed = parseJson(
    await entryLine(deps, 0, ["session", "list", "--limit", "1"]),
    sessionListCheck
  );

  assert.deepEqual(
    listed.sessions.map((row) => [row.objective, row.host, row.status?.reason]),
    [["Ship the importer", "claude", "spec-missing"]]
  );
});

const linkedCheckout = (dir: string) => {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, ".git"), "gitdir: elsewhere\n");

  return dir;
};

test("reactivate and quota-reprobe run from a worktree that the session owns and from no other", async () => {
  const { f, deps } = entryFixture();

  const owned = linkedCheckout(
    path.join(f.session, ".state", "worktrees", "T1-1")
  );

  const reactivate = [
    "session",
    "reactivate",
    "--session",
    f.session,
    "--host",
    "claude",
  ];

  const fromOwned = { ...deps, cwd: () => owned };

  const reply = narrow(
    await expectEntry(fromOwned, 0, reactivate),
    withFields({ path: text })
  );

  assert.equal(reply.path, fs.realpathSync(f.session));
  await entryLine(fromOwned, 0, reprobeArgs(f.session));

  for (const other of [
    linkedCheckout(path.join(f.root, "linked")),
    linkedCheckout(
      path.join(f.session, "..", "other", ".state", "worktrees", "T1-1")
    ),
  ]) {
    const from = { ...deps, cwd: () => other };

    for (const command of [reactivate, reprobeArgs(f.session)]) {
      const refused = await expectEntry(from, 1, command);

      assert.match(refused.summary, /run the command from/u);
    }
  }
});

const compactionRecord = (atMs: number) => ({
  type: "system",
  subtype: "compact_boundary",
  timestamp: new Date(atMs).toISOString(),
});

test("tool replies carry a notice from a compaction until session reactivate, on a readable host record only", async () => {
  const { deps: entry } = entryFixture();

  const deps = {
    ...entry,
    env: {
      HOME: "/home",
      USERPROFILE: "/home",
      CLAUDE_CODE_SESSION_ID: "chat",
    },
  };

  const init = [
    "session",
    "init",
    "--objective",
    "notice",
    "--host",
    "claude",
    "--session-id",
    "notice",
  ];

  const { path: opened } = await expectEntry(deps, 0, init);
  const session = defined(opened ?? undefined, "session path");

  const transcript = (...records: unknown[]) => {
    deps.hostUsageFs = usageFs({
      "/home/.claude/projects/other-folder/chat.jsonl": lines(...records),
    });
  };

  const brief = hostBriefFile(session);
  const recovered = () => fs.statSync(brief).mtimeMs;
  const status = ["status", "show", "--session", session];

  const calls = [
    status,
    // A refusal after the session resolves, and one before it.
    [...status, "--host", "codex"],
    ["status", "show", "--unknown", "--session", session],
  ];

  const replies = async () => {
    const seen = [];

    for (const args of calls) {
      const reply = await runEntry(deps, args);
      const line = parseJson(onlyLine(reply.lines), jsonObject);
      const { ok, reason, notice } = line;

      seen.push({ exit: reply.exit, ok, reason, notice });
    }

    return seen;
  };

  const without = await replies();

  assert.deepEqual(
    without.map(({ notice }) => notice),
    [undefined, undefined, undefined]
  );

  transcript(compactionRecord(recovered() - 1), {
    type: "user",
    message: { content: JSON.stringify(compactionRecord(recovered() + 1)) },
  });

  assert.deepEqual(await replies(), without, "no compaction since recovery");

  transcript(compactionRecord(recovered() + 1));
  deps.hostUsageFs = {
    ...deps.hostUsageFs,
    read: () => {
      throw Object.assign(new Error("denied"), { code: "EACCES" });
    },
  };
  assert.deepEqual(await replies(), without, "unreadable transcript");

  transcript(compactionRecord(recovered() + 1));
  // An init that reuses the session is no recovery, also when it writes changed rules.
  const rules = fs.readFileSync(brief, "utf-8");
  const recoveredAt = new Date(recovered());
  fs.writeFileSync(brief, "# Host brief\n\nearlier rules");
  fs.utimesSync(brief, recoveredAt, recoveredAt);
  await entryLine(deps, 0, init);
  assert.equal(fs.readFileSync(brief, "utf-8"), rules);
  const owed = await replies();

  for (const [index, { notice, ...rest }] of owed.entries()) {
    assert.ok(
      typeof notice === "string" &&
        notice.includes(
          `session reactivate --session-dir "${session}" --host claude`
        ),
      JSON.stringify(notice)
    );
    assert.deepEqual({ ...rest, notice: undefined }, without[index]);
  }

  const elsewhere = await runEntry({ ...deps, env: {} }, status);

  assert.doesNotMatch(onlyLine(elsewhere.lines), /"notice"/u);

  await entryLine(deps, 0, [
    "session",
    "reactivate",
    "--session-dir",
    session,
    "--host",
    "claude",
  ]);

  assert.deepEqual(await replies(), without);
});
