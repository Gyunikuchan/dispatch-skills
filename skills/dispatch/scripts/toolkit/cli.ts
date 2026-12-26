import path from "node:path";
import { parseArgs } from "node:util";
import type { ParseArgsConfig } from "node:util";

import { readConfig } from "../lib/config.ts";
import { errorMessage } from "../lib/fs-ext.ts";
import { isRecord } from "../lib/json.ts";
import { readManifest } from "../lib/session.ts";
import type { Manifest } from "../lib/session.ts";
import { REFUSALS } from "../lib/tool-error.ts";
import { runCall } from "./call.ts";
import { isToolAction } from "./capture-store.ts";
import type { ToolAction } from "./capture-store.ts";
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
import type { CliDeps } from "./handler.ts";
import { stepHint } from "./hints.ts";
import {
  assertConfigUsable,
  codingLaunchAt,
  hostOf,
  phasesOf,
  sessionHostRefusal,
} from "./host-config.ts";
import { currentHashes, foldLedger } from "./ledger.ts";
import {
  printReply,
  stepPrefix,
  STRUCTURED_SUMMARY_MAX_BYTES,
  toolFailure,
  writeResult,
} from "./output.ts";
import type { ToolResult } from "./output.ts";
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

// SECTION: Combined actions
const stepHelp = (step: string) =>
  TOOL_ACTIONS.find((action) => actionContract(action)?.step === step);

const EDIT_FIELD_FLAG = /^--(?:class|rationale|affects|diff-ref)(?:=|$)/u;

// parseArgs refuses a negative `--since` and a value-less `--edit`, so the first joins its flag and the second drops beside the edit field flags it adds nothing to.
const prepareArgs = (argv: readonly string[]) => {
  const editFields = argv.some((arg) => EDIT_FIELD_FLAG.test(arg));

  return argv.flatMap((arg, index) => {
    const next = argv[index + 1];

    const dropped =
      (argv[index - 1] === "--since" && /^-\d/u.test(arg)) ||
      (editFields && arg === "--edit" && (next?.startsWith("--") ?? true));

    const joins = arg === "--since" && /^-\d/u.test(next ?? "");

    return dropped ? [] : [joins ? `${arg}=${next}` : arg];
  });
};

const keyFields = (value: unknown) =>
  Object.fromEntries(
    Object.entries(isRecord(value) ? value : {}).filter(
      ([key, field]) =>
        KEY_FIELDS.includes(key) &&
        (typeof field === "string" || typeof field === "number")
    )
  );

const parsesAsJson = (summary: string) => {
  try {
    JSON.parse(summary);

    return true;
  } catch {
    return false;
  }
};

/** A clipped JSON string cannot parse, so a larger summary prints a pointer. */
const structuredSummary = (summary: string) => {
  const bytes = Buffer.byteLength(summary, "utf-8");

  return bytes <= STRUCTURED_SUMMARY_MAX_BYTES
    ? summary
    : JSON.stringify({ truncated: true, bytes });
};

// oxlint-disable-next-line eslint/complexity -- dispatch branches per handler lookup, host rule, and native-pending reason.
export const main = async (
  argv: string[],
  deps: CliDeps,
  contracts: Readonly<Record<ToolAction, ActionContract>> = ACTION_CONTRACTS
) => {
  const argvAction = `${argv[0] ?? ""} ${argv[1] ?? ""}`;

  const print = (result: ToolResult, opts?: { summaryMaxBytes: number }) => {
    const { exit, help: stepOverride, ...output } = result;

    // Raw argv, not parsed positionals, keeps a parse failure on a valid action pointed at its section.
    let help: string | undefined;

    if (!output.ok && output.reason !== "native-pending") {
      const action =
        stepOverride ??
        (actionContract(argvAction) === undefined ? undefined : argvAction);

      help =
        action === undefined
          ? "call table"
          : ((isToolAction(action)
              ? contracts[action].refusalHelp?.[output.reason ?? ""]
              : undefined) ?? action);
    }

    printReply(
      deps.stdout,
      {
        ...output,
        ...(help !== undefined && help !== "" && { help }),
      },
      opts
    );

    return exit;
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
        ok: false,
        summary: hostRefusal,
        path: null,
        reason: "invalid-input",
        exit: REFUSALS["invalid-input"].exit,
        help: "session reactivate",
      });
    }
  } catch (error) {
    const failure = toolFailure(error, "usage");
    const synopsis = actionContract(argvAction)?.arguments;

    return print({
      ok: false,
      summary:
        failure.reason === "usage" && synopsis !== undefined
          ? `${failure.message}\nUsage: ${synopsis}`
          : failure.message,
      path: null,
      reason: failure.reason,
      exit: failure.exit,
    });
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

    outcome = { ...outcome, value, summary: JSON.stringify(value) };
  }

  try {
    const resultPath = (deps.writeResult ?? writeResult)(
      session,
      tool,
      action,
      outcome.value
    );

    const reason =
      outcome.reason ?? (outcome.ok ? contract.okReason : undefined);

    const hint = stepHint(contract.hint, outcome.ok, () => {
      const fold = outcome.postFold ?? foldLedger(session);

      return {
        fold,
        current: currentHashes(manifest.repositoryRoot, binding(fold)),
        value: outcome.value,
        session,
        manifest,
        phases: phasesOf(config),
        codingLaunch: (level) => codingLaunchAt(config, host, level),
      };
    });

    const { step } = outcome;
    const stepped = step === undefined ? undefined : stepHelp(step);

    const summary =
      step === undefined
        ? outcome.summary
        : `${stepPrefix(step)}${outcome.summary}`;

    const structured =
      contract.structured !== undefined &&
      (contract.structured === true ||
        parsed.values[contract.structured] === true) &&
      parsesAsJson(summary)
        ? structuredSummary(summary)
        : undefined;

    return print(
      {
        ok: outcome.ok,
        summary: structured ?? summary,
        path: resultPath,
        exit: outcome.exit,
        ...(reason !== undefined && reason !== "" && { reason }),
        ...(step !== undefined && { step }),
        ...(stepped !== undefined && { help: stepped }),
        ...(hint !== undefined && hint !== "" && { hint }),
        ...keyFields(outcome.value),
      },
      structured === undefined
        ? undefined
        : { summaryMaxBytes: STRUCTURED_SUMMARY_MAX_BYTES }
    );
  } catch (error) {
    return print({
      ok: false,
      summary: errorMessage(error),
      path: null,
      reason: "fault",
      exit: 2,
    });
  }
};
