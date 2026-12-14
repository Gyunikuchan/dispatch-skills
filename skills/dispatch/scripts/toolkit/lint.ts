import fs from "node:fs";
import path from "node:path";

import { within } from "../lib/fs-ext.ts";
import { sha256 } from "../lib/hash.ts";
import { isNonBlank, isRecord } from "../lib/json.ts";
import type { JsonObject } from "../lib/json.ts";
import { writeAtomic } from "../lib/node-fs-ext.ts";
import { artifactHash, artifactKind } from "./artifacts.ts";
import { parseClaimDocument, readAssignment } from "./claim-table.ts";
import {
  repositoryFile,
  repositoryReader,
  sessionRegularFile,
} from "./contained-path.ts";
import { lintCitations } from "./domain/citations.ts";
import {
  citedPaths,
  contextCommit,
  isValidCommit,
  lintContextMap,
} from "./domain/context.ts";
import type { ContextPathStatus } from "./domain/context.ts";
import {
  detailSpans,
  resolveIncrement,
  parseDesign,
  parseIncrementGraph,
  validateApproachRequirements,
  validateIncrementRequirements,
} from "./domain/design.ts";
import { isArtifactReviewKind } from "./domain/ids.ts";
import { structuralLines } from "./domain/markdown-structure.ts";
import { validateDesignTraceability } from "./domain/plan-graph.ts";
import type { DesignBinding } from "./domain/plan-graph.ts";
import {
  dropRepeatedAutomated,
  syncTaskMapTitles,
} from "./domain/plan-lint.ts";
import {
  lint as lintDefect,
  outsideIncrementWarnings,
  parentPin,
  parsePlan,
  validateSpecTraceability,
} from "./domain/plan.ts";
import {
  HTTPS_LINK,
  isEvidencePath,
  toPosixPath,
} from "./domain/relative-path.ts";
import { parseSpec } from "./domain/spec.ts";
import type { LintDefect, ParsedDesign, ParsedPlan } from "./domain/types.ts";
import { git, gitFault, gitPaths, readOnlyEnv } from "./git.ts";
import type { GitDeps } from "./git.ts";
import { ToolError } from "./output.ts";
import {
  assignmentRel,
  cycleRel as cycleDirRel,
  reportRel,
} from "./verifier-lanes.ts";

interface BindRecord {
  readonly data: JsonObject;
}

interface LintArtifactOptions {
  repositoryRoot?: string;
  /** `foldLedger(session)`; supplies the latest `bind` record when `bind` is omitted. */
  fold?: {
    readonly records: readonly (BindRecord & { readonly kind: string })[];
  };
  /** The latest `bind` record: governing paths it names resolve first and block when unreadable. */
  bind?: BindRecord;
  /** A context map's path statuses, or null when `Commit:` is unresolved; absent classifies no path, so every citation fails. */
  contextPathStatus?: ReadonlyMap<string, ContextPathStatus> | null;
}

// NOTE: an unreadable pin warns once; a silent skip would look like a pass.
const pinnedIncrementWarnings = (
  source: string,
  changes: Parameters<typeof outsideIncrementWarnings>[0],
  repositoryRoot: string
) => {
  const pin = parentPin(source);

  if (pin === null || !("increment" in pin)) {
    return [];
  }

  const design = repositoryReader(repositoryRoot)(pin.path);

  const increment =
    design === null
      ? undefined
      : parseIncrementGraph(structuralLines(design)).increments.find(
          (row) => row.id === pin.increment
        );

  if (!increment) {
    return [
      lintDefect(
        "outside-increment",
        null,
        `Pinned design increment ${pin.increment} in ${pin.path} cannot be read; plan paths are unchecked.`
      ),
    ];
  }

  return outsideIncrementWarnings(changes, increment.paths, pin.increment);
};

// SECTION: Governing artifacts

type ParseResult =
  | ReturnType<typeof parsePlan>
  | ReturnType<typeof parseDesign>
  | ReturnType<typeof parseSpec>;

type GoverningKind = "spec" | "design";

interface Governing {
  path: string | undefined;
  text: string | null;
  /** Named by the ledger `bind` record: unusable means a defect. A `Parent:` pin only warns. */
  bound: boolean;
}

interface Findings {
  errors: LintDefect[];
  warnings: LintDefect[];
}

interface GoverningContext {
  read: (relativePath: string) => string | null;
  bind: BindRecord | undefined;
  pin: ReturnType<typeof parentPin>;
  found: Findings;
}

/** The one severity raise: traceability findings block once a usable governing artifact backs them, whatever their schema severity. */
const block = (found: Findings, items: readonly LintDefect[]) => {
  found.errors.push(
    ...items.map((item) => ({ ...item, severity: "defect" as const }))
  );
};

/** An unreadable or unparseable governing artifact fails closed when bound; a pin only warns. */
const unusable = (
  found: Findings,
  governing: Governing,
  code: "governing-missing" | "design-traceability",
  message: string
) => {
  const finding = lintDefect(code, null, message);

  if (governing.bound) {
    found.errors.push(finding);
  } else {
    found.warnings.push({ ...finding, severity: "warning" });
  }
};

const resolveGoverning = (
  artifact: GoverningKind,
  { read, bind, pin, found }: GoverningContext
): Governing => {
  const bound = bind?.data[artifact];

  if (typeof bound === "string" && bound !== "") {
    const governing = { path: bound, text: read(bound), bound: true };

    if (governing.text === null) {
      unusable(
        found,
        governing,
        "governing-missing",
        `Bound governing ${artifact} ${bound} is missing or unreadable.`
      );
    }

    return governing;
  }

  const pinned = pin?.kind === artifact ? pin.path : undefined;

  const governing = {
    path: pinned,
    text: pinned === undefined ? null : read(pinned),
    bound: false,
  };

  // NOTE: an unreadable design pin already warns through pinnedIncrementWarnings.
  if (pinned !== undefined && governing.text === null && artifact === "spec") {
    unusable(
      found,
      governing,
      "governing-missing",
      `Pinned governing spec ${pinned} cannot be read; requirement traceability is unchecked.`
    );
  }

  return governing;
};

const specRequirementIds = (governing: Governing, found: Findings) => {
  if (governing.text === null) {
    return null;
  }

  const parsed = parseSpec(governing.text);

  if (parsed.ok) {
    return parsed.spec.reqIds;
  }

  unusable(
    found,
    governing,
    "governing-missing",
    `Governing spec ${governing.path ?? ""} has blocking defects; requirement traceability is unchecked.`
  );

  return null;
};

/** Rebuilds the plan binding from the governing design; `contract` holds the backticked spans of `Rollback boundary` and `Affected contracts`. */
const designBinding = (
  designPath: string,
  designSource: string,
  design: ParsedDesign,
  increment: string
): DesignBinding => ({
  path: designPath,
  revision: artifactHash("design", designSource),
  increment,
  contract: Object.fromEntries(
    ["Rollback boundary", "Affected contracts"].map((field) => [
      field,
      detailSpans(design.details[increment], field),
    ])
  ),
});

/** Checks an increment plan against the REQs its governing design scopes to it and the design's inherited contract. */
const incrementPlanFindings = (
  plan: ParsedPlan,
  pin: { path: string; increment: string },
  governing: Governing & { text: string },
  found: Findings
) => {
  const designPath = governing.path ?? pin.path;
  const resolved = resolveIncrement(governing.text, pin.increment);

  if ("problem" in resolved) {
    unusable(
      found,
      governing,
      "design-traceability",
      `Governing design ${designPath} ${resolved.problem}; traceability is unchecked.`
    );

    return;
  }

  const { design, row, reqs: scoped } = resolved;

  block(
    found,
    scoped.length
      ? validateSpecTraceability(plan, scoped)
      : [
          lintDefect(
            "scoped-requirement-missing",
            null,
            `Increment ${pin.increment} has no REQ in ${designPath} ## Approach or its Scope line; traceability cannot pass vacuously.`
          ),
        ]
  );

  const binding = designBinding(
    designPath,
    governing.text,
    design,
    pin.increment
  );

  // NOTE: a bound design blocks out-of-scope paths; a pin alone keeps the outside-increment warning.
  if (governing.bound) {
    binding.paths = row.paths;
  }

  block(found, validateDesignTraceability(plan, binding));
};

const planFindings = (
  plan: ParsedPlan,
  source: string,
  repositoryRoot: string,
  context: GoverningContext
) => {
  const { found, pin } = context;
  const spec = resolveGoverning("spec", context);
  const design = resolveGoverning("design", context);

  const incrementPin =
    pin !== null && "increment" in pin && typeof pin.increment === "string"
      ? { path: pin.path, increment: pin.increment }
      : null;

  if (incrementPin && design.text !== null) {
    incrementPlanFindings(
      plan,
      incrementPin,
      { ...design, text: design.text },
      found
    );
  } else if (!incrementPin) {
    const reqIds = specRequirementIds(spec, found);

    if (reqIds) {
      block(found, validateSpecTraceability(plan, reqIds));
    }

    // NOTE: a warning, not a defect: spec-only pins stay legal for bound designs.
    if (design.bound && design.text !== null) {
      unusable(
        found,
        { ...design, bound: false },
        "design-traceability",
        "Bound design plans should pin an increment ID in `Parent:` (for example `design.md · I01`); design traceability is unchecked."
      );
    }
  }

  if (!(design.bound && design.text !== null)) {
    found.warnings.push(
      ...pinnedIncrementWarnings(source, plan.changes, repositoryRoot)
    );
  }
};

/** Spec/design traceability of a parsed plan or design against its governing artifacts; bound artifacts resolve before `Parent:` pins. */
const governingFindings = (
  source: string,
  result: ParseResult,
  repositoryRoot: string,
  bind: BindRecord | undefined
): Findings => {
  const found: Findings = { errors: [], warnings: [] };

  if (!result.ok) {
    return found;
  }

  const context: GoverningContext = {
    read: repositoryReader(repositoryRoot),
    bind,
    pin: parentPin(source),
    found,
  };

  if ("design" in result) {
    block(found, validateIncrementRequirements(result.design));

    const reqIds = specRequirementIds(resolveGoverning("spec", context), found);

    if (reqIds) {
      block(found, validateApproachRequirements(result.design, reqIds));
    }
  } else if ("plan" in result) {
    planFindings(result.plan, source, repositoryRoot, context);
  }

  return found;
};

/** A caller-named file (absolute, or relative to the working directory); null when missing, unreadable or not a regular file. */
const readCallerFile = (file: string) => {
  try {
    return fs.statSync(file).isFile() ? fs.readFileSync(file, "utf-8") : null;
  } catch {
    return null;
  }
};

const PARSERS = { plan: parsePlan, design: parseDesign, spec: parseSpec };

export const lintArtifact = (
  file: string,
  options: LintArtifactOptions = {}
) => {
  const kind = artifactKind(file);

  if (!kind) {
    throw new ToolError(
      1,
      "invalid-input",
      "artifact must end in .spec.md, .plan.md, .design.md or .context.md"
    );
  }

  const source = readCallerFile(file);

  if (source === null) {
    throw new ToolError(
      1,
      "invalid-input",
      `artifact is missing or unreadable: ${file}`
    );
  }

  const hash = artifactHash(kind, source);

  if (kind === "context") {
    if (options.repositoryRoot === undefined || options.repositoryRoot === "") {
      throw new ToolError(
        1,
        "invalid-input",
        "context lint requires the session repository root"
      );
    }

    const { contextPathStatus = new Map() } = options;

    const result = lintContextMap(source, {
      readRepoFile: repositoryReader(options.repositoryRoot),
      pathStatus: contextPathStatus,
    });

    return {
      kind,
      hash,
      errors: result.defects,
      warnings: result.warnings,
    };
  }

  const result: ParseResult = PARSERS[kind](source);
  const { repositoryRoot } = options;
  const hasRoot = repositoryRoot !== undefined && repositoryRoot !== "";

  const citationErrors: LintDefect[] =
    isArtifactReviewKind(kind) && hasRoot
      ? lintCitations(source, repositoryReader(repositoryRoot))
      : [];

  const bind =
    options.bind ??
    options.fold?.records.findLast((row) => row.kind === "bind");

  const governing = hasRoot
    ? governingFindings(source, result, repositoryRoot, bind)
    : { errors: [], warnings: [] };

  const errors = [
    ...("defects" in result ? result.defects : []),
    ...citationErrors,
    ...governing.errors,
  ];

  const warnings = [...result.warnings, ...governing.warnings];

  return { kind, hash, errors, warnings };
};

// SECTION: Context maps

/** Lints a context map and classifies each cited path against its `Commit:` through Git; an unresolved `Commit:` classifies none. */
export const lintContextMapFile = async (
  deps: GitDeps,
  file: string,
  repositoryRoot: string
) => {
  const source = readCallerFile(file) ?? "";
  const commit = contextCommit(source);

  const lintWith = (contextPathStatus: Map<string, ContextPathStatus> | null) =>
    lintArtifact(file, { repositoryRoot, contextPathStatus });

  if (!isValidCommit(commit)) {
    return lintWith(new Map());
  }

  const verify = ["rev-parse", "--verify", "--quiet", `${commit}^{commit}`];
  const resolved = await git(deps, repositoryRoot, verify, readOnlyEnv());

  if (resolved.exit !== 0 && resolved.exit !== 1) {
    throw gitFault(verify, repositoryRoot, resolved);
  }

  const cited = citedPaths(source);

  if (resolved.exit === 1 || cited.length === 0) {
    return lintWith(resolved.exit === 1 ? null : new Map());
  }

  const sha = resolved.stdout.trim();

  const read = async (...args: string[]) =>
    new Set(await gitPaths(deps, repositoryRoot, args, readOnlyEnv()));

  const [tree, changed] = await Promise.all([
    read("ls-tree", "-r", "--name-only", "-z", sha),
    read("diff", "--name-only", "--no-renames", "-z", sha, "--"),
  ]);

  const realRoot = fs.realpathSync(repositoryRoot);

  // A tree entry above the path is a committed directory symlink, which makes the path resident.
  const committed = (form: string) => {
    const chain = form
      .split("/")
      .map((_, end, parts) => parts.slice(0, end + 1).join("/"));

    return (
      chain.some((at) => tree.has(at)) && !chain.some((at) => changed.has(at))
    );
  };

  const status = (at: string): ContextPathStatus => {
    const real = repositoryFile(repositoryRoot, at);

    return real !== undefined &&
      [at, toPosixPath(path.relative(realRoot, real))].every(committed)
      ? "committed"
      : "uncommitted";
  };

  return lintWith(new Map(cited.map((at) => [at, status(at)])));
};

// SECTION: Claims files

const refuse = (message: string): never => {
  throw new ToolError(1, "invalid-input", message);
};

/** A `claims*.json` basename selects the claims branch; artifacts keep their own suffixes. */
export const isClaimsTarget = (file: string) => {
  const name = path.basename(file);

  return name.startsWith("claims") && artifactKind(name) === null;
};

const claimsCycle = (relative: string, flag: string | undefined) => {
  if (flag !== undefined && !/^[1-9]\d{0,8}$/u.test(flag)) {
    refuse(`--cycle must be a positive integer, not ${flag}`);
  }

  const fromPath = /(?:^|\/)verification\/(?<cap1>[1-9]\d{0,8})\//u.exec(
    relative
  )?.[1];

  const cycle = flag ?? fromPath;

  if (cycle === undefined) {
    return refuse(
      "claims file needs a cycle: place it under verification/<cycle>/ or pass --cycle <n>"
    );
  }

  if (fromPath !== undefined && cycle !== fromPath) {
    refuse(`--cycle ${cycle} contradicts the cycle ${fromPath} in ${relative}`);
  }

  return Number(cycle);
};

/** Each row's evidence entries that read as session file paths or HTTPS links; the caller parsed `bytes` already, so they are a JSON object with a `rows` array. */
const rawEvidence = (bytes: Buffer) => {
  // The same fatal decoder as `parseClaimDocument`, which strips a leading BOM.
  const parsed: unknown = JSON.parse(
    new TextDecoder("utf-8", { fatal: true }).decode(bytes)
  );

  const rows: unknown = isRecord(parsed) ? parsed["rows"] : [];

  return (Array.isArray(rows) ? rows : []).flatMap((row: unknown, index) => {
    const given = isRecord(row) ? row : {};
    const { id, evidence } = given;

    return Array.isArray(evidence)
      ? [
          {
            index,
            id: isNonBlank(id) ? id : "(no id)",
            evidence: evidence.filter(isEvidencePath),
          },
        ]
      : [];
  });
};

/** The rows that disagree with the cycle's assignment: an assigned ID with another `req` or `claim`, or an unassigned ID without `added: true`. An absent assignment checks nothing; an unparsable one is itself a mismatch, because it cannot vouch for any row. */
const assignmentGaps = (
  realSession: string,
  cycle: number,
  relative: string,
  rows: readonly { id: string; req: string; claim: string; added?: true }[]
) => {
  const assignmentFile = sessionRegularFile(
    realSession,
    assignmentRel(cycleDirRel(cycle))
  );

  if (assignmentFile === undefined) {
    return [];
  }

  const { claims, problem } = readAssignment(fs.readFileSync(assignmentFile));

  if (claims === undefined) {
    return [
      `${relative} assignment-mismatch: ${assignmentRel(cycleDirRel(cycle))} ${problem ?? "is unusable"}`,
    ];
  }

  const assigned = new Map(claims.map((claim) => [claim.id, claim]));

  return rows.flatMap((row) => {
    const given = assigned.get(row.id);

    if (given === undefined) {
      return row.added === true
        ? []
        : [
            `${relative} id ${row.id} assignment-mismatch: the assignment does not assign it; add "added": true`,
          ];
    }

    return given.req === row.req && given.claim === row.claim
      ? []
      : [
          `${relative} id ${row.id} assignment-mismatch: req and claim must match the assignment (${given.req}: ${given.claim})`,
        ];
  });
};

/** Read-only claims-file check: the parse gaps, the missing or escaping evidence files and the rows that contradict the cycle's assignment, all named in one refusal, and a warning for a report that is absent. */
export const lintClaims = (
  session: string,
  target: string,
  cycleFlag: string | undefined
) => {
  if (!target.endsWith(".json")) {
    refuse(`claims file must end in .json: ${target}`);
  }

  let realSession: string;
  let real: string;
  let bytes: Buffer;

  try {
    realSession = fs.realpathSync(session);
    real = fs.realpathSync(path.resolve(target));
    bytes = fs.readFileSync(real);
  } catch {
    return refuse(`claims file is missing or unreadable: ${target}`);
  }

  const relative = toPosixPath(path.relative(realSession, real));

  if (!within(realSession, real) || relative === "") {
    refuse(`claims file must be inside the session: ${target}`);
  }

  const cycle = claimsCycle(relative, cycleFlag);
  const gaps: string[] = [];

  const { rows } = parseClaimDocument(
    "claims",
    "claims",
    relative,
    bytes,
    cycle,
    new Map<string, string>(),
    gaps
  );

  // The raw rows, not the parsed ones: a row with another gap is dropped from `rows`, and its evidence files still need naming.
  for (const { index, id, evidence } of rawEvidence(bytes)) {
    for (const item of evidence) {
      if (
        !HTTPS_LINK.test(item) &&
        sessionRegularFile(realSession, item) === undefined
      ) {
        gaps.push(
          `${relative} row ${index} id ${id} field evidence: ${item} is not an existing file in the session`
        );
      }
    }
  }

  gaps.push(...assignmentGaps(realSession, cycle, relative, rows));

  if (gaps.length > 0) {
    refuse(gaps.join("; "));
  }

  // NOTE: a warning, not an error: a verifier may return a refused report inline for the orchestrator to write.
  const report = reportRel(relative);

  const warnings =
    sessionRegularFile(realSession, report) === undefined
      ? [`report-missing: ${report} is absent; the verifier writes it`]
      : [];

  return {
    hash: `sha256:${sha256(bytes)}`,
    rows: rows.length,
    cycle,
    warnings,
  };
};

/** Rewrites a plan in place with the two safe normalizations; `locked` names why an approved or reviewed plan must not move. */
export const fixPlan = (file: string, locked: () => string | undefined) => {
  if (artifactKind(file) !== "plan") {
    refuse("--fix applies to a .plan.md artifact");
  }

  const source = readCallerFile(file);

  if (source === null) {
    return refuse(`artifact is missing or unreadable: ${file}`);
  }

  const parts = source.split(/(?<=\n)/u);
  const fixed = syncTaskMapTitles(parts);
  const parsed = parsePlan(parts.join(""));

  if (!parsed.ok) {
    return refuse(
      `--fix cannot repair a plan with parse-critical defects: ${parsed.defects
        .slice(0, 5)
        .map((defect) => `L${defect.line ?? "-"} ${defect.code}`)
        .join(", ")}`
    );
  }

  fixed.push(...dropRepeatedAutomated(parts, parsed.plan));

  if (fixed.length > 0) {
    const why = locked();

    if (why !== undefined) {
      refuse(
        `--fix would rewrite ${path.basename(file)}, but ${why}; change it with lint run --edit instead`
      );
    }

    writeAtomic(fs.realpathSync(file), parts.join(""));
  }

  return fixed;
};
