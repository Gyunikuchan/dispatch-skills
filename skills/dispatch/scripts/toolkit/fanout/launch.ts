import { configProblems, goodName } from "../../lib/config.ts";
import type { ConfigFile } from "../../lib/config.ts";
import { errorMessage } from "../../lib/fs-ext.ts";
import { hostSandboxHelp } from "../../lib/platform.ts";
import { ToolError } from "../../lib/tool-error.ts";
import { parsePins, resolveRoster, slotRoute } from "../../policy/roster.ts";
import type {
  Overrides,
  Pins,
  Roster,
  RosterInput,
  Underfill,
} from "../../policy/roster.ts";
import type { HandlerContext } from "../handler.ts";
import { present } from "../narrow.ts";
import { clipBytes, summaryWithItems } from "../output.ts";
import { nativeSummaryItems } from "./store.ts";
import type { fallbacksOf, FanoutState, NativeOutcome } from "./store.ts";

export const parsePinsFlag = (raw: string | null | undefined): Pins | null => {
  if (raw === undefined || raw === null) {
    return null;
  }

  try {
    return parsePins(raw);
  } catch (error) {
    throw new ToolError("invalid-input", errorMessage(error));
  }
};

const readOverrides = (values: HandlerContext["values"]) => {
  const overrides: Overrides = {};

  for (const flag of ["model", "effort"] as const) {
    const raw = values[flag];

    if (raw === undefined) {
      continue;
    }

    if (!goodName(raw) || raw.trim().startsWith("-")) {
      throw new ToolError(
        "invalid-input",
        `--${flag} must be a nonblank name without a trailing ':' or a leading '-'`
      );
    }

    overrides[flag] = raw.trim();
  }

  return overrides;
};

const reasoningOf = (file: ConfigFile) => {
  if (file.state !== "ok") {
    throw new Error(configProblems(file).join(" "));
  }

  return file.config.reasoning;
};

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
    throw new ToolError(
      "invalid-input",
      "--model needs --pins naming one platform, or reasoning with one platform"
    );
  }

  return only;
};

/** With `overridesShapeRoster` (delegate) the roster comes back with the overrides applied; without it (review) the caller applies them, the model only to slots on `modelPlatform`. */
export const resolveLaunch = (
  {
    values,
    host,
    config,
    deps,
  }: Pick<HandlerContext, "values" | "host" | "config" | "deps">,
  phase: Pick<RosterInput, "level" | "policy">,
  { overridesShapeRoster }: { overridesShapeRoster: boolean }
) => {
  const pins = parsePinsFlag(values.pins);
  const overrides = readOverrides(values);
  const reasoning = reasoningOf(config);

  const modelPlatform =
    overrides.model === undefined
      ? undefined
      : assertModelPinnable(pins, reasoning);

  let roster: Roster;

  try {
    roster = resolveRoster({
      ...phase,
      reasoning,
      host,
      liveness: deps.liveness,
      sandboxSupported: deps.sandboxSupported,
      ...(pins && { pins }),
      ...(overridesShapeRoster && { overrides }),
    });
  } catch (error) {
    throw new ToolError("invalid-input", errorMessage(error));
  }

  return { pins, overrides, modelPlatform, roster };
};

export const assertHostNotSandboxed = (
  { host, deps }: Pick<HandlerContext, "host" | "deps">,
  { targets, reserves }: Roster,
  hasNativeFailed: boolean
) => {
  const help =
    host !== null &&
    (hasNativeFailed ||
      // Only the first reserve can run.
      [...targets, ...reserves.slice(0, 1)].some(
        (slot) => slotRoute(slot, host) === "cli"
      ))
      ? hostSandboxHelp(host, (name) => deps.env[name])
      : null;

  if (help !== null) {
    throw new ToolError("host-sandboxed", help);
  }
};

export const underfillNote = (roster: { underfill?: Underfill }) => {
  const u = roster.underfill;

  if (!u) {
    return "";
  }

  const nativeOnly = u.excluded.join(", ") || "none";
  const sandboxed = u.sandboxUnsupported ?? [];

  const sandboxNote =
    sandboxed.length > 0
      ? `, sandbox unsupported: ${sandboxed.join(", ")}`
      : "";

  return `; underfill ${u.resolved}/${u.configured} targets, host ${u.host ?? "undetected"}, excluded native-only: ${nativeOnly}${sandboxNote}`;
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

const nativePendingNote = (count: number, wave: FanoutState["wave"]) => {
  const noun = count === 1 ? "native slot pending" : "native slots pending";

  // Review and delegate run list native entries under different result keys, so the text names neither.
  const replyHint = "save a reply returned inline to its `replyPath`";

  const exitHint =
    "`ok: false` with exit code 4 is the expected result of this step";

  if (wave === "pending") {
    return `${count} ${noun}; launch them now, then rerun this call immediately in the background, while they still run, to start the CLI wave in parallel; if your launches block until the agent ends, start that rerun first; ${replyHint}; ${exitHint}`;
  }

  return `${count} ${noun}; wait for every retained handle to finish or be reported, launch any slot without a handle, then rerun to consume; ${replyHint}; ${exitHint}`;
};

/** What the host needs to launch and consume a native slot; `launchAs` already states the model and effort. */
export const nativeDescriptors = (native: readonly NativeOutcome[]) =>
  native.map(
    ({
      slot,
      attempt,
      cwd,
      launchAs,
      promptPath,
      replyPath,
      error,
      failure,
    }) => ({
      slot,
      attempt,
      cwd,
      launchAs,
      promptPath,
      replyPath,
      ...(error !== undefined && { error }),
      ...(failure && { failure }),
    })
  );

/** `before` and `after` surround the pending note in its summary; `noteTail` is what only the note would otherwise lack. */
export const nativePendingReply = <T extends object>(
  native: readonly NativeOutcome[],
  wave: FanoutState["wave"],
  {
    value,
    before,
    after,
    noteTail = "",
  }: { value: T; before: string; after: string; noteTail?: string }
) => {
  const note = nativePendingNote(native.length, wave);

  return {
    ok: false as const,
    reason: "native-pending" as const,
    summary: summaryWithItems(
      `${before}${note}${after}`,
      nativeSummaryItems(native)
    ),
    value: { ...value, note: `${note}${noteTail}` },
  };
};
