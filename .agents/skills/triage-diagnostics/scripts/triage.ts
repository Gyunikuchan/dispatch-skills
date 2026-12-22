import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

export interface TriageFinding {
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

export type ChangedState =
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

export interface Triage {
  sessions: number;
  skipped: { folder: string; reason: string }[];
  groups: Group[];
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
const SCHEMA_VERSION = 4;

/** Section keys that name more than one stored value; any other key names the top-level `reportData` key of the same name. */
const SECTION_MAP = new Map<string, (report: JsonRecord) => JsonValue>([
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
  ["reconcile", (report) => report["reconcile"] ?? null],
]);

const FOLDER_TIME_RE =
  /^(?<year>\d{4})(?<month>\d{2})(?<day>\d{2})T(?<hour>\d{2})(?<minute>\d{2})Z/u;

const SPACES_RE = /\s+/gu;

type JsonValue = string | number | boolean | null | JsonValue[] | JsonRecord;

interface JsonRecord {
  [key: string]: JsonValue | undefined;
}

const isRecord = (value: unknown): value is JsonRecord =>
  Object.prototype.toString.call(value) === "[object Object]";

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

type ReportEntry = { folder: string; report: JsonRecord } | Skipped;

/** Parses a stored report that this script can read: an object of the current schema that is not truncated. */
const parseReport = (folder: string, text: string): ReportEntry => {
  let parsed: unknown;

  try {
    parsed = JSON.parse(text);
  } catch (error) {
    return {
      folder,
      skipped: `malformed: ${error instanceof Error ? error.message : String(error)}`,
    };
  }

  if (!isRecord(parsed)) {
    return { folder, skipped: "malformed: not an object" };
  }

  if (parsed["truncated"] === true) {
    return { folder, skipped: "truncated" };
  }

  if (parsed["schemaVersion"] !== SCHEMA_VERSION) {
    return {
      folder,
      skipped: `malformed: unsupported schemaVersion ${JSON.stringify(parsed["schemaVersion"])}`,
    };
  }

  return { folder, report: parsed };
};

const parseSession = (folder: string, text: string): Session => {
  const entry = parseReport(folder, text);

  if ("skipped" in entry) {
    return entry;
  }

  const parsed = entry.report;
  const { findings } = parsed;

  if (!Array.isArray(findings)) {
    return { folder, skipped: "malformed: findings is not an array" };
  }

  try {
    return {
      folder,
      findings: findings.map(parseFinding),
      spanMs: parseSpanMs(parsed["summary"]),
      startMs: parseStartMs(parsed["provenance"]),
    };
  } catch (error) {
    return {
      folder,
      skipped: `malformed: ${error instanceof Error ? error.message : String(error)}`,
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
        skipped: `unreadable: ${error instanceof Error ? error.message : String(error)}`,
      };
    }

    return text === null
      ? { folder, skipped: "no diagnostics.json" }
      : parse(folder, text);
  });

const sessionTargets = (ports: Ports, dir: string) =>
  ports
    .listDirs(dir)
    .toSorted()
    .map((folder) => ({
      folder,
      file: `${dir}/${folder}/diagnostics.json`,
    }));

/** Reads `<dir>/<session>/diagnostics.json` for every session folder; a folder that cannot yield findings becomes a skipped entry. */
export const loadSessions = (ports: Ports, dir: string): Session[] =>
  readEach(ports, sessionTargets(ports, dir), parseSession);

/** Reads the stored reports of one session folder (`session`) or of every session under `dir`. */
export const loadReports = (
  ports: Ports,
  dir: string,
  session?: string
): ReportEntry[] => {
  if (session === undefined) {
    return readEach(ports, sessionTargets(ports, dir), parseReport);
  }

  const folder = session.replaceAll("\\", "/").replace(/\/+$/u, "");

  return readEach(
    ports,
    [
      {
        folder: folder.split("/").pop() ?? folder,
        file: `${folder}/diagnostics.json`,
      },
    ],
    parseReport
  );
};

/** The section of one stored report, or `null` when that report lacks it. */
export const sectionOf = (report: JsonRecord, key: string): JsonValue =>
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
export const renderSections = (entries: ReportEntry[], key: string) =>
  entries
    .map((entry) =>
      "skipped" in entry
        ? `## ${entry.folder}\nskipped: ${entry.skipped}\n`
        : `## ${entry.folder}\n${JSON.stringify(sectionOf(entry.report, key), null, 2)}\n`
    )
    .join("\n");

interface FailedCheck {
  check: string;
  values: JsonValue[];
}

const failedChecks = (report: JsonRecord): FailedCheck[] => {
  const { reconcile } = report;

  return Array.isArray(reconcile)
    ? reconcile.flatMap((item) =>
        isRecord(item) && item["passed"] === false && isText(item["check"])
          ? [
              {
                check: item["check"],
                values: Array.isArray(item["values"]) ? item["values"] : [],
              },
            ]
          : []
      )
    : [];
};

/** Lists each session's failed reconciliation checks; a session with none prints nothing, a skipped one prints its skip line. */
export const renderReconcile = (entries: ReportEntry[]) => {
  const lines = entries.flatMap((entry) => {
    if ("skipped" in entry) {
      return [`${entry.folder}: skipped: ${entry.skipped}`];
    }

    return failedChecks(entry.report).map(
      ({ check, values }) =>
        `${entry.folder}: reconcile ${check}: ${values.map(String).join(" != ")}`
    );
  });

  return lines.length === 0
    ? "No failed reconciliation checks.\n"
    : `${lines.join("\n")}\n`;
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
  }
) => {
  let entries: ReportEntry[];

  try {
    entries = loadReports(ports, values.dir ?? DEFAULT_DIR, values.session);
  } catch (error) {
    ports.stderr(
      `Cannot read sessions directory: ${error instanceof Error ? error.message : String(error)}\n`
    );

    return 1;
  }

  const key = values.section;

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
  "Usage: node triage.ts [--dir <sessions>] [--json] | --section <key> [--session <dir>] | --view reconcile";

/** Prints the triage of every session diagnostics report under `--dir` as Markdown, or as JSON with `--json`; `--section` and `--view` print slices of the stored reports instead. */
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

    if (values.view !== undefined && values.view !== "reconcile") {
      throw new Error(`unknown view "${values.view}"; views: reconcile`);
    }

    if (
      values.session !== undefined &&
      values.section === undefined &&
      values.view === undefined
    ) {
      throw new Error("--session needs --section or --view");
    }
  } catch (error) {
    ports.stderr(
      `${USAGE}; ${error instanceof Error ? error.message : String(error)}\n`
    );

    return 2;
  }

  if (values.section !== undefined || values.view !== undefined) {
    return printSlice(ports, values);
  }

  let sessions: Session[];

  try {
    sessions = loadSessions(ports, values.dir ?? DEFAULT_DIR);
  } catch (error) {
    ports.stderr(
      `Cannot read sessions directory: ${error instanceof Error ? error.message : String(error)}\n`
    );

    return 1;
  }

  const triage = aggregate(sessions, gitChangedSince(ports));

  ports.stdout(
    values.json === true
      ? `${JSON.stringify(triage, null, 2)}\n`
      : renderMarkdown(triage)
  );

  return 0;
};

// NOTE: Node resolves symlinks for import.meta.url but not argv[1]; compare real paths so `.claude/skills` symlinks run.
export const isEntry = (
  argvPath: string | undefined,
  realpath: (file: string) => string = fs.realpathSync,
  moduleUrl = import.meta.url
) =>
  argvPath !== undefined &&
  pathToFileURL(realpath(path.resolve(argvPath))).href === moduleUrl;

if (isEntry(process.argv[1])) {
  process.exitCode = main(process.argv.slice(2));
}
