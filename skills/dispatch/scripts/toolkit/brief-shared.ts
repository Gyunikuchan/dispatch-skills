import fs from "node:fs";
import path from "node:path";

import type { LaunchEntry } from "../lib/config-types.ts";
import type { Level } from "../lib/level.ts";
import { hostOsOf } from "../lib/platform.ts";
import { statePath, stateRel } from "../lib/session-paths.ts";
import type { LaunchRole } from "../lib/usage/dispatch-role.ts";
import { resolveLevel } from "../policy/roster.ts";
import { diagnosticsOn } from "./diagnostics-capture.ts";
import { renderDispatchRules } from "./dispatch-rules.ts";
import type { DispatchRulesRole } from "./dispatch-rules.ts";
import { qualityCriteria, slotText } from "./domain/prompt.ts";
import type { QualityConsumer } from "./domain/prompt.ts";
import { toPosixPath } from "./domain/relative-path.ts";
import type { HandlerContext } from "./handler.ts";
import { readHostConfig, summaryLaunch, withLaunch } from "./host-config.ts";
import {
  capSummary,
  clipBytes,
  SUMMARY_MAX_BYTES,
  summaryWithItems,
} from "./output.ts";
import { renderTemplate } from "./template-blocks.ts";

interface LaunchValues {
  model: readonly string[] | null;
  effort: string | null;
  launchAs: string | null;
}

const launchValues = (entry: LaunchEntry | undefined): LaunchValues =>
  entry
    ? {
        model: entry.models,
        effort: entry.effort,
        launchAs: withLaunch(entry).launchAs,
      }
    : { model: null, effort: null, launchAs: null };

/** The session-relative path of one file in `.state/briefs`. */
export const briefShortPath = (file: string) =>
  stateRel("briefs", path.basename(file));

/** The Dispatch CLI that rendered a brief, which verifier and explorer agents run for lint; `node` accepts the forward-slash form in PowerShell and POSIX shells alike. */
export const cliPathFor = (skillRoot: string) =>
  toPosixPath(path.join(skillRoot, "scripts", "dispatch.ts"));

export const briefSummary = (
  prefix: string,
  host: string | undefined,
  values: LaunchValues,
  file: string,
  bytes: number,
  tail?: string
) => {
  let launch =
    host !== undefined && host !== "" && values.model !== null
      ? `${summaryLaunch(values.model, values.effort)}; `
      : "";

  const absolute = `${prefix}: ${launch}${file} (${bytes} bytes)`;

  if (tail === undefined) {
    return capSummary(absolute);
  }

  if (Buffer.byteLength(absolute + tail) <= SUMMARY_MAX_BYTES) {
    return absolute + tail;
  }

  const ending = `session-relative ${briefShortPath(file)} (${bytes} bytes)${tail}`;
  const headBudget = SUMMARY_MAX_BYTES - Buffer.byteLength(ending);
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

/** The host config, utility entry and launch values of one worker render; an invalid config refuses here, so call it before the render's first write or launch. */
export const resolveHost = (ctx: HandlerContext) => {
  const host = ctx.deps.orchestrator?.platform;
  const { config, warnings } = readHostConfig(ctx.deps.skillRoot, host);
  const utility = host && config?.utility[host];

  return {
    host,
    warnings,
    utility,
    launch: launchValues(utility),
    /** Launch values of a lead or writer from the host's `coding` entry at `level`. */
    codingLaunch: (level: Level) =>
      launchValues(host && resolveLevel(config?.coding[host], level)),
  };
};

export type Resolved = ReturnType<typeof resolveHost>;

/** `; N warning(s)` for a render summary; the warning texts follow through `summaryWithItems`. */
export const warningCount = (warnings: readonly string[]) =>
  warnings.length > 0
    ? `; ${warnings.length} warning${warnings.length === 1 ? "" : "s"}`
    : "";

/** The role's dispatch rules for the host platform; `resolved` carries the config that the render already validated, and a missing utility entry renders the unconfigured line. */
export const dispatchRulesFor = (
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
    utility: utility ? withLaunch(utility) : null,
  });

/** The reply-list item that asks a subagent for Dispatch friction, led by `separator`; empty with diagnostics off, so that render keeps its bytes. */
export const frictionRequest = (ctx: HandlerContext, separator: string) =>
  diagnosticsOn(ctx.deps.skillRoot)
    ? `${separator}only when a Dispatch instruction conflicted, forced a guess or wasted work, at most two lines \`Dispatch friction: <rule>; <what happened>; <cost>\`, with no user source or absolute path`
    : "";

export const templatesDir = (skillRoot: string) =>
  path.join(skillRoot, "references", "templates");

const readQualityBar = (skillRoot: string) =>
  fs.readFileSync(
    path.join(templatesDir(skillRoot), "quality-bar.md"),
    "utf-8"
  );

/** The quality-bar bullet that the named anchor holds, for the lite brief. */
export const briefBarBullet = (skillRoot: string, name: string) =>
  `- ${slotText(readQualityBar(skillRoot), name)}`;

export const briefQuality = (skillRoot: string, consumer: QualityConsumer) => {
  const bar = readQualityBar(skillRoot);

  const specStage = fs.readFileSync(
    path.join(skillRoot, "references", "spec-stage.md"),
    "utf-8"
  );

  return qualityCriteria(bar, consumer, 0, specStage);
};

/** Renders `<name>-brief.md` through the one template pipeline. */
export const renderBriefTemplate = (
  skillRoot: string,
  name: string,
  values: Parameters<typeof renderTemplate>[2]
) =>
  renderTemplate(
    name,
    fs.readFileSync(
      path.join(templatesDir(skillRoot), `${name}-brief.md`),
      "utf-8"
    ),
    values
  );

/** The first free `<base>-<n>.md` path among the session's briefs, whose directory exists afterwards. */
export const nextBriefPath = (session: string, base: string) => {
  const directory = statePath(session, "briefs");
  fs.mkdirSync(directory, { recursive: true });
  let index = 1;

  while (fs.existsSync(path.join(directory, `${base}-${index}.md`))) {
    index += 1;
  }

  return path.join(directory, `${base}-${index}.md`);
};

/** Writes one brief and reports it to the launch hook; every brief kind publishes through here. */
export const writeBrief = (
  ctx: HandlerContext,
  file: string,
  role: LaunchRole,
  text: string
) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
  ctx.deps.launch?.(role, file);
};

/** Research explorer inline reply size limit rendered into the explorer brief. */
export const RESEARCH_REPLY_LIMIT = 8192;

// One byte of reading per token of `context-limit`: on 330 Claude-host launches, startup plus 0.66 tokens per byte read put a 150 KB launch near 147,000 tokens.
export const readingBudget = (contextLimit: number) =>
  `${Math.max(1, Math.floor(contextLimit / 1000)).toLocaleString("en-US")} KB`;

/** Writes the next brief of `kind` and builds its reply. Without `launch` the reply names no model, because the child takes it from its parent. */
export const publishBrief = (
  ctx: HandlerContext,
  {
    kind,
    role,
    text,
    resolved,
    launch,
    details,
    warnings: more = [],
    tail = "",
  }: {
    kind: string;
    role: LaunchRole;
    text: string;
    resolved: Resolved;
    launch?: LaunchValues;
    details?: Record<string, string | number | null>;
    warnings?: readonly string[];
    tail?: string;
  }
) => {
  const warnings = [...resolved.warnings, ...more];
  const file = nextBriefPath(ctx.session, kind);
  writeBrief(ctx, file, role, text);
  const bytes = Buffer.byteLength(text);

  const published = launch
    ? briefSummary(`${kind} brief`, resolved.host, launch, file, bytes)
    : `${kind} brief written to ${file} (${bytes} bytes)`;

  return {
    ok: true,
    exit: 0,
    value: {
      briefPath: file,
      bytes,
      ...details,
      ...launch,
      ...(warnings.length > 0 && { warnings }),
    },
    summary: capSummary(
      summaryWithItems(`${published}${tail}${warningCount(warnings)}`, warnings)
    ),
  };
};
