import fs from "node:fs";
import path from "node:path";

import { isRecord } from "../lib/config.ts";
import { sha256 } from "../lib/integrity.ts";
import { nodeLinkFs } from "../lib/node-fs-ext.ts";
import { artifactHash, artifactKind, readArtifact } from "./artifacts.ts";
import { lintCitations } from "./domain/citations.ts";
import type { CitationDefect } from "./domain/citations.ts";
import { lintContextMap } from "./domain/context.ts";
import { defined } from "./domain/defined.ts";
import {
  detailField,
  incrementRequirements,
  parseDesign,
  parseIncrementGraph,
  validateApproachRequirements,
} from "./domain/design.ts";
import { sectionRanges, structuralLines } from "./domain/markdown-structure.ts";
import type { StructuralLine } from "./domain/markdown-structure.ts";
import { validateDesignTraceability } from "./domain/plan-graph.ts";
import type { DesignBinding } from "./domain/plan-graph.ts";
import { splitTaskMapRow, TASK_HEADING } from "./domain/plan-lint.ts";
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
import { isEvidencePath, parseClaimDocument } from "./records.ts";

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

const plain = (value: string) => value.replaceAll("`", "").trim();

/** Rebuilds the plan binding from the governing design; `behaviour` holds the increment's visible bullets and `contract` its Rollback boundary. */
const designBinding = (
  designPath: string,
  designSource: string,
  design: ParsedDesign,
  increment: string
): DesignBinding => {
  const rollback = plain(
    detailField(design.details[increment], "Rollback boundary")
  );

  return {
    path: designPath,
    revision: artifactHash("design", designSource),
    increment,
    behaviour: (
      design.increments.find((row) => row.id === increment)?.behaviour ?? []
    )
      .map(plain)
      .filter(Boolean),
    contract: rollback === "" ? {} : { "Rollback boundary": rollback },
  };
};

/** The design row and scoped REQs of one increment; `problem` finishes "Governing design <path> ...". Plan lint and the verification scope share it. */
export const resolveIncrement = (designText: string, increment: string) => {
  const design = parseDesign(designText);

  const row = design.ok
    ? design.design.increments.find((entry) => entry.id === increment)
    : undefined;

  if (!design.ok || !row) {
    return {
      problem: design.ok
        ? `has no increment ${increment}`
        : "has blocking defects",
    };
  }

  return {
    design: design.design,
    row,
    reqs: incrementRequirements(design.design, increment),
  };
};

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

// SECTION: Claims files

const refuse = (message: string): never => {
  throw new ToolError(1, "invalid-input", message);
};

const HTTPS_LINK = /^https:\/\//iu;

/** A `claims*.json` basename selects the claims branch; artifacts keep their own suffixes. */
export const isClaimsTarget = (file: string) => {
  const name = path.basename(file);

  return (
    name.startsWith("claims") &&
    artifactKind(name) === null &&
    !name.endsWith(".context.md")
  );
};

/** Mirrors the ledger's evidence check (an existing session-contained regular file) without importing the ledger. */
const sessionContainsFile = (realSession: string, relative: string) => {
  if (!safeRepoPath(relative) || relative !== path.posix.normalize(relative)) {
    return false;
  }

  try {
    const real = fs.realpathSync(path.resolve(realSession, relative));

    return within(realSession, real) && fs.statSync(real).isFile();
  } catch {
    return false;
  }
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
            id: typeof id === "string" && id.trim() !== "" ? id : "(no id)",
            evidence: evidence.filter(isEvidencePath),
          },
        ]
      : [];
  });
};

/** Read-only claims-file check: the parse gaps and the missing or escaping evidence files, all named in one refusal. */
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

  const relative = path.relative(realSession, real).split(path.sep).join("/");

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
      if (!HTTPS_LINK.test(item) && !sessionContainsFile(realSession, item)) {
        gaps.push(
          `${relative} row ${index} id ${id} field evidence: ${item} is not an existing file in the session`
        );
      }
    }
  }

  if (gaps.length > 0) {
    refuse(gaps.join("; "));
  }

  return { hash: `sha256:${sha256(bytes)}`, rows: rows.length, cycle };
};

// SECTION: Plan fixes

/** `[start, end)` offsets of each cell of a table row; an escaped pipe stays inside its cell, as `splitTaskMapRow` reads it. */
const cellSpans = (row: string) => {
  const spans: [number, number][] = [];
  let start = row.indexOf("|") + 1;

  for (let index = start; index < row.length; index += 1) {
    if (row[index] !== "|") {
      continue;
    }

    let slashes = 0;

    for (let back = index - 1; back >= start && row[back] === "\\"; back -= 1) {
      slashes += 1;
    }

    if (slashes % 2 === 0) {
      spans.push([start, index]);
      start = index + 1;
    }
  }

  return spans;
};

const taskHeadingTitles = (lines: readonly StructuralLine[]) => {
  const [changes] = sectionRanges(lines, "## Proposed Changes");
  const titles = new Map<string, string>();

  for (const entry of lines.slice(changes?.start ?? 0, changes?.end ?? 0)) {
    const match = TASK_HEADING.exec(entry.text);

    if (match?.[1] !== undefined && match[2] !== undefined) {
      titles.set(match[1], match[2]);
    }
  }

  return titles;
};

/** The Task Map data rows: the section minus blank lines, its header and its delimiter. */
const taskMapRows = (lines: readonly StructuralLine[]) => {
  const [map] = sectionRanges(lines, "## Task Map");

  return lines
    .slice((map?.start ?? -1) + 1, map?.end ?? 0)
    .filter((entry) => entry.text.trim() !== "")
    .slice(2);
};

/** Replaces the Task Map title of each row with its `### T<n> — <title>` heading's title; other cells keep their bytes. */
const syncTaskMapTitles = (parts: string[]) => {
  const lines = structuralLines(parts.join(""));
  const titles = taskHeadingTitles(lines);
  const fixed: string[] = [];

  for (const entry of taskMapRows(lines)) {
    const cells = splitTaskMapRow(entry.text) ?? [];
    const [rawId = "", current] = cells;
    const id = rawId.replaceAll(/^`|`$/gu, "").trim().toUpperCase();
    const heading = titles.get(id);
    const [, span] = cellSpans(entry.original);

    // NOTE: a row whose raw line differs from its structural text (inline comment) stays untouched; the parse refusal then names it.
    if (
      heading === undefined ||
      span === undefined ||
      current === heading ||
      entry.original !== entry.text
    ) {
      continue;
    }

    const original = defined(parts[entry.line - 1]);
    const [from, to] = span;
    const title = heading.replaceAll("|", "\\|");
    parts[entry.line - 1] =
      `${original.slice(0, from)} ${title} ${original.slice(to)}`;
    fixed.push(`Task Map ${id} title "${current}" -> "${heading}"`);
  }

  return fixed;
};

/** Drops each direct Automated Tests entry that a criterion `Check:` repeats; keeps the section when that would empty it. */
const dropRepeatedAutomated = (parts: string[], plan: ParsedPlan) => {
  const lines = structuralLines(parts.join(""));

  const verifies = new Set(
    plan.criteria.flatMap((criterion) =>
      criterion.verify.map((item) => item.command)
    )
  );

  const [range] = sectionRanges(lines, "## Verification Plan");

  const start = lines.findIndex(
    (entry, index) =>
      range !== undefined &&
      index > range.start &&
      index < range.end &&
      entry.text.trimEnd() === "### Automated Tests"
  );

  const end = lines.findIndex(
    (entry, index) => index > start && /^#{2,3}\s+/u.test(entry.text)
  );

  const repeated = lines
    .slice(start + 1, end === -1 ? lines.length : end)
    .flatMap((entry) => {
      const command = /^-\s+`(?<cap1>[^`]+)`\s*$/u
        .exec(entry.text)?.[1]
        ?.trim();

      return command !== undefined && verifies.has(command)
        ? [{ line: entry.line, command }]
        : [];
    });

  if (
    start === -1 ||
    (repeated.length === plan.verification.automated.length &&
      plan.verification.none === null)
  ) {
    return [];
  }

  for (const { line } of repeated) {
    parts[line - 1] = "";
  }

  return repeated.map(
    ({ command }) =>
      `Automated Tests entry \`${command}\` removed; a criterion Check repeats it`
  );
};

/** Rewrites a plan in place with the two safe normalizations; `locked` names why an approved or reviewed plan must not move. */
export const fixPlan = (file: string, locked: () => string | undefined) => {
  if (artifactKind(file) !== "plan") {
    refuse("--fix applies to a .plan.md artifact");
  }

  const source = readArtifact(path.dirname(file), path.basename(file));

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

    nodeLinkFs.writeAtomic(fs.realpathSync(file), parts.join(""));
  }

  return fixed;
};
