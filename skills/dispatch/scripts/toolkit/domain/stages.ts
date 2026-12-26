import { DASH } from "./format.ts";

export const STAGE_ORDER = [
  "spec",
  "design",
  "design review",
  "plan",
  "plan review",
  "implementation",
  "verification",
  "code review",
  "lite review",
  "walkthrough",
  "delegate",
] as const;

export type HostStage = (typeof STAGE_ORDER)[number];

/** One phase for the cost of every dropped follow-up; its name is no stage, so the cost stays unattributed. */
export const DROPPED_PHASE = {
  key: "dropped-follow-ups",
  name: "dropped follow-ups",
} as const;

export const RESPONSE_STAGES = [...STAGE_ORDER, "unattributed"] as const;

export type ResponseStage = (typeof RESPONSE_STAGES)[number];

export interface Milestone {
  stage: HostStage;
  atMs: number;
}

export interface PhaseMilestone {
  phase: string;
  atMs: number;
}

export const stageAt = (stages: readonly Milestone[], ms: number) => {
  let [selected] = stages;

  for (const stage of stages) {
    if (
      stage.atMs <= ms &&
      (!selected || stage.atMs >= selected.atMs || selected.atMs > ms)
    ) {
      selected = stage;
    }
  }

  return selected?.stage ?? "spec";
};

export const phaseAt = (phases: readonly PhaseMilestone[], ms: number) => {
  let selected: PhaseMilestone | undefined;

  for (const phase of phases) {
    if (phase.atMs <= ms && (!selected || phase.atMs >= selected.atMs)) {
      selected = phase;
    }
  }

  return selected?.phase;
};

/** The ordinal of the last follow-up that started at or before `atMs`; undefined before the first. */
export const followUpAt = (starts: readonly number[], atMs: number) =>
  starts.findLastIndex((startMs) => startMs <= atMs) + 1 || undefined;

export const STAGE_NAMES: readonly string[] = STAGE_ORDER;

/** Response and follow-up rows name a missing stage; the other tables print a dash for it, and stored reports hold both forms. */
export const namedStage = (stage: string) =>
  stage === DASH ? "unattributed" : stage;

export const isUnattributed = (stage: string) =>
  namedStage(stage) === "unattributed";

export const stageRank = (stage: string) => {
  const rank = STAGE_NAMES.indexOf(stage);

  return rank === -1 ? 99 : rank;
};
