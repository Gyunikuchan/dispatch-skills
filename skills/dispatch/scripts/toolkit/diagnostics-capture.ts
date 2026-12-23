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
import {
  getDoc,
  listDocs,
  putDoc,
  readDb,
  writeDb,
} from "../lib/session-db.ts";
import { STATE_DIR } from "../lib/session-paths.ts";
import {
  delegateAgentsDropped,
  delegateResponseActor,
} from "../lib/usage/delegate.ts";
import type {
  DispatchRole,
  LaunchRecord,
  LaunchRole,
} from "../lib/usage/dispatch-role.ts";
import { launchDigest } from "../lib/usage/dispatch-role.ts";
import { hostSessionId } from "../lib/usage/index.ts";
import type { HostStage } from "../lib/usage/rows.ts";
import { SPECS } from "../platforms/index.ts";
import { launchMarksOf } from "../platforms/types.ts";
import type { Invocation } from "../platforms/types.ts";
import { opt } from "./domain/defined.ts";
import {
  delegateAgentId,
  REFUSED_REQUESTS,
} from "./domain/diagnostic-events.ts";
import { sanitizeFacts, COUNTER_MAX } from "./domain/diagnostics-facts.ts";
import type { RunFacts } from "./domain/diagnostics-facts.ts";
import {
  recoveryRef,
  refusalMessage,
  token,
} from "./domain/diagnostics-gates.ts";
import { normalizeUsage } from "./domain/diagnostics-usage.ts";
import { SLOT_LABEL_SOURCE } from "./domain/ids.ts";
import { toPosixPath } from "./domain/relative-path.ts";
import type { CliDeps, HandlerResult } from "./handler.ts";
import { present } from "./narrow.ts";
import { ToolError } from "./output.ts";
import { recoveryTargetHash } from "./review-state.ts";

export const CAPTURE_FAILURE_SUFFIX = ".failure.json";

/** Largest stored capture body, in UTF-8 bytes, that recovery reads. */
const MAX_RECOVERY_BYTES = 128 * 1024;

/** Docs keys keep the session-relative name each record had as a file. */
const CAPTURE_PREFIX = `${STATE_DIR}/diagnostics/`;
const BUILD_CACHE_KEY = `${STATE_DIR}/build-cache.json`;

const captureKey = (ref: string) => `${CAPTURE_PREFIX}${ref}.json`;

/** Every capture row of the session with its file-style name (`<ref>.json` or `<ref>.json.failure.json`) and parsed body, in name order; a failed read throws. */
export const listCaptureRows = (session: string) =>
  readDb(session, (db) => listDocs(db, "diagnostics", CAPTURE_PREFIX))
    .map(({ key, body }) => ({ name: key.slice(CAPTURE_PREFIX.length), body }))
    .filter(({ name }) => name.endsWith(".json"));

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

// Runner metadata is trusted past this check; `collect` contains any malformed row.
const isInvocationRow = (value: unknown): value is Invocation =>
  Boolean(value) && typeof value === "object";

/** Diagnostics state for the host pointer; an unreadable or invalid config reads as off, since `doctor` reports it as `config-invalid`. */
export const diagnosticsOn = (skillRoot: string) =>
  contained(() => diagnosticsEnabled(skillRoot)) ?? false;

// The host stage a runner call reports; review calls map by their review kind.
const hostStageOf = (
  tool: string,
  action: string,
  kind: string | undefined
): HostStage => {
  if (tool === "delegate") {
    return "delegate";
  }

  if (tool === "brief" && action === "verifier") {
    return "verification";
  }

  if (tool !== "review") {
    return "implementation";
  }

  if (kind === "plan") {
    return "plan review";
  }

  return kind === "design" ? "design review" : "code review";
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

    const started = deps.clock();

    const phase = `${tool}-${action}${tool === "review" ? `-${kind ?? "code"}` : ""}`;

    const name = hostStageOf(tool, action, kind);

    const hostPlatform = deps.orchestrator?.platform ?? null;

    const hostId = hostPlatform
      ? hostSessionId(hostPlatform, (key) => deps.env[key])
      : undefined;

    const facts: RunFacts = {
      os: process.platform,
      ...(deps.orchestrator && { host: deps.orchestrator.platform }),
      ...(hostPlatform !== null &&
        hostId !== undefined && {
          hostThread: hostThreadOf(hostPlatform, hostId, session),
          hostId,
        }),
      phases: [],
      invocations: [],
      reviews: [],
    };

    const ref = crypto.randomUUID();
    const rowKey = captureKey(ref);
    facts.capture = { state: "opened", start: started };
    facts.config = config;

    contained(() => {
      const version = readVersion(deps.skillRoot);

      if (version !== undefined && version !== "") {
        facts.version = version;
      }

      facts.build = cachedBuild(session, deps.skillRoot);
    });

    let pendingPersistence = false;

    const persist = () => {
      try {
        writeDb(session, (tx) => {
          putDoc(tx, "diagnostics", rowKey, sanitizeFacts(facts));
        });
        pendingPersistence = false;
      } catch {
        pendingPersistence = true;
        const capture = present(facts.capture, "capture state");
        capture.storageFailed = Math.min(
          COUNTER_MAX,
          (capture.storageFailed ?? 0) + 1
        );

        // Preserve the previous capture when an optional update fails; `pendingPersistence` still records the loss when the marker fails too.
        contained(() => {
          writeDb(session, (tx) => {
            putDoc(tx, "diagnostics", rowKey + CAPTURE_FAILURE_SUFFIX, {
              kind: "storage-failure",
              count: capture.storageFailed,
            });
          });
        });
      }
    };

    const attempts = new Map<string, number>();
    const seen = new WeakSet<object>();
    let recoverySubject: string | undefined;

    const reused = new Set<string>();
    const launched = new Set<string>();
    const launches: LaunchRecord[] = [];

    // Reviewer runs launch their delegate with the reviewer role; other runs carry no role on the invocation.
    const invocationRole =
      action === "run" && (tool === "review" || tool === "delegate")
        ? ("reviewer" as const)
        : undefined;

    const launch = (role: LaunchRole, launchFile: string) => {
      launches.push({
        role,
        file: launchDigest(toPosixPath(path.relative(session, launchFile))),
      });
      facts.launches = launches;
      persist();
    };

    const collect = (
      rows: unknown,
      request: Parameters<CliDeps["delegate"]>[1]
    ) => {
      // oxlint-disable-next-line eslint/complexity -- row collection branches per row shape, seen set, and usage-scope class.
      contained(() => {
        if (!Array.isArray(rows)) {
          return;
        }

        const slot = new RegExp(`^(${SLOT_LABEL_SOURCE})\\.log$`, "u").exec(
          path.basename(request.logPath)
        )?.[1];

        const slotDirectory = path.dirname(path.dirname(request.logPath));
        const subject = diagnosticSubject(slotDirectory);
        const key = subject + slot;
        let added = false;
        const entries: readonly unknown[] = rows;

        for (const i of entries) {
          if (!isInvocationRow(i) || seen.has(i)) {
            continue;
          }

          const attempt = (attempts.get(key) ?? 0) + 1;
          attempts.set(key, attempt);

          const usage =
            i.usage && i.launched && i.usage.scope !== "session-cumulative"
              ? normalizeUsage(i.usage, i.usage.inputSemantics)
              : undefined;

          const source = i.usage?.provenance;

          const usageSource =
            usage && (source === "session" || source === "stdout")
              ? source
              : undefined;

          const responses =
            i.launched && Array.isArray(i.responses)
              ? i.responses.map((response) => {
                  const actor = delegateResponseActor(response);
                  const { role } = response;

                  const agent =
                    actor === undefined
                      ? undefined
                      : delegateAgentId(
                          role === "subagent",
                          crypto
                            .createHmac("sha256", path.resolve(session))
                            .update(JSON.stringify([i.platform, role, actor]))
                            .digest("hex")
                            .slice(0, 16)
                        );

                  const dispatchRole: DispatchRole =
                    role === "delegate"
                      ? (invocationRole ?? "unknown")
                      : "unknown";

                  return {
                    ...response,
                    dispatchRole,
                    stage: name,
                    ...(agent !== undefined && agent !== "" && { agent }),
                  };
                })
              : undefined;

          facts.invocations.push({
            phase,
            subject,
            attempt,
            platform: i.platform,
            model:
              i.model ??
              (SPECS[i.platform].invocationAttribution?.measured ===
              "measured-only"
                ? "unavailable"
                : "default"),
            mode: i.mode,
            surface: "cli",
            launched: i.launched,
            outcome: i.outcome,
            ...(i.configuredEffort !== undefined &&
              i.configuredEffort !== "" && {
                configuredEffort: i.configuredEffort,
              }),
            ...(responses !== undefined &&
              responses.length > 0 && { responses }),
            ...(invocationRole !== undefined && {
              dispatchRole: invocationRole,
            }),
            agentsDropped: delegateAgentsDropped(i.responses),
            ...(slot !== undefined && slot !== "" && { slot }),
            ...(request.targetSlot !== undefined &&
              request.targetSlot !== "" && { targetSlot: request.targetSlot }),
            ...(typeof i.effort === "string" &&
              i.effort !== "" && { effort: i.effort }),
            ...(!(i.durationMs === undefined) && { durationMs: i.durationMs }),
            ...(!(i.startMs === undefined) && { startMs: i.startMs }),
            ...(!(i.endMs === undefined) && { endMs: i.endMs }),
            ...(usage && { usage }),
            ...(usageSource && { usageSource }),
            ...(i.coverage && { coverage: i.coverage }),
            ...(i.usage?.actualModels && {
              reportedModels: i.usage.actualModels,
            }),
            ...(i.usage?.models &&
              Object.keys(i.usage.models).length &&
              !usage?.models && { reportedModelAmbiguous: true as const }),
            ...(i.lifecycleSteps && { lifecycleSteps: i.lifecycleSteps }),
            ...launchMarksOf(i),
          });
          const logical = request.targetSlot ?? slot;

          if (
            i.launched &&
            logical !== undefined &&
            logical !== "" &&
            recoverySubject === slotDirectory
          ) {
            launched.add(logical);
          }

          seen.add(i);
          added = true;
        }

        if (added || pendingPersistence) {
          persist();
        }
      });
    };

    persist();

    return {
      deps: {
        ...deps,
        launch,
        recovery(candidate, actual, subject) {
          const saved = recoveryRef(candidate);

          if (saved === undefined) {
            // oxlint-disable-next-line unicorn/no-useless-undefined -- explicit undefined keeps consistent-return satisfied across the invalid-pointer and handler branches.
            return undefined;
          }

          return contained(() => {
            const body = readDb(session, (db) =>
              getDoc(db, "diagnostics", captureKey(saved))
            );

            // NOTE: re-serializing the parsed body reproduces the stored text byte for byte.
            if (
              !isRecord(body) ||
              Buffer.byteLength(JSON.stringify(body)) > MAX_RECOVERY_BYTES
            ) {
              // oxlint-disable-next-line unicorn/no-useless-undefined -- explicit undefined keeps consistent-return satisfied across the invalid-pointer and handler branches.
              return undefined;
            }

            const capture = sanitizeFacts(body);
            const selection = capture.recoverySelection;

            if (
              capture.capture?.state !== "completed" ||
              capture.capture.end === undefined ||
              !capture.phases.some(
                (p) => p.key === "status-show" && p.outcome === "ok"
              ) ||
              !selection ||
              selection.review !== actual.review ||
              selection.round !== actual.round ||
              selection.generation !== actual.generation ||
              selection.targetHash !== recoveryTargetHash(actual.target)
            ) {
              // oxlint-disable-next-line unicorn/no-useless-undefined -- explicit undefined keeps consistent-return satisfied across the invalid-pointer and handler branches.
              return undefined;
            }

            recoverySubject = subject;

            const execution: NonNullable<RunFacts["recoveryExecution"]> = {
              ref: saved,
            };

            facts.recoveryExecution = execution;

            return (replies) => {
              execution.unresolved = new Set(
                replies
                  .filter((reply) => reply.state !== "done")
                  .map((reply) => reply.slot)
              ).size;
            };
          });
        },
        diagnostics(event) {
          // oxlint-disable-next-line eslint/complexity -- event fold branches per slot/native state, validation outcome, and routing update.
          contained(() => {
            if (
              event.subject === recoverySubject &&
              ((event.kind === "slot" && event.state === "done") ||
                (event.kind === "native" && event.state === "completed")) &&
              event.replay === true
            ) {
              reused.add(event.targetSlot ?? event.slot);
            }

            const subject = diagnosticSubject(event.subject);

            const base = {
              phase,
              subject,
              slot: event.slot,
              attempt: event.attempt,
              ...(event.targetSlot !== undefined &&
                event.targetSlot !== "" && { targetSlot: event.targetSlot }),
              platform: event.platform ?? "unavailable",
              model: event.model ?? "unavailable",
              launched: false,
            };

            if (event.kind === "validation" && event.surface === "cli") {
              const row = facts.invocations.findLast(
                (i) => i.subject === subject && i.slot === event.slot
              );

              if (row) {
                row.validationOutcome = event.outcome;
              }
            } else if (event.kind === "native") {
              const prior = facts.invocations.find(
                (i) =>
                  i.surface === "native" &&
                  i.subject === subject &&
                  i.slot === event.slot
              );

              const row = {
                ...base,
                ...(event.effort !== undefined &&
                  event.effort !== "" && { effort: event.effort }),
                surface: "native" as const,
                outcome:
                  event.state === "completed" ? "ok" : `native-${event.state}`,
                nativeState: event.state,
              };

              if (prior) {
                delete prior.effort;
                Object.assign(prior, row);
              } else {
                facts.invocations.push(row);
              }
            } else if (event.kind === "routing" || event.kind === "slot") {
              let row = facts.invocations.findLast(
                (i) =>
                  i.surface === "cli" &&
                  i.subject === subject &&
                  i.slot === event.slot
              );

              if (!row && event.cls) {
                row = { ...base, surface: "cli", outcome: event.cls };
                facts.invocations.push(row);
              }

              if (row) {
                if (event.kind === "routing") {
                  row.routingOutcome = event.state;
                } else {
                  row.slotState = event.state;
                }

                if (event.targetSlot !== undefined && event.targetSlot !== "") {
                  row.targetSlot = event.targetSlot;
                }
              }
            }

            persist();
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
      finish(outcome) {
        // A capture that cannot be finished offers no resume reference.
        return contained(() => {
          facts.phases = [
            {
              key: phase,
              name,
              outcome: outcome.ok ? "ok" : (outcome.reason ?? "fault"),
              wallMs: Math.max(0, deps.clock() - started),
            },
          ];
          facts.capture = {
            ...present(facts.capture, "capture state"),
            state: "completed",
            end: deps.clock(),
          };

          if (
            tool === "status" &&
            action === "show" &&
            outcome.ok &&
            outcome.recoverySelection
          ) {
            const selection = sanitizeFacts({
              ...facts,
              recoverySelection: outcome.recoverySelection,
            }).recoverySelection;

            if (selection) {
              facts.recoverySelection = selection;
            }
          }

          const execution = facts.recoveryExecution;

          if (execution) {
            // A second fan-out wave can replay slots launched earlier in this call.
            const saved = [...reused].filter(
              (slot) => !launched.has(slot)
            ).length;

            if (saved) {
              execution.reused = saved;
            }

            if (launched.size) {
              execution.launched = launched.size;
            }
          }

          const refusal = outcome.ok ? undefined : token(outcome.reason);

          if (refusal !== undefined && REFUSED_REQUESTS.has(refusal)) {
            facts.rejectedTools = [
              {
                tool,
                action,
                cls: refusal,
                ...opt("message", refusalMessage(outcome.summary)),
              },
            ];
          }

          persist();

          if (!pendingPersistence && facts.recoverySelection) {
            return ref;
          }

          // oxlint-disable-next-line unicorn/no-useless-undefined -- explicit undefined keeps consistent-return satisfied across the persisted and skipped branches.
          return undefined;
        });
      },
    };
  });
