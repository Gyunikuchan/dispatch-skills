import fs from "node:fs";
import path from "node:path";

import type { LaunchEntry } from "../lib/config-types.ts";
import { toPosixPath } from "../lib/fs-ext.ts";
import type { Level } from "../lib/level.ts";
import type { PlatformId } from "../lib/platform-registry.ts";
import { hostOsOf } from "../lib/platform.ts";
import { statePath, stateRel } from "../lib/session-paths.ts";
import { resolveLevel } from "../policy/roster.ts";
import { renderDispatchRules } from "./dispatch-rules.ts";
import type { DispatchRulesRole } from "./dispatch-rules.ts";
import type { LaunchRole } from "./domain/dispatch-role.ts";
import {
  QUALITY_BAR,
  readQualityCriteria,
  slotText,
} from "./domain/quality-bar.ts";
import type { QualityConsumer } from "./domain/quality-families.ts";
import type { HandlerContext } from "./handler.ts";
import {
  configOf,
  diagnosticsOn,
  summaryLaunch,
  withLaunch,
} from "./host-config.ts";
import {
  capSummary,
  clipBytes,
  SUMMARY_MAX_BYTES,
  warnedSummary,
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

export const briefShortPath = (file: string) =>
  stateRel("briefs", path.basename(file));

/** `node` accepts the forward-slash form in PowerShell and POSIX shells alike. */
export const cliPathFor = (skillRoot: string) =>
  toPosixPath(path.join(skillRoot, "scripts", "dispatch.ts"));

export const briefSummary = (
  prefix: string,
  host: PlatformId | null,
  values: LaunchValues,
  file: string,
  bytes: number,
  tail?: string
) => {
  let launch =
    host !== null && values.model !== null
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

export const resolveHost = (ctx: HandlerContext) => {
  const { host, config: file } = ctx;
  const config = configOf(file);
  const utility = host === null ? undefined : config?.utility[host];

  return {
    host,
    warnings: host !== null && file.state === "absent" ? [file.message] : [],
    utility,
    launch: launchValues(utility),
    codingLaunch: (level: Level) =>
      launchValues(
        host === null ? undefined : resolveLevel(config?.coding[host], level)
      ),
  };
};

type Resolved = ReturnType<typeof resolveHost>;

export const dispatchRulesFor = (
  ctx: HandlerContext,
  role: DispatchRulesRole,
  { utility }: Resolved
) =>
  renderDispatchRules({
    skillRoot: ctx.deps.skillRoot,
    role,
    platform: ctx.host,
    hostOs: hostOsOf(ctx.deps),
    diagnostics: diagnosticsOn(ctx.config),
    utility: utility ? withLaunch(utility) : null,
  });

export const frictionRequest = (ctx: HandlerContext, separator: string) =>
  diagnosticsOn(ctx.config)
    ? `${separator}only when a Dispatch instruction conflicted, forced a guess or wasted work, at most two lines \`Dispatch friction: <rule>; <what happened>; <cost>\`, with no user source or absolute path`
    : "";

export const templatesDir = (skillRoot: string) =>
  path.join(skillRoot, "references", "templates");

const referenceReader = (skillRoot: string) => (name: string) =>
  fs.readFileSync(path.join(skillRoot, "references", name), "utf-8");

export const briefBarBullet = (skillRoot: string, name: string) =>
  `- ${slotText(referenceReader(skillRoot)(QUALITY_BAR), name)}`;

export const briefQuality = (skillRoot: string, consumer: QualityConsumer) =>
  readQualityCriteria(referenceReader(skillRoot), consumer);

export const renderBriefTemplate = (
  skillRoot: string,
  name: string,
  values: Parameters<typeof renderTemplate>[2]
) => {
  const text = fs.readFileSync(
    path.join(templatesDir(skillRoot), `${name}-brief.md`),
    "utf-8"
  );

  return renderTemplate(name, text, values);
};

/** The base name that marks a map explorer brief, because its kind is a template selector and not rendered text. */
export const MAP_EXPLORER = "explorer-map";

export const isBriefOf = (base: string, name: string) =>
  name.startsWith(`${base}-`) && /^\d+\.md$/u.test(name.slice(base.length + 1));

export const nextBriefPath = (session: string, base: string) => {
  const directory = statePath(session, "briefs");
  fs.mkdirSync(directory, { recursive: true });
  let index = 1;

  while (fs.existsSync(path.join(directory, `${base}-${index}.md`))) {
    index += 1;
  }

  return path.join(directory, `${base}-${index}.md`);
};

export const writeBrief = (
  ctx: HandlerContext,
  file: string,
  role: LaunchRole,
  text: string
) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
  ctx.observer?.launch(role, file);
};

/** In bytes. */
export const RESEARCH_REPLY_LIMIT = 8192;

// One byte of reading per token of `context-limit`: on 330 Claude-host launches, startup plus 0.66 tokens per byte read put a 150 KB launch near 147,000 tokens.
export const readingBudget = (contextLimit: number) =>
  `${Math.max(1, Math.floor(contextLimit / 1000)).toLocaleString("en-US")} KB`;

/** `reserve` leaves summary room for text the caller appends. Without `launch` the reply names no model, because the child takes it from its parent. */
export const publishBrief = (
  ctx: HandlerContext,
  {
    file,
    title,
    role,
    text,
    resolved,
    launch,
    details,
    warnings: more = [],
    lintWarnings = [],
    reserve,
  }: {
    file: string;
    title: string;
    role: LaunchRole;
    text: string;
    resolved: Resolved;
    launch?: LaunchValues;
    details?: Record<string, string | number | null>;
    warnings?: readonly string[];
    lintWarnings?: readonly string[];
    reserve?: number;
  }
) => {
  const warnings = [...resolved.warnings, ...more];
  writeBrief(ctx, file, role, text);
  const bytes = Buffer.byteLength(text);

  const published = launch
    ? briefSummary(title, resolved.host, launch, file, bytes)
    : `${title} written to ${file} (${bytes} bytes)`;

  return {
    ok: true as const,
    value: {
      briefPath: file,
      bytes,
      ...details,
      ...launch,
      ...(warnings.length > 0 && { warnings }),
      ...(lintWarnings.length > 0 && { lintWarnings }),
    },
    summary: capSummary(
      warnedSummary(published, [...warnings, ...lintWarnings], reserve)
    ),
  };
};
