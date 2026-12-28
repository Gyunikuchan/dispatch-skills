import path from "node:path";

import { readRegularFile } from "../lib/node-fs-ext.ts";
import { inheritsModelEffort } from "../lib/platform-registry.ts";
import { ToolError } from "../lib/tool-error.ts";
import { sessionMapOf } from "./artifacts.ts";
import {
  dispatchRulesFor,
  nextBriefPath,
  publishBrief,
  renderBriefTemplate,
  resolveHost,
} from "./brief-shared.ts";
import { incrementKeyPrefix } from "./domain/ids.ts";
import {
  latestDesignApproval,
  planApprovalSkipped,
  recordedLevel,
} from "./gates.ts";
import type { HandlerContext } from "./handler.ts";
import { phasesOf } from "./host-config.ts";
import { admitIncrement, designGates } from "./increments.ts";
import { foldLedger } from "./ledger.ts";
import { present, textValue } from "./narrow.ts";
import { rowsOf } from "./records.ts";

const incrementBriefSource = (ctx: HandlerContext, id: string) => {
  const { repositoryRoot } = ctx.manifest;
  const fold = foldLedger(ctx.session);

  const gates = designGates(
    fold,
    repositoryRoot,
    phasesOf(ctx.config)["plan-review"]
  );

  const { bound, hashes, parsed } = gates;
  const designFile = bound?.design;

  if (
    bound === undefined ||
    designFile === undefined ||
    typeof hashes.spec !== "string" ||
    parsed === null ||
    !parsed.ok
  ) {
    throw new ToolError(
      "invalid-input",
      "The design session needs a readable bound spec and a design without blocking defects"
    );
  }

  const {
    row,
    board,
    own: seeded,
  } = admitIncrement(
    { fold, repositoryRoot, gates },
    id,
    {
      unapproved: "The design session holds no current design approval",
      unknown: { reason: "invalid-input", design: "the bound design" },
    },
    () => {
      const seed = rowsOf(fold, "increment", "seeded").findLast(
        (item) => item.data.increment === id
      );

      if (seed === undefined) {
        throw new ToolError(
          "increment-not-seeded",
          `${id} has no seeded session; run session seed-increment first`
        );
      }

      return seed;
    }
  );

  return {
    fold,
    specFile: bound.spec,
    designFile,
    row,
    seeded,
    completed: board.inState("completed"),
    hashes,
  };
};

type IncrementBriefSource = ReturnType<typeof incrementBriefSource>;

const designContextMaps = (
  ctx: HandlerContext,
  { specFile, designFile }: IncrementBriefSource
) => {
  const maps = [specFile, designFile].flatMap((file) => {
    const map = sessionMapOf(ctx.session, file);

    return readRegularFile(map) === null ? [] : [`\`${map}\``];
  });

  return maps.join(", ") || "none";
};

const priorIncrements = (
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
      const { commit, plan } = done.data;
      const file = path.resolve(repositoryRoot, plan);

      if (readRegularFile(file) === null) {
        throw new ToolError(
          "invalid-input",
          `The plan ${file} of ${other} is unreadable`
        );
      }

      lines.push(`\`${file}\` at ${commit.slice(0, 12)} (${other})`);
    }
  }

  return lines.join(", ") || "none";
};

const launchAuthority = (approvalRequired: boolean, optIn: boolean) => {
  if (!approvalRequired) {
    return "plan approval is not required, so after a clean plan checkpoint (no lint findings, settled review, no deviation request) continue without waiting";
  }

  return optIn
    ? "the parent appends your plan approval under the all-increments opt-in"
    : "your plan returns to the user for approval";
};

// oxlint-disable-next-line eslint/require-await -- handler signature requires async; this brief builds synchronously.
export const renderOrchestratorBrief = async (ctx: HandlerContext) => {
  const id = present(ctx.values.increment, "--increment");

  const parentModelEffort =
    ctx.values["parent-model-effort"] ??
    (inheritsModelEffort(ctx.host ?? "") ? "inherited" : undefined);

  if (parentModelEffort === undefined) {
    throw new ToolError(
      "invalid-input",
      "--parent-model-effort needs a non-blank value"
    );
  }

  const source = incrementBriefSource(ctx, id);
  const { fold, specFile, designFile, row, seeded, hashes } = source;
  const { repositoryRoot } = ctx.manifest;
  const prior = priorIncrements(source, id, repositoryRoot);
  const resolved = resolveHost(ctx);
  const level = recordedLevel(fold);

  const optIn = latestDesignApproval(fold)?.data.allIncrements === true;

  const facts = [
    `  - Summary: ${row.summary}`,
    `  - Paths: ${row.paths.join(", ")}`,
    `  - Design revision: ${textValue(hashes.design)}`,
    `  - Inherited requirements: ${row.requirements.join(", ") || "none"}`,
    `  - Design context maps: ${designContextMaps(ctx, source)}`,
    ...(row.behaviour.length > 0
      ? [`  - Behaviour: ${row.behaviour.join(" ")}`]
      : []),
    ...Object.entries(row.contract).map(
      ([field, value]) => `  - ${field}: ${value}`
    ),
    ...rowsOf(fold, "note")
      .filter((item) => item.key.startsWith(incrementKeyPrefix(id)))
      .map((item) => `  - Note: ${item.data.text}`),
  ];

  const text = renderBriefTemplate(
    ctx.deps.skillRoot,
    "increment-orchestrator",
    {
      slots: {
        controllerPaths: `\`${repositoryRoot}\` (repository), \`${ctx.deps.skillRoot}\` (controller)`,
        designSession: `\`${ctx.session}\` with \`${path.resolve(repositoryRoot, designFile)}\``,
        specPath: path.resolve(repositoryRoot, specFile),
        incrementSession: `\`${path.resolve(repositoryRoot, seeded.data.sessionDir)}\` (increment \`${id}\`)`,
        level,
        parentModelEffort,
        priorIncrements: prior,
        launchAuthority: `Level ${level}: ${launchAuthority(
          !planApprovalSkipped(fold, phasesOf(ctx.config)["plan-review"]),
          optIn
        )}.`,
        incrementFacts: facts.join("\n"),
        dispatchRules: dispatchRulesFor(ctx, "child-orchestrator", resolved),
      },
    }
  );

  return publishBrief(ctx, {
    file: nextBriefPath(ctx.session, "orchestrator"),
    title: "orchestrator brief",
    role: "child-orchestrator",
    text,
    resolved,
  });
};
