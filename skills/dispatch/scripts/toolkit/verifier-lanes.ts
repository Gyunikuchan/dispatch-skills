// Pure lane rules for `brief verifier`: parse, shared-resource refusal, launch waves, warnings and lane focus.
import { isRecord } from "../lib/config.ts";

export interface Lane {
  readonly claims: readonly string[];
  /** `unknown` means the lane owns every resource, so it runs alone. */
  readonly resources: readonly string[] | "unknown";
  readonly testEdits: boolean;
}

/** At most this many verifiers run at the same time. */
const WAVE_LIMIT = 4;

const LANE_KEYS = new Set(["claims", "resources", "testEdits"]);

const isNonblankText = (item: unknown): item is string =>
  typeof item === "string" && item.trim() !== "";

const isTextList = (value: unknown): value is readonly string[] =>
  Array.isArray(value) && value.every(isNonblankText);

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

/** Launch waves as lane numbers: at most 4 lanes, at most one `testEdits` lane, and an `unknown` lane alone. */
export const laneWaves = (lanes: readonly Lane[]) => {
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
      if (open.length >= WAVE_LIMIT || (lane.testEdits && openEdits)) {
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

const PERMIT = "test edits permitted";
const FORBID = "no test edits";

/** Whether the call focus lets a lane edit tests. */
const permitsTestEdits = (focus: string) => {
  const lower = focus.toLowerCase();

  return lower.includes(PERMIT) && !lower.includes(FORBID);
};

/** The call focus without its test-edit phrases (each with one adjacent separator) and without blank sentences. */
const stripTestEditPhrases = (focus: string) => {
  const stripped = focus
    .replaceAll(
      /(?:, |; )(?:test edits permitted|no test edits)|(?:test edits permitted|no test edits)(?:, |; )?/giu,
      ""
    )
    .replaceAll(/(?<=^|\s)[.!?]+(?=\s|$)/gu, "")
    .replaceAll(/ {2,}/gu, " ")
    .trim();

  return stripped === "" || /[.!?]$/u.test(stripped)
    ? stripped
    : `${stripped}.`;
};

/** The focus of lane `number`: the call focus without test-edit phrases, then the lane scope and resource rule. */
export const laneFocus = (
  focus: string,
  number: number,
  count: number,
  lane: Lane
) => {
  const phrase = lane.testEdits && permitsTestEdits(focus) ? PERMIT : FORBID;

  const rule =
    lane.resources === "unknown"
      ? "This lane runs alone and owns every resource while it runs; name each mutable resource that a claim binds or changes in a concern."
      : `Before a claim binds or changes a mutable resource that entry ${number} does not list in resources, stop that claim, grade it not proved and report a concern.`;

  return [
    stripTestEditPhrases(focus),
    `Lane ${number} of ${count}: grade only the claims of entry ${number} of lanes in the assignment; ${phrase}.`,
    rule,
  ]
    .filter((part) => part !== "")
    .join(" ");
};
