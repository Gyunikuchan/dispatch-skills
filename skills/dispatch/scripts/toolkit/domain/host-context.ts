import type {
  CauseGroup,
  ContextCause,
  ContextMessage,
} from "../../lib/usage/store.ts";
import { COMPONENTS } from "./components.ts";
import { isToolAction } from "./tool-actions.ts";

export type ContextGroup = CauseGroup | "own-output";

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

const ALLOWED_NAMES: Partial<Record<CauseGroup, (name: string) => boolean>> = {
  "toolkit-results": isToolAction,
  "dispatch-rules": (name) => COMPONENTS.has(name),
};

interface Share {
  group: CauseGroup;
  name?: string | undefined;
  textLength: number;
}

/** A name outside its allow-list can be user text, so its cause counts as another tool's result. */
const labelOf = ({ group, name }: ContextCause) => {
  const allowed = ALLOWED_NAMES[group];

  if (!allowed) {
    return { group, name: undefined };
  }

  return name !== undefined && allowed(name)
    ? { group, name }
    : { group: "other-tool-results" as const, name: undefined };
};

/** One share per row that the causes of a message name. */
const sharesOf = (causes: readonly ContextCause[]): Share[] => {
  const shares = new Map<string, Share>();

  for (const cause of causes) {
    const label = labelOf(cause);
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
