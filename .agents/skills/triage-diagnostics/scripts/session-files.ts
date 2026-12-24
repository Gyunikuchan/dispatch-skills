// Reads session folders and dates components, for every view of the triage script.

import path from "node:path";

import {
  errorMessage,
  toPosixPath,
} from "../../../../skills/dispatch/scripts/lib/fs-ext.ts";
import { isRecord } from "../../../../skills/dispatch/scripts/lib/json.ts";

export interface Ports {
  listDirs: (dir: string) => string[];
  /** Returns `null` when the file is absent; throws when it is unreadable. */
  readText: (file: string) => string | null;
  /** Returns Git stdout, or `null` when Git is absent or exits non-zero. */
  gitLog: (args: string[]) => string | null;
  stdout: (text: string) => void;
  stderr: (text: string) => void;
}

export const COMPONENT_ROOT = "skills/dispatch";

// SECTION: Session folders

export const REPORT_FILE = "diagnostics.json";

export interface Skipped {
  folder: string;
  skipped: string;
}

interface SessionDir {
  folder: string;
  path: string;
}

/** The one session folder `session`, or every session folder under `dir` by name. */
export const sessionDirs = (
  ports: Ports,
  dir: string,
  session?: string
): SessionDir[] => {
  if (session === undefined) {
    return ports
      .listDirs(dir)
      .toSorted()
      .map((folder) => ({ folder, path: `${dir}/${folder}` }));
  }

  const location = toPosixPath(session).replace(/\/+$/u, "");

  return [{ folder: path.posix.basename(location), path: location }];
};

/** Parses one file of a session; a file that is absent or unreadable makes the session skipped. */
export const readSessionFile = <T>(
  ports: Ports,
  session: SessionDir,
  name: string,
  parse: (folder: string, text: string) => T
): T | Skipped => {
  const { folder } = session;
  let text: string | null;

  try {
    text = ports.readText(`${session.path}/${name}`);
  } catch (error) {
    return { folder, skipped: `unreadable: ${errorMessage(error)}` };
  }

  return text === null
    ? { folder, skipped: `no ${path.posix.basename(name)}` }
    : parse(folder, text);
};

// SECTION: Run times

/** Takes the summary of a report of any schema version. */
export const parseSpanMs = (summary: unknown) => {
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
export const parseStartMs = (provenance: unknown) => {
  const started = isRecord(provenance) ? provenance["startedAt"] : null;

  if (!isRecord(started) || started["state"] !== "value") {
    return null;
  }

  const ms =
    typeof started["value"] === "string"
      ? Date.parse(started["value"])
      : Number.NaN;

  if (!Number.isFinite(ms)) {
    throw new TypeError("provenance.startedAt is not a valid date");
  }

  return ms;
};

export const newestRunEnd = (ends: (Date | null)[]) => {
  if (ends.length === 0 || ends.includes(null)) {
    return null;
  }

  return new Date(Math.max(...ends.map((end) => end?.getTime() ?? 0)));
};

// SECTION: Component changes

export type ChangedState =
  | { state: "yes"; sha: string }
  | { state: "no" }
  | { state: "n/a" };

export type ChangedSince = (component: string, runEnd: Date) => ChangedState;

/** Asks Git for the newest commit to the component after the run end; any Git failure or unsafe component gives `n/a`. */
export const gitChangedSince =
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

// SECTION: Markdown

/** Report text on one line. */
export const oneLine = (text: string) => text.replaceAll(/\s+/gu, " ").trim();

export const cell = (text: string) => text.replaceAll("|", String.raw`\|`);

export const changedLabel = (changed: ChangedState) =>
  changed.state === "yes" ? `yes (${changed.sha})` : changed.state;

export const tableRow = (cells: (string | number)[]) =>
  `| ${cells.join(" | ")} |`;

export const skippedLines = (
  skipped: readonly { folder: string; reason: string }[]
) =>
  skipped.length === 0
    ? []
    : [
        "",
        "## Skipped",
        ...skipped.map(({ folder, reason }) => `- ${folder}: ${reason}`),
      ];
