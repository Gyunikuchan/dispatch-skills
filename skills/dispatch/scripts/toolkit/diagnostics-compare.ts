import fs from "node:fs";
import path from "node:path";

import { median } from "../lib/median.ts";
import { DIAGNOSTICS_FILE } from "../lib/session-paths.ts";
import { sessionFolders } from "../lib/session.ts";
import { parseDiagnostics } from "./domain/diagnostics-json.ts";
import type { StoredReport } from "./domain/diagnostics-json.ts";
import { EARLIER_RUNS_NEEDED } from "./domain/diagnostics-types.ts";
import { namedStage, stageRank } from "./domain/stages.ts";

interface Run {
  verb: string;
  startedAt: string;
}

const storedReport = (folder: string) => {
  let text: string;

  try {
    text = fs.readFileSync(path.join(folder, DIAGNOSTICS_FILE), "utf-8");
  } catch {
    return null;
  }

  const parsed = parseDiagnostics(text);

  return "skipped" in parsed ? null : parsed.report;
};

const isEarlierOfVerb = (
  { provenance, summary }: StoredReport,
  run: Run
): boolean =>
  summary?.verb?.state === "value" &&
  summary.verb.value === run.verb &&
  provenance?.startedAt?.state === "value" &&
  Date.parse(provenance.startedAt.value ?? "") < Date.parse(run.startedAt);

/** The stages of a stored report that it priced. */
const stageCostsOf = ({ stages }: StoredReport) =>
  (stages ?? []).flatMap(({ stage, cost }) =>
    stage !== undefined &&
    cost &&
    "low" in cost &&
    cost.low !== undefined &&
    cost.high !== undefined
      ? [{ stage: namedStage(stage), low: cost.low, high: cost.high }]
      : []
  );

const stageMedians = (
  costs: readonly ReturnType<typeof stageCostsOf>[number][]
) =>
  [...Map.groupBy(costs, ({ stage }) => stage)]
    .filter(([, own]) => own.length >= EARLIER_RUNS_NEEDED)
    .toSorted(([a], [b]) => stageRank(a) - stageRank(b))
    .map(([stage, own]) => ({
      stage,
      count: own.length,
      cost: {
        low: median(own.map(({ low }) => low)),
        high: median(own.map(({ high }) => high)),
      },
    }));

/** The figures of one stored report, or nothing when it cannot be compared with `run`. */
const comparableFigures = (folder: string, run: Run) => {
  const report = storedReport(folder);

  if (report === null || !isEarlierOfVerb(report, run)) {
    return [];
  }

  const cost = report.summary?.cost;
  const span = report.summary?.captureSpanMs;

  return cost &&
    "low" in cost &&
    cost.low !== undefined &&
    cost.high !== undefined &&
    span &&
    "value" in span &&
    span.value !== undefined
    ? [
        {
          low: cost.low,
          high: cost.high,
          spanMs: span.value,
          partial: report.summary?.costPartial === true,
          stages: stageCostsOf(report),
        },
      ]
    : [];
};

/** The medians of the reports beside `session` of earlier runs of the same verb; `partial` counts those whose cost is partial. */
export const earlierRuns = (session: string, run: Run) => {
  const own = path.resolve(session);

  const runs = sessionFolders(path.dirname(own))
    .filter((folder) => path.basename(folder) !== path.basename(own))
    .flatMap((folder) => comparableFigures(folder, run));

  const count = runs.length;

  if (count < EARLIER_RUNS_NEEDED) {
    return { state: "too few" as const, count };
  }

  return {
    state: "compared" as const,
    count,
    partial: runs.filter(({ partial }) => partial).length,
    cost: {
      low: median(runs.map(({ low }) => low)),
      high: median(runs.map(({ high }) => high)),
    },
    spanMs: median(runs.map(({ spanMs }) => spanMs)),
    stages: stageMedians(runs.flatMap(({ stages }) => stages)),
  };
};
