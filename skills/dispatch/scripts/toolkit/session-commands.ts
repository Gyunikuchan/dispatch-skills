// The `session` command handlers, including those that read or write several sessions (`session seed-increment` and `session list`).

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { errorMessage } from "../lib/fs-ext.ts";
import { renameRetrying, writeAtomic } from "../lib/node-fs-ext.ts";
import { isPlatformId, normalizePlatform } from "../lib/platform-registry.ts";
import type { PlatformId } from "../lib/platform-registry.ts";
import { hostOsOf } from "../lib/platform.ts";
import {
  isQuotaScopeError,
  reprobeDeadCliBreaker,
  reprobeEmptyOutputBreaker,
  reprobeQuota,
} from "../lib/quota-store.ts";
import { statePath } from "../lib/session-paths.ts";
import {
  canonicalRepositoryRoot,
  CLAIM_WAIT_MS,
  folderName,
  initSession,
  isManifestError,
  platformSessionId,
  reactivateSession,
  readManifest,
  recordHost,
  safePathId,
  safeTitle,
  SESSION_ROOT,
  sessionFolders,
  sessionRootPath,
  withSessionClaim,
  writeManifest,
  workspaceSessionRoot,
} from "../lib/session.ts";
import type { Manifest } from "../lib/session.ts";
import { H } from "../policy/quota.ts";
import { captureController } from "./controller-capture.ts";
import { diagnosticsOn } from "./diagnostics-capture.ts";
import { renderDispatchRules } from "./dispatch-rules.ts";
import { doctorFault, doctorReport } from "./doctor.ts";
import { incompatibleIncrements, parseDesign } from "./domain/design.ts";
import { stableValue } from "./domain/stable-value.ts";
import type { CliDeps } from "./handler.ts";
import { sessionInitHint } from "./hints.ts";
import { incrementStates } from "./increments.ts";
import {
  appendRecords,
  confirmGate,
  currentSnapshot,
  designApprovalCurrent,
  foldLedger,
  ledgerPath,
  levelGate,
  stampRecords,
} from "./ledger.ts";
import { ToolError } from "./output.ts";
import { isPhase, latest } from "./records.ts";
import type { RecordInput } from "./records.ts";
import { resumeStatus } from "./status.ts";

interface SeedOptions {
  repositoryRoot: string;
  designSession: string;
  increment: string;
  host: string;
  now: Date;
  deps: CliDeps;
}

const mismatch = (detail: string) =>
  new ToolError(2, "fault", `session-mismatch: ${detail}`);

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

    if (
      found === undefined ||
      stableValue([found.by, found.quote, found.data]) !==
        stableValue([seed.by, seed.quote, seed.data])
    ) {
      throw mismatch(`${dir} holds a different ${seed.kind} record`);
    }
  }
};

const stageSession = (
  root: string,
  manifest: Omit<Manifest, "folderName">,
  title: string,
  now: Date,
  seeds: RecordInput[]
) => {
  const base = folderName(now, title);
  let name = base;

  for (let n = 1; fs.existsSync(path.join(root, name)); n += 1) {
    name = `${base}-${n}`;
  }

  const stage = path.join(root, `.seed-${crypto.randomUUID()}`);

  try {
    fs.mkdirSync(stage, { mode: 0o700 });
    writeManifest(stage, { ...manifest, folderName: name });
    fs.writeFileSync(
      ledgerPath(stage),
      stampRecords(seeds, 1, now.toISOString())
        .map((record) => `${JSON.stringify(record)}\n`)
        .join("")
    );

    const dir = path.join(root, name);
    renameRetrying(stage, dir);

    return dir;
  } finally {
    fs.rmSync(stage, { recursive: true, force: true });
  }
};

interface SeedSource {
  design: string;
  repositoryRoot: string;
  sessionId: string;
  designPath: string;
  seeds: RecordInput[];
  admit: (increment: string) => void;
}

/** Refuses a design session that lacks a user-confirmed spec, a current design approval, or a valid level; returns what a child session copies. */
const readSeedSource = (designSession: string, repositoryRoot: string) => {
  const design = reactivateSession(path.resolve(designSession), repositoryRoot);
  const designManifest = readManifest(design);
  const fold = foldLedger(design);
  const bind = latest(fold, "bind");
  const level = latest(fold, "level");
  const confirm = latest(fold, "confirm");
  const spec = bind?.data["spec"];
  const designPath = bind?.data["design"];

  if (
    bind === undefined ||
    typeof spec !== "string" ||
    typeof designPath !== "string" ||
    level === undefined ||
    !levelGate(fold).allowed
  ) {
    throw new ToolError(
      1,
      "usage",
      "session seed-increment needs a design session with a spec and design bind and a valid level"
    );
  }

  const { hashes, bytes } = currentSnapshot(
    designManifest.repositoryRoot,
    bind
  );

  if (confirm?.by !== "user" || !confirmGate(fold, hashes.spec).allowed) {
    throw new ToolError(
      1,
      "usage",
      "session seed-increment needs a user confirmation of the current spec"
    );
  }

  if (!designApprovalCurrent(fold, hashes.spec, hashes.design)) {
    throw new ToolError(
      1,
      "design-approval-pending",
      "the design session holds no current design approval"
    );
  }

  const parsed =
    typeof bytes.design === "string" ? parseDesign(bytes.design) : null;

  const admit = (increment: string) => {
    const row =
      parsed !== null && parsed.ok
        ? parsed.design.increments.find((item) => item.id === increment)
        : undefined;

    if (parsed === null || !parsed.ok || row === undefined) {
      throw new ToolError(
        1,
        "usage",
        `${increment} is not an increment of ${designPath}`
      );
    }

    const states = incrementStates(
      parsed.design,
      fold,
      designManifest.repositoryRoot
    );

    const notCompleted = row.prerequisites.filter(
      (id) => states.get(id) !== "completed"
    );

    if (notCompleted.length > 0) {
      throw new ToolError(
        1,
        "increment-not-ready",
        `${increment} waits for ${notCompleted.join(", ")}`
      );
    }

    const active = parsed.design.increments
      .map((item) => item.id)
      .filter((id) => ["seeded", "launched"].includes(states.get(id) ?? ""));

    const clashes = incompatibleIncrements(parsed.design, increment, active);

    if (clashes.length > 0) {
      throw new ToolError(
        1,
        "increment-unsafe",
        `${increment} is unsafe beside ${clashes.join(", ")}; rerun status show --resume after they complete or block`
      );
    }
  };

  const seeds: RecordInput[] = [
    {
      kind: "bind",
      key: bind.key,
      by: bind.by,
      data: { spec, design: designPath },
    },
    {
      kind: "level",
      key: level.key,
      by: level.by,
      ...(level.quote !== undefined && { quote: level.quote }),
      data: { level: level.data["level"] ?? null },
    },
    {
      kind: "confirm",
      key: confirm.key,
      by: confirm.by,
      ...(confirm.quote !== undefined && { quote: confirm.quote }),
      data: { spec: confirm.data["spec"] ?? null },
    },
  ];

  return {
    design,
    repositoryRoot: designManifest.repositoryRoot,
    sessionId: designManifest.sessionId,
    designPath,
    seeds,
    admit,
  } satisfies SeedSource;
};

/** Seeds or reuses the session of one increment of a design session, then records `increment:seeded` once. */
export const seedIncrement = async ({
  repositoryRoot,
  designSession,
  increment,
  host,
  now,
  deps,
}: SeedOptions) => {
  const source = readSeedSource(designSession, repositoryRoot);
  const { design, designPath, seeds } = source;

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

      const dir = stageSession(
        root,
        {
          schemaVersion: 1,
          sessionId,
          safeSessionId: safePathId(sessionId),
          repositoryRoot: repo,
          sessionTitle: safeTitle(title),
          createdAt: instant,
          lastUsedAt: instant,
          location: "workspace",
          host,
          increment,
          objective,
        },
        title,
        now,
        seeds
      );

      return { dir: fs.realpathSync(dir), reused: false };
    }
  );

  // A crash after the rename lands here on the next run, so the record is appended once.
  const sessionDir = `${SESSION_ROOT}/${path.basename(located.dir)}`;

  const recorded = foldLedger(design).records.some(
    (item) =>
      isPhase(item, "increment", "seeded") &&
      item.data["sessionDir"] === sessionDir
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

  return { path: located.dir, reused: located.reused, increment };
};

interface SessionRow {
  folderName: string;
  objective: string | null;
  host?: string;
  lastUsedAt: string | null;
  status: { next: string; reason: string; action?: string } | null;
  unreadable?: true;
  error?: string;
}

/** One listing row from a session folder; `manifest` is set only when the row can still ask for its resume status. */
const describeSession = (dir: string) => {
  const name = path.basename(dir);
  let manifest: Manifest;

  try {
    manifest = readManifest(dir);
  } catch (error) {
    const row: SessionRow = {
      folderName: name,
      objective: null,
      lastUsedAt: null,
      status: null,
      unreadable: true,
      error: errorMessage(error),
    };

    return { row, manifest: undefined };
  }

  const row: SessionRow = {
    folderName: name,
    objective: manifest.objective ?? manifest.sessionTitle,
    ...(manifest.host !== undefined && { host: manifest.host }),
    lastUsedAt: manifest.lastUsedAt,
    status: null,
  };

  try {
    const lastAt = foldLedger(dir).records.at(-1)?.at;

    return {
      row: { ...row, lastUsedAt: lastAt ?? row.lastUsedAt },
      manifest,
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
}: {
  repositoryRoot: string;
  limit: number;
  deps: CliDeps;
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

export interface SessionCommand {
  action: string;
  flags: Record<string, string>;
}

/** A flag the session parser already required. */
export const sessionFlag = (command: SessionCommand, name: string) => {
  const value = command.flags[name];

  if (value === undefined) {
    throw new TypeError(`session ${command.action} parsed without --${name}`);
  }

  return value;
};

/** A `--host` or `--platform` value the session parser already checked. */
const sessionPlatform = (
  command: SessionCommand,
  name: "host" | "platform"
) => {
  const platform = normalizePlatform(sessionFlag(command, name));

  if (!isPlatformId(platform)) {
    throw new TypeError(
      `session ${command.action} parsed an unknown --${name}`
    );
  }

  return platform;
};

const DEFAULT_LIST_LIMIT = 20;

const GENERATED_ID_WARNING =
  "Session id is random, so a later init without --session-id starts a new session; pass --session-id or set the host chat id to reuse this one.";

/** The host-scoped doctor without a liveness probe; a throw becomes a fallback report so the session path still returns. */
const sessionDoctor = (session: string, host: PlatformId, deps: CliDeps) => {
  try {
    return doctorReport({
      session,
      skillRoot: deps.skillRoot,
      host,
      ...(deps.sandboxSupported && { sandboxSupported: deps.sandboxSupported }),
    });
  } catch (error) {
    return doctorFault(error);
  }
};

/** The host's dispatch rules for its platform; an undetected utility entry never matters, since the host role ignores it. */
const renderHostRules = (
  host: PlatformId,
  deps: Pick<CliDeps, "skillRoot" | "hostOs">
) =>
  renderDispatchRules({
    skillRoot: deps.skillRoot,
    role: "host",
    platform: host,
    hostOs: hostOsOf(deps),
    diagnostics: diagnosticsOn(deps.skillRoot),
    utility: null,
  });

const hostBriefText = (rules: string) => `# Host brief\n\n${rules}`;

/** The `host.md` text of a host: the printed `hostRules` under a title. */
export const renderHostBrief = (
  host: PlatformId,
  deps: Pick<CliDeps, "skillRoot" | "hostOs">
) => hostBriefText(renderHostRules(host, deps));

/** Rewrites `<session>/.state/briefs/host.md` with the rules through a unique temp file, so concurrent reactivates never share one; returns the path. */
const writeHostBrief = (session: string, rules: string) => {
  const file = statePath(session, "briefs", "host.md");

  try {
    writeAtomic(file, hostBriefText(rules));
  } catch (error) {
    throw new ToolError(
      2,
      "fault",
      `Host brief ${file} cannot be written: ${errorMessage(error)}`
    );
  }

  return file;
};

export type SessionReply =
  | { ok: true; summary: string; sessions: readonly object[] }
  | {
      v: 1;
      action: "quota-reprobe";
      key: ReturnType<typeof reprobeQuota>["key"];
      appliesTo: "future-waves";
      warning?: string;
    }
  | {
      ok: boolean;
      summary: string;
      path: string | null;
      reused?: boolean;
      increment?: string;
      commit?: string;
      inventory?: string;
      hostRules?: string;
      instructions?: string;
      sessionIdSource?: "env" | "generated";
      hint?: string;
      warning?: string;
      doctor?: object;
      reason?: string;
      help?: string;
      candidates?: string[];
      candidateCount?: number;
      omitted?: number;
    };

export interface SessionInput {
  command: SessionCommand;
  repo: string;
  deps: CliDeps;
}

// Only these store and manifest refusals name a caller mistake; any other reprobe error is a fault.
const reprobeUsage = (error: unknown) =>
  isQuotaScopeError(error) || isManifestError(error)
    ? new ToolError(1, "usage", error.message)
    : error;

export const quotaReprobe = ({ command, repo }: SessionInput): SessionReply => {
  const platform = sessionPlatform(command, "platform");
  const mode = sessionFlag(command, "mode");
  const key = { platform, model: command.flags["model"] ?? null, mode };
  let result;

  const store = {
    sessionDir: path.resolve(sessionFlag(command, "session-dir")),
    repositoryRoot: repo,
    bucketWidth: H,
  };

  try {
    const now = Date.now();
    result = reprobeQuota(store, key);
    reprobeEmptyOutputBreaker(store, { platform, model: key.model }, now);
    reprobeDeadCliBreaker(store, platform, now);
  } catch (error) {
    throw reprobeUsage(error);
  }

  return {
    v: 1,
    action: "quota-reprobe",
    key: result.key,
    appliesTo: "future-waves",
    ...(result.warning !== undefined && { warning: result.warning }),
  };
};

export const listCommand = async ({
  command,
  repo,
  deps,
}: SessionInput): Promise<SessionReply> => {
  const sessions = await listSessions({
    repositoryRoot: repo,
    limit: Number(command.flags["limit"] ?? DEFAULT_LIST_LIMIT),
    deps,
  });

  return { ok: true, summary: `${sessions.length} sessions`, sessions };
};

export const seedCommand = async ({
  command,
  repo,
  deps,
}: SessionInput): Promise<SessionReply> => {
  const seeded = await seedIncrement({
    repositoryRoot: repo,
    designSession: sessionFlag(command, "design-session"),
    increment: sessionFlag(command, "increment"),
    host: sessionPlatform(command, "host"),
    now: new Date(deps.clock()),
    deps,
  });

  return {
    ok: true,
    summary: `Increment ${seeded.increment} ${seeded.reused ? "reused" : "seeded"}`,
    path: seeded.path,
    reused: seeded.reused,
    increment: seeded.increment,
  };
};

export const captureCommand = async ({
  command,
  repo,
  deps,
}: SessionInput): Promise<SessionReply> => {
  const captured = await captureController({
    sessionDir: sessionFlag(command, "session-dir"),
    repositoryRoot: repo,
    host: sessionPlatform(command, "host"),
    ref: command.flags["ref"],
    deps,
  });

  return {
    ok: true,
    summary: `Controller ${captured.commit.slice(0, 12)} captured`,
    path: captured.path,
    commit: captured.commit,
    inventory: captured.inventory,
    doctor: captured.doctor,
  };
};

/** `session init` and `session reactivate`: both bind a host to the session and return its rules. */
export const hostSession = ({
  command,
  repo,
  deps,
}: SessionInput): SessionReply => {
  const host = sessionPlatform(command, "host");
  const init = command.action === "init";

  const suppliedId = init
    ? (command.flags["session-id"] ??
      platformSessionId((name) => deps.env[name]))
    : null;

  const session = init
    ? initSession({
        repositoryRoot: repo,
        sessionId: suppliedId ?? crypto.randomUUID(),
        sessionTitle: sessionFlag(command, "objective"),
        objective: sessionFlag(command, "objective"),
        now: new Date(deps.clock()),
      })
    : {
        path: reactivateSession(
          path.resolve(sessionFlag(command, "session-dir")),
          repo
        ),
        reused: true,
      };

  // NOTE: the rules render before `recordHost`, so a render fault records no host and a retried init reuses the session.
  const hostRules = renderHostRules(host, deps);
  recordHost(session.path, host);

  const copyPath = writeHostBrief(session.path, hostRules);

  const doctor = sessionDoctor(session.path, host, deps);
  const complete = `Session ${command.action} complete`;

  return {
    ok: true,
    summary: doctor.ok ? complete : `${complete}; doctor ${doctor.reason}`,
    path: session.path,
    reused: session.reused,
    hostRules,
    instructions: `Follow hostRules. ${copyPath} keeps a copy for recovery after compaction.`,
    doctor,
    ...(init && {
      hint: sessionInitHint(session.reused),
      sessionIdSource: suppliedId === null ? "generated" : "env",
      ...(suppliedId === null && { warning: GENERATED_ID_WARNING }),
    }),
  };
};
