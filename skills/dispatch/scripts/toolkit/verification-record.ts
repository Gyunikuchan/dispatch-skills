import fs from "node:fs";
import path from "node:path";

import { readManifest } from "../lib/session.ts";
import { readSpec } from "./artifacts.ts";
import {
  assembleTable,
  deriveOutcome,
  nextClaimNumber,
  parseClaimDocument,
  readAssignment,
  storedTable,
  tableData,
  uncoveredReqs,
} from "./claim-table.ts";
import type { ClaimDocument, ClaimRow, ClaimTable } from "./claim-table.ts";
import { repositoryReader, sessionRegularFile } from "./contained-path.ts";
import { resolveIncrement } from "./domain/design.ts";
import { HTTPS_LINK, toPosixPath } from "./domain/relative-path.ts";
import { openingSeq } from "./integration-state.ts";
import { present, strings } from "./narrow.ts";
import { ToolError } from "./output.ts";
import { assertVerificationClosure, isPhase, latest } from "./records.ts";
import type { Fold, RecordInput } from "./records.ts";
import {
  assignmentRel,
  cycleRel as cycleRelOf,
  laneRel,
  parseLanes,
} from "./verifier-lanes.ts";
import type { Lane } from "./verifier-lanes.ts";

const refuseRecord = (message: string): never => {
  throw new ToolError(1, "invalid-record", message);
};

/** The assignment file read once: its parse problem, or its claims, uncovered entries, REQs, claim IDs and raw `lanes` value. */
export const loadAssignment = (file: string) => {
  let bytes: Buffer;

  try {
    bytes = fs.readFileSync(file);
  } catch {
    return { problem: "cannot be read" };
  }

  return readAssignment(bytes);
};

/** The real path of a session-contained regular file; the refusal names the field and the path. */
const sessionFile = (session: string, field: string, relative: string) =>
  sessionRegularFile(session, relative) ??
  refuseRecord(
    `${field} must name an existing file in the session: ${relative}`
  );

interface VerifiedScope {
  /** The REQs of the verified increment; absent when every spec REQ is in scope. */
  reqs?: readonly string[];
  warning?: string;
}

/** The rows that derive the outcome and the REQ gaps. */
interface ScopedRows {
  rows: readonly ClaimRow[];
  reqs: VerifiedScope["reqs"];
}

/** The REQs that a verification record covers: an increment session's REQs from its bound design, or `{}` for every spec REQ. A `warning` marks the fallback to every spec REQ. */
export const verifiedReqScope = (
  session: string,
  fold: Fold
): VerifiedScope => {
  const { increment, repositoryRoot } = readManifest(session);

  if (increment === undefined) {
    return {};
  }

  const unapplied = `increment ${increment} REQ scope not applied: `;
  const designPath = latest(fold, "bind")?.data["design"];

  if (typeof designPath !== "string" || designPath === "") {
    return { warning: `${unapplied}the session binds no design` };
  }

  const text = repositoryReader(repositoryRoot)(designPath);

  if (text === null) {
    return {
      warning: `${unapplied}bound design ${designPath} is missing or unreadable`,
    };
  }

  const resolved = resolveIncrement(text, increment);

  if ("problem" in resolved) {
    return { warning: `${unapplied}${designPath} ${resolved.problem}` };
  }

  return resolved.reqs.length > 0
    ? { reqs: resolved.reqs }
    : {
        warning: `${unapplied}${designPath} has no REQ in its Approach or Scope line`,
      };
};

/** A row grades the scope unless it cites REQs and none lies in it. */
const gradesScope = (reqs: VerifiedScope["reqs"], { req }: ClaimRow) =>
  reqs === undefined ||
  uncoveredReqs(reqs, [req]).length < reqs.length ||
  !/REQ-\d+/u.test(req);

/** The open issues that stay in scope: an issue leaves only when rows name it and every one of them lies outside the scope. */
const openInScope = (
  open: readonly string[],
  rows: readonly ClaimRow[],
  reqs: VerifiedScope["reqs"]
) =>
  open.filter((issue) => {
    const naming = rows.filter((row) => row.issue === issue);

    return naming.length === 0 || naming.some((row) => gradesScope(reqs, row));
  });

/** The stored spec identity: `specHash` when the spec reads, `gaps` when it lists REQs and the record is not no-op; gaps count only in-scope REQs and rows. */
const specIdentity = (
  session: string,
  spec: string,
  computeGaps: boolean,
  scoped: ScopedRows,
  warnings: string[]
) => {
  const read = readSpec(readManifest(session).repositoryRoot, spec);

  if (read === null) {
    warnings.push(`spec ${spec} cannot be read; REQ gaps not computed`);

    return {};
  }

  if (read.reqIds === undefined) {
    warnings.push(
      `spec ${spec} has no readable REQ list; REQ gaps not computed`
    );

    return { specHash: read.hash };
  }

  if (!computeGaps) {
    return { specHash: read.hash };
  }

  const { reqs } = scoped;

  const gaps = uncoveredReqs(
    reqs === undefined
      ? read.reqIds
      : read.reqIds.filter((id) => reqs.includes(id)),
    scoped.rows.map(({ req }) => req)
  );

  if (gaps.length > 0) {
    warnings.push(`REQ gaps: ${gaps.join(", ")}`);
  }

  return { specHash: read.hash, gaps };
};

// HTTPS links pass unchanged; nothing is fetched.
const checkReference = (session: string, field: string, relative: string) => {
  if (!HTTPS_LINK.test(relative)) {
    sessionFile(session, field, relative);
  }
};

const claimDocument = (
  kind: "claims" | "corrections",
  field: string,
  relative: string,
  file: string,
  cycle: number,
  seen: Map<string, string>,
  gaps: string[]
) => {
  let bytes: Buffer;

  try {
    bytes = fs.readFileSync(file);
  } catch {
    throw new ToolError(
      1,
      "invalid-input",
      `${field} ${relative}: cannot be read`
    );
  }

  return parseClaimDocument(kind, field, relative, bytes, cycle, seen, gaps);
};

/** Existence of the named paths, then the parsed claims and corrections files. */
const readVerificationFiles = (
  session: string,
  data: RecordInput["data"],
  cycle: number
) => {
  const { report, corrections } = data;

  if (typeof report === "string") {
    checkReference(session, "data.report", report);
  }

  for (const [index, artifact] of strings(data, "artifacts").entries()) {
    checkReference(session, `data.artifacts.${index}`, artifact);
  }

  const claimPaths = strings(data, "claims");

  const claimFiles = claimPaths.map((relative, index) =>
    sessionFile(session, `data.claims.${index}`, relative)
  );

  const correctionsFile =
    typeof corrections === "string"
      ? sessionFile(session, "data.corrections", corrections)
      : undefined;

  const seen = new Map<string, string>();
  const gaps: string[] = [];

  const documents: ClaimDocument[] = claimPaths.map((relative, index) =>
    claimDocument(
      "claims",
      `data.claims.${index}`,
      relative,
      present(claimFiles[index], "a claims file"),
      cycle,
      seen,
      gaps
    )
  );

  const correctionsDocument =
    typeof corrections === "string" && correctionsFile !== undefined
      ? claimDocument(
          "corrections",
          "data.corrections",
          corrections,
          correctionsFile,
          cycle,
          new Map<string, string>(),
          gaps
        )
      : undefined;

  if (gaps.length > 0) {
    refuseRecord(gaps.join("; "));
  }

  return { documents, correctionsDocument };
};

// SECTION: Owed not proved rows

/** The assigned claims of launched lanes that returned no claims file, with the lane number of each. */
const silentLaneClaims = (
  session: string,
  cycleRel: string,
  lanes: readonly Lane[],
  claimPaths: readonly string[]
) => {
  const silent = new Map<string, number>();

  // One lane is the single-brief case: its claims file sits in the cycle directory.
  if (lanes.length < 2) {
    return silent;
  }

  for (const [index, lane] of lanes.entries()) {
    const laneDir = laneRel(cycleRel, index + 1);

    const returned = claimPaths.some((claim) =>
      toPosixPath(claim).startsWith(`${laneDir}/`)
    );

    // `brief verifier` creates the lane directory, so an absent one marks a lane that never launched.
    if (!returned && fs.existsSync(path.join(session, laneDir))) {
      for (const id of lane.claims) {
        silent.set(id, index + 1);
      }
    }
  }

  return silent;
};

const notProved = (
  cycle: number,
  [id, req, claim, reason]: readonly [string, string, string, string]
): ClaimRow => ({
  id,
  req,
  claim,
  grade: "not proved",
  reason,
  cycle,
  evidence: [],
  source: [],
});

/** The `not proved` rows that the cycle assignment owes the table: each assigned claim and each uncovered REQ that no row grades. */
const owedRows = (
  session: string,
  cycle: number,
  claimPaths: readonly string[],
  table: ClaimTable,
  warnings: string[]
) => {
  const cycleRel = cycleRelOf(cycle);
  const file = sessionRegularFile(session, assignmentRel(cycleRel));

  // An absent assignment owes nothing: it is optional input of `brief verifier`.
  if (file === undefined) {
    return [];
  }

  const assignment = loadAssignment(file);

  if (assignment.claims === undefined) {
    warnings.push(
      `${assignmentRel(cycleRel)} cannot be parsed: ${assignment.problem}; owed not proved rows not assembled`
    );

    return [];
  }

  const silent = silentLaneClaims(
    session,
    cycleRel,
    parseLanes(assignment.lanes).lanes ?? [],
    claimPaths
  );

  // NOTE: a silent lane demotes a carried row of an earlier cycle; only a row of this cycle grades its claim.
  const graded = (id: string) =>
    table.rows.some(
      (row) => row.id === id && (row.cycle === cycle || !silent.has(id))
    );

  // A retired claim is closed, so the assignment owes no row for it.
  const rows = assignment.claims
    .filter(({ id }) => !graded(id) && !table.retired.includes(id))
    .map(({ id, req, claim }) =>
      notProved(cycle, [
        id,
        req,
        claim,
        silent.has(id)
          ? `lane ${silent.get(id)} returned no claims file`
          : "no claims or corrections row grades this assigned claim",
      ])
    );

  const covering = [...table.rows, ...rows].map(({ req }) => req);

  // A retired ID stays used: a new row under it would be retired again.
  let next = nextClaimNumber([
    ...[...table.rows, ...assignment.claims].map((row) => row.id),
    ...table.retired,
  ]);

  for (const { req, reason } of assignment.uncovered) {
    if (uncoveredReqs([req], covering).length > 0) {
      rows.push(
        notProved(cycle, [`A${next}`, req, `${req} is not proved`, reason])
      );
      covering.push(req);
      next += 1n;
    }
  }

  return rows;
};

/** The fields the append adds: the table when the record stores one, and the spec identity. */
const appendedFields = (
  session: string,
  data: RecordInput["data"],
  derived: string,
  named: boolean,
  table: ClaimTable,
  scoped: ScopedRows,
  warnings: string[]
) => {
  const stores =
    derived !== "no-op" &&
    (named ||
      table.rows.length > 0 ||
      table.limits.length > 0 ||
      table.concerns.length > 0 ||
      table.retired.length > 0);

  const { spec } = data;

  return {
    ...(stores && tableData(table)),
    ...(typeof spec === "string" &&
      specIdentity(session, spec, derived !== "no-op", scoped, warnings)),
  };
};

/** The latest earlier verification record of the same target and spec that is not no-op; an integration record also lies after the opening, like the current-proof predicate reads it. */
export const verificationCarrySource = (
  fold: Fold,
  { target, spec }: { target?: unknown; spec?: unknown }
) => {
  const other = target === "other";
  const opening = openingSeq(fold);

  return fold.records.findLast(
    (row) =>
      isPhase(row, "integrate", "verification") &&
      (row.data["target"] === "other") === other &&
      (other || row.seq > opening) &&
      row.data["spec"] === spec &&
      row.data["outcome"] !== "no-op"
  );
};

/** Carries the prior table, merges the named files and the owed assignment rows, and refuses a reused claim ID. */
const carryAndMerge = (
  session: string,
  fold: Fold,
  data: RecordInput["data"],
  { documents, correctionsDocument }: ReturnType<typeof readVerificationFiles>,
  { cycle, named, open }: { cycle: number; named: boolean; open: string[] }
) => {
  const carries = named || open.length > 0;

  const scope = carries ? verifiedReqScope(session, fold) : {};

  const source = carries
    ? verificationCarrySource(fold, {
        target: data["target"],
        spec: data["spec"],
      })
    : undefined;

  const carried = source
    ? storedTable(source.data)
    : { rows: [], limits: [], concerns: [], retired: [] };

  let assembled = assembleTable(carried, documents, correctionsDocument, cycle);

  // Only a named file makes the record a verification, so only then does the assignment owe rows.
  const owed = named
    ? owedRows(
        session,
        cycle,
        strings(data, "claims"),
        assembled.table,
        assembled.warnings
      ).filter((row) => gradesScope(scope.reqs, row))
    : [];

  // The owed rows join before the corrections file, so its rows and `retire` win.
  if (owed.length > 0) {
    assembled = assembleTable(
      carried,
      [...documents, { rows: owed, limits: [], retire: [], concerns: [] }],
      correctionsDocument,
      cycle
    );
  }

  // The owed-row pass holds every row of the first pass, so its list is the whole one.
  if (assembled.reused.length > 0) {
    refuseRecord(
      `${assembled.reused.join("; ")}; give the new claim a new row ID or keep the carried REQ and claim`
    );
  }

  return { assembled, scope, owed };
};

// The append order is the contract: paths, files and rows, carry and merge, evidence, derived outcome, the open and report rules, then the spec.
export const prepareVerification = (
  session: string,
  fold: Fold,
  record: RecordInput
) => {
  const { data } = record;
  const cycle = Number(data["cycle"]);

  const { documents, correctionsDocument } = readVerificationFiles(
    session,
    data,
    cycle
  );

  const named = documents.length > 0 || correctionsDocument !== undefined;
  const open = strings(data, "open");

  if (data["outcome"] === "no-op" && named) {
    refuseRecord("no-op names no claims file and holds no rows");
  }

  // SECTION: carry and merge
  const { assembled, scope, owed } = carryAndMerge(
    session,
    fold,
    data,
    { documents, correctionsDocument },
    { cycle, named, open }
  );

  const { table, warnings } = assembled;
  const stored = owed.filter((row) => table.rows.includes(row));

  if (stored.length > 0) {
    warnings.push(
      `assembled not proved rows ${stored.map(({ id }) => id).join(", ")}; stored in the record`
    );
  }

  for (const row of table.rows) {
    for (const [index, evidence] of row.evidence.entries()) {
      checkReference(
        session,
        `row ${row.id} field evidence.${index}`,
        evidence
      );
    }
  }

  // SECTION: derived outcome
  // Rows outside the verified scope stay stored and visible; only the in-scope rows and issues derive the outcome.
  const scoped = {
    rows: table.rows.filter((row) => gradesScope(scope.reqs, row)),
    reqs: scope.reqs,
  };

  const scopedOpen = openInScope(open, table.rows, scope.reqs);
  const dropped = open.filter((issue) => !scopedOpen.includes(issue));

  if (scope.warning !== undefined) {
    warnings.push(scope.warning);
  }

  if (dropped.length > 0) {
    warnings.push(
      `open issues ${dropped.join(", ")} name only rows outside the verified REQ scope; left out of data.open`
    );
  }

  const derived = deriveOutcome(scopedOpen, named, scoped.rows);

  if (data["outcome"] !== undefined && data["outcome"] !== derived) {
    refuseRecord(
      `data.outcome is invalid; expected "${derived}" (derived from the open issues and the claim grades)`
    );
  }

  assertVerificationClosure({ ...data, open: scopedOpen, outcome: derived });

  if (derived !== "no-op" && !table.rows.some((row) => row.cycle === cycle)) {
    warnings.push(`cycle ${cycle} holds no claim row of its own`);
  }

  return {
    data: {
      ...data,
      ...(dropped.length > 0 && { open: scopedOpen }),
      outcome: derived,
      ...appendedFields(session, data, derived, named, table, scoped, warnings),
    },
    warnings,
  };
};
