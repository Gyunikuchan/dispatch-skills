import fs from "node:fs";
import path from "node:path";

import { errorMessage } from "../lib/fs-ext.ts";
import { readManifest } from "../lib/session.ts";
import { ToolError } from "../lib/tool-error.ts";
import { readSpec } from "./artifacts.ts";
import {
  assembleTable,
  deriveOutcome,
  parseClaimDocument,
  storedTable,
  inScopeGaps,
  tableData,
} from "./claim-table.ts";
import type { ClaimDocument, ClaimTable } from "./claim-table.ts";
import { repositoryReader, sessionRegularFile } from "./contained-path.ts";
import { resolveIncrement } from "./domain/design.ts";
import { requirementRefs } from "./domain/ids.ts";
import { HTTPS_LINK } from "./domain/relative-path.ts";
import type { ClaimRow } from "./domain/types.ts";
import { integrationRecord } from "./integration-state.ts";
import { present } from "./narrow.ts";
import { noOwnRowWarnings, noReqListWarning } from "./proof-view.ts";
import {
  assertVerificationClosure,
  binding,
  rowsOf,
  VERIFICATION_STORED,
} from "./records.ts";
import type { Fold, RecordInput } from "./records.ts";
import { cycleFiles, cycleRel } from "./verification-layout.ts";
import { verificationRows } from "./verification-state.ts";

type VerificationInput = Extract<
  RecordInput,
  { kind: "integrate"; data: { phase: "verification" } }
>;

type RewrittenField = "outcome" | "open" | "reports";

/** The fields that `prepareVerification` sets or replaces, so a retry need not repeat them. */
export const VERIFICATION_APPENDED: readonly string[] = [
  ...Object.keys({
    outcome: true,
    open: true,
    reports: true,
  } satisfies Record<RewrittenField, true>),
  ...Object.keys(VERIFICATION_STORED),
];

const refuseRecord = (message: string): never => {
  throw new ToolError("invalid-record", message);
};

const refuseClaims = (message: string): never => {
  throw new ToolError("verification-claims", message);
};

export const sessionFile = (
  session: string,
  field: string,
  relative: string,
  reason: "invalid-record" | "verification-claims" = "invalid-record"
) => {
  const found = sessionRegularFile(session, relative);

  if (found !== undefined) {
    return found;
  }

  throw new ToolError(
    reason,
    `${field} must name an existing file in the session: ${relative}`
  );
};

interface VerifiedScope {
  /** The REQs of the verified increment; absent when every spec REQ is in scope. */
  reqs?: readonly string[];
  warning?: string;
}

interface ScopedRows {
  rows: readonly ClaimRow[];
  reqs: VerifiedScope["reqs"];
}

/** `{}` means every spec REQ; a `warning` marks the fallback to it. */
export const verifiedReqScope = (
  session: string,
  fold: Fold
): VerifiedScope => {
  const { increment, repositoryRoot } = readManifest(session);

  if (increment === undefined) {
    return {};
  }

  const unapplied = `increment ${increment} REQ scope not applied: `;
  const designPath = binding(fold)?.design;

  if (designPath === undefined) {
    return { warning: `${unapplied}the session binds no design` };
  }

  const text = repositoryReader(repositoryRoot)(designPath);

  if (text === null) {
    return {
      warning: `${unapplied}bound design ${designPath} is missing or unreadable`,
    };
  }

  const resolved = resolveIncrement(text, increment);

  if (resolved.increment === undefined) {
    return { warning: `${unapplied}${designPath} ${resolved.problem}` };
  }

  const reqs = resolved.increment.requirements;

  return reqs.length > 0
    ? { reqs }
    : {
        warning: `${unapplied}${designPath} has no REQ in its Approach or Scope line`,
      };
};

const gradesScope = (reqs: VerifiedScope["reqs"], { req }: ClaimRow) => {
  const cited = requirementRefs(req);

  return (
    reqs === undefined ||
    cited.length === 0 ||
    cited.some((id) => reqs.includes(id))
  );
};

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
  notes: string[];
}

/** An unreadable spec refuses, since rows stored under a wrong path never carry. */
const specIdentity = (
  session: string,
  fold: Fold,
  spec: string,
  scoped: ScopedRows
): SpecIdentity => {
  const read = readSpec(readManifest(session).repositoryRoot, spec);

  if (read === null) {
    const bound = binding(fold)?.spec;

    return refuseRecord(
      `data.spec ${spec} cannot be read; ${bound === undefined ? "no spec is bound" : `the bound spec is ${bound}`}`
    );
  }

  if (read.reqIds === undefined) {
    return {
      specHash: read.hash,
      notes: [noReqListWarning(spec)],
    };
  }

  const gaps = inScopeGaps(
    read.reqIds,
    scoped.reqs,
    scoped.rows.map(({ req }) => req)
  );

  return { specHash: read.hash, gaps, notes: [] };
};

// HTTPS links are never fetched.
const checkReference = (session: string, field: string, relative: string) => {
  if (!HTTPS_LINK.test(relative)) {
    sessionFile(session, field, relative);
  }
};

/** The row and evidence gaps go to `gaps`. */
const claimDocument = (
  session: string,
  kind: "claims" | "corrections",
  field: string,
  relative: string,
  file: string,
  cycle: number,
  gaps: string[],
  reason: "invalid-input" | "verification-claims" = "invalid-input"
) => {
  let bytes: Buffer;

  try {
    bytes = fs.readFileSync(file);
  } catch {
    throw new ToolError(reason, `${field} ${relative}: cannot be read`);
  }

  try {
    return parseClaimDocument(
      kind,
      field,
      {
        file: relative,
        bytes,
        cycle,
        exists: (item) => sessionRegularFile(session, item) !== undefined,
      },
      gaps
    );
  } catch (error) {
    if (reason !== "invalid-input" && error instanceof ToolError) {
      throw new ToolError(reason, error.message);
    }

    throw error;
  }
};

const readVerificationFiles = (
  session: string,
  data: VerificationInput["data"]
) => {
  const { cycle, report, corrections, claims: claimPaths = [] } = data;

  if (report !== undefined) {
    checkReference(session, "data.report", report);
  }

  for (const field of ["reports", "artifacts"] as const) {
    for (const [index, entry] of (data[field] ?? []).entries()) {
      checkReference(session, `data.${field}.${index}`, entry);
    }
  }

  const claimFiles = claimPaths.map((relative, index) =>
    sessionFile(
      session,
      `data.claims.${index}`,
      relative,
      "verification-claims"
    )
  );

  const correctionsFile =
    corrections === undefined
      ? undefined
      : sessionFile(
          session,
          "data.corrections",
          corrections,
          "verification-claims"
        );

  const gaps: string[] = [];

  const documents: ClaimDocument[] = claimPaths.map((relative, index) =>
    claimDocument(
      session,
      "claims",
      `data.claims.${index}`,
      relative,
      present(claimFiles[index], "a claims file"),
      cycle,
      gaps,
      "verification-claims"
    )
  );

  const correctionsDocument =
    corrections !== undefined && correctionsFile !== undefined
      ? claimDocument(
          session,
          "corrections",
          "data.corrections",
          corrections,
          correctionsFile,
          cycle,
          gaps,
          "verification-claims"
        )
      : undefined;

  if (gaps.length > 0) {
    refuseClaims(gaps.join("; "));
  }

  return { documents, correctionsDocument };
};

/** A row with a gap is dropped with a warning, because the append would refuse it. */
export const unrecordedClaims = (
  session: string,
  fold: Fold,
  cycle: number,
  except?: string | ReadonlySet<string>
) => {
  const folder = cycleRel(cycle);

  const named = new Set(
    rowsOf(fold, "integrate", "verification").flatMap(({ data }) =>
      (data.claims ?? []).map((file) => path.posix.normalize(file))
    )
  );

  const excluded =
    typeof except === "string"
      ? new Set([path.posix.normalize(except)])
      : except;

  const documents: ClaimDocument[] = [];
  const files: string[] = [];
  const validFiles: string[] = [];
  const warnings: string[] = [];

  for (const name of cycleFiles(path.join(session, folder), "claims")) {
    const relative = `${folder}/${name}`;

    if (!named.has(relative) && !(excluded?.has(relative) ?? false)) {
      const fileGaps: string[] = [];

      try {
        documents.push(
          claimDocument(
            session,
            "claims",
            "claims",
            relative,
            sessionFile(session, "claims", relative),
            cycle,
            fileGaps
          )
        );
        files.push(relative);
        warnings.push(...fileGaps);

        if (fileGaps.length === 0) {
          validFiles.push(relative);
        }
      } catch (error) {
        warnings.push(`${relative} not carried: ${errorMessage(error)}`);
      }
    }
  }

  return { documents, files, validFiles, warnings };
};

const recordReports = (session: string, data: VerificationInput["data"]) => {
  const folder = cycleRel(data.cycle);

  return [
    ...new Set([
      ...cycleFiles(path.join(session, folder), "report")
        .map((name) => `${folder}/${name}`)
        .filter((file) => sessionRegularFile(session, file) !== undefined),
      ...(data.reports ?? []),
    ]),
  ];
};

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

const verificationCarrySource = (
  fold: Fold,
  { target, spec }: Pick<VerificationInput["data"], "target" | "spec">
) =>
  verificationRows(fold, target ?? "integration").findLast(
    (row) => row.data.spec === spec && row.data.outcome !== "no-op"
  );

/** The rows that the next record carries; without a path or a bind, the newest record names the spec. */
export const carriedTable = (fold: Fold, specPath?: string) => {
  const target = integrationRecord(fold) ? "integration" : "other";

  const spec =
    specPath ??
    binding(fold)?.spec ??
    verificationRows(fold, target).findLast(
      ({ data }) => data.outcome !== "no-op"
    )?.data.spec;

  return storedTable(
    verificationCarrySource(fold, {
      target,
      ...(spec !== undefined && { spec }),
    })?.data ?? {}
  );
};

export const reuseRefusal = (reused: readonly string[]) =>
  `${reused.join("; ")}; give the new claim a new row ID or keep the carried REQ and claim`;

const carryAndMerge = (
  session: string,
  fold: Fold,
  data: VerificationInput["data"],
  { documents, correctionsDocument }: ReturnType<typeof readVerificationFiles>,
  named: boolean
) => {
  const carries = named || data.open.length > 0;

  const scope = carries ? verifiedReqScope(session, fold) : {};

  const source = carries ? verificationCarrySource(fold, data) : undefined;

  const carried = storedTable(source?.data ?? {});

  const assembled = assembleTable(
    carried,
    documents,
    correctionsDocument,
    data.cycle
  );

  if (assembled.reused.length > 0) {
    refuseClaims(reuseRefusal(assembled.reused));
  }

  return { assembled, scope };
};

// The append order is the contract: paths, files and rows, carry and merge, evidence, spec gaps, derived outcome, then the open and report rules.
export const prepareVerification = (
  session: string,
  fold: Fold,
  { data }: VerificationInput
) => {
  const { cycle, open, spec } = data;

  const { documents, correctionsDocument } = readVerificationFiles(
    session,
    data
  );

  const named = documents.length > 0 || correctionsDocument !== undefined;

  if (data.outcome === "no-op" && named) {
    refuseClaims("no-op names no claims file and holds no rows");
  }

  if (data.outcome !== "no-op") {
    const currentNormalizedClaims = new Set(
      (data.claims ?? []).map((file) => path.posix.normalize(file))
    );

    const { validFiles } = unrecordedClaims(
      session,
      fold,
      cycle,
      currentNormalizedClaims
    );

    if (validFiles.length > 0) {
      refuseClaims(
        `verification cycle ${cycle} omits valid claims file(s): ${validFiles.join(", ")}; name them in data.claims in order, or retire superseded files by renaming or removing them outside claims*.json`
      );
    }
  }

  const { assembled, scope } = carryAndMerge(
    session,
    fold,
    data,
    { documents, correctionsDocument },
    named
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

  const identity: SpecIdentity =
    spec === undefined
      ? { notes: [] }
      : specIdentity(session, fold, spec, scoped);

  const gaps = identity.gaps ?? [];
  const derived = deriveOutcome(scopedOpen, named, scoped.rows, gaps);

  if (data.outcome !== undefined && data.outcome !== derived) {
    refuseRecord(
      `data.outcome is invalid; expected "${derived}" (derived from the open issues, the claim grades and the REQ gaps)`
    );
  }

  assertVerificationClosure({ ...data, open: scopedOpen, outcome: derived });

  warnings.push(
    ...noOwnRowWarnings({ cycle, outcome: derived }, table.rows),
    ...identity.notes
  );

  if (derived !== "no-op" && gaps.length > 0) {
    warnings.push(`REQ gaps: ${gaps.join(", ")}`);
  }

  const reports = derived === "no-op" ? [] : recordReports(session, data);

  const rewritten: Partial<Pick<VerificationInput["data"], RewrittenField>> = {
    ...(dropped.length > 0 && { open: scopedOpen }),
    ...(reports.length > 0 && { reports }),
    outcome: derived,
  };

  return {
    data: {
      ...data,
      ...rewritten,
      ...appendedFields(derived, named, table, identity),
    },
    warnings,
  };
};
