import { configProblems, goodName, readConfig } from "../../lib/config.ts";
import { errorMessage } from "../../lib/fs-ext.ts";
import { hostSandboxHelp } from "../../lib/platform.ts";
import { parsePins, resolveRoster, slotRoute } from "../../policy/roster.ts";
import type {
  Pins,
  Roster,
  RosterInput,
  Underfill,
} from "../../policy/roster.ts";
import type { CliDeps, HandlerContext } from "../handler.ts";
import { present } from "../narrow.ts";
import { clipBytes, summaryWithItems, ToolError } from "../output.ts";
import { nativeSummaryItems } from "./store.ts";
import type { cliWaveState, fallbacksOf, NativeOutcome } from "./store.ts";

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

/** The reasoning table that staffs a fan-out, which cannot run without a valid config. */
const reasoningOf = (skillRoot: string) => {
  const file = readConfig(skillRoot);

  if (file.state !== "ok") {
    throw new Error(configProblems(file).join(" "));
  }

  return file.config.reasoning;
};

const SINGLE_PLATFORM_MODEL =
  "--model needs --pins naming one platform, or reasoning with one platform";

// A platform-specific model ID must never reach another platform or a fallback reserve; returns the one platform that may take it.
const assertModelPinnable = (
  pins: Pins | null,
  reasoning: RosterInput["reasoning"]
) => {
  if (pins?.kind === "platforms" && pins.keys.length === 1) {
    return present(pins.keys[0], "the pinned platform");
  }

  const [only, ...rest] = Object.keys(reasoning);

  if (only === undefined || rest.length > 0) {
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
  phase: Pick<RosterInput, "level" | "policy">,
  deps: CliDeps,
  { overridesShapeRoster }: { overridesShapeRoster: boolean }
) => {
  const pins = parsePinsFlag(values["pins"]);
  const overrides = readOverrides(values);
  const reasoning = reasoningOf(deps.skillRoot);

  const modelPlatform =
    overrides.model === undefined
      ? undefined
      : assertModelPinnable(pins, reasoning);

  let roster: Roster;

  try {
    roster = resolveRoster({
      ...phase,
      reasoning,
      orchestrator: deps.orchestrator,
      liveness: deps.liveness,
      ...(deps.sandboxSupported && { sandboxSupported: deps.sandboxSupported }),
      ...(pins && { pins }),
      ...(overridesShapeRoster && { overrides }),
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

/** Refuse CLI fan-out before state writes when the host runs in a sandbox that blocks platform delegates. */
export const assertHostNotSandboxed = (
  deps: Pick<CliDeps, "orchestrator" | "env">,
  { targets, reserves }: Roster,
  hasNativeFailed: boolean
) => {
  const host = deps.orchestrator;

  const help =
    host &&
    (hasNativeFailed ||
      // Only the first reserve can run.
      [...targets, ...reserves.slice(0, 1)].some(
        (slot) => slotRoute(slot, host) === "cli"
      ))
      ? hostSandboxHelp(host.platform, (name) => deps.env[name])
      : null;

  if (help !== null) {
    throw new ToolError(4, "host-sandboxed", help);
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

const nativePendingNote = (
  count: number,
  wave: ReturnType<typeof cliWaveState>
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

/** The reply of a call that hands native voices to the host; `before` and `after` surround the pending note in its summary. */
export const nativePendingReply = <T>(
  native: readonly NativeOutcome[],
  wave: ReturnType<typeof cliWaveState>,
  { value, before, after }: { value: T; before: string; after: string }
) => ({
  ok: false,
  exit: 4,
  reason: "native-pending",
  summary: summaryWithItems(
    `${before}${nativePendingNote(native.length, wave)}${after}`,
    nativeSummaryItems(native)
  ),
  value,
});
