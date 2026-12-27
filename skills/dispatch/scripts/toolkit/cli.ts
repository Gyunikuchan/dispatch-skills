import path from "node:path";
import { parseArgs } from "node:util";
import type { ParseArgsConfig } from "node:util";

import { readConfig } from "../lib/config.ts";
import { errorMessage } from "../lib/fs-ext.ts";
import { isRecord } from "../lib/json.ts";
import { readManifest } from "../lib/session.ts";
import type { Manifest } from "../lib/session.ts";
import { REPLY_REASONS } from "../lib/tool-error.ts";
import type { ReplyReason, StepName } from "../lib/tool-error.ts";
import { runCall } from "./call.ts";
import {
  ACTION_CONTRACTS,
  actionContract,
  checkFlagScope,
  checkPositionals,
  FLAG_GRAMMAR,
  KEY_FIELDS,
  parseHost,
  runsOnHost,
  TOOL_ACTIONS,
} from "./contracts.ts";
import type { ActionContract } from "./contracts.ts";
import { isToolAction } from "./domain/tool-actions.ts";
import type { ToolAction } from "./domain/tool-actions.ts";
import type { ActionRef, CliDeps } from "./handler.ts";
import { stepHint } from "./hints.ts";
import {
  assertConfigUsable,
  codingLaunchAt,
  hostOf,
  phasesOf,
  sessionHostRefusal,
} from "./host-config.ts";
import { EDIT_FIELDS } from "./input.ts";
import { currentHashes, foldLedger } from "./ledger.ts";
import {
  printReply,
  refusalReply,
  stepPrefix,
  toolFailure,
  VALUE_MAX_BYTES,
  writeResult,
} from "./output.ts";
import { binding } from "./records.ts";

const toolkitFlags: ParseArgsConfig["options"] = {
  host: { type: "string" },
  ...Object.fromEntries(
    Array.from(FLAG_GRAMMAR, ([flag, { type, multiple }]) => [
      flag,
      type === "boolean" ? { type } : { type, multiple },
    ])
  ),
};

const stepHelp = (step: StepName) =>
  TOOL_ACTIONS.find((action) => actionContract(action)?.step === step);

const isEditField = (arg: string) =>
  EDIT_FIELDS.some(({ flag }) => arg.split("=", 1)[0] === `--${flag}`);

// parseArgs refuses a negative `--since` and a value-less `--edit`, so the first joins its flag and the second drops beside the edit field flags it adds nothing to.
const prepareArgs = (argv: readonly string[]) => {
  const editFields = argv.some(isEditField);

  return argv.flatMap((arg, index) => {
    const next = argv[index + 1];

    const dropped =
      (argv[index - 1] === "--since" && /^-\d/u.test(arg)) ||
      (editFields && arg === "--edit" && (next?.startsWith("--") ?? true));

    const joins = arg === "--since" && /^-\d/u.test(next ?? "");

    return dropped ? [] : [joins ? `${arg}=${next}` : arg];
  });
};

type PrintedReply = {
  value?: unknown;
  summary?: string;
  path?: string;
  step?: StepName;
  help?: ActionRef;
  hint?: string;
} & ({ ok: true; reason?: string } | { ok: false; reason: ReplyReason });

const keyFields = (value: unknown) =>
  Object.fromEntries(
    Object.entries(isRecord(value) ? value : {}).filter(
      ([key, field]) =>
        KEY_FIELDS.includes(key) &&
        (typeof field === "string" || typeof field === "number")
    )
  );

// oxlint-disable-next-line eslint/complexity -- dispatch branches per handler lookup, host rule, and native-pending reason.
export const main = async (
  argv: string[],
  deps: CliDeps,
  contracts: Readonly<Record<ToolAction, ActionContract>> = ACTION_CONTRACTS
) => {
  const argvAction = `${argv[0] ?? ""} ${argv[1] ?? ""}`;

  const print = (reply: PrintedReply, exit?: 0) => {
    const { help: target, ...output } = reply;

    // Raw argv, not parsed positionals, keeps a parse failure on a valid action pointed at its section.
    let help: string | undefined;

    if (!reply.ok && reply.reason !== "native-pending") {
      const action =
        target ?? (isToolAction(argvAction) ? argvAction : undefined);

      help =
        action === undefined
          ? "call table"
          : ((isToolAction(action)
              ? contracts[action].refusalHelp?.[reply.reason]
              : undefined) ?? action);
    }

    printReply(deps.stdout, {
      ...output,
      ...(help !== undefined && { help }),
    });

    return reply.ok ? 0 : (exit ?? REPLY_REASONS[reply.reason].exit);
  };

  let parsed: ReturnType<typeof parseArgs>;
  let session: string;
  let manifest: Manifest;
  let tool: string;
  let action: string;
  let name: ToolAction;
  let contract: ActionContract;

  try {
    parsed = parseArgs({
      args: prepareArgs(argv),
      allowPositionals: true,
      strict: true,
      options: toolkitFlags,
    });
    [tool = "", action = ""] = parsed.positionals;
    const fullAction = `${tool} ${action}`;

    if (!isToolAction(fullAction)) {
      const toolActions = TOOL_ACTIONS.filter((known) =>
        known.startsWith(`${tool} `)
      ).map((known) => known.slice(tool.length + 1));

      throw new Error(
        action && toolActions.length
          ? `Unknown action ${fullAction}; ${tool} actions: ${toolActions.join(", ")}`
          : "Unknown tool or action"
      );
    }

    name = fullAction;
    contract = contracts[name];
    checkFlagScope(parsed.values, fullAction);

    if (typeof parsed.values["session"] !== "string") {
      throw new TypeError("Missing --session");
    }

    session = path.resolve(parsed.values["session"]);
    manifest = readManifest(session);
    const hostRaw = parsed.values["host"];

    const hostRefusal = sessionHostRefusal({
      session,
      recorded: hostOf(manifest),
      given: typeof hostRaw === "string" ? parseHost(hostRaw) : undefined,
      needed: runsOnHost(fullAction, parsed.values),
      env: deps.env,
    });

    if (hostRefusal !== undefined) {
      return print({
        ...refusalReply({ reason: "invalid-input", message: hostRefusal }),
        help: "session reactivate",
      });
    }
  } catch (error) {
    const { reason, message } = toolFailure(error, "usage");
    const synopsis = actionContract(argvAction)?.arguments;

    return print(
      refusalReply({
        reason,
        message:
          reason === "usage" && synopsis !== undefined
            ? `${message}\nUsage: ${synopsis}`
            : message,
      })
    );
  }

  const args = parsed.positionals.slice(2);
  const host = hostOf(manifest);
  const config = readConfig(deps.skillRoot);

  const call = await runCall(
    { session, manifest, host, config, args, values: parsed.values, deps },
    { name, kind: contract.observedKind?.(parsed.values, args) },
    async (ctx) => {
      if (contract.config !== false) {
        assertConfigUsable(ctx.config);
      }

      checkPositionals(contract, args);

      return await contract.handler(ctx);
    }
  );

  const { resumeRef } = call;
  let { outcome } = call;

  if (
    resumeRef !== undefined &&
    resumeRef !== "" &&
    contract.resumeRef !== undefined &&
    parsed.values[contract.resumeRef] === true
  ) {
    const value =
      typeof outcome.value === "object"
        ? { ...outcome.value, resumeRef }
        : { resumeRef };

    outcome = { ...outcome, value };
  }

  try {
    const { value } = outcome;

    // A thrown refusal has no value: its summary holds the whole message.
    const inline =
      value !== undefined &&
      Buffer.byteLength(JSON.stringify(value)) <= VALUE_MAX_BYTES;

    const resultPath =
      value === undefined || inline
        ? undefined
        : (deps.writeResult ?? writeResult)(session, tool, action, value);

    const hint = stepHint(contract.hint, outcome.ok, () => {
      const fold = outcome.postFold ?? foldLedger(session);

      return {
        fold,
        current: currentHashes(manifest.repositoryRoot, binding(fold)),
        value,
        session,
        manifest,
        phases: phasesOf(config),
        codingLaunch: (level) => codingLaunchAt(config, host, level),
      };
    });

    const step = outcome.ok ? undefined : outcome.step;
    const stepped = step === undefined ? undefined : stepHelp(step);

    const summary =
      step === undefined || outcome.summary === undefined
        ? outcome.summary
        : `${stepPrefix(step)}${outcome.summary}`;

    const body = inline
      ? { value }
      : {
          ...(summary !== undefined && { summary }),
          ...(resultPath !== undefined && { path: resultPath }),
        };

    return print(
      {
        ...(outcome.ok
          ? {
              ok: true,
              ...body,
              ...(contract.okReason !== undefined && {
                reason: contract.okReason,
              }),
            }
          : { ok: false, ...body, reason: outcome.reason }),
        ...(step !== undefined && { step }),
        ...(stepped !== undefined && { help: stepped }),
        ...(hint !== undefined && hint !== "" && { hint }),
        ...(resultPath !== undefined && keyFields(value)),
      },
      outcome.ok ? undefined : outcome.exit
    );
  } catch (error) {
    return print(
      refusalReply({ reason: "fault", message: errorMessage(error) })
    );
  }
};
