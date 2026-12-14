import { isNonBlank, isRecord } from "../lib/json.ts";
import { toPosixPath } from "./domain/relative-path.ts";
// Pure lane rules for `brief verifier`: cycle layout, parse, shared-resource refusal, launch waves, warnings and lane focus.

// SECTION: Cycle layout
// `brief verifier` writes this layout and `verification-record.ts`, `claim-table.ts` and `proof-view.ts` read it back, so all share these names.

/** The session-relative directory that holds every verification cycle. */
export const VERIFICATION_DIR = "verification";

/** The session-relative directory of one verification cycle, `verification/<cycle>`. */
export const cycleRel = (cycle: number | string) =>
  `${VERIFICATION_DIR}/${cycle}`;

/** The session-relative directory of lane `number` (from 1) inside a cycle directory. */
export const laneRel = (cycleDir: string, number: number) =>
  `${cycleDir}/lane-${number}`;

/** The claims file of a continuation run in a cycle or lane directory, `claims-<k>.json` with `k` from 2. */
const CLAIMS_RUN = /^claims-(?<run>[2-9]|[1-9]\d+)\.json$/u;

/** The claims file of run `run` in a cycle or lane directory. */
export const claimsName = (run: number) =>
  run === 1 ? "claims.json" : `claims-${run}.json`;

/** The verifier notes file of run `run` in a cycle or lane directory. */
export const reportName = (run: number) =>
  run === 1 ? "report.txt" : `report-${run}.txt`;

/** The notes file that sits beside a claims file: `claims-<k>.json` gives `report-<k>.txt`, any other name gives `report.txt`. */
export const reportRel = (claimsPath: string) => {
  const slash = claimsPath.lastIndexOf("/");
  const run = CLAIMS_RUN.exec(claimsPath.slice(slash + 1))?.groups?.["run"];

  return `${claimsPath.slice(0, slash + 1)}${reportName(run === undefined ? 1 : Number(run))}`;
};

/** The session-relative assignment file of a cycle directory. */
export const assignmentRel = (cycleDir: string) =>
  `${cycleDir}/assignment.json`;

const LANE_GROUP = new RegExp(
  `^(?:.*/)?${VERIFICATION_DIR}/[^/]+/lane-[^/]+(?=/)`,
  "u"
);

/** The lane directory of a claims file, `verification/<cycle>/lane-<n>`; every other path belongs to the single-brief group (empty string). */
export const laneGroup = (file: string) =>
  LANE_GROUP.exec(toPosixPath(file))?.[0] ?? "";

// SECTION: Lane rules

export interface Lane {
  readonly claims: readonly string[];
  /** `unknown` means the lane owns every resource, so it runs alone. */
  readonly resources: readonly string[] | "unknown";
  readonly testEdits: boolean;
}

const LANE_KEYS = new Set(["claims", "resources", "testEdits"]);

const isTextList = (value: unknown): value is readonly string[] =>
  Array.isArray(value) && value.every(isNonBlank);

const parseLane = (entry: unknown, number: number) => {
  if (!isRecord(entry)) {
    return { problem: `lane ${number} is not an object` };
  }

  const unknownKey = Object.keys(entry).find((key) => !LANE_KEYS.has(key));

  if (unknownKey !== undefined) {
    return { problem: `lane ${number} has unknown key ${unknownKey}` };
  }

  const { claims, resources = "unknown", testEdits = false } = entry;

  if (!isTextList(claims)) {
    return {
      problem: `lane ${number} claims is not an array of nonblank strings`,
    };
  }

  if (resources !== "unknown" && !isTextList(resources)) {
    return {
      problem: `lane ${number} resources is not "unknown" or an array of nonblank strings`,
    };
  }

  if (typeof testEdits !== "boolean") {
    return { problem: `lane ${number} testEdits is not a boolean` };
  }

  return { lane: { claims, resources, testEdits } satisfies Lane };
};

/** The lanes of an assignment, or the first reason they cannot be read; an absent or empty list gives no lanes. */
export const parseLanes = (value: unknown) => {
  const lanes: Lane[] = [];

  if (value === undefined) {
    return { lanes };
  }

  if (!Array.isArray(value)) {
    return { problem: "lanes is not an array" };
  }

  for (const [index, entry] of value.entries()) {
    const parsed = parseLane(entry, index + 1);

    if (parsed.lane === undefined) {
      return { problem: parsed.problem };
    }

    lanes.push(parsed.lane);
  }

  return { lanes };
};

const resourceKey = (name: string) => name.trim().toLowerCase();

const resourceNames = (lane: Lane) =>
  lane.resources === "unknown" ? [] : lane.resources;

/** The first pair of lanes (in lane order) that name one resource, with the name as the earlier lane spells it. */
export const sharedResource = (lanes: readonly Lane[]) => {
  for (const [first, earlier] of lanes.entries()) {
    for (const [offset, later] of lanes.slice(first + 1).entries()) {
      const owned = new Set(resourceNames(later).map(resourceKey));

      const name = resourceNames(earlier).find((resource) =>
        owned.has(resourceKey(resource))
      );

      if (name !== undefined) {
        return {
          first: first + 1,
          second: first + offset + 2,
          name: name.trim(),
        };
      }
    }
  }

  return null;
};

/** Launch waves as lane numbers: at most `limit` lanes, at most one `testEdits` lane, and an `unknown` lane alone. */
export const laneWaves = (lanes: readonly Lane[], limit: number) => {
  const waves: number[][] = [];
  let open: number[] = [];
  let openEdits = false;

  const close = () => {
    if (open.length > 0) {
      waves.push(open);
    }

    open = [];
    openEdits = false;
  };

  for (const [index, lane] of lanes.entries()) {
    const number = index + 1;

    if (lane.resources === "unknown") {
      close();
      waves.push([number]);
    } else {
      if (open.length >= limit || (lane.testEdits && openEdits)) {
        close();
      }

      open.push(number);
      openEdits ||= lane.testEdits;
    }
  }

  close();

  return waves;
};

/** Warnings for claims that no lane or several lanes name, and lanes that name no assigned claim. */
export const laneWarnings = (
  claimIds: readonly string[],
  lanes: readonly Lane[]
) => {
  const assigned = new Set(claimIds);

  const owners = (id: string) =>
    lanes.flatMap((lane, index) =>
      lane.claims.includes(id) ? [index + 1] : []
    );

  return [
    ...claimIds.flatMap((id) =>
      owners(id).length === 0 ? [`claim ${id} is in no lane`] : []
    ),
    ...claimIds.flatMap((id) =>
      owners(id).length > 1
        ? [`claim ${id} is in lanes ${owners(id).join(", ")}`]
        : []
    ),
    ...lanes.flatMap((lane, index) =>
      lane.claims.some((id) => assigned.has(id))
        ? []
        : [`lane ${index + 1} names no assigned claim`]
    ),
  ];
};

/** The focus of lane `number`: the call focus verbatim (closed with a full stop), then the lane scope and resource rule. The brief's `testEdits` slot, not the focus text, grants test scope. */
export const laneFocus = (
  focus: string,
  number: number,
  count: number,
  lane: Lane
) => {
  const rule =
    lane.resources === "unknown"
      ? "This lane runs alone and owns every resource while it runs; name each mutable resource that a claim binds or changes in a concern."
      : `Before a claim binds or changes a mutable resource that entry ${number} does not list in resources, stop that claim, grade it not proved and report a concern.`;

  return [
    /[.!?]$/u.test(focus) ? focus : `${focus}.`,
    `Lane ${number} of ${count}: grade only the claims of entry ${number} of lanes in the assignment.`,
    rule,
  ].join(" ");
};
