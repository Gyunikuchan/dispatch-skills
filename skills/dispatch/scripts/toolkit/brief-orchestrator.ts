import fs from "node:fs";
import path from "node:path";

import {
  dispatchRulesFor,
  prepareBriefDirectory,
  resolveHost,
  warningCount,
  writeBrief,
  templatesDir,
} from "./brief-shared.ts";
import { incrementRequirements } from "./domain/design.ts";
import { incrementKeyPrefix } from "./domain/ids.ts";
import {
  latestDesignApproval,
  planApprovalSkipped,
  recordedLevel,
} from "./gates.ts";
import type { HandlerContext } from "./handler.ts";
import { designGates, incrementBoard } from "./increments.ts";
import { foldLedger } from "./ledger.ts";
import { textValue } from "./narrow.ts";
import { capSummary, summaryWithItems, ToolError } from "./output.ts";
import { rowsOf } from "./records.ts";
import { nextBriefPath, renderTemplate } from "./template-blocks.ts";

/** Hosts whose child orchestrator inherits the parent's model and effort, so the brief needs no `--parent-model-effort`. */
export const INHERITS_MODEL_EFFORT: ReadonlySet<string> = new Set(["claude"]);

const flagText = (ctx: HandlerContext, flag: string) => {
  const value = ctx.values[flag];

  if (typeof value !== "string" || !value.trim()) {
    throw new ToolError(
      1,
      "invalid-input",
      `--${flag} needs a non-blank value`
    );
  }

  return value;
};

const isReadableFile = (file: string) => {
  try {
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
};

/** The design session's gates for `brief orchestrator`: the bound design, its current approval, the seeded record of `id` and a clash-free launch, or a refusal. */
const incrementBriefSource = (ctx: HandlerContext, id: string) => {
  const { repositoryRoot } = ctx.manifest;
  const fold = foldLedger(ctx.session);

  const { bound, hashes, parsed, approved } = designGates(
    fold,
    repositoryRoot,
    ctx.phases["plan-review"]
  );

  const designFile = bound?.design;

  if (
    bound === undefined ||
    designFile === undefined ||
    typeof hashes.spec !== "string" ||
    parsed === null ||
    !parsed.ok
  ) {
    throw new ToolError(
      1,
      "invalid-input",
      "The design session needs a readable bound spec and a design without blocking defects"
    );
  }

  const { design } = parsed;

  if (!approved) {
    throw new ToolError(
      1,
      "design-approval-pending",
      "The design session holds no current design approval"
    );
  }

  const row = design.increments.find((item) => item.id === id);

  if (row === undefined) {
    throw new ToolError(
      1,
      "invalid-input",
      `${id} is not an increment of the bound design`
    );
  }

  const seeded = rowsOf(fold, "increment", "seeded").findLast(
    (item) => item.data.increment === id
  );

  if (seeded === undefined) {
    throw new ToolError(
      1,
      "increment-not-seeded",
      `${id} has no seeded session; run session seed-increment first`
    );
  }

  const board = incrementBoard(design, fold, repositoryRoot);
  board.refuseClash(id);

  return {
    fold,
    specFile: bound.spec,
    designFile,
    design,
    row,
    seeded,
    completed: board.inState("completed"),
    hashes,
  };
};

type IncrementBriefSource = ReturnType<typeof incrementBriefSource>;

/** The context maps of the bound spec and design that exist in the design session, as brief text. */
const designContextMaps = (
  ctx: HandlerContext,
  { specFile, designFile }: IncrementBriefSource
) => {
  const maps = [specFile, designFile].flatMap((file) => {
    const map = path.join(
      ctx.session,
      path.basename(file).replace(/\.md$/u, ".context.md")
    );

    return isReadableFile(map) ? [`\`${map}\``] : [];
  });

  return maps.join(", ") || "none";
};

/** The walkthrough of each other completed increment, as brief text; an unreadable file refuses. */
const priorWalkthroughs = (
  { fold, completed }: IncrementBriefSource,
  id: string,
  repositoryRoot: string
) => {
  const lines: string[] = [];

  for (const other of completed) {
    const done =
      other === id
        ? undefined
        : rowsOf(fold, "increment", "completed").findLast(
            (row) => row.data.increment === other
          );

    if (done !== undefined) {
      const file = path.resolve(repositoryRoot, done.data.walkthrough);

      if (!isReadableFile(file)) {
        throw new ToolError(
          1,
          "invalid-input",
          `The walkthrough ${file} of ${other} is unreadable`
        );
      }

      lines.push(`\`${file}\` (${other})`);
    }
  }

  return lines.join(", ") || "none";
};

/** What the child does at its plan checkpoint: the level's `plan-review` targets decide whether an approval pause exists, and the all-increments opt-in decides who ends it. */
const launchAuthority = (approvalRequired: boolean, optIn: boolean) => {
  if (!approvalRequired) {
    return "plan approval is not required, so after a clean plan checkpoint (no lint findings, settled review, no deviation request) continue without waiting";
  }

  return optIn
    ? "the parent appends your plan approval under the all-increments opt-in"
    : "your plan returns to the user for approval";
};

/** `brief orchestrator --increment`: every value derives from the design session's ledger and bound design, so a refusal writes nothing. */
// oxlint-disable-next-line eslint/require-await -- handler signature requires async; this brief builds synchronously.
export const renderOrchestratorBrief = async (ctx: HandlerContext) => {
  if (ctx.args.length > 0) {
    throw new ToolError(
      1,
      "invalid-input",
      "brief orchestrator takes no values; pass --increment, and --parent-model-effort where the host does not inherit it"
    );
  }

  const id = flagText(ctx, "increment");

  const parentModelEffort =
    ctx.values["parent-model-effort"] === undefined &&
    INHERITS_MODEL_EFFORT.has(ctx.deps.orchestrator?.platform ?? "")
      ? "inherited"
      : flagText(ctx, "parent-model-effort");

  const source = incrementBriefSource(ctx, id);
  const { fold, specFile, designFile, design, row, seeded, hashes } = source;
  const { repositoryRoot } = ctx.manifest;
  const walkthroughs = priorWalkthroughs(source, id, repositoryRoot);
  const resolved = resolveHost(ctx);
  const templates = templatesDir(ctx.deps.skillRoot);
  const level = recordedLevel(fold);

  const optIn = latestDesignApproval(fold)?.data.allIncrements === true;

  const facts = [
    `- Summary: ${row.summary}`,
    `- Paths: ${row.paths.join(", ")}`,
    `- Design revision: ${textValue(hashes.design)}`,
    `- Inherited requirements: ${incrementRequirements(design, id).join(", ") || "none"}`,
    `- Design context maps: ${designContextMaps(ctx, source)}`,
    ...(row.behaviour.length > 0
      ? [`- Behaviour: ${row.behaviour.join(" ")}`]
      : []),
    ...Object.entries(design.details[id] ?? {}).map(
      ([field, value]) => `- ${field}: ${value}`
    ),
    ...rowsOf(fold, "note")
      .filter((item) => item.key.startsWith(incrementKeyPrefix(id)))
      .map((item) => `- Note: ${item.data.text}`),
  ];

  const text = renderTemplate(
    "orchestrator",
    fs.readFileSync(
      path.join(templates, "increment-orchestrator-brief.md"),
      "utf-8"
    ),
    {
      slots: {
        controllerPaths: `\`${repositoryRoot}\` (repository), \`${ctx.deps.skillRoot}\` (controller)`,
        designSession: `\`${ctx.session}\` with \`${path.resolve(repositoryRoot, designFile)}\``,
        specPath: path.resolve(repositoryRoot, specFile),
        incrementSession: `\`${path.resolve(repositoryRoot, seeded.data.sessionDir)}\` (increment \`${id}\`)`,
        level,
        parentModelEffort,
        priorWalkthroughs: walkthroughs,
        launchAuthority: `Level ${level}: ${launchAuthority(
          !planApprovalSkipped(fold, ctx.phases["plan-review"]),
          optIn
        )}.`,
        incrementFacts: facts.join("\n"),
        dispatchRules: dispatchRulesFor(ctx, "child-orchestrator", resolved),
      },
    }
  );

  const directory = prepareBriefDirectory(ctx.session);
  const file = nextBriefPath(directory, "orchestrator");
  writeBrief(ctx, file, "child-orchestrator", text);
  const size = Buffer.byteLength(text);
  const { warnings } = resolved;

  return {
    ok: true,
    exit: 0,
    value: {
      briefPath: file,
      bytes: size,
      ...(warnings.length > 0 && { warnings }),
    },
    summary: capSummary(
      summaryWithItems(
        `orchestrator brief written to ${file} (${size} bytes)${warningCount(warnings)}`,
        warnings
      )
    ),
  };
};
