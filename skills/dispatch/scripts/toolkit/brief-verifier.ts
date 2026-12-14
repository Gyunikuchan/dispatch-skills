import fs from "node:fs";
import path from "node:path";

import { resolveWriteConcurrency } from "../lib/config.ts";
import { readSpec } from "./artifacts.ts";
import {
  briefQuality,
  briefShortPath,
  dispatchRulesFor,
  prepareBriefDirectory,
  publishUtilityBrief,
  resolveHost,
  validateValues,
  valueForm,
  warningCount,
  writeBrief,
  templatesDir,
} from "./brief-shared.ts";
import { cliPathFor } from "./brief-utility.ts";
import { CHECK_EVIDENCE_REL, evidenceIndex } from "./check.ts";
import { nextClaimNumber, storedTable, uncoveredReqs } from "./claim-table.ts";
import type { ClaimRow, ClaimTable } from "./claim-table.ts";
import { isCleanupOwned } from "./cleanup-lanes.ts";
import { containedSessionPath, sessionRegularFile } from "./contained-path.ts";
import { toPosixPath } from "./domain/relative-path.ts";
import { gitPaths, readOnlyEnv } from "./git.ts";
import type { HandlerContext } from "./handler.ts";
import { readJsonPayload } from "./input.ts";
import {
  currentBase,
  integrationCheckout,
  integrationRecord,
  isRecheckClosed,
  lateFixes,
  openingSeq,
  verificationCycles,
} from "./integration-state.ts";
import { appendRecords, foldLedger } from "./ledger.ts";
import { textValue } from "./narrow.ts";
import { ToolError, capSummary, summaryWithItems } from "./output.ts";
import { boundPlan } from "./plan-view.ts";
import { isPhase, latest } from "./records.ts";
import type { Fold } from "./records.ts";
import { nextBriefPath, renderTemplate } from "./template-blocks.ts";
import {
  loadAssignment,
  verificationCarrySource,
  verifiedReqScope,
} from "./verification-record.ts";
import {
  assignmentRel,
  claimsName,
  cycleRel as cycleRelOf,
  laneFocus,
  laneRel,
  laneWarnings,
  laneWaves,
  parseLanes,
  reportName,
  sharedResource,
  VERIFICATION_DIR,
} from "./verifier-lanes.ts";
import type { Lane } from "./verifier-lanes.ts";

const VERIFIER_REQUIRED_VALUES = ["focus"] as const;

const VERIFIER_OPTIONAL_VALUES = [
  "checkoutPath",
  "base",
  "specPath",
  "cycle",
  "assignmentPath",
  "testEdits",
] as const;

// SECTION: Assignment file

/** The governing REQ IDs of the bound spec; a spec that cannot be read or parsed refuses, so no brief or scaffold rests on an unchecked spec. */
const specReqIds = (repositoryRoot: string, specPath: string) => {
  const { reqIds } = readSpec(repositoryRoot, specPath) ?? {};

  if (reqIds === undefined) {
    throw new ToolError(
      1,
      "invalid-input",
      `specPath ${specPath} cannot be read or has blocking defects`
    );
  }

  return reqIds;
};

/** The warning for one loaded assignment: its parse problem, or the scoped REQs that neither it nor a stored row names. */
const assignmentWarnings = (
  assignment: ReturnType<typeof loadAssignment>,
  assignmentPath: string,
  scoped: readonly string[],
  stored: readonly ClaimRow[]
) => {
  if (assignment.reqs === undefined) {
    return [
      `assignmentPath ${assignmentPath} cannot be parsed: ${assignment.problem}`,
    ];
  }

  const omitted = uncoveredReqs(scoped, [
    ...assignment.reqs,
    ...stored.map(({ req }) => req),
  ]);

  return omitted.length > 0 ? [`assignment omits ${omitted.join(", ")}`] : [];
};

const namesReq = (row: ClaimRow, id: string) =>
  uncoveredReqs([id], [row.req]).length === 0;

/** The assignment that `--init-assignment` writes: each stored row of the carry source keeps its ID and claim under its REQ, a scoped REQ that no row names gets a fresh claim numbered above every stored and retired ID, and a row of a REQ that the spec dropped goes under `uncovered`. */
const scaffoldAssignment = (
  reqIds: readonly string[],
  scoped: readonly string[],
  { rows: stored, retired }: ClaimTable
) => {
  let next = nextClaimNumber([...stored.map(({ id }) => id), ...retired]);

  const placed = new Set<ClaimRow>();
  const claims: { id: string; req: string; claim: string }[] = [];

  for (const id of reqIds) {
    const named = stored.filter((row) => namesReq(row, id));

    for (const row of named) {
      if (!placed.has(row)) {
        placed.add(row);
        claims.push({ id: row.id, req: row.req, claim: row.claim });
      }
    }

    if (named.length === 0 && scoped.includes(id)) {
      claims.push({
        id: `A${next}`,
        req: id,
        claim: `${id} holds as the bound spec states`,
      });
      next += 1n;
    }
  }

  const uncovered = stored.flatMap((row) =>
    reqIds.some((id) => namesReq(row, id))
      ? []
      : [
          {
            req: row.req,
            reason: `carried row ${row.id}${row.issue === undefined ? "" : ` (${row.issue})`} names a REQ the bound spec no longer holds`,
          },
        ]
  );

  return { claims, ...(uncovered.length > 0 && { uncovered }) };
};

// SECTION: Verifier lanes

interface LanePlan {
  lanes: readonly Lane[];
  waves: number[][];
  warnings: string[];
}

/** The lanes to render (none for a single brief), their launch waves and warnings; a shared resource refuses. */
const planLanes = (
  assignment: ReturnType<typeof loadAssignment> | undefined,
  limit: number
): LanePlan => {
  const single: LanePlan = { lanes: [], waves: [], warnings: [] };

  if (assignment?.reqs === undefined) {
    return single;
  }

  const parsed = parseLanes(assignment.lanes);

  if (parsed.lanes === undefined) {
    return {
      ...single,
      warnings: [
        `assignment lanes cannot be parsed: ${parsed.problem}; one brief rendered`,
      ],
    };
  }

  const { lanes } = parsed;

  if (lanes.length < 2) {
    return single;
  }

  const shared = sharedResource(lanes);

  if (shared !== null) {
    throw new ToolError(
      1,
      "invalid-input",
      `lanes ${shared.first} and ${shared.second} both name resource ${shared.name}`
    );
  }

  const warnings = laneWarnings(assignment.claimIds, lanes);

  // Serial lanes add orientation cost without parallelism, so a limit of 1 renders one brief.
  if (limit === 1) {
    return {
      ...single,
      warnings: [
        ...warnings,
        "write-concurrency is 1; lanes ignored; one brief rendered",
      ],
    };
  }

  return { lanes, waves: laneWaves(lanes, limit), warnings };
};

// SECTION: Continuation files

/** The run a new verifier takes in a cycle or lane directory: 1 for an unused one, else the first run (from 2) whose report and claims files both are absent, so a continuation leaves every earlier file unchanged and a render that no verifier answered yet repeats its names. */
const nextRun = (dir: string) => {
  let run = 1;

  while (
    fs.existsSync(path.join(dir, reportName(run))) ||
    fs.existsSync(path.join(dir, claimsName(run)))
  ) {
    run += 1;
  }

  return run;
};

// SECTION: Cycle value and brief record

/** The cycle number a verifier works in; the value names a directory, so only a plain decimal passes. */
const parseCycle = (value: string) => {
  const cycle = Number(value);

  if (!/^[1-9][0-9]*$/u.test(value) || !Number.isSafeInteger(cycle)) {
    throw new ToolError(
      1,
      "invalid-input",
      "cycle must be a positive decimal integer without a leading zero"
    );
  }

  return cycle;
};

/** The latest recorded cycle (0 for none) and whether a `verification-recheck` after its latest verification stays open (step 9); a closing verification ends the re-check. */
const cycleState = (fold: Fold) => {
  const latestCycle = verificationCycles(fold).findLast(
    (entry) => entry.record
  );

  const highest = latestCycle?.cycle ?? 0;
  const opening = openingSeq(fold);

  const recheckOpen =
    latestCycle?.record !== undefined &&
    fold.records.some(
      (row) =>
        isPhase(row, "integrate", "verification-recheck") &&
        Number(row.data["cycle"]) === highest &&
        row.seq > (latestCycle.record?.seq ?? 0) &&
        !isRecheckClosed(fold, opening, row)
    );

  return { highest, recheckOpen };
};

/** Warns when `cycle` is neither the next cycle nor the latest one while its re-check stays open; a closing verification makes a repeat of the cycle warn again. */
const cycleWarnings = (fold: Fold, cycle: number) => {
  const { highest, recheckOpen } = cycleState(fold);

  return cycle === highest + 1 || (recheckOpen && cycle === highest)
    ? []
    : [`cycle ${cycle} is not the next cycle ${highest + 1}`];
};

// SECTION: Re-check test files

/** The test files that the unaddressed fix commits of an open re-check changed, or `limited` when the bound plan or a read-only Git call fails; no files and no limit for another render and for a render with no bound plan, so this never refuses. */
const recheckTestFiles = async (
  ctx: HandlerContext,
  fold: Fold,
  cycle: number
): Promise<{ files: string[]; limited: boolean }> => {
  const { highest, recheckOpen } = cycleState(fold);

  const pending = lateFixes(fold).fixes.filter(
    (fix) => fix.state === "unaddressed"
  );

  if (!recheckOpen || cycle !== highest || pending.length === 0) {
    return { files: [], limited: false };
  }

  const read = boundPlan(fold, ctx.manifest.repositoryRoot);

  if (read.state === "unbound") {
    return { files: [], limited: false };
  }

  if (read.state !== "ok") {
    return { files: [], limited: true };
  }

  const cwd =
    integrationCheckout(ctx.session, fold) ?? ctx.manifest.repositoryRoot;

  try {
    const changed = await Promise.all(
      pending.map(
        async ({ commit }) =>
          await gitPaths(
            ctx.deps,
            cwd,
            [
              "diff-tree",
              "--no-commit-id",
              "--name-only",
              "-r",
              "--no-renames",
              "-z",
              commit,
            ],
            readOnlyEnv()
          )
      )
    );

    const files = [...new Set(changed.flat())]
      .filter((file) => isCleanupOwned(file, read.plan.criteria))
      .toSorted();

    return { files, limited: false };
  } catch {
    return { files: [], limited: true };
  }
};

const refuseAssignment = (assignmentPath: string): never => {
  throw new ToolError(
    1,
    "invalid-input",
    `assignmentPath must name an existing file in the session: ${assignmentPath}; give a session-relative path`
  );
};

const DEFAULT_SOURCE = {
  checkoutPath: "an open integration",
  base: "an open integration",
  specPath: "a bind record",
  cycle: "an open integration",
} as const;

type DefaultKey = keyof typeof DEFAULT_SOURCE;

/** The verifier values that a call may omit, from the open integration (checkout, base, cycle) and the `bind` record (spec); a value whose record is absent stays undefined. */
const verifierDefaults = (
  ctx: HandlerContext,
  fold: Fold
): Record<DefaultKey, string | undefined> => {
  const opened = integrationRecord(fold);
  const bound: unknown = latest(fold, "bind")?.data["spec"];
  let checkoutPath: string | undefined;

  if (opened) {
    try {
      checkoutPath = toPosixPath(
        containedSessionPath(ctx.session, textValue(opened.data["path"]))
      );
    } catch {
      // A removed or escaping checkout supplies no default.
    }
  }

  const { highest, recheckOpen } = cycleState(fold);

  return {
    checkoutPath,
    base: opened ? currentBase(fold) : undefined,
    specPath: typeof bound === "string" && bound !== "" ? bound : undefined,
    cycle: opened ? String(recheckOpen ? highest : highest + 1) : undefined,
  };
};

/** The call values over their record defaults; a value with neither refuses naming the record that would supply it. */
const verifierValues = (
  given: Partial<Record<DefaultKey, string>>,
  defaults: Record<DefaultKey, string | undefined>
) => {
  const take = (key: DefaultKey) => {
    const value = given[key] ?? defaults[key];

    if (value === undefined) {
      throw new ToolError(
        1,
        "invalid-input",
        `Missing value ${key}; ${valueForm(key)}, and ${DEFAULT_SOURCE[key]} supplies no default`
      );
    }

    return value;
  };

  return {
    checkoutPath: take("checkoutPath"),
    base: take("base"),
    specPath: take("specPath"),
    cycle: take("cycle"),
  };
};

/** The real path where `--init-assignment` writes; it refuses when the file exists or a directory on the way resolves outside the session. */
const scaffoldTarget = (session: string, cycle: string) => {
  const cycleRel = cycleRelOf(cycle);

  for (const directory of [VERIFICATION_DIR, cycleRel]) {
    if (fs.existsSync(path.join(session, directory))) {
      try {
        containedSessionPath(session, directory);
      } catch {
        throw new ToolError(
          1,
          "invalid-input",
          `${directory} resolves outside the session; --init-assignment writes nothing`
        );
      }
    }
  }

  const file = path.join(
    fs.realpathSync(session),
    ...assignmentRel(cycleRel).split("/")
  );

  if (fs.existsSync(file)) {
    throw new ToolError(
      1,
      "invalid-input",
      `${assignmentRel(cycleRel)} already exists; omit --init-assignment to use it`
    );
  }

  return file;
};

/** The table of the carry source for the bound spec: its rows and retired claim IDs, empty when no earlier verification carries. */
const carriedTable = (fold: Fold, specPath: string) =>
  storedTable(
    verificationCarrySource(fold, {
      target: integrationRecord(fold) ? "integration" : "other",
      spec: specPath,
    })?.data ?? {}
  );

/** The REQs a verification owes: the spec REQs in the verified scope, and the scope's fallback warning. */
const verifiedCoverage = (
  ctx: HandlerContext,
  fold: Fold,
  reqIds: readonly string[]
) => {
  const { reqs, warning } = verifiedReqScope(ctx.session, fold);

  return {
    scoped:
      reqs === undefined ? reqIds : reqIds.filter((id) => reqs.includes(id)),
    warnings: warning === undefined ? [] : [warning],
  };
};

/** The session-relative assignment file of a cycle; a given `assignmentPath` must name exactly it. */
const boundAssignment = (cycle: string, assignmentPath: string | undefined) => {
  const bound = assignmentRel(cycleRelOf(cycle));

  if (assignmentPath !== undefined && assignmentPath !== bound) {
    throw new ToolError(
      1,
      "invalid-input",
      `assignmentPath must be ${bound} for cycle ${cycle}: ${assignmentPath}`
    );
  }

  return bound;
};

/** The assignment of one verifier call: the given file and the warnings of its coverage; the bound spec is read whenever the assignment parses, so an unreadable spec refuses here. */
const resolveAssignment = (
  ctx: HandlerContext,
  fold: Fold,
  values: { cycle: string; specPath: string },
  assignmentPath: string | undefined,
  carried: ClaimTable
) => {
  const file =
    assignmentPath === undefined
      ? undefined
      : (sessionRegularFile(ctx.session, assignmentPath) ??
        refuseAssignment(assignmentPath));

  const bound = boundAssignment(values.cycle, assignmentPath);
  const loaded = file === undefined ? undefined : loadAssignment(file);

  if (loaded === undefined) {
    return { assignment: loaded, assignmentFile: file, warnings: [] };
  }

  // NOTE: the spec is unread only when no file parsed, so a loaded assignment here reports its parse problem.
  if (loaded.reqs === undefined) {
    return {
      assignment: loaded,
      assignmentFile: file,
      warnings: assignmentWarnings(loaded, bound, [], []),
    };
  }

  const reqIds = specReqIds(ctx.manifest.repositoryRoot, values.specPath);
  const { scoped, warnings } = verifiedCoverage(ctx, fold, reqIds);

  return {
    assignment: loaded,
    assignmentFile: file,
    warnings: [
      ...warnings,
      ...assignmentWarnings(loaded, bound, scoped, carried.rows),
    ],
  };
};

/** `--init-assignment`: writes the scaffold of the bound spec as the cycle's `assignment.json` and nothing else (no brief, no record), and replies with its session-relative path and the warnings of its coverage; the spec is read first, so an unreadable spec or an existing file refuses before any write. */
const initAssignment = (
  ctx: HandlerContext,
  fold: Fold,
  values: { cycle: string; specPath: string },
  assignmentPath: string | undefined,
  carried: ClaimTable
) => {
  const relative = boundAssignment(values.cycle, assignmentPath);
  const reqIds = specReqIds(ctx.manifest.repositoryRoot, values.specPath);
  const { scoped, warnings } = verifiedCoverage(ctx, fold, reqIds);
  const scaffold = scaffoldAssignment(reqIds, scoped, carried);
  const file = scaffoldTarget(ctx.session, values.cycle);

  fs.mkdirSync(path.dirname(file), { recursive: true });

  // NOTE: `wx` keeps a file that appeared since the check.
  fs.writeFileSync(file, `${JSON.stringify(scaffold, null, 2)}\n`, {
    flag: "wx",
  });

  const allWarnings = [
    ...warnings,
    ...cycleWarnings(fold, Number(values.cycle)),
  ];

  return {
    ok: true,
    exit: 0,
    value: { assignmentPath: relative, warnings: allWarnings },
    summary: capSummary(
      summaryWithItems(
        `assignment scaffold written: ${relative}${warningCount(allWarnings)}`,
        allWarnings
      )
    ),
  };
};

export const renderVerifierBrief = async (ctx: HandlerContext) => {
  const {
    assignmentPath,
    testEdits = false,
    focus,
    ...given
  } = validateValues(
    readJsonPayload(ctx, {
      positional: "values",
      inlineFlag: "json",
      label: "verifier values",
    }),
    VERIFIER_REQUIRED_VALUES,
    VERIFIER_OPTIONAL_VALUES
  );

  const fold = foldLedger(ctx.session);

  const values = {
    ...verifierValues(given, verifierDefaults(ctx, fold)),
    focus,
  };

  const cycle = parseCycle(values.cycle);
  const carried = carriedTable(fold, values.specPath);
  const templates = templatesDir(ctx.deps.skillRoot);
  const evidenceDir = path.join(ctx.session, VERIFICATION_DIR);
  const cycleDir = path.join(evidenceDir, values.cycle);
  const cycleRel = cycleRelOf(values.cycle);

  // NOTE: the scaffold renders no brief and needs no host or config, so it returns before `resolveHost`.
  if (ctx.values["init-assignment"] === true) {
    return initAssignment(ctx, fold, values, assignmentPath, carried);
  }

  // Every refusal runs before the first write, so a refusal leaves the session untouched.
  const {
    assignment,
    assignmentFile,
    warnings: assignmentNotes,
  } = resolveAssignment(ctx, fold, values, assignmentPath, carried);

  // An invalid config refuses here, before the lane directories, briefs and launches.
  const resolved = resolveHost(ctx);
  const limit = resolveWriteConcurrency(ctx.deps.skillRoot);
  const { lanes, waves, warnings: planWarnings } = planLanes(assignment, limit);

  // One slot set per brief: a lane owns its own directory, ID base and focus.
  const briefSlots =
    lanes.length === 0
      ? [
          {
            evidenceDir,
            cycleDir,
            cycleRel,
            idBase: "1",
            run: nextRun(cycleDir),
            focus: values.focus,
            testEdits,
          },
        ]
      : lanes.map((lane, index) => {
          const number = index + 1;
          const laneCycleRel = laneRel(cycleRel, number);
          const laneDir = path.join(ctx.session, ...laneCycleRel.split("/"));

          return {
            evidenceDir: laneDir,
            cycleDir: laneDir,
            cycleRel: laneCycleRel,
            idBase: `${number}01`,
            run: nextRun(laneDir),
            focus: laneFocus(values.focus, number, lanes.length, lane),
            // NOTE: the call value is a ceiling; a lane edits tests only when the call and the lane both allow it.
            testEdits: testEdits && lane.testEdits,
          };
        });

  const template = fs.readFileSync(
    path.join(templates, "verifier-brief.md"),
    "utf-8"
  );

  const dispatchRules = dispatchRulesFor(ctx, "verifier", resolved);

  // NOTE: read from the fold, never from `index.json`, so a stale file cannot reach the brief.
  const checkEvidence = /checks passed/iu.test(values.focus)
    ? Object.entries(evidenceIndex(fold))
        .map(([criterion, file]) => `${criterion} ${file}`)
        .join("; ")
    : "";

  const recheck = await recheckTestFiles(ctx, fold, cycle);

  const texts = briefSlots.map((slot) => {
    const blocks = [
      ["dispatch-rules", dispatchRules !== ""],
      ["retired", carried.retired.length > 0],
      ["testEdits", slot.testEdits],
      ["no-testEdits", !slot.testEdits],
      ["recheckTests", recheck.files.length > 0],
      ["recheckLimit", recheck.limited],
    ] as const;

    return renderTemplate("verifier", template, {
      blocks,
      slots: {
        ...values,
        focus: slot.focus,
        assignment:
          assignmentFile === undefined
            ? "none"
            : `\`${toPosixPath(assignmentFile)}\``,
        retired: carried.retired.map((id) => `\`${id}\``).join(", "),
        evidenceDir: toPosixPath(slot.evidenceDir),
        cycleDir: toPosixPath(slot.cycleDir),
        cycleRel: slot.cycleRel,
        reportFile: reportName(slot.run),
        claimsFile: claimsName(slot.run),
        idBase: slot.idBase,
        // Session-relative like `evidence` and `claims.json` paths; the check run stores its evidence here.
        checkEvidenceDir: CHECK_EVIDENCE_REL,
        checkEvidence: checkEvidence === "" ? "" : `: ${checkEvidence}`,
        cliPath: cliPathFor(ctx.deps.skillRoot),
        claimsPath: toPosixPath(path.join(slot.cycleDir, claimsName(slot.run))),
        session: toPosixPath(ctx.session),
        recheckTests: recheck.files.map((file) => `\`${file}\``).join(", "),
        dispatchRules,
        quality: briefQuality(ctx.deps.skillRoot, "verifier", {
          testEdits: slot.testEdits,
        }),
      },
    });
  });

  const warnings = [
    ...assignmentNotes,
    ...planWarnings,
    ...cycleWarnings(fold, cycle),
  ];

  const directory = prepareBriefDirectory(ctx.session);

  for (const slot of briefSlots) {
    fs.mkdirSync(slot.cycleDir, { recursive: true });
  }

  const [firstText = "", ...laterTexts] = texts;

  const published = publishUtilityBrief(
    ctx,
    directory,
    "verifier",
    "utility",
    firstText,
    { evidenceDir },
    resolved,
    warnings,
    lanes.length > 0
      ? `; ${lanes.length} lane briefs in ${waves.length} wave${waves.length === 1 ? "" : "s"}`
      : ""
  );

  const files = [published.value.briefPath];

  for (const text of laterTexts) {
    const file = nextBriefPath(directory, "verifier");
    writeBrief(ctx, file, "utility", text);
    files.push(file);
  }

  // The record follows the writes: a failed append keeps the briefs, which then miss the cycle metrics.
  const briefs = files.map(briefShortPath);

  await appendRecords(
    ctx.session,
    {
      kind: "integrate",
      by: "tool",
      key: `verification-brief:${cycle}:${path.basename(files[0] ?? "")}`,
      data: {
        phase: "verification-brief",
        cycle,
        briefs,
      },
    },
    ctx.deps
  );

  if (lanes.length === 0) {
    return published;
  }

  return {
    ...published,
    value: {
      ...published.value,
      lanes: briefSlots.map((slot, index) => ({
        lane: index + 1,
        briefPath: files[index],
        bytes: Buffer.byteLength(texts[index] ?? ""),
        evidenceDir: slot.evidenceDir,
      })),
      waves,
    },
  };
};
