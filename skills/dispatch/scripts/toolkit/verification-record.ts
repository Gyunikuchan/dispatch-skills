import fs from "node:fs";
import path from "node:path";

import { isNonBlank, isRecord } from "../lib/json.ts";
import { readManifest } from "../lib/session.ts";
import { readSpec } from "./artifacts.ts";
import {
  assembleTable,
  deriveOutcome,
  parseClaimDocument,
  storedTable,
  tableData,
  uncoveredReqs,
} from "./claim-table.ts";
import type { ClaimDocument, ClaimRow, ClaimTable } from "./claim-table.ts";
import { repositoryReader, sessionRegularFile } from "./contained-path.ts";
import { resolveIncrement } from "./domain/design.ts";
import { HTTPS_LINK, isEvidencePath } from "./domain/relative-path.ts";
import { openingSeq } from "./integration-state.ts";
import { present, strings } from "./narrow.ts";
import { ToolError } from "./output.ts";
import { assertVerificationClosure, isPhase, latest } from "./records.ts";
import type { Fold, RecordInput } from "./records.ts";
import { cycleFiles, cycleRel } from "./verification-layout.ts";

const refuseRecord = (message: string): never => {
  throw new ToolError(1, "invalid-record", message);
};

/** The real path of a session-contained regular file; the refusal names the field and the path. */
export const sessionFile = (session: string, field: string, relative: string) =>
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

interface SpecIdentity {
  specHash?: string;
  /** The in-scope REQs that no in-scope row names; absent when the spec gives none. */
  gaps?: string[];
  /** The warnings of a spec that cannot give its gaps. */
  notes: string[];
}

/** The spec's hash and its REQ gaps; an unreadable spec refuses, since rows stored under a wrong path never carry. */
const specIdentity = (
  session: string,
  fold: Fold,
  spec: string,
  scoped: ScopedRows
): SpecIdentity => {
  const read = readSpec(readManifest(session).repositoryRoot, spec);

  if (read === null) {
    const bound = latest(fold, "bind")?.data["spec"];

    return refuseRecord(
      `data.spec ${spec} cannot be read; ${isNonBlank(bound) ? `the bound spec is ${bound}` : "no spec is bound"}`
    );
  }

  if (read.reqIds === undefined) {
    return {
      specHash: read.hash,
      notes: [`spec ${spec} has no readable REQ list; REQ gaps not computed`],
    };
  }

  const { reqs } = scoped;

  const gaps = uncoveredReqs(
    reqs === undefined
      ? read.reqIds
      : read.reqIds.filter((id) => reqs.includes(id)),
    scoped.rows.map(({ req }) => req)
  );

  return { specHash: read.hash, gaps, notes: [] };
};

// HTTPS links pass unchanged; nothing is fetched.
const checkReference = (session: string, field: string, relative: string) => {
  if (!HTTPS_LINK.test(relative)) {
    sessionFile(session, field, relative);
  }
};

/** Each row's evidence entries that read as session file paths or HTTPS links; the caller parsed `bytes` already, so they are a JSON object with a `rows` array. */
const rawEvidence = (bytes: Uint8Array) => {
  // The same fatal decoder as `parseClaimDocument`, which strips a leading BOM.
  const parsed: unknown = JSON.parse(
    new TextDecoder("utf-8", { fatal: true }).decode(bytes)
  );

  const rows: unknown = isRecord(parsed) ? parsed["rows"] : [];

  return (Array.isArray(rows) ? rows : []).flatMap((row: unknown, index) => {
    const given = isRecord(row) ? row : {};
    const { id, evidence } = given;

    return Array.isArray(evidence)
      ? [
          {
            index,
            id: isNonBlank(id) ? id : "(no id)",
            evidence: evidence.filter(isEvidencePath),
          },
        ]
      : [];
  });
};

/** The gaps of one parsed claims file beyond its grammar: the evidence files that are missing or escape the session, each with its row ID. The raw rows name the evidence, not the parsed ones: a row with another gap is dropped, and its evidence files still need naming. */
export const evidenceGaps = (
  session: string,
  relative: string,
  bytes: Uint8Array
) =>
  rawEvidence(bytes).flatMap(({ index, id, evidence }) =>
    evidence
      .filter(
        (item) =>
          !HTTPS_LINK.test(item) &&
          sessionRegularFile(session, item) === undefined
      )
      .map((item) => ({
        id,
        text: `${relative} row ${index} id ${id} field evidence: ${item} is not an existing file in the session`,
      }))
  );

/** The parsed claims or corrections file; an unreadable file refuses, and the row and evidence gaps go to `gaps`. A claims row with a missing evidence file is left out of the result. */
export const claimDocument = (
  session: string,
  kind: "claims" | "corrections",
  field: string,
  relative: string,
  file: string,
  cycle: number,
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

  const document = parseClaimDocument(
    kind,
    field,
    relative,
    bytes,
    cycle,
    gaps
  );

  const missing =
    kind === "claims" ? evidenceGaps(session, relative, bytes) : [];

  const dropped = new Set(missing.map(({ id }) => id));

  gaps.push(...missing.map(({ text }) => text));

  return {
    ...document,
    rows: document.rows.filter(({ id }) => !dropped.has(id)),
  };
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

  for (const field of ["reports", "artifacts"]) {
    for (const [index, entry] of strings(data, field).entries()) {
      checkReference(session, `data.${field}.${index}`, entry);
    }
  }

  const claimPaths = strings(data, "claims");

  const claimFiles = claimPaths.map((relative, index) =>
    sessionFile(session, `data.claims.${index}`, relative)
  );

  const correctionsFile =
    typeof corrections === "string"
      ? sessionFile(session, "data.corrections", corrections)
      : undefined;

  const gaps: string[] = [];

  const documents: ClaimDocument[] = claimPaths.map((relative, index) =>
    claimDocument(
      session,
      "claims",
      `data.claims.${index}`,
      relative,
      present(claimFiles[index], "a claims file"),
      cycle,
      gaps
    )
  );

  const correctionsDocument =
    typeof corrections === "string" && correctionsFile !== undefined
      ? claimDocument(
          session,
          "corrections",
          "data.corrections",
          corrections,
          correctionsFile,
          cycle,
          gaps
        )
      : undefined;

  if (gaps.length > 0) {
    refuseRecord(gaps.join("; "));
  }

  return { documents, correctionsDocument };
};

/** The reports of a record: each `report*.txt` file of its cycle folder in run order, then each explicit path not yet listed. */
const recordReports = (
  session: string,
  cycle: number,
  data: RecordInput["data"]
) => {
  const folder = cycleRel(cycle);

  return [
    ...new Set([
      ...cycleFiles(path.join(session, folder), "report")
        .map((name) => `${folder}/${name}`)
        .filter((file) => sessionRegularFile(session, file) !== undefined),
      ...strings(data, "reports"),
    ]),
  ];
};

/** The fields the append adds: the table when the record stores one, the spec hash, and the REQ gaps of a record that is not no-op. */
const appendedFields = (
  derived: string,
  named: boolean,
  table: ClaimTable,
  { specHash, gaps }: SpecIdentity
) => {
  const stores =
    derived !== "no-op" &&
    (named ||
      table.rows.length > 0 ||
      table.limits.length > 0 ||
      table.concerns.length > 0 ||
      table.retired.length > 0);

  return {
    ...(stores && tableData(table)),
    ...(specHash !== undefined && { specHash }),
    ...(derived !== "no-op" && gaps !== undefined && { gaps }),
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

/** Carries the prior table, merges the named files, and refuses a reused claim ID. */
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

  const assembled = assembleTable(
    carried,
    documents,
    correctionsDocument,
    cycle
  );

  if (assembled.reused.length > 0) {
    refuseRecord(
      `${assembled.reused.join("; ")}; give the new claim a new row ID or keep the carried REQ and claim`
    );
  }

  return { assembled, scope };
};

// The append order is the contract: paths, files and rows, carry and merge, evidence, spec gaps, derived outcome, then the open and report rules.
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
  const { assembled, scope } = carryAndMerge(
    session,
    fold,
    data,
    { documents, correctionsDocument },
    { cycle, named, open }
  );

  const { table, warnings } = assembled;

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

  const { spec } = data;

  const identity: SpecIdentity =
    typeof spec === "string"
      ? specIdentity(session, fold, spec, scoped)
      : { notes: [] };

  const gaps = identity.gaps ?? [];
  const derived = deriveOutcome(scopedOpen, named, scoped.rows, gaps);

  if (data["outcome"] !== undefined && data["outcome"] !== derived) {
    refuseRecord(
      `data.outcome is invalid; expected "${derived}" (derived from the open issues, the claim grades and the REQ gaps)`
    );
  }

  assertVerificationClosure({ ...data, open: scopedOpen, outcome: derived });

  if (derived !== "no-op" && !table.rows.some((row) => row.cycle === cycle)) {
    warnings.push(`cycle ${cycle} holds no claim row of its own`);
  }

  warnings.push(...identity.notes);

  if (derived !== "no-op" && gaps.length > 0) {
    warnings.push(`REQ gaps: ${gaps.join(", ")}`);
  }

  const reports =
    derived === "no-op" ? [] : recordReports(session, cycle, data);

  return {
    data: {
      ...data,
      ...(dropped.length > 0 && { open: scopedOpen }),
      ...(reports.length > 0 && { reports }),
      outcome: derived,
      ...appendedFields(derived, named, table, identity),
    },
    warnings,
  };
};
