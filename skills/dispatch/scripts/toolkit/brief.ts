import fs from "node:fs";
import path from "node:path";

import { statePath } from "../lib/session-paths.ts";
import { ToolError } from "../lib/tool-error.ts";
import { artifactKind, contextMapOf } from "./artifacts.ts";
import {
  briefQuality,
  frictionRequest,
  publishBrief,
  renderBriefTemplate,
  resolveHost,
} from "./brief-shared.ts";
import {
  canonical,
  readRepositoryFile,
  repositoryEntry,
} from "./contained-path.ts";
import { mapEntries, parseContextMap } from "./domain/context.ts";
import { specRefs } from "./domain/ids.ts";
import {
  outline,
  sectionText,
  structuralLines,
} from "./domain/markdown-structure.ts";
import { planPathKey } from "./domain/plan-paths.ts";
import { taskParts, writerPlanContext } from "./domain/plan-views.ts";
import { safeRelativePath } from "./domain/relative-path.ts";
import { safeText } from "./domain/sanitize.ts";
import { SPEC_HEADINGS } from "./domain/spec.ts";
import type { ParsedPlan, PlanTask } from "./domain/types.ts";
import { gate, recordedLevel, requireGate } from "./gates.ts";
import type { HandlerContext } from "./handler.ts";
import { phasesOf } from "./host-config.ts";
import { integrationCheckout } from "./integration-state.ts";
import { withLedger } from "./ledger-append.ts";
import { currentSnapshot } from "./ledger.ts";
import { lintClean, lintSource } from "./lint.ts";
import { present, textValue } from "./narrow.ts";
import { capSummary, refuse } from "./output.ts";
import { plannedBrief, requirePlan } from "./plan-view.ts";
import { binding, rowsOf } from "./records.ts";
import type { Fold } from "./records.ts";
import { sensitiveScan } from "./review-lookups.ts";
import { openArtifactReview } from "./review-resume.ts";
import { sessionScope } from "./session-scope.ts";
import { baselineIncomplete } from "./status.ts";
import {
  effectiveTier,
  openLaunch,
  writerBriefFile,
  writerReportFile,
} from "./writer-state.ts";
import { create } from "./writers.ts";

/** In bytes; a scoped read of a smaller spec saves less than its section lookups cost. */
export const WHOLE_SPEC_MAX_BYTES = 16_384;

const citedSpecIds = (...taskText: string[]) =>
  [...new Set(specRefs(taskText.join("\n")))].toSorted((a, b) =>
    a.localeCompare(b, "en", { numeric: true })
  );

const specScope = (ids: readonly string[]) =>
  ids.length === 0
    ? "read it whole"
    : `read its \`${SPEC_HEADINGS.constraints}\`, \`${SPEC_HEADINGS.nonGoals}\` and the sections of ${ids.join(", ")}; read it whole when the change reaches behaviour another REQ or DEC governs`;

const writerChecks = ({ checks, integrationOnly = [] }: ParsedPlan) => {
  const own = checks
    .filter((command) => !integrationOnly.includes(command))
    .map((command) => `- \`${command}\``)
    .join("\n");

  const host = integrationOnly.map((command) => `\`${command}\``).join(", ");

  return host === ""
    ? own
    : `${own || "You own no plan check."}\n\nRun by the host after integration: ${host}.`;
};

const specExcerpts = (spec: string, ids: readonly string[]) => {
  const blocks = outline(structuralLines(spec)).filter(
    ({ level }) => level === 3
  );

  const sections = ids.flatMap((id) => {
    const names = new RegExp(String.raw`^${id}\b`, "u");
    const block = blocks.find(({ title }) => names.test(title));

    return block ? [sectionText(block)] : [];
  });

  return sections.length === 0
    ? ""
    : `${[
        "## Spec excerpts",
        "These quote in full the spec sections of the IDs that this task cites, so you need not open them.",
        ...sections,
      ].join("\n\n")}\n\n`;
};

const scopeMapEntries = (
  planFile: string,
  task: PlanTask,
  root: string,
  session: string
) => {
  const map =
    artifactKind(planFile) === "plan"
      ? readRepositoryFile(root, contextMapOf(planFile))
      : null;

  if (map === null) {
    return "";
  }

  const owned = [...task.paths, ...task.overlaps.map((lap) => lap.path)].map(
    (file) => planPathKey(file.replace(/\/$/u, ""))
  );

  // A bare file name also names an owned path by its base name.
  const names = new Set(owned.map((file) => path.posix.basename(file)));

  const parsed = parseContextMap(map, (at) => readRepositoryFile(root, at));

  const matched = mapEntries(parsed).filter((entry) =>
    entry.refs.some(
      (ref) =>
        (ref.plainUnlessExists && names.has(planPathKey(ref.path))) ||
        owned.some((file) => `${planPathKey(ref.path)}/`.startsWith(`${file}/`))
    )
  );

  if (matched.length === 0) {
    return "";
  }

  const scope = sessionScope(root, session);

  // A symbol such as `process.env` matches the sensitive names, so only an existing path counts.
  const pathsOf = (entry: (typeof matched)[number]) =>
    entry.refs
      .filter(
        (ref) =>
          !ref.plainUnlessExists ||
          repositoryEntry(root, ref.path) !== undefined
      )
      .map((ref) => ref.path);

  const sensitive = new Set(
    sensitiveScan(
      root,
      matched.flatMap(pathsOf).filter(safeRelativePath),
      scope
    ).flagged
  );

  const kept = matched.filter((entry) =>
    pathsOf(entry).every(
      (cited) =>
        safeRelativePath(cited) &&
        !scope.inSessions(cited) &&
        !sensitive.has(cited)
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

/** `worktree create --brief` runs these before it creates anything. */
const writerBriefGates = (fold: Fold, ctx: HandlerContext, task: string) => {
  const bound = binding(fold);
  const planFile = bound?.plan;
  const snapshot = currentSnapshot(ctx.manifest.repositoryRoot, bound);
  requireGate(gate(fold, snapshot.hashes, phasesOf(ctx.config)["plan-review"]));

  const source = snapshot.bytes.plan;

  if (
    !bound ||
    planFile === undefined ||
    source === null ||
    source === undefined ||
    (snapshot.bytes.spec ?? null) === null
  ) {
    throw new ToolError("lint-errors", "Bound spec and plan must be readable");
  }

  const plan = requirePlan(source);

  const { repositoryRoot } = ctx.manifest;

  // The caller checkout, never the integration worktree: landed tasks move the lines that the plan cites.
  const lintWarnings = lintClean(
    lintSource("plan", source, { repositoryRoot, binding: bound })
  );

  const selected = plannedBrief(plan, task);

  return {
    bound,
    planFile,
    snapshot,
    plan,
    selected,
    lintWarnings,
  };
};

const resolveWriterHost = (ctx: HandlerContext, task: string, tier: string) => {
  const resolved = resolveHost(ctx);

  if (tier === "utility" && resolved.utility === undefined) {
    throw new ToolError(
      "config-invalid",
      `${task} declares Tier: utility, but the host config has no utility entry for this platform`
    );
  }

  return resolved;
};

const renderWriterBrief = async (ctx: HandlerContext, reserve: number) => {
  const task = present(ctx.args[0], "the task ID argument");

  const gated = await withLedger(ctx.session, ctx.deps, async (tx) => {
    const gates = writerBriefGates(tx.fold, ctx, task);

    const launch = openLaunch(tx.fold, task);
    await ctx.deps.hook?.("brief:after-gate");
    const level = recordedLevel(tx.fold);

    return { ...gates, launch, level, postFold: tx.fold };
  });

  const {
    bound,
    planFile,
    snapshot,
    launch,
    plan,
    selected,
    lintWarnings,
    level,
    postFold,
  } = gated;

  // An invalid config refuses here, before the first brief write or launch.
  const tier = effectiveTier(postFold, task, selected.task.tier);
  const resolved = resolveWriterHost(ctx, task, tier);
  const { section, criteria } = taskParts(selected);

  const worktree = path.resolve(ctx.session, launch.record.data.path);

  const reportPath = writerReportFile(ctx.session, task, launch.launch);

  const specPath = path.resolve(ctx.manifest.repositoryRoot, bound.spec);

  // A smaller spec is read whole, so it gets no scoped IDs and no excerpts.
  const specIds =
    fs.statSync(specPath).size > WHOLE_SPEC_MAX_BYTES
      ? citedSpecIds(section, criteria)
      : [];

  // One folder per launch, made here so that a shell redirect into it works.
  const scratchDir = statePath(
    ctx.session,
    "scratch",
    `${task}-${launch.launch}`
  );

  fs.mkdirSync(scratchDir, { recursive: true });

  const slots = {
    task,
    worktree,
    specPath,
    specHash: textValue(snapshot.hashes.spec),
    planPath: path.resolve(ctx.manifest.repositoryRoot, planFile),
    planHash: textValue(snapshot.hashes.plan),
    design:
      bound.design === undefined
        ? ""
        : `Governing design: \`${path.resolve(
            ctx.manifest.repositoryRoot,
            bound.design
          )}\` (governed hash ${snapshot.hashes.design}).`,
    shared: writerPlanContext(plan, selected.task.id),
    section,
    criteria,
    specScope: specScope(specIds),
    excerpts: [
      specExcerpts(textValue(snapshot.bytes.spec), specIds),
      scopeMapEntries(
        planFile,
        selected.task,
        canonical(ctx.manifest.repositoryRoot),
        ctx.session
      ),
    ].join(""),
    quality: briefQuality(ctx.deps.skillRoot, "writer"),
    reportPath,
    friction: frictionRequest(ctx, "; and "),
    scratchDir,
    contracts: writerChecks(plan),
  };

  const text = renderBriefTemplate(ctx.deps.skillRoot, "writer", { slots });

  const published = publishBrief(ctx, {
    file: writerBriefFile(ctx.session, task, launch.launch),
    title: `${task} launch ${launch.launch}`,
    role: "writer",
    text,
    resolved,
    launch: tier === "utility" ? resolved.launch : resolved.codingLaunch(level),
    lintWarnings,
    reserve,
  });

  const { briefPath, ...value } = published.value;

  return {
    ...published,
    value: { briefPath, task, launch: launch.launch, tier, ...value },
    postFold,
  };
};

export const renderBrief = async (ctx: HandlerContext) =>
  await renderWriterBrief(ctx, 0);

export const createWorktree = async (ctx: HandlerContext) => {
  const created = await create(ctx, async (fold, task) => {
    const firstLaunch = rowsOf(fold, "writer", "launched").length === 0;

    // Only the first launch waits, so a plan edit during implementation never traps a relaunch or a later task.
    const review = firstLaunch ? openArtifactReview(ctx, fold, "plan") : null;

    if (review) {
      refuse(
        "plan-review-open",
        `Plan review is open (${review.reason}); settle the step that status show --resume names, then rerun worktree create ${task}.`
      );
    }

    const brief =
      ctx.values["brief"] === true ? writerBriefGates(fold, ctx, task) : null;

    if (firstLaunch) {
      const opened = integrationCheckout(ctx.session, fold);
      const cwd = opened !== null && fs.existsSync(opened) ? opened : null;

      if (await baselineIncomplete(ctx, fold, cwd)) {
        refuse(
          "baseline-pending",
          `Baseline check is pending or stale; run check run, then rerun worktree create ${task}.`
        );
      }
    }

    if (!brief) {
      return;
    }

    // An invalid host config or a missing utility entry refuses here, before the worktree or launch record exists.
    resolveWriterHost(
      ctx,
      task,
      textValue(
        ctx.values["tier"] ??
          effectiveTier(fold, task, brief.selected.task.tier)
      )
    );
  });

  if (ctx.values["brief"] !== true) {
    return created;
  }

  const { value } = created;
  const tail = `; worktree ${value.path}`;

  const rendered = await renderWriterBrief(ctx, Buffer.byteLength(tail));

  const { lintWarnings, ...brief } = rendered.value;

  return {
    ...rendered,
    value: {
      ...value,
      briefPath: brief.briefPath,
      brief,
      ...(lintWarnings && { lintWarnings }),
    },
    summary: capSummary(`${rendered.summary}${tail}`),
  };
};
