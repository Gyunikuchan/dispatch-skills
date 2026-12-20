import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { errorMessage, strictlyWithin } from "../lib/fs-ext.ts";
import { sha256 } from "../lib/hash.ts";
import { isRecord } from "../lib/json.ts";
import { writeAtomic } from "../lib/node-fs-ext.ts";
import { statePath } from "../lib/session-paths.ts";
import { toPosixPath } from "./domain/relative-path.ts";
import { stableValue } from "./domain/stable-value.ts";
import { strictEvidence } from "./evidence.ts";
import { headTree, testedTree } from "./git.ts";
import type { CliDeps, HandlerContext } from "./handler.ts";
import { ensureIntegration } from "./integration.ts";
import { appendRecords, withLedger, foldLedger } from "./ledger.ts";
import { present, textValue } from "./narrow.ts";
import { refuse, summaryWithItems, ToolError } from "./output.ts";
import { loadPlan } from "./plan-view.ts";
import type { Fold } from "./records.ts";

// cmd.exe must receive the plan command without Node's argument quoting.
const runShell = async (deps: CliDeps, command: string, cwd: string) =>
  await (process.platform === "win32"
    ? deps.run(["cmd.exe", "/d", "/s", "/c", command], { cwd, verbatim: true })
    : deps.run(["sh", "-c", command], { cwd }));

const toRelPath = (base: string, target: string) =>
  toPosixPath(path.relative(base, target));

// SECTION: Evidence layout
// The check run stores its evidence here.

const CHECK_EVIDENCE = "evidence";

const checkEvidenceDir = (session: string) =>
  statePath(session, CHECK_EVIDENCE);

const evidenceIndexFile = (session: string) =>
  path.join(checkEvidenceDir(session), "index.json");

/** The tree and session-relative evidence path of each command's latest run, sorted by command; a command whose latest run failed, ran dirty or changed the tree has no entry, so only a run that can prove a pass is indexed. */
const evidenceIndex = (fold: Fold) =>
  Object.fromEntries(
    [
      ...new Set(
        fold.records.flatMap((row) =>
          row.kind === "evidence" ? [textValue(row.data["command"])] : []
        )
      ),
    ]
      .toSorted((left, right) => (left < right ? -1 : 1))
      .flatMap((command) => {
        const row = strictEvidence(fold, command);

        return row
          ? [
              [
                command,
                {
                  tree: textValue(row.data["tree"]),
                  path: textValue(row.data["path"]),
                },
              ] as const,
            ]
          : [];
      })
  );

/** Rewrites the evidence index from `fold`; a failed write drops the file so a stale index never outlives its ledger, and each failure comes back as a warning because the evidence rows already stand. */
const refreshEvidenceIndex = (session: string, fold: Fold) => {
  const file = evidenceIndexFile(session);

  try {
    writeAtomic(file, `${JSON.stringify(evidenceIndex(fold), null, 2)}\n`);

    return [];
  } catch (error) {
    const warnings = [`evidence index not written: ${errorMessage(error)}`];

    try {
      fs.rmSync(file, { force: true });
    } catch (error_) {
      warnings.push(
        `stale evidence index not removed: ${errorMessage(error_)}`
      );
    }

    return warnings;
  }
};

// SECTION: Command run

interface CheckRecord {
  command: string;
  tree: string;
  clean: boolean;
  before: string;
  after: string;
  exit: number;
  path: string;
  logPath: string;
}

interface RunEnv {
  session: string;
  deps: CliDeps;
  cwd: string;
  runId: string;
  /** The ledger that reuse serves passes from; absent under `--no-reuse`, when the run executes every command. */
  reuseFrom: Fold | undefined;
}

interface RunState {
  records: CheckRecord[];
  executed: number;
  reused: number;
  warnings: string[];
  postFold?: Fold;
}

const isNonEmptyString = (value: unknown): value is string =>
  typeof value === "string" && value.length > 0;

/** The stored pass that reuse serves for `command` on the clean `tree`: its latest run must be a strict pass on that tree, and its log must still hash to the recorded value. Anything missing, unreadable or changed means no reuse, so the command executes. */
const reusablePass = (
  session: string,
  fold: Fold,
  command: string,
  tree: string
) => {
  const row = strictEvidence(fold, command);

  if (row?.data["tree"] !== tree) {
    return null;
  }

  try {
    const relative = textValue(row.data["path"]);
    const file = path.resolve(session, relative);

    const evidence: unknown = JSON.parse(fs.readFileSync(file, "utf-8"));

    if (
      !isRecord(evidence) ||
      evidence["command"] !== command ||
      !isNonEmptyString(evidence["log"]) ||
      !isNonEmptyString(evidence["logSha256"])
    ) {
      return null;
    }

    const log = path.resolve(session, evidence["log"]);
    const directory = checkEvidenceDir(session);

    return strictlyWithin(directory, file) &&
      strictlyWithin(directory, log) &&
      `sha256:${sha256(fs.readFileSync(log))}` === evidence["logSha256"]
      ? { path: relative, logPath: log }
      : null;
  } catch {
    return null;
  }
};

interface CommandOutcome {
  exit: number;
  after: string;
  path: string;
  logPath: string;
}

/** Runs one plan command, or serves its stored pass, and appends one `evidence` record. A command's files are written before the ledger append, so a crash leaves at most an unreferenced file. */
const runCommand = async (env: RunEnv, state: RunState, command: string) => {
  const { session, deps, cwd, runId } = env;
  const before = await testedTree(deps, session, cwd);
  const clean = before === (await headTree(deps, cwd));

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
    const stem = sha256(stableValue({ runId, command }));
    const logPath = path.join(checkEvidenceDir(session), `${stem}.log`);
    const file = path.join(checkEvidenceDir(session), `${stem}.json`);

    writeAtomic(logPath, log);
    writeAtomic(
      file,
      JSON.stringify({
        command,
        tree: before,
        clean,
        before,
        after,
        exit: result.exit,
        runId,
        log: toRelPath(session, logPath),
        logSha256: `sha256:${sha256(Buffer.from(log, "utf-8"))}`,
      })
    );

    outcome = {
      exit: result.exit,
      after,
      path: toRelPath(session, file),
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

  await appendRecords(
    session,
    [
      {
        kind: "evidence",
        by: "tool",
        key: `evidence:${sha256(stableValue({ runId, ...ledgerData }))}`,
        data: ledgerData,
      },
    ],
    deps,
    {
      onCommit: (fold) => {
        state.postFold = fold;
      },
    }
  );

  state.executed += reuse ? 0 : 1;
  state.reused += reuse ? 1 : 0;
  state.records.push({ ...ledgerData, logPath });

  state.warnings.push(
    ...refreshEvidenceIndex(
      session,
      present(state.postFold, "the post-append fold")
    )
  );
};

const openIntegration = async (ctx: HandlerContext) =>
  await withLedger(
    ctx.session,
    ctx.deps,
    async (tx) => await ensureIntegration(tx, ctx)
  );

/** The `check run` summary line; a segment appears only when it has members, so a passing run reads as counts alone. */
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

/** The `check run` result for the records a run appended; each failed, mutated or dirty entry names its command. */
const checkRunResult = (state: RunState) => {
  const { records, executed, reused, warnings, postFold } = state;

  const failed = records.flatMap((r) => (r.exit === 0 ? [] : [r.command]));

  const mutated = records.flatMap((r) =>
    r.before === r.after ? [] : [r.command]
  );

  const dirty = records.flatMap((r) => (r.clean ? [] : [r.command]));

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

  const warningSuffix =
    warnings.length > 0
      ? `; ${warnings.length} warning${warnings.length === 1 ? "" : "s"}`
      : "";

  return {
    ok: reason === undefined,
    exit: 0,
    ...(reason && { reason }),
    summary: summaryWithItems(
      checkRunSummary({
        checks: records.length,
        executed,
        failed,
        mutated,
        dirty,
        tail: `${reusedSuffix}${warningSuffix}`,
      }),
      warnings
    ),
    value: {
      checks: records,
      executed,
      reused,
      failed,
      mutated,
      dirty,
      ...(warnings.length > 0 && { warnings }),
    },
    ...(postFold && { postFold }),
  };
};

/** Runs every plan check once on the integration checkout, in plan order, and keeps going after a failure: the host needs every failed command, and a waiver excuses one command only. */
export const checkRun = async (ctx: HandlerContext) => {
  const { session, manifest, deps, values, args } = ctx;

  if (args.length) {
    throw new ToolError(1, "invalid-input", "check run takes only options");
  }

  const fold = foldLedger(session);
  const { checks } = loadPlan(fold, manifest);

  const state: RunState = {
    records: [],
    executed: 0,
    reused: 0,
    warnings: [],
  };

  if (checks.length === 0) {
    return checkRunResult(state);
  }

  const integration = await openIntegration(ctx);

  // A dirty start gives every command evidence that `dirty` rejects, so the run refuses before it spends the time.
  if (
    (await testedTree(deps, session, integration.path)) !==
    (await headTree(deps, integration.path))
  ) {
    refuse(
      "integration-dirty",
      "check run refused: the integration checkout holds uncommitted work; commit or discard it, then rerun"
    );
  }

  const env: RunEnv = {
    session,
    deps,
    cwd: integration.path,
    runId: crypto.randomUUID(),
    reuseFrom: values["no-reuse"] === true ? undefined : fold,
  };

  fs.mkdirSync(checkEvidenceDir(session), { recursive: true });

  for (const command of checks) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- commands run and commit in plan order on one checkout.
    await runCommand(env, state, command);
  }

  return checkRunResult(state);
};
