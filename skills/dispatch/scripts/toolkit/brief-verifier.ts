import fs from "node:fs";
import path from "node:path";

import { resolveWriteConcurrency } from "../lib/config.ts";
import { errorMessage } from "../lib/fs-ext.ts";
import { DEFAULT_LEVEL, isLevel } from "../lib/level.ts";
import {
  briefQuality,
  briefShortPath,
  dispatchRulesFor,
  frictionRequest,
  prepareBriefDirectory,
  publishUtilityBrief,
  resolveHost,
  validateValues,
  valueForm,
  templatesDir,
} from "./brief-shared.ts";
import { cliPathFor } from "./brief-utility.ts";
import { assembleTable, storedTable } from "./claim-table.ts";
import type { ClaimDocument, ClaimRow } from "./claim-table.ts";
import { containedSessionPath } from "./contained-path.ts";
import { readingBudget } from "./domain/context.ts";
import { toPosixPath } from "./domain/relative-path.ts";
import {
  cleanupScope,
  eligibleEvidence,
  isCleanupOwned,
  strictEvidence,
} from "./evidence.ts";
import { gitOk, gitPaths, headTree, readOnlyEnv, testedTree } from "./git.ts";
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
import { appendRecords, foldLedger, selectedLevel } from "./ledger.ts";
import { strings, textValue } from "./narrow.ts";
import { ToolError } from "./output.ts";
import { boundPlan } from "./plan-view.ts";
import { isPhase, latest } from "./records.ts";
import type { Fold } from "./records.ts";
import { renderTemplate } from "./template-blocks.ts";
import {
  claimsName,
  cycleFiles,
  cycleRel as cycleRelOf,
  reportName,
  VERIFICATION_DIR,
} from "./verification-layout.ts";
import {
  claimDocument,
  sessionFile,
  verificationCarrySource,
  verifiedReqScope,
} from "./verification-record.ts";

const VERIFIER_REQUIRED_VALUES = [] as const;

const VERIFIER_OPTIONAL_VALUES = [
  "constraints",
  "checkoutPath",
  "base",
  "specPath",
  "cycle",
] as const;

// SECTION: Continuation files

/** The run a new lead takes in a cycle directory: 1 for an unused one, else the first run (from 2) whose report and claims files both are absent, so a continuation leaves every earlier file unchanged and a render that no lead answered yet repeats its names. */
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
      .filter((file) => isCleanupOwned(file, cleanupScope(read.plan)))
      .toSorted();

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

/** Refuses when `verification` or the cycle directory exists and resolves outside the session, so no write follows a symlink out of it. */
const assertCycleContained = (session: string, cycleRel: string) => {
  for (const directory of [VERIFICATION_DIR, cycleRel]) {
    if (fs.existsSync(path.join(session, directory))) {
      try {
        containedSessionPath(session, directory);
      } catch {
        throw new ToolError(
          1,
          "invalid-input",
          `${directory} resolves outside the session; no brief written`
        );
      }
    }
  }
};

/** The table of the carry source for the bound spec: its rows and retired claim IDs, empty when no earlier verification carries. */
const carriedTable = (fold: Fold, specPath: string) =>
  storedTable(
    verificationCarrySource(fold, {
      target: integrationRecord(fold) ? "integration" : "other",
      spec: specPath,
    })?.data ?? {}
  );

/** The claims files of the cycle that no verification record names, in run order, parsed for the fresh lead. A file that cannot be read or parsed warns and is not carried; a row with a gap, including a missing evidence file, warns and is dropped, as the append would refuse it. */
const unrecordedClaims = (session: string, fold: Fold, cycle: number) => {
  const folder = cycleRelOf(cycle);

  const named = new Set(
    fold.records.flatMap((row) =>
      isPhase(row, "integrate", "verification")
        ? strings(row.data, "claims").map((file) => path.posix.normalize(file))
        : []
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

/** The full commit of `cwd`'s HEAD, or undefined when Git cannot read it. */
const revisionOf = async (ctx: HandlerContext, cwd: string) => {
  let revision: string | undefined;

  try {
    revision = await gitOk(ctx.deps, cwd, ["rev-parse", "HEAD"], readOnlyEnv());
  } catch {
    // An unreadable HEAD leaves the revision unnamed.
  }

  return revision;
};

/** The plan commands with a recorded pass on the exact clean tree of `cwd`, each as `<command> <evidence path>`. A session with no bound plan credits none and reads no Git; a plan or Git read that fails credits none and warns, so the lead runs the checks once. A plan with commands and none credited warns why, since the lead then reruns every check. */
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
    const current = {
      headTree: await headTree(ctx.deps, cwd),
      testedTree: await testedTree(ctx.deps, ctx.session, cwd),
    };

    const { checks } = read.plan;

    const credited = checks.flatMap((command) => {
      const row = eligibleEvidence(fold, command, current);

      return row ? [`${command} ${textValue(row.data["path"])}`] : [];
    });

    let why = "no passing check evidence is recorded (missing)";
    const dirty = current.testedTree !== current.headTree;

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

/** The carried rows as list lines. A claim that holds link syntax shows `] (` for `](`, which a brief must not carry as a relative link; a note says so, so the lead restores the stored text when it re-emits the claim. */
const carriedList = (rows: readonly ClaimRow[]) => {
  const shown = rows.map(
    ({ id, req, claim, grade }) =>
      `- ${id} ${req} ${grade}: ${claim.replaceAll("](", "] (")}`
  );

  const changed = rows.some(({ claim }) => claim.includes("]("));

  return [
    ...shown,
    ...(changed
      ? ["A space in `] (` stands for link syntax; write the claim without it."]
      : []),
  ].join("\n");
};

export const renderVerifierBrief = async (ctx: HandlerContext) => {
  const payload = readJsonPayload(ctx, {
    positional: "values",
    inlineFlag: "json",
    optional: true,
    direct: [
      { flag: "constraints", key: "constraints", optional: true },
      { flag: "cycle", key: "cycle", optional: true },
      { flag: "checkout-path", key: "checkoutPath", optional: true },
      { flag: "base", key: "base", optional: true },
      { flag: "spec-path", key: "specPath", optional: true },
    ],
    label: "verifier values",
  });

  // Strict `undefined` only: a JSON `null` stays a malformed payload.
  const { constraints, ...given } = validateValues(
    payload === undefined ? {} : payload,
    VERIFIER_REQUIRED_VALUES,
    VERIFIER_OPTIONAL_VALUES
  );

  const fold = foldLedger(ctx.session);
  const values = verifierValues(given, verifierDefaults(ctx, fold));
  const cycle = parseCycle(values.cycle);
  const evidenceDir = path.join(ctx.session, VERIFICATION_DIR);
  const cycleDir = path.join(evidenceDir, values.cycle);
  const cycleRel = cycleRelOf(values.cycle);

  // Every refusal runs before the first write, so a refusal leaves the session untouched.
  assertCycleContained(ctx.session, cycleRel);

  // An invalid config refuses here, before the Git reads, the brief and the launch.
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
  const recheck = await recheckTestFiles(ctx, fold, cycle);
  const run = nextRun(cycleDir);
  const dispatchRules = dispatchRulesFor(ctx, "verifier-lead", resolved);
  const recorded = selectedLevel(fold);
  const level = isLevel(recorded) ? recorded : DEFAULT_LEVEL;

  const template = fs.readFileSync(
    path.join(templatesDir(ctx.deps.skillRoot), "verifier-brief.md"),
    "utf-8"
  );

  const text = renderTemplate("verifier", template, {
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
      ["retired", carried.retired.length > 0],
      ["recheckTests", recheck.files.length > 0],
      ["recheckLimit", recheck.limited],
      ["contextLimit", resolved.utility !== undefined],
    ],
    slots: {
      ...values,
      constraints: constraints ?? "",
      level,
      friction: frictionRequest(ctx, "; and "),
      contextLimit: resolved.utility
        ? readingBudget(resolved.utility.contextLimit)
        : "",
      revision: revision ?? "",
      scopeReqs: (scope.reqs ?? []).map((id) => `\`${id}\``).join(", "),
      credited: credit.credited.join("; "),
      carried: carriedList(carried.rows),
      retired: carried.retired.map((id) => `\`${id}\``).join(", "),
      concurrency: String(resolveWriteConcurrency(ctx.deps.skillRoot)),
      evidenceDir: toPosixPath(evidenceDir),
      cycleDir: toPosixPath(cycleDir),
      cycleRel,
      reportFile: reportName(run),
      claimsFile: claimsName(run),
      idBase: run === 1 ? "1" : `${run}01`,
      cliPath: cliPathFor(ctx.deps.skillRoot),
      claimsPath: toPosixPath(path.join(cycleDir, claimsName(run))),
      session: toPosixPath(ctx.session),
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
    ...cycleWarnings(fold, cycle),
  ];

  fs.mkdirSync(cycleDir, { recursive: true });
  const directory = prepareBriefDirectory(ctx.session);

  const published = publishUtilityBrief(
    ctx,
    directory,
    "verifier",
    "verifier-lead",
    text,
    { evidenceDir },
    resolved,
    warnings
  );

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
