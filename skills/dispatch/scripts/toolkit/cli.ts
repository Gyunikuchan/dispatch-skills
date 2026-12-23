import path from "node:path";
import { parseArgs } from "node:util";
import type { ParseArgsConfig } from "node:util";

import type { Phases } from "../lib/config-types.ts";
import { errorMessage } from "../lib/fs-ext.ts";
import { isRecord } from "../lib/json.ts";
import { orchestratorFor } from "../lib/platform.ts";
import { readManifest, recordHost } from "../lib/session.ts";
import type { Manifest } from "../lib/session.ts";
import {
  actionContract,
  checkFlagScope,
  FLAG_GRAMMAR,
  HOST_SCOPE,
  hostRequired,
  KEY_FIELDS,
  parseHost,
  TOOL_ACTIONS,
} from "./contracts.ts";
import type { ActionContract } from "./contracts.ts";
import { observeTool } from "./diagnostics-capture.ts";
import type { CliDeps, HandlerResult } from "./handler.ts";
import { stepHint } from "./hints.ts";
import { codingLaunchAt, configRootOf, loadPhases } from "./host-config.ts";
import { currentHashes, foldLedger } from "./ledger.ts";
import {
  printReply,
  skeletonSummary,
  stepPrefix,
  STRUCTURED_SUMMARY_MAX_BYTES,
  ToolError,
  toolFailure,
  writeResult,
} from "./output.ts";
import type { ToolResult } from "./output.ts";
import { binding } from "./records.ts";

const toolkitFlags: ParseArgsConfig["options"] = Object.fromEntries(
  Array.from(FLAG_GRAMMAR, ([flag, { type, multiple }]) => [
    flag,
    type === "boolean" ? { type } : { type, multiple },
  ])
);

// SECTION: Combined actions
// A stepped outcome points help at the failing step's action; the submit and integrate steps fall back to the combined action in argv.
const stepHelp = (step: string, reason = "") =>
  TOOL_ACTIONS.find((action) =>
    [step, `${step}:${reason}`].includes(actionContract(action)?.step ?? "")
  );

// A negative `--since` reads as its own flag to parseArgs, so it joins its flag first.
const joinNegativeSince = (argv: readonly string[]) =>
  argv.flatMap((arg, index) => {
    if (arg === "--since" && /^-\d/u.test(argv[index + 1] ?? "")) {
      return [`${arg}=${argv[index + 1]}`];
    }

    if (index > 0 && argv[index - 1] === "--since" && /^-\d/u.test(arg)) {
      return [];
    }

    return [arg];
  });

/** The `KEY_FIELDS` of a result; a non-scalar stays in the file. */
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

/** A JSON summary prints whole up to the structured bound; a larger one prints a pointer, since a clipped JSON string cannot parse. */
const structuredSummary = (summary: string) => {
  const bytes = Buffer.byteLength(summary, "utf-8");

  return bytes <= STRUCTURED_SUMMARY_MAX_BYTES
    ? summary
    : JSON.stringify({ truncated: true, bytes });
};

/** Runs one toolkit action under the contract that `contractOf` gives it. */
// oxlint-disable-next-line eslint/complexity -- dispatch branches per handler lookup, host rule, and native-pending reason.
export const runAction = async (
  argv: string[],
  deps: CliDeps,
  contractOf: typeof actionContract
) => {
  const argvAction = `${argv[0] ?? ""} ${argv[1] ?? ""}`;

  const print = (result: ToolResult, opts?: { summaryMaxBytes: number }) => {
    const { exit, help: stepOverride, ...output } = result;

    // Refusals name the toolkit.md section to read; argv (not parsed positionals) keeps a parse failure on a valid action pointed at its section.
    let help: string | undefined;

    if (!output.ok && output.reason !== "native-pending") {
      help =
        stepOverride ??
        (contractOf(argvAction) === undefined ? "call table" : argvAction);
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
  let contract: ActionContract;

  try {
    parsed = parseArgs({
      args: joinNegativeSince(argv),
      allowPositionals: true,
      strict: true,
      options: toolkitFlags,
    });
    [tool = "", action = ""] = parsed.positionals;
    const fullAction = `${tool} ${action}`;
    const known = contractOf(fullAction);

    if (known === undefined) {
      const toolActions = TOOL_ACTIONS.filter((name) =>
        name.startsWith(`${tool} `)
      ).map((name) => name.slice(tool.length + 1));

      throw new Error(
        action && toolActions.length
          ? `Unknown action ${fullAction}; ${tool} actions: ${toolActions.join(", ")}`
          : "Unknown tool or action"
      );
    }

    contract = known;
    checkFlagScope(parsed.values, fullAction);

    if (typeof parsed.values["session"] !== "string") {
      throw new TypeError("Missing --session");
    }

    session = path.resolve(parsed.values["session"]);
    manifest = readManifest(session);
    const hostRaw = parsed.values["host"];

    if (hostRequired(fullAction, parsed.values)) {
      if (typeof hostRaw !== "string") {
        throw contract.hostWith === undefined
          ? new TypeError("Missing --host")
          : new ToolError(
              1,
              "invalid-input",
              `--${contract.hostWith} needs --host <platform>`
            );
      }

      const host = parseHost(hostRaw);
      recordHost(session, host);
      manifest = { ...manifest, host };
    } else if (hostRaw !== undefined) {
      throw new Error(HOST_SCOPE);
    }
  } catch (error) {
    const failure = toolFailure(error, 1, "usage");
    // A usage refusal names the action grammar so one retry can fix the flag.
    const synopsis = contractOf(argvAction)?.arguments;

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
  const kind = contract.observedKind?.(parsed.values, args);

  // A recorded host builds the orchestrator; a copy keeps the caller's deps unmodified.
  const resolvedDeps = {
    ...deps,
    orchestrator:
      orchestratorFor(manifest.host, (name) => deps.env[name]) ??
      deps.orchestrator,
  };

  const observation =
    contract.observe === false
      ? undefined
      : observeTool(session, tool, action, kind, resolvedDeps);

  let outcome: HandlerResult;
  let phases: Phases = {};

  try {
    if (contract.config !== false) {
      phases = loadPhases(configRootOf(resolvedDeps));
    }

    const { positionals } = contract;

    if (
      positionals &&
      (args.length < positionals.min || args.length > positionals.max)
    ) {
      throw new ToolError(1, "invalid-input", positionals.refusal);
    }

    outcome = await contract.handler({
      session,
      manifest,
      args,
      values: parsed.values,
      deps: observation?.deps ?? resolvedDeps,
      phases,
    });
  } catch (error) {
    const fault = toolFailure(error, 2, "fault");

    // A stepped refusal keeps its reason ahead of the detail so the prefixed summary reads `<step>: <reason>`.
    const head =
      fault.step === undefined || fault.message === fault.reason
        ? fault.message
        : `${fault.reason}: ${fault.message}`;

    outcome = {
      ok: false,
      summary:
        fault.skeleton === undefined
          ? head
          : skeletonSummary(
              head,
              fault.skeleton,
              fault.step === undefined
                ? 0
                : Buffer.byteLength(stepPrefix(fault.step))
            ),
      reason: fault.reason,
      exit: fault.exit,
      value: {
        reason: fault.reason,
        message: fault.message,
        ...(fault.skeleton !== undefined && { skeleton: fault.skeleton }),
      },
      ...(fault.step !== undefined && { step: fault.step }),
    };
  }

  const resumeRef = observation?.finish(outcome);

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
    const resultPath = (resolvedDeps.writeResult ?? writeResult)(
      session,
      tool,
      action,
      outcome.value
    );

    const reason =
      outcome.reason ?? (outcome.ok ? contract.okReason : undefined);

    const hint = stepHint(contract.hint, { ok: outcome.ok, reason }, () => {
      const fold = outcome.postFold ?? foldLedger(session);

      return {
        fold,
        current: currentHashes(manifest.repositoryRoot, binding(fold)),
        value: outcome.value,
        session,
        manifest,
        phases,
        codingLaunch: (level) =>
          resolvedDeps.orchestrator
            ? codingLaunchAt(
                configRootOf(resolvedDeps),
                resolvedDeps.orchestrator.platform,
                level
              )
            : undefined,
      };
    });

    const { step } = outcome;
    const stepped = step === undefined ? undefined : stepHelp(step, reason);

    const summary =
      step === undefined
        ? outcome.summary
        : `${stepPrefix(step)}${outcome.summary}`;

    // The pointer's `path` is the result file written above, which holds the whole value.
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

export const main = async (argv: string[], deps: CliDeps) =>
  await runAction(argv, deps, actionContract);
