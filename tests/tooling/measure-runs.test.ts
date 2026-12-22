import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";

import {
  measureRuns,
  parsePairs,
  renderComparison,
  runMeasureRuns,
} from "../../scripts/measure-runs.ts";
import type { Comparison } from "../../scripts/measure-runs.ts";
import { isRecord } from "../../skills/dispatch/scripts/lib/json.ts";
import type { JsonObject } from "../../skills/dispatch/scripts/lib/json.ts";
import { orchestratorFor } from "../../skills/dispatch/scripts/lib/platform.ts";
import { resolvePricing } from "../../skills/dispatch/scripts/lib/pricing.ts";
import {
  createSessionDb,
  getDoc,
  insertLedgerRows,
  putDoc,
  readDb,
  writeDb,
  writeManifestBody,
} from "../../skills/dispatch/scripts/lib/session-db.ts";
import { readManifest } from "../../skills/dispatch/scripts/lib/session.ts";
import { readDelegateSession } from "../../skills/dispatch/scripts/lib/usage/delegate.ts";
import { nodeHostUsageFs } from "../../skills/dispatch/scripts/lib/usage/index.ts";
import {
  hostThreadOf,
  observeTool,
} from "../../skills/dispatch/scripts/toolkit/diagnostics-capture.ts";
import {
  sessionFacts,
  writeDiagnosticsPair,
} from "../../skills/dispatch/scripts/toolkit/diagnostics.ts";
import type { CliDeps } from "../../skills/dispatch/scripts/toolkit/handler.ts";
import { foldLedger } from "../../skills/dispatch/scripts/toolkit/ledger.ts";
import { delegateRequest } from "../helpers/delegate-request.ts";
import { defined, errorCode } from "../helpers/guards.ts";
import { useMemorySessionDb } from "../helpers/session-db.ts";

const CREATED = "2020-01-01T00:00:00.000Z";
const E0 = Date.parse(CREATED);
const REVIEW = "plan-fixture";
const SESSION = "20200101T0000Z-plan-fixture";

const PRICING = {
  asOf: "2026-11-19",
  source: ["https://example.test/pricing"],
  models: { m: { rates: { input: 2, output: 10 } } },
};

interface Fixture {
  root: string;
  claudeConfig: string;
  env: NodeJS.ProcessEnv;
  cleanup: () => void;
}

interface SideSpec {
  session: string;
  host: string;
  nativeId?: string;
  reportComplete?: string;
}

interface MeasureOptions {
  baseDir?: string;
  pricing?: string;
}

const unusedPort = (): never => {
  throw new Error("unused CliDeps port");
};

// Unused ports reject loudly, so a measurement that starts to need one fails its test.
const cliDeps = (ports: Partial<CliDeps>) => ({
  delegate: unusedPort,
  modes: unusedPort,
  orchestrator: null,
  liveness: {},
  run: unusedPort,
  stdout: unusedPort,
  env: {},
  clock: unusedPort,
  sleep: unusedPort,
  pid: 0,
  host: "",
  isAlive: unusedPort,
  skillRoot: "",
  ...ports,
});

/** A temporary repository with in-memory session databases; `files` keeps real ones for a test that needs the bytes or a nested connection. */
const fixture = ({ files = false }: { files?: boolean } = {}) => {
  const root = fs.realpathSync.native(
    fs.mkdtempSync(path.join(os.tmpdir(), "measure-runs-"))
  );

  const restoreDb = files ? undefined : useMemorySessionDb(root);
  const claudeConfig = path.join(root, "claude-config");

  return {
    root,
    claudeConfig,
    env: { CLAUDE_CONFIG_DIR: claudeConfig },
    cleanup: () => {
      restoreDb?.();
      fs.rmSync(root, { recursive: true, force: true });
    },
  };
};

const writeText = (file: string, text: string) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
};

const writeJson = (file: string, value: unknown) => {
  writeText(file, `${JSON.stringify(value)}\n`);
};

const digest = (value: string) =>
  crypto.createHash("sha256").update(value).digest("hex").slice(0, 16);

const reviewKey = (session: string) =>
  `review-${digest(path.join(session, ".state", "reviews", REVIEW))}`;

const subjectFor = (base: string, round: number, generation = 1) =>
  digest(
    path.join(
      base,
      ".state",
      "reviews",
      REVIEW,
      `round-${round}`,
      `gen-${generation}`
    )
  );

const sessionBody = (fx: Fixture, name: string, sessionId: string) => ({
  schemaVersion: 1,
  folderName: name,
  sessionId,
  safeSessionId: sessionId,
  repositoryRoot: fx.root,
  sessionTitle: "fixture",
  createdAt: CREATED,
  lastUsedAt: CREATED,
  location: "workspace",
});

const sessionFolder = (fx: Fixture, name: string) =>
  path.join(fx.root, ".scratch", "dispatch-skills", name);

const makeSession = (
  fx: Fixture,
  options: { name?: string; sessionId?: string } = {}
) => {
  const name = options.name ?? SESSION;
  const session = sessionFolder(fx, name);
  fs.mkdirSync(session, { recursive: true });

  createSessionDb(session, {
    manifest: sessionBody(fx, name, options.sessionId ?? "host-1"),
  });

  return session;
};

// A folder that holds a legacy manifest and no database: every session gate refuses it.
const makeLegacySession = (fx: Fixture, name: string) => {
  const session = sessionFolder(fx, name);

  writeJson(
    path.join(session, "manifest.json"),
    sessionBody(fx, name, "host-1")
  );

  return session;
};

const writeRound = (session: string, round: number, completed: boolean) => {
  const roundDir = path.join(
    session,
    ".state",
    "reviews",
    REVIEW,
    `round-${round}`
  );

  writeJson(path.join(roundDir, "round.json"), {
    round,
    generation: 1,
    cap: 4,
    roster: [],
  });
  fs.mkdirSync(path.join(roundDir, "gen-1"), { recursive: true });

  if (completed) {
    writeJson(path.join(roundDir, "findings.json"), {
      review: REVIEW,
      round,
      cap: 4,
      findings: [],
    });
  }
};

const CAPTURE_PREFIX = ".state/diagnostics/";

/** Stores one capture row named like its former file (`<ref>.json` or `<ref>.json.failure.json`). */
const storeCapture = (session: string, name: string, body: unknown) => {
  writeDb(session, (tx) => {
    putDoc(tx, "diagnostics", `${CAPTURE_PREFIX}${name}`, body);
  });
};

const writeCapture = (
  session: string,
  name: string,
  capture: { start: number; end?: number },
  phase: string | undefined,
  invocations: unknown[] = []
) => {
  storeCapture(session, `${name}.json`, {
    capture: {
      state: capture.end === undefined ? "opened" : "completed",
      ...capture,
    },
    phases:
      phase !== undefined && phase !== null && phase !== ""
        ? [{ key: phase, name: "plan review" }]
        : [],
    invocations,
    reviews: [],
  });
};

// A reviewer run without usage is an unpriced unit.
const REVIEWER_USAGE = { input: 10, output: 5 };

// Standard fixture cost: two host rows (999/1 and 100/50) plus three reviewer runs, priced at PRICING rates.
const FIXTURE_COST =
  (999 * 2 +
    1 * 10 +
    100 * 2 +
    50 * 10 +
    3 * (REVIEWER_USAGE.input * 2 + REVIEWER_USAGE.output * 10)) /
  1_000_000;

const reviewRun = (subject: string) => ({
  phase: "review-run-plan",
  subject,
  attempt: 1,
  platform: "claude",
  model: "m",
  surface: "cli",
  launched: true,
  outcome: "ok",
  slot: "claude[0]",
  usage: REVIEWER_USAGE,
});

// Two completed plan rounds and one unfinished round; `base` is the path string the recorded subjects hash.
const writeRoundFixture = (session: string, base: string = session) => {
  for (const round of [1, 2, 3]) {
    writeRound(session, round, round !== 3);
  }

  writeCapture(
    session,
    "review-1",
    { start: E0 + 1000, end: E0 + 4000 },
    "review-run-plan",
    [reviewRun(subjectFor(base, 1))]
  );
  writeCapture(
    session,
    "ledger",
    { start: E0 + 2000, end: E0 + 2100 },
    "ledger-append"
  );
  writeCapture(
    session,
    "review-2",
    { start: E0 + 10_000, end: E0 + 12_000 },
    "review-run-plan",
    [reviewRun(subjectFor(base, 2))]
  );
  writeCapture(
    session,
    "review-3",
    { start: E0 + 20_000, end: E0 + 21_000 },
    "review-run-plan",
    [reviewRun(subjectFor(base, 3))]
  );
};

const usageLine = (
  id: string,
  at: number,
  input: number,
  output: number,
  model = "m"
) =>
  JSON.stringify({
    type: "assistant",
    timestamp: new Date(at).toISOString(),
    message: {
      id,
      model,
      usage: { input_tokens: input, output_tokens: output },
    },
  });

const denialLine = (at: number, source: string) =>
  JSON.stringify({
    type: "user",
    timestamp: new Date(at).toISOString(),
    toolDenialKind: "tool",
    permissionDecision: { decision: "reject", source },
  });

const writeClaudeTranscript = (
  fx: Fixture,
  hostId: string,
  lines: string[],
  subagentLines: string[] = []
) => {
  const projectDir = path.join(fx.claudeConfig, "projects", "project-a");
  writeText(path.join(projectDir, `${hostId}.jsonl`), `${lines.join("\n")}\n`);

  if (subagentLines.length) {
    writeText(
      path.join(projectDir, hostId, "subagents", "agent-1.jsonl"),
      `${subagentLines.join("\n")}\n`
    );
  }
};

const optionsFor = (fx: Fixture, options: MeasureOptions) => ({
  baseDir: options.baseDir ?? fx.root,
  home: fx.root,
  env: fx.env,
  pricing: {
    path: "pricing.json",
    text: options.pricing ?? JSON.stringify(PRICING),
  },
});

const measureSides = (
  fx: Fixture,
  sides: SideSpec[],
  options: MeasureOptions = {}
) => {
  const pairs = parsePairs({
    pairs: [
      {
        name: "plan",
        sides: sides.map((side, index) => ({
          label: `side-${index}`,
          ...side,
        })),
      },
    ],
  });

  return measureRuns(pairs, optionsFor(fx, options));
};

const measureOne = (
  fx: Fixture,
  side: SideSpec,
  options: MeasureOptions = {}
) => defined(defined(measureSides(fx, [side], options).pairs[0]).sides[0]);

const snapshot = (dir: string) => {
  const files: Record<string, string> = {};

  const walk = (current: string) => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);

      if (entry.isDirectory()) {
        walk(full);
      } else {
        files[path.relative(dir, full)] = fs.readFileSync(full, "utf-8");
      }
    }
  };

  walk(dir);

  return files;
};

// Another path string for the same folder: a lowercase drive letter on Windows, otherwise a directory symlink.
const aliasOf = (fx: Fixture, session: string) => {
  if (process.platform === "win32") {
    const alias = session.replace(
      /^(?<g1>[A-Z]):/u,
      (_match, drive: string) => `${drive.toLowerCase()}:`
    );

    return alias === session ? null : alias;
  }

  const link = path.join(fx.root, "alias", path.basename(session));
  fs.mkdirSync(path.dirname(link), { recursive: true });

  try {
    fs.symlinkSync(session, link, "dir");
  } catch (error) {
    if (["EPERM", "EACCES"].includes(errorCode(error) ?? "")) {
      return null;
    }

    throw error;
  }

  return link;
};

const io = (fx: Fixture, stdout: string[], stderr: string[]) => ({
  cwd: fx.root,
  home: fx.root,
  env: fx.env,
  stdout: (text: string) => stdout.push(text),
  stderr: (text: string) => stderr.push(text),
});

// SECTION: core — measureRuns/measureSides unit behaviour (no CLI, no --out).

test("round turns: measures rounds and per-round calls, host tokens and host turns for completed rounds only", () => {
  const fx = fixture();

  try {
    const session = makeSession(fx);
    writeRoundFixture(session);
    writeClaudeTranscript(fx, "host-1", [
      usageLine("pre", E0 + 500, 999, 1),
      usageLine("a", E0 + 1500, 100, 50),
    ]);
    const side = measureOne(fx, { session, host: "claude" });
    const key = reviewKey(session);
    assert.equal(side.session, session);
    assert.equal(side.nativeId, "host-1");
    assert.deepEqual(side.window, {
      startMs: E0,
      endMs: E0 + 21_000,
      pathForm: "canonical",
    });
    assert.deepEqual(side.rounds, { total: 2, byReview: { [key]: 2 } });
    assert.deepEqual(side.perRound, [
      { review: key, round: 1, calls: 2, hostTokens: 150, hostTurns: 1 },
      { review: key, round: 2, calls: 1, hostTokens: 0, hostTurns: 0 },
    ]);
    assert.equal(side.hostTokens, 1150);
    // Round 3 is unfinished: it stays out of the totals and is named as excluded.
    assert.deepEqual(side.unavailable, [
      `rounds: ${key} 3 excluded: no readable round result`,
    ]);
  } finally {
    fx.cleanup();
  }
});

test("measuring leaves session folders and host transcripts unchanged", () => {
  const fx = fixture();

  try {
    const session = makeSession(fx);
    writeRoundFixture(session);
    writeClaudeTranscript(fx, "host-1", [usageLine("a", E0 + 1500, 100, 50)]);
    const before = snapshot(fx.root);
    measureOne(fx, { session, host: "claude" });
    assert.deepEqual(snapshot(fx.root), before);
  } finally {
    fx.cleanup();
  }
});

test("a pre-session denial counts only in the headline and free text never counts; config and hook count separately", () => {
  const fx = fixture();

  try {
    const session = makeSession(fx);
    writeRoundFixture(session);
    writeClaudeTranscript(
      fx,
      "host-1",
      [
        denialLine(E0 - 60_000, "config"),
        denialLine(E0 + 5000, "config"),
        denialLine(E0 + 6000, "hook"),
        denialLine(E0 + 7000, "mystery"),
        "the call was denied, toolDenialKind noted in free text",
        JSON.stringify({ type: "user", text: "permission denied" }),
      ],
      [denialLine(E0 + 7500, "config")]
    );
    const side = measureOne(fx, { session, host: "claude" });
    assert.deepEqual(side.denials, {
      config: 3,
      hook: 1,
      other: 1,
      inWindow: { config: 2, hook: 1, other: 1 },
    });
  } finally {
    fx.cleanup();
  }
});

test("resolves a relative session against the pairs.json folder and attributes its rounds", () => {
  const fx = fixture();

  try {
    const session = makeSession(fx);
    writeRoundFixture(session);
    const pairsDir = path.join(fx.root, "pairs");
    fs.mkdirSync(pairsDir);

    const side = measureOne(
      fx,
      { session: path.relative(pairsDir, session), host: "claude" },
      { baseDir: pairsDir }
    );

    assert.equal(side.session, session);
    assert.equal(side.perRound[0]?.calls, 2);
  } finally {
    fx.cleanup();
  }
});

test("fails the run naming the side when the session folder is missing or the manifest is invalid", () => {
  const fx = fixture();

  try {
    const missing = path.join(fx.root, "missing-session");
    assert.throws(
      () => measureSides(fx, [{ session: missing, host: "claude" }]),
      /pair "plan" side "side-0": session folder missing/u
    );
    const session = makeSession(fx);
    writeDb(session, (tx) => {
      writeManifestBody(tx, {
        schemaVersion: 1,
        folderName: "other-name",
        sessionId: "host-1",
        safeSessionId: "host-1",
        repositoryRoot: fx.root,
      });
    });
    assert.throws(
      () => measureSides(fx, [{ session, host: "claude" }]),
      /pair "plan" side "side-0": Session manifest/u
    );
  } finally {
    fx.cleanup();
  }
});

test("alias path forms: measures through an alias and records canonical or as-given", (t) => {
  for (const form of ["canonical", "as-given"] as const) {
    const fx = fixture();

    try {
      const session = makeSession(fx);
      const alias = aliasOf(fx, session);

      if (alias === undefined || alias === null || alias === "") {
        t.skip("no alias path can be created on this host");

        return;
      }

      writeRoundFixture(session, form === "as-given" ? alias : session);
      const side = measureOne(fx, { session: alias, host: "claude" });
      assert.equal(side.window.pathForm, form, form);
      assert.equal(side.perRound[0]?.calls, 2, form);

      if (form === "canonical") {
        assert.equal(side.session, session);
      } else {
        assert.equal(side.perRound[0]?.review, reviewKey(alias));
      }
    } finally {
      fx.cleanup();
    }
  }
});

test("a moved session keeps its rounds but drops per-round calls with a no round starts reason", () => {
  const fx = fixture();

  try {
    const session = makeSession(fx);
    writeRoundFixture(session, path.join(fx.root, "old-folder"));
    writeClaudeTranscript(fx, "host-1", [usageLine("a", E0 + 1500, 100, 50)]);
    const side = measureOne(fx, { session, host: "claude" });
    const key = reviewKey(session);
    assert.equal(side.rounds.total, 2);
    assert.deepEqual(side.perRound, [
      { review: key, round: 1 },
      { review: key, round: 2 },
    ]);
    assert.deepEqual(side.unavailable, [
      `rounds: ${key} 3 excluded: no readable round result`,
      `perRound: ${key} 1 calls: no round starts`,
      `perRound: ${key} 1 hostTurns: no round starts`,
      `perRound: ${key} 1 hostTokens: no round starts`,
      `perRound: ${key} 2 calls: no round starts`,
      `perRound: ${key} 2 hostTurns: no round starts`,
      `perRound: ${key} 2 hostTokens: no round starts`,
    ]);
  } finally {
    fx.cleanup();
  }
});

test("round turns: a Claude side without a host transcript reports the missing transcript and partial cost", () => {
  const fx = fixture();

  try {
    const session = makeSession(fx);
    writeRoundFixture(session);
    const side = measureOne(fx, { session, host: "claude" });
    assert.deepEqual(side.denials, { unavailable: "host transcript missing" });
    assert.equal(side.hostTokens, undefined);
    assert.equal(side.cost.partial, true);
    assert.ok(side.unavailable.includes("denials: host transcript missing"));
    assert.ok(side.unavailable.includes("hostTokens: host id file missing"));
    assert.ok(
      side.unavailable.includes(
        `perRound: ${reviewKey(session)} 1 hostTurns: host id file missing`
      )
    );
    assert.equal(side.perRound[0]?.hostTurns, undefined);
  } finally {
    fx.cleanup();
  }
});

test("an agy side reports no denial marker and no host tokens", () => {
  const fx = fixture();

  try {
    const session = makeSession(fx);
    writeRoundFixture(session);
    const side = measureOne(fx, { session, host: "agy", nativeId: "conv-1" });
    assert.deepEqual(side.denials, { unavailable: "no denial marker" });
    assert.equal(side.hostTokens, undefined);
    assert.equal(side.cost.partial, true);
    assert.ok(side.unavailable.includes("denials: no denial marker"));
  } finally {
    fx.cleanup();
  }
});

test("nativeId selects the host transcript instead of the manifest session id", () => {
  const fx = fixture();

  try {
    const session = makeSession(fx, { sessionId: "manifest-id" });
    writeRoundFixture(session);
    writeClaudeTranscript(fx, "native-1", [usageLine("a", E0 + 1500, 100, 50)]);

    const side = measureOne(fx, {
      session,
      host: "claude",
      nativeId: "native-1",
    });

    assert.equal(side.nativeId, "native-1");
    assert.equal(side.hostTokens, 150);
  } finally {
    fx.cleanup();
  }
});

// Marks a stored capture as written by one claude host session, as diagnostics captures are.
const tagHostSession = (session: string, name: string, hostId: string) => {
  const capture = readDb(session, (db) =>
    getDoc(db, "diagnostics", `${CAPTURE_PREFIX}${name}.json`)
  );

  const tagged: JsonObject = isRecord(capture) ? { ...capture } : {};

  tagged["host"] = "claude";
  tagged["hostId"] = hostId;
  tagged["hostThread"] = hostThreadOf("claude", hostId, session);
  storeCapture(session, `${name}.json`, tagged);
};

test("captures from a second host session leave the measurement on the rendering host session only", () => {
  const fx = fixture();

  try {
    const session = makeSession(fx);
    writeRoundFixture(session);

    for (const name of ["review-1", "ledger"]) {
      tagHostSession(session, name, "host-1");
    }

    for (const name of ["review-2", "review-3"]) {
      tagHostSession(session, name, "host-other");
    }

    writeClaudeTranscript(fx, "host-1", [usageLine("a", E0 + 1500, 100, 50)]);
    writeClaudeTranscript(fx, "host-other", [
      usageLine("b", E0 + 10_500, 7000, 3000),
    ]);

    const side = measureOne(fx, { session, host: "claude" });
    assert.equal(side.hostTokens, 150);
    assert.deepEqual(side.perRound[0], {
      review: reviewKey(session),
      round: 1,
      calls: 2,
      hostTokens: 150,
      hostTurns: 1,
    });
    assert.equal(side.perRound[1]?.hostTokens, undefined);
    assert.ok(!side.unavailable.some((reason) => reason.includes("unread")));
  } finally {
    fx.cleanup();
  }
});

test("a side whose host id is invalid still gets a rendering host record", () => {
  const fx = fixture();

  try {
    const session = makeSession(fx);
    writeRoundFixture(session);
    tagHostSession(session, "review-2", "host-other");

    const side = measureOne(fx, {
      session,
      host: "claude",
      nativeId: "bad id",
    });

    assert.equal(side.hostTokens, undefined);
    assert.ok(side.unavailable.includes("hostTokens: invalid host id"));
  } finally {
    fx.cleanup();
  }
});

test("prices every host and reviewer unit from the given pricing table and ignores a config pricing override", () => {
  const fx = fixture();

  try {
    const session = makeSession(fx);
    writeRoundFixture(session);
    writeClaudeTranscript(fx, "host-1", [
      usageLine("pre", E0 + 500, 999, 1),
      usageLine("a", E0 + 1500, 100, 50),
    ]);
    writeJson(path.join(fx.root, "skills", "dispatch", "config.local.jsonc"), {
      pricing: { m: { rates: { input: 1000, output: 1000 } } },
    });
    const side = measureOne(fx, { session, host: "claude" });
    assert.equal(side.cost.priced, true);
    assert.equal(side.cost.unpricedUnits, 0);
    assert.ok(
      Math.abs(side.cost.low - FIXTURE_COST) < 1e-12,
      `${side.cost.low} vs ${FIXTURE_COST}`
    );
    assert.equal(side.cost.high, side.cost.low);
  } finally {
    fx.cleanup();
  }
});

// SECTION: efficiency — cost scope, efficiency denominators, verification, and comparison limits.

test("Matched comparisons disclose cost scope and basis", async () => {
  const fx = fixture();

  try {
    const dbFile = path.join(
      fx.root,
      ".local",
      "share",
      "opencode",
      "opencode.db"
    );

    fs.mkdirSync(path.dirname(dbFile), { recursive: true });
    const db = new DatabaseSync(dbFile);

    try {
      db.exec("CREATE TABLE session_v2 (id TEXT, parent_id TEXT)");
      db.exec(
        "CREATE TABLE session_message (id TEXT, session_id TEXT, type TEXT, time_created INTEGER, data TEXT)"
      );
      db.prepare("INSERT INTO session_message VALUES (?, ?, ?, ?, ?)").run(
        "row-1",
        "delegate-1",
        "assistant",
        E0 + 1,
        JSON.stringify({
          model: { providerID: "route", id: "m" },
          tokens: { input: 1000, output: 0 },
        })
      );
    } finally {
      db.close();
    }

    const parsed = readDelegateSession({
      platform: "opencode",
      sessionId: "delegate-1",
      startMs: E0,
      endMs: E0 + 10,
      resumed: false,
      home: fx.root,
      env: () => {},
      fs: nodeHostUsageFs,
      budget: { remaining: 100_000 },
    });

    assert.equal(parsed.complete, true);
    const qualified = makeSession(fx);

    const generic = makeSession(fx, {
      name: `${SESSION}-generic`,
      sessionId: "host-2",
    });

    const delegate = {
      ...reviewRun("valid-subject"),
      platform: "opencode",
      model: "route/m",
    };

    const skillRoot = path.join(fx.root, "skill");
    writeJson(path.join(skillRoot, "config.jsonc"), { diagnostics: true });
    let now = E0;

    const observer = defined(
      observeTool(
        qualified,
        "review",
        "run",
        "plan",
        cliDeps({
          skillRoot,
          clock: () => now,
          delegate: async () => {
            await Promise.resolve();

            return {
              outcome: {
                status: "ok",
                text: "answer",
                sessionId: null,
              },
              invocations: [
                {
                  platform: "opencode",
                  model: "route/m",
                  effort: null,
                  mode: "cli",
                  launched: true,
                  outcome: "ok",
                  // eslint-disable-next-line typescript/no-unsafe-assignment -- fixture/mock boundary: values are validated by helpers before use.
                  usage: defined(parsed.usage),
                },
              ],
            };
          },
        })
      )
    );

    await observer.deps.delegate(
      "opencode",
      delegateRequest({
        logPath: path.join(qualified, "logs", "opencode[0].log"),
      }),
      "cli"
    );
    now += 10;
    observer.finish({ ok: true, exit: 0, summary: "done", value: null });
    const later = Date.parse("2021-01-01T00:00:00.000Z");
    writeCapture(
      generic,
      "run",
      { start: later, end: later + 10 },
      delegate.phase,
      [
        {
          ...delegate,
          usage: { input: 1000, output: 0 },
          reportedModels: ["m"],
          usageSource: "stdout",
          coverage: ["transcript unavailable"],
        },
        {
          ...delegate,
          attempt: 2,
          usage: { input: 1000, output: 0, cacheWrite: 1000 },
          usageSource: "stdout",
        },
      ]
    );

    const table = {
      ...PRICING,
      models: {
        m: {
          ...PRICING.models.m,
          periods: [
            {
              from: "2021-01-01",
              rates: {
                input: 20,
                output: 10,
                cacheWrite5m: 10,
                cacheWrite1h: 30,
              },
            },
          ],
        },
        "route/m": {
          rates: { input: 2, output: 10 },
          periods: [{ from: "2020-01-01", rates: { input: 100, output: 10 } }],
        },
      },
    };

    const comparison = measureSides(
      fx,
      [
        { session: qualified, host: "claude" },
        { session: generic, host: "claude" },
      ],
      { pricing: JSON.stringify(table) }
    );

    const pair = defined(comparison.pairs[0]);
    const left = defined(pair.sides[0]);
    const right = defined(pair.sides[1]);

    const report = fs.readFileSync(
      writeDiagnosticsPair(
        qualified,
        sessionFacts(qualified, foldLedger(qualified), "measured"),
        resolvePricing(table, undefined)
      ).path,
      "utf-8"
    );

    assert.equal(left.cost.low, 0.1);
    assert.equal(right.cost.low, 0.05);
    assert.equal(right.cost.high, 0.07);
    assert.ok(right.cost.coverage.reasons.includes("bounded cost range"));
    assert.match(report, /Estimated cost .*~\$0\.10/u);
    assert.match(report, /1 qualified, 0 wildcard, 0 generic/u);
    assert.deepEqual(left.cost.rateBasis.matches, ["qualified"]);
    assert.deepEqual(right.cost.rateBasis.matchCounts, {
      qualified: 0,
      wildcard: 0,
      generic: 2,
    });
    assert.deepEqual(left.cost.rateBasis.periods, ["2020-01-01"]);
    assert.deepEqual(right.cost.rateBasis.periods, ["2021-01-01"]);
    assert.match(
      report,
      /Coverage warning: partial \(host usage unavailable, subagent usage unavailable\)/u
    );
    assert.deepEqual(left.cost.coverage.reasons, [
      "host usage unavailable",
      "subagent usage unavailable",
    ]);
    assert.equal(right.cost.coverage.sources["stdout fallback"], 1);
    assert.ok(
      pair.comparisonLimits.includes("effective tariff periods differ")
    );
    assert.ok(pair.comparisonLimits.includes("usage coverage differs"));
    const markdown = renderComparison(comparison);
    assert.match(
      markdown,
      /\| Cost \(USD\) \| ~\$0\.10 \(partial\) \| ~\$0\.05–\$0\.07 \(partial\) \|/u
    );

    for (const limit of pair.comparisonLimits) {
      assert.ok(markdown.includes(limit));
    }

    assert.match(markdown, /host usage unavailable.*delegate stdout fallback/u);
    assert.match(markdown, /2020-01-01.*1 qualified.*2021-01-01.*2 generic/u);
    assert.doesNotMatch(markdown, /Comparable priced subtotal/u);
  } finally {
    fx.cleanup();
  }
});

test("an unpriced host unit with usage available marks cost partial", () => {
  const fx = fixture();

  try {
    const session = makeSession(fx);
    writeRoundFixture(session);
    writeClaudeTranscript(fx, "host-1", [usageLine("a", E0 + 1500, 100, 50)]);

    const otherOnly = JSON.stringify({
      ...PRICING,
      models: { other: { rates: { input: 1, output: 1 } } },
    });

    const side = measureOne(
      fx,
      { session, host: "claude" },
      { pricing: otherOnly }
    );

    assert.equal(side.cost.priced, false);
    assert.equal(side.cost.partial, true);
    assert.ok(side.cost.reasons.includes("unpriced model"));
  } finally {
    fx.cleanup();
  }
});

test("a priced delegate unit with transcript-unavailable coverage marks cost partial with its reason", () => {
  const fx = fixture();

  try {
    const session = makeSession(fx);
    writeRoundFixture(session);
    writeClaudeTranscript(fx, "host-1", [usageLine("a", E0 + 1500, 100, 50)]);
    writeCapture(
      session,
      "delegate",
      { start: E0 + 3000, end: E0 + 3500 },
      undefined,
      [
        {
          phase: "delegate-run",
          attempt: 1,
          platform: "claude",
          model: "m",
          mode: "cli",
          surface: "cli",
          launched: true,
          outcome: "ok",
          slot: "claude[1]",
          usage: { input: 100, output: 50 },
          coverage: ["transcript unavailable"],
        },
      ]
    );
    const side = measureOne(fx, { session, host: "claude" });
    assert.equal(side.cost.priced, true);
    assert.equal(side.cost.partial, true);
    assert.ok(
      side.cost.reasons.includes("delegate coverage: transcript unavailable")
    );
  } finally {
    fx.cleanup();
  }
});

// SECTION: cli — runMeasureRuns, --out guards, and comparison artifacts.

test("a missing pricing file fails the run naming the file", () => {
  const fx = fixture();

  try {
    const session = makeSession(fx);
    writeRoundFixture(session);
    writeJson(path.join(fx.root, "pairs.json"), {
      pricing: "missing/pricing.json",
      pairs: [
        {
          name: "plan",
          sides: [{ label: "historical", session, host: "claude" }],
        },
      ],
    });

    const stdout: string[] = [];
    const stderr: string[] = [];

    assert.equal(
      runMeasureRuns(
        [path.join(fx.root, "pairs.json"), "--out", path.join(fx.root, "out")],
        io(fx, stdout, stderr)
      ),
      1
    );
    assert.match(stderr.join(""), /missing[\\/]pricing\.json/u);
    assert.equal(
      fs.existsSync(path.join(fx.root, "out", "comparison.json")),
      false
    );
  } finally {
    fx.cleanup();
  }
});

// Runs the CLI for one side; pricing.json and pairs.json sit in the fixture root, which is the working directory.
const runSingleSide = (fx: Fixture, session: string, out: string) => {
  writeJson(path.join(fx.root, "pricing.json"), PRICING);
  writeJson(path.join(fx.root, "pairs.json"), {
    pricing: "pricing.json",
    pairs: [
      {
        name: "plan",
        sides: [{ label: "historical", session, host: "claude" }],
      },
    ],
  });

  const stdout: string[] = [];
  const stderr: string[] = [];

  const code = runMeasureRuns(
    [path.join(fx.root, "pairs.json"), "--out", out],
    io(fx, stdout, stderr)
  );

  return { code, stderr: stderr.join("") };
};

test("refuses an --out folder inside a measured session folder before writing", () => {
  const fx = fixture();

  try {
    const session = makeSession(fx);
    writeRoundFixture(session);
    writeClaudeTranscript(fx, "host-1", [usageLine("a", E0 + 1500, 100, 50)]);
    const out = path.join(session, "comparison");
    const result = runSingleSide(fx, session, out);
    assert.equal(result.code, 1);
    assert.match(
      result.stderr,
      /--out must not be inside or equal a measured session folder/u
    );
    assert.equal(fs.existsSync(out), false);
  } finally {
    fx.cleanup();
  }
});

test("refuses an --out folder inside or equal to a host store before writing", () => {
  const fx = fixture();

  try {
    const session = makeSession(fx);
    writeRoundFixture(session);
    writeClaudeTranscript(fx, "host-1", [usageLine("a", E0 + 1500, 100, 50)]);

    for (const out of [
      path.join(fx.claudeConfig, "comparison"),
      fx.claudeConfig,
    ]) {
      const result = runSingleSide(fx, session, out);
      assert.equal(result.code, 1);
      assert.match(
        result.stderr,
        /--out must not be inside or equal a host store/u
      );
    }

    assert.equal(
      fs.existsSync(path.join(fx.claudeConfig, "comparison")),
      false
    );
  } finally {
    fx.cleanup();
  }
});

test("a corrupt capture marks cost partial and calls and host tokens partial in the entries and comparison.md", () => {
  const fx = fixture();

  try {
    const session = makeSession(fx);
    writeRoundFixture(session);
    writeClaudeTranscript(fx, "host-1", [usageLine("a", E0 + 1500, 100, 50)]);
    storeCapture(session, "broken.json", { unexpected: true });
    const side = measureOne(fx, { session, host: "claude" });
    assert.equal(side.cost.priced, true);
    assert.equal(side.cost.partial, true);
    assert.ok(side.cost.reasons.includes("captures partial"));
    assert.ok(
      side.unavailable.includes("perRound calls partial: captures partial (1)")
    );
    assert.ok(
      side.unavailable.includes("hostTokens partial: captures partial (1)")
    );
    const out = path.join(fx.root, "out");
    assert.equal(runSingleSide(fx, session, out).code, 0);
    const md = fs.readFileSync(path.join(out, "comparison.md"), "utf-8");
    assert.match(md, /^\| Calls in rounds \| 3 \(partial\) \|$/mu);
    assert.match(md, /^\| Host tokens in rounds \| 150 \(partial\) \|$/mu);
  } finally {
    fx.cleanup();
  }
});

test("an unparsed host transcript line marks host tokens partial in the entry and comparison.md", () => {
  const fx = fixture();

  try {
    const session = makeSession(fx);
    writeRoundFixture(session);
    writeClaudeTranscript(fx, "host-1", [
      usageLine("a", E0 + 1500, 100, 50),
      "not json",
    ]);
    const side = measureOne(fx, { session, host: "claude" });
    assert.ok(side.unavailable.includes("hostTokens partial: unparsed lines"));
    const out = path.join(fx.root, "out");
    assert.equal(runSingleSide(fx, session, out).code, 0);
    assert.match(
      fs.readFileSync(path.join(out, "comparison.md"), "utf-8"),
      /^\| Host tokens in rounds \| 150 \(partial\) \|$/mu
    );
  } finally {
    fx.cleanup();
  }
});

test("a round with an unreadable round.json or findings.json is excluded and named once", () => {
  for (const file of ["round.json", "findings.json"]) {
    const fx = fixture();

    try {
      const session = makeSession(fx);
      writeRoundFixture(session);
      writeText(
        path.join(session, ".state", "reviews", REVIEW, "round-2", file),
        "{not json"
      );
      writeClaudeTranscript(fx, "host-1", [usageLine("a", E0 + 1500, 100, 50)]);
      const side = measureOne(fx, { session, host: "claude" });
      const key = reviewKey(session);
      assert.deepEqual(side.rounds, { total: 1, byReview: { [key]: 1 } }, file);
      assert.deepEqual(
        side.perRound.map((row) => row.round),
        [1],
        file
      );

      const namedCount = (round: number) =>
        side.unavailable.filter(
          (entry) =>
            entry ===
            `rounds: ${key} ${round} excluded: no readable round result`
        ).length;

      assert.equal(namedCount(2), 1, file);
      assert.equal(namedCount(3), 1, file);
    } finally {
      fx.cleanup();
    }
  }
});

// Symlink creation can be refused on Windows hosts without developer mode; the test is then skipped, as the alias test is.
const linkOrSkip = (
  t: { skip: (message?: string) => void },
  target: string,
  link: string
) => {
  try {
    fs.symlinkSync(target, link, "file");

    return true;
  } catch (error) {
    if (["EPERM", "EACCES"].includes(errorCode(error) ?? "")) {
      t.skip("no symlink permission on this host");

      return false;
    }

    throw error;
  }
};

for (const name of ["comparison.json", "comparison.md"]) {
  test(`refuses an --out whose ${name} is a symbolic link and writes nothing`, (t) => {
    const fx = fixture();

    try {
      const session = makeSession(fx);
      writeRoundFixture(session);
      writeClaudeTranscript(fx, "host-1", [usageLine("a", E0 + 1500, 100, 50)]);
      const target = path.join(fx.root, "elsewhere.txt");
      writeText(target, "original");
      const out = path.join(fx.root, "out");
      fs.mkdirSync(out);

      if (!linkOrSkip(t, target, path.join(out, name))) {
        return;
      }

      const result = runSingleSide(fx, session, out);
      assert.equal(result.code, 1);
      assert.match(result.stderr, /symbolic link/u);
      assert.equal(fs.readFileSync(target, "utf-8"), "original");

      const other =
        name === "comparison.json" ? "comparison.md" : "comparison.json";

      assert.equal(fs.existsSync(path.join(out, other)), false);
    } finally {
      fx.cleanup();
    }
  });
}

test("a subagent-only note leaves host tokens unflagged while cost stays partial", () => {
  const fx = fixture();

  try {
    const session = makeSession(fx);
    writeRoundFixture(session);
    writeClaudeTranscript(
      fx,
      "host-1",
      [usageLine("a", E0 + 1500, 100, 50)],
      ["not json"]
    );
    const side = measureOne(fx, { session, host: "claude" });
    assert.equal(side.cost.partial, true);
    assert.ok(side.cost.reasons.includes("unparsed lines"));
    assert.equal(
      side.unavailable.some((entry) => entry.startsWith("hostTokens partial:")),
      false
    );
    const out = path.join(fx.root, "out");
    assert.equal(runSingleSide(fx, session, out).code, 0);
    assert.match(
      fs.readFileSync(path.join(out, "comparison.md"), "utf-8"),
      /^\| Host tokens in rounds \| 150 \|$/mu
    );
  } finally {
    fx.cleanup();
  }
});

test("comparison and report reject the same malformed host model attribution", () => {
  const fx = fixture();

  try {
    const session = makeSession(fx);
    const end = E0 + 2000;
    writeCapture(session, "work", { start: E0, end }, "review-run-plan");
    writeClaudeTranscript(fx, "host-1", [
      usageLine("host", E0 + 1000, 100, 5, "https://route/m"),
    ]);
    const side = measureOne(fx, { session, host: "claude" });

    const deps = cliDeps({
      orchestrator: orchestratorFor("claude", () => {}),
      clock: () => end,
      env: { ...fx.env, CLAUDE_CODE_SESSION_ID: "host-1" },
      hostUsageFs: nodeHostUsageFs,
    });

    const run = sessionFacts(session, foldLedger(session), "measured", {
      manifest: readManifest(session),
      deps,
    });

    const report = fs.readFileSync(
      writeDiagnosticsPair(session, run, resolvePricing(PRICING, undefined))
        .path,
      "utf-8"
    );

    assert.match(report, /Estimated cost .*— .*priced 0 · unpriced 1/u);
    assert.equal(side.hostTokens, 105);
    assert.equal(side.cost.pricedUnits, 0);
    assert.equal(side.cost.unpricedUnits, 1);
    assert.ok(side.cost.reasons.includes("unpriced model"));
  } finally {
    fx.cleanup();
  }
});

test("writes comparison.json and comparison.md with pair tables, per-round rows and confounds", () => {
  const fx = fixture();

  try {
    const plan = makeSession(fx);
    writeRoundFixture(plan);
    writeClaudeTranscript(fx, "host-1", [usageLine("a", E0 + 1500, 100, 50)]);

    const replay = makeSession(fx, {
      name: "20200101T0001Z-plan-replay",
      sessionId: "host-2",
    });

    writeRoundFixture(replay);
    writeClaudeTranscript(fx, "host-2", [usageLine("b", E0 + 1500, 40, 10)]);
    writeJson(path.join(fx.root, "pricing.json"), PRICING);
    writeJson(path.join(fx.root, "pairs.json"), {
      pricing: "pricing.json",
      pairs: [
        {
          name: "plan",
          sides: [
            { label: "historical", session: plan, host: "claude" },
            { label: "p3-desktop", session: replay, host: "claude" },
          ],
        },
      ],
      confounds: ["one run per side"],
    });

    const stdout: string[] = [];
    const stderr: string[] = [];

    const out = path.join(fx.root, "out");
    assert.equal(
      runMeasureRuns(
        [path.join(fx.root, "pairs.json"), "--out", out],
        io(fx, stdout, stderr)
      ),
      0,
      stderr.join("")
    );

    // eslint-disable-next-line typescript/no-unsafe-assignment -- fixture/mock boundary: values are validated by helpers before use.
    const comparison: Comparison = JSON.parse(
      fs.readFileSync(path.join(out, "comparison.json"), "utf-8")
    );

    assert.deepEqual(comparison.pricing, {
      path: "pricing.json",
      asOf: PRICING.asOf,
    });
    assert.deepEqual(comparison.confounds, ["one run per side"]);
    assert.deepEqual(
      comparison.pairs.map((pair) => pair.sides.map((side) => side.label)),
      [["historical", "p3-desktop"]]
    );
    assert.ok(
      defined(comparison.pairs[0]).comparisonLimits.includes(
        "verification evidence unavailable"
      )
    );
    const md = fs.readFileSync(path.join(out, "comparison.md"), "utf-8");
    assert.match(md, /^## plan$/mu);
    assert.match(md, /^\| Metric \| historical \| p3-desktop \|$/mu);
    assert.match(md, /^\| Rounds \| 2 \| 2 \|$/mu);
    assert.doesNotMatch(md, /^\| Comparable priced subtotal \(USD\) \|/mu);
    assert.match(md, /^### Per-round$/mu);
    assert.match(md, /^## Confounds$/mu);
    assert.match(md, /^- one run per side$/mu);
    assert.match(md, /Pricing: `pricing\.json` as of 2026-11-19/u);
  } finally {
    fx.cleanup();
  }
});

// SECTION: legacy sessions are skipped, never measured

const measuredDatabaseSession = (fx: Fixture, n: number) => {
  const session = makeSession(fx, {
    name: `20200101T000${n}Z-plan-side-${n}`,
    sessionId: `host-${n}`,
  });

  writeRoundFixture(session);
  writeClaudeTranscript(fx, `host-${n}`, [usageLine("a", E0 + 1500, 100, 50)]);

  return session;
};

test("a legacy side beside a database side is skipped, listed apart from comparison limits and leaves its pair uncompared", () => {
  const fx = fixture();

  try {
    const legacy = makeLegacySession(fx, "20200101T0009Z-plan-legacy");
    const measured = measuredDatabaseSession(fx, 1);

    const comparison = measureSides(fx, [
      { session: legacy, host: "claude" },
      { session: measured, host: "claude" },
    ]);

    assert.deepEqual(comparison.skipped, [
      { pair: "plan", side: "side-0", reason: "legacy-session" },
    ]);
    assert.deepEqual(
      defined(comparison.pairs[0]).sides.map((side) => side.label),
      ["side-1"]
    );
    assert.deepEqual(defined(comparison.pairs[0]).comparisonLimits, []);

    const md = renderComparison(comparison);
    assert.match(md, /^## Skipped sides$/mu);
    assert.match(md, /^- plan \/ side-0: legacy-session$/mu);
    assert.match(md, /^- plan: not compared, 1 measured side\(s\)$/mu);
    assert.doesNotMatch(md, /^## plan$/mu);
    assert.doesNotMatch(md, /Comparison limits/u);
  } finally {
    fx.cleanup();
  }
});

test("three sides with one legacy compare the two measured sides under the limits those two earn", () => {
  const fx = fixture();

  try {
    const legacy = makeLegacySession(fx, "20200101T0009Z-plan-legacy");
    const first = measuredDatabaseSession(fx, 1);
    const second = measuredDatabaseSession(fx, 2);

    const sides = [first, second].map((session) => ({
      session,
      host: "claude",
    }));

    const withLegacy = measureSides(fx, [
      { session: legacy, host: "claude" },
      ...sides,
    ]);

    const measuredOnly = measureSides(fx, sides);

    assert.deepEqual(
      withLegacy.skipped.map(({ side }) => side),
      ["side-0"]
    );
    assert.deepEqual(
      defined(withLegacy.pairs[0]).sides.map((side) => side.label),
      ["side-1", "side-2"]
    );
    assert.deepEqual(
      defined(withLegacy.pairs[0]).comparisonLimits,
      defined(measuredOnly.pairs[0]).comparisonLimits
    );
    assert.deepEqual(measuredOnly.skipped, []);

    const md = renderComparison(withLegacy);
    assert.match(md, /^## plan$/mu);
    assert.match(md, /^\| Metric \| side-1 \| side-2 \|$/mu);
    assert.doesNotMatch(md, /not compared/u);
  } finally {
    fx.cleanup();
  }
});

test("two legacy sides leave a pair with no measured side, listed and not compared", () => {
  const fx = fixture();

  try {
    const sides = ["a", "b"].map((suffix) => ({
      session: makeLegacySession(fx, `20200101T0009Z-plan-legacy-${suffix}`),
      host: "claude",
    }));

    const comparison = measureSides(fx, sides);

    assert.equal(comparison.skipped.length, 2);
    assert.deepEqual(defined(comparison.pairs[0]).sides, []);

    const md = renderComparison(comparison);
    assert.match(md, /^- plan: not compared, 0 measured side\(s\)$/mu);
    assert.doesNotMatch(md, /^## plan$/mu);
  } finally {
    fx.cleanup();
  }
});

test("a refusal other than legacy-session still aborts the run", () => {
  const fx = fixture({ files: true });

  try {
    const notDatabase = sessionFolder(fx, "20200101T0008Z-plan-corrupt");
    writeText(path.join(notDatabase, "session.db"), "not a database");

    assert.throws(
      () => measureSides(fx, [{ session: notDatabase, host: "claude" }]),
      /pair "plan" side "side-0"/u
    );
  } finally {
    fx.cleanup();
  }
});

test("Efficiency measures keep their denominators and evidence", () => {
  const fx = fixture();

  try {
    const session = makeSession(fx);
    writeRound(session, 1, true);
    writeRound(session, 2, true);
    const roundDir = path.join(session, ".state", "reviews", REVIEW, "round-1");
    writeJson(path.join(roundDir, "round.json"), {
      round: 1,
      generation: 2,
      cap: 4,
      roster: [{ slot: "claude[0]" }, { slot: "native[0]" }],
    });
    writeJson(path.join(roundDir, "gen-2", "slots", "native.json"), {
      slot: "native[0]",
      state: "native",
    });
    writeJson(path.join(roundDir, "findings.json"), {
      findings: [
        { id: "f1", recurrence: { of: "old" } },
        { id: "f2", recurrence: { of: "old" } },
      ],
    });
    writeClaudeTranscript(fx, "host-1", [usageLine("host", E0 + 1100, 30, 5)]);
    writeCapture(
      session,
      "work",
      { start: E0 + 1000, end: E0 + 4000 },
      "review-run-plan",
      [
        {
          ...reviewRun(subjectFor(session, 1, 2)),
          startMs: 1000,
          endMs: 2000,
          outcome: "timeout",
          responses: [
            {
              stage: "unattributed",
              role: "delegate",
              basis: "claude-assistant-message",
              coverage: "partial",
              observed: 2,
              uncachedInput: 20,
            },
          ],
        },
        {
          ...reviewRun(subjectFor(session, 1, 2)),
          slot: "claude[1]",
          targetSlot: "native[0]",
          startMs: 2000,
          endMs: 6000,
          usage: { input: 700, output: 5 },
        },
        {
          ...reviewRun(subjectFor(session, 1, 2)),
          attempt: 2,
          startMs: 3000,
          endMs: 4000,
        },
        { ...reviewRun(subjectFor(session, 1)), startMs: 0, endMs: 9999 },
      ]
    );

    const comparison = measureSides(fx, [
      { session, host: "claude" },
      { session, host: "claude" },
    ]);

    const { efficiency } = defined(defined(comparison.pairs[0]).sides[0]);
    assert.equal(efficiency.matchedUncachedInput, 50);
    assert.equal(efficiency.responseEvents.matchedObserved, 3);
    assert.equal(efficiency.uncachedInputPerResponse, 50 / 3);
    assert.equal(efficiency.responseEvents.coverage, "partial");
    assert.deepEqual(efficiency.reviewOutcomes, {
      rounds: 2,
      accepted: 0,
      rejected: 0,
      recurring: 2,
    });
    assert.equal(efficiency.recovery.extraLaunches, 2);
    assert.equal(efficiency.recovery.reworkLaunches, 1);
    assert.deepEqual(efficiency.recovery.byCause["superseded generation"], {
      count: 1,
      cost: { low: 0.00007, high: 0.00007, partial: false },
    });
    assert.deepEqual(efficiency.recovery.byCause["timeout"], {
      count: 1,
      cost: { low: 0.00007, high: 0.00007, partial: false },
    });
    assert.deepEqual(efficiency.criticalPath, [
      {
        review: reviewKey(session),
        round: 1,
        elapsedMs: 5000,
        finishingSlot: "native[0]",
      },
      {
        review: reviewKey(session),
        round: 2,
        elapsedMs: null,
        finishingSlot: null,
      },
    ]);
    assert.equal(efficiency.verification, null);
    assert.match(
      renderComparison(comparison),
      /verification evidence unavailable/u
    );
  } finally {
    fx.cleanup();
  }
});

const status = (criterion: string, state: string) => ({
  criterion,
  state,
  evidence: "private evidence",
});

const reportResultName = (n: number) =>
  `.state/results/report-complete-00000000-0000-4000-8000-${String(n).padStart(12, "0")}.json`;

test("completed reports project only criterion states and disclose mismatches", () => {
  const fx = fixture();

  try {
    const session = makeSession(fx);
    const base = { session, host: "claude" };
    const source = "a".repeat(40);
    const body = (statuses: unknown[]) => ({ delivered: { source }, statuses });
    writeJson(
      path.join(session, reportResultName(1)),
      body([
        status("SC2", "manual"),
        status("contract", "verified"),
        status("SC1", "verified"),
      ])
    );
    writeJson(
      path.join(session, reportResultName(2)),
      body([status("SC1", "verified"), status("SC3", "manual")])
    );
    writeJson(
      path.join(session, reportResultName(3)),
      body([status("SC1", "verified"), status("SC2", "waived")])
    );
    writeJson(
      path.join(session, reportResultName(4)),
      body([status("SC1", "verified"), status("SC1", "missing")])
    );
    writeJson(path.join(session, reportResultName(5)), {
      delivered: null,
      statuses: [status("SC1", "verified")],
    });
    writeText(path.join(session, reportResultName(6)), "{[");
    writeText(
      path.join(session, reportResultName(7)),
      JSON.stringify(body([status("SC1", "verified")])) +
        " ".repeat(1024 * 1024)
    );
    fs.mkdirSync(path.join(session, reportResultName(8)));
    writeJson(
      path.join(session, reportResultName(9)),
      body([status("SC1", "pending")])
    );

    const withEvidence = (n: number) => ({
      ...base,
      reportComplete: reportResultName(n),
    });

    const pairWith = (n: number) =>
      measureSides(fx, [withEvidence(1), withEvidence(n)]);

    const matching = pairWith(1);
    assert.deepEqual(
      defined(defined(matching.pairs[0]).sides[0]).efficiency.verification,
      {
        verified: 1,
        inspected: 0,
        manual: 1,
        waived: 0,
        missing: 0,
        criteria: [
          { id: "SC1", state: "verified" },
          { id: "SC2", state: "manual" },
        ],
      }
    );
    assert.ok(
      !defined(matching.pairs[0]).comparisonLimits.some((limit) =>
        limit.startsWith("verification")
      )
    );
    assert.doesNotMatch(renderComparison(matching), /private evidence/u);

    for (const [number, limit] of [
      [2, "verification criteria differ"],
      [3, "verification states differ"],
    ] as const) {
      const comparison = pairWith(number);
      assert.ok(defined(comparison.pairs[0]).comparisonLimits.includes(limit));
      assert.ok(renderComparison(comparison).includes(limit));
    }

    for (const number of [4, 5, 6, 7, 8, 9, 10]) {
      assert.equal(
        measureOne(fx, withEvidence(number)).efficiency.verification,
        null
      );
    }

    assert.equal(
      measureOne(fx, { ...base, reportComplete: `../${reportResultName(1)}` })
        .efficiency.verification,
      null
    );

    const outside = path.join(fx.root, "outside-results");
    writeJson(
      path.join(outside, path.basename(reportResultName(1))),
      body([status("SC1", "verified")])
    );
    const escaped = makeSession(fx, { name: "20200101T0001Z-results-link" });
    fs.mkdirSync(path.join(escaped, ".state"));
    fs.symlinkSync(
      outside,
      path.join(escaped, ".state", "results"),
      "junction"
    );
    assert.equal(
      measureOne(fx, { ...withEvidence(1), session: escaped }).efficiency
        .verification,
      null
    );
  } finally {
    fx.cleanup();
  }
});

test("an inspected criterion counts as its own verification state", () => {
  const fx = fixture();

  try {
    const session = makeSession(fx);

    writeJson(path.join(session, reportResultName(1)), {
      delivered: { source: "a".repeat(40) },
      statuses: [status("SC1", "verified"), status("SC2", "inspected")],
    });

    const { verification } = measureOne(fx, {
      session,
      host: "claude",
      reportComplete: reportResultName(1),
    }).efficiency;

    assert.deepEqual(verification, {
      verified: 1,
      inspected: 1,
      manual: 0,
      waived: 0,
      missing: 0,
      criteria: [
        { id: "SC1", state: "verified" },
        { id: "SC2", state: "inspected" },
      ],
    });
  } finally {
    fx.cleanup();
  }
});

// SECTION: wall clock — whole-run span, its limits, and the summed tool-call duration.

const RESULT_ID = (n: number) =>
  `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

const atOffset = (ms: number) => new Date(E0 + ms).toISOString();

const wallSession = (fx: Fixture, n: number) =>
  makeSession(fx, {
    name: `20200101T00${String(n).padStart(2, "0")}Z-wall-clock`,
  });

const writeLedgerAt = (session: string, ats: string[]) => {
  writeDb(session, (tx) => {
    insertLedgerRows(
      tx,
      ats.map((at, index) => ({
        seq: index + 1,
        key: `note-${index}`,
        at,
        kind: "note",
        by: "tool",
        data: { text: "x" },
      }))
    );
  });
};

const touch = (file: string, offsetMs: number) => {
  fs.utimesSync(file, new Date(E0 + offsetMs), new Date(E0 + offsetMs));
};

const OK_REPORT = { delivered: { source: "a".repeat(40) }, statuses: [] };
const FAILED_REPORT = { statuses: [], reason: "refused" };

const resultPath = (session: string, tool: string, n: number) =>
  path.join(session, ".state", "results", `${tool}-${RESULT_ID(n)}.json`);

const writeResultAt = (
  session: string,
  tool: string,
  n: number,
  value: unknown,
  offsetMs: number
) => {
  const file = resultPath(session, tool, n);

  writeJson(file, value);
  touch(file, offsetMs);

  return file;
};

// Capture times here are offsets from session creation.
const writeTimedCapture = (
  session: string,
  name: string,
  capture: { start: number; end?: number },
  phases: { key: string; wallMs?: number }[]
) => {
  storeCapture(session, `${name}.json`, {
    capture: {
      state: capture.end === undefined ? "opened" : "completed",
      start: E0 + capture.start,
      ...(capture.end !== undefined && { end: E0 + capture.end }),
    },
    phases: phases.map((phase) => ({ name: "plan review", ...phase })),
    invocations: [],
    reviews: [],
  });
};

const writeCaptureAt = (
  session: string,
  name: string,
  capture: { start: number; end: number },
  phase: string | undefined
) => {
  writeTimedCapture(
    session,
    name,
    capture,
    phase === undefined ? [] : [{ key: phase }]
  );
};

interface WithWallClock {
  wallClock: { limits: string[] };
}

const hasLimit = (side: WithWallClock, pattern: RegExp) =>
  side.wallClock.limits.some((limit) => pattern.test(limit));

const ALWAYS_LIMITS = [
  /activity before session creation is unobserved/u,
  /activity after the latest evidence is unobserved/u,
  /result-file times are file modification times/u,
];

const NO_SUCCESS = /no successful report complete/u;

test("whole-run wall clock ends at the latest ledger, capture or result activity", () => {
  const fx = fixture();

  try {
    const cases: {
      name: string;
      build: (session: string) => void;
      end: number;
      lowerBound?: boolean;
      present?: RegExp[];
      absent?: RegExp[];
    }[] = [
      {
        name: "ledger record latest",
        build: (session) => {
          writeLedgerAt(session, [atOffset(10_000), atOffset(30_000)]);
          writeCaptureAt(
            session,
            "c1",
            { start: 1000, end: 20_000 },
            undefined
          );
        },
        end: 30_000,
        present: [NO_SUCCESS],
      },
      {
        name: "capture end latest",
        build: (session) => {
          writeLedgerAt(session, [atOffset(10_000)]);
          writeCaptureAt(
            session,
            "c1",
            { start: 30_000, end: 40_000 },
            "ledger-append"
          );
        },
        end: 40_000,
      },
      {
        name: "terminal result latest",
        build: (session) => {
          writeLedgerAt(session, [atOffset(10_000)]);
          writeResultAt(
            session,
            "worktree-cleanup",
            1,
            { cleaned: true },
            50_000
          );
        },
        end: 50_000,
      },
      {
        name: "after a successful report only the report time counts; later inspection and failed reports are excluded",
        build: (session) => {
          writeLedgerAt(session, [atOffset(10_000), atOffset(70_000)]);
          writeResultAt(session, "report-complete", 1, OK_REPORT, 60_000);
          writeResultAt(session, "report-complete", 2, FAILED_REPORT, 75_000);
          writeResultAt(session, "status-show", 3, { ok: true }, 90_000);
          writeCaptureAt(
            session,
            "c1",
            { start: 80_000, end: 85_000 },
            "status-show"
          );
        },
        end: 60_000,
        present: [
          /excluded after the terminal boundary: ledger records 1, captures 1/u,
        ],
        absent: [NO_SUCCESS],
      },
      {
        name: "a failed cleanup and its retry move the end",
        build: (session) => {
          writeResultAt(session, "report-complete", 1, OK_REPORT, 60_000);
          writeResultAt(
            session,
            "worktree-cleanup",
            2,
            { cleaned: false },
            100_000
          );
          writeResultAt(
            session,
            "worktree-cleanup",
            3,
            { cleaned: true },
            110_000
          );
        },
        end: 110_000,
      },
      {
        name: "a completed cleanup capture after the report extends the end",
        build: (session) => {
          writeResultAt(session, "report-complete", 1, OK_REPORT, 60_000);
          writeCaptureAt(
            session,
            "c1",
            { start: 100_000, end: 120_000 },
            "worktree-cleanup"
          );
        },
        end: 120_000,
        absent: [/opened captures after the terminal boundary/u],
      },
      {
        name: "an opened capture after the report is excluded and counted as possible cleanup",
        build: (session) => {
          writeResultAt(session, "report-complete", 1, OK_REPORT, 60_000);
          writeTimedCapture(session, "c1", { start: 120_000 }, []);
        },
        end: 60_000,
        lowerBound: true,
        present: [
          /opened captures after the terminal boundary: 1, may be trailing cleanup/u,
          /opened captures without an end: 1/u,
        ],
        absent: [/excluded after the terminal boundary/u],
      },
      {
        name: "recovery after a failed report with no later success ends at the recovery",
        build: (session) => {
          writeResultAt(session, "report-complete", 1, FAILED_REPORT, 60_000);
          writeLedgerAt(session, [atOffset(70_000)]);
          writeCaptureAt(
            session,
            "c1",
            { start: 71_000, end: 80_000 },
            "check-run"
          );
        },
        end: 80_000,
        present: [NO_SUCCESS],
      },
      {
        name: "recovery then a later successful report includes the recovery",
        build: (session) => {
          writeResultAt(session, "report-complete", 1, FAILED_REPORT, 60_000);
          writeLedgerAt(session, [atOffset(70_000)]);
          writeCaptureAt(
            session,
            "c1",
            { start: 71_000, end: 80_000 },
            "check-run"
          );
          writeResultAt(session, "report-complete", 2, OK_REPORT, 90_000);
        },
        end: 90_000,
        absent: [NO_SUCCESS],
      },
    ];

    const sessions: string[] = [];

    for (const [index, entry] of cases.entries()) {
      const session = wallSession(fx, index);
      sessions.push(session);
      entry.build(session);
      const side = measureOne(fx, { session, host: "claude" });
      assert.equal(side.wallClock.startMs, E0, entry.name);
      assert.equal(side.wallClock.endMs, E0 + entry.end, entry.name);
      assert.equal(side.wallClock.elapsedMs, entry.end, entry.name);

      assert.equal(
        side.wallClock.lowerBound,
        entry.lowerBound ?? false,
        entry.name
      );

      for (const pattern of [...ALWAYS_LIMITS, ...(entry.present ?? [])]) {
        assert.ok(hasLimit(side, pattern), `${entry.name}: ${String(pattern)}`);
      }

      for (const pattern of entry.absent ?? []) {
        assert.ok(
          !hasLimit(side, pattern),
          `${entry.name}: ${String(pattern)}`
        );
      }
    }

    // The capture-based window keeps its meaning: the latest capture end, not the wall-clock end.
    const bounded = defined(sessions[3]);
    const side = measureOne(fx, { session: bounded, host: "claude" });
    assert.equal(side.window.endMs, E0 + 85_000);
    assert.equal(side.wallClock.endMs, E0 + 60_000);

    const markdown = renderComparison(
      measureSides(fx, [{ session: bounded, host: "claude" }])
    );

    assert.match(
      markdown,
      /\| Whole-run wall clock \(includes user wait\) \| 1m 0s \|/u
    );
    assert.match(markdown, /\| Summed tool-call duration \|/u);
    assert.match(markdown, /Wall clock limits/u);
    assert.doesNotMatch(markdown, /lower bound/u);

    const trailing = wallSession(fx, cases.length);
    writeResultAt(trailing, "report-complete", 1, OK_REPORT, 60_000);
    writeTimedCapture(trailing, "c1", { start: 120_000 }, []);

    assert.match(
      renderComparison(
        measureSides(fx, [{ session: trailing, host: "claude" }])
      ),
      /\| Whole-run wall clock \(includes user wait\) \| 1m 0s \(lower bound\) \|/u
    );
  } finally {
    fx.cleanup();
  }
});

test("whole-run wall clock lists missing and unusable evidence as limits", () => {
  const fx = fixture({ files: true });

  try {
    interface Case {
      name: string;
      build: (session: string) => void;
      start?: number | null;
      end: number | null;
      present: RegExp[];
      absent?: RegExp[];
    }

    const cases: Case[] = [
      {
        name: "no captures or results",
        build: (session) => {
          writeLedgerAt(session, [atOffset(10_000)]);
        },
        end: 10_000,
        present: [
          NO_SUCCESS,
          /evidence source missing: diagnostics captures, terminal results/u,
        ],
        absent: [/evidence source missing: ledger/u],
      },
      {
        name: "fresh session with no end evidence",
        build: () => {
          void 0;
        },
        end: null,
        present: [
          /no usable end evidence/u,
          /evidence source missing: ledger, diagnostics captures, terminal results/u,
        ],
      },
      {
        name: "malformed capture",
        build: (session) => {
          writeLedgerAt(session, [atOffset(10_000)]);
          storeCapture(session, "bad.json", { notACapture: true });
        },
        end: 10_000,
        present: [/malformed or unreadable captures: 1/u],
      },
      {
        name: "opened capture newer than every other timestamp",
        build: (session) => {
          writeLedgerAt(session, [atOffset(10_000)]);
          writeTimedCapture(session, "c1", { start: 90_000 }, []);
        },
        end: 90_000,
        present: [/opened captures without an end: 1/u],
      },
      {
        name: "valid capture with a storage-failure marker",
        build: (session) => {
          writeCaptureAt(
            session,
            "c1",
            { start: 1000, end: 10_000 },
            "check-run"
          );

          storeCapture(session, "c1.json.failure.json", {
            kind: "storage-failure",
            count: 2,
          });
        },
        end: 10_000,
        present: [/capture storage-failure markers: 1/u],
        absent: [/malformed or unreadable captures/u],
      },
      {
        name: "unparsable ledger timestamp",
        build: (session) => {
          writeLedgerAt(session, [atOffset(10_000), "garbage"]);
        },
        end: 10_000,
        present: [/unparsable ledger timestamps: 1/u],
      },
      {
        name: "invalid createdAt",
        build: (session) => {
          writeDb(session, (tx) => {
            writeManifestBody(tx, {
              ...readManifest(session),
              createdAt: "garbage",
            });
          });
          writeLedgerAt(session, [atOffset(10_000)]);
        },
        start: null,
        end: 10_000,
        present: [/createdAt is invalid/u],
      },
      {
        name: "every end timestamp before session creation",
        build: (session) => {
          writeLedgerAt(session, [atOffset(-5000)]);
          writeCaptureAt(
            session,
            "c1",
            { start: -9000, end: -1000 },
            "check-run"
          );
        },
        end: null,
        present: [
          /latest end evidence predates session creation \(clock order\)/u,
        ],
      },
      {
        name: "unusable report-complete results never set the boundary or move the end",
        build: (session) => {
          writeLedgerAt(session, [atOffset(10_000)]);
          writeText(resultPath(session, "report-complete", 1), "{[");
          writeText(
            resultPath(session, "report-complete", 2),
            JSON.stringify(OK_REPORT) + " ".repeat(1024 * 1024)
          );
          fs.mkdirSync(resultPath(session, "report-complete", 3));
          writeJson(resultPath(session, "report-complete", 4), [OK_REPORT]);

          for (const n of [1, 2, 4]) {
            touch(resultPath(session, "report-complete", n), 95_000);
          }
        },
        end: 10_000,
        present: [
          NO_SUCCESS,
          /unusable report-complete results: 3/u,
          /skipped non-regular or escaping result entries: 1/u,
        ],
      },
    ];

    const sessions: string[] = [];

    for (const [index, entry] of cases.entries()) {
      const session = wallSession(fx, index);
      sessions.push(session);
      entry.build(session);
      const side = measureOne(fx, { session, host: "claude" });
      const wall = side.wallClock;
      const start = entry.start === undefined ? E0 : entry.start;
      assert.equal(wall.startMs, start, entry.name);
      assert.equal(
        wall.endMs,
        entry.end === null ? null : E0 + entry.end,
        entry.name
      );
      assert.equal(
        wall.elapsedMs,
        start === null || entry.end === null ? null : entry.end,
        entry.name
      );

      for (const pattern of [...ALWAYS_LIMITS, ...entry.present]) {
        assert.ok(hasLimit(side, pattern), `${entry.name}: ${String(pattern)}`);
      }

      for (const pattern of entry.absent ?? []) {
        assert.ok(
          !hasLimit(side, pattern),
          `${entry.name}: ${String(pattern)}`
        );
      }
    }

    // A figure with no usable start or end renders as unavailable in the markdown.
    for (const name of [
      "fresh session with no end evidence",
      "every end timestamp before session creation",
      "invalid createdAt",
    ]) {
      const session = defined(
        sessions[cases.findIndex((entry) => entry.name === name)]
      );

      assert.match(
        renderComparison(measureSides(fx, [{ session, host: "claude" }])),
        /\| Whole-run wall clock \(includes user wait\) \| unavailable \|/u,
        name
      );
    }

    // Links never widen the scan: a symlinked result and a results folder outside the session are skipped and counted.
    const outside = path.join(fx.root, "outside-wall-results");
    const target = path.join(outside, `report-complete-${RESULT_ID(9)}.json`);
    writeJson(target, OK_REPORT);
    touch(target, 99_000);

    const linked = wallSession(fx, 40);
    writeLedgerAt(linked, [atOffset(10_000)]);
    fs.mkdirSync(path.join(linked, ".state", "results"), { recursive: true });
    let symlinked = true;

    try {
      fs.symlinkSync(target, resultPath(linked, "report-complete", 1), "file");
    } catch (error) {
      if (!["EPERM", "EACCES"].includes(errorCode(error) ?? "")) {
        throw error;
      }

      symlinked = false;
    }

    if (symlinked) {
      const linkedSide = measureOne(fx, { session: linked, host: "claude" });
      assert.equal(linkedSide.wallClock.endMs, E0 + 10_000);
      assert.ok(hasLimit(linkedSide, NO_SUCCESS));
      assert.ok(
        hasLimit(
          linkedSide,
          /skipped non-regular or escaping result entries: 1/u
        )
      );
    }

    const escaped = wallSession(fx, 41);
    writeLedgerAt(escaped, [atOffset(10_000)]);
    fs.mkdirSync(path.join(escaped, ".state"), { recursive: true });
    fs.symlinkSync(
      outside,
      path.join(escaped, ".state", "results"),
      "junction"
    );
    const outsideSide = measureOne(fx, { session: escaped, host: "claude" });
    assert.equal(outsideSide.wallClock.endMs, E0 + 10_000);
    assert.ok(hasLimit(outsideSide, /results folder outside the session/u));
    assert.ok(hasLimit(outsideSide, NO_SUCCESS));
  } finally {
    fx.cleanup();
  }
});

test("a malformed capture or a storage-failure marker marks the summed tool-call duration partial", () => {
  const fx = fixture();

  try {
    const timed = (session: string) => {
      writeTimedCapture(session, "c1", { start: 1000, end: 3000 }, [
        { key: "check-run", wallMs: 2000 },
      ]);
    };

    const malformed = wallSession(fx, 0);
    timed(malformed);

    storeCapture(malformed, "bad.json", { notACapture: true });

    const failed = wallSession(fx, 1);
    timed(failed);

    storeCapture(failed, "c1.json.failure.json", {
      kind: "storage-failure",
      count: 1,
    });

    const clean = wallSession(fx, 2);
    timed(clean);

    const pair = measureSides(fx, [
      { session: malformed, host: "claude" },
      { session: failed, host: "claude" },
      { session: clean, host: "claude" },
    ]);

    const { sides } = defined(pair.pairs[0]);

    assert.deepEqual(
      sides.map((side) => side.toolCall),
      [
        { ms: 2000, untimed: 1 },
        { ms: 2000, untimed: 1 },
        { ms: 2000, untimed: 0 },
      ]
    );

    const row = renderComparison(pair)
      .split("\n")
      .find((line) => line.startsWith("| Summed tool-call duration |"));

    assert.equal(
      row,
      "| Summed tool-call duration | 2s (partial) | 2s (partial) | 2s |"
    );
  } finally {
    fx.cleanup();
  }
});

test("a side whose capture rows cannot be read counts one malformed scan and is still measured", () => {
  const fx = fixture();

  try {
    const session = wallSession(fx, 0);

    writeTimedCapture(session, "c1", { start: 1000, end: 3000 }, [
      { key: "check-run", wallMs: 2000 },
    ]);
    writeDb(session, (tx) => {
      tx.exec("DROP TABLE docs");
    });

    const side = measureOne(fx, { session, host: "claude" });

    assert.ok(hasLimit(side, /malformed or unreadable captures: 1/u));
  } finally {
    fx.cleanup();
  }
});

test("a capture missing a required array is malformed, gives no timing evidence and marks the duration partial", () => {
  const fx = fixture();

  try {
    const session = wallSession(fx, 0);

    writeTimedCapture(session, "c1", { start: 1000, end: 3000 }, [
      { key: "check-run", wallMs: 2000 },
    ]);

    storeCapture(session, "c2.json", {
      capture: { state: "completed", start: E0 + 5000, end: E0 + 90_000 },
      phases: [{ name: "plan review", key: "check-run", wallMs: 1000 }],
      reviews: [],
    });

    const pair = measureSides(fx, [{ session, host: "claude" }]);
    const { sides } = defined(pair.pairs[0]);
    const side = defined(sides[0]);

    assert.deepEqual(side.toolCall, { ms: 2000, untimed: 1 });
    assert.equal(side.wallClock.endMs, E0 + 3000);
    assert.ok(hasLimit(side, /malformed or unreadable captures: 1/u));

    assert.match(
      renderComparison(pair),
      /\| Summed tool-call duration \| 2s \(partial\) \|/u
    );
  } finally {
    fx.cleanup();
  }
});

test("summed tool-call duration totals timed phases and flags untimed ones", () => {
  const fx = fixture();

  try {
    const exact = wallSession(fx, 0);
    writeTimedCapture(exact, "c1", { start: 1000, end: 3000 }, [
      { key: "check-run", wallMs: 1500 },
    ]);
    writeTimedCapture(exact, "c2", { start: 4000, end: 7000 }, [
      { key: "ledger-append", wallMs: 2500 },
    ]);
    const exactSide = measureOne(fx, { session: exact, host: "claude" });
    assert.deepEqual(exactSide.toolCall, { ms: 4000, untimed: 0 });

    const none = wallSession(fx, 1);
    const noneSide = measureOne(fx, { session: none, host: "claude" });
    assert.deepEqual(noneSide.toolCall, { ms: null, untimed: 0 });

    const untimedOnly = wallSession(fx, 2);
    writeTimedCapture(untimedOnly, "c1", { start: 1000, end: 3000 }, [
      { key: "check-run" },
    ]);
    assert.deepEqual(
      measureOne(fx, { session: untimedOnly, host: "claude" }).toolCall,
      { ms: null, untimed: 1 }
    );

    const opened = wallSession(fx, 3);
    writeTimedCapture(opened, "c1", { start: 1000, end: 3000 }, [
      { key: "check-run", wallMs: 2000 },
    ]);
    writeTimedCapture(opened, "c2", { start: 5000 }, []);
    assert.deepEqual(
      measureOne(fx, { session: opened, host: "claude" }).toolCall,
      { ms: 2000, untimed: 1 }
    );

    // Two captures that share one phase key merge into one phase; the untimed one stays visible.
    const merged = wallSession(fx, 4);
    writeTimedCapture(merged, "c1", { start: 1000, end: 3000 }, [
      { key: "check-run", wallMs: 2000 },
    ]);
    writeTimedCapture(merged, "c2", { start: 4000, end: 6000 }, [
      { key: "check-run" },
    ]);
    assert.deepEqual(
      measureOne(fx, { session: merged, host: "claude" }).toolCall,
      { ms: 2000, untimed: 1 }
    );

    const pair = measureSides(fx, [
      { session: exact, host: "claude" },
      { session: none, host: "claude" },
      { session: opened, host: "claude" },
    ]);

    const row = renderComparison(pair)
      .split("\n")
      .find((line) => line.startsWith("| Summed tool-call duration |"));

    assert.equal(
      row,
      "| Summed tool-call duration | 4s | unavailable | 2s (partial) |"
    );

    assert.deepEqual(
      defined(pair.pairs[0]).sides.map((side) => side.toolCall),
      [
        { ms: 4000, untimed: 0 },
        { ms: null, untimed: 0 },
        { ms: 2000, untimed: 1 },
      ]
    );
  } finally {
    fx.cleanup();
  }
});
