import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { errorMessage } from "../lib/fs-ext.ts";
import { sha256 } from "../lib/hash.ts";
import { isRecord } from "../lib/json.ts";
import { writeAtomic } from "../lib/node-fs-ext.ts";
import { statePath, stateRel } from "../lib/session-paths.ts";
import { settleBounded } from "../lib/settle-bounded.ts";
import { toPosixPath } from "./domain/relative-path.ts";
import { stableValue } from "./domain/stable-value.ts";
import type { ParsedPlan } from "./domain/types.ts";
import {
  affectedCriteria,
  cleanupBinding,
  skipsCheckEvidence,
  strictEvidence,
} from "./evidence.ts";
import { gitPaths, headTree, testedTree } from "./git.ts";
import type { CliDeps, HandlerContext } from "./handler.ts";
import { ensureIntegration } from "./integration.ts";
import { appendRecords, withLedger, foldLedger } from "./ledger.ts";
import { present, textValue } from "./narrow.ts";
import { summaryWithItems, ToolError } from "./output.ts";
import { checks, loadPlan, taskCriteria } from "./plan-view.ts";
import type { Check } from "./plan-view.ts";
import type { Fold } from "./records.ts";

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

interface ResolvedCommand {
  execId: string;
  cacheHex: string;
  tree: string;
  logPath: string;
  logSha256: string;
  logText: string;
}

interface CriterionCommandEntry {
  command: string;
  mode: "fresh" | "dedup" | "reused";
  execId: string | null;
  cacheHex: string | null;
  logPath: string;
  logSha256: string;
}

// cmd.exe must receive the plan command without Node's argument quoting.
const runShell = async (deps: CliDeps, command: string, cwd: string) =>
  await (process.platform === "win32"
    ? deps.run(["cmd.exe", "/d", "/s", "/c", command], { cwd, verbatim: true })
    : deps.run(["sh", "-c", command], { cwd }));

const toRelPath = (base: string, target: string) =>
  toPosixPath(path.relative(base, target));

// SECTION: Evidence layout
// The check run stores its evidence here; the verifier brief names the same folder.

const CHECK_EVIDENCE = "evidence";

const checkEvidenceDir = (session: string) =>
  statePath(session, CHECK_EVIDENCE);

/** Session-relative folder of check evidence, as briefs name it. */
export const CHECK_EVIDENCE_REL = stateRel(CHECK_EVIDENCE);

const evidenceIndexFile = (session: string) =>
  path.join(checkEvidenceDir(session), "index.json");

/** The session-relative evidence path of each criterion's latest run, sorted by criterion; a criterion whose latest run failed, ran dirty or changed the tree has no entry, so only a run that can prove a pass is indexed. */
export const evidenceIndex = (fold: Fold) => {
  const latestRun = new Map<string, Fold["records"][number]>();

  for (const row of fold.records) {
    if (row.kind === "evidence") {
      latestRun.set(textValue(row.data["criterion"]), row);
    }
  }

  return Object.fromEntries(
    [...latestRun]
      .flatMap(([criterion, row]) =>
        row.data["exit"] === 0 &&
        row.data["clean"] === true &&
        row.data["before"] === row.data["after"]
          ? [[criterion, textValue(row.data["path"])] as const]
          : []
      )
      .toSorted(([left], [right]) => (left < right ? -1 : 1))
  );
};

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

// SECTION: Command cache layout
// The cache writer and the reuse reader name these files, so both derive them here.

const commandsDir = (session: string) =>
  path.join(checkEvidenceDir(session), "commands");

const commandIndexFile = (session: string, cacheHex: string) =>
  path.join(commandsDir(session), "index", `${cacheHex}.json`);

/** One cached execution's record and log, and the session-relative log path the record stores. */
const commandFiles = (session: string, execId: string) => {
  const log = path.join(commandsDir(session), `${execId}.log`);

  return {
    exec: path.join(commandsDir(session), `${execId}.json`),
    log,
    relLog: toRelPath(session, log),
  };
};

const isNonEmptyString = (value: unknown): value is string =>
  typeof value === "string" && value.length > 0;

const commandCacheKey = (command: string, tree: string) =>
  sha256(stableValue({ command, tree, clean: true }));

// oxlint-disable-next-line eslint/complexity -- reuse branches per tree equality, exec-field shape, and log-hash match.
const tryReuseCommand = (
  session: string,
  command: string,
  currentTestedTree: string,
  currentHeadTree: string,
  cacheHex: string
) => {
  if (currentTestedTree !== currentHeadTree) {
    return null;
  }

  try {
    const pointer: unknown = JSON.parse(
      fs.readFileSync(commandIndexFile(session, cacheHex), "utf-8")
    );

    if (
      !isRecord(pointer) ||
      !isNonEmptyString(pointer["execId"]) ||
      !UUID_RE.test(pointer["execId"])
    ) {
      return null;
    }

    const { execId } = pointer;

    const files = commandFiles(session, execId);
    const exec: unknown = JSON.parse(fs.readFileSync(files.exec, "utf-8"));

    if (!isRecord(exec)) {
      return null;
    }

    for (const field of [
      "execId",
      "cacheHex",
      "command",
      "tree",
      "headTree",
      "before",
      "after",
      "logPath",
      "logSha256",
    ] as const) {
      if (!isNonEmptyString(exec[field])) {
        return null;
      }
    }

    if (
      typeof exec["clean"] !== "boolean" ||
      typeof exec["exit"] !== "number" ||
      !Number.isFinite(exec["exit"])
    ) {
      return null;
    }

    if (
      exec["execId"] !== execId ||
      exec["cacheHex"] !== cacheHex ||
      exec["command"] !== command ||
      exec["before"] !== exec["after"] ||
      exec["before"] !== exec["tree"] ||
      exec["headTree"] !== exec["tree"] ||
      currentTestedTree !== exec["tree"] ||
      currentHeadTree !== exec["tree"] ||
      !exec["clean"] ||
      exec["exit"] !== 0 ||
      exec["logPath"] !== files.relLog
    ) {
      return null;
    }

    const logBuf = fs.readFileSync(files.log);

    if (`sha256:${sha256(logBuf)}` !== exec["logSha256"]) {
      return null;
    }

    return {
      execId,
      cacheHex,
      tree: exec["tree"],
      logPath: files.relLog,
      logSha256: exec["logSha256"],
      logText: logBuf.toString("utf-8"),
    };
  } catch {
    return null;
  }
};

/** Runs a cache write at once (sequential path) or stages it until a wave proves its tree clean. */
type Defer = (write: () => void) => void;

const recordCacheableCommand = (
  session: string,
  command: string,
  tree: string,
  headTreeValue: string,
  cacheHex: string,
  logText: string,
  defer: Defer
) => {
  const execId = crypto.randomUUID();
  const files = commandFiles(session, execId);
  const relLogPath = files.relLog;
  const logSha256 = `sha256:${sha256(Buffer.from(logText, "utf-8"))}`;

  const execRecord = {
    execId,
    cacheHex,
    command,
    tree,
    headTree: headTreeValue,
    clean: true,
    before: tree,
    after: tree,
    exit: 0,
    logPath: relLogPath,
    logSha256,
    createdAt: new Date().toISOString(),
  };

  defer(() => {
    writeAtomic(files.log, logText);
    writeAtomic(files.exec, JSON.stringify(execRecord));
    writeAtomic(
      commandIndexFile(session, cacheHex),
      JSON.stringify({ execId })
    );
  });

  return { execId, cacheHex, tree, logPath: relLogPath, logSha256, logText };
};

interface CheckRecord {
  criterion: string;
  commandDigest: string;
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
  directory: string;
  runId: string;
  allowReuse: boolean;
  forceFresh: boolean;
}

interface RunState {
  records: CheckRecord[];
  executed: number;
  reused: number;
  warnings: string[];
  postFold?: Fold;
}

interface CriterionRun {
  ledgerData: Omit<CheckRecord, "path" | "logPath">;
  commandEntries: CriterionCommandEntry[];
  combinedLog: string;
  executed: number;
  reused: number;
}

/** Trees a wave read once for all its criteria; the commands then skip their own tree reads. */
interface WaveTrees {
  tree: string;
  head: string;
}

/** Runs one criterion's commands in order; `pinned` set means a wave shares the worktree, so the run reads no trees. */
// oxlint-disable-next-line eslint/complexity -- criterion run branches per dedup, reuse, cacheability, failure, and wave pinning.
const runCriterion = async (
  env: RunEnv,
  check: Check,
  withinRun: Map<string, ResolvedCommand>,
  defer: Defer,
  pinned?: WaveTrees
): Promise<CriterionRun> => {
  const { session, deps, directory, runId, allowReuse, forceFresh } = env;
  const before = pinned?.tree ?? (await testedTree(deps, session, env.cwd));
  let cmdHead = pinned?.head ?? (await headTree(deps, env.cwd));
  const clean = before === cmdHead;
  let cmdBefore = before;
  let cmdAfter = before;
  let cmdClean = clean;
  let exit = 0;
  let combinedLog = "";
  let executed = 0;
  let reused = 0;
  const commandEntries: CriterionCommandEntry[] = [];
  const safeCriterion = check.criterion.replaceAll(/[^A-Za-z0-9._-]/gu, "_");

  for (const [idx, command] of check.commands.entries()) {
    const cacheHex = cmdClean ? commandCacheKey(command, cmdBefore) : null;

    const withinHit =
      !forceFresh && cacheHex !== null ? withinRun.get(cacheHex) : undefined;

    if (withinHit) {
      // Dedup skips testedTree because no subprocess ran and the tree matches withinHit.tree.
      cmdAfter = cmdBefore;
      combinedLog += withinHit.logText;
      commandEntries.push({
        command,
        mode: "dedup",
        execId: withinHit.execId,
        cacheHex: withinHit.cacheHex,
        logPath: withinHit.logPath,
        logSha256: withinHit.logSha256,
      });
      continue;
    }

    const reuseHit =
      allowReuse && !forceFresh && cacheHex !== null
        ? tryReuseCommand(session, command, cmdBefore, cmdHead, cacheHex)
        : null;

    if (reuseHit && cacheHex !== null) {
      reused += 1;
      withinRun.set(cacheHex, reuseHit);
      cmdAfter = cmdBefore;
      combinedLog += reuseHit.logText;
      commandEntries.push({
        command,
        mode: "reused",
        execId: reuseHit.execId,
        cacheHex: reuseHit.cacheHex,
        logPath: reuseHit.logPath,
        logSha256: reuseHit.logSha256,
      });
      continue;
    }

    executed += 1;

    // oxlint-disable-next-line eslint/no-await-in-loop -- commands of one criterion run in order.
    const result = await runShell(deps, command, env.cwd);

    const cmdLog = `$ ${command}\n${result.stdout}${result.stderr}`;
    combinedLog += cmdLog;

    // A wave checks the shared tree once after every criterion ran; sibling commands would taint a per-command read.
    // oxlint-disable-next-line eslint/no-await-in-loop -- commands of one criterion run in order.
    cmdAfter = pinned ? cmdBefore : await testedTree(deps, session, env.cwd);
    ({ exit } = result);

    if (
      cmdClean &&
      cacheHex !== null &&
      cmdBefore === cmdAfter &&
      result.exit === 0
    ) {
      const saved = recordCacheableCommand(
        session,
        command,
        cmdAfter,
        cmdHead,
        cacheHex,
        cmdLog,
        defer
      );

      withinRun.set(cacheHex, saved);
      commandEntries.push({
        command,
        mode: "fresh",
        execId: saved.execId,
        cacheHex: saved.cacheHex,
        logPath: saved.logPath,
        logSha256: saved.logSha256,
      });
    } else {
      if (cmdClean && cacheHex !== null) {
        withinRun.delete(cacheHex);
        defer(() => {
          fs.rmSync(commandIndexFile(session, cacheHex), { force: true });
        });
      }

      const runLogFile = path.join(
        directory,
        "runs",
        `${runId}-${safeCriterion}-${idx}.log`
      );

      writeAtomic(runLogFile, cmdLog);
      commandEntries.push({
        command,
        mode: "fresh",
        execId: null,
        cacheHex: null,
        logPath: toRelPath(session, runLogFile),
        logSha256: `sha256:${sha256(Buffer.from(cmdLog, "utf-8"))}`,
      });
    }

    if (result.exit !== 0) {
      break;
    }

    if (!pinned && idx + 1 < check.commands.length) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- commands of one criterion run in order.
      cmdHead = await headTree(deps, env.cwd);
      cmdClean = cmdAfter === cmdHead;
      cmdBefore = cmdAfter;
    }
  }

  return {
    ledgerData: {
      criterion: check.criterion,
      commandDigest: check.commandDigest,
      tree: before,
      clean,
      before,
      after: cmdAfter,
      exit,
    },
    commandEntries,
    combinedLog,
    executed,
    reused,
  };
};

/** Writes one finished criterion's evidence files and fires its hook; the ledger record waits for the caller's append. */
const writeEvidence = async (
  env: Pick<RunEnv, "session" | "deps" | "directory" | "runId">,
  run: CriterionRun,
  wave: readonly string[] | null
) => {
  const { session, deps, directory, runId } = env;
  const { ledgerData, commandEntries, combinedLog } = run;
  const evidenceHex = sha256(stableValue({ runId, ...ledgerData }));
  const file = path.join(directory, `${evidenceHex}.json`);
  const logPath = path.join(directory, `${evidenceHex}.log`);
  writeAtomic(logPath, combinedLog);
  writeAtomic(
    file,
    JSON.stringify({
      ...ledgerData,
      runId,
      commands: commandEntries,
      ...(wave && { parallelWave: wave }),
    })
  );
  await deps.hook?.("check:after-evidence");
  const evidence = { ...ledgerData, path: toRelPath(session, file) };

  return {
    run,
    logPath,
    evidence,
    record: {
      kind: "evidence",
      by: "tool",
      key: `evidence:${evidenceHex}`,
      data: evidence,
    },
  };
};

/** Writes each criterion's evidence files in plan order, then appends all their records in one ledger transaction; a sequential criterion passes alone. */
const commitCriteria = async (
  env: Pick<RunEnv, "session" | "deps" | "directory" | "runId">,
  state: RunState,
  runs: readonly CriterionRun[],
  wave: readonly string[] | null
) => {
  const written = [];

  for (const run of runs) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- evidence files and hooks follow plan order.
    written.push(await writeEvidence(env, run, wave));
  }

  await appendRecords(
    env.session,
    written.map(({ record }) => record),
    env.deps,
    {
      onCommit: (fold) => {
        state.postFold = fold;
      },
    }
  );

  for (const { run, evidence, logPath } of written) {
    state.executed += run.executed;
    state.reused += run.reused;
    state.records.push({ ...evidence, logPath });
  }

  state.warnings.push(
    ...refreshEvidenceIndex(
      env.session,
      present(state.postFold, "the post-append fold")
    )
  );
};

/** Splits the selected criteria, in plan order, into contiguous waves; a one-criterion wave runs sequentially. Only declared `Parallel: yes` criteria whose commands no other selected criterion repeats join a wave, so a shared command keeps its sequential dedup. */
const wavesOf = (selected: readonly Check[]) => {
  const uses = new Map<string, number>();

  for (const command of selected.flatMap((check) => check.commands)) {
    uses.set(command, (uses.get(command) ?? 0) + 1);
  }

  const waves: Check[][] = [];
  let joinable = false;

  for (const check of selected) {
    const joins =
      check.parallel === true &&
      check.commands.every((command) => uses.get(command) === 1);

    if (joins && joinable) {
      waves.at(-1)?.push(check);
    } else {
      waves.push([check]);
    }

    joinable = joins;
  }

  return waves;
};

/** Most criteria one wave runs at once. */
const CHECK_WAVE_LIMIT = 4;

/** Runs the wave concurrently; null means the worktree changed while it ran, so the caller reruns it sequentially. */
const runWave = async (env: RunEnv, wave: readonly Check[]) => {
  const { deps, session, cwd } = env;

  const trees = {
    tree: await testedTree(deps, session, cwd),
    head: await headTree(deps, cwd),
  };

  const staged: (() => void)[] = [];
  const withinRun = new Map<string, ResolvedCommand>();

  const runs = await settleBounded(
    wave,
    CHECK_WAVE_LIMIT,
    async (check) =>
      await runCriterion(
        env,
        check,
        withinRun,
        (write) => {
          staged.push(write);
        },
        trees
      )
  );

  if ((await testedTree(deps, session, cwd)) !== trees.tree) {
    return null;
  }

  for (const write of staged) {
    write();
  }

  return runs;
};

const openIntegration = async (ctx: HandlerContext) =>
  await withLedger(
    ctx.session,
    ctx.deps,
    async (tx) => await ensureIntegration(tx, ctx)
  );

interface AffectedRun {
  mode: "none" | "subset" | "all";
  ids: string[];
  base: string | null;
  paths: string[];
  reason?: string;
  /** Set when a clean checkout holds current passing evidence for every automated criterion on a tree no declared path of that criterion has changed since. */
  unchanged?: true;
}

/** Selects the criteria whose declared paths changed since their own latest passing clean evidence tree; any doubt selects every check. */
const affectedRun = async (
  ctx: HandlerContext,
  plan: ParsedPlan,
  all: readonly Check[],
  removed: readonly string[]
): Promise<AffectedRun> => {
  const fold = foldLedger(ctx.session);

  if (
    !fold.records.some(
      (row) => row.kind === "evidence" && row.data["criterion"] === "contract"
    )
  ) {
    throw new ToolError(
      4,
      "checks-required",
      "check run --affected needs an earlier all-criteria run; run check run first"
    );
  }

  const everyCheck = (
    reason: string,
    base: string | null,
    paths: string[] = []
  ): AffectedRun => ({
    mode: "all",
    ids: all.map((check) => check.criterion),
    base,
    paths,
    reason,
  });

  const contract = all.find((check) => check.criterion === "contract");
  const last = contract && strictEvidence(fold, contract);

  // The contract tree only decides which changed paths no criterion declares; each criterion measures change from its own tree.
  const base = last ? textValue(last.data["tree"]) : null;

  if (base === null) {
    return everyCheck(
      "the last contract run is not passing, clean and current",
      null
    );
  }

  const integration = await openIntegration(ctx);

  // The tested tree holds uncommitted and untracked work too, so a dirty worktree never reads as unchanged.
  const current = await testedTree(ctx.deps, ctx.session, integration.path);

  const changedSince = async (tree: string) =>
    await gitPaths(ctx.deps, integration.path, [
      "diff",
      "--name-only",
      "--no-renames",
      "-z",
      tree,
      current,
      "--",
    ]);

  const paths = await changedSince(base);
  const { unmatched } = affectedCriteria(paths, plan.criteria);

  if (unmatched.length > 0) {
    return everyCheck(
      `no criterion declares ${unmatched.join(", ")}`,
      base,
      paths
    );
  }

  const owned = plan.criteria.flatMap((criterion) => {
    const check = present(
      all.find((row) => row.criterion === criterion.id),
      `the check of ${criterion.id}`
    );

    if (skipsCheckEvidence(check) || removed.includes(criterion.id)) {
      return [];
    }

    const evidence = strictEvidence(fold, check);

    return [
      { criterion, tree: evidence ? textValue(evidence.data["tree"]) : null },
    ];
  });

  // One diff per distinct evidence tree: criteria that ran together share it.
  const changed = new Map(
    await Promise.all(
      [
        ...new Set(owned.flatMap(({ tree }) => (tree === null ? [] : [tree]))),
      ].map(async (tree) => [tree, await changedSince(tree)] as const)
    )
  );

  const ids = owned.flatMap(({ criterion, tree }) =>
    tree === null ||
    affectedCriteria(present(changed.get(tree), "a diff"), [criterion]).ids
      .length > 0
      ? [criterion.id]
      : []
  );

  if (ids.length > 0) {
    return { mode: "subset", ids, base, paths };
  }

  // Every automated criterion holds evidence here, so only a HEAD at the tested tree makes the checkout clean.
  const clean = current === (await headTree(ctx.deps, integration.path));

  return {
    mode: "none",
    ids,
    base,
    paths,
    ...(clean && { unchanged: true }),
  };
};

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

  return `${parts.checks} checks (${parts.executed} commands)${segments.join("")}${parts.tail}`;
};

/** The `check run` result for the records a run appended; an unchanged `--affected` run passes none. */
const checkRunResult = (
  state: RunState,
  rerun: readonly string[],
  affected: AffectedRun | null
) => {
  const { records, executed, reused, warnings, postFold } = state;

  const failed = records.flatMap((r) => (r.exit === 0 ? [] : [r.criterion]));

  const mutated = records.flatMap((r) =>
    r.before === r.after ? [] : [r.criterion]
  );

  const dirty = records.flatMap((r) => (r.clean ? [] : [r.criterion]));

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

  const rerunSuffix = rerun.length
    ? `; wave rerun one by one (tree changed) ${rerun.join(",")}`
    : "";

  const warningSuffix =
    warnings.length > 0
      ? `; ${warnings.length} warning${warnings.length === 1 ? "" : "s"}`
      : "";

  const affectedSuffix = affected
    ? `; affected ${affected.mode} (${affected.paths.length} paths)${affected.reason === undefined ? "" : `: ${affected.reason}`}${affected.unchanged ? "; unchanged, skipped" : ""}`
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
        tail: `${reusedSuffix}${rerunSuffix}${affectedSuffix}${warningSuffix}`,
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
      ...(rerun.length > 0 && { rerun }),
      ...(warnings.length > 0 && { warnings }),
      ...(affected && {
        affected: {
          mode: affected.mode,
          base: affected.base,
          paths: affected.paths,
          ...(affected.reason !== undefined && { reason: affected.reason }),
        },
      }),
      ...(affected?.unchanged && { skipped: true, reason: "unchanged" }),
    },
    ...(postFold && { postFold }),
  };
};

// oxlint-disable-next-line eslint/complexity -- check-run branches per task/criteria args, reuse/fresh flags, and review presence.
export const checkRun = async (ctx: HandlerContext) => {
  const { session, manifest, deps, values, args } = ctx;

  if (args.length) {
    throw new ToolError(1, "invalid-input", "check run takes only options");
  }

  if (values["task"] !== undefined && values["criteria"] !== undefined) {
    throw new ToolError(
      1,
      "invalid-input",
      "check run accepts --criteria or --task, not both"
    );
  }

  if (
    values["affected"] === true &&
    (values["task"] !== undefined || values["criteria"] !== undefined)
  ) {
    throw new ToolError(
      1,
      "invalid-input",
      "check run --affected excludes --criteria and --task"
    );
  }

  if (values["reuse"] === true && values["fresh"] === true) {
    throw new ToolError(
      1,
      "invalid-input",
      "check run accepts --reuse or --fresh, not both"
    );
  }

  const allowReuse = values["reuse"] === true;
  const forceFresh = values["fresh"] === true;

  const taskId =
    typeof values["task"] === "string" ? values["task"].trim() : "";

  if (values["task"] !== undefined && !taskId) {
    throw new ToolError(
      1,
      "invalid-input",
      "check run --task requires a task ID"
    );
  }

  const named =
    typeof values["criteria"] === "string"
      ? values["criteria"]
          .split(",")
          .map((id) => id.trim())
          .filter(Boolean)
      : null;

  if (values["criteria"] !== undefined && (named?.length ?? 0) === 0) {
    throw new ToolError(
      1,
      "invalid-input",
      "check run --criteria requires at least one criterion ID"
    );
  }

  const fold = foldLedger(session);
  const plan = loadPlan(fold, manifest);
  const all = checks(plan);
  const removed = cleanupBinding(fold)?.removed ?? [];

  const automated = (id: string) =>
    !removed.includes(id) &&
    all.some((c) => c.criterion === id && !skipsCheckEvidence(c));

  const affected =
    values["affected"] === true
      ? await affectedRun(ctx, plan, all, removed)
      : null;

  if (affected?.unchanged) {
    return checkRunResult(
      { records: [], executed: 0, reused: 0, warnings: [] },
      [],
      affected
    );
  }

  const ids =
    named ??
    (affected
      ? affected.ids.filter(automated)
      : (taskId
          ? taskCriteria(plan, taskId)
          : all.map((c) => c.criterion)
        ).filter(automated));

  const unknown = ids.filter((id) => !all.some((c) => c.criterion === id));

  if (unknown.length) {
    throw new ToolError(
      1,
      "invalid-input",
      `Unknown criterion: ${unknown.join(", ")}; valid: ${all
        .map((c) => c.criterion)
        .join(", ")}`
    );
  }

  const gone = ids.filter((id) => removed.includes(id));

  if (gone.length) {
    throw new ToolError(
      4,
      "test-cleanup-removed",
      `Test cleanup removed the tests for ${gone.join(
        ", "
      )}; their evidence stays bound to their recorded evidence tree`
    );
  }

  const selected = all.filter((c) => ids.includes(c.criterion));

  const untooled = selected
    .filter((c) => skipsCheckEvidence(c))
    .map((c) => c.criterion);

  if (untooled.length) {
    throw new ToolError(
      1,
      "invalid-input",
      `Review criteria need user evidence and inspect criteria need an orchestrator inspection ruling; neither can be checked by tool evidence: ${untooled.join(
        ", "
      )}`
    );
  }

  const empty = selected
    .filter((c) => c.criterion !== "contract" && !c.commands.length)
    .map((c) => c.criterion);

  if (empty.length) {
    throw new ToolError(
      1,
      "invalid-input",
      `Criteria have no Check commands: ${empty.join(", ")}`
    );
  }

  const integration = await openIntegration(ctx);

  const env: RunEnv = {
    session,
    deps,
    cwd: integration.path,
    directory: checkEvidenceDir(session),
    runId: crypto.randomUUID(),
    allowReuse,
    forceFresh,
  };

  fs.mkdirSync(env.directory, { recursive: true });

  const state: RunState = {
    records: [],
    executed: 0,
    reused: 0,
    warnings: [],
  };

  const withinRun = new Map<string, ResolvedCommand>();
  const rerun: string[] = [];

  for (const wave of wavesOf(selected)) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- waves run in plan order.
    const runs = wave.length > 1 ? await runWave(env, wave) : null;

    if (runs) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- waves commit in plan order.
      await commitCriteria(
        env,
        state,
        runs,
        wave.map((check) => check.criterion)
      );
      continue;
    }

    if (wave.length > 1) {
      rerun.push(...wave.map((check) => check.criterion));
    }

    // A mutated wave reruns its criteria one by one.
    for (const check of wave) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- criteria run and commit in plan order.
      const run = await runCriterion(env, check, withinRun, (write) => {
        write();
      });

      // oxlint-disable-next-line eslint/no-await-in-loop -- criteria run and commit in plan order.
      await commitCriteria(env, state, [run], null);
    }
  }

  return checkRunResult(state, rerun, affected);
};
