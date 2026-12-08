import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import type { ParseArgsConfig } from "node:util";

import { isRecord } from "../lib/config.ts";
import { nodeErrorCode, stripBom } from "../lib/fs-ext.ts";
import { currentOs, orchestratorFor } from "../lib/platform.ts";
import type { Orchestrator } from "../lib/platform.ts";
import { readManifest, recordHost } from "../lib/session.ts";
import type { Manifest } from "../lib/session.ts";
import type { LaunchRole } from "../lib/usage/dispatch-role.ts";
import type { HostUsageFs } from "../lib/usage/rows.ts";
import { createNodeDiscovery } from "../platforms/discovery.ts";
import { SPECS, isPlatformId } from "../platforms/index.ts";
import { nodeProcess, nodeRunnerFs } from "../platforms/node-process.ts";
import {
  createOpencodePreparePorts,
  nativeOpencodeIntrospection,
  resolveEffectiveOpencodeLaunch,
} from "../platforms/opencode-runtime.ts";
import { nodeProbeSpawn } from "../platforms/probe.ts";
import type { ProbeDeps } from "../platforms/probe.ts";
import { runDelegate, sandboxBlocked } from "../platforms/runner.ts";
import type {
  DelegateRequest,
  LifecycleStep,
  ModeId,
  PlatformId,
  RunResult,
} from "../platforms/types.ts";
import { normalizePlatform } from "../policy/roster.ts";
import {
  briefSummary,
  createWorktree,
  renderBrief,
  renderExplorerBrief,
  renderOrchestratorBrief,
  renderTestCleanupBrief,
  renderVerifierBrief,
} from "./brief.ts";
import { checkRun } from "./check.ts";
import { reviewId } from "./confirmations.ts";
import { ACTION_CONTRACTS, ACTION_FLAGS } from "./contracts.ts";
import { delegateRun } from "./delegate.ts";
import { deliver, close, cleanup } from "./deliver.ts";
import { observeTool } from "./diagnostics-capture.ts";
import { diagnosticsRender } from "./diagnostics.ts";
import { doctorReport, doctorReportWithProbe } from "./doctor.ts";
import {
  BLOCKED_MARKER,
  failureReasonEvidence,
  parseBlockedReply,
} from "./domain/blocker.ts";
import type { DiagnosticEvent } from "./domain/diagnostics.ts";
import type { NativeFailure } from "./fanout/state.ts";
import { renderFixReviewLiteBrief } from "./fix-review-lite.ts";
import type { GitDeps } from "./git.ts";
import { isHintExcludedAction, stepHint } from "./hints.ts";
import { readJsonPayload } from "./input.ts";
import { continueIntegration, commit, abort } from "./integrate.ts";
import { land } from "./land.ts";
import {
  appendCleanupCheckpoint,
  appendLintEdit,
  appendRecords,
  currentHashes,
  foldLedger,
  latest,
  queryLedger,
  withLedger,
} from "./ledger.ts";
import type { Fold } from "./ledger.ts";
import { fixPlan, isClaimsTarget, lintArtifact, lintClaims } from "./lint.ts";
import { present, textValue } from "./narrow.ts";
import {
  capSummary,
  skeletonSummary,
  stepPrefix,
  summaryWithItems,
  ToolError,
  writeResult,
} from "./output.ts";
import type { HandlerResult, ToolResult } from "./output.ts";
import { validateRecord } from "./records.ts";
import { reportComplete, reportRender } from "./report.ts";
import { refreshFindingsSection, rulingReview } from "./review-findings.ts";
import {
  reviewDirectory,
  reviewFindingsFile,
  reviewRoundDirectory,
  reviewRoundEntries,
} from "./review-state.ts";
import type { RecoverySelection } from "./review-state.ts";
import { inStep, reviewRun } from "./review.ts";
import { resumeStatus, statusReport } from "./status.ts";
import { abandon } from "./writers.ts";

const earlyExclusiveFlags = ["probe", "resume-ref", "resume", "cleanup"];

const exclusiveFlags = [
  "affected",
  "brief",
  "no-check",
  "reuse",
  "fresh",
  "edit",
  "json",
  "text",
  "message",
  "base",
  "integration-path",
  "review-fix",
  "review-fix-json",
  "test-cleanup-json",
  "task",
  "test-cleanup",
  "helper-cleanup",
  "commit",
  "pins",
  "native-failed",
  "model",
  "effort",
  "fix-review-lite",
  "fix",
  "cycle",
  "note",
  "objective",
  "questions",
  "output-path",
  "increment",
  "parent-model-effort",
];

const booleanFlags = new Set([
  "affected",
  "brief",
  "no-check",
  "relaunch",
  "reuse",
  "fresh",
  "probe",
  "resume",
  "fix-review-lite",
  "fix",
  "helper-cleanup",
  "init-assignment",
]);

const toolkitFlags: ParseArgsConfig["options"] = Object.fromEntries(
  Array.from(ACTION_FLAGS.keys(), (flag) => [
    flag,
    booleanFlags.has(flag)
      ? { type: "boolean" }
      : { type: "string", multiple: flag === "native-failed" },
  ])
);

const checkExclusiveFlags = (
  flags: readonly string[],
  values: HandlerContext["values"],
  action: string
) => {
  for (const flag of flags) {
    if (values[flag] === undefined) {
      continue;
    }

    const actions = present(ACTION_FLAGS.get(flag), `actions for --${flag}`);

    if (actions.includes(action)) {
      continue;
    }

    const ordered =
      flag === "pins" || flag === "native-failed"
        ? actions.toReversed()
        : actions;

    const last = ordered.at(-1);

    const label =
      ordered.length === 1
        ? last
        : `${ordered.slice(0, -1).join(", ")} and ${last}`;

    const message = `--${flag} is only for ${label}`;

    throw new ToolError(1, "invalid-input", message);
  }
};

// NOTE: a bound plan or design lints against its governing spec, so an omitted requirement fails the plain lint like the edit path.
const lintBound = (session: string, file: string, repositoryRoot: string) => {
  const fold = foldLedger(session);
  const bind = latest(fold, "bind");

  return lintArtifact(file, { repositoryRoot, fold, ...(bind && { bind }) });
};

// SECTION: Lint modes
// Each mode bars the flags of the others; a plain artifact lint takes only the edit flags.
const LINT_BARRED_FLAGS = {
  claims: ["edit", "json", "fix", "fix-review-lite"],
  fix: ["edit", "json", "cycle", "fix-review-lite"],
  artifact: ["cycle"],
};

const checkLintFlags = (
  values: HandlerContext["values"],
  mode: keyof typeof LINT_BARRED_FLAGS
) => {
  const clash = LINT_BARRED_FLAGS[mode].find(
    (flag) => values[flag] !== undefined && values[flag] !== false
  );

  if (clash !== undefined) {
    throw new ToolError(
      1,
      "invalid-input",
      mode === "artifact"
        ? `--${clash} is only for a claims file`
        : `--${clash} cannot combine with ${mode === "fix" ? "--fix" : "a claims file"}`
    );
  }
};

const planReviewed = (session: string, plan: string) => {
  const directory = reviewDirectory(session, reviewId("plan", plan));

  try {
    return reviewRoundEntries(fs.readdirSync(directory)).some(({ number }) =>
      fs.existsSync(reviewFindingsFile(reviewRoundDirectory(directory, number)))
    );
  } catch {
    // A plan that never had a review has no directory.
    return false;
  }
};

/** Why `lint run --fix` must not move the plan: an approval or a completed review round binds its bytes. */
const planLock = (fold: Fold, session: string, plan: string) => {
  if (
    fold.records.some(
      (row) => row.kind === "approval" && Object.hasOwn(row.data, "plan")
    )
  ) {
    return "the session holds a plan approval";
  }

  return planReviewed(session, plan)
    ? "a review round of the plan is complete"
    : undefined;
};

// NOTE: --fix runs under the ledger lock so an approval cannot land between the guard and the write.
const lintFixed = async (ctx: HandlerContext, artifactPath: string) =>
  await withLedger(
    ctx.session,
    "lint run",
    ctx.deps,
    // oxlint-disable-next-line eslint/require-await -- LedgerTransaction callbacks return a promise; the fix path is synchronous.
    async (tx) => ({
      fixed: fixPlan(artifactPath, () =>
        planLock(tx.fold, ctx.session, artifactPath)
      ),
      value: lintBound(ctx.session, artifactPath, ctx.manifest.repositoryRoot),
    })
  );

const parseNativeFailure = (entry: string | boolean) => {
  if (typeof entry !== "string") {
    throw new ToolError(
      1,
      "invalid-input",
      "--native-failed must be <attempt>=<reason>"
    );
  }

  const separator = entry.indexOf("=");
  const attempt = entry.slice(0, separator).trim();
  const rawReason = entry.slice(separator + 1).trim();

  if (separator <= 0 || !attempt || !rawReason) {
    throw new ToolError(
      1,
      "invalid-input",
      "--native-failed must be <attempt>=<reason>"
    );
  }

  const { isBlocked, raw } = parseBlockedReply(rawReason);
  const { reason, reasonHash } = failureReasonEvidence(raw);

  return {
    attempt,
    reason: isBlocked ? `${BLOCKED_MARKER} ${reason}` : reason,
    reasonHash,
  };
};

export type { HandlerResult } from "./output.ts";

export interface HandlerContext {
  session: string;
  manifest: Manifest;
  args: string[];
  nativeFailures?: readonly NativeFailure[];
  values: Record<string, string | boolean | (string | boolean)[] | undefined>;
  deps: CliDeps;
}

export interface CliDeps {
  probe?: ProbeDeps;
  readStdin?: () => string;
  hostUsageFs?: HostUsageFs;
  diagnostics?: (event: DiagnosticEvent) => void;
  launch?: (role: LaunchRole, file: string) => void;
  recovery?: (
    ref: unknown,
    actual: Omit<RecoverySelection, "targetHash"> & {
      target: { base: string; head: string };
    },
    subject: string
  ) =>
    | ((replies: readonly { slot: string; state: string }[]) => void)
    | undefined;
  delegate: (
    platform: PlatformId,
    request: DelegateRequest,
    mode: ModeId
  ) => Promise<RunResult>;
  modes: (platform: PlatformId) => readonly ModeId[];
  orchestrator: Orchestrator | null;
  liveness: Readonly<Record<string, boolean>>;
  sandboxSupported?: Readonly<Record<string, boolean>>;
  run: GitDeps["run"];
  hook?: (point: string) => Promise<void> | void;
  stdout: (line: string) => void;
  env: NodeJS.ProcessEnv;
  clock: () => number;
  sleep: (ms: number) => Promise<void>;
  pid: number;
  host: string;
  isAlive: (pid: number) => boolean;
  skillRoot: string;
  /** OS that brief renders target; defaults to the running OS (`hostOsOf` in `lib/platform.ts`). */
  hostOs?: NodeJS.Platform;
  handler?: (context: HandlerContext) => Promise<HandlerResult>;
  writeResult?: typeof writeResult;
}

const clock = () => Date.now();

const carriesInvocations = (
  error: unknown
): error is Pick<RunResult, "invocations"> =>
  typeof error === "object" &&
  error !== null &&
  "invocations" in error &&
  Array.isArray(error.invocations);

export const nodeDeps = (): CliDeps => {
  const osEnv = currentOs();
  const discovery = createNodeDiscovery(SPECS, osEnv);

  const modes = (platform: PlatformId) =>
    SPECS[platform].modes
      .filter((mode) => discovery.resolve(platform, mode.id).status === "path")
      .map((mode) => mode.id);

  const runnerFs = nodeRunnerFs;

  return {
    probe: {
      spawn: nodeProbeSpawn,
      osEnv,
      discovery,
      exists: fs.existsSync,
      cwd: process.cwd(),
      now: clock,
    },
    modes,
    orchestrator: null,
    readStdin: () => fs.readFileSync(0, "utf-8"),
    liveness: Object.fromEntries(
      Object.keys(SPECS)
        .filter(isPlatformId)
        .map((platform) => [platform, modes(platform).length > 0])
    ),
    sandboxSupported: Object.fromEntries(
      Object.entries(SPECS).map(([platform, spec]) => [
        platform,
        !sandboxBlocked(spec, true, osEnv),
      ])
    ),
    async delegate(platform, request, mode) {
      // Preflight steps belong to this call's first invocation only, never to a later retry or reserve call.
      const steps: LifecycleStep[] = [];
      let attached = false;

      // A continued call's recovered row records an earlier process's launch, so the steps wait for this call's own row.
      const attach = (rows: RunResult["invocations"]) => {
        const first = rows.find(
          (row) =>
            request.openLaunch === undefined ||
            row.startMs !== request.openLaunch.startMs
        );

        if (!attached && first) {
          attached = true;

          if (steps.length) {
            first.lifecycleSteps = [...steps, ...(first.lifecycleSteps ?? [])];
          }
        }

        return rows;
      };

      const notify = (row: RunResult["invocations"][number]) => {
        attach([row]);

        try {
          request.onInvocation?.(row);
        } catch {
          void 0;
          // An observer failure must not change the delegate outcome.
        }
      };

      const failedLaunch = (
        cls: "not-found" | "config" | "timeout",
        detail: string
      ): RunResult => {
        const row: RunResult["invocations"][number] = {
          platform,
          model: request.model,
          mode,
          effort: request.effort,
          launched: false,
          outcome: cls,
        };

        notify(row);

        return { outcome: { status: "fail", cls, detail }, invocations: [row] };
      };

      const binary = discovery.resolve(platform, mode).path;

      if (typeof binary !== "string" || binary === "") {
        return failedLaunch("not-found", `${platform}: missing ${mode}`);
      }

      const deadline = Date.now() + request.timeoutMs;
      let resolved = request;

      // A blocked sandbox skips introspection so the runner gate refuses before any process starts.
      if (
        platform === "opencode" &&
        !sandboxBlocked(SPECS[platform], request.sandbox, osEnv)
      ) {
        try {
          resolved = await resolveEffectiveOpencodeLaunch(
            request,
            nativeOpencodeIntrospection(
              binary,
              request,
              process.env,
              request.timeoutMs,
              request.collectLifecycle === true ? steps : undefined
            )
          );
        } catch (error) {
          const detail = String(error);

          return failedLaunch(
            detail.includes(
              "effective-config-unverified: opencode-lifecycle-timeout:"
            )
              ? "timeout"
              : "config",
            detail
          );
        }
      }

      resolved = {
        ...resolved,
        timeoutMs: Math.max(1, deadline - Date.now()),
        ...(request.onInvocation && { onInvocation: notify }),
      };

      try {
        const run = await runDelegate(SPECS[platform], resolved, mode, {
          process: nodeProcess,
          fs: runnerFs,
          env: process.env,
          osEnv,
          binary,
          nonce: crypto.randomUUID,
          workspaceRoot: request.cwd,
          clock: {
            now: () => Date.now(),
            every: (ms, fn) => {
              const timer = setInterval(fn, ms);

              return () => {
                clearInterval(timer);
              };
            },
          },
          ...(platform === "opencode" && {
            prepare: createOpencodePreparePorts(deadline),
          }),
        });

        attach(run.invocations);

        return run;
      } catch (error) {
        attach(carriesInvocations(error) ? error.invocations : []);
        throw error;
      }
    },
    run: async (argv, options) =>
      // oxlint-disable-next-line promise/avoid-new -- the executor bridges child-process events to promise settlement; no promise API covers it.
      await new Promise((resolve, reject) => {
        // cmd.exe must receive the plan command without Node's argument quoting.
        const command = present(argv[0], "command");

        const child = spawn(command, argv.slice(1), {
          cwd: options.cwd,
          env: { ...process.env, ...options.env },
          windowsHide: true,
          windowsVerbatimArguments:
            process.platform === "win32" && command.toLowerCase() === "cmd.exe",
          stdio: "pipe",
        });

        let stdout = "";
        let stderr = "";
        child.stdout.setEncoding("utf-8");
        child.stderr.setEncoding("utf-8");
        child.stdout.on("data", (chunk) => {
          stdout += chunk;
        });
        child.stderr.on("data", (chunk) => {
          stderr += chunk;
        });
        child.on("error", reject);
        child.on("close", (exit, signal) => {
          resolve({
            exit: exit ?? 1,
            stdout,
            stderr,
            ...(signal && { signal }),
          });
        });
        child.stdin.on("error", (error) => {
          if (nodeErrorCode(error) !== "EPIPE") {
            reject(error);
          }
        });
        child.stdin.end(options.stdin);
      }),
    stdout: (line) => {
      process.stdout.write(line);
    },
    env: process.env,
    clock,
    sleep: async (ms) => {
      await delay(ms);
    },
    pid: process.pid,
    host: os.hostname(),
    isAlive: (pid) => {
      try {
        process.kill(pid, 0);

        return true;
      } catch (error) {
        return nodeErrorCode(error) === "EPERM";
      }
    },
    skillRoot: fileURLToPath(new URL("../..", import.meta.url)),
  };
};

interface LintEditFields {
  class: string;
  affects: string[];
  rationale: string;
  diffRef: string;
  before?: string;
}

const isLintEditFields = (value: unknown): value is LintEditFields =>
  isRecord(value) &&
  typeof value["class"] === "string" &&
  Array.isArray(value["affects"]) &&
  value["affects"].every((item) => typeof item === "string") &&
  typeof value["rationale"] === "string" &&
  typeof value["diffRef"] === "string" &&
  (value["before"] === undefined || typeof value["before"] === "string");

const readLintEditFields = (ctx: HandlerContext) => {
  const input = readJsonPayload(ctx, {
    fileFlag: "edit",
    inlineFlag: "json",
    optional: true,
    label: "--edit fields",
  });

  if (input === undefined) {
    // oxlint-disable-next-line unicorn/no-useless-undefined -- explicit undefined keeps consistent-return satisfied across the absent and validated branches.
    return undefined;
  }

  if (!isRecord(input)) {
    throw new ToolError(
      1,
      "invalid-input",
      "--edit fields must be a JSON object"
    );
  }

  const fields = input;
  const allowed = ["class", "affects", "rationale", "diffRef", "before"];
  const unknownKey = Object.keys(fields).find((key) => !allowed.includes(key));

  if (unknownKey !== undefined) {
    throw new ToolError(
      1,
      "invalid-input",
      `Unknown --edit field: ${unknownKey}. Allowed fields: ${allowed.join(", ")}.`
    );
  }

  // The ledger supplies these fields under the lock. Use valid placeholders to check caller fields now.
  const placeholder = `sha256:${"0".repeat(64)}`;

  try {
    validateRecord({
      kind: "edit",
      by: "orchestrator",
      key: "lint-edit:plan:1",
      data: {
        before: placeholder,
        ...fields,
        artifact: "plan",
        after: placeholder,
      },
    });
  } catch (error) {
    if (error instanceof ToolError) {
      throw new ToolError(1, "invalid-input", error.message);
    }

    throw error;
  }

  // validateRecord already refused a wrong shape; this carries that proof into the type.
  if (!isLintEditFields(fields)) {
    throw new ToolError(1, "invalid-input", "--edit fields are invalid");
  }

  return fields;
};

interface HandlerTable {
  readonly [action: string]: (
    context: HandlerContext
  ) => Promise<HandlerResult>;
}

const warnedSummary = (outcome: string, warnings: string[]) =>
  summaryWithItems(
    warnings.length
      ? `${outcome}; ${warnings.length} warning${warnings.length === 1 ? "" : "s"}`
      : outcome,
    warnings
  );

const handlers: HandlerTable = {
  "delegate run": delegateRun,
  "review run": reviewRun,
  "report render": reportRender,
  "report complete": reportComplete,
  "diagnostics render": diagnosticsRender,
  "brief render": renderBrief,
  "brief explorer": renderExplorerBrief,
  "brief orchestrator": renderOrchestratorBrief,
  "brief test-cleanup": renderTestCleanupBrief,
  "brief verifier": renderVerifierBrief,
  "brief fix-review-lite": renderFixReviewLiteBrief,
  "worktree continue": continueIntegration,
  "worktree commit": commit,
  "worktree abort": abort,
  "worktree deliver": deliver,
  "worktree close": close,
  "worktree cleanup": cleanup,
  "worktree create": createWorktree,
  "worktree land": land,
  "worktree abandon": abandon,
  "check run": checkRun,
  // oxlint-disable-next-line eslint/complexity -- ledger-append branches per arg shape, cleanup value, and stdin presence.
  "ledger append": async ({ session, manifest, args, values, deps }) => {
    const [source] = args;

    if (args.length !== 1 || source === undefined) {
      throw new ToolError(
        1,
        "invalid-input",
        "ledger append takes one record file or -: ledger append <record.json|-> --session <session>"
      );
    }

    const stdin = source === "-";

    if (values["cleanup"] !== undefined && !stdin) {
      throw new ToolError(1, "invalid-input", "--cleanup requires stdin");
    }

    const file = stdin ? "" : path.resolve(source);
    let text: string;

    try {
      text = stdin
        ? present(deps.readStdin, "stdin reader")()
        : fs.readFileSync(file, "utf-8");
    } catch {
      throw new ToolError(
        1,
        "invalid-input",
        stdin
          ? "Cannot read records from stdin"
          : `Cannot read record file ${file}`
      );
    }

    let input: unknown;

    try {
      input = JSON.parse(stripBom(text));
    } catch (error) {
      throw new ToolError(
        1,
        "invalid-input",
        (stdin
          ? "Records from stdin are not valid JSON: "
          : `Record file ${file} is not valid JSON: `) +
          (error instanceof Error ? error.message : String(error))
      );
    }

    if (values["cleanup"] !== undefined) {
      const { result: value, fold: postFold } = await appendCleanupCheckpoint(
        session,
        values["cleanup"],
        input,
        deps
      );

      return {
        ok: true,
        value,
        summary: warnedSummary(
          `seq ${value.seq}${value.deduped ? " deduped" : " appended"}`,
          value.warnings ?? []
        ),
        exit: 0,
        postFold,
      };
    }

    let findingsSection: ReturnType<typeof refreshFindingsSection> | null =
      null;

    let findingsSectionReason: string | undefined;
    let postFold: Fold | undefined;

    const appended = await appendRecords(session, input, deps, {
      onCommit: (fold) => {
        postFold = fold;
        const reviews = new Set<string>();

        for (const item of Array.isArray(input) ? input : [input]) {
          if (!isRecord(item)) {
            continue;
          }

          const record = item;
          const { data } = record;

          if (!isRecord(data)) {
            continue;
          }

          // A bind that follows a review renders the rounds its refreshes skipped; a bind before any review leaves the artifact alone.
          if (record["kind"] === "bind") {
            for (const kind of ["plan", "design"] as const) {
              const relative = data[kind];

              if (typeof relative !== "string") {
                continue;
              }

              const review = reviewId(
                kind,
                path.resolve(manifest.repositoryRoot, relative)
              );

              if (fs.existsSync(reviewDirectory(session, review))) {
                reviews.add(review);
              }
            }

            continue;
          }

          if (record["kind"] !== "ruling") {
            continue;
          }

          const { subject } = data;

          const review =
            typeof subject === "string" ? rulingReview(subject) : null;

          if (review !== null) {
            reviews.add(review);
          }
        }

        for (const review of reviews) {
          findingsSection = refreshFindingsSection(
            session,
            manifest,
            review,
            // oxlint-disable-next-line eslint/no-loop-func -- the reason callback runs synchronously inside refreshFindingsSection; no deferred capture occurs.
            (reason) => {
              findingsSectionReason = reason;
            }
          );

          if (findingsSection !== "skipped") {
            findingsSectionReason = undefined;
          }
        }
      },
    });

    const value = {
      ...appended,
      ...(Boolean(findingsSection) && {
        findingsSection,
        ...(findingsSectionReason !== undefined &&
          findingsSectionReason !== "" && { findingsSectionReason }),
      }),
    };

    const outcome = Array.isArray(input)
      ? `${appended.count} records (last seq ${appended.seq}${
          appended.deduped ? ", all deduped" : ""
        })`
      : `seq ${value.seq}${value.deduped ? " deduped" : " appended"}`;

    // A verification record may omit its outcome, so the summary states the stored one.
    const last = postFold?.records.find((row) => row.seq === appended.seq);

    const stored =
      last?.kind === "integrate" && last.data["phase"] === "verification"
        ? `, outcome ${textValue(last.data["outcome"])}`
        : "";

    const summary = warnedSummary(
      `${outcome}${stored}`,
      appended.warnings ?? []
    );

    return { ok: true, value, summary, exit: 0, ...(postFold && { postFold }) };
  },
  // oxlint-disable-next-line eslint/require-await -- handler table requires async; the query path is synchronous.
  "ledger query": async ({ session, values, args }) => {
    if (args.length) {
      throw new ToolError(1, "invalid-input", "query takes only filters");
    }

    const fold = foldLedger(session);

    const value = queryLedger(fold, {
      kind: values["kind"],
      key: values["key"],
      since: values["since"],
    });

    return {
      ok: true,
      value,
      summary: `${value.length} records; last ${JSON.stringify(value.at(-1) ?? null)}`,
      exit: 0,
      postFold: fold,
    };
  },
  "doctor run": async ({ session, manifest, values, args, deps }) => {
    if (args.length) {
      throw new ToolError(1, "invalid-input", "doctor takes only options");
    }

    let fold: Fold | undefined;

    if (values["level"] === undefined) {
      try {
        fold = foldLedger(session);
      } catch {
        // NOTE: the doctor re-folds inside its own guard and reports the ledger fault as a finding.
        fold = undefined;
      }
    }

    const host =
      orchestratorFor(manifest.host, (name) => deps.env[name])?.platform ??
      null;

    const reportArgs = [
      session,
      deps.skillRoot,
      values["level"],
      host,
      deps.liveness,
      deps.sandboxSupported,
      fold,
    ] as const;

    const value =
      values["probe"] === true
        ? await doctorReportWithProbe(...reportArgs, deps.probe)
        : doctorReport(...reportArgs);

    return {
      ok: value.ok,
      value,
      summary: JSON.stringify(value),
      exit: 0,
      ...(value.reason !== undefined &&
        value.reason !== "" && { reason: value.reason }),
      ...(fold && { postFold: fold }),
    };
  },
  "status show": async (ctx) => {
    const { session, manifest, args, deps } = ctx;

    if (args.length) {
      throw new ToolError(1, "invalid-input", "status takes no arguments");
    }

    if (ctx.values["resume"] === true) {
      const result = await resumeStatus(ctx);

      return {
        ok: true,
        ...result,
        summary: JSON.stringify(result.value),
        exit: 0,
      };
    }

    const fold = foldLedger(session);

    const value = await statusReport(
      session,
      manifest.repositoryRoot,
      deps,
      fold
    );

    return {
      ok: true,
      value,
      summary: JSON.stringify(value),
      exit: 0,
      postFold: fold,
    };
  },
  // oxlint-disable-next-line eslint/complexity -- lint-run branches per artifact errors, edit payload, and brief flag.
  "lint run": async (ctx) => {
    const { args, manifest, session, deps } = ctx;
    const [target] = args;

    if (args.length !== 1 || target === undefined) {
      throw new ToolError(
        1,
        "invalid-input",
        `lint run takes one artifact path. Usage: ${
          present(ACTION_CONTRACTS["lint run"], "lint run contract").arguments
        }`
      );
    }

    const fix = ctx.values["fix"] === true;

    if (isClaimsTarget(target)) {
      checkLintFlags(ctx.values, "claims");

      const claims = lintClaims(
        session,
        path.resolve(target),
        typeof ctx.values["cycle"] === "string"
          ? ctx.values["cycle"]
          : undefined
      );

      return {
        ok: true,
        value: { kind: "claims", errors: [], warnings: [], ...claims },
        summary: `claims: ${claims.rows} rows, cycle ${claims.cycle}, 0 errors; ${claims.hash}`,
        exit: 0,
      };
    }

    checkLintFlags(ctx.values, fix ? "fix" : "artifact");
    const withBrief = ctx.values["fix-review-lite"] === true;
    let editFields: ReturnType<typeof readLintEditFields>;

    try {
      editFields = readLintEditFields(ctx);
    } catch (error) {
      throw withBrief ? inStep(error, "edit") : error;
    }

    if (withBrief && !editFields) {
      throw new ToolError(
        1,
        "invalid-input",
        "--fix-review-lite needs --edit or --json"
      );
    }

    const artifactPath = path.resolve(target);

    let checked: Awaited<ReturnType<typeof appendLintEdit>> & {
      fixed?: string[];
    };

    try {
      if (editFields) {
        checked = await appendLintEdit(session, artifactPath, editFields, deps);
      } else if (fix) {
        checked = await lintFixed(ctx, artifactPath);
      } else {
        checked = {
          value: lintBound(session, artifactPath, manifest.repositoryRoot),
        };
      }
    } catch (error) {
      throw withBrief ? inStep(error, "edit") : error;
    }

    const { value } = checked;
    const ok = value.errors.length === 0;

    const { fixed = [] } = "fixed" in checked ? checked : {};

    const items = [
      ...fixed.map((entry) => `fixed: ${entry}`),
      ...[...value.errors, ...value.warnings].map(
        (defect) => `L${defect.line ?? "-"} ${defect.code}: ${defect.message}`
      ),
    ];

    const edit = "edit" in checked ? checked.edit : undefined;

    const editStatus = edit
      ? `edit seq ${edit.seq} ${edit.deduped ? "deduped" : "appended"}`
      : "";

    const head = `${value.kind}: ${value.errors.length} errors, ${
      value.warnings.length
    } warnings; ${value.hash}${editStatus && `; ${editStatus}`}${
      fix ? `; fixed ${fixed.length}` : ""
    }`;

    if (withBrief && ok && edit) {
      let rendered: Awaited<ReturnType<typeof renderFixReviewLiteBrief>>;

      try {
        // NOTE: pass the process-resolved path so a relative target is not re-resolved against the repository root.
        rendered = await renderFixReviewLiteBrief({
          ...ctx,
          args: [artifactPath],
        });
      } catch (error) {
        throw inStep(error, "fix-review-lite", editStatus);
      }

      const { value: brief, postFold } = rendered;

      return {
        ok: true,
        value: { ...value, edit, brief },
        summary: briefSummary(
          `${head}; brief ${brief.review} round ${brief.round}: ${brief.citations} citations, ${brief.unresolved} unresolved, ${brief.withheld} withheld`,
          deps.orchestrator?.platform,
          brief,
          brief.briefPath,
          brief.bytes,
          {
            tail: `; skeleton ${JSON.stringify(brief.noteSkeleton)}`,
            shortPath: `.state/briefs/${path.basename(brief.briefPath)}`,
          }
        ),
        exit: 0,
        postFold,
      };
    }

    return {
      ok,
      value: { ...value, ...(edit && { edit }), ...(fix && { fixed }) },
      summary: summaryWithItems(
        withBrief && !ok ? `lint-errors; ${head}` : head,
        items,
        withBrief && !ok ? Buffer.byteLength(stepPrefix("edit")) : 0
      ),
      exit: ok ? 0 : 4,
      ...(!ok && { reason: "lint-errors" }),
      ...(!ok && withBrief && { step: "edit" }),
    };
  },
};

export const TOOL_ACTIONS = Object.keys(handlers);

// SECTION: Combined actions
// A stepped outcome points help at the failing step's action; the submit and integrate steps fall back to the combined action in argv.
const STEP_HELP = new Map([
  ["check", "check run"],
  ["edit", "lint run"],
  ["fix-review-lite", "brief fix-review-lite"],
  ["note", "ledger append"],
  ["review", "review run"],
]);

const stepHelp = (step: string, reason: string | undefined) =>
  step === "integrate" && reason === "integration-abandoned"
    ? "worktree create"
    : STEP_HELP.get(step);

// oxlint-disable-next-line eslint/complexity -- dispatch branches per arg rewrite, handler lookup, and native-pending reason.
export const main = async (argv: string[], deps: CliDeps = nodeDeps()) => {
  const print = (result: ToolResult) => {
    const { exit, help: stepOverride, ...output } = result;

    // Refusals name the toolkit.md section to read; argv (not parsed positionals) keeps a parse failure on a valid action pointed at its section.
    let help: string | undefined;

    if (!output.ok && output.reason !== "native-pending") {
      help =
        stepOverride ??
        (handlers[`${argv[0] ?? ""} ${argv[1] ?? ""}`] === undefined
          ? "call table"
          : `${argv[0]} ${argv[1]}`);
    }

    deps.stdout(
      `${JSON.stringify({
        ...output,
        summary: capSummary(output.summary),
        ...(help !== undefined && help !== "" && { help }),
      })}\n`
    );

    return exit;
  };

  let nativeFailures: readonly NativeFailure[] = [];
  let parsed: ReturnType<typeof parseArgs>;
  let session: string;
  let manifest: Manifest;
  let tool: string;
  let action: string;

  try {
    const args = argv.flatMap((arg, index) => {
      if (arg === "--since" && /^-\d/u.test(argv[index + 1] ?? "")) {
        return [`${arg}=${argv[index + 1]}`];
      }

      if (index > 0 && argv[index - 1] === "--since" && /^-\d/u.test(arg)) {
        return [];
      }

      return [arg];
    });

    parsed = parseArgs({
      args,
      allowPositionals: true,
      strict: true,
      options: toolkitFlags,
    });
    [tool = "", action = ""] = parsed.positionals;
    const fullAction = `${tool} ${action}`;
    checkExclusiveFlags(earlyExclusiveFlags, parsed.values, fullAction);

    if (!handlers[fullAction]) {
      const toolActions = TOOL_ACTIONS.filter((name) =>
        name.startsWith(`${tool} `)
      ).map((name) => name.slice(tool.length + 1));

      throw new Error(
        action && toolActions.length
          ? `Unknown action ${fullAction}; ${tool} actions: ${toolActions.join(", ")}`
          : "Unknown tool or action"
      );
    }

    checkExclusiveFlags(exclusiveFlags, parsed.values, fullAction);
    const reports = parsed.values["native-failed"];

    if (reports !== undefined) {
      nativeFailures = (Array.isArray(reports) ? reports : [reports]).map(
        parseNativeFailure
      );
      delete parsed.values["native-failed"];
    }

    if (typeof parsed.values["session"] !== "string") {
      throw new TypeError("Missing --session");
    }

    session = path.resolve(parsed.values["session"]);
    manifest = readManifest(session);

    // NOTE: plain `worktree create` names --host only for its --brief render, so the flag is optional there.
    const hostSensitive =
      present(ACTION_FLAGS.get("host"), "actions for --host").includes(
        fullAction
      ) &&
      (fullAction !== "worktree create" || parsed.values["brief"] === true);

    const hostRaw = parsed.values["host"];

    if (hostSensitive) {
      if (typeof hostRaw !== "string") {
        throw fullAction === "worktree create"
          ? new ToolError(1, "invalid-input", "--brief needs --host <platform>")
          : new TypeError("Missing --host");
      }

      const normalized = normalizePlatform(hostRaw);

      if (!isPlatformId(normalized)) {
        throw new Error(`Unknown --host; use ${Object.keys(SPECS).join(", ")}`);
      }

      recordHost(session, normalized);
      manifest = { ...manifest, host: normalized };
    } else if (hostRaw !== undefined) {
      throw new Error(
        "--host is only for doctor run, review run, delegate run, brief render, brief explorer, brief orchestrator, brief test-cleanup, brief verifier, brief fix-review-lite and worktree create --brief"
      );
    }
  } catch (error) {
    if (error instanceof ToolError) {
      return print({
        ok: false,
        summary: error.message,
        path: null,
        reason: error.reason,
        exit: error.exit,
      });
    }

    // A usage refusal names the action grammar so one retry can fix the flag.
    const synopsis = ACTION_CONTRACTS[`${argv[0] ?? ""} ${argv[1] ?? ""}`];
    const detail = error instanceof Error ? error.message : String(error);

    return print({
      ok: false,
      summary:
        synopsis === undefined
          ? detail
          : `${detail}\nUsage: ${synopsis.arguments}`,
      path: null,
      reason: "usage",
      exit: 1,
    });
  }

  const { kind: rawKind } = parsed.values;

  let kind: string | undefined;

  if (typeof rawKind === "string") {
    kind = rawKind;
  } else if (parsed.positionals[2]?.endsWith(".plan.md") === true) {
    kind = "plan";
  } else if (parsed.positionals[2]?.endsWith(".design.md") === true) {
    kind = "design";
  } else {
    kind = undefined;
  }

  // A recorded host builds the orchestrator; a copy keeps the caller's deps unmodified.
  const resolvedDeps = {
    ...deps,
    orchestrator:
      orchestratorFor(manifest.host, (name) => deps.env[name]) ??
      deps.orchestrator,
  };

  const observation =
    tool === "report" || tool === "diagnostics"
      ? undefined
      : observeTool(session, tool, action, kind, resolvedDeps);

  let outcome: HandlerResult;

  try {
    const handler = present(
      resolvedDeps.handler ?? handlers[`${tool} ${action}`],
      "handler"
    );

    outcome = await handler({
      session,
      manifest,
      args: parsed.positionals.slice(2),
      values: parsed.values,
      nativeFailures,
      deps: observation?.deps ?? resolvedDeps,
    });
  } catch (error) {
    const fault =
      error instanceof ToolError
        ? error
        : new ToolError(
            2,
            "fault",
            error instanceof Error ? error.message : String(error)
          );

    // A stepped refusal keeps its reason ahead of the detail so the prefixed summary reads `<step>: <reason>`.
    const head =
      fault.step === undefined || fault.message === fault.reason
        ? fault.message
        : `${fault.reason}: ${fault.message}`;

    outcome = {
      ok: false,
      summary:
        fault.skeleton === undefined
          ? head
          : skeletonSummary(
              head,
              fault.skeleton,
              fault.step === undefined
                ? 0
                : Buffer.byteLength(stepPrefix(fault.step))
            ),
      reason: fault.reason,
      exit: fault.exit,
      value: {
        reason: fault.reason,
        message: fault.message,
        ...(fault.skeleton !== undefined && { skeleton: fault.skeleton }),
      },
      ...(fault.step !== undefined && { step: fault.step }),
    };
  }

  const resumeRef = observation?.finish(outcome);

  if (
    resumeRef !== undefined &&
    resumeRef !== "" &&
    tool === "status" &&
    action === "show" &&
    parsed.values["resume"] === true
  ) {
    const value =
      typeof outcome.value === "object"
        ? { ...outcome.value, resumeRef }
        : { resumeRef };

    const summary = JSON.stringify(value);

    if (Buffer.byteLength(summary) <= 2048) {
      outcome = { ...outcome, value, summary };
    }
  }

  try {
    const resultPath = (resolvedDeps.writeResult ?? writeResult)(
      session,
      tool,
      action,
      outcome.value
    );

    const reason =
      outcome.reason ??
      (outcome.ok && (tool === "delegate" || tool === "review")
        ? "complete"
        : undefined);

    const fullAction = `${tool} ${action}`;
    let hint: string | undefined;

    if (
      outcome.ok &&
      reason !== "native-pending" &&
      !isHintExcludedAction(fullAction)
    ) {
      try {
        const fold = outcome.postFold ?? foldLedger(session);

        const current = currentHashes(
          manifest.repositoryRoot,
          latest(fold, "bind")
        );

        hint = stepHint({
          fold,
          current,
          action: fullAction,
          result: { ok: outcome.ok, reason, value: outcome.value },
          session,
          manifest,
        });
      } catch {
        hint = undefined;
      }
    }

    const { step } = outcome;
    const stepped = step === undefined ? undefined : stepHelp(step, reason);

    return print({
      ok: outcome.ok,
      summary:
        step === undefined
          ? outcome.summary
          : `${stepPrefix(step)}${outcome.summary}`,
      path: resultPath,
      exit: outcome.exit,
      ...(reason !== undefined && reason !== "" && { reason }),
      ...(step !== undefined && { step }),
      ...(stepped !== undefined && { help: stepped }),
      ...(hint !== undefined && hint !== "" && { hint }),
    });
  } catch (error) {
    return print({
      ok: false,
      summary: error instanceof Error ? error.message : String(error),
      path: null,
      reason: "fault",
      exit: 2,
    });
  }
};

if (
  typeof process.argv[1] === "string" &&
  process.argv[1] !== "" &&
  path.resolve(process.argv[1]) === import.meta.filename
) {
  process.exitCode = await main(process.argv.slice(2));
}
