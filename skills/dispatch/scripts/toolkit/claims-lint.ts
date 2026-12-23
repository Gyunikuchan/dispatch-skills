import fs from "node:fs";
import path from "node:path";

import { within } from "../lib/fs-ext.ts";
import { sha256 } from "../lib/hash.ts";
import { artifactKind } from "./artifacts.ts";
import { parseClaimDocument } from "./claim-table.ts";
import { sessionRegularFile } from "./contained-path.ts";
import { toPosixPath } from "./domain/relative-path.ts";
import { ToolError } from "./output.ts";
import { cycleOfPath, parseCycle, reportRel } from "./verification-layout.ts";
import { evidenceGaps } from "./verification-record.ts";

const refuse = (message: string): never => {
  throw new ToolError(1, "invalid-input", message);
};

type DocumentKind = "claims" | "corrections";

/** A `claims*.json` or `corrections*.json` basename selects the document branch with that kind; artifacts keep their own suffixes. */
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

/** Checks a claims or corrections file before its author reports it: one refusal names every gap. */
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

  const { rows } = parseClaimDocument(kind, kind, relative, bytes, cycle, gaps);

  gaps.push(
    ...evidenceGaps(realSession, relative, bytes).map(({ text }) => text)
  );

  if (gaps.length > 0) {
    refuse(gaps.join("; "));
  }

  // NOTE: a warning, not an error: a verifier may return a refused report inline for the orchestrator to write.
  const report = reportRel(relative);

  const warnings =
    kind === "claims" && sessionRegularFile(realSession, report) === undefined
      ? [`report-missing: ${report} is absent; the verifier writes it`]
      : [];

  return {
    hash: `sha256:${sha256(bytes)}`,
    rows: rows.length,
    cycle,
    warnings,
  };
};
