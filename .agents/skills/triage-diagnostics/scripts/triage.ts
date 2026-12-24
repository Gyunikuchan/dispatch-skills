import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { parseArgs } from "node:util";

import { formatCost } from "../../../../skills/dispatch/scripts/lib/cost.ts";
import { errorMessage } from "../../../../skills/dispatch/scripts/lib/fs-ext.ts";
import { isRecord } from "../../../../skills/dispatch/scripts/lib/json.ts";
import type {
  JsonObject,
  JsonValue,
} from "../../../../skills/dispatch/scripts/lib/json.ts";
import { isEntry } from "../../../../skills/dispatch/scripts/lib/node-fs-ext.ts";
import { parseDiagnostics } from "../../../../skills/dispatch/scripts/toolkit/domain/diagnostics-json.ts";
import type {
  Stored,
  StoredReport,
} from "../../../../skills/dispatch/scripts/toolkit/domain/diagnostics-json.ts";
import type {
  CostValue,
  TextValue,
} from "../../../../skills/dispatch/scripts/toolkit/domain/diagnostics-types.ts";
import {
  DASH,
  formatDuration,
} from "../../../../skills/dispatch/scripts/toolkit/domain/format.ts";
import {
  TIER_LABELS,
  TIERS,
} from "../../../../skills/dispatch/scripts/toolkit/domain/report-vocabulary.ts";
import type { DispatchTier } from "../../../../skills/dispatch/scripts/toolkit/domain/report-vocabulary.ts";
import { hasPartialCoverage } from "../../../../skills/dispatch/scripts/toolkit/domain/report-warnings.ts";
import { loadRetro, renderRetro } from "./retro-view.ts";
import {
  cell,
  changedLabel,
  gitChangedSince,
  newestRunEnd,
  oneLine,
  parseSpanMs,
  parseStartMs,
  readSessionFile,
  REPORT_FILE,
  sessionDirs,
  skippedLines,
  tableRow,
} from "./session-files.ts";
import type {
  ChangedSince,
  ChangedState,
  Ports,
  Skipped,
} from "./session-files.ts";

type StoredSummary = NonNullable<StoredReport["summary"]>;

type StoredRebuilds = NonNullable<StoredSummary["cacheRebuilds"]>;

interface TriageFinding {
  code: string;
  component: string;
  evidence: string;
  /** The increment run that the report cites; a missing number is run 1. */
  run: number;
}

/** `spanMs` is the stored capture span when it is exact or a lower bound, else `null`. `startMs` is the stored run start, else `null` (the folder timestamp then applies). */
export type Session =
  | {
      folder: string;
      findings: TriageFinding[];
      spanMs: number | null;
      startMs: number | null;
    }
  | { folder: string; skipped: string };

interface Group {
  code: string;
  component: string;
  runs: number;
  findings: number;
  changedSince: ChangedState;
  sessions: string[];
  evidence: string[];
}

interface Triage {
  sessions: number;
  skipped: { folder: string; reason: string }[];
  groups: Group[];
}

interface CostRange {
  low: number;
  high: number;
}

/** One session of `--view runs`; `null` marks an unmeasured value. */
interface RunRow {
  date: string | null;
  session: string;
  runs: number | null;
  verb: string | null;
  level: string | null;
  cost: CostRange | null;
  tiers: Partial<Record<DispatchTier, CostRange | null>>;
  cacheRebuilds: CostRange | null;
  cacheRebuildsPartial: boolean;
  elapsed: { ms: number; lowerBound: boolean } | null;
  reviewRounds: number | null;
  accepted: number | null;
  coverage: "partial" | "complete";
}

const DEFAULT_DIR = ".scratch/dispatch-skills";
const EVIDENCE_PER_GROUP = 3;
const SESSIONS_SHOWN = 3;

/** Section keys whose name differs from the stored key; any other key names the top-level `reportData` key of the same name. */
const SECTION_MAP = new Map<string, (report: JsonObject) => JsonValue>([
  [
    "yield",
    (report) => {
      const health = report["reviewHealth"];

      return isRecord(health)
        ? {
            yields: health["yields"] ?? null,
            yieldTotal: health["yieldTotal"] ?? null,
          }
        : null;
    },
  ],
  ["drivers", (report) => report["costDrivers"] ?? null],
  ["timing", (report) => report["roundTiming"] ?? null],
]);

const FOLDER_TIME_RE =
  /^(?<year>\d{4})(?<month>\d{2})(?<day>\d{2})T(?<hour>\d{2})(?<minute>\d{2})Z/u;

const folderStart = (folder: string) => {
  const parts = FOLDER_TIME_RE.exec(folder)?.groups;

  if (parts === undefined) {
    return null;
  }

  return Date.UTC(
    Number(parts["year"]),
    Number(parts["month"]) - 1,
    Number(parts["day"]),
    Number(parts["hour"]),
    Number(parts["minute"])
  );
};

/** The stored run start (else the folder timestamp) plus the stored span; `null` when neither start exists. */
const runEnd = (
  folder: string,
  spanMs: number | null,
  startMs: number | null
) => {
  const start = startMs ?? folderStart(folder);

  return start === null ? null : new Date(start + (spanMs ?? 0));
};

const parseFinding = (value: unknown, index: number) => {
  if (
    !isRecord(value) ||
    typeof value["code"] !== "string" ||
    typeof value["component"] !== "string" ||
    typeof value["evidence"] !== "string"
  ) {
    throw new Error(
      `findings[${index}] lacks string code, component or evidence`
    );
  }

  return {
    code: value["code"],
    component: value["component"],
    evidence: oneLine(value["evidence"]),
    run:
      typeof value["run"] === "number" && Number.isFinite(value["run"])
        ? value["run"]
        : 1,
  } satisfies TriageFinding;
};

type ReportEntry =
  | { folder: string; report: JsonObject & StoredReport }
  | Skipped;

const parseReport = (folder: string, text: string): ReportEntry => ({
  folder,
  ...parseDiagnostics(text),
});

const parseSession = (folder: string, text: string): Session => {
  const entry = parseReport(folder, text);

  if ("skipped" in entry) {
    return entry;
  }

  const report: StoredReport = entry.report;
  const { findings, summary } = report;

  if (!Array.isArray(findings)) {
    return { folder, skipped: "malformed: findings is not an array" };
  }

  try {
    return {
      folder,
      findings: findings.map(parseFinding),
      spanMs: parseSpanMs(summary),
      startMs: parseStartMs(report.provenance),
    };
  } catch (error) {
    return {
      folder,
      skipped: `malformed: ${errorMessage(error)}`,
    };
  }
};

/** Reads `<dir>/<session>/diagnostics.json` for every session folder; a folder that cannot yield findings becomes a skipped entry. */
export const loadSessions = (ports: Ports, dir: string): Session[] =>
  sessionDirs(ports, dir).map((target) =>
    readSessionFile(ports, target, REPORT_FILE, parseSession)
  );

/** Reads the stored reports of one session folder (`session`) or of every session under `dir`. */
const loadReports = (
  ports: Ports,
  dir: string,
  session?: string
): ReportEntry[] =>
  sessionDirs(ports, dir, session).map((target) =>
    readSessionFile(ports, target, REPORT_FILE, parseReport)
  );

/** The section of one stored report, or `null` when that report lacks it. */
const sectionOf = (report: JsonObject, key: string): JsonValue =>
  SECTION_MAP.get(key)?.(report) ?? report[key] ?? null;

/** Rejects a section key that no map entry or loaded report names; returns the error text. */
const unknownSection = (key: string, entries: ReportEntry[]) => {
  const topLevel = new Set(
    entries.flatMap((entry) =>
      "report" in entry ? Object.keys(entry.report) : []
    )
  );

  if (SECTION_MAP.has(key) || topLevel.has(key)) {
    return null;
  }

  return `Unknown section "${key}"; section keys: ${[...SECTION_MAP.keys()].join(", ")}; top-level keys: ${[...topLevel].toSorted().join(", ")}\n`;
};

/** Prints one section per session: a heading, then the section as JSON; a skipped session prints one skip line. */
const renderSections = (entries: ReportEntry[], key: string) =>
  entries
    .map((entry) =>
      "skipped" in entry
        ? `## ${entry.folder}\nskipped: ${entry.skipped}\n`
        : `## ${entry.folder}\n${JSON.stringify(sectionOf(entry.report, key), null, 2)}\n`
    )
    .join("\n");

const failedChecks = ({ reconcile = [] }: StoredReport) =>
  reconcile.filter(({ passed }) => passed === false);

/** Lists each session's failed reconciliation checks; a session with none prints nothing, a skipped one prints its skip line. */
const renderReconcile = (entries: ReportEntry[]) => {
  const lines = entries.flatMap((entry) => {
    if ("skipped" in entry) {
      return [`${entry.folder}: skipped: ${entry.skipped}`];
    }

    return failedChecks(entry.report).map(
      ({ check, values = [] }) =>
        `${entry.folder}: reconcile ${check}: ${values.join(" != ")}`
    );
  });

  return lines.length === 0
    ? "No failed reconciliation checks.\n"
    : `${lines.join("\n")}\n`;
};

const textOf = (text: Stored<TextValue> | undefined) =>
  text?.state === "value" ? (text.value ?? null) : null;

const costOf = (cost: Stored<CostValue> | undefined): CostRange | null =>
  cost !== undefined &&
  "low" in cost &&
  cost.low !== undefined &&
  cost.high !== undefined
    ? { low: cost.low, high: cost.high }
    : null;

/** A measured rebuild count of 0 costs 0, also when no cost is stored for it. */
const rebuildCostOf = ({ cost, count }: StoredRebuilds) =>
  costOf(cost) ??
  (count?.state === "exact" && count.value === 0 ? { low: 0, high: 0 } : null);

const elapsedOf = (summary: StoredSummary) => {
  const ms = parseSpanMs(summary);

  return ms === null
    ? null
    : { ms, lowerBound: summary.captureSpanMs?.state === "lowerBound" };
};

const runRowOf = (
  folder: string,
  startMs: number | null,
  summary: StoredSummary,
  { tiers = [], reviewHealth, warnings = [] }: StoredReport
): RunRow => {
  const { cacheRebuilds = {} } = summary;

  return {
    date: startMs === null ? null : new Date(startMs).toISOString(),
    session: folder,
    runs: summary.runs ?? null,
    verb: textOf(summary.verb),
    level: textOf(summary.level),
    cost: costOf(summary.cost),
    tiers: Object.fromEntries(
      TIERS.map((tier) => [
        tier,
        costOf(tiers.find((entry) => entry.tier === tier)?.cost),
      ])
    ),
    cacheRebuilds: rebuildCostOf(cacheRebuilds),
    cacheRebuildsPartial: cacheRebuilds.partial === true,
    elapsed: elapsedOf(summary),
    reviewRounds: reviewHealth?.rounds ?? null,
    accepted: reviewHealth?.yieldTotal?.accepted ?? null,
    coverage: hasPartialCoverage(warnings) ? "partial" : "complete",
  };
};

const parseRunRow = (
  folder: string,
  report: StoredReport
): { row: RunRow; startMs: number | null } | Skipped => {
  const { summary } = report;

  if (!isRecord(summary)) {
    return { folder, skipped: "malformed: summary is not an object" };
  }

  try {
    const startMs = parseStartMs(report.provenance) ?? folderStart(folder);

    return { startMs, row: runRowOf(folder, startMs, summary, report) };
  } catch (error) {
    return { folder, skipped: `malformed: ${errorMessage(error)}` };
  }
};

/** One row per readable session, newest first; a session without a start sorts last. */
const runsOf = (entries: ReportEntry[]) => {
  const parsed = entries.map((entry) =>
    "skipped" in entry ? entry : parseRunRow(entry.folder, entry.report)
  );

  return {
    sessions: parsed
      .flatMap((entry) => ("row" in entry ? [entry] : []))
      .toSorted(
        (left, right) =>
          (right.startMs ?? -Infinity) - (left.startMs ?? -Infinity) ||
          right.row.session.localeCompare(left.row.session)
      )
      .map((entry) => entry.row),
    skipped: parsed.flatMap((entry) =>
      "skipped" in entry
        ? [{ folder: entry.folder, reason: entry.skipped }]
        : []
    ),
  };
};

interface Bucket {
  code: string;
  component: string;
  findings: number;
  evidence: Set<string>;
  ends: Map<string, Date | null>;
}

const findingKey = (item: TriageFinding) =>
  JSON.stringify([item.code, item.component, item.evidence]);

/** Maps each run-1 finding to the sessions that hold it; a design report's copy of an increment finding has `run` above 1. */
const originalHolders = (sessions: Session[]) => {
  const holders = new Map<string, Set<string>>();

  for (const session of sessions) {
    if ("skipped" in session) {
      continue;
    }

    for (const item of session.findings) {
      if (item.run <= 1) {
        const key = findingKey(item);

        holders.set(
          key,
          (holders.get(key) ?? new Set<string>()).add(session.folder)
        );
      }
    }
  }

  return holders;
};

/** Groups findings by code plus component and ranks the groups by run count, then finding count; a copy whose original sits in another read session is left out. */
export const aggregate = (
  sessions: Session[],
  changedSince: ChangedSince
): Triage => {
  const buckets = new Map<string, Bucket>();
  const skipped: Triage["skipped"] = [];
  const holders = originalHolders(sessions);
  let counted = 0;

  for (const session of sessions) {
    if ("skipped" in session) {
      skipped.push({ folder: session.folder, reason: session.skipped });
      continue;
    }

    counted += 1;

    const end = runEnd(session.folder, session.spanMs, session.startMs);

    for (const item of session.findings) {
      const isCopy =
        item.run > 1 &&
        [...(holders.get(findingKey(item)) ?? [])].some(
          (folder) => folder !== session.folder
        );

      if (isCopy) {
        continue;
      }

      const key = JSON.stringify([item.code, item.component]);

      const bucket = buckets.get(key) ?? {
        code: item.code,
        component: item.component,
        findings: 0,
        evidence: new Set<string>(),
        ends: new Map<string, Date | null>(),
      };

      bucket.findings += 1;
      bucket.evidence.add(item.evidence);
      bucket.ends.set(session.folder, end);
      buckets.set(key, bucket);
    }
  }

  const groups = [...buckets.values()].map((bucket): Group => {
    const newest = newestRunEnd([...bucket.ends.values()]);

    return {
      code: bucket.code,
      component: bucket.component,
      runs: bucket.ends.size,
      findings: bucket.findings,
      changedSince:
        newest === null
          ? { state: "n/a" }
          : changedSince(bucket.component, newest),
      sessions: [...bucket.ends.keys()],
      evidence: [...bucket.evidence].slice(0, EVIDENCE_PER_GROUP),
    };
  });

  groups.sort(
    (left, right) =>
      right.runs - left.runs ||
      right.findings - left.findings ||
      left.code.localeCompare(right.code) ||
      left.component.localeCompare(right.component)
  );

  return { sessions: counted, skipped, groups };
};

const sessionLabel = (folder: string) =>
  FOLDER_TIME_RE.exec(folder)?.[0] ?? folder;

const sessionsLabel = (folders: string[]) => {
  const shown = folders.slice(0, SESSIONS_SHOWN).map(sessionLabel);

  return folders.length > SESSIONS_SHOWN
    ? [...shown, "…"].join(", ")
    : shown.join(", ");
};

const costCell = (cost: CostRange | null) =>
  cost === null ? DASH : formatCost(cost);

const elapsedCell = (elapsed: RunRow["elapsed"]) =>
  elapsed === null
    ? DASH
    : `${elapsed.lowerBound ? "≥" : ""}${formatDuration(elapsed.ms)}`;

/** The columns of the `--view runs` table: each header with its cell. */
const RUN_COLUMNS: readonly (readonly [
  header: string,
  cellOf: (run: RunRow) => string | number,
])[] = [
  ["Date", (run) => run.date?.slice(0, 10) ?? DASH],
  ["Session", (run) => cell(run.session)],
  ["Runs", (run) => run.runs ?? DASH],
  ["Verb", (run) => cell(run.verb ?? DASH)],
  ["Level", (run) => cell(run.level ?? DASH)],
  ["Cost", (run) => costCell(run.cost)],
  ...TIERS.map(
    (tier) =>
      [
        TIER_LABELS[tier],
        (run: RunRow) => costCell(run.tiers[tier] ?? null),
      ] as const
  ),
  [
    "Cache rebuilds",
    (run) =>
      `${costCell(run.cacheRebuilds)}${run.cacheRebuilds !== null && run.cacheRebuildsPartial ? " (partial)" : ""}`,
  ],
  ["Elapsed", (run) => elapsedCell(run.elapsed)],
  ["Review rounds", (run) => run.reviewRounds ?? DASH],
  ["Accepted", (run) => run.accepted ?? DASH],
  ["Coverage", (run) => run.coverage],
];

const renderRuns = ({ sessions, skipped }: ReturnType<typeof runsOf>) => {
  const lines = [
    `# Diagnostics runs: ${sessions.length} sessions, ${skipped.length} skipped`,
    tableRow(RUN_COLUMNS.map(([header]) => header)),
    tableRow(RUN_COLUMNS.map(() => "---")),
    ...sessions.map((run) =>
      tableRow(RUN_COLUMNS.map(([, cellOf]) => cellOf(run)))
    ),
  ];

  if (sessions.some((run) => (run.runs ?? 0) > 1)) {
    lines.push(
      "",
      "A row with Runs above 1 is a design report that includes its increments, so its values overlap the increment rows."
    );
  }

  lines.push(...skippedLines(skipped));

  return `${lines.join("\n")}\n`;
};

export const renderMarkdown = (triage: Triage) => {
  const lines = [
    `# Diagnostics triage: ${triage.sessions} sessions, ${triage.skipped.length} skipped`,
    "| Code | Component | Runs | Findings | Changed since | Sessions |",
    "| --- | --- | --- | --- | --- | --- |",
    ...triage.groups.map(
      (group) =>
        `| ${cell(group.code)} | ${cell(group.component)} | ${group.runs} | ${group.findings} | ${changedLabel(group.changedSince)} | ${sessionsLabel(group.sessions)} |`
    ),
  ];

  for (const group of triage.groups) {
    lines.push(
      "",
      `### ${group.code} ${group.component}`,
      ...group.evidence.map((evidence) => `- ${evidence}`)
    );
  }

  lines.push(...skippedLines(triage.skipped));

  return `${lines.join("\n")}\n`;
};

const reportUnreadableDir = (ports: Ports, error: unknown) => {
  ports.stderr(`Cannot read sessions directory: ${errorMessage(error)}\n`);

  return 1;
};

const printRetro = (
  ports: Ports,
  values: { dir?: string; json?: boolean; session?: string }
) => {
  let retro: ReturnType<typeof loadRetro>;

  try {
    retro = loadRetro(
      ports,
      values.dir ?? DEFAULT_DIR,
      values.session,
      gitChangedSince(ports)
    );
  } catch (error) {
    return reportUnreadableDir(ports, error);
  }

  ports.stdout(
    values.json === true
      ? `${JSON.stringify(retro, null, 2)}\n`
      : renderRetro(retro)
  );

  return 0;
};

const defaultPorts: Ports = {
  listDirs: (dir) =>
    fs
      .readdirSync(dir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name),
  readText: (file) => {
    try {
      return fs.readFileSync(file, "utf-8");
    } catch (error) {
      if (
        error instanceof Error &&
        "code" in error &&
        error.code === "ENOENT"
      ) {
        return null;
      }

      throw error;
    }
  },
  gitLog: (args) => {
    const result = spawnSync("git", args, { encoding: "utf-8" });

    return result.error === undefined && result.status === 0
      ? result.stdout
      : null;
  },
  stdout: (text) => {
    process.stdout.write(text);
  },
  stderr: (text) => {
    process.stderr.write(text);
  },
};

/** Prints `--section` or `--view` over the stored reports; returns the exit code. */
const printSlice = (
  ports: Ports,
  values: {
    dir?: string;
    json?: boolean;
    section?: string;
    session?: string;
    view?: string;
  }
) => {
  let entries: ReportEntry[];

  try {
    entries = loadReports(ports, values.dir ?? DEFAULT_DIR, values.session);
  } catch (error) {
    return reportUnreadableDir(ports, error);
  }

  const key = values.section;

  if (values.view === "runs") {
    const runs = runsOf(entries);

    ports.stdout(
      values.json === true
        ? `${JSON.stringify(runs, null, 2)}\n`
        : renderRuns(runs)
    );

    return 0;
  }

  if (key === undefined) {
    ports.stdout(renderReconcile(entries));

    return 0;
  }

  const problem = unknownSection(key, entries);

  if (problem !== null) {
    ports.stderr(problem);

    return 2;
  }

  ports.stdout(
    values.json === true
      ? `${JSON.stringify(
          entries.map((entry) =>
            "skipped" in entry
              ? entry
              : { folder: entry.folder, section: sectionOf(entry.report, key) }
          ),
          null,
          2
        )}\n`
      : renderSections(entries, key)
  );

  return 0;
};

const USAGE =
  "Usage: node triage.ts [--dir <sessions>] [--json] | --section <key> [--session <dir>] | --view reconcile [--session <dir>] | --view runs [--session <dir>] [--json] | --view retro [--session <dir>] [--json]";

/** Prints the triage of every session diagnostics report under `--dir` as Markdown, or as JSON with `--json`; `--section` and `--view` print slices of the stored reports instead, and `--view retro` prints the stored retro notes. */
export const main = (argv: string[], ports: Ports = defaultPorts) => {
  let values: {
    dir?: string;
    json?: boolean;
    section?: string;
    session?: string;
    view?: string;
  };

  try {
    ({ values } = parseArgs({
      args: argv,
      options: {
        dir: { type: "string" },
        json: { type: "boolean" },
        section: { type: "string" },
        session: { type: "string" },
        view: { type: "string" },
      },
      strict: true,
    }));

    if (values.section !== undefined && values.view !== undefined) {
      throw new Error("--section and --view exclude each other");
    }

    if (
      values.view !== undefined &&
      values.view !== "reconcile" &&
      values.view !== "retro" &&
      values.view !== "runs"
    ) {
      throw new Error(
        `unknown view "${values.view}"; views: reconcile, retro, runs`
      );
    }

    if (
      values.session !== undefined &&
      values.section === undefined &&
      values.view === undefined
    ) {
      throw new Error("--session needs --section or --view");
    }
  } catch (error) {
    ports.stderr(`${USAGE}; ${errorMessage(error)}\n`);

    return 2;
  }

  if (values.view === "retro") {
    return printRetro(ports, values);
  }

  if (values.section !== undefined || values.view !== undefined) {
    return printSlice(ports, values);
  }

  let sessions: Session[];

  try {
    sessions = loadSessions(ports, values.dir ?? DEFAULT_DIR);
  } catch (error) {
    return reportUnreadableDir(ports, error);
  }

  const triage = aggregate(sessions, gitChangedSince(ports));

  ports.stdout(
    values.json === true
      ? `${JSON.stringify(triage, null, 2)}\n`
      : renderMarkdown(triage)
  );

  return 0;
};

if (isEntry(import.meta.url)) {
  process.exitCode = main(process.argv.slice(2));
}
