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
}

export interface ContextSources {
  rows: ContextRow[];
  /** Cache writes of context that the session already held. */
  rewritten: number;
}

type Label = Pick<ContextRow, "group" | "name">;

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
    const label = dispatchLabel(cause) ?? { group: KIND_GROUPS[cause.kind] };
    const key = JSON.stringify([label.group, label.name]);
    const share = shares.get(key) ?? { ...label, textLength: 0 };
    share.textLength += cause.textLength;
    shares.set(key, share);
  }

  return [...shares.values()];
};

/** Splits the context that the messages in the window wrote by what brought it in. */
export const contextSources = (
  messages: readonly ContextMessage[],
  { startMs, endMs }: { startMs: number; endMs: number }
): ContextSources => {
  const rows = new Map<string, ContextRow>();
  let rewritten = 0;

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
    };

    row.tokens += tokens;
    row.calls += 1;
    rows.set(key, row);
  };

  /** Tokens without a cause are of unknown origin; the others split by text length into whole tokens. */
  const split = (tokens: number, causes: readonly ContextCause[]) => {
    const shares = sharesOf(causes);
    const total = shares.reduce((sum, share) => sum + share.textLength, 0);

    if (total === 0) {
      add("mixed-or-unknown", undefined, tokens);

      return;
    }

    let length = 0;
    let given = 0;

    for (const share of shares) {
      length += share.textLength;
      // Rounding the running total keeps the shares whole and their sum exact.
      const upTo = Math.round((tokens * length) / total);
      add(share.group, share.name, upTo - given);
      given = upTo;
    }
  };

  for (const [index, message] of messages.entries()) {
    if (message.atMs < startMs || message.atMs > endMs) {
      continue;
    }

    const previous = messages[index - 1];

    // An expired cache writes old context again, so only the prompt's growth is new.
    const growth = Math.max(
      0,
      Math.min(message.prompt - (previous?.prompt ?? 0), message.cacheWrite)
    );

    const own = Math.min(growth, message.previousOutput);

    add("own-output", undefined, own);
    split(growth - own, previous ? message.causes : []);
    rewritten += message.cacheWrite - growth;
  }

  return { rows: [...rows.values()], rewritten };
};
