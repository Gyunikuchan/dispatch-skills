import fs from "node:fs";
import path from "node:path";

import { isNonBlank, isRecord } from "../lib/json.ts";
import type { Level } from "../lib/level.ts";
import { normalizePlatform } from "../lib/platform-registry.ts";
import { hostOsOf, launchLine, summaryLaunch } from "../lib/platform.ts";
import { statePath, stateRel } from "../lib/session-paths.ts";
import type { LaunchRole } from "../lib/usage/dispatch-role.ts";
import { resolveLevel, resolveSubagent } from "../policy/roster.ts";
import type { ResolvedSubagent, ResolvedUtility } from "../policy/roster.ts";
import { diagnosticsOn } from "./diagnostics-capture.ts";
import { renderDispatchRules } from "./dispatch-rules.ts";
import type { DispatchRulesRole } from "./dispatch-rules.ts";
import { qualityCriteria, slotText } from "./domain/prompt.ts";
import type { QualityConsumer } from "./domain/prompt.ts";
import type { HandlerContext } from "./handler.ts";
import { readHostConfig, utilityEntry } from "./host-config.ts";
import { isCodingTable } from "./narrow.ts";
import {
  capSummary,
  clipBytes,
  SUMMARY_MAX_BYTES,
  summaryWithItems,
  ToolError,
} from "./output.ts";
import { nextBriefPath } from "./template-blocks.ts";

interface LaunchValues {
  model: string[] | null;
  effort: string | null;
  launchAs: string | null;
}

export const launchValues = (
  resolved: ResolvedSubagent | ResolvedUtility | undefined
) =>
  resolved
    ? {
        model: resolved.models,
        effort: resolved.effort,
        launchAs: launchLine(resolved.models, resolved.effort),
      }
    : { model: null, effort: null, launchAs: null };

/** The session-relative path of one file in `.state/briefs`. */
export const briefShortPath = (file: string) =>
  stateRel("briefs", path.basename(file));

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

/** Launch values from the `coding` table at the ledger level for a lead or writer; null values when the host or config does not resolve. */
export const codingLaunchValues = (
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
    utility: utility
      ? { launchAs: launchLine(utility.models, utility.effort) }
      : null,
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

export const prepareBriefDirectory = (session: string) => {
  const directory = statePath(session, "briefs");
  fs.mkdirSync(directory, { recursive: true });

  return directory;
};

/** Writes one brief and reports it to the launch hook; every brief kind publishes through here. */
export const writeBrief = (
  ctx: HandlerContext,
  file: string,
  role: LaunchRole,
  text: string
) => {
  fs.writeFileSync(file, text);
  ctx.deps.launch?.(role, file);
};

export const publishUtilityBrief = (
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
  writeBrief(ctx, file, role, text);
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
export const valueForm = (key: string) => {
  if (key === "questions") {
    return "a non-blank string or a non-empty array of non-blank strings is required";
  }

  if (key === "cycle") {
    return "a positive integer or a digit string without leading zeros is required";
  }

  return key === "constraints"
    ? "a non-blank string is required; constraints is one string"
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
export const validateValues = <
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

  const out: Record<string, string> = {};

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

    if (key === "questions" && Array.isArray(value)) {
      if (value.length === 0 || !value.every(isNonBlank)) {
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
  ): values is typeof out & Record<Req, string> & { [K in Opt]?: string } =>
    required.every((key) => key in values);

  if (!isComplete(out)) {
    throw new ToolError(1, "invalid-input", "Missing value");
  }

  return out;
};
