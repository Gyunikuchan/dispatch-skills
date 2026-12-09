import fs from "node:fs";
import path from "node:path";

import { isRecord } from "../lib/json.ts";
import type { Level } from "../lib/level.ts";
import { DEFAULT_LEVEL, isLevel } from "../lib/level.ts";
import { normalizePlatform } from "../lib/platform-registry.ts";
import { hostOsOf } from "../lib/platform.ts";
import { resolveLevel, resolveSubagent } from "../policy/roster.ts";
import {
  briefQuality,
  briefSummary,
  launchValues,
  prepareBriefDirectory,
  resolveHost,
  warningCount,
  writeBrief,
  templatesDir,
} from "./brief-shared.ts";
import {
  parsePlan,
  selectTaskBrief,
  taskParts,
  writerPlanContext,
} from "./domain/plan.ts";
import type { ParsedPlan } from "./domain/types.ts";
import type { HandlerContext } from "./handler.ts";
import type { readHostConfig } from "./host-config.ts";
import { currentSnapshot, gate, selectedLevel, withLedger } from "./ledger.ts";
import { isCodingTable, present, textValue } from "./narrow.ts";
import { capSummary, summaryWithItems, ToolError } from "./output.ts";
import { checks } from "./plan-view.ts";
import type { Fold } from "./records.ts";
import { latest } from "./records.ts";
import {
  RED_EXIT_EXT,
  redCriteria,
  redLogDir as redLogDirOf,
  writerReportFile,
} from "./red.ts";
import { fillSlots } from "./template-blocks.ts";
import { create, launches, writerBriefFile } from "./writers.ts";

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
  String.raw`fs.writeFileSync(path.join(data.logDir,data.criterion+'${RED_EXIT_EXT}'),JSON.stringify({status:result.status??null,signal:result.signal??null,error:result.error?String(result.error.message??result.error):null})+'\n');`,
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

// oxlint-disable-next-line eslint/complexity -- red-capture branches per unsafe test path and placeholder expansion.
const renderRedCapture = (
  plan: ParsedPlan,
  task: string,
  worktree: string,
  redLogDir: string,
  hostOs: NodeJS.Platform
) => {
  const lines: string[] = [];
  const capturePath = path.join(redLogDir, "capture.cjs");
  let written = false;

  for (const criterion of redCriteria(plan, task)) {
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

/** The launch-independent gates of `brief render`; `worktree create --brief` runs them before it creates anything. */
const writerBriefGates = (fold: Fold, ctx: HandlerContext, task: string) => {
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
      const recorded = selectedLevel(tx.fold);
      const level = isLevel(recorded) ? recorded : DEFAULT_LEVEL;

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

  const reportPath = writerReportFile(ctx.session, task, launch.launch);
  const redLogDir = redLogDirOf(ctx.session, task, launch.launch);

  const templates = templatesDir(ctx.deps.skillRoot);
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
      parsed.plan,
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

  // NOTE: no assert, since authored plan text may quote `{{slot}}` or link syntax that renderTemplate refuses.
  const text = fillSlots(
    "writer",
    fs.readFileSync(path.join(templates, "writer-brief.md"), "utf-8"),
    slots
  );

  prepareBriefDirectory(ctx.session);
  const file = writerBriefFile(ctx.session, task, launch.launch);
  writeBrief(ctx, file, "writer", text);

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
