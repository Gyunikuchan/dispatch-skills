// Pure contract of the verification claim table; `verification-record.ts` owns the file reads, carry and warnings.

import { isNonBlank, isRecord } from "../lib/json.ts";
import type { JsonObject, JsonValue } from "../lib/json.ts";
import { ToolError } from "../lib/tool-error.ts";
import { isConcernId, isIssueId, requirementRefs } from "./domain/ids.ts";
import {
  HTTPS_LINK,
  isEvidencePath,
  isPlainPath,
  isScreenshot,
} from "./domain/relative-path.ts";
import { BLOCKS, GRADES } from "./domain/types.ts";
import type { ClaimRow, Grade } from "./domain/types.ts";

export interface LimitEntry {
  cycle: number;
  text: string;
}

interface ReportedConcern {
  id: string;
  questions: string;
  evidence: string;
  alternative: string;
}

/** `reported` keeps the ID that the claims file gave when the append renumbered it. */
export interface Concern extends ReportedConcern {
  cycle: number;
  reported?: string;
}

export interface ClaimTable {
  rows: ClaimRow[];
  limits: LimitEntry[];
  concerns: Concern[];
  /** A retired ID never holds a row again. */
  retired: string[];
}

export interface ClaimDocument {
  rows: ClaimRow[];
  /** Absent keeps the carried list. */
  limits?: string[];
  retire: string[];
  concerns: ReportedConcern[];
}

const CONCERN_TEXT_KEYS = ["questions", "evidence", "alternative"] as const;

export const uncoveredReqs = (
  reqIds: readonly string[],
  reqFields: Iterable<string>
) => {
  const covered = new Set([...reqFields].flatMap(requirementRefs));

  return reqIds.filter((id) => !covered.has(id));
};

/** `scopedReqs` are the REQs of the verified increment; absent keeps every spec REQ in scope. */
export const inScopeGaps = (
  reqIds: readonly string[],
  scopedReqs: readonly string[] | undefined,
  reqFields: Iterable<string>
) =>
  uncoveredReqs(
    scopedReqs === undefined
      ? reqIds
      : reqIds.filter((id) => scopedReqs.includes(id)),
    reqFields
  );

const ROW_TEXT_KEYS = ["action", "observed", "reason", "issue"] as const;

const ROW_KEYS = [
  "id",
  "req",
  "claim",
  "grade",
  "evidence",
  "source",
  ...ROW_TEXT_KEYS,
  "block",
  "captions",
  "cycle",
];

const CITATION = /^(?<file>.+?)(?::(?<from>[1-9]\d*)(?:-(?<to>[1-9]\d*))?)?$/u;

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

type GradeFields = Partial<Record<(typeof ROW_TEXT_KEYS)[number], Json>> & {
  evidence: string[] | undefined;
  source: string[] | undefined;
};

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

const refuseStrayFields = (given: JsonObject, refuse: Refuse) => {
  for (const key of Object.keys(given)) {
    if (!ROW_KEYS.includes(key)) {
      refuse(key, `no such field; allowed: ${ROW_KEYS.join(", ")}`);
    }
  }

  for (const key of ROW_TEXT_KEYS) {
    if (given[key] !== undefined && !isNonBlank(given[key])) {
      refuse(key, "a non-blank string");
    }
  }
};

/** The row part that a valid `block` adds; an absent one adds none. */
const takeBlock = (given: Json, refuse: Refuse): Pick<ClaimRow, "block"> => {
  const block = BLOCKS.find((allowed) => allowed === given);

  if (given !== undefined && block === undefined) {
    refuse("block", `one of ${BLOCKS.join(", ")}`);
  }

  return block === undefined ? {} : { block };
};

/** A key that names no screenshot of the row would drop its caption unseen. */
const takeCaptions = (
  given: Json,
  evidence: readonly string[],
  refuse: Refuse
): Record<string, string> | undefined => {
  const fits = (value: Json): value is Record<string, string> =>
    isRecord(value) &&
    Object.entries(value).every(
      ([entry, caption]) =>
        evidence.includes(entry) && isScreenshot(entry) && isNonBlank(caption)
    );

  if (given === undefined) {
    return undefined;
  }

  if (!fits(given)) {
    refuse(
      "captions",
      "an object of non-blank captions by screenshot path of the row's evidence"
    );

    return undefined;
  }

  return Object.keys(given).length > 0 ? given : undefined;
};

interface ClaimSource {
  file: string;
  bytes: Uint8Array;
  cycle: number;
  exists: (file: string) => boolean;
}

interface RowContext extends Omit<ClaimSource, "bytes"> {
  correction: boolean;
  seen: Set<string>;
  gaps: string[];
  absent: string[];
}

const parseRow = (
  raw: unknown,
  index: number,
  { file, cycle, exists, correction, seen, gaps, absent }: RowContext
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

  if (id !== undefined && seen.has(id)) {
    refuse("id", "an id not used by another row of the file");
  } else if (id !== undefined) {
    seen.add(id);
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

  refuseStrayFields(given, refuse);

  const blockPart = takeBlock(given["block"], refuse);

  const captions = takeCaptions(
    given["captions"],
    parts.evidence ?? [],
    refuse
  );

  if (parts.grade !== undefined) {
    refuseGradeGaps(
      parts.grade,
      { ...given, evidence: parts.evidence, source: parts.source },
      cycle,
      refuse
    );
  }

  gaps.push(...refused.values());

  // A list with an invalid entry still names its absent files, so one refusal holds every gap.
  const missing = (Array.isArray(evidence) ? evidence : [])
    .filter(isEvidencePath)
    .filter((item) => !HTTPS_LINK.test(item) && !exists(item));

  absent.push(
    ...missing.map(
      (item) =>
        `${file} row ${index} id ${label} field evidence: ${item} is not an existing file in the session`
    )
  );

  if (refused.size > 0 || missing.length > 0 || !isComplete(parts)) {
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
    ...blockPart,
    ...(captions && { captions }),
  };
};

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

    if (!isConcernId(id)) {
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

export const parseClaimDocument = (
  kind: "claims" | "corrections",
  field: string,
  { bytes, ...source }: ClaimSource,
  gaps: string[]
): ClaimDocument => {
  const refuse: (problem: string) => never = (problem) => {
    throw new ToolError("invalid-input", `${field} ${source.file}: ${problem}`);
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
    // An explicit null is a wrong value, not an absent key.
    const list = Object.hasOwn(parsed, key) ? parsed[key] : [];

    if (!isTextList(list, isNonBlank)) {
      refuse(`key ${key} must be an array of non-blank strings`);
    }

    return list;
  };

  const absent: string[] = [];

  const context: RowContext = {
    ...source,
    correction: kind === "corrections",
    seen: new Set(),
    gaps,
    absent,
  };

  const document = {
    rows: rows.flatMap((row, index) => parseRow(row, index, context) ?? []),
    ...(Object.hasOwn(parsed, "limits") && { limits: textList("limits") }),
    retire: textList("retire"),
    concerns: parseConcerns(
      Object.hasOwn(parsed, "concerns") ? parsed["concerns"] : [],
      refuse
    ),
  };

  gaps.push(...absent);

  return document;
};

/** An exact repeat of a stored concern is dropped so it needs no second ruling. */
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

/** The last claims file with the key replaces the carried list, or no pass could remove a limit; corrections only add, because their author has not seen it. */
const mergeLimits = (
  carried: ClaimTable,
  documents: readonly ClaimDocument[],
  corrections: ClaimDocument | undefined,
  cycle: number,
  warnings: string[]
) => {
  const lists = documents.flatMap((document) =>
    document.limits ? [document.limits] : []
  );

  const last = lists.at(-1);
  const limits = last ? [] : [...carried.limits];

  for (const text of [...(last ?? []), ...(corrections?.limits ?? [])]) {
    if (!limits.some((entry) => entry.cycle === cycle && entry.text === text)) {
      limits.push({ cycle, text });
    }
  }

  for (const text of new Set(lists.flat())) {
    if (last?.includes(text) === false) {
      warnings.push(`limit dropped by a later claims file: ${text}`);
    }
  }

  return limits;
};

/** A retired ID keeps no row; the caller refuses on `reused`, the IDs that now hold another REQ or claim. */
export const assembleTable = (
  carried: ClaimTable,
  documents: readonly ClaimDocument[],
  corrections: ClaimDocument | undefined,
  cycle: number
) => {
  const rows = new Map(carried.rows.map((row) => [row.id, row]));
  const carriedRows = new Map(rows);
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

      if (prior && (prior.req !== row.req || prior.claim !== row.claim)) {
        reused.push(
          `row ${row.id} replaces a carried row of ${prior.req}: ${prior.claim}`
        );
        carriedRows.delete(row.id);
      }

      const held = rows.get(row.id);

      // NOTE: a continuation run may re-report a held pass as `tested`; only the stronger grade stands, and every other re-report replaces so a regression stays visible.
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
  }

  const limits = mergeLimits(carried, documents, corrections, cycle, warnings);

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

export const isScenarioRow = ({ req }: Pick<ClaimRow, "req">) =>
  /^runtime scenario/iu.test(req);

// A stored row without its proof field cannot pass: only an appended row refuses that shape. Reading proves a judgment that names no REQ or scenario, never one of those.
const isPassing = (row: ClaimRow) =>
  row.grade === "observed" ||
  (row.grade === "tested" && row.evidence.length > 0) ||
  (row.grade === "inspected" &&
    row.source.length > 0 &&
    requirementRefs(row.req).length === 0 &&
    !isScenarioRow(row));

export const deriveOutcome = (
  open: readonly string[],
  named: boolean,
  rows: readonly ClaimRow[],
  gaps: readonly string[]
): "proved" | "partial" | "no-op" => {
  if (open.length > 0) {
    return "partial";
  }

  if (!named) {
    return "no-op";
  }

  return rows.length > 0 && gaps.length === 0 && rows.every(isPassing)
    ? "proved"
    : "partial";
};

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

export const storedTable = ({
  rows = [],
  limits = [],
  concerns = [],
  retired = [],
}: Partial<ClaimTable>): ClaimTable => ({ rows, limits, concerns, retired });
