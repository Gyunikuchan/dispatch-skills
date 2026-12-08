import fs from "node:fs";
import path from "node:path";

import { isRecord, resolveWriteConcurrency } from "../lib/config.ts";
import { hostOsOf, launchLine, summaryLaunch } from "../lib/platform.ts";
import type { LaunchRole } from "../lib/usage/dispatch-role.ts";
import {
  normalizePlatform,
  resolveLevel,
  resolveSubagent,
} from "../policy/roster.ts";
import type { ResolvedSubagent, ResolvedUtility } from "../policy/roster.ts";
import { readSpec } from "./artifacts.ts";
import type { HandlerContext } from "./cli.ts";
import { diagnosticsOn } from "./diagnostics-capture.ts";
import { renderDispatchRules } from "./dispatch-rules.ts";
import type { DispatchRulesRole } from "./dispatch-rules.ts";
import {
  DEFAULT_MAP_BUDGET,
  DEFAULT_RESEARCH_REPLY_LIMIT,
} from "./domain/context.ts";
import { parseDesign } from "./domain/design.ts";
import { structuralLines } from "./domain/markdown-structure.ts";
import { writerPlanContext } from "./domain/plan-parse.ts";
import { parsePlan, selectTaskBrief } from "./domain/plan.ts";
import { qualityCriteria } from "./domain/prompt.ts";
import type { QualityConsumer } from "./domain/prompt.ts";
import { cleanupRequiredPaths } from "./evidence.ts";
import { git } from "./git.ts";
import { readJsonPayload } from "./input.ts";
import {
  currentBase,
  integrationRecord,
  isRecheckClosed,
  verificationCycles,
} from "./integration-state.ts";
import {
  appendCleanupCheckpoint,
  appendRecord,
  containedSessionPath,
  currentSnapshot,
  designApprovalCurrent,
  foldLedger,
  gate,
  integrationDelta,
  latest,
  loadAssignment,
  sessionRegularFile,
  verificationCarrySource,
  verifiedReqScope,
  withLedger,
} from "./ledger.ts";
import type { Fold } from "./ledger.ts";
import { isCodingTable, isLevel, present, textValue } from "./narrow.ts";
import {
  capSummary,
  clipBytes,
  summaryWithItems,
  ToolError,
} from "./output.ts";
import { checks, loadPlan } from "./plan-view.ts";
import { readAssignment, storedTable, uncoveredReqs } from "./records.ts";
import type { ClaimRow } from "./records.ts";
import { fillSlots, readHostConfig, utilityEntry } from "./template-blocks.ts";
import type { Level } from "./types.ts";
import {
  laneFocus,
  laneWarnings,
  laneWaves,
  parseLanes,
  sharedResource,
} from "./verifier-lanes.ts";
import type { Lane } from "./verifier-lanes.ts";
import { create, launches, writerBriefFile } from "./writers.ts";

interface LaunchValues {
  model: string[] | null;
  effort: string | null;
  launchAs: string | null;
}

const launchValues = (
  resolved: ResolvedSubagent | ResolvedUtility | undefined
) =>
  resolved
    ? {
        model: resolved.models,
        effort: resolved.effort,
        launchAs: launchLine(resolved.models, resolved.effort),
      }
    : { model: null, effort: null, launchAs: null };

export const briefSummary = (
  prefix: string,
  host: string | undefined,
  values: LaunchValues,
  file: string,
  bytes: number,
  suffix?: { tail: string; shortPath: string }
) => {
  let launch =
    host !== undefined && host !== "" && values.model !== null
      ? `${summaryLaunch(values.model, values.effort)}; `
      : "";

  const absolute = `${prefix}: ${launch}${file} (${bytes} bytes)`;

  if (!suffix) {
    return capSummary(absolute);
  }

  const { tail, shortPath } = suffix;

  if (Buffer.byteLength(absolute + tail) <= 1024) {
    return absolute + tail;
  }

  const ending = `session-relative ${shortPath} (${bytes} bytes)${tail}`;
  const headBudget = 1024 - Buffer.byteLength(ending);
  const prefixBudget = headBudget - Buffer.byteLength(launch);

  const heading =
    prefixBudget < 5 ? "" : `${clipBytes(prefix, prefixBudget - 2)}: `;

  if (prefixBudget < 0) {
    launch =
      headBudget < 5
        ? ""
        : `${clipBytes(launch.slice(0, -2), headBudget - 2)}; `;
  }

  return heading + launch + ending;
};

/** Writer launch values from `coding` at the ledger level; null when the host or config does not resolve. */
const writerLaunchValues = (
  config: ReturnType<typeof readHostConfig>["config"],
  host: string | undefined,
  level: Level
) => {
  if (config === null || host === undefined || host === "") {
    return launchValues(undefined);
  }

  const normalized = normalizePlatform(host);
  const section = config["coding"];
  const codingTable = isCodingTable(section) ? section : undefined;

  const key =
    codingTable === undefined
      ? undefined
      : Object.keys(codingTable).find(
          (candidate) => normalizePlatform(candidate) === normalized
        );

  const entry =
    key !== undefined && codingTable !== undefined
      ? resolveLevel(codingTable[key], level)
      : undefined;

  return launchValues(entry ? resolveSubagent(entry) : undefined);
};

/** The host config, utility entry and launch values of one worker render; an invalid config refuses here, so call it before the render's first write or launch. */
export const resolveHost = (ctx: HandlerContext) => {
  const host = ctx.deps.orchestrator?.platform;
  const { config, warnings } = readHostConfig(ctx.deps.skillRoot, host);
  const utility = utilityEntry(config, host);

  return { host, config, warnings, utility, launch: launchValues(utility) };
};

type Resolved = ReturnType<typeof resolveHost>;

/** `; N warning(s)` for a render summary; the warning texts follow through `summaryWithItems`. */
export const warningCount = (warnings: readonly string[]) =>
  warnings.length > 0
    ? `; ${warnings.length} warning${warnings.length === 1 ? "" : "s"}`
    : "";

const taskParts = (
  source: string,
  selected: NonNullable<ReturnType<typeof selectTaskBrief>>
) => {
  const lines = source.split(/\r?\n/u);
  const structural = structuralLines(source);

  const taskEnd = structural.findIndex(
    (entry, i) => i >= selected.task.line && /^#{2,3} /u.test(entry.text)
  );

  const section = lines
    .slice(selected.task.line - 1, taskEnd === -1 ? undefined : taskEnd)
    .join("\n")
    .trim();

  const criteria = selected.criteria
    .map((criterion) => {
      const end = structural.findIndex(
        (entry, i) =>
          i >= criterion.line &&
          (entry.text.startsWith("## ") || /^- \[SC\d+\]/u.test(entry.text))
      );

      return lines
        .slice(criterion.line - 1, end === -1 ? undefined : end)
        .join("\n")
        .trim();
    })
    .join("\n\n");

  return { section, criteria };
};

export const taskMarkdown = (
  source: string,
  brief: NonNullable<ReturnType<typeof selectTaskBrief>>
) => {
  const { section, criteria } = taskParts(source, brief);

  return [section, criteria].filter(Boolean).join("\n\n");
};

type SelectedTaskBrief = NonNullable<ReturnType<typeof selectTaskBrief>>;

// Base64url keeps the payload opaque to shell parsing.
const CAPTURE_BOOTSTRAP = [
  "const fs=require('node:fs');",
  "const path=require('node:path');",
  "const {spawnSync}=require('node:child_process');",
  "const data=JSON.parse(Buffer.from(process.argv[2],'base64url').toString('utf8'));",
  "fs.mkdirSync(data.logDir,{recursive:true});",
  "const stdoutPath=path.join(data.logDir,data.criterion+'.stdout');",
  "const stderrPath=path.join(data.logDir,data.criterion+'.stderr');",
  "let stdoutFd,stderrFd,result;",
  "try { stdoutFd=fs.openSync(stdoutPath,'w');stderrFd=fs.openSync(stderrPath,'w');try { result=spawnSync(data.command,{cwd:data.cwd,shell:true,stdio:['ignore',stdoutFd,stderrFd]}); } catch(error) { result={status:null,signal:null,error}; } }",
  "finally { try { if(stdoutFd!==undefined)fs.closeSync(stdoutFd); } finally { if(stderrFd!==undefined)fs.closeSync(stderrFd); } }",
  "const replay=(file,target)=>{const fd=fs.openSync(file,'r');try {const chunk=Buffer.alloc(65536);let size;while((size=fs.readSync(fd,chunk,0,chunk.length,null))>0){let offset=0;while(offset<size)offset+=fs.writeSync(target,chunk,offset,size-offset);}} finally {fs.closeSync(fd);}};",
  String.raw`fs.writeFileSync(path.join(data.logDir,data.criterion+'.exit'),JSON.stringify({status:result.status??null,signal:result.signal??null,error:result.error?String(result.error.message??result.error):null})+'\n');`,
  "replay(stdoutPath,1);replay(stderrPath,2);",
  "if(result.error)process.stderr.write(String(result.error.message??result.error));",
  "process.exitCode=result.status??1;",
].join("");

const CAPTURE_SHELL_META = new Set([
  ...String.raw`!#$&()*;<>?[]\^{|}~%`.split(""),
  String.fromCodePoint(96),
]);

// ASCII controls only (U+0000-U+001F, U+007F): `\p{Cc}` minus the C1 block.
const ASCII_CONTROL = /(?![\u0080-\u009F])\p{Cc}/u;

const safeCapturePath = (value: string) => {
  if (
    !value ||
    value.trim() !== value ||
    value.includes("\\") ||
    path.posix.isAbsolute(value) ||
    path.win32.isAbsolute(value) ||
    /^[A-Za-z]:/u.test(value) ||
    value.startsWith("~") ||
    path.posix.normalize(value) !== value ||
    value.split("/").some((part) => !part || part === "." || part === "..") ||
    ASCII_CONTROL.test(value) ||
    value.includes('"') ||
    value.includes("'") ||
    value.includes(String.fromCodePoint(96))
  ) {
    return false;
  }

  for (const character of value) {
    if (CAPTURE_SHELL_META.has(character)) {
      return false;
    }
  }

  return true;
};

const quoteCapturePath = (hostOs: NodeJS.Platform, value: string) =>
  hostOs === "win32" ? `"${value}"` : `'${value}'`;

// oxlint-disable-next-line eslint/complexity -- red-capture branches per criterion eligibility, unsafe test path, and placeholder expansion.
const renderRedCapture = (
  selected: SelectedTaskBrief,
  task: string,
  worktree: string,
  redLogDir: string,
  hostOs: NodeJS.Platform
) => {
  const lines: string[] = [];
  const capturePath = path.join(redLogDir, "capture.cjs");
  let written = false;

  for (const criterion of selected.criteria) {
    // Keep this eligibility rule aligned with redGaps; verify-only and excepted criteria need no capture.
    if (
      !selected.task.criteria.includes(criterion.id) ||
      criterion.evidence !== "red" ||
      criterion.red === null ||
      criterion.red === "" ||
      (criterion.redException !== null && criterion.redException !== "")
    ) {
      continue;
    }

    const testFiles = [...new Set(criterion.tests)];
    const unsafe = testFiles.find((file) => !safeCapturePath(file));

    if (unsafe !== undefined) {
      lines.push(
        `- RED capture omitted for task ${task}, criterion ${
          criterion.id
        }: unsafe test path ${JSON.stringify(unsafe)}.`
      );
      continue;
    }

    if (criterion.red.includes("{files}") && !testFiles.length) {
      lines.push(
        `- RED capture omitted for task ${task}, criterion ${
          criterion.id
        }: {files} has no test paths.`
      );
      continue;
    }

    const command = criterion.red.replaceAll(
      "{files}",
      testFiles.map((file) => quoteCapturePath(hostOs, file)).join(" ")
    );

    if (!written) {
      fs.mkdirSync(redLogDir, { recursive: true });
      fs.writeFileSync(capturePath, CAPTURE_BOOTSTRAP);
      written = true;
    }

    const bootstrap = Buffer.from(CAPTURE_BOOTSTRAP, "utf-8").toString(
      "base64url"
    );

    const data = Buffer.from(
      JSON.stringify({
        command,
        cwd: worktree,
        logDir: redLogDir,
        criterion: criterion.id,
      }),
      "utf-8"
    ).toString("base64url");

    const shellPath =
      hostOs === "win32" && /^[A-Za-z]:/u.test(capturePath)
        ? capturePath.slice(2)
        : capturePath;

    let shellMeta = false;

    for (const character of shellPath) {
      if (
        !(hostOs === "win32" && character === "\\") &&
        CAPTURE_SHELL_META.has(character)
      ) {
        shellMeta = true;
        break;
      }
    }

    const safe =
      path.isAbsolute(capturePath) &&
      !ASCII_CONTROL.test(shellPath) &&
      !/["':]/u.test(shellPath) &&
      !shellMeta;

    const wrapper = safe
      ? `node ${quoteCapturePath(hostOs, capturePath)} ${data}`
      : `node -e "eval(Buffer.from(process.argv[1],'base64url').toString())" ${
          bootstrap
        } ${data}`;

    const tick = String.fromCodePoint(96);
    lines.push(`- ${criterion.id}: ${tick}${wrapper}${tick}`);
  }

  return lines.join("\n");
};

/** The role's dispatch rules for the host platform; `resolved` carries the config that the render already validated, and a missing utility entry renders the unconfigured line. */
const dispatchRulesFor = (
  ctx: HandlerContext,
  role: DispatchRulesRole,
  { utility }: Resolved
) =>
  renderDispatchRules({
    skillRoot: ctx.deps.skillRoot,
    role,
    platform: ctx.deps.orchestrator?.platform ?? null,
    hostOs: hostOsOf(ctx.deps),
    diagnostics: diagnosticsOn(ctx.deps.skillRoot),
    utility: utility
      ? { launchAs: launchLine(utility.models, utility.effort) }
      : null,
  });

export const assertFilled = (label: string, text: string) => {
  if (/\{\{\w+\}\}/u.test(text)) {
    throw new ToolError(2, "fault", `Unfilled ${label} brief placeholder`);
  }

  if (/\[[^\]]+\]\((?![a-zA-Z][a-zA-Z0-9+.-]*:)(?![#<])[^)]+\)/u.test(text)) {
    throw new ToolError(
      2,
      "fault",
      `Rendered ${label} brief contains a relative link`
    );
  }
};

export const nextBriefPath = (directory: string, base: string) => {
  let index = 1;

  while (fs.existsSync(path.join(directory, `${base}-${index}.md`))) {
    index += 1;
  }

  return path.join(directory, `${base}-${index}.md`);
};

const briefQuality = (
  skillRoot: string,
  consumer: QualityConsumer,
  options?: { testEdits?: boolean }
) => {
  const bar = fs.readFileSync(
    path.join(skillRoot, "references", "templates", "quality-bar.md"),
    "utf-8"
  );

  const specStage = fs.readFileSync(
    path.join(skillRoot, "references", "spec-stage.md"),
    "utf-8"
  );

  return qualityCriteria(bar, consumer, 0, specStage, options);
};

const prepareBriefDirectory = (session: string) => {
  const directory = path.join(session, ".state", "briefs");
  fs.mkdirSync(directory, { recursive: true });

  return directory;
};

const publishUtilityBrief = (
  ctx: HandlerContext,
  directory: string,
  kind: string,
  role: LaunchRole,
  text: string,
  details: Record<string, string | number | null>,
  resolved: Resolved,
  more: readonly string[] = [],
  summaryTail = ""
) => {
  const { host, launch } = resolved;
  const warnings = [...resolved.warnings, ...more];
  const file = nextBriefPath(directory, kind);
  fs.writeFileSync(file, text);
  ctx.deps.launch?.(role, file);
  const bytes = Buffer.byteLength(text);

  const value = {
    briefPath: file,
    bytes,
    ...details,
    ...launch,
    ...(warnings.length > 0 && { warnings }),
  };

  return {
    ok: true,
    exit: 0,
    value,
    summary: capSummary(
      summaryWithItems(
        `${briefSummary(`${kind} brief`, host, launch, file, bytes)}${summaryTail}${warningCount(warnings)}`,
        warnings
      )
    ),
  };
};

/** The accepted form of one brief value, appended to its refusal so the next call can fix it. */
const valueForm = (key: string) => {
  if (key === "questions") {
    return "a non-blank string or a non-empty array of non-blank strings is required";
  }

  if (key === "testEdits") {
    return "a boolean (true or false) is required";
  }

  if (key === "cycle") {
    return "a positive integer or a digit string without leading zeros is required";
  }

  return key === "focus"
    ? "a non-blank string is required; focus is one string"
    : "a non-blank string is required";
};

/** A JSON number cycle names the same directory as its digit string; any other number stays a number and fails the string check. */
const cycleText = (value: unknown) =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 1
    ? String(value)
    : value;

const malformed = (key: string) =>
  new ToolError(
    1,
    "invalid-input",
    `Malformed value ${key}; ${valueForm(key)}`
  );

/** Validates a parsed brief values object; an unknown, missing or blank value refuses before anything is written. */
const validateValues = <
  const Req extends string,
  const Opt extends string = never,
>(
  parsed: unknown,
  required: readonly Req[],
  optional: readonly Opt[] = []
) => {
  if (!isRecord(parsed)) {
    throw new ToolError(
      1,
      "invalid-input",
      "Values payload must hold a JSON object"
    );
  }

  const allowed = new Set<string>([...required, ...optional]);

  for (const key of Object.keys(parsed)) {
    if (!allowed.has(key)) {
      throw new ToolError(
        1,
        "invalid-input",
        `Unknown value ${key}; allowed values: ${[...allowed].join(", ")}`
      );
    }
  }

  const out: Record<string, string | boolean> = {};

  for (const key of [...required, ...optional]) {
    const value = key === "cycle" ? cycleText(parsed[key]) : parsed[key];

    if (value === undefined) {
      // SAFETY: Req extends string so readonly Req[] widens element-wise; the assertion only widens the element type for includes.
      if ((required as readonly string[]).includes(key)) {
        throw new ToolError(
          1,
          "invalid-input",
          `Missing value ${key}; ${valueForm(key)}`
        );
      }

      continue;
    }

    if (key === "testEdits") {
      // NOTE: a string such as "false" is truthy to a careless caller; only a JSON boolean grants or denies test scope.
      if (typeof value !== "boolean") {
        throw malformed(key);
      }

      out[key] = value;
    } else if (key === "questions" && Array.isArray(value)) {
      if (
        value.length === 0 ||
        !value.every((q) => typeof q === "string" && q.trim() !== "")
      ) {
        throw malformed(key);
      }

      // oxlint-disable-next-line typescript/no-base-to-string -- array elements are runtime-validated strings; join renders their text.
      out[key] = value.join("\n");
    } else if (typeof value === "string" && value.trim()) {
      out[key] = value;
    } else {
      throw malformed(key);
    }
  }

  // The loop above refused every missing or malformed value; this only carries that proof into the type.
  const isComplete = (
    values: typeof out
  ): values is typeof out &
    Record<Req, string> & {
      [K in Opt]?: K extends "testEdits" ? boolean : string;
    } => required.every((key) => key in values);

  if (!isComplete(out)) {
    throw new ToolError(1, "invalid-input", "Missing value");
  }

  return out;
};

/** The launch-independent gates of `brief render`; `worktree create --brief` runs them before it creates anything. */
export const writerBriefGates = (
  fold: Fold,
  ctx: HandlerContext,
  task: string
) => {
  const bind = latest(fold, "bind");
  const snapshot = currentSnapshot(ctx.manifest.repositoryRoot, bind);
  const decision = gate(fold, snapshot.hashes);

  if (!decision.allowed) {
    throw new ToolError(4, decision.reason, decision.reason);
  }

  const source = snapshot.bytes.plan;

  if (
    !bind ||
    source === null ||
    source === undefined ||
    (snapshot.bytes.spec ?? null) === null
  ) {
    throw new ToolError(
      4,
      "lint-errors",
      "Bound spec and plan must be readable"
    );
  }

  const parsed = parsePlan(source);

  if (!parsed.ok) {
    throw new ToolError(4, "lint-errors", JSON.stringify(parsed.defects));
  }

  const selected = selectTaskBrief(parsed.plan, task);

  if (!selected) {
    throw new ToolError(1, "invalid-input", `Unknown task ${task}`);
  }

  return { bind, snapshot, source, parsed, selected };
};

export const renderBrief = async (ctx: HandlerContext) => {
  const [task] = ctx.args;

  if (ctx.args.length !== 1 || task === undefined) {
    throw new ToolError(1, "invalid-input", "One task ID is required");
  }

  const gated = await withLedger(
    ctx.session,
    "brief render",
    ctx.deps,
    async (tx) => {
      const { bind, snapshot, source, parsed, selected } = writerBriefGates(
        tx.fold,
        ctx,
        task
      );

      const launch = launches(tx.fold, task).at(-1);

      if (!launch || launch.finished || launch.abandoned || launch.superseded) {
        throw new ToolError(4, "no-open-launch", `No open launch for ${task}`);
      }

      await ctx.deps.hook?.("brief:after-gate");
      const recorded: unknown = latest(tx.fold, "level")?.data["level"];
      const level = isLevel(recorded) ? recorded : "medium";

      return {
        bind,
        snapshot,
        launch,
        source,
        parsed,
        selected,
        level,
        postFold: tx.fold,
      };
    }
  );

  const { bind, snapshot, launch, source, parsed, selected, level, postFold } =
    gated;

  // An invalid config refuses here, before the first brief write or launch.
  const resolved = resolveHost(ctx);
  const { section, criteria } = taskParts(source, selected);

  const worktree = path.resolve(
    ctx.session,
    textValue(launch.record.data["path"])
  );

  const reportPath = path.join(
    ctx.session,
    ".state",
    "briefs",
    `${task}-${launch.launch}.report.md`
  );

  const redLogDir = path.join(
    ctx.session,
    ".state",
    "briefs",
    `${task}-${launch.launch}.red`
  );

  const templates = path.join(ctx.deps.skillRoot, "references", "templates");
  const quality = briefQuality(ctx.deps.skillRoot, "writer");

  const slots = {
    task,
    worktree,
    specPath: path.resolve(
      ctx.manifest.repositoryRoot,
      textValue(bind.data["spec"])
    ),
    specHash: textValue(snapshot.hashes.spec),
    planPath: path.resolve(
      ctx.manifest.repositoryRoot,
      textValue(bind.data["plan"])
    ),
    planHash: textValue(snapshot.hashes.plan),
    design:
      typeof bind.data["design"] === "string" && bind.data["design"] !== ""
        ? `Governing design: \`${path.resolve(
            ctx.manifest.repositoryRoot,
            textValue(bind.data["design"])
          )}\` (governed hash ${snapshot.hashes.design}).`
        : "",
    shared: writerPlanContext(parsed.plan, selected.task.id),
    section,
    criteria,
    quality,
    reportPath,
    redLogDir,
    redCapture: renderRedCapture(
      selected,
      task,
      worktree,
      redLogDir,
      hostOsOf(ctx.deps)
    ),
    contracts: present(
      checks(parsed.plan).find((check) => check.criterion === "contract"),
      "contract checks"
    )
      .commands.map((command) => `- \`${command}\``)
      .join("\n"),
  };

  const text = fillSlots(
    "writer",
    fs.readFileSync(path.join(templates, "writer-brief.md"), "utf-8"),
    slots
  );

  prepareBriefDirectory(ctx.session);
  const file = writerBriefFile(ctx.session, task, launch.launch);
  fs.writeFileSync(file, text);
  ctx.deps.launch?.("writer", file);

  const writerValues = writerLaunchValues(
    resolved.config,
    resolved.host,
    level
  );

  const { warnings } = resolved;

  const value = {
    path: file,
    task,
    launch: launch.launch,
    bytes: Buffer.byteLength(text),
    ...writerValues,
    ...(warnings.length > 0 && { warnings }),
  };

  return {
    ok: true,
    exit: 0,
    value,
    summary: capSummary(
      summaryWithItems(
        `${briefSummary(
          `${task} launch ${launch.launch}`,
          resolved.host,
          writerValues,
          file,
          value.bytes
        )}${warningCount(warnings)}`,
        warnings
      )
    ),
    postFold,
  };
};

/** `worktree create`, plus the writer brief when `--brief` is set; the brief gates and host config run before any worktree or record. */
export const createWorktree = async (ctx: HandlerContext) => {
  const created = await create(ctx, (fold, task) => {
    writerBriefGates(fold, ctx, task);
    // An invalid host config refuses here, before the worktree or launch record exists.
    resolveHost(ctx);
  });

  if (ctx.values["brief"] !== true) {
    return created;
  }

  const rendered = await renderBrief({
    ...ctx,
    args: [textValue(ctx.args[0])],
  });

  const value = isRecord(created.value) ? created.value : {};

  return {
    ...rendered,
    value: { ...value, briefPath: rendered.value.path, brief: rendered.value },
    summary: capSummary(
      `${rendered.summary}; worktree ${textValue(value["path"])}`
    ),
  };
};

/** Keeps a marked block's text and drops its markers, or drops the whole block; markers sit on their own lines. */
const selectBlock = (text: string, marker: string, keep: boolean) =>
  keep
    ? text.replaceAll(
        new RegExp(`<!--\\s*/?${marker}\\s*-->\\r?\\n?`, "gu"),
        ""
      )
    : text.replaceAll(
        new RegExp(
          `<!--\\s*${marker}\\s*-->[\\s\\S]*?<!--\\s*/${marker}\\s*-->\\r?\\n?`,
          "gu"
        ),
        ""
      );

/** Which explorer render a values object selects: `outputPath` selects a map, and a `.spec.context.md` map has no spec to scope against. */
const explorerRender = (values: { outputPath?: string }) =>
  ({
    kind:
      values.outputPath !== undefined && values.outputPath !== ""
        ? "map"
        : "research",
    preSpec: values.outputPath?.endsWith(".spec.context.md") ?? false,
  }) as const;

const selectExplorerBlocks = (
  text: string,
  render: ReturnType<typeof explorerRender>
) => {
  let out = text;

  for (const [marker, keep] of [
    [String.raw`kind:\s*map`, render.kind === "map"],
    [String.raw`kind:\s*research`, render.kind === "research"],
    [String.raw`phase:\s*scope`, !render.preSpec],
  ] as const) {
    out = selectBlock(out, marker, keep);
  }

  return out;
};

const EXPLORER_REQUIRED_VALUES = ["objective", "questions"] as const;
const EXPLORER_OPTIONAL_VALUES = ["outputPath"] as const;
const TEST_CLEANUP_VALUES = ["base", "integrationPath"] as const;

// oxlint-disable-next-line eslint/require-await -- handler signature requires async; this brief builds synchronously.
export const renderExplorerBrief = async (ctx: HandlerContext) => {
  const values = validateValues(
    readJsonPayload(ctx, {
      positional: "values",
      inlineFlag: "json",
      direct: [
        { flag: "objective", key: "objective" },
        { flag: "questions", key: "questions" },
        { flag: "output-path", key: "outputPath", optional: true },
      ],
      label: "explorer values",
    }),
    EXPLORER_REQUIRED_VALUES,
    EXPLORER_OPTIONAL_VALUES
  );

  const render = explorerRender(values);
  const { kind } = render;

  const templates = path.join(ctx.deps.skillRoot, "references", "templates");

  const resolved = resolveHost(ctx);
  const entry = resolved.utility;

  const contextLimit = entry ? entry.contextLimit : null;

  const limit = entry
    ? `${entry.contextLimit.toLocaleString("en-US")} tokens`
    : "utility entry not configured; the orchestrator reports a blocker";

  // 75% margin: an explorer cannot count the tokens its tool output and reasoning add.
  const splitAt = entry
    ? `${Math.floor(entry.contextLimit * 0.75).toLocaleString("en-US")} tokens`
    : limit;

  const templateText = fs.readFileSync(
    path.join(templates, "explorer-brief.md"),
    "utf-8"
  );

  const kindTemplate = selectExplorerBlocks(templateText, render);

  const slots = {
    objective: values.objective,
    questions: values.questions,
    limit,
    splitAt,
    dispatchRules: dispatchRulesFor(ctx, "explorer", resolved),
    quality: briefQuality(ctx.deps.skillRoot, "explorer"),
    ...(values.outputPath !== undefined && values.outputPath !== ""
      ? {
          outputPath: values.outputPath,
          cliPath: path.join(ctx.deps.skillRoot, "scripts", "dispatch.ts"),
          session: ctx.session,
          mapBudget: DEFAULT_MAP_BUDGET.toLocaleString("en-US"),
          contextMapTemplate: fs.readFileSync(
            path.join(templates, "context-map.md"),
            "utf-8"
          ),
        }
      : {
          replyLimit: DEFAULT_RESEARCH_REPLY_LIMIT.toLocaleString("en-US"),
        }),
  };

  const text = fillSlots("explorer", kindTemplate, slots);
  assertFilled("explorer", text);
  const directory = prepareBriefDirectory(ctx.session);

  return publishUtilityBrief(
    ctx,
    directory,
    "explorer",
    "explorer",
    text,
    { kind, contextLimit },
    resolved
  );
};

/** Warns for each given test-cleanup value that names another commit or checkout than the recorded opening, which the action uses. */
const cleanupValueWarnings = async (
  ctx: HandlerContext,
  given: Partial<Record<(typeof TEST_CLEANUP_VALUES)[number], string>>,
  recorded: { base: string; cwd: string }
) => {
  const warnings: string[] = [];

  if (given.base !== undefined && given.base !== recorded.base) {
    const resolved = await git(ctx.deps, recorded.cwd, [
      "rev-parse",
      "--verify",
      "--quiet",
      `${given.base}^{commit}`,
    ]);

    if (resolved.exit !== 0 || resolved.stdout.trim() !== recorded.base) {
      warnings.push(
        `base ${given.base} differs from the recorded integration base; used ${recorded.base}`
      );
    }
  }

  if (given.integrationPath !== undefined) {
    let resolved: string | null = null;

    try {
      resolved = fs.realpathSync(path.resolve(given.integrationPath));
    } catch {
      // An unresolvable path names no checkout, so it differs from the recorded one.
    }

    if (resolved !== recorded.cwd) {
      warnings.push(
        `integrationPath ${given.integrationPath} differs from the recorded integration checkout; used ${recorded.cwd}`
      );
    }
  }

  return warnings;
};

export const renderTestCleanupBrief = async (ctx: HandlerContext) => {
  const given = readJsonPayload(ctx, {
    positional: "values",
    inlineFlag: "json",
    direct: [
      { flag: "base", key: "base" },
      { flag: "integration-path", key: "integrationPath" },
    ],
    label: "test-cleanup values",
    optional: true,
  });

  const values =
    given === undefined ? {} : validateValues(given, TEST_CLEANUP_VALUES);

  // loadPlan refuses an unbound or unparsable plan before any write.
  const plan = loadPlan(ctx.session, ctx.manifest);
  const fold = foldLedger(ctx.session);
  const bind = present(latest(fold, "bind"), "bind record");

  // The ledger's integration base and path decide the set, so the skip record proves the paths judged here.
  const delta = await integrationDelta(ctx.session, fold, ctx.deps);
  const { head, paths } = delta;
  const required = cleanupRequiredPaths(paths, plan.criteria);
  const warnings = await cleanupValueWarnings(ctx, values, delta);

  if (required.length === 0) {
    const { result, fold: postFold } = await appendCleanupCheckpoint(
      ctx.session,
      "skip",
      { head },
      ctx.deps
    );

    // The checkpoint's own late-fix warnings surface as `ledger append - --cleanup skip` surfaces them.
    const skipWarnings = [...warnings, ...(result.warnings ?? [])];

    return {
      ok: true,
      exit: 0,
      value: {
        skipped: true,
        head,
        paths,
        required,
        seq: result.seq,
        ...(skipWarnings.length > 0 && { warnings: skipWarnings }),
      },
      summary: capSummary(
        summaryWithItems(
          `test cleanup skipped: ${paths.length} doc-only path(s) at ${head}`,
          skipWarnings
        )
      ),
      postFold,
    };
  }

  // The doc-only skip above launches nothing and reads no config; a brief that launches resolves it first.
  const resolved = resolveHost(ctx);
  const templates = path.join(ctx.deps.skillRoot, "references", "templates");

  const slots = {
    base: delta.base,
    integrationPath: delta.cwd,
    planPath: path.resolve(
      ctx.manifest.repositoryRoot,
      textValue(bind.data["plan"])
    ),
    quality: briefQuality(ctx.deps.skillRoot, "cleanup"),
  };

  const text = fillSlots(
    "test-cleanup",
    fs.readFileSync(path.join(templates, "test-cleanup-brief.md"), "utf-8"),
    slots
  );

  assertFilled("test-cleanup", text);
  const directory = prepareBriefDirectory(ctx.session);

  const published = publishUtilityBrief(
    ctx,
    directory,
    "test-cleanup",
    "utility",
    text,
    {},
    resolved,
    warnings,
    `; ${required.length} path(s) need cleanup`
  );

  return {
    ...published,
    value: { ...published.value, skipped: false, head, paths, required },
    postFold: fold,
  };
};

/** The latest `increment` record of `id` in `phase`. */
const incrementRecord = (fold: Fold, id: string, phase: string) =>
  fold.records.findLast(
    (row) =>
      row.kind === "increment" &&
      row.data["increment"] === id &&
      row.data["phase"] === phase
  );

const flagText = (ctx: HandlerContext, flag: string) => {
  const value = ctx.values[flag];

  if (typeof value !== "string" || !value.trim()) {
    throw new ToolError(
      1,
      "invalid-input",
      `--${flag} needs a non-blank value`
    );
  }

  return value;
};

const isReadableFile = (file: string) => {
  try {
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
};

/** The design session's gates for `brief orchestrator`: the bound design, its current approval, the seeded record of `id` and a clash-free launch, or a refusal. */
const incrementBriefSource = async (ctx: HandlerContext, id: string) => {
  // NOTE: `status.ts` reaches `review-capture.ts`, which imports this module, so the compatibility helpers load on demand.
  const { incompatibleIncrements, incrementStates } =
    await import("./status.ts");

  const { repositoryRoot } = ctx.manifest;
  const fold = foldLedger(ctx.session);
  const bind = latest(fold, "bind");
  const { hashes, bytes } = currentSnapshot(repositoryRoot, bind);

  const parsed =
    typeof bytes.design === "string" ? parseDesign(bytes.design) : null;

  if (
    bind === undefined ||
    typeof bytes.spec !== "string" ||
    parsed === null ||
    !parsed.ok
  ) {
    throw new ToolError(
      1,
      "invalid-input",
      "The design session needs a readable bound spec and a design without blocking defects"
    );
  }

  const { design } = parsed;

  if (!designApprovalCurrent(fold, hashes.spec, hashes.design)) {
    throw new ToolError(
      1,
      "design-approval-pending",
      "The design session holds no current design approval"
    );
  }

  const row = design.increments.find((item) => item.id === id);

  if (row === undefined) {
    throw new ToolError(
      1,
      "invalid-input",
      `${id} is not an increment of the bound design`
    );
  }

  const seeded = incrementRecord(fold, id, "seeded");

  if (seeded === undefined) {
    throw new ToolError(
      1,
      "increment-not-seeded",
      `${id} has no seeded session; run session seed-increment first`
    );
  }

  const states = incrementStates(design, fold, repositoryRoot);

  const clashes = incompatibleIncrements(
    design,
    id,
    design.increments
      .map((item) => item.id)
      .filter((other) =>
        ["seeded", "launched"].includes(states.get(other) ?? "")
      )
  );

  if (clashes.length > 0) {
    throw new ToolError(
      1,
      "increment-unsafe",
      `${id} is unsafe beside ${clashes.join(", ")}; rerun status show --resume after they complete or block`
    );
  }

  return { fold, bind, design, row, seeded, states };
};

type IncrementBriefSource = Awaited<ReturnType<typeof incrementBriefSource>>;

/** The walkthrough of each other completed increment, as brief text; an unreadable file refuses. */
const priorWalkthroughs = (
  { fold, design, states }: IncrementBriefSource,
  id: string,
  repositoryRoot: string
) => {
  const lines: string[] = [];

  for (const item of design.increments) {
    const done =
      item.id === id || states.get(item.id) !== "completed"
        ? undefined
        : incrementRecord(fold, item.id, "completed");

    if (done !== undefined) {
      const file = path.resolve(
        repositoryRoot,
        textValue(done.data["walkthrough"])
      );

      if (!isReadableFile(file)) {
        throw new ToolError(
          1,
          "invalid-input",
          `The walkthrough ${file} of ${item.id} is unreadable`
        );
      }

      lines.push(`\`${file}\` (${item.id})`);
    }
  }

  return lines.join(", ") || "none";
};

/** `brief orchestrator --increment`: every value derives from the design session's ledger and bound design, so a refusal writes nothing. */
export const renderOrchestratorBrief = async (ctx: HandlerContext) => {
  if (ctx.args.length > 0) {
    throw new ToolError(
      1,
      "invalid-input",
      "brief orchestrator takes no values; pass --increment and --parent-model-effort"
    );
  }

  const id = flagText(ctx, "increment");
  const parentModelEffort = flagText(ctx, "parent-model-effort");
  const source = await incrementBriefSource(ctx, id);
  const { fold, bind, design, row, seeded } = source;
  const { repositoryRoot } = ctx.manifest;
  const walkthroughs = priorWalkthroughs(source, id, repositoryRoot);
  const resolved = resolveHost(ctx);
  const templates = path.join(ctx.deps.skillRoot, "references", "templates");
  const level = latest(fold, "level")?.data["level"];
  const levelText = typeof level === "string" ? level : "medium";

  // The latest approval that holds a design is the one `designApprovalCurrent` judged.
  const optIn =
    fold.records.findLast(
      (item) => item.kind === "approval" && Object.hasOwn(item.data, "design")
    )?.data["allIncrements"] === true;

  const facts = [
    `- Summary: ${row.summary}`,
    `- Paths: ${row.paths.join(", ")}`,
    ...(row.behaviour.length > 0
      ? [`- Behaviour: ${row.behaviour.join(" ")}`]
      : []),
    ...Object.entries(design.details[id] ?? {}).map(
      ([field, value]) => `- ${field}: ${value}`
    ),
    ...fold.records
      .filter(
        (item) =>
          item.kind === "note" && item.key.startsWith(`increment:${id}:`)
      )
      .map((item) => `- Note: ${textValue(item.data["text"])}`),
  ];

  const text = fillSlots(
    "orchestrator",
    fs.readFileSync(
      path.join(templates, "increment-orchestrator-brief.md"),
      "utf-8"
    ),
    {
      controllerPaths: `\`${repositoryRoot}\` (repository), \`${ctx.deps.skillRoot}\` (controller)`,
      designSession: `\`${ctx.session}\` with \`${path.resolve(repositoryRoot, textValue(bind.data["design"]))}\``,
      specPath: path.resolve(repositoryRoot, textValue(bind.data["spec"])),
      incrementSession: `\`${path.resolve(repositoryRoot, textValue(seeded.data["sessionDir"]))}\` (increment \`${id}\`)`,
      level: levelText,
      parentModelEffort,
      priorWalkthroughs: walkthroughs,
      launchAuthority: `Level ${levelText}: ${
        optIn
          ? "the parent appends your plan approval under the all-increments opt-in"
          : "your plan returns to the user for approval"
      }.`,
      incrementFacts: facts.join("\n"),
      dispatchRules: dispatchRulesFor(ctx, "child-orchestrator", resolved),
    }
  );

  assertFilled("orchestrator", text);
  const directory = prepareBriefDirectory(ctx.session);
  const file = nextBriefPath(directory, "orchestrator");
  fs.writeFileSync(file, text);
  ctx.deps.launch?.("child-orchestrator", file);
  const size = Buffer.byteLength(text);
  const { warnings } = resolved;

  return {
    ok: true,
    exit: 0,
    value: {
      briefPath: file,
      bytes: size,
      ...(warnings.length > 0 && { warnings }),
    },
    summary: capSummary(
      summaryWithItems(
        `orchestrator brief written to ${file} (${size} bytes)${warningCount(warnings)}`,
        warnings
      )
    ),
  };
};

const VERIFIER_REQUIRED_VALUES = ["focus"] as const;

const VERIFIER_OPTIONAL_VALUES = [
  "checkoutPath",
  "base",
  "specPath",
  "cycle",
  "assignmentPath",
  "testEdits",
] as const;

// SECTION: Assignment file

/** The governing REQ IDs of the bound spec; a spec that cannot be read or parsed refuses, so no brief or scaffold rests on an unchecked spec. */
const specReqIds = (repositoryRoot: string, specPath: string) => {
  const { reqIds } = readSpec(repositoryRoot, specPath) ?? {};

  if (reqIds === undefined) {
    throw new ToolError(
      1,
      "invalid-input",
      `specPath ${specPath} cannot be read or has blocking defects`
    );
  }

  return reqIds;
};

/** The warning for one loaded assignment: its parse problem, or the scoped REQs that neither it nor a stored row names. */
const assignmentWarnings = (
  assignment: ReturnType<typeof loadAssignment>,
  assignmentPath: string,
  scoped: readonly string[],
  stored: readonly ClaimRow[]
) => {
  if (assignment.reqs === undefined) {
    return [
      `assignmentPath ${assignmentPath} cannot be parsed: ${assignment.problem}`,
    ];
  }

  const omitted = uncoveredReqs(scoped, [
    ...assignment.reqs,
    ...stored.map(({ req }) => req),
  ]);

  return omitted.length > 0 ? [`assignment omits ${omitted.join(", ")}`] : [];
};

const namesReq = (row: ClaimRow, id: string) =>
  uncoveredReqs([id], [row.req]).length === 0;

/** The assignment that `--init-assignment` writes: each stored row of the carry source keeps its ID and claim under its REQ, a scoped REQ that no row names gets a fresh claim numbered above every stored ID, and a row of a REQ that the spec dropped goes under `uncovered`. */
const scaffoldAssignment = (
  reqIds: readonly string[],
  scoped: readonly string[],
  stored: readonly ClaimRow[]
) => {
  let top = 0n;

  for (const { id } of stored) {
    const used = /^A(?<n>\d+)$/u.exec(id)?.groups?.["n"];

    if (used !== undefined && BigInt(used) > top) {
      top = BigInt(used);
    }
  }

  const placed = new Set<ClaimRow>();
  const claims: { id: string; req: string; claim: string }[] = [];

  for (const id of reqIds) {
    const named = stored.filter((row) => namesReq(row, id));

    for (const row of named) {
      if (!placed.has(row)) {
        placed.add(row);
        claims.push({ id: row.id, req: row.req, claim: row.claim });
      }
    }

    if (named.length === 0 && scoped.includes(id)) {
      top += 1n;
      claims.push({
        id: `A${top}`,
        req: id,
        claim: `${id} holds as the bound spec states`,
      });
    }
  }

  const uncovered = stored.flatMap((row) =>
    reqIds.some((id) => namesReq(row, id))
      ? []
      : [
          {
            req: row.req,
            reason: `carried row ${row.id}${row.issue === undefined ? "" : ` (${row.issue})`} names a REQ the bound spec no longer holds`,
          },
        ]
  );

  return { claims, ...(uncovered.length > 0 && { uncovered }) };
};

// SECTION: Verifier lanes

interface LanePlan {
  lanes: readonly Lane[];
  waves: number[][];
  warnings: string[];
}

/** The lanes to render (none for a single brief), their launch waves and warnings; a shared resource refuses. */
const planLanes = (
  assignment: ReturnType<typeof loadAssignment> | undefined,
  limit: number
): LanePlan => {
  const single: LanePlan = { lanes: [], waves: [], warnings: [] };

  if (assignment?.reqs === undefined) {
    return single;
  }

  const parsed = parseLanes(assignment.lanes);

  if (parsed.lanes === undefined) {
    return {
      ...single,
      warnings: [
        `assignment lanes cannot be parsed: ${parsed.problem}; one brief rendered`,
      ],
    };
  }

  const { lanes } = parsed;

  if (lanes.length < 2) {
    return single;
  }

  const shared = sharedResource(lanes);

  if (shared !== null) {
    throw new ToolError(
      1,
      "invalid-input",
      `lanes ${shared.first} and ${shared.second} both name resource ${shared.name}`
    );
  }

  const warnings = laneWarnings(assignment.claimIds, lanes);

  // Serial lanes add orientation cost without parallelism, so a limit of 1 renders one brief.
  if (limit === 1) {
    return {
      ...single,
      warnings: [
        ...warnings,
        "write-concurrency is 1; lanes ignored; one brief rendered",
      ],
    };
  }

  return { lanes, waves: laneWaves(lanes, limit), warnings };
};

/** Tool-derived paths render with `/` so the brief reads the same on every OS. */
const forwardSlash = (value: string) => value.split(path.sep).join("/");

// SECTION: Cycle value and brief record

/** The cycle number a verifier works in; the value names a directory, so only a plain decimal passes. */
const parseCycle = (value: string) => {
  const cycle = Number(value);

  if (!/^[1-9][0-9]*$/u.test(value) || !Number.isSafeInteger(cycle)) {
    throw new ToolError(
      1,
      "invalid-input",
      "cycle must be a positive decimal integer without a leading zero"
    );
  }

  return cycle;
};

/** The latest recorded cycle (0 for none) and whether a `verification-recheck` after its latest verification stays open (step 9); a closing verification ends the re-check. */
const cycleState = (fold: Fold) => {
  const latestCycle = verificationCycles(fold).findLast(
    (entry) => entry.record
  );

  const highest = latestCycle?.cycle ?? 0;
  const opening = integrationRecord(fold)?.seq ?? 0;

  const recheckOpen =
    latestCycle?.record !== undefined &&
    fold.records.some(
      (row) =>
        row.kind === "integrate" &&
        row.data["phase"] === "verification-recheck" &&
        Number(row.data["cycle"]) === highest &&
        row.seq > (latestCycle.record?.seq ?? 0) &&
        !isRecheckClosed(fold, opening, row)
    );

  return { highest, recheckOpen };
};

/** Warns when `cycle` is neither the next cycle nor the latest one while its re-check stays open; a closing verification makes a repeat of the cycle warn again. */
const cycleWarnings = (fold: Fold, cycle: number) => {
  const { highest, recheckOpen } = cycleState(fold);

  return cycle === highest + 1 || (recheckOpen && cycle === highest)
    ? []
    : [`cycle ${cycle} is not the next cycle ${highest + 1}`];
};

const refuseAssignment = (assignmentPath: string): never => {
  throw new ToolError(
    1,
    "invalid-input",
    `assignmentPath must name an existing file in the session: ${assignmentPath}; give a session-relative path`
  );
};

const DEFAULT_SOURCE = {
  checkoutPath: "an open integration",
  base: "an open integration",
  specPath: "a bind record",
  cycle: "an open integration",
} as const;

type DefaultKey = keyof typeof DEFAULT_SOURCE;

/** The verifier values that a call may omit, from the open integration (checkout, base, cycle) and the `bind` record (spec); a value whose record is absent stays undefined. */
const verifierDefaults = (
  ctx: HandlerContext,
  fold: Fold
): Record<DefaultKey, string | undefined> => {
  const opened = integrationRecord(fold);
  const bound: unknown = latest(fold, "bind")?.data["spec"];
  let checkoutPath: string | undefined;

  if (opened) {
    try {
      checkoutPath = forwardSlash(
        containedSessionPath(ctx.session, textValue(opened.data["path"]))
      );
    } catch {
      // A removed or escaping checkout supplies no default.
    }
  }

  const { highest, recheckOpen } = cycleState(fold);

  return {
    checkoutPath,
    base: opened ? currentBase(fold) : undefined,
    specPath: typeof bound === "string" && bound !== "" ? bound : undefined,
    cycle: opened ? String(recheckOpen ? highest : highest + 1) : undefined,
  };
};

/** The call values over their record defaults; a value with neither refuses naming the record that would supply it. */
const verifierValues = (
  given: Partial<Record<DefaultKey, string>>,
  defaults: Record<DefaultKey, string | undefined>
) => {
  const take = (key: DefaultKey) => {
    const value = given[key] ?? defaults[key];

    if (value === undefined) {
      throw new ToolError(
        1,
        "invalid-input",
        `Missing value ${key}; ${valueForm(key)}, and ${DEFAULT_SOURCE[key]} supplies no default`
      );
    }

    return value;
  };

  return {
    checkoutPath: take("checkoutPath"),
    base: take("base"),
    specPath: take("specPath"),
    cycle: take("cycle"),
  };
};

/** The real path where `--init-assignment` writes; it refuses when the file exists or a directory on the way resolves outside the session. */
const scaffoldTarget = (session: string, cycle: string) => {
  const cycleRel = `verification/${cycle}`;

  for (const directory of ["verification", cycleRel]) {
    if (fs.existsSync(path.join(session, directory))) {
      try {
        containedSessionPath(session, directory);
      } catch {
        throw new ToolError(
          1,
          "invalid-input",
          `${directory} resolves outside the session; --init-assignment writes nothing`
        );
      }
    }
  }

  const file = path.join(
    fs.realpathSync(session),
    ...`${cycleRel}/assignment.json`.split("/")
  );

  if (fs.existsSync(file)) {
    throw new ToolError(
      1,
      "invalid-input",
      `${cycleRel}/assignment.json already exists; omit --init-assignment to use it`
    );
  }

  return file;
};

/** The REQs a verification owes and the rows it carries: the spec REQs in the verified scope, the rows of the carry source, and the scope's fallback warning. */
const verifiedCoverage = (
  ctx: HandlerContext,
  fold: Fold,
  specPath: string,
  reqIds: readonly string[]
) => {
  const { reqs, warning } = verifiedReqScope(ctx.session, fold);

  const source = verificationCarrySource(fold, {
    target: integrationRecord(fold) ? "integration" : "other",
    spec: specPath,
  });

  return {
    scoped:
      reqs === undefined ? reqIds : reqIds.filter((id) => reqs.includes(id)),
    stored: source ? storedTable(source.data).rows : [],
    warnings: warning === undefined ? [] : [warning],
  };
};

/** The assignment of one verifier call: the given file, or with `--init-assignment` the scaffold and the file it will write, and the warnings of its coverage; the bound spec is read whenever the assignment parses, so an unreadable spec refuses here. */
const resolveAssignment = (
  ctx: HandlerContext,
  fold: Fold,
  values: { cycle: string; specPath: string },
  assignmentPath: string | undefined
) => {
  const bound = `verification/${values.cycle}/assignment.json`;
  const init = ctx.values["init-assignment"] === true;

  const file =
    assignmentPath === undefined || init
      ? undefined
      : (sessionRegularFile(ctx.session, assignmentPath) ??
        refuseAssignment(assignmentPath));

  if (assignmentPath !== undefined && assignmentPath !== bound) {
    throw new ToolError(
      1,
      "invalid-input",
      `assignmentPath must be ${bound} for cycle ${values.cycle}: ${assignmentPath}`
    );
  }

  const loaded = file === undefined ? undefined : loadAssignment(file);

  const reqIds =
    init || loaded?.reqs !== undefined
      ? specReqIds(ctx.manifest.repositoryRoot, values.specPath)
      : undefined;

  // NOTE: the spec is unread only when no file parsed, so a loaded assignment here reports its parse problem.
  if (reqIds === undefined) {
    return {
      assignment: loaded,
      assignmentFile: file,
      warnings: loaded ? assignmentWarnings(loaded, bound, [], []) : [],
    };
  }

  const { scoped, stored, warnings } = verifiedCoverage(
    ctx,
    fold,
    values.specPath,
    reqIds
  );

  if (!init) {
    return {
      assignment: loaded,
      assignmentFile: file,
      warnings: loaded
        ? [...warnings, ...assignmentWarnings(loaded, bound, scoped, stored)]
        : warnings,
    };
  }

  const scaffold = scaffoldAssignment(reqIds, scoped, stored);
  const scaffoldFile = scaffoldTarget(ctx.session, values.cycle);

  return {
    assignment: readAssignment(Buffer.from(JSON.stringify(scaffold))),
    assignmentFile: scaffoldFile,
    warnings,
    scaffold,
    scaffoldFile,
  };
};

export const renderVerifierBrief = async (ctx: HandlerContext) => {
  const {
    assignmentPath,
    testEdits = false,
    focus,
    ...given
  } = validateValues(
    readJsonPayload(ctx, {
      positional: "values",
      inlineFlag: "json",
      label: "verifier values",
    }),
    VERIFIER_REQUIRED_VALUES,
    VERIFIER_OPTIONAL_VALUES
  );

  const fold = foldLedger(ctx.session);

  const values = {
    ...verifierValues(given, verifierDefaults(ctx, fold)),
    focus,
  };

  const cycle = parseCycle(values.cycle);
  const templates = path.join(ctx.deps.skillRoot, "references", "templates");
  const evidenceDir = path.join(ctx.session, "verification");
  const cycleDir = path.join(evidenceDir, values.cycle);
  const cycleRel = `verification/${values.cycle}`;

  // Every refusal runs before the first write, so a refusal leaves the session untouched.
  const {
    assignment,
    assignmentFile,
    warnings: assignmentNotes,
    scaffold,
    scaffoldFile,
  } = resolveAssignment(ctx, fold, values, assignmentPath);

  // An invalid config refuses here, before the lane directories, briefs and launches.
  const resolved = resolveHost(ctx);
  const limit = resolveWriteConcurrency(ctx.deps.skillRoot);
  const { lanes, waves, warnings: planWarnings } = planLanes(assignment, limit);

  // One slot set per brief: a lane owns its own directory, ID base and focus.
  const briefSlots =
    lanes.length === 0
      ? [
          {
            evidenceDir,
            cycleDir,
            cycleRel,
            idBase: "1",
            focus: values.focus,
            testEdits,
          },
        ]
      : lanes.map((lane, index) => {
          const number = index + 1;
          const laneDir = path.join(cycleDir, `lane-${number}`);

          return {
            evidenceDir: laneDir,
            cycleDir: laneDir,
            cycleRel: `${cycleRel}/lane-${number}`,
            idBase: `${number}01`,
            focus: laneFocus(values.focus, number, lanes.length, lane),
            // NOTE: the call value is a ceiling; a lane edits tests only when the call and the lane both allow it.
            testEdits: testEdits && lane.testEdits,
          };
        });

  const template = fs.readFileSync(
    path.join(templates, "verifier-brief.md"),
    "utf-8"
  );

  const dispatchRules = dispatchRulesFor(ctx, "verifier", resolved);

  const texts = briefSlots.map((slot) => {
    const withRules = selectBlock(
      template,
      "dispatch-rules",
      dispatchRules !== ""
    );

    const scoped = selectBlock(
      selectBlock(withRules, "testEdits", slot.testEdits),
      "no-testEdits",
      !slot.testEdits
    );

    const text = fillSlots("verifier", scoped, {
      ...values,
      focus: slot.focus,
      assignment:
        assignmentFile === undefined
          ? "none"
          : `\`${forwardSlash(assignmentFile)}\``,
      evidenceDir: forwardSlash(slot.evidenceDir),
      cycleDir: forwardSlash(slot.cycleDir),
      cycleRel: slot.cycleRel,
      idBase: slot.idBase,
      // Session-relative like `evidence` and `claims.json` paths; the check run stores its evidence here.
      checkEvidenceDir: ".state/evidence",
      dispatchRules,
      quality: briefQuality(ctx.deps.skillRoot, "verifier", {
        testEdits: slot.testEdits,
      }),
    });

    assertFilled("verifier", text);

    return text;
  });

  const warnings = [
    ...assignmentNotes,
    ...planWarnings,
    ...cycleWarnings(fold, cycle),
  ];

  const directory = prepareBriefDirectory(ctx.session);

  for (const slot of briefSlots) {
    fs.mkdirSync(slot.cycleDir, { recursive: true });
  }

  // NOTE: `wx` keeps a file that appeared since the check; the scaffold is the only write before the briefs.
  if (scaffold !== undefined && scaffoldFile !== undefined) {
    fs.writeFileSync(scaffoldFile, `${JSON.stringify(scaffold, null, 2)}\n`, {
      flag: "wx",
    });
  }

  const [firstText = "", ...laterTexts] = texts;

  const published = publishUtilityBrief(
    ctx,
    directory,
    "verifier",
    "utility",
    firstText,
    { evidenceDir },
    resolved,
    warnings,
    lanes.length > 0
      ? `; ${lanes.length} lane briefs in ${waves.length} wave${waves.length === 1 ? "" : "s"}`
      : ""
  );

  const files = [published.value.briefPath];

  for (const text of laterTexts) {
    const file = nextBriefPath(directory, "verifier");
    fs.writeFileSync(file, text);
    ctx.deps.launch?.("utility", file);
    files.push(file);
  }

  // The record follows the writes: a failed append keeps the briefs, which then miss the cycle metrics.
  const names = files.map((file) => path.basename(file));

  await appendRecord(
    ctx.session,
    {
      kind: "integrate",
      by: "tool",
      key: `verification-brief:${cycle}:${names[0]}`,
      data: {
        phase: "verification-brief",
        cycle,
        briefs: names.map((name) => `.state/briefs/${name}`),
      },
    },
    ctx.deps
  );

  if (lanes.length === 0) {
    return published;
  }

  return {
    ...published,
    value: {
      ...published.value,
      lanes: briefSlots.map((slot, index) => ({
        lane: index + 1,
        briefPath: files[index],
        bytes: Buffer.byteLength(texts[index] ?? ""),
        evidenceDir: slot.evidenceDir,
      })),
      waves,
    },
  };
};
