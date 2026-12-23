import crypto from "node:crypto";
import path from "node:path";

import { loadCandidateConfig } from "../lib/config.ts";
import { sha256 } from "../lib/hash.ts";
import {
  generateSkillHashes,
  readVersion,
  skillFingerprint,
} from "../lib/integrity.ts";
import { isRecord } from "../lib/json.ts";
import type { PlatformId } from "../lib/platform-registry.ts";
import { getDoc, putDoc, readDb, writeDb } from "../lib/session-db.ts";
import { STATE_DIR } from "../lib/session-paths.ts";
import {
  delegateAgentsDropped,
  delegateResponseActor,
} from "../lib/usage/delegate.ts";
import type { DispatchRole } from "../lib/usage/dispatch-role.ts";
import { launchDigest } from "../lib/usage/dispatch-role.ts";
import { hostSessionId } from "../lib/usage/index.ts";
import type { HostStage } from "../lib/usage/rows.ts";
import { SPECS } from "../platforms/index.ts";
import { launchMarksOf } from "../platforms/types.ts";
import type { Invocation } from "../platforms/types.ts";
import type { CaptureRecord } from "./capture-store.ts";
import { callStageOf, captureWriter, readCapture } from "./capture-store.ts";
import { opt } from "./domain/defined.ts";
import {
  delegateAgentId,
  REFUSED_REQUESTS,
} from "./domain/diagnostic-events.ts";
import type { DiagnosticEvent } from "./domain/diagnostic-events.ts";
import type { CapturedInvocation } from "./domain/diagnostics-facts.ts";
import { recoveryRef, refusalMessage } from "./domain/diagnostics-gates.ts";
import { normalizeUsage } from "./domain/diagnostics-usage.ts";
import { SLOT_LABEL_SOURCE } from "./domain/ids.ts";
import { toPosixPath } from "./domain/relative-path.ts";
import type { CliDeps, HandlerResult } from "./handler.ts";
import { ToolError } from "./output.ts";
import { recoveryTargetHash } from "./review-state.ts";

const BUILD_CACHE_KEY = `${STATE_DIR}/build-cache.json`;

// Diagnostics are optional evidence: a capture failure never changes a workflow outcome.
const contained = <T>(body: () => T | undefined): T | undefined => {
  try {
    return body();
  } catch {
    // oxlint-disable-next-line unicorn/no-useless-undefined -- explicit undefined keeps consistent-return satisfied across the body and failed branches.
    return undefined;
  }
};

export const diagnosticSubject = (directory: string) =>
  sha256(directory).slice(0, 16);

/** Keyed hash of a host id: stable per session path, and it reveals nothing of the id. */
export const hostThreadOf = (
  platform: PlatformId,
  id: string,
  sessionPath: string
) =>
  crypto
    .createHmac("sha256", path.resolve(sessionPath))
    .update(JSON.stringify([platform, id]))
    .digest("hex")
    .slice(0, 16);

// One config load yields the flag and the captured config; no config file means disabled with an empty config.
const readDiagnosticsConfig = (skillRoot: string) => {
  const loaded = loadCandidateConfig(skillRoot);

  if (!loaded.ok) {
    if (loaded.path === null) {
      return { enabled: false, config: {} };
    }

    throw new ToolError(2, "config-invalid", loaded.message);
  }

  const value = loaded.config["diagnostics"];

  if (value !== undefined && typeof value !== "boolean") {
    throw new ToolError(2, "config-invalid", "diagnostics must be a boolean");
  }

  return { enabled: value === true, config: loaded.config };
};

export const diagnosticsEnabled = (skillRoot: string) =>
  readDiagnosticsConfig(skillRoot).enabled;

// `generateSkillHashes` already returns its entries sorted by path.
const computeBuild = (skillRoot: string) =>
  sha256(JSON.stringify(Object.entries(generateSkillHashes(skillRoot))));

// The build hash reads every skill file; reuse it while the stat fingerprint of the hashed set is unchanged.
const cachedBuild = (session: string, skillRoot: string) => {
  const fingerprint = contained(() => skillFingerprint(skillRoot));

  // A missing, corrupt, or unreadable cache falls through to a fresh hash.
  const cached = contained(() => {
    const value = readDb(session, (db) =>
      getDoc(db, "build_cache", BUILD_CACHE_KEY)
    );

    return isRecord(value) &&
      value["schemaVersion"] === 1 &&
      value["skillRoot"] === skillRoot &&
      value["fingerprint"] === fingerprint
      ? value["build"]
      : undefined;
  });

  if (fingerprint !== undefined && typeof cached === "string") {
    return cached;
  }

  const build = computeBuild(skillRoot);

  if (fingerprint !== undefined) {
    contained(() => {
      writeDb(session, (tx) => {
        putDoc(tx, "build_cache", BUILD_CACHE_KEY, {
          schemaVersion: 1,
          skillRoot,
          fingerprint,
          build,
        });
      });
    });
  }

  return build;
};

/** Diagnostics state for the host pointer; an unreadable or invalid config reads as off, since `doctor` reports it as `config-invalid`. */
export const diagnosticsOn = (skillRoot: string) =>
  contained(() => diagnosticsEnabled(skillRoot)) ?? false;

const buildSnapshot = (session: string, skillRoot: string) =>
  contained(() => {
    const version = readVersion(skillRoot);

    return {
      ...(version !== undefined && version !== "" && { version }),
      build: cachedBuild(session, skillRoot),
    };
  });

// SECTION: Launches

type DelegateRequest = Parameters<CliDeps["delegate"]>[1];

/** The review slot, or the ask, that a launch serves. */
interface Launch {
  session: string;
  directory: string;
  slot: string | undefined;
  targetSlot: string | undefined;
  attempt: number;
  stage: HostStage;
  role: "reviewer" | undefined;
}

const SLOT_LOG = new RegExp(`^(${SLOT_LABEL_SOURCE})\\.log$`, "u");

const named = (value: string | null | undefined) =>
  typeof value === "string" && value !== "" ? value : undefined;

const responsesOf = (row: Invocation, launch: Launch) =>
  row.launched && Array.isArray(row.responses)
    ? row.responses.map((response) => {
        const actor = delegateResponseActor(response);
        const { role } = response;

        const agent =
          actor === undefined
            ? undefined
            : delegateAgentId(
                role === "subagent",
                crypto
                  .createHmac("sha256", path.resolve(launch.session))
                  .update(JSON.stringify([row.platform, role, actor]))
                  .digest("hex")
                  .slice(0, 16)
              );

        const dispatchRole: DispatchRole =
          role === "delegate" ? (launch.role ?? "unknown") : "unknown";

        return {
          ...response,
          dispatchRole,
          stage: launch.stage,
          ...opt("agent", agent),
        };
      })
    : [];

const launchFacts = (row: Invocation, launch: Launch): CapturedInvocation => {
  const usage =
    row.usage && row.launched && row.usage.scope !== "session-cumulative"
      ? normalizeUsage(row.usage, row.usage.inputSemantics)
      : undefined;

  const source = row.usage?.provenance;
  const responses = responsesOf(row, launch);

  const unnamedModel =
    SPECS[row.platform].invocationAttribution?.measured === "measured-only"
      ? "unavailable"
      : "default";

  return {
    subject: diagnosticSubject(launch.directory),
    attempt: launch.attempt,
    platform: row.platform,
    model: row.model ?? unnamedModel,
    mode: row.mode,
    surface: "cli",
    launched: row.launched,
    outcome: row.outcome,
    agentsDropped: delegateAgentsDropped(row.responses),
    ...opt("configuredEffort", named(row.configuredEffort)),
    ...opt("responses", responses.length > 0 ? responses : undefined),
    ...opt("dispatchRole", launch.role),
    ...opt("slot", named(launch.slot)),
    ...opt("targetSlot", named(launch.targetSlot)),
    ...opt("effort", named(row.effort)),
    ...opt("durationMs", row.durationMs),
    ...opt("startMs", row.startMs),
    ...opt("endMs", row.endMs),
    ...opt("usage", usage),
    ...opt(
      "usageSource",
      usage && (source === "session" || source === "stdout")
        ? source
        : undefined
    ),
    ...opt("coverage", row.coverage),
    ...opt("reportedModels", row.usage?.actualModels),
    ...(row.usage?.models &&
      Object.keys(row.usage.models).length > 0 &&
      !usage?.models && { reportedModelAmbiguous: true as const }),
    ...opt("lifecycleSteps", row.lifecycleSteps),
    ...launchMarksOf(row),
  };
};

// SECTION: Events

/** Folds one slot event into the rows of its call. */
const applyEvent = (rows: CapturedInvocation[], event: DiagnosticEvent) => {
  const subject = diagnosticSubject(event.subject);
  const targetSlot = named(event.targetSlot);

  const ofSlot = (row: CapturedInvocation) =>
    row.subject === subject && row.slot === event.slot;

  const unlaunched = (
    surface: CapturedInvocation["surface"],
    outcome: string
  ) => ({
    subject,
    slot: event.slot,
    attempt: event.attempt,
    ...opt("targetSlot", targetSlot),
    platform: event.platform ?? "unavailable",
    model: event.model ?? "unavailable",
    launched: false as const,
    surface,
    outcome,
  });

  if (event.kind === "validation") {
    const row = event.surface === "cli" ? rows.findLast(ofSlot) : undefined;

    if (row) {
      row.validationOutcome = event.outcome;
    }

    return;
  }

  if (event.kind === "native") {
    const row: CapturedInvocation = {
      ...unlaunched(
        "native",
        event.state === "completed" ? "ok" : `native-${event.state}`
      ),
      ...opt("effort", named(event.effort)),
      nativeState: event.state,
    };

    const prior = rows.findIndex(
      (saved) => saved.surface === "native" && ofSlot(saved)
    );

    if (prior === -1) {
      rows.push(row);
    } else {
      rows[prior] = row;
    }

    return;
  }

  let row = rows.findLast((saved) => saved.surface === "cli" && ofSlot(saved));

  if (!row && event.cls) {
    row = unlaunched("cli", event.cls);
    rows.push(row);
  }

  if (!row) {
    return;
  }

  if (event.kind === "routing") {
    row.routingOutcome = event.state;
  } else {
    row.slotState = event.state;
  }

  if (targetSlot !== undefined) {
    row.targetSlot = targetSlot;
  }
};

// SECTION: Recovery

/** Follows the review generation that a call resumes from an earlier capture: which slots it reused and which it launched again. */
const recoveryTracker = () => {
  let resumed:
    | { directory: string; ref: string; unresolved?: number }
    | undefined;

  const reused = new Set<string>();
  const launched = new Set<string>();

  return {
    resume(ref: string, directory: string) {
      const recovery: typeof resumed = { directory, ref };
      resumed = recovery;

      return (replies: readonly { slot: string; state: string }[]) => {
        recovery.unresolved = new Set(
          replies.flatMap(({ slot, state }) => (state === "done" ? [] : [slot]))
        ).size;
      };
    },
    launch(directory: string, slot: string | undefined) {
      if (slot !== undefined && resumed?.directory === directory) {
        launched.add(slot);
      }
    },
    observe(event: DiagnosticEvent) {
      if (
        resumed?.directory === event.subject &&
        ((event.kind === "slot" && event.state === "done") ||
          (event.kind === "native" && event.state === "completed")) &&
        event.replay === true
      ) {
        reused.add(event.targetSlot ?? event.slot);
      }
    },
    execution() {
      // A second fan-out wave can replay slots launched earlier in this call.
      const saved = [...reused].filter((slot) => !launched.has(slot)).length;

      return (
        resumed && {
          ref: resumed.ref,
          ...opt("reused", saved || undefined),
          ...opt("launched", launched.size || undefined),
          ...opt("unresolved", resumed.unresolved),
        }
      );
    },
  };
};

// SECTION: Observer

const hostIdentity = (session: string, deps: CliDeps) => {
  const host = deps.orchestrator?.platform;

  if (host === undefined) {
    return {};
  }

  const hostId = hostSessionId(host, (key) => deps.env[key]);

  return {
    host,
    ...(hostId !== undefined && {
      hostThread: hostThreadOf(host, hostId, session),
      hostId,
    }),
  };
};

/** Captures runner facts before semantic slot persistence, so retries and reserve calls survive recovery. */
export const observeTool = (
  session: string,
  tool: string,
  action: string,
  kind: string | undefined,
  deps: CliDeps
):
  | { deps: CliDeps; finish: (outcome: HandlerResult) => string | undefined }
  | undefined =>
  contained(() => {
    const { enabled, config } = readDiagnosticsConfig(deps.skillRoot);

    if (!enabled) {
      // oxlint-disable-next-line unicorn/no-useless-undefined -- explicit undefined keeps consistent-return satisfied across the disabled and observer branches.
      return undefined;
    }

    const record: CaptureRecord = {
      tool,
      action,
      ...opt("kind", kind),
      start: deps.clock(),
      config,
      ...hostIdentity(session, deps),
      ...buildSnapshot(session, deps.skillRoot),
      invocations: [],
    };

    const stage = callStageOf(record);
    const writer = captureWriter(session);
    const recovery = recoveryTracker();
    const attempts = new Map<string, number>();
    const seen = new WeakSet<object>();
    let saved = writer.save(record);

    const save = () => {
      saved = writer.save(record);

      return saved;
    };

    const collect = (rows: unknown, request: DelegateRequest) => {
      contained(() => {
        const slot = SLOT_LOG.exec(path.basename(request.logPath))?.[1];
        const directory = path.dirname(path.dirname(request.logPath));
        const key = JSON.stringify([directory, slot]);

        const entries: readonly unknown[] = Array.isArray(rows) ? rows : [];

        const fresh = entries.filter(
          // Runner metadata is trusted past this check; `contained` holds any malformed row.
          (row): row is Invocation =>
            typeof row === "object" && row !== null && !seen.has(row)
        );

        for (const row of fresh) {
          const attempt = (attempts.get(key) ?? 0) + 1;
          attempts.set(key, attempt);

          record.invocations.push(
            launchFacts(row, {
              session,
              directory,
              slot,
              targetSlot: request.targetSlot,
              attempt,
              stage,
              // Reviewer runs launch their delegate with the reviewer role; other runs carry no role on the invocation.
              role:
                action === "run" && (tool === "review" || tool === "delegate")
                  ? "reviewer"
                  : undefined,
            })
          );

          if (row.launched) {
            recovery.launch(directory, named(request.targetSlot ?? slot));
          }

          seen.add(row);
        }

        if (Array.isArray(rows) && (fresh.length > 0 || !saved)) {
          save();
        }
      });
    };

    return {
      deps: {
        ...deps,
        launch(role, file) {
          record.launches = [
            ...(record.launches ?? []),
            {
              role,
              file: launchDigest(toPosixPath(path.relative(session, file))),
            },
          ];
          save();
        },
        recovery(candidate, actual, directory) {
          const ref = recoveryRef(candidate);

          return ref === undefined
            ? undefined
            : contained(() => {
                const selection = readCapture(session, ref)?.result
                  ?.recoverySelection;

                return selection?.review === actual.review &&
                  selection.round === actual.round &&
                  selection.generation === actual.generation &&
                  selection.targetHash === recoveryTargetHash(actual.target)
                  ? recovery.resume(ref, directory)
                  : undefined;
              });
        },
        diagnostics(event) {
          contained(() => {
            recovery.observe(event);
            applyEvent(record.invocations, event);
            save();
          });
        },
        async delegate(platform, request, mode) {
          try {
            const result = await deps.delegate(
              platform,
              {
                ...request,
                collectUsage: true,
                collectLifecycle: true,
                onInvocation(row) {
                  collect([row], request);

                  contained(() => request.onInvocation?.(row));
                },
              },
              mode
            );

            collect(result.invocations, request);

            return result;
          } catch (error) {
            collect(
              typeof error === "object" &&
                error !== null &&
                "invocations" in error
                ? error.invocations
                : undefined,
              request
            );

            throw error;
          }
        },
      },
      finish(reply) {
        // A capture that cannot be finished offers no resume reference.
        return contained(() => {
          const outcome = reply.ok ? "ok" : (reply.reason ?? "fault");

          record.result = {
            end: deps.clock(),
            outcome,
            ...opt(
              "message",
              REFUSED_REQUESTS.has(outcome)
                ? refusalMessage(reply.summary)
                : undefined
            ),
            ...opt(
              "recoverySelection",
              reply.ok ? reply.recoverySelection : undefined
            ),
            ...opt("recoveryExecution", recovery.execution()),
          };

          return save() && record.result.recoverySelection
            ? writer.ref
            : undefined;
        });
      },
    };
  });
