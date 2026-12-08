import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { parseCommand, SESSION_ACTIONS, UsageError } from "./lib/cli.ts";
import { renameRetrying } from "./lib/node-fs-ext.ts";
import { hostOsOf } from "./lib/platform.ts";
import type { PlatformKey } from "./lib/platform.ts";
import {
  reprobeDeadCliBreaker,
  reprobeEmptyOutputBreaker,
  reprobeQuota,
} from "./lib/quota-store.ts";
import {
  AmbiguousSessionIdentityError,
  findRepoRoot,
  initSession,
  platformSessionId,
  reactivateSession,
  recordHost,
} from "./lib/session.ts";
import { SPECS, isPlatformId } from "./platforms/index.ts";
import { H } from "./policy/quota.ts";
import { normalizePlatform } from "./policy/roster.ts";
import { main as toolkitMain, nodeDeps } from "./toolkit/cli.ts";
import type { CliDeps } from "./toolkit/cli.ts";
import { renderCallTable, stripGeneratedMarkers } from "./toolkit/contracts.ts";
import { captureController } from "./toolkit/controller-capture.ts";
import { diagnosticsOn } from "./toolkit/diagnostics-capture.ts";
import { renderDispatchRules } from "./toolkit/dispatch-rules.ts";
import { doctorReport } from "./toolkit/doctor.ts";
import { sessionInitHint } from "./toolkit/hints.ts";
import { ToolError, capSummary } from "./toolkit/output.ts";
import { listSessions, seedIncrement } from "./toolkit/session-commands.ts";

/** The host-scoped doctor without a liveness probe; a throw becomes a fallback report so the session path still returns. */
const sessionDoctor = (session: string, host: PlatformKey, deps: EntryDeps) => {
  try {
    return doctorReport(
      session,
      deps.skillRoot,
      undefined,
      host,
      undefined,
      deps.sandboxSupported
    );
  } catch (error) {
    return {
      ok: false,
      reason: "fault",
      error: error instanceof Error ? error.message : String(error),
      level: "medium",
      coding: {},
      utility: {},
    };
  }
};

/** The host's dispatch rules for its platform; an undetected utility entry never matters, since the host role ignores it. */
const renderHostRules = (
  host: PlatformKey,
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
  host: PlatformKey,
  deps: Pick<CliDeps, "skillRoot" | "hostOs">
) => hostBriefText(renderHostRules(host, deps));

/** Rewrites `<session>/.state/briefs/host.md` with the rules through a unique temp file, so concurrent reactivates never share one; returns the path. */
const writeHostBrief = (session: string, rules: string) => {
  const file = path.join(session, ".state", "briefs", "host.md");
  const temp = `${file}.${crypto.randomUUID()}.tmp`;

  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(temp, hostBriefText(rules));
    renameRetrying(temp, file);
  } catch (error) {
    throw new ToolError(
      2,
      "fault",
      `Host brief ${file} cannot be written: ${error instanceof Error ? error.message : String(error)}`
    );
  } finally {
    fs.rmSync(temp, { force: true });
  }

  return file;
};

const DEFAULT_LIST_LIMIT = 20;

const GENERATED_ID_WARNING =
  "Session id is random, so a later init without --session-id starts a new session; pass --session-id or set the host chat id to reuse this one.";

// SECTION: help — prints call table from contracts or one toolkit.md section as raw text; reads no session, config or ledger.
const printHelp = (heading: string, deps: EntryDeps) => {
  const fail = (summary: string, reason: string, exit: number) => {
    deps.stdout(
      `${JSON.stringify({
        ok: false,
        summary: capSummary(summary),
        path: null,
        reason,
      })}\n`
    );

    return exit;
  };

  const key = heading.toLowerCase();

  if (key === "call table") {
    deps.stdout(renderCallTable());

    return 0;
  }

  let lines: string[];

  try {
    lines = stripGeneratedMarkers(
      fs.readFileSync(
        path.join(deps.skillRoot, "references", "toolkit.md"),
        "utf-8"
      )
    ).split(/\r?\n/u);
  } catch (error) {
    return fail(
      error instanceof Error ? error.message : String(error),
      "fault",
      2
    );
  }

  const start = key
    ? lines.findIndex(
        (line) =>
          line.toLowerCase() === `## ${key}` ||
          line.toLowerCase() === `### ${key}`
      )
    : -1;

  if (start === -1) {
    return fail(
      `Unknown or empty heading; valid headings: ${lines
        .filter((line) => /^#{2,3} /u.test(line))
        .map((line) => line.replace(/^#{2,3} /u, ""))
        .join(", ")}`,
      "usage",
      1
    );
  }

  const stop =
    lines[start]?.startsWith("## ") === true ? /^#{1,2} /u : /^#{1,3} /u;

  const end = lines.findIndex(
    (line, index) => index > start && stop.test(line)
  );

  deps.stdout(
    `${lines
      .slice(start, end === -1 ? lines.length : end)
      .join("\n")
      .trimEnd()}\n`
  );

  return 0;
};

type EntryDeps = CliDeps & { cwd?: () => string };

type SessionReply =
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

interface SessionFailure {
  reply: SessionReply;
  exit: number;
}

/** The reply and exit code of a failed `session` command. */
const sessionFailure = (
  error: unknown,
  argv: readonly string[]
): SessionFailure => {
  if (error instanceof AmbiguousSessionIdentityError) {
    const candidates: string[] = [];

    for (const candidate of error.candidates.slice(0, 5)) {
      if (
        Buffer.byteLength(JSON.stringify([...candidates, candidate])) > 1024
      ) {
        break;
      }

      candidates.push(candidate);
    }

    const candidateCount = error.candidates.length;

    return {
      reply: {
        ok: false,
        summary: capSummary(error.message),
        path: null,
        reason: "fault",
        help: "session reactivate",
        candidates,
        candidateCount,
        omitted: candidateCount - candidates.length,
      },
      exit: 2,
    };
  }

  if (error instanceof ToolError) {
    return {
      reply: {
        ok: false,
        summary: capSummary(error.message),
        path: null,
        reason: error.reason,
        help: `session ${argv[1]}`,
      },
      exit: error.exit,
    };
  }

  const usage = error instanceof UsageError;

  return {
    reply: {
      ok: false,
      summary: capSummary(
        error instanceof Error ? error.message : String(error)
      ),
      path: null,
      reason: usage ? "usage" : "fault",
      // SAFETY: SESSION_ACTIONS is a fixed tuple of literals; widening to readonly string[] for includes.
      help: (SESSION_ACTIONS as readonly string[]).includes(argv[1] ?? "")
        ? `session ${argv[1]}`
        : "call table",
    },
    exit: usage ? 1 : 2,
  };
};

export const main = async (
  argv: readonly string[] = process.argv.slice(2),
  deps: EntryDeps = nodeDeps()
) => {
  if (argv[0] === "help") {
    // NOTE: a `--flag` token and the token after it are options, not heading text.
    const words = argv
      .slice(1)
      .filter(
        (arg, index, rest) =>
          !arg.startsWith("--") && rest[index - 1]?.startsWith("--") !== true
      );

    return printHelp(words.join(" ").trim(), deps);
  }

  if (argv[0] !== "session") {
    return await toolkitMain([...argv], deps);
  }

  const print = (value: SessionReply) => {
    deps.stdout(`${JSON.stringify(value)}\n`);
  };

  try {
    const command = parseCommand(argv);

    if (
      // SAFETY: SESSION_ACTIONS is a fixed tuple of literals; widening to readonly string[] for includes.
      !(SESSION_ACTIONS as readonly string[]).includes(command.action ?? "")
    ) {
      throw new UsageError(
        `session requires ${SESSION_ACTIONS.slice(0, -1).join(
          ", "
        )}, or ${SESSION_ACTIONS.at(-1)}`
      );
    }

    const flag = (name: string) => command.flags[name];

    const required = (name: string) => {
      const value = flag(name);

      if (value === undefined) {
        throw new UsageError(`--${name} is required`);
      }

      return value;
    };

    const repo = findRepoRoot(deps.cwd ? deps.cwd() : process.cwd());

    if (repo === null) {
      throw new UsageError("session requires a Git repository");
    }

    if (command.action === "quota-reprobe") {
      const runQuotaReprobe = () => {
        const platform = required("platform");
        const mode = required("mode");

        if (!isPlatformId(platform)) {
          throw new UsageError("Unknown --platform");
        }

        if (!SPECS[platform].modes.some((entry) => entry.id === mode)) {
          throw new UsageError("Unknown --mode for platform");
        }

        const key = { platform, model: flag("model") ?? null, mode };
        let result;

        const store = {
          sessionDir: path.resolve(required("session-dir")),
          repositoryRoot: repo,
          bucketWidth: H,
        };

        try {
          result = reprobeQuota(store, key);
          reprobeEmptyOutputBreaker(
            store,
            { platform, model: key.model },
            Date.now()
          );
          reprobeDeadCliBreaker(store, platform, Date.now());
        } catch (error) {
          if (
            error instanceof Error &&
            ([
              "Linked quota path",
              "Invalid quota key or bucket width",
              "Quota session ownership mismatch",
            ].includes(error.message) ||
              /^Session manifest (?:is missing or invalid|has an unsupported or unsafe identity): /u.test(
                error.message
              ))
          ) {
            throw new UsageError(error.message);
          }

          throw error;
        }

        print({
          v: 1,
          action: "quota-reprobe",
          key: result.key,
          appliesTo: "future-waves",
          ...(result.warning !== undefined && { warning: result.warning }),
        });

        return 0;
      };

      return runQuotaReprobe();
    }

    const hostFlag = () => {
      const host = normalizePlatform(required("host"));

      if (!isPlatformId(host)) {
        throw new UsageError(
          `Unknown --host; use ${Object.keys(SPECS).join(", ")}`
        );
      }

      return host;
    };

    if (command.action === "list") {
      const sessions = await listSessions({
        repositoryRoot: repo,
        limit: Number(flag("limit") ?? DEFAULT_LIST_LIMIT),
        deps,
      });

      print({
        ok: true,
        summary: capSummary(`${sessions.length} sessions`),
        sessions,
      });

      return 0;
    }

    if (command.action === "seed-increment") {
      const seeded = await seedIncrement({
        repositoryRoot: repo,
        designSession: required("design-session"),
        increment: required("increment"),
        host: hostFlag(),
        now: new Date(deps.clock()),
        deps,
      });

      print({
        ok: true,
        summary: capSummary(
          `Increment ${seeded.increment} ${seeded.reused ? "reused" : "seeded"}`
        ),
        path: seeded.path,
        reused: seeded.reused,
        increment: seeded.increment,
      });

      return 0;
    }

    if (command.action === "controller-capture") {
      const captured = await captureController({
        sessionDir: required("session-dir"),
        repositoryRoot: repo,
        host: hostFlag(),
        ref: flag("ref"),
        deps,
      });

      print({
        ok: true,
        summary: capSummary(
          `Controller ${captured.commit.slice(0, 12)} captured`
        ),
        path: captured.path,
        commit: captured.commit,
        inventory: captured.inventory,
        doctor: captured.doctor,
      });

      return 0;
    }

    const runSessionCommand = () => {
      const host = hostFlag();

      const suppliedId =
        command.action === "init"
          ? (flag("session-id") ?? platformSessionId((name) => deps.env[name]))
          : null;

      const session =
        command.action === "init"
          ? initSession({
              repositoryRoot: repo,
              sessionId: suppliedId ?? crypto.randomUUID(),
              sessionTitle: required("objective"),
              objective: required("objective"),
              now: new Date(deps.clock()),
            })
          : {
              path: reactivateSession(
                path.resolve(required("session-dir")),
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

      print({
        ok: true,
        summary: capSummary(
          doctor.ok ? complete : `${complete}; doctor ${doctor.reason}`
        ),
        path: session.path,
        reused: session.reused,
        hostRules,
        instructions: `Follow hostRules. ${copyPath} keeps a copy for recovery after compaction.`,
        doctor,
        ...(command.action === "init" && {
          hint: sessionInitHint(session.reused),
          sessionIdSource: suppliedId === null ? "generated" : "env",
          ...(suppliedId === null && {
            warning: GENERATED_ID_WARNING,
          }),
        }),
      });

      return 0;
    };

    return runSessionCommand();
  } catch (error) {
    const { reply, exit } = sessionFailure(error, argv);
    print(reply);

    return exit;
  }
};

export const isEntry = (
  argvPath: string | undefined,
  realpath: (file: string) => string = fs.realpathSync,
  moduleUrl = import.meta.url
) =>
  argvPath !== undefined &&
  argvPath !== "" &&
  pathToFileURL(realpath(path.resolve(argvPath))).href === moduleUrl;

// NOTE: Node resolves symlinks for import.meta.url but not argv[1]; compare real paths so symlinked skill installs run.
if (isEntry(process.argv[1])) {
  process.exitCode = await main();
}
