import fs from "node:fs";
import path from "node:path";

import {
  CONFIG_CANDIDATES,
  DEFAULT_WRITE_CONCURRENCY,
  HINT,
  loadConfig,
  validateConfig,
} from "../lib/config.ts";
import { checkIntegrity } from "../lib/integrity.ts";
import {
  AGY_SELF_NOTE,
  hostInstructions,
  launchLine,
} from "../lib/platform.ts";
import type { ProviderKey } from "../lib/platform.ts";
import { pricingProblems } from "../lib/pricing.ts";
import {
  LEVELS,
  normalizeProvider,
  resolveLevel,
  resolveRoster,
  resolveSubagent,
  resolveUtility,
} from "../policy/roster.ts";
import type {
  LevelMap,
  ReadDelegate,
  ResolvedSubagent,
  ResolvedUtility,
  SubagentEntry,
} from "../policy/roster.ts";
import { SPECS, isProviderId } from "../providers/index.ts";
import { probeProviders } from "../providers/probe.ts";
import type { ProbeDeps } from "../providers/probe.ts";
import { foldLedger, latest } from "./ledger.ts";
import type { Fold } from "./ledger.ts";
import {
  isLevel,
  isReadDelegateTable,
  isUtilityTable,
  isWriterTable,
  present,
} from "./narrow.ts";
import { ToolError } from "./output.ts";

const withLaunch = <T extends ResolvedSubagent>(
  platform: string,
  entry: T
) => ({
  ...entry,
  launchAs: launchLine(platform, entry.models, entry.effort),
});

const errorText = (error: unknown) =>
  error instanceof Error ? error.message : String(error);

// The ledger only supplies the recorded level, so a fold failure falls back to `medium` instead of failing the doctor.
const readLedgerLevel = (
  session: string,
  requested: unknown,
  fold: Fold | undefined
) => {
  if (requested !== undefined) {
    return { recorded: requested, ledger: { status: "skipped" } } as const;
  }

  try {
    return {
      recorded: latest(fold ?? foldLedger(session), "level")?.data["level"],
      ledger: { status: "ok" },
    } as const;
  } catch (error) {
    return {
      recorded: undefined,
      ledger: { status: "fault", error: errorText(error) },
      reason:
        error instanceof ToolError && error.reason === "ledger-corrupt"
          ? "ledger-corrupt"
          : "fault",
    } as const;
  }
};

const readIntegrity = (skillRoot: string) => {
  try {
    return checkIntegrity(skillRoot);
  } catch (error) {
    return { status: "fault", error: errorText(error) } as const;
  }
};

/** Writer launch per run level, so the host relaunches after a level re-assessment without another doctor call. */
const writersPerLevel = (platform: string, levels: LevelMap<SubagentEntry>) =>
  Object.fromEntries(
    LEVELS.flatMap((level) => {
      const entry = resolveLevel(levels, level);

      return entry
        ? [[level, withLaunch(platform, resolveSubagent(entry))]]
        : [];
    })
  );

/** Pinnable read delegates: a native-only provider serves only its own host. */
const readDelegateSummary = (
  table: Readonly<Record<string, ReadDelegate>>,
  host: ProviderKey | null
) =>
  Object.fromEntries(
    Object.entries(table).flatMap(([key, delegate]) => {
      const provider = normalizeProvider(key);

      if (host && delegate.nativeSubagentsOnly === true && provider !== host) {
        return [];
      }

      const keys = new Set(
        (delegate.targets ?? []).flatMap((target) => Object.keys(target))
      );

      return [
        [
          provider,
          {
            levels: LEVELS.filter((level) => keys.has(level)),
            targets: delegate.targets?.length ?? 0,
            sandbox:
              delegate.sandbox !== false &&
              isProviderId(provider) &&
              SPECS[provider].sandbox !== undefined,
          },
        ],
      ];
    })
  );

// oxlint-disable-next-line eslint/complexity -- doctor branches per level validity, platform capability table, and the ranked fault reasons.
const readDoctor = (
  session: string,
  skillRoot: string,
  requested: unknown,
  host: ProviderKey | null,
  liveness?: Readonly<Record<string, boolean>>,
  sandboxSupported?: Readonly<Record<string, boolean>>,
  fold?: Fold
) => {
  if (requested !== undefined && !isLevel(requested)) {
    throw new ToolError(
      1,
      "invalid-input",
      "level must be low, medium, high, xhigh or max"
    );
  }

  const ledgerLevel = readLedgerLevel(session, requested, fold);
  const level = isLevel(ledgerLevel.recorded) ? ledgerLevel.recorded : "medium";
  const integrity = readIntegrity(skillRoot);

  let configPath =
    CONFIG_CANDIDATES.map((name) => path.join(skillRoot, name)).find((file) =>
      fs.existsSync(file)
    ) ?? null;

  let problems: string[];
  let warnings: string[] = [];
  const writers: Record<string, ResolvedSubagent & { launchAs: string }> = {};

  const writersByLevel: Record<string, ReturnType<typeof writersPerLevel>> = {};

  const utility: Record<string, ResolvedUtility & { launchAs: string }> = {};

  let sandboxRemoved: string[] = [];
  let writeConcurrency = DEFAULT_WRITE_CONCURRENCY;

  let readDelegatesTable: Readonly<Record<string, ReadDelegate>> = {};

  try {
    const loaded = loadConfig(skillRoot);
    configPath = loaded.path;
    problems = validateConfig(loaded.config);
    warnings = pricingProblems(loaded.config["pricing"]);

    if (!problems.length) {
      const concurrency = loaded.config["write-concurrency"];
      writeConcurrency =
        typeof concurrency === "number"
          ? concurrency
          : DEFAULT_WRITE_CONCURRENCY;
      const writerSection = loaded.config["write-subagents"];

      for (const [platform, levels] of Object.entries(
        isWriterTable(writerSection) ? writerSection : {}
      )) {
        const canonical = normalizeProvider(platform);
        writers[canonical] = withLaunch(
          canonical,
          resolveSubagent(
            present(
              // oxlint-disable-next-line typescript/no-unsafe-argument -- writer levels originate from untyped config JSON; resolveLevel tolerates absent levels and present() reports the fault.
              resolveLevel(levels, level),
              `write-subagents.${platform} level entry`
            )
          )
        );

        if (!host || canonical === host) {
          // oxlint-disable-next-line typescript/no-unsafe-argument -- writer levels originate from untyped config JSON; resolveLevel tolerates absent levels.
          writersByLevel[canonical] = writersPerLevel(canonical, levels);
        }
      }

      const utilitySection = loaded.config["utility-subagents"];

      for (const [platform, entry] of Object.entries(
        resolveUtility(isUtilityTable(utilitySection) ? utilitySection : {})
      )) {
        const launch = withLaunch(platform, entry);

        utility[platform] =
          platform === "agy"
            ? { ...launch, launchAs: `${launch.launchAs}${AGY_SELF_NOTE}` }
            : launch;
      }

      if (host && !utility[normalizeProvider(host)]) {
        problems.push(
          `Missing required entry "utility-subagents.${host}" (${HINT}).`
        );
      }

      if (host && !writers[normalizeProvider(host)]) {
        problems.push(
          `Missing required entry "write-subagents.${host}" (${HINT}).`
        );
      }

      const readSection: unknown = loaded.config["read-delegates"];
      readDelegatesTable = present(
        isReadDelegateTable(readSection) ? readSection : undefined,
        "read-delegates table"
      );
      sandboxRemoved =
        resolveRoster({
          level,
          readDelegates: readDelegatesTable,
          orchestrator: host ? { platform: host } : null,
          ...(liveness && { liveness }),
          ...(sandboxSupported && { sandboxSupported }),
        }).underfill?.sandboxUnsupported ?? [];
    }
  } catch (error) {
    problems = [errorText(error)];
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
    writers,
    utility,
    sandboxRemoved,
    writeConcurrency,
    writersByLevel,
    readDelegates: readDelegateSummary(readDelegatesTable, host),
    ...(host && { instructions: hostInstructions(host, process.platform) }),
  };

  return { report, readDelegatesTable };
};

export const doctorReport = (
  session: string,
  skillRoot: string,
  requested?: unknown,
  host: ProviderKey | null = null,
  liveness?: Readonly<Record<string, boolean>>,
  sandboxSupported?: Readonly<Record<string, boolean>>,
  fold?: Fold
) =>
  readDoctor(
    session,
    skillRoot,
    requested,
    host,
    liveness,
    sandboxSupported,
    fold
  ).report;

export const doctorReportWithProbe = async (
  session: string,
  skillRoot: string,
  requested?: unknown,
  host: ProviderKey | null = null,
  liveness?: Readonly<Record<string, boolean>>,
  sandboxSupported?: Readonly<Record<string, boolean>>,
  fold?: Fold,
  probeDeps?: ProbeDeps
) => {
  const { report, readDelegatesTable } = readDoctor(
    session,
    skillRoot,
    requested,
    host,
    liveness,
    sandboxSupported,
    fold
  );

  if (report.config.problems.length) {
    return report;
  }

  const targets = Object.entries(readDelegatesTable).flatMap(
    ([key, delegate]) => {
      const provider = normalizeProvider(key);

      return isProviderId(provider)
        ? [
            {
              provider,
              sandboxRequired:
                delegate.sandbox !== false &&
                SPECS[provider].sandbox !== undefined,
            },
          ]
        : [];
    }
  );

  const probe = await probeProviders(targets, probeDeps);

  return {
    ...report,
    ...probe,
    // A probe failure ranks below every static doctor reason.
    ...(probe.probeSummary.failed &&
      report.reason === undefined && { ok: false, reason: "probe-failed" }),
  };
};
