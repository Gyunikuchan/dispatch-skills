import {
  DEFAULT_WRITE_CONCURRENCY,
  HINT,
  loadCandidateConfig,
  validateConfig,
  writeConcurrencyOf,
} from "../lib/config.ts";
import { errorMessage } from "../lib/fs-ext.ts";
import { checkIntegrity } from "../lib/integrity.ts";
import { DEFAULT_LEVEL, isLevel, LEVELS } from "../lib/level.ts";
import type { PlatformId } from "../lib/platform-registry.ts";
import {
  isPlatformId,
  normalizePlatform,
  SANDBOX_PLATFORMS,
} from "../lib/platform-registry.ts";
import { launchLine, orchestratorFor } from "../lib/platform.ts";
import { pricingProblems } from "../lib/pricing.ts";
import { probePlatforms } from "../platforms/probe.ts";
import type { ProbeDeps } from "../platforms/probe.ts";
import {
  resolveLevel,
  resolveRoster,
  resolveSubagent,
} from "../policy/roster.ts";
import type {
  LevelMap,
  ReasoningEntry,
  ResolvedSubagent,
  ResolvedUtility,
  SubagentEntry,
} from "../policy/roster.ts";
import { readingBudget } from "./domain/context.ts";
import type { HandlerContext } from "./handler.ts";
import { utilityEntries } from "./host-config.ts";
import { foldLedger } from "./ledger.ts";
import { isCodingTable, isReasoningTable, present } from "./narrow.ts";
import { ToolError } from "./output.ts";
import { latest } from "./records.ts";

const withLaunch = <T extends ResolvedSubagent>(entry: T) => ({
  ...entry,
  launchAs: launchLine(entry.models, entry.effort),
});

// The ledger only supplies the recorded level, so a fold failure falls back to `medium` instead of failing the doctor.
const readLedgerLevel = (session: string, requested: unknown) => {
  if (requested !== undefined) {
    return { recorded: requested, ledger: { status: "skipped" } } as const;
  }

  try {
    const fold = foldLedger(session);

    return {
      recorded: latest(fold, "level")?.data["level"],
      ledger: { status: "ok" },
      fold,
    } as const;
  } catch (error) {
    return {
      recorded: undefined,
      ledger: { status: "fault", error: errorMessage(error) },
      reason:
        error instanceof ToolError &&
        (error.reason === "ledger-corrupt" ||
          error.reason === "state-unreadable")
          ? "ledger-corrupt"
          : "fault",
    } as const;
  }
};

const readIntegrity = (skillRoot: string) => {
  try {
    return checkIntegrity(skillRoot);
  } catch (error) {
    return { status: "fault", error: errorMessage(error) } as const;
  }
};

/** Coding launch per run level, so the host relaunches after a level re-assessment without another doctor call. */
const codingPerLevel = (levels: LevelMap<SubagentEntry>) =>
  Object.fromEntries(
    LEVELS.flatMap((level) => {
      const entry = resolveLevel(levels, level);

      return entry ? [[level, withLaunch(resolveSubagent(entry))]] : [];
    })
  );

/** Pinnable reasoning platforms: a native-only platform serves only its own host. */
const reasoningSummary = (
  table: Readonly<Record<string, ReasoningEntry>>,
  host: PlatformId | null
) =>
  Object.fromEntries(
    Object.entries(table).flatMap(([key, delegate]) => {
      const platform = normalizePlatform(key);

      if (host && delegate.nativeSubagentsOnly === true && platform !== host) {
        return [];
      }

      const keys = new Set(
        (delegate.targets ?? []).flatMap((target) => Object.keys(target))
      );

      return [
        [
          platform,
          {
            levels: LEVELS.filter((level) => keys.has(level)),
            targets: delegate.targets?.length ?? 0,
            sandbox:
              delegate.sandbox !== false && SANDBOX_PLATFORMS.has(platform),
          },
        ],
      ];
    })
  );

export interface DoctorOptions {
  session: string;
  skillRoot: string;
  /** The `--level` flag; absent reads the ledger's recorded level. */
  level?: unknown;
  /** The declared host; null reports every platform. */
  host?: PlatformId | null;
  liveness?: Readonly<Record<string, boolean>>;
  sandboxSupported?: Readonly<Record<string, boolean>>;
}

// oxlint-disable-next-line eslint/complexity -- doctor branches per level validity, platform capability table, and the ranked fault reasons.
const readDoctor = ({
  session,
  skillRoot,
  level: requested,
  host = null,
  liveness,
  sandboxSupported,
}: DoctorOptions) => {
  if (requested !== undefined && !isLevel(requested)) {
    throw new ToolError(
      1,
      "invalid-input",
      `level must be ${LEVELS.slice(0, -1).join(", ")} or ${LEVELS.at(-1)}`
    );
  }

  const ledgerLevel = readLedgerLevel(session, requested);

  const level = isLevel(ledgerLevel.recorded)
    ? ledgerLevel.recorded
    : DEFAULT_LEVEL;

  const integrity = readIntegrity(skillRoot);

  let configPath: string | null = null;
  let problems: string[];
  let warnings: string[] = [];
  const coding: Record<string, ResolvedSubagent & { launchAs: string }> = {};

  const codingByLevel: Record<string, ReturnType<typeof codingPerLevel>> = {};

  const utility: Record<
    string,
    ResolvedUtility & { launchAs: string; readingBudget: string }
  > = {};

  let sandboxRemoved: string[] = [];
  let writeConcurrency = DEFAULT_WRITE_CONCURRENCY;

  let reasoningTable: Readonly<Record<string, ReasoningEntry>> = {};

  try {
    const loaded = loadCandidateConfig(skillRoot);
    configPath = loaded.path;

    if (!loaded.ok) {
      throw new Error(loaded.message);
    }

    problems = validateConfig(loaded.config);
    warnings = pricingProblems(loaded.config["pricing"]);

    if (!problems.length) {
      writeConcurrency = writeConcurrencyOf(loaded.config);
      const codingSection = loaded.config["coding"];

      // NOTE: a declared host sees only its own entries; the host needs no other platform's launch lines.
      for (const [platform, levels] of Object.entries(
        isCodingTable(codingSection) ? codingSection : {}
      )) {
        const canonical = normalizePlatform(platform);

        if (host && canonical !== host) {
          continue;
        }

        coding[canonical] = withLaunch(
          resolveSubagent(
            present(
              // oxlint-disable-next-line typescript/no-unsafe-argument -- coding levels originate from untyped config JSON; resolveLevel tolerates absent levels and present() reports the fault.
              resolveLevel(levels, level),
              `coding.${platform} level entry`
            )
          )
        );

        // oxlint-disable-next-line typescript/no-unsafe-argument -- coding levels originate from untyped config JSON; resolveLevel tolerates absent levels.
        codingByLevel[canonical] = codingPerLevel(levels);
      }

      for (const [platform, entry] of Object.entries(
        utilityEntries(loaded.config)
      )) {
        if (!host || platform === host) {
          utility[platform] = {
            ...withLaunch(entry),
            readingBudget: readingBudget(entry.contextLimit),
          };
        }
      }

      if (host && !utility[normalizePlatform(host)]) {
        problems.push(`Missing required entry "utility.${host}" (${HINT}).`);
      }

      if (host && !coding[normalizePlatform(host)]) {
        problems.push(`Missing required entry "coding.${host}" (${HINT}).`);
      }

      const reasoningSection: unknown = loaded.config["reasoning"];
      reasoningTable = present(
        isReasoningTable(reasoningSection) ? reasoningSection : undefined,
        "reasoning table"
      );
      sandboxRemoved =
        resolveRoster({
          level,
          reasoning: reasoningTable,
          orchestrator: host ? { platform: host } : null,
          ...(liveness && { liveness }),
          ...(sandboxSupported && { sandboxSupported }),
        }).underfill?.sandboxUnsupported ?? [];
    }
  } catch (error) {
    problems = [errorMessage(error)];
  }

  let reason: string | undefined;

  if (integrity.status === "fault") {
    reason = "integrity-fault";
  } else if (integrity.status === "drift") {
    reason = "integrity-drift";
  } else if ("reason" in ledgerLevel) {
    ({ reason } = ledgerLevel);
  } else if (problems.length > 0) {
    reason = "config-invalid";
  } else {
    reason = undefined;
  }

  const report = {
    ok: reason === undefined,
    ...(reason !== undefined && reason !== "" && { reason }),
    host: { platform: host, source: host ? "declared" : "none" },
    integrity,
    ledger: ledgerLevel.ledger,
    config: { path: configPath, problems, warnings },
    level,
    coding,
    utility,
    sandboxRemoved,
    writeConcurrency,
    codingByLevel,
    reasoning: reasoningSummary(reasoningTable, host),
  };

  return {
    report,
    reasoningTable,
    ...("fold" in ledgerLevel && { fold: ledgerLevel.fold }),
  };
};

export const doctorReport = (options: DoctorOptions) =>
  readDoctor(options).report;

export type DoctorReport = ReturnType<typeof doctorReport>;

/** The partial report a caller returns when the doctor itself throws, so a session path still answers. */
export const doctorFault = (error: unknown) =>
  ({
    ok: false,
    reason: "fault",
    error: errorMessage(error),
    level: DEFAULT_LEVEL,
    coding: {},
    utility: {},
  }) satisfies Partial<DoctorReport> & { error: string };

const withProbe = async (
  { report, reasoningTable }: ReturnType<typeof readDoctor>,
  probeDeps?: ProbeDeps
) => {
  if (report.config.problems.length) {
    return report;
  }

  const targets = Object.entries(reasoningTable).flatMap(([key, delegate]) => {
    const platform = normalizePlatform(key);

    return isPlatformId(platform)
      ? [
          {
            platform,
            sandboxRequired:
              delegate.sandbox !== false && SANDBOX_PLATFORMS.has(platform),
          },
        ]
      : [];
  });

  const probe = await probePlatforms(targets, probeDeps);

  return {
    ...report,
    ...probe,
    // A probe failure ranks below every static doctor reason.
    ...(probe.probeSummary.failed &&
      report.reason === undefined && { ok: false, reason: "probe-failed" }),
  };
};

export const doctorReportWithProbe = async (
  options: DoctorOptions,
  probeDeps?: ProbeDeps
) => await withProbe(readDoctor(options), probeDeps);

export const doctorRun = async ({
  session,
  manifest,
  values,
  args,
  deps,
}: HandlerContext) => {
  if (args.length) {
    throw new ToolError(1, "invalid-input", "doctor takes only options");
  }

  const read = readDoctor({
    session,
    skillRoot: deps.skillRoot,
    level: values["level"],
    host:
      orchestratorFor(manifest.host, (name) => deps.env[name])?.platform ??
      null,
    liveness: deps.liveness,
    ...(deps.sandboxSupported && { sandboxSupported: deps.sandboxSupported }),
  });

  const { fold } = read;

  const value =
    values["probe"] === true ? await withProbe(read, deps.probe) : read.report;

  return {
    ok: value.ok,
    value,
    summary: JSON.stringify(value),
    exit: 0,
    ...(value.reason !== undefined &&
      value.reason !== "" && { reason: value.reason }),
    ...(fold && { postFold: fold }),
  };
};
