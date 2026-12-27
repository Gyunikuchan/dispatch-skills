import fs from "node:fs";
import path from "node:path";

import { errorMessage, stripBom } from "../lib/fs-ext.ts";
import { parseJson } from "../lib/json.ts";
import { ToolError } from "../lib/tool-error.ts";
import {
  BLOCKED_MARKER,
  failureReasonEvidence,
  parseBlockedReply,
} from "./domain/blocker.ts";
import type { CliDeps, HandlerContext, NativeFailure } from "./handler.ts";
import type { EditInput } from "./records.ts";

interface PayloadInput {
  readonly args: HandlerContext["args"];
  readonly values: HandlerContext["values"];
  readonly deps: Pick<CliDeps, "readStdin">;
}

export const readRequiredReason = (ctx: Pick<PayloadInput, "values">) => {
  const value = ctx.values["reason"];

  if (typeof value !== "string" || !value.trim()) {
    throw new ToolError("invalid-input", "A non-blank --reason is required");
  }

  return value;
};

export const readNativeFailures = (
  ctx: Pick<PayloadInput, "values">
): NativeFailure[] =>
  [ctx.values["native-failed"] ?? []].flat().map((entry) => {
    const usage = new ToolError(
      "invalid-input",
      "--native-failed must be <attempt>=<reason>"
    );

    if (typeof entry !== "string") {
      throw usage;
    }

    const separator = entry.indexOf("=");
    const attempt = entry.slice(0, separator).trim();
    const rawReason = entry.slice(separator + 1).trim();

    if (separator <= 0 || !attempt || !rawReason) {
      throw usage;
    }

    const { isBlocked, raw } = parseBlockedReply(rawReason);
    const { reason, reasonHash } = failureReasonEvidence(raw);

    return {
      attempt,
      reason: isBlocked ? `${BLOCKED_MARKER} ${reason}` : reason,
      reasonHash,
    };
  });

export interface DirectFieldSpec {
  readonly flag: string;
  readonly key: string;
  readonly optional?: true;
  /** A comma-separated value reads as a list. */
  readonly list?: true;
}

/** The flags of `lint run` that state an edit without a JSON payload. */
export const EDIT_FIELDS: readonly (DirectFieldSpec & {
  readonly key: keyof EditInput;
})[] = [
  { flag: "class", key: "class" },
  { flag: "rationale", key: "rationale" },
  { flag: "affects", key: "affects", list: true },
  { flag: "diff-ref", key: "diffRef" },
];

interface TextPayloadSpec {
  readonly positional?: string;
  readonly fileFlag?: string;
  readonly inlineFlag?: string;
  readonly label: string;
}

type JsonPayloadSpec = TextPayloadSpec & {
  readonly direct?: readonly DirectFieldSpec[];
  readonly optional?: boolean;
  readonly unreadableHint?: string;
};

interface DirectValues {
  [key: string]: string | string[];
}

type RawSource =
  | { readonly kind: "none" }
  | { readonly kind: "direct"; readonly value: DirectValues }
  | {
      readonly kind: "inline" | "loaded";
      readonly text: string;
      readonly origin: string;
    };

const readFileOrStdin = (
  ctx: PayloadInput,
  source: unknown,
  label: string,
  unreadableHint?: string
) => {
  if (typeof source !== "string" || !source.trim()) {
    throw new ToolError(
      "invalid-input",
      `${label} requires a readable file path or -`
    );
  }

  if (source === "-") {
    if (!ctx.deps.readStdin) {
      throw new ToolError("invalid-input", `Cannot read ${label} from stdin`);
    }

    try {
      return { text: stripBom(ctx.deps.readStdin()), origin: "stdin" };
    } catch {
      throw new ToolError("invalid-input", `Cannot read ${label} from stdin`);
    }
  }

  try {
    return {
      text: stripBom(fs.readFileSync(path.resolve(source), "utf-8")),
      origin: source,
    };
  } catch {
    throw new ToolError(
      "invalid-input",
      `Cannot read ${label} file ${source}${unreadableHint === undefined ? "" : `; ${unreadableHint}`}`
    );
  }
};

// oxlint-disable-next-line eslint/complexity -- source resolution branches per positional/flag mode count and entry shape.
const resolveSource = (ctx: PayloadInput, spec: JsonPayloadSpec): RawSource => {
  if (spec.positional !== undefined && ctx.args.length > 1) {
    throw new ToolError(
      "invalid-input",
      `${spec.label} accepts at most one ${spec.positional} input`
    );
  }

  const posArg = spec.positional === undefined ? undefined : ctx.args[0];

  const fileVal =
    spec.fileFlag === undefined ? undefined : ctx.values[spec.fileFlag];

  const inlineVal =
    spec.inlineFlag === undefined ? undefined : ctx.values[spec.inlineFlag];

  const directEntries = spec.direct ?? [];

  const presentDirect = directEntries.filter(
    (entry) => ctx.values[entry.flag] !== undefined
  );

  const hasDirect = presentDirect.length > 0;

  const modes =
    (posArg === undefined ? 0 : 1) +
    (fileVal === undefined ? 0 : 1) +
    (inlineVal === undefined ? 0 : 1) +
    (hasDirect ? 1 : 0);

  if (modes > 1) {
    const positional =
      spec.positional === undefined ? [] : [`<${spec.positional}>`];

    const fileForm = spec.fileFlag === undefined ? [] : [`--${spec.fileFlag}`];

    const inlineForm =
      spec.inlineFlag === undefined ? [] : [`--${spec.inlineFlag}`];

    const directFlags = (entries: readonly DirectFieldSpec[]) =>
      entries.map((entry) => `--${entry.flag}`);

    const given = [
      ...(posArg === undefined ? [] : positional),
      ...(fileVal === undefined ? [] : fileForm),
      ...(inlineVal === undefined ? [] : inlineForm),
      ...directFlags(presentDirect),
    ];

    const accepted = [
      ...positional,
      ...fileForm,
      ...inlineForm,
      ...directFlags(directEntries),
    ];

    throw new ToolError(
      "invalid-input",
      `${spec.label} accepts only one input form; given: ${given.join(", ")}; accepted: ${accepted.join(", ")}`
    );
  }

  if (modes === 0) {
    if (spec.optional === true) {
      return { kind: "none" };
    }

    throw new ToolError("invalid-input", `${spec.label} requires input`);
  }

  if (hasDirect) {
    const required = directEntries.filter((entry) => entry.optional !== true);

    if (required.some((entry) => ctx.values[entry.flag] === undefined)) {
      const missing = required
        .filter((entry) => ctx.values[entry.flag] === undefined)
        .map((entry) => `--${entry.flag}`)
        .join(", ");

      throw new ToolError(
        "invalid-input",
        `${spec.label} requires all direct flags together; missing ${missing}`
      );
    }

    const out: DirectValues = {};

    for (const entry of presentDirect) {
      const value = ctx.values[entry.flag];

      if (typeof value !== "string" || !value.trim()) {
        throw new ToolError(
          "invalid-input",
          `--${entry.flag} requires a non-blank string`
        );
      }

      out[entry.key] =
        entry.list === true
          ? value.split(",").map((item) => item.trim())
          : value;
    }

    return { kind: "direct", value: out };
  }

  if (inlineVal !== undefined) {
    if (typeof inlineVal !== "string") {
      throw new ToolError(
        "invalid-input",
        `--${spec.inlineFlag} requires a string value`
      );
    }

    return {
      kind: "inline",
      text: stripBom(inlineVal),
      origin: `--${spec.inlineFlag}`,
    };
  }

  const loaded = readFileOrStdin(
    ctx,
    posArg ?? fileVal,
    spec.label,
    spec.unreadableHint
  );

  return { kind: "loaded", ...loaded };
};

export const readTextPayload = (ctx: PayloadInput, spec: TextPayloadSpec) => {
  const resolved = resolveSource(ctx, spec);

  if (resolved.kind === "none" || resolved.kind === "direct") {
    throw new ToolError("invalid-input", `${spec.label} requires text input`);
  }

  if (!resolved.text.trim()) {
    throw new ToolError("invalid-input", `${spec.label} must not be blank`);
  }

  return resolved.text;
};

export const readCommitMessage = (ctx: PayloadInput) => {
  const message = readTextPayload(ctx, {
    fileFlag: "commit",
    inlineFlag: "message",
    label: "commit message",
  });

  // NOTE: Git reads every line up to a blank line as the title, so text on the line after the title would join it.
  const lines = message.split(/\r?\n/u);
  const titleAt = lines.findIndex((line) => line.trim() !== "");
  const afterTitle = lines[titleAt + 1];

  if (afterTitle !== undefined && afterTitle.trim() !== "") {
    throw new ToolError(
      "invalid-input",
      "The commit message has text on the line after its title, which Git would read as part of the title; put a blank line between the title and the body"
    );
  }

  return message;
};

export const readJsonPayload = (ctx: PayloadInput, spec: JsonPayloadSpec) => {
  const sourced = resolveSource(ctx, spec);

  const resolved =
    sourced.kind === "inline" && sourced.text === "-"
      ? { kind: "loaded" as const, ...readFileOrStdin(ctx, "-", spec.label) }
      : sourced;

  if (resolved.kind === "none") {
    // oxlint-disable-next-line unicorn/no-useless-undefined -- explicit undefined keeps consistent-return satisfied across the absent and parsed branches.
    return undefined;
  }

  if (resolved.kind === "direct") {
    return resolved.value;
  }

  try {
    return parseJson(resolved.text);
  } catch (error) {
    throw new ToolError(
      "invalid-input",
      `${spec.label} from ${resolved.origin} is not valid JSON: ${errorMessage(error)}`
    );
  }
};
