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
import { hostInstructions, launchLine } from "../lib/platform.ts";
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
  ReasoningEntry,
  ResolvedSubagent,
  ResolvedUtility,
  SubagentEntry,
} from "../policy/roster.ts";
import { SPECS, isProviderId } from "../providers/index.ts";
import { probeProviders } from "../providers/probe.ts";
import type { ProbeDeps } from "../providers/probe.ts";
import { diagnosticsOn } from "./diagnostics-capture.ts";
import { foldLedger, latest } from "./ledger.ts";
import type { Fold } from "./ledger.ts";
import {
  isCodingTable,
  isLevel,
  isReasoningTable,
  isUtilityTable,
  present,
} from "./narrow.ts";
import { ToolError } from "./output.ts";

const withLaunch = <T extends ResolvedSubagent>(entry: T) => ({
  ...entry,
  launchAs: launchLine(entry.models, entry.effort),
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

/** Coding launch per run level, so the host relaunches after a level re-assessment without another doctor call. */
const codingPerLevel = (levels: LevelMap<SubagentEntry>) =>
  Object.fromEntries(
    LEVELS.flatMap((level) => {
      const entry = resolveLevel(levels, level);

      return entry ? [[level, withLaunch(resolveSubagent(entry))]] : [];
    })
  );

/** Pinnable reasoning providers: a native-only provider serves only its own host. */
const reasoningSummary = (
  table: Readonly<Record<string, ReasoningEntry>>,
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
  const coding: Record<string, ResolvedSubagent & { launchAs: string }> = {};

  const codingByLevel: Record<string, ReturnType<typeof codingPerLevel>> = {};

  const utility: Record<string, ResolvedUtility & { launchAs: string }> = {};

  let sandboxRemoved: string[] = [];
  let writeConcurrency = DEFAULT_WRITE_CONCURRENCY;

  let reasoningTable: Readonly<Record<string, ReasoningEntry>> = {};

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
      const codingSection = loaded.config["coding"];

      // NOTE: a declared host sees only its own entries; the host needs no other platform's launch lines.
      for (const [platform, levels] of Object.entries(
        isCodingTable(codingSection) ? codingSection : {}
      )) {
        const canonical = normalizeProvider(platform);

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

      const utilitySection = loaded.config["utility"];

      for (const [platform, entry] of Object.entries(
        resolveUtility(isUtilityTable(utilitySection) ? utilitySection : {})
      )) {
        if (!host || normalizeProvider(platform) === host) {
          utility[platform] = withLaunch(entry);
        }
      }

      if (host && !utility[normalizeProvider(host)]) {
        problems.push(`Missing required entry "utility.${host}" (${HINT}).`);
      }

      if (host && !coding[normalizeProvider(host)]) {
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
    coding,
    utility,
    sandboxRemoved,
    writeConcurrency,
    codingByLevel,
    reasoning: reasoningSummary(reasoningTable, host),
    ...(host && {
      instructions: hostInstructions(
        host,
        process.platform,
        diagnosticsOn(skillRoot)
      ),
    }),
  };

  return { report, reasoningTable };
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
  const { report, reasoningTable } = readDoctor(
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

  const targets = Object.entries(reasoningTable).flatMap(([key, delegate]) => {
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
  });

  const probe = await probeProviders(targets, probeDeps);

  return {
    ...report,
    ...probe,
    // A probe failure ranks below every static doctor reason.
    ...(probe.probeSummary.failed &&
      report.reason === undefined && { ok: false, reason: "probe-failed" }),
  };
};
