import fs from "node:fs";
import path from "node:path";

import { errorMessage, toPosixPath } from "../lib/fs-ext.ts";
import { isPositiveInteger } from "../lib/json.ts";
import { ToolError } from "../lib/tool-error.ts";
import {
  briefQuality,
  briefShortPath,
  cliPathFor,
  dispatchRulesFor,
  frictionRequest,
  nextBriefPath,
  publishBrief,
  renderBriefTemplate,
  resolveHost,
  readingBudget,
} from "./brief-shared.ts";
import { readBriefValues, TEXT } from "./brief-values.ts";
import { assembleTable, storedTable } from "./claim-table.ts";
import type { ClaimDocument } from "./claim-table.ts";
import { containedSessionPath } from "./contained-path.ts";
import {
  currentTree,
  eligibleEvidence,
  isCleanTree,
  strictEvidence,
} from "./evidence.ts";
import { recordedLevel } from "./gates.ts";
import { commitPaths, headCommit } from "./git.ts";
import type { HandlerContext } from "./handler.ts";
import { writeConcurrency } from "./host-config.ts";
import {
  currentBase,
  integrationCheckout,
  integrationRecord,
  openingFixes,
} from "./integration-state.ts";
import { lateFixScope, testTouchedPaths } from "./late-fix-paths.ts";
import { appendRecords } from "./ledger-append.ts";
import { foldLedger } from "./ledger.ts";
import { boundPlan } from "./plan-view.ts";
import { binding, rowsOf } from "./records.ts";
import type { Fold } from "./records.ts";
import {
  claimsName,
  cycleFiles,
  cycleRel as cycleRelOf,
  parseCycle,
  reportName,
  VERIFICATION_DIR,
} from "./verification-layout.ts";
import {
  claimDocument,
  sessionFile,
  verificationCarrySource,
  verifiedReqScope,
} from "./verification-record.ts";
import {
  openRechecks,
  unaddressedFixes,
  verificationCycles,
} from "./verification-state.ts";

const CONSTRAINTS = {
  ...TEXT,
  accepts: `${TEXT.accepts}; constraints is one string`,
};

/** A JSON number names the same directory as its digit string. */
const CYCLE = {
  accepts:
    "a positive integer or a digit string without leading zeros is required",
  read: (value: unknown) =>
    isPositiveInteger(value) ? String(value) : TEXT.read(value),
};

const VERIFIER_FIELDS = [
  {
    flag: "constraints",
    key: "constraints",
    optional: true,
    form: CONSTRAINTS,
  },
  { flag: "cycle", key: "cycle", optional: true, form: CYCLE },
  { flag: "checkout-path", key: "checkoutPath", optional: true },
  { flag: "base", key: "base", optional: true },
  { flag: "spec-path", key: "specPath", optional: true },
] as const;

// SECTION: Continuation files

/** A continuation leaves every earlier file unchanged, and a render that no lead answered yet repeats its names. */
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

const requireCycle = (value: string) => {
  const cycle = parseCycle(value);

  if (cycle === undefined) {
    throw new ToolError(
      "invalid-input",
      "cycle must be a positive decimal integer without a leading zero"
    );
  }

  return cycle;
};

const cycleState = (fold: Fold) => {
  const latestCycle = verificationCycles(fold).findLast(
    (entry) => entry.record
  );

  const highest = latestCycle?.cycle ?? 0;
  const recorded = latestCycle?.record?.seq ?? 0;

  const recheckOpen = openRechecks(fold).some(
    (row) => row.data.cycle === highest && row.seq > recorded
  );

  return { highest, recheckOpen };
};

type CycleState = ReturnType<typeof cycleState>;

const cycleWarnings = ({ highest, recheckOpen }: CycleState, cycle: number) =>
  cycle === highest + 1 || (recheckOpen && cycle === highest)
    ? []
    : [`cycle ${cycle} is not the next cycle ${highest + 1}`];

// SECTION: Re-check scope

const recheckCommits = (
  fold: Fold,
  { highest, recheckOpen }: CycleState,
  cycle: number
) =>
  recheckOpen && cycle === highest
    ? unaddressedFixes(fold).map(({ commit }) => commit)
    : [];

/** Never refuses: `limited` marks a failed plan or Git read. */
const recheckTestFiles = async (
  ctx: HandlerContext,
  fold: Fold,
  commits: readonly string[]
): Promise<{ files: string[]; limited: boolean }> => {
  if (commits.length === 0) {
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
      commits.map(async (commit) => await commitPaths(ctx.deps, cwd, commit))
    );

    const files = testTouchedPaths(
      [...new Set(changed.flat())],
      lateFixScope(read.plan)
    ).toSorted();

    return { files, limited: false };
  } catch {
    return { files: [], limited: true };
  }
};

const DEFAULT_SOURCE = {
  checkoutPath: "an open integration",
  base: "an open integration",
  specPath: "a bind record",
  cycle: "an open integration",
} as const;

type DefaultKey = keyof typeof DEFAULT_SOURCE;

const verifierDefaults = (
  ctx: HandlerContext,
  fold: Fold,
  { highest, recheckOpen }: CycleState
): Record<DefaultKey, string | undefined> => {
  const opened = integrationRecord(fold);
  const checkout = integrationCheckout(ctx.session, fold);

  return {
    checkoutPath: checkout === null ? undefined : toPosixPath(checkout),
    base: opened ? currentBase(fold) : undefined,
    specPath: binding(fold)?.spec,
    cycle: opened ? String(recheckOpen ? highest : highest + 1) : undefined,
  };
};

const verifierValues = (
  given: Partial<Record<DefaultKey, string>>,
  defaults: Record<DefaultKey, string | undefined>
) => {
  const take = (key: DefaultKey, { accepts } = TEXT) => {
    const value = given[key] ?? defaults[key];

    if (value === undefined) {
      throw new ToolError(
        "invalid-input",
        `Missing value ${key}; ${accepts}, and ${DEFAULT_SOURCE[key]} supplies no default`
      );
    }

    return value;
  };

  return {
    checkoutPath: take("checkoutPath"),
    base: take("base"),
    specPath: take("specPath"),
    cycle: take("cycle", CYCLE),
  };
};

/** No write may follow a symlink out of the session. */
const assertCycleContained = (session: string, cycleRel: string) => {
  for (const directory of [VERIFICATION_DIR, cycleRel]) {
    if (fs.existsSync(path.join(session, directory))) {
      try {
        containedSessionPath(session, directory);
      } catch {
        throw new ToolError(
          "invalid-input",
          `${directory} resolves outside the session; no brief written`
        );
      }
    }
  }
};

const carriedTable = (fold: Fold, specPath: string) =>
  storedTable(
    verificationCarrySource(fold, {
      target: integrationRecord(fold) ? "integration" : "other",
      spec: specPath,
    })?.data ?? {}
  );

/** A row with a gap is dropped with a warning, because the append would refuse it. */
const unrecordedClaims = (session: string, fold: Fold, cycle: number) => {
  const folder = cycleRelOf(cycle);

  const named = new Set(
    rowsOf(fold, "integrate", "verification").flatMap(({ data }) =>
      (data.claims ?? []).map((file) => path.posix.normalize(file))
    )
  );

  const documents: ClaimDocument[] = [];
  const warnings: string[] = [];

  for (const name of cycleFiles(path.join(session, folder), "claims")) {
    const relative = `${folder}/${name}`;

    if (!named.has(relative)) {
      try {
        documents.push(
          claimDocument(
            session,
            "claims",
            "claims",
            relative,
            sessionFile(session, "claims", relative),
            cycle,
            warnings
          )
        );
      } catch (error) {
        warnings.push(`${relative} not carried: ${errorMessage(error)}`);
      }
    }
  }

  return { documents, warnings };
};

// SECTION: Revision and credited checks

const revisionOf = async (ctx: HandlerContext, cwd: string) => {
  let revision: string | undefined;

  try {
    revision = await headCommit(ctx.deps, cwd);
  } catch {
    // An unreadable HEAD leaves the revision unnamed.
  }

  return revision;
};

/** A plan or Git read that fails credits none and warns, so the lead runs the checks once. */
const creditedChecks = async (
  ctx: HandlerContext,
  fold: Fold,
  cwd: string
): Promise<{ credited: string[]; warnings: string[] }> => {
  const read = boundPlan(fold, ctx.manifest.repositoryRoot);

  if (read.state === "unbound") {
    return { credited: [], warnings: [] };
  }

  if (read.state !== "ok") {
    return {
      credited: [],
      warnings: [`checks not credited: ${read.reason}`],
    };
  }

  try {
    const current = await currentTree(ctx.deps, ctx.session, cwd);

    const { checks } = read.plan;

    const credited = checks.flatMap((command) => {
      const row = eligibleEvidence(fold, command, current);

      return row ? [`${command} ${row.data.path}`] : [];
    });

    let why = "no passing check evidence is recorded (missing)";
    const dirty = !isCleanTree(current);

    if (dirty) {
      why = "the checkout has uncommitted changes (dirty)";
    } else if (checks.some((command) => strictEvidence(fold, command))) {
      why = "check evidence belongs to another tree (stale)";
    }

    return {
      credited,
      warnings:
        credited.length === 0 && checks.length > 0
          ? [
              `no plan check earned credit for ${checks.length} command(s): ${why}; ${dirty ? "commit or discard the work, then run" : "run"} \`check run\``,
            ]
          : [],
    };
  } catch (error) {
    return {
      credited: [],
      warnings: [`checks not credited: ${errorMessage(error)}`],
    };
  }
};

export const renderVerifierBrief = async (ctx: HandlerContext) => {
  const { constraints, ...given } = readBriefValues(
    ctx,
    "verifier values",
    VERIFIER_FIELDS
  );

  const fold = foldLedger(ctx.session);
  const cycles = cycleState(fold);
  const values = verifierValues(given, verifierDefaults(ctx, fold, cycles));
  const cycle = requireCycle(values.cycle);
  const evidenceDir = path.join(ctx.session, VERIFICATION_DIR);
  const cycleRel = cycleRelOf(values.cycle);
  const cycleDir = path.join(ctx.session, cycleRel);

  // Every refusal runs before the first write, so a refusal leaves the session untouched.
  assertCycleContained(ctx.session, cycleRel);

  const resolved = resolveHost(ctx);

  const unrecorded = unrecordedClaims(ctx.session, fold, cycle);

  const assembled = assembleTable(
    carriedTable(fold, values.specPath),
    unrecorded.documents,
    undefined,
    cycle
  );

  const carried = assembled.table;
  const scope = verifiedReqScope(ctx.session, fold);
  const revision = await revisionOf(ctx, values.checkoutPath);
  const credit = await creditedChecks(ctx, fold, values.checkoutPath);
  const covered = recheckCommits(fold, cycles, cycle);

  const included = openingFixes(fold).flatMap((fix) =>
    fix.included && covered.includes(fix.commit) ? [fix.commit] : []
  );

  const recheck = await recheckTestFiles(ctx, fold, covered);
  const run = nextRun(cycleDir);
  const dispatchRules = dispatchRulesFor(ctx, "verifier-lead", resolved);

  const text = renderBriefTemplate(ctx.deps.skillRoot, "verifier", {
    blocks: [
      ["dispatch-rules", dispatchRules !== ""],
      ["revision", revision !== undefined],
      ["no-revision", revision === undefined],
      // NOTE: `constraints` applies before `scope`; applied later, its close marker would take the newline that dropping `scope` leaves after the header.
      ["constraints", constraints !== undefined],
      ["scope", scope.reqs !== undefined],
      ["credited", credit.credited.length > 0],
      ["no-credited", credit.credited.length === 0],
      ["carried", carried.rows.length > 0],
      ["continuation", run > 1 || carried.rows.length > 0],
      ["limits", carried.limits.length > 0],
      ["retired", carried.retired.length > 0],
      ["recheckIncluded", included.length > 0],
      ["recheckTests", recheck.files.length > 0],
      ["recheckLimit", recheck.limited],
      ["contextLimit", resolved.utility !== undefined],
    ],
    slots: {
      ...values,
      constraints: constraints ?? "",
      level: recordedLevel(fold),
      friction: frictionRequest(ctx, "; and "),
      contextLimit: resolved.utility
        ? readingBudget(resolved.utility.contextLimit)
        : "",
      revision: revision ?? "",
      scopeReqs: (scope.reqs ?? []).map((id) => `\`${id}\``).join(", "),
      credited: credit.credited.join("; "),
      carried: carried.rows
        .map(({ id, req, claim, grade }) => `- ${id} ${req} ${grade}: ${claim}`)
        .join("\n"),
      limits: [
        ...new Set(carried.limits.map((limit) => `- ${limit.text}`)),
      ].join("\n"),
      retired: carried.retired.map((id) => `\`${id}\``).join(", "),
      concurrency: String(writeConcurrency(ctx.config)),
      evidenceDir: toPosixPath(evidenceDir),
      cycleDir: toPosixPath(cycleDir),
      cycleRel,
      reportFile: reportName(run),
      claimsFile: claimsName(run),
      idBase: run === 1 ? "1" : `${run}01`,
      cliPath: cliPathFor(ctx.deps.skillRoot),
      claimsPath: toPosixPath(path.join(cycleDir, claimsName(run))),
      session: toPosixPath(ctx.session),
      recheckIncluded: included.map((commit) => `\`${commit}\``).join(", "),
      recheckTests: recheck.files.map((file) => `\`${file}\``).join(", "),
      dispatchRules,
      quality: briefQuality(ctx.deps.skillRoot, "verifier"),
    },
  });

  const warnings = [
    ...(scope.warning === undefined ? [] : [scope.warning]),
    ...(revision === undefined
      ? [`HEAD of ${values.checkoutPath} cannot be read; revision not named`]
      : []),
    ...credit.warnings,
    ...unrecorded.warnings,
    ...assembled.warnings,
    ...assembled.reused.map(
      (entry) =>
        `${entry}; the append refuses this claims file until the claim gets a new row ID`
    ),
    ...cycleWarnings(cycles, cycle),
  ];

  fs.mkdirSync(cycleDir, { recursive: true });

  const published = publishBrief(ctx, {
    file: nextBriefPath(ctx.session, "verifier"),
    title: "verifier brief",
    role: "verifier-lead",
    text,
    resolved,
    launch: resolved.launch,
    details: { evidenceDir },
    warnings,
  });

  // The record follows the write: a failed append keeps the brief, which then misses the cycle metrics.
  await appendRecords(
    ctx.session,
    {
      kind: "integrate",
      by: "tool",
      key: `verification-brief:${cycle}:${path.basename(published.value.briefPath)}`,
      data: {
        phase: "verification-brief",
        cycle,
        briefs: [briefShortPath(published.value.briefPath)],
      },
    },
    ctx.deps
  );

  return published;
};
