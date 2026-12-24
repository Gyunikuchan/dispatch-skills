// The `--view retro` slice: the stored retro notes by component, and the grounding rounds by phase.

import { errorMessage } from "../../../../skills/dispatch/scripts/lib/fs-ext.ts";
import { isRecord } from "../../../../skills/dispatch/scripts/lib/json.ts";
import { stateRel } from "../../../../skills/dispatch/scripts/lib/session-paths.ts";
import { COMPONENTS } from "../../../../skills/dispatch/scripts/toolkit/domain/components.ts";
import { DASH } from "../../../../skills/dispatch/scripts/toolkit/domain/format.ts";
import {
  groundingPhaseOf,
  retroObservations,
  shippedPathOf,
  shippedRule,
} from "../../../../skills/dispatch/scripts/toolkit/domain/retro-notes.ts";
import type { RetroRejection } from "../../../../skills/dispatch/scripts/toolkit/domain/retro-notes.ts";
import {
  cell,
  changedLabel,
  COMPONENT_ROOT,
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

interface Retro {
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
  (typeof value === "string" && oneLine(value)) || DASH;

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
export const loadRetro = (
  ports: Ports,
  dir: string,
  session: string | undefined,
  changedSince: ChangedSince
): Retro => {
  const skipped: Retro["skipped"] = [];
  const rounds: GroundingRound[] = [];

  const buckets = new Map<
    string,
    { notes: RetroNote[]; ends: Map<string, Date | null> }
  >();

  let sessions = 0;
  let notes = 0;
  let refused = 0;

  for (const target of sessionDirs(ports, dir, session)) {
    const entry = readSessionFile(
      ports,
      target,
      stateRel("retro.json"),
      parseRetro
    );

    if ("skipped" in entry) {
      skipped.push({ folder: entry.folder, reason: entry.skipped });
      continue;
    }

    sessions += 1;

    const end = storedEnd(ports, `${target.path}/${REPORT_FILE}`);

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

export const renderRetro = (retro: Retro) => {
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

  lines.push(...skippedLines(retro.skipped));

  if (retro.refused > 0) {
    lines.push(
      "",
      "Refused notes print their raw text, which can be private; check it before you share this output."
    );
  }

  return `${lines.join("\n")}\n`;
};
