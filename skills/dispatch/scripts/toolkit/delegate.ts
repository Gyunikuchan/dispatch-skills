import fs from "node:fs";
import path from "node:path";

import { goodName, loadConfig } from "../lib/config.ts";
import { sha256 } from "../lib/integrity.ts";
import { normalizePlatform } from "../policy/roster.ts";
import type { Pins } from "../policy/roster.ts";
import type { HandlerContext } from "./cli.ts";
import { delegatePrompt } from "./domain/prompt.ts";
import { sanitizeText } from "./domain/sanitize.ts";
import {
  assertHostNotSandboxed,
  fanOutComplete,
  nativeSummaryItems,
  parsePinsFlag,
  resolveSlots,
  underfillNote,
  cliWaveState,
  nativePendingNote,
} from "./fanout.ts";
import type { SlotOutcome } from "./fanout.ts";
import { readTextPayload } from "./input.ts";
import { foldLedger, latest, levelGate } from "./ledger.ts";
import { withLockFile } from "./lock.ts";
import { isLevel, isReasoningTable, present } from "./narrow.ts";
import { summaryWithItems, ToolError, writePrivateOutput } from "./output.ts";
import type { Level } from "./types.ts";

export interface Overrides {
  model?: string;
  effort?: string;
}

interface DelegateKeyInput extends Overrides {
  host: string | null;
  question: string;
  level: Level;
  pins: Pins | null;
}

/** State key: every input that changes the roster or prompt, so a rerun reuses answers only from the same roster. */
export const delegateStateKey = (input: DelegateKeyInput) => {
  const pins =
    input.pins?.kind === "platforms"
      ? { kind: "platforms", keys: input.pins.keys.toSorted() }
      : input.pins;

  return sha256(
    JSON.stringify([
      input.host,
      input.question,
      input.level,
      pins,
      input.model ?? null,
      input.effort ?? null,
    ])
  ).slice(0, 16);
};

export const readOverrides = (values: HandlerContext["values"]) => {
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
export const assertModelPinnable = (pins: Pins | null, skillRoot: string) => {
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

export const delegateRun = async (ctx: HandlerContext) => {
  const { session, manifest, values, deps } = ctx;

  const question = readTextPayload(ctx, {
    positional: "question",
    inlineFlag: "text",
    label: "delegate question",
  });

  const overrides = readOverrides(values);
  const fold = foldLedger(session);
  const explicitLevel = values["level"];

  const selected: unknown =
    explicitLevel ?? latest(fold, "level")?.data["level"] ?? "medium";

  if (!isLevel(selected)) {
    throw new ToolError(1, "invalid-input", "invalid delegate level");
  }

  // An explicit --level is the user's request; only a folded level needs its record.
  if (explicitLevel === undefined && !levelGate(fold).allowed) {
    throw new ToolError(
      4,
      "level-unapproved",
      "delegate level requires user selection"
    );
  }

  const pins = parsePinsFlag(values["pins"]);

  if (overrides.model !== undefined) {
    assertModelPinnable(pins, deps.skillRoot);
  }

  const slots = resolveSlots("delegate", selected, deps, pins, overrides);

  if (!slots.targets.length) {
    throw new ToolError(
      1,
      "invalid-input",
      `delegate run requires a reasoning delegate${underfillNote(slots)}`
    );
  }

  if (
    overrides.model !== undefined &&
    new Set([...slots.targets, ...slots.reserves].map((slot) => slot.platform))
      .size > 1
  ) {
    throw new ToolError(1, "invalid-input", SINGLE_PLATFORM_MODEL);
  }

  const nativeFailures = ctx.nativeFailures ?? [];
  assertHostNotSandboxed(deps, slots, nativeFailures.length > 0);

  const digest = delegateStateKey({
    host: manifest.host ?? null,
    question,
    level: selected,
    pins,
    ...overrides,
  });

  const directory = path.join(session, ".state", "delegates", digest);

  return await withLockFile(
    path.join(directory, "claim"),
    "delegate",
    deps,
    0,
    async () => {
      const attempts = fs.readdirSync(directory).flatMap((name) => {
        const match = /^attempt-(?<cap1>[1-9]\d*)$/u.exec(name);

        return match && fs.statSync(path.join(directory, name)).isDirectory()
          ? [Number(match[1])]
          : [];
      });

      const last = Math.max(0, ...attempts);

      const attempt =
        last &&
        !fs.existsSync(path.join(directory, `attempt-${last}`, "answers.json"))
          ? last
          : last + 1;

      const dir = path.join(directory, `attempt-${attempt}`);
      const ignoredFailureReports: string[] = [];

      const outcomes = await fanOutComplete(
        {
          dir,
          slots,
          prompt: delegatePrompt(question, ""),
          cwd: manifest.repositoryRoot,
          sessionRoot: session,
          validate(raw) {
            const text = sanitizeText(raw);

            return text
              ? { ok: true, text }
              : {
                  ok: false,
                  cls: "empty-output",
                  reason: "empty sanitized answer",
                };
          },
          nativeFirstPlatforms: slots.nativeFirstPlatforms,
          nativeFailures,
          onIgnoredReport: (ignored) => {
            ignoredFailureReports.push(ignored);
          },
        },
        deps
      );

      const answers = outcomes.flatMap((outcome) =>
        outcome.state === "done"
          ? [
              {
                slot: outcome.slot,
                platform:
                  outcome.responder?.platform ??
                  slots.targets.find((slot) => slot.slot === outcome.slot)
                    ?.platform ??
                  // Saved outcomes may carry a platform the done shape does not declare.
                  ("platform" in outcome && typeof outcome.platform === "string"
                    ? outcome.platform
                    : undefined) ??
                  "unknown",
                ...(outcome.responder && { responder: outcome.responder }),
                text: outcome.text,
              },
            ]
          : []
      );

      const failed = outcomes.filter((outcome) => outcome.state === "failed");

      const native = outcomes.filter(
        (outcome): outcome is Extract<SlotOutcome, { state: "native" }> =>
          outcome.state === "native"
      );

      const wave = cliWaveState(dir);

      const value = {
        answers,
        failed,
        native,
        ...(wave !== undefined && { cliWave: wave }),
        ...(ignoredFailureReports.length && { ignoredFailureReports }),
        ...(slots.underfill && { underfill: slots.underfill }),
      };

      const summary = `delegate: ${answers.length} answers, ${failed.length} failed${underfillNote(
        slots
      )}`;

      if (native.length) {
        return {
          ok: false,
          exit: 4,
          reason: "native-pending",
          summary: summaryWithItems(
            `delegate: ${answers.length} answers, ${failed.length} failed: ${nativePendingNote(
              native.length,
              wave
            )}${underfillNote(slots)}`,
            nativeSummaryItems(native)
          ),
          value,
        };
      }

      if (!answers.length) {
        return {
          ok: false,
          exit: 2,
          reason: "delegate-failed",
          summary,
          value,
        };
      }

      writePrivateOutput(
        path.join(dir, "answers.json"),
        `${JSON.stringify(value)}\n`
      );

      return { ok: true, exit: 0, summary, value };
    }
  );
};
