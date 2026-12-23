import { goodName, loadConfig } from "../../lib/config.ts";
import { errorMessage } from "../../lib/fs-ext.ts";
import type { Level } from "../../lib/level.ts";
import { normalizePlatform } from "../../lib/platform-registry.ts";
import { hostSandboxed } from "../../lib/platform.ts";
import { parsePins, resolveRoster, slotRoute } from "../../policy/roster.ts";
import type { Pins, Roster, Underfill } from "../../policy/roster.ts";
import { reviewPhase } from "../domain/ids.ts";
import type { CliDeps, HandlerContext } from "../handler.ts";
import { isPhaseTable, isReasoningTable, present } from "../narrow.ts";
import { clipBytes, ToolError } from "../output.ts";
import type { fallbacksOf } from "./store.ts";

export const parsePinsFlag = (raw: unknown): Pins | null => {
  if (raw === undefined || raw === null) {
    return null;
  }

  if (typeof raw !== "string") {
    throw new ToolError(1, "invalid-input", "--pins must be a string");
  }

  try {
    return parsePins(raw);
  } catch (error) {
    throw new ToolError(1, "invalid-input", errorMessage(error));
  }
};

export interface Overrides {
  model?: string;
  effort?: string;
}

const readOverrides = (values: HandlerContext["values"]) => {
  const overrides: Overrides = {};

  for (const flag of ["model", "effort"] as const) {
    const raw = values[flag];

    if (raw === undefined) {
      continue;
    }

    if (!goodName(raw) || raw.trim().startsWith("-")) {
      throw new ToolError(
        1,
        "invalid-input",
        `--${flag} must be a nonblank name without a trailing ':' or a leading '-'`
      );
    }

    overrides[flag] = raw.trim();
  }

  return overrides;
};

const SINGLE_PLATFORM_MODEL =
  "--model needs --pins naming one platform, or reasoning with one platform";

// A platform-specific model ID must never reach another platform or a fallback reserve; returns the one platform that may take it.
const assertModelPinnable = (pins: Pins | null, skillRoot: string) => {
  if (pins?.kind === "platforms" && pins.keys.length === 1) {
    return present(pins.keys[0], "the pinned platform");
  }

  const reasoning: unknown = loadConfig(skillRoot).config["reasoning"];

  const platforms = isReasoningTable(reasoning)
    ? new Set(Object.keys(reasoning).map(normalizePlatform))
    : new Set<string>();

  const [only] = platforms;

  if (platforms.size !== 1 || only === undefined) {
    throw new ToolError(1, "invalid-input", SINGLE_PLATFORM_MODEL);
  }

  return only;
};

/**
 * The fan-out launch preamble of review and delegate: pins, overrides and the roster.
 * With `overridesShapeRoster` (delegate) every slot takes the overrides, so a `--model` roster must stay on one platform;
 * without it (review) the roster keeps its breadth and only slots on `modelPlatform` take the model.
 */
export const resolveLaunch = (
  values: HandlerContext["values"],
  kind: "delegate" | "plan" | "design" | "code",
  level: Level,
  deps: CliDeps,
  { overridesShapeRoster }: { overridesShapeRoster: boolean }
) => {
  const pins = parsePinsFlag(values["pins"]);
  const overrides = readOverrides(values);

  const modelPlatform =
    overrides.model === undefined
      ? undefined
      : assertModelPinnable(pins, deps.skillRoot);

  const { config } = loadConfig(deps.skillRoot);
  const phases: unknown = config["phases"];
  const reasoning: unknown = config["reasoning"];

  if (!isReasoningTable(reasoning)) {
    throw new ToolError(1, "invalid-input", "Config reasoning must be a table");
  }

  let roster: Roster;

  try {
    roster = resolveRoster({
      level,
      reasoning,
      orchestrator: deps.orchestrator,
      liveness: deps.liveness,
      ...(deps.sandboxSupported && { sandboxSupported: deps.sandboxSupported }),
      ...(pins && { pins }),
      ...(overridesShapeRoster && { overrides }),
      ...(kind !== "delegate" && {
        policy: present(
          isPhaseTable(phases) ? phases : undefined,
          "config phases"
        )[reviewPhase(kind)],
      }),
    });
  } catch (error) {
    throw new ToolError(1, "invalid-input", errorMessage(error));
  }

  // An unstaffed roster is the caller's own refusal.
  if (
    overridesShapeRoster &&
    overrides.model !== undefined &&
    roster.targets.length > 0 &&
    new Set(
      [...roster.targets, ...roster.reserves].map((slot) => slot.platform)
    ).size > 1
  ) {
    throw new ToolError(1, "invalid-input", SINGLE_PLATFORM_MODEL);
  }

  return { pins, overrides, modelPlatform, roster };
};

/** Refuse CLI fan-out before state writes when a Claude host runs inside Claude Code's sandbox. */
export const assertHostNotSandboxed = (
  deps: Pick<CliDeps, "orchestrator" | "env">,
  { targets, reserves }: Roster,
  hasNativeFailed: boolean
) => {
  const host = deps.orchestrator;

  if (
    host &&
    hostSandboxed(host.platform, (name) => deps.env[name]) &&
    (hasNativeFailed ||
      // Only the first reserve can run.
      [...targets, ...reserves.slice(0, 1)].some(
        (slot) => slotRoute(slot, host) === "cli"
      ))
  ) {
    throw new ToolError(
      4,
      "host-sandboxed",
      "Claude Code's sandbox blocks platform delegates; read the sandbox recovery in references/hosts/claude.md from the Dispatch skill root."
    );
  }
};

export const underfillNote = (roster: { underfill?: Underfill }) => {
  const u = roster.underfill;

  if (!u) {
    return "";
  }

  // oxlint-disable-next-line typescript/prefer-nullish-coalescing, typescript/strict-boolean-expressions -- an empty exclusion list renders as "none".
  return `; underfill ${u.resolved}/${u.configured} targets, host ${u.host ?? "undetected"}, excluded native-only: ${u.excluded.join(", ") || "none"}${u.sandboxUnsupported !== undefined && u.sandboxUnsupported.length > 0 ? `, sandbox unsupported: ${u.sandboxUnsupported.join(", ")}` : ""}`;
};

const FALLBACKS_SHOWN = 3;

const voiceLabel = (voice: { platform: string; model: string | null }) =>
  voice.model ?? voice.platform;

/** Names the voice that took over before the failed models, so a clipped reason never hides it. */
export const fallbackNote = (fallbacks: ReturnType<typeof fallbacksOf>) => {
  const omitted = fallbacks.length - FALLBACKS_SHOWN;

  return (
    fallbacks
      .slice(0, FALLBACKS_SHOWN)
      .map(
        ({ slot, failed, by }) =>
          `; ${clipBytes(
            `fallback ${slot}: ${voiceLabel(by)} took over from ${failed
              .map((entry) => `${voiceLabel(entry)} (${entry.reason})`)
              .join(", ")}`,
            160
          )}`
      )
      .join("") + (omitted > 0 ? `; +${omitted} more fallbacks in result` : "")
  );
};

export const nativePendingNote = (
  count: number,
  wave: "pending" | "done" | undefined
) => {
  const noun = count === 1 ? "native slot pending" : "native slots pending";

  // Review and delegate run list native entries under different result keys, so the text names neither.
  const replyHint =
    "each native entry in the result carries a replyPath; save a reply returned inline to that path";

  if (wave === "pending") {
    return `${count} ${noun}; launch them now, then rerun this call to start the CLI wave; ${replyHint}`;
  }

  return `${count} ${noun}; wait for every retained handle to finish or be reported, launch any slot without a handle, then rerun to consume; ${replyHint}`;
};
