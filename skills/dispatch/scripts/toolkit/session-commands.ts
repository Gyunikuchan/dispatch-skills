// The `session` command handlers, including those that read or write several sessions (`session seed-increment` and `session list`).

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import type { Phases } from "../lib/config-types.ts";
import { configProblems, readConfig } from "../lib/config.ts";
import type { ConfigFile } from "../lib/config.ts";
import { errorMessage } from "../lib/fs-ext.ts";
import { hasText, sortedJson } from "../lib/json.ts";
import { writeAtomic } from "../lib/node-fs-ext.ts";
import type { PlatformId } from "../lib/platform-registry.ts";
import { hostOsOf } from "../lib/platform.ts";
import type { QuotaKey } from "../lib/quota-record.ts";
import { isQuotaScopeError, quotaStore } from "../lib/quota-store.ts";
import { statePath } from "../lib/session-paths.ts";
import {
  canonicalRepositoryRoot,
  CLAIM_WAIT_MS,
  createSession,
  folderName,
  hostSessionId,
  initSession,
  isManifestError,
  reactivateSession,
  readManifest,
  recordHost,
  safePathId,
  safeTitle,
  scanSession,
  SESSION_ROOT,
  sessionFolders,
  sessionRootPath,
  withSessionClaim,
  workspaceSessionRoot,
} from "../lib/session.ts";
import { withBindHashes } from "./append-rules.ts";
import { renderOrchestratorBrief } from "./brief-orchestrator.ts";
import { runCall } from "./call.ts";
import { reprobeCli } from "./cli-health.ts";
import { captureController } from "./controller-capture.ts";
import { renderDispatchRules } from "./dispatch-rules.ts";
import { doctorFault, doctorReport } from "./doctor.ts";
import { confirmGate, editsFrom, levelGate } from "./gates.ts";
import type { CliDeps } from "./handler.ts";
import { sessionInitHint } from "./hints.ts";
import { assertConfigUsable, diagnosticsOn, phasesOf } from "./host-config.ts";
import { designGates, incrementBoard } from "./increments.ts";
import { appendRecords, stampRecords } from "./ledger-append.ts";
import { foldLedger } from "./ledger.ts";
import { present } from "./narrow.ts";
import { ToolError } from "./output.ts";
import { bindPaths, isPhase, latest } from "./records.ts";
import type { LedgerRecord, RecordInput } from "./records.ts";
import { resumeStatus } from "./status.ts";

interface SeedOptions {
  repositoryRoot: string;
  designSession: string;
  increment: string;
  host: string;
  now: Date;
  deps: CliDeps;
  phases: Phases;
}

const mismatch = (detail: string) =>
  new ToolError("fault", `session-mismatch: ${detail}`);

/** The first record of each seed kind must equal the design ledger's value; later child records never count. */
const verifySeededSession = (
  dir: string,
  expected: { increment: string; objective: string; seeds: RecordInput[] }
) => {
  const manifest = readManifest(dir);

  if (
    manifest.increment !== expected.increment ||
    manifest.objective !== expected.objective
  ) {
    throw mismatch(`${dir} belongs to another increment or objective`);
  }

  let records;

  try {
    ({ records } = foldLedger(dir));
  } catch (error) {
    throw mismatch(errorMessage(error));
  }

  for (const seed of expected.seeds) {
    const found = records.find((row) => row.kind === seed.kind);

    const stored = found?.kind === "bind" ? bindPaths(found.data) : found?.data;

    if (
      found === undefined ||
      sortedJson([found.by, found.quote, stored]) !==
        sortedJson([seed.by, seed.quote, seed.data])
    ) {
      throw mismatch(`${dir} holds a different ${seed.kind} record`);
    }
  }
};

/** The fields that a copied row keeps besides its kind and data. */
const provenance = ({ key, by, quote }: LedgerRecord) => ({
  key,
  by,
  ...(quote !== undefined && { quote }),
});

/** Refuses a design session that lacks a user-confirmed spec, a current design approval, or a valid level; returns what a child session copies. */
const readSeedSource = (
  designSession: string,
  repositoryRoot: string,
  phases: Phases
) => {
  const design = reactivateSession(path.resolve(designSession), repositoryRoot);
  const designManifest = readManifest(design);
  const fold = foldLedger(design);
  const bind = latest(fold, "bind");
  const level = latest(fold, "level");
  const confirm = latest(fold, "confirm");
  const designPath = bind?.data.design;

  if (
    bind === undefined ||
    designPath === undefined ||
    level === undefined ||
    !levelGate(fold).allowed
  ) {
    throw new ToolError(
      "usage",
      "session seed-increment needs a design session with a spec and design bind and a valid level"
    );
  }

  const { hashes, parsed, confirmed, approved } = designGates(
    fold,
    designManifest.repositoryRoot,
    phases["plan-review"]
  );

  if (confirm?.by !== "user" || !confirmed) {
    throw new ToolError(
      "usage",
      "session seed-increment needs a user confirmation of the current spec"
    );
  }

  if (!approved) {
    throw new ToolError(
      "design-approval-pending",
      "the design session holds no current design approval"
    );
  }

  const admit = (increment: string) => {
    const row =
      parsed !== null && parsed.ok
        ? parsed.design.increments.find((item) => item.id === increment)
        : undefined;

    if (parsed === null || !parsed.ok || row === undefined) {
      throw new ToolError(
        "usage",
        `${increment} is not an increment of ${designPath}`
      );
    }

    const board = incrementBoard(
      parsed.design,
      fold,
      designManifest.repositoryRoot
    );

    const notCompleted = row.prerequisites.filter(
      (id) => board.stateOf(id) !== "completed"
    );

    if (notCompleted.length > 0) {
      throw new ToolError(
        "increment-not-ready",
        `${increment} waits for ${notCompleted.join(", ")}`
      );
    }

    board.refuseClash(increment);
  };

  const seeds: RecordInput[] = [
    {
      kind: "bind",
      key: bind.key,
      by: bind.by,
      data: { spec: bind.data.spec, design: designPath },
    },
    {
      kind: "level",
      ...provenance(level),
      data: { level: level.data.level },
    },
    {
      kind: "confirm",
      ...provenance(confirm),
      data: { spec: confirm.data.spec },
    },
  ];

  // The child gate follows the same chain.
  const edits: RecordInput[] = editsFrom(fold, "spec", confirm.data.spec).map(
    (row) => ({ kind: "edit", ...provenance(row), data: row.data })
  );

  return {
    design,
    sessionId: designManifest.sessionId,
    designPath,
    seeds,
    edits,
    hashes,
    admit,
  };
};

/** Seeds or reuses the session of one increment of a design session, then records `increment:seeded` once. */
export const seedIncrement = async ({
  repositoryRoot,
  designSession,
  increment,
  host,
  now,
  deps,
  phases,
}: SeedOptions) => {
  const source = readSeedSource(designSession, repositoryRoot, phases);
  const { design, designPath, seeds, edits, hashes } = source;

  source.admit(increment);

  const repo = canonicalRepositoryRoot(repositoryRoot);
  const root = workspaceSessionRoot(repositoryRoot);
  const sessionId = `${source.sessionId}-${increment}`;
  const slug = path.posix.basename(designPath).replace(/\.design\.md$/u, "");
  const objective = `Design increment ${increment} of ${designPath}`;

  const located = withSessionClaim(
    root,
    sessionId,
    repo,
    CLAIM_WAIT_MS,
    (existing) => {
      if (existing !== undefined) {
        verifySeededSession(existing, { increment, objective, seeds });

        return { dir: fs.realpathSync(existing), reused: true };
      }

      const title = `${increment}-${slug}`;
      const instant = now.toISOString();

      const dir = createSession(
        root,
        folderName(now, title),
        (name) => ({
          schemaVersion: 1,
          folderName: name,
          sessionId,
          safeSessionId: safePathId(sessionId),
          repositoryRoot: repo,
          sessionTitle: safeTitle(title),
          createdAt: instant,
          host,
          increment,
          objective,
        }),
        stampRecords([...seeds, ...edits], 1, instant).map((row) =>
          row.kind === "bind" ? withBindHashes(row, hashes) : row
        )
      );

      return { dir: fs.realpathSync(dir), reused: false };
    }
  );

  // A reused session that a later spec edit left behind takes the recorded edits; its key dedupe skips those already present.
  if (
    located.reused &&
    edits.length > 0 &&
    !confirmGate(foldLedger(located.dir), hashes.spec).allowed
  ) {
    await appendRecords(located.dir, edits, deps);
  }

  // A crash after the session is created lands here on the next run, so the record is appended once.
  const sessionDir = `${SESSION_ROOT}/${path.basename(located.dir)}`;

  const recorded = foldLedger(design).records.some(
    (item) =>
      isPhase(item, "increment", "seeded") &&
      item.data.sessionDir === sessionDir
  );

  if (!recorded) {
    await appendRecords(
      design,
      {
        kind: "increment",
        by: "tool",
        data: { phase: "seeded", increment, sessionDir },
      },
      deps
    );
  }

  return {
    path: located.dir,
    reused: located.reused,
    increment,
    designSession: design,
  };
};

interface SessionRow {
  folderName: string;
  objective: string | null;
  host?: string;
  lastUsedAt: string | null;
  status: { next: string; reason: string; action?: string } | null;
  unreadable?: true;
  error?: string;
  legacy?: true;
}

/** One listing row from a session folder; `manifest` is set only when the row can still ask for its resume status. */
const describeSession = (dir: string) => {
  const name = path.basename(dir);
  const scan = scanSession(dir);

  if (scan.kind === "unreadable") {
    const row: SessionRow = {
      folderName: name,
      objective: null,
      lastUsedAt: null,
      status: null,
      unreadable: true,
      error: errorMessage(scan.error),
    };

    return { row, manifest: undefined };
  }

  const { manifest } = scan;

  const row: SessionRow = {
    folderName: name,
    objective: manifest ? (manifest.objective ?? manifest.sessionTitle) : null,
    ...(manifest?.host !== undefined && { host: manifest.host }),
    lastUsedAt: manifest?.createdAt ?? null,
    status: null,
  };

  if (scan.kind === "legacy") {
    return { row: { ...row, legacy: true as const }, manifest: undefined };
  }

  try {
    const lastAt = foldLedger(dir).records.at(-1)?.at;

    return {
      row: { ...row, lastUsedAt: lastAt ?? row.lastUsedAt },
      manifest: scan.manifest,
    };
  } catch (error) {
    return {
      row: { ...row, unreadable: true as const, error: errorMessage(error) },
      manifest: undefined,
    };
  }
};

/** Retained sessions, newest first by last ledger time else manifest time; a bad row is reported, never fatal. */
export const listSessions = async ({
  repositoryRoot,
  limit,
  deps,
  config,
}: {
  repositoryRoot: string;
  limit: number;
  deps: CliDeps;
  config: ConfigFile;
}) => {
  const root = sessionRootPath(repositoryRoot);

  const rows = sessionFolders(root)
    .map((dir) => describeSession(dir))
    .toSorted(
      (a, b) =>
        (b.row.lastUsedAt ?? "").localeCompare(a.row.lastUsedAt ?? "") ||
        b.row.folderName.localeCompare(a.row.folderName)
    )
    .slice(0, limit);

  return await Promise.all(
    rows.map(async ({ row, manifest }): Promise<SessionRow> => {
      if (manifest === undefined) {
        return row;
      }

      try {
        const { value } = await resumeStatus({
          session: path.join(root, row.folderName),
          manifest,
          deps,
          config,
          phases: phasesOf(config),
        });

        return {
          ...row,
          status: {
            next: value.next,
            reason: value.reason,
            ...("action" in value &&
              value.action !== undefined && { action: value.action }),
          },
        };
      } catch (error) {
        return { ...row, unreadable: true, error: errorMessage(error) };
      }
    })
  );
};

// SECTION: Session command handlers

/** A parsed `session` command: the text of each given flag, and the values of the flags that are more than text. */
export interface SessionCommand {
  action: string;
  flags: Record<string, string>;
  host: PlatformId | undefined;
  platform: PlatformId | undefined;
  limit: number | undefined;
}

/** The text of a flag that the action's grammar requires. */
const requiredText = ({ flags }: SessionCommand, name: string) =>
  present(flags[name], `--${name}`);

const DEFAULT_LIST_LIMIT = 20;

const GENERATED_ID_WARNING =
  "Session id is random, so a later init without --session-id starts a new session; pass --session-id or set the host chat id to reuse this one.";

/** The host-scoped doctor without a liveness probe or the per-level coding table (`doctor run` gives it after a level change); a throw becomes a fallback report so the session path still returns. */
const sessionDoctor = (
  session: string,
  host: PlatformId,
  config: ConfigFile,
  deps: CliDeps
) => {
  try {
    const { codingByLevel: _levels, ...report } = doctorReport({
      session,
      skillRoot: deps.skillRoot,
      config,
      host,
      sandboxSupported: deps.sandboxSupported,
    });

    return report;
  } catch (error) {
    return doctorFault(error);
  }
};

/** The host's dispatch rules for its platform; an undetected utility entry never matters, since the host role ignores it. */
const renderHostRules = (
  host: PlatformId,
  config: ConfigFile,
  deps: Pick<CliDeps, "skillRoot" | "hostOs">
) =>
  renderDispatchRules({
    skillRoot: deps.skillRoot,
    role: "host",
    platform: host,
    hostOs: hostOsOf(deps),
    diagnostics: diagnosticsOn(config),
    utility: null,
  });

const hostBriefText = (rules: string) => `# Host brief\n\n${rules}`;

export const renderHostBrief = (
  host: PlatformId,
  deps: Pick<CliDeps, "skillRoot" | "hostOs">
) => hostBriefText(renderHostRules(host, readConfig(deps.skillRoot), deps));

/** Rewrites `<session>/.state/briefs/host.md` with the rules through a unique temp file, so concurrent reactivates never share one; returns the path. */
const writeHostBrief = (session: string, rules: string) => {
  const file = statePath(session, "briefs", "host.md");

  try {
    writeAtomic(file, hostBriefText(rules));
  } catch (error) {
    throw new ToolError(
      "fault",
      `Host brief ${file} cannot be written: ${errorMessage(error)}`
    );
  }

  return file;
};

/** The `session seed-increment` reply; the brief fields appear only with `--brief`, and `briefRefusal` replaces them when the render refuses. */
interface SeedReply {
  ok: true;
  summary: string;
  path: string;
  reused: boolean;
  increment: string;
  briefPath?: string;
  bytes?: number;
  briefRefusal?: { reason: string; message: string };
  warnings?: string[];
}

export type SessionReply =
  | SeedReply
  | {
      ok: true;
      summary: string;
      sessions: readonly object[];
      warnings?: string[];
    }
  | {
      v: 1;
      action: "quota-reprobe";
      key: QuotaKey;
      appliesTo: "future-waves";
    }
  | {
      ok: true;
      summary: string;
      path: string;
      commit: string;
      inventory: string;
      doctor: { ok: true };
    }
  | {
      ok: true;
      summary: string;
      path: string;
      reused: boolean;
      hostRules: string;
      instructions: string;
      doctor: object;
      hint: string;
      sessionIdSource?: "env" | "generated";
      warning?: string;
    };

export interface SessionInput {
  command: SessionCommand;
  repo: string;
  deps: CliDeps;
}

// Only these store and manifest refusals name a caller mistake; any other reprobe error is a fault.
const reprobeUsage = (error: unknown) =>
  isQuotaScopeError(error) || isManifestError(error)
    ? new ToolError("usage", error.message)
    : error;

export const quotaReprobe = ({ command, repo }: SessionInput): SessionReply => {
  const platform = present(command.platform, "--platform");
  const mode = requiredText(command, "mode");
  const key = { platform, model: command.flags["model"] ?? null, mode };
  const store = quotaStore(requiredText(command, "session-dir"), repo);

  try {
    reprobeCli(store, key, Date.now());
  } catch (error) {
    throw reprobeUsage(error);
  }

  return {
    v: 1,
    action: "quota-reprobe",
    key,
    appliesTo: "future-waves",
  };
};

export const listCommand = async ({
  command,
  repo,
  deps,
}: SessionInput): Promise<SessionReply> => {
  // A listing stays readable when the config is invalid: its gates read as required, and the reply carries the error.
  const config = readConfig(deps.skillRoot);

  const problems = config.state === "absent" ? [] : configProblems(config);

  const sessions = await listSessions({
    repositoryRoot: repo,
    limit: command.limit ?? DEFAULT_LIST_LIMIT,
    deps,
    config,
  });

  return {
    ok: true,
    summary: `${sessions.length} sessions`,
    sessions,
    ...(problems.length > 0 && { warnings: [problems.join(" ")] }),
  };
};

export const seedCommand = async ({
  command,
  repo,
  deps,
}: SessionInput): Promise<SeedReply> => {
  const withBrief = command.flags["brief"] === "true";
  const parentModelEffort = command.flags["parent-model-effort"];

  if (parentModelEffort !== undefined && !withBrief) {
    throw new ToolError("usage", "--parent-model-effort needs --brief");
  }

  const host = present(command.host, "--host");
  const increment = requiredText(command, "increment");
  const config = readConfig(deps.skillRoot);

  assertConfigUsable(config);

  const seeded = await seedIncrement({
    repositoryRoot: repo,
    designSession: requiredText(command, "design-session"),
    increment,
    host,
    now: new Date(deps.clock()),
    deps,
    phases: phasesOf(config),
  });

  const reply = {
    ok: true as const,
    summary: `Increment ${seeded.increment} ${seeded.reused ? "reused" : "seeded"}`,
    path: seeded.path,
    reused: seeded.reused,
    increment: seeded.increment,
  };

  if (!withBrief) {
    return reply;
  }

  // The seed is durable by now, so a refused render keeps the session and a rerun reuses it.
  // The render is a call on the design session, where the increment report reads the launch.
  const call = await runCall(
    {
      session: seeded.designSession,
      manifest: readManifest(seeded.designSession),
      host,
      config,
      deps,
      args: [],
      values: {
        increment,
        ...(parentModelEffort !== undefined && {
          "parent-model-effort": parentModelEffort,
        }),
      },
    },
    { name: "brief orchestrator" },
    renderOrchestratorBrief
  );

  if (!("error" in call)) {
    const { value } = call.outcome;

    return {
      ...reply,
      summary: `${reply.summary}; orchestrator brief ${value.briefPath} (${value.bytes} bytes)`,
      briefPath: value.briefPath,
      bytes: value.bytes,
      ...(value.warnings && { warnings: value.warnings }),
    };
  }

  const { error } = call;

  if (!(error instanceof ToolError)) {
    throw error;
  }

  return {
    ...reply,
    summary: `${reply.summary}; no orchestrator brief: ${error.reason}`,
    briefRefusal: { reason: error.reason, message: error.message },
  };
};

export const captureCommand = async ({
  command,
  repo,
  deps,
}: SessionInput): Promise<SessionReply> => {
  const captured = await captureController({
    sessionDir: requiredText(command, "session-dir"),
    repositoryRoot: repo,
    host: present(command.host, "--host"),
    ref: command.flags["ref"],
    deps,
  });

  return {
    ok: true,
    summary: `Controller ${captured.commit.slice(0, 12)} captured`,
    path: captured.path,
    commit: captured.commit,
    inventory: captured.inventory,
    // The capture refuses a doctor that is not ok, so the full report would tell the caller nothing.
    doctor: { ok: true },
  };
};

const bindHost = (
  { command, deps }: SessionInput,
  host: PlatformId,
  session: { path: string; reused: boolean }
) => {
  // NOTE: the rules render before `recordHost`, so a render fault records no host and a retried init reuses the session.
  const config = readConfig(deps.skillRoot);
  const hostRules = renderHostRules(host, config, deps);
  recordHost(session.path, host);

  const copyPath = writeHostBrief(session.path, hostRules);

  const doctor = sessionDoctor(session.path, host, config, deps);
  const complete = `Session ${command.action} complete`;

  return {
    ok: true as const,
    summary: doctor.ok ? complete : `${complete}; doctor ${doctor.reason}`,
    path: session.path,
    reused: session.reused,
    hostRules,
    instructions: `Ground first unless earlier grounding still holds. Follow hostRules. If compacted away, reread ${copyPath}.`,
    doctor,
    hint: sessionInitHint(session.reused),
  };
};

export const initCommand = (input: SessionInput): SessionReply => {
  const { command, repo, deps } = input;
  const host = present(command.host, "--host");
  const objective = requiredText(command, "objective");
  const chatId = deps.env["DISPATCH_CHAT_ID"]?.trim();

  const suppliedId =
    command.flags["session-id"] ??
    (hasText(chatId) ? chatId : hostSessionId(host, (name) => deps.env[name]));

  const session = initSession({
    repositoryRoot: repo,
    sessionId: suppliedId ?? crypto.randomUUID(),
    sessionTitle: objective,
    objective,
    now: new Date(deps.clock()),
  });

  return {
    ...bindHost(input, host, session),
    ...(suppliedId === undefined
      ? { sessionIdSource: "generated", warning: GENERATED_ID_WARNING }
      : { sessionIdSource: "env" }),
  };
};

export const reactivateCommand = (input: SessionInput): SessionReply => {
  const { command, repo } = input;
  const host = present(command.host, "--host");

  const dir = reactivateSession(
    path.resolve(requiredText(command, "session-dir")),
    repo
  );

  return bindHost(input, host, { path: dir, reused: true });
};
