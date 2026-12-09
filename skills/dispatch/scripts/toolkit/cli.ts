import path from "node:path";
import { parseArgs } from "node:util";
import type { ParseArgsConfig } from "node:util";

import { errorMessage } from "../lib/fs-ext.ts";
import { orchestratorFor } from "../lib/platform.ts";
import { readManifest, recordHost } from "../lib/session.ts";
import type { Manifest } from "../lib/session.ts";
import {
  actionContract,
  checkFlagScope,
  FLAG_GRAMMAR,
  HOST_SCOPE,
  hostRequired,
  parseHost,
  TOOL_ACTIONS,
} from "./contracts.ts";
import type { ActionContract } from "./contracts.ts";
import { observeTool } from "./diagnostics-capture.ts";
import {
  BLOCKED_MARKER,
  failureReasonEvidence,
  parseBlockedReply,
} from "./domain/blocker.ts";
import type { CliDeps, HandlerResult, NativeFailure } from "./handler.ts";
import { stepHint } from "./hints.ts";
import { currentHashes, foldLedger } from "./ledger.ts";
import {
  printReply,
  skeletonSummary,
  stepPrefix,
  ToolError,
  toolFailure,
  writeResult,
} from "./output.ts";
import type { ToolResult } from "./output.ts";
import { latest } from "./records.ts";

const toolkitFlags: ParseArgsConfig["options"] = Object.fromEntries(
  Array.from(FLAG_GRAMMAR, ([flag, { type, multiple }]) => [
    flag,
    type === "boolean" ? { type } : { type, multiple },
  ])
);

const parseNativeFailure = (entry: string | boolean) => {
  if (typeof entry !== "string") {
    throw new ToolError(
      1,
      "invalid-input",
      "--native-failed must be <attempt>=<reason>"
    );
  }

  const separator = entry.indexOf("=");
  const attempt = entry.slice(0, separator).trim();
  const rawReason = entry.slice(separator + 1).trim();

  if (separator <= 0 || !attempt || !rawReason) {
    throw new ToolError(
      1,
      "invalid-input",
      "--native-failed must be <attempt>=<reason>"
    );
  }

  const { isBlocked, raw } = parseBlockedReply(rawReason);
  const { reason, reasonHash } = failureReasonEvidence(raw);

  return {
    attempt,
    reason: isBlocked ? `${BLOCKED_MARKER} ${reason}` : reason,
    reasonHash,
  };
};

// SECTION: Combined actions
// A stepped outcome points help at the failing step's action; the submit and integrate steps fall back to the combined action in argv.
const stepHelp = (step: string, reason: string | undefined) =>
  step === "integrate" && reason === "integration-abandoned"
    ? "worktree create"
    : TOOL_ACTIONS.find((action) => actionContract(action)?.step === step);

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

const RESUME_REF_MAX_BYTES = 2048;

// oxlint-disable-next-line eslint/complexity -- dispatch branches per handler lookup, host rule, and native-pending reason.
export const main = async (argv: string[], deps: CliDeps) => {
  const argvAction = `${argv[0] ?? ""} ${argv[1] ?? ""}`;

  const print = (result: ToolResult) => {
    const { exit, help: stepOverride, ...output } = result;

    // Refusals name the toolkit.md section to read; argv (not parsed positionals) keeps a parse failure on a valid action pointed at its section.
    let help: string | undefined;

    if (!output.ok && output.reason !== "native-pending") {
      help =
        stepOverride ??
        (actionContract(argvAction) === undefined ? "call table" : argvAction);
    }

    printReply(deps.stdout, {
      ...output,
      ...(help !== undefined && help !== "" && { help }),
    });

    return exit;
  };

  let nativeFailures: readonly NativeFailure[] = [];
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
    const known = actionContract(fullAction);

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
    const reports = parsed.values["native-failed"];

    if (reports !== undefined) {
      nativeFailures = (Array.isArray(reports) ? reports : [reports]).map(
        parseNativeFailure
      );
      delete parsed.values["native-failed"];
    }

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

  const fullAction = `${tool} ${action}`;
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

  try {
    outcome = await (resolvedDeps.handler ?? contract.handler)({
      session,
      manifest,
      args,
      values: parsed.values,
      nativeFailures,
      deps: observation?.deps ?? resolvedDeps,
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

    const summary = JSON.stringify(value);

    if (Buffer.byteLength(summary) <= RESUME_REF_MAX_BYTES) {
      outcome = { ...outcome, value, summary };
    }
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

    let hint: string | undefined;

    if (outcome.ok && reason !== "native-pending" && contract.hint !== false) {
      try {
        const fold = outcome.postFold ?? foldLedger(session);

        const current = currentHashes(
          manifest.repositoryRoot,
          latest(fold, "bind")
        );

        hint = stepHint({
          fold,
          current,
          action: fullAction,
          result: { ok: outcome.ok, reason, value: outcome.value },
          session,
          manifest,
        });
      } catch {
        // A hint fault after the durable write must not fail the call.
        hint = undefined;
      }
    }

    const { step } = outcome;
    const stepped = step === undefined ? undefined : stepHelp(step, reason);

    return print({
      ok: outcome.ok,
      summary:
        step === undefined
          ? outcome.summary
          : `${stepPrefix(step)}${outcome.summary}`,
      path: resultPath,
      exit: outcome.exit,
      ...(reason !== undefined && reason !== "" && { reason }),
      ...(step !== undefined && { step }),
      ...(stepped !== undefined && { help: stepped }),
      ...(hint !== undefined && hint !== "" && { hint }),
    });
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
