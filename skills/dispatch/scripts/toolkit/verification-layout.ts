// Cycle layout: `brief verifier` names these paths and the verifier lead writes them; lint reads them back, so all share one definition.

/** The session-relative directory that holds every verification cycle. */
export const VERIFICATION_DIR = "verification";

/** The session-relative directory of one verification cycle, `verification/<cycle>`. */
export const cycleRel = (cycle: number | string) =>
  `${VERIFICATION_DIR}/${cycle}`;

/** The claims file of a continuation run in a cycle directory, `claims-<k>.json` with `k` from 2. */
const CLAIMS_RUN = /^claims-(?<run>[2-9]|[1-9]\d+)\.json$/u;

/** The claims file of run `run` in a cycle directory. */
export const claimsName = (run: number) =>
  run === 1 ? "claims.json" : `claims-${run}.json`;

/** The report file of run `run` in a cycle directory. */
export const reportName = (run: number) =>
  run === 1 ? "report.txt" : `report-${run}.txt`;

/** The report file that sits beside a claims file: `claims-<k>.json` gives `report-<k>.txt`, any other name gives `report.txt`. */
export const reportRel = (claimsPath: string) => {
  const slash = claimsPath.lastIndexOf("/");
  const run = CLAIMS_RUN.exec(claimsPath.slice(slash + 1))?.groups?.["run"];

  return `${claimsPath.slice(0, slash + 1)}${reportName(run === undefined ? 1 : Number(run))}`;
};
