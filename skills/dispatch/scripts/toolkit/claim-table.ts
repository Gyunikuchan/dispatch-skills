// Pure contract of the verification claim table; `verification-record.ts` owns the file reads, carry and warnings.

import { isNonBlank, isRecord } from "../lib/json.ts";
import type { JsonObject, JsonValue } from "../lib/json.ts";
import { isIssueId } from "./domain/ids.ts";
import { isEvidencePath, isPlainPath } from "./domain/relative-path.ts";
import { ToolError } from "./output.ts";
import { laneGroup } from "./verifier-lanes.ts";

export const GRADES = [
  "observed",
  "tested",
  "inspected",
  "not proved",
  "failed",
] as const;

type Grade = (typeof GRADES)[number];

export interface ClaimRow {
  id: string;
  req: string;
  claim: string;
  grade: Grade;
  cycle: number;
  evidence: string[];
  source: string[];
  action?: string;
  observed?: string;
  reason?: string;
  issue?: string;
  added?: true;
}

export interface LimitEntry {
  cycle: number;
  text: string;
}

/** A verifier concern as a claims file reports it. */
interface ReportedConcern {
  id: string;
  questions: string;
  evidence: string;
  alternative: string;
}

/** A stored concern; `reported` keeps the ID that the claims file gave when the append renumbered it. */
interface Concern extends ReportedConcern {
  cycle: number;
  reported?: string;
}

export interface ClaimTable {
  rows: ClaimRow[];
  limits: LimitEntry[];
  concerns: Concern[];
  /** Sorted IDs of every claim retired in this or an earlier cycle of the same target; a retired ID never holds a row again. */
  retired: string[];
}

export interface ClaimDocument {
  rows: ClaimRow[];
  limits: string[];
  retire: string[];
  concerns: ReportedConcern[];
}

export const CONCERN_ID = /^C[1-9]\d*$/u;

export const CONCERN_TEXT_KEYS = [
  "questions",
  "evidence",
  "alternative",
] as const;

// Governing REQ identifiers are whole tokens: `REQ-12` does not cover `REQ-1`, and a lowercase or prefixed form covers nothing.
const REQ_TOKEN = /(?<![A-Za-z0-9_-])REQ-\d+(?![A-Za-z0-9_])/gu;

/** The governing REQ identifiers that no `req` field names, in spec order. */
export const uncoveredReqs = (
  reqIds: readonly string[],
  reqFields: Iterable<string>
) => {
  const covered = new Set(
    [...reqFields].flatMap((field) => field.match(REQ_TOKEN) ?? [])
  );

  return reqIds.filter((id) => !covered.has(id));
};

const ROW_KEYS = [
  "id",
  "req",
  "claim",
  "grade",
  "evidence",
  "source",
  "action",
  "observed",
  "reason",
  "issue",
  "cycle",
];

const ROW_TEXT_KEYS = ["action", "observed", "reason", "issue"] as const;

const CITATION = /^(?<file>.+?)(?::(?<from>[1-9]\d*)(?:-(?<to>[1-9]\d*))?)?$/u;

/** A repository citation: `path`, `path:<n>` or `path:<n>-<m>`; relative, forward slashes, no `..`, no scheme. */
const isCitation = (value: unknown): value is string => {
  const { file, from, to } =
    (typeof value === "string" ? CITATION.exec(value)?.groups : undefined) ??
    {};

  return (
    file !== undefined &&
    isPlainPath(file) &&
    (to === undefined || Number(to) >= Number(from))
  );
};

type Json = JsonValue | undefined;

const isGrade = (value: Json): value is Grade =>
  GRADES.some((grade) => grade === value);

const isTextList = (
  value: Json,
  ok: (item: Json) => item is string
): value is string[] => Array.isArray(value) && value.every(ok);

type Refuse = (field: string, expected: string) => void;

// A list that the row already refused arrives undefined, so its grade checks skip.
type GradeFields = Partial<Record<(typeof ROW_TEXT_KEYS)[number], Json>> & {
  evidence: string[] | undefined;
  source: string[] | undefined;
};

/** Refuses every field that a row of this grade lacks, with what it needs. */
const refuseGradeGaps = (
  grade: Grade,
  { evidence, source, action, observed, reason, issue }: GradeFields,
  cycle: number,
  refuse: Refuse
) => {
  const blank = "a non-blank string";

  const need = (ok: boolean, field: string, expected: string) => {
    if (!ok) {
      refuse(field, `${expected} for grade ${grade}`);
    }
  };

  if (grade === "observed" || grade === "tested") {
    if (grade === "observed") {
      need(isNonBlank(action), "action", blank);
      need(isNonBlank(observed), "observed", blank);
    }

    // A `tested` row cites the check output it ran; a citation alone proves nothing.
    need(evidence?.length !== 0, "evidence", "at least one entry");
  } else if (grade === "inspected") {
    need(source?.length !== 0, "source", "at least one entry");
  } else if (grade === "not proved") {
    need(isNonBlank(reason), "reason", blank);
  } else {
    need(isIssueId(issue, cycle), "issue", `an issue ID ${cycle}:V<n>`);
  }
};

type RowCore = Pick<
  ClaimRow,
  "id" | "req" | "claim" | "grade" | "evidence" | "source"
>;

type RowParts = { [Key in keyof RowCore]: RowCore[Key] | undefined };

const isComplete = (parts: RowParts): parts is RowCore =>
  Object.values(parts).every((part) => part !== undefined);

/** The unknown keys and the wrongly typed optional fields of a row. */
const refuseStrayFields = (
  given: JsonObject,
  correction: boolean,
  refuse: Refuse
) => {
  // Only a verifier adds a row beyond the assigned list, so a corrections row never holds `added`.
  const allowed = correction ? ROW_KEYS : [...ROW_KEYS, "added"];

  for (const key of Object.keys(given)) {
    if (!allowed.includes(key)) {
      refuse(key, `no such field; allowed: ${allowed.join(", ")}`);
    }
  }

  for (const key of ROW_TEXT_KEYS) {
    if (given[key] !== undefined && !isNonBlank(given[key])) {
      refuse(key, "a non-blank string");
    }
  }

  if (given["added"] !== undefined && typeof given["added"] !== "boolean") {
    refuse("added", "a boolean");
  }
};

/** One row of a claims or corrections file; each missing or invalid field goes to `gaps` once, and a row with any gap returns undefined. `seen` maps each row id to the file of its latest use; a row id may repeat across the sequential files of one lane group but never within a file or across groups. */
const parseRow = (
  file: string,
  index: number,
  raw: unknown,
  cycle: number,
  seen: Map<string, string>,
  gaps: string[],
  correction: boolean
): ClaimRow | undefined => {
  const given: JsonObject = isRecord(raw) ? raw : {};
  const rawId = given["id"];
  const label = isNonBlank(rawId) ? rawId : "(no id)";
  const refused = new Map<string, string>();

  const refuse: Refuse = (field, expected) => {
    if (!refused.has(field)) {
      refused.set(
        field,
        `${file} row ${index} id ${label} field ${field} is invalid; expected ${expected}`
      );
    }
  };

  /** The value when it passes `ok`; else undefined and a gap. */
  const take = <T extends Json>(
    value: Json,
    ok: (item: Json) => item is T,
    field: string,
    expected: string
  ) => {
    const accepted = ok(value);

    if (!accepted) {
      refuse(field, expected);
    }

    return accepted ? value : undefined;
  };

  const id = take(
    rawId,
    (item): item is string => typeof item === "string" && /^\S+$/u.test(item),
    "id",
    "a non-blank string without whitespace"
  );

  const first = id === undefined ? undefined : seen.get(id);

  if (
    first !== undefined &&
    (first === file || laneGroup(first) !== laneGroup(file))
  ) {
    refuse("id", `an id not used by another row; first used in ${first}`);
  } else if (id !== undefined) {
    seen.set(id, file);
  }

  const { evidence = [], source = [] } = given;

  const parts: RowParts = {
    id,
    req: take(given["req"], isNonBlank, "req", "a non-blank string"),
    claim: take(given["claim"], isNonBlank, "claim", "a non-blank string"),
    grade: take(
      given["grade"],
      (item): item is Grade =>
        isGrade(item) && (!correction || item === "not proved"),
      "grade",
      correction ? "not proved" : `one of ${GRADES.join(", ")}`
    ),
    evidence: take(
      evidence,
      (item): item is string[] => isTextList(item, isEvidencePath),
      "evidence",
      "an array of session file paths or HTTPS links"
    ),
    source: take(
      source,
      (item): item is string[] => isTextList(item, isCitation),
      "source",
      'an array of path, path:<n> or path:<n>-<m> citations, for example ["src/a.ts:12"]'
    ),
  };

  refuseStrayFields(given, correction, refuse);

  if (parts.grade !== undefined) {
    refuseGradeGaps(
      parts.grade,
      { ...given, evidence: parts.evidence, source: parts.source },
      cycle,
      refuse
    );
  }

  gaps.push(...refused.values());

  if (refused.size > 0 || !isComplete(parts)) {
    return undefined;
  }

  const { action, observed, reason, issue } = given;

  return {
    ...parts,
    cycle,
    ...(isNonBlank(action) && { action }),
    ...(isNonBlank(observed) && { observed }),
    ...(isNonBlank(reason) && { reason }),
    ...(isNonBlank(issue) && { issue }),
    ...(given["added"] === true && { added: true as const }),
  };
};

/** The concerns of a claims file; every refusal names the concern index and the key. */
const parseConcerns = (
  list: unknown,
  refuse: (problem: string) => never
): ReportedConcern[] => {
  if (!Array.isArray(list)) {
    return refuse("key concerns must be an array of concern objects");
  }

  return list.map((entry: unknown, index) => {
    const label = `concern ${index}`;

    if (!isRecord(entry)) {
      return refuse(`${label} must be an object`);
    }

    for (const key of Object.keys(entry)) {
      if (key !== "id" && !CONCERN_TEXT_KEYS.some((name) => name === key)) {
        refuse(
          `${label} unknown key ${key}; allowed: id, ${CONCERN_TEXT_KEYS.join(", ")}`
        );
      }
    }

    const { id } = entry;

    if (typeof id !== "string" || !CONCERN_ID.test(id)) {
      return refuse(
        `${label} key id must be C<n>, n from 1 without a leading zero`
      );
    }

    const need = (key: (typeof CONCERN_TEXT_KEYS)[number]) => {
      const value = entry[key];

      return isNonBlank(value)
        ? value
        : refuse(`${label} key ${key} must be a non-blank string`);
    };

    return {
      id,
      questions: need("questions"),
      evidence: need("evidence"),
      alternative: need("alternative"),
    };
  });
};

/** Reads one claims or corrections file; a file-level refusal names the record field and the file path, and row gaps join `gaps`. */
export const parseClaimDocument = (
  kind: "claims" | "corrections",
  field: string,
  file: string,
  bytes: Uint8Array,
  cycle: number,
  seen: Map<string, string>,
  gaps: string[]
): ClaimDocument => {
  const refuse: (problem: string) => never = (problem) => {
    throw new ToolError(1, "invalid-input", `${field} ${file}: ${problem}`);
  };

  let parsed: unknown;

  try {
    parsed = JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(bytes)
    );
  } catch {
    refuse("is not UTF-8 JSON");
  }

  if (!isRecord(parsed)) {
    refuse("must hold a JSON object at the top level");
  }

  const allowed =
    kind === "claims"
      ? ["rows", "limits", "concerns"]
      : ["rows", "retire", "limits"];

  for (const key of Object.keys(parsed)) {
    if (!allowed.includes(key)) {
      refuse(`unknown key ${key}; allowed: ${allowed.join(", ")}`);
    }
  }

  const { rows = [] } = parsed;

  if (!Array.isArray(rows) || !rows.every((row) => isRecord(row))) {
    refuse("key rows must be an array of objects");
  }

  const textList = (key: "limits" | "retire") => {
    // An explicit null is a wrong value, not an absent key; only absence defaults to [].
    const list = Object.hasOwn(parsed, key) ? parsed[key] : [];

    if (!isTextList(list, isNonBlank)) {
      refuse(`key ${key} must be an array of non-blank strings`);
    }

    return list;
  };

  return {
    rows: rows.flatMap(
      (row, index) =>
        parseRow(file, index, row, cycle, seen, gaps, kind === "corrections") ??
        []
    ),
    limits: textList("limits"),
    retire: textList("retire"),
    concerns: parseConcerns(
      Object.hasOwn(parsed, "concerns") ? parsed["concerns"] : [],
      refuse
    ),
  };
};

// SECTION: Assignment file

/** The number of the next new claim, `A<n>` above every `A<n>` in `used`; BigInt keeps it exact for any accepted digit count. */
export const nextClaimNumber = (used: Iterable<string>) => {
  let next = 1n;

  for (const id of used) {
    const n = /^A(?<n>\d+)$/u.exec(id)?.groups?.["n"];

    if (n !== undefined && BigInt(n) >= next) {
      next = BigInt(n) + 1n;
    }
  }

  return next;
};

const textFields =
  <const Key extends string>(keys: readonly Key[]) =>
  (entry: unknown): entry is Record<Key, string> =>
    isRecord(entry) &&
    keys.every((key) => {
      const value = entry[key];

      return isNonBlank(value);
    });

const isClaim = textFields(["id", "req", "claim"]);
const isUncovered = textFields(["req", "reason"]);

/** The first reason an assignment is unusable, else its claims, uncovered entries, claim IDs, the `req` fields of both and the raw `lanes` value. */
export const readAssignment = (bytes: Buffer) => {
  let parsed: unknown;

  try {
    parsed = JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(bytes)
    );
  } catch {
    return { problem: "is not UTF-8 JSON" };
  }

  if (!isRecord(parsed)) {
    return { problem: "top level is not an object" };
  }

  const { claims, uncovered = [], lanes } = parsed;

  if (!Array.isArray(claims) || !claims.every(isClaim)) {
    return {
      problem: "claims is not an array of objects with id, req and claim",
    };
  }

  const ids = new Set<string>();

  for (const { id } of claims) {
    if (/\s/u.test(id)) {
      return { problem: `claim id ${id} holds whitespace` };
    }

    if (ids.has(id)) {
      return { problem: `claim id ${id} is not unique` };
    }

    ids.add(id);
  }

  if (!Array.isArray(uncovered) || !uncovered.every(isUncovered)) {
    return {
      problem: "uncovered is not an array of objects with req and reason",
    };
  }

  return {
    claims,
    uncovered,
    reqs: [...claims, ...uncovered].map(({ req }) => req),
    claimIds: [...ids],
    lanes,
  };
};

/** Stores one reported concern after those stored before it; a repeated cycle and ID takes the next number of the cycle, and an exact repeat of a stored concern is dropped so it needs no second ruling. */
const storeConcern = (
  stored: Concern[],
  reported: ReportedConcern,
  cycle: number,
  warnings: string[]
) => {
  if (
    stored.some(
      (entry) =>
        entry.cycle === cycle &&
        (entry.reported ?? entry.id) === reported.id &&
        entry.questions === reported.questions
    )
  ) {
    return;
  }

  const repeated = stored.some(
    (entry) => entry.cycle === cycle && entry.id === reported.id
  );

  // NOTE: BigInt keeps the next C<n> exact for any accepted digit count.
  let highest = 0n;

  for (const entry of stored) {
    const n = BigInt(entry.id.slice(1));

    if (entry.cycle === cycle && n > highest) {
      highest = n;
    }
  }

  const id = repeated ? `C${highest + 1n}` : reported.id;

  if (repeated) {
    warnings.push(`concern ${cycle}:${reported.id} stored as ${cycle}:${id}`);
  }

  stored.push({
    ...reported,
    id,
    cycle,
    ...(repeated && { reported: reported.id }),
  });
};

/** Merges carried content, then the claims files, then the corrections file (a same-id row replaces); a retired ID keeps no row, so a re-submitted row is dropped and a repeated retire is silent. `reused` names each ID that now holds a different REQ or claim than its carried row; the caller refuses on it. */
export const assembleTable = (
  carried: ClaimTable,
  documents: readonly ClaimDocument[],
  corrections: ClaimDocument | undefined,
  cycle: number
) => {
  const rows = new Map(carried.rows.map((row) => [row.id, row]));
  const carriedRows = new Map(rows);
  const limits = [...carried.limits];
  const concerns = [...carried.concerns];
  const retired = new Set(carried.retired);
  const warnings: string[] = [];
  const reused: string[] = [];

  for (const document of [
    ...documents,
    ...(corrections ? [corrections] : []),
  ]) {
    for (const row of document.rows) {
      if (retired.has(row.id)) {
        warnings.push(`row ${row.id} is retired; its row is dropped`);
        continue;
      }

      const prior = carriedRows.get(row.id);

      // NOTE: one entry per ID, so a later row of the same ID reports no second reuse.
      if (prior && (prior.req !== row.req || prior.claim !== row.claim)) {
        reused.push(
          `row ${row.id} replaces a carried row of ${prior.req}: ${prior.claim}`
        );
        carriedRows.delete(row.id);
      }

      const held = rows.get(row.id);

      // NOTE: a lane continuation may re-report a held pass as `tested`; only the stronger grade stands, and every other re-report replaces so a regression stays visible.
      if (
        held?.cycle === cycle &&
        held.grade === "observed" &&
        row.grade === "tested"
      ) {
        warnings.push(
          `row ${row.id} keeps its observed grade over a later tested report`
        );
        continue;
      }

      rows.set(row.id, row);
    }

    for (const reported of document.concerns) {
      storeConcern(concerns, reported, cycle, warnings);
    }

    for (const id of document.retire) {
      if (!rows.delete(id) && !retired.has(id)) {
        warnings.push(`retire id ${id} matches no row`);
      }

      retired.add(id);
    }

    for (const limit of document.limits) {
      if (
        !limits.some((entry) => entry.cycle === cycle && entry.text === limit)
      ) {
        limits.push({ cycle, text: limit });
      }
    }
  }

  return {
    table: {
      rows: [...rows.values()],
      limits,
      concerns,
      retired: [...retired].toSorted(),
    },
    warnings,
    reused,
  };
};

// A stored `tested` row without evidence cannot prove: only an appended row refuses that shape.
const isPassing = (row: ClaimRow) =>
  row.grade === "observed" ||
  (row.grade === "tested" && row.evidence.length > 0);

/** The one total function from open issues, named files and rows to the outcome. */
export const deriveOutcome = (
  open: readonly string[],
  named: boolean,
  rows: readonly ClaimRow[]
) => {
  if (open.length > 0) {
    return "partial";
  }

  if (!named) {
    return "no-op";
  }

  return rows.length > 0 && rows.every(isPassing) ? "proved" : "partial";
};

const storedRow = (item: Json): ClaimRow[] => {
  if (!isRecord(item)) {
    return [];
  }

  const { id, req, claim, grade, cycle, evidence, source } = item;
  const { action, observed, reason, issue, added } = item;

  return isNonBlank(id) &&
    isNonBlank(req) &&
    isNonBlank(claim) &&
    isGrade(grade) &&
    typeof cycle === "number" &&
    isTextList(evidence, isNonBlank) &&
    isTextList(source, isNonBlank)
    ? [
        {
          id,
          req,
          claim,
          grade,
          cycle,
          evidence,
          source,
          ...(isNonBlank(action) && { action }),
          ...(isNonBlank(observed) && { observed }),
          ...(isNonBlank(reason) && { reason }),
          ...(isNonBlank(issue) && { issue }),
          ...(added === true && { added }),
        },
      ]
    : [];
};

const storedLimit = (item: Json): LimitEntry[] =>
  isRecord(item) &&
  typeof item["cycle"] === "number" &&
  isNonBlank(item["text"])
    ? [{ cycle: item["cycle"], text: item["text"] }]
    : [];

const storedConcern = (item: Json): Concern[] => {
  if (!isRecord(item)) {
    return [];
  }

  const { id, cycle, questions, evidence, alternative, reported } = item;

  return typeof id === "string" &&
    CONCERN_ID.test(id) &&
    typeof cycle === "number" &&
    isNonBlank(questions) &&
    isNonBlank(evidence) &&
    isNonBlank(alternative)
    ? [
        {
          id,
          cycle,
          questions,
          evidence,
          alternative,
          ...(isNonBlank(reported) && { reported }),
        },
      ]
    : [];
};

/** The stored form of a table: plain JSON objects; `concerns` and `retired` appear only when the table holds one. */
export const tableData = ({
  rows,
  limits,
  concerns,
  retired,
}: ClaimTable): JsonObject => ({
  rows: rows.map((row) => ({ ...row })),
  limits: limits.map((limit) => ({ ...limit })),
  ...(concerns.length > 0 && {
    concerns: concerns.map((concern) => ({ ...concern })),
  }),
  ...(retired.length > 0 && { retired: [...retired] }),
});

/** The rows, limits, concerns and retired IDs that an earlier verification record stored; absent fields read as empty. */
export const storedTable = ({
  rows,
  limits,
  concerns,
  retired,
}: JsonObject): ClaimTable => ({
  rows: Array.isArray(rows) ? rows.flatMap((row) => storedRow(row)) : [],
  limits: Array.isArray(limits)
    ? limits.flatMap((limit) => storedLimit(limit))
    : [],
  concerns: Array.isArray(concerns)
    ? concerns.flatMap((concern) => storedConcern(concern))
    : [],
  retired: isTextList(retired, isNonBlank) ? retired : [],
});
