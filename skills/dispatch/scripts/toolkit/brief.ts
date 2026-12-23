import fs from "node:fs";
import path from "node:path";

import { isRecord } from "../lib/json.ts";
import { DEFAULT_LEVEL, isLevel } from "../lib/level.ts";
import { statePath } from "../lib/session-paths.ts";
import {
  briefQuality,
  briefSummary,
  codingLaunchValues,
  frictionRequest,
  prepareBriefDirectory,
  resolveHost,
  warningCount,
  writeBrief,
  templatesDir,
} from "./brief-shared.ts";
import { readRepositoryFile } from "./contained-path.ts";
import { mapEntries } from "./domain/context.ts";
import {
  headingSlug,
  sectionOf,
  structuralLines,
} from "./domain/markdown-structure.ts";
import { planPathKey } from "./domain/plan-lint.ts";
import {
  parsePlan,
  selectTaskBrief,
  taskParts,
  writerPlanContext,
} from "./domain/plan.ts";
import { safeRelativePath } from "./domain/relative-path.ts";
import type { PlanTask } from "./domain/types.ts";
import type { HandlerContext } from "./handler.ts";
import { currentSnapshot, gate, selectedLevel, withLedger } from "./ledger.ts";
import { assertLintClean } from "./lint.ts";
import { textValue } from "./narrow.ts";
import { capSummary, summaryWithItems, ToolError } from "./output.ts";
import type { Fold } from "./records.ts";
import { latest } from "./records.ts";
import { packetScope, safeText, sensitiveScan } from "./review-packet.ts";
import { canonical } from "./review-state.ts";
import { fillSlots } from "./template-blocks.ts";
import {
  create,
  effectiveTier,
  launches,
  writerBriefFile,
  writerReportFile,
} from "./writers.ts";

const SPEC_ID = /\b(?:REQ|DEC)-\d+\b/gu;

/** A governing spec of at most this many file bytes is read whole, because a scoped read of a small spec saves less than its section lookups cost. */
export const WHOLE_SPEC_MAX_BYTES = 16_384;

/** The REQ and DEC IDs that the texts cite, once each, in numeric order. */
const citedSpecIds = (...taskText: string[]) =>
  [...new Set(taskText.join("\n").match(SPEC_ID))].toSorted((a, b) =>
    a.localeCompare(b, "en", { numeric: true })
  );

/** How the writer reads the spec: whole when its file is at most `WHOLE_SPEC_MAX_BYTES` or the task cites no REQ or DEC ID, else its constraints, non-goals and the sections of the cited IDs. */
export const specScope = (specBytes: number, ...taskText: string[]) => {
  const ids = citedSpecIds(...taskText);

  return specBytes <= WHOLE_SPEC_MAX_BYTES || ids.length === 0
    ? "read it whole"
    : `read its \`## Constraints\`, \`## Non-goals\` and the sections of ${ids.join(", ")}; read it whole when the change reaches behaviour another REQ or DEC governs`;
};

const SPEC_ID_HEADING = /^###\s+(?<id>(?:REQ|DEC)-\d+)\b/u;

/** The brief block that quotes the whole spec section of each cited ID; empty when no ID has a section. */
const specExcerpts = (spec: string, ids: readonly string[]) => {
  const lines = structuralLines(spec);

  const sections = ids.flatMap((id) => {
    const heading = lines.find(
      (line) => SPEC_ID_HEADING.exec(line.text)?.groups?.["id"] === id
    );

    const section =
      heading &&
      sectionOf(spec, headingSlug(heading.text.replace(/^###\s/u, "")), 3);

    return typeof section === "string" ? [section] : [];
  });

  return sections.length === 0
    ? ""
    : `${[
        "## Spec excerpts",
        "These quote in full the spec sections of the IDs that this task cites, so you need not open them.",
        ...sections,
      ].join("\n\n")}\n\n`;
};

/** The brief block that quotes each map entry that cites a changed or overlapped path of the task; an entry with a sensitive, unsafe or session-folder citation is only counted. */
const scopeMapEntries = (
  map: string,
  task: PlanTask,
  root: string,
  session: string
) => {
  const owned = [...task.paths, ...task.overlaps.map((lap) => lap.path)].map(
    (file) => planPathKey(file.replace(/\/$/u, ""))
  );

  const matched = mapEntries(map).filter((entry) =>
    entry.refs.some((ref) =>
      owned.some((file) => `${planPathKey(ref.path)}/`.startsWith(`${file}/`))
    )
  );

  if (matched.length === 0) {
    return "";
  }

  const scope = packetScope(root, session);

  // NOTE: `sensitiveScan` skips session paths without a report, so `inSessions` screens them.
  const sensitive = new Set(
    sensitiveScan(
      root,
      matched
        .flatMap((entry) => entry.refs.map((ref) => ref.path))
        .filter(safeRelativePath),
      scope,
      new Set()
    ).excludes
  );

  const kept = matched.filter((entry) =>
    entry.refs.every(
      (ref) =>
        safeRelativePath(ref.path) &&
        !scope.inSessions(ref.path) &&
        !sensitive.has(ref.path)
    )
  );

  const omitted = matched.length - kept.length;

  const note = `These are pre-change locators from the plan's map, claims to verify at source.${
    omitted > 0
      ? ` Entries left out for a sensitive, unsafe or session-folder path: ${omitted}.`
      : ""
  }`;

  const body = kept.flatMap((entry, index) => [
    ...(entry.section === kept[index - 1]?.section
      ? []
      : ["", `### ${entry.section}`]),
    safeText(entry.text),
  ]);

  return `${["## Scope map entries", "", note, ...body].join("\n")}\n\n`;
};

/** The added blocks of the writer brief: cited spec sections of a spec too large to read whole, then matching entries of the map beside the bound plan. */
const addedContext = ({
  root,
  session,
  planFile,
  spec,
  specBytes,
  task,
  taskText,
}: {
  root: string;
  session: string;
  planFile: string;
  spec: string;
  specBytes: number;
  task: PlanTask;
  taskText: string[];
}) => {
  const map = planFile.endsWith(".plan.md")
    ? readRepositoryFile(root, planFile.replace(/\.md$/u, ".context.md"))
    : null;

  return [
    specBytes > WHOLE_SPEC_MAX_BYTES
      ? specExcerpts(spec, citedSpecIds(...taskText))
      : "",
    map === null ? "" : scopeMapEntries(map, task, canonical(root), session),
  ].join("");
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

  const { repositoryRoot } = ctx.manifest;

  // The caller checkout, never the integration worktree: landed tasks move the lines that the plan cites.
  const lintWarnings = assertLintClean(
    path.resolve(repositoryRoot, textValue(bind.data["plan"])),
    { repositoryRoot, fold, bind }
  );

  const selected = selectTaskBrief(parsed.plan, task);

  if (!selected) {
    throw new ToolError(1, "invalid-input", `Unknown task ${task}`);
  }

  return { bind, snapshot, source, parsed, selected, lintWarnings };
};

/** Resolves the host and refuses a `utility` launch when the host has no utility entry, so no worktree, launch record or brief exists for a launch that cannot resolve. */
const resolveWriterHost = (ctx: HandlerContext, task: string, tier: string) => {
  const resolved = resolveHost(ctx);

  if (tier === "utility" && resolved.utility === undefined) {
    throw new ToolError(
      2,
      "config-invalid",
      `${task} declares Tier: utility, but the host config has no utility entry for this platform`
    );
  }

  return resolved;
};

/** `reserve` leaves summary room for text the caller appends. */
const renderWriterBrief = async (ctx: HandlerContext, reserve: number) => {
  const [task] = ctx.args;

  if (ctx.args.length !== 1 || task === undefined) {
    throw new ToolError(1, "invalid-input", "One task ID is required");
  }

  const gated = await withLedger(ctx.session, ctx.deps, async (tx) => {
    const { bind, snapshot, source, parsed, selected, lintWarnings } =
      writerBriefGates(tx.fold, ctx, task);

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
      lintWarnings,
      level,
      postFold: tx.fold,
    };
  });

  const {
    bind,
    snapshot,
    launch,
    source,
    parsed,
    selected,
    lintWarnings,
    level,
    postFold,
  } = gated;

  // An invalid config refuses here, before the first brief write or launch.
  const tier = effectiveTier(postFold, task, selected.task.tier);
  const resolved = resolveWriterHost(ctx, task, tier);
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

  const specBytes = fs.statSync(specPath).size;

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
    specScope: specScope(specBytes, section, criteria),
    excerpts: addedContext({
      root: ctx.manifest.repositoryRoot,
      session: ctx.session,
      planFile: textValue(bind.data["plan"]),
      spec: textValue(snapshot.bytes.spec),
      specBytes,
      task: selected.task,
      taskText: [section, criteria],
    }),
    quality: briefQuality(ctx.deps.skillRoot, "writer"),
    reportPath,
    friction: frictionRequest(ctx, "; and "),
    scratchDir: statePath(ctx.session, "scratch"),
    contracts: parsed.plan.checks
      .map((command) => `- \`${command}\``)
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

  const writerValues =
    tier === "utility"
      ? resolved.launch
      : codingLaunchValues(resolved.config, resolved.host, level);

  const { warnings } = resolved;

  const value = {
    path: file,
    task,
    launch: launch.launch,
    tier,
    bytes: Buffer.byteLength(text),
    ...writerValues,
    ...(warnings.length > 0 && { warnings }),
    ...(lintWarnings.length > 0 && { lintWarnings }),
  };

  const notices = [...warnings, ...lintWarnings];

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
        )}${warningCount(notices)}`,
        notices,
        reserve
      )
    ),
    postFold,
  };
};

export const renderBrief = async (ctx: HandlerContext) =>
  await renderWriterBrief(ctx, 0);

/** `worktree create`, plus the writer brief when `--brief` is set; the brief gates and host config run before any worktree or record. */
export const createWorktree = async (ctx: HandlerContext) => {
  const created = await create(ctx, (fold, task) => {
    const { selected } = writerBriefGates(fold, ctx, task);

    // An invalid host config or a missing utility entry refuses here, before the worktree or launch record exists.
    resolveWriterHost(
      ctx,
      task,
      effectiveTier(fold, task, selected.task.tier, ctx.values["tier"])
    );
  });

  if (ctx.values["brief"] !== true) {
    return created;
  }

  const value = isRecord(created.value) ? created.value : {};
  const tail = `; worktree ${textValue(value["path"])}`;

  const rendered = await renderWriterBrief(
    { ...ctx, args: [textValue(ctx.args[0])] },
    Buffer.byteLength(tail)
  );

  const { lintWarnings, ...brief } = rendered.value;

  return {
    ...rendered,
    value: {
      ...value,
      briefPath: brief.path,
      brief,
      ...(lintWarnings && { lintWarnings }),
    },
    summary: capSummary(`${rendered.summary}${tail}`),
  };
};
