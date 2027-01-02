import fs from "node:fs";
import path from "node:path";

import { errorMessage, strictlyWithin, toPosixPath } from "../lib/fs-ext.ts";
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
import { assembleTable } from "./claim-table.ts";
import { canonical, containedSessionPath } from "./contained-path.ts";
import type { ClaimRow } from "./domain/types.ts";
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
  integrationClosed,
  integrationRecord,
  openingFixes,
} from "./integration-state.ts";
import { lateFixScope, testTouchedPaths } from "./late-fix-paths.ts";
import { appendRecords } from "./ledger-append.ts";
import { foldLedger } from "./ledger.ts";
import { boundPlan } from "./plan-view.ts";
import { binding } from "./records.ts";
import type { Fold } from "./records.ts";
import {
  claimsName,
  cycleRel as cycleRelOf,
  parseCycle,
  reportName,
  VERIFICATION_DIR,
} from "./verification-layout.ts";
import {
  carriedTable,
  unrecordedClaims,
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
  { flag: "rows", key: "rows", optional: true },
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
  read: ReturnType<typeof boundPlan>,
  commits: readonly string[]
): Promise<{ files: string[]; limited: boolean }> => {
  if (commits.length === 0) {
    return { files: [], limited: false };
  }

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

// SECTION: Named rows

/** The carried rows that `--rows` names, in the order named; every other value is refused. */
const namedRows = (given: string, rows: readonly ClaimRow[]) =>
  [...new Set(given.split(",").map((id) => id.trim()))].map((id) => {
    const row = rows.find((entry) => entry.id === id);

    if (!row) {
      throw new ToolError(
        "invalid-input",
        id === ""
          ? "rows holds an empty entry"
          : `rows names ${id}, which no carried row holds`
      );
    }

    return row;
  });

const rowLine = ({ id, req, claim, grade }: ClaimRow) =>
  `- ${id} ${req} ${grade}: ${claim}`;

/** A row to prove also says why its earlier proof fell short. */
const weakRowLine = (row: ClaimRow) =>
  row.reason === undefined ? rowLine(row) : `${rowLine(row)} (${row.reason})`;

/** What differs between the lead's brief and the brief of one verifier of `named` rows, which launches nothing. */
const audienceOf = (
  ctx: HandlerContext,
  resolved: ReturnType<typeof resolveHost>,
  level: ReturnType<typeof recordedLevel>,
  carried: readonly ClaimRow[],
  named: readonly ClaimRow[] | undefined
) =>
  named
    ? {
        role: "verifier" as const,
        launch: resolved.codingLaunch(level),
        rows: named.map(weakRowLine).join("\n"),
        carried: "",
        dispatchRules: "",
      }
    : {
        role: "verifier-lead" as const,
        launch: resolved.launch,
        rows: "",
        carried: carried.map(rowLine).join("\n"),
        dispatchRules: dispatchRulesFor(ctx, "verifier-lead", resolved),
      };

// SECTION: Verification record

/** The form that the record's `spec` field accepts; a path outside the repository stays as given. */
const recordedSpec = (repositoryRoot: string, specPath: string) => {
  const root = canonical(repositoryRoot);
  const file = canonical(path.resolve(root, specPath));

  return strictlyWithin(root, file)
    ? toPosixPath(path.relative(root, file))
    : specPath;
};

/** A record of any checkout but the open integration's proves nothing about the integration. */
const isOtherCheckout = (session: string, fold: Fold, checkoutPath: string) => {
  const open = integrationClosed(fold)
    ? null
    : integrationCheckout(session, fold);

  return open === null || canonical(checkoutPath) !== canonical(open);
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

// SECTION: Revision and credited checks

const revisionOf = async (ctx: HandlerContext, cwd: string) => {
  try {
    return await headCommit(ctx.deps, cwd);
  } catch {
    return "";
  }
};

/** A plan or Git read that fails credits none and warns, so the lead runs the checks once. */
const creditedChecks = async (
  ctx: HandlerContext,
  fold: Fold,
  read: ReturnType<typeof boundPlan>,
  cwd: string
): Promise<{ credited: string[]; warnings: string[] }> => {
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
  const {
    constraints,
    rows: rowList,
    ...given
  } = readBriefValues(ctx, "verifier values", VERIFIER_FIELDS);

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

  const named =
    rowList === undefined ? undefined : namedRows(rowList, carried.rows);

  const scope = verifiedReqScope(ctx.session, fold);
  const revision = await revisionOf(ctx, values.checkoutPath);
  const plan = boundPlan(fold, ctx.manifest.repositoryRoot);
  const credit = await creditedChecks(ctx, fold, plan, values.checkoutPath);
  const covered = recheckCommits(fold, cycles, cycle);

  const included = openingFixes(fold).flatMap((fix) =>
    fix.included && covered.includes(fix.commit) ? [fix.commit] : []
  );

  const recheck = await recheckTestFiles(ctx, fold, plan, covered);
  const run = nextRun(cycleDir);
  const level = recordedLevel(fold);
  const boundPath = binding(fold)?.plan;

  const { role, launch, ...audienceSlots } = audienceOf(
    ctx,
    resolved,
    level,
    carried.rows,
    named
  );

  const text = renderBriefTemplate(ctx.deps.skillRoot, "verifier", {
    blocks: {
      lead: !named,
      "no-revision": revision === "",
      "no-credited": !named && credit.credited.length === 0,
      continuation: run > 1 || carried.rows.length > 0,
      recheckLimit: recheck.limited,
    },
    slots: {
      ...values,
      planPath:
        boundPath === undefined
          ? ""
          : toPosixPath(path.resolve(ctx.manifest.repositoryRoot, boundPath)),
      constraints: constraints ?? "",
      level,
      friction: frictionRequest(ctx, "; and "),
      contextLimit: resolved.utility
        ? readingBudget(resolved.utility.contextLimit)
        : "",
      revision,
      scopeReqs: (scope.reqs ?? []).map((id) => `\`${id}\``).join(", "),
      credited: credit.credited.join("; "),
      scenarios: plan.state === "ok" ? (plan.plan.scenarios ?? "") : "",
      ...audienceSlots,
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
      quality: briefQuality(ctx.deps.skillRoot, "verifier"),
    },
  });

  const warnings = [
    ...(scope.warning === undefined ? [] : [scope.warning]),
    ...(revision === ""
      ? [`HEAD of ${values.checkoutPath} cannot be read; revision not named`]
      : []),
    ...credit.warnings,
    ...(plan.state === "unreadable" || plan.state === "defects"
      ? [`runtime scenarios missing: ${plan.reason}`]
      : []),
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
    role,
    text,
    resolved,
    launch,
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

  return {
    ...published,
    value: {
      ...published.value,
      /** It has no `key`, so the ledger derives one and a second append with other data stands. */
      record: {
        kind: "integrate",
        by: "orchestrator",
        data: {
          phase: "verification",
          cycle,
          report: `${cycleRel}/${reportName(run)}`,
          claims: [...unrecorded.files, `${cycleRel}/${claimsName(run)}`],
          spec: recordedSpec(ctx.manifest.repositoryRoot, values.specPath),
          ...(covered.length > 0 && { covers: covered }),
          ...(isOtherCheckout(ctx.session, fold, values.checkoutPath) && {
            target: "other",
          }),
          head: "",
          reason: "",
          // An empty issue ID is refused, so no proof is recorded before the issues are ruled.
          open: [""],
        },
      },
    },
  };
};
