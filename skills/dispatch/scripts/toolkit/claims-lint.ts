import fs from "node:fs";
import path from "node:path";

import { toPosixPath, within } from "../lib/fs-ext.ts";
import { sha256 } from "../lib/hash.ts";
import { readManifest } from "../lib/session.ts";
import { ToolError } from "../lib/tool-error.ts";
import { artifactKind, readSpec } from "./artifacts.ts";
import {
  assembleTable,
  inScopeGaps,
  isScenarioRow,
  parseClaimDocument,
} from "./claim-table.ts";
import type { ClaimDocument } from "./claim-table.ts";
import { sessionRegularFile } from "./contained-path.ts";
import { requirementRefs } from "./domain/ids.ts";
import { foldLedger } from "./ledger.ts";
import { binding } from "./records.ts";
import type { Fold } from "./records.ts";
import { cycleOfPath, parseCycle, reportRel } from "./verification-layout.ts";
import {
  carriedTable,
  reuseRefusal,
  unrecordedClaims,
  verifiedReqScope,
} from "./verification-record.ts";

const refuse = (message: string): never => {
  throw new ToolError("invalid-input", message);
};

/** Silent when another claims file of the cycle is faulty, because it can hold the missing row. */
const reqGapWarnings = (
  session: string,
  fold: Fold,
  relative: string,
  document: ClaimDocument,
  cycle: number
) => {
  const spec = binding(fold)?.spec;

  const reqIds =
    spec === undefined
      ? undefined
      : readSpec(readManifest(session).repositoryRoot, spec)?.reqIds;

  if (reqIds === undefined) {
    return [];
  }

  const others = unrecordedClaims(session, fold, cycle, relative);

  if (others.warnings.length > 0) {
    return [];
  }

  const { table } = assembleTable(
    carriedTable(fold),
    [...others.documents, document],
    undefined,
    cycle
  );

  const gaps = inScopeGaps(
    reqIds,
    verifiedReqScope(session, fold).reqs,
    table.rows.map(({ req }) => req)
  );

  return gaps.length > 0
    ? [
        `REQ gaps: ${gaps.join(", ")}; add a row for each, graded not proved when nothing proves it`,
      ]
    : [];
};

// SECTION: Unproved rows

/** Only warnings, so that a missing block costs no repair loop at the append. */
const proofWarnings = ({ rows }: ClaimDocument) => {
  const noBlock = rows.filter(
    (row) =>
      row.grade === "not proved" &&
      row.block === undefined &&
      (requirementRefs(row.req).length > 0 || isScenarioRow(row))
  );

  const bare = rows.filter(
    (row) =>
      row.grade === "not proved" &&
      (row.block === "attempt" || row.block === "tool") &&
      (row.evidence ?? []).length === 0
  );

  const onlyRead = rows.filter(
    (row) => row.grade === "inspected" && isScenarioRow(row)
  );

  const named = (found: typeof rows) => found.map(({ id }) => id).join(", ");

  return [
    ...(noBlock.length > 0
      ? [
          `no block: ${named(noBlock)}; prove each by a run or a credited check, or set block to attempt, approval or tool`,
        ]
      : []),
    ...(bare.length > 0
      ? [
          `block without evidence: ${named(bare)}; run each, or cite evidence of its block`,
        ]
      : []),
    ...(onlyRead.length > 0
      ? [
          `scenario only read: ${named(onlyRead)}; run it, or grade it not proved with its block`,
        ]
      : []),
  ];
};

// SECTION: Process words
// NOTE: longer phrases come first, so "another agent's" is named rather than "another agent".
const PROCESS_PHRASES = [
  "another agent's",
  "a separate agent",
  "the other agent",
  "another agent",
  "this lead",
  "subagent",
  "subagents",
  "the brief",
  "orchestrator",
  "orchestrators",
  "verification question",
  "integration HEAD",
] as const;

const processPhraseIn = (text: string) =>
  PROCESS_PHRASES.find((phrase) =>
    new RegExp(`\\b${phrase}\\b`, "iu").test(text)
  );

/** Insider wording reads as noise to the page's reader, who has only the page. */
const processWordWarnings = (document: ClaimDocument) => {
  const places: string[] = [];

  const check = (place: string, text: string | undefined) => {
    const phrase = text === undefined ? undefined : processPhraseIn(text);

    if (phrase !== undefined) {
      places.push(`${place} "${phrase}"`);
    }
  };

  for (const row of document.rows) {
    check(`${row.id} claim`, row.claim);
    check(`${row.id} action`, row.action);
    check(`${row.id} observed`, row.observed);
    check(`${row.id} reason`, row.reason);

    for (const caption of Object.values(row.captions ?? {})) {
      check(`${row.id} captions`, caption);
    }
  }

  for (const [index, limit] of (document.limits ?? []).entries()) {
    check(`limits[${index}]`, limit);
  }

  if (places.length === 0) {
    return [];
  }

  const more = places.length > 5 ? `; ${places.length - 5} more` : "";

  return [
    `process words in claim text: ${places.slice(0, 5).join("; ")}${more}; repair: say in plain words what was tested or what stays unproved, and move method notes to the report`,
  ];
};

type DocumentKind = "claims" | "corrections";

export const documentKind = (file: string): DocumentKind | undefined => {
  const name = path.basename(file);

  return artifactKind(name) === null
    ? (["claims", "corrections"] as const).find((kind) => name.startsWith(kind))
    : undefined;
};

const documentCycle = (
  kind: DocumentKind,
  relative: string,
  flag: string | undefined
) => {
  const given = flag === undefined ? undefined : parseCycle(flag);

  if (flag !== undefined && given === undefined) {
    refuse(`--cycle must be a positive integer, not ${flag}`);
  }

  const fromPath = cycleOfPath(relative);
  const cycle = given ?? fromPath;

  if (cycle === undefined) {
    return refuse(
      `${kind} file needs a cycle: place it under verification/<cycle>/ or pass --cycle <n>`
    );
  }

  if (fromPath !== undefined && cycle !== fromPath) {
    refuse(`--cycle ${cycle} contradicts the cycle ${fromPath} in ${relative}`);
  }

  return cycle;
};

export const lintDocument = (
  kind: DocumentKind,
  session: string,
  target: string,
  cycleFlag: string | undefined
) => {
  if (!target.endsWith(".json")) {
    refuse(`${kind} file must end in .json: ${target}`);
  }

  let realSession: string;
  let real: string;
  let bytes: Buffer;

  try {
    realSession = fs.realpathSync(session);
    real = fs.realpathSync(path.resolve(target));
    bytes = fs.readFileSync(real);
  } catch {
    return refuse(`${kind} file is missing or unreadable: ${target}`);
  }

  const relative = toPosixPath(path.relative(realSession, real));

  if (!within(realSession, real) || relative === "") {
    refuse(`${kind} file must be inside the session: ${target}`);
  }

  const cycle = documentCycle(kind, relative, cycleFlag);
  const gaps: string[] = [];

  const document = parseClaimDocument(
    kind,
    kind,
    {
      file: relative,
      bytes,
      cycle,
      exists: (item) => sessionRegularFile(realSession, item) !== undefined,
    },
    gaps
  );

  const fold = foldLedger(realSession);

  const { reused } = assembleTable(
    carriedTable(fold),
    [document],
    undefined,
    cycle
  );

  if (reused.length > 0) {
    gaps.push(reuseRefusal(reused));
  }

  if (gaps.length > 0) {
    refuse(gaps.join("; "));
  }

  // NOTE: a warning, not an error: a verifier may return a refused report inline for the orchestrator to write.
  const report = reportRel(relative);

  const warnings =
    kind === "claims" && sessionRegularFile(realSession, report) === undefined
      ? [`report-missing: ${report} is absent; the verifier writes it`]
      : [];

  if (kind === "claims") {
    warnings.push(
      ...reqGapWarnings(realSession, fold, relative, document, cycle),
      ...proofWarnings(document)
    );
  }

  warnings.push(...processWordWarnings(document));

  return {
    hash: `sha256:${sha256(bytes)}`,
    rows: document.rows.length,
    cycle,
    warnings,
  };
};
