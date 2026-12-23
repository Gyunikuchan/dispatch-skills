import fs from "node:fs";
import path from "node:path";

import { within } from "../lib/fs-ext.ts";
import { sha256 } from "../lib/hash.ts";
import type { JsonObject } from "../lib/json.ts";
import { writeAtomic } from "../lib/node-fs-ext.ts";
import { artifactHash, artifactKind } from "./artifacts.ts";
import { parseClaimDocument } from "./claim-table.ts";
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
  resolveIncrement,
  parseDesign,
  parseIncrementGraph,
  validateApproachRequirements,
  validateIncrementRequirements,
} from "./domain/design.ts";
import { isArtifactReviewKind } from "./domain/ids.ts";
import { structuralLines } from "./domain/markdown-structure.ts";
import { parentPin, parsePlan } from "./domain/plan-parse.ts";
import { lint as lintDefect } from "./domain/plan-schema.ts";
import { syncTaskMapTitles } from "./domain/plan-task-map.ts";
import {
  validateDesignTraceability,
  outsideIncrementWarnings,
  validateSpecTraceability,
} from "./domain/plan-trace.ts";
import type { DesignBinding } from "./domain/plan-trace.ts";
import { toPosixPath } from "./domain/relative-path.ts";
import { parseSpec } from "./domain/spec.ts";
import type { LintDefect, ParsedPlan } from "./domain/types.ts";
import { git, gitFault, gitPaths, readOnlyEnv } from "./git.ts";
import type { GitDeps } from "./git.ts";
import { ToolError } from "./output.ts";
import { reportRel } from "./verification-layout.ts";
import { evidenceGaps } from "./verification-record.ts";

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

/** Checks an increment plan against the REQs its governing design scopes to it and the increment's identity and paths. */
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

  const { row, reqs: scoped } = resolved;

  found.errors.push(
    ...(scoped.length
      ? validateSpecTraceability(plan, scoped)
      : [
          lintDefect(
            "scoped-requirement-missing",
            null,
            `Increment ${pin.increment} has no REQ in ${designPath} ## Approach or its Scope line; traceability cannot pass vacuously.`
          ),
        ])
  );

  const binding: DesignBinding = {
    path: designPath,
    revision: artifactHash("design", governing.text),
    increment: pin.increment,
  };

  // NOTE: a bound design blocks out-of-scope paths; a pin alone keeps the outside-increment warning.
  if (governing.bound) {
    binding.paths = row.paths;
  }

  found.errors.push(...validateDesignTraceability(plan, binding));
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
      found.errors.push(...validateSpecTraceability(plan, reqIds));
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
    found.errors.push(...validateIncrementRequirements(result.design));

    const reqIds = specRequirementIds(resolveGoverning("spec", context), found);

    if (reqIds) {
      found.errors.push(...validateApproachRequirements(result.design, reqIds));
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

const refuse = (message: string): never => {
  throw new ToolError(1, "invalid-input", message);
};

const PARSERS = { plan: parsePlan, design: parseDesign, spec: parseSpec };

export const lintArtifact = (
  file: string,
  options: LintArtifactOptions = {}
) => {
  const kind = artifactKind(file);

  if (!kind) {
    return refuse(
      "artifact must end in .spec.md, .plan.md, .design.md or .context.md"
    );
  }

  const source = readCallerFile(file);

  if (source === null) {
    return refuse(`artifact is missing or unreadable: ${file}`);
  }

  const hash = artifactHash(kind, source);

  if (kind === "context") {
    if (options.repositoryRoot === undefined || options.repositoryRoot === "") {
      return refuse("context lint requires the session repository root");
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

export const lintLine = (defect: LintDefect) =>
  `L${defect.line ?? "-"} ${defect.code}: ${defect.message}`;

/** The gate of a call that needs a lint-clean artifact: errors refuse, warnings return as summary lines. */
export const assertLintClean = (file: string, options: LintArtifactOptions) => {
  const { errors, warnings } = lintArtifact(file, options);

  if (errors.length > 0) {
    throw new ToolError(4, "lint-errors", JSON.stringify(errors));
  }

  return warnings.map(lintLine);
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

// SECTION: Claims and corrections files

type DocumentKind = "claims" | "corrections";

/** A `claims*.json` or `corrections*.json` basename selects the document branch with that kind; artifacts keep their own suffixes. */
export const documentKind = (file: string): DocumentKind | undefined => {
  const name = path.basename(file);

  return artifactKind(name) === null
    ? (["claims", "corrections"] as const).find((kind) => name.startsWith(kind))
    : undefined;
};

const documentCycle = (
  kind: DocumentKind,
  relative: string,
  flag: string | undefined
) => {
  if (flag !== undefined && !/^[1-9]\d{0,8}$/u.test(flag)) {
    refuse(`--cycle must be a positive integer, not ${flag}`);
  }

  const fromPath = /(?:^|\/)verification\/(?<cap1>[1-9]\d{0,8})\//u.exec(
    relative
  )?.[1];

  const cycle = flag ?? fromPath;

  if (cycle === undefined) {
    return refuse(
      `${kind} file needs a cycle: place it under verification/<cycle>/ or pass --cycle <n>`
    );
  }

  if (fromPath !== undefined && cycle !== fromPath) {
    refuse(`--cycle ${cycle} contradicts the cycle ${fromPath} in ${relative}`);
  }

  return Number(cycle);
};

/** Read-only check of a claims or corrections file: the parse gaps, the missing or escaping evidence files, all named in one refusal, and for a claims file a warning for a report that is absent. */
export const lintDocument = (
  kind: DocumentKind,
  session: string,
  target: string,
  cycleFlag: string | undefined
) => {
  if (!target.endsWith(".json")) {
    refuse(`${kind} file must end in .json: ${target}`);
  }

  let realSession: string;
  let real: string;
  let bytes: Buffer;

  try {
    realSession = fs.realpathSync(session);
    real = fs.realpathSync(path.resolve(target));
    bytes = fs.readFileSync(real);
  } catch {
    return refuse(`${kind} file is missing or unreadable: ${target}`);
  }

  const relative = toPosixPath(path.relative(realSession, real));

  if (!within(realSession, real) || relative === "") {
    refuse(`${kind} file must be inside the session: ${target}`);
  }

  const cycle = documentCycle(kind, relative, cycleFlag);
  const gaps: string[] = [];

  const { rows } = parseClaimDocument(kind, kind, relative, bytes, cycle, gaps);

  gaps.push(
    ...evidenceGaps(realSession, relative, bytes).map(({ text }) => text)
  );

  if (gaps.length > 0) {
    refuse(gaps.join("; "));
  }

  // NOTE: a warning, not an error: a verifier may return a refused report inline for the orchestrator to write.
  const report = reportRel(relative);

  const warnings =
    kind === "claims" && sessionRegularFile(realSession, report) === undefined
      ? [`report-missing: ${report} is absent; the verifier writes it`]
      : [];

  return {
    hash: `sha256:${sha256(bytes)}`,
    rows: rows.length,
    cycle,
    warnings,
  };
};

/** Rewrites a plan in place with the one safe normalization, the Task Map title sync; `locked` names why an approved or reviewed plan must not move. */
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
