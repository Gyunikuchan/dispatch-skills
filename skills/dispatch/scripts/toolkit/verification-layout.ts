// Cycle layout: `brief verifier` names these paths and the verifier lead writes them; lint and the verification append read them back, so all share one definition.

import fs from "node:fs";

/** The session-relative directory that holds every verification cycle. */
export const VERIFICATION_DIR = "verification";

export const cycleRel = (cycle: number | string) =>
  `${VERIFICATION_DIR}/${cycle}`;

const POSITIVE = "[1-9][0-9]*";
const CYCLE = new RegExp(`^${POSITIVE}$`, "u");

const CYCLE_PATH = new RegExp(
  `(?:^|/)${VERIFICATION_DIR}/(?<cycle>${POSITIVE})/`,
  "u"
);

/** The cycle number that `text` writes; it names a directory, so only a plain decimal passes. */
export const parseCycle = (text: string) => {
  const cycle = Number(text);

  return CYCLE.test(text) && Number.isSafeInteger(cycle) ? cycle : undefined;
};

/** The cycle whose directory holds the session-relative path `file`. */
export const cycleOfPath = (file: string) =>
  parseCycle(CYCLE_PATH.exec(file)?.groups?.["cycle"] ?? "");

/** The file of each kind in a cycle directory: run 1 has no suffix, a continuation `-<k>` with `k` from 2. */
const RUN_FILE = {
  claims: /^claims(?:-(?<run>[2-9]|[1-9]\d+))?\.json$/u,
  report: /^report(?:-(?<run>[2-9]|[1-9]\d+))?\.txt$/u,
};

export const claimsName = (run: number) =>
  run === 1 ? "claims.json" : `claims-${run}.json`;

export const reportName = (run: number) =>
  run === 1 ? "report.txt" : `report-${run}.txt`;

/** The report file that sits beside a claims file: `claims-<k>.json` gives `report-<k>.txt`, any other name gives `report.txt`. */
export const reportRel = (claimsPath: string) => {
  const slash = claimsPath.lastIndexOf("/");

  const run = Number(
    RUN_FILE.claims.exec(claimsPath.slice(slash + 1))?.groups?.["run"] ?? 1
  );

  return `${claimsPath.slice(0, slash + 1)}${reportName(run)}`;
};

/** The file names of one kind in a cycle directory, in run order; a directory that does not exist holds none. */
export const cycleFiles = (directory: string, kind: keyof typeof RUN_FILE) =>
  (fs.existsSync(directory) ? fs.readdirSync(directory) : [])
    .flatMap((name) => {
      const match = RUN_FILE[kind].exec(name);

      return match ? [{ name, run: Number(match.groups?.["run"] ?? 1) }] : [];
    })
    .toSorted((a, b) => a.run - b.run)
    .map(({ name }) => name);
