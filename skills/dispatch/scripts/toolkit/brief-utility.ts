import fs from "node:fs";
import path from "node:path";

import { resolveWriteConcurrency } from "../lib/config.ts";
import { statePath } from "../lib/session-paths.ts";
import {
  briefQuality,
  dispatchRulesFor,
  prepareBriefDirectory,
  publishUtilityBrief,
  resolveHost,
  validateValues,
  templatesDir,
  writeBrief,
} from "./brief-shared.ts";
import {
  appendCleanupCheckpoint,
  cleanupLanes,
  integrationDelta,
  refuseNonCleanupPaths,
} from "./cleanup-checkpoint.ts";
import {
  currentReports,
  launchWave,
  noLaneManifest,
  writeLaneManifest,
} from "./cleanup-lanes.ts";
import type { LaneLaunch } from "./cleanup-lanes.ts";
import {
  DEFAULT_MAP_BUDGET,
  DEFAULT_RESEARCH_REPLY_LIMIT,
  MAP_HARD_LIMIT,
} from "./domain/context.ts";
import { toPosixPath } from "./domain/relative-path.ts";
import {
  cleanupRequiredPaths,
  cleanupScope,
  isDocPath,
  testTouchedPaths,
} from "./evidence.ts";
import { changedPaths, git } from "./git.ts";
import type { HandlerContext } from "./handler.ts";
import { readJsonPayload } from "./input.ts";
import { foldLedger } from "./ledger.ts";
import { present, textValue } from "./narrow.ts";
import { capSummary, summaryWithItems } from "./output.ts";
import { loadPlan } from "./plan-view.ts";
import { latest } from "./records.ts";
import { nextBriefPath, renderTemplate } from "./template-blocks.ts";

/** The Dispatch CLI that rendered a brief, which verifier and explorer agents run for lint; `node` accepts the forward-slash form in PowerShell and POSIX shells alike. */
export const cliPathFor = (skillRoot: string) =>
  toPosixPath(path.join(skillRoot, "scripts", "dispatch.ts"));

/** Which explorer render a values object selects: `outputPath` selects a map, and a `.spec.context.md` map has no spec to scope against. */
const explorerRender = (values: { outputPath?: string }) =>
  ({
    kind:
      values.outputPath !== undefined && values.outputPath !== ""
        ? "map"
        : "research",
    preSpec: values.outputPath?.endsWith(".spec.context.md") ?? false,
  }) as const;

const explorerBlocks = (
  render: ReturnType<typeof explorerRender>,
  solo: boolean
) =>
  [
    [String.raw`kind:\s*map`, render.kind === "map"],
    [String.raw`kind:\s*research`, render.kind === "research"],
    [String.raw`phase:\s*scope`, !render.preSpec],
    ["nesting", !solo],
    ["solo", solo],
  ] as const;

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
  const solo = ctx.values["solo"] === true;

  const templates = templatesDir(ctx.deps.skillRoot);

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

  const slots = {
    objective: values.objective,
    questions: values.questions,
    limit,
    splitAt,
    dispatchRules: solo ? "" : dispatchRulesFor(ctx, "explorer", resolved),
    quality: briefQuality(ctx.deps.skillRoot, "explorer"),
    ...(values.outputPath !== undefined && values.outputPath !== ""
      ? {
          outputPath: values.outputPath,
          cliPath: cliPathFor(ctx.deps.skillRoot),
          session: ctx.session,
          mapBudget: DEFAULT_MAP_BUDGET.toLocaleString("en-US"),
          mapHardLimit: MAP_HARD_LIMIT.toLocaleString("en-US"),
          contextMapTemplate: fs.readFileSync(
            path.join(templates, "context-map.md"),
            "utf-8"
          ),
        }
      : {
          replyLimit: DEFAULT_RESEARCH_REPLY_LIMIT.toLocaleString("en-US"),
        }),
  };

  const text = renderTemplate("explorer", templateText, {
    blocks: explorerBlocks(render, solo),
    slots,
  });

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

/** Why a diff with no test path skips cleanup: an empty or all-docs diff is `doc-only`, any other has only code or contract paths. */
const skipReason = (paths: readonly string[]) =>
  paths.every((file) => isDocPath(file)) ? "doc-only" : "no-test-paths";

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
  const fold = foldLedger(ctx.session);
  const plan = loadPlan(fold, ctx.manifest);
  const bind = present(latest(fold, "bind"), "bind record");

  // The ledger's integration base and path decide the set, so the skip record proves the paths judged here.
  const delta = await integrationDelta(ctx.session, fold, ctx.deps);
  const { head, paths } = delta;
  const scope = cleanupScope(plan);
  const required = cleanupRequiredPaths(paths, scope);
  const warnings = await cleanupValueWarnings(ctx, values, delta);

  // A diff with no test, support or declared `Test paths:` path has no test to clean, so it skips like a doc-only diff.
  if (testTouchedPaths(paths, scope).length === 0) {
    if ((ctx.laneFailures?.length ?? 0) > 0) {
      throw noLaneManifest();
    }

    const { result, fold: postFold } = await appendCleanupCheckpoint(
      ctx.session,
      "skip",
      { head },
      ctx.manifest,
      ctx.deps
    );

    const reason = skipReason(paths);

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
        reason,
        seq: result.seq,
        ...(skipWarnings.length > 0 && { warnings: skipWarnings }),
      },
      summary: capSummary(
        summaryWithItems(
          `test cleanup skipped (${reason}): ${paths.length} path(s) at ${head}`,
          skipWarnings
        )
      ),
      postFold,
    };
  }

  // A worker's edits to a path outside the cleanup scope would reach the cleanup commit, so none may start from or carry such a change.
  refuseNonCleanupPaths(await changedPaths(ctx.deps, delta.cwd, "HEAD"), scope);

  // The skip above launches nothing and reads no config; a brief that launches resolves it first, so a refusal leaves no lane state.
  const resolved = resolveHost(ctx);

  const lanes = await cleanupLanes(
    ctx.session,
    fold,
    ctx.deps,
    delta,
    scope,
    ctx.laneFailures ?? []
  );

  const templates = templatesDir(ctx.deps.skillRoot);

  const template = fs.readFileSync(
    path.join(templates, "test-cleanup-brief.md"),
    "utf-8"
  );

  // The lanePaths, reportPath and laneReports slots exist only in lane mode, where their blocks are selected.
  const render = (lane?: LaneLaunch, laneReports = "") =>
    renderTemplate("test-cleanup", template, {
      blocks: [
        [String.raw`mode:\s*single`, lane === undefined],
        [String.raw`mode:\s*diff`, lane?.kind === "diff"],
        [String.raw`mode:\s*sweep`, lane?.kind === "sweep"],
        [String.raw`mode:\s*lane`, lane !== undefined],
      ],
      slots: {
        base: delta.base,
        integrationPath: delta.cwd,
        planPath: path.resolve(
          ctx.manifest.repositoryRoot,
          textValue(bind.data["plan"])
        ),
        quality: briefQuality(ctx.deps.skillRoot, "cleanup"),
        scratchDir: statePath(ctx.session, "scratch"),
        ...(lane && {
          lanePaths: lane.paths.map((file) => `\`${file}\``).join(", "),
          reportPath: lane.reportPath,
          laneReports,
        }),
      },
    });

  const directory = prepareBriefDirectory(ctx.session);

  if (!lanes) {
    const published = publishUtilityBrief(
      ctx,
      directory,
      "test-cleanup",
      "utility",
      render(),
      {},
      resolved,
      warnings,
      `; ${required.length} path(s) need cleanup`
    );

    return {
      ...published,
      value: {
        ...published.value,
        mode: "single",
        skipped: false,
        head,
        paths,
        required,
        warnings: published.value.warnings ?? [],
      },
      postFold: fold,
    };
  }

  // Every brief of the wave lands before the manifest that records its attempts, so an interruption leaves no attempt that nobody launched.
  const wave = launchWave(
    ctx.session,
    lanes.manifest,
    resolveWriteConcurrency(ctx.deps.skillRoot),
    new Date(ctx.deps.clock()).toISOString()
  );

  const laneReports = wave.manifest.lanes
    .filter(({ kind }) => kind === "diff")
    .flatMap(({ attempts }) => attempts.at(-1)?.report ?? [])
    .map((report) => `\`${path.resolve(ctx.session, report)}\``)
    .join(", ");

  const briefs = wave.lanes.map((lane) => {
    const briefPath = nextBriefPath(directory, "test-cleanup");

    writeBrief(ctx, briefPath, "utility", render(lane, laneReports));

    return { ...lane, briefPath };
  });

  writeLaneManifest(ctx.session, wave.manifest);

  const done = briefs.length === 0 && lanes.open.length === 0;
  const reports = done ? currentReports(wave.manifest) : [];
  const noted = [...warnings, ...resolved.warnings, ...lanes.warnings];

  const advance = () => {
    if (done) {
      return `finished; pass the reports to worktree commit --test-cleanup-json: ${JSON.stringify(reports)}`;
    }

    return briefs.length > 0
      ? `launch ${briefs.map(({ id, attempt, briefPath }) => `${id}@${attempt} ${briefPath}`).join("; ")}, then rerun when every lane replies`
      : `wait for the report of ${lanes.open.map(({ id, attempt }) => `${id}@${attempt}`).join(", ")}, then rerun`;
  };

  return {
    ok: true,
    exit: 0,
    value: {
      mode: "lane",
      skipped: false,
      head,
      paths,
      required,
      lanes: briefs,
      open: lanes.open.map(({ id, attempt, reportPath, diagnostic }) => ({
        id,
        attempt,
        reportPath,
        ...(diagnostic !== undefined && { diagnostic }),
      })),
      reports,
      ...resolved.launch,
      warnings: noted,
    },
    summary: capSummary(
      summaryWithItems(`test cleanup lanes: ${advance()}`, noted)
    ),
    postFold: fold,
  };
};
