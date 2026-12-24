import fs from "node:fs";
import path from "node:path";

import { nodeErrorCode } from "../lib/fs-ext.ts";
import { sortedJson } from "../lib/json.ts";
import { writeAtomic, writeJsonAtomic } from "../lib/node-fs-ext.ts";
import { loadPricing } from "../lib/pricing.ts";
import type { Pricer } from "../lib/pricing.ts";
import { statePath } from "../lib/session-paths.ts";
import { readManifest } from "../lib/session.ts";
import type { LaunchScope } from "../lib/usage/dispatch-role.ts";
import type { HostWindow, PhaseMilestone } from "../lib/usage/rows.ts";
import type { StoredCapture } from "./capture-store.ts";
import { callStageOf, callKeyOf, readCaptures } from "./capture-store.ts";
import type { HostPorts, HostReadLog } from "./diagnostics-hosts.ts";
import { readHosts, rowsInSeveralRuns } from "./diagnostics-hosts.ts";
import { withNativeSpans, launchesOf } from "./diagnostics-launches.ts";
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
  stageMilestones,
  roundWindows,
  roundMilestones,
  roundWorkloadOf,
} from "./diagnostics-timeline.ts";
import { reviewYieldFacts } from "./diagnostics-yield.ts";
import { opt } from "./domain/defined.ts";
import { REFUSED_REQUESTS } from "./domain/diagnostic-events.ts";
import type { RunFacts } from "./domain/diagnostics-facts.ts";
import { serializeDiagnostics } from "./domain/diagnostics-json.ts";
import { renderDiagnostics } from "./domain/diagnostics-render.ts";
import { joinWarnings } from "./domain/format.ts";
import { reviewStageOf } from "./domain/ids.ts";
import type { CliDeps, HandlerContext } from "./handler.ts";
import { diagnosticsOn } from "./host-config.ts";
import { foldLedger } from "./ledger.ts";
import { binding, latest, rowsOf } from "./records.ts";
import type { Fold } from "./records.ts";
import { readRetro, retroWarning } from "./retro.ts";
import { verificationCycles } from "./verification-state.ts";
import { launches } from "./writer-state.ts";

/** A verb from the artifacts alone: writer tasks, then the latest bind's plan or design, then review rounds, verification cycles, a confirmed or bound spec. */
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

/** Earliest start to latest recorded end; a lower bound when a capture with the latest start has no end. */
const captureSpanOf = (
  captures: readonly StoredCapture[]
): RunFacts["captureSpan"] => {
  const ends = captures.flatMap(({ result }) => result?.end ?? []);
  const [first] = captures;
  const latestStart = captures.at(-1)?.start;

  if (first === undefined || ends.length === 0) {
    return undefined;
  }

  const { start } = first;
  const end = Math.max(...ends);

  const open = captures.some(
    (capture) => capture.start === latestStart && !capture.result
  );

  return end < start
    ? undefined
    : { start, end, ...(open && { lowerBound: true as const }) };
};

/** The rendering host's context; `envOnly` reads only the rendering host's session and adds no unread records. */
interface HostRenderContext extends Pick<HandlerContext, "manifest" | "host"> {
  deps: HostPorts & { skillRoot?: string };
  envOnly?: true;
  /** Spans of host sessions that other runs of the same report count; this run drops the rows inside them. */
  excludeWindows?: readonly HostWindow[];
}

/** The launch scope of an increment's design session: the `child-orchestrator` records of its captures under the design folder name; `undefined` for any other session or an unreadable design. */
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

interface RunRead {
  facts: RunFacts;
  hostLog: HostReadLog;
}

/** Reads the host sessions of a run; a read failure leaves its record unavailable and never gates rendering. */
const hostsOf = (
  session: string,
  fold: Fold,
  captures: readonly StoredCapture[],
  phases: readonly PhaseMilestone[],
  roundPhases: readonly PhaseMilestone[],
  context: HostRenderContext
) => {
  const { manifest, host, deps, envOnly = false, excludeWindows } = context;
  const startMs = Date.parse(manifest.createdAt);

  return readHosts(
    session,
    captures,
    {
      host,
      deps,
      startMs,
      stages: Number.isFinite(startMs)
        ? stageMilestones(fold, captures, startMs)
        : [],
      phases,
      launches: {
        sessionName: path.basename(session),
        launches: captures.flatMap((capture) => capture.launches ?? []),
      },
      parentLaunches: designScopeOf(fold, context),
      excludeWindows,
      roundPhases,
    },
    envOnly
  );
};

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

/** When the run started: its first capture, else the creation of its session, else nothing when the manifest is refused. */
const startOf = (
  session: string,
  [first]: readonly StoredCapture[],
  hostContext: HostRenderContext | undefined
) => {
  const createdMs = () => {
    try {
      const { createdAt } = hostContext?.manifest ?? readManifest(session);

      return Date.parse(createdAt);
    } catch {
      return Number.NaN;
    }
  };

  const at = first?.start ?? createdMs();

  if (!Number.isFinite(at)) {
    return {};
  }

  const startedAtInstant = new Date(at).toISOString();

  return { startedAt: startedAtInstant.slice(0, 10), startedAtInstant };
};

/** Writer launches after the first of each task. */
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

/** The report's phases: one per review and one per other call, with the wall time of their finished calls; the milestones place host work in them. */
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

  const milestones: PhaseMilestone[] = [];
  // The captures are in start order, so the first call of a phase sets its place.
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

    milestones.push({ phase: key, atMs: start });
  }

  return {
    phases: [...phases.values()].toSorted(
      (a, b) =>
        (starts.get(a.key) ?? Infinity) - (starts.get(b.key) ?? Infinity) ||
        a.key.localeCompare(b.key)
    ),
    milestones,
  };
};

/** Joins the facts of one run from its captures, review rounds, ledger and host sessions, independently of the strict walkthrough reader. */
const readRun = (
  session: string,
  fold: Fold,
  outcome: string,
  hostContext?: HostRenderContext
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
  const places = placesOf(rounds);
  const { captures, ...store } = readStore();
  const { phases, milestones } = phasesOf(captures, rounds, places);
  const windows = roundWindows(captures, places, fold.records);

  const hosts =
    hostContext &&
    hostsOf(
      session,
      fold,
      captures,
      milestones,
      roundMilestones(windows),
      hostContext
    );

  // Yield, timing and workload read the native spans, so the host read comes before them.
  const invocations = withNativeSpans(
    session,
    rounds,
    hosts?.spans ?? [],
    launchesOf(captures, rounds, places)
  );

  const runOf = slotRuns(invocations);

  const tasks = new Set(
    rowsOf(fold, "writer").map((record) => record.data.task)
  );

  const completed = captures.filter(({ result }) => result).length;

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

  const facts: RunFacts = {
    ...opt("level", latest(fold, "level")?.data.level),
    // NOTE: the ledger records no verb; the first artifact that exists names it, so a session with none omits it.
    ...opt(
      "verb",
      verbOf(fold, tasks.size > 0, rounds.length > 0, verifications.length > 0)
    ),
    outcome,
    ...opt("captureSpan", captureSpanOf(captures)),
    os: process.platform,
    ...(hostNames.length && { hosts: hostNames }),
    ...startOf(session, captures, hostContext),
    phases,
    invocations,
    reviews: rounds.flatMap((round) => reviewFacts(round, fold) ?? []),
    ...(reviewChoices.length && { reviewChoices }),
    ...reviewYieldFacts(rounds, invocations, runOf, fold),
    ...(rounds.length && {
      roundTiming: roundTimingOf(rounds, runOf),
      roundWorkload: roundWorkloadOf(rounds, windows, runOf, hosts),
    }),
    ...(hosts && hosts.usages.length > 0 && { hostUsages: hosts.usages }),
    ...(hosts && hosts.unread > 0 && { unreadHostSessions: hosts.unread }),
    ...(verifications.length > 0 && {
      verification: verificationOf(verifications),
    }),
    ...readRetro(statePath(session, "retro.json"), hostContext?.deps.skillRoot),
    collection: {
      completed,
      ...faults,
      partial: Object.values(faults).reduce((sum, times) => sum + times, 0),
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

  return { facts, hostLog: hosts?.log ?? [] };
};

export const sessionFacts = (...run: Parameters<typeof readRun>) =>
  readRun(...run).facts;

const windowsOf = (runs: readonly RunRead[]) =>
  runs.flatMap(({ hostLog }) => hostLog.map(({ window }) => window));

/** A written report: its path, and the warning when the report was written but its JSON was not. */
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

/** Writes the report and its JSON from one render, which comes first so that a failed one loses nothing; the earlier JSON goes before the report changes, so it never describes another report. */
export const writeDiagnosticsPair = (
  session: string,
  runs: readonly RunFacts[],
  pricer?: Pricer
): DiagnosticsWritten => {
  const output = path.join(session, "diagnostics.md");
  const json = path.join(session, "diagnostics.json");

  const rendered = renderDiagnostics(runs, pricer);

  fs.rmSync(json, { force: true });
  writeAtomic(output, rendered.text);

  try {
    writeJsonAtomic(json, serializeDiagnostics(rendered.model));

    return { path: output };
  } catch (error) {
    return {
      path: output,
      warning: failureText("diagnostics.json not written", error),
    };
  }
};

/** Renders the report as an extra of another command: a failure gives no path and a warning, never an error. */
export const optionalDiagnostics = (
  session: string,
  fold: Fold,
  outcome: string,
  host?: HostRenderContext &
    Pick<HandlerContext, "config"> & { deps: Pick<CliDeps, "skillRoot"> },
  siblings: readonly RunRead[] = []
): Partial<DiagnosticsWritten> => {
  try {
    const own = readRun(
      session,
      fold,
      outcome,
      host && { ...host, excludeWindows: windowsOf(siblings) }
    );

    const runs = [own, ...siblings];

    // A report of one run has no second run to repeat a row.
    const shared =
      siblings.length > 0
        ? rowsInSeveralRuns(runs.map(({ hostLog }) => hostLog))
        : [];

    return writeDiagnosticsPair(
      session,
      runs.map(({ facts }, index) => {
        const repeated = shared[index] ?? 0;

        return repeated > 0 ? { ...facts, usageCountedOnce: repeated } : facts;
      }),
      host && loadPricing(host.deps.skillRoot, host.config)
    );
  } catch (error) {
    return { warning: failureText("diagnostics render failed", error) };
  }
};

/** The run of each completed increment of a design session, in ledger order; a session that cannot be read adds one warning naming its increment. */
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
          deps: { ...deps, env: {} },
          excludeWindows: windowsOf(runs),
        })
      );
    } catch {
      warnings.push(`increment ${id} session unreadable; omitted from report`);
    }
  }

  return { runs, warnings };
};

// NOTE: Render is not captured as a tool observation, so it cannot describe its own run.
// oxlint-disable-next-line eslint/require-await -- handler signature requires async; render builds synchronously.
export const diagnosticsRender = async ({
  session,
  host,
  config,
  deps,
  manifest,
}: HandlerContext) => {
  if (!diagnosticsOn(config)) {
    return {
      ok: true,
      exit: 0,
      summary: "diagnostics off",
      value: { path: null },
    };
  }

  const fold = foldLedger(session);
  const context = { manifest, host, config, deps };
  const increments = incrementRuns(fold, context);

  const written = optionalDiagnostics(
    session,
    fold,
    "rendered",
    context,
    increments.runs
  );

  if (written.path === undefined) {
    return {
      ok: false,
      exit: 4,
      reason: "diagnostics-failed",
      summary: `${written.warning}; existing diagnostics.md unchanged`,
      value: { path: null },
    };
  }

  const warning = joinWarnings(
    written.warning,
    retroWarning(session, deps.skillRoot),
    ...increments.warnings
  );

  return {
    ok: true,
    exit: 0,
    summary: `diagnostics rendered: ${written.path}${warning === undefined ? "" : `; ${warning}`}`,
    value: {
      path: written.path,
      ...(warning !== undefined && { warning }),
      ...(increments.warnings.length > 0 && { warnings: increments.warnings }),
    },
  };
};
