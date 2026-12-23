import type {
  LaunchEntry,
  PlatformMap,
  ReasoningEntry,
  UtilityEntry,
} from "../lib/config-types.ts";
import {
  configProblems,
  DEFAULT_WRITE_CONCURRENCY,
  HINT,
  readConfig,
} from "../lib/config.ts";
import { errorMessage } from "../lib/fs-ext.ts";
import { checkIntegrity } from "../lib/integrity.ts";
import { DEFAULT_LEVEL, isLevel, LEVELS } from "../lib/level.ts";
import type { LevelMap } from "../lib/level.ts";
import { isPlatformId } from "../lib/platform-registry.ts";
import type { PlatformId } from "../lib/platform-registry.ts";
import { orchestratorFor } from "../lib/platform.ts";
import { pricingProblems } from "../lib/pricing.ts";
import { probePlatforms } from "../platforms/probe.ts";
import type { ProbeDeps } from "../platforms/probe.ts";
import { resolveLevel, resolveRoster } from "../policy/roster.ts";
import { readingBudget } from "./brief-shared.ts";
import type { HandlerContext } from "./handler.ts";
import { withLaunch } from "./host-config.ts";
import { foldLedger } from "./ledger.ts";
import { ToolError } from "./output.ts";
import { latest } from "./records.ts";

/** Every reason of an `ok: false` report, by rank: the first that applies wins. */
export const DOCTOR_REASONS = [
  "integrity-fault",
  "integrity-drift",
  "ledger-corrupt",
  "fault",
  "config-invalid",
  "probe-failed",
] as const;

type DoctorReason = (typeof DOCTOR_REASONS)[number];

// The ledger only supplies the recorded level, so a fold failure falls back to `medium` instead of failing the doctor.
const readLedgerLevel = (session: string, requested: unknown) => {
  if (requested !== undefined) {
    return { recorded: requested, ledger: { status: "skipped" } } as const;
  }

  try {
    const fold = foldLedger(session);

    return {
      recorded: latest(fold, "level")?.data.level,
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
const codingPerLevel = (levels: LevelMap<LaunchEntry>) =>
  Object.fromEntries(
    LEVELS.flatMap((level) => {
      const entry = resolveLevel(levels, level);

      return entry ? [[level, withLaunch(entry)]] : [];
    })
  );

/** Pinnable reasoning platforms: a native-only platform serves only its own host. */
const reasoningSummary = (
  table: PlatformMap<ReasoningEntry>,
  host: PlatformId | null
) =>
  Object.fromEntries(
    Object.entries(table).flatMap(([platform, delegate]) =>
      host && delegate.nativeSubagentsOnly && platform !== host
        ? []
        : [
            [
              platform,
              {
                levels: LEVELS.filter((level) =>
                  delegate.targets.some((target) => target[level] !== undefined)
                ),
                targets: delegate.targets.length,
                sandbox: delegate.sandbox === true,
              },
            ],
          ]
    )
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

  const file = readConfig(skillRoot);
  const config = file.state === "ok" ? file.config : null;
  const problems = configProblems(file);

  const coding: Record<string, LaunchEntry & { launchAs: string }> = {};
  const codingByLevel: Record<string, ReturnType<typeof codingPerLevel>> = {};

  const utility: Record<
    string,
    UtilityEntry & { launchAs: string; readingBudget: string }
  > = {};

  // NOTE: a declared host sees only its own entries; the host needs no other platform's launch lines.
  const visible = <T>(table: PlatformMap<T> = {}) =>
    Object.entries(table).filter(
      ([platform]) => host === null || platform === host
    );

  for (const [platform, levels] of visible(config?.coding)) {
    codingByLevel[platform] = codingPerLevel(levels);
    const entry = resolveLevel(levels, level);

    if (entry) {
      coding[platform] = withLaunch(entry);
    }
  }

  for (const [platform, entry] of visible(config?.utility)) {
    utility[platform] = {
      ...withLaunch(entry),
      readingBudget: readingBudget(entry.contextLimit),
    };
  }

  if (config && host) {
    if (!utility[host]) {
      problems.push(`Missing required entry "utility.${host}" (${HINT}).`);
    }

    if (!coding[host]) {
      problems.push(`Missing required entry "coding.${host}" (${HINT}).`);
    }
  }

  const reasoning = config?.reasoning ?? {};

  const sandboxRemoved =
    resolveRoster({
      level,
      reasoning,
      orchestrator: host ? { platform: host } : null,
      ...(liveness && { liveness }),
      ...(sandboxSupported && { sandboxSupported }),
    }).underfill?.sandboxUnsupported ?? [];

  let reason: DoctorReason | undefined;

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
    ...(reason !== undefined && { reason }),
    host: { platform: host, source: host ? "declared" : "none" },
    integrity,
    ledger: ledgerLevel.ledger,
    config: {
      path: file.state === "absent" ? null : file.path,
      problems,
      warnings: "config" in file ? pricingProblems(file.config.pricing) : [],
    },
    level,
    coding,
    utility,
    sandboxRemoved,
    writeConcurrency: config?.writeConcurrency ?? DEFAULT_WRITE_CONCURRENCY,
    codingByLevel,
    reasoning: reasoningSummary(reasoning, host),
  };

  return {
    report,
    reasoning,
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
  { report, reasoning }: ReturnType<typeof readDoctor>,
  probeDeps?: ProbeDeps
) => {
  if (report.config.problems.length) {
    return report;
  }

  const targets = Object.entries(reasoning).flatMap(([platform, delegate]) =>
    isPlatformId(platform)
      ? [{ platform, sandboxRequired: delegate.sandbox === true }]
      : []
  );

  const probe = await probePlatforms(targets, probeDeps);

  return {
    ...report,
    ...probe,
    // A probe failure ranks below every static doctor reason.
    ...(probe.probeSummary.failed &&
      report.reason === undefined && {
        ok: false,
        reason: "probe-failed" satisfies DoctorReason,
      }),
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
    ...(value.reason !== undefined && { reason: value.reason }),
    ...(fold && { postFold: fold }),
  };
};
