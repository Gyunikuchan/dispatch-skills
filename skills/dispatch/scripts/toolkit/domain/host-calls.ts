import { readGap } from "../../lib/usage/store.ts";
import type {
  HostUnavailable,
  HostNotes,
  ModelCall,
  ResponseSource,
  StoreRead,
  SessionTree,
} from "../../lib/usage/store.ts";
import { dispatchRoleOf, launchesIn, launchStageIn } from "./dispatch-role.ts";
import type { DispatchRole, LaunchScope } from "./dispatch-role.ts";
import type { ContextSources } from "./host-context.ts";
import { stageAt, followUpAt } from "./stages.ts";
import type { HostStage, Milestone } from "./stages.ts";

export type UsageRow = ModelCall & { dispatchRole?: DispatchRole };

export interface HostUsageResult {
  rows: (UsageRow & { stage: HostStage; followUp?: number })[];
  /** In memory only, so a dedup can drop these sessions from the report. */
  childSessionIds?: string[];
  /** The follow-up starts that this read took from a user message; in memory only. */
  followUpStarts?: { reopenedMs: number; startMs: number }[];
  /** Per host subagent whose first prompt names launched prompt files: those files' digests, and its first and last message time where the store dates them; in memory only, so a native slot can find its subagent. */
  subagentSpans?: { files: string[]; startMs?: number; endMs?: number }[];
  /** The raw id of each `subagentSpans` entry, in the same order; in memory only. */
  subagentActors?: string[];
  /** When the user wrote or answered a question; absent as `userTurns` is. In memory only. */
  userMessageTimes?: number[];
  /** When the host model or a subagent ran; in memory only. */
  activity?: { start: number; end: number }[];
  response?: ResponseSource;
  /** What filled the context of the root session; absent where its store does not tell. */
  contextSources?: ContextSources;
  userTurns?: number;
  userTurnsByStage?: Partial<Record<HostStage, number>>;
  userTurnsByFollowUp?: number[];
  unavailable?: HostUnavailable;
  notes?: HostNotes;
}

/** A time at which an agent ran a render or wrote its story; `hostId` names the host session of that agent. */
export interface RenderMark {
  atMs: number;
  hostId?: string | undefined;
}

export interface PlacementInput {
  endMs: number;
  stages: readonly Milestone[];
  /** The follow-ups in time order, dropped ones included; `own` marks those that this host session reopened. */
  followUps?: readonly { reopenedMs: number; own: boolean }[];
  launches?: LaunchScope | undefined;
  /** The design session of an increment: its `child-orchestrator` launches also match. */
  parentLaunches?: LaunchScope | undefined;
  /** The marks of this session's renders, and the launch records of the render calls, whose agents did walkthrough work. */
  renders?: { marks: readonly RenderMark[]; launches: LaunchScope } | undefined;
}

const userTurnsOf = (
  { userMessages, questionAnswers = [], unavailable, notes }: StoreRead,
  stages: readonly Milestone[],
  followUpStartMs: readonly number[]
) => {
  if (
    !userMessages ||
    unavailable !== undefined ||
    readGap(notes, "host") !== undefined
  ) {
    return {};
  }

  const userTurnsByStage: Partial<Record<HostStage, number>> = {};

  for (const atMs of userMessages) {
    const stage = stageAt(stages, atMs);
    userTurnsByStage[stage] = (userTurnsByStage[stage] ?? 0) + 1;
  }

  const userTurnsByFollowUp = followUpStartMs.map(
    (_, index) =>
      userMessages.filter(
        (atMs) => followUpAt(followUpStartMs, atMs) === index + 1
      ).length
  );

  return {
    userMessageTimes: [...userMessages, ...questionAnswers],
    userTurns: userMessages.length,
    userTurnsByStage,
    ...(userTurnsByFollowUp.length > 0 && { userTurnsByFollowUp }),
  };
};

/** A follow-up starts at the user's request: the last message before its reopening, in the session that reopened it. */
const followUpStartsOf = (
  { userMessages = [] }: StoreRead,
  followUps: NonNullable<PlacementInput["followUps"]>
) =>
  followUps.flatMap(({ reopenedMs, own }, index) => {
    const after = followUps[index - 1]?.reopenedMs ?? -Infinity;

    const requests = own
      ? userMessages.filter((atMs) => atMs > after && atMs <= reopenedMs)
      : [];

    return requests.length > 0
      ? [{ reopenedMs, startMs: Math.max(...requests) }]
      : [];
  });

const keepsItsStage = (stage: HostStage) =>
  stage === "verification" || stage === "lite review";

type FollowUpStart = NonNullable<HostUsageResult["followUpStarts"]>[number];

const clockFromRequest = (
  clock: readonly Milestone[],
  { startMs, reopenedMs }: FollowUpStart
): readonly Milestone[] => [
  ...clock.map((milestone): Milestone =>
    milestone.atMs > startMs &&
    milestone.atMs < reopenedMs &&
    !keepsItsStage(milestone.stage)
      ? { ...milestone, stage: "implementation" }
      : milestone
  ),
  ...(keepsItsStage(stageAt(clock, startMs))
    ? []
    : [{ stage: "implementation" as const, atMs: startMs }]),
];

/** From each follow-up's request to its reopening, only a verification or a lite review keeps its stage, so a delivery ends at the request. */
export const clockFromRequests = (
  clock: readonly Milestone[],
  starts: readonly FollowUpStart[]
) => {
  let adjusted = clock;

  for (const start of starts) {
    adjusted = clockFromRequest(adjusted, start);
  }

  return adjusted;
};

/** Only a store that dates the start of a message can give the times. */
const spansOf = (
  agents: NonNullable<StoreRead["agents"]>,
  calls: readonly ModelCall[],
  own: LaunchScope | undefined
) =>
  agents.flatMap(({ id, launchPrompt }) => {
    const files = new Set(
      launchesIn(launchPrompt ?? "", own).map((launch) => launch.file)
    );

    const times = calls.flatMap(({ responseActor, firstAtMs, atMs }) =>
      responseActor === id && firstAtMs !== undefined
        ? [{ firstAtMs, atMs }]
        : []
    );

    return files.size > 0
      ? {
          actor: id,
          span: {
            files: [...files],
            ...(times.length > 0 && {
              startMs: Math.min(...times.map((time) => time.firstAtMs)),
              endMs: Math.max(...times.map((time) => time.atMs)),
            }),
          },
        }
      : [];
  });

/** A host call runs from its first record to its last; a subagent runs from its first call to its last, also between them. */
const activityOf = (calls: readonly ModelCall[]) =>
  [
    ...Map.groupBy(calls, (call) =>
      call.role === "subagent" ? (call.responseActor ?? call) : call
    ).values(),
  ].map((own) => ({
    start: Math.min(...own.map(({ firstAtMs, atMs }) => firstAtMs ?? atMs)),
    end: Math.max(...own.map(({ atMs }) => atMs)),
  }));

/** A whole-second time counts from the end of its second: from its start, a mark in that second would often pick the next turn. */
const startOfCall = ({ firstAtMs, atMs, wholeSecond }: ModelCall) =>
  (firstAtMs ?? atMs) + (wholeSecond ? 999 : 0);

const messageKey = ({ role, responseActor, atMs }: ModelCall) =>
  JSON.stringify([role, responseActor, atMs]);

/** For each mark, the message of the latest call that the marking agent had started by then. A mark after the window marks nothing, because its turn was not read. */
const markedMessages = (
  calls: readonly ModelCall[],
  roles: ReadonlyMap<string, DispatchRole>,
  marks: readonly RenderMark[],
  { sessionId, endMs }: { sessionId: string; endMs: number }
) =>
  new Set(
    marks.flatMap(({ atMs, hostId }) => {
      if (atMs > endMs) {
        return [];
      }

      // The session's own id also covers a child orchestrator that shares it; another id names a child session of this read.
      const marking =
        hostId === undefined || hostId === sessionId
          ? ({ role, responseActor }: ModelCall) =>
              role === "host" ||
              roles.get(responseActor ?? "") === "child-orchestrator"
          : ({ responseActor }: ModelCall) => responseActor === hostId;

      let latest: ModelCall | undefined;

      for (const call of calls) {
        if (
          call.skip === undefined &&
          marking(call) &&
          startOfCall(call) <= atMs &&
          (latest === undefined || startOfCall(call) > startOfCall(latest))
        ) {
          latest = call;
        }
      }

      return latest ? [messageKey(latest)] : [];
    })
  );

export const placeCalls = (
  read: SessionTree,
  {
    stages: clock,
    followUps = [],
    launches,
    parentLaunches,
    renders,
    sessionId,
    endMs,
  }: PlacementInput & { sessionId: string }
): HostUsageResult => {
  const { calls, agents = [], response, unavailable, notes } = read;

  const roles = new Map(
    agents.map(({ id, launchPrompt }) => [
      id,
      dispatchRoleOf(launchPrompt, [launches, parentLaunches]),
    ])
  );

  const followUpStarts = followUpStartsOf(read, followUps);

  const stages = clockFromRequests(clock, followUpStarts);

  // A session that dated no request for a follow-up counts it from the reopening.
  const followUpStartMs = followUps.map(
    ({ reopenedMs }) =>
      followUpStarts.find((start) => start.reopenedMs === reopenedMs)
        ?.startMs ?? reopenedMs
  );

  const pinned = new Map(
    agents.map(({ id, launchPrompt }) => [
      id,
      launchStageIn(launchPrompt, [launches, parentLaunches]),
    ])
  );

  const spans = spansOf(agents, calls, launches);

  const marked = markedMessages(calls, roles, renders?.marks ?? [], {
    sessionId,
    endMs,
  });

  const renderAgents = new Set(
    agents.flatMap(({ id, launchPrompt }) =>
      launchesIn(launchPrompt ?? "", renders?.launches).length > 0 ? [id] : []
    )
  );

  const stageOf = (call: ModelCall, role: DispatchRole | undefined) => {
    // A verifier-lead turn belongs to verification wherever the clock puts it, since its re-checks also run inside implementation and code review.
    if (role === "verifier-lead") {
      return "verification";
    }

    if (
      marked.has(messageKey(call)) ||
      renderAgents.has(call.responseActor ?? "")
    ) {
      return "walkthrough";
    }

    // A reviewer counts to the stage of its own review, whatever else runs then.
    return pinned.get(call.responseActor ?? "") ?? stageAt(stages, call.atMs);
  };

  return {
    rows: calls.map((call) => {
      const followUp = followUpAt(followUpStartMs, call.atMs);

      const dispatchRole =
        call.role === "subagent"
          ? (roles.get(call.responseActor ?? "") ?? "unknown")
          : undefined;

      return {
        ...call,
        ...(followUp !== undefined && { followUp }),
        stage: stageOf(call, dispatchRole),
        ...(dispatchRole !== undefined && { dispatchRole }),
      };
    }),
    ...(agents.length > 0 && { childSessionIds: agents.map(({ id }) => id) }),
    ...(spans.length > 0 && {
      subagentSpans: spans.map(({ span }) => span),
      subagentActors: spans.map(({ actor }) => actor),
    }),
    ...(followUpStarts.length > 0 && { followUpStarts }),
    activity: activityOf(calls),
    response,
    ...userTurnsOf(read, stages, followUpStartMs),
    ...(unavailable !== undefined && { unavailable }),
    ...(notes && { notes }),
  };
};
