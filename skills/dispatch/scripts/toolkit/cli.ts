import path from "node:path";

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
  KEY_FIELDS,
  readArguments,
  runsOnHost,
  TOOL_ACTIONS,
  TOOL_NAMES,
  toPlatform,
  unknownName,
} from "./contracts.ts";
import type { ActionContract } from "./contracts.ts";
import { isToolAction, USAGE } from "./domain/tool-actions.ts";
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
import { currentHashes, foldLedger } from "./ledger.ts";
import { present } from "./narrow.ts";
import {
  printReply,
  refusalReply,
  stepPrefix,
  toolFailure,
  VALUE_MAX_BYTES,
  writeResult,
} from "./output.ts";
import { binding } from "./records.ts";
import { recoveryNotice } from "./recovery-notice.ts";

const stepHelp = (step: StepName) =>
  TOOL_ACTIONS.find((action) => actionContract(action)?.step === step);

type PrintedReply = {
  value?: unknown;
  summary?: string;
  path?: string;
  step?: StepName;
  help?: ActionRef;
  hint?: string;
} & ({ ok: true } | { ok: false; reason: ReplyReason });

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
  const [tool = "", action = ""] = argv;
  const argvAction = `${tool} ${action}`;
  // Set as soon as the arguments are read, so that a refusal before the session resolves can name it.
  let typedSession: string | undefined;

  const print = (reply: PrintedReply, exit?: 0) => {
    const { help: target, ...output } = reply;

    // Raw argv, not parsed positionals, keeps a parse failure on a valid action pointed at its section.
    let help: string | undefined;

    if (!reply.ok && reply.reason !== "native-pending") {
      // An unknown action points at its tool's group, the one place its names are listed.
      const group = TOOL_NAMES.includes(tool) ? tool : undefined;
      const named = target ?? (isToolAction(argvAction) ? argvAction : group);

      help =
        named === undefined
          ? "call table"
          : ((isToolAction(named)
              ? contracts[named].refusalHelp?.[reply.reason]
              : undefined) ?? named);
    }

    // Decided at print time, because a compaction can happen while a background call runs.
    const notice =
      typedSession === undefined
        ? null
        : recoveryNotice(path.resolve(typedSession), deps);

    printReply(deps.stdout, {
      ...output,
      ...(help !== undefined && { help }),
      ...(notice !== null && { notice }),
    });

    return reply.ok ? 0 : (exit ?? REPLY_REASONS[reply.reason].exit);
  };

  let parsed: ReturnType<typeof readArguments>;
  let session: string;
  let manifest: Manifest;
  let name: ToolAction;
  let contract: ActionContract;

  try {
    if (!isToolAction(argvAction)) {
      throw new Error(unknownName("action", argvAction.trim()));
    }

    name = argvAction;
    contract = contracts[name];
    parsed = readArguments(name, argv.slice(2));
    typedSession = parsed.values.session;

    if (parsed.faults.length > 0) {
      throw new Error(parsed.faults.join("; "));
    }

    session = path.resolve(present(parsed.values.session, "--session"));
    manifest = readManifest(session);
    const { host: given } = parsed.values;

    const hostRefusal = sessionHostRefusal({
      session,
      recorded: hostOf(manifest),
      given: given === undefined ? undefined : toPlatform(given),
      needed: runsOnHost(name, parsed.values),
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

    const synopsis = isToolAction(argvAction) ? USAGE[argvAction] : undefined;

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

  const { args } = parsed;
  const host = hostOf(manifest);
  const config = readConfig(deps.skillRoot);

  const call = await runCall(
    { session, manifest, host, config, args, values: parsed.values, deps },
    { name, kind: contract.observedKind?.(parsed.values, args) },
    async (ctx) => {
      if (contract.config !== false) {
        assertConfigUsable(ctx.config);
      }

      return await contract.handler(ctx);
    }
  );

  const { outcome } = call;

  try {
    const { value } = outcome;

    // A thrown refusal has no value: its summary holds the whole message.
    const inline =
      value !== undefined &&
      Buffer.byteLength(JSON.stringify(value)) <= VALUE_MAX_BYTES;

    const resultPath =
      value === undefined || inline
        ? undefined
        : writeResult(session, tool, action, value);

    const hint = stepHint(contract.hint, outcome.ok, () => {
      const fold = outcome.postFold ?? foldLedger(session);

      return {
        fold,
        current: currentHashes(manifest.repositoryRoot, binding(fold)),
        value,
        args,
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
          ? { ok: true, ...body }
          : { ok: false, ...body, reason: outcome.reason }),
        ...(step !== undefined && { step }),
        ...(stepped !== undefined && { help: stepped }),
        ...(typeof hint === "string" ? { hint } : hint),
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
