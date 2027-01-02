import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { strictlyWithin, toPosixPath } from "../lib/fs-ext.ts";
import { sha256 } from "../lib/hash.ts";
import { sortedJson } from "../lib/json.ts";
import { writeAtomic } from "../lib/node-fs-ext.ts";
import { hostOsOf } from "../lib/platform.ts";
import { statePath } from "../lib/session-paths.ts";
import { ToolError } from "../lib/tool-error.ts";
import {
  currentTree,
  isCleanTree,
  strictEvidence,
  testedTree,
} from "./evidence.ts";
import { git } from "./git.ts";
import type { CliDeps, HandlerContext } from "./handler.ts";
import { refreshIntegration } from "./integration.ts";
import { appendRecords, withLedger } from "./ledger-append.ts";
import { foldLedger } from "./ledger.ts";
import { capSummary } from "./output.ts";
import { loadPlan } from "./plan-view.ts";
import type { Fold } from "./records.ts";
import { requireClean } from "./session-checkout.ts";

// cmd.exe must receive the plan command without Node's argument quoting.
const runShell = async (deps: CliDeps, command: string, cwd: string) =>
  await (hostOsOf(deps) === "win32"
    ? deps.run(["cmd.exe", "/d", "/s", "/c", command], {
        cwd,
        windowsVerbatimArguments: true,
      })
    : deps.run(["sh", "-c", command], { cwd }));

const toRelPath = (base: string, target: string) =>
  toPosixPath(path.relative(base, target));

// SECTION: Evidence layout
const CHECK_EVIDENCE = "evidence";

const checkEvidenceDir = (session: string) =>
  statePath(session, CHECK_EVIDENCE);

// SECTION: Command run

interface RunEnv {
  session: string;
  deps: CliDeps;
  cwd: string;
  runId: string;
  /** Absent under `--no-reuse`. */
  reuseFrom: Fold | undefined;
}

interface RunState {
  failed: { command: string; exit: number; log: string }[];
  mutated: string[];
  dirty: string[];
  executed: number;
  reused: number;
  prev?: { after: string; clean: boolean; mutated: boolean };
  postFold?: Fold;
}

const logDigest = (log: string | Buffer) => `sha256:${sha256(log)}`;

const reusablePass = (
  session: string,
  fold: Fold,
  command: string,
  tree: string
) => {
  const row = strictEvidence(fold, command);

  if (row?.data.tree !== tree || row.data.logSha256 === undefined) {
    return null;
  }

  const { path: relative, logSha256 } = row.data;
  const logPath = path.resolve(session, relative);

  if (!strictlyWithin(checkEvidenceDir(session), logPath)) {
    return null;
  }

  try {
    return logDigest(fs.readFileSync(logPath)) === logSha256
      ? { path: relative, logSha256, logPath }
      : null;
  } catch {
    return null;
  }
};

interface CommandOutcome {
  exit: number;
  after: string;
  path: string;
  logSha256: string;
  logPath: string;
}

const hasFlaggedEntries = (raw: string) =>
  // `git ls-files -v`: a lowercase tag is assume-unchanged, `S` is skip-worktree.
  raw.split("\0").some((entry) => /^[a-zS] /u.test(entry));

const reusableBefore = async (env: RunEnv, state: RunState) => {
  const { prev } = state;

  if (prev === undefined || !prev.clean || prev.mutated) {
    return null;
  }

  const [head, status, listed] = await Promise.all([
    git(env.deps, env.cwd, ["rev-parse", "HEAD^{tree}"]),
    git(env.deps, env.cwd, [
      "status",
      "--porcelain=v1",
      "-z",
      "-uall",
      "--ignored=no",
    ]),
    git(env.deps, env.cwd, ["ls-files", "-v", "-z"]),
  ]);

  return head.exit === 0 &&
    status.exit === 0 &&
    listed.exit === 0 &&
    head.stdout.trim() === prev.after &&
    status.stdout === "" &&
    !hasFlaggedEntries(listed.stdout)
    ? prev.after
    : null;
};

/** The log is written before the ledger append, so a crash leaves at most an unreferenced log. */
const runCommand = async (env: RunEnv, state: RunState, command: string) => {
  const { session, deps, cwd, runId } = env;
  const reusedBefore = await reusableBefore(env, state);

  const current =
    reusedBefore === null
      ? await currentTree(deps, session, cwd)
      : { headTree: reusedBefore, testedTree: reusedBefore };

  const before = current.testedTree;
  const clean = isCleanTree(current);

  const reuse =
    env.reuseFrom && clean
      ? reusablePass(session, env.reuseFrom, command, before)
      : null;

  let outcome: CommandOutcome;

  if (reuse) {
    outcome = { exit: 0, after: before, ...reuse };
  } else {
    const result = await runShell(deps, command, cwd);
    const after = await testedTree(deps, session, cwd);
    const log = `$ ${command}\n${result.stdout}${result.stderr}`;
    const stem = sha256(sortedJson({ runId, command }));
    const logPath = path.join(checkEvidenceDir(session), `${stem}.log`);

    writeAtomic(logPath, log);

    outcome = {
      exit: result.exit,
      after,
      path: toRelPath(session, logPath),
      logSha256: logDigest(log),
      logPath,
    };
  }

  await deps.hook?.("check:after-evidence");

  const { logPath, ...ledgerData } = {
    command,
    tree: before,
    clean,
    before,
    ...outcome,
  };

  const { fold } = await appendRecords(
    session,
    [
      {
        kind: "evidence",
        by: "tool",
        key: `evidence:${sha256(sortedJson({ runId, ...ledgerData }))}`,
        data: ledgerData,
      },
    ],
    deps
  );

  state.postFold = fold;
  state.prev = {
    after: ledgerData.after,
    clean,
    mutated: ledgerData.before !== ledgerData.after,
  };

  state.executed += reuse ? 0 : 1;
  state.reused += reuse ? 1 : 0;

  if (ledgerData.exit !== 0) {
    state.failed.push({ command, exit: ledgerData.exit, log: logPath });
  }

  if (ledgerData.before !== ledgerData.after) {
    state.mutated.push(command);
  }

  if (!clean) {
    state.dirty.push(command);
  }
};

const openIntegration = async (ctx: HandlerContext) =>
  await withLedger(
    ctx.session,
    ctx.deps,
    async (tx) => await refreshIntegration(tx, ctx)
  );

const checkRunSummary = (parts: {
  checks: number;
  executed: number;
  failed: readonly string[];
  mutated: readonly string[];
  dirty: readonly string[];
  tail: string;
}) => {
  const segments = (
    [
      ["failed", parts.failed],
      ["mutated", parts.mutated],
      ["dirty", parts.dirty],
    ] as const
  ).flatMap(([name, members]) =>
    members.length > 0 ? [`; ${name} ${members.join(",")}`] : []
  );

  return `${parts.checks} checks (${parts.executed} executed)${segments.join("")}${parts.tail}`;
};

const checkRunResult = (checks: number, state: RunState) => {
  const { executed, reused, mutated, dirty, postFold } = state;
  const failed = state.failed.map(({ command }) => command);

  let reason: "checks-failed" | "mutated" | "dirty" | undefined;

  if (failed.length > 0) {
    reason = "checks-failed";
  } else if (mutated.length > 0) {
    reason = "mutated";
  } else if (dirty.length > 0) {
    reason = "dirty";
  } else {
    reason = undefined;
  }

  const reusedSuffix = reused > 0 ? `; reused ${reused}` : "";

  return {
    ...(reason ? { ok: false as const, reason } : { ok: true as const }),
    summary: capSummary(
      checkRunSummary({
        checks,
        executed,
        failed,
        mutated,
        dirty,
        tail: reusedSuffix,
      })
    ),
    value: { checks, executed, reused, failed: state.failed, mutated, dirty },
    ...(postFold && { postFold }),
  };
};

/** Keeps going after a failure: the host needs every failed command, and a waiver excuses one command only. */
export const checkRun = async (ctx: HandlerContext) => {
  const { session, manifest, deps, values } = ctx;

  const fold = foldLedger(session);
  const { checks } = loadPlan(fold, manifest);

  const state: RunState = {
    failed: [],
    mutated: [],
    dirty: [],
    executed: 0,
    reused: 0,
  };

  if (checks.length === 0) {
    return checkRunResult(0, state);
  }

  const cwd = await openIntegration(ctx);

  // A dirty start gives every command evidence that `dirty` rejects, so the run refuses before it spends the time.
  await requireClean(
    deps,
    cwd,
    "check run refused: the integration checkout holds uncommitted work; commit or discard it, then rerun"
  );

  const env: RunEnv = {
    session,
    deps,
    cwd,
    runId: crypto.randomUUID(),
    reuseFrom: values["no-reuse"] === true ? undefined : fold,
  };

  fs.mkdirSync(checkEvidenceDir(session), { recursive: true });

  for (const command of checks) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- commands run and commit in plan order on one checkout.
    await runCommand(env, state, command);
  }

  return checkRunResult(checks.length, state);
};

/** `--open` lets a plan's setup command run in the checkout before the first check. */
export const checkAction = async (ctx: HandlerContext) => {
  if (ctx.values.open !== true) {
    return await checkRun(ctx);
  }

  if (ctx.values["no-reuse"] === true) {
    throw new ToolError("invalid-input", "--open takes no --no-reuse");
  }

  loadPlan(foldLedger(ctx.session), ctx.manifest);

  return {
    ok: true as const,
    summary: "integration checkout open; no check ran",
    value: { checkout: await openIntegration(ctx) },
  };
};
