import fs from "node:fs";
import path from "node:path";

import { sha256 } from "../lib/integrity.ts";
import { artifactHash, artifactKind, readArtifact } from "./artifacts.ts";
import { lintCitations } from "./domain/citations.ts";
import type { CitationDefect } from "./domain/citations.ts";
import { lintContextMap } from "./domain/context.ts";
import {
  detailField,
  incrementRequirements,
  parseDesign,
  parseIncrementGraph,
  validateApproachRequirements,
} from "./domain/design.ts";
import { structuralLines } from "./domain/markdown-structure.ts";
import { validateDesignTraceability } from "./domain/plan-graph.ts";
import type { DesignBinding } from "./domain/plan-graph.ts";
import {
  lint as lintDefect,
  outsideIncrementWarnings,
  parentPin,
  parsePlan,
  validateSpecTraceability,
} from "./domain/plan.ts";
import { parseSpec } from "./domain/spec.ts";
import type { LintDefect, ParsedDesign, ParsedPlan } from "./domain/types.ts";
import { present } from "./narrow.ts";
import { ToolError } from "./output.ts";

interface BindRecord {
  readonly data: { readonly spec?: unknown; readonly design?: unknown };
}

interface LintArtifactOptions {
  repositoryRoot?: string;
  /** `foldLedger(session)`; supplies the latest `bind` record when `bind` is omitted. */
  fold?: {
    readonly records: readonly (BindRecord & { readonly kind: string })[];
  };
  /** The latest `bind` record: governing paths it names resolve first and block when unreadable. */
  bind?: BindRecord;
}

export const safeRepoPath = (value: string) => {
  if (
    !value ||
    value.includes("\\") ||
    value.includes("\0") ||
    path.isAbsolute(value) ||
    path.win32.isAbsolute(value) ||
    /^[A-Za-z]:/u.test(value)
  ) {
    return false;
  }

  const normalized = path.posix.normalize(value);

  return (
    normalized !== "." &&
    normalized !== ".." &&
    !normalized.startsWith("../") &&
    !path.posix.isAbsolute(normalized)
  );
};

export const within = (root: string, candidate: string) => {
  const relative = path.relative(root, candidate);

  return (
    relative === "" ||
    (relative !== ".." &&
      !relative.startsWith(`..${path.sep}`) &&
      !path.isAbsolute(relative))
  );
};

/** Reads only repository files whose resolved path remains inside the session's repository root. */
export const repositoryReader = (repositoryRoot: string) => {
  const root = path.resolve(repositoryRoot);
  let realRoot: string;

  try {
    realRoot = fs.realpathSync(root);
  } catch {
    return () => null;
  }

  return (relativePath: string) => {
    if (!safeRepoPath(relativePath)) {
      return null;
    }

    const candidate = path.resolve(root, relativePath);

    if (!within(root, candidate)) {
      return null;
    }

    try {
      const real = fs.realpathSync(candidate);

      if (!within(realRoot, real) || !fs.statSync(real).isFile()) {
        return null;
      }

      return fs.readFileSync(real, "utf-8");
    } catch {
      return null;
    }
  };
};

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

/** Traceability findings against a usable governing artifact always block. */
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
  const severity = governing.bound ? "defect" : "warning";

  (governing.bound ? found.errors : found.warnings).push({
    code,
    severity,
    line: null,
    message,
  });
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

  if (parsed.ok && "spec" in parsed) {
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

/** Rebuilds the plan binding from the governing design; `contract` is the increment's inherited Outcome and Rollback boundary. */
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
    ["Outcome", "Rollback boundary"].flatMap((field) => {
      const value = detailField(design.details[increment], field)
        .replaceAll("`", "")
        .trim();

      return value === "" ? [] : [[field, value]];
    })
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
  const design = parseDesign(governing.text);

  const row = design.ok
    ? design.design.increments.find((entry) => entry.id === pin.increment)
    : undefined;

  if (!design.ok || !row) {
    unusable(
      found,
      governing,
      "design-traceability",
      `Governing design ${designPath} ${design.ok ? `has no increment ${pin.increment}` : "has blocking defects"}; traceability is unchecked.`
    );

    return;
  }

  const scoped = incrementRequirements(design.design, pin.increment);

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
    design.design,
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
    const reqIds = specRequirementIds(resolveGoverning("spec", context), found);

    if (reqIds) {
      block(found, validateApproachRequirements(result.design, reqIds));
    }
  } else if ("plan" in result) {
    planFindings(result.plan, source, repositoryRoot, context);
  }

  return found;
};

export const lintArtifact = (
  file: string,
  options: LintArtifactOptions = {}
) => {
  const isContext = file.endsWith(".context.md");
  const kind = artifactKind(file);

  if (!isContext && !kind) {
    throw new ToolError(
      1,
      "invalid-input",
      "artifact must end in .spec.md, .plan.md, .design.md or .context.md"
    );
  }

  const source = readArtifact(path.dirname(file), path.basename(file));

  if (source === null) {
    throw new ToolError(
      1,
      "invalid-input",
      `artifact is missing or unreadable: ${file}`
    );
  }

  if (isContext) {
    if (options.repositoryRoot === undefined || options.repositoryRoot === "") {
      throw new ToolError(
        1,
        "invalid-input",
        "context lint requires the session repository root"
      );
    }

    const result = lintContextMap(source, {
      readRepoFile: repositoryReader(options.repositoryRoot),
    });

    const hash = `sha256:${sha256(source)}`;

    return {
      kind: "context" as const,
      hash,
      errors: result.defects,
      warnings: result.warnings,
    };
  }

  let result: ParseResult;

  if (kind === "plan") {
    result = parsePlan(source);
  } else if (kind === "design") {
    result = parseDesign(source);
  } else {
    result = parseSpec(source);
  }

  const hash = artifactHash(present(kind, "the artifact kind"), source);
  const { repositoryRoot } = options;
  const hasRoot = repositoryRoot !== undefined && repositoryRoot !== "";

  const citationErrors: CitationDefect[] =
    (kind === "plan" || kind === "design") && hasRoot
      ? lintCitations(source, kind, repositoryReader(repositoryRoot))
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
