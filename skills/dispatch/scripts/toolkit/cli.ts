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
import { latest } from "./records.ts";

const toolkitFlags: ParseArgsConfig["options"] = Object.fromEntries(
  Array.from(FLAG_GRAMMAR, ([flag, { type, multiple }]) => [
    flag,
    type === "boolean" ? { type } : { type, multiple },
  ])
);

const LANE_KEY = /^(?:L[1-9]\d*|sweep)@[1-9]\d*$/u;

/** The `<key>=<reason>` values of a repeatable flag, split at the first `=`; the reason keeps the evidence of a native failure. A key must match `valid`. */
const parseFailures = (
  raw: string | boolean | (string | boolean)[] | undefined,
  flag: string,
  shape: string,
  valid = /./u
) =>
  [raw ?? []].flat().map((entry) => {
    const usage = new ToolError(
      1,
      "invalid-input",
      `--${flag} must be ${shape}`
    );

    if (typeof entry !== "string") {
      throw usage;
    }

    const separator = entry.indexOf("=");
    const attempt = entry.slice(0, separator).trim();
    const rawReason = entry.slice(separator + 1).trim();

    if (separator <= 0 || !valid.test(attempt) || !rawReason) {
      throw usage;
    }

    const { isBlocked, raw: blocked } = parseBlockedReply(rawReason);
    const { reason, reasonHash } = failureReasonEvidence(blocked);

    return {
      attempt,
      reason: isBlocked ? `${BLOCKED_MARKER} ${reason}` : reason,
      reasonHash,
    };
  });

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

const KEY_FIELD = /^(?:briefPath|findingsCount|rulingsFile|hash|warning)$/u;

/** The next-action fields a routine step reads from stdout instead of the result file; a non-scalar stays in the file. */
const keyFields = (value: unknown) =>
  Object.fromEntries(
    Object.entries(isRecord(value) ? value : {}).filter(
      ([key, field]) =>
        KEY_FIELD.test(key) &&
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

// oxlint-disable-next-line eslint/complexity -- dispatch branches per handler lookup, host rule, and native-pending reason.
export const main = async (argv: string[], deps: CliDeps) => {
  const argvAction = `${argv[0] ?? ""} ${argv[1] ?? ""}`;

  const print = (result: ToolResult, opts?: { summaryMaxBytes: number }) => {
    const { exit, help: stepOverride, ...output } = result;

    // Refusals name the toolkit.md section to read; argv (not parsed positionals) keeps a parse failure on a valid action pointed at its section.
    let help: string | undefined;

    if (!output.ok && output.reason !== "native-pending") {
      help =
        stepOverride ??
        (actionContract(argvAction) === undefined ? "call table" : argvAction);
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

  let nativeFailures: readonly NativeFailure[] = [];
  let laneFailures: readonly NativeFailure[] = [];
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
    nativeFailures = parseFailures(
      parsed.values["native-failed"],
      "native-failed",
      "<attempt>=<reason>"
    );
    laneFailures = parseFailures(
      parsed.values["lane-failed"],
      "lane-failed",
      "<lane-id>@<attempt>=<reason>",
      LANE_KEY
    );

    if (
      new Set(laneFailures.map(({ attempt }) => attempt)).size <
      laneFailures.length
    ) {
      throw new ToolError(
        1,
        "invalid-input",
        "--lane-failed names a lane attempt twice"
      );
    }

    delete parsed.values["native-failed"];
    delete parsed.values["lane-failed"];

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
  let phases: Phases = {};

  try {
    // NOTE: `doctor run` reports an invalid config in its own reply, so it loads none.
    if (fullAction !== "doctor run") {
      phases = loadPhases(configRootOf(resolvedDeps));
    }

    outcome = await (resolvedDeps.handler ?? contract.handler)({
      session,
      manifest,
      args,
      values: parsed.values,
      nativeFailures,
      laneFailures,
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
          phases,
          codingLaunch: (level) =>
            resolvedDeps.orchestrator
              ? codingLaunchAt(
                  configRootOf(resolvedDeps),
                  resolvedDeps.orchestrator.platform,
                  level
                )
              : undefined,
        });
      } catch {
        // A hint fault after the durable write must not fail the call.
        hint = undefined;
      }
    }

    const { step } = outcome;
    const stepped = step === undefined ? undefined : stepHelp(step, reason);

    const summary =
      step === undefined
        ? outcome.summary
        : `${stepPrefix(step)}${outcome.summary}`;

    // The pointer's `path` is the result file written above, which holds the whole value.
    const structured =
      (fullAction === "doctor run" ||
        (contract.resumeRef !== undefined &&
          parsed.values[contract.resumeRef] === true)) &&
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
