import fs from "node:fs";
import path from "node:path";

import { platformEntries, PHASES } from "../lib/config-types.ts";
import type { LaunchEntry } from "../lib/config-types.ts";
import { parseConfig } from "../lib/config.ts";
import { nodeErrorCode } from "../lib/fs-ext.ts";
import { sortedJson } from "../lib/json.ts";
import type { JsonObject } from "../lib/json.ts";
import { DEFAULT_LEVEL } from "../lib/level.ts";
import type { Level } from "../lib/level.ts";
import { writeAtomic, writeJsonAtomic } from "../lib/node-fs-ext.ts";
import type { PlatformId } from "../lib/platform-registry.ts";
import { loadPricing, resolveOverridePricer } from "../lib/pricing.ts";
import type { OverridePricer, Pricer } from "../lib/pricing.ts";
import { withoutSessionId } from "../lib/session-id.ts";
import {
  DIAGNOSTICS_FILE,
  DIAGNOSTICS_REPORT,
  statePath,
} from "../lib/session-paths.ts";
import { readManifest } from "../lib/session.ts";
import { readGap } from "../lib/usage/store.ts";
import { hostOwns, phaseValue, resolveLevel } from "../policy/roster.ts";
import type { StoredCapture } from "./capture-store.ts";
import {
  callStageOf,
  callKeyOf,
  isCall,
  readCaptures,
} from "./capture-store.ts";
import { lineTotal } from "./delivered-diff.ts";
import { earlierRuns } from "./diagnostics-compare.ts";
import type { HostWindow } from "./diagnostics-host-read.ts";
import type { HostPorts, HostReadLog, HostReads } from "./diagnostics-hosts.ts";
import {
  readHosts,
  runRequestOf,
  rowsInSeveralRuns,
} from "./diagnostics-hosts.ts";
import {
  detachDropped,
  droppedAt,
  launchesOf,
  withNativeSpans,
} from "./diagnostics-launches.ts";
import type { ReviewedRound } from "./diagnostics-rounds.ts";
import {
  placesOf,
  readReviewedRounds,
  slotRuns,
  reviewChoiceFacts,
  reviewFacts,
  roundTimingOf,
} from "./diagnostics-rounds.ts";
import {
  deliveredPeriodsOf,
  followUpsOf,
  stageIntervals,
  stageMilestones,
  isLiteBriefCall,
  roundWindows,
  roundMilestones,
  roundWorkloadOf,
} from "./diagnostics-timeline.ts";
import { reviewYieldFacts } from "./diagnostics-yield.ts";
import { opt } from "./domain/defined.ts";
import { REFUSED_REQUESTS } from "./domain/diagnostic-events.ts";
import type { RunFacts } from "./domain/diagnostics-facts.ts";
import { positive } from "./domain/diagnostics-gates.ts";
import { serializeDiagnostics } from "./domain/diagnostics-json.ts";
import { comparedRunOf } from "./domain/diagnostics-model.ts";
import { renderDiagnostics } from "./domain/diagnostics-render.ts";
import type {
  LaunchRole,
  LaunchScope,
  ScopedLaunch,
} from "./domain/dispatch-role.ts";
import { joinWarnings } from "./domain/format.ts";
import { clockFromRequests, followUpStartOf } from "./domain/host-calls.ts";
import { reviewStageOf } from "./domain/ids.ts";
import type { DeliveredFile } from "./domain/patch.ts";
import {
  DROPPED_PHASE,
  stageOverlapsOf,
  stageTimesOf,
  coveredMs,
  userWaitSpansOf,
  userWaitsOf,
  workingTimeOf,
} from "./domain/stages.ts";
import type { Milestone } from "./domain/stages.ts";
import type { CliDeps, HandlerContext } from "./handler.ts";
import { diagnosticsOn } from "./host-config.ts";
import { droppedSpans, foldLedger } from "./ledger.ts";
import { binding, latest, rowsOf } from "./records.ts";
import type { Fold } from "./records.ts";
import { readRetro, retroWarning } from "./retro.ts";
import { landedFiles } from "./story-state.ts";
import { verificationCycles } from "./verification-state.ts";
import { launches } from "./writer-state.ts";

const verbOf = (
  fold: Fold,
  tasked: boolean,
  reviewed: boolean,
  verified: boolean
): RunFacts["verb"] => {
  if (tasked) {
    return "implement";
  }

  const bound = binding(fold);

  // A plan session binds spec, plan and design together, so plan precedes design.
  if (bound?.plan !== undefined) {
    return "plan";
  }

  if (bound?.design !== undefined) {
    return "design";
  }

  if (reviewed) {
    return "review";
  }

  if (verified) {
    return "verify";
  }

  return bound?.spec !== undefined ||
    fold.records.some((r) => r.kind === "confirm")
    ? "spec"
    : undefined;
};

const aggregateOutcome = (values: (string | undefined)[]) => {
  const [only, ...others] = new Set(values.flatMap((value) => value ?? []));

  return others.length > 0 ? "mixed" : only;
};

/** A lower bound when a capture with the latest start has no end. */
const captureSpanOf = (
  captures: readonly StoredCapture[],
  requestMs: number | undefined
): RunFacts["captureSpan"] => {
  const ends = captures.flatMap(({ result }) => result?.end ?? []);
  const [first] = captures;
  const latestStart = captures.at(-1)?.start;

  if (first === undefined || ends.length === 0) {
    return undefined;
  }

  const start = requestMs ?? first.start;
  const end = Math.max(...ends);

  const open = captures.some(
    (capture) => capture.start === latestStart && !capture.result
  );

  return end < start
    ? undefined
    : { start, end, ...(open && { lowerBound: true as const }) };
};

interface HostRenderContext extends Pick<HandlerContext, "manifest" | "host"> {
  deps: HostPorts & { skillRoot?: string };
  excludeWindows?: readonly HostWindow[];
}

/** `undefined` for a session that is not a design increment, or an unreadable design. */
const designScopeOf = (
  fold: Fold,
  { manifest }: HostRenderContext
): LaunchScope | undefined => {
  const bound = binding(fold)?.design;

  if (manifest.increment === undefined || bound === undefined) {
    return undefined;
  }

  const dir = path.dirname(path.resolve(manifest.repositoryRoot, bound));

  try {
    const orchestrations = readCaptures(dir).captures.flatMap((capture) =>
      (capture.launches ?? []).filter(
        (launch) => launch.role === "child-orchestrator"
      )
    );

    return orchestrations.length > 0
      ? { sessionName: path.basename(dir), launches: orchestrations }
      : undefined;
  } catch {
    return undefined;
  }
};

/** The waits and idle times of the run; absent when not measured. */
const waitSpansOf = (
  span: RunFacts["captureSpan"],
  stages: readonly Milestone[],
  messages: readonly number[] | undefined,
  work: readonly { start: number; end: number }[],
  delivered: readonly { start: number; end: number }[]
) =>
  span && stages.length > 0 && messages
    ? userWaitSpansOf(span, messages, work, delivered)
    : undefined;

type WaitSpans = ReturnType<typeof waitSpansOf>;

/** The stage times of the capture span, which hold no idle time, and the waits. */
const stageFactsOf = (
  span: RunFacts["captureSpan"],
  stages: readonly Milestone[],
  clock: readonly Milestone[],
  intervals: ReturnType<typeof stageIntervals>,
  waitSpans: WaitSpans
) => {
  if (!span || stages.length === 0) {
    return {};
  }

  const idleMs = (waitSpans?.idle ?? []).reduce(
    (total, { start, end }) => total + end - start,
    0
  );

  const overlaps = stageOverlapsOf(clock, intervals, span, waitSpans?.idle);

  return {
    stageTimes: stageTimesOf(clock, span, waitSpans?.idle),
    ...(Object.keys(overlaps).length > 0 && { stageOverlaps: overlaps }),
    ...(waitSpans && { userWaits: userWaitsOf(clock, waitSpans.waits) }),
    ...(idleMs > 0 && { idleMs }),
  };
};

/** `waitedMs` counts the idle times too, so that the time worked holds no pause. */
const followUpFactsOf = (
  followUps: ReturnType<typeof followUpsOf>,
  starts: HostReads["followUpStarts"],
  waitSpans: WaitSpans
) => {
  const waits = waitSpans && [...waitSpans.waits, ...waitSpans.idle];

  return followUps.map(({ reopenedMs, state, landedMs }) => {
    const startMs = followUpStartOf(starts, reopenedMs);

    return {
      startMs,
      state,
      ...opt("landedMs", landedMs),
      ...(waits &&
        landedMs !== undefined && {
          waitedMs: coveredMs(waits, { start: startMs, end: landedMs }),
        }),
    };
  });
};

interface RunRead {
  facts: RunFacts;
  hostLog: HostReadLog;
}

const isRender = (capture: StoredCapture) => isCall(capture, "report render");

const isLook = (capture: StoredCapture) =>
  isCall(capture, "status show") || isCall(capture, "ledger query");

const hostKeyOf = ({ host, hostThread, hostId }: StoredCapture) =>
  hostThread === undefined && hostId === undefined
    ? undefined
    : JSON.stringify([host, hostThread ?? hostId]);

/** Before its first call that does more than look or render, a conversation did other work, so neither its calls nor its usage up to then belong to the run; an onlooker has no such call. */
const withoutOnlookers = (captures: StoredCapture[]) => {
  const workFrom = new Map<string | undefined, number>();

  for (const capture of captures) {
    if (!isLook(capture) && !isRender(capture)) {
      const key = hostKeyOf(capture);
      const from = workFrom.get(key) ?? Infinity;

      workFrom.set(key, Math.min(from, capture.start));
    }
  }

  return workFrom.size === 0
    ? captures
    : captures.filter((capture) => {
        const key = hostKeyOf(capture);

        return (
          key === undefined || capture.start >= (workFrom.get(key) ?? Infinity)
        );
      });
};

/** Only a finished render marks turns, because the store may not yet hold the turn of an open one. */
const renderMarksOf = (renders: readonly StoredCapture[]) =>
  renders.flatMap(({ walkthrough, result, start, host, hostId }) =>
    walkthrough && result
      ? [
          start,
          ...(walkthrough.storyAt === undefined ? [] : [walkthrough.storyAt]),
        ].map((atMs) => ({ atMs, host, hostId }))
      : []
  );

/** An agent that serves one review, a verification or a render counts to that stage, because it also runs while the clock reads another. */
const launchStageOf = (
  capture: StoredCapture,
  role: LaunchRole
): ScopedLaunch["stage"] => {
  if (
    isRender(capture) ||
    (role === "reviewer" && isCall(capture, "review run"))
  ) {
    return callStageOf(capture);
  }

  if (role === "utility" && isLiteBriefCall(capture)) {
    return "lite review";
  }

  return role === "verifier-lead" || role === "verifier"
    ? "verification"
    : undefined;
};

const scopedLaunchesOf = (capture: StoredCapture): ScopedLaunch[] =>
  (capture.launches ?? []).map((launch) => ({
    ...launch,
    ...opt("stage", launchStageOf(capture, launch.role)),
  }));

const verificationOf = (
  cycles: ReturnType<typeof verificationCycles>
): NonNullable<RunFacts["verification"]> => {
  const timed = cycles.filter((entry) => entry.span !== "pending");

  const untimed = timed.filter(
    (entry) => entry.span === "start not recorded"
  ).length;

  return {
    cycles: timed.length,
    durationMs: timed.reduce(
      (total, entry) =>
        total + (typeof entry.span === "object" ? entry.span.ms : 0),
      0
    ),
    verifiers: timed.reduce((total, entry) => total + entry.verifiers, 0),
    ...(untimed > 0 && { untimed }),
  };
};

const startOf = (
  [first]: readonly StoredCapture[],
  { manifest }: HostRenderContext
) => {
  const at = first?.start ?? Date.parse(manifest.createdAt);

  if (!Number.isFinite(at)) {
    return {};
  }

  const startedAtInstant = new Date(at).toISOString();

  return { startedAt: startedAtInstant.slice(0, 10), startedAtInstant };
};

const relaunchesOf = (fold: Fold, tasks: ReadonlySet<string>) =>
  [...tasks].reduce(
    (sum, task) =>
      sum +
      Math.max(
        0,
        new Set(launches(fold, task).map((row) => row.record.key)).size - 1
      ),
    0
  );

const provenanceOf = (captures: readonly StoredCapture[]) => {
  const snapshots = new Map(
    captures.map(({ version, build, config }) => {
      const snapshot = {
        ...opt("version", version),
        ...opt("build", build),
        ...opt("config", config),
      };

      return [sortedJson(snapshot), snapshot] as const;
    })
  );

  return [...snapshots]
    .toSorted(([a], [b]) => a.localeCompare(b))
    .map(([, snapshot]) => snapshot);
};

const settingOf = ({ models, effort }: LaunchEntry) => ({
  models: [...models],
  ...opt("effort", effort ?? undefined),
});

/** The settings of a snapshot at `level`, resolved by the rules that a run uses. */
const settingsOf = (
  source: JsonObject,
  level: Level,
  host: PlatformId | null
) => {
  const { config } = parseConfig(source);
  const writer = host && resolveLevel(config.coding[host], level);
  const utility = host && config.utility[host];

  return {
    ...(writer && { writer: settingOf(writer) }),
    ...(utility && { utility: settingOf(utility) }),
    reviewers: platformEntries(config.reasoning).flatMap(([platform, entry]) =>
      entry.nativeSubagentsOnly && !hostOwns(host, platform)
        ? []
        : entry.targets.map((map) => {
            const target = resolveLevel(map, level);

            return {
              platform,
              ...settingOf(target ?? { models: [], effort: null }),
            };
          })
    ),
    phases: PHASES.map((phase) => ({
      phase,
      reviewers: phaseValue(config.phases[phase]?.targets, level),
      rounds: phaseValue(config.phases[phase]?.rounds, level),
    })),
  };
};

/** A standalone review takes its level from a flag, which only its round records. */
const levelOf = (fold: Fold, rounds: readonly ReviewedRound[]) =>
  latest(fold, "level")?.data.level ?? rounds.at(-1)?.level;

const runSettingsOf = (
  captures: readonly StoredCapture[],
  host: PlatformId | null,
  level: Level = DEFAULT_LEVEL
) => {
  const snapshot = captures.findLast(({ config }) => config)?.config;

  return snapshot && settingsOf(snapshot, level, host);
};

/** No host session is unknown or unread. */
const allHostsRead = ({ unread, usages }: HostReads) =>
  unread === 0 &&
  usages.length > 0 &&
  usages.every((usage) => usage.unavailable === undefined);

/** Absent when the waits or the subagents are not measured. A platform delegate and a native slot run in the invocations, the other subagents in the host activity. */
const splitOf = (
  span: RunFacts["captureSpan"],
  waitSpans: ReturnType<typeof userWaitSpansOf> | undefined,
  hosts: HostReads,
  invocations: RunFacts["invocations"],
  toolkit: readonly { start: number; end: number }[]
): RunFacts["workingTime"] => {
  if (
    span &&
    waitSpans &&
    allHostsRead(hosts) &&
    hosts.usages.every(({ notes }) => readGap(notes) === undefined)
  ) {
    const agents = [
      ...hosts.activity.filter(({ agent }) => agent),
      ...invocations.flatMap(({ startMs, endMs }) =>
        startMs === undefined || endMs === undefined
          ? []
          : [{ start: startMs, end: endMs }]
      ),
    ];

    return workingTimeOf(
      span,
      [...waitSpans.waits, ...waitSpans.idle],
      agents,
      toolkit
    );
  }

  return undefined;
};

const phasesOf = (
  captures: readonly StoredCapture[],
  rounds: readonly ReviewedRound[],
  places: ReturnType<typeof placesOf>
) => {
  const phases = new Map<string, RunFacts["phases"][number]>(
    rounds.map(({ key, kind }) => [
      key,
      { key, name: reviewStageOf(kind ?? "code") },
    ])
  );

  const starts = new Map<string, number>();

  for (const capture of captures) {
    const { start, result, invocations } = capture;

    const [review, ...others] = new Set(
      invocations.flatMap(
        ({ subject }) => places.get(subject ?? "")?.round.key ?? []
      )
    );

    const key =
      review !== undefined && others.length === 0 ? review : callKeyOf(capture);

    if (!starts.has(key)) {
      starts.set(key, start);
    }

    if (!result) {
      continue;
    }

    const previous = phases.get(key);

    phases.set(key, {
      key,
      name: callStageOf(capture),
      ...opt("outcome", aggregateOutcome([previous?.outcome, result.outcome])),
      wallMs: (previous?.wallMs ?? 0) + Math.max(0, result.end - start),
    });
  }

  return [...phases.values()].toSorted(
    (a, b) =>
      (starts.get(a.key) ?? Infinity) - (starts.get(b.key) ?? Infinity) ||
      a.key.localeCompare(b.key)
  );
};

const readRun = (
  session: string,
  fold: Fold,
  outcome: string,
  hostContext: HostRenderContext
): RunRead => {
  const problems = { corrupt: 0, unreadable: 0 };

  const report = (problem: keyof typeof problems) => {
    problems[problem] += 1;
  };

  const readStore = () => {
    try {
      return readCaptures(session);
    } catch {
      report("unreadable");

      return { captures: [], corrupt: 0, storageFailed: 0 };
    }
  };

  const rounds = readReviewedRounds(session, report);
  // Only the review records have reported so far; `collection` mixes them with the other records.
  const reviewRecordFaults = problems.corrupt + problems.unreadable;
  const places = placesOf(rounds);
  const dropped = droppedSpans(fold);
  const { captures: stored, ...store } = readStore();

  const own = withoutOnlookers(stored);

  const captures = detachDropped(
    own.filter((capture) => !isRender(capture)),
    dropped
  );

  const phases = phasesOf(captures, rounds, places);
  const windows = roundWindows(captures, places, fold.records);
  const followUps = followUpsOf(fold);
  const createdMs = Date.parse(hostContext.manifest.createdAt);

  const request = runRequestOf(session, captures, {
    host: hostContext.host,
    deps: hostContext.deps,
    sessionId: hostContext.manifest.sessionId,
    createdMs,
  });

  const stages = Number.isFinite(createdMs)
    ? stageMilestones(fold, captures, request?.atMs ?? createdMs, followUps)
    : [];

  const captureSpan = captureSpanOf(captures, request?.atMs);

  const renders = stored.filter(isRender);

  // A read failure leaves the record unavailable and never gates rendering.
  const hosts = readHosts(session, captures, {
    host: hostContext.host,
    deps: hostContext.deps,
    startMs: createdMs,
    request,
    stages,
    followUps,
    launches: {
      sessionName: path.basename(session),
      launches: [...captures, ...renders].flatMap(scopedLaunchesOf),
    },
    renderMarks: renderMarksOf(renders),
    parentLaunches: designScopeOf(fold, hostContext),
    excludeWindows: hostContext.excludeWindows,
    roundPhases: roundMilestones(windows),
  });

  const invocations = withNativeSpans(
    session,
    rounds,
    hosts.spans.filter(
      ({ startMs, atMs }) => !droppedAt(dropped, startMs ?? atMs ?? Number.NaN)
    ),
    allHostsRead(hosts),
    launchesOf(captures, dropped, rounds, places)
  );

  const runOf = slotRuns(invocations);

  const tasks = new Set(
    rowsOf(fold, "writer").map((record) => record.data.task)
  );

  const completed = captures.filter(({ result }) => result).length;
  const clock = clockFromRequests(stages, hosts.followUpStarts);

  // Render calls and killed calls are work too; a killed one has only its start.
  const toolkit = own.map(({ start, result }) => ({
    start,
    end: result?.end ?? start,
  }));

  const work = [...toolkit, ...hosts.activity];

  // A ledger record older than the first recorded call shows that earlier calls went unrecorded. Seeded records carry the creation time, and their call is recorded in the design session.
  const firstCall = stored.find((capture) => !isRender(capture))?.start;

  const unrecordedStart =
    firstCall !== undefined &&
    fold.records.some(({ at }) => {
      const atMs = Date.parse(at);

      return atMs > createdMs && atMs < firstCall;
    });

  const faults = {
    corrupt: problems.corrupt + store.corrupt,
    unreadable: problems.unreadable,
    incomplete: captures.length - completed,
    storageFailed: store.storageFailed,
  };

  const hostNames = [...new Set(captures.flatMap(({ host }) => host ?? []))];

  const verifications = verificationCycles(fold).filter(
    (entry) => entry.record !== undefined
  );

  const reviewChoices = reviewChoiceFacts(session, fold);

  const recoverySelections = captures.flatMap(({ ref, result }) =>
    result?.recoverySelection ? [{ ...result.recoverySelection, ref }] : []
  );

  const recoveryExecutions = captures.flatMap(
    ({ result }) => result?.recoveryExecution ?? []
  );

  const level = levelOf(fold, rounds);

  const waitSpans = waitSpansOf(
    captureSpan,
    stages,
    hosts.userMessageTimes,
    work,
    deliveredPeriodsOf(fold, hostContext.manifest)
  );

  const facts: RunFacts = {
    ...opt("level", level),
    ...opt("settings", runSettingsOf(captures, hostContext.host, level)),
    ...opt(
      "workingTime",
      splitOf(captureSpan, waitSpans, hosts, invocations, toolkit)
    ),
    // NOTE: the ledger records no verb; the first artifact that exists names it, so a session with none omits it.
    ...opt(
      "verb",
      verbOf(fold, tasks.size > 0, rounds.length > 0, verifications.length > 0)
    ),
    outcome,
    ...opt("captureSpan", captureSpan),
    ...stageFactsOf(
      captureSpan,
      stages,
      clock,
      stageIntervals(fold, captures),
      waitSpans
    ),
    ...opt("usageUntil", hosts.usageUntil),
    os: process.platform,
    ...(hostNames.length && { hosts: hostNames }),
    ...startOf(captures, hostContext),
    phases: invocations.some(({ phase }) => phase === DROPPED_PHASE.key)
      ? [...phases, DROPPED_PHASE]
      : phases,
    invocations,
    reviews: rounds.flatMap((round) => reviewFacts(round, fold) ?? []),
    ...(reviewChoices.length && { reviewChoices }),
    ...reviewYieldFacts(rounds, invocations, runOf, fold),
    ...opt("reviewRecordFaults", positive(reviewRecordFaults)),
    ...(rounds.length && {
      roundTiming: roundTimingOf(rounds, runOf),
      roundWorkload: roundWorkloadOf(rounds, windows, runOf, hosts),
    }),
    ...(hosts.usages.length > 0 && { hostUsages: hosts.usages }),
    ...(hosts.unread > 0 && { unreadHostSessions: hosts.unread }),
    ...(followUps.length > 0 && {
      followUps: followUpFactsOf(followUps, hosts.followUpStarts, waitSpans),
    }),
    ...(verifications.length > 0 && {
      verification: verificationOf(verifications),
    }),
    ...readRetro(statePath(session, "retro.json"), hostContext.deps.skillRoot),
    collection: {
      completed,
      ...faults,
      partial: Object.values(faults).reduce(
        (sum, times) => sum + times,
        Number(unrecordedStart)
      ),
    },
    provenance: provenanceOf(captures),
    ...(recoverySelections.length && { recoverySelections }),
    ...(recoveryExecutions.length && { recoveryExecutions }),
    rejectedTools: captures.flatMap(({ tool, action, result }) =>
      result?.outcome !== undefined && REFUSED_REQUESTS.has(result.outcome)
        ? [
            {
              tool,
              action,
              cls: result.outcome,
              ...opt("message", result.message),
            },
          ]
        : []
    ),
    relaunches: relaunchesOf(fold, tasks),
  };

  return { facts, hostLog: hosts.log };
};

const windowsOf = (runs: readonly RunRead[]) =>
  runs.flatMap(({ hostLog }) => hostLog.map(({ window }) => window));

interface DiagnosticsWritten {
  path: string;
  warning?: string;
}

// NOTE: The warning names only the error code, never the message or path, and the 32-character cap keeps it short in the result summary.
const failureText = (what: string, error: unknown) => {
  const code = nodeErrorCode(error);
  const named = code !== undefined && /^[A-Z0-9_]{1,32}$/u.test(code);

  return `${what} (${named ? code : "error"})`;
};

/** `unavailable` when this report cannot be compared or the earlier reports cannot be read. */
const comparisonOf = (session: string, runs: readonly RunFacts[]) => {
  const run = comparedRunOf(runs);
  const unavailable = { state: "unavailable" as const };

  try {
    return run ? earlierRuns(session, run) : unavailable;
  } catch {
    return unavailable;
  }
};

/** Writes the report and its JSON from one render, which comes first so that a failed one loses nothing; the earlier JSON goes before the report changes, so it never describes another report. */
const writeDiagnosticsPair = (
  session: string,
  runs: readonly RunFacts[],
  pricer?: Pricer,
  overridePricer?: OverridePricer
): DiagnosticsWritten => {
  const output = path.join(session, DIAGNOSTICS_REPORT);
  const json = path.join(session, DIAGNOSTICS_FILE);

  const rendered = renderDiagnostics(
    runs,
    pricer,
    comparisonOf(session, runs),
    overridePricer
  );

  fs.rmSync(json, { force: true });
  writeAtomic(output, rendered.text);

  try {
    writeJsonAtomic(json, serializeDiagnostics(rendered.model));

    return { path: output };
  } catch (error) {
    return {
      path: output,
      warning: failureText(`${DIAGNOSTICS_FILE} not written`, error),
    };
  }
};

/** What one render reads of the session, or the warning that says why it could not. */
type Measurement =
  | {
      runs: RunFacts[];
      pricer: Pricer | undefined;
      overridePricer?: OverridePricer;
    }
  | { failure: string };

export const measureRun = (
  session: string,
  fold: Fold,
  outcome: string,
  host: HostRenderContext &
    Pick<HandlerContext, "config"> & {
      deps: Pick<CliDeps, "skillRoot">;
      /** The files of a landed delivery; absent without one or when they cannot be read. */
      delivered?: readonly DeliveredFile[] | undefined;
    },
  siblings: readonly RunRead[] = []
): Measurement => {
  try {
    const read = readRun(session, fold, outcome, {
      ...host,
      excludeWindows: windowsOf(siblings),
    });

    const { delivered } = host;

    const own = delivered
      ? {
          ...read,
          facts: {
            ...read.facts,
            delivered: {
              files: delivered.length,
              added: lineTotal(delivered, "added"),
              removed: lineTotal(delivered, "removed"),
            },
          },
        }
      : read;

    const runs = [own, ...siblings];

    const shared =
      siblings.length > 0
        ? rowsInSeveralRuns(runs.map(({ hostLog }) => hostLog))
        : [];

    return {
      runs: runs.map(({ facts }, index) => {
        const repeated = shared[index] ?? 0;

        return repeated > 0 ? { ...facts, usageCountedOnce: repeated } : facts;
      }),
      pricer: loadPricing(host.deps.skillRoot, host.config),
      overridePricer: resolveOverridePricer(
        "config" in host.config ? host.config.config.pricing : undefined
      ),
    };
  } catch (error) {
    return { failure: failureText("diagnostics render failed", error) };
  }
};

/** Writes the report as an extra of another command: a failure gives no path and a warning, never an error. */
export const writeMeasured = (
  session: string,
  measurement: Measurement
): Partial<DiagnosticsWritten> => {
  if ("failure" in measurement) {
    return { warning: measurement.failure };
  }

  try {
    return writeDiagnosticsPair(
      session,
      measurement.runs,
      measurement.pricer,
      measurement.overridePricer
    );
  } catch (error) {
    return { warning: failureText("diagnostics render failed", error) };
  }
};

const optionalDiagnostics = (...run: Parameters<typeof measureRun>) =>
  writeMeasured(run[0], measureRun(...run));

const incrementRuns = (
  fold: Fold,
  { manifest, host, deps }: HostRenderContext
) => {
  const bound = binding(fold)?.design;

  if (manifest.increment !== undefined || bound === undefined) {
    return { runs: [], warnings: [] };
  }

  // A repeated `completed` record replaces the session of its increment and keeps the increment's place.
  const dirs = new Map<string, string>();

  for (const { data } of rowsOf(fold, "increment", "completed")) {
    dirs.set(
      data.increment,
      path.resolve(manifest.repositoryRoot, data.sessionDir)
    );
  }

  const runs: RunRead[] = [];
  const warnings: string[] = [];

  for (const [id, dir] of dirs) {
    try {
      // NOTE: An increment reads only its own captured host sessions, and the earliest-completed increment owns a row that parallel windows share. The design run drops every window read here, so one run counts each row.
      runs.push(
        readRun(dir, foldLedger(dir), "rendered", {
          manifest: readManifest(dir),
          host,
          deps: { ...deps, env: withoutSessionId(host, deps.env) },
          excludeWindows: windowsOf(runs),
        })
      );
    } catch {
      warnings.push(`increment ${id} session unreadable; omitted from report`);
    }
  }

  return { runs, warnings };
};

// NOTE: `diagnostics render` is not captured as a tool observation, so it cannot describe its own run.
export const diagnosticsRender = async ({
  session,
  host,
  config,
  deps,
  manifest,
}: HandlerContext) => {
  if (!diagnosticsOn(config)) {
    return {
      ok: true as const,
      summary: "diagnostics off",
      value: { path: null, diagnostics: "off" as const },
    };
  }

  const fold = foldLedger(session);
  const context = { manifest, host, config, deps };
  const increments = incrementRuns(fold, context);

  const delivered = await landedFiles({ session, manifest, deps }, fold);

  const written = optionalDiagnostics(
    session,
    fold,
    "rendered",
    { ...context, delivered },
    increments.runs
  );

  if (written.path === undefined) {
    const failure = `${written.warning}; existing ${DIAGNOSTICS_REPORT} unchanged`;

    return {
      ok: false as const,
      reason: "diagnostics-failed" as const,
      summary: failure,
      value: { path: null, warning: failure },
    };
  }

  const warning = joinWarnings(
    written.warning,
    retroWarning(session, deps.skillRoot),
    ...increments.warnings
  );

  return {
    ok: true as const,
    summary: `diagnostics rendered: ${written.path}${warning === undefined ? "" : `; ${warning}`}`,
    value: {
      path: written.path,
      ...(warning !== undefined && { warning }),
      ...(increments.warnings.length > 0 && { warnings: increments.warnings }),
    },
  };
};
