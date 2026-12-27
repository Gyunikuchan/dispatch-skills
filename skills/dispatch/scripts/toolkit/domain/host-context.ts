import type { ContextCause, ContextMessage } from "../../lib/usage/store.ts";
import { COMPONENTS } from "./components.ts";
import { isToolAction } from "./tool-actions.ts";

type ContextGroup =
  | "dispatch-rules"
  | "toolkit-results"
  | "other-tool-results"
  | "agent-replies"
  | "user-messages"
  | "mixed-or-unknown"
  | "own-output";

export interface ContextRow {
  group: ContextGroup;
  /** A toolkit action or a shipped rule file; absent when the tokens name no single one. */
  name?: string | undefined;
  tokens: number;
  calls: number;
  /** What later messages read again from the cache; an estimate. */
  rereadTokens: number;
}

export interface ContextSources {
  rows: ContextRow[];
  /** Cache writes of context that the session already held. */
  rewritten: number;
  /** Messages of the window; the counts below are over them. */
  turns: number;
  /** Prompt tokens of one turn. */
  averageContext: number;
  largestContext: number;
  compactions: number;
  /** Turns that called a tool, and those of them that made one call. */
  toolTurns: number;
  singleCallTurns: number;
}

type Label = Pick<ContextRow, "group" | "name">;

const OTHER_TOOL = "other tools";

// A Map, so a tool called `constructor` finds no label.
const TOOL_LABELS: ReadonlyMap<string, string> = new Map(
  Object.entries({
    shell: [
      "Bash",
      "PowerShell",
      "BashOutput",
      "KillShell",
      "Monitor",
      "TaskOutput",
      "TaskStop",
    ],
    "file reads": ["Read", "NotebookRead"],
    "file edits": ["Edit", "MultiEdit", "Write", "NotebookEdit"],
    searches: ["Grep", "Glob", "LS", "ToolSearch"],
    web: ["WebFetch", "WebSearch"],
    skills: ["Skill"],
    "task tracking": [
      "TodoWrite",
      "TaskCreate",
      "TaskGet",
      "TaskList",
      "TaskUpdate",
    ],
    "user questions": ["AskUserQuestion"],
  }).flatMap(([label, tools]) => tools.map((tool) => [tool, label] as const))
);

/** The only names that a row of another tool's results carries. */
export const TOOL_LABEL_NAMES: ReadonlySet<string> = new Set([
  ...TOOL_LABELS.values(),
  OTHER_TOOL,
]);

const otherLabel = ({ kind, tool = "" }: ContextCause): Label => ({
  group: KIND_GROUPS[kind],
  ...(kind === "tool-result" && {
    name: TOOL_LABELS.get(tool) ?? OTHER_TOOL,
  }),
});

const DISPATCH_SKILL = /(?:^|:)dispatch(?:-[a-z]+)*$/u;

const TOOLKIT_CALL =
  /dispatch\.ts["']?\s+(?<tool>[a-z][a-z-]*)\s+(?<action>[a-z][a-z-]*)/u;

// A shipped rule file below a skill folder of Dispatch or a captured controller folder, with `/` separators.
const RULE_FILE =
  /(?:^|[\s"'=/])(?:dispatch(?:-[a-z]+)*|controller\/[0-9a-f]{40,64})\/(?<file>references\/[\w./-]+?\.md|SKILL\.md)(?![\w-])/u;

const KIND_GROUPS: Readonly<Record<ContextCause["kind"], ContextGroup>> = {
  "tool-result": "other-tool-results",
  "agent-reply": "agent-replies",
  "user-message": "user-messages",
  other: "mixed-or-unknown",
};

/** What a cause brought in from Dispatch. Its texts can hold user text, so a name is only one that Dispatch ships. */
const dispatchLabel = ({
  skill = "",
  target = "",
}: ContextCause): Label | undefined => {
  if (DISPATCH_SKILL.test(skill)) {
    return { group: "dispatch-rules", name: "SKILL.md" };
  }

  const call = TOOLKIT_CALL.exec(target)?.groups;

  if (call) {
    const name = `${call["tool"]} ${call["action"]}`;

    return isToolAction(name) ? { group: "toolkit-results", name } : undefined;
  }

  const file = RULE_FILE.exec(target.replaceAll("\\", "/"))?.groups?.["file"];

  return file !== undefined && COMPONENTS.has(file)
    ? { group: "dispatch-rules", name: file }
    : undefined;
};

/** One share per row that the causes of a message name. */
const sharesOf = (causes: readonly ContextCause[]) => {
  const shares = new Map<string, Label & { textLength: number }>();

  for (const cause of causes) {
    const label = dispatchLabel(cause) ?? otherLabel(cause);
    const key = JSON.stringify([label.group, label.name]);
    const share = shares.get(key) ?? { ...label, textLength: 0 };
    share.textLength += cause.textLength;
    shares.set(key, share);
  }

  return [...shares.values()];
};

/** Hands out whole tokens in proportion to the weights; rounding the running total keeps their sum exact. */
const apportion = <T>(
  tokens: number,
  items: readonly T[],
  weightOf: (item: T) => number,
  give: (item: T, share: number) => void
) => {
  const total = items.reduce((sum, item) => sum + weightOf(item), 0);
  let weight = 0;
  let given = 0;

  for (const item of items) {
    weight += weightOf(item);
    const upTo = total === 0 ? 0 : Math.round((tokens * weight) / total);
    give(item, upTo - given);
    given = upTo;
  }
};

/** Splits the context that the messages in the window wrote by what brought it in, and counts how often each part was read again. */
export const contextSources = (
  messages: readonly ContextMessage[],
  { startMs, endMs }: { startMs: number; endMs: number },
  /** A message that another run counts: it sizes the growth of the next one and is nothing else here. */
  isOwned: (message: ContextMessage) => boolean = () => false
): ContextSources => {
  // `held` are the row's tokens that the context still carries.
  const rows = new Map<string, ContextRow & { held: number }>();
  let rewritten = 0;
  let turns = 0;
  let prompts = 0;
  let largestContext = 0;
  let compactions = 0;
  let toolTurns = 0;
  let singleCallTurns = 0;

  const add = (
    group: ContextGroup,
    name: string | undefined,
    tokens: number
  ) => {
    if (tokens <= 0) {
      return;
    }

    const key = JSON.stringify([group, name]);

    const row = rows.get(key) ?? {
      group,
      ...(name !== undefined && { name }),
      tokens: 0,
      calls: 0,
      rereadTokens: 0,
      held: 0,
    };

    row.tokens += tokens;
    row.held += tokens;
    row.calls += 1;
    rows.set(key, row);
  };

  /** Tokens without a cause are of unknown origin; the others split by text length. */
  const split = (tokens: number, causes: readonly ContextCause[]) => {
    const shares = sharesOf(causes);

    if (shares.every((share) => share.textLength === 0)) {
      add("mixed-or-unknown", undefined, tokens);

      return;
    }

    apportion(
      tokens,
      shares,
      (share) => share.textLength,
      (share, part) => {
        add(share.group, share.name, part);
      }
    );
  };

  const reread = (cacheRead: number) => {
    const held = [...rows.values()];
    const total = held.reduce((sum, row) => sum + row.held, 0);

    // Context from before the window belongs to no row, so the rows take at most what they hold.
    apportion(
      Math.min(total, cacheRead),
      held,
      (row) => row.held,
      (row, part) => {
        row.rereadTokens += part;
      }
    );
  };

  for (const [index, message] of messages.entries()) {
    if (message.compacted) {
      for (const row of rows.values()) {
        row.held = 0;
      }
    }

    if (message.atMs < startMs || message.atMs > endMs || isOwned(message)) {
      continue;
    }

    turns += 1;
    prompts += message.prompt;
    largestContext = Math.max(largestContext, message.prompt);
    compactions += message.compacted ? 1 : 0;
    toolTurns += message.toolCalls > 0 ? 1 : 0;
    singleCallTurns += message.toolCalls === 1 ? 1 : 0;

    const previous = messages[index - 1];

    // An expired cache writes old context again, so only the prompt's growth is new.
    const growth = Math.max(
      0,
      Math.min(message.prompt - (previous?.prompt ?? 0), message.cacheWrite)
    );

    const own = Math.min(growth, message.previousOutput);

    // Before the adds: a message reads what earlier ones brought in.
    reread(message.cacheRead);
    add("own-output", undefined, own);
    split(growth - own, previous ? message.causes : []);
    rewritten += message.cacheWrite - growth;
  }

  return {
    rows: [...rows.values()].map(({ held: _, ...row }) => row),
    rewritten,
    turns,
    averageContext: turns === 0 ? 0 : Math.round(prompts / turns),
    largestContext,
    compactions,
    toolTurns,
    singleCallTurns,
  };
};
