import fs from "node:fs";
import path from "node:path";

import { toPosixPath } from "../lib/fs-ext.ts";
import { writeAtomic } from "../lib/node-fs-ext.ts";
import { artifactHash, artifactKind } from "./artifacts.ts";
import type { ArtifactKind } from "./artifacts.ts";
import { repositoryFile, repositoryReader } from "./contained-path.ts";
import { lintCitations } from "./domain/citations.ts";
import {
  citedPaths,
  lintContextMap,
  parseContextMap,
} from "./domain/context.ts";
import type { ContextPathStatus } from "./domain/context.ts";
import {
  parseDesign,
  resolveIncrement,
  validateApproachRequirements,
  validateIncrementRequirements,
} from "./domain/design.ts";
import { partitionFindings } from "./domain/document-lint.ts";
import type { LintDefect } from "./domain/document-lint.ts";
import { parsePlan } from "./domain/plan-parse.ts";
import { advisoryLint, lint } from "./domain/plan-schema.ts";
import { syncTaskMapTitles } from "./domain/plan-task-map.ts";
import {
  outsideIncrementFindings,
  validateDesignTraceability,
  validateSpecTraceability,
} from "./domain/plan-trace.ts";
import { parseSpec } from "./domain/spec.ts";
import type { GoverningPin, ParsedPlan } from "./domain/types.ts";
import { diffPaths, gitPaths, readOnlyEnv, refCommit } from "./git.ts";
import type { GitDeps } from "./git.ts";
import { ToolError } from "./output.ts";
import type { BoundPaths } from "./records.ts";

interface LintArtifactOptions {
  repositoryRoot: string;
  /** The bound governing paths; they resolve before a `Parent:` pin and block when unusable. */
  binding?: BoundPaths | undefined;
}

// SECTION: Governing artifacts

type GoverningKind = "spec" | "design";

interface Governing {
  kind: GoverningKind;
  path: string;
  /** Null when the file is missing or unreadable. */
  text: string | null;
  bound: boolean;
}

interface GoverningContext extends LintArtifactOptions {
  pin: GoverningPin | null;
}

/** The governing file of a kind: the bound one, else the one that `Parent:` pins; null when neither names one. */
const governingFile = (
  kind: GoverningKind,
  { repositoryRoot, binding, pin }: GoverningContext
): Governing | null => {
  const bound = binding?.[kind];
  const file = bound ?? (pin?.kind === kind ? pin.path : undefined);

  return file === undefined
    ? null
    : {
        kind,
        path: file,
        text: repositoryReader(repositoryRoot)(file),
        bound: bound !== undefined,
      };
};

/** A bound governing file that cannot serve fails closed; a pinned one only warns. */
const governingLint = ({ bound }: Governing) => (bound ? lint : advisoryLint);

const unreadable = (governing: Governing) =>
  governingLint(governing)(
    "governing-missing",
    null,
    governing.bound
      ? `Bound governing ${governing.kind} ${governing.path} is missing or unreadable.`
      : `Pinned governing ${governing.kind} ${governing.path} cannot be read; requirement traceability is unchecked.`
  );

/** The findings of `check` on the governing spec's REQ IDs, or why there are no IDs; none when no spec governs. */
const requirementFindings = (
  spec: Governing | null,
  check: (reqIds: readonly string[]) => LintDefect[]
): LintDefect[] => {
  if (spec === null) {
    return [];
  }

  if (spec.text === null) {
    return [unreadable(spec)];
  }

  const parsed = parseSpec(spec.text);

  return parsed.ok
    ? check(parsed.spec.reqIds)
    : [
        governingLint(spec)(
          "governing-missing",
          null,
          `Governing spec ${spec.path} has blocking defects; requirement traceability is unchecked.`
        ),
      ];
};

/** Checks an increment plan against the REQs its governing design scopes to it and the increment's identity and paths. */
const incrementPlanFindings = (
  plan: ParsedPlan,
  id: string,
  design: Governing
): LintDefect[] => {
  if (design.text === null) {
    // NOTE: an unreadable pin warns; a silent skip would look like a pass.
    return [
      design.bound
        ? unreadable(design)
        : lint(
            "outside-increment",
            null,
            `Pinned design increment ${id} in ${design.path} cannot be read; plan paths are unchecked.`
          ),
    ];
  }

  const resolved = resolveIncrement(design.text, id);
  const { increment } = resolved;
  const paths = increment ? increment.paths : resolved.paths;

  const outside = paths
    ? outsideIncrementFindings(plan.changes, id, paths, design.bound)
    : [];

  if (increment === undefined) {
    return [
      governingLint(design)(
        "design-traceability",
        null,
        `Governing design ${design.path} ${resolved.problem}; traceability is unchecked.`
      ),
      ...outside,
    ];
  }

  return [
    ...(increment.requirements.length
      ? validateSpecTraceability(plan, increment.requirements)
      : [
          lint(
            "scoped-requirement-missing",
            null,
            `Increment ${id} has no REQ in ${design.path} ## Approach or its Scope line; traceability cannot pass vacuously.`
          ),
        ]),
    ...outside,
    ...validateDesignTraceability(plan, {
      path: design.path,
      revision: artifactHash("design", design.text),
      increment: id,
    }),
  ];
};

const planFindings = (
  plan: ParsedPlan,
  context: GoverningContext
): LintDefect[] => {
  const { pin } = context;
  const spec = governingFile("spec", context);
  const design = governingFile("design", context);

  if (pin?.kind === "design" && design) {
    return [
      ...(spec?.text === null ? [unreadable(spec)] : []),
      ...incrementPlanFindings(plan, pin.increment, design),
    ];
  }

  return [
    ...(design?.text === null ? [unreadable(design)] : []),
    ...requirementFindings(spec, (reqIds) =>
      validateSpecTraceability(plan, reqIds)
    ),
    // NOTE: a warning, not a defect: spec-only pins stay legal for bound designs.
    ...(design && design.text !== null
      ? [
          advisoryLint(
            "design-traceability",
            null,
            "Bound design plans should pin an increment ID in `Parent:` (for example `design.md · I01`); design traceability is unchecked."
          ),
        ]
      : []),
  ];
};

/** A caller-named file; null when missing, unreadable or not a regular file. */
const readCallerFile = (file: string) => {
  try {
    return fs.statSync(file).isFile() ? fs.readFileSync(file, "utf-8") : null;
  } catch {
    return null;
  }
};

const refuse = (message: string): never => {
  throw new ToolError("invalid-input", message);
};

const readArtifact = (file: string) =>
  readCallerFile(file) ?? refuse(`artifact is missing or unreadable: ${file}`);

const governingFindings = (
  result: ReturnType<typeof parsePlan> | ReturnType<typeof parseDesign>,
  options: LintArtifactOptions
): LintDefect[] => {
  if (!result.ok) {
    return [];
  }

  if ("plan" in result) {
    return planFindings(result.plan, { ...options, pin: result.plan.parent });
  }

  const { design } = result;
  const context = { ...options, pin: design.parent };

  return [
    ...validateIncrementRequirements(design),
    ...requirementFindings(governingFile("spec", context), (reqIds) =>
      validateApproachRequirements(design, reqIds)
    ),
  ];
};

const parseFindings = ({
  defects = [],
  warnings,
}: {
  defects?: readonly LintDefect[];
  warnings: readonly LintDefect[];
}) => [...defects, ...warnings];

const artifactFindings = (
  kind: ArtifactKind,
  source: string,
  options: LintArtifactOptions
): LintDefect[] => {
  if (kind === "spec") {
    return parseFindings(parseSpec(source));
  }

  const result = kind === "plan" ? parsePlan(source) : parseDesign(source);

  return [
    ...parseFindings(result),
    ...lintCitations(source, repositoryReader(options.repositoryRoot)),
    ...governingFindings(result, options),
  ];
};

/** Lints the text of a spec, plan or design; the citations of a plan and a design must resolve in the repository. */
export const lintSource = (
  kind: ArtifactKind,
  source: string,
  options: LintArtifactOptions
) => {
  const { defects: errors, warnings } = partitionFindings(
    artifactFindings(kind, source, options)
  );

  return { kind, hash: artifactHash(kind, source), errors, warnings };
};

export const lintArtifact = (file: string, options: LintArtifactOptions) => {
  const kind = artifactKind(file);

  if (kind === null || kind === "context") {
    return refuse(
      "artifact must end in .spec.md, .plan.md, .design.md or .context.md"
    );
  }

  return lintSource(kind, readArtifact(file), options);
};

export const lintLine = (defect: LintDefect) =>
  `L${defect.line ?? "-"} ${defect.code}: ${defect.message}`;

/** The gate of a call that needs a lint-clean artifact: errors refuse, warnings return as summary lines. */
export const lintClean = ({
  errors,
  warnings,
}: ReturnType<typeof lintSource>) => {
  if (errors.length > 0) {
    throw new ToolError("lint-errors", JSON.stringify(errors));
  }

  return warnings.map(lintLine);
};

export const assertLintClean = (file: string, options: LintArtifactOptions) =>
  lintClean(lintArtifact(file, options));

// SECTION: Context maps

/** Lints a context map and classifies each cited path against its `Commit:` through Git; an unresolved `Commit:` classifies none. */
export const lintContextMapFile = async (
  deps: GitDeps,
  file: string,
  repositoryRoot: string
) => {
  const source = readArtifact(file);
  const map = parseContextMap(source);
  const { commit } = map;

  const lintWith = (
    pathStatus: ReadonlyMap<string, ContextPathStatus> | null
  ) => {
    const { defects: errors, warnings } = lintContextMap(map, {
      readRepoFile: repositoryReader(repositoryRoot),
      pathStatus,
    });

    return {
      kind: "context" as const,
      hash: artifactHash("context", source),
      errors,
      warnings,
    };
  };

  if (commit === null) {
    return lintWith(new Map());
  }

  const sha = await refCommit(deps, repositoryRoot, `${commit}^{commit}`);
  const cited = citedPaths(map);

  if (sha === undefined || cited.length === 0) {
    return lintWith(sha === undefined ? null : new Map());
  }

  const [entries, differing] = await Promise.all([
    gitPaths(
      deps,
      repositoryRoot,
      ["ls-tree", "-r", "--name-only", "-z", sha],
      readOnlyEnv()
    ),
    diffPaths(deps, repositoryRoot, { from: sha }),
  ]);

  const tree = new Set(entries);
  const changed = new Set(differing);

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

// SECTION: Plan repair

/** Rewrites a plan in place with the one safe normalization, the Task Map title sync; `locked` names why an approved or reviewed plan must not move. */
export const fixPlan = (file: string, locked: () => string | undefined) => {
  if (artifactKind(file) !== "plan") {
    refuse("--fix applies to a .plan.md artifact");
  }

  const { source, fixed } = syncTaskMapTitles(readArtifact(file));
  const parsed = parsePlan(source);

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

    writeAtomic(fs.realpathSync(file), source);
  }

  return fixed;
};
