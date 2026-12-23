// Read-only lint of a claims or corrections file before its verifier or corrector reports it.
import fs from "node:fs";
import path from "node:path";

import { within } from "../lib/fs-ext.ts";
import { sha256 } from "../lib/hash.ts";
import { artifactKind } from "./artifacts.ts";
import { parseClaimDocument } from "./claim-table.ts";
import { sessionRegularFile } from "./contained-path.ts";
import { toPosixPath } from "./domain/relative-path.ts";
import { ToolError } from "./output.ts";
import { reportRel } from "./verification-layout.ts";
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
  if (flag !== undefined && !/^[1-9]\d{0,8}$/u.test(flag)) {
    refuse(`--cycle must be a positive integer, not ${flag}`);
  }

  const fromPath = /(?:^|\/)verification\/(?<cap1>[1-9]\d{0,8})\//u.exec(
    relative
  )?.[1];

  const cycle = flag ?? fromPath;

  if (cycle === undefined) {
    return refuse(
      `${kind} file needs a cycle: place it under verification/<cycle>/ or pass --cycle <n>`
    );
  }

  if (fromPath !== undefined && cycle !== fromPath) {
    refuse(`--cycle ${cycle} contradicts the cycle ${fromPath} in ${relative}`);
  }

  return Number(cycle);
};

/** Read-only check of a claims or corrections file: the parse gaps, the missing or escaping evidence files, all named in one refusal, and for a claims file a warning for a report that is absent. */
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
