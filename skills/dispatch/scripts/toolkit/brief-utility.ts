import fs from "node:fs";
import path from "node:path";

import { isNonBlank } from "../lib/json.ts";
import {
  briefQuality,
  cliPathFor,
  dispatchRulesFor,
  frictionRequest,
  publishBrief,
  readingBudget,
  renderBriefTemplate,
  resolveHost,
  templatesDir,
  RESEARCH_REPLY_LIMIT,
} from "./brief-shared.ts";
import { readBriefValues, TEXT } from "./brief-values.ts";
import { DEFAULT_MAP_BUDGET, MAP_HARD_LIMIT } from "./domain/context.ts";
import type { HandlerContext } from "./handler.ts";

/** Which explorer render a values object selects: `outputPath` selects a map, and a `.spec.context.md` map has no spec to scope against. */
const explorerRender = (values: { outputPath?: string }) =>
  ({
    kind:
      values.outputPath !== undefined && values.outputPath !== ""
        ? "map"
        : "research",
    preSpec: values.outputPath?.endsWith(".spec.context.md") ?? false,
  }) as const;

const explorerBlocks = (
  render: ReturnType<typeof explorerRender>,
  solo: boolean
) =>
  [
    [String.raw`kind:\s*map`, render.kind === "map"],
    [String.raw`kind:\s*research`, render.kind === "research"],
    [String.raw`phase:\s*scope`, !render.preSpec],
    ["nesting", !solo],
    ["solo", solo],
  ] as const;

const QUESTIONS = {
  accepts:
    "a non-blank string or a non-empty array of non-blank strings is required",
  read: (value: unknown) =>
    Array.isArray(value) && value.length > 0 && value.every(isNonBlank)
      ? value.join("\n")
      : TEXT.read(value),
};

const EXPLORER_FIELDS = [
  { flag: "objective", key: "objective" },
  { flag: "questions", key: "questions", form: QUESTIONS },
  { flag: "output-path", key: "outputPath", optional: true },
] as const;

// oxlint-disable-next-line eslint/require-await -- handler signature requires async; this brief builds synchronously.
export const renderExplorerBrief = async (ctx: HandlerContext) => {
  const values = readBriefValues(ctx, "explorer values", EXPLORER_FIELDS);

  const render = explorerRender(values);
  const { kind } = render;
  const solo = ctx.values["solo"] === true;

  const resolved = resolveHost(ctx);
  const entry = resolved.utility;

  const contextLimit = entry ? entry.contextLimit : null;

  const budget = entry
    ? `${readingBudget(entry.contextLimit)} of file and command output`
    : "utility entry not configured; the orchestrator reports a blocker";

  const slots = {
    objective: values.objective,
    questions: values.questions,
    budget,
    dispatchRules: solo ? "" : dispatchRulesFor(ctx, "explorer", resolved),
    friction: frictionRequest(ctx, "\n- "),
    quality: briefQuality(ctx.deps.skillRoot, "explorer"),
    ...(values.outputPath !== undefined && values.outputPath !== ""
      ? {
          outputPath: values.outputPath,
          cliPath: cliPathFor(ctx.deps.skillRoot),
          session: ctx.session,
          mapBudget: DEFAULT_MAP_BUDGET.toLocaleString("en-US"),
          mapHardLimit: MAP_HARD_LIMIT.toLocaleString("en-US"),
          contextMapTemplate: fs.readFileSync(
            path.join(templatesDir(ctx.deps.skillRoot), "context-map.md"),
            "utf-8"
          ),
        }
      : {
          replyLimit: RESEARCH_REPLY_LIMIT.toLocaleString("en-US"),
        }),
  };

  const text = renderBriefTemplate(ctx.deps.skillRoot, "explorer", {
    blocks: explorerBlocks(render, solo),
    slots,
  });

  return publishBrief(ctx, {
    kind: "explorer",
    role: "explorer",
    text,
    resolved,
    launch: resolved.launch,
    details: { kind, contextLimit },
  });
};
