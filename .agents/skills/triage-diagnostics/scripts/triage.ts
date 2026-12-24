import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";

import {
  errorMessage,
  toPosixPath,
} from "../../../../skills/dispatch/scripts/lib/fs-ext.ts";
import { isRecord } from "../../../../skills/dispatch/scripts/lib/json.ts";
import type {
  JsonObject,
  JsonValue,
} from "../../../../skills/dispatch/scripts/lib/json.ts";
import { isEntry } from "../../../../skills/dispatch/scripts/lib/node-fs-ext.ts";
import { formatCost } from "../../../../skills/dispatch/scripts/lib/pricing.ts";
import { COMPONENTS } from "../../../../skills/dispatch/scripts/toolkit/domain/components.ts";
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
import {
  groundingPhaseOf,
  retroObservations,
  shippedPathOf,
  shippedRule,
} from "../../../../skills/dispatch/scripts/toolkit/domain/retro-notes.ts";
import type { RetroRejection } from "../../../../skills/dispatch/scripts/toolkit/domain/retro-notes.ts";

type StoredSummary = NonNullable<StoredReport["summary"]>;

type StoredRebuilds = NonNullable<StoredSummary["cacheRebuilds"]>;

interface TriageFinding {
  code: string;
  component: string;
  evidence: string;
  /** The increment run that the report cites; a missing number is run 1. */
  run?: number;
}

/** `spanMs` is the stored capture span when it is exact or a lower bound, else `null`. `startMs` is the stored run start, else `null` (the folder timestamp then applies). */
export type Session =
  | {
      folder: string;
      findings: TriageFinding[];
      spanMs: number | null;
      startMs?: number | null;
    }
  | { folder: string; skipped: string };

type ChangedState =
  | { state: "yes"; sha: string }
  | { state: "no" }
  | { state: "n/a" };

export type ChangedSince = (component: string, runEnd: Date) => ChangedState;

export interface Group {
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

export interface Ports {
  listDirs: (dir: string) => string[];
  /** Returns `null` when the file is absent; throws when it is unreadable. */
  readText: (file: string) => string | null;
  /** Returns Git stdout, or `null` when Git is absent or exits non-zero. */
  gitLog: (args: string[]) => string | null;
  stdout: (text: string) => void;
  stderr: (text: string) => void;
}

const DEFAULT_DIR = ".scratch/dispatch-skills";
const COMPONENT_ROOT = "skills/dispatch";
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

const SPACES_RE = /\s+/gu;

const isText = (value: unknown): value is string =>
  Object.prototype.toString.call(value) === "[object String]";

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

/** Takes the summary of a report of any schema version. */
const parseSpanMs = (summary: unknown) => {
  const span = isRecord(summary) ? summary["captureSpanMs"] : null;

  if (
    isRecord(span) &&
    (span["state"] === "exact" || span["state"] === "lowerBound") &&
    typeof span["value"] === "number" &&
    Number.isFinite(span["value"])
  ) {
    return span["value"];
  }

  return null;
};

/** The `provenance.startedAt` text value as epoch milliseconds; `null` unless its state is `value`. A `value` state that is not a valid date is malformed. */
const parseStartMs = (provenance: unknown) => {
  const started = isRecord(provenance) ? provenance["startedAt"] : null;

  if (!isRecord(started) || started["state"] !== "value") {
    return null;
  }

  const ms = isText(started["value"])
    ? Date.parse(started["value"])
    : Number.NaN;

  if (!Number.isFinite(ms)) {
    throw new TypeError("provenance.startedAt is not a valid date");
  }

  return ms;
};

const parseFinding = (value: unknown, index: number) => {
  if (
    !isRecord(value) ||
    !isText(value["code"]) ||
    !isText(value["component"]) ||
    !isText(value["evidence"])
  ) {
    throw new Error(
      `findings[${index}] lacks string code, component or evidence`
    );
  }

  return {
    code: value["code"],
    component: value["component"],
    evidence: value["evidence"].replaceAll(SPACES_RE, " ").trim(),
    run:
      typeof value["run"] === "number" && Number.isFinite(value["run"])
        ? value["run"]
        : 1,
  } satisfies TriageFinding;
};

interface Skipped {
  folder: string;
  skipped: string;
}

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

const readEach = <T extends Skipped | object>(
  ports: Ports,
  targets: { folder: string; file: string }[],
  parse: (folder: string, text: string) => T
): (T | Skipped)[] =>
  targets.map(({ folder, file }) => {
    let text: string | null;

    try {
      text = ports.readText(file);
    } catch (error) {
      return {
        folder,
        skipped: `unreadable: ${errorMessage(error)}`,
      };
    }

    return text === null
      ? { folder, skipped: `no ${path.posix.basename(file)}` }
      : parse(folder, text);
  });

const sessionTargets = (ports: Ports, dir: string, name = "diagnostics.json") =>
  ports
    .listDirs(dir)
    .toSorted()
    .map((folder) => ({
      folder,
      file: `${dir}/${folder}/${name}`,
    }));

const targetsOf = (
  ports: Ports,
  dir: string,
  session: string | undefined,
  name: string
) => {
  if (session === undefined) {
    return sessionTargets(ports, dir, name);
  }

  const folder = toPosixPath(session).replace(/\/+$/u, "");

  return [
    {
      folder: folder.split("/").pop() ?? folder,
      file: `${folder}/${name}`,
    },
  ];
};

/** Reads `<dir>/<session>/diagnostics.json` for every session folder; a folder that cannot yield findings becomes a skipped entry. */
export const loadSessions = (ports: Ports, dir: string): Session[] =>
  readEach(ports, sessionTargets(ports, dir), parseSession);

/** Reads the stored reports of one session folder (`session`) or of every session under `dir`. */
const loadReports = (
  ports: Ports,
  dir: string,
  session?: string
): ReportEntry[] =>
  readEach(
    ports,
    targetsOf(ports, dir, session, "diagnostics.json"),
    parseReport
  );

/** The section of one stored report, or `null` when that report lacks it. */
export const sectionOf = (report: JsonObject, key: string): JsonValue =>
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

const newestRunEnd = (ends: (Date | null)[]) => {
  if (ends.length === 0 || ends.includes(null)) {
    return null;
  }

  return new Date(Math.max(...ends.map((end) => end?.getTime() ?? 0)));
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
      if ((item.run ?? 1) <= 1) {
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

    const end = runEnd(session.folder, session.spanMs, session.startMs ?? null);

    for (const item of session.findings) {
      const isCopy =
        (item.run ?? 1) > 1 &&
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

const cell = (text: string) => text.replaceAll("|", String.raw`\|`);

const changedLabel = (changed: ChangedState) =>
  changed.state === "yes" ? `yes (${changed.sha})` : changed.state;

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

const tableRow = (cells: (string | number)[]) => `| ${cells.join(" | ")} |`;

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

  if (skipped.length > 0) {
    lines.push(
      "",
      "## Skipped",
      ...skipped.map((entry) => `- ${entry.folder}: ${entry.reason}`)
    );
  }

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

  if (triage.skipped.length > 0) {
    lines.push(
      "",
      "## Skipped",
      ...triage.skipped.map((entry) => `- ${entry.folder}: ${entry.reason}`)
    );
  }

  return `${lines.join("\n")}\n`;
};

/** Asks Git for the newest commit to the component after the run end; any Git failure or unsafe component gives `n/a`. */
const gitChangedSince =
  (ports: Ports): ChangedSince =>
  (component, end) => {
    const segments = component.split("/");

    // NOTE: the component comes from stored JSON, so keep it inside skills/dispatch.
    if (
      component === "" ||
      path.posix.isAbsolute(component) ||
      segments.some((segment) => segment === ".." || segment === "")
    ) {
      return { state: "n/a" };
    }

    const sha = ports.gitLog([
      "log",
      "-1",
      "--format=%h",
      `--since=${end.toISOString()}`,
      "--",
      `${COMPONENT_ROOT}/${component}`,
    ]);

    if (sha === null) {
      return { state: "n/a" };
    }

    return sha.trim() === ""
      ? { state: "no" }
      : { state: "yes", sha: sha.trim() };
  };

// SECTION: Retro view

interface RetroNote {
  session: string;
  id: string;
  category: string;
  /** `null` for a refused note, a note without a rule and a rule whose heading the shipped file lacks. */
  rule: string | null;
  evidence: string;
  impact: string;
  proposedFix: string;
  refused: RetroRejection | null;
}

/** `null` marks a value that the evidence text does not give. */
interface GroundingRound {
  phase: string;
  session: string;
  changed: number | null;
  missed: number | null;
  host: string | null;
  explorer: string | null;
  evidence: string;
  impact: string;
  proposedFix: string;
  refused: RetroRejection | null;
}

interface RetroGroup {
  component: string;
  sessions: number;
  changedSince: ChangedState;
  notes: RetroNote[];
}

export interface Retro {
  sessions: number;
  notes: number;
  refused: number;
  groups: RetroGroup[];
  rounds: GroundingRound[];
  skipped: { folder: string; reason: string }[];
}

const GROUNDING_RE =
  /^changed (?<changed>\d+), missed (?<missed>\d+), host (?<host>[^\s;]+), explorer (?<explorer>[^\s;]+);/u;

const rawText = (value: unknown) =>
  (isText(value) && value.replaceAll(SPACES_RE, " ").trim()) || DASH;

/** The stored start plus the stored span of a report of any schema version; `null` unless both are stored. */
const storedEnd = (ports: Ports, file: string) => {
  try {
    const report: unknown = JSON.parse(ports.readText(file) ?? "null");

    if (!isRecord(report)) {
      return null;
    }

    const start = parseStartMs(report["provenance"]);
    const span = parseSpanMs(report["summary"]);

    return start === null || span === null ? null : new Date(start + span);
  } catch {
    // NOTE: a report that cannot be read stores no end; the notes of the session stay.
    return null;
  }
};

const parseRetro = (
  folder: string,
  text: string
): { folder: string; items: unknown[] } | Skipped => {
  let parsed: unknown;

  try {
    parsed = JSON.parse(text);
  } catch (error) {
    return {
      folder,
      skipped: `malformed: ${errorMessage(error)}`,
    };
  }

  return Array.isArray(parsed)
    ? { folder, items: parsed }
    : { folder, skipped: "malformed: not an array" };
};

/** The notes of one session in file order, each with the component that groups it. */
const notesOf = (
  ports: Ports,
  session: string,
  items: unknown[]
): (RetroNote & { component: string })[] => {
  const { values, rejections } = retroObservations(items);
  const refusals = new Map(rejections.map((entry) => [entry.position, entry]));
  const accepted = values.values();

  return items.flatMap((item, index): (RetroNote & { component: string })[] => {
    const refusal = refusals.get(index + 1);

    if (refusal === undefined) {
      const { value } = accepted.next();

      if (value === undefined) {
        return [];
      }

      const rule =
        value.rule === undefined
          ? undefined
          : shippedRule(value.rule, (component) =>
              ports.readText(`${COMPONENT_ROOT}/${component}`)
            );

      return [{ ...value, session, rule: rule ?? null, refused: null }];
    }

    const row = isRecord(item) ? item : {};

    return [
      {
        session,
        id: refusal.id ?? `note ${refusal.position}`,
        component: shippedPathOf(rawText(row["component"])),
        category: rawText(row["category"]),
        rule: null,
        evidence: rawText(row["evidence"]),
        impact: rawText(row["impact"]),
        proposedFix: rawText(row["proposedFix"]),
        refused: refusal.reason,
      },
    ];
  });
};

const roundOf = (
  phase: string,
  { session, evidence, impact, proposedFix, refused }: RetroNote
): GroundingRound => {
  const parts = GROUNDING_RE.exec(evidence)?.groups;

  return {
    phase,
    session,
    changed: parts === undefined ? null : Number(parts["changed"]),
    missed: parts === undefined ? null : Number(parts["missed"]),
    host: parts?.["host"] ?? null,
    explorer: parts?.["explorer"] ?? null,
    evidence,
    impact,
    proposedFix,
    refused,
  };
};

/** Reads `retro.json` of the sessions: grounding notes become rounds by phase, every other note joins its component group. */
const loadRetro = (
  ports: Ports,
  dir: string,
  session: string | undefined,
  changedSince: ChangedSince
): Retro => {
  const targets = targetsOf(ports, dir, session, ".state/retro.json");
  const entries = readEach(ports, targets, parseRetro);
  const skipped: Retro["skipped"] = [];
  const rounds: GroundingRound[] = [];

  const buckets = new Map<
    string,
    { notes: RetroNote[]; ends: Map<string, Date | null> }
  >();

  let sessions = 0;
  let notes = 0;
  let refused = 0;

  for (const [index, entry] of entries.entries()) {
    if ("skipped" in entry) {
      skipped.push({ folder: entry.folder, reason: entry.skipped });
      continue;
    }

    sessions += 1;

    const end = storedEnd(
      ports,
      `${path.posix.dirname(path.posix.dirname(targets[index]?.file ?? ""))}/diagnostics.json`
    );

    for (const { component, ...note } of notesOf(
      ports,
      entry.folder,
      entry.items
    )) {
      notes += 1;
      refused += note.refused === null ? 0 : 1;

      const phase = groundingPhaseOf(note);

      if (phase !== undefined) {
        rounds.push(roundOf(phase, note));
        continue;
      }

      const bucket = buckets.get(component) ?? {
        notes: [],
        ends: new Map<string, Date | null>(),
      };

      bucket.notes.push(note);
      bucket.ends.set(entry.folder, end);
      buckets.set(component, bucket);
    }
  }

  const groups = [...buckets].map(([component, bucket]): RetroGroup => {
    const newest = newestRunEnd([...bucket.ends.values()]);

    return {
      component,
      sessions: bucket.ends.size,
      changedSince:
        newest === null || !COMPONENTS.has(component)
          ? { state: "n/a" }
          : changedSince(component, newest),
      notes: bucket.notes,
    };
  });

  groups.sort(
    (left, right) =>
      right.sessions - left.sessions ||
      right.notes.length - left.notes.length ||
      left.component.localeCompare(right.component)
  );

  // NOTE: the sort is stable, so each phase keeps the session folder order, which is the date order.
  rounds.sort((left, right) => left.phase.localeCompare(right.phase));

  return { sessions, notes, refused, groups, rounds, skipped };
};

const ROUND_COLUMNS = [
  "Session",
  "Changed",
  "Missed",
  "Host model",
  "Explorer model",
  "Evidence",
  "Impact",
  "Proposed fix",
  "Refused",
];

const roundRow = (round: GroundingRound) =>
  tableRow([
    cell(round.session),
    round.changed ?? DASH,
    round.missed ?? DASH,
    cell(round.host ?? DASH),
    cell(round.explorer ?? DASH),
    cell(round.evidence),
    cell(round.impact),
    cell(round.proposedFix),
    round.refused === null ? "" : `refused: ${round.refused}`,
  ]);

const noteLines = (note: RetroNote) => [
  `- ${note.session} · ${note.id} · ${note.category}`,
  ...(note.rule === null ? [] : [`  - rule: ${note.rule}`]),
  `  - evidence: ${note.evidence}`,
  `  - impact: ${note.impact}`,
  `  - proposed fix: ${note.proposedFix}`,
  ...(note.refused === null ? [] : [`  - refused: ${note.refused}`]),
];

const renderRetro = (retro: Retro) => {
  const lines = [
    `# Retro notes: ${retro.sessions} sessions, ${retro.notes} notes, ${retro.refused} refused, ${retro.skipped.length} skipped`,
    "| Component | Sessions | Notes | Changed since |",
    "| --- | --- | --- | --- |",
    ...retro.groups.map((group) =>
      tableRow([
        cell(group.component),
        group.sessions,
        group.notes.length,
        changedLabel(group.changedSince),
      ])
    ),
  ];

  for (const group of retro.groups) {
    lines.push("", `### ${group.component}`, ...group.notes.flatMap(noteLines));
  }

  if (retro.rounds.length > 0) {
    lines.push("", "## Grounding rounds");

    for (const [phase, rounds] of Map.groupBy(
      retro.rounds,
      (round) => round.phase
    )) {
      lines.push(
        "",
        `### ${phase}`,
        tableRow(ROUND_COLUMNS),
        tableRow(ROUND_COLUMNS.map(() => "---")),
        ...rounds.map(roundRow)
      );
    }
  }

  if (retro.skipped.length > 0) {
    lines.push(
      "",
      "## Skipped",
      ...retro.skipped.map((entry) => `- ${entry.folder}: ${entry.reason}`)
    );
  }

  if (retro.refused > 0) {
    lines.push(
      "",
      "Refused notes print their raw text, which can be private; check it before you share this output."
    );
  }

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
  let retro: Retro;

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
