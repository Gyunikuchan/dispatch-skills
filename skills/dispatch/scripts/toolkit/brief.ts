import fs from "node:fs";
import path from "node:path";

import { isRecord } from "../lib/json.ts";
import type { Level } from "../lib/level.ts";
import { DEFAULT_LEVEL, isLevel } from "../lib/level.ts";
import { normalizePlatform } from "../lib/platform-registry.ts";
import { statePath } from "../lib/session-paths.ts";
import { resolveLevel, resolveSubagent } from "../policy/roster.ts";
import {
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
import { toPosixPath } from "./domain/relative-path.ts";
import type { HandlerContext } from "./handler.ts";
import type { readHostConfig } from "./host-config.ts";
import { currentSnapshot, gate, selectedLevel, withLedger } from "./ledger.ts";
import { isCodingTable, present, textValue } from "./narrow.ts";
import { capSummary, summaryWithItems, ToolError } from "./output.ts";
import { checks } from "./plan-view.ts";
import type { Fold } from "./records.ts";
import { latest } from "./records.ts";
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

/** One writer launch's report file, which `brief render` names for the writer. */
const writerReportFile = (
  session: string,
  task: string,
  launch: number | undefined
) => statePath(session, "briefs", `${task}-${launch}.report.md`);

const SPEC_ID = /\b(?:REQ|DEC)-\d+\b/gu;

/** A governing spec of at most this many file bytes is read whole, because a scoped read of a small spec saves less than its section lookups cost. */
export const WHOLE_SPEC_MAX_BYTES = 16_384;

/** How the writer reads the spec: whole when its file is at most `WHOLE_SPEC_MAX_BYTES` or the task cites no REQ or DEC ID, else its constraints, non-goals and the sections of the cited IDs. */
export const specScope = (specBytes: number, ...taskText: string[]) => {
  const ids = [...new Set(taskText.join("\n").match(SPEC_ID))].toSorted(
    (a, b) => a.localeCompare(b, "en", { numeric: true })
  );

  return specBytes <= WHOLE_SPEC_MAX_BYTES || ids.length === 0
    ? "read it whole"
    : `read its \`## Constraints\`, \`## Non-goals\` and the sections of ${ids.join(", ")}; read it whole when the change reaches behaviour another REQ or DEC governs`;
};

/** The launch-independent gates of `brief render`; `worktree create --brief` runs them before it creates anything. */
const writerBriefGates = (fold: Fold, ctx: HandlerContext, task: string) => {
  const bind = latest(fold, "bind");
  const snapshot = currentSnapshot(ctx.manifest.repositoryRoot, bind);
  const decision = gate(fold, snapshot.hashes, ctx.phases["plan-review"]);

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

  const gated = await withLedger(ctx.session, ctx.deps, async (tx) => {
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
  });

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

  const templates = templatesDir(ctx.deps.skillRoot);

  const specPath = path.resolve(
    ctx.manifest.repositoryRoot,
    textValue(bind.data["spec"])
  );

  const slots = {
    task,
    worktree,
    specPath,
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
    specScope: specScope(fs.statSync(specPath).size, section, criteria),
    qualityBarPath: toPosixPath(path.join(templates, "quality-bar.md")),
    reportPath,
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
